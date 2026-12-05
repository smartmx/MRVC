/**
 * File management operations for the project tree context menu:
 * new file/folder, copy/paste (internal clipboard), copy path/name,
 * rename, delete, reveal in OS file explorer.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TreeNode } from './tree';
import { nodeLogicPath } from './logicPath';
import { ProjectStore, MrsProject, msg } from './projects';
import { appendRemovedResource, clearRemovedResource, listRemovedResources } from '../core/projectFile';
import { Cproject } from '../core/cproject';
import { MARK_COLORS, setMark, clearMark } from '../core/colorMarks';
import { t } from '../core/i18n';

interface Clip {
  path: string;
}
let clip: Clip | null = null;

/** Directory a paste/new-file operation should target for this node. */
export function targetDir(node: TreeNode): string | undefined {
  if (!node.fsPath) return undefined;
  switch (node.nodeType) {
    case 'folder':
    case 'linkedFolder':
    case 'products':
    case 'outputFolder': // subdirectory of the output dir (0.3.7 disk-faithful listing)
    case 'project':
      return node.fsPath;
    case 'file':
      return path.dirname(node.fsPath);
    default:
      return undefined;
  }
}

function refresh(): void {
  void vscode.commands.executeCommand('mrvc.refreshTree');
}

/** First non-existing "name - copy (n)" variant inside dir. */
function uniqueDest(dir: string, name: string): string {
  const dest = path.join(dir, name);
  if (!fs.existsSync(dest)) return dest;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 100; i++) {
    const candidate = path.join(dir, `${base} - copy${i > 1 ? ` (${i})` : ''}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${dest} - copy`;
}

export async function copyNode(node: TreeNode): Promise<void> {
  if (!node.fsPath) return;
  clip = { path: node.fsPath };
  vscode.window.showInformationMessage(t('copied', path.basename(node.fsPath)));
}

export async function pasteNode(store: ProjectStore, node?: TreeNode): Promise<void> {
  if (!clip) {
    vscode.window.showInformationMessage(t('clipboardEmpty'));
    return;
  }
  const dir = (node && targetDir(node)) ?? store.active?.root;
  if (!dir) return;
  const src = clip.path;
  if (src === dir) return;
  // folded compare (Windows): mixed-case drive letters between Uri.fsPath
  // and readdir results must not bypass the self-paste guard
  const samePath = (a: string, b: string): boolean => ProjectStore.key(a) === ProjectStore.key(b);
  const keyStartsWith = (a: string, b: string): boolean => ProjectStore.key(a).startsWith(ProjectStore.key(b) + path.sep);
  if (samePath(src, dir) || keyStartsWith(dir, src)) {
    vscode.window.showErrorMessage(t('pasteIntoSelf'));
    return;
  }
  const dest = uniqueDest(dir, path.basename(src));
  try {
    fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
  } catch (e) {
    vscode.window.showErrorMessage(t('pasteFailed', msg(e)));
    return;
  }
  refresh();
  vscode.window.showInformationMessage(t('pasted', path.basename(dest)));
}

export async function newFile(node: TreeNode): Promise<void> {
  const dir = targetDir(node);
  if (!dir) return;
  const name = await vscode.window.showInputBox({
    prompt: t('newFileIn', path.basename(dir)),
    placeHolder: t('fileNameHint'),
    validateInput: (v) => (!v || /[\\/:*?"<>|]/.test(v) ? t('invalidNameKey') : undefined),
  });
  if (!name) return;
  const dest = path.join(dir, name);
  try {
    if (fs.existsSync(dest)) {
      vscode.window.showWarningMessage(t('nameExists', name));
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, '', 'utf-8');
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(dest));
    await vscode.window.showTextDocument(doc);
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${msg(e)}`);
  }
  refresh();
}

export async function newFolder(node: TreeNode): Promise<void> {
  const dir = targetDir(node);
  if (!dir) return;
  const name = await vscode.window.showInputBox({
    prompt: t('newFolderIn', path.basename(dir)),
    placeHolder: t('folderName'),
    validateInput: (v) => (!v || /[\\/:*?"<>|]/.test(v) ? t('invalidNameKey') : undefined),
  });
  if (!name) return;
  try {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${msg(e)}`);
    return;
  }
  refresh();
}

export async function copyAbsolutePath(node: TreeNode): Promise<void> {
  if (!node.fsPath) return;
  await vscode.env.clipboard.writeText(node.fsPath);
  vscode.window.setStatusBarMessage(`MRVC: path copied`, 3000);
}

const toPosix = (p: string) => p.split(path.sep).join('/');

/**
 * Copy the CDT "logic path" used in .cproject lists:
 *   project file/folder  -> ${workspace_loc:/${ProjName}/src/Main.c}
 *   linked folder child  -> ${workspace_loc:/${ProjName}/Ld/Link.ld}
 * Paste-ready for include paths, linker scripts, libraries, other objects.
 */
export async function copyProjectRelativePath(node: TreeNode): Promise<void> {
  const fsPath = node.fsPath;
  if (!fsPath) return;
  const proj = node.project;
  if (!proj) {
    vscode.window.showErrorMessage(t('nodeNotInProject'));
    return;
  }
  // logic keying via nodeLogicPath: a root-INTERNAL link and its children key
  // on the LINK name — the physical relative path would paste a CDT path that
  // does not exist (${ProjName}/Shared/... vs the scanned ${ProjName}/Alias/...)
  // (round3 P2)
  const logic = nodeLogicPath(node);
  // the project ROOT row keys on an EMPTY logic path — its CDT spelling is
  // the bare ${ProjName} macro, so the "not in project" error was wrong for
  // exactly the row package.json offers this command on (round16 P3 #44)
  const isRoot = path.resolve(fsPath) === path.resolve(proj.root);
  if (!logic && !isRoot) {
    vscode.window.showErrorMessage(t('relPathNoProject', path.basename(fsPath)));
    return;
  }
  const text = logic ? `\${workspace_loc:/\${ProjName}/${logic}}` : '${workspace_loc:/${ProjName}}';
  await vscode.env.clipboard.writeText(text);
  vscode.window.setStatusBarMessage(`MRVC: ${text}`, 5000);
}

export async function copyFileName(node: TreeNode): Promise<void> {
  if (!node.fsPath) return;
  await vscode.env.clipboard.writeText(path.basename(node.fsPath));
  vscode.window.setStatusBarMessage(`MRVC: file name copied`, 3000);
}

export async function revealInExplorer(node: TreeNode): Promise<void> {
  if (!node.fsPath) return;
  await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(node.fsPath));
}

export async function renameNode(node: TreeNode): Promise<void> {
  if (!node.fsPath) return;
  const oldName = path.basename(node.fsPath);
  const newName = await vscode.window.showInputBox({
    prompt: t('renameKeyRestore', oldName),
    value: oldName,
    validateInput: (v) => {
      if (!v || /[\\/:*?"<>|]/.test(v)) return t('invalidNameKey');
      if (v === oldName) return undefined;
      const target = path.join(path.dirname(node.fsPath!), v);
      // lstat, not existsSync: a DANGLING symlink/junction is an existing
      // name whose stat() fails — existsSync would skip the duplicate check
      // and the rename would replace the link (round16 follow-up).
      let existing: fs.Stats | undefined;
      try {
        existing = fs.lstatSync(target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return t('nameExists', v); // fail closed
      }
      if (existing) {
        // The ONE allowed existing-target shape is a case-only rename of the
        // SAME physical file (case-insensitive volumes): the new name must
        // fold to the old one and both must resolve to one file. Everything
        // else — a different file that only folds equal on a case-SENSITIVE
        // volume, a dangling link, or a second link/hardlink to the same
        // target under another name — is refused (round16 P3 #45 and its
        // follow-up).
        const caseOnly = v.toLowerCase() === oldName.toLowerCase();
        let sameFile = false;
        if (caseOnly) {
          try {
            sameFile = fs.realpathSync.native(target) === fs.realpathSync.native(node.fsPath!);
          } catch {
            sameFile = false;
          }
        }
        if (!sameFile) return t('nameExists', v);
      }
      return undefined;
    },
  });
  if (!newName || newName === oldName) return;
  try {
    fs.renameSync(node.fsPath, path.join(path.dirname(node.fsPath), newName));
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${msg(e)}`);
    return;
  }
  refresh();
}

export async function deleteNode(node: TreeNode): Promise<void> {
  if (!node.fsPath) return;
  const name = path.basename(node.fsPath);
  const isDir = fs.existsSync(node.fsPath) && fs.statSync(node.fsPath).isDirectory();
  // linked-folder targets live OUTSIDE the project folder: Delete removes
  // the real external files, so the dialog says so explicitly
  const project = (node as unknown as { project?: { root?: string } }).project;
  // folded compare (ProjectStore.key): a .project link target may spell the
  // drive or path segments with different case than the workspace — a raw
  // startsWith misreports this hint line in both directions
  const outside =
    !!project?.root &&
    !ProjectStore.key(path.resolve(node.fsPath)).startsWith(ProjectStore.key(path.resolve(project.root)) + path.sep);
  // MRS2 Remove command semantics: [Remove] hides the resource from the
  // tree and the build (filteredResources, restorable via Restore Removed
  // Resources), [Delete] really removes the files — one dialog, two buttons.
  const confirm = await vscode.window.showWarningMessage(
    t('removeOrDeletePrompt', name),
    {
      modal: true,
      detail:
        (isDir ? t('removeOrDeleteDirDetail') : t('removeOrDeleteFileDetail')) +
        (outside ? '\n' + t('removeOrDeleteOutsideHint') : ''),
    },
    t('remove'),
    t('delete')
  );
  if (confirm === t('remove')) {
    if (!project?.root) {
      vscode.window.showErrorMessage(t('noActiveProject'));
      return;
    }
    try {
      // the removal must name the LOGIC resource the row shows — a root-
      // internal link's child keys on the link name, not the physical
      // directory (round3 P2: Remove wrote Shared/sub, Alias/sub/x.c kept
      // building while the tree showed nothing)
      const logic = nodeLogicPath(node);
      const parentLogicRaw = logic ? path.posix.dirname(toPosix(logic)) : '';
      appendRemovedResource(project.root, parentLogicRaw === '.' ? '' : parentLogicRaw, name, isDir);
      refresh();
      vscode.window.showInformationMessage(t('removedHidden', name));
    } catch (e) {
      vscode.window.showErrorMessage(`MRVC: ${msg(e)}`);
    }
    return;
  }
  if (confirm !== t('delete')) return;
  try {
    fs.rmSync(node.fsPath, { recursive: true, force: true });
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${msg(e)}`);
    return;
  }
  refresh();
  vscode.window.showInformationMessage(t('deletedMsg', name));
}

/**
 * Restore logically-removed resources (MRS2 has no dedicated entry — its
 * only restore path is re-adding a same-named file; MRVC adds this
 * explicit command writing the same filteredResources storage).
 */
export async function restoreRemovedCmd(store: ProjectStore, node?: unknown): Promise<void> {
  const proj: MrsProject | undefined =
    (node as unknown as { project?: MrsProject } | undefined)?.project ?? store.active ?? undefined;
  if (!proj) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  const removed = listRemovedResources(proj.root);
  if (!removed.length) {
    vscode.window.showInformationMessage(t('nothingRemoved', proj.projectName));
    return;
  }
  const pick = await vscode.window.showQuickPick(
    removed.map((r) => ({
      label: (r.parentLogic ? r.parentLogic + '/' : '') + r.name,
      description: r.isFolder ? 'folder' : 'file',
      resource: r,
    })),
    {
      placeHolder: t('restorePick', proj.projectName),
      canPickMany: true,
      ignoreFocusOut: true,
    }
  );
  if (!pick?.length) return;
  for (const p of pick) {
    clearRemovedResource(proj.root, p.resource.parentLogic, p.resource.name, p.resource.isFolder);
  }
  refresh();
  vscode.window.showInformationMessage(t('restoredCount', pick.length));
}

/**
 * Flag / Clear Flag (MRS2 "Flag" parity): color-mark a file in the tree so
 * it is easy to spot. Stored MRS2-compatibly in the project's
 * .mrs/preferredColor.json — the same project shows the same flags in MRS2.
 * The logic path (linked folders rooted at their link name) is what both
 * IDEs key on.
 */
export async function flagFileCmd(_store: ProjectStore, item?: unknown): Promise<void> {
  const node = item as { fsPath?: string; project?: MrsProject; nodeType?: string; linkedName?: string } | undefined;
  if (!node?.fsPath) return;
  if (!node.project?.root) {
    // defensive: a tree node with an fsPath but no owning project
    vscode.window.showErrorMessage(t('flagNotInProject'));
    return;
  }
  // a linked row keys on its LINK logic root (round1/2 P2 — logicPathOf
  // would resolve a root-internal link target to the physical directory name)
  const logic = nodeLogicPath(node);
  if (!logic) {
    vscode.window.showErrorMessage(t('flagNotInProject'));
    return;
  }
  const pick = await vscode.window.showQuickPick(
    MARK_COLORS.map(
      (c): vscode.QuickPickItem & { alias: string; displayName: string } => ({
        label: `$(circle-large-filled) ${c.displayName}`,
        description: c.rgb,
        alias: c.alias,
        displayName: c.displayName,
      })
    ),
    { placeHolder: t('flagPickColor') }
  );
  if (!pick) return;
  const cp = Cproject.load(node.project.root);
  try {
    setMark(node.project.root, cp.linkedFolders, logic, pick.alias);
  } catch (e) {
    // the mark file exists but is unreadable/corrupt: colorMarks refuses to
    // rewrite it so the existing flags are not silently dropped (round16
    // P3 #72) — surface that instead of a failed command
    vscode.window.showErrorMessage(String(e instanceof Error ? e.message : e));
    return;
  }
  vscode.commands.executeCommand('mrvc.refreshTreeDecorations');
  vscode.window.setStatusBarMessage(t('flagApplied', path.basename(node.fsPath), pick.displayName), 4000);
}

export async function clearFlagCmd(_store: ProjectStore, item?: unknown): Promise<void> {
  const node = item as { fsPath?: string; project?: MrsProject; nodeType?: string; linkedName?: string } | undefined;
  if (!node?.fsPath) return;
  if (!node.project?.root) {
    vscode.window.showErrorMessage(t('flagNotInProject'));
    return;
  }
  const logic = nodeLogicPath(node);
  // unflagging a file MRVC can't map (no logic path) is a silent no-op —
  // there is nothing to clear and the user loses nothing
  if (!logic) return;
  const cp = Cproject.load(node.project.root);
  try {
    clearMark(node.project.root, cp.linkedFolders, logic);
  } catch (e) {
    // corrupt mark file: refused rewrite (round16 P3 #72) — tell the user
    vscode.window.showErrorMessage(String(e instanceof Error ? e.message : e));
    return;
  }
  vscode.commands.executeCommand('mrvc.refreshTreeDecorations');
}
