/**
 * WCH-Link operations bridge (pure Node).
 *
 * MRS drives the Download Settings hardware operations (read protection,
 * chip ID query, memory assign, ...) through FFI into the CommunicationLib
 * native library — same MRSFunc_* / McuCompiler_* export family on every
 * OS: Windows "McuCompilerDll.dll", Linux "libmcuupdate.so", macOS
 * "libmcuupdate.dylib". MRS's own mrs-vscode extension binds them
 * IN-PROCESS with koffi; MRVC mirrors that mechanism per platform:
 *
 *   Windows  a generated PowerShell script (Add-Type P/Invoke) run
 *            out-of-process — the 0.2.x path, byte-identical. Out of
 *            process because MRS2's DLL is 32-bit and cannot load into the
 *            64-bit extension host at all.
 *   POSIX    in-process koffi FFI (koffi ships as a real dependency with
 *            linux_x64 + darwin_arm64 prebuilds; MRS3's POSIX IDEs are
 *            x64/arm64 respectively). Native-width libraries load fine
 *            in-process — exactly what MRS itself does.
 *
 * All 9 exports the ops need exist under the same names in the Linux/macOS
 * libraries (verified from libmcuupdate.so's .dynstr: QueryRProtect,
 * EnableRProtect, DisableRProtect, DisableDbgInterface, GetLinkedMCUID,
 * GetMemType, SetMemType, ClearCodeFlash as MRSFunc_, SetTargetChip as
 * McuCompiler_), so the signature table is shared verbatim.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MrsInstall, resolveWchComponentDir } from './toolchain';
import {
  bridgePowerShell,
  buildPsCachedTypePrelude,
  CommLib,
  execFileCancellable,
  ExecCancellableResult,
  killChildTree,
  mcuLibFileName,
  OP_LOGIC_PATH,
  peMachine,
  POWERSHELL_X64,
  POWERSHELL_X86,
  psAssemblyCacheDir,
  resolveCommLib,
  resolveWchLinkDll,
  setBridgeShuttingDown,
  terminateBridgeChildren,
} from './wlinkBridge';
import {
  buildPsFirmwareCheckScript,
  buildPsFlashScript,
  buildPsPowerScript,
  buildPsPreflightScript,
  buildPsScript,
  buildPsSwitchDapToRvScript,
  flashOperationFlags,
  WlinkArgs,
  WlinkFlashOptions,
  WlinkOp,
  WlinkPowerOptions,
  WlinkPreflightOptions,
} from './wlinkScripts';

export {
  bridgePowerShell,
  buildPsCachedTypePrelude,
  buildPsFirmwareCheckScript,
  buildPsFlashScript,
  buildPsPowerScript,
  buildPsPreflightScript,
  buildPsScript,
  buildPsSwitchDapToRvScript,
  CommLib,
  execFileCancellable,
  ExecCancellableResult,
  flashOperationFlags,
  killChildTree,
  mcuLibFileName,
  OP_LOGIC_PATH,
  peMachine,
  POWERSHELL_X64,
  POWERSHELL_X86,
  psAssemblyCacheDir,
  resolveCommLib,
  resolveWchLinkDll,
  setBridgeShuttingDown,
  terminateBridgeChildren,
  WlinkArgs,
  WlinkFlashOptions,
  WlinkOp,
  WlinkPowerOptions,
  WlinkPreflightOptions,
};

/**
 * The koffi surface MRVC uses. koffi ships as a real dependency (static
 * `require('koffi')` — the user's Mimosa rule forbids runtime-path requires)
 * with linux_x64 + darwin_arm64 prebuilds packaged for the POSIX bridge;
 * MRS's own extension binds the same library family in-process with koffi,
 * so this mirrors the vendor mechanism exactly.
 */
interface KoffiLib {
  func(name: string, retType: string, argTypes: string[]): (...args: unknown[]) => number;
}
interface KoffiLike {
  load(path: string): KoffiLib;
}

/** How the queryMcuId init sequence (OpenDevice → CompareVersion →
 *  CloseDevice) ended. 'ok' = device opened AND CompareVersion reported 0;
 *  only then is GetLinkedMCUID a target-MCU answer rather than possibly the
 *  LINK's own id (LinkE 2.23 answers 2/6 raw — and 6 IS CH32V30x's id). */
export type WlinkInitState = 'ok' | 'upgrade-needed' | 'failed' | 'missing-wcfg';

export interface WlinkResult {
  op: WlinkOp;
  ok: boolean;
  /** raw DLL return value (3/4 for RPT state, chip id, mem type, 0=success...) */
  result?: number;
  /** queryMcuId only — see WlinkInitState */
  initState?: WlinkInitState;
  error?: string;
}

/** koffi.load with a sibling-preload fallback: the CommunicationLib directory
 *  holds libusb/hidapi next to libmcuupdate, and plain dlopen does not search
 *  the loading library's own directory for DT_NEEDED entries */
function loadMcuLib(koffi: KoffiLike, libPath: string): KoffiLib {
  try {
    return koffi.load(libPath);
  } catch (first) {
    const dir = path.dirname(libPath);
    const base = path.basename(libPath);
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f === base || !f.startsWith('lib')) continue;
        if (!f.includes('.so') && !f.includes('.dylib')) continue;
        try {
          koffi.load(path.join(dir, f));
        } catch {
          // a sibling that fails to load may simply not be needed — skip
        }
      }
      return koffi.load(libPath);
    } catch (retry) {
      // report the ORIGINAL failure (the retry's dependency-chain noise hides it)
      throw first instanceof Error ? first : new Error(String(first));
    }
  }
}

/**
 * POSIX transport: IN-PROCESS koffi FFI — the same mechanism MRS's own
 * mrs-vscode extension uses, against the same CommunicationLib library
 * (libmcuupdate.so/.dylib). Sync FFI calls; the 200 ms settle gap between
 * Set and Query for the RPT toggles is the one await. `koffiModule` is a
 * test seam: undefined = the real require('koffi'), null = simulate a
 * missing dependency, an object = a scripted fake.
 */
export async function runWlinkOpPosix(
  install: MrsInstall,
  op: WlinkOp,
  args: WlinkArgs,
  koffiModule?: KoffiLike | null,
  /** test seam: the host the POSIX path runs on (production = process.platform;
   *  tests on a Windows machine pass 'linux' to exercise the POSIX resolvers) */
  platform: NodeJS.Platform = process.platform
): Promise<WlinkResult> {
  // WCH's Linux/macOS libmcuupdate does not export McuCompiler_SetLinkIndex
  // (verified on MRS3 V300 .so/.dylib): fail-closed when targeting index > 0
  if (args.linkIndex !== undefined && args.linkIndex > 0) {
    return {
      op,
      ok: false,
      error:
        'WCH CommunicationLib on Linux/macOS (libmcuupdate) does not support selecting WCH-Link index > 0 — keep only the target WCH-Link connected for Download Settings / chip operations.',
    };
  }
  const commLib = resolveCommLib(install, platform);
  if (!commLib) {
    return {
      op,
      ok: false,
      error: `WCH CommunicationLib (${mcuLibFileName(platform)}) not found under the MounRiver installation`,
    };
  }
  let koffi: KoffiLike;
  if (koffiModule !== undefined) {
    if (!koffiModule) {
      return { op, ok: false, error: 'the koffi dependency is missing from this MRVC installation' };
    }
    koffi = koffiModule;
  } else {
    // two static literals: the dev repo resolves koffi from node_modules, the
    // installed extension from the shipped vendor-ffi copy (vsce cannot
    // re-include a negated node_modules subtree, so the runtime lives there)
    try {
      koffi = require('koffi') as KoffiLike;
    } catch {
      try {
        koffi = require('../vendor-ffi/node_modules/koffi') as KoffiLike;
      } catch {
        return { op, ok: false, error: 'the koffi dependency is missing from this MRVC installation' };
      }
    }
  }
  try {
    const lib = loadMcuLib(koffi, commLib.mcuDll);
    const bind = (name: string, n: number) => lib.func(name, 'int', Array(n).fill('int'));
    const SetTargetChip = bind('McuCompiler_SetTargetChip', 2);
    const QueryRProtect = bind('MRSFunc_QueryRProtect', 2);
    const EnableRProtect = bind('MRSFunc_EnableRProtect', 2);
    const DisableRProtect = bind('MRSFunc_DisableRProtect', 2);
    const DisableDbgInterface = bind('MRSFunc_DisableDbgInterface', 2);
    const GetLinkedMCUID = bind('MRSFunc_GetLinkedMCUID', 0);
    const GetMemType = bind('MRSFunc_GetMemType', 2);
    const SetMemType = bind('MRSFunc_SetMemType', 3);
    const ClearCodeFlash = bind('MRSFunc_ClearCodeFlash', 3);
    // same call sequence as the Windows P/Invoke script: SetTargetChip first
    // for everything except the raw chip-id query
    if (op !== 'queryMcuId' && op !== 'sdiPrint') {
      SetTargetChip(args.chipId, args.dbgMode);
    }
    let ok = false;
    let result: number | undefined;
    let initState: WlinkInitState | undefined;
    switch (op) {
      case 'queryMcuId':
        // MRS parity (MRS2's getChipID RPC runs its firmware check first):
        // without the init sequence the raw GetLinkedMCUID returns the LINK's
        // id (2/6) instead of the MCU family code on some chips/links
        // (LinkE 2.23 observed). The init stays best-effort for the query
        // itself (legacy raw fallback), but its outcome is REPORTED: the id
        // is only trustworthy with 'ok' (the download chip guard requires
        // that — raw 6 would otherwise pass for CH32V30x and raise a false
        // mismatch for every other family).
        {
          const wcfg = wchlinkFirmwareCfgPath(install);
          if (!fs.existsSync(wcfg)) {
            initState = 'missing-wcfg';
          } else {
            initState = 'failed';
            try {
              const OpenDevice = bind('McuCompiler_OpenDevice', 0);
              const CloseDevice = bind('McuCompiler_CloseDevice', 0);
              const CompareVersion = lib.func('McuCompiler_CompareVersion', 'int', ['string', 'int *', 'int *']);
              if (OpenDevice() === 0) {
                try {
                  initState = CompareVersion(wcfg, Buffer.alloc(4), Buffer.alloc(4)) === 0 ? 'ok' : 'upgrade-needed';
                } finally {
                  CloseDevice();
                }
              }
            } catch {
              // init failed — initState stays 'failed', the raw query below
              // still runs (legacy behaviour for Download Settings)
            }
          }
        }
        result = GetLinkedMCUID();
        break;
      case 'queryRpt':
        result = QueryRProtect(args.chipId, args.clkSpeed);
        break;
      case 'enableRpt':
        EnableRProtect(args.chipId, args.clkSpeed);
        await new Promise((res) => setTimeout(res, 200));
        result = QueryRProtect(args.chipId, args.clkSpeed);
        ok = result === 3;
        break;
      case 'disableRpt':
        DisableRProtect(args.chipId, args.clkSpeed);
        await new Promise((res) => setTimeout(res, 200));
        result = QueryRProtect(args.chipId, args.clkSpeed);
        ok = result === 4;
        break;
      case 'disableDbg':
        result = DisableDbgInterface(args.chipId, args.clkSpeed);
        break;
      case 'clearCodeFlash':
        result = ClearCodeFlash(args.chipId, args.clkSpeed, args.eraseMode ?? 0);
        ok = result === 0;
        break;
      case 'getMemType':
        result = GetMemType(args.chipId, args.clkSpeed);
        break;
      case 'setMemType':
        result = SetMemType(args.chipId, args.clkSpeed, args.memVal ?? 0);
        ok = result === 0;
        break;
      case 'sdiPrint': {
        // MRS parity: the reset+SDI sequence needs its own device session,
        // and SetTargetChip must run AFTER OpenDevice (unlike the config ops
        // above, which are handed an already-open device by the caller).
        const OpenDevice = bind('McuCompiler_OpenDevice', 0);
        const CloseDevice = bind('McuCompiler_CloseDevice', 0);
        const GetDeviceVersion = lib.func('McuCompiler_GetDeviceVersion', 'int', ['int *', 'int *']);
        const FlashOperationExB = lib.func('MRSFunc_FlashOperationExB', 'int', ['int', 'int', 'int', 'uint', 'string']);
        if (OpenDevice() !== 0) {
          return { op, ok: false, error: 'McuCompiler_OpenDevice failed' };
        }
        try {
          GetDeviceVersion(Buffer.alloc(4), Buffer.alloc(4));
          SetTargetChip(args.chipId, args.dbgMode);
          result = FlashOperationExB(args.chipId, args.clkSpeed, 17, args.flashAddress ?? 0, args.flashPath ?? '');
          ok = result === 0;
        } finally {
          CloseDevice();
        }
        break;
      }
      default:
        throw new Error(`unknown wlink op: ${op}`);
    }
    return { op, ok, result, initState };
  } catch (e) {
    return { op, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** run one operation through the platform bridge: Windows PowerShell P/Invoke
 *  (the 32-bit MRS2 DLL cannot load into the 64-bit extension host), POSIX
 *  in-process koffi against the install's own libmcuupdate */
export function runWlinkOp(install: MrsInstall, op: WlinkOp, args: WlinkArgs): Promise<WlinkResult> {
  if (process.platform !== 'win32') {
    return runWlinkOpPosix(install, op, args);
  }
  const commLib = resolveCommLib(install);
  if (!commLib || !fs.existsSync(commLib.mcuDll)) {
    return Promise.resolve({ op, ok: false, error: 'WCH CommunicationLib (McuCompilerDll.dll) not found under the MounRiver installation' });
  }
  // MRS2 ships a 32-bit DLL (SysWOW64 PowerShell), the MRS3 beta a 64-bit one
  const psExe = bridgePowerShell(commLib.mcuDll);
  if (!fs.existsSync(psExe)) {
    return Promise.resolve({ op, ok: false, error: 'Windows PowerShell not found on this system (' + psExe + ')' });
  }
  // queryMcuId: hand the wcfg over only when it exists — a nonexistent path
  // would turn the script's init state into failed/upgrade-needed instead of
  // the truthful 'missing-wcfg', plus a pointless CompareVersion call
  let psArgs = args;
  if (op === 'queryMcuId') {
    const wcfgPath = wchlinkFirmwareCfgPath(install);
    psArgs = { ...args, wcfgPath: fs.existsSync(wcfgPath) ? wcfgPath : undefined };
  }
  // script generation + temp write are guarded: the argument assertions can
  // throw synchronously and the webview caller has no .catch on the promise —
  // a refusal must come back as a structured result, never an exception
  // (code-review H1 follow-up)
  let script: string;
  let ps1: string;
  let psDir: string | undefined;
  try {
    script = buildPsScript(commLib, op, psArgs);
    psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-'));
    ps1 = path.join(psDir, 'op.ps1');
    // BOM: Windows PowerShell 5.1 decodes BOM-less scripts as ANSI, which
    // mangles non-ASCII install paths (Chinese folder names are common)
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    if (psDir) {
      try {
        fs.rmSync(psDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return Promise.resolve({ op, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
  const timeout = op === 'clearCodeFlash' ? 120000 : 30000; // chip erase is slow
  return execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    { timeout, signal: args.signal }
  ).then((res) => {
    try {
      fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
    } catch {
      // temp cleanup best-effort
    }
    if (res.cancelled) return { op, ok: false, error: 'operation cancelled' };
    const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
    if (!line) {
      return { op, ok: false, error: res.error ?? 'no result from the PowerShell bridge' };
    }
    try {
      const parsed = JSON.parse(line);
      // ok = the operation succeeded (script sets it); result carries
      // the raw DLL code for value-specific wording either way. The
      // script's $r.init is the queryMcuId trust state — surfaced under a
      // typed name so consumers cannot confuse it with ok.
      const init = parsed.init;
      const initState =
        init === 'ok' || init === 'upgrade-needed' || init === 'failed' || init === 'missing-wcfg' ? init : undefined;
      // fail-closed even if a bridge/script ever reports ok alongside an
      // unverified slot (missing / CH375 lookup error)
      return { op, ok: parsed.ok === true && !isSlotStatusBlocked(parsed), ...parsed, initState };
    } catch {
      return { op, ok: false, error: `unparsable bridge output: ${line}` };
    }
  });
}

// ---- WCH-Link firmware version check (0.2.8, READ-ONLY) --------------------
//
// An out-of-date WCH-Link firmware misbehaves during flashing (MRS's own
// download path runs a version check before every download and refuses into
// a modal upgrade flow — decompiled from mrs-vscode's doUpdate). MRVC does
// NOT touch the link firmware: it only detects the version mismatch and
// directs the user to WCH-LinkUtility. Everything here is read-only —
// OpenDevice / CompareVersion / GetDeviceVersion / CloseDevice — and any
// failure degrades to state 'error' (the flash path treats that as silent).

export interface WlinkFirmwareCheck {
  state: 'no-link' | 'up-to-date' | 'upgrade-needed' | 'error';
  /** raw linkID byte from CompareVersion's out param (0/1=WCH-Link, 2/18=LinkE, 4=DAPLink, 5/133=LinkW) */
  linkId?: number;
  /** the connected link model, e.g. "WCH-Link", "WCH-LinkE" */
  linkName?: string;
  /** current link firmware version number (10..99 meaningful, MRS parity) */
  currentVersion?: number;
  /** expected version from the installation's wchlink.wcfg */
  expectedVersion?: number;
  error?: string;
}

/**
 * The installation's wchlink.wcfg (the DLL parses it itself — MRS only
 * hands the path over FFI): resolves `components/WCH/Firmware_Link/default/wchlink.wcfg`
 * on MRS 3.2.0+ and `components/WCH/Others/Firmware_Link/default/wchlink.wcfg`
 * on MRS <= 3.1.0. Ships with MRS3; an MRS2-era install may lack it, in which
 * case firmware comparison reports `missing-wcfg` while Windows CH375 slot
 * verification and power operations can still proceed via CommunicationLib.
 */
export function wchlinkFirmwareCfgPath(install: MrsInstall): string {
  return path.join(resolveWchComponentDir(install, 'Firmware_Link'), 'wchlink.wcfg');
}

/** linkID → model/chip (decompiled from mrs-vscode's getByLinkID) */
export function linkInfoFor(linkId: number): { name: string; chipType: string } {
  switch (linkId) {
    case 2:
    case 18:
      return { name: 'WCH-LinkE', chipType: 'CH32V305' };
    case 4:
      return { name: 'WCH-DAPLink', chipType: 'CH32V203' };
    case 5:
    case 133:
      return { name: 'WCH-LinkW', chipType: 'CH32V208' };
    default:
      return { name: 'WCH-Link', chipType: 'CH549' };
  }
}

/**
 * Does this link support power-OUTPUT control (the pow3v3/pow5v rail
 * switching the power-off reset needs)? Per WCH's own manuals only
 * WCH-LinkE / WCH-DAPLink / WCH-LinkW have it — the plain WCH-Link does not
 * (its 3.3 V target feed is not switchable, and there is no 5 V rail at
 * all). Unknown ids answer undefined: never guessed into either direction.
 */
export function linkSupportsPowerOutput(linkId: number | undefined): boolean | undefined {
  if (linkId === undefined) return undefined;
  if (linkId === 2 || linkId === 18 || linkId === 4 || linkId === 5 || linkId === 133) return true;
  if (linkId === 0 || linkId === 1) return false;
  return undefined;
}

/**
 * Expected link firmware version from the wcfg text (decompiled from
 * mrs-vscode's version lookup): key = chipType + "Ver", with the CH549
 * special cases "_RV" (linkId 0) / "_ARM" (linkId 1 + DAP variant) and the
 * "CH32V305Ver" → "CH32V307Ver" remap. Undefined when the key is absent.
 */
export function expectedFirmwareVersion(cfgText: string, linkId: number, isDap = false): number | undefined {
  let key = linkInfoFor(linkId).chipType + 'Ver';
  if (linkId === 0) key += '_RV';
  else if (linkId === 1) key += isDap ? '_ARM' : '_RV';
  if (key === 'CH32V305Ver') key = 'CH32V307Ver';
  for (const line of cfgText.split(/\r?\n/)) {
    const m = line.trim().match(new RegExp('^' + key + '=(\\d+)$'));
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** `v` + zero-padded two-digit version (mrs-vscode's w() formatting); a
 *  value outside the meaningful 10..99 band formats as `?` — never show a
 *  fabricated v00/v-1/v123 (round2 §6) */
export function formatLinkVersion(n: number | undefined): string {
  return n !== undefined && n >= 10 && n <= 99 ? 'v' + String(n).padStart(2, '0') : '?';
}



/**
 * Shared post-processing for a bridge result (round3 §2): remaps the
 * Windows script's `version` field to `currentVersion` and rejects device
 * versions outside the meaningful 10..99 band (mrs-vscode's -2 semantics —
 * a garbage FFI read must not surface as a fabricated v00/v123 upgrade
 * prompt). Exported for direct unit testing of BOTH platforms' behaviour
 * from one place.
 */
export function normalizeFirmwareCheck(parsed: Partial<WlinkFirmwareCheck> & { version?: number }): Partial<WlinkFirmwareCheck> {
  if (parsed.version !== undefined && parsed.currentVersion === undefined) {
    parsed.currentVersion = parsed.version;
    delete parsed.version;
  }
  const v = parsed.currentVersion;
  if (v !== undefined && (v < 10 || v > 99)) {
    return { ...parsed, state: 'error', error: `device version out of range: ${v}` };
  }
  return parsed;
}

/**
 * Read-only WCH-Link firmware version check (the detect-only half of MRS's
 * doUpdate). POSIX: in-process koffi, Buffer args for the int* out params
 * (the same marshalling mrs-vscode uses — a Buffer IS the pointer target).
 * Windows: the PowerShell bridge above. Never throws — every failure path
 * resolves to state 'error' so the flash flow can skip it silently.
 */
export async function checkWCHLinkFirmware(
  install: MrsInstall,
  koffiModule?: KoffiLike | null,
  platform: NodeJS.Platform = process.platform,
  linkIndex?: number,
  signal?: AbortSignal,
  wchLinkDll?: { dir: string; dllName: string }
): Promise<WlinkFirmwareCheck> {
  const wcfg = wchlinkFirmwareCfgPath(install);
  const finish = (c: Partial<WlinkFirmwareCheck>): WlinkFirmwareCheck => {
    if (c.linkId !== undefined) {
      const info = linkInfoFor(c.linkId);
      c.linkName = info.name;
      try {
        c.expectedVersion = expectedFirmwareVersion(fs.readFileSync(wcfg, 'utf-8'), c.linkId);
      } catch {
        // unreadable wcfg — the expected version stays undefined
      }
    }
    return { state: 'error', ...c } as WlinkFirmwareCheck;
  };
  if (platform !== 'win32' && linkIndex !== undefined && linkIndex > 0) {
    return {
      state: 'error',
      error: 'WCH CommunicationLib on Linux/macOS (libmcuupdate) does not support selecting WCH-Link index > 0',
    };
  }
  if (!fs.existsSync(wcfg)) {
    return { state: 'error', error: 'wchlink.wcfg not found under the MounRiver installation' };
  }

  const runPosix = async (): Promise<WlinkFirmwareCheck> => {
    const commLib = resolveCommLib(install, platform);
    if (!commLib) {
      return { state: 'error', error: `WCH CommunicationLib (${mcuLibFileName(platform)}) not found under the MounRiver installation` };
    }
    let koffi: KoffiLike;
    if (koffiModule !== undefined) {
      if (!koffiModule) return { state: 'error', error: 'the koffi dependency is missing from this MRVC installation' };
      koffi = koffiModule;
    } else {
      try {
        koffi = require('koffi') as KoffiLike;
      } catch {
        try {
          koffi = require('../vendor-ffi/node_modules/koffi') as KoffiLike;
        } catch {
          return { state: 'error', error: 'the koffi dependency is missing from this MRVC installation' };
        }
      }
    }
    try {
      const lib = loadMcuLib(koffi, commLib.mcuDll);
      const OpenDevice = lib.func('McuCompiler_OpenDevice', 'int', []);
      const CloseDevice = lib.func('McuCompiler_CloseDevice', 'int', []);
      const GetDeviceVersion = lib.func('McuCompiler_GetDeviceVersion', 'int', ['int *', 'int *']);
      const CompareVersion = lib.func('McuCompiler_CompareVersion', 'int', ['string', 'int *', 'int *']);
      const open = OpenDevice();
      if (open !== 0) return finish({ state: 'no-link', linkId: undefined });
      try {
        const out1 = Buffer.alloc(4);
        const out2 = Buffer.alloc(4);
        const c = CompareVersion(wcfg, out1, out2);
        const linkId = out1.readInt32LE(0) & 255;
        if (c === 0) return finish({ state: 'up-to-date', linkId });
        if (c === 1) {
          const v = GetDeviceVersion(Buffer.alloc(4), Buffer.alloc(4));
          // the 10..99 band check lives in normalizeFirmwareCheck — shared
          // with the Windows JSON path (round3 §2)
          return finish(normalizeFirmwareCheck({ state: 'upgrade-needed', linkId, currentVersion: v }));
        }
        return finish({ state: 'error', linkId, error: `CompareVersion code ${c}` });
      } finally {
        try {
          CloseDevice();
        } catch {
          // close is best-effort — the check result stands
        }
      }
    } catch (e) {
      return { state: 'error', error: e instanceof Error ? e.message : String(e) };
    }
  };

  if (platform !== 'win32') return runPosix();

  const commLib = resolveCommLib(install, 'win32');
  if (!commLib || !fs.existsSync(commLib.mcuDll)) {
    return { state: 'error', error: 'WCH CommunicationLib (McuCompilerDll.dll) not found under the MounRiver installation' };
  }
  const psExe = bridgePowerShell(commLib.mcuDll);
  if (!fs.existsSync(psExe)) {
    return { state: 'error', error: 'Windows PowerShell not found on this system (' + psExe + ')' };
  }
  // script generation + temp write are guarded: the argument assertions can
  // throw synchronously and every caller expects a structured {state:'error'}
  // result, never an exception (code-review H1 follow-up)
  let script: string;
  let ps1: string;
  let psDir: string | undefined;
  try {
    // R22-nit-9: pass resolved WCHLinkDll so 32-bit/MRS2 layouts where
    // WCHLinkDll lives outside CommunicationLib still get CH375SetTimeoutEx.
    const resolvedWchDll = wchLinkDll ?? resolveWchLinkDll(install) ?? undefined;
    script = buildPsFirmwareCheckScript(commLib, wcfg, linkIndex, resolvedWchDll);
    psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-'));
    ps1 = path.join(psDir, 'fwcheck.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    if (psDir) {
      try {
        fs.rmSync(psDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return { state: 'error', error: e instanceof Error ? e.message : String(e) };
  }
  const res = await execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    { timeout: 15000, signal }
  );
  try {
    fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
  } catch {
    // temp cleanup best-effort
  }
  if (res.cancelled) return { state: 'error', error: 'operation cancelled' };
  const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
  if (!line) {
    return { state: 'error', error: res.error ?? 'no result from the PowerShell bridge' };
  }
  try {
    const parsed = JSON.parse(line) as Partial<WlinkFirmwareCheck> & { op?: string; version?: number };
    delete parsed.op;
    // normalizeFirmwareCheck remaps `version` → currentVersion and
    // enforces the 10..99 band for BOTH platforms (round3 §2)
    return finish(normalizeFirmwareCheck(parsed));
  } catch {
    return { state: 'error', error: `unparsable bridge output: ${line}` };
  }
}

export interface WlinkPreflightResult {
  firmware: WlinkFirmwareCheck;
  mcuId?: number;
  initState: WlinkInitState;
  /** Live Windows CH375 slot index verified/re-targeted by `CH375GetDeviceName` (when `expectedDeviceName` was supplied). */
  matchedIndex?: number;
  /** Live Windows CH375 slot verification outcome (`matched` / `missing` / `lookup-error`). */
  slotStatus?: 'matched' | 'missing' | 'lookup-error';
  /** True when the preflight bridge opened the USB WCH-Link device (used to gate the post-preflight settle delay). */
  touchedBus?: boolean;
  /** True when preflight was aborted via `AbortSignal`. */
  cancelled?: boolean;
  /** True when the preflight bridge could not run on this installation (missing
   *  `wchlink.wcfg`, `McuCompilerDll.dll`, or Windows PowerShell) — distinct from
   *  a live slot mismatch / lookup error / bridge timeout (R18-P3-8). */
  preflightUnavailable?: boolean;
}

/**
 * Pure Windows CH375 preflight slot verification gate (R17-P3-1 / R18-P3-8 /
 * R3-P3-3 — shared by VS Code `flash.ts` and MCP `tools.ts`): whenever an
 * operation targeted a specific Windows device path (`expectedDeviceName`),
 * preflight MUST positively confirm `slotStatus === 'matched'` with a valid slot
 * index (`matchedIndex >= 0`). Any `missing`, `lookup-error`, bridge timeout, or
 * parse failure fails closed instead of falling through to OpenOCD slot 0.
 *
 * Exception (R18-P3-8): when the installation itself lacks preflight prerequisites
 * (`preflightUnavailable: true`, e.g. missing `wchlink.wcfg` or `McuCompilerDll.dll`)
 * AND the operation is on the legacy OpenOCD index-0 path (`!useNativeDll`), pass
 * through silently so older/partial installs keep zero-regression OpenOCD flashing.
 */
export function evaluatePreflightSlotGuard(input: {
  platform: NodeJS.Platform;
  expectedDeviceName?: string;
  slotStatus?: 'matched' | 'missing' | 'lookup-error';
  matchedIndex?: number;
  firmwareError?: string;
  preflightUnavailable?: boolean;
  initState?: WlinkInitState;
  useNativeDll?: boolean;
  operation?: 'download' | 'power reset' | 'power rail switch' | 'firmware check';
}):
  | { ok: true; matchedIndex?: number }
  | { ok: false; reason: string; kind: 'missing' | 'lookup-error' | 'verify-failed' } {
  if (input.platform !== 'win32' || !input.expectedDeviceName) {
    return { ok: true, matchedIndex: input.matchedIndex };
  }
  if (
    input.slotStatus === 'matched' &&
    typeof input.matchedIndex === 'number' &&
    Number.isInteger(input.matchedIndex) &&
    input.matchedIndex >= 0
  ) {
    return { ok: true, matchedIndex: input.matchedIndex };
  }
  if (input.slotStatus === 'missing') {
    return {
      ok: false,
      kind: 'missing',
      reason: input.firmwareError ?? 'target WCH-Link no longer present at expected device path (hotplug mismatch)',
    };
  }
  if (input.slotStatus === 'lookup-error') {
    return {
      ok: false,
      kind: 'lookup-error',
      reason: input.firmwareError ?? 'could not verify target WCH-Link device path in CH375 slots (lookup error)',
    };
  }
  if (input.preflightUnavailable && !input.useNativeDll) {
    return { ok: true, matchedIndex: undefined };
  }
  // R22-P3-9: native power scripts (`runWlinkPower`) do not read `wchlink.wcfg`
  // and embed their own `CH375GetDeviceName` slot verification. When `wchlink.wcfg`
  // is absent (and slot verification could not run in preflight), let native
  // power reset / rail switch proceed rather than fail-closing on missing wcfg.
  if (
    input.preflightUnavailable &&
    input.useNativeDll &&
    input.initState === 'missing-wcfg' &&
    (input.operation === 'power reset' || input.operation === 'power rail switch')
  ) {
    return { ok: true, matchedIndex: undefined };
  }
  const op = input.operation ?? 'download';
  return {
    ok: false,
    kind: 'verify-failed',
    reason: input.firmwareError
      ? `could not verify target WCH-Link device path before ${op} (${input.firmwareError})`
      : `could not verify target WCH-Link device path before ${op} (preflight slot check unavailable)`,
  };
}

/**
 * Combined pre-download preflight (0.4.2): performs firmware version check AND
 * optional target MCU family ID query in ONE bridge/DLL session (instead of
 * two separate PowerShell + USB OpenDevice/CloseDevice round-trips). Never
 * throws; every failure degrades to `{ firmware: { state: 'error' }, initState: 'failed' }`.
 */
export async function runWlinkPreflight(
  install: MrsInstall,
  opts: WlinkPreflightOptions & { koffiModule?: KoffiLike | null; platform?: NodeJS.Platform } = {}
): Promise<WlinkPreflightResult> {
  const platform = opts.platform ?? process.platform;
  const wcfg = wchlinkFirmwareCfgPath(install);
  // Project strictly to WlinkFirmwareCheck fields so bridge-only keys like
  // op/init/mcuId/matchedIndex/slotStatus/touchedBus never leak into firmware (R16-nit-5).
  const finishFw = (c: Partial<WlinkFirmwareCheck>): WlinkFirmwareCheck => {
    const out: WlinkFirmwareCheck = { state: c.state ?? 'error' };
    if (c.linkId !== undefined) {
      out.linkId = c.linkId;
      out.linkName = linkInfoFor(c.linkId).name;
      try {
        const exp = expectedFirmwareVersion(fs.readFileSync(wcfg, 'utf-8'), c.linkId);
        if (exp !== undefined) out.expectedVersion = exp;
      } catch {
        // unreadable wcfg — expected version stays undefined
      }
    } else if (c.linkName !== undefined) {
      out.linkName = c.linkName;
    }
    if (c.currentVersion !== undefined) out.currentVersion = c.currentVersion;
    if (c.expectedVersion !== undefined && out.expectedVersion === undefined) out.expectedVersion = c.expectedVersion;
    if (c.error !== undefined) out.error = c.error;
    return out;
  };
  if (platform !== 'win32' && opts.linkIndex !== undefined && opts.linkIndex > 0) {
    return {
      firmware: {
        state: 'error',
        error: 'WCH CommunicationLib on Linux/macOS (libmcuupdate) does not support selecting WCH-Link index > 0',
      },
      initState: 'failed',
    };
  }
  const wcfgExists = fs.existsSync(wcfg);
  if (!wcfgExists && (platform !== 'win32' || !opts.expectedDeviceName)) {
    return {
      firmware: { state: 'error', error: 'wchlink.wcfg not found under the MounRiver installation' },
      initState: 'missing-wcfg',
      preflightUnavailable: true,
    };
  }

  if (platform !== 'win32') {
    const commLib = resolveCommLib(install, platform);
    if (!commLib) {
      return {
        firmware: { state: 'error', error: `WCH CommunicationLib (${mcuLibFileName(platform)}) not found under the MounRiver installation` },
        initState: 'failed',
      };
    }
    let koffi: KoffiLike;
    if (opts.koffiModule !== undefined) {
      if (!opts.koffiModule) return { firmware: { state: 'error', error: 'the koffi dependency is missing from this MRVC installation' }, initState: 'failed' };
      koffi = opts.koffiModule;
    } else {
      try {
        koffi = require('koffi') as KoffiLike;
      } catch {
        try {
          koffi = require('../vendor-ffi/node_modules/koffi') as KoffiLike;
        } catch {
          return { firmware: { state: 'error', error: 'the koffi dependency is missing from this MRVC installation' }, initState: 'failed' };
        }
      }
    }
    let opened = false;
    try {
      const lib = loadMcuLib(koffi, commLib.mcuDll);
      const OpenDevice = lib.func('McuCompiler_OpenDevice', 'int', []);
      const CloseDevice = lib.func('McuCompiler_CloseDevice', 'int', []);
      const GetDeviceVersion = lib.func('McuCompiler_GetDeviceVersion', 'int', ['int *', 'int *']);
      const CompareVersion = lib.func('McuCompiler_CompareVersion', 'int', ['string', 'int *', 'int *']);
      const open = OpenDevice();
      if (open !== 0) return { firmware: finishFw({ state: 'no-link', linkId: undefined }), initState: 'failed' };
      opened = true;
      let fw: WlinkFirmwareCheck;
      let initState: WlinkInitState = 'failed';
      try {
        const out1 = Buffer.alloc(4);
        const out2 = Buffer.alloc(4);
        const c = CompareVersion(wcfg, out1, out2);
        const linkId = out1.readInt32LE(0) & 255;
        if (c === 0) {
          fw = finishFw({ state: 'up-to-date', linkId });
          initState = 'ok';
        } else if (c === 1) {
          const v = GetDeviceVersion(Buffer.alloc(4), Buffer.alloc(4));
          fw = finishFw(normalizeFirmwareCheck({ state: 'upgrade-needed', linkId, currentVersion: v }));
          initState = 'upgrade-needed';
        } else {
          fw = finishFw({ state: 'error', linkId, error: `CompareVersion code ${c}` });
        }
      } finally {
        try {
          CloseDevice();
        } catch {
          // best-effort close
        }
      }
      let mcuId: number | undefined;
      if (opts.queryChipId && initState === 'ok') {
        try {
          const GetLinkedMCUID = lib.func('MRSFunc_GetLinkedMCUID', 'int', []);
          const idVal = GetLinkedMCUID();
          if (typeof idVal === 'number') mcuId = idVal;
        } catch {
          // best-effort chip query
        }
      }
      return { firmware: fw, mcuId, initState, touchedBus: true };
    } catch (e) {
      return {
        firmware: { state: 'error', error: e instanceof Error ? e.message : String(e) },
        initState: 'failed',
        ...(opened ? { touchedBus: true } : {}),
      };
    }
  }

  const commLib = resolveCommLib(install, 'win32');
  if (!commLib || !fs.existsSync(commLib.mcuDll)) {
    return {
      firmware: {
        state: 'error',
        error: wcfgExists
          ? 'WCH CommunicationLib (McuCompilerDll.dll) not found under the MounRiver installation'
          : 'wchlink.wcfg not found under the MounRiver installation',
      },
      initState: wcfgExists ? 'failed' : 'missing-wcfg',
      preflightUnavailable: true,
    };
  }
  const psExe = bridgePowerShell(commLib.mcuDll);
  if (!fs.existsSync(psExe)) {
    return {
      firmware: {
        state: 'error',
        error: wcfgExists
          ? 'Windows PowerShell not found on this system (' + psExe + ')'
          : 'wchlink.wcfg not found under the MounRiver installation',
      },
      initState: wcfgExists ? 'failed' : 'missing-wcfg',
      preflightUnavailable: true,
    };
  }
  let script: string;
  let psDir: string | undefined;
  let ps1: string;
  try {
    script = buildPsPreflightScript(commLib, wcfgExists ? wcfg : undefined, opts);
    psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-pre-'));
    ps1 = path.join(psDir, 'preflight.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    if (psDir) {
      try {
        fs.rmSync(psDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return {
      firmware: { state: 'error', error: e instanceof Error ? e.message : String(e) },
      initState: wcfgExists ? 'failed' : 'missing-wcfg',
      preflightUnavailable: true,
    };
  }
  const res = await execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    { timeout: 15000, signal: opts.signal }
  );
  try {
    fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  if (res.cancelled) {
    return { firmware: { state: 'error', error: 'operation cancelled' }, initState: 'failed', cancelled: true };
  }
  // R18-nit-14: rely on structured `res.timedOut` (with error-text fallback for
  // custom mocks) across BOTH missing-line and truncated-JSON catch paths.
  const timedOut = Boolean(res.timedOut || (res.error && /timed out/i.test(res.error)));
  const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
  if (!line) {
    return {
      firmware: { state: 'error', error: res.error ?? 'no result from the PowerShell bridge' },
      initState: 'failed',
      ...(timedOut ? { touchedBus: true } : {}),
    };
  }
  try {
    const parsed = JSON.parse(line) as Partial<WlinkFirmwareCheck> & {
      op?: string;
      version?: number;
      init?: WlinkInitState;
      mcuId?: number;
      matchedIndex?: number;
      slotStatus?: 'matched' | 'missing' | 'lookup-error';
      touchedBus?: boolean;
    };
    const initState: WlinkInitState =
      parsed.init === 'ok' || parsed.init === 'upgrade-needed' || parsed.init === 'missing-wcfg' ? parsed.init : 'failed';
    const mcuId = typeof parsed.mcuId === 'number' ? parsed.mcuId : undefined;
    const matchedIndex =
      typeof parsed.matchedIndex === 'number' && Number.isInteger(parsed.matchedIndex) && parsed.matchedIndex >= 0
        ? parsed.matchedIndex
        : undefined;
    const slotStatus =
      parsed.slotStatus === 'matched' || parsed.slotStatus === 'missing' || parsed.slotStatus === 'lookup-error'
        ? parsed.slotStatus
        : undefined;
    const touchedBus = typeof parsed.touchedBus === 'boolean' ? parsed.touchedBus : undefined;
    return {
      firmware: finishFw(normalizeFirmwareCheck(parsed)),
      mcuId,
      initState,
      ...(matchedIndex !== undefined ? { matchedIndex } : {}),
      ...(slotStatus !== undefined ? { slotStatus } : {}),
      ...(touchedBus !== undefined ? { touchedBus } : {}),
      ...(!wcfgExists ? { preflightUnavailable: true } : {}),
    };
  } catch {
    return {
      firmware: { state: 'error', error: `unparsable preflight output: ${line}` },
      initState: 'failed',
      ...(timedOut ? { touchedBus: true } : {}),
    };
  }
}

/** human-readable result for the Operation Record pane */
export function describeResult(op: WlinkOp, r: WlinkResult): string {
  if (r.error) return `${op}: ERROR — ${r.error}`;
  const v = r.result ?? -1;
  switch (op) {
    case 'queryMcuId':
      // the id is an SDK SERIES id (CH32V307 -> 6) — the caller resolves the
      // display name (CH32V30x) from the chip database, not here
      return v > 0 && v < 10000
        ? `Linked MCU chip id: ${v}`
        : `Linked MCU query failed (code ${v}) — check the WCH-Link connection`;
    case 'queryRpt':
      return v === 3 ? 'Code-Protect is Enable' : v === 4 ? 'Code-Protect is Disable' : `Query failed (code ${v})`;
    case 'enableRpt':
      return r.ok ? 'Read protection ENABLED' : `Enable failed (query returned ${v})`;
    case 'disableRpt':
      return r.ok ? 'Read protection DISABLED' : `Disable failed (query returned ${v})`;
    case 'disableDbg':
      return v === 0 ? 'Debug interface disabled' : v === 3 ? 'Current MCU does not support this function' : `Operation failed (code ${v})`;
    case 'clearCodeFlash':
      return r.ok ? 'Code flash erased' : `Erase failed (code ${v})`;
    case 'getMemType':
      return v >= 10 && v < 100 ? `Memory assign: group ${Math.floor(v / 10)}, option ${v % 10}` : `Memory assign query failed (code ${v})`;
    case 'setMemType':
      return r.ok ? 'Memory assign applied' : `Memory assign failed (code ${v})`;
    case 'sdiPrint':
      return r.ok ? 'SDI printf enabled (target reset)' : `SDI printf reset failed (code ${v})`;
    default:
      return `${op}: ${v}`;
  }
}

// ---- Native McuCompilerDll flash & power operations (0.4.1 multi-WCH-Link) --
// WCH's Windows openocd.exe hardcodes CH375 index 0 in wlink_init's USB I/O
// (verified on MRS1 2025-07 and MRS3 2026-11: wlink_set_index >= 1 always fails
// with error code -4), whereas McuCompilerDll.dll honors McuCompiler_SetLinkIndex
// across all 177 link-index references. Windows operations targeting linkIndex >= 1
// route through these native DLL entry points (the same APIs MRS itself uses).

export interface WlinkFlashResult {
  ok: boolean;
  code?: number;
  cancelled?: boolean;
  /** the PowerShell bridge itself hit its hard timeout (no DLL result at all) */
  timedOut?: boolean;
  error?: string;
}

/** Hard cap of one native flash bridge call (300 s, aligned with the MCP
 *  OpenOCD flash timeout; a stuck session can also be cancelled anytime via
 *  the extension progress cancel button or MCP `notifications/cancelled`). */
export const NATIVE_FLASH_TIMEOUT_MS = 300000;

/** Human-readable description for MRSFunc_FlashOperationExB / McuCompilerDll return codes. */
export function describeMrsFuncError(code: number): string {
  switch (code) {
    case 0:
      return 'OK';
    case 1:
      return 'operation failed';
    case 2:
      return 'WCH-Link not found / open device failed';
    case 100:
      return 'failed to open WCH-Link or probe does not support this operation (code 100)';
    case 101:
      return 'failed to query WCH-Link firmware version (code 101)';
    case 102:
      return 'current WCH-Link model does not support this chip — use WCH-LinkE (code 102)';
    case 103:
      return 'failed to configure two-line debug clock speed (code 103)';
    case 104:
      return 'failed to configure target MCU — check target chip model and SWD/SDI connection (code 104)';
    case 105:
      return 'failed to query Code-Protect status (code 105)';
    case 106:
      return 'failed to disable Code-Protect (code 106)';
    case 107:
      return 'failed to enable Code-Protect (code 107)';
    case 108:
      return 'failed to reset target MCU (code 108)';
    case 109:
      return 'failed to erase flash (code 109)';
    case 110:
      return 'failed to program or verify flash (code 110)';
    case 111:
      return 'failed to erase all code flash (code 111)';
    case 112:
      return 'failed to read ROM/RAM allocation (code 112)';
    case 113:
      return 'failed to set ROM/RAM allocation (code 113)';
    case 114:
      return 'failed to disable two-line debug interface (code 114)';
    case 115:
      return 'current chip does not support erasing all code flash (code 115)';
    case 116:
      return 'failed to switch 3.3V/5V target power output (code 116)';
    case 117:
      return 'failed to operate RST pin output (code 117)';
    case 118:
      return 'failed to enable SDI printf function (code 118)';
    case 120:
      return 'target Code-Protect is enabled — disable Code-Protect first (code 120)';
    case 121:
      return 'failed to convert Intel HEX image to BIN (code 121)';
    case 122:
      return 'invalid firmware file (native DLL supports .hex and .bin only, code 122)';
    case 123:
      return 'current chip does not support 2-wire serial debug mode (code 123)';
    case 124:
      return 'failed to switch debug interface mode (code 124)';
    case 10001:
      return 'target MCU not connected or debug interface disabled';
    case 10002:
      return 'communication timeout with target MCU (code 10002)';
    case 10006:
      return 'chip type mismatch between project target and connected MCU';
    case 10007:
      return 'programming address exceeds target chip flash range (code 10007)';
    case 10009:
      return 'invalid programming address (code 10009)';
    default:
      return `MRSFunc error code ${code}`;
  }
}

/** Run native McuCompilerDll flash on Windows (used for multi-WCH-Link index >= 1). */
export function runWlinkFlash(install: MrsInstall, opts: WlinkFlashOptions): Promise<WlinkFlashResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'runWlinkFlash is only supported on Windows (Linux/macOS use OpenOCD adapter serial)' });
  }
  if (opts.signal?.aborted) {
    return Promise.resolve({ ok: false, cancelled: true, error: 'operation cancelled' });
  }
  const commLib = resolveCommLib(install, 'win32');
  if (!commLib || !fs.existsSync(commLib.mcuDll)) {
    return Promise.resolve({ ok: false, error: 'WCH CommunicationLib (McuCompilerDll.dll) not found under the MounRiver installation' });
  }
  const psExe = bridgePowerShell(commLib.mcuDll);
  if (!fs.existsSync(psExe)) {
    return Promise.resolve({ ok: false, error: 'Windows PowerShell not found (' + psExe + ')' });
  }
  let script: string;
  let ps1: string;
  let psDir: string | undefined;
  try {
    script = buildPsFlashScript(commLib, opts);
    psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-flash-'));
    ps1 = path.join(psDir, 'flash.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    if (psDir) {
      try {
        fs.rmSync(psDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return Promise.resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
  return execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    {
      timeout: NATIVE_FLASH_TIMEOUT_MS,
      signal: opts.signal,
      onStdoutLine: opts.onOutput
        ? (line) => {
            if (!line.startsWith('{')) opts.onOutput?.(line);
          }
        : undefined,
    }
  ).then((res) => {
    try {
      fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    if (res.cancelled) return { ok: false, cancelled: true, error: 'operation cancelled' };
    if (res.timedOut) {
      return { ok: false, timedOut: true, error: `native flash bridge timed out after ${NATIVE_FLASH_TIMEOUT_MS} ms` };
    }
    const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
    if (!line) {
      return { ok: false, error: res.error ?? 'no result from WCH-Link flash bridge' };
    }
    try {
      const parsed = JSON.parse(line) as { ok?: boolean; code?: number; error?: string; slotStatus?: string };
      if (isSlotStatusBlocked(parsed)) {
        return {
          ok: false,
          error: parsed.error ?? `WCH-Link slot verification ${parsed.slotStatus}`,
        };
      }
      if (parsed.ok === true) {
        return { ok: true, code: 0 };
      }
      const code = typeof parsed.code === 'number' ? parsed.code : undefined;
      return {
        ok: false,
        code,
        error: parsed.error ?? (code !== undefined ? describeMrsFuncError(code) : 'flash operation failed'),
      };
    } catch {
      return { ok: false, error: `unparsable flash bridge output: ${line}` };
    }
  });
}

/** Fail-closed result guard: a bridge result whose CH375 slot verification did
 *  not confirm the expected probe can never count as success, even if a script
 *  or bridge reported ok:true alongside slotStatus missing/lookup-error. */
export function isSlotStatusBlocked(parsed: { slotStatus?: unknown } | null | undefined): boolean {
  return Boolean(parsed && (parsed.slotStatus === 'missing' || parsed.slotStatus === 'lookup-error'));
}

export interface WlinkPowerResult {
  ok: boolean;
  code?: number;
  cancelled?: boolean;
  /** the PowerShell bridge itself hit its hard timeout (no DLL result at all) */
  timedOut?: boolean;
  error?: string;
}

/** Run native McuCompilerDll 3.3V/5V rail switch on Windows (used for multi-WCH-Link index >= 1). */
export function runWlinkPower(install: MrsInstall, opts: WlinkPowerOptions): Promise<WlinkPowerResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'runWlinkPower is only supported on Windows (Linux/macOS use OpenOCD adapter serial)' });
  }
  if (opts.signal?.aborted) {
    return Promise.resolve({ ok: false, cancelled: true, error: 'operation cancelled' });
  }
  const commLib = resolveCommLib(install, 'win32');
  if (!commLib || !fs.existsSync(commLib.mcuDll)) {
    return Promise.resolve({ ok: false, error: 'WCH CommunicationLib (McuCompilerDll.dll) not found under the MounRiver installation' });
  }
  const psExe = bridgePowerShell(commLib.mcuDll);
  if (!fs.existsSync(psExe)) {
    return Promise.resolve({ ok: false, error: 'Windows PowerShell not found (' + psExe + ')' });
  }
  let script: string;
  let ps1: string;
  let psDir: string | undefined;
  try {
    script = buildPsPowerScript(commLib, opts);
    psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-pwr-'));
    ps1 = path.join(psDir, 'power.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    if (psDir) {
      try {
        fs.rmSync(psDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return Promise.resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
  return execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    {
      timeout: 15000,
      signal: opts.signal,
      onStdoutLine: opts.onOutput
        ? (line) => {
            if (!line.startsWith('{')) opts.onOutput?.(line);
          }
        : undefined,
    }
  ).then((res) => {
    try {
      fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    if (res.cancelled) return { ok: false, cancelled: true, error: 'operation cancelled' };
    if (res.timedOut) return { ok: false, timedOut: true, error: 'native power bridge timed out after 15000 ms' };
    const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
    if (!line) {
      return { ok: false, error: res.error ?? 'no result from WCH-Link power bridge' };
    }
    try {
      const parsed = JSON.parse(line) as { ok?: boolean; code?: number; error?: string; slotStatus?: string };
      if (isSlotStatusBlocked(parsed)) {
        return {
          ok: false,
          error: parsed.error ?? `WCH-Link slot verification ${parsed.slotStatus}`,
        };
      }
      if (parsed.ok === true) {
        return { ok: true, code: 0 };
      }
      const code = typeof parsed.code === 'number' ? parsed.code : undefined;
      return {
        ok: false,
        code,
        error: parsed.error ?? (code !== undefined ? `power rail command returned code ${code}` : 'power rail command failed'),
      };
    } catch {
      return { ok: false, error: `unparsable power bridge output: ${line}` };
    }
  });
}

// ---- Native DAP (1a86:8012) -> RV (1a86:8010) mode switch (0.4.1) ----------
// WCH-LinkUtility cannot open CMSIS-DAP (1a86:8012) probes; MRS itself
// switches them via CommunicationLib (`McuCompiler_OpenDevice_DAP` ->
// `McuCompiler_GetDeviceVersion_DAP` -> `McuCompiler_SetDeviceToRV_DAP` ->
// `McuCompiler_CloseDevice_DAP`). Legacy CH549 probes (`linkId === 0 || 1`)
// require a full IAP firmware reflash instead of a command switch — MRVC never
// flashes link firmware and reports `unsupportedCh549: true` cleanly.

export interface WlinkSwitchDapToRvResult {
  ok: boolean;
  /** true when the probe actually executed SetDeviceToRV_DAP and returned 0 */
  switched?: boolean;
  /** true when the probe is a legacy CH549 (linkId === 0 || 1) that cannot switch via command */
  unsupportedCh549?: boolean;
  linkId?: number;
  linkName?: string;
  code?: number;
  cancelled?: boolean;
  error?: string;
}



/** Switch a connected DAP-mode (1a86:8012) WCH-Link to RV mode (1a86:8010)
 *  using MRS's native CommunicationLib `McuCompiler_SetDeviceToRV_DAP` API.
 *  Never throws; legacy CH549 probes return `{ ok: false, unsupportedCh549: true }`. */
export async function switchWchLinkDapToRv(
  install: MrsInstall,
  opts?: {
    signal?: AbortSignal;
    koffiModule?: KoffiLike | null;
    platform?: NodeJS.Platform;
  }
): Promise<WlinkSwitchDapToRvResult> {
  const platform = opts?.platform ?? process.platform;
  if (opts?.signal?.aborted) {
    return { ok: false, cancelled: true, error: 'operation cancelled' };
  }
  const enrich = (r: WlinkSwitchDapToRvResult): WlinkSwitchDapToRvResult =>
    r.linkId !== undefined ? { ...r, linkName: linkInfoFor(r.linkId).name } : r;

  if (platform !== 'win32') {
    const commLib = resolveCommLib(install, platform);
    if (!commLib) {
      return {
        ok: false,
        error: `WCH CommunicationLib (${mcuLibFileName(platform)}) not found under the MounRiver installation`,
      };
    }
    let koffi: KoffiLike;
    if (opts?.koffiModule !== undefined) {
      if (!opts.koffiModule) return { ok: false, error: 'the koffi dependency is missing from this MRVC installation' };
      koffi = opts.koffiModule;
    } else {
      try {
        koffi = require('koffi') as KoffiLike;
      } catch {
        try {
          koffi = require('../vendor-ffi/node_modules/koffi') as KoffiLike;
        } catch {
          return { ok: false, error: 'the koffi dependency is missing from this MRVC installation' };
        }
      }
    }
    try {
      const lib = loadMcuLib(koffi, commLib.mcuDll);
      const OpenDeviceDap = lib.func('McuCompiler_OpenDevice_DAP', 'int', []);
      const CloseDeviceDap = lib.func('McuCompiler_CloseDevice_DAP', 'int', []);
      const GetDeviceVersionDap = lib.func('McuCompiler_GetDeviceVersion_DAP', 'int', ['int *', 'int *']);
      const SetDeviceToRvDap = lib.func('McuCompiler_SetDeviceToRV_DAP', 'int', []);
      let CloseDevice: (() => number) | undefined;
      try {
        CloseDevice = lib.func('McuCompiler_CloseDevice', 'int', []);
      } catch {
        // optional
      }
      const open = OpenDeviceDap();
      if (open !== 0) {
        return { ok: false, code: open, error: `McuCompiler_OpenDevice_DAP failed: ${open}` };
      }
      let switched = false;
      try {
        const out1 = Buffer.alloc(4);
        const out2 = Buffer.alloc(4);
        const ver = GetDeviceVersionDap(out1, out2);
        if (ver <= 10) {
          return { ok: false, code: ver, error: `McuCompiler_GetDeviceVersion_DAP failed: ${ver}` };
        }
        const linkId = out1.readInt32LE(0) & 255;
        const mode = out2.readInt32LE(0) & 255;
        if (linkId === 0 || linkId === 1) {
          return enrich({
            ok: false,
            unsupportedCh549: true,
            linkId,
            error: 'legacy CH549 WCH-Link requires firmware reflash in MounRiver Studio to switch modes',
          });
        }
        if (mode === 0) {
          return enrich({ ok: true, switched: false, linkId });
        }
        const rc = SetDeviceToRvDap();
        switched = rc === 0;
        return enrich({
          ok: rc === 0,
          switched,
          linkId,
          code: rc,
          ...(rc !== 0 ? { error: `McuCompiler_SetDeviceToRV_DAP failed: ${rc}` } : {}),
        });
      } finally {
        try {
          CloseDeviceDap();
        } catch {
          // best-effort close
        }
        if (switched && CloseDevice) {
          try {
            CloseDevice();
          } catch {
            // best-effort close
          }
        }
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  const commLib = resolveCommLib(install, 'win32');
  if (!commLib || !fs.existsSync(commLib.mcuDll)) {
    return { ok: false, error: 'WCH CommunicationLib (McuCompilerDll.dll) not found under the MounRiver installation' };
  }
  const psExe = bridgePowerShell(commLib.mcuDll);
  if (!fs.existsSync(psExe)) {
    return { ok: false, error: 'Windows PowerShell not found (' + psExe + ')' };
  }
  let script: string;
  let ps1: string;
  let psDir: string | undefined;
  try {
    script = buildPsSwitchDapToRvScript(commLib);
    psDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-dap-'));
    ps1 = path.join(psDir, 'switch-rv.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
    if (psDir) {
      try {
        fs.rmSync(psDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const res = await execFileCancellable(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    { timeout: 15000, signal: opts?.signal }
  );
  try {
    fs.rmSync(path.dirname(ps1), { recursive: true, force: true });
  } catch {
    // temp cleanup best-effort
  }
  if (res.cancelled) return { ok: false, cancelled: true, error: 'operation cancelled' };
  const line = res.stdout.split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
  if (!line) {
    return { ok: false, error: res.error ?? 'no result from WCH-Link DAP switch bridge' };
  }
  try {
    const parsed = JSON.parse(line) as {
      ok?: boolean;
      switched?: boolean;
      unsupportedCh549?: boolean;
      linkId?: number;
      code?: number;
      error?: string;
    };
    return enrich({
      ok: parsed.ok === true,
      switched: parsed.switched === true,
      ...(parsed.unsupportedCh549 ? { unsupportedCh549: true } : {}),
      ...(typeof parsed.linkId === 'number' ? { linkId: parsed.linkId } : {}),
      ...(typeof parsed.code === 'number' ? { code: parsed.code } : {}),
      ...(parsed.error ? { error: parsed.error } : {}),
    });
  } catch {
    return { ok: false, error: `unparsable DAP switch bridge output: ${line}` };
  }
}
