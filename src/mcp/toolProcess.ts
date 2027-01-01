/**
 * MCP tool child-process tracking, cancellation context, serialization queues,
 * and error-result formatting (pure Node — split from mcp/tools.ts in 0.4.2).
 */
import * as path from 'path';
import { spawn } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import { foldPathOnPlatform } from '../core/cproject';
import { normalizeLockProjectRoot } from '../core/linkLock';
import { setBridgeShuttingDown, terminateBridgeChildren } from '../core/wlink';

/** a tool error; `extra` carries structured fields that are merged into the
 *  `{ ok: false, error }` body, so a client can branch without parsing the
 *  message (the unverified-flash refusal names its two ways forward this way) */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

const activeChildren = new Map<ReturnType<typeof spawn>, Promise<void>>();

/** per-tools/call AbortSignal carried down into runProcess without threading
 *  a parameter through every handler (round16 P3 #98) */
export const currentCall = new AsyncLocalStorage<AbortSignal | undefined>();

export const CANCELLED_MESSAGE = 'the operation was cancelled by the client';

/** Kill `proc` AND its children. Windows: taskkill /PID <pid> /T /F; POSIX:
 *  SIGKILL to the child's own process group (children are spawned detached). */
export function killProcessTree(proc: ReturnType<typeof spawn>): void {
  const pid = proc.pid;
  if (process.platform === 'win32') {
    if (pid) {
      let killer: ReturnType<typeof spawn> | undefined;
      try {
        killer = spawn(
          path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        );
      } catch {
        killer = undefined;
      }
      if (killer) {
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
      }
    }
    try {
      proc.kill();
    } catch {
      // already gone
    }
    return;
  }
  try {
    if (pid) {
      process.kill(-pid, 'SIGKILL');
      return;
    }
  } catch {
    // group gone or not signalable — direct kill below
  }
  try {
    proc.kill();
  } catch {
    // already gone
  }
}

let serverShuttingDown = false;

/** Latch server shutdown so in-flight handlers cannot spawn new children
 *  (OpenOCD, make, PowerShell, or post-cancel power restore) after shutdown
 *  begins (R8-P2-4). Pass `false` only in unit tests to reset state. */
export function setServerShuttingDown(shuttingDown: boolean): void {
  serverShuttingDown = shuttingDown;
  setBridgeShuttingDown(shuttingDown);
}

export function isServerShuttingDown(): boolean {
  return serverShuttingDown;
}

/** terminate every running child and WAIT for the close events — the exit
 *  paths call this so a client disconnect never orphans a make/OpenOCD
 *  session or the compiler children under it (round6 P2, R8-P2-4). */
export async function terminateChildren(opts?: { shutdown?: boolean }): Promise<void> {
  if (opts?.shutdown) setServerShuttingDown(true);
  const deadline = Date.now() + 2500;
  for (;;) {
    const running = [...activeChildren.entries()];
    for (const [proc] of running) killProcessTree(proc);
    const remainingMs = Math.max(50, deadline - Date.now());
    await Promise.all([
      terminateBridgeChildren(),
      running.length > 0
        ? Promise.race([
            Promise.allSettled(running.map(([, closed]) => closed)),
            new Promise((r) => setTimeout(r, remainingMs)),
          ])
        : Promise.resolve(),
    ]);
    if (activeChildren.size === 0 || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  activeChildren.clear();
}

export function runProcess(
  cmd: string,
  args: string[],
  cwd: string,
  envPathDirs: string[],
  timeoutMs: number,
  maxChars: number
): Promise<{ exitCode: number | null; tail: string; output: string; truncated: boolean; timedOut: boolean }> {
  const MAX_CHARS = maxChars;
  return new Promise((resolve, reject) => {
    const signal = currentCall.getStore();
    if (serverShuttingDown || signal?.aborted) {
      reject(new Error(CANCELLED_MESSAGE));
      return;
    }
    const proc = spawn(cmd, args, {
      cwd,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        PATH: [...envPathDirs, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = new Promise<void>((r) => {
      let done = false;
      const once = () => {
        if (!done) {
          done = true;
          activeChildren.delete(proc);
          r();
        }
      };
      proc.on('close', once);
      proc.on('error', once);
    });
    activeChildren.set(proc, closed);
    let out = '';
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | undefined;
    const tail = (): string => out.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(-60).join('\n');
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const settleAfterGrace = (): void => {
      setTimeout(() => {
        finish(() => {
          if (cancelled) reject(new Error(CANCELLED_MESSAGE));
          else resolve({ exitCode: null, tail: tail(), output: out, truncated, timedOut });
        });
      }, 1000);
    };
    const push = (chunk: Buffer | string) => {
      out += chunk.toString();
      if (out.length > MAX_CHARS) {
        out = out.slice(out.length - MAX_CHARS);
        truncated = true;
      }
    };
    proc.stdout?.on('data', push);
    proc.stderr?.on('data', push);
    onAbort = (): void => {
      if (settled || cancelled) return;
      cancelled = true;
      killProcessTree(proc);
      settleAfterGrace();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(proc);
        settleAfterGrace();
      }, timeoutMs);
    }
    proc.on('error', (e) => {
      finish(() => reject(e));
    });
    proc.on('close', (code) => {
      finish(() => {
        if (cancelled) reject(new Error(CANCELLED_MESSAGE));
        else resolve({ exitCode: code, tail: tail(), output: out, truncated, timedOut });
      });
    });
  });
}

/** round4 P2: make + both hardware operations share ONE in-server mutex — a
 *  pipelining MCP client must never run two link sessions (or a build
 *  against a flashing target) concurrently. */
let hardwareChain: Promise<unknown> = Promise.resolve();

export function serializeHardware<T>(fn: () => Promise<T>): Promise<T> {
  const run = hardwareChain.then(fn, fn);
  hardwareChain = run.catch(() => undefined);
  return run;
}

/** Per-project in-process serialization queue (0.4.1 R2-P2-2). */
const projectChains = new Map<string, Promise<unknown>>();

export function serializeProject<T>(projectRoot: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!projectRoot) return fn();
  const key = normalizeLockProjectRoot(projectRoot) ?? foldPathOnPlatform(path.resolve(projectRoot));
  const prev = projectChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  projectChains.set(key, tail);
  void tail.finally(() => {
    if (projectChains.get(key) === tail) projectChains.delete(key);
  });
  return run;
}

export const LINK_LOCK_TOOLS = new Set([
  'mrvc_flash',
  'mrvc_flash_all_wchlinks',
  'mrvc_power_off_reset',
  'mrvc_set_power_output',
  'mrvc_check_wchlink_firmware',
]);

export const SERIALIZED_TOOLS = new Set([
  ...LINK_LOCK_TOOLS,
  'mrvc_build',
  'mrvc_compile_file',
  'mrvc_delete_output',
  'mrvc_rename_project',
  'mrvc_switch_project_type',
  'mrvc_manage_configurations',
  'mrvc_repair_project',
  'mrvc_set_config_option',
  'mrvc_set_build_exclusion',
  'mrvc_add_linked_folder',
  'mrvc_change_linked_folder_target',
  'mrvc_remove_linked_folder',
  'mrvc_create_project',
]);

export const LINK_LOCK_PROBE_TOOLS = new Set([
  'mrvc_build',
  'mrvc_compile_file',
  'mrvc_delete_output',
  'mrvc_rename_project',
  'mrvc_switch_project_type',
  'mrvc_manage_configurations',
  'mrvc_repair_project',
  'mrvc_set_config_option',
  'mrvc_set_build_exclusion',
  'mrvc_add_linked_folder',
  'mrvc_change_linked_folder_target',
  'mrvc_remove_linked_folder',
]);

/** the JSON body of a failed tools/call: the message plus any structured
 *  fields the error carried */
export function toolErrorBody(e: unknown): Record<string, unknown> {
  const message = e instanceof Error ? e.message : String(e);
  const extra = (e as { extra?: unknown } | null)?.extra;
  const fields = extra && typeof extra === 'object' ? (extra as Record<string, unknown>) : {};
  return { ...fields, ok: false, error: message };
}

/** a tool-execution error in the MCP result shape */
export function toolErrorResult(extra: Record<string, unknown>): { content: Array<{ type: string; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: JSON.stringify(extra, null, 2) }], isError: true };
}
