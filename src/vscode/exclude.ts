/**
 * Exclude From Build / Include From Build — the MRS (Eclipse CDT) right-click
 * feature. Exclusions live in .cproject sourceEntries `excluding` lists and
 * are honoured by the scanner on every build (makefiles are regenerated).
 */
import * as vscode from 'vscode';
import * as path from 'path';
import { TreeNode } from './tree';
import { nodeLogicPath } from './logicPath';
import { ProjectStore, MrsProject, msg } from './projects';
import { Cproject } from '../core/cproject';
import { isLogicExcluded, exclusionFsPaths } from '../core/scan';
import { t as translate } from '../core/i18n';

interface Target {
  proj: MrsProject;
  logic: string;
  label: string;
}

function exclusionTarget(node: TreeNode): Target | undefined {
  if (!node.fsPath || !node.project) return undefined;
  // logic comes from nodeLogicPath: linked rows (the link itself and
  // everything under it) key on the LINK's logic root — logicPathOf would
  // resolve a root-internal link target to the physical directory name
  // (Alias -> Shared), so a child exclude wrote the physical token while the
  // link logic tree kept building (round1/round2 P2). Outside-root links
  // fold to the link name either way (0.3.5 whole-link Exclude/Include).
  if (node.nodeType !== 'file' && node.nodeType !== 'folder' && node.nodeType !== 'linkedFolder') return undefined;
  const logic = nodeLogicPath(node);
  if (!logic) return undefined;
  return { proj: node.project, logic, label: node.linkedName ?? path.basename(node.fsPath) };
}

export async function excludeFromBuild(store: ProjectStore, node?: TreeNode): Promise<void> {
  const t = node && exclusionTarget(node);
  if (!t) {
    vscode.window.showErrorMessage(translate('excludeApplies'));
    return;
  }
  try {
    // ONE fresh load feeds BOTH the pre-check and the write (round16 P3
    // #59): the pre-check used to read the store's cached model while the
    // write re-read the file, so an .cproject changed externally since the
    // last watcher event (SMB can lag seconds) produced a false "already
    // excluded" and silently skipped the write the user asked for.
    const cp = Cproject.load(t.proj.root);
    if (isLogicExcluded(cp, t.logic)) {
      vscode.window.showInformationMessage(translate('alreadyExcluded', t.label));
      return;
    }
    cp.excludeResource(t.logic);
    cp.save();
  } catch (e) {
    vscode.window.showErrorMessage(translate('excludeFailed', msg(e)));
    return;
  }
  store.reloadProject(t.proj);
}

export async function includeFromBuild(store: ProjectStore, node?: TreeNode): Promise<void> {
  const t = node && exclusionTarget(node);
  if (!t) {
    vscode.window.showErrorMessage(translate('includeApplies'));
    return;
  }
  try {
    // fresh load for the same reason as excludeFromBuild — and the SAME
    // snapshot decides "not excluded" and performs the write (round16 P3 #59)
    const cp = Cproject.load(t.proj.root);
    if (!isLogicExcluded(cp, t.logic)) {
      vscode.window.showInformationMessage(translate('notExcluded', t.label));
      return;
    }
    cp.includeResource(t.logic);
    cp.save();
  } catch (e) {
    vscode.window.showErrorMessage(translate('includeFailed', msg(e)));
    return;
  }
  store.reloadProject(t.proj);
}

/**
 * Map every exclusion token of the project back to a filesystem path so the
 * tree can decorate it. The mapping lives in core (exclusionFsPaths) so it
 * is node-testable; see there for the bare-token handling.
 */
export function excludedResourcePaths(proj: MrsProject): string[] {
  return exclusionFsPaths(proj.cproject, proj.root);
}
