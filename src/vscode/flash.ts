/**
 * Flash (download) via OpenOCD (run as a VSCode task so output/stop come
 * for free), plus the WCH-LinkUtility GUI launcher and the MRS terminal.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ProjectStore, MrsProject, getInstall } from './projects';
import { prepareFlash, inferFlashAddress, FlashPlan, PowerVoltage } from '../core/flash';
import { healTargetPath, staleTargetPath } from '../core/templateFile';
import { scanSources } from '../core/scan';
import { checkWCHLinkFirmware, formatLinkVersion, runWlinkOp, wchlinkFirmwareCfgPath, WlinkFirmwareCheck } from '../core/wlink';
import { MrsInstall } from '../core/toolchain';
import { chipDbRoot, scanChipDb, chipForTemplate, guardLinkedChip } from '../core/chipdb';
import { describeLinkLockFailure, executeFlashTask, linkOpActive, powerLinkUnsupportedNotice, powerOffBeforeDownload, restorePowerAfterCancel, runLinkOperation, selectBoardCfg } from './powerCycle';
import { waitTaskProcess } from './taskRunner';
import { writeFlashAck, fingerprintFlashPlan } from '../core/flashAck';
import { noteSdiPrintfEnabled, noteSdiPrintfFailed, noteSdiPrintfNotRequested } from '../core/sdiState';
import { powerOutputRail } from '../core/powerState';
import { t } from '../core/i18n';
import { tryAcquireLinkLock, LINK_UTILITY_OWNER } from '../core/linkLock';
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
  project: MrsProject
): Promise<{ connected: string; expected: string } | undefined> {
  if (!fs.existsSync(wchlinkFirmwareCfgPath(install))) return undefined;
  const db = scanChipDb(chipDbRoot(install.resourcesDir));
  if (!db.available) return undefined;
  // guardLinkedChip resolves the project target BEFORE querying: a
  // .template-less EVT project has no target chip to compare against, so the
  // link query (a PowerShell round trip on Windows) is skipped entirely
  return guardLinkedChip(db, project.template.values, async () => {
    try {
      const r = await runWlinkOp(install, 'queryMcuId', { chipId: 0, clkSpeed: 1, dbgMode: 0 });
      return { result: r.result, initState: r.initState };
    } catch {
      return {};
    }
  });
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
  if (linkOpActive()) {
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
  const lock = tryAcquireLinkLock({ owner: 'vscode:download' });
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
    return await runLinkOperation(() =>
      downloadProjectInner(
        store,
        project,
        token,
        () => {
          launchUtility = true;
        },
        pin
      )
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
  pin?: DownloadPin
): Promise<boolean> {
  const cancelled = (): false => {
    vscode.window.showInformationMessage(t('downloadCancelled', project.projectName));
    return false;
  };
  const isCancelled = (): boolean => token?.isCancellationRequested === true;
  if (isCancelled()) return cancelled();
  const install = getInstall();
  if (!install) {
    vscode.window.showErrorMessage(t('installNotFound'));
    return false;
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

  // Nothing to flash: neither the recorded target nor the project's own
  // artifact exists (project never built). Point the user at the compile
  // step — the .template Target Path is the MRS-side way to aim elsewhere.
  const hex = resolveDownloadTarget(view);
  if (!hex || !fs.existsSync(hex)) {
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
    vscode.window.showErrorMessage(t('openocdNotFound', openocd));
    return false;
  }
  if (!fs.existsSync(boardCfg)) {
    vscode.window.showErrorMessage(t('openocdCfgNotFound', boardCfg));
    return false;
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
  let plan: FlashPlan;
  // the flash parameters — captured once so the receipt fingerprint (written
  // after a successful download) describes exactly the plan that ran
  const verify = cfg.get<boolean>('flash.verify', true);
  const reset = cfg.get<boolean>('flash.reset', true);
  const eraseAll = String(view.template.values['Erase All'] ?? '').trim().toLowerCase() === 'true';
  const banks = view.kernel ? 2 : 1;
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
    });
  } catch (e) {
    vscode.window.showErrorMessage(t('flashAddressInvalid', project.projectName, e instanceof Error ? e.message : String(e)));
    return false;
  }

  // Target-chip guard BEFORE the OpenOCD spawn (MRS2/MRS3 behave the same):
  // a project built for one chip family must not be flashed into another.
  // Only an explicit "download anyway" gets past the dialog — Esc/closing it
  // cancels, and a cancelled download is reported as not completed (same as
  // declining the firmware-upgrade prompt below).
  const mismatch = await chipFamilyMismatch(install, view);
  if (isCancelled()) return cancelled();
  if (mismatch) {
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
  try {
    fwCheck = await checkWCHLinkFirmware(install);
    const fw = fwCheck;
    if (fw.state === 'upgrade-needed') {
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
  } catch {
    // the firmware check must never block or crash a download
  }
  if (isCancelled()) return cancelled();

  // SDI Printf (.template SDIPrintf=true). MRS's own mechanism is NOT
  // OpenOCD's `sdi_printf` (that re-enumerates the link and kills the
  // session); it is MRSFunc_FlashOperationExB with flags RESET|SDIPrintf.
  // The vendor sequence resets the target and enables the link's SDI
  // forwarder in one DLL session — verified on a CH394Q EVT: the boot banner
  // appears on the WCH-Link CDC port. The pass runs AFTER the OpenOCD
  // download so the flash itself stays on the tested OpenOCD path.
  const sdiPrintf = String(view.template.values['SDIPrintf'] ?? '').trim().toLowerCase() === 'true';
  let sdiChipId = 0;
  let sdiClk = 1;
  let sdiDbg = 0;
  let sdiAddr = 0;
  if (sdiPrintf) {
    const db = scanChipDb(chipDbRoot(install.resourcesDir));
    const control = db.available ? chipForTemplate(db, view.template.values) : undefined;
    sdiChipId = control && control.id > 0 ? control.id : 0;
    const clk = Number((view.template.values['CLKSpeed'] ?? '1').trim());
    sdiClk = clk === 2 || clk === 3 ? clk : 1;
    sdiDbg = (view.template.values['DebugInterfaceMode'] ?? '0').trim() === '1' ? 1 : 0;
    const parsed = /^0x/i.test(address) ? parseInt(address.slice(2), 16) : parseInt(address, 10);
    sdiAddr = Number.isFinite(parsed) ? parsed : 0;
  }

  // Power-off-reset download (mrvc.flash.resetMode=powerOff): de-energise
  // the target with a short OpenOCD pass, wait the configured delay, and let
  // the main session bring the rail back up (the script's first powerOn
  // step) — the "one power-down, power-up and download in ONE OpenOCD
  // session" flow. Runs AFTER the guard and firmware checks so the USB
  // device is exclusively ours, like every other link access. The plain
  // WCH-Link cannot switch the rail at all (WCH docs: LinkE/DAPLink/LinkW
  // only) — the known linkId from the firmware check gates that case with
  // an explicit modal instead of two OpenOCD passes that cannot work.
  if (powerOff) {
    const notice = powerLinkUnsupportedNotice(fwCheck);
    if (notice) {
      await vscode.window.showWarningMessage(notice, { modal: true });
      return false;
    }
    if (!(await powerOffBeforeDownload(view, install, cfg, powerOn, token))) return isCancelled() ? cancelled() : false;
  }
  if (isCancelled()) {
    if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, 'cancelled');
    return cancelled();
  }

  store.setActive(project);
  const task = new vscode.Task(
    { type: 'mrvc-flash', task: 'flash', project: project.projectName, root: project.root },
    `MRVC: download - ${project.projectName}`,
    'MRVC',
    new vscode.ProcessExecution(openocd, plan.args, { cwd: project.root })
  );
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
  // NO -l on the main download (progress belongs in the terminal); the
  // power-off pass has its own log classifier.
  const code = await executeFlashTask(task, token);
  if (isCancelled()) {
    if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, 'cancelled');
    return cancelled();
  }
  if (code !== 0) {
    // NOT a cancellation: the ON restore must say so instead of claiming the
    // user cancelled the download (round16 P3 #41); a task that ended with
    // no exit code at all is an abort, not a make failure
    if (powerOff && powerOn) await restorePowerAfterCancel(view, install, cfg, powerOn, code === undefined ? 'aborted' : 'failed');
    vscode.window.showErrorMessage(t('downloadFailed', project.projectName, code ?? 'unknown'));
    return false;
  }
  // the MCP flash/power tools' gate: a successful manual download records the
  // receipt WITH the fingerprint of the plan that ran (script sha binds
  // address/verify/reset/eraseAll/banks; plus firmware/board cfg paths, cfg
  // content and the openocd binary) — never blocks or fails the download
  const ack = writeFlashAck(
    project.root,
    fingerprintFlashPlan({
      scriptPath: plan.scriptPath,
      firmware: hex,
      boardCfg,
      openocdExe: openocd,
      address,
      verify,
      reset,
      eraseAll,
      banks,
      powerOn: powerOn ?? null,
    })
  );
  if (!ack) {
    void vscode.window.showWarningMessage(t('receiptNotSaved', project.projectName));
  }
  // SDI Printf: MRS's native reset+enable pass (see core/wlink `sdiPrint`).
  // The VSCode SDI PRINT monitor is deliberately NOT opened here — the user
  // may keep their own serial tool (e.g. SSCOM) on the WCH-Link CDC port, and
  // an automatic open would collide with it. To capture the boot banner, open
  // MRVC's monitor manually BEFORE the download: this pass is the reset that
  // produces it. A failure is reported but never turns the (already
  // successful) download into a failure.
  if (sdiPrintf) {
    if (sdiChipId > 0) {
      try {
        const r = await runWlinkOp(install, 'sdiPrint', {
          chipId: sdiChipId,
          clkSpeed: sdiClk,
          dbgMode: sdiDbg,
          flashAddress: sdiAddr,
          flashPath: hex,
        });
        if (!r.ok) {
          noteSdiPrintfFailed(r.error ?? `code ${r.result ?? '?'}`);
          await vscode.window.showWarningMessage(t('sdiPrintfPassFailed', project.projectName, r.error ?? `code ${r.result ?? '?'}`));
        } else {
          noteSdiPrintfEnabled();
        }
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        noteSdiPrintfFailed(detail);
        await vscode.window.showWarningMessage(t('sdiPrintfPassFailed', project.projectName, detail));
      }
    } else {
      // The download requested SDI Printf but the chip db gave no control id,
      // so the reset+enable pass cannot run. Record it as a failed attempt:
      // otherwise a stale `enabled`/`notRequested` from an earlier download
      // would claim this download succeeded when it never touched the link.
      const detail = t('sdiPrintfNoChipId', project.projectName);
      noteSdiPrintfFailed(detail);
      await vscode.window.showWarningMessage(detail);
    }
  } else {
    // a plain download never disables the link's sticky SDI switch, but the
    // row should at least show that THIS download did not request it
    noteSdiPrintfNotRequested();
  }
  return true;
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
  const task = new vscode.Task(
    { type: 'mrvc-tool', task: 'wch-link-utility' },
    'MRVC: WCH-LinkUtility',
    'MRVC',
    new vscode.ProcessExecution(install.linkUtilityExe, [], { cwd: path.dirname(install.linkUtilityExe) })
  );
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Never };
  // The GUI session holds the cross-process lock for its whole lifetime, so
  // flash/power operations stay refused — but it must NOT raise the
  // operation latch: build-type gates ignore a utility-owned lock and would
  // otherwise stay blocked until the tool window closes (round16 P3 #17).
  void waitTaskProcess(task, 'mrvc-tool').finally(() => lock.handle.release());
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
