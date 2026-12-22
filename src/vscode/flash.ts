/**
 * Flash (download) via OpenOCD (run as a VSCode task so output/stop come
 * for free), plus the WCH-LinkUtility GUI launcher and the MRS terminal.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import { ProjectStore, MrsProject, getInstall } from './projects';
import { BuiltFlashPlan, cleanupFlashScript, freshFlashScriptTag, prepareFlash, inferFlashAddress, PowerVoltage } from '../core/flash';
import { healTargetPath, staleTargetPath } from '../core/templateFile';
import { scanSources } from '../core/scan';
import { checkWCHLinkFirmware, formatLinkVersion, runWlinkFlash, runWlinkOp, wchlinkFirmwareCfgPath, WlinkFirmwareCheck } from '../core/wlink';
import { MrsInstall } from '../core/toolchain';
import { chipDbRoot, scanChipDb, chipForTemplate, guardLinkedChip } from '../core/chipdb';
import { describeLinkLockFailure, executeFlashTask, linkOpActive, powerLinkUnsupportedNotice, powerOffBeforeDownload, restorePowerAfterCancel, runLinkOperation, selectBoardCfg, tokenToAbortSignal } from './powerCycle';
import { promptDapSwitch, ResolvedLinkTarget, resolveLinkForOperation, toResolvedLinkTarget } from './wlinkPicker';
import { enumerateWchLinks, isMultiLinkEffective, readWchLinkBinding, resolvePosixAdapterSerial, resolveReceiptPolicy, resolveWchLinkDll, WchLinkDevice } from '../core/wlinkDevices';
import { readFlashAck, machineId, writeFlashAck, fingerprintFlashPlan, type FlashPlanFingerprint } from '../core/flashAck';
import { noteSdiPrintfEnabled, noteSdiPrintfFailed, noteSdiPrintfNotRequested } from '../core/sdiState';
import { powerOutputRail } from '../core/powerState';
import { t } from '../core/i18n';
import { tryAcquireLinkLock, LINK_UTILITY_OWNER } from '../core/linkLock';
import { foldPathOnPlatform } from '../core/cproject';
import { registerCustomTaskRun } from './taskRunner';
import { anyBuildActive, beginExternalBuild } from './tasks';

/**
 * What a download will actually flash for this project — the .template
 * Target Path when it exists on disk, else the project's own obj artifact
 * (EVT packages ship cross-project Target Paths: CH394Q__MACRAW's template
 * points at obj\CH394Q__TCP_SERVER.hex, another project's artifact — the
 * display must show the resolved target, not the stale raw value).
 * Falls back to the recorded raw value when nothing exists; callers check
 * existence before flashing (and offer the compile step).
 */
export function resolveDownloadTarget(project: MrsProject): string {
  const target = project.template.values['Target Path']?.trim();
  if (target) {
    const cand = path.isAbsolute(target) ? target : path.join(project.root, target);
    if (fs.existsSync(cand)) return cand;
  }
  if (fs.existsSync(project.hexPath)) return project.hexPath;
  return target ?? '';
}

/** EVT trees ship without .template — derive the download address from the
 * chip-family prefix of the project's scanned sources (see inferFlashAddress) */
function inferFlashAddressFromSources(project: MrsProject): string | undefined {
  try {
    const paths: string[] = [];
    for (const files of scanSources(project.cproject).values()) {
      for (const f of files) paths.push(f.fullpath);
    }
    return inferFlashAddress(paths);
  } catch {
    return undefined;
  }
}

/**
 * Target-chip guard (MRS2/MRS3 parity): MRS refuses a download whose project
 * chip family differs from the chip on the link — with MRVC a CH32V307
 * project flashed into a CH32V407 board goes through and the board never
 * runs. Both sides resolve to the SDK flash-control id: the project through
 * MRS2's own chain (.template → SDK chip db, including the per-model
 * "special" override in flash.json), the link through GetLinkedMCUID — the
 * same query MRS uses to report the current chip model, and the same id
 * space MRS passes to MRSFunc_FlashOperationExB (whose DLL-side check
 * answers "Chip type mismatch." 10006). MRVC flashes through OpenOCD, so the
 * comparison has to happen before the spawn instead.
 *
 * The comparison itself lives in chipTargetMismatch() (pure, tested); this
 * wrapper only supplies the environment. The query result is passed as
 * trusted ONLY when its init sequence completed ('ok') — a raw GetLinkedMCUID
 * answers the LINK's own id, and 6 is both LinkE's id and CH32V30x's family
 * id, which would silently pass a real mismatch. Every other failure mode
 * (no SDK, no wchlink.wcfg, no link, no FFI bridge, upgrade-needed, unknown
 * id) also resolves to "unknown" and lets the download proceed unchanged.
 */
async function chipFamilyMismatch(
  install: MrsInstall,
  project: MrsProject,
  linkIndex?: number,
  signal?: AbortSignal
): Promise<{ connected: string; expected: string } | undefined> {
  if (!fs.existsSync(wchlinkFirmwareCfgPath(install))) return undefined;
  const db = scanChipDb(chipDbRoot(install.resourcesDir));
  if (!db.available) return undefined;
  // guardLinkedChip resolves the project target BEFORE querying: a
  // .template-less EVT project has no target chip to compare against, so the
  // link query (a PowerShell round trip on Windows) is skipped entirely
  return guardLinkedChip(db, project.template.values, async () => {
    try {
      const r = await runWlinkOp(install, 'queryMcuId', { chipId: 0, clkSpeed: 1, dbgMode: 0, linkIndex, signal });
      return { result: r.result, initState: r.initState };
    } catch {
      return {};
    }
  });
}

export interface BatchDeviceOutcome {
  device: WchLinkDevice;
  /** `cancelled` = interrupted mid-operation (may have partially flashed); `skipped` = not started yet. */
  status: 'ok' | 'failed' | 'cancelled' | 'skipped';
  reason?: string;
  durationMs: number;
}

export interface BatchDownloadSummary {
  total: number;
  succeeded: number;
  failed: number;
  /** Number of devices whose flash was actively interrupted by cancellation. */
  cancelledCount: number;
  /** Number of devices not started due to cancellation. */
  skipped: number;
  /** Number of DAP-mode (1a86:8012) WCH-Link probes skipped during this batch (R6-P3-7). */
  dapSkipped: number;
  dapDevices: WchLinkDevice[];
  cancelled: boolean;
  outcomes: BatchDeviceOutcome[];
}

interface BatchRunContext {
  suppressUi: boolean;
  /** 0-based index of this probe within the batch (controls terminal clear on first probe). */
  stepIndex?: number;
  /** Human-readable step label such as `[1/2]` shown in the terminal header. */
  stepLabel?: string;
  shouldWriteAck: boolean;
  receiptDeviceId?: string;
  linkMode?: 'legacy' | 'multi';
  /** For unbound >=2-probe batches, capture the deviceId-less fingerprint so
   *  `flashAllWchLinksCmd` can write it once AFTER every probe succeeds (R4-P3-3). */
  onReceiptPlan?: (fp: FlashPlanFingerprint) => void;
  /** Called when a per-device `writeFlashAck` fails so the batch can warn once (R8-P3-9). */
  onReceiptFailed?: () => void;
  onLog: (line: string) => void;
  onFail: (reason: string) => void;
  /** Called when the current probe was cancelled (including closing a native
   *  `mrvc-flash` terminal without clicking the progress Cancel button, R15-P3-13). */
  onCancel?: () => void;
  /** Separate channel for post-failure power-restore errors so they never
   *  preempt the primary flash failure reason (R9-P3-4). */
  onRestoreFail?: (reason: string) => void;
}

let batchOutputChannel: vscode.OutputChannel | undefined;
function getBatchOutputChannel(): vscode.OutputChannel {
  if (!batchOutputChannel) {
    batchOutputChannel = vscode.window.createOutputChannel('MRVC Download All');
  }
  return batchOutputChannel;
}

/**
 * Download one project sequentially to ALL currently connected WCH-Link
 * devices. A failure on any single device is recorded and NEVER stops the
 * loop — every connected device is attempted once unless the user explicitly
 * cancels the progress notification.
 *
 * Requires a full MounRiver Studio IDE installation (`install.kind === 'ide'`);
 * does NOT depend on the mrvc.wchlink.multiDevice switch. Never modifies the
 * project's saved `.vscode/mrvc/wchlink-target.json` binding.
 */
export async function flashAllWchLinksCmd(store: ProjectStore, proj?: MrsProject): Promise<BatchDownloadSummary | undefined> {
  const project = proj ?? store.active;
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return undefined;
  }
  const install = getInstall();
  const gate = isMultiLinkEffective(true, install);
  if (!gate.enabled || !install) {
    vscode.window.showWarningMessage(t('wchLinkMultiRequiresMrs'));
    return undefined;
  }
  if (anyBuildActive(project.root)) {
    vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
    return undefined;
  }

  // Upfront single-prompt checks before enumerating/iterating devices so we
  // never repeat the same stale-target or "compile first" dialog N times.
  const stale = staleTargetPath(project.root, project.hexPath);
  if (stale) {
    const fix = t('templateTargetFix');
    const pick = await vscode.window.showWarningMessage(
      t('templateTargetStalePrompt', stale.old, stale.next),
      { modal: true },
      fix,
      t('templateTargetKeep')
    );
    if (pick === fix) {
      healTargetPath(project.root, project.hexPath);
      project.reload();
      await vscode.window.showInformationMessage(t('templateTargetHealed', stale.old, stale.next), { modal: true });
      return undefined;
    }
  }
  const hex = resolveDownloadTarget(project);
  if (!hex || !fs.existsSync(hex)) {
    await vscode.window.showWarningMessage(t('projectNotBuilt', project.hexPath), { modal: true });
    return undefined;
  }

  const enumRes = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('wchLinkScanning') },
    () => enumerateWchLinks(install)
  );
  if (enumRes.error && enumRes.devices.length === 0) {
    vscode.window.showErrorMessage(t('wchLinkEnumFailed', enumRes.error));
    return undefined;
  }
  let devices = enumRes.devices;
  let dapDevices = enumRes.dapDevices ?? [];
  if (devices.length === 0) {
    if (dapDevices.length > 0) {
      const sw = await promptDapSwitch(install, dapDevices, { currentRvCount: 0 });
      if (sw.action === 'switched' && sw.reenumerated && sw.devices.length > 0) {
        devices = sw.devices;
        dapDevices = sw.dapDevices;
      } else {
        return undefined;
      }
    } else {
      vscode.window.showErrorMessage(t('wchLinkNoneFound'));
      return undefined;
    }
  }

  // R8-P2-7: re-check build guard AFTER all async prompts / enumeration / DAP
  // switches so a build launched while scanning or prompting cannot race with
  // the batch flash, then take `beginExternalBuild` BEFORE pinning & checking hex.
  if (anyBuildActive(project.root)) {
    vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
    return undefined;
  }

  const endBatchBuild = beginExternalBuild(project.root);
  try {
    const freshHex = resolveDownloadTarget(project);
    if (!freshHex || !fs.existsSync(freshHex)) {
      await vscode.window.showWarningMessage(t('projectNotBuilt', project.hexPath), { modal: true });
      return undefined;
    }
    const pin: DownloadPin = { cproject: project.cproject, template: project.template };
    const existingBinding = readWchLinkBinding(project.root);
    // mirror MCP `readRoutingFlashReceiptCtx`: a foreign-machine (or corrupt /
    // plan-less) receipt is not a binding — only a same-machine deviceId-bound
    // receipt is honored
    const existingReceiptAck = existingBinding ? null : readFlashAck(project.root);
    const existingReceiptBoundId =
      existingReceiptAck && !existingReceiptAck.corrupt && existingReceiptAck.plan && existingReceiptAck.machine === machineId()
        ? (existingReceiptAck.plan.deviceId ?? undefined)
        : undefined;
    const channel = getBatchOutputChannel();
    channel.clear();
    channel.appendLine(t('downloadAllStartHeader', project.projectName, String(devices.length)));
    if (dapDevices.length > 0) {
      channel.appendLine(t('wchLinkDapSkippedNote', String(dapDevices.length), dapDevices.map((d) => d.deviceId).join(', ')));
    }

    let receiptWriteFailed = false;
    let anyRestoreFailed = false;
    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('progressDownloadAllLinks', project.projectName),
        cancellable: true,
      },
      async (progress, token): Promise<BatchDownloadSummary> => {
        const outcomes: BatchDeviceOutcome[] = [];
        let succeeded = 0;
        let failed = 0;
        let cancelledCount = 0;
        let skipped = 0;
        let cancelled = false;
        let pendingUnboundBatchFp: FlashPlanFingerprint | undefined;
        const step = devices.length > 0 ? 100 / devices.length : 100;

        for (let i = 0; i < devices.length; i++) {
          const dev = devices[i];
          if (token.isCancellationRequested) {
            cancelled = true;
            for (let j = i; j < devices.length; j++) {
              skipped++;
              outcomes.push({ device: devices[j], status: 'skipped', reason: 'cancelled', durationMs: 0 });
              channel.appendLine(`[SKIP] ${devices[j].label} — cancelled`);
            }
            break;
          }
          progress.report({ message: `[${i + 1}/${devices.length}] ${dev.label}`, increment: i === 0 ? 0 : step });
          const t0 = Date.now();
          let failReason = '';
          let restoreFailReason = '';
          let probeCancelled = false;
          let ok = false;
          try {
            const posixSer = resolvePosixAdapterSerial(dev, devices.length);
            if (!posixSer.ok) {
              failReason = posixSer.reason === 'no-unique-serial' ? t('wchLinkPosixNoSerial', dev.label) : posixSer.message;
            } else if (linkOpActive(dev.deviceId)) {
              failReason = t('linkOpBusy');
            } else {
              const lock = tryAcquireLinkLock({ owner: 'vscode:download', deviceId: dev.deviceId, projectRoot: project.root });
              if (!lock.acquired) {
                failReason = describeLinkLockFailure(lock).message;
              } else {
                const linkTarget = toResolvedLinkTarget(dev, devices.length);
                // P2-1 + R3-P2-1 + R4-P2-1 + R4-P3-3 + R15-P3-10:
                // - Truly unbound >=2-device batch (no wchlink-target.json AND
                //   no existing deviceId-bound receipt) defers writing a
                //   deviceId-less receipt until ALL probes succeed (via
                //   `onReceiptPlan`), matching MCP `mrvc_flash_all_wchlinks`.
                // - Otherwise apply unified `resolveReceiptPolicy` honoring both
                //   project binding and receipt-only deviceId binding so a
                //   multi-probe batch without the bound probe never downgrades
                //   an existing deviceId-bound receipt.
                const deferUnboundMulti = !existingBinding && !existingReceiptBoundId && devices.length >= 2;
                // R7-P2-1: Download-All always executes via multi-device routing
                // (`toResolvedLinkTarget`, real CH375 index / native DLL) regardless
                // of `mrvc.wchlink.multiDevice`, so its receipt must match multi
                // semantics (canonical bound `deviceId` + `linkMode: 'multi'`),
                // never tagging a native `index >= 1` flash as `linkMode: 'legacy'`.
                const batchReceipt = deferUnboundMulti
                  ? { write: false as const, deviceId: undefined }
                  : resolveReceiptPolicy({
                      targetDevice: dev,
                      boundBinding: existingBinding,
                      boundDeviceId: existingReceiptBoundId,
                      multiEnabled: true,
                      allowUnboundFallback: devices.length === 1,
                    });
                const batchCtx: BatchRunContext = {
                  suppressUi: true,
                  stepIndex: i,
                  stepLabel: `[${i + 1}/${devices.length}]`,
                  shouldWriteAck: batchReceipt.write,
                  receiptDeviceId: batchReceipt.deviceId,
                  linkMode: 'multi',
                  onReceiptPlan: deferUnboundMulti
                    ? (fp) => {
                        pendingUnboundBatchFp = fp;
                      }
                    : undefined,
                  onReceiptFailed: () => {
                    receiptWriteFailed = true;
                  },
                  onLog: (line) => channel.appendLine(`  ${dev.label}: ${line}`),
                  onFail: (reason) => {
                    if (!failReason) failReason = reason;
                  },
                  onCancel: () => {
                    probeCancelled = true;
                  },
                  onRestoreFail: (reason) => {
                    if (!restoreFailReason) restoreFailReason = reason;
                  },
                };
                try {
                  ok = await runLinkOperation(
                    () => downloadProjectInner(store, project, token, undefined, pin, linkTarget, batchCtx),
                    dev.deviceId,
                    project.root
                  );
                } finally {
                  lock.handle.release();
                }
              }
            }
          } catch (e) {
            ok = false;
            failReason = e instanceof Error ? e.message : String(e);
          }

          const durationMs = Date.now() - t0;
          // R11-P3-8 / R15-P3-13: if a primary failure (`failReason`) was already
          // recorded before cancel arrived during post-failure power restore, keep
          // THIS probe classified as `failed` (preserving its real flash error)
          // while still cancelling & skipping remaining probes. Closing a native
          // terminal (`probeCancelled`) is treated as cancellation just like the
          // progress Cancel button.
          const wasCancelled = token.isCancellationRequested || probeCancelled;
          if (wasCancelled && !ok && !failReason) {
            cancelled = true;
            cancelledCount++;
            // R10-P3-6 / R11-P3-7: include post-cancel power-restore failures
            // in the outcome reason, channel line, and summary-level flag.
            const cancelReason = restoreFailReason ? `cancelled; power restore failed: ${restoreFailReason}` : 'cancelled';
            if (restoreFailReason) anyRestoreFailed = true;
            outcomes.push({ device: dev, status: 'cancelled', reason: cancelReason, durationMs });
            channel.appendLine(
              `[CANCEL] ${dev.label} (${durationMs} ms) — ${restoreFailReason ? cancelReason : 'cancelled in progress'}`
            );
            for (let j = i + 1; j < devices.length; j++) {
              skipped++;
              outcomes.push({ device: devices[j], status: 'skipped', reason: 'cancelled', durationMs: 0 });
              channel.appendLine(`[SKIP] ${devices[j].label} — cancelled`);
            }
            break;
          }
          if (ok) {
            succeeded++;
            outcomes.push({ device: dev, status: 'ok', durationMs });
            channel.appendLine(`[OK]   ${dev.label} (${durationMs} ms)`);
          } else {
            failed++;
            if (restoreFailReason) anyRestoreFailed = true;
            const primary = failReason || 'download failed';
            const reason = restoreFailReason ? `${primary}; power restore failed: ${restoreFailReason}` : primary;
            outcomes.push({ device: dev, status: 'failed', reason, durationMs });
            channel.appendLine(`[FAIL] ${dev.label} (${durationMs} ms) — ${reason}`);
            if (wasCancelled) {
              cancelled = true;
              for (let j = i + 1; j < devices.length; j++) {
                skipped++;
                outcomes.push({ device: devices[j], status: 'skipped', reason: 'cancelled', durationMs: 0 });
                channel.appendLine(`[SKIP] ${devices[j].label} — cancelled`);
              }
              break;
            }
          }
        }
        progress.report({ increment: step });
        // R4-P3-3 + R8-P3-9: unbound >=2-probe batch writes one deviceId-less
        // receipt iff EVERY probe succeeded; record failure instead of swallowing it.
        if (!existingBinding && devices.length >= 2 && !cancelled && succeeded === devices.length && pendingUnboundBatchFp) {
          if (!writeFlashAck(project.root, pendingUnboundBatchFp)) {
            receiptWriteFailed = true;
          }
        }
        return { total: devices.length, succeeded, failed, cancelledCount, skipped, dapSkipped: dapDevices.length, dapDevices, cancelled, outcomes };
      }
    );

    if (receiptWriteFailed) {
      const msg = t('receiptNotSaved', project.projectName);
      channel.appendLine(`[WARN] ${msg}`);
      void vscode.window.showWarningMessage(msg);
    }

    const cancelSummaryTag = summary.cancelledCount > 0 ? `, ${summary.cancelledCount} cancelled` : '';
    const dapSummaryTag = summary.dapSkipped > 0 ? `, ${summary.dapSkipped} DAP-mode skipped` : '';
    const dapNoticeSuffix = summary.dapSkipped > 0 ? t('downloadAllDapSkippedSuffix', String(summary.dapSkipped)) : '';
    // R11-P3-7 / R11-P3-11: surface ANY probe's power-restore failure (whether
    // on a cancelled probe or a failed probe in a mixed batch) with a localized
    // suffix and automatically reveal the output channel.
    const restoreNoticeSuffix = anyRestoreFailed ? t('downloadAllRestoreFailedSuffix') : '';
    channel.appendLine(
      `=== Summary: ${summary.succeeded}/${summary.total} OK, ${summary.failed} failed${cancelSummaryTag}, ${summary.skipped} skipped${dapSummaryTag} ===`
    );
    if (summary.cancelled) {
      if (anyRestoreFailed || summary.failed > 0) channel.show(true);
      vscode.window.showWarningMessage(
        t(
          'downloadAllCancelled',
          project.projectName,
          String(summary.succeeded),
          String(summary.failed),
          String(summary.cancelledCount),
          String(summary.skipped)
        ) +
          dapNoticeSuffix +
          restoreNoticeSuffix
      );
    } else if (summary.failed > 0) {
      channel.show(true);
      vscode.window.showWarningMessage(
        t('downloadAllDonePartial', project.projectName, String(summary.succeeded), String(summary.total), String(summary.failed)) +
          dapNoticeSuffix +
          restoreNoticeSuffix
      );
    } else {
      vscode.window.showInformationMessage(t('downloadAllDoneOk', project.projectName, String(summary.total)) + dapNoticeSuffix);
    }
    return summary;
  } finally {
    endBatchBuild();
  }
}

export async function flashProject(store: ProjectStore, proj?: MrsProject): Promise<void> {
  const project = proj ?? store.active;
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('progressDownloadProject', project.projectName), cancellable: true },
      (_progress, token) => downloadProject(store, project, token)
    );
  } catch (e) {
    vscode.window.showErrorMessage(`MRVC: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * State a Build And Download run pins BEFORE the build starts. An external
 * configuration switch during the make reloads `project` in place; without
 * this snapshot the post-build download would resolve `project.hexPath`,
 * `.template` values and `buildDir` against the NEW configuration and could
 * flash a stale artifact from another output directory (round16 perf P1
 * review P3-1 follow-up).
 */
export interface DownloadPin {
  cproject: MrsProject['cproject'];
  template: MrsProject['template'];
}

/** A read-only view of `project` whose configuration/template come from the
 *  pre-build snapshot. Prototype inheritance keeps every method working. */
function pinnedProjectView(project: MrsProject, pin: DownloadPin): MrsProject {
  const view = Object.create(project) as MrsProject;
  view.cproject = pin.cproject;
  view.template = pin.template;
  return view;
}

/**
 * The download pipeline shared by the Download command and Build and
 * Download (the latter calls it only after a successful build). Resolves
 * false when the download failed; a cancelled stale-target fix or "compile
 * first" stop is NOT a failure and resolves true.
 */
export async function downloadProject(
  store: ProjectStore,
  project: MrsProject,
  token?: vscode.CancellationToken,
  pin?: DownloadPin
): Promise<boolean> {
  const install = getInstall();
  let linkTarget: ResolvedLinkTarget = { multiActive: false };
  if (install) {
    const resolved = await resolveLinkForOperation(install, project, { interactive: true });
    if (!resolved.ok) return false;
    linkTarget = resolved.target;
  }
  if (linkOpActive(linkTarget.deviceId)) {
    vscode.window.showWarningMessage(t('linkOpBusy'));
    return false;
  }
  // a make run rewriting the same output tree under the download's feet
  // (round16 P3 #17): the BuildManager mirrors its guards into the
  // module-level registry, and the MRS IDE silent builds register there too.
  if (anyBuildActive(project.root)) {
    vscode.window.showWarningMessage(t('buildAlreadyRunning', project.projectName));
    return false;
  }
  const lock = tryAcquireLinkLock({ owner: 'vscode:download', deviceId: linkTarget.deviceId, projectRoot: project.root });
  if (!lock.acquired) {
    const info = describeLinkLockFailure(lock);
    if (info.isBusy) vscode.window.showWarningMessage(info.message);
    else vscode.window.showErrorMessage(info.message);
    return false;
  }
  // builds started from ANY path must refuse while this download reads the
  // output tree: register the project for the whole operation (the lock
  // alone already refuses other PROCESSES; this covers this process's paths
  // that do not check the lock)
  const endDownload = beginExternalBuild(project.root);
  let launchUtility = false;
  // ONE link operation across the WHOLE lifecycle — the pre-download checks
  // and modals, the OFF pass, the powerOffDelayMs sleep, the download task
  // and the SDI step. Between those stages the task-level latch drops to
  // zero, so the rail switch QuickPick must (and does) refuse on the
  // operation-level latch (round51 P3).
  try {
    return await runLinkOperation(
      () =>
        downloadProjectInner(
          store,
          project,
          token,
          () => {
            launchUtility = true;
          },
          pin,
          linkTarget
        ),
      linkTarget.deviceId,
      project.root
    );
  } finally {
    endDownload();
    lock.handle.release();
    if (launchUtility) openLinkUtility();
  }
}

async function downloadProjectInner(
  store: ProjectStore,
  project: MrsProject,
  token?: vscode.CancellationToken,
  onRequestUtility?: () => void,
  pin?: DownloadPin,
  linkTarget: ResolvedLinkTarget = { multiActive: false },
  batch?: BatchRunContext
): Promise<boolean> {
  const cancelled = (): false => {
    batch?.onCancel?.();
    if (!batch?.suppressUi) vscode.window.showInformationMessage(t('downloadCancelled', project.projectName));
    return false;
  };
  const fail = (msg: string): false => {
    if (batch?.suppressUi) batch.onFail(msg);
    else vscode.window.showErrorMessage(msg);
    return false;
  };
  const isCancelled = (): boolean => token?.isCancellationRequested === true;
  if (isCancelled()) return cancelled();
  const install = getInstall();
  if (!install) {
    return fail(t('installNotFound'));
  }
  // use the PRE-BUILD configuration/template for every artifact/template
  // lookup below; reloadProjectQuiet always replaces these objects, and an
  // external configuration switch may have changed their values while make
  // was running (P3-1 follow-up)
  const view = pin ? pinnedProjectView(project, pin) : project;
  // the stale-target prompt reads .template from DISK. Run it only when the
  // built configuration and the template's Target Path did not change since
  // the pin; after an external switch the on-disk file describes another
  // configuration, and healing it with the pinned artifact would corrupt
  // that configuration's value.
  if (!batch?.suppressUi) {
    const configChanged = Boolean(
      pin &&
        (pin.cproject.configName !== project.cproject.configName ||
          pin.cproject.targetName !== project.cproject.targetName ||
          pin.cproject.outputPrefix !== project.cproject.outputPrefix)
    );
    const templateChanged = configChanged || Boolean(pin && pin.template.values['Target Path'] !== project.template.values['Target Path']);
    const stale = templateChanged ? undefined : staleTargetPath(project.root, view.hexPath);
    if (stale) {
      const fix = t('templateTargetFix');
      const pick = await vscode.window.showWarningMessage(
        t('templateTargetStalePrompt', stale.old, stale.next),
        { modal: true },
        fix,
        t('templateTargetKeep')
      );
      if (pick === fix) {
        healTargetPath(project.root, view.hexPath);
        project.reload();
        // modal, not a toast: the confirmation must be seen — a plain
        // notification right after the dialog can be missed or suppressed by
        // Do Not Disturb (reported as "no message after choosing Modify")
        await vscode.window.showInformationMessage(t('templateTargetHealed', stale.old, stale.next), { modal: true });
        return true;
      }
    }
    if (isCancelled()) return cancelled();
  }

  // Nothing to flash: neither the recorded target nor the project's own
  // artifact exists (project never built). Point the user at the compile
  // step — the .template Target Path is the MRS-side way to aim elsewhere.
  const hex = resolveDownloadTarget(view);
  if (!hex || !fs.existsSync(hex)) {
    if (batch?.suppressUi) return fail(t('projectNotBuilt', view.hexPath));
    // modal like the stale-target prompt — the "build first" guidance must
    // not be missable as a fading toast. NOT a failure: the pipeline stopped
    // on a user-actionable prerequisite without attempting a download, so it
    // resolves true (the same contract as the cancelled stale-target fix).
    await vscode.window.showWarningMessage(t('projectNotBuilt', view.hexPath), { modal: true });
    return true;
  }
  if (isCancelled()) return cancelled();

  const cfg = vscode.workspace.getConfiguration('mrvc');
  const openocd = cfg.get<string>('openocd.path') || install.openocdExe;
  const boardCfg = selectBoardCfg(view, cfg);
  // power-off-reset download: de-energise before the session, the script
  // brings the rail back up (prepareFlash powerOn as its FIRST step) — the
  // rail is the session state (3.3 V until manually switched; core/powerState).
  // This is the ONE rail sample for the whole download: the plan's powerOn
  // step AND the OFF pass below (powerOffBeforeDownload receives it) must
  // share it — re-sampling later could split one download across two
  // voltages if the user switches the rail in a pre-download modal
  // (round49 P2).
  const powerOff = cfg.get<string>('flash.resetMode', 'nrst') === 'powerOff';
  const powerOn: PowerVoltage | undefined = powerOff ? powerOutputRail() : undefined;
  if (!fs.existsSync(openocd)) {
    return fail(t('openocdNotFound', openocd));
  }
  if (!fs.existsSync(boardCfg)) {
    return fail(t('openocdCfgNotFound', boardCfg));
  }

  // address priority: explicit setting → .template (written by MRS2/the
  // properties Chip page) → chip-family inference from source-file prefixes
  // (EVT trees ship without .template) → CH58x-style default
  const address =
    cfg.get<string>('flash.address') || view.template.values['Address'] || inferFlashAddressFromSources(view) || '0x00000000';
  // prepareFlash rejects a malformed address (an unset setting key, a .template
  // Address someone typed by hand). It must surface as an error message here:
  // callers like "Build And Download" await this after a successful build,
  // where a thrown error would vanish into an unhandled rejection and the
  // download would silently not happen.
  let plan: BuiltFlashPlan;
  // the flash parameters — captured once so the receipt fingerprint (written
  // after a successful download) describes exactly the plan that ran
  const verify = cfg.get<boolean>('flash.verify', true);
  const reset = cfg.get<boolean>('flash.reset', true);
  const eraseAll = String(view.template.values['Erase All'] ?? '').trim().toLowerCase() === 'true';
  const banks = view.kernel ? 2 : 1;
  // R3-P3-1: isolate OpenOCD script filenames per invocation in multi-device
  // mode so concurrent cross-process flashes of the same project to distinct
  // probes never truncate or overwrite each other's script.
  const scriptTag = linkTarget.multiActive ? freshFlashScriptTag() : undefined;
  try {
    plan = prepareFlash({
      buildDir: view.buildDir,
      address,
      verify,
      reset,
      boardCfg,
      firmware: hex,
      // .template "Erase All" checkbox (MRS2's Chip properties page): scrub
      // the whole flash before writing; dual-core cfgs expose two banks
      eraseAll,
      banks,
      powerOn,
      adapterSerial: linkTarget.adapterSerial,
      scriptTag,
    });
  } catch (e) {
    return fail(t('flashAddressInvalid', project.projectName, e instanceof Error ? e.message : String(e)));
  }

  // POSIX libmcuupdate does not support selecting among >=2 links — skip the
  // DLL-side chip/firmware pre-checks there (OpenOCD uses `adapter serial`).
  const skipPosixMultiDll = process.platform !== 'win32' && linkTarget.multiActive && (linkTarget.connectedCount ?? 0) >= 2;
  const cancelBridge = tokenToAbortSignal(token);
  const cancelSignal = cancelBridge.signal;
  try {
  // Target-chip guard BEFORE the OpenOCD spawn (MRS2/MRS3 behave the same):
  // a project built for one chip family must not be flashed into another.
  // Only an explicit "download anyway" gets past the dialog — Esc/closing it
  // cancels, and a cancelled download is reported as not completed (same as
  // declining the firmware-upgrade prompt below).
  const mismatch = skipPosixMultiDll ? undefined : await chipFamilyMismatch(install, view, linkTarget.linkIndex, cancelSignal);
  if (isCancelled()) return cancelled();
  if (mismatch) {
    if (batch?.suppressUi) {
      return fail(t('downloadAllChipMismatch', mismatch.connected, mismatch.expected));
    }
    const proceed = t('chipMismatchContinue');
    const pick = await vscode.window.showWarningMessage(
      t('chipMismatchPrompt', mismatch.connected, mismatch.expected),
      { modal: true },
      proceed,
      t('chipMismatchCancel')
    );
    if (pick !== proceed) return false;
  }

  // WCH-Link firmware check (0.2.8, READ-ONLY — detect only): an out-of-date
  // link firmware misbehaves during flashing. Best-effort and silent on any
  // check failure; an upgrade-needed result offers the WCH-LinkUtility route
  // instead of MRVC flashing the link itself (parity with MRS's pre-download
  // doUpdate check). Runs before the OpenOCD spawn so the USB device is free.
  // The result also feeds the power-off gate below (link model — no second
  // bridge round trip for it).
  let fwCheck: WlinkFirmwareCheck | undefined;
  if (!skipPosixMultiDll) {
    try {
      fwCheck = await checkWCHLinkFirmware(install, undefined, process.platform, linkTarget.linkIndex, cancelSignal);
      const fw = fwCheck;
      if (fw.state === 'upgrade-needed') {
        if (batch?.suppressUi) {
          batch.onLog(t('downloadAllFwWarn', formatLinkVersion(fw.currentVersion), formatLinkVersion(fw.expectedVersion)));
        } else {
          const openUtil = t('wchLinkFwOpenUtility');
          const continueBtn = t('wchLinkFwContinue');
          const pick = await vscode.window.showWarningMessage(
            t('wchLinkFwUpdateNeeded', fw.linkName ?? 'WCH-Link', formatLinkVersion(fw.currentVersion), formatLinkVersion(fw.expectedVersion)),
            { modal: true },
            openUtil,
            continueBtn
          );
          // ONLY an explicit "flash anyway" proceeds — Esc/closing the dialog
          // (undefined) cancels the download, matching MRS's doUpdate where a
          // dismissed confirmation aborts instead of flashing with a known-bad
          // link firmware (round2 §5)
          if (pick === continueBtn) {
            // fall through to the download
          } else {
            if (pick === openUtil) onRequestUtility?.();
            return false;
          }
        }
      }
    } catch {
      // the firmware check must never block or crash a download
    }
  }
  if (isCancelled()) return cancelled();

  // Resolve chipId / clkSpeed / dbgMode / addr when SDI Printf OR Windows
  // native multi-link flash (linkIndex >= 1) needs them.
  const sdiPrintf = String(view.template.values['SDIPrintf'] ?? '').trim().toLowerCase() === 'true';
  let sdiChipId = 0;
  let sdiClk = 1;
  let sdiDbg = 0;
  let sdiAddr = 0;
  if (sdiPrintf || linkTarget.useNativeDll) {
    const db = scanChipDb(chipDbRoot(install.resourcesDir));
    const control = db.available ? chipForTemplate(db, view.template.values) : undefined;
    sdiChipId = control && control.id > 0 ? control.id : 0;
    const clk = Number((view.template.values['CLKSpeed'] ?? '1').trim());
    sdiClk = clk === 2 || clk === 3 ? clk : 1;
    sdiDbg = (view.template.values['DebugInterfaceMode'] ?? '0').trim() === '1' ? 1 : 0;
    const parsed = /^0x/i.test(address) ? parseInt(address.slice(2), 16) : parseInt(address, 10);
    sdiAddr = Number.isFinite(parsed) ? parsed : 0;
  }
  if (linkTarget.useNativeDll && sdiChipId <= 0) {
    return fail(t('wchLinkNativeFlashNoChipId', project.projectName, String(linkTarget.linkIndex ?? '?')));
  }

  const powerBatchUi = batch
    ? { suppressUi: batch.suppressUi, stepIndex: batch.stepIndex, stepLabel: batch.stepLabel, onLog: batch.onLog, onFail: batch.onFail, onCancel: batch.onCancel }
    : undefined;
  // R9-P3-4: route restore-power failure messages separately so a failed ON
  // restore never preempts `failReason` before `fail(realFlashError)` runs.
  const restorePowerBatchUi = batch
    ? {
        suppressUi: batch.suppressUi,
        stepIndex: batch.stepIndex,
        stepLabel: batch.stepLabel,
        onLog: batch.onLog,
        onFail: batch.onRestoreFail ?? batch.onFail,
      }
    : undefined;
  if (powerOff) {
    const notice = powerLinkUnsupportedNotice(fwCheck);
    if (notice) {
      if (batch?.suppressUi) return fail(notice);
      await vscode.window.showWarningMessage(notice, { modal: true });
      return false;
    }
    const powerOffStatus: { offFailed?: boolean; cancelled?: boolean } = {};
    if (!(await powerOffBeforeDownload(view, install, cfg, powerOn, token, linkTarget, powerBatchUi, restorePowerBatchUi, powerOffStatus))) {
      // R12-P3-5 / R15-P3-13: announce "download cancelled" when OFF was
      // cancelled (either via progress token or closing the native terminal),
      // and keep it as a failure if OFF genuinely failed before any cancel.
      if ((isCancelled() || powerOffStatus.cancelled) && !powerOffStatus.offFailed) return cancelled();
      // R11-nit-3: non-batch `powerOffBeforeDownload` already surfaced the
      // specific error toast; only supply a localized fallback reason for batch
      // callers if `onFail` has not already been populated.
      if (batch?.suppressUi) batch.onFail(t('powerOffPassFailed'));
      return false;
    }
  }
  if (isCancelled()) {
    if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, 'cancelled', linkTarget, restorePowerBatchUi);
    return cancelled();
  }

  store.setActive(project);
  let handledSdiInline = false;
  if (linkTarget.useNativeDll && linkTarget.linkIndex !== undefined) {
    // Windows index >= 1: WCH openocd.exe hardcodes CH375 index 0 in USB I/O,
    // so run MRS's native McuCompilerDll FlashOperationExB with SetLinkIndex.
    // P1-1: honor `.template` Erase All (`eraseAll`), never hardcode `erase: true`.
    // P1-3: forward `flashType` and `cancelSignal` for External Flash guard & clean abort.
    // Wrap execution in a dedicated `mrvc-flash` Pseudoterminal task for both
    // single-device downloads and Download to All WCH-Links so the user sees
    // target/command/stage output in the Terminal panel just like OpenOCD
    // index-0 downloads (while also streaming stage lines to `batch.onLog`).
    const nativeOpts = {
      chipId: sdiChipId,
      clkSpeed: sdiClk,
      dbgMode: sdiDbg,
      address: sdiAddr,
      firmwarePath: hex,
      erase: eraseAll,
      program: true,
      verify,
      reset,
      sdiPrint: sdiPrintf,
      powerOn: powerOff ? powerOn : undefined,
      flashType: view.template.values['Flash Type'],
      linkIndex: linkTarget.linkIndex,
      expectedDeviceName: linkTarget.device?.deviceName,
      wchLinkDll: resolveWchLinkDll(install) ?? undefined,
    };
    let res: Awaited<ReturnType<typeof runWlinkFlash>> | undefined;
    if (typeof vscode.CustomExecution === 'function' && typeof vscode.EventEmitter === 'function') {
      const targetLabel = linkTarget.device?.label ?? `#${linkTarget.linkIndex}`;
      const stepTag = batch?.stepLabel ? ` ${batch.stepLabel}` : '';
      let ptyClosed = false;
      let startErr: unknown;
      const customKey = `flash\0${foldPathOnPlatform(project.root)}`;
      const customRun = registerCustomTaskRun(customKey, {
        signal: cancelSignal,
        onPtyClose: () => {
          ptyClosed = true;
        },
        run: async (writeln, ptySignal) => {
          const startedAt = Date.now();
          writeln(`* Executing MRVC native download${stepTag}: ${project.projectName}`);
          writeln(`  Target:   ${targetLabel} (Windows native McuCompilerDll, linkIndex=${nativeOpts.linkIndex})`);
          writeln(`  Firmware: ${hex}`);
          writeln(
            `  Options:  address=${address}, chipId=${sdiChipId}, clkSpeed=${sdiClk}, dbgMode=${sdiDbg}, eraseAll=${eraseAll}, verify=${verify}, reset=${reset}, sdiPrint=${sdiPrintf}` +
              (nativeOpts.powerOn ? `, powerOn=${nativeOpts.powerOn}` : '')
          );
          writeln('');
          if (ptySignal.aborted) {
            res = { ok: false, cancelled: true, error: 'operation cancelled' };
            writeln('MRVC: download cancelled.');
            return 1;
          }
          try {
            const r = await runWlinkFlash(install, {
              ...nativeOpts,
              signal: ptySignal,
              onOutput: (line) => {
                writeln(line);
                batch?.onLog(line);
              },
            });
            res = r;
            const sec = ((Date.now() - startedAt) / 1000).toFixed(2);
            if (r.ok) {
              writeln('');
              writeln(`MRVC: download "${project.projectName}" to ${targetLabel} succeeded (${sec}s).`);
              return 0;
            }
            if (r.cancelled) {
              writeln('');
              writeln(`MRVC: download "${project.projectName}" cancelled.`);
              return 1;
            }
            writeln('');
            writeln(`MRVC: download "${project.projectName}" failed: ${r.error ?? String(r.code ?? 'unknown')} (${sec}s).`);
            return typeof r.code === 'number' && r.code > 0 ? r.code : 1;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            res = { ok: false, error: msg };
            writeln('');
            writeln(`MRVC: download "${project.projectName}" failed: ${msg}`);
            return 1;
          }
        },
      });
      const nativeTask = new vscode.Task(
        { type: 'mrvc-flash', task: 'flash', project: project.projectName, root: project.root },
        vscode.TaskScope.Workspace,
        `MRVC: download - ${project.projectName}`,
        'MRVC',
        customRun.execution
      );
      nativeTask.presentationOptions = {
        reveal: vscode.TaskRevealKind.Always,
        panel: vscode.TaskPanelKind.Dedicated,
        clear: !batch || batch.stepIndex === 0,
      };
      try {
        await executeFlashTask(nativeTask, token, {
          onStartFailed: (err) => {
            startErr = err;
          },
        });
      } finally {
        customRun.dispose();
      }
      if (!res) {
        // R15-P3-13: closing the terminal tab invokes `pty.close()` and may end
        // the task before the aborted bridge child finishes exiting; classify
        // that as cancellation instead of "task failed to start".
        const startDetail = startErr instanceof Error ? startErr.message : startErr !== undefined ? String(startErr) : '';
        res =
          isCancelled() || ptyClosed
            ? { ok: false, cancelled: true, error: 'operation cancelled' }
            : { ok: false, error: startDetail ? `native flash task failed to start: ${startDetail}` : 'native flash task failed to start' };
      }
    } else {
      res = await runWlinkFlash(install, { ...nativeOpts, signal: cancelSignal, onOutput: batch?.onLog });
    }
    if (isCancelled() || res.cancelled) {
      if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, 'cancelled', linkTarget, restorePowerBatchUi);
      return cancelled();
    }
    if (!res.ok) {
      if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, 'failed', linkTarget, restorePowerBatchUi);
      return fail(
        t(
          'wchLinkNativeFlashFailed',
          project.projectName,
          linkTarget.device?.label ?? `#${linkTarget.linkIndex}`,
          res.error ?? String(res.code ?? 'unknown')
        )
      );
    }
    handledSdiInline = sdiPrintf;
    if (!batch?.suppressUi) {
      vscode.window.showInformationMessage(
        t('wchLinkNativeFlashDone', project.projectName, linkTarget.device?.label ?? `#${linkTarget.linkIndex}`)
      );
    }
  } else {
    const task = new vscode.Task(
      { type: 'mrvc-flash', task: 'flash', project: project.projectName, root: project.root },
      `MRVC: download - ${project.projectName}`,
      'MRVC',
      new vscode.ProcessExecution(openocd, plan.args, { cwd: project.root })
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: !batch || batch.stepIndex === 0,
    };
    // NO -l on the main download (progress belongs in the terminal); the
    // power-off pass has its own log classifier.
    const code = await executeFlashTask(task, token);
    if (isCancelled()) {
      if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, 'cancelled', linkTarget, restorePowerBatchUi);
      return cancelled();
    }
    if (code !== 0) {
      // NOT a cancellation: the ON restore must say so instead of claiming the
      // user cancelled the download (round16 P3 #41); a task that ended with
      // no exit code at all is an abort, not a make failure
      if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, code === undefined ? 'aborted' : 'failed', linkTarget, restorePowerBatchUi);
      return fail(t('downloadFailed', project.projectName, code ?? 'unknown'));
    }
  }
  // the MCP flash/power tools' gate: a successful manual download records the
  // receipt WITH the fingerprint of the plan that ran (script sha hashes the
  // in-memory `plan.scriptText` so another process cannot skew it — R3-P3-1;
  // `resolveReceiptPolicy` aligns deviceId with what plain MCP resolves —
  // R3-P2-1) — never blocks or fails the download
  const projectBinding = !batch ? readWchLinkBinding(project.root) : null;
  // R7-P2-2: when an unbound project resolved a probe via workspace
  // `mrvc.wchlink.defaultDevice` (`resolvedSource === 'default'`), bind that
  // resolved `deviceId` into the receipt so subsequent plain MCP calls route
  // to the same probe instead of hitting `ambiguous` or legacy `index 0`.
  const receiptDecision = batch
    ? { write: batch.shouldWriteAck, deviceId: batch.receiptDeviceId }
    : resolveReceiptPolicy({
        targetDevice: linkTarget.device,
        targetDeviceId: linkTarget.deviceId,
        boundBinding: projectBinding,
        boundDeviceId:
          !projectBinding && linkTarget.resolvedSource === 'default' ? linkTarget.deviceId : undefined,
        // R5-P3-1 + R6-P3-1 + R8-P3-6: fall back to a deviceId-less receipt when
        // multi-device resolved <=1 probe OR when a session-only pick (`explicit`)
        // could not persist its binding; legacy extension runs tag `linkMode:'legacy'`.
        allowUnboundFallback:
          linkTarget.multiActive && ((linkTarget.connectedCount ?? 0) <= 1 || linkTarget.resolvedSource === 'explicit'),
        allowLegacyOverwrite: !linkTarget.multiActive,
      });
  if (receiptDecision.write || batch?.onReceiptPlan) {
    const receiptFp = fingerprintFlashPlan({
      scriptText: plan.scriptText,
      firmware: hex,
      boardCfg,
      openocdExe: openocd,
      address,
      verify,
      reset,
      eraseAll,
      banks,
      powerOn: powerOn ?? null,
      deviceId: receiptDecision.write ? receiptDecision.deviceId : undefined,
      linkMode: batch ? batch.linkMode : linkTarget.multiActive ? 'multi' : 'legacy',
    });
    if (receiptDecision.write) {
      const ack = writeFlashAck(project.root, receiptFp);
      if (!ack) {
        if (batch?.suppressUi) batch.onReceiptFailed?.();
        else void vscode.window.showWarningMessage(t('receiptNotSaved', project.projectName));
      }
    } else if (batch?.onReceiptPlan) {
      batch.onReceiptPlan(receiptFp);
    }
  }
  if (handledSdiInline) {
    noteSdiPrintfEnabled();
  } else if (sdiPrintf) {
    if (skipPosixMultiDll) {
      // R8-P2-2: fail-closed on POSIX with >=2 probes — libmcuupdate's
      // OpenDevice() takes no probe selector and would toggle SDI on whichever
      // probe the OS enumerates first (outside that probe's per-device lock).
      const detail = t('sdiPrintfPosixMultiUnsupported', project.projectName, String(linkTarget.connectedCount ?? 2));
      noteSdiPrintfFailed(detail);
      if (batch?.suppressUi) batch.onLog(detail);
      else await vscode.window.showWarningMessage(detail);
    } else if (sdiChipId > 0) {
      try {
        const r = await runWlinkOp(install, 'sdiPrint', {
          chipId: sdiChipId,
          clkSpeed: sdiClk,
          dbgMode: sdiDbg,
          flashAddress: sdiAddr,
          flashPath: hex,
          linkIndex: linkTarget.linkIndex,
          signal: cancelSignal,
        });
        if (!r.ok) {
          noteSdiPrintfFailed(r.error ?? `code ${r.result ?? '?'}`);
          if (batch?.suppressUi) batch.onLog(t('sdiPrintfPassFailed', project.projectName, r.error ?? `code ${r.result ?? '?'}`));
          else await vscode.window.showWarningMessage(t('sdiPrintfPassFailed', project.projectName, r.error ?? `code ${r.result ?? '?'}`));
        } else {
          noteSdiPrintfEnabled();
        }
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        noteSdiPrintfFailed(detail);
        if (batch?.suppressUi) batch.onLog(t('sdiPrintfPassFailed', project.projectName, detail));
        else await vscode.window.showWarningMessage(t('sdiPrintfPassFailed', project.projectName, detail));
      }
    } else {
      // The download requested SDI Printf but the chip db gave no control id,
      // so the reset+enable pass cannot run. Record it as a failed attempt:
      // otherwise a stale `enabled`/`notRequested` from an earlier download
      // would claim this download succeeded when it never touched the link.
      const detail = t('sdiPrintfNoChipId', project.projectName);
      noteSdiPrintfFailed(detail);
      if (batch?.suppressUi) batch.onLog(detail);
      else await vscode.window.showWarningMessage(detail);
    }
  } else {
    // a plain download never disables the link's sticky SDI switch, but the
    // row should at least show that THIS download did not request it
    noteSdiPrintfNotRequested();
  }
  return true;
  } finally {
    cancelBridge.dispose();
    if (scriptTag) cleanupFlashScript(plan.scriptPath);
  }
}

const activeUtilityDeactivateHooks = new Set<() => void>();

/** Detach or release active WCH-LinkUtility locks on extension deactivation
 *  (R8-P3-13): if the spawned GUI process is still running and its lock was
 *  bound to the child PID, detach WITHOUT deleting the lock so other windows /
 *  MCP continue respecting the live GUI (and reclaim immediately once the user
 *  closes WCH-LinkUtility); otherwise release immediately. */
export function releaseActiveLinkUtilityLocks(): void {
  for (const onDeactivate of [...activeUtilityDeactivateHooks]) {
    try {
      onDeactivate();
    } catch {
      // best-effort cleanup
    }
  }
  activeUtilityDeactivateHooks.clear();
}

export function openLinkUtility(): void {
  const install = getInstall();
  if (!install || !fs.existsSync(install.linkUtilityExe)) {
    vscode.window.showErrorMessage(t('linkUtilityNotFound'));
    return;
  }
  if (linkOpActive()) {
    vscode.window.showWarningMessage(t('linkOpBusy'));
    return;
  }
  const lock = tryAcquireLinkLock({ owner: LINK_UTILITY_OWNER });
  if (!lock.acquired) {
    const info = describeLinkLockFailure(lock);
    if (info.isBusy) vscode.window.showWarningMessage(info.message);
    else vscode.window.showErrorMessage(info.message);
    return;
  }
  let settled = false;
  let boundChild: cp.ChildProcess | undefined;
  let boundToChildPid = false;
  let bindRetry: ReturnType<typeof setInterval> | undefined;
  const stopBindRetry = (): void => {
    if (bindRetry) {
      clearInterval(bindRetry);
      bindRetry = undefined;
    }
  };
  const releaseLock = (): void => {
    if (settled) return;
    settled = true;
    stopBindRetry();
    activeUtilityDeactivateHooks.delete(onDeactivate);
    lock.handle.release();
  };
  let tryBindRef: (() => boolean) | undefined;
  const onDeactivate = (): void => {
    if (settled) return;
    const childAlive = Boolean(
      boundChild &&
        boundChild.pid &&
        (boundChild.exitCode ?? null) === null &&
        (boundChild.signalCode ?? null) === null
    );
    // R15-P3-15: if the GUI child is still running at host deactivate time
    // (either before the first retry tick or after retries were exhausted),
    // make one final synchronous bind attempt and detach rather than deleting
    // the cross-process lock underneath the running GUI.
    if (childAlive && !boundToChildPid && tryBindRef) {
      boundToChildPid = tryBindRef();
    }
    if (childAlive && lock.handle.detach) {
      settled = true;
      stopBindRetry();
      activeUtilityDeactivateHooks.delete(onDeactivate);
      lock.handle.detach();
      return;
    }
    releaseLock();
  };
  activeUtilityDeactivateHooks.add(onDeactivate);
  // Launch WCH-LinkUtility directly via OS process spawn (matching mrsTools.ts)
  // rather than vscode.Task / ConPTY: WCH-LinkUtility.exe is a Win32 GUI
  // executable, and running GUI apps under a hidden VS Code ConPTY task can
  // fail to fire `onDidEndTaskProcess` when the GUI window closes, leaving the
  // cross-process lock held and renewed by the extension host until VS Code
  // exits. Tracking the child process directly releases the lock immediately
  // on `exit`, `close`, or `error` — and binding the lock payload to `child.pid`
  // keeps the lock alive across VS Code reload/close until the GUI itself exits
  // (R8-P3-13), while still NOT raising `linkOpActive()` so build gates stay
  // unblocked (round16 P3 #17).
  try {
    const child = cp.spawn(install.linkUtilityExe, [], {
      cwd: path.dirname(install.linkUtilityExe),
      stdio: 'ignore',
      windowsHide: false,
    });
    boundChild = child;
    if (child.pid && lock.handle.bindToChildPid) {
      const tryBind = (): boolean => {
        if (settled || !child.pid || !lock.handle.bindToChildPid) return false;
        try {
          return lock.handle.bindToChildPid(child.pid);
        } catch {
          return false;
        }
      };
      tryBindRef = tryBind;
      boundToChildPid = tryBind();
      if (!boundToChildPid) {
        // a transient refusal (e.g. a scanner holding the lock file) must not
        // silently fall back to releasing the lock on host exit while the GUI
        // is still running: retry briefly until bound, settled or exited
        let tries = 0;
        bindRetry = setInterval(() => {
          if (settled || ++tries > 10) {
            stopBindRetry();
            return;
          }
          if (tryBind()) {
            boundToChildPid = true;
            stopBindRetry();
          }
        }, 100);
        bindRetry.unref?.();
      }
    }
    child.once('exit', releaseLock);
    child.once('close', releaseLock);
    child.once('error', (e) => {
      releaseLock();
      vscode.window.showErrorMessage(t('mrsToolsStartFailed', 'WCH-LinkUtility', e.message));
    });
  } catch (e) {
    releaseLock();
    const detail = e instanceof Error ? e.message : String(e);
    vscode.window.showErrorMessage(t('mrsToolsStartFailed', 'WCH-LinkUtility', detail));
  }
}

export function openMrsTerminal(store: ProjectStore): void {
  const install = getInstall();
  if (!install) {
    vscode.window.showErrorMessage(t('installNotFound'));
    return;
  }
  const toolDirs: string[] = [];
  const tc = store.active?.toolchain(install, vscode.workspace.getConfiguration('mrvc').get('toolchain', 'auto'));
  if (tc) toolDirs.push(path.join(tc.dir, 'bin'));
  const envPath = [...toolDirs, install.makeBin, path.dirname(install.openocdExe), process.env['PATH'] ?? '']
    .filter(Boolean)
    .join(path.delimiter);
  const terminal = vscode.window.createTerminal({
    name: 'MRS Command Line',
    env: { ...process.env, PATH: envPath },
    cwd: store.active?.root,
  });
  terminal.show();
  // double quotes: the parentheses are a PowerShell sub-expression and a
  // bash/zsh syntax error in an unquoted echo argument (round16 P3 #42)
  terminal.sendText('echo "MRVC toolchain environment ready (gcc, make, openocd on PATH)"');
}
