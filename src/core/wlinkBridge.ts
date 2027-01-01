/**
 * Shared process-tree execution, PE bitness detection, CommunicationLib
 * resolution, and Windows PowerShell script safety helpers for WCH-Link
 * bridges (pure Node — split from core/wlink.ts in 0.4.2).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { spawn, ChildProcess } from 'child_process';
import { appResourcesDirOf, MrsInstall, resolveWchComponentDir } from './toolchain';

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

/** CommunicationLib/default + load.wcfg -> { mcudll, libdll }. Automatically
 *  resolves both MRS <= 3.1.0 (`components/WCH/Others/CommunicationLib/default`)
 *  and MRS 3.2.0+ (`components/WCH/CommunicationLib/default`). Windows reads
 *  MRS's load.wcfg (mcudll=/libdll= entries); POSIX ships no load.wcfg — the
 *  libmcuupdate.* name is fixed by the MRS packages, so it resolves directly. */
export function resolveCommLib(install: MrsInstall, platform: NodeJS.Platform = process.platform): CommLib | null {
  const dir = resolveWchComponentDir(install, 'CommunicationLib');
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
 * Characters Windows PowerShell's tokenizer treats as single-quote
 * delimiters BESIDES the ASCII one (the "smart quotes" it accepts for
 * authoring convenience). The `'`-doubling escape does not neutralize them,
 * so a path carrying one could break out of a quoted argument — refuse such
 * values outright (code-review H1; they do not occur in real paths, and
 * silently rewriting them would point the DLL at a different file).
 */
export const PS_CURLY_QUOTES = /[\u2018\u2019\u201A\u201B]/;

export function assertPsSafePath(value: string, what: string): void {
  if (/[\x00-\x1f]/.test(value)) {
    throw new Error(`${what} contains unsafe control characters`);
  }
  if (PS_CURLY_QUOTES.test(value)) {
    throw new Error(`${what} contains a character PowerShell treats as a string delimiter (\u2018/\u2019/\u201A/\u201B): ${value}`);
  }
}

export function assertPsInt(value: unknown, what: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${what} must be an integer (got ${JSON.stringify(value)})`);
  }
}

export function assertPsUint32(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${what} must be an unsigned 32-bit integer (got ${JSON.stringify(value)})`);
  }
  return value >>> 0;
}

/** Directory for pre-compiled Windows PowerShell P/Invoke helper assemblies
 *  (0.4.2): avoids spawning `csc.exe` via `Add-Type -TypeDefinition` on every
 *  WCH-Link enumeration, preflight, flash, or power call (~0.5-0.9s saved per
 *  warm bridge call). Falls back seamlessly to inline `Add-Type` if unwritable. */
export function psAssemblyCacheDir(): string {
  const env = process.env['MRVC_PS_CACHE_DIR']?.trim();
  // Only absolute overrides are honored: a relative path would resolve against
  // PowerShell's inherited CWD and feed an arbitrary directory to
  // Assembly.LoadFrom (cache DLLs are hash-named from public source strings).
  if (env && path.isAbsolute(env)) return path.normalize(env);
  return path.join(os.homedir(), '.mrvc', 'ps-cache');
}

const WIN32_SET_DLL_DIR_CS =
  `namespace Win32 {\n` +
  `  public static class Native {\n` +
  `    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]\n` +
  `    public static extern bool SetDllDirectory(string path);\n` +
  `  }\n` +
  `}\n`;

/** Emit a PowerShell prelude that loads a content-hashed compiled C# assembly
 *  containing BOTH `Win32.Native.SetDllDirectory` and the caller's P/Invoke
 *  class (`McuLink` / `WchEnum`), compiles atomically on first use, falls back
 *  to inline `Add-Type` if the cache is read-only/corrupt, and sets `commDir`. */
export function buildPsCachedTypePrelude(
  dllDir: string,
  csBody: string,
  label: string,
  bitnessTag: string
): string {
  assertPsSafePath(dllDir, 'DLL directory');
  const fullCs = `${csBody.trimEnd()}\n${WIN32_SET_DLL_DIR_CS}`;
  const hash = crypto.createHash('sha256').update(`${bitnessTag}\0${label}\0${fullCs}`).digest('hex').slice(0, 16);
  const safeLabel = label.replace(/[^A-Za-z0-9_-]/g, '');
  const dllFile = path.join(psAssemblyCacheDir(), `mrvc-${safeLabel}-${bitnessTag}-${hash}.dll`);
  const safeDir = dllDir.replace(/'/g, "''");
  const canUseCache = !PS_CURLY_QUOTES.test(dllFile) && !/[\x00-\x1f]/.test(dllFile);
  if (!canUseCache) {
    return (
      `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
      `$code = @'\n${fullCs}'@;\n` +
      `Add-Type -TypeDefinition $code;\n` +
      `[void][Win32.Native]::SetDllDirectory('${safeDir}');\n`
    );
  }
  const safeCachePath = dllFile.replace(/'/g, "''");
  return (
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n` +
    `$__mrvcDll = '${safeCachePath}';\n` +
    `$__mrvcLoaded = $false;\n` +
    `if (Test-Path -LiteralPath $__mrvcDll) {\n` +
    `  try { [void][System.Reflection.Assembly]::LoadFrom($__mrvcDll); $__mrvcLoaded = $true; } catch { $__mrvcLoaded = $false; try { [System.IO.File]::Delete($__mrvcDll); } catch { } }\n` +
    `}\n` +
    `if (-not $__mrvcLoaded) {\n` +
    `$code = @'\n${fullCs}'@;\n` +
    `  $__mrvcTmp = ($__mrvcDll + '.' + $PID + '.tmp.dll');\n` +
    `  try {\n` +
    `    [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($__mrvcDll));\n` +
    `    Add-Type -TypeDefinition $code -OutputAssembly $__mrvcTmp -ErrorAction Stop;\n` +
    `    if (-not (Test-Path -LiteralPath $__mrvcDll)) {\n` +
    `      try { [System.IO.File]::Move($__mrvcTmp, $__mrvcDll); } catch { }\n` +
    `    }\n` +
    `    try { [System.IO.File]::Delete($__mrvcTmp); } catch { }\n` +
    `    if (Test-Path -LiteralPath $__mrvcDll) {\n` +
    `      [void][System.Reflection.Assembly]::LoadFrom($__mrvcDll);\n` +
    `      $__mrvcLoaded = $true;\n` +
    `    }\n` +
    `  } catch {\n` +
    `    try { [System.IO.File]::Delete($__mrvcTmp); } catch { }\n` +
    `  }\n` +
    `  if (-not $__mrvcLoaded) {\n` +
    `    Add-Type -TypeDefinition $code;\n` +
    `  }\n` +
    `}\n` +
    `[void][Win32.Native]::SetDllDirectory('${safeDir}');\n`
  );
}

/** Resolve the full path of `WCHLinkDll(.64).dll` for P/Invoke declarations.
 *  A legacy 32-bit MRS2 layout keeps `WCHLinkDll.dll` only under
 *  `others\LinkDrv\WCHLink` (what `resolveWchLinkDll` finds for enumeration),
 *  NOT beside `McuCompilerDll.dll` in CommunicationLib; a bare-name DllImport
 *  only searches `SetDllDirectory(commLib.dir)` and throws DllNotFoundException
 *  there. Falls back to `commLib.dir` + bitness when `wchLinkDll` is omitted or
 *  carries an unsafe filename. */
export function resolveWchLinkDllImportPath(
  commLib: CommLib,
  wchLinkDll?: { dir: string; dllName: string }
): string {
  const resolved =
    wchLinkDll &&
    typeof wchLinkDll.dir === 'string' &&
    wchLinkDll.dir.trim() !== '' &&
    typeof wchLinkDll.dllName === 'string' &&
    /^[A-Za-z0-9_.-]+\.dll$/i.test(wchLinkDll.dllName)
      ? path.join(wchLinkDll.dir, wchLinkDll.dllName)
      : path.join(commLib.dir, peMachine(commLib.mcuDll) === 0x14c ? 'WCHLinkDll.dll' : 'WCHLinkDll64.dll');
  assertPsSafePath(resolved, 'WCHLinkDll path');
  return resolved;
}

/** Emit a full-path StdCall DllImport for `CH375SetTimeoutEx` so native scripts
 *  can apply per-slot endpoint timeouts (`2500/5000 ms`) on `linkIndex >= 1`
 *  (working around `McuCompilerDll.dll` hardcoding `CH375SetTimeoutEx(0, ...)`). */
export function buildWchLinkDllTimeoutDecl(
  commLib: CommLib,
  wchLinkDll?: { dir: string; dllName: string }
): string {
  const resolved = resolveWchLinkDllImportPath(commLib, wchLinkDll);
  const wchDllLit = '@"' + resolved.replace(/"/g, '""') + '"';
  return (
    `  [DllImport(${wchDllLit}, CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375SetTimeoutEx")]\n` +
    `  public static extern int CH375SetTimeoutEx(uint iIndex, uint iWriteTimeout, uint iReadTimeout, uint iAuxTimeout, uint iInterTimeout);\n`
  );
}

/** Build an in-process Windows `CH375GetDeviceName` verification & slot
 *  re-targeting prelude so native flash/power/preflight scripts never blindly
 *  target a stale CH375 index if another WCH-Link was hotplugged between
 *  enumeration and execution. */
export function buildPsSlotVerify(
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
  const resolvedWchLinkDll = resolveWchLinkDllImportPath(commLib, wchLinkDll);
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
    `    $r.slotStatus = 'lookup-error';\n` +
    `    $r.error = ('WCHLinkDll slot verification failed: ' + $_.Exception.Message);\n` +
    `    Write-Output ('MRVC: ' + $r.error);\n` +
    `    $matchedIdx = -2;\n` +
    // FAIL-CLOSED: abort the whole script before SetLinkIndex/OpenDevice so a
    // missing/unverifiable target probe can never fall through to the stale
    // slot (and hit another WCH-Link that took over the index).
    `    throw $r.error;\n` +
    `  }\n` +
    `  if ($matchedIdx -eq -1) {\n` +
    `    $r.slotStatus = 'missing';\n` +
    `    $r.error = ('target WCH-Link no longer present at expected device path (hotplug mismatch): ' + $expectedDev);\n` +
    `    Write-Output ('MRVC: ' + $r.error);\n` +
    `    throw $r.error;\n` +
    `  } elseif ($matchedIdx -ge 0) {\n` +
    `    $r.slotStatus = 'matched';\n` +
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

/** Locate the matching `WCHLinkDll64.dll` / `WCHLinkDll.dll` for Windows CH375
 *  enumeration, slot verification, and timeout configuration. Shared by both
 *  `wlink.ts` (firmware check / preflight) and `wlinkDevices.ts` (enumeration). */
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
  // (on MRS 3.2.0+ split installs, `others/` stays under `appResourcesDir`)
  const appRes = appResourcesDirOf(install);
  const drvDirs = [
    path.join(appRes, 'others', 'LinkDrv', 'WCHLink'),
    path.join(appRes, 'others', 'LinkDrv', 'WCHLink', 'WIN 1X'),
    ...(appRes !== install.resourcesDir
      ? [
          path.join(install.resourcesDir, 'others', 'LinkDrv', 'WCHLink'),
          path.join(install.resourcesDir, 'others', 'LinkDrv', 'WCHLink', 'WIN 1X'),
        ]
      : []),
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
