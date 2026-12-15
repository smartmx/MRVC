/**
 * Go-to-Definition provider for `mrvc-qingke` (.s/.S) assembly files
 * (0.3.8). Bridges cpptools' workspace symbols (`vscode.
 * executeWorkspaceSymbolProvider` over the .BROWSE.VC.DB cpptools already
 * built — no self-made C parser) with MRVC's own project ownership,
 * linker scripts (.ld), include paths, local labels (incl. GAS `1b`/`1f`)
 * and sibling assembly files.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ASM_LANGUAGE_ID } from './asmAssociations';
import { MrsProject, ProjectStore, resolveProjectOwner } from './projects';
import { foldPathOnPlatform } from '../core/cproject';
import { convertLogicToFullPath } from '../core/macros';
import { intellisenseArgs } from '../core/flags';
import { assertScannableLinkedFolders, scanSources } from '../core/scan';
import {
  extractAsmCursorTarget,
  findLocalAsmDefinitions,
  indexAsmDefinitions,
  indexLinkerScriptSymbolsFromText,
  isInBlockComment,
  resolveIncludeDir,
  resolveIncludeFile,
  rankWorkspaceSymbolCandidates,
  TextPos,
  WorkspaceSymbolCandidate,
} from '../core/asmNav';

/**
 * Locate the MRS project that owns `fsPath` via the shared `resolveProjectOwner`
 * helper (project root + explicit `.project` links + implicit `.cproject`
 * `linkedFolders`, active-first tie-break, unique physical owner, else `null` —
 * never guesses via `matches[0]`/`store.active`/`store.all[0]`, 2026-12-11 R-2).
 */
function pickOwningProject(store: ProjectStore, fsPath: string): MrsProject | null {
  return resolveProjectOwner(store, fsPath);
}

function scanOwnerFiles(owner: MrsProject): { files: Set<string>; asmFiles: string[]; failed: boolean } {
  const files = new Set<string>();
  const asmFiles: string[] = [];
  let failed = false;
  try {
    const map = scanSources(owner.cproject, { includeExcluded: true });
    for (const list of map.values()) {
      for (const f of list) {
        const abs = path.resolve(f.fullpath);
        files.add(foldPathOnPlatform(abs));
        if (/\.[sS]$/.test(abs)) asmFiles.push(abs);
      }
    }
    // scanSources silently skips missing linked folders; check active linked
    // targets so a temporarily absent link is not permanently cached (2026-12-11 P3-3)
    assertScannableLinkedFolders(owner.cproject);
  } catch {
    // a stale linked folder or unreadable directory (ScanError) must degrade
    // navigation gracefully — workspace symbols, .ld and include resolution
    // still work; flag failure so getProjNav does not permanently cache the
    // partial/empty scan (2026-12-11 P3-3)
    failed = true;
  }
  return { files, asmFiles, failed };
}

/** Collect configured linker script paths on the project's active
 * configuration (`c/cpp.linker.scriptfile`, the same chain the makefile
 * builder resolves: list values → linked-folder logic paths). Intentionally
 * does NOT filter by `fs.existsSync` before caching (2026-12-11 P3-3): a script
 * created or mounted after the first F12 is picked up automatically by
 * `getLdSymbols`'s `statSync` without needing a project-level invalidation. */
function projectLinkerScripts(proj: MrsProject): string[] {
  const cp = proj.cproject;
  const key = cp.isCpp ? 'cpp.linker.scriptfile' : 'c.linker.scriptfile';
  const linked = cp.linkedFolders ?? new Map<string, string>();
  const out: string[] = [];
  for (const raw of cp.listOption(key).values) {
    const unquoted = raw.replace(/^"(.*)"$/, '$1').trim();
    const abs = convertLogicToFullPath(cp.projectRoot, cp.projectName, unquoted, linked);
    if (abs) out.push(abs);
  }
  return out;
}

/** Collect assembler + C/C++ include search directories for `#include` /
 * `.include` lookup (`intellisenseArgs` emits `-I<path>` / `-isystem<path>`
 * attached and filters absent directories via `dropMissing` — same args
 * cpptools receives). A C++-converted project mirrors the makefile/intellisense
 * families (asm + cpp + c). Called per lookup and deliberately not cached so a
 * directory created or restored after the first F12 is seen immediately. */
function projectIncludeDirs(proj: MrsProject): string[] {
  const dirs = new Set<string>();
  const kinds = proj.cproject.isCpp ? (['asm', 'cpp', 'c'] as const) : (['asm', 'c'] as const);
  for (const kind of kinds) {
    for (const a of intellisenseArgs(proj.cproject, kind)) {
      let dir = '';
      if (a.startsWith('-I') && a.length > 2) dir = a.slice(2);
      else if (a.startsWith('-isystem') && a.length > 8) dir = a.slice(8);
      if (dir) {
        // resolve against the BUILD directory the makefile runs in; the
        // helper also handles Windows drive-/root-relative spellings, which
        // path.resolve/plain isAbsolute would anchor on the host cwd or the
        // host's current drive (round16 #53)
        dirs.add(resolveIncludeDir(dir, proj.buildDir));
      }
    }
  }
  return [...dirs];
}

/**
 * Register Go-to-Definition for `mrvc-qingke` assembly documents.
 * `ensureWorkspaceInit` is what the provider AWITS on the first F12 of an
 * empty store — the extension passes a DISCOVERY-ONLY closure
 * (`store.discoverInWorkspace()`): the heavy IntelliSense/database chain
 * stays behind the view-click memo and must never block an F12.
 */
export function registerAsmNavigation(store: ProjectStore, ensureWorkspaceInit?: () => Promise<void>): vscode.Disposable {
  // Batch 3 three-tier read-only navigation cache:
  //   1. per-project scanned file set, sibling .s/.S list and .ld paths
  //      (invalidated on store project/source changes, pruned against live
  //      projects, bounded LRU, or busted if cp.rev changed in place). Include
  //      directories are computed per lookup rather than cached here because
  //      `intellisenseArgs` filters missing directories via `dropMissing`, and
  //      a directory created later fires no project event (2026-12-11 P3-3 / nit-4).
  //   2. per-.ld symbol index keyed by (open document + its version) or
  //      (mtimeMs, ctimeMs, size, ino) (2026-12-11 R-3), bounded LRU (nit-2);
  //   3. per-sibling-.s/.S symbol index keyed the same way, bounded LRU.
  // An open-document entry holds the document object itself and is dropped
  // when it closes: a document reopened later is a NEW model whose version
  // counter starts over at 1, so `version` alone would validate a stale entry
  // (2026-12-11 sup-4).
  const MAX_PROJ_CACHE_ENTRIES = 512;
  const MAX_FILE_INDEX_ENTRIES = 2000;
  interface ProjNavCacheEntry {
    cp: MrsProject['cproject'];
    cpRev: number;
    files: Set<string>;
    asmFiles: string[];
    ldFiles?: string[];
  }
  interface LdCacheEntry {
    /** the open document this entry was indexed from (disk entry when undefined) */
    openDoc?: vscode.TextDocument;
    openVersion?: number;
    mtimeMs: number;
    ctimeMs: number;
    size: number;
    ino: number;
    symbols: Map<string, TextPos>;
  }
  interface AsmCacheEntry {
    /** the open document this entry was indexed from (disk entry when undefined) */
    openDoc?: vscode.TextDocument;
    openVersion?: number;
    mtimeMs: number;
    ctimeMs: number;
    size: number;
    ino: number;
    symbols: Map<string, TextPos[]>;
  }
  const projCache = new Map<MrsProject, ProjNavCacheEntry>();
  const ldCache = new Map<string, LdCacheEntry>();
  const asmCache = new Map<string, AsmCacheEntry>();

  const lruGet = <K, V>(map: Map<K, V>, key: K): V | undefined => {
    const val = map.get(key);
    if (val !== undefined) {
      map.delete(key);
      map.set(key, val);
    }
    return val;
  };
  const lruSet = <K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void => {
    if (map.has(key)) map.delete(key);
    else if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  };

  const findOpenDoc = (fsPath: string): vscode.TextDocument | undefined => {
    const docs = vscode.workspace?.textDocuments;
    if (!Array.isArray(docs) || !docs.length) return undefined;
    const key = foldPathOnPlatform(path.resolve(fsPath));
    return docs.find((d) => d.uri?.scheme === 'file' && foldPathOnPlatform(path.resolve(d.uri.fsPath)) === key);
  };

  const getProjNav = (proj: MrsProject): ProjNavCacheEntry => {
    const rev = proj.cproject.rev ?? 0;
    const hit = lruGet(projCache, proj);
    if (hit && hit.cp === proj.cproject && hit.cpRev === rev) return hit;
    const { files, asmFiles, failed } = scanOwnerFiles(proj);
    const entry: ProjNavCacheEntry = { cp: proj.cproject, cpRev: rev, files, asmFiles };
    if (failed) {
      projCache.delete(proj);
    } else {
      lruSet(projCache, proj, entry, MAX_PROJ_CACHE_ENTRIES);
    }
    return entry;
  };

  const getProjLdFiles = (proj: MrsProject, entry: ProjNavCacheEntry): string[] => {
    if (!entry.ldFiles) entry.ldFiles = projectLinkerScripts(proj);
    return entry.ldFiles;
  };

  const getLdSymbols = (ldFile: string): Map<string, TextPos> => {
    const key = foldPathOnPlatform(path.resolve(ldFile));
    const open = findOpenDoc(ldFile);
    const hit = lruGet(ldCache, key);
    if (open) {
      if (hit && hit.openDoc === open && hit.openVersion === open.version) return hit.symbols;
      const symbols = indexLinkerScriptSymbolsFromText(open.getText());
      lruSet(ldCache, key, { openDoc: open, openVersion: open.version, mtimeMs: -1, ctimeMs: -1, size: -1, ino: -1, symbols }, MAX_FILE_INDEX_ENTRIES);
      return symbols;
    }
    try {
      const st = fs.statSync(ldFile);
      if (
        hit &&
        hit.openVersion === undefined &&
        hit.mtimeMs === st.mtimeMs &&
        hit.ctimeMs === st.ctimeMs &&
        hit.size === st.size &&
        hit.ino === st.ino
      ) {
        return hit.symbols;
      }
      const symbols = indexLinkerScriptSymbolsFromText(fs.readFileSync(ldFile, 'utf-8'));
      lruSet(ldCache, key, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, symbols }, MAX_FILE_INDEX_ENTRIES);
      return symbols;
    } catch {
      ldCache.delete(key);
      return new Map();
    }
  };

  const getSiblingAsmSymbols = (asmFile: string): Map<string, TextPos[]> => {
    const key = foldPathOnPlatform(path.resolve(asmFile));
    const open = findOpenDoc(asmFile);
    const hit = lruGet(asmCache, key);
    if (open) {
      if (hit && hit.openDoc === open && hit.openVersion === open.version) return hit.symbols;
      const symbols = indexAsmDefinitions(open.getText());
      lruSet(asmCache, key, { openDoc: open, openVersion: open.version, mtimeMs: -1, ctimeMs: -1, size: -1, ino: -1, symbols }, MAX_FILE_INDEX_ENTRIES);
      return symbols;
    }
    try {
      const st = fs.statSync(asmFile);
      if (
        hit &&
        hit.openVersion === undefined &&
        hit.mtimeMs === st.mtimeMs &&
        hit.ctimeMs === st.ctimeMs &&
        hit.size === st.size &&
        hit.ino === st.ino
      ) {
        return hit.symbols;
      }
      const symbols = indexAsmDefinitions(fs.readFileSync(asmFile, 'utf-8'));
      lruSet(asmCache, key, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, symbols }, MAX_FILE_INDEX_ENTRIES);
      return symbols;
    } catch {
      asmCache.delete(key);
      return new Map();
    }
  };

  // invalidate per-project scan caches whenever the project/source set changes
  // (fall back to onDidChange when a lightweight test stub omits onDidChangeProjects)
  const storeSub =
    typeof store.onDidChangeProjects === 'function'
      ? store.onDidChangeProjects((ev) => {
          if (!ev || ev.all || !ev.roots?.length) {
            projCache.clear();
            return;
          }
          const live = new Set(store.all);
          const dirty = new Set(ev.roots.map((r) => foldPathOnPlatform(path.resolve(r))));
          for (const p of [...projCache.keys()]) {
            if (!live.has(p) || dirty.has(foldPathOnPlatform(path.resolve(p.root)))) projCache.delete(p);
          }
        })
      : typeof store.onDidChange === 'function'
        ? store.onDidChange(() => projCache.clear())
        : undefined;

  // drop open-document entries when their document closes: they must not pin
  // the closed document, and the next lookup reads the file from disk
  const closeSub =
    typeof vscode.workspace?.onDidCloseTextDocument === 'function'
      ? vscode.workspace.onDidCloseTextDocument((doc) => {
          if (doc?.uri?.scheme !== 'file') return;
          const key = foldPathOnPlatform(path.resolve(doc.uri.fsPath));
          ldCache.delete(key);
          asmCache.delete(key);
        })
      : undefined;

  const provider: vscode.DefinitionProvider = {
    async provideDefinition(document, position, token) {
      if (document.uri.scheme !== 'file') return null;
      const docText = document.getText();
      // multi-line /* */ banners (WCH startup headers) must not fire
      // workspace-symbol queries for words inside them (review M3)
      if (isInBlockComment(docText, document.offsetAt(position))) return null;
      const target = extractAsmCursorTarget(document.lineAt(position.line).text, position.character);
      if (!target) return null;

      // the workspace may never have been discovered (lazy activation via
      // onLanguage, the user opened the .S straight away): ownership, .ld
      // and include resolution mean NOTHING on an empty store, so the first
      // F12 AWAITS the lightweight discovery walk (NOT the heavy
      // ensureIntellisenseConfig chain) and then re-checks cancellation
      // (review M1); later queries with a warm store take the fast path
      if (!store.all.length && ensureWorkspaceInit) {
        try {
          await ensureWorkspaceInit();
        } catch {
          // a failed discovery degrades this query (workspace symbols and
          // local labels still work); the next try reruns it
        }
        if (token.isCancellationRequested) return null;
      }

      const fsPath = document.uri.fsPath;
      const proj = pickOwningProject(store, fsPath);
      const nav = proj ? getProjNav(proj) : undefined;
      const files = nav ? nav.files : new Set<string>();
      const asmFiles = nav ? nav.asmFiles : [];

      if (target.kind === 'include') {
        // evaluated per lookup on purpose: `intellisenseArgs` filters missing
        // directories via `dropMissing`, and a directory created later fires no
        // project event (2026-12-11 P3-3 / nit-4)
        const incDirs = proj && nav ? projectIncludeDirs(proj) : [];
        const resolved = resolveIncludeFile(target.spec, fsPath, incDirs);
        return resolved ? new vscode.Location(vscode.Uri.file(resolved), new vscode.Position(0, 0)) : null;
      }

      const localHits = findLocalAsmDefinitions(docText, target, position.line, position.character);
      if (target.kind === 'numeric-label') {
        return localHits.map((h) => new vscode.Location(document.uri, new vscode.Position(h.line, h.col)));
      }

      const locations: vscode.Location[] = [];

      const rawSymbols =
        (await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
          'vscode.executeWorkspaceSymbolProvider',
          target.name
        )) ?? [];
      if (token.isCancellationRequested) return null;

      const candidates: WorkspaceSymbolCandidate[] = rawSymbols
        .filter((s) => s.location?.uri.scheme === 'file')
        .map((s) => ({
          name: s.name,
          file: s.location.uri.fsPath,
          line: s.location.range.start.line,
          col: s.location.range.start.character,
          kindTag:
            s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method
              ? 'function'
              : s.kind === vscode.SymbolKind.Variable || s.kind === vscode.SymbolKind.Constant
                ? 'variable'
                : 'other',
        }));

      const ranked = rankWorkspaceSymbolCandidates(candidates, target.name, {
        currentFile: fsPath,
        currentLine: position.line,
        projectFiles: files,
        projectRoot: proj?.root,
      });
      for (const r of ranked) {
        locations.push(new vscode.Location(vscode.Uri.file(r.file), new vscode.Position(r.line, r.col)));
      }

      if (proj && nav) {
        for (const ld of getProjLdFiles(proj, nav)) {
          const hit = getLdSymbols(ld).get(target.name);
          if (hit) locations.push(new vscode.Location(vscode.Uri.file(ld), new vscode.Position(hit.line, hit.col)));
        }
      }

      for (const h of localHits) {
        locations.push(new vscode.Location(document.uri, new vscode.Position(h.line, h.col)));
      }

      const curKey = foldPathOnPlatform(path.resolve(fsPath));
      for (const otherAsm of asmFiles) {
        if (foldPathOnPlatform(otherAsm) === curKey) continue;
        const hits = getSiblingAsmSymbols(otherAsm).get(target.name);
        if (!hits) continue;
        for (const h of hits) {
          locations.push(new vscode.Location(vscode.Uri.file(otherAsm), new vscode.Position(h.line, h.col)));
        }
      }

      return locations.length ? locations : null;
    },
  };

  const reg = vscode.languages.registerDefinitionProvider({ language: ASM_LANGUAGE_ID, scheme: 'file' }, provider);
  return {
    dispose: () => {
      reg.dispose();
      storeSub?.dispose();
      closeSub?.dispose();
      projCache.clear();
      ldCache.clear();
      asmCache.clear();
    },
  };
}
