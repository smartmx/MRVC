/**
 * Bottom status-bar shortcuts for daily MRS development (0.4.2):
 *  - Active project + configuration (click -> QuickPick config/project switch)
 *  - One-click Build & Download icons
 *  - WCH-Link target indicator (when multi-device is enabled or a binding exists)
 *  - Post-build FLASH / RAM usage & delta readout (click -> full breakdown)
 *
 * Controlled by `mrvc.statusBar.enabled` (default true). Zero hardware queries
 * run on repaint — strictly display-only from ProjectStore / binding / memory cache.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectStore, MrsProject, getInstall } from './projects';
import { readWchLinkBinding, isMultiLinkEffective } from '../core/wlinkDevices';
import { readBoolSetting, resolveEffectiveWchLinkConfig } from './wlinkPicker';
import { foldPathOnPlatform } from '../core/cproject';
import { switchConfiguration } from '../core/configSwitch';
import { anyBuildActive } from './tasks';
import { linkOpActiveForProject } from './powerCycle';
import { LINK_UTILITY_OWNER, probeLinkLock } from '../core/linkLock';
import { MemoryUsageReport, formatMemoryStatusBar, formatMemorySummary } from '../core/memoryUsage';
import { t } from '../core/i18n';

export class MrvcStatusBar implements vscode.Disposable {
  private readonly projectItem: vscode.StatusBarItem;
  private readonly buildItem: vscode.StatusBarItem;
  private readonly flashItem: vscode.StatusBarItem;
  private readonly linkItem: vscode.StatusBarItem;
  private readonly memItem: vscode.StatusBarItem;
  private readonly lastReports = new Map<string, MemoryUsageReport>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly store: ProjectStore) {
    this.projectItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 105);
    this.projectItem.command = 'mrvc.quickSwitchConfig';

    this.buildItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 104);
    this.buildItem.text = '$(tools)';
    this.buildItem.command = 'mrvc.build';

    this.flashItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 103);
    this.flashItem.text = '$(zap)';
    this.flashItem.command = 'mrvc.flash';

    this.linkItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 102);
    this.linkItem.command = 'mrvc.selectWchLink';

    this.memItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
    this.memItem.command = 'mrvc.showMemoryUsage';

    this.disposables.push(this.projectItem, this.buildItem, this.flashItem, this.linkItem, this.memItem);
    this.refresh();
  }

  private memKey(root: string, configName: string): string {
    return `${foldPathOnPlatform(path.resolve(root))}\0${configName}`;
  }

  recordMemoryReport(report: MemoryUsageReport, projectRoot: string): void {
    this.lastReports.set(this.memKey(projectRoot, report.configName), report);
    this.refresh();
  }

  /** Clear cached FLASH/RAM report(s) after Clean / Delete Output / staticLib switch (R16-P3-9). */
  clearMemoryReport(projectRoot: string, configName?: string): void {
    const prefix = `${foldPathOnPlatform(path.resolve(projectRoot))}\0`;
    let changed = false;
    if (configName !== undefined) {
      changed = this.lastReports.delete(prefix + configName);
    } else {
      for (const k of [...this.lastReports.keys()]) {
        if (k.startsWith(prefix)) {
          this.lastReports.delete(k);
          changed = true;
        }
      }
    }
    if (changed) this.refresh();
  }

  getActiveMemoryReport(): MemoryUsageReport | undefined {
    const p = this.store.active;
    if (!p) return undefined;
    if (p.cproject.artifactType === 'staticLib') return undefined;
    const key = this.memKey(p.root, p.cproject.configName);
    const rep = this.lastReports.get(key);
    if (!rep) return undefined;
    // If the recorded real artifact was deleted externally (Delete Output / rm),
    // drop the stale entry instead of displaying outdated FLASH/RAM numbers (R16-P3-9).
    if (rep.elfPath && path.isAbsolute(rep.elfPath) && !fs.existsSync(rep.elfPath)) {
      this.lastReports.delete(key);
      return undefined;
    }
    return rep;
  }

  refresh(): void {
    try {
      const project = this.store.active;
      const { cfg, multiEnabled, defaultDeviceId: defaultDev } = resolveEffectiveWchLinkConfig(project?.root, { vscodeApi: vscode });
      const enabled = readBoolSetting(cfg, 'statusBar.enabled', true);
      if (!enabled || !project) {
        this.projectItem.hide();
        this.buildItem.hide();
        this.flashItem.hide();
        this.linkItem.hide();
        this.memItem.hide();
        return;
      }

      const configName = project.cproject.configName;
      this.projectItem.text = `$(circuit-board) ${project.projectName} [${configName}]`;
      this.projectItem.tooltip = t('statusBarProjectTooltip', project.projectName, configName);
      this.projectItem.show();

      this.buildItem.tooltip = t('statusBarBuildTooltip', project.projectName);
      this.buildItem.show();

      this.flashItem.tooltip = t('statusBarFlashTooltip', project.projectName);
      this.flashItem.show();

      const savedBinding = readWchLinkBinding(project.root);
      const install = getInstall();
      if (multiEnabled || savedBinding) {
        const gate = isMultiLinkEffective(true, install);
        const shortLabel = gate.enabled
          ? savedBinding?.serial
            ? `SN:${savedBinding.serial.slice(0, 12)}`
            : savedBinding?.deviceId || (multiEnabled ? defaultDev || t('infoWchLinkAuto') : '')
          : '';
        if (shortLabel) {
          this.linkItem.text = `$(plug) ${shortLabel}`;
          this.linkItem.tooltip = savedBinding
            ? `${t('infoWchLinkTooltip')}\n${savedBinding.label ?? savedBinding.deviceId}`
            : t('infoWchLinkTooltip');
          this.linkItem.show();
        } else {
          this.linkItem.hide();
        }
      } else {
        this.linkItem.hide();
      }

      const mem = this.getActiveMemoryReport();
      if (mem) {
        this.memItem.text = `$(database) ${formatMemoryStatusBar(mem)}`;
        this.memItem.tooltip = `${project.projectName} [${mem.configName}]\n${formatMemorySummary(mem)}`;
        this.memItem.show();
      } else {
        this.memItem.hide();
      }
    } catch {
      // status bar paint must never crash extension activation (R16-P3-20)
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

/** Check whether switching configuration for `project` is currently blocked by
 *  an active build or hardware WCH-Link lock (exported for unit tests, R16-P3-22). */
export function quickSwitchConfigGuard(
  project: Pick<MrsProject, 'root' | 'projectName'>,
  deps: {
    anyBuildActive?: (root: string) => boolean;
    linkOpActiveForProject?: (root: string) => boolean;
    probeLinkLock?: typeof probeLinkLock;
  } = {}
): { kind: 'warning' | 'error'; message: string } | undefined {
  const isBuildBusy = deps.anyBuildActive ?? anyBuildActive;
  const isLinkBusy = deps.linkOpActiveForProject ?? linkOpActiveForProject;
  const doProbe = deps.probeLinkLock ?? probeLinkLock;
  if (isBuildBusy(project.root)) {
    return { kind: 'warning', message: t('buildAlreadyRunning', project.projectName) };
  }
  if (isLinkBusy(project.root)) {
    return { kind: 'warning', message: t('linkOpBusy') };
  }
  const probe = doProbe({ projectRoot: project.root });
  if (probe.held && probe.owner !== LINK_UTILITY_OWNER) {
    if (probe.reason === 'held' || probe.reason === undefined) {
      const holder = probe.owner ? `${probe.owner}${probe.pid ? `, pid ${probe.pid}` : ''}` : '';
      return { kind: 'warning', message: holder ? t('linkOpBusyBy', holder) : t('linkOpBusy') };
    }
    return { kind: 'error', message: t('linkLockError', probe.lockPath, probe.error ?? probe.reason) };
  }
  return undefined;
}

/** Quick-switch active build configuration (or active project) straight from
 *  the status bar without opening the Properties Webview (0.4.2). */
export async function quickSwitchConfigCmd(
  store: ProjectStore,
  onSwitched?: (project: MrsProject) => void,
  onProjectSwitched?: (project: MrsProject) => void
): Promise<void> {
  const project = store.active;
  if (!project) {
    vscode.window.showWarningMessage(t('noActiveProject'));
    return;
  }
  const names = project.cproject.configurationNames;
  interface PickItem extends vscode.QuickPickItem {
    action: 'config' | 'project' | 'properties';
    configIndex?: number;
    project?: MrsProject;
  }
  const items: PickItem[] = [];
  names.forEach((name, idx) => {
    items.push({
      label: `${idx === 0 ? '$(check) ' : '$(gear) '}${name}`,
      description: idx === 0 ? t('quickSwitchActiveConfig') : t('quickSwitchSelectConfig'),
      action: 'config',
      configIndex: idx,
    });
  });
  if (store.all.length > 1) {
    items.push({ label: t('quickSwitchOtherProjects'), kind: vscode.QuickPickItemKind.Separator, action: 'properties' });
    const nameCounts = new Map<string, number>();
    for (const p of store.all) nameCounts.set(p.projectName, (nameCounts.get(p.projectName) ?? 0) + 1);
    const activeKey = ProjectStore.key(project.root);
    const wsFolders = vscode.workspace.workspaceFolders ?? [];
    const isMultiRoot = wsFolders.length > 1;
    // Precompute detail strings for ALL duplicate-named projects (including the
    // active project itself, R17-P3-13) so 2 duplicate-named projects in 2 folders
    // sharing the same basename (`C:/a/ws` & `C:/b/ws`) both fall back to full path.
    const others = store.all.filter((p) => ProjectStore.key(p.root) !== activeKey);
    const rawDetails = new Map<string, string>();
    const detailCounts = new Map<string, number>();
    const foldDetail = (s: string) => (process.platform === 'win32' ? s.replace(/\\/g, '/').toLowerCase() : s);
    for (const p of store.all) {
      if ((nameCounts.get(p.projectName) ?? 0) <= 1) continue;
      const wsFolder = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(p.root));
      const wsPath = wsFolder?.uri.fsPath;
      const rel = wsPath ? path.relative(wsPath, p.root) : '';
      const cand = wsPath
        ? rel
          ? isMultiRoot
            ? `${wsFolder?.name || path.basename(wsPath)}/${rel.replace(/\\/g, '/')}`
            : rel
          : p.root
        : p.root;
      const k = ProjectStore.key(p.root);
      rawDetails.set(k, cand);
      const dk = foldDetail(cand);
      detailCounts.set(dk, (detailCounts.get(dk) ?? 0) + 1);
    }
    for (const p of others) {
      const k = ProjectStore.key(p.root);
      const cand = rawDetails.get(k);
      const detail = cand ? ((detailCounts.get(foldDetail(cand)) ?? 0) > 1 ? p.root : cand) : undefined;
      items.push({
        label: `$(folder) ${p.projectName}`,
        description: `[${p.cproject.configName}]`,
        ...(detail ? { detail } : {}),
        action: 'project',
        project: p,
      });
    }
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator, action: 'properties' });
  items.push({
    label: `$(settings-gear) ${t('quickSwitchOpenProperties')}`,
    action: 'properties',
  });

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: t('quickSwitchPlaceholder', project.projectName),
  });
  if (!pick) return;
  if (pick.action === 'properties') {
    await vscode.commands.executeCommand('mrvc.configure', { project });
    return;
  }
  if (pick.action === 'project' && pick.project) {
    store.setActive(pick.project);
    onProjectSwitched?.(pick.project);
    return;
  }
  if (pick.action === 'config' && pick.configIndex !== undefined) {
    if (pick.configIndex === 0) return;
    const blocked = quickSwitchConfigGuard(project);
    if (blocked) {
      if (blocked.kind === 'error') vscode.window.showErrorMessage(blocked.message);
      else vscode.window.showWarningMessage(blocked.message);
      return;
    }
    try {
      const targetName = names[pick.configIndex];
      switchConfiguration(project.root, targetName, pick.configIndex);
      store.reloadProject(project);
      onSwitched?.(project);
      vscode.window.showInformationMessage(t('quickSwitchDone', project.projectName, targetName));
    } catch (e) {
      vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
