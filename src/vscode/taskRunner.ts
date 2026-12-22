/**
 * Task-process plumbing shared by every short-lived MRVC task (flash/power
 * passes and the instant-completing "open with MRS" wrapper): resolve with
 * the exit code of THIS execution.
 *
 * Two races are handled here (round-11 P3-3 — the open-with wrapper used to
 * register its listener only after executeTask() resolved):
 *   - end events can arrive BEFORE executeTask() hands us the execution; they
 *     are buffered and matched by execution identity on resolution
 *   - a same-type task ending in that window must not settle this waiter with
 *     ITS exit code — matching is by identity, never by task type alone
 * A task whose executeTask() promise rejects resolves undefined (the caller
 * reports the failure).
 */
import * as vscode from 'vscode';

export interface WaitTaskProcessOptions {
  onStarted?: (exec: vscode.TaskExecution) => void;
  onStartFailed?: (err?: unknown) => void;
}

export interface CustomTaskRunHandlers {
  /** Optional parent abort signal (e.g. from CancellationToken) to abort the PTY run. */
  signal?: AbortSignal;
  /** Runs inside Pseudoterminal.open() with the active run's fresh writeln/signal; returns exit code (0 = ok). */
  run: (writeln: (text: string) => void, signal: AbortSignal) => Promise<number>;
  /** Invoked when the user/host closes the Pseudoterminal tab before the run completes. */
  onPtyClose?: () => void;
}

interface CustomTaskSlot {
  token: object;
  handlers: CustomTaskRunHandlers;
}

const activeCustomTaskRuns = new Map<string, CustomTaskSlot>();

/**
 * Create a `vscode.CustomExecution` that dispatches through a per-key active-run
 * slot rather than closing over per-invocation state.
 *
 * VS Code's Extension Host / TerminalTaskSystem may reuse a cached
 * `CustomExecution` callback when a dedicated task terminal is reused across
 * runs sharing the same `(type, definition, name, scope)` (e.g. `Download to
 * All` `[2/2]` followed by single `Download` on the same project). Dispatching
 * through `activeCustomTaskRuns` guarantees that even a reused callback runs
 * the CURRENT invocation's parameters, cancellation signal, and result sink.
 */
export function registerCustomTaskRun(
  key: string,
  handlers: CustomTaskRunHandlers
): { execution: vscode.CustomExecution; dispose: () => void } {
  const token = {};
  activeCustomTaskRuns.set(key, { token, handlers });
  const execution = new vscode.CustomExecution(async () => {
    const writeEmitter = new vscode.EventEmitter<string>();
    const closeEmitter = new vscode.EventEmitter<number>();
    const ptyAbort = new AbortController();
    let activeHandlers: CustomTaskRunHandlers | undefined;
    let onParentAbort: (() => void) | undefined;
    let finished = false;
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (onParentAbort) {
        activeHandlers?.signal?.removeEventListener('abort', onParentAbort);
        onParentAbort = undefined;
      }
      writeEmitter.dispose();
      closeEmitter.dispose();
    };
    const writeln = (text: string): void => {
      writeEmitter.fire(text.replace(/\r?\n/g, '\r\n') + '\r\n');
    };
    return {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => {
        const slot = activeCustomTaskRuns.get(key);
        if (!slot) {
          finished = true;
          writeln('MRVC: this task cannot be re-run directly; please trigger the action from MRVC.');
          closeEmitter.fire(1);
          cleanup();
          return;
        }
        activeHandlers = slot.handlers;
        onParentAbort = () => ptyAbort.abort();
        if (activeHandlers.signal?.aborted) ptyAbort.abort();
        else activeHandlers.signal?.addEventListener('abort', onParentAbort, { once: true });
        Promise.resolve()
          .then(() => activeHandlers!.run(writeln, ptyAbort.signal))
          .then(
            (exitCode) => {
              finished = true;
              closeEmitter.fire(typeof exitCode === 'number' ? exitCode : 0);
            },
            (e) => {
              finished = true;
              const msg = e instanceof Error ? e.message : String(e);
              writeln(`MRVC: task failed: ${msg}`);
              closeEmitter.fire(1);
            }
          )
          .finally(cleanup);
      },
      close: () => {
        if (!finished) {
          const h = activeHandlers ?? activeCustomTaskRuns.get(key)?.handlers;
          h?.onPtyClose?.();
        }
        ptyAbort.abort();
      },
    };
  });
  const dispose = (): void => {
    if (activeCustomTaskRuns.get(key)?.token === token) {
      activeCustomTaskRuns.delete(key);
    }
  };
  return { execution, dispose };
}

export function waitTaskProcess(
  task: vscode.Task,
  taskType: string,
  token?: vscode.CancellationToken,
  opts?: WaitTaskProcessOptions
): Promise<number | undefined> {
  return new Promise<number | undefined>((resolve) => {
    let settled = false;
    let exec: vscode.TaskExecution | undefined;
    let cancelRequested = token?.isCancellationRequested ?? false;
    let d: vscode.Disposable | undefined;
    let dTask: vscode.Disposable | undefined;
    let taskEndTimer: ReturnType<typeof setTimeout> | undefined;
    let tokenSub: vscode.Disposable | undefined;
    const early: Array<[vscode.TaskExecution, number | undefined]> = [];
    const earlyTaskEnd = new Set<vscode.TaskExecution>();
    const finish = (code: number | undefined): void => {
      if (settled) return;
      settled = true;
      if (taskEndTimer) {
        clearTimeout(taskEndTimer);
        taskEndTimer = undefined;
      }
      d?.dispose();
      dTask?.dispose();
      tokenSub?.dispose();
      resolve(code);
    };
    const scheduleTaskEndFallback = (): void => {
      if (settled || taskEndTimer) return;
      // VS Code normally fires onDidEndTaskProcess (with exitCode) before
      // onDidEndTask. If a task ends without emitting onDidEndTaskProcess
      // (e.g. terminal closed or ConPTY drop), settle cleanly with undefined
      // instead of hanging forever.
      taskEndTimer = setTimeout(() => finish(undefined), 50);
    };
    const terminate = (): void => {
      if (!exec) return; // executeTask() has not handed us the execution yet
      try {
        void Promise.resolve(exec.terminate()).catch(() => undefined);
      } catch {
        // terminate is best-effort; the process may already have exited
      }
    };
    try {
      d = vscode.tasks.onDidEndTaskProcess((e) => {
        if (settled || e.execution.task.definition.type !== taskType) return;
        if (!exec) {
          early.push([e.execution, e.exitCode]);
          return;
        }
        if (e.execution !== exec) return;
        finish(e.exitCode);
      });
      if (typeof vscode.tasks.onDidEndTask === 'function') {
        dTask = vscode.tasks.onDidEndTask((e) => {
          if (settled || e.execution.task.definition.type !== taskType) return;
          if (!exec) {
            earlyTaskEnd.add(e.execution);
            return;
          }
          if (e.execution !== exec) return;
          scheduleTaskEndFallback();
        });
      }
      tokenSub = token?.onCancellationRequested(() => {
        cancelRequested = true;
        terminate();
      });
    } catch (err) {
      // registering a listener failed (non-standard host/stub): behave like a
      // task that never started — report and settle so no caller (and no build
      // guard behind it) is left with a rejected or hung waiter
      try {
        opts?.onStartFailed?.(err);
      } catch {
        // callback error must not leave waitTaskProcess hung
      }
      finish(undefined);
      return;
    }
    try {
      vscode.tasks.executeTask(task).then(
        (e) => {
          // a non-conforming host/stub that resolves without an execution must
          // not leave the waiter (and any build guard behind it) hung forever
          if (!e) {
            try {
              opts?.onStartFailed?.(new Error('executeTask resolved without an execution'));
            } catch {
              // callback error must not leave waitTaskProcess hung
            }
            finish(undefined);
            return;
          }
          exec = e;
          try {
            opts?.onStarted?.(e);
          } catch {
            // a throwing onStarted callback must not leak listeners or hang the waiter
          }
          // cancellation may have been requested before executeTask resolved
          if (cancelRequested) terminate();
          const hit = early.find(([x]) => x === e);
          if (hit) finish(hit[1]);
          else if (earlyTaskEnd.has(e)) scheduleTaskEndFallback();
        },
        (err) => {
          // task never started — release listeners & settle even if onStartFailed throws (R14-P3-3)
          try {
            opts?.onStartFailed?.(err);
          } catch {
            // callback error must not leave waitTaskProcess hung or leak guards
          } finally {
            finish(undefined);
          }
        }
      );
    } catch (err) {
      try {
        opts?.onStartFailed?.(err);
      } catch {
        // callback error must not leave waitTaskProcess hung or leak guards
      } finally {
        finish(undefined);
      }
    }
  });
}
