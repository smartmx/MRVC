/**
 * Power-off reset (掉电复位) execution channel: the WCH-Link target-rail
 * power cycle through two SHORT OpenOCD sessions (off → host delay → on),
 * plus the shared plumbing the download reuses (board-cfg selection, task
 * wait). The builders and the retry policy are pure (core/powerCycle.ts,
 * core/flash.ts transientOpenOcdFailure); this module only drives tasks.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { getInstall, MrsProject } from './projects';
import { clampPowerOffDelay, freshLogPath, powerPassVerdict, preparePowerPass } from '../core/powerCycle';
import { cleanupFlashScript, freshFlashScriptTag, PowerVoltage } from '../core/flash';
import { MrsInstall } from '../core/toolchain';
import { checkWCHLinkFirmware, evaluatePreflightSlotGuard, linkSupportsPowerOutput, runWlinkPower, runWlinkPreflight, WlinkFirmwareCheck } from '../core/wlink';
import { powerOutputRail } from '../core/powerState';
import { writePowerAck, fingerprintPowerPlan } from '../core/flashAck';
import { getLanguage, t } from '../core/i18n';
import { AcquireLinkLockResult, normalizeLockProjectRoot, tryAcquireLinkLock } from '../core/linkLock';
import { foldPathOnPlatform } from '../core/cproject';
import { registerCustomTaskRun, waitTaskProcess, WaitTaskProcessOptions } from './taskRunner';
import { ResolvedLinkTarget, resolveLinkForOperation } from './wlinkPicker';
import { readWchLinkBinding, resolveReceiptPolicy, resolveWchLinkDll } from '../core/wlinkDevices';

export function describeLinkLockFailure(
  lock: Extract<AcquireLinkLockResult, { acquired: false }>
): { message: string; isBusy: boolean } {
  if (lock.reason === 'held') {
    const holder = lock.owner ? `${lock.owner}${lock.pid ? `, pid ${lock.pid}` : ''}` : '';
    return {
      isBusy: true,
      message: holder ? t('linkOpBusyBy', holder) : t('linkOpBusy'),
    };
  }
  return {
    isBusy: false,
    message: t('linkLockError', lock.lockPath, lock.error ?? lock.reason),
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function readLog(logPath: string): string {
  try {
    return fs.readFileSync(logPath, 'utf-8');
  } catch {
    return '';
  }
}

/** this attempt's log file (freshLogPath in core/powerCycle.ts owns the
 * mkdir/unique-name/containment rules — it is unit-tested by power-test) */
function logPath(project: MrsProject, base: string, attempt: number, logTag?: string): string {
  return freshLogPath(project.root, project.buildDir, base, attempt, logTag);
}

/**
 * Board cfg selection, aligned with MRS2's own rule (its debug launcher):
 * the explicit setting wins, dual-core projects need wch-dual-core.cfg
 * (core1's flash bank sits at 0x00005000), ARM toolchains need
 * wch-arm.cfg, everything else uses the stock wch-riscv.cfg. Chip series
 * never enters the choice — address differences ride on the .template.
 */
export function selectBoardCfg(project: MrsProject, cfg: vscode.WorkspaceConfiguration): string {
  const install = getInstall();
  if (!install) return '';
  // R19-P3-3: guard non-string settings values so malformed settings.json never leaks into CLI args
  const rawOverride = cfg.get<unknown>('openocd.config');
  const override = typeof rawOverride === 'string' ? rawOverride.trim() : '';
  if (override) return override;
  const binDir = path.dirname(install.openocdCfg);
  if (project.kernel) return path.join(binDir, 'wch-dual-core.cfg');
  const rawTc = cfg.get<unknown>('toolchain', 'auto');
  const tcReq = typeof rawTc === 'string' && rawTc.trim() ? rawTc.trim() : 'auto';
  const tc = project.toolchain(install, tcReq);
  if (tc && tc.prefix.startsWith('arm')) return path.join(binDir, 'wch-arm.cfg');
  return install.openocdCfg;
}

/** in-flight mrvc-flash task depth (download / power pass) — every link
 * operation funnels through executeFlashTask, so this is THE "a link
 * operation is running" latch. The rail switch QuickPick refuses while it
 * is non-zero: the running operation's voltage was fixed at its start, so
 * a switch now could only change what the Info row shows without touching
 * the running task (round50 P3). */
let flashTaskDepth = 0;

/** true while an mrvc-flash task (download / power pass) is in flight */
export function flashTaskActive(): boolean {
  return flashTaskDepth > 0;
}

/** in-flight LINK OPERATION depth — global (legacy / un-scoped) plus per-device
 *  counters (0.4.1) so two projects bound to different WCH-Links can run
 *  concurrently while operations targeting the SAME device (or global ops) stay
 *  strictly serialized. */
let linkOpDepth = 0;
let unscopedLinkOpDepth = 0;
const deviceLinkOpDepth = new Map<string, number>();
const projectLinkOpDepth = new Map<string, number>();

/** Bridge a VS Code CancellationToken to a standard AbortSignal so native
 *  bridge subprocesses (PowerShell P/Invoke / ioreg) terminate immediately on
 *  user cancel (0.4.1 P1-3). */
export function tokenToAbortSignal(token?: vscode.CancellationToken): { signal?: AbortSignal; dispose(): void } {
  if (!token) return { signal: undefined, dispose: () => undefined };
  const ac = new AbortController();
  if (token.isCancellationRequested) {
    ac.abort();
    return { signal: ac.signal, dispose: () => undefined };
  }
  const sub = typeof token.onCancellationRequested === 'function' ? token.onCancellationRequested(() => ac.abort()) : undefined;
  return { signal: ac.signal, dispose: () => sub?.dispose() };
}

/** true while a link operation is in flight (pass `deviceId` to scope to that
 *  device + any global op; omit to check whether ANY link operation is active) */
export function linkOpActive(deviceId?: string): boolean {
  if (linkOpDepth > 0) return true;
  if (deviceId) {
    return (deviceLinkOpDepth.get(deviceId.toLowerCase()) ?? 0) > 0;
  }
  return deviceLinkOpDepth.size > 0;
}

/** true while a link operation targeting `projectRoot` (or an unscoped link
 *  operation without a projectRoot) is active in this window (0.4.1 P2-4). */
export function linkOpActiveForProject(projectRoot?: string): boolean {
  if (!projectRoot) return linkOpActive();
  if (unscopedLinkOpDepth > 0) return true;
  const key = normalizeLockProjectRoot(projectRoot) ?? foldPathOnPlatform(path.resolve(projectRoot));
  return (projectLinkOpDepth.get(key) ?? 0) > 0;
}

/** run one link operation under the global or per-device operation latch */
export async function runLinkOperation<T>(op: () => Promise<T>, deviceId?: string, projectRoot?: string): Promise<T> {
  const projKey = projectRoot ? (normalizeLockProjectRoot(projectRoot) ?? foldPathOnPlatform(path.resolve(projectRoot))) : undefined;
  if (projKey) projectLinkOpDepth.set(projKey, (projectLinkOpDepth.get(projKey) ?? 0) + 1);
  else unscopedLinkOpDepth++;
  const releaseProject = (): void => {
    if (projKey) {
      const next = (projectLinkOpDepth.get(projKey) ?? 1) - 1;
      if (next <= 0) projectLinkOpDepth.delete(projKey);
      else projectLinkOpDepth.set(projKey, next);
    } else {
      unscopedLinkOpDepth--;
    }
  };
  if (!deviceId) {
    linkOpDepth++;
    try {
      return await op();
    } finally {
      linkOpDepth--;
      releaseProject();
    }
  }
  const key = deviceId.toLowerCase();
  deviceLinkOpDepth.set(key, (deviceLinkOpDepth.get(key) ?? 0) + 1);
  try {
    return await op();
  } finally {
    const next = (deviceLinkOpDepth.get(key) ?? 1) - 1;
    if (next <= 0) deviceLinkOpDepth.delete(key);
    else deviceLinkOpDepth.set(key, next);
    releaseProject();
  }
}

/** run the flash/power task and resolve with its exit code (undefined = no
 * end event) — both channels use the mrvc-flash task type so the dedicated
 * panel, output reveal and stop come for free. The early-event/identity
 * matching lives in taskRunner (shared with the open-with wrapper). */
export async function executeFlashTask(
  task: vscode.Task,
  token?: vscode.CancellationToken,
  opts?: WaitTaskProcessOptions
): Promise<number | undefined> {
  flashTaskDepth++;
  try {
    return await waitTaskProcess(task, 'mrvc-flash', token, opts);
  } finally {
    flashTaskDepth--;
  }
}

/** the openocd binary for a download/power run: the explicit setting wins */
export function resolveOpenocd(cfg: vscode.WorkspaceConfiguration, install: MrsInstall): string {
  const raw = cfg.get<unknown>('openocd.path');
  const custom = typeof raw === 'string' ? raw.trim() : '';
  return custom || install.openocdExe;
}

/**
 * The unsupported-link gate for every power-rail operation: per WCH's manuals
 * only WCH-LinkE / DAPLink / LinkW can switch the target rail — the plain
 * WCH-Link cannot, so its power-off reset would silently do nothing. Null =
 * proceed (no query result, unknown id, or bridge failure — the passes
 * themselves stay the ground truth, same tolerance as the chip guard).
 */
export function powerLinkUnsupportedNotice(fw?: WlinkFirmwareCheck): string | null {
  if (!fw || fw.linkId === undefined) return null;
  if (linkSupportsPowerOutput(fw.linkId) === false) {
    return t('powerLinkUnsupported', fw.linkName ?? 'WCH-Link');
  }
  return null;
}

/** best-effort link model query for the gate (the 0.2.8 firmware check
 * bridge already returns the linkID — no new FFI surface) */
export async function queryLinkModelForPower(install: MrsInstall, linkIndex?: number): Promise<WlinkFirmwareCheck | undefined> {
  try {
    return await checkWCHLinkFirmware(install, undefined, process.platform, linkIndex);
  } catch {
    return undefined;
  }
}

/**
 * ONE power pass (off or on) as a visible task, with the transient
 * re-enumeration retry (max 2, 500 ms backoff) from powerPassVerdict. On
 * Windows with multi-link index >= 1, routes through McuCompilerDll's native
 * Opt33VOut/Opt50VOut (WCH openocd.exe hardcodes index 0 in USB I/O).
 */
export interface PowerBatchUi {
  suppressUi: boolean;
  stepIndex?: number;
  stepLabel?: string;
  onLog: (line: string) => void;
  onFail?: (reason: string) => void;
  onCancel?: () => void;
}

async function runPowerPass(opts: {
  project: MrsProject;
  install?: MrsInstall;
  openocd: string;
  boardCfg: string;
  voltage: PowerVoltage;
  state: 'off' | 'on';
  halt?: boolean;
  token?: vscode.CancellationToken;
  linkTarget?: ResolvedLinkTarget;
  batchUi?: PowerBatchUi;
  outStatus?: { cancelled?: boolean };
}): Promise<boolean> {
  if (opts.linkTarget?.useNativeDll && opts.linkTarget.linkIndex !== undefined && opts.install) {
    if (opts.token?.isCancellationRequested) return false;
    const cancelBridge = tokenToAbortSignal(opts.token);
    const linkIndex = opts.linkTarget.linkIndex;
    const expectedDeviceName = opts.linkTarget.device?.deviceName ?? opts.linkTarget.guardDeviceName;
    const wchLinkDll = resolveWchLinkDll(opts.install) ?? undefined;
    const targetLabel = opts.linkTarget.device?.label ?? `#${linkIndex}`;
    const installRef = opts.install;
    let res: Awaited<ReturnType<typeof runWlinkPower>> | undefined;
    try {
      if (typeof vscode.CustomExecution === 'function' && typeof vscode.EventEmitter === 'function') {
        const stepTag = opts.batchUi?.stepLabel ? ` ${opts.batchUi.stepLabel}` : '';
        let ptyClosed = false;
        let startErr: unknown;
        const customKey = `power-${opts.state}\0${foldPathOnPlatform(opts.project.root)}`;
        const customRun = registerCustomTaskRun(customKey, {
          signal: cancelBridge.signal,
          onPtyClose: () => {
            ptyClosed = true;
          },
          run: async (writeln, ptySignal) => {
            writeln(`* Executing MRVC native power ${opts.state}${stepTag}: ${opts.project.projectName}`);
            writeln(`  Target: ${targetLabel} (Windows native McuCompilerDll, linkIndex=${linkIndex}, rail=${opts.voltage})`);
            if (ptySignal.aborted) {
              res = { ok: false, cancelled: true, error: 'operation cancelled' };
              writeln(`MRVC: power ${opts.state} cancelled.`);
              return 1;
            }
            try {
              const r = await runWlinkPower(installRef, {
                voltage: opts.voltage,
                state: opts.state,
                linkIndex,
                expectedDeviceName,
                wchLinkDll,
                signal: ptySignal,
                onOutput: (line) => {
                  writeln(line);
                  opts.batchUi?.onLog(line);
                },
              });
              res = r;
              writeln(
                r.ok
                  ? `MRVC: power ${opts.state} (${opts.voltage}) on ${targetLabel} succeeded.`
                  : `MRVC: power ${opts.state} (${opts.voltage}) on ${targetLabel} failed: ${r.error ?? String(r.code ?? 'unknown')}`
              );
              return r.ok ? 0 : typeof r.code === 'number' && r.code > 0 ? r.code : 1;
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              res = { ok: false, error: msg };
              writeln(`MRVC: power ${opts.state} failed: ${msg}`);
              return 1;
            }
          },
        });
        const powerTask = new vscode.Task(
          { type: 'mrvc-flash', task: opts.state === 'off' ? 'power-off' : 'power-on', project: opts.project.projectName, root: opts.project.root },
          vscode.TaskScope.Workspace,
          `MRVC: power ${opts.state} - ${opts.project.projectName}`,
          'MRVC',
          customRun.execution
        );
        powerTask.presentationOptions = {
          reveal: vscode.TaskRevealKind.Always,
          panel: vscode.TaskPanelKind.Dedicated,
          clear: !opts.batchUi || opts.batchUi.stepIndex === 0,
        };
        try {
          await executeFlashTask(powerTask, opts.token, {
            onStartFailed: (err) => {
              startErr = err;
            },
          });
        } finally {
          customRun.dispose();
        }
        if (!res) {
          // R15-P3-13: closing the native terminal tab triggers pty.close()
          // before the aborted bridge child settles; classify as cancelled.
          const startDetail = startErr instanceof Error ? startErr.message : startErr !== undefined ? String(startErr) : '';
          res =
            opts.token?.isCancellationRequested || ptyClosed
              ? { ok: false, cancelled: true, error: 'operation cancelled' }
              : { ok: false, error: startDetail ? `native power task failed to start: ${startDetail}` : 'native power task failed to start' };
        }
      } else {
        res = await runWlinkPower(installRef, {
          voltage: opts.voltage,
          state: opts.state,
          linkIndex,
          expectedDeviceName,
          wchLinkDll,
          signal: cancelBridge.signal,
          onOutput: opts.batchUi?.onLog,
        });
      }
    } finally {
      cancelBridge.dispose();
    }
    if (opts.token?.isCancellationRequested || res.cancelled) {
      if (opts.outStatus) opts.outStatus.cancelled = true;
      opts.batchUi?.onCancel?.();
      return false;
    }
    if (res.ok) return true;
    const errMsg = t(
      'wchLinkNativePowerFailed',
      t(opts.state === 'off' ? 'powerStageOff' : 'powerStageOn'),
      opts.linkTarget.device?.label ?? `#${opts.linkTarget.linkIndex}`,
      res.error ?? String(res.code ?? 'unknown')
    );
    if (opts.batchUi?.suppressUi) {
      opts.batchUi.onLog(errMsg);
      opts.batchUi.onFail?.(errMsg);
    } else {
      vscode.window.showErrorMessage(errMsg);
    }
    return false;
  }
  // R4-P3-5: isolate OpenOCD power-pass logs per invocation in multi-device
  // mode so concurrent cross-process power operations on distinct probes of the
  // same project never unlink or read each other's log markers.
  const logTag = opts.linkTarget?.multiActive ? freshFlashScriptTag() : undefined;
  for (let attempt = 0; ; attempt++) {
    if (opts.token?.isCancellationRequested) return false;
    // per attempt: a stale log would misclassify this run — freshLogPath
    // deletes the previous file (or uses a unique tagged file in multi-device
    // mode) and makes sure the metadata dir exists at all
    const logPathForAttempt = logPath(opts.project, opts.state === 'off' ? 'mrvc_power_off' : 'mrvc_power_on', attempt, logTag);
    const args = preparePowerPass({
      boardCfg: opts.boardCfg,
      voltage: opts.voltage,
      state: opts.state,
      halt: opts.halt,
      logPath: logPathForAttempt,
      adapterSerial: opts.linkTarget?.adapterSerial,
    });
    const task = new vscode.Task(
      { type: 'mrvc-flash', task: opts.state === 'off' ? 'power-off' : 'power-on', project: opts.project.projectName, root: opts.project.root },
      `MRVC: power ${opts.state} - ${opts.project.projectName}`,
      'MRVC',
      new vscode.ProcessExecution(opts.openocd, args, { cwd: opts.project.root })
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: !opts.batchUi || opts.batchUi.stepIndex === 0,
    };
    let code: number | undefined;
    let logContent = '';
    try {
      code = await executeFlashTask(task, opts.token);
      if (opts.token?.isCancellationRequested) return false;
      logContent = readLog(logPathForAttempt);
    } finally {
      if (logTag) cleanupFlashScript(logPathForAttempt);
    }
    const verdict = powerPassVerdict(opts.state, code, logContent, attempt);
    if (verdict.action === 'done') return true;
    if (verdict.action === 'fail') {
      const failMsg = t('powerResetFailed', t(opts.state === 'off' ? 'powerStageOff' : 'powerStageOn'), String(code ?? 'unknown'));
      if (opts.batchUi?.suppressUi) {
        opts.batchUi.onLog(failMsg);
        opts.batchUi.onFail?.(failMsg);
      } else {
        vscode.window.showErrorMessage(failMsg);
      }
      return false;
    }
    const retryMsg = t('powerRetry', String(attempt + 1), '2');
    if (opts.batchUi?.suppressUi) opts.batchUi.onLog(retryMsg);
    else vscode.window.showInformationMessage(retryMsg);
    await sleep(500);
    if (opts.token?.isCancellationRequested) return false;
  }
}

/** Why a power-off-adjacent flow stopped before the target was powered back
 *  on. A genuine cancel keeps the dedicated cancel wording; 'failed' and
 *  'aborted' must not claim the user cancelled (round16 P3 #41). */
export type PowerRestoreReason = 'cancelled' | 'failed' | 'aborted';

/** Short, user-visible wording of the reason — the generic restore templates
 *  take it as {0}. */
function restoreReasonText(reason: PowerRestoreReason): string {
  const zh = getLanguage() === 'zh-cn';
  if (reason === 'failed') return zh ? '操作失败' : 'operation failed';
  if (reason === 'aborted') return zh ? '操作已中止' : 'operation aborted';
  return zh ? '操作已取消' : 'operation cancelled';
}

/** Best-effort ON pass after a cancelled/failed power-off pre-pass so the
 *  target is not left unpowered (round13 P3 #6). Never passes the cancelled token. */
export async function restorePowerAfterCancel(
  project: MrsProject,
  install: MrsInstall,
  cfg: vscode.WorkspaceConfiguration,
  voltage: PowerVoltage,
  reason: PowerRestoreReason = 'cancelled',
  linkTarget?: ResolvedLinkTarget,
  batchUi?: PowerBatchUi
): Promise<void> {
  const notify = (restored: boolean): void => {
    if (reason !== 'cancelled') {
      const text = restoreReasonText(reason);
      const msg = restored
        ? t('powerRestoreAfterAbort', text, project.projectName)
        : t('powerRestoreAfterAbortFailed', text, project.projectName);
      if (batchUi?.suppressUi) batchUi.onLog(msg);
      else if (restored) vscode.window.showInformationMessage(msg);
      else vscode.window.showWarningMessage(msg);
      return;
    }
    const msg = restored ? t('powerCancelRestored', project.projectName) : t('powerCancelStillOff', project.projectName);
    if (batchUi?.suppressUi) batchUi.onLog(msg);
    else if (restored) vscode.window.showInformationMessage(msg);
    else vscode.window.showWarningMessage(msg);
  };
  const openocd = resolveOpenocd(cfg, install);
  const boardCfg = selectBoardCfg(project, cfg);
  if (!linkTarget?.useNativeDll && (!fs.existsSync(openocd) || !fs.existsSync(boardCfg))) {
    notify(false);
    // R10-P3-6: surface preflight restore failure on batchUi.onFail as well so
    // Download-All records it into `restoreFailReason` instead of log-only.
    if (batchUi?.suppressUi) {
      batchUi.onFail?.(!fs.existsSync(openocd) ? t('openocdNotFound', openocd) : t('openocdCfgNotFound', boardCfg));
    }
    return;
  }
  notify(await runPowerPass({ project, install, openocd, boardCfg, voltage, state: 'on', linkTarget, batchUi }));
}

export async function powerOffBeforeDownload(
  project: MrsProject,
  install: MrsInstall,
  cfg: vscode.WorkspaceConfiguration,
  voltage: PowerVoltage | undefined,
  token?: vscode.CancellationToken,
  linkTarget?: ResolvedLinkTarget,
  batchUi?: PowerBatchUi,
  restoreBatchUi?: PowerBatchUi,
  outStatus?: { offFailed?: boolean; cancelled?: boolean }
): Promise<PowerVoltage | null> {
  // unreachable from the download path (its powerOn is set iff it asked for
  // the power-off flow); typed optional so the single-sample contract shows
  if (!voltage) return null;
  const openocd = resolveOpenocd(cfg, install);
  const boardCfg = selectBoardCfg(project, cfg);
  if (!linkTarget?.useNativeDll) {
    if (!fs.existsSync(openocd)) {
      if (outStatus) outStatus.offFailed = true;
      const msg = t('openocdNotFound', openocd);
      if (batchUi?.suppressUi) {
        batchUi.onLog(msg);
        batchUi.onFail?.(msg);
      } else {
        vscode.window.showErrorMessage(msg);
      }
      return null;
    }
    if (!fs.existsSync(boardCfg)) {
      if (outStatus) outStatus.offFailed = true;
      const msg = t('openocdCfgNotFound', boardCfg);
      if (batchUi?.suppressUi) {
        batchUi.onLog(msg);
        batchUi.onFail?.(msg);
      } else {
        vscode.window.showErrorMessage(msg);
      }
      return null;
    }
  }
  const offPassStatus: { cancelled?: boolean } = {};
  if (!(await runPowerPass({ project, install, openocd, boardCfg, voltage, state: 'off', token, linkTarget, batchUi, outStatus: offPassStatus }))) {
    // R12-P3-5 / R15-P3-13: record whether OFF genuinely failed BEFORE any user
    // cancel arrives during the subsequent `restorePowerAfterCancel`, honoring
    // both progress-token cancellation and native-terminal close cancellation.
    const wasCancelled = token?.isCancellationRequested === true || offPassStatus.cancelled === true;
    if (wasCancelled && outStatus) outStatus.cancelled = true;
    if (!wasCancelled && outStatus) outStatus.offFailed = true;
    // Even if OFF failed without explicit user cancel (e.g. unwritable log leaving verdict fail
    // after OpenOCD already switched off the rail), always attempt ON restore so target does not stay dead.
    // The wording follows the actual cause: a token/terminal cancel is a cancel, anything else a failure.
    await restorePowerAfterCancel(project, install, cfg, voltage, wasCancelled ? 'cancelled' : 'failed', linkTarget, restoreBatchUi ?? batchUi);
    return null;
  }
  await sleep(clampPowerOffDelay(cfg.get<number>('flash.powerOffDelayMs', 100)));
  if (token?.isCancellationRequested) {
    await restorePowerAfterCancel(project, install, cfg, voltage, 'cancelled', linkTarget, restoreBatchUi ?? batchUi);
    return null;
  }
  return voltage;
}

/**
 * The standalone 掉电复位 command: off → delay → on (no halt — the chip
 * runs again immediately). One visible task per pass in the dedicated MRVC
 * panel; the passes share the guard-free path (a reset does not need the
 * chip-family or firmware checks a download runs).
 */
export async function powerOffResetCmd(
  store: { active: MrsProject | null; setActive(project: MrsProject): void },
  item?: { project?: unknown }
): Promise<void> {
  const project = (item as { project?: MrsProject })?.project ?? store.active;
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  const install = getInstall();
  if (!install) {
    vscode.window.showErrorMessage(t('installNotFound'));
    return;
  }
  const resolved = await resolveLinkForOperation(install, project, { interactive: true });
  if (!resolved.ok) return;
  const linkTarget = resolved.target;
  if (linkOpActive(linkTarget.deviceId)) {
    vscode.window.showWarningMessage(t('linkOpBusy'));
    return;
  }
  const lock = tryAcquireLinkLock({ owner: 'vscode:powerOffReset', deviceId: linkTarget.deviceId, projectRoot: project.root });
  if (!lock.acquired) {
    const info = describeLinkLockFailure(lock);
    if (info.isBusy) vscode.window.showWarningMessage(info.message);
    else vscode.window.showErrorMessage(info.message);
    return;
  }
  // ONE link operation across OFF → delay → ON: the rail switch QuickPick is
  // refused until the whole sequence ends, gaps included (round51 P3)
  try {
    return await runLinkOperation(() => powerOffResetInner(store, project, install, linkTarget), linkTarget.deviceId, project.root);
  } finally {
    lock.handle.release();
  }
}

async function powerOffResetInner(
  store: { active: MrsProject | null; setActive(project: MrsProject): void },
  project: MrsProject,
  install: MrsInstall,
  linkTarget: ResolvedLinkTarget
): Promise<void> {
  // R20-P3-14 / R21-P3-13 / R21-nit-16 / P2-1: verify Windows CH375 device
  // identity on the manual Power-Off Reset entry across ALL slots (both slot 0
  // and linkIndex >= 1 native targets carrying deviceName/guardDeviceName),
  // applying CH375SetTimeoutEx, live hotplug re-targeting (0 <-> >=1), firmware
  // result reuse, and the 100 ms preTouchedBus USB settle gap before power passes.
  let fwCheck: WlinkFirmwareCheck | undefined;
  let preTouchedBus = false;
  const expectedDevName = linkTarget.device?.deviceName ?? linkTarget.guardDeviceName;
  if (process.platform === 'win32' && expectedDevName) {
    try {
      const pre = await runWlinkPreflight(install, {
        linkIndex: linkTarget.linkIndex ?? 0,
        queryChipId: false,
        expectedDeviceName: expectedDevName,
        wchLinkDll: resolveWchLinkDll(install) ?? undefined,
      });
      preTouchedBus = Boolean(pre.touchedBus);
      const slotGuard = evaluatePreflightSlotGuard({
        platform: process.platform,
        expectedDeviceName: expectedDevName,
        slotStatus: pre.slotStatus,
        matchedIndex: pre.matchedIndex,
        firmwareError: pre.firmware.error,
        preflightUnavailable: pre.preflightUnavailable,
        initState: pre.initState,
        useNativeDll: Boolean(linkTarget.useNativeDll),
        operation: 'power reset',
      });
      if (!slotGuard.ok) {
        const localizedErr =
          slotGuard.kind === 'missing'
            ? pre.firmware.error
              ? t('wchLinkSlotMissingDetail', pre.firmware.error)
              : t('wchLinkSlotMissing')
            : slotGuard.kind === 'lookup-error'
              ? t('wchLinkSlotLookupError', pre.firmware.error ?? t('wchLinkSlotLookupReason'))
              : t('wchLinkSlotVerifyFailedPower', pre.firmware.error ?? t('wchLinkSlotCheckUnavailable'));
        vscode.window.showErrorMessage(localizedErr);
        return;
      }
      fwCheck = pre.firmware;
      if (typeof slotGuard.matchedIndex === 'number' && slotGuard.matchedIndex !== (linkTarget.linkIndex ?? 0)) {
        linkTarget = {
          ...linkTarget,
          linkIndex: slotGuard.matchedIndex,
          useNativeDll: slotGuard.matchedIndex >= 1,
        };
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      vscode.window.showErrorMessage(t('wchLinkSlotVerifyFailedPower', msg));
      return;
    }
  }
  // the plain WCH-Link cannot switch the rail — fail fast with the reason
  // (skip POSIX libmcuupdate query when >=2 links are connected; OpenOCD enforces it)
  if (!(process.platform !== 'win32' && linkTarget.multiActive && (linkTarget.connectedCount ?? 0) >= 2)) {
    const notice = powerLinkUnsupportedNotice(fwCheck ?? (await queryLinkModelForPower(install, linkTarget.linkIndex)));
    if (notice) {
      await vscode.window.showWarningMessage(notice, { modal: true });
      return;
    }
  }
  if (preTouchedBus) {
    await sleep(100);
  }
  const cfg = vscode.workspace.getConfiguration('mrvc');
  const openocd = resolveOpenocd(cfg, install);
  const boardCfg = selectBoardCfg(project, cfg);
  if (!linkTarget.useNativeDll) {
    if (!fs.existsSync(openocd)) {
      vscode.window.showErrorMessage(t('openocdNotFound', openocd));
      return;
    }
    if (!fs.existsSync(boardCfg)) {
      vscode.window.showErrorMessage(t('openocdCfgNotFound', boardCfg));
      return;
    }
  }
  const voltage: PowerVoltage = powerOutputRail();
  const delayMs = clampPowerOffDelay(cfg.get<number>('flash.powerOffDelayMs', 100));
  store.setActive(project);
  const offResetStatus: { cancelled?: boolean } = {};
  if (!(await runPowerPass({ project, install, openocd, boardCfg, voltage, state: 'off', linkTarget, outStatus: offResetStatus }))) {
    // The OFF command may already have switched the rail even though the pass
    // was judged failed (unwritable log, missing marker): a target left dead
    // is worse than one extra ON attempt — always try to restore and report
    // the possible unpowered state (round16 P3 #40; R15-P3-13).
    await restorePowerAfterCancel(project, install, cfg, voltage, offResetStatus.cancelled ? 'cancelled' : 'failed', linkTarget);
    return;
  }
  await sleep(delayMs);
  if (!(await runPowerPass({ project, install, openocd, boardCfg, voltage, state: 'on', linkTarget }))) return;
  // the MCP power tool's gate: a marker-verified MANUAL reset records the
  // receipt with the sequence fingerprint (voltage/delay/board cfg/openocd and
  // policy-aligned deviceId — R3-P2-1) — never blocks or fails the reset itself
  const projectBinding = readWchLinkBinding(project.root);
  const receiptDecision = resolveReceiptPolicy({
    targetDevice: linkTarget.device,
    targetDeviceId: linkTarget.deviceId,
    boundBinding: projectBinding,
    boundDeviceId:
      !projectBinding && linkTarget.resolvedSource === 'default' ? linkTarget.deviceId : undefined,
    // R5-P3-1 + R6-P3-1 + R9-P3-3: fall back to a deviceId-less receipt when
    // multi-device resolved <=1 probe OR when a session-only pick (`explicit`)
    // could not persist its binding (mirroring flash.ts); legacy extension runs
    // tag linkMode:'legacy'.
    allowUnboundFallback:
      linkTarget.multiActive && ((linkTarget.connectedCount ?? 0) <= 1 || linkTarget.resolvedSource === 'explicit'),
    allowLegacyOverwrite: !linkTarget.multiActive,
  });
  if (receiptDecision.write) {
    const pack = writePowerAck(
      project.root,
      fingerprintPowerPlan({
        voltage,
        delayMs,
        boardCfg,
        openocdExe: openocd,
        deviceId: receiptDecision.deviceId,
        linkMode: linkTarget.multiActive ? 'multi' : 'legacy',
      })
    );
    if (!pack) {
      void vscode.window.showWarningMessage(t('receiptNotSaved', project.projectName));
    }
  }
  vscode.window.showInformationMessage(t('powerResetDone', project.projectName));
}
