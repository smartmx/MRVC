/**
 * Solution lifecycle commands (MRS2 addProjectToSolution(ByBatch) /
 * setBuildOrder / closeSolution equivalents).
 *
 *  - Add MRS Project to Solution: pick a .wvproj/.project anywhere; the
 *    member line is APPENDED (existing file content byte-preserved).
 *  - Batch Import of Projects: pick a folder, all discovered projects under
 *    it are appended (duplicates skipped).
 *  - Identify Build Order: reorder members via QuickPick steps, then
 *    rewrite only the BuildOrder= line (all other lines byte-preserved).
 *  - Close Solution: close the window (MRS2 closeExplorer ->
 *    workbench.action.closeFolder).
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ProjectStore, MrsSolution, MrsProject, msg, updateMrsSetting } from './projects';
import { appendSolutionMembers, recordBuildOrder, solutionCandidates } from '../core/solution';
import { findProjectRoots } from '../core/discover';
import { Cproject } from '../core/cproject';
import { t } from '../core/i18n';

function solutionArg(item?: unknown): MrsSolution | undefined {
  return (item as { solution?: MrsSolution } | undefined)?.solution;
}

/**
 * The window's mrvc.solution path is stale (the .wvsln was renamed, moved, or
 * the tree was copied to another machine). Instead of silently degrading the
 * window to a plain folder, a single sibling *.wvsln in the workspace root
 * takes over and the setting is repaired; several candidates ask which one;
 * none reports. Runs at activation, hence non-blocking for the caller.
 */
export async function recoverSolutionPath(store: ProjectStore, stale: string): Promise<void> {
  const adopt = async (file: string): Promise<void> => {
    if (!file) return;
    // loading and persisting are DIFFERENT failures (round16 P3 #47): once
    // addSolution succeeded the solution is in the store and the tree renders
    // it — a rejected setting write must not be reported as "load failed /
    // falling back to folder mode" (the old single catch did exactly that).
    let loaded: MrsSolution | null;
    try {
      loaded = store.addSolution(file);
    } catch (e) {
      void vscode.window.showErrorMessage(t('solutionLoadFailed', path.basename(file), msg(e)));
      return;
    }
    if (!loaded) {
      void vscode.window.showErrorMessage(t('solutionLoadFailed', path.basename(file), 'invalid or missing solution file'));
      return;
    }
    try {
      await updateMrsSetting('solution', file);
    } catch (e) {
      // SETTINGS failure, not a load failure: the solution IS in the store
      // and the tree already renders it — only persisting mrvc.solution
      // failed. Say exactly that and never claim a folder-mode fallback
      // (round16 P3 #47). Error severity, like the old catch, because the
      // user's explicit "use this solution" choice was not persisted.
      void vscode.window.showErrorMessage(
        `MRVC: the solution "${path.basename(file)}" was loaded, but mrvc.solution could not be saved (${msg(e)}) — the window will not reopen it automatically. Fix the setting in Settings if needed.`
      );
      return;
    }
    void vscode.window.showInformationMessage(t('solutionRecovered', path.basename(file)));
  };
  const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const candidates = solutionCandidates(roots);
  if (candidates.length === 1) {
    await adopt(candidates[0]);
    return;
  }
  if (candidates.length > 1) {
    const pick = await vscode.window.showQuickPick(
      candidates.map((c) => ({ label: path.basename(c), description: c })),
      { placeHolder: t('solutionPickOne') }
    );
    if (pick) await adopt(pick.description ?? '');
    return;
  }
  void vscode.window.showWarningMessage(t('solutionPathStale', stale));
}

/** append one or more project roots to a solution file and reload it */
async function appendAndReload(store: ProjectStore, sol: MrsSolution, roots: string[]): Promise<void> {
  let added: string[];
  try {
    added = appendSolutionMembers(sol.file, roots);
  } catch (e) {
    vscode.window.showErrorMessage(t('addFailed', msg(e)));
    return;
  }
  if (!added.length) {
    vscode.window.showInformationMessage(t('alreadyMember'));
    return;
  }
  store.removeSolution(sol.file); // drop the stale loaded instance
  store.addSolution(sol.file);
  vscode.window.showInformationMessage(t('addedToSolution', added.length, path.basename(sol.file)));
}

/** pick one project file (.wvproj / .project) anywhere on disk */
async function pickProjectFile(): Promise<string | undefined> {
  const picks = await vscode.window.showOpenDialog({
    title: t('openProject'),
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    filters: { 'MRS Project': ['wvproj', 'project'] },
  });
  if (!picks?.length) return undefined;
  const file = picks[0].fsPath;
  if (file.toLowerCase().endsWith('.wvproj')) return path.dirname(file);
  return path.dirname(file); // .project — same handling
}

export async function addProjectToSolutionCmd(store: ProjectStore, item?: unknown): Promise<void> {
  const sol = solutionArg(item) ?? store.solutionList[0];
  if (!sol) {
    vscode.window.showWarningMessage(t('needSolution'), { modal: true });
    return;
  }
  const root = await pickProjectFile();
  if (!root) return;
  await appendAndReload(store, sol, [root]);
}

export async function addProjectsByBatchCmd(store: ProjectStore, item?: unknown): Promise<void> {
  const sol = solutionArg(item) ?? store.solutionList[0];
  if (!sol) {
    vscode.window.showWarningMessage(t('needSolution'), { modal: true });
    return;
  }
  const picks = await vscode.window.showOpenDialog({
    title: t('openFolderTitle'),
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
  });
  if (!picks?.length) return;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('searchProjects'), cancellable: false },
    async () => {
      const roots = findProjectRoots(picks[0].fsPath);
      await appendAndReload(store, sol, roots);
    }
  );
}

/**
 * Build order editor: repeated QuickPick "move to end" passes — each pass
 * appends the chosen project to the result list; Cancel aborts, Escape on
 * the pass list finishes. Final order is recorded via recordBuildOrder
 * (MRS2 recordBuildOrderToSolution line-preserving semantics).
 */
export async function setBuildOrderCmd(store: ProjectStore, item?: unknown): Promise<void> {
  const sol = solutionArg(item) ?? store.solutionList[0];
  if (!sol) {
    vscode.window.showWarningMessage(t('needSolutionOrder'), { modal: true });
    return;
  }
  const members = sol.members;
  if (members.length < 2) {
    vscode.window.showInformationMessage(t('orderNeedTwo'));
    return;
  }

  const ordered: MrsProject[] = [];
  let remaining = members.slice();
  while (remaining.length > 1) {
    const pick = await vscode.window.showQuickPick(
      remaining.map((p) => ({
        label: p.projectName,
        description: path.relative(sol.dir, p.root),
        project: p,
      })),
      {
        placeHolder: t('orderPick', ordered.length + 1, remaining.length),
        ignoreFocusOut: true,
      }
    );
    if (!pick) break; // Escape: finish early with the current ordering
    ordered.push(pick.project);
    remaining = remaining.filter((p) => p !== pick.project);
  }
  const final = [...ordered, ...remaining]; // Escape-rest append keeps relative order
  if (final.length !== members.length) return;

  // unchanged order -> nothing to write
  const changed = final.some((p, i) => p !== members[i]);
  if (!changed) {
    vscode.window.showInformationMessage(t('orderUnchanged'));
    return;
  }
  try {
    recordBuildOrder(sol.file, final.map((p) => p.projectName));
  } catch (e) {
    vscode.window.showErrorMessage(t('orderRecordFailed', msg(e)));
    return;
  }
  store.removeSolution(sol.file);
  store.addSolution(sol.file);
  vscode.window.showInformationMessage(t('orderRecorded', final.map((p) => p.projectName).join(' → ')));
}

/** MRS2 closeSolution == closeExplorer == close the workspace folder */
export async function closeSolutionCmd(_store: ProjectStore, item?: unknown): Promise<void> {
  const sol = solutionArg(item);
  void sol; // any solution node closes the window, matching MRS2
  await vscode.commands.executeCommand('workbench.action.closeFolder');
}

/**
 * MRS2 modifySolutionProjectsToolchain parity: pick a toolchain, then
 * rewrite `target.rvGcc` on EVERY loaded RISC-V project — MRS2's own
 * implementation iterates getAllCurrentProjects() even when invoked from
 * a solution node, so the scope is "all loaded projects" regardless of
 * the entry point. ARM projects are skipped. Takes effect on the next
 * build (toolchain resolution reads this option).
 */
const OPT_BASE = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.';

let toolchainChannel: vscode.OutputChannel | undefined;

export async function modifySolutionToolchainCmd(store: ProjectStore, item?: unknown): Promise<void> {
  void item; // MRS2 ignores the node too: scope is always ALL loaded projects
  const members = store.all;
  if (!members.length) {
    vscode.window.showErrorMessage(t('noProjectsLoaded'));
    return;
  }
  interface ToolchainPick extends vscode.QuickPickItem {
    version: string;
  }
  const picks: ToolchainPick[] = [
    { label: 'WCH Toolchain (GCC8)', version: '8' },
    { label: 'WCH Toolchain (GCC12)', version: '12' },
    { label: 'WCH Toolchain (GCC15)', version: '15' },
  ];
  // MRS2 defaults to GCC15 — createQuickPick can preselect it
  // (showQuickPick options have no activeItem)
  const qp = vscode.window.createQuickPick<ToolchainPick>();
  qp.items = picks;
  qp.activeItems = [picks[2]];
  qp.placeholder = t('toolchainPick');
  qp.ignoreFocusOut = true;
  const picked = await new Promise<ToolchainPick | undefined>((resolve) => {
    qp.onDidAccept(() => resolve(qp.selectedItems[0]));
    qp.onDidHide(() => resolve(undefined));
    qp.show();
  });
  qp.dispose();
  if (!picked) return;
  const value = OPT_BASE + 'target.rvGcc.' + picked.version;
  const go = await vscode.window.showInformationMessage(t('toolchainConfirm', members.length, picked.label), { modal: true }, t('toolchainGo'));
  if (go !== t('toolchainGo')) return;

  // lazy singleton — repeated runs reuse the channel (no accumulation)
  if (!toolchainChannel) toolchainChannel = vscode.window.createOutputChannel('MRVC Toolchain');
  const ch = toolchainChannel;
  ch.appendLine(`\n===== Modify Projects Toolchain → ${picked.label} (${members.length} project(s)) =====`);
  let ok = 0;
  let skipped = 0;
  for (const p of members) {
    try {
      const cp = Cproject.load(p.root);
      // MRS2 skips non-RISC-V architecture projects
      if (!/riscv/i.test(cp.toolChain.attr('superClass') ?? '')) {
        skipped++;
        ch.appendLine(`[SKIP] ${p.projectName} (not a RISC-V project)`);
        continue;
      }
      cp.setOptionValue('target.rvGcc', value);
      cp.syncCommandPrefixForRvGcc(value);
      cp.save();
      store.reloadProject(p);
      ok++;
      ch.appendLine(`[OK] ${p.projectName}`);
    } catch (e) {
      ch.appendLine(`[FAIL] ${p.projectName}  — ${msg(e)}`);
    }
  }
  ch.appendLine(`===== Toolchain modify finished: ${ok} OK, ${skipped} skipped =====`);
  ch.show(true);
}
