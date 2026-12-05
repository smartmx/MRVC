/**
 * MCP server export — the pure decision + file layer (0.3.7, user request).
 *
 * The bundled server lives at <extension>/mcp/mcp-server.js, and VS Code
 * installs every extension version in its OWN folder — an MCP client
 * configured with that path stops finding the server on the next upgrade.
 * "Export AI MCP Server" copies the server to a folder the user owns, in the
 * layout the bundle resolves from at run time:
 *
 *   <dest>/mcp-server.js
 *   <dest>/package.json             marker: name mrvc-mcp-server + version +
 *                                   provenance + install paths + gen pin
 *   <dest>/README.md               client config + upgrade guide (Chinese)
 *   <dest>/mrvc-skills/...          bundled mrvc-skills (when present in ext)
 *   <dest>/node_modules/koffi/...   POSIX only — the FFI runtime of the
 *                                   hardware bridge (Windows drives the WCH
 *                                   library through P/Invoke and needs none)
 *
 * The bundle reads its version from the package.json BESIDE it and loads
 * koffi through the bare require('koffi'); both resolve inside <dest>.
 *
 * Writes use temp + rename and are additive: a byte-identical file is
 * skipped, so a re-export over a running client neither observes a
 * half-written file nor leaves the folder half-deleted. Exports serialize per
 * destination with `.mrvc-export.lock` (placed at the destination's real
 * path). The one removal is the skill-file prune before committing the
 * marker: files the PREVIOUS export recorded (`mrvc.skillFiles`) that this
 * one no longer carries — never an unrecorded file, never through a link.
 * The marker is the commit marker and is written after the payload and the
 * prune (the README, which states the version, follows the marker), so a
 * failed export never leaves a new-version marker over an old bundle or a
 * README claiming a version the marker does not.
 */
import * as fs from 'fs';
import * as path from 'path';
import { foldPathOnPlatform } from './cproject';
import { tryAcquireLinkLock } from './linkLock';
import { MrsInstall, selectInstall } from './toolchain';

/** package name of the marker the export writes (and the server looks for) */
export const MCP_EXPORT_PACKAGE_NAME = 'mrvc-mcp-server';
/** the subfolder ALWAYS created under the picked folder (user request: one
 *  obviously-named folder for the export, never loose files). Picking a
 *  folder that is itself named mrvc-mcp uses it directly — no nesting. */
export const MCP_EXPORT_SUBDIR = 'mrvc-mcp';
export const MCP_SERVER_FILE = 'mcp-server.js';
export const MCP_SKILL_DIR = 'mrvc-skills';

/** the export serialization lock file inside the destination */
const EXPORT_LOCK_FILE = '.mrvc-export.lock';
/** lease of the export lock: exports run FULLY SYNCHRONOUSLY, so the
 *  linkLock renewal interval cannot fire inside them — the holder renews the
 *  lease explicitly at phase boundaries, and a long single phase must not
 *  expire while it runs (round16 P3 #36) */
const EXPORT_LOCK_LEASE_MS = 30 * 60 * 1000;
/** explicit renewals inside long copy/prune loops: one per this many files */
const EXPORT_RENEW_EVERY = 16;

/** a confirmation the destination state needs INSIDE the export lock but the
 *  caller had not obtained (yet): nothing was written; the caller re-confirms
 *  with the user and retries with the matching `McpExportConsent`
 *  (round16 P3 #38). */
export interface McpExportConfirmation {
  kind: 'foreign' | 'downgrade';
  /** the marker version standing in the destination now (downgrade only) */
  version?: string;
}

/** what the user confirmed BEFORE the export ran. The export re-checks the
 *  state inside its lock and only honours consent that still matches it. */
export interface McpExportConsent {
  /** exporting into a non-empty folder that is not a previous export */
  foreign?: boolean;
  /** the exact marker version the user was shown when confirming a
   *  downgrade — a different version found under the lock re-asks */
  downgradeVersion?: string;
}

function collectSkillFiles(extRoot: string): McpExportFile[] {
  const skillRoot = path.join(extRoot, MCP_SKILL_DIR);
  try {
    const lst = fs.lstatSync(skillRoot);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return [];
  } catch {
    return [];
  }
  const out: McpExportFile[] = [];
  const walk = (dir: string, relBase: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === '__pycache__' || e.name.endsWith('.pyc') || e.name.endsWith('.pyo')) continue;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const rel = relBase ? path.join(relBase, e.name) : e.name;
      if (e.isDirectory()) {
        walk(full, rel);
      } else if (e.isFile()) {
        out.push({ src: full, rel: path.join(MCP_SKILL_DIR, rel) });
      }
    }
  };
  walk(skillRoot, '');
  return out;
}

/** koffi files an export carries besides the prebuilds: the JS entry, its
 *  loader, the package manifest and the licence (the .d.ts is compile-time
 *  only and stays behind) */
const KOFFI_FILES = ['package.json', 'index.js', 'indirect.js', 'LICENSE.txt'];

export interface McpExportFile {
  /** absolute source path inside the extension */
  src: string;
  /** path relative to the export folder (native separators) */
  rel: string;
}

export interface McpExportPlan {
  files: McpExportFile[];
  /** extension version stamped into the marker */
  version: string;
  /** the extension installation this export came from (traceability) */
  exportedFrom: string;
  /** the MRS install locations the exporting VS Code had configured — the
   *  headless copy cannot read VS Code settings, so the marker carries them
   *  and the server falls back to them when the conventional locations hold
   *  no install (explicit paths stay strict) */
  installPaths?: McpExportInstallPaths;
  /** the exporting VS Code's `mrvc.mrsVersion` generation pin ('auto' |
   *  'mrs2' | 'mrs3') — without it a copy exported from an MRS2-pinned
   *  machine silently builds with the MRS3 toolchain when both installs are
   *  present (0.3.7 round3 P2.1) */
  mrsVersion?: McpExportVersionPin;
}

export type McpExportVersionPin = 'auto' | 'mrs2' | 'mrs3';

/** the MRS install locations, as the exporting VS Code's settings held them */
export interface McpExportInstallPaths {
  mrs2?: string;
  mrs3?: string;
  toolchainOnly?: string;
}

export type McpExportPlanResult = { ok: true; plan: McpExportPlan } | { ok: false; error: 'no-server' | 'no-manifest' };

/**
 * Collect what an export of this extension carries. `platform` is the host
 * the exported server will run on (a seam: tests pass other values);
 * `installPaths` are the MRS install locations configured in the exporting
 * VS Code (the headless copy cannot read those settings itself).
 */
export function planMcpExport(
  extRoot: string,
  platform: NodeJS.Platform = process.platform,
  installPaths?: McpExportInstallPaths,
  mrsVersion?: string
): McpExportPlanResult {
  const server = path.join(extRoot, 'mcp', MCP_SERVER_FILE);
  if (!fs.existsSync(server)) return { ok: false, error: 'no-server' };
  let version = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version) version = pkg.version;
  } catch {
    // reported below — the marker must carry a version
  }
  if (!version) return { ok: false, error: 'no-manifest' };

  const files: McpExportFile[] = [{ src: server, rel: MCP_SERVER_FILE }];
  // koffi is the POSIX transport of the hardware bridge only — the Windows
  // bridge is P/Invoke and the vsix ships no win32 prebuild at all
  if (platform !== 'win32') {
    const koffiRoot = path.join(extRoot, 'vendor-ffi', 'node_modules', 'koffi');
    const add = (rel: string): void => {
      const src = path.join(koffiRoot, rel);
      if (fs.existsSync(src)) files.push({ src, rel: path.join('node_modules', 'koffi', rel) });
    };
    for (const f of KOFFI_FILES) add(f);
    // every prebuild present: an installed extension holds exactly the set
    // the vsix ships, so the export mirrors it without a hard-coded list
    const prebuilds = path.join(koffiRoot, 'build', 'koffi');
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(prebuilds, { withFileTypes: true });
    } catch {
      // no prebuilds in this installation — nothing to add
    }
    for (const e of entries) {
      if (e.isDirectory()) add(path.join('build', 'koffi', e.name, 'koffi.node'));
    }
  }
  files.push(...collectSkillFiles(extRoot));
  const clean: McpExportInstallPaths = {};
  for (const [k, v] of Object.entries(installPaths ?? {})) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s) clean[k as keyof McpExportInstallPaths] = s;
  }
  const hasPaths = Object.keys(clean).length > 0;
  // only a real generation pin travels — anything else means 'auto'
  const pin: McpExportVersionPin | undefined =
    mrsVersion === 'mrs2' || mrsVersion === 'mrs3' || mrsVersion === 'auto' ? mrsVersion : undefined;
  return {
    ok: true,
    plan: {
      files,
      version,
      exportedFrom: extRoot,
      ...(hasPaths ? { installPaths: clean } : {}),
      ...(pin ? { mrsVersion: pin } : {}),
    },
  };
}

export type McpExportDestMode = 'fresh' | 'update' | 'foreign';

export interface McpExportDest {
  dir: string;
  mode: McpExportDestMode;
  /** version the EXISTING export at dir carries (its marker package.json) —
   *  set only in 'update' mode; the caller uses it to report old→new and to
   *  catch a downgrade (0.3.7: version carried per export, user request) */
  version?: string;
}

/** the export's own marker package.json in dir, when present (the whole
 *  parsed document, name-checked; undefined when absent/unparsable) */
function readMarker(dir: string): (Record<string, unknown> & { version?: string }) | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (!pkg || pkg.name !== MCP_EXPORT_PACKAGE_NAME) return undefined;
    return { ...pkg, version: typeof pkg.version === 'string' ? pkg.version : undefined };
  } catch {
    return undefined;
  }
}

function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function classify(dir: string): McpExportDest {
  const marker = readMarker(dir);
  if (marker) return { dir, mode: 'update', version: marker.version };
  // a missing directory (the dialog only returns existing folders, but the
  // picked path may vanish before the write) behaves like an empty one
  if (!fs.existsSync(dir) || isEmptyDir(dir)) return { dir, mode: 'fresh' };
  return { dir, mode: 'foreign' };
}

/**
 * Where the files land for the folder the user picked — ALWAYS the mrvc-mcp
 * subfolder of it (0.3.7, user request: the export is one obviously-named
 * folder, never loose files beside the user's own content; the client config
 * points there and stays stable across re-exports to the same place). That
 * subfolder is classified in turn, so a previous export is updated in place
 * and a foreign one comes back as 'foreign' for the caller to confirm.
 *
 * Exception: picking a folder that is ITSELF called mrvc-mcp (case-folded on
 * Windows) uses it directly — otherwise re-exporting at an existing export
 * location (or at any previous version's folder with that name) would nest
 * a second mrvc-mcp inside it.
 */
export function resolveMcpExportDest(picked: string): McpExportDest {
  if (foldPathOnPlatform(path.basename(picked)) === MCP_EXPORT_SUBDIR) return classify(picked);
  return classify(path.join(picked, MCP_EXPORT_SUBDIR));
}

/** compare two dotted versions numerically per segment ('0.3.9' < '0.3.10').
 *  Missing segments count as 0, so '1.0' === '1.0.0'; non-numeric segments
 *  count as 0 too — the marker only ever carries the extension's own
 *  numeric version, this exists to catch a DOWNGRADE (round: user request). */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = a.split('.').map((p) => parseInt(p, 10));
  const pb = b.split('.').map((p) => parseInt(p, 10));
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** physical location of a path that may not exist yet: the nearest EXISTING
 *  ancestor is resolved through symlinks/junctions and the missing tail is
 *  re-appended (an export destination usually does not exist yet) */
function physicalPath(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** true when `child` is `parent` itself or lies underneath it — by PHYSICAL
 *  location (symlinks/junctions resolved on both sides: a junction that
 *  points into the installation must not slip the export past the guard —
 *  0.3.7 round1 P3.4), case-folded on Windows */
export function isInsideDir(child: string, parent: string): boolean {
  const c = foldPathOnPlatform(physicalPath(child));
  const p = foldPathOnPlatform(physicalPath(parent));
  return c === p || c.startsWith(p + path.sep);
}

export interface McpExportApplyResult {
  /** files created or rewritten */
  written: number;
  /** files already byte-identical (untouched) */
  skipped: number;
  /** pre-existing untracked files preserved on first upgrade from a marker without mrvc.skillFiles */
  legacyUntrackedSkillFiles?: string[];
  /** the version the destination's marker carried when the export ran (for
   *  the old→new message); undefined for a fresh destination */
  previousVersion?: string;
  /** nothing was written: the destination changed since the caller's
   *  pre-check. Re-confirm with the user and retry with `consent`. */
  confirmationRequired?: McpExportConfirmation;
}

/** true when the file on disk holds exactly these bytes */
function sameBytes(file: string, bytes: Buffer): boolean {
  try {
    if (fs.statSync(file).size !== bytes.length) return false;
    return fs.readFileSync(file).equals(bytes);
  } catch {
    return false;
  }
}

function sanitizeRecordedSkillFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item || item.includes('\0')) continue;
    const norm = item.split('\\').join('/');
    if (!norm.startsWith(`${MCP_SKILL_DIR}/`)) continue;
    const segs = norm.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..')) continue;
    out.push(norm);
  }
  return out;
}

/** whether a plan entry lands in the skills folder: by its first path
 *  segment, case-folded where the filesystem is. A `MRVC-Skills/…` entry is
 *  written into `mrvc-skills/` on Windows, so it has to count as kept there
 *  — otherwise the prune deletes what the export has just written. Only a
 *  hand-made plan spells the folder that way (the plan builder uses the
 *  constant), which is why this is a guard rather than a feature. `rel` uses
 *  forward slashes. */
function inSkillsDir(rel: string): boolean {
  return foldPathOnPlatform(rel.split('/')[0]) === foldPathOnPlatform(MCP_SKILL_DIR);
}

/** lstat every path component from `root` (inclusive) down to `target`: the
 *  directories on the way must be REAL directories and the last element a real
 *  directory (`leafIsDir`) or a real regular file — never a symbolic link or
 *  junction. A link anywhere in the chain means `unlinkSync` / `rmdirSync`
 *  would act INSIDE its target, i.e. outside the export (round15 P2 #7). */
function plainChain(root: string, target: string, leafIsDir: boolean): boolean {
  try {
    let st = fs.lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const segments = path.relative(root, target).split(path.sep).filter(Boolean);
    let cur = root;
    for (let i = 0; i < segments.length; i++) {
      cur = path.join(cur, segments[i]);
      st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      const leaf = i === segments.length - 1;
      if (leaf ? (leafIsDir ? !st.isDirectory() : !st.isFile()) : !st.isDirectory()) return false;
    }
    return segments.length > 0;
  } catch {
    return false; // missing — nothing to act on
  }
}

/** strictly below `root` by lexical path (both are built from the same
 *  constant directory name, so their spelling agrees) */
function strictlyUnder(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** physical identity of a file: volume + inode, exact (bigint — NTFS file
 *  ids do not always fit a double). undefined when the volume numbers its
 *  files 0 (FAT, some FUSE drivers): such an "identity" fits every file. */
function fileId(file: string): string | undefined {
  try {
    const st = fs.statSync(file, { bigint: true });
    return st.ino === 0n ? undefined : `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

function collectKeptSkillIdentities(
  destDir: string,
  nextSkillFiles: string[]
): { nextSet: Set<string>; nextReal: Set<string>; nextIds: Set<string> } {
  const nextSet = new Set(nextSkillFiles);
  const nextReal = new Set<string>();
  const nextIds = new Set<string>();
  for (const rel of nextSkillFiles) {
    const file = path.resolve(destDir, rel);
    try {
      nextReal.add(fs.realpathSync.native(file));
    } catch {
      // not written — nothing to protect
    }
    const id = fileId(file);
    if (id) nextIds.add(id);
  }
  return { nextSet, nextReal, nextIds };
}

function scanLegacyUntrackedSkillFiles(
  destDir: string,
  nextSet: Set<string>,
  nextReal: Set<string>,
  nextIds: Set<string>,
  renew?: () => void
): string[] {
  const skillRoot = path.resolve(destDir, MCP_SKILL_DIR);
  try {
    const lst = fs.lstatSync(skillRoot);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return [];
  } catch {
    return [];
  }
  const skillReal = foldPathOnPlatform(physicalPath(skillRoot)) + path.sep;
  const untracked: string[] = [];
  let processed = 0;
  const walk = (dir: string, relBase: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return;
    }
    for (const e of entries) {
      if (renew && ++processed % EXPORT_RENEW_EVERY === 0) renew();
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const relPosix = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!strictlyUnder(skillRoot, full) || !plainChain(skillRoot, full, true)) continue;
        walk(full, relPosix);
      } else if (e.isFile()) {
        const rel = `${MCP_SKILL_DIR}/${relPosix}`;
        if (nextSet.has(rel)) continue;
        if (!strictlyUnder(skillRoot, full) || !plainChain(skillRoot, full, false)) continue;
        let real: string;
        try {
          real = fs.realpathSync.native(full);
        } catch {
          continue;
        }
        if (!foldPathOnPlatform(real).startsWith(skillReal)) continue;
        const id = fileId(full);
        if (nextReal.has(real) || (id !== undefined && nextIds.has(id))) continue;
        untracked.push(rel);
      }
    }
  };
  walk(skillRoot, '');
  return untracked;
}

function pruneStaleSkillFiles(
  destDir: string,
  prevSkillFiles: string[],
  nextSet: Set<string>,
  nextReal: Set<string>,
  nextIds: Set<string>,
  renew?: () => void
): void {
  const skillRoot = path.resolve(destDir, MCP_SKILL_DIR);
  const skillReal = foldPathOnPlatform(physicalPath(skillRoot)) + path.sep;
  const removedDirs = new Set<string>();
  const failedRemovals: Array<{ rel: string; error: string }> = [];
  let processed = 0;
  for (const rel of prevSkillFiles) {
    if (renew && ++processed % EXPORT_RENEW_EVERY === 0) renew();
    if (nextSet.has(rel)) continue;
    const abs = path.resolve(destDir, rel);
    // inside the skills root, a real regular file reached through real
    // directories only — never through a junction/symlink (round15 P2 #7).
    // Residual, same as output.ts: with plain Node path APIs a directory
    // swapped for a link between this check and unlinkSync cannot be excluded.
    if (!strictlyUnder(skillRoot, abs) || !plainChain(skillRoot, abs, false)) continue;
    let real: string;
    try {
      real = fs.realpathSync.native(abs);
    } catch {
      continue; // vanished
    }
    // and PHYSICALLY inside it, whatever spelling the record used
    if (!foldPathOnPlatform(real).startsWith(skillReal)) continue;
    const id = fileId(abs);
    if (nextReal.has(real) || (id !== undefined && nextIds.has(id))) continue; // the new export keeps this very file under its new spelling
    try {
      fs.unlinkSync(abs);
      for (let dir = path.dirname(abs); strictlyUnder(skillRoot, dir); dir = path.dirname(dir)) {
        removedDirs.add(dir);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        for (let dir = path.dirname(abs); strictlyUnder(skillRoot, dir); dir = path.dirname(dir)) {
          removedDirs.add(dir);
        }
        continue;
      }
      failedRemovals.push({ rel, error: e instanceof Error ? e.message : String(e) });
    }
  }
  for (const d of [...removedDirs].sort((a, b) => b.length - a.length)) {
    if (!plainChain(skillRoot, d, true)) continue;
    try {
      fs.rmdirSync(d); // empty only — a directory holding anything else refuses
    } catch {
      // Non-empty (e.g. holds user files) or absent; leave untouched.
    }
  }
  if (failedRemovals.length) {
    const list = failedRemovals.map((f) => `${f.rel} (${f.error})`).join('; ');
    throw new Error(`failed to prune stale skill file(s) before committing marker: ${list}`);
  }
}

/**
 * Write the export into destDir. Temp + rename and additive — see the header.
 * Throws on the first file that cannot be written (a locked native module,
 * a read-only folder) or if stale skill pruning fails. Serialized at the
 * destination's REAL path with `.mrvc-export.lock` so concurrent exports
 * cannot interleave marker reads and prunes (a junctioned/symlinked export
 * folder is therefore supported — round16 P3 #35).
 *
 * The caller's foreign/downgrade confirmations are re-checked INSIDE the
 * lock (round16 P3 #38): when the destination changed in the meantime the
 * export writes nothing and returns `confirmationRequired` for a fresh
 * confirmation; pass the user's answer back as `consent`.
 */
export function applyMcpExport(plan: McpExportPlan, destDir: string, consent?: McpExportConsent): McpExportApplyResult {
  // Pre-read all payloads BEFORE creating destDir or taking the lock, so an
  // unreadable source throws without touching the destination at all.
  const payloads = plan.files.map((f) => ({ target: path.join(destDir, f.rel), bytes: fs.readFileSync(f.src) }));
  fs.mkdirSync(destDir, { recursive: true });
  // The lock must stand at the PHYSICAL destination when the picked folder is
  // itself a junction/symlink (shared-drive setups; linkLock refuses a
  // symlinked lock directory — round16 P3 #35). A plain directory keeps the
  // caller's spelling: rewriting it to a realpath would make this process's
  // own held-lock registry (keyed by lock path spelling) miss the lock it
  // already holds on an SMB share, where realpath returns a UNC spelling.
  let lockDir = destDir;
  try {
    if (fs.lstatSync(destDir).isSymbolicLink()) lockDir = fs.realpathSync.native(destDir);
  } catch {
    // just created / unreadable: any remaining problem is reported by the lock
  }
  const exportLock = tryAcquireLinkLock({
    lockPath: path.join(lockDir, EXPORT_LOCK_FILE),
    owner: 'mrvc:mcpExport',
    staleMs: EXPORT_LOCK_LEASE_MS,
  });
  if (!exportLock.acquired) {
    if (exportLock.reason === 'symlink') {
      throw new Error(
        `cannot export to "${destDir}": the export lock path is a link (junction/symlink) that cannot be used for locking: ${exportLock.error ?? exportLock.reason}`
      );
    }
    const who = exportLock.owner ? ` (${exportLock.owner}${exportLock.pid ? `, pid ${exportLock.pid}` : ''})` : '';
    const detail = exportLock.error ?? exportLock.reason;
    throw new Error(`another MCP export to "${destDir}" is in progress or lock unavailable${who}: ${detail}`);
  }
  // A synchronous export blocks the renewal interval, so renew explicitly at
  // every phase boundary (and inside long loops) — round16 P3 #36.
  const renew = (): void => exportLock.handle.renew();
  try {
    renew();
    const prevMarker = readMarker(destDir);
    const prevVersion = prevMarker?.version;
    if (prevMarker === undefined) {
      // a non-empty folder that is not a previous export needs the user's
      // explicit confirmation — re-checked here, inside the lock
      const foreign = fs.readdirSync(destDir).some((n) => n !== EXPORT_LOCK_FILE && !n.includes('.mrvc-tmp'));
      if (foreign && !consent?.foreign) {
        return { written: 0, skipped: 0, confirmationRequired: { kind: 'foreign' } };
      }
    } else if (prevVersion && compareVersions(prevVersion, plan.version) > 0 && consent?.downgradeVersion !== prevVersion) {
      // the marker is NEWER than this extension's build — a downgrade; the
      // consent must name the exact version standing under this lock
      return { written: 0, skipped: 0, previousVersion: prevVersion, confirmationRequired: { kind: 'downgrade', version: prevVersion } };
    }
    const prevMrvc = prevMarker?.mrvc as Record<string, unknown> | undefined;
    const hasRecordedSkillFiles = prevMrvc !== undefined && Array.isArray(prevMrvc.skillFiles);
    const prevSkillFiles = sanitizeRecordedSkillFiles(prevMrvc?.skillFiles);
    const nextSkillFiles = plan.files.map((f) => f.rel.split('\\').join('/')).filter(inSkillsDir);
    const marker = JSON.stringify(
      {
        name: MCP_EXPORT_PACKAGE_NAME,
        version: plan.version,
        private: true,
        description: 'MRVC MCP server, exported by the MRVC VS Code extension. Re-export after upgrading the extension (Project Explorer ... > Export AI MCP Server).',
        // provenance + the MRS install locations configured in the exporting
        // VS Code (the headless copy cannot read VS Code settings; tools.ts
        // falls back to installPaths when the conventional locations miss).
        // Keys mirror the settings names — a human reading the marker sees
        // exactly what the extension's settings page holds. mrsVersion is the
        // generation pin: without it a copy exported from an MRS2-pinned
        // machine would auto-pick MRS3 when both installs are present.
        mrvc: {
          exportedFrom: plan.exportedFrom,
          ...(plan.installPaths
            ? {
                installPaths: {
                  ...(plan.installPaths.mrs2 ? { mrs2InstallPath: plan.installPaths.mrs2 } : {}),
                  ...(plan.installPaths.mrs3 ? { mrs3InstallPath: plan.installPaths.mrs3 } : {}),
                  ...(plan.installPaths.toolchainOnly ? { toolchainOnlyPath: plan.installPaths.toolchainOnly } : {}),
                },
              }
            : {}),
          ...(plan.mrsVersion ? { mrsVersion: plan.mrsVersion } : {}),
          ...(nextSkillFiles.length ? { skillFiles: nextSkillFiles } : {}),
        },
      },
      null,
      2
    ) + '\n';
    let written = 0;
    let skipped = 0;
    let sinceRenew = 0;
    const put = (target: string, bytes: Buffer): void => {
      // long payload loops must keep the lease fresh too (round16 P3 #36)
      if (++sinceRenew >= EXPORT_RENEW_EVERY) {
        sinceRenew = 0;
        renew();
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(target) && sameBytes(target, bytes)) {
        skipped++;
        return;
      }
      // temp + rename, never an in-place write: the rename swaps the directory
      // entry atomically, so a reader (the exported server running under an
      // MCP client) can never observe a half-written file — and on POSIX an
      // in-place write over a MAPPED native module (koffi.node loaded by a
      // running client) could corrupt the mapped image. Windows rename over an
      // OPEN file throws instead — the export then reports failure rather than
      // half-updating a running copy.
      const temp = `${target}.${process.pid}.mrvc-tmp`;
      try {
        fs.writeFileSync(temp, bytes);
        fs.renameSync(temp, target);
      } catch (e) {
        try {
          fs.unlinkSync(temp);
        } catch {
          // the temp was never created — nothing to clean
        }
        throw e;
      }
      written++;
    };
    // payload FIRST, prune SECOND, marker THIRD, README LAST — the marker is
    // the commit marker: a failed payload write OR a failed prune leaves the
    // previous marker intact so retrying keeps the previous skillFiles list,
    // and the README (which states the version) only claims the new export
    // after the marker committed (round16 P3 #37).
    for (const p of payloads) put(p.target, p.bytes);
    renew(); // payload phase done
    const hasSkills = plan.files.some((f) => inSkillsDir(f.rel.split('\\').join('/')));
    const readme = [
      '# MRVC MCP 服务器',
      '',
      `本目录由 MRVC 扩展的「导出 AI MCP 服务器」命令生成（扩展版本 ${plan.version}）。`,
      '',
      '## MCP 客户端配置',
      '',
      '```json',
      JSON.stringify({ command: 'node', args: [path.join(destDir, MCP_SERVER_FILE)] }, null, 2),
      '```',
      ...(hasSkills
        ? [
            '',
            '## 附带技能（`mrvc-skills`）',
            '',
            `本目录同时导出了 \`${MCP_SKILL_DIR}/\`（含 \`SKILL.md\`、\`references/\` 与 \`scripts/mrs2.py\`），可将其复制或软链接到 AI 客户端的 skills 目录（如 \`~/.claude/skills/${MCP_SKILL_DIR}\` 或 \`~/.zcode/skills/${MCP_SKILL_DIR}\`）。`,
          ]
        : []),
      '',
      '## 可选环境变量',
      '',
      '- `MRVC_MRS_INSTALL_PATH` — MRS 安装根（未设置时依次尝试惯例位置与本目录 package.json 记录的路径）',
      '- `MRVC_MCP_DEFAULT_ROOT` — `mrvc_discover_projects` 的默认扫描根',
      '',
      '## 升级',
      '',
      'MRVC 扩展更新后，在 Project Explorer 的 `…` 菜单重新执行「导出 AI MCP 服务器」并选择同一位置即可更新本目录（只重写有变化的文件；在写入新标记前仅清理上一次导出记录过、本次已不再附带的 `mrvc-skills/` 文件，其它文件不会被删除）。',
      '',
      `导出来源：${plan.exportedFrom}`,
      '',
    ].join('\n');
    const { nextSet, nextReal, nextIds } = collectKeptSkillIdentities(destDir, nextSkillFiles);
    if (prevSkillFiles.length) pruneStaleSkillFiles(destDir, prevSkillFiles, nextSet, nextReal, nextIds, renew);
    renew(); // prune phase done
    const legacyUntracked =
      prevMarker && !hasRecordedSkillFiles ? scanLegacyUntrackedSkillFiles(destDir, nextSet, nextReal, nextIds, renew) : [];
    renew(); // legacy scan done
    put(path.join(destDir, 'package.json'), Buffer.from(marker, 'utf8'));
    renew(); // marker committed
    put(path.join(destDir, 'README.md'), Buffer.from(readme, 'utf8'));
    return legacyUntracked.length
      ? { written, skipped, previousVersion: prevVersion, legacyUntrackedSkillFiles: legacyUntracked }
      : { written, skipped, previousVersion: prevVersion };
  } finally {
    exportLock.handle.release();
  }
}

/** the stdio server entry every MCP client config embeds under a name of
 *  its own — a plain object, JSON-escaped (Windows backslashes included) */
export function mcpClientConfig(serverPath: string): string {
  return JSON.stringify({ command: 'node', args: [serverPath] }, null, 2);
}

export interface McpExportRecord {
  /** the version the export was made from */
  version?: string;
  /** the extension installation the export came from */
  exportedFrom?: string;
  /** MRS install locations recorded at export time (trimmed; empty strings dropped) */
  installPaths: McpExportInstallPaths;
  /** the exporting VS Code's generation pin ('auto' | 'mrs2' | 'mrs3';
   *  undefined = auto) */
  mrsVersion?: McpExportVersionPin;
}

/** read a folder's export marker (name-checked) as a record: version,
 *  provenance, the recorded MRS install locations and the generation pin.
 *  Undefined for a foreign or missing marker. */
export function readExportRecord(dir: string): McpExportRecord | undefined {
  const marker = readMarker(dir);
  if (!marker) return undefined;
  const block = marker.mrvc;
  const obj = block && typeof block === 'object' ? (block as Record<string, unknown>) : undefined;
  const ip = obj && typeof obj.installPaths === 'object' && obj.installPaths !== null ? (obj.installPaths as Record<string, unknown>) : undefined;
  const pick = (key: string): string | undefined => {
    const v = ip?.[key];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const rawPin = obj?.mrsVersion;
  return {
    version: marker.version,
    exportedFrom: typeof obj?.exportedFrom === 'string' ? obj.exportedFrom : undefined,
    installPaths: { mrs2: pick('mrs2InstallPath'), mrs3: pick('mrs3InstallPath'), toolchainOnly: pick('toolchainOnlyPath') },
    mrsVersion: rawPin === 'mrs2' || rawPin === 'mrs3' || rawPin === 'auto' ? rawPin : undefined,
  };
}

/**
 * The MRS install the RECORDED locations resolve to — the same policy the
 * exporting VS Code applied to its settings (per-generation validation, the
 * SAME `mrvc.mrsVersion` pin, auto preference IDE3 → IDE2 → standalone), so
 * the exported copy behaves like the extension on the machine it was made
 * on. Null when no recorded location validates.
 */
export function installFromRecord(rec: McpExportRecord): MrsInstall | null {
  const ip = rec.installPaths;
  if (!ip.mrs2 && !ip.mrs3 && !ip.toolchainOnly) return null;
  return selectInstall({ mrs2Path: ip.mrs2, mrs3Path: ip.mrs3, toolchainPath: ip.toolchainOnly, version: rec.mrsVersion }).install ?? null;
}
