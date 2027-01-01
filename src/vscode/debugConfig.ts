/**
 * VS Code command for generating `.vscode/launch.json` hardware debug
 * configurations (OpenOCD + GDB via Cortex-Debug or built-in cppdbg — 0.4.2).
 */
import * as vscode from 'vscode';
import * as path from 'path';
import { ProjectStore, MrsProject, getInstall } from './projects';
import { resolveOpenocd, selectBoardCfg } from './powerCycle';
import { isLegalProjectRoot } from '../core/discover';
import { isOutsideRelPath } from '../core/macros';
import {
  buildDebugLaunchEntry,
  DebugConfigKind,
  GeneratedDebugEntry,
  hasDualCoreLaunchConfig,
  resolveMateProjectRoot,
  writeLaunchJsonEntry,
} from '../core/debugConfig';
import { t } from '../core/i18n';

export async function generateDebugConfigCmd(store: ProjectStore, item?: { project?: MrsProject }): Promise<void> {
  const project = item?.project ?? store.active;
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  if (project.cproject.artifactType === 'staticLib') {
    vscode.window.showErrorMessage(t('debugConfigStaticLib', project.projectName));
    return;
  }
  const install = getInstall();
  if (!install) {
    vscode.window.showErrorMessage(t('installNotFound'));
    return;
  }
  const cfg = vscode.workspace.getConfiguration('mrvc');
  // R18-P3-7: malformed non-string `mrvc.toolchain` must fall back to 'auto' cleanly
  const rawTc = cfg.get<unknown>('toolchain', 'auto');
  const tcReq = typeof rawTc === 'string' && rawTc.trim() ? rawTc.trim() : 'auto';
  let tc: ReturnType<MrsProject['toolchain']>;
  try {
    tc = project.toolchain(install, tcReq);
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!tc) {
    vscode.window.showErrorMessage(t('debugConfigNoToolchain', project.projectName));
    return;
  }

  const wsFolderObjs = vscode.workspace.workspaceFolders ?? [];
  const allWsFolders = wsFolderObjs.map((f) => f.uri.fsPath);
  const wsFolderEntries = wsFolderObjs
    .filter((f) => typeof f?.name === 'string' && f.name.trim() && f.uri?.fsPath)
    .map((f) => ({ name: f.name, path: f.uri.fsPath }));
  const wsFolder =
    vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.root))?.uri.fsPath ??
    allWsFolders[0] ??
    project.root;
  const openocdExe = resolveOpenocd(cfg, install);
  const boardCfg = selectBoardCfg(project, cfg);

  const kernel = project.kernel;
  const isDualCore = Boolean(kernel);
  const masterPort = kernel?.masterGdbPort ?? 3333;
  const slavePort = kernel?.slaveGdbPort ?? 3334;
  const thisCorePort = kernel?.isMaster === false ? slavePort : masterPort;
  const mateCorePort = kernel?.isMaster === false ? masterPort : slavePort;

  // Locate mate project root BEFORE the QuickPick (R20-P3-1 / R20-P3-2 / R20-nit-2 / R21-P3-1):
  // - `mateLaunchRoot` is used to scope `hasDualCoreLaunchConfig` across single-root
  //   and multi-root workspaces.
  // - `mateBindingRoot` is passed to `buildDebugLaunchEntry` for POSIX adapter serial
  //   lookup whenever verified as a genuine MRS project root (either in ProjectStore
  //   or satisfying `isLegalProjectRoot`, including outside-workspace / multi-level
  //   relative / absolute paths — R21-P3-1), while non-project folders (even inside
  //   workspace) keep `mateBindingRoot = null` so untrusted bindings are never read.
  let mateLaunchRoot: string | undefined;
  let mateBindingRoot: string | null = null;
  const mateCand = resolveMateProjectRoot(project.root, kernel?.mate);
  if (mateCand) {
    const inStore = store.all?.find((p) => ProjectStore.key(p.root) === ProjectStore.key(mateCand));
    const inWorkspace = allWsFolders.some((f) => !isOutsideRelPath(path.relative(f, mateCand)));
    if (inStore) {
      mateLaunchRoot = inStore.root;
      mateBindingRoot = inStore.root;
    } else if (isLegalProjectRoot(mateCand)) {
      mateLaunchRoot = mateCand;
      mateBindingRoot = mateCand;
    } else if (inWorkspace) {
      mateLaunchRoot = mateCand;
      mateBindingRoot = null;
    }
  }

  // R19-P3-2 / R20-P3-1 / R20-P3-2 / R21-P3-3: when launch.json (in this folder,
  // mate folder, or another multi-root workspace folder) already has a dual-core
  // Launch config for the mate core, put Attach first so generating this core's
  // config defaults to Attach instead of spawning a second OpenOCD.
  const hasExistingDualLaunch =
    isDualCore &&
    hasDualCoreLaunchConfig(wsFolder, {
      boardCfgBase: path.basename(boardCfg),
      projectRoot: project.root,
      mateProjectRoot: mateLaunchRoot,
      thisCorePort,
      mateCorePort,
      extraWorkspaceRoots: allWsFolders,
      workspaceFolders: wsFolderEntries,
    });
  // R20-nit-3: normalize Windows backslashes before taking basename on POSIX hosts.
  const normalizedMateStr =
    typeof kernel?.mate === 'string' ? kernel.mate.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const mateHint = normalizedMateStr
    ? path.posix.basename(normalizedMateStr) || normalizedMateStr
    : kernel?.isMaster === false
      ? 'master'
      : 'slave';
  const dualLaunchItem = {
    label: t('debugConfigCppdbgDualLaunchLabel', String(thisCorePort)),
    description: t('debugConfigCppdbgDualLaunchDesc', String(masterPort), String(slavePort)),
    kindId: 'cppdbg' as DebugConfigKind,
    dualCoreAttach: false,
  };
  const dualAttachItem = {
    label: t('debugConfigCppdbgDualAttachLabel', String(thisCorePort)),
    description: t('debugConfigCppdbgDualAttachDesc', mateHint),
    kindId: 'cppdbg' as DebugConfigKind,
    dualCoreAttach: true,
  };
  const pickItems: Array<{ label: string; description?: string; kindId: DebugConfigKind; dualCoreAttach?: boolean }> = isDualCore
    ? hasExistingDualLaunch
      ? [dualAttachItem, dualLaunchItem]
      : [dualLaunchItem, dualAttachItem]
    : [
        { label: t('debugConfigCortexLabel'), kindId: 'cortex-debug' },
        { label: t('debugConfigCppdbgLabel'), kindId: 'cppdbg' },
      ];
  const pick = await vscode.window.showQuickPick(pickItems, {
    placeHolder: isDualCore
      ? t('debugConfigDualCorePickMode', kernel?.kernelName ?? '', String(masterPort), String(slavePort))
      : t('debugConfigPickMode'),
  });
  if (!pick) return;

  let entry: GeneratedDebugEntry;
  try {
    entry = buildDebugLaunchEntry({
      projectRoot: project.root,
      workspaceRoot: wsFolder,
      projectName: project.projectName,
      cp: project.cproject,
      install,
      toolchain: tc,
      openocdExe,
      boardCfg,
      kind: pick.kindId,
      series: project.template.values['Series'],
      mcu: project.template.values['MCU'],
      mcuType: project.template.values['Mcu Type'],
      kernel,
      dualCoreAttach: pick.dualCoreAttach,
      mateProjectRoot: mateBindingRoot,
    });
  } catch (e) {
    // R18-nit-12: report config generation errors directly instead of claiming launch.json write failure
    vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // R19-nit-1: separate disk write from opening the editor so an editor-open
  // failure is never misreported as `debugConfigWriteFailed`.
  let launchPath: string;
  let writtenName = entry.name;
  try {
    const written = writeLaunchJsonEntry(wsFolder, entry, { workspaceFolders: wsFolderEntries });
    launchPath = written.launchPath;
    writtenName = written.name;
  } catch (e) {
    vscode.window.showErrorMessage(
      t('debugConfigWriteFailed', '.vscode/launch.json', e instanceof Error ? e.message : String(e))
    );
    return;
  }
  try {
    const doc = await vscode.workspace.openTextDocument(launchPath);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch {
    // launch.json is already written safely; ignore UI open failures.
  }
  vscode.window.showInformationMessage(t('debugConfigGenerated', writtenName, launchPath));
}
