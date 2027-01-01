/**
 * Windows PowerShell P/Invoke script generators for WCH-Link CommunicationLib
 * operations (pure Node — split from core/wlink.ts in 0.4.2).
 */
import {
  CommLib,
  assertPsInt,
  assertPsSafePath,
  assertPsUint32,
  buildPsCachedTypePrelude,
  buildPsSlotVerify,
  buildWchLinkDllTimeoutDecl,
  peMachine,
} from './wlinkBridge';

function commBitnessTag(commLib: CommLib): string {
  return peMachine(commLib.mcuDll) === 0x8664 ? 'x64' : 'x86';
}

export type WlinkOp =
  | 'queryMcuId'
  | 'queryRpt'
  | 'enableRpt'
  | 'disableRpt'
  | 'disableDbg'
  | 'clearCodeFlash'
  | 'getMemType'
  | 'setMemType'
  /** reset the target with SDI printf enabled — MRS's own post-flash step
   *  (MRSFunc_FlashOperationExB with flags RESET|SDIPrintf). Needed because
   *  the link only forwards printf data after this vendor sequence; plain
   *  SetSDIPrn or OpenOCD's sdi_printf leave the link in a state where the
   *  next reset does not reach the CDC port. */
  | 'sdiPrint';

export interface WlinkArgs {
  /** chip id from the series flash.json */
  chipId: number;
  /** CLK speed: 1=High 2=Middle 3=Low */
  clkSpeed: number;
  /** debug interface mode: 0=1-wire 1=2-wires */
  dbgMode: number;
  /** ClearCodeFlash sub-mode: 0=By Pin NRST 1=By Power */
  eraseMode?: number;
  /** SetMemType select value */
  memVal?: number;
  /** the install's wchlink.wcfg — required by the queryMcuId init sequence
   * (Windows transport; POSIX derives it from the install) */
  wcfgPath?: string;
  /** sdiPrint: .template Address as a number (unused by the flag set but
   *  required by the DLL signature) */
  flashAddress?: number;
  /** sdiPrint: resolved target file (unused by the flag set but required by
   *  the DLL signature) */
  flashPath?: string;
  /** Multi-WCH-Link enumeration index (0..15, 0.4.1). Omitted when multi-link
   *  mode is off so legacy single-link behavior and DLL calls stay unchanged. */
  linkIndex?: number;
  /** Optional Windows CH375 kernel device path (`\\?\usb#...`) captured at
   *  enumeration time for live `CH375GetDeviceName` slot verification and
   *  re-targeting before executing hardware operations (P2-1). */
  expectedDeviceName?: string;
  /** Optional resolved `WCHLinkDll(.64).dll` location so P/Invoke binds the
   *  full path even on legacy 32-bit MRS2 installs where WCHLinkDll.dll lives
   *  outside CommunicationLib. */
  wchLinkDll?: { dir: string; dllName: string };
  /** Optional AbortSignal to cancel the out-of-process Windows PowerShell bridge (0.4.1 P1-3). */
  signal?: AbortSignal;
}

export interface WlinkFlashOptions {
  chipId: number;
  clkSpeed: number;
  dbgMode: number;
  address: number;
  firmwarePath: string;
  erase: boolean;
  program: boolean;
  verify: boolean;
  reset: boolean;
  sdiPrint?: boolean;
  /** optional power-on rail before flashing (power-off-reset download) */
  powerOn?: '3v3' | '5v';
  /** optional `.template` Flash Type ("Internal" / "External"). Native
   *  `MRSFunc_FlashOperationExB` only supports Internal flash (0.4.1 P1-3). */
  flashType?: string;
  linkIndex: number;
  /** Optional Windows CH375 kernel device path (`\\?\usb#...`) captured at
   *  enumeration time. When set, the PowerShell bridge verifies the live CH375
   *  slot via `CH375GetDeviceName` right before `McuCompiler_SetLinkIndex` and
   *  re-locates the probe's current slot if a hotplug shifted indices. */
  expectedDeviceName?: string;
  /** Optional resolved WCHLinkDll location (from `resolveWchLinkDll`). The
   *  slot-verification DllImport loads the DLL by full path because older
   *  layouts keep `WCHLinkDll.dll` outside the CommunicationLib directory
   *  (e.g. `others\LinkDrv\WCHLink`) even though `McuCompilerDll.dll` lives
   *  in CommunicationLib. When omitted, the historical guess
   *  (`<commLib.dir>\WCHLinkDll(.64).dll` by McuCompilerDll bitness) is used. */
  wchLinkDll?: { dir: string; dllName: string };
  /** optional AbortSignal to cancel the bridge subprocess cleanly (0.4.1 P1-3) */
  signal?: AbortSignal;
  /** optional streaming log sink for terminal task display */
  onOutput?: (line: string) => void;
}

export interface WlinkPowerOptions {
  voltage: '3v3' | '5v';
  state: 'off' | 'on';
  linkIndex: number;
  /** Optional Windows CH375 kernel device path (`\\?\usb#...`) for in-process
   *  slot verification and hotplug re-targeting before `SetLinkIndex`. */
  expectedDeviceName?: string;
  /** Optional resolved WCHLinkDll location (from `resolveWchLinkDll`); see
   *  `WlinkFlashOptions.wchLinkDll`. */
  wchLinkDll?: { dir: string; dllName: string };
  /** optional AbortSignal to cancel the bridge subprocess cleanly (0.4.1 P1-3) */
  signal?: AbortSignal;
  /** optional streaming log sink for terminal task display */
  onOutput?: (line: string) => void;
}

export interface WlinkPreflightOptions {
  /** Multi-WCH-Link enumeration index (0..15). */
  linkIndex?: number;
  /** Whether to also query `MRSFunc_GetLinkedMCUID` right after `CloseDevice()`
   *  when `CompareVersion` reports up-to-date (`initState === 'ok'`). */
  queryChipId?: boolean;
  /** Optional Windows CH375 kernel device path (`\\?\usb#...`) for in-process
   *  slot verification and hotplug re-targeting before `SetLinkIndex`. */
  expectedDeviceName?: string;
  /** Optional resolved WCHLinkDll location (from `resolveWchLinkDll`). */
  wchLinkDll?: { dir: string; dllName: string };
  /** Optional AbortSignal to cancel the out-of-process Windows PowerShell bridge. */
  signal?: AbortSignal;
}

/** MRSFunc_FlashOperationExB flags bitmask (verified against MRS3 extension). */
export function flashOperationFlags(opts: Pick<WlinkFlashOptions, 'reset' | 'verify' | 'program' | 'erase' | 'sdiPrint'>): number {
  return (
    (opts.reset ? 1 : 0) |
    (opts.verify ? 2 : 0) |
    (opts.program ? 4 : 0) |
    (opts.erase ? 8 : 0) |
    (opts.sdiPrint ? 16 : 0)
  );
}

/**
 * The P/Invoke declaration block. The DLL exports ONLY the MRSFunc_* names
 * (verified from its export table), while the script bodies call the short
 * names — so each method is declared under the name the body uses and bound
 * to the real export through EntryPoint.
 */
function psDeclarationsBody(extraDecls = ''): string {
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  return (
    `using System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    extraDecls +
    decl('QueryRProtect', 'MRSFunc_QueryRProtect', 'int chipId, int clk') +
    decl('EnableRProtect', 'MRSFunc_EnableRProtect', 'int chipId, int clk') +
    decl('DisableRProtect', 'MRSFunc_DisableRProtect', 'int chipId, int clk') +
    decl('DisableDbgInterface', 'MRSFunc_DisableDbgInterface', 'int chipId, int clk') +
    decl('GetLinkedMCUID', 'MRSFunc_GetLinkedMCUID', '') +
    decl('GetMemType', 'MRSFunc_GetMemType', 'int chipId, int clk') +
    decl('SetMemType', 'MRSFunc_SetMemType', 'int chipId, int clk, int val') +
    decl('ClearCodeFlash', 'MRSFunc_ClearCodeFlash', 'int chipId, int clk, int mode') +
    decl('SetTargetChip', 'McuCompiler_SetTargetChip', 'int chipId, int dbgMode') +
    decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('CompareVersion', 'McuCompiler_CompareVersion', 'string path, ref int a, ref int b') +
    // sdiPrint only: MRSFunc_FlashOperationExB is the same entry MRS2's
    // DownloadOperation binds; flags = RESET(1) | SDIPrintf(16) performs the
    // one sequence the WCH link needs before it forwards SDI data.
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('FlashOperationExB', 'MRSFunc_FlashOperationExB', 'int chipId, int clk, int flags, uint address, string path') +
    `\n}\n`
  );
}

/** one operation per script; the JSON line on stdout is the result contract */
export function buildPsScript(commLib: CommLib, op: WlinkOp, args: WlinkArgs): string {
  const { chipId, clkSpeed, dbgMode } = args;
  assertPsInt(chipId, 'chipId');
  assertPsInt(clkSpeed, 'clkSpeed');
  assertPsInt(dbgMode, 'dbgMode');
  if (args.eraseMode !== undefined) assertPsInt(args.eraseMode, 'eraseMode');
  if (args.memVal !== undefined) assertPsInt(args.memVal, 'memVal');
  if (args.flashAddress !== undefined) assertPsInt(args.flashAddress, 'flashAddress');
  if (args.linkIndex !== undefined) {
    assertPsInt(args.linkIndex, 'linkIndex');
    if (args.linkIndex < 0 || args.linkIndex > 15) throw new Error(`linkIndex out of range (0..15): ${args.linkIndex}`);
  }
  assertPsSafePath(commLib.dir, 'communication library directory');
  if (args.wcfgPath !== undefined) assertPsSafePath(args.wcfgPath, 'firmware-config path');
  if (args.flashPath !== undefined) assertPsSafePath(args.flashPath, 'firmware path');
  const effIdx = args.linkIndex ?? (args.expectedDeviceName ? 0 : undefined);
  const verifySlot =
    effIdx !== undefined && args.expectedDeviceName
      ? buildPsSlotVerify(commLib, effIdx, args.expectedDeviceName, args.wchLinkDll)
      : {
          dllDecl: '',
          prelude: '',
          closeGuard: '',
          idxExpr: effIdx !== undefined ? String(effIdx) : '',
          idxTag: effIdx !== undefined ? String(effIdx) : '',
        };
  // P2-1 / P3-R1: bind `CH375SetTimeoutEx` whenever targeting an explicit/verified
  // slot. `CH375SetTimeoutEx` requires an open handle in WCHLinkDll's per-slot
  // table (`g_DeviceTable[iIndex]`) to issue the kernel DeviceIoControl that
  // persists the timeout on `WCHLinkW64.sys`:
  // - `sdiPrint` and `queryMcuId` (with `wcfgPath`) call it inside their own
  //   `OpenDevice()` block (`applyTimeoutInOpen`).
  // - The other 7 ops (plus `queryMcuId` without `wcfgPath`) do not hold an outer
  //   `OpenDevice()`, so on live `$idx >= 1` we briefly open/set/close + 50 ms
  //   settle before invoking the MRSFunc_* entry.
  const timeoutDecl = verifySlot.idxExpr ? buildWchLinkDllTimeoutDecl(commLib, args.wchLinkDll) : '';
  const hasOwnOpenDevice = op === 'sdiPrint' || (op === 'queryMcuId' && Boolean(args.wcfgPath));
  const applyTimeoutLine =
    verifySlot.idxExpr && !hasOwnOpenDevice
      ? `  if ([int]${verifySlot.idxExpr} -ge 1 -and [McuLink]::OpenDevice() -eq 0) {\n` +
        `    try { [void][McuLink]::CH375SetTimeoutEx([uint32]${verifySlot.idxExpr}, 2500, 5000, 2500, 2500); } catch { }\n` +
        `    finally { try { [void][McuLink]::CloseDevice(); } catch { } }\n` +
        `    Start-Sleep -Milliseconds 50;\n` +
        `  }\n`
      : '';
  const applyTimeoutInOpen = verifySlot.idxExpr
    ? `      try { [void][McuLink]::CH375SetTimeoutEx([uint32]${verifySlot.idxExpr}, 2500, 5000, 2500, 2500); } catch { }\n`
    : '';
  const initQueryMcuId =
    op === 'queryMcuId'
      ? `  $r.init = 'missing-wcfg';\n` +
        (args.wcfgPath
          ? `  try {\n` +
            `    $r.init = 'failed';\n` +
            `    if ([McuLink]::OpenDevice() -eq 0) {\n` +
            `      try {\n` +
            applyTimeoutInOpen +
            `        $ia = 0; $ib = 0;\n` +
            `        $rc = [McuLink]::CompareVersion('${String(args.wcfgPath).replace(/'/g, "''")}', [ref]$ia, [ref]$ib);\n` +
            `        if ($rc -eq 0) { $r.init = 'ok' } else { $r.init = 'upgrade-needed' }\n` +
            `      } finally { [void][McuLink]::CloseDevice(); }\n` +
            `    }\n` +
            `  } catch { }\n`
          : '')
      : '';
  const recordMatchedIdx =
    effIdx !== undefined && args.expectedDeviceName ? `  $r.matchedIndex = [int]${verifySlot.idxExpr};\n` : '';
  const setIdxLine = verifySlot.idxExpr ? `  [void][McuLink]::SetLinkIndex(${verifySlot.idxExpr});\n` : '';
  const pre =
    buildPsCachedTypePrelude(commLib.dir, psDeclarationsBody(verifySlot.dllDecl + timeoutDecl), 'mculink', commBitnessTag(commLib)) +
    `$r = @{op='${op}'};\n` +
    `try {\n` +
    verifySlot.prelude +
    recordMatchedIdx +
    setIdxLine +
    applyTimeoutLine +
    `  if ('${op}' -ne 'queryMcuId' -and '${op}' -ne 'sdiPrint') { ` +
    `[void][McuLink]::SetTargetChip(${chipId}, ${dbgMode}); }\n`;
  let body: string;
  switch (op) {
    case 'queryMcuId':
      body = initQueryMcuId + `  $v = [McuLink]::GetLinkedMCUID(); $r.result = $v;\n`;
      break;
    case 'queryRpt':
      body = `  $v = [McuLink]::QueryRProtect(${chipId}, ${clkSpeed}); $r.result = $v;\n`;
      break;
    case 'enableRpt':
      body =
        `  [void][McuLink]::EnableRProtect(${chipId}, ${clkSpeed}); Start-Sleep -Milliseconds 200;\n` +
        `  $v = [McuLink]::QueryRProtect(${chipId}, ${clkSpeed}); $r.result = $v; $r.ok = ($v -eq 3);\n`;
      break;
    case 'disableRpt':
      body =
        `  [void][McuLink]::DisableRProtect(${chipId}, ${clkSpeed}); Start-Sleep -Milliseconds 200;\n` +
        `  $v = [McuLink]::QueryRProtect(${chipId}, ${clkSpeed}); $r.result = $v; $r.ok = ($v -eq 4);\n`;
      break;
    case 'disableDbg':
      body = `  $v = [McuLink]::DisableDbgInterface(${chipId}, ${clkSpeed}); $r.result = $v;\n`;
      break;
    case 'clearCodeFlash': {
      const mode = args.eraseMode ?? 0;
      body = `  $v = [McuLink]::ClearCodeFlash(${chipId}, ${clkSpeed}, ${mode}); $r.result = $v; $r.ok = ($v -eq 0);\n`;
      break;
    }
    case 'getMemType':
      body = `  $v = [McuLink]::GetMemType(${chipId}, ${clkSpeed}); $r.result = $v;\n`;
      break;
    case 'setMemType': {
      const val = args.memVal ?? 0;
      body = `  $v = [McuLink]::SetMemType(${chipId}, ${clkSpeed}, ${val}); $r.result = $v; $r.ok = ($v -eq 0);\n`;
      break;
    }
    case 'sdiPrint': {
      const addr = assertPsUint32(args.flashAddress ?? 0, 'flashAddress');
      const hexPath = String(args.flashPath ?? '').replace(/'/g, "''");
      // MRSFunc_FlashOperationExB manages its own OpenDevice/CloseDevice lifecycle
      // internally: close the version-probe handle and allow a short USB settle
      // gap before entering FlashOperationExB to avoid a 0-us close/reopen race.
      body =
        `  if ([McuLink]::OpenDevice() -ne 0) { $r.error = 'McuCompiler_OpenDevice failed'; }\n` +
        `  else {\n` +
        `    $sdiOpened = $true;\n` +
        `    try {\n` +
        applyTimeoutInOpen +
        `      $ga = 0; $gb = 0; [void][McuLink]::GetDeviceVersion([ref]$ga, [ref]$gb);\n` +
        `      [void][McuLink]::CloseDevice(); $sdiOpened = $false;\n` +
        `      Start-Sleep -Milliseconds 80;\n` +
        `      [void][McuLink]::SetTargetChip(${chipId}, ${dbgMode});\n` +
        `      $v = [McuLink]::FlashOperationExB(${chipId}, ${clkSpeed}, 17, [uint32]${addr}, '${hexPath}');\n` +
        `      $r.result = $v; $r.ok = ($v -eq 0);\n` +
        `    } finally { if ($sdiOpened) { [void][McuLink]::CloseDevice(); } }\n` +
        `  }\n`;
      break;
    }
    default:
      throw new Error(`unknown wlink op: ${op}`);
  }
  const post =
    verifySlot.closeGuard +
    `} catch {\n  $r.error = $_.Exception.Message;\n}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`;
  return pre + body + post;
}

/**
 * The Windows P/Invoke counterpart of buildPsScript for the firmware check.
 */
export function buildPsFirmwareCheckScript(
  commLib: CommLib,
  wcfgPath: string,
  linkIndex?: number,
  wchLinkDll?: { dir: string; dllName: string }
): string {
  assertPsSafePath(commLib.dir, 'communication library directory');
  assertPsSafePath(wcfgPath, 'firmware-config path');
  if (linkIndex !== undefined) {
    assertPsInt(linkIndex, 'linkIndex');
    if (linkIndex < 0 || linkIndex > 15) throw new Error(`linkIndex out of range (0..15): ${linkIndex}`);
  }
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  const quoted = wcfgPath.replace(/'/g, "''");
  const setIdxDecl = linkIndex !== undefined ? decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') : '';
  const timeoutDecl = linkIndex !== undefined ? buildWchLinkDllTimeoutDecl(commLib, wchLinkDll) : '';
  const setIdxCall = linkIndex !== undefined ? `  [void][McuLink]::SetLinkIndex(${linkIndex});\n` : '';
  const applyTimeoutCall =
    linkIndex !== undefined
      ? `    try { [void][McuLink]::CH375SetTimeoutEx([uint32]${linkIndex}, 2500, 5000, 2500, 2500); } catch { }\n`
      : '';
  const csBody =
    `using System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    timeoutDecl +
    setIdxDecl +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('CompareVersion', 'McuCompiler_CompareVersion', 'string path, ref int a, ref int b') +
    `\n}\n`;
  return (
    buildPsCachedTypePrelude(commLib.dir, csBody, 'fwcheck', commBitnessTag(commLib)) +
    `$r = @{op='firmwareCheck'};\n` +
    `$opened = $false;\n` +
    `try {\n` +
    setIdxCall +
    `  $open = [McuLink]::OpenDevice();\n` +
    `  if ($open -ne 0) { $r.state = 'no-link'; }\n` +
    `  else {\n` +
    `    $opened = $true;\n` +
    applyTimeoutCall +
    `    $a = 0; $b = 0;\n` +
    `    $c = [McuLink]::CompareVersion('${quoted}', [ref]$a, [ref]$b);\n` +
    `    $r.linkId = ($a -band 255);\n` +
    `    if ($c -eq 0) { $r.state = 'up-to-date'; }\n` +
    `    elseif ($c -eq 1) {\n` +
    `      $r.state = 'upgrade-needed';\n` +
    `      $va = 0; $vb = 0;\n` +
    `      $r.version = [McuLink]::GetDeviceVersion([ref]$va, [ref]$vb);\n` +
    `    }\n` +
    `    else { $r.state = 'error'; $r.error = ('CompareVersion code ' + $c); }\n` +
    `  }\n` +
    `} catch {\n  $r.state = 'error'; $r.error = $_.Exception.Message;\n` +
    `} finally {\n` +
    `  if ($opened) { try { [void][McuLink]::CloseDevice(); } catch { } }\n` +
    `}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`
  );
}

/**
 * Merged pre-download preflight script (0.4.2): performs optional live CH375
 * slot verification + firmware version check (`OpenDevice → CompareVersion →
 * GetDeviceVersion → CloseDevice`) AND target MCU family ID query
 * (`GetLinkedMCUID` when `queryChipId && up-to-date`) in ONE PowerShell/DLL
 * session, eliminating an entire cold PowerShell + USB round-trip per flash.
 */
export function buildPsPreflightScript(
  commLib: CommLib,
  wcfgPath: string | undefined,
  opts: WlinkPreflightOptions = {}
): string {
  assertPsSafePath(commLib.dir, 'communication library directory');
  const hasWcfg = Boolean(wcfgPath && wcfgPath.trim());
  if (hasWcfg) assertPsSafePath(wcfgPath!, 'firmware-config path');
  if (opts.linkIndex !== undefined) {
    assertPsInt(opts.linkIndex, 'linkIndex');
    if (opts.linkIndex < 0 || opts.linkIndex > 15) throw new Error(`linkIndex out of range (0..15): ${opts.linkIndex}`);
  }
  const verifySlot =
    opts.linkIndex !== undefined && opts.expectedDeviceName
      ? buildPsSlotVerify(commLib, opts.linkIndex, opts.expectedDeviceName, opts.wchLinkDll)
      : { dllDecl: '', prelude: '', closeGuard: '', idxExpr: opts.linkIndex !== undefined ? String(opts.linkIndex) : '', idxTag: '' };
  const timeoutDecl = verifySlot.idxExpr ? buildWchLinkDllTimeoutDecl(commLib, opts.wchLinkDll) : '';
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  const quoted = hasWcfg ? wcfgPath!.replace(/'/g, "''") : '';
  const recordMatchedIdx =
    opts.linkIndex !== undefined && opts.expectedDeviceName ? `  $r.matchedIndex = [int]${verifySlot.idxExpr};\n` : '';
  const setIdxCall = verifySlot.idxExpr ? `  [void][McuLink]::SetLinkIndex(${verifySlot.idxExpr});\n` : '';
  const applyTimeoutCall = verifySlot.idxExpr
    ? `    try { [void][McuLink]::CH375SetTimeoutEx([uint32]${verifySlot.idxExpr}, 2500, 5000, 2500, 2500); } catch { }\n`
    : '';
  const csBody =
    `using System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    verifySlot.dllDecl +
    timeoutDecl +
    decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('CompareVersion', 'McuCompiler_CompareVersion', 'string path, ref int a, ref int b') +
    decl('GetLinkedMCUID', 'MRSFunc_GetLinkedMCUID', '') +
    `\n}\n`;
  const queryMcuBlock =
    hasWcfg && opts.queryChipId
      ? `    if ($r.state -eq 'up-to-date') {\n` +
        `      Start-Sleep -Milliseconds 40;\n` +
        `      try { $r.mcuId = [McuLink]::GetLinkedMCUID(); } catch { }\n` +
        `    }\n`
      : '';
  // R22-P3-9: when `wchlink.wcfg` is absent on a stripped/MRS2-era install,
  // still run CH375 slot verification + OpenDevice + CH375SetTimeoutEx +
  // GetDeviceVersion (so slot verification, live 0 <-> >=1 re-targeting, and
  // CH549 power-output detection still work without `CompareVersion`).
  const openBody = hasWcfg
    ? `  if ($open -ne 0) { $r.state = 'no-link'; }\n` +
      `  else {\n` +
      `    $opened = $true;\n` +
      `    $r.touchedBus = $true;\n` +
      applyTimeoutCall +
      `    $a = 0; $b = 0;\n` +
      `    $c = [McuLink]::CompareVersion('${quoted}', [ref]$a, [ref]$b);\n` +
      `    $r.linkId = ($a -band 255);\n` +
      `    if ($c -eq 0) { $r.state = 'up-to-date'; $r.init = 'ok'; }\n` +
      `    elseif ($c -eq 1) {\n` +
      `      $r.state = 'upgrade-needed';\n` +
      `      $r.init = 'upgrade-needed';\n` +
      `      $va = 0; $vb = 0;\n` +
      `      $r.version = [McuLink]::GetDeviceVersion([ref]$va, [ref]$vb);\n` +
      `    }\n` +
      `    else { $r.state = 'error'; $r.error = ('CompareVersion code ' + $c); }\n` +
      `    try { [void][McuLink]::CloseDevice(); } catch { }\n` +
      `    $opened = $false;\n` +
      queryMcuBlock +
      `  }\n`
    : `  $r.init = 'missing-wcfg';\n` +
      `  $r.error = 'wchlink.wcfg not found under the MounRiver installation';\n` +
      `  if ($open -ne 0) { $r.state = 'no-link'; }\n` +
      `  else {\n` +
      `    $opened = $true;\n` +
      `    $r.touchedBus = $true;\n` +
      applyTimeoutCall +
      `    $va = 0; $vb = 0;\n` +
      `    $ver = [McuLink]::GetDeviceVersion([ref]$va, [ref]$vb);\n` +
      `    if ($ver -ge 10) { $r.linkId = ($va -band 255); }\n` +
      `    $r.state = 'error';\n` +
      `    try { [void][McuLink]::CloseDevice(); } catch { }\n` +
      `    $opened = $false;\n` +
      `  }\n`;
  return (
    buildPsCachedTypePrelude(commLib.dir, csBody, 'preflight', commBitnessTag(commLib)) +
    `$r = @{op='preflight'; init='failed'};\n` +
    `$opened = $false;\n` +
    `try {\n` +
    verifySlot.prelude +
    recordMatchedIdx +
    setIdxCall +
    `  $open = [McuLink]::OpenDevice();\n` +
    openBody +
    verifySlot.closeGuard +
    `} catch {\n  $r.state = 'error'; $r.error = $_.Exception.Message;\n` +
    `} finally {\n` +
    `  if ($opened) { try { [void][McuLink]::CloseDevice(); } catch { } }\n` +
    `}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`
  );
}

export function buildPsFlashScript(commLib: CommLib, opts: WlinkFlashOptions): string {
  assertPsInt(opts.chipId, 'chipId');
  assertPsInt(opts.clkSpeed, 'clkSpeed');
  assertPsInt(opts.dbgMode, 'dbgMode');
  const addressUint32 = assertPsUint32(opts.address, 'address');
  assertPsInt(opts.linkIndex, 'linkIndex');
  if (opts.linkIndex < 0 || opts.linkIndex > 15) throw new Error(`linkIndex out of range (0..15): ${opts.linkIndex}`);
  if (opts.chipId <= 0) throw new Error(`chipId must be > 0 for native WCH-Link flash (got ${opts.chipId})`);
  if (opts.flashType && opts.flashType.trim().toLowerCase() === 'external') {
    throw new Error(
      'External Flash (Flash Type=External) is not supported via the Windows multi-WCH-Link native DLL channel (linkIndex >= 1) — connect only the target WCH-Link (index 0) or disable multi-device mode to use OpenOCD'
    );
  }
  assertPsSafePath(commLib.dir, 'communication library directory');
  assertPsSafePath(opts.firmwarePath, 'firmware path');
  const verifySlot = buildPsSlotVerify(commLib, opts.linkIndex, opts.expectedDeviceName, opts.wchLinkDll);
  const timeoutDecl = buildWchLinkDllTimeoutDecl(commLib, opts.wchLinkDll);
  const flags = flashOperationFlags(opts);
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  const fwQuoted = opts.firmwarePath.replace(/'/g, "''");
  const powerFn = opts.powerOn === '5v' ? 'Opt50VOut' : opts.powerOn === '3v3' ? 'Opt33VOut' : '';
  const powerOnOpen = powerFn
    ? `    Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] Enabling target power (${opts.powerOn})...');\n` +
      `    $pwr = [McuLink]::${powerFn}(1);\n` +
      `    if ($pwr -ne 0) { $r.code = $pwr; $r.error = ('McuCompiler_${powerFn}(1) failed: ' + $pwr); }\n` +
      `    else {\n`
    : '';
  const powerOnClose = powerFn ? `    }\n` : '';
  const pad = powerFn ? '      ' : '    ';
  const addrHex = '0x' + addressUint32.toString(16).padStart(8, '0');
  const flagsHex = '0x' + flags.toString(16);
  const csBody =
    `using System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    verifySlot.dllDecl +
    timeoutDecl +
    decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('SetTargetChip', 'McuCompiler_SetTargetChip', 'int chipId, int dbgMode') +
    decl('Opt33VOut', 'McuCompiler_Opt33VOut', 'int enable') +
    decl('Opt50VOut', 'McuCompiler_Opt50VOut', 'int enable') +
    decl('FlashOperationExB', 'MRSFunc_FlashOperationExB', 'int chipId, int clk, int flags, uint address, string path') +
    `\n}\n`;
  return (
    buildPsCachedTypePrelude(commLib.dir, csBody, 'flash', commBitnessTag(commLib)) +
    `$r = @{op='flash'; ok=$false};\n` +
    `$opened = $false;\n` +
    `try {\n` +
    verifySlot.prelude +
    `  Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] Opening device (McuCompiler_SetLinkIndex=${verifySlot.idxTag})...');\n` +
    `  [void][McuLink]::SetLinkIndex(${verifySlot.idxExpr});\n` +
    `  $open = [McuLink]::OpenDevice();\n` +
    `  if ($open -ne 0) { $r.code = $open; $r.error = ('McuCompiler_OpenDevice failed: ' + $open); Write-Output ('MRVC: OpenDevice failed (code=' + $open + ')'); }\n` +
    `  else {\n` +
    `    $opened = $true;\n` +
    // McuCompilerDll hardcodes CH375SetTimeoutEx(0, ...) in OpenDevice_internal,
    // leaving slot >= 1 without endpoint timeouts; set them explicitly on $idx
    // (persisted in WCHLinkW64.sys's kernel DeviceExtension across reopens).
    `    try { [void][McuLink]::CH375SetTimeoutEx([uint32]${verifySlot.idxExpr}, 2500, 5000, 2500, 2500); } catch { }\n` +
    // GetDeviceVersion MUST run before Opt33VOut/Opt50VOut: it populates DLL-internal
    // g_linkId (otherwise Opt33VOut/Opt50VOut unconditionally returns code 100).
    `    $ga = 0; $gb = 0; [void][McuLink]::GetDeviceVersion([ref]$ga, [ref]$gb);\n` +
    powerOnOpen +
    `${pad}Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] Link version=' + $ga + '.' + $gb + '; SetTargetChip(chipId=${opts.chipId}, dbgMode=${opts.dbgMode})');\n` +
    // MRSFunc_FlashOperationExB opens and closes the USB handle internally (mirroring
    // MRS3's mrsCloseDevice + 200ms settle before mrsMcuFlashOperationEx). Close our
    // outer session first so FlashOperationExB never triggers a 0-us close/reopen race.
    `${pad}try { [void][McuLink]::CloseDevice(); } catch { }\n` +
    `${pad}$opened = $false;\n` +
    `${pad}Start-Sleep -Milliseconds 120;\n` +
    `${pad}[void][McuLink]::SetTargetChip(${opts.chipId}, ${opts.dbgMode});\n` +
    `${pad}Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] MRSFunc_FlashOperationExB(chipId=${opts.chipId}, clk=${opts.clkSpeed}, flags=${flagsHex}, addr=${addrHex})');\n` +
    `${pad}$v = [McuLink]::FlashOperationExB(${opts.chipId}, ${opts.clkSpeed}, ${flags}, [uint32]${addressUint32}, '${fwQuoted}');\n` +
    `${pad}$r.code = $v; $r.ok = ($v -eq 0);\n` +
    `${pad}if ($v -eq 0) { Write-Output '** Native Flash Finished (OK) **'; } else { Write-Output ('** Native Flash Failed (code=' + $v + ') **'); }\n` +
    powerOnClose +
    `  }\n` +
    verifySlot.closeGuard +
    `} catch {\n  $r.error = $_.Exception.Message; Write-Output ('MRVC: Error: ' + $r.error);\n` +
    `} finally {\n  if ($opened) { try { [void][McuLink]::CloseDevice(); } catch { } }\n}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`
  );
}

export function buildPsPowerScript(commLib: CommLib, opts: WlinkPowerOptions): string {
  assertPsInt(opts.linkIndex, 'linkIndex');
  if (opts.linkIndex < 0 || opts.linkIndex > 15) throw new Error(`linkIndex out of range (0..15): ${opts.linkIndex}`);
  if (opts.voltage !== '3v3' && opts.voltage !== '5v') throw new Error(`invalid voltage: ${opts.voltage}`);
  if (opts.state !== 'off' && opts.state !== 'on') throw new Error(`invalid power state: ${opts.state}`);
  assertPsSafePath(commLib.dir, 'communication library directory');
  const verifySlot = buildPsSlotVerify(commLib, opts.linkIndex, opts.expectedDeviceName, opts.wchLinkDll);
  const timeoutDecl = buildWchLinkDllTimeoutDecl(commLib, opts.wchLinkDll);
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  const fn = opts.voltage === '5v' ? 'Opt50VOut' : 'Opt33VOut';
  const arg = opts.state === 'on' ? 1 : 0;
  const csBody =
    `using System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    verifySlot.dllDecl +
    timeoutDecl +
    decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('Opt33VOut', 'McuCompiler_Opt33VOut', 'int enable') +
    decl('Opt50VOut', 'McuCompiler_Opt50VOut', 'int enable') +
    `\n}\n`;
  return (
    buildPsCachedTypePrelude(commLib.dir, csBody, 'power', commBitnessTag(commLib)) +
    `$r = @{op='power'; ok=$false};\n` +
    `$opened = $false;\n` +
    `try {\n` +
    verifySlot.prelude +
    `  Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] Opening device for power ${opts.state} (${opts.voltage})...');\n` +
    `  [void][McuLink]::SetLinkIndex(${verifySlot.idxExpr});\n` +
    `  $open = [McuLink]::OpenDevice();\n` +
    `  if ($open -ne 0) { $r.code = $open; $r.error = ('McuCompiler_OpenDevice failed: ' + $open); Write-Output ('MRVC: OpenDevice failed (code=' + $open + ')'); }\n` +
    `  else {\n` +
    `    $opened = $true;\n` +
    `    try { [void][McuLink]::CH375SetTimeoutEx([uint32]${verifySlot.idxExpr}, 2500, 5000, 2500, 2500); } catch { }\n` +
    // Populate McuCompilerDll's internal g_linkId before Opt33VOut/Opt50VOut;
    // without GetDeviceVersion, g_linkId stays 0 and Opt33VOut/Opt50VOut fails with code 100.
    `    $ga = 0; $gb = 0; [void][McuLink]::GetDeviceVersion([ref]$ga, [ref]$gb);\n` +
    `    Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] McuCompiler_${fn}(${arg})');\n` +
    `    $v = [McuLink]::${fn}(${arg});\n` +
    `    $r.code = $v; $r.ok = ($v -eq 0);\n` +
    `    if ($v -eq 0) { Write-Output '** Power ${opts.state} OK **'; } else { Write-Output ('** Power ${opts.state} Failed (code=' + $v + ') **'); }\n` +
    `  }\n` +
    verifySlot.closeGuard +
    `} catch {\n  $r.error = $_.Exception.Message; Write-Output ('MRVC: Error: ' + $r.error);\n` +
    `} finally {\n  if ($opened) { try { [void][McuLink]::CloseDevice(); } catch { } }\n}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`
  );
}

export function buildPsSwitchDapToRvScript(commLib: CommLib): string {
  assertPsSafePath(commLib.dir, 'communication library directory');
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  const csBody =
    `using System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    decl('OpenDeviceDap', 'McuCompiler_OpenDevice_DAP', '') +
    decl('CloseDeviceDap', 'McuCompiler_CloseDevice_DAP', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersionDap', 'McuCompiler_GetDeviceVersion_DAP', 'ref int a, ref int b') +
    decl('SetDeviceToRvDap', 'McuCompiler_SetDeviceToRV_DAP', '') +
    `\n}\n`;
  return (
    buildPsCachedTypePrelude(commLib.dir, csBody, 'dapswitch', commBitnessTag(commLib)) +
    `$r = @{op='switchDapToRv'; ok=$false};\n` +
    `$opened = $false;\n` +
    `try {\n` +
    `  $open = [McuLink]::OpenDeviceDap();\n` +
    `  if ($open -ne 0) { $r.code = $open; $r.error = ('McuCompiler_OpenDevice_DAP failed: ' + $open); }\n` +
    `  else {\n` +
    `    $opened = $true;\n` +
    `    $a = 0; $b = 0;\n` +
    `    $ver = [McuLink]::GetDeviceVersionDap([ref]$a, [ref]$b);\n` +
    `    if ($ver -le 10) {\n` +
    `      $r.code = $ver;\n` +
    `      $r.error = ('McuCompiler_GetDeviceVersion_DAP failed: ' + $ver);\n` +
    `    } else {\n` +
    `      $linkId = ($a -band 255); $mode = ($b -band 255);\n` +
    `      $r.linkId = $linkId; $r.mode = $mode;\n` +
    `      if ($linkId -eq 0 -or $linkId -eq 1) {\n` +
    `        $r.unsupportedCh549 = $true;\n` +
    `        $r.error = 'legacy CH549 WCH-Link requires firmware reflash in MounRiver Studio to switch modes';\n` +
    `      } elseif ($mode -eq 0) {\n` +
    `        $r.ok = $true; $r.switched = $false;\n` +
    `      } else {\n` +
    `        $v = [McuLink]::SetDeviceToRvDap();\n` +
    `        $r.code = $v; $r.ok = ($v -eq 0); $r.switched = ($v -eq 0);\n` +
    `        if ($v -ne 0) { $r.error = ('McuCompiler_SetDeviceToRV_DAP failed: ' + $v); }\n` +
    `      }\n` +
    `    }\n` +
    `  }\n` +
    `} catch {\n  $r.error = $_.Exception.Message;\n` +
    `} finally {\n` +
    `  if ($opened) {\n` +
    `    try { [void][McuLink]::CloseDeviceDap(); } catch { }\n` +
    `    if ($r.switched -eq $true) { try { [void][McuLink]::CloseDevice(); } catch { } }\n` +
    `  }\n` +
    `}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`
  );
}
