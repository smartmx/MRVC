/**
 * VS Code orchestration for multi-WCH-Link selection and per-project binding
 * (0.4.1). Thin UI layer over pure `core/wlinkDevices.ts`.
 *
 * Activation rules:
 *  - Full MounRiver Studio IDE (`install.kind === 'ide'`) is required for any
 *    WCH-Link enumeration; standalone toolchains always stay on legacy single-link.
 *  - On full IDE installs, `Select WCH-Link Debugger`, `Download to All WCH-Links`,
 *    sole-probe direct download (including Windows CH375 `index >= 1` via native DLL),
 *    and 0-RV DAP-mode switch prompts work regardless of `mrvc.wchlink.multiDevice`.
 *  - Multi-probe (>= 2 RV probes) selection, per-project binding routing, and
 *    per-device concurrency activate when `mrvc.wchlink.multiDevice` is true OR
 *    when the project already carries an explicit saved binding in
 *    `.vscode/mrvc/wchlink-target.json`.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { MrsInstall } from '../core/toolchain';
import { stripJsonc } from '../core/jsonc';
import { resolveCommLib, switchWchLinkDapToRv } from '../core/wlink';
import { tryAcquireLinkLock } from '../core/linkLock';
import {
  clearWchLinkBinding,
  enumerateWchLinks,
  isMultiLinkEffective,
  isTransientIndexDeviceId,
  matchesDeviceId,
  matchesWchLinkBinding,
  normalizeDeviceId,
  readWchLinkBinding,
  resolvePosixAdapterSerial,
  resolveTargetWchLink,
  WchLinkBinding,
  WchLinkDevice,
  writeWchLinkBinding,
} from '../core/wlinkDevices';
import { t } from '../core/i18n';
import { getInstall, MrsProject, ProjectStore } from './projects';
import { describeLinkLockFailure, linkOpActive, runLinkOperation } from './powerCycle';

let bindingChangedEmitter: vscode.EventEmitter<string> | undefined;
function getBindingChangedEmitter(): vscode.EventEmitter<string> | undefined {
  if (!bindingChangedEmitter && typeof vscode.EventEmitter === 'function') {
    bindingChangedEmitter = new vscode.EventEmitter<string>();
  }
  return bindingChangedEmitter;
}
export const onWchLinkBindingChanged: vscode.Event<string> = (listener, thisArgs, disposables) => {
  const em = getBindingChangedEmitter();
  return em ? em.event(listener, thisArgs, disposables) : { dispose: () => undefined };
};

interface ProjectLocalWchLinkSettings {
  multiDevice?: boolean;
  defaultDevice?: string;
}

/** Read explicit `mrvc.wchlink.*` overrides from `<projectRoot>/.vscode/settings.json`
 *  so sub-projects discovered under a parent workspace folder honor their own
 *  project-level `.vscode/settings.json` (containment-checked, refuses symlinks). */
function readProjectLocalWchLinkSettings(projectRoot?: string): ProjectLocalWchLinkSettings {
  if (!projectRoot || typeof projectRoot !== 'string') return {};
  try {
    const rootAbs = path.resolve(projectRoot);
    const vsDir = path.join(rootAbs, '.vscode');
    if (!fs.existsSync(vsDir)) return {};
    const vsStat = fs.lstatSync(vsDir);
    if (vsStat.isSymbolicLink() || !vsStat.isDirectory()) return {};
    const settingsPath = path.join(vsDir, 'settings.json');
    if (!fs.existsSync(settingsPath)) return {};
    const fileStat = fs.lstatSync(settingsPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > 256 * 1024) return {};
    const raw = fs.readFileSync(settingsPath, 'utf-8');
    const cleaned = stripJsonc(raw).replace(/,\s*([}\]])/g, '$1');
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: ProjectLocalWchLinkSettings = {};
    // VS Code reads both flat dotted keys and nested section objects in
    // settings.json; look up `mrvc.wchlink.*` in either form (flat first).
    const mrvcObj = parsed['mrvc'] && typeof parsed['mrvc'] === 'object' && !Array.isArray(parsed['mrvc'])
      ? (parsed['mrvc'] as Record<string, unknown>)
      : undefined;
    const wchlinkObj = mrvcObj && mrvcObj['wchlink'] && typeof mrvcObj['wchlink'] === 'object' && !Array.isArray(mrvcObj['wchlink'])
      ? (mrvcObj['wchlink'] as Record<string, unknown>)
      : undefined;
    const multiRaw = parsed['mrvc.wchlink.multiDevice'] !== undefined ? parsed['mrvc.wchlink.multiDevice'] : wchlinkObj?.['multiDevice'];
    if (typeof multiRaw === 'boolean') {
      out.multiDevice = multiRaw;
    }
    const devRaw = parsed['mrvc.wchlink.defaultDevice'] !== undefined ? parsed['mrvc.wchlink.defaultDevice'] : wchlinkObj?.['defaultDevice'];
    if (typeof devRaw === 'string') {
      out.defaultDevice = devRaw.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** Runtime-safe typed configuration readers (R16-P3-20): VS Code returns raw
 *  JSON values from settings.json regardless of schema; malformed values such
 *  as `defaultDevice: 123` or `multiDevice: "false"` must never crash
 *  activation or invert boolean toggles. */
export function readBoolSetting(cfg: vscode.WorkspaceConfiguration, key: string, fallback: boolean): boolean {
  const v: unknown = cfg.get(key);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return fallback;
}

export function readStringSetting(cfg: vscode.WorkspaceConfiguration, key: string, fallback = ''): string {
  const v: unknown = cfg.get(key);
  return typeof v === 'string' ? v.trim() : fallback;
}

export function readNumberSetting(cfg: vscode.WorkspaceConfiguration, key: string, fallback: number): number {
  const v: unknown = cfg.get(key);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

/** Resolve effective `mrvc.wchlink.*` settings for `projectRoot`, passing the
 *  project resource URI to VS Code's configuration API (multi-root folder scope)
 *  and honoring any sub-project `<projectRoot>/.vscode/settings.json` override. */
export function resolveEffectiveWchLinkConfig(
  projectRoot?: string,
  opts?: { cfg?: vscode.WorkspaceConfiguration; vscodeApi?: typeof vscode }
): {
  cfg: vscode.WorkspaceConfiguration;
  multiEnabled: boolean;
  defaultDeviceId: string;
} {
  const vs = opts?.vscodeApi ?? vscode;
  const scopeUri =
    projectRoot && typeof vs.Uri?.file === 'function' ? vs.Uri.file(projectRoot) : undefined;
  const cfg = opts?.cfg ?? vs.workspace.getConfiguration('mrvc', scopeUri);
  const local = opts?.cfg ? {} : readProjectLocalWchLinkSettings(projectRoot);
  const multiEnabled =
    local.multiDevice !== undefined ? local.multiDevice : readBoolSetting(cfg, 'wchlink.multiDevice', false);
  const defaultDeviceId =
    local.defaultDevice !== undefined ? local.defaultDevice : readStringSetting(cfg, 'wchlink.defaultDevice', '');
  return { cfg, multiEnabled, defaultDeviceId };
}

export interface ResolvedLinkTarget {
  /** true iff mrvc.wchlink.multiDevice is enabled AND install.kind === 'ide' */
  multiActive: boolean;
  device?: WchLinkDevice;
  /** stable hardware identity (`sn:...` / `loc:...`) for lock & receipt */
  deviceId?: string;
  /** Windows driver enumeration index (0..15) */
  linkIndex?: number;
  /** POSIX OpenOCD `-c "adapter serial <serial>"` value */
  adapterSerial?: string;
  /** Windows index >= 1: WCH openocd.exe hardcodes CH375 index 0 in USB I/O,
   *  so flash & power operations route through McuCompilerDll instead */
  useNativeDll?: boolean;
  /** number of WCH-Links currently attached (for POSIX libmcuupdate gate) */
  connectedCount?: number;
  /** how the device was selected (used to record `defaultDevice` in receipts, R7-P2-2) */
  resolvedSource?: 'explicit' | 'project' | 'default' | 'single';
  /** Windows CH375 device path carried for slot-0 hotplug verification even in
   *  legacy `multiActive: false` single-probe mode (R21-P3-13 / R21-P3-14). */
  guardDeviceName?: string;
}

export type ResolveLinkOutcome =
  | { ok: true; target: ResolvedLinkTarget }
  | { ok: false; cancelled?: boolean; message?: string };

export function toResolvedLinkTarget(
  device: WchLinkDevice,
  connectedCount: number,
  resolvedSource?: 'explicit' | 'project' | 'default' | 'single'
): ResolvedLinkTarget {
  const isWin = process.platform === 'win32';
  const posixSer = resolvePosixAdapterSerial(device, connectedCount);
  return {
    multiActive: true,
    device,
    deviceId: device.deviceId,
    linkIndex: device.index,
    adapterSerial: posixSer.ok ? posixSer.adapterSerial : undefined,
    useNativeDll: isWin && device.index >= 1,
    connectedCount,
    ...(resolvedSource ? { resolvedSource } : {}),
  };
}

function toTarget(
  device: WchLinkDevice,
  connectedCount: number,
  resolvedSource?: 'explicit' | 'project' | 'default' | 'single'
): ResolvedLinkTarget {
  return toResolvedLinkTarget(device, connectedCount, resolvedSource);
}

export type PromptDapSwitchResult =
  | { action: 'switched'; devices: WchLinkDevice[]; dapDevices: WchLinkDevice[]; reenumerated: boolean }
  | { action: 'clear-binding' }
  | { action: 'dismissed' };

function sleepMs(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

function sameProbeIdentity(a: WchLinkDevice, b: WchLinkDevice): boolean {
  if (!isTransientIndexDeviceId(b.deviceId) && matchesDeviceId(a, b.deviceId)) return true;
  if (a.serial && b.serial && a.serial.trim().toUpperCase() === b.serial.trim().toUpperCase()) return true;
  if (a.location && b.location && normalizeDeviceId('loc:' + a.location) === normalizeDeviceId('loc:' + b.location)) return true;
  return false;
}

/**
 * Execute the native MRS DAP -> RV mode switch (`McuCompiler_SetDeviceToRV_DAP`)
 * under the cross-process WCH-Link lock and poll briefly for USB re-enumeration
 * from `1a86:8012` to `1a86:8010`.
 */
async function executeSwitchDapToRv(
  install: MrsInstall,
  prevRvCount: number,
  pollDelayMs = 600,
  targetDap?: WchLinkDevice
): Promise<{ ok: boolean; reenumerated: boolean; devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] }> {
  if (linkOpActive()) {
    vscode.window.showWarningMessage(t('linkOpBusy'));
    return { ok: false, reenumerated: false, devices: [], dapDevices: [] };
  }
  const lock = tryAcquireLinkLock({ owner: 'vscode:dapSwitch' });
  if (!lock.acquired) {
    const info = describeLinkLockFailure(lock);
    if (info.isBusy) vscode.window.showWarningMessage(info.message);
    else vscode.window.showErrorMessage(info.message);
    return { ok: false, reenumerated: false, devices: [], dapDevices: [] };
  }
  try {
    return await runLinkOperation(async () =>
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('wchLinkDapSwitching'),
          cancellable: true,
        },
        async (_progress, token) => {
          const ac = new AbortController();
          const sub = token?.onCancellationRequested?.(() => ac.abort());
          try {
            const res = await switchWchLinkDapToRv(install, { signal: ac.signal });
            if (res.cancelled || token?.isCancellationRequested) {
              return { ok: false, reenumerated: false, devices: [], dapDevices: [] };
            }
            if (res.unsupportedCh549) {
              vscode.window.showWarningMessage(t('wchLinkDapSwitchCh549Unsupported'));
              return { ok: false, reenumerated: false, devices: [], dapDevices: [] };
            }
            if (!res.ok) {
              vscode.window.showErrorMessage(t('wchLinkDapSwitchFailed', res.error ?? String(res.code ?? 'unknown')));
              return { ok: false, reenumerated: false, devices: [], dapDevices: [] };
            }
            let latestDevices: WchLinkDevice[] = [];
            let latestDap: WchLinkDevice[] = [];
            let reenumerated = false;
            const hasStableTargetId = Boolean(
              targetDap && (!isTransientIndexDeviceId(targetDap.deviceId) || targetDap.serial || targetDap.location)
            );
            for (let attempt = 0; attempt < 6; attempt++) {
              await sleepMs(pollDelayMs);
              if (token?.isCancellationRequested) break;
              const enumRes = await enumerateWchLinks(install, process.platform, ac.signal);
              latestDevices = enumRes.devices;
              latestDap = enumRes.dapDevices ?? [];
              // R15-P3-14: verify the switched DAP probe itself left `dapDevices`
              // and appeared in `devices` (matching by stable serial/location/id
              // when available) instead of trusting a raw RV count increase that
              // could be caused by an unrelated RV probe plugged in mid-poll.
              const targetLeftDap = hasStableTargetId && targetDap
                ? !latestDap.some((d) => sameProbeIdentity(d, targetDap))
                : latestDap.length === 0;
              const targetJoinedRv = hasStableTargetId && targetDap
                ? latestDevices.some((d) => sameProbeIdentity(d, targetDap))
                : latestDevices.length > prevRvCount;
              if (latestDevices.length > prevRvCount && targetLeftDap && targetJoinedRv) {
                reenumerated = true;
                break;
              }
            }
            const name = res.linkName ?? 'WCH-Link';
            if (reenumerated) {
              vscode.window.showInformationMessage(t('wchLinkDapSwitchDone', name));
            } else {
              vscode.window.showWarningMessage(t('wchLinkDapSwitchDoneReenumPending', name));
            }
            return { ok: true, reenumerated, devices: latestDevices, dapDevices: latestDap };
          } finally {
            sub?.dispose?.();
          }
        }
      )
    );
  } finally {
    lock.handle.release();
  }
}

/**
 * Prompt the user when DAP-mode (1a86:8012) WCH-Link probe(s) are encountered:
 *  - Clicked a specific DAP item inside `Select WCH-Link Debugger` (`clickedDevice`)
 *  - Only 1 WCH-Link is connected and it is in DAP mode (0 RV probes)
 *  - Multiple DAP probes and 0 RV probes
 * Offers to directly switch the probe to RV mode via MRS's native
 * `McuCompiler_SetDeviceToRV_DAP` API ONLY when `dapDevices.length === 1`
 * (because `McuCompiler_OpenDevice_DAP` takes no serial/index selector and
 * would blindly switch whichever DAP probe the driver opens first when >= 2
 * DAP probes are attached).
 */
export async function promptDapSwitch(
  install: MrsInstall,
  dapDevices: readonly WchLinkDevice[],
  opts?: {
    clickedDevice?: WchLinkDevice;
    boundDeviceId?: string;
    currentRvCount?: number;
    pollDelayMs?: number;
  }
): Promise<PromptDapSwitchResult> {
  // Fail-closed: only offer one-click native switch when exactly 1 DAP probe is
  // attached (McuCompiler_OpenDevice_DAP has no target selector).
  const canSwitch = dapDevices.length === 1 && Boolean(resolveCommLib(install));
  const switchBtn = t('wchLinkDapSwitchToRv');
  const clearBtn = t('wchLinkClearBinding');
  const buttons: string[] = [];
  if (canSwitch) buttons.push(switchBtn);
  if (opts?.boundDeviceId) buttons.push(clearBtn);

  let msg: string;
  if (opts?.clickedDevice) {
    if (dapDevices.length >= 2) {
      const dapIds = dapDevices.map((d) => d.deviceId).join(', ');
      msg = t('wchLinkDapItemMultiRefused', opts.clickedDevice.deviceId, String(dapDevices.length), dapIds);
    } else if (!canSwitch) {
      // R8-P3-7: missing CommunicationLib -> declarative guidance, never a buttonless question
      msg = t('wchLinkDapItemNoCommLib', opts.clickedDevice.deviceId);
    } else {
      msg = t('wchLinkDapItemNotUsable', opts.clickedDevice.deviceId);
    }
  } else if (dapDevices.length === 1) {
    if (!canSwitch) {
      msg = opts?.boundDeviceId
        ? t('wchLinkDapSingleNoCommLibWithBinding', dapDevices[0].deviceId, opts.boundDeviceId)
        : t('wchLinkDapSingleNoCommLib', dapDevices[0].deviceId);
    } else {
      msg = opts?.boundDeviceId
        ? t('wchLinkDapSinglePromptWithBinding', dapDevices[0].deviceId, opts.boundDeviceId)
        : t('wchLinkDapSinglePrompt', dapDevices[0].deviceId);
    }
  } else {
    const dapIds = dapDevices.map((d) => d.deviceId).join(', ');
    msg = opts?.boundDeviceId
      ? t('wchLinkDapOnlyWithBinding', opts.boundDeviceId, String(dapDevices.length), dapIds)
      : t('wchLinkDapOnlyFound', String(dapDevices.length), dapIds);
  }

  const ans = await vscode.window.showWarningMessage(msg, ...buttons);
  if (canSwitch && ans === switchBtn) {
    const sw = await executeSwitchDapToRv(install, opts?.currentRvCount ?? 0, opts?.pollDelayMs, opts?.clickedDevice ?? dapDevices[0]);
    if (sw.ok) {
      return { action: 'switched', devices: sw.devices, dapDevices: sw.dapDevices, reenumerated: sw.reenumerated };
    }
    return { action: 'dismissed' };
  }
  if (opts?.boundDeviceId && ans === clearBtn) {
    return { action: 'clear-binding' };
  }
  return { action: 'dismissed' };
}

/**
 * Resolve the WCH-Link target for an operation on `project`.
 * Single-device direct download works without the `mrvc.wchlink.multiDevice`
 * switch as long as a full MounRiver Studio IDE is installed (one attached
 * probe -> used directly, binding untouched). With the switch off and >= 2
 * probes attached (or an enumeration failure), returns the legacy single-link
 * target `{ ok: true, target: { multiActive: false } }`; the multi-device
 * selection/routing capability requires the switch ON + full IDE install.
 */
export async function resolveLinkForOperation(
  install: MrsInstall,
  project: MrsProject,
  opts?: { interactive?: boolean; cfg?: vscode.WorkspaceConfiguration; pollDelayMs?: number }
): Promise<ResolveLinkOutcome> {
  const { multiEnabled, defaultDeviceId } = resolveEffectiveWchLinkConfig(project?.root, { cfg: opts?.cfg, vscodeApi: vscode });
  const ideReady = isMultiLinkEffective(true, install).enabled;
  if (!ideReady) {
    return { ok: true, target: { multiActive: false } };
  }
  const projectBinding = project?.root ? readWchLinkBinding(project.root) : null;
  const hasSavedBinding = Boolean(
    projectBinding?.deviceId?.trim() && !isTransientIndexDeviceId(projectBinding.deviceId)
  );
  const effectiveMulti = multiEnabled || hasSavedBinding;
  const interactive = opts?.interactive !== false;
  const enumRes = await enumerateWchLinks(install);
  if (enumRes.error && enumRes.devices.length === 0) {
    if (!effectiveMulti) return { ok: true, target: { multiActive: false } };
    const msg = t('wchLinkEnumFailed', enumRes.error);
    if (interactive) vscode.window.showErrorMessage(msg);
    return { ok: false, message: msg };
  }
  let devices = enumRes.devices;
  const dapDevices = enumRes.dapDevices ?? [];
  if (devices.length === 0) {
    // Product rule: when NO active RV WCH-Link is connected and DAP probe(s) are
    // present (especially a sole WCH-Link in DAP mode), prompt whether to switch
    // to RV mode — even when `mrvc.wchlink.multiDevice` is off (R6-P3-9).
    if (dapDevices.length > 0) {
      const msg =
        dapDevices.length === 1
          ? t('wchLinkDapSinglePrompt', dapDevices[0].deviceId)
          : t('wchLinkDapOnlyFound', String(dapDevices.length), dapDevices.map((d) => d.deviceId).join(', '));
      if (interactive) {
        const sw = await promptDapSwitch(install, dapDevices, {
          currentRvCount: 0,
          pollDelayMs: opts?.pollDelayMs,
        });
        if (sw.action === 'switched' && sw.reenumerated && sw.devices.length > 0) {
          devices = sw.devices;
        } else {
          return { ok: false, message: msg };
        }
      } else {
        return { ok: false, message: msg };
      }
    } else {
      if (!effectiveMulti) return { ok: true, target: { multiActive: false } };
      const msg = t('wchLinkNoneFound');
      if (interactive) vscode.window.showErrorMessage(msg);
      return { ok: false, message: msg };
    }
  }
  // Product rule: whenever at least one active RV-mode WCH-Link is connected,
  // DAP detection does NOT take effect outside `Select WCH-Link Debugger`.
  // When only 1 RV WCH-Link is connected, operate on it directly without reading
  // or modifying any saved project/workspace link preference (even if a saved
  // binding refers to a previously used link that is currently disconnected).
  // R7-P2-4: on Windows when the sole RV probe sits at CH375 index >= 1 (e.g.
  // index 0 is occupied by a DAP probe or unrelated CH375 device), route through
  // its real `linkIndex` / native DLL even when `mrvc.wchlink.multiDevice` is
  // off — OpenOCD hardcodes CH375 index 0 and would otherwise miss the RV probe.
  if (devices.length === 1) {
    const needsRealRouting = multiEnabled || (process.platform === 'win32' && devices[0].index >= 1);
    if (needsRealRouting) {
      return { ok: true, target: toTarget(devices[0], 1, 'single') };
    }
    // R21-P3-13 / R21-P3-14: preserve the sole Windows slot-0 probe's CH375
    // deviceName strictly for slot-0 preflight verification without turning on
    // multiActive/deviceId/receipt routing semantics.
    return {
      ok: true,
      target: {
        multiActive: false,
        ...(process.platform === 'win32' && devices[0].deviceName
          ? { guardDeviceName: devices[0].deviceName }
          : {}),
      },
    };
  }
  if (!effectiveMulti) {
    // >= 2 probes attached on an unbound project with mrvc.wchlink.multiDevice off:
    // keep legacy single-link behavior without prompting an unsolicited QuickPick,
    // while retaining the current slot-0 probe's CH375 deviceName for live hotplug
    // guard verification (P3-3).
    const slot0 = process.platform === 'win32' ? devices.find((d) => d.index === 0) : undefined;
    return {
      ok: true,
      target: {
        multiActive: false,
        ...(slot0?.deviceName ? { guardDeviceName: slot0.deviceName } : {}),
      },
    };
  }
  const res = resolveTargetWchLink(devices, {
    projectBinding,
    defaultDeviceId: multiEnabled ? defaultDeviceId || undefined : undefined,
  });

  if (res.ok) {
    const posixSer = resolvePosixAdapterSerial(res.device, devices.length);
    if (!posixSer.ok) {
      const msg = posixSer.reason === 'no-unique-serial' ? t('wchLinkPosixNoSerial', res.device.label) : posixSer.message;
      if (interactive) vscode.window.showErrorMessage(msg);
      return { ok: false, message: msg };
    }
    return { ok: true, target: toTarget(res.device, devices.length, res.source) };
  }

  // Multiple (>= 2) WCH-Links attached and unbound (ambiguous) OR configured
  // old link is no longer connected (not-found): open the QuickPick directly
  // and automatically update the project's saved link binding once chosen.
  // Do NOT include DAP items here (product rule: DAP detection/switch prompt
  // only activates inside `Select WCH-Link Debugger` when RV probes exist).
  if (!interactive) {
    const msg =
      res.reason === 'not-found'
        ? t('wchLinkBoundMissing', project.projectName, res.requestedId ?? '?')
        : t('wchLinkAmbiguous', String(devices.length));
    return { ok: false, message: msg };
  }
  const placeholder =
    res.reason === 'not-found'
      ? t('wchLinkPickPlaceholderRebind', res.requestedId ?? '?')
      : t('wchLinkPickPlaceholder');
  const picked = await pickDeviceFromList(install, project, devices, projectBinding, false, placeholder);
  if (!picked || picked === 'clear' || 'switched' in picked) return { ok: false, cancelled: true };
  const pickedPosixSer = resolvePosixAdapterSerial(picked, devices.length);
  if (!pickedPosixSer.ok) {
    const msg = pickedPosixSer.reason === 'no-unique-serial' ? t('wchLinkPosixNoSerial', picked.label) : pickedPosixSer.message;
    vscode.window.showErrorMessage(msg);
    return { ok: false, message: msg };
  }
  // R8-P3-6: align with selectWchLinkCmd — never silently ignore an `idx:`
  // session-only pick or a failed binding write; only fire change event & mark
  // `resolvedSource: 'project'` when persisted (otherwise mark `'explicit'` so
  // the flash receipt uses unbound fallback instead of silently dropping ack).
  if (/^idx:/i.test(picked.deviceId.trim())) {
    vscode.window.showInformationMessage(t('wchLinkBindNoStableId', project.projectName, picked.label));
    return { ok: true, target: toTarget(picked, devices.length, 'explicit') };
  }
  const saved = writeWchLinkBinding(project.root, picked);
  if (!saved) {
    vscode.window.showWarningMessage(t('wchLinkBindingSaveFailed', project.projectName));
    return { ok: true, target: toTarget(picked, devices.length, 'explicit') };
  }
  getBindingChangedEmitter()?.fire(project.root);
  return { ok: true, target: toTarget(picked, devices.length, 'project') };
}

interface DevicePickItem extends vscode.QuickPickItem {
  device?: WchLinkDevice;
  dap?: WchLinkDevice;
  action?: 'clear';
}

async function pickDeviceFromList(
  install: MrsInstall,
  project: MrsProject,
  devices: readonly WchLinkDevice[],
  currentBinding: Pick<WchLinkBinding, 'deviceId' | 'serial' | 'location'> | null | undefined,
  allowClear: boolean,
  placeholder?: string,
  dapDevices?: readonly WchLinkDevice[]
): Promise<WchLinkDevice | 'clear' | { switched: { devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] } } | undefined> {
  const items: DevicePickItem[] = devices.map((d) => ({
    label: d.label,
    description: currentBinding && matchesWchLinkBinding(d, currentBinding) ? t('wchLinkCurrent') : d.locationInfo ?? '',
    detail: [d.deviceId, d.serialPort ? `Serial: ${d.serialPort}` : '', d.location ?? ''].filter(Boolean).join('  ·  '),
    device: d,
  }));
  if (dapDevices?.length) {
    for (const d of dapDevices) {
      items.push({
        label: `$(warning) ${d.label}`,
        description: t('wchLinkDapItemDesc'),
        detail: [d.deviceId, d.location ?? ''].filter(Boolean).join('  ·  '),
        dap: d,
      });
    }
  }
  if (allowClear && currentBinding?.deviceId) {
    items.push({
      label: `$(close) ${t('wchLinkClearBinding')}`,
      description: t('wchLinkClearBindingDesc'),
      action: 'clear',
    });
  }
  const pick = await vscode.window.showQuickPick(items, {
    title: t('wchLinkPickTitle', project.projectName),
    placeHolder: placeholder ?? t('wchLinkPickPlaceholder'),
  });
  if (!pick) return undefined;
  if (pick.dap) {
    const sw = await promptDapSwitch(install, dapDevices ?? [pick.dap], {
      clickedDevice: pick.dap,
      currentRvCount: devices.length,
    });
    if (sw.action === 'switched' && sw.reenumerated && sw.devices.length > 0) {
      return { switched: { devices: sw.devices, dapDevices: sw.dapDevices } };
    }
    return undefined;
  }
  if (pick.action === 'clear') return 'clear';
  return pick.device;
}

/** Command `mrvc.selectWchLink`: inspect connected WCH-Links and bind one to the target project. */
export async function selectWchLinkCmd(
  store: ProjectStore,
  item?: { project?: unknown }
): Promise<void> {
  const install = getInstall();
  const gate = isMultiLinkEffective(true, install);
  if (!gate.enabled || !install) {
    vscode.window.showWarningMessage(t('wchLinkMultiRequiresMrs'));
    return;
  }
  const project = (item?.project as MrsProject | undefined) ?? store.active;
  if (!project) {
    vscode.window.showErrorMessage(t('noActiveProject'));
    return;
  }
  const enumRes = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('wchLinkScanning') },
    () => enumerateWchLinks(install)
  );
  if (enumRes.error && enumRes.devices.length === 0) {
    vscode.window.showErrorMessage(t('wchLinkEnumFailed', enumRes.error));
    return;
  }
  const current = readWchLinkBinding(project.root);
  let devices = enumRes.devices;
  let dapDevices = enumRes.dapDevices ?? [];
  if (devices.length === 0) {
    if (dapDevices.length > 0) {
      const sw = await promptDapSwitch(install, dapDevices, {
        boundDeviceId: current?.deviceId,
        currentRvCount: 0,
      });
      if (sw.action === 'clear-binding') {
        clearWchLinkBinding(project.root);
        getBindingChangedEmitter()?.fire(project.root);
        vscode.window.showInformationMessage(t('wchLinkBindingCleared', project.projectName));
        return;
      }
      if (sw.action === 'switched' && sw.reenumerated && sw.devices.length > 0) {
        devices = sw.devices;
        dapDevices = sw.dapDevices;
      } else {
        return;
      }
    } else {
      if (current) {
        const clearBtn = t('wchLinkClearBinding');
        const ans = await vscode.window.showWarningMessage(t('wchLinkNoneFoundWithBinding', current.deviceId), clearBtn);
        if (ans === clearBtn) {
          clearWchLinkBinding(project.root);
          getBindingChangedEmitter()?.fire(project.root);
          vscode.window.showInformationMessage(t('wchLinkBindingCleared', project.projectName));
        }
      } else {
        vscode.window.showWarningMessage(t('wchLinkNoneFound'));
      }
      return;
    }
  }
  let chosen: WchLinkDevice | 'clear' | { switched: { devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] } } | undefined;
  for (let round = 0; round < 3; round++) {
    chosen = await pickDeviceFromList(install, project, devices, current, true, undefined, dapDevices);
    if (chosen && typeof chosen === 'object' && 'switched' in chosen) {
      devices = chosen.switched.devices;
      dapDevices = chosen.switched.dapDevices;
      continue;
    }
    break;
  }
  if (!chosen || (typeof chosen === 'object' && 'switched' in chosen)) return;
  if (chosen === 'clear') {
    clearWchLinkBinding(project.root);
    getBindingChangedEmitter()?.fire(project.root);
    vscode.window.showInformationMessage(t('wchLinkBindingCleared', project.projectName));
    return;
  }
  // R8-P3-10: on POSIX with >=2 probes, OpenOCD requires a unique valid USB
  // serial (`sn:`); refuse saving an unroutable `loc:` / invalid-serial probe
  // so `Select WCH-Link Debugger` matches `resolveLinkForOperation`.
  const chosenPosixSer = resolvePosixAdapterSerial(chosen, devices.length);
  if (!chosenPosixSer.ok) {
    const msg = chosenPosixSer.reason === 'no-unique-serial' ? t('wchLinkPosixNoSerial', chosen.label) : chosenPosixSer.message;
    vscode.window.showErrorMessage(msg);
    return;
  }
  // `idx:<n>` has nothing stable to bind to (see writeWchLinkBinding): say so
  // instead of reporting a failed save
  if (/^idx:/i.test(chosen.deviceId.trim())) {
    vscode.window.showInformationMessage(t('wchLinkBindNoStableId', project.projectName, chosen.label));
    return;
  }
  const saved = writeWchLinkBinding(project.root, chosen);
  if (!saved) {
    vscode.window.showErrorMessage(t('wchLinkBindingSaveFailed', project.projectName));
    return;
  }
  getBindingChangedEmitter()?.fire(project.root);
  const displayLabel = saved.label || chosen.label;
  vscode.window.showInformationMessage(t('wchLinkBoundDone', project.projectName, displayLabel));
}
