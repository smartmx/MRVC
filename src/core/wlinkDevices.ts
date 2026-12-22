/**
 * Multi-WCH-Link device enumeration, stable identity mapping, and per-project
 * binding storage (0.4.1, pure Node — no vscode imports).
 *
 * WCH's underlying Windows drivers (WCHLinkDll / McuCompilerDll) address
 * connected debuggers by a volatile integer index (0..15) whose order can
 * shift across replugs. This module maps each enumerated device to a STABLE
 * hardware identity (`sn:<USB_SERIAL>` when a unique USB serial descriptor is
 * present, falling back to `loc:<USB_LOCATION_PATH>`), pairs each debugger
 * with its sibling MI_01 CDC serial port (`COMx` / `/dev/ttyACM*` /
 * `/dev/cu.usbmodem*`), and persists the stable `deviceId` per project in
 * `<projectRoot>/.vscode/mrvc/wchlink-target.json` (git-ignored, machine-bound,
 * containment-guarded).
 *
 * Activation gate (user requirement): multi-WCH-Link mode only activates when
 * BOTH `mrvc.wchlink.multiDevice` is enabled AND a full MounRiver Studio IDE
 * installation (`install.kind === 'ide'`) is configured. When disabled or on a
 * standalone toolchain root, all hardware flows stay on the legacy single-link
 * path with zero extra overhead.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { MrsInstall } from './toolchain';
import { bridgePowerShell, execFileCancellable, peMachine, resolveCommLib } from './wlink';
import { assertContainedMetaFile, ensureMrvcGitignoreEntries, resolveContainedMetaDir } from './outputHistory';
import { machineId } from './flashAck';
import { ADAPTER_SERIAL_RE } from './flash';

export const WCH_LINK_VID = '1a86';
export const WCH_LINK_PID = '8010';
/** WCH-Link in CMSIS-DAP (ARM) mode — cannot flash RISC-V until switched to RV mode (0x8010). */
export const WCH_LINK_PID_DAP = '8012';
export const WCHLINK_BINDING_FILE = 'wchlink-target.json';

export type WchLinkMode = 'rv' | 'dap';

export interface WchLinkDevice {
  /** Current driver enumeration index (0..15 on Windows CH375; 0..N-1 on POSIX). */
  index: number;
  /** Stable hardware identity: `sn:<SERIAL>` (unique USB serial) or `loc:<PATH>` (USB topology). */
  deviceId: string;
  /** Probe USB mode: `'rv'` (1a86:8010, usable) or `'dap'` (1a86:8012, must switch to RV mode first). */
  mode?: WchLinkMode;
  /** USB iSerialNumber descriptor when present and non-generated. */
  serial?: string;
  /** Physical USB topology path (Windows LocationPath / Linux bus-devpath / macOS locationID). */
  location?: string;
  /** Short human-readable USB port hint (e.g. `Port_#0004.Hub_#0002`). */
  locationInfo?: string;
  /** Raw Windows CH375GetDeviceName kernel device path (Windows only). */
  deviceName?: string;
  /** Paired MI_01 CDC serial port (`COM3`, `/dev/ttyACM0`, `/dev/cu.usbmodem...`). */
  serialPort?: string;
  /** OS friendly name of the paired serial port when available. */
  serialLabel?: string;
  /** Human-readable label for QuickPick, Info view, and MCP responses. */
  label: string;
}

export interface RawWchLinkDevice {
  index: number;
  mode?: WchLinkMode;
  serial?: string;
  location?: string;
  locationInfo?: string;
  deviceName?: string;
  serialPort?: string;
  serialLabel?: string;
}

export interface EnumerateWchLinksResult {
  /** Usable RV-mode (1a86:8010) WCH-Link probes. */
  devices: WchLinkDevice[];
  /** Detected WCH-Link probes currently in DAP mode (1a86:8012 — must switch to RV mode before RISC-V flashing). */
  dapDevices?: WchLinkDevice[];
  error?: string;
}

export interface WchLinkBinding {
  version: 1;
  deviceId: string;
  label?: string;
  serial?: string;
  location?: string;
  machine: string;
  updatedAt: string;
}

export type MultiLinkGateResult =
  | { enabled: true }
  | { enabled: false; reason: 'disabled' | 'requires-ide' };

/**
 * Multi-WCH-Link activation gate:
 *  - setting off -> legacy single-link behavior (`reason: 'disabled'`)
 *  - setting on, but no full MounRiver Studio IDE installed (`install.kind !== 'ide'`)
 *    -> stays inactive (`reason: 'requires-ide'`)
 */
export function isMultiLinkEffective(
  multiDeviceEnabled: boolean,
  install: MrsInstall | null | undefined
): MultiLinkGateResult {
  if (!multiDeviceEnabled) return { enabled: false, reason: 'disabled' };
  if (!install || install.kind !== 'ide') return { enabled: false, reason: 'requires-ide' };
  return { enabled: true };
}

const VID_PID_SERIAL_RE = /^([0-9a-fA-F]{4}):([0-9a-fA-F]{4}):(.+)$/;

/** True when `raw` is a volatile enumeration-index fallback ID (`idx:<n>`),
 *  which must never be persisted into project bindings/receipts or used as a
 *  durable routing preference across sessions/hotplugs (R9-P3-6). */
export function isTransientIndexDeviceId(raw: string | undefined | null): boolean {
  return /^idx:/i.test(String(raw ?? '').trim());
}

/** Normalize a `deviceId`, `VID:PID:SERIAL` (wlink / probe-rs format), or bare
 *  USB serial for case-insensitive matching. */
export function normalizeDeviceId(raw: string | undefined | null): string {
  const t = String(raw ?? '').trim();
  if (!t) return '';
  if (/^sn:/i.test(t)) return 'sn:' + t.slice(3).trim().toUpperCase();
  if (/^loc:/i.test(t)) return 'loc:' + t.slice(4).trim().toLowerCase();
  if (/^idx:/i.test(t)) return 'idx:' + t.slice(4).trim();
  // Interop with `wlink` / `probe-rs` (`1a86:8010:<SERIAL>` or `1a86:8012:<SERIAL>`):
  // strictly verify WCH-Link VID/PID (R6-P3-2) before mapping to canonical `sn:<SERIAL>`
  // so non-WCH `xxxx:yyyy:<SERIAL>` selectors never match a WCH-Link.
  const vps = VID_PID_SERIAL_RE.exec(t);
  if (vps) {
    const vid = vps[1].toLowerCase();
    const pid = vps[2].toLowerCase();
    const sn = vps[3].trim();
    if (sn && vid === WCH_LINK_VID && (pid === WCH_LINK_PID || pid === WCH_LINK_PID_DAP)) {
      return 'sn:' + sn.toUpperCase();
    }
  }
  return t.toLowerCase();
}

/** Check whether a candidate device matches a requested `deviceId` (or bare serial). */
export function matchesDeviceId(device: Pick<WchLinkDevice, 'deviceId' | 'serial' | 'location'>, requested: string): boolean {
  const req = requested.trim();
  if (!req) return false;
  const reqNorm = normalizeDeviceId(req);
  if (normalizeDeviceId(device.deviceId) === reqNorm) return true;
  // R8 P3-2: only match a bare USB serial when this device's serial is unique
  // (`deviceId` starts with `sn:`). When duplicate serials demoted probes to
  // `loc:...`, refuse blind bare-serial matching to avoid hitting the first probe.
  if (device.deviceId.startsWith('sn:') && device.serial && device.serial.toUpperCase() === req.toUpperCase()) return true;
  if (device.location && normalizeDeviceId('loc:' + device.location) === reqNorm) return true;
  return false;
}

/**
 * Match an enumerated probe against a saved project binding (0.4.1 R7-P3-3):
 *  1. Standard `matchesDeviceId(device, binding.deviceId)`.
 *  2. If the binding recorded `sn:<SERIAL>` and a second probe with the same
 *     cloned/factory USB serial later caused `assignDeviceIds` to demote both
 *     to `loc:<location>`, fall back to matching the saved `binding.location`
 *     (verifying `device.serial` matches the bound serial so a different probe
 *     plugged into the same USB port never false-matches).
 */
export function matchesWchLinkBinding(
  device: Pick<WchLinkDevice, 'deviceId' | 'serial' | 'location'>,
  binding: Pick<WchLinkBinding, 'deviceId' | 'serial' | 'location'> | null | undefined
): boolean {
  if (!binding?.deviceId?.trim()) return false;
  if (matchesDeviceId(device, binding.deviceId)) return true;
  const boundLoc = binding.location?.trim();
  const devLoc = device.location?.trim();
  if (boundLoc && devLoc && normalizeDeviceId('loc:' + devLoc) === normalizeDeviceId('loc:' + boundLoc)) {
    const expectedSerial =
      binding.serial?.trim().toUpperCase() ||
      (/^sn:/i.test(binding.deviceId.trim()) ? binding.deviceId.trim().slice(3).trim().toUpperCase() : '');
    if (!expectedSerial) return true;
    if (device.serial && device.serial.trim().toUpperCase() === expectedSerial) return true;
  }
  return false;
}

/**
 * Extract the Windows PnP `InstanceId` (`USB\VID_1A86&PID_8010&MI_00\7&442CF&0&0000`)
 * from the kernel device interface path returned by `CH375GetDeviceName(i)`
 * (`\\?\usb#vid_1a86&pid_8010&mi_00#7&442cf&0&0000#{guid}`).
 */
export function parseWindowsDeviceInstanceId(deviceName: string): string {
  const m = /^\\\\\?\\([^#]+#[^#]+#[^#]+)#\{/i.exec(deviceName.trim());
  return m ? m[1].replace(/#/g, '\\').toUpperCase() : '';
}

/**
 * Extract the real USB iSerialNumber from a Windows composite parent InstanceId
 * (`USB\VID_1A86&PID_8010\188C8F069D76` -> `"188C8F069D76"`).
 * When a USB device lacks a serial descriptor, Windows synthesizes an instance
 * tail containing `&` (e.g. `6&1a2b3c4d&0&4`) — return undefined for those so
 * the caller falls back to the physical USB location path instead.
 */
export function extractUsbSerialFromParentId(parentId: string): string | undefined {
  const parts = parentId.trim().split('\\');
  if (parts.length < 3) return undefined;
  const tail = parts[2].trim();
  if (!tail || tail.includes('&')) return undefined;
  return tail.toUpperCase();
}

/** Extract lowercase `{ vid, pid }` from a Windows PnP device name or InstanceId
 *  (`\\?\usb#vid_1a86&pid_8010...` or `USB\VID_1A86&PID_8012\...`). */
export function parseWindowsVidPid(text: string): { vid: string; pid: string } | null {
  const m = /VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})/i.exec(text);
  if (!m) return null;
  return { vid: m[1].toLowerCase(), pid: m[2].toLowerCase() };
}

/**
 * Whether a recorded receipt `deviceId` (e.g. `sn:S` or `loc:L`) and the
 * currently resolved target probe refer to the SAME physical WCH-Link through
 * the project's saved `binding` (R8-P3-4). Handles both directions of duplicate
 * USB serial demotion (`sn:S` <-> `loc:L`) while never relaxing mismatches
 * against a genuinely different probe.
 */
export function samePhysicalDeviceId(
  receiptDeviceId: string | null | undefined,
  targetDevice: Pick<WchLinkDevice, 'deviceId' | 'serial' | 'location'> | undefined,
  targetDeviceId: string | null | undefined,
  binding: Pick<WchLinkBinding, 'deviceId' | 'serial' | 'location'> | null | undefined
): boolean {
  const rec = normalizeDeviceId(receiptDeviceId ?? '');
  const cur = normalizeDeviceId(targetDevice?.deviceId ?? targetDeviceId ?? '');
  if (!rec || !cur) return rec === cur;
  // R9-P3-6: volatile `idx:<n>` IDs can drift to another probe after hotplug
  // and must never be treated as proving the same physical device.
  if (isTransientIndexDeviceId(rec) || isTransientIndexDeviceId(cur)) return false;
  if (rec === cur) return true;
  if (!targetDevice || !binding) return false;
  if (!matchesWchLinkBinding(targetDevice, binding)) return false;
  const recMatchesBinding =
    normalizeDeviceId(binding.deviceId) === rec ||
    Boolean(binding.serial && normalizeDeviceId(`sn:${binding.serial}`) === rec) ||
    Boolean(binding.location && normalizeDeviceId(`loc:${binding.location}`) === rec);
  const recMatchesTarget =
    Boolean(targetDevice.serial && normalizeDeviceId(`sn:${targetDevice.serial}`) === rec) ||
    Boolean(targetDevice.location && normalizeDeviceId(`loc:${targetDevice.location}`) === rec);
  return recMatchesBinding && recMatchesTarget;
}

/**
 * Assign stable `deviceId` and human-readable `label` to enumerated raw devices.
 * Duplicate USB serial numbers across two attached devices are detected
 * automatically and demoted to `loc:<location>` so two devices never collide.
 * A USB location shared by two entries identifies neither of them (the binding
 * lookup takes the first match) — those drop the location and fall back to
 * `idx:<index>`. Pass `sharedSerialCounts` when RV and DAP lists are split so
 * identical USB serials across modes are also detected and demoted (R6-P3-3).
 */
export function assignDeviceIds(
  rawDevices: readonly RawWchLinkDevice[],
  sharedSerialCounts?: ReadonlyMap<string, number>
): WchLinkDevice[] {
  const serialCounts = sharedSerialCounts ?? (() => {
    const counts = new Map<string, number>();
    for (const d of rawDevices) {
      const sn = (d.serial ?? '').trim().toUpperCase();
      if (sn) counts.set(sn, (counts.get(sn) ?? 0) + 1);
    }
    return counts;
  })();
  const locationCounts = new Map<string, number>();
  for (const d of rawDevices) {
    const loc = (d.location ?? '').trim().toLowerCase();
    if (loc) locationCounts.set(loc, (locationCounts.get(loc) ?? 0) + 1);
  }
  return rawDevices.map((d) => {
    // `serial` keeps the descriptor's own case: OpenOCD `adapter serial`
    // (POSIX) compares it verbatim, while every id / binding comparison folds
    // case through `serialKey` / `toUpperCase()`
    const serial = (d.serial ?? '').trim() || undefined;
    const serialKey = serial?.toUpperCase();
    const uniqueSerial = serialKey && serialCounts.get(serialKey) === 1 ? serialKey : undefined;
    const locationRaw = (d.location ?? '').trim() || undefined;
    const locationKey = locationRaw?.toLowerCase();
    const location = locationKey && locationCounts.get(locationKey) === 1 ? locationRaw : undefined;
    // the port hint belongs to the location: withheld with it
    const locationInfoRaw = (d.locationInfo ?? '').trim();
    const locationInfo = location && locationInfoRaw ? locationInfoRaw : undefined;
    const serialPort = (d.serialPort ?? '').trim() || undefined;
    const serialLabel = (d.serialLabel ?? '').trim() || undefined;
    const deviceId = uniqueSerial
      ? `sn:${uniqueSerial}`
      : location
        ? `loc:${locationKey}`
        : `idx:${d.index}`;
    const idTag = uniqueSerial ? `SN:${uniqueSerial}` : locationInfo || location || `idx:${d.index}`;
    const portSuffix = serialPort ? ` (${serialPort})` : '';
    const modeTag = d.mode === 'dap' ? ' (DAP mode)' : '';
    const label = `#${d.index} WCH-Link${modeTag} [${idTag}]${portSuffix}`;
    return {
      index: d.index,
      deviceId,
      ...(d.mode ? { mode: d.mode } : {}),
      ...(serial ? { serial } : {}),
      ...(location ? { location } : {}),
      ...(locationInfo ? { locationInfo } : {}),
      ...(d.deviceName ? { deviceName: d.deviceName } : {}),
      ...(serialPort ? { serialPort } : {}),
      ...(serialLabel ? { serialLabel } : {}),
      label,
    };
  });
}

/** Assign stable IDs to RV and DAP lists using a shared USB serial frequency
 *  map so an RV probe and a DAP probe sharing a cloned/factory serial both
 *  demote to `loc:<location>` instead of colliding on `sn:<SERIAL>` (R6-P3-3). */
function assignSplitDeviceIds(
  rvRaw: readonly RawWchLinkDevice[],
  dapRaw: readonly RawWchLinkDevice[]
): { devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] } {
  const serialCounts = new Map<string, number>();
  for (const d of rvRaw) {
    const sn = (d.serial ?? '').trim().toUpperCase();
    if (sn) serialCounts.set(sn, (serialCounts.get(sn) ?? 0) + 1);
  }
  for (const d of dapRaw) {
    const sn = (d.serial ?? '').trim().toUpperCase();
    if (sn) serialCounts.set(sn, (serialCounts.get(sn) ?? 0) + 1);
  }
  return {
    devices: assignDeviceIds(rvRaw, serialCounts),
    dapDevices: assignDeviceIds(dapRaw, serialCounts),
  };
}

export type PosixAdapterSerialResult =
  | { ok: true; adapterSerial?: string }
  | { ok: false; reason: 'no-unique-serial' | 'invalid-serial'; message: string };

/**
 * Resolve the POSIX OpenOCD `adapter serial` argument for a WCH-Link probe
 * (0.4.1 R2-P2-3):
 *  - On Windows: always `{ ok: true, adapterSerial: undefined }` (Windows never
 *    uses `adapter serial`; index >= 1 routes through McuCompilerDll).
 *  - On POSIX with >= 2 attached probes: OpenOCD selects probes solely by USB
 *    serial, so the device MUST have a UNIQUE USB serial (`deviceId` starts with
 *    `sn:`, not demoted to `loc:` due to missing or duplicate serials) AND pass
 *    `ADAPTER_SERIAL_RE`. Otherwise returns `{ ok: false }` so OpenOCD never
 *    silently flashes the wrong probe.
 *  - On POSIX with 1 attached probe: passes `adapter serial` only when the
 *    serial is unique and valid; otherwise omits it so a sole probe without a
 *    usable USB serial still flashes cleanly.
 */
export function resolvePosixAdapterSerial(
  device: Pick<WchLinkDevice, 'deviceId' | 'serial' | 'label'>,
  connectedCount: number,
  platform: NodeJS.Platform = process.platform
): PosixAdapterSerialResult {
  if (platform === 'win32') return { ok: true, adapterSerial: undefined };
  const hasUniqueSerial = device.deviceId.startsWith('sn:') && Boolean(device.serial);
  const serialValid = hasUniqueSerial && ADAPTER_SERIAL_RE.test(device.serial!);
  if (connectedCount >= 2) {
    if (!hasUniqueSerial) {
      return {
        ok: false,
        reason: 'no-unique-serial',
        message: `WCH-Link "${device.label}" has no unique USB serial number (${device.deviceId}) and cannot be uniquely targeted by OpenOCD on ${platform} when ${connectedCount} probes are connected`,
      };
    }
    if (!serialValid) {
      return {
        ok: false,
        reason: 'invalid-serial',
        message: `WCH-Link "${device.label}" reports an unsafe USB serial number "${device.serial ?? ''}" for OpenOCD adapter serial on ${platform}`,
      };
    }
    return { ok: true, adapterSerial: device.serial };
  }
  return { ok: true, adapterSerial: serialValid ? device.serial : undefined };
}

/**
 * Unified verification-receipt write policy shared by extension manual
 * Download, extension Download All WCH-Links, extension Power-Off Reset,
 * MCP `mrvc_flash` (forced), and MCP batch flashing (0.4.1 R3-P2-1 / R4-P2-1):
 *  1. Legacy single-link target (`!opId`) -> write a deviceId-less receipt.
 *  2. Unbound project (no `.vscode/mrvc/wchlink-target.json`) -> write a
 *     deviceId-less receipt so BOTH plain (`mrvc_flash({ root })`) and
 *     explicit/multi MCP calls match without `differing: deviceId`.
 *  3. Bound project AND operated device matches the binding (`matchesDeviceId`)
 *     -> write a receipt bound to that device's canonical `deviceId` (or
 *     `undefined` when `multiEnabled === false`, matching legacy MCP fallback).
 *  4. Bound project AND operated device is a DIFFERENT probe:
 *     - When `allowUnboundFallback` is true (single-probe direct operation
 *       while the bound probe is offline, or forced single-probe MCP flash) ->
 *       write a deviceId-less receipt (`{ write: true, deviceId: undefined }`)
 *       instead of baking probe B's `deviceId` or refusing to write (which
 *       otherwise traps the user in an infinite "run Download / Power-Off Reset
 *       again" loop — R4-P2-1).
 *     - When `allowUnboundFallback` is false (multi-probe batch loop where
 *       probe B is not the bound probe) -> do NOT overwrite the project's
 *       receipt (`{ write: false }`).
 */
export function resolveReceiptPolicy(opts: {
  targetDevice?: Pick<WchLinkDevice, 'deviceId' | 'serial' | 'location'>;
  targetDeviceId?: string;
  boundDeviceId?: string;
  /** Optional full binding record (enables `sn:` -> `loc:` fallback match on duplicate serials, R7-P3-3). */
  boundBinding?: Pick<WchLinkBinding, 'deviceId' | 'serial' | 'location'> | null;
  multiEnabled?: boolean;
  allowUnboundFallback?: boolean;
  /** True only when a legacy caller intentionally owns the project's receipt
   *  (e.g. VS Code extension with `mrvc.wchlink.multiDevice = false`, which
   *  writes `linkMode: 'legacy'`, or MCP legacy forced flash when no
   *  `deviceId`-bound receipt exists). Defaults to `false` so MCP
   *  `multiDevice: false, force: true` never downgrades an existing
   *  `deviceId`-bound receipt (R6-P3-1 / R7-P3-2). */
  allowLegacyOverwrite?: boolean;
}): { write: boolean; deviceId?: string } {
  const opId = opts.targetDevice?.deviceId ?? opts.targetDeviceId;
  const boundRaw = (opts.boundBinding?.deviceId ?? opts.boundDeviceId)?.trim();
  // R9-P3-6: ignore volatile `idx:<n>` in bindings/defaults and never persist
  // `idx:<n>` as a verification receipt `deviceId`.
  const bound = boundRaw && !isTransientIndexDeviceId(boundRaw) ? boundRaw : undefined;
  const effectiveBinding = opts.boundBinding && !isTransientIndexDeviceId(opts.boundBinding.deviceId) ? opts.boundBinding : undefined;
  if (!opId) {
    if (bound && !opts.allowLegacyOverwrite) return { write: false };
    return { write: true, deviceId: undefined };
  }
  if (isTransientIndexDeviceId(opId)) {
    if (!bound) return { write: true, deviceId: undefined };
    return opts.allowUnboundFallback ? { write: true, deviceId: undefined } : { write: false };
  }
  if (!bound) return { write: true, deviceId: undefined };
  const matched = opts.targetDevice
    ? effectiveBinding
      ? matchesWchLinkBinding(opts.targetDevice, effectiveBinding)
      : matchesDeviceId(opts.targetDevice, bound)
    : normalizeDeviceId(opId) === normalizeDeviceId(bound);
  if (!matched) {
    return opts.allowUnboundFallback ? { write: true, deviceId: undefined } : { write: false };
  }
  return { write: true, deviceId: opts.multiEnabled === false ? undefined : normalizeDeviceId(opId) };
}

export type ResolveWchLinkResult =
  | { ok: true; device: WchLinkDevice; source: 'explicit' | 'project' | 'default' | 'single' }
  | { ok: false; reason: 'none' | 'not-found' | 'ambiguous'; requestedId?: string; devices: WchLinkDevice[] };

/**
 * Resolve which WCH-Link to operate on given enumerated devices and layered
 * selection preferences.
 *
 * Rules:
 *  - Explicit per-call `explicitDeviceId` (e.g. MCP caller naming a specific
 *    probe) is always matched strictly (`not-found` if absent).
 *  - Otherwise, if 0 devices are attached -> `none`.
 *  - If exactly 1 device is attached -> resolve it directly (`source: 'single'`)
 *    without requiring or modifying any saved project/workspace preference
 *    (even if the saved binding points to an offline probe).
 *  - If >= 2 devices are attached -> consult `projectDeviceId`, then
 *    `defaultDeviceId`; if matched -> `ok: true`; if saved binding is offline
 *    -> `not-found` (with `devices` so the caller can pick & update config);
 *    if neither is set -> `ambiguous` (never silently guesses index 0).
 */
export function resolveTargetWchLink(
  devices: readonly WchLinkDevice[],
  opts?: {
    explicitDeviceId?: string;
    projectDeviceId?: string;
    /** Optional full project binding (enables `sn:` -> `loc:` fallback when duplicate USB serials demote IDs, R7-P3-3). */
    projectBinding?: Pick<WchLinkBinding, 'deviceId' | 'serial' | 'location'> | null;
    defaultDeviceId?: string;
  }
): ResolveWchLinkResult {
  const list = [...devices];
  const explicit = opts?.explicitDeviceId?.trim() || '';
  if (explicit) {
    const hit = list.find((d) => matchesDeviceId(d, explicit));
    if (hit) return { ok: true, device: hit, source: 'explicit' };
    return { ok: false, reason: 'not-found', requestedId: explicit, devices: list };
  }
  if (list.length === 0) return { ok: false, reason: 'none', devices: list };
  if (list.length === 1) return { ok: true, device: list[0], source: 'single' };
  // R9-P3-6: volatile `idx:<n>` values must never drive persistent project,
  // receipt, or workspace-default routing when >= 2 probes are attached.
  const projBinding =
    opts?.projectBinding?.deviceId?.trim() && !isTransientIndexDeviceId(opts.projectBinding.deviceId)
      ? opts.projectBinding
      : undefined;
  const rawProj = projBinding?.deviceId.trim() || opts?.projectDeviceId?.trim() || '';
  const proj = rawProj && !isTransientIndexDeviceId(rawProj) ? rawProj : '';
  const rawDflt = opts?.defaultDeviceId?.trim() || '';
  const dflt = rawDflt && !isTransientIndexDeviceId(rawDflt) ? rawDflt : '';
  const wanted = proj || dflt;
  const source: 'project' | 'default' = proj ? 'project' : 'default';
  if (wanted) {
    const hit = projBinding
      ? list.find((d) => matchesWchLinkBinding(d, projBinding))
      : list.find((d) => matchesDeviceId(d, wanted));
    if (hit) return { ok: true, device: hit, source };
    return { ok: false, reason: 'not-found', requestedId: wanted, devices: list };
  }
  return { ok: false, reason: 'ambiguous', devices: list };
}

// ---- Windows enumeration (WCHLinkDll CH375GetDeviceName + cfgmgr32) --------

const PS_CURLY_QUOTES = /[\u2018\u2019\u201A\u201B]/;

/** Locate WCHLinkDll64.dll (for 64-bit bridge) or WCHLinkDll.dll (for 32-bit bridge). */
export function resolveWchLinkDll(install: MrsInstall): { dir: string; dllName: string; is64: boolean } | null {
  const commLib = resolveCommLib(install, 'win32');
  if (commLib && fs.existsSync(commLib.mcuDll)) {
    const is64 = peMachine(commLib.mcuDll) === 0x8664;
    const preferred = is64 ? 'WCHLinkDll64.dll' : 'WCHLinkDll.dll';
    if (fs.existsSync(path.join(commLib.dir, preferred))) {
      return { dir: commLib.dir, dllName: preferred, is64 };
    }
    const fallback = is64 ? 'WCHLinkDll.dll' : 'WCHLinkDll64.dll';
    if (fs.existsSync(path.join(commLib.dir, fallback))) {
      const fb64 = peMachine(path.join(commLib.dir, fallback)) === 0x8664;
      return { dir: commLib.dir, dllName: fallback, is64: fb64 };
    }
  }
  // Fallback to WCH LinkDrv directory bundled with MRS3/MRS2 IDE
  const drvDirs = [
    path.join(install.resourcesDir, 'others', 'LinkDrv', 'WCHLink'),
    path.join(install.resourcesDir, 'others', 'LinkDrv', 'WCHLink', 'WIN 1X'),
    path.dirname(install.openocdExe),
  ];
  for (const dir of drvDirs) {
    for (const dllName of ['WCHLinkDll64.dll', 'WCHLinkDll.dll']) {
      const full = path.join(dir, dllName);
      if (fs.existsSync(full)) {
        const is64 = peMachine(full) === 0x8664;
        return { dir, dllName, is64 };
      }
    }
  }
  return null;
}

/** Build the PowerShell P/Invoke enumeration script (CH375GetDeviceName + cfgmgr32). */
export function buildPsEnumWchLinksScript(dllDir: string, dllName: string): string {
  if (PS_CURLY_QUOTES.test(dllDir) || PS_CURLY_QUOTES.test(dllName)) {
    throw new Error('WCHLinkDll path contains unsafe PowerShell quote characters');
  }
  if (!/^[A-Za-z0-9_.-]+\.dll$/i.test(dllName)) {
    throw new Error(`Invalid WCHLink DLL name: ${dllName}`);
  }
  const safeDir = dllDir.replace(/'/g, "''");
  return (
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetDllDirectory(string path);';\n` +
    `[void][Win32.Native]::SetDllDirectory('${safeDir}');\n` +
    `$code = @'\n` +
    `using System;\n` +
    `using System.Text;\n` +
    `using System.Runtime.InteropServices;\n` +
    `public static class WchEnum {\n` +
    `  [DllImport("${dllName}", CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName")]\n` +
    `  public static extern IntPtr CH375GetDeviceName(uint iIndex);\n` +
    `  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]\n` +
    `  public static extern uint CM_Locate_DevNodeW(out uint pdnDevInst, string pDeviceID, uint ulFlags);\n` +
    `  [DllImport("cfgmgr32.dll")]\n` +
    `  public static extern uint CM_Get_Parent(out uint pdnDevInst, uint dnDevInst, uint ulFlags);\n` +
    `  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]\n` +
    `  public static extern uint CM_Get_Device_IDW(uint dnDevInst, StringBuilder Buffer, uint BufferLen, uint ulFlags);\n` +
    `  [DllImport("cfgmgr32.dll")]\n` +
    `  public static extern uint CM_Get_Child(out uint pdnDevInst, uint dnDevInst, uint ulFlags);\n` +
    `  [DllImport("cfgmgr32.dll")]\n` +
    `  public static extern uint CM_Get_Sibling(out uint pdnDevInst, uint dnDevInst, uint ulFlags);\n` +
    `  [StructLayout(LayoutKind.Sequential)]\n` +
    `  public struct DEVPROPKEY { public Guid fmtid; public uint pid; }\n` +
    `  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]\n` +
    `  public static extern uint CM_Get_DevNode_PropertyW(uint dnDevInst, ref DEVPROPKEY PropertyKey, out uint PropertyType, byte[] PropertyBuffer, ref uint PropertyBufferSize, uint ulFlags);\n` +
    `  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]\n` +
    `  public static extern uint CM_Get_Device_ID_List_SizeW(out uint pulLen, string pszFilter, uint ulFlags);\n` +
    `  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]\n` +
    `  public static extern uint CM_Get_Device_ID_ListW(string pszFilter, char[] Buffer, uint BufferLen, uint ulFlags);\n` +
    `  public static string[] ListUsbDapParents() {\n` +
    `    uint len = 0;\n` +
    `    if (CM_Get_Device_ID_List_SizeW(out len, "USB", 0x101) != 0 || len < 2 || len > 1048576) return new string[0];\n` +
    `    var buf = new char[len];\n` +
    `    if (CM_Get_Device_ID_ListW("USB", buf, len, 0x101) != 0) return new string[0];\n` +
    `    var raw = new string(buf).Split(new[] { '\\0' }, StringSplitOptions.RemoveEmptyEntries);\n` +
    `    var res = new System.Collections.Generic.List<string>();\n` +
    `    foreach (var id in raw) {\n` +
    `      if (id.StartsWith("USB\\\\VID_1A86&PID_8012\\\\", StringComparison.OrdinalIgnoreCase) && id.IndexOf("&MI_", StringComparison.OrdinalIgnoreCase) < 0) res.Add(id);\n` +
    `    }\n` +
    `    return res.ToArray();\n` +
    `  }\n` +
    `  public static string GetId(uint dn) {\n` +
    `    var sb = new StringBuilder(512);\n` +
    `    return CM_Get_Device_IDW(dn, sb, (uint)sb.Capacity, 0) == 0 ? sb.ToString() : "";\n` +
    `  }\n` +
    `  public static string GetPropStr(uint dn, Guid fmtid, uint pid) {\n` +
    `    var k = new DEVPROPKEY { fmtid = fmtid, pid = pid };\n` +
    `    uint t = 0, sz = 1024;\n` +
    `    var buf = new byte[sz];\n` +
    `    uint r = CM_Get_DevNode_PropertyW(dn, ref k, out t, buf, ref sz, 0);\n` +
    `    if (r == 0x1A && sz > (uint)buf.Length && sz <= 65536) {\n` +
    `      buf = new byte[sz];\n` +
    `      r = CM_Get_DevNode_PropertyW(dn, ref k, out t, buf, ref sz, 0);\n` +
    `    }\n` +
    `    if (r != 0 || sz < 2) return "";\n` +
    `    return Encoding.Unicode.GetString(buf, 0, (int)sz).Split('\\0')[0];\n` +
    `  }\n` +
    `}\n` +
    `'@;\n` +
    `Add-Type -TypeDefinition $code;\n` +
    `$out = @();\n` +
    `for ($i = 0; $i -lt 16; $i++) {\n` +
    `  $ptr = [WchEnum]::CH375GetDeviceName([uint32]$i);\n` +
    `  if ($ptr -eq [IntPtr]::Zero) { continue }\n` +
    `  $devName = [System.Runtime.InteropServices.Marshal]::PtrToStringAnsi($ptr);\n` +
    `  if (-not $devName) { continue }\n` +
    `  $inst = '';\n` +
    `  if ($devName -match '^\\\\\\\\\\?\\\\([^#]+#[^#]+#[^#]+)#\\{') { $inst = ($Matches[1] -replace '#', '\\').ToUpperInvariant() }\n` +
    `  $parentId = ''; $locPath = ''; $locInfo = ''; $comPort = ''; $friendly = '';\n` +
    `  if ($inst) {\n` +
    `    $dn = [uint32]0;\n` +
    `    if ([WchEnum]::CM_Locate_DevNodeW([ref]$dn, $inst, 0) -eq 0) {\n` +
    // A composite probe is opened through its `&MI_00` vendor interface, so
    // the USB device (serial number + location) is that node's PARENT. A
    // single-interface probe has no `&MI_` segment and IS the USB device:
    // taking its parent would read the HUB's instance tail and location (the
    // same for every port of that hub), colliding two probes into one id.
    `      $parent = [uint32]0;\n` +
    `      if ($inst -notmatch '&MI_') { $parent = $dn }\n` +
    `      elseif ([WchEnum]::CM_Get_Parent([ref]$parent, $dn, 0) -ne 0) { $parent = [uint32]0 }\n` +
    `      if ($parent -ne [uint32]0) {\n` +
    `        $parentId = [WchEnum]::GetId($parent);\n` +
    `        $locPath = [WchEnum]::GetPropStr($parent, [Guid]'a45c254e-df1c-4efd-8020-67d146a850e0', 37);\n` +
    `        $locInfo = [WchEnum]::GetPropStr($parent, [Guid]'a45c254e-df1c-4efd-8020-67d146a850e0', 15);\n` +
    `        $child = [uint32]0;\n` +
    `        if ([WchEnum]::CM_Get_Child([ref]$child, $parent, 0) -eq 0) {\n` +
    `          while ($true) {\n` +
    `            $fn = [WchEnum]::GetPropStr($child, [Guid]'a45c254e-df1c-4efd-8020-67d146a850e0', 14);\n` +
    `            if ($fn -match '\\((COM\\d+)\\)') { $comPort = $Matches[1]; $friendly = $fn }\n` +
    `            $next = [uint32]0;\n` +
    `            if ([WchEnum]::CM_Get_Sibling([ref]$next, $child, 0) -ne 0) { break }\n` +
    `            $child = $next;\n` +
    `          }\n` +
    `        }\n` +
    `      }\n` +
    `    }\n` +
    `  }\n` +
    `  $out += [ordered]@{ index = $i; deviceName = $devName; parentId = $parentId; locPath = $locPath; locInfo = $locInfo; comPort = $comPort; friendlyName = $friendly };\n` +
    `}\n` +
    `$dapOut = @();\n` +
    `try {\n` +
    `  $dapIdx = 0;\n` +
    `  foreach ($dapParent in [WchEnum]::ListUsbDapParents()) {\n` +
    `    $dn = [uint32]0; $locPath = ''; $locInfo = '';\n` +
    `    if ([WchEnum]::CM_Locate_DevNodeW([ref]$dn, $dapParent, 0) -eq 0) {\n` +
    `      $locPath = [WchEnum]::GetPropStr($dn, [Guid]'a45c254e-df1c-4efd-8020-67d146a850e0', 37);\n` +
    `      $locInfo = [WchEnum]::GetPropStr($dn, [Guid]'a45c254e-df1c-4efd-8020-67d146a850e0', 15);\n` +
    `    }\n` +
    `    $dapOut += [ordered]@{ index = $dapIdx; parentId = $dapParent; locPath = $locPath; locInfo = $locInfo };\n` +
    `    $dapIdx++;\n` +
    `  }\n` +
    `} catch {}\n` +
    `[ordered]@{ devices = $out; dapDevices = $dapOut } | ConvertTo-Json -Depth 4 -Compress | Write-Output;\n`
  );
}

interface RawWinEnumItem {
  index?: number;
  deviceName?: string;
  parentId?: string;
  locPath?: string;
  locInfo?: string;
  comPort?: string;
  friendlyName?: string;
}

/**
 * Parse the JSON emitted by `buildPsEnumWchLinksScript`, strictly filtering to
 * WCH-Link VID 0x1A86: PID 0x8010 (RV mode -> `devices`) and PID 0x8012
 * (DAP mode -> `dapDevices`). Non-WCH-Link CH375 devices are ignored while
 * preserving the real CH375 driver slot `index` of each WCH-Link.
 */
export function parseWindowsEnumWithDap(jsonText: string): { devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] } {
  const parsed = JSON.parse(jsonText) as {
    devices?: RawWinEnumItem[] | RawWinEnumItem;
    dapDevices?: RawWinEnumItem[] | RawWinEnumItem;
  };
  const arr = !parsed?.devices ? [] : Array.isArray(parsed.devices) ? parsed.devices : [parsed.devices];
  const dapArr = !parsed?.dapDevices ? [] : Array.isArray(parsed.dapDevices) ? parsed.dapDevices : [parsed.dapDevices];
  const rvRaw: RawWchLinkDevice[] = [];

  interface MergedWinDap {
    parentKey?: string;
    locKey?: string;
    serial?: string;
    location?: string;
    locationInfo?: string;
    deviceName?: string;
  }
  const mergedDap: MergedWinDap[] = [];
  const addDapCandidate = (item: RawWinEnumItem): void => {
    const parentKey = item.parentId?.trim().toUpperCase() || undefined;
    const locTrim = item.locPath?.trim() || undefined;
    const locKey = locTrim ? locTrim.toUpperCase() : undefined;
    const locInfo = item.locInfo?.trim() || undefined;
    const devName = item.deviceName?.trim() || undefined;
    const serial = item.parentId ? extractUsbSerialFromParentId(item.parentId) : undefined;
    // R6-P3-4: unify CH375-DAP and cfgmgr32-DAP entries by normalized parentId,
    // locPath, or compatible USB serial, merging any missing metadata fields.
    const hit = mergedDap.find((existing) => {
      if (parentKey && existing.parentKey && existing.parentKey === parentKey) return true;
      if (locKey && existing.locKey && locKey === existing.locKey) return true;
      // R6-P3-4: unify CH375-DAP and cfgmgr32-DAP entries by normalized parentId,
      // locPath, or compatible USB serial, merging any missing metadata fields.
      // The serial route needs BOTH locations to agree: two DAP probes with one
      // factory-cloned serial are two probes, and merging them (because one
      // entry had no location yet) would fake `dapDevices.length === 1` — the
      // gate that offers the one-click DAP→RV switch, which has no target
      // selector and would switch whichever probe the driver opens first.
      if (
        serial &&
        existing.serial &&
        existing.serial === serial &&
        locKey &&
        existing.locKey &&
        locKey === existing.locKey
      ) {
        return true;
      }
      return false;
    });
    if (hit) {
      if (!hit.parentKey && parentKey) hit.parentKey = parentKey;
      if (!hit.locKey && locKey) {
        hit.locKey = locKey;
        hit.location = locTrim;
      }
      if (!hit.serial && serial) hit.serial = serial;
      if (!hit.locationInfo && locInfo) hit.locationInfo = locInfo;
      if (!hit.deviceName && devName) hit.deviceName = devName;
      return;
    }
    mergedDap.push({
      parentKey,
      locKey,
      serial,
      location: locTrim,
      locationInfo: locInfo,
      deviceName: devName,
    });
  };

  for (const item of arr) {
    if (typeof item.index !== 'number' || !Number.isInteger(item.index) || item.index < 0) continue;
    const selfVidPid = item.deviceName ? parseWindowsVidPid(item.deviceName) : null;
    const parentVidPid = item.parentId ? parseWindowsVidPid(item.parentId) : null;
    // serial / location were read from the PARENT node, which is only the
    // WCH-Link USB device itself for a composite probe. A non-WCH-Link parent
    // (including a hub — even a WCH USB hub with VID 1A86 and a non-Link PID)
    // must neither vouch for the VID/PID nor lend its instance tail and its
    // location to the probe: fall back to the device's own VID/PID and drop
    // the borrowed identity instead of discarding a real WCH-Link.
    const parentIsWchLink = Boolean(
      parentVidPid &&
        parentVidPid.vid === WCH_LINK_VID &&
        (parentVidPid.pid === WCH_LINK_PID || parentVidPid.pid === WCH_LINK_PID_DAP)
    );
    // Strict VID/PID filter: ignore unrelated CH375 devices (e.g. CH372/CH375 boards)
    const vidPid = (parentIsWchLink ? parentVidPid : null) ?? selfVidPid;
    if (!vidPid || vidPid.vid !== WCH_LINK_VID) continue;
    if (vidPid.pid !== WCH_LINK_PID && vidPid.pid !== WCH_LINK_PID_DAP) continue;
    const usbParentId = parentIsWchLink ? item.parentId : undefined;
    // a location read from a hub identifies the hub, not the probe
    const locTrusted = Boolean(usbParentId) || !item.parentId;
    const locPath = locTrusted ? item.locPath || undefined : undefined;
    const locInfo = locTrusted ? item.locInfo || undefined : undefined;
    if (vidPid.pid === WCH_LINK_PID_DAP) {
      addDapCandidate({ ...item, parentId: usbParentId, locPath, locInfo });
      continue;
    }
    const serial = usbParentId ? extractUsbSerialFromParentId(usbParentId) : undefined;
    rvRaw.push({
      index: item.index,
      mode: 'rv',
      serial,
      location: locPath,
      locationInfo: locInfo,
      deviceName: item.deviceName || undefined,
      serialPort: item.comPort || undefined,
      serialLabel: item.friendlyName || undefined,
    });
  }

  for (const item of dapArr) {
    const vidPid =
      (item.parentId ? parseWindowsVidPid(item.parentId) : null) ??
      (item.deviceName ? parseWindowsVidPid(item.deviceName) : null);
    // R6-nit-3: strict VID/PID check (require parsed 1a86:8012, reject missing vidPid)
    if (!vidPid || vidPid.vid !== WCH_LINK_VID || vidPid.pid !== WCH_LINK_PID_DAP) continue;
    addDapCandidate(item);
  }

  rvRaw.sort((a, b) => a.index - b.index);
  // R6-P3-4: sort deterministically and renumber merged DAP probes 0..N-1
  mergedDap.sort((a, b) =>
    (a.parentKey ?? a.locKey ?? a.deviceName ?? '').localeCompare(b.parentKey ?? b.locKey ?? b.deviceName ?? '')
  );
  const dapRaw: RawWchLinkDevice[] = mergedDap.map((d, i) => ({
    index: i,
    mode: 'dap',
    serial: d.serial,
    location: d.location,
    locationInfo: d.locationInfo,
    deviceName: d.deviceName,
  }));
  return assignSplitDeviceIds(rvRaw, dapRaw);
}

/** Parse the JSON emitted by `buildPsEnumWchLinksScript` into RV-mode `WchLinkDevice[]`. */
export function parseWindowsEnumJson(jsonText: string): WchLinkDevice[] {
  return parseWindowsEnumWithDap(jsonText).devices;
}

function enumerateWindowsWchLinks(install: MrsInstall, signal?: AbortSignal): Promise<EnumerateWchLinksResult> {
  if (signal?.aborted) return Promise.resolve({ devices: [], error: 'operation cancelled' });
  const dll = resolveWchLinkDll(install);
  if (!dll) {
    return Promise.resolve({
      devices: [],
      error: 'WCHLinkDll.dll / WCHLinkDll64.dll not found under the MounRiver installation',
    });
  }
  const psExe = bridgePowerShell(path.join(dll.dir, dll.dllName));
  if (!fs.existsSync(psExe)) {
    return Promise.resolve({ devices: [], error: `Windows PowerShell not found (${psExe})` });
  }
  let script: string;
  let ps1: string;
  try {
    script = buildPsEnumWchLinksScript(dll.dir, dll.dllName);
    ps1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-enum-')), 'enum.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    return Promise.resolve({ devices: [], error: e instanceof Error ? e.message : String(e) });
  }
  return execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    { timeout: 15000, signal }
  ).then((res) => {
    try {
      fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    if (res.cancelled) return { devices: [], error: 'operation cancelled' };
    const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
    if (!line) {
      return { devices: [], error: res.error ?? 'no output from WCH-Link enumeration bridge' };
    }
    try {
      const parsed = parseWindowsEnumWithDap(line);
      return { devices: parsed.devices, ...(parsed.dapDevices.length ? { dapDevices: parsed.dapDevices } : {}) };
    } catch (e) {
      return { devices: [], error: `unparsable WCH-Link enumeration output: ${e instanceof Error ? e.message : String(e)}` };
    }
  });
}

// ---- Linux sysfs enumeration (/sys/bus/usb/devices) ------------------------

export interface LinuxSysfsUsbEntry {
  dirName: string;
  idVendor: string;
  idProduct: string;
  serial?: string;
  busnum?: string;
  devpath?: string;
  ttyName?: string;
}

export function parseLinuxSysfsWithDap(entries: readonly LinuxSysfsUsbEntry[]): { devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] } {
  const toRaw = (list: readonly LinuxSysfsUsbEntry[], mode: WchLinkMode): RawWchLinkDevice[] =>
    list.map((e, i) => {
      const loc = e.busnum && e.devpath ? `${e.busnum.trim()}-${e.devpath.trim()}` : e.dirName;
      const port = e.ttyName ? `/dev/${e.ttyName.trim()}` : undefined;
      return {
        index: i,
        mode,
        serial: e.serial?.trim() || undefined,
        location: loc,
        locationInfo: `usb:${loc}`,
        serialPort: mode === 'rv' ? port : undefined,
        serialLabel: mode === 'rv' && port ? `WCH-Link SERIAL (${port})` : undefined,
      };
    });
  const rvMatched = entries
    .filter((e) => e.idVendor.trim().toLowerCase() === WCH_LINK_VID && e.idProduct.trim().toLowerCase() === WCH_LINK_PID)
    .sort((a, b) => a.dirName.localeCompare(b.dirName));
  const dapMatched = entries
    .filter((e) => e.idVendor.trim().toLowerCase() === WCH_LINK_VID && e.idProduct.trim().toLowerCase() === WCH_LINK_PID_DAP)
    .sort((a, b) => a.dirName.localeCompare(b.dirName));
  return assignSplitDeviceIds(toRaw(rvMatched, 'rv'), toRaw(dapMatched, 'dap'));
}

export function parseLinuxSysfsEntries(entries: readonly LinuxSysfsUsbEntry[]): WchLinkDevice[] {
  return parseLinuxSysfsWithDap(entries).devices;
}

function readTrimmed(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8').trim();
  } catch {
    return '';
  }
}

function enumerateLinuxWchLinks(sysRoot = '/sys/bus/usb/devices'): EnumerateWchLinksResult {
  try {
    if (!fs.existsSync(sysRoot)) return { devices: [] };
    const entries: LinuxSysfsUsbEntry[] = [];
    for (const dirName of fs.readdirSync(sysRoot)) {
      // Skip interface symlinks like `1-2:1.0` — only inspect parent USB devices
      if (dirName.includes(':')) continue;
      const devDir = path.join(sysRoot, dirName);
      const idVendor = readTrimmed(path.join(devDir, 'idVendor'));
      const idProduct = readTrimmed(path.join(devDir, 'idProduct'));
      const pidLow = idProduct.toLowerCase();
      if (idVendor.toLowerCase() !== WCH_LINK_VID || (pidLow !== WCH_LINK_PID && pidLow !== WCH_LINK_PID_DAP)) continue;
      const serial = readTrimmed(path.join(devDir, 'serial')) || undefined;
      const busnum = readTrimmed(path.join(devDir, 'busnum')) || undefined;
      const devpath = readTrimmed(path.join(devDir, 'devpath')) || undefined;
      let ttyName: string | undefined;
      try {
        for (const child of fs.readdirSync(devDir)) {
          if (!child.startsWith(dirName + ':')) continue;
          const ttyDir = path.join(devDir, child, 'tty');
          if (fs.existsSync(ttyDir)) {
            const ttys = fs.readdirSync(ttyDir).filter((n) => /^tty(ACM|USB)\d+/.test(n));
            if (ttys.length) {
              ttyName = ttys[0];
              break;
            }
          }
        }
      } catch {
        // best-effort tty discovery
      }
      entries.push({ dirName, idVendor, idProduct, serial, busnum, devpath, ttyName });
    }
    const parsed = parseLinuxSysfsWithDap(entries);
    return { devices: parsed.devices, ...(parsed.dapDevices.length ? { dapDevices: parsed.dapDevices } : {}) };
  } catch (e) {
    return { devices: [], error: e instanceof Error ? e.message : String(e) };
  }
}

// ---- macOS ioreg enumeration (IOUSBHostDevice) -----------------------------

/**
 * Parse `ioreg -r -c IOUSBHostDevice -l -w 0` tree output for VID 0x1A86 /
 * PID 0x8010 WCH-Links. Tree-aware (0.4.1 P2-3): USB hubs and Type-C docks are
 * themselves `IOUSBHostDevice` nodes, so WCH-Links attached downstream appear as
 * indented child `+-o ... <class IOUSBHostDevice` entries under the hub. Each
 * `IOUSBHostDevice` node's own `{ ... }` property block is matched independently
 * and its paired `IOCalloutDevice` is read only from its own non-USB-child subtree.
 */
export function parseMacIoregWithDap(text: string): { devices: WchLinkDevice[]; dapDevices: WchLinkDevice[] } {
  const lines = text.split(/\r?\n/);
  const nodeRe = /^([|\s]*)\+-o\s+/;
  const usbDeviceRe = /^([|\s]*)\+-o\s+.*<class\s+IOUSBHostDevice\b/;
  const rvRaw: RawWchLinkDevice[] = [];
  const dapRaw: RawWchLinkDevice[] = [];

  for (let i = 0; i < lines.length; i++) {
    const devMatch = usbDeviceRe.exec(lines[i]);
    if (!devMatch) continue;
    const baseDepth = devMatch[1].length;

    // Collect this node's own property block (before any nested child `+-o `)
    // AND its subtree up to the next sibling/ancestor node (depth <= baseDepth),
    // excluding nested child `IOUSBHostDevice` subtrees (e.g. hub downstream devices).
    const ownLines: string[] = [];
    const subtreeLines: string[] = [];
    let inOwnProps = true;
    let skipChildUsbDepth = -1;

    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      const nm = nodeRe.exec(line);
      if (nm) {
        const d = nm[1].length;
        if (d <= baseDepth) break; // exited this device's subtree
        inOwnProps = false;
        if (skipChildUsbDepth >= 0 && d <= skipChildUsbDepth) {
          skipChildUsbDepth = -1;
        }
        if (skipChildUsbDepth < 0 && usbDeviceRe.test(line)) {
          skipChildUsbDepth = d;
          continue;
        }
      }
      if (skipChildUsbDepth >= 0) continue;
      if (inOwnProps) ownLines.push(line);
      subtreeLines.push(line);
    }

    const ownBlock = ownLines.join('\n');
    const vidM = /"idVendor"\s*=\s*(\d+)/.exec(ownBlock);
    const pidM = /"idProduct"\s*=\s*(\d+)/.exec(ownBlock);
    if (!vidM || !pidM) continue;
    const vid = Number(vidM[1]);
    const pid = Number(pidM[1]);
    if (vid !== 0x1a86 || (pid !== 0x8010 && pid !== 0x8012)) continue;

    const snM =
      /"USB Serial Number"\s*=\s*"([^"]+)"/.exec(ownBlock) ??
      /"kUSBSerialNumberString"\s*=\s*"([^"]+)"/.exec(ownBlock);
    const locM = /"locationID"\s*=\s*(\d+)/.exec(ownBlock);
    const calloutM = /"IOCalloutDevice"\s*=\s*"([^"]+)"/.exec(subtreeLines.join('\n'));
    const locHex = locM ? '0x' + Number(locM[1]).toString(16) : undefined;
    const port = calloutM ? calloutM[1] : undefined;
    if (pid === 0x8012) {
      dapRaw.push({
        index: dapRaw.length,
        mode: 'dap',
        serial: snM ? snM[1].trim() : undefined,
        location: locHex,
        locationInfo: locHex ? `usb:${locHex}` : undefined,
      });
    } else {
      rvRaw.push({
        index: rvRaw.length,
        mode: 'rv',
        serial: snM ? snM[1].trim() : undefined,
        location: locHex,
        locationInfo: locHex ? `usb:${locHex}` : undefined,
        serialPort: port,
        serialLabel: port ? `WCH-Link SERIAL (${path.basename(port)})` : undefined,
      });
    }
  }
  return assignSplitDeviceIds(rvRaw, dapRaw);
}

export function parseMacIoregOutput(text: string): WchLinkDevice[] {
  return parseMacIoregWithDap(text).devices;
}

function enumerateMacWchLinks(signal?: AbortSignal): Promise<EnumerateWchLinksResult> {
  if (signal?.aborted) return Promise.resolve({ devices: [], error: 'operation cancelled' });
  return execFileCancellable('ioreg', ['-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0'], {
    timeout: 10000,
    signal,
    maxBytes: 8 * 1024 * 1024,
  }).then((res) => {
    if (res.cancelled) return { devices: [], error: 'operation cancelled' };
    // R8-P3-2: any non-zero exit or timeout from ioreg may have printed only a
    // partial USB tree — treat it as an enumeration error instead of parsing a
    // truncated probe list as complete.
    if (res.timedOut || res.exitCode !== 0 || (res.error && !res.stdout)) {
      return {
        devices: [],
        error: (res.error ?? res.stderr.trim()) || `ioreg exited with code ${res.exitCode ?? 'unknown'}`,
      };
    }
    const parsed = parseMacIoregWithDap(res.stdout);
    return { devices: parsed.devices, ...(parsed.dapDevices.length ? { dapDevices: parsed.dapDevices } : {}) };
  });
}

/** Enumerate currently connected WCH-Link debuggers for the host platform. Never throws. */
export async function enumerateWchLinks(
  install: MrsInstall,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal
): Promise<EnumerateWchLinksResult> {
  if (signal?.aborted) return { devices: [], error: 'operation cancelled' };
  if (platform === 'win32') return enumerateWindowsWchLinks(install, signal);
  if (platform === 'darwin') return enumerateMacWchLinks(signal);
  return enumerateLinuxWchLinks();
}

// ---- Per-project binding store (<root>/.vscode/mrvc/wchlink-target.json) ---

const RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function wchLinkBindingPath(projectRoot: string): string {
  return path.join(projectRoot, '.vscode', 'mrvc', WCHLINK_BINDING_FILE);
}

/** Strip volatile enumeration-index prefixes (`#0 `, `#1 `, ...) so persisted
 *  bindings and the Info view never display a stale slot number after hotplugs
 *  reorder CH375 indices. */
export function stableWchLinkLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const trimmed = label.trim().replace(/^#\d+\s+/, '').trim();
  return trimmed || undefined;
}

/**
 * Read a project's local WCH-Link binding. Returns `null` when absent,
 * unreadable/corrupt, missing `machine`, or written on another machine.
 */
export function readWchLinkBinding(projectRoot: string): WchLinkBinding | null {
  try {
    const realMrvcDir = resolveContainedMetaDir(projectRoot, ['.vscode', 'mrvc'], false);
    if (!realMrvcDir) return null;
    const info = assertContainedMetaFile(realMrvcDir, WCHLINK_BINDING_FILE, true);
    if (!info.exists) return null;
    const parsed = JSON.parse(fs.readFileSync(info.path, 'utf-8')) as Partial<WchLinkBinding>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.deviceId !== 'string' || !parsed.deviceId.trim()) return null;
    // R8-P3-3: mirror writeWchLinkBinding — refuse volatile `idx:<n>` bindings
    // so an older or hand-edited file can never silently route to another probe.
    if (/^idx:/i.test(parsed.deviceId.trim())) return null;
    if (typeof parsed.machine !== 'string' || parsed.machine !== machineId()) return null;
    return {
      version: 1,
      deviceId: parsed.deviceId.trim(),
      label: typeof parsed.label === 'string' ? stableWchLinkLabel(parsed.label) : undefined,
      serial: typeof parsed.serial === 'string' ? parsed.serial : undefined,
      location: typeof parsed.location === 'string' ? parsed.location : undefined,
      machine: parsed.machine,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }
}

/** Persist a project's bound WCH-Link under `.vscode/mrvc/wchlink-target.json`
 *  (git-ignored, fail-closed on `.gitignore` confirmation, parity with flashAck.ts).
 *  Returns `null` (and writes nothing) for an `idx:<n>` probe: that id is the
 *  last-resort identity of a probe with neither a serial number nor a
 *  resolvable USB location, it changes with the enumeration order, and a saved
 *  `idx:` binding would route a later session to whichever probe took that slot. */
export function writeWchLinkBinding(
  projectRoot: string,
  device: Pick<WchLinkDevice, 'deviceId' | 'label' | 'serial' | 'location'>
): WchLinkBinding | null {
  if (/^idx:/i.test(String(device.deviceId ?? '').trim())) return null;
  try {
    const realMrvcDir = resolveContainedMetaDir(projectRoot, ['.vscode', 'mrvc'], true);
    if (!realMrvcDir) return null;
    if (!ensureMrvcGitignoreEntries(realMrvcDir, [WCHLINK_BINDING_FILE])) {
      return null;
    }
    const info = assertContainedMetaFile(realMrvcDir, WCHLINK_BINDING_FILE, true);
    const binding: WchLinkBinding = {
      version: 1,
      deviceId: device.deviceId,
      label: stableWchLinkLabel(device.label) ?? device.deviceId,
      ...(device.serial ? { serial: device.serial } : {}),
      ...(device.location ? { location: device.location } : {}),
      machine: machineId(),
      updatedAt: new Date().toISOString(),
    };
    const tmp = path.join(realMrvcDir, `.${WCHLINK_BINDING_FILE}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(binding, null, 2) + '\n', 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
      assertContainedMetaFile(realMrvcDir, WCHLINK_BINDING_FILE, true);
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, info.path);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (attempt < 4 && code && RENAME_TRANSIENT_CODES.has(code)) {
            sleepSync(10);
            continue;
          }
          throw err;
        }
      }
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup
      }
      throw e;
    }
    return binding;
  } catch {
    return null;
  }
}

/** Remove a project's local WCH-Link binding (returns to workspace default / auto). */
export function clearWchLinkBinding(projectRoot: string): boolean {
  try {
    const realMrvcDir = resolveContainedMetaDir(projectRoot, ['.vscode', 'mrvc'], false);
    if (!realMrvcDir) return false;
    const info = assertContainedMetaFile(realMrvcDir, WCHLINK_BINDING_FILE, true);
    if (!info.exists) return false;
    fs.unlinkSync(info.path);
    return true;
  } catch {
    return false;
  }
}
