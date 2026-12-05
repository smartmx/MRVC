/**
 * CMake export commands (MRS2 exportAsCMake / generateCMakeList):
 *  - Generate CMakeLists File: write CMakeLists.txt into the project root
 *    and open it (MRS2 opens the file after generating too).
 *  - Export As CMake Project: assemble a portable copy in a user-chosen
 *    folder — CMakeLists.txt + every project file except build outputs and
 *    MRS metadata, linked-folder targets copied in under their link names —
 *    so the folder builds with cmake alone on any machine.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ProjectStore, MrsProject, getInstall, msg } from './projects';
import { buildCMakeContent, safeExportDirName, CmakeBuild } from '../core/cmake';
import { Cproject, foldPathOnPlatform } from '../core/cproject';
import { t } from '../core/i18n';

async function pickProject(store: ProjectStore, item?: unknown): Promise<MrsProject | undefined> {
  const proj = (item as { project?: MrsProject } | undefined)?.project;
  if (proj) return proj;
  if (store.active) return store.active;
  if (!store.all.length) return undefined;
  const pick = await vscode.window.showQuickPick(
    store.all.map((p) => ({ label: p.projectName, description: p.root, project: p })),
    { placeHolder: t('pickProject') }
  );
  return pick?.project;
}

export async function generateCMakeListCmd(store: ProjectStore, item?: unknown): Promise<void> {
  const project = await pickProject(store, item);
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  const install = getInstall();
  const tc = project.toolchain(install, 'auto');
  if (!tc) {
    vscode.window.showErrorMessage(t('cmakeNoToolchain'));
    return;
  }
  const file = path.join(project.root, 'CMakeLists.txt');
  // same confirm as the export path below: a hand-maintained CMakeLists.txt
  // in the project root must not be silently overwritten
  if (fs.existsSync(file)) {
    const overwrite = await vscode.window.showWarningMessage(t('cmakeExists', 'CMakeLists.txt'), { modal: true }, t('overwrite'));
    if (overwrite !== t('overwrite')) return;
  }
  try {
    project.reload();
    const built = buildCMakeContent(project.cproject, tc, file, { forExport: false });
    void store; // store unused today; kept for symmetry with other commands
    await vscode.window.showTextDocument(vscode.Uri.file(built.file), { preview: true });
    vscode.window.showInformationMessage(t('cmakeGenerated', built.sourceCount, built.includeCount));
  } catch (e) {
    vscode.window.showErrorMessage(t('cmakeGenFailed', msg(e)));
  }
}

/** directories never copied into an export at ANY depth: VCS/MRS/build
 * metadata. Every entry except CMakeFiles is a dot-directory and would be
 * skipped by that rule alone; listing them keeps the set aligned with
 * scanSources' SKIP_DIRS. build outputs named `obj`/`build` are NOT
 * special: scanSources scans nested `src/obj`/`src/build` source trees, so
 * the export must copy them too — the root-level output directories are
 * the configuration names (round16 P3 item 61). */
const EXPORT_SKIP = new Set(['.settings', '.vscode', '.mrs', 'CMakeFiles']);

/** self-copy guard for ONE entry (round39 P3): the folded path comparison
 * costs no syscalls; only a DIRECTORY or a symlink/junction can alias the
 * export dir, so the realpath fallback is gated on those — plain files
 * never touch the filesystem twice per entry any more. (A Windows junction
 * reports isDirectory()===false + isSymbolicLink()===true, so both checks
 * are required — round40.) */
function entryIsSkipped(s: string, entry: fs.Dirent, skipKey: string, skipReal: string | undefined): boolean {
  if (foldPathOnPlatform(path.resolve(s)) === skipKey) return true;
  if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !skipReal) return false;
  try {
    return foldPathOnPlatform(fs.realpathSync.native(s)) === skipReal;
  } catch {
    return false;
  }
}

/** configuration output directory names of a linked folder when its target
 * is itself a CDT/MRS project root (same rule as scan.ts' linked walk:
 * a linked `.cproject` project's output directories are not sources). */
function linkedConfigNames(target: string): string[] {
  if (!fs.existsSync(path.join(target, '.cproject'))) return [];
  try {
    return Cproject.load(target, { repairProject: false }).configurationNames;
  } catch {
    return [];
  }
}

/**
 * Copy the project (or a linked target) into the export. The filter must
 * match scanSources so every SRC_FILES entry has its file in the export
 * (round16 P3 item 61):
 *  - dot DIRECTORIES and fixed metadata names are skipped at any depth;
 *    dot FILES are sources (`.hidden.c`) and are copied;
 *  - at the WALK ROOT only, every configuration/output directory
 *    (`rootSkipNames`: `cp.configurationNames` for the project tree, the
 *    linked project's own configurations for a linked copy) is skipped by
 *    folded name AND by realpath, so a junction/symlink alias of an output
 *    tree cannot leak stale build products into the export.
 */
function copyTree(src: string, dst: string, skipDir?: string, rootSkipNames?: Iterable<string>): void {
  // the skip identity is resolved ONCE per export, not once per entry
  const skipKey = skipDir ? foldPathOnPlatform(path.resolve(skipDir)) : undefined;
  let skipReal: string | undefined;
  if (skipDir) {
    try {
      skipReal = foldPathOnPlatform(fs.realpathSync.native(skipDir));
    } catch {
      skipReal = undefined;
    }
  }
  // root-level output directories: resolved names + physical identities
  const rootSkipKeys = new Set<string>();
  const rootSkipReals = new Set<string>();
  for (const name of rootSkipNames ?? []) {
    if (!name) continue;
    const abs = path.resolve(src, name);
    rootSkipKeys.add(foldPathOnPlatform(abs));
    try {
      rootSkipReals.add(foldPathOnPlatform(fs.realpathSync.native(abs)));
    } catch {
      /* this configuration has no output directory on disk yet */
    }
  }
  const walk = (dir: string, out: string): void => {
    const atRoot = dir === src;
    fs.mkdirSync(out, { recursive: true });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const s = path.join(dir, entry.name);
      // export target chosen INSIDE the project: never copy it into itself
      // (the partially-filled export dir would recurse into a nested,
      // incomplete copy of itself)
      if (skipKey && entryIsSkipped(s, entry, skipKey, skipReal)) continue;
      // an alias (junction/symlink) of a root-level output directory
      if (atRoot && rootSkipReals.size && (entry.isDirectory() || entry.isSymbolicLink())) {
        try {
          if (rootSkipReals.has(foldPathOnPlatform(fs.realpathSync.native(s)))) continue;
        } catch {
          /* dangling link — fall through to the ordinary handling */
        }
      }
      const d = path.join(out, entry.name);
      if (entry.isSymbolicLink()) {
        // an export is a portable COPY: never reproduce links/junctions (a
        // dot-named junction to a directory used to abort the whole export
        // with EPERM/EISDIR — round16 follow-up)
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || EXPORT_SKIP.has(entry.name)) continue;
        if (atRoot && rootSkipKeys.size && rootSkipKeys.has(foldPathOnPlatform(path.resolve(s)))) continue;
        walk(s, d);
      } else {
        // MRS project metadata would make the export itself look like an MRS
        // project to discovery/scan (round16 follow-up)
        const lower = entry.name.toLowerCase();
        if (lower === '.project' || lower === '.cproject' || lower.endsWith('.wvproj')) continue;
        fs.copyFileSync(s, d);
      }
    }
  };
  walk(src, dst);
}

/** a .project link name becomes a path segment inside the export folder —
 * the validator lives in core/projectFile.ts since round18 P2-4 (one
 * definition guards addLinkedFolder writes, the MCP tool and this export);
 * re-exported for tools/cmake-test.js */
import { isSafeLinkName } from '../core/projectFile';
export { isSafeLinkName };

export { copyTree }; // re-exported for tools/cmake-test.js

/** copy every linked-folder target into the export under its link name.
 * The export dir may sit INSIDE a link target (the user picks any folder):
 * skip it exactly like the project-root copy does, or the copy recurses
 * into itself and nests until the path length explodes. A linked target
 * that is itself an MRS project contributes no output directories
 * (`<target>/<configurationName>`), matching the scan's linked walk. */
export function copyLinkedFolders(linkedFolders: Map<string, string>, dst: string): void {
  for (const [name, target] of linkedFolders) {
    if (!isSafeLinkName(name)) continue;
    if (fs.existsSync(target)) copyTree(target, path.join(dst, name), path.resolve(dst), linkedConfigNames(target));
  }
}

/** recursive copy of one -L search directory (no links: an export is a
 * portable copy, exactly like copyTree's rule). `skipDir` is the export root:
 * a -L directory that CONTAINS the export destination must not copy the
 * partially-filled export into itself. */
function copyInputTree(src: string, dst: string, skipDir?: string): void {
  const skipKey = skipDir ? foldPathOnPlatform(path.resolve(skipDir)) : undefined;
  let skipReal: string | undefined;
  if (skipDir) {
    try {
      skipReal = foldPathOnPlatform(fs.realpathSync.native(skipDir));
    } catch {
      skipReal = undefined;
    }
  }
  const walk = (dir: string, out: string): void => {
    fs.mkdirSync(out, { recursive: true });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const s = path.join(dir, entry.name);
      if (skipKey && entryIsSkipped(s, entry, skipKey, skipReal)) continue;
      const d = path.join(out, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(s, d);
      else fs.copyFileSync(s, d);
    }
  };
  walk(src, dst);
}

/** Copy the link inputs the generated CMakeLists references but the tree /
 * linked-folder copies SKIPPED — a USER_OBJ, -T linker script or -L search
 * directory stored inside a configuration output directory (the export
 * filter omits `<config>/`). Only missing entries are copied; a containment
 * check keeps a hand-edited spelling from escaping the export folder
 * (round16 follow-up). */
export function copyExportInputs(inputs: CmakeBuild['exportInputs'], dst: string): void {
  const root = path.resolve(dst);
  for (const input of inputs ?? []) {
    const target = path.resolve(root, ...input.rel.split('/'));
    if (target === root || !target.startsWith(root + path.sep)) continue;
    if (fs.existsSync(target)) continue;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (input.dir) copyInputTree(input.src, target, root);
      else fs.copyFileSync(input.src, target);
    } catch {
      /* missing/unreadable input: the CMake build reports it by path */
    }
  }
}

export async function exportAsCMakeCmd(store: ProjectStore, item?: unknown): Promise<void> {
  const project = await pickProject(store, item);
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  const install = getInstall();
  const tc = project.toolchain(install, 'auto');
  if (!tc) {
    vscode.window.showErrorMessage(t('cmakeNoToolchain'));
    return;
  }
  const out = await vscode.window.showOpenDialog({
    title: t('cmakeExportTitle', project.projectName),
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: t('cmakeExportHere'),
  });
  if (!out?.length) return;

  const safeName = safeExportDirName(project.projectName);
  if (!safeName) {
    vscode.window.showErrorMessage(t('cmakeBadName', project.projectName));
    return;
  }
  const dirName = `${safeName}_cmake`;
  const outRoot = path.resolve(out[0].fsPath);
  const dst = path.resolve(outRoot, dirName);
  // belt-and-braces containment: even if the name check above missed a
  // platform-specific separator, the export must stay one level below the
  // folder the user chose (never let it address the chosen folder itself)
  if (path.dirname(dst) !== outRoot) {
    vscode.window.showErrorMessage(t('cmakeBadName', project.projectName));
    return;
  }
  if (fs.existsSync(dst)) {
    const overwrite = await vscode.window.showWarningMessage(t('cmakeExists', dirName), { modal: true }, t('overwrite'));
    if (overwrite !== t('overwrite')) return;
  }

  // reload/copy/generate run under one error net: a broken .cproject or an
  // unreadable source must surface as a message, not an unhandled rejection
  // (same discipline as generateCMakeListCmd above)
  try {
    project.reload();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('cmakeProgress', project.projectName), cancellable: false },
      async () => {
        fs.rmSync(dst, { recursive: true, force: true });
        fs.mkdirSync(dst, { recursive: true });
        // 1. project files (skip outputs/metadata), 2. portable CMakeLists,
        //    3. linked folder targets copied under their link names so
        //    relative includes still resolve. Order matters: a project that
        //    ever ran "Generate CMakeLists File" carries an in-place
        //    CMakeLists.txt full of this machine's absolute paths —copying
        //    first and generating after keeps the portable version from being
        //    overwritten by it. The root-level configuration output
        //    directories (`Debug/`, `obj/`, … — one per configuration) are
        //    skipped by name; everything scanSources scans is copied.
        copyTree(project.root, dst, path.resolve(dst), project.cproject.configurationNames);
        const built = buildCMakeContent(project.cproject, tc, path.join(dst, 'CMakeLists.txt'), { forExport: true });
        copyLinkedFolders(project.cproject.linkedFolders, dst);
        copyExportInputs(built.exportInputs, dst);
      }
    );
  } catch (e) {
    vscode.window.showErrorMessage(t('cmakeGenFailed', msg(e)));
    return;
  }
  store.setActive(project);
  const open = await vscode.window.showInformationMessage(t('cmakeExported', dst), t('cmakeOpenFolder'));
  if (open === t('cmakeOpenFolder')) void vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(dst));
}
