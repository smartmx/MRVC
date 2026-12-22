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
import { StringDecoder } from 'string_decoder';
import { spawn, ChildProcess } from 'child_process';
import { MrsInstall } from './toolchain';

export interface ExecCancellableResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  cancelled: boolean;
  timedOut: boolean;
  error?: string;
}

/** Bridge children spawned by `execFileCancellable` that have not closed yet.
 *  The MCP server reaps them on exit next to its own `runProcess` children:
 *  a native flash that outlived the server would keep writing the target after
 *  the device lock was already released by the exit hook. */
const liveBridgeChildren = new Set<ChildProcess>();
let bridgeShuttingDown = false;

/** Prevent new bridge child spawns during server shutdown (R8-P2-4). */
export function setBridgeShuttingDown(shuttingDown: boolean): void {
  bridgeShuttingDown = shuttingDown;
}

/** Kill every bridge child still alive and drain until empty or deadline (R8-P2-4). */
export async function terminateBridgeChildren(): Promise<void> {
  const deadline = Date.now() + 2500;
  while (liveBridgeChildren.size > 0 && Date.now() < deadline) {
    const running = [...liveBridgeChildren];
    for (const proc of running) killChildTree(proc);
    const remainingMs = Math.max(50, deadline - Date.now());
    await Promise.race([
      Promise.allSettled(
        running.map((proc) =>
          (proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => proc.once('close', () => resolve()))
        )
      ),
      new Promise<void>((resolve) => setTimeout(resolve, remainingMs)),
    ]);
    // Remove children that already exited even if `close` hasn't fired yet
    for (const proc of running) {
      if ((proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null) {
        liveBridgeChildren.delete(proc);
      }
    }
    if (running.length === liveBridgeChildren.size && running.every((p) => liveBridgeChildren.has(p))) {
      break;
    }
  }
  liveBridgeChildren.clear();
}

/** Terminate a child process AND its process tree (Windows: taskkill /T /F;
 *  POSIX: SIGKILL to detached process group). Never throws. */
export function killChildTree(proc: ChildProcess): void {
  // an already-exited child (its `close` event may still be pending) must not
  // be taskkill'ed: the pid may already belong to another process
  if ((proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null) return;
  const pid = proc.pid;
  if (process.platform === 'win32') {
    if (pid) {
      try {
        const killer = spawn(
          path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        );
        const direct = (): void => {
          try {
            proc.kill();
          } catch {
            // already gone
          }
        };
        killer.on('error', direct);
        killer.on('close', (code) => {
          if (code !== 0) direct();
        });
        return;
      } catch {
        // fall through to direct kill
      }
    }
    try {
      proc.kill();
    } catch {
      // already gone
    }
    return;
  }
  if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // group gone — direct kill below
    }
  }
  try {
    proc.kill();
  } catch {
    // already gone
  }
}

/** Spawn a short-lived bridge command with AbortSignal cancellation, timeout,
 *  and full process-tree cleanup (0.4.1 P1-3). Never throws. */
export function execFileCancellable(
  exe: string,
  args: string[],
  opts: { timeout: number; signal?: AbortSignal; maxBytes?: number; onStdoutLine?: (line: string) => void }
): Promise<ExecCancellableResult> {
  if (bridgeShuttingDown || opts.signal?.aborted) {
    return Promise.resolve({ stdout: '', stderr: '', exitCode: null, cancelled: true, timedOut: false, error: 'operation cancelled' });
  }
  const maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
  return new Promise((resolve) => {
    let proc: ChildProcess;
    try {
      proc = spawn(exe, args, {
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ stdout: '', stderr: '', exitCode: null, cancelled: false, timedOut: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    liveBridgeChildren.add(proc);
    proc.once('close', () => liveBridgeChildren.delete(proc));
    proc.once('error', () => liveBridgeChildren.delete(proc));
    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let stdoutLineBuf = '';
    const emitStdoutLines = (text: string, flush = false): void => {
      if (!opts.onStdoutLine) return;
      stdoutLineBuf += text;
      const parts = stdoutLineBuf.split(/\r?\n/);
      stdoutLineBuf = flush ? '' : (parts.pop() ?? '');
      for (const line of parts) {
        if (line.length > 0) {
          try {
            opts.onStdoutLine(line);
          } catch {
            // callback errors must never break process cleanup
          }
        }
      }
      if (flush && stdoutLineBuf.length > 0) {
        const tail = stdoutLineBuf;
        stdoutLineBuf = '';
        try {
          opts.onStdoutLine(tail);
        } catch {
          // ignore
        }
      }
    };
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    const finish = (res: ExecCancellableResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const flushStreams = (): void => {
      const remOut = stdoutDec.end();
      if (stdout.length < maxBytes) stdout += remOut;
      emitStdoutLines(remOut, true);
      if (stderr.length < maxBytes) stderr += stderrDec.end();
    };
    const scheduleGrace = (): void => {
      if (grace) return;
      grace = setTimeout(() => {
        flushStreams();
        finish({
          stdout,
          stderr,
          exitCode: null,
          cancelled,
          timedOut,
          error: cancelled ? 'operation cancelled' : timedOut ? `operation timed out after ${opts.timeout} ms` : undefined,
        });
      }, 1000);
    };
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stdoutDec.write(chunk);
      if (stdout.length < maxBytes) stdout += text;
      emitStdoutLines(text, false);
    });
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < maxBytes) stderr += typeof chunk === 'string' ? chunk : stderrDec.write(chunk);
    });
    const onAbort = (): void => {
      if (settled || cancelled) return;
      cancelled = true;
      killChildTree(proc);
      scheduleGrace();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    if (opts.timeout > 0) {
      timer = setTimeout(() => {
        if (settled || timedOut) return;
        timedOut = true;
        killChildTree(proc);
        scheduleGrace();
      }, opts.timeout);
    }
    proc.on('error', (e) => {
      flushStreams();
      finish({ stdout, stderr, exitCode: null, cancelled, timedOut, error: e.message });
    });
    proc.on('close', (code) => {
      flushStreams();
      finish({
        stdout,
        stderr,
        exitCode: code,
        cancelled,
        timedOut,
        error: cancelled
          ? 'operation cancelled'
          : timedOut
            ? `operation timed out after ${opts.timeout} ms`
            : code !== 0 && !stdout.trim()
              ? stderr.trim() || `process exited with code ${code}`
              : undefined,
      });
    });
  });
}

const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
export const POWERSHELL_X86 = path.join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const POWERSHELL_X64 = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** the 32-bit bridge path (MRS2's DLL bitness); kept for compatibility */
export const OP_LOGIC_PATH = POWERSHELL_X86;

/** PE COFF machine type of a file (0x14c = i386, 0x8664 = x64), null when
 *  the file is not a readable PE image */
export function peMachine(file: string): number | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const dos = Buffer.alloc(4);
    if (fs.readSync(fd, dos, 0, 4, 0x3c) !== 4) return null;
    const lfanew = dos.readUInt32LE(0);
    const head = Buffer.alloc(6);
    if (fs.readSync(fd, head, 0, 6, lfanew) !== 6) return null;
    if (head.readUInt32LE(0) !== 0x00004550) return null; // "PE\0\0"
    return head.readUInt16LE(4);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

/** the PowerShell whose bitness matches the CommunicationLib DLL — a host of
 *  the other bitness cannot load it (an unknown image keeps the historical
 *  32-bit choice) */
export function bridgePowerShell(dll: string): string {
  return peMachine(dll) === 0x8664 ? POWERSHELL_X64 : POWERSHELL_X86;
}

export interface CommLib {
  dir: string;
  mcuDll: string;
  usbDll: string;
}

/** the CommunicationLib native library file name for the host OS — the same
 *  MRSFunc_* export family ships as PE/SO/dylib (platform param is a test
 *  seam: resolvers are exercised for linux/darwin shapes on any host) */
export function mcuLibFileName(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return 'libmcuupdate.dylib';
  if (platform === 'win32') return 'McuCompilerDll.dll';
  return 'libmcuupdate.so';
}

/** CommunicationLib/default + load.wcfg -> { mcudll, libdll }. Windows reads
 *  MRS's load.wcfg (mcudll=/libdll= entries); POSIX ships no load.wcfg — the
 *  libmcuupdate.* name is fixed by the MRS packages, so it resolves directly. */
export function resolveCommLib(install: MrsInstall, platform: NodeJS.Platform = process.platform): CommLib | null {
  const dir = path.join(install.resourcesDir, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
  if (platform !== 'win32') {
    const mcu = path.join(dir, mcuLibFileName(platform));
    if (!fs.existsSync(mcu)) return null;
    return { dir, mcuDll: mcu, usbDll: '' };
  }
  const wcfg = path.join(dir, 'load.wcfg');
  try {
    let mcuDll = '';
    let usbDll = '';
    for (const line of fs.readFileSync(wcfg, 'utf-8').split(/\r?\n/)) {
      if (line.startsWith('mcudll=')) mcuDll = line.slice(7).trim();
      else if (line.startsWith('libdll=')) usbDll = line.slice(7).trim();
    }
    if (!mcuDll) return null;
    return { dir, mcuDll: path.join(dir, mcuDll), usbDll: usbDll ? path.join(dir, usbDll) : '' };
  } catch {
    return null;
  }
}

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
  /** Optional AbortSignal to cancel the out-of-process Windows PowerShell bridge (0.4.1 P1-3). */
  signal?: AbortSignal;
}

/**
 * The P/Invoke declaration block. The DLL exports ONLY the MRSFunc_* names
 * (verified from its export table), while the script bodies call the short
 * names — so each method is declared under the name the body uses and bound
 * to the real export through EntryPoint. Without EntryPoint every operation
 * failed with "does not contain a method named QueryRProtect" (the DLL was
 * never reached). Exports/signatures follow MRS2's own koffi bindings.
 */
function psDeclarations(): string {
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  return `
$code = @'
using System;
using System.Runtime.InteropServices;
public static class McuLink {
` +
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
    `
}
'@;
Add-Type -TypeDefinition $code;
`;
}

/**
 * Characters Windows PowerShell's tokenizer treats as single-quote
 * delimiters BESIDES the ASCII one (the "smart quotes" it accepts for
 * authoring convenience). The `'`-doubling escape does not neutralize them,
 * so a path carrying one could break out of a quoted argument — refuse such
 * values outright (code-review H1; they do not occur in real paths, and
 * silently rewriting them would point the DLL at a different file).
 */
const PS_CURLY_QUOTES = /[\u2018\u2019\u201A\u201B]/;

function assertPsSafePath(value: string, what: string): void {
  if (/[\x00-\x1f]/.test(value)) {
    throw new Error(`${what} contains unsafe control characters`);
  }
  if (PS_CURLY_QUOTES.test(value)) {
    throw new Error(`${what} contains a character PowerShell treats as a string delimiter (\u2018/\u2019/\u201A/\u201B): ${value}`);
  }
}

function assertPsInt(value: unknown, what: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${what} must be an integer (got ${JSON.stringify(value)})`);
  }
}

function assertPsUint32(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${what} must be an unsigned 32-bit integer (got ${JSON.stringify(value)})`);
  }
  return value >>> 0;
}

/** one operation per script; the JSON line on stdout is the result contract */
export function buildPsScript(commLib: CommLib, op: WlinkOp, args: WlinkArgs): string {
  const { chipId, clkSpeed, dbgMode } = args;
  // every interpolated argument is asserted BEFORE any script text is built:
  // numerics must be real integers (the DLL calls are unquoted in the
  // script), path-like strings must not carry quote-delimiter characters
  // (code-review H1). The op itself is already constrained — an unknown one
  // throws at the switch below before anything is written or executed.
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
  // queryMcuId runs the MRS-parity init sequence first (OpenDevice →
  // CompareVersion → CloseDevice — MRS2's getChipID RPC runs its firmware
  // check before the query; without it the raw GetLinkedMCUID returns the
  // LINK's id (2/6) instead of the MCU family code on some chips/links).
  // $r.init reports how that sequence ended ('ok' only when the device opened
  // and CompareVersion said 0): consumers that ACT on the id (the download
  // chip guard) must not trust anything else.
  const initQueryMcuId =
    op === 'queryMcuId'
      ? `  $r.init = 'missing-wcfg';\n` +
        (args.wcfgPath
          ? `  try {\n` +
            `    $r.init = 'failed';\n` +
            `    if ([McuLink]::OpenDevice() -eq 0) {\n` +
            `      try {\n` +
            `        $ia = 0; $ib = 0;\n` +
            `        $rc = [McuLink]::CompareVersion('${String(args.wcfgPath).replace(/'/g, "''")}', [ref]$ia, [ref]$ib);\n` +
            `        if ($rc -eq 0) { $r.init = 'ok' } else { $r.init = 'upgrade-needed' }\n` +
            `      } finally { [void][McuLink]::CloseDevice(); }\n` +
            `    }\n` +
            `  } catch { }\n`
          : '')
      : '';
  const setIdxLine = args.linkIndex !== undefined ? `  [void][McuLink]::SetLinkIndex(${args.linkIndex});\n` : '';
  const pre =
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetDllDirectory(string path);';\n` +
    `[void][Win32.Native]::SetDllDirectory('${commLib.dir.replace(/'/g, "''")}');\n` +
    psDeclarations() +
    `$r = @{op='${op}'};\n` +
    `try {\n` +
    setIdxLine +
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
      // flags 0x11 = RESET | SDIPrintf: the DLL resets the target and leaves
      // the link forwarding SDI printf. This is the minimal slice of MRS2's
      // FlashOperationExB (program/verify/erase flags omitted) — the full
      // call was verified on hardware to print the CH394Q boot banner.
      const addr = assertPsUint32(args.flashAddress ?? 0, 'flashAddress');
      const hexPath = String(args.flashPath ?? '').replace(/'/g, "''");
      body =
        `  if ([McuLink]::OpenDevice() -ne 0) { $r.error = 'McuCompiler_OpenDevice failed'; }\n` +
        `  else {\n` +
        `    try {\n` +
        `      $ga = 0; $gb = 0; [void][McuLink]::GetDeviceVersion([ref]$ga, [ref]$gb);\n` +
        `      [void][McuLink]::SetTargetChip(${chipId}, ${dbgMode});\n` +
        `      $v = [McuLink]::FlashOperationExB(${chipId}, ${clkSpeed}, 17, [uint32]${addr}, '${hexPath}');\n` +
        `      $r.result = $v; $r.ok = ($v -eq 0);\n` +
        `    } finally { [void][McuLink]::CloseDevice(); }\n` +
        `  }\n`;
      break;
    }
    default:
      throw new Error(`unknown wlink op: ${op}`);
  }
  const post =
    `} catch {\n  $r.error = $_.Exception.Message;\n}\n` +
    `$r | ConvertTo-Json -Compress | Write-Output;\n`;
  return pre + body + post;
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
  try {
    script = buildPsScript(commLib, op, psArgs);
    ps1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-')), 'op.ps1');
    // BOM: Windows PowerShell 5.1 decodes BOM-less scripts as ANSI, which
    // mangles non-ASCII install paths (Chinese folder names are common)
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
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
      return { op, ok: parsed.ok === true, ...parsed, initState };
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
 * hands the path over FFI): `<platform layer>/components/WCH/Others/
 * Firmware_Link/default/wchlink.wcfg`. Ships with MRS3; an MRS2-era install
 * may lack it, in which case the check reports an error and the caller
 * stays silent.
 */
export function wchlinkFirmwareCfgPath(install: MrsInstall): string {
  return path.join(install.resourcesDir, 'components', 'WCH', 'Others', 'Firmware_Link', 'default', 'wchlink.wcfg');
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
 * The Windows P/Invoke counterpart of buildPsScript for the firmware check.
 * CompareVersion takes a string (the wcfg path) and two int* out params —
 * the ONLY string/pointer declarations in the whole bridge — returning
 * 0 = up to date, 1 = upgrade needed; out1's low byte is the linkID.
 */
export function buildPsFirmwareCheckScript(commLib: CommLib, wcfgPath: string, linkIndex?: number): string {
  // same argument hygiene as buildPsScript (code-review H1): both interpolated
  // paths must be free of quote-delimiter characters before the ''-escaping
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
  const setIdxCall = linkIndex !== undefined ? `  [void][McuLink]::SetLinkIndex(${linkIndex});\n` : '';
  return (
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetDllDirectory(string path);';\n` +
    `[void][Win32.Native]::SetDllDirectory('${commLib.dir.replace(/'/g, "''")}');\n` +
    `$code = @'\nusing System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    setIdxDecl +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('CompareVersion', 'McuCompiler_CompareVersion', 'string path, ref int a, ref int b') +
    `\n}\n'@;\n` +
    `Add-Type -TypeDefinition $code;\n` +
    `$r = @{op='firmwareCheck'};\n` +
    `$opened = $false;\n` +
    `try {\n` +
    setIdxCall +
    `  $open = [McuLink]::OpenDevice();\n` +
    `  if ($open -ne 0) { $r.state = 'no-link'; }\n` +
    `  else {\n` +
    `    $opened = $true;\n` +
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
  signal?: AbortSignal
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
  try {
    script = buildPsFirmwareCheckScript(commLib, wcfg, linkIndex);
    ps1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-')), 'fwcheck.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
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

/** Human-readable description for common MRSFunc_FlashOperationExB return codes. */
export function describeMrsFuncError(code: number): string {
  switch (code) {
    case 0:
      return 'OK';
    case 1:
      return 'operation failed';
    case 2:
      return 'WCH-Link not found / open device failed';
    case 10001:
      return 'target MCU not connected or debug interface disabled';
    case 10006:
      return 'chip type mismatch between project target and connected MCU';
    default:
      return `MRSFunc error code ${code}`;
  }
}

/** Build an in-process Windows `CH375GetDeviceName` verification & slot
 *  re-targeting prelude so native flash/power scripts never blindly target a
 *  stale CH375 index if another WCH-Link was hotplugged between enumeration
 *  and execution. */
function buildPsSlotVerify(
  commLib: CommLib,
  linkIndex: number,
  expectedDeviceName?: string,
  wchLinkDll?: { dir: string; dllName: string }
): {
  dllDecl: string;
  prelude: string;
  closeGuard: string;
  idxExpr: string;
  idxTag: string;
} {
  const expected = expectedDeviceName?.trim();
  if (!expected) {
    return {
      dllDecl: '',
      prelude: '',
      closeGuard: '',
      idxExpr: String(linkIndex),
      idxTag: String(linkIndex),
    };
  }
  assertPsSafePath(expected, 'expected WCH-Link device path');
  // Load CH375GetDeviceName by full path: a legacy 32-bit MRS2 layout keeps
  // WCHLinkDll.dll only under `others\LinkDrv\WCHLink` (what resolveWchLinkDll
  // finds for enumeration), NOT beside McuCompilerDll.dll in CommunicationLib;
  // a bare-name DllImport only searches SetDllDirectory(commLib.dir) and throws
  // DllNotFoundException there. Fall back to the directory + bitness guess
  // when the caller has no resolved location (or it looks invalid).
  const resolvedWchLinkDll =
    wchLinkDll &&
    typeof wchLinkDll.dir === 'string' &&
    wchLinkDll.dir.trim() !== '' &&
    typeof wchLinkDll.dllName === 'string' &&
    /^[A-Za-z0-9_.-]+\.dll$/i.test(wchLinkDll.dllName)
      ? path.join(wchLinkDll.dir, wchLinkDll.dllName)
      : path.join(commLib.dir, peMachine(commLib.mcuDll) === 0x14c ? 'WCHLinkDll.dll' : 'WCHLinkDll64.dll');
  assertPsSafePath(resolvedWchLinkDll, 'WCHLinkDll path');
  const wchDllLit = '@"' + resolvedWchLinkDll.replace(/"/g, '""') + '"';
  const expectedQuoted = expected.replace(/'/g, "''");
  const dllDecl =
    `  [DllImport(${wchDllLit}, CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName")]\n` +
    `  public static extern IntPtr CH375GetDeviceName(uint iIndex);\n`;
  const prelude =
    `  $idx = ${linkIndex};\n` +
    `  $expectedDev = '${expectedQuoted}';\n` +
    `  $matchedIdx = -1;\n` +
    `  $curName = '';\n` +
    `  try {\n` +
    `    $curPtr = [McuLink]::CH375GetDeviceName([uint32]$idx);\n` +
    `    if ($curPtr -ne [IntPtr]::Zero) { $curName = [System.Runtime.InteropServices.Marshal]::PtrToStringAnsi($curPtr); }\n` +
    `    if ($curName -and $curName.Equals($expectedDev, [System.StringComparison]::OrdinalIgnoreCase)) {\n` +
    `      $matchedIdx = $idx;\n` +
    `    } else {\n` +
    `      for ($scan = 0; $scan -lt 16; $scan++) {\n` +
    `        $sp = [McuLink]::CH375GetDeviceName([uint32]$scan);\n` +
    `        if ($sp -eq [IntPtr]::Zero) { continue }\n` +
    `        $sn = [System.Runtime.InteropServices.Marshal]::PtrToStringAnsi($sp);\n` +
    `        if ($sn -and $sn.Equals($expectedDev, [System.StringComparison]::OrdinalIgnoreCase)) {\n` +
    `          $matchedIdx = $scan; $curName = $sn; break;\n` +
    `        }\n` +
    `      }\n` +
    `    }\n` +
    `  } catch {\n` +
    `    $r.error = ('WCHLinkDll slot verification failed: ' + $_.Exception.Message);\n` +
    `    Write-Output ('MRVC: ' + $r.error);\n` +
    `    $matchedIdx = -2;\n` +
    `  }\n` +
    `  if ($matchedIdx -eq -1) {\n` +
    `    $r.error = ('target WCH-Link no longer present at expected device path (hotplug mismatch): ' + $expectedDev);\n` +
    `    Write-Output ('MRVC: ' + $r.error);\n` +
    `  } elseif ($matchedIdx -ge 0) {\n` +
    `    if ($matchedIdx -ne $idx) {\n` +
    `      Write-Output ('MRVC: WCH-Link slot shifted #' + $idx + ' -> #' + $matchedIdx + ' (re-targeted by hardware device path)');\n` +
    `      $idx = $matchedIdx;\n` +
    `    }\n` +
    `    Write-Output ('MRVC: [WCH-Link #' + $idx + '] Verified device: ' + $curName);\n`;
  return {
    dllDecl,
    prelude,
    closeGuard: `  }\n`,
    idxExpr: '$idx',
    idxTag: `' + $idx + '`,
  };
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
      `    else {\n` +
      `      Start-Sleep -Milliseconds 120;\n`
    : '';
  const powerOnClose = powerFn ? `    }\n` : '';
  const pad = powerFn ? '      ' : '    ';
  const addrHex = '0x' + addressUint32.toString(16).padStart(8, '0');
  const flagsHex = '0x' + flags.toString(16);
  return (
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetDllDirectory(string path);';\n` +
    `[void][Win32.Native]::SetDllDirectory('${commLib.dir.replace(/'/g, "''")}');\n` +
    `$code = @'\nusing System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    verifySlot.dllDecl +
    decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersion', 'McuCompiler_GetDeviceVersion', 'ref int a, ref int b') +
    decl('SetTargetChip', 'McuCompiler_SetTargetChip', 'int chipId, int dbgMode') +
    decl('Opt33VOut', 'McuCompiler_Opt33VOut', 'int enable') +
    decl('Opt50VOut', 'McuCompiler_Opt50VOut', 'int enable') +
    decl('FlashOperationExB', 'MRSFunc_FlashOperationExB', 'int chipId, int clk, int flags, uint address, string path') +
    `\n}\n'@;\n` +
    `Add-Type -TypeDefinition $code;\n` +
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
    powerOnOpen +
    `${pad}$ga = 0; $gb = 0; [void][McuLink]::GetDeviceVersion([ref]$ga, [ref]$gb);\n` +
    `${pad}Write-Output ('MRVC: [WCH-Link #${verifySlot.idxTag}] Link version=' + $ga + '.' + $gb + '; SetTargetChip(chipId=${opts.chipId}, dbgMode=${opts.dbgMode})');\n` +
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
  try {
    script = buildPsFlashScript(commLib, opts);
    ps1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-flash-')), 'flash.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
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
      const parsed = JSON.parse(line) as { ok?: boolean; code?: number; error?: string };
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

export interface WlinkPowerResult {
  ok: boolean;
  code?: number;
  cancelled?: boolean;
  /** the PowerShell bridge itself hit its hard timeout (no DLL result at all) */
  timedOut?: boolean;
  error?: string;
}

export function buildPsPowerScript(commLib: CommLib, opts: WlinkPowerOptions): string {
  assertPsInt(opts.linkIndex, 'linkIndex');
  if (opts.linkIndex < 0 || opts.linkIndex > 15) throw new Error(`linkIndex out of range (0..15): ${opts.linkIndex}`);
  if (opts.voltage !== '3v3' && opts.voltage !== '5v') throw new Error(`invalid voltage: ${opts.voltage}`);
  if (opts.state !== 'off' && opts.state !== 'on') throw new Error(`invalid power state: ${opts.state}`);
  assertPsSafePath(commLib.dir, 'communication library directory');
  const verifySlot = buildPsSlotVerify(commLib, opts.linkIndex, opts.expectedDeviceName, opts.wchLinkDll);
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  const fn = opts.voltage === '5v' ? 'Opt50VOut' : 'Opt33VOut';
  const arg = opts.state === 'on' ? 1 : 0;
  return (
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetDllDirectory(string path);';\n` +
    `[void][Win32.Native]::SetDllDirectory('${commLib.dir.replace(/'/g, "''")}');\n` +
    `$code = @'\nusing System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    verifySlot.dllDecl +
    decl('SetLinkIndex', 'McuCompiler_SetLinkIndex', 'int index') +
    decl('OpenDevice', 'McuCompiler_OpenDevice', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('Opt33VOut', 'McuCompiler_Opt33VOut', 'int enable') +
    decl('Opt50VOut', 'McuCompiler_Opt50VOut', 'int enable') +
    `\n}\n'@;\n` +
    `Add-Type -TypeDefinition $code;\n` +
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
  try {
    script = buildPsPowerScript(commLib, opts);
    ps1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-pwr-')), 'power.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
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
      const parsed = JSON.parse(line) as { ok?: boolean; code?: number; error?: string };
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

export function buildPsSwitchDapToRvScript(commLib: CommLib): string {
  assertPsSafePath(commLib.dir, 'communication library directory');
  const decl = (name: string, entry: string, sig: string): string =>
    `  [DllImport("McuCompilerDll.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "${entry}")]\n` +
    `  public static extern int ${name}(${sig});\n`;
  return (
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetDllDirectory(string path);';\n` +
    `[void][Win32.Native]::SetDllDirectory('${commLib.dir.replace(/'/g, "''")}');\n` +
    `$code = @'\nusing System;\nusing System.Runtime.InteropServices;\npublic static class McuLink {\n` +
    decl('OpenDeviceDap', 'McuCompiler_OpenDevice_DAP', '') +
    decl('CloseDeviceDap', 'McuCompiler_CloseDevice_DAP', '') +
    decl('CloseDevice', 'McuCompiler_CloseDevice', '') +
    decl('GetDeviceVersionDap', 'McuCompiler_GetDeviceVersion_DAP', 'ref int a, ref int b') +
    decl('SetDeviceToRvDap', 'McuCompiler_SetDeviceToRV_DAP', '') +
    `\n}\n'@;\n` +
    `Add-Type -TypeDefinition $code;\n` +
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
  try {
    script = buildPsSwitchDapToRvScript(commLib);
    ps1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-wlink-dap-')), 'switch-rv.ps1');
    fs.writeFileSync(ps1, '\uFEFF' + script, 'utf-8');
  } catch (e) {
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
