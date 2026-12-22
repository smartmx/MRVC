/**
 * waitTaskProcess cancellation plumbing (out/vscode/taskRunner.js).
 *
 * The build/download progress notifications pass a CancellationToken down to
 * the task waiter; pressing Cancel must terminate THAT task execution, even
 * when the token fires before executeTask() has handed us the execution.
 * The vscode module is stubbed here (same pattern as webview-test.js) so the
 * two race windows can be exercised without a live VS Code host.
 */
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require_ = createRequire(import.meta.url);
const Module = require_('module');
const here = path.dirname(fileURLToPath(import.meta.url));
const DEVELOP_DIR = path.join(here, '..');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

const listeners = new Set();
const taskEndListeners = new Set();
const tasks = {
  onDidEndTaskProcess(cb) {
    listeners.add(cb);
    return { dispose: () => listeners.delete(cb) };
  },
  onDidEndTask(cb) {
    taskEndListeners.add(cb);
    return { dispose: () => taskEndListeners.delete(cb) };
  },
  executeTask: undefined,
};
const vscodeStub = { tasks };
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode-taskrunner-stub';
  return origResolve.call(this, request, ...args);
};
require_.cache['vscode-taskrunner-stub'] = {
  id: 'vscode-taskrunner-stub',
  filename: 'vscode-taskrunner-stub',
  loaded: true,
  exports: vscodeStub,
};
const { waitTaskProcess } = require_(path.join(DEVELOP_DIR, 'out', 'vscode', 'taskRunner.js'));

function fakeExec(type) {
  return {
    task: { definition: { type } },
    terminated: 0,
    terminate() {
      this.terminated++;
      return Promise.resolve();
    },
  };
}
function fireEnd(exec, exitCode) {
  for (const cb of [...listeners]) cb({ execution: exec, exitCode });
}
function fireTaskEnd(exec) {
  for (const cb of [...taskEndListeners]) cb({ execution: exec });
}

{
  // normal completion: the exit code is returned and no token is required
  const exec = fakeExec('mrvc-build');
  tasks.executeTask = () => Promise.resolve(exec);
  const p = waitTaskProcess({}, 'mrvc-build');
  await tick();
  fireEnd(exec, 0);
  check('normal: resolves with the task exit code', (await p) === 0);
  check('normal: end listener is released', listeners.size === 0);
}
{
  // cancel before executeTask() resolves: terminate once the execution exists
  let resolveExec;
  const exec = fakeExec('mrvc-flash');
  tasks.executeTask = () => new Promise((resolve) => (resolveExec = resolve));
  let cancel;
  let disposed = 0;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested(cb) {
      cancel = cb;
      return { dispose: () => disposed++ };
    },
  };
  const p = waitTaskProcess({}, 'mrvc-flash', token);
  cancel();
  check('cancel before start: nothing to terminate yet', exec.terminated === 0);
  resolveExec(exec);
  await tick();
  check('cancel before start: the execution is terminated on arrival', exec.terminated === 1);
  fireEnd(exec, undefined);
  check('cancel before start: resolves with no exit code', (await p) === undefined);
  check('cancel before start: token listener is released', disposed === 1);
}
{
  // cancel after the execution is known
  const exec = fakeExec('mrvc-build');
  tasks.executeTask = () => Promise.resolve(exec);
  let cancel;
  let disposed = 0;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested(cb) {
      cancel = cb;
      return { dispose: () => disposed++ };
    },
  };
  const p = waitTaskProcess({}, 'mrvc-build', token);
  await tick();
  cancel();
  check('cancel after start: terminates the running execution', exec.terminated === 1);
  fireEnd(exec, 1);
  check('cancel after start: the real exit code still settles the waiter', (await p) === 1);
  check('cancel after start: token listener is released', disposed === 1);
}
{
  // an already-cancelled token (progress opened after a quick Cancel)
  let resolveExec;
  const exec = fakeExec('mrvc-flash');
  tasks.executeTask = () => new Promise((resolve) => (resolveExec = resolve));
  const token = { isCancellationRequested: true, onCancellationRequested: () => ({ dispose() {} }) };
  const p = waitTaskProcess({}, 'mrvc-flash', token);
  resolveExec(exec);
  await tick();
  check('already cancelled: the fresh execution is terminated', exec.terminated === 1);
  fireEnd(exec, undefined);
  check('already cancelled: resolves without waiting for another cancel', (await p) === undefined);
}
{
  // executeTask() rejecting must not hang the progress notification (R10-nit-3: also verify onStartFailed)
  const rejectErr = new Error('task provider refused');
  let failedCalls = 0;
  let seenErr = null;
  tasks.executeTask = () => Promise.reject(rejectErr);
  const p = waitTaskProcess({}, 'mrvc-build', undefined, {
    onStartFailed: (err) => {
      failedCalls++;
      seenErr = err;
    },
  });
  check('never started: resolves undefined', (await p) === undefined);
  check('never started: onStartFailed called once with rejection error', failedCalls === 1 && seenErr === rejectErr);
  check('never started: the end listener is released', listeners.size === 0);
}
{
  // a same-type task that is NOT ours must not settle this waiter
  const ours = fakeExec('mrvc-build');
  const other = fakeExec('mrvc-build');
  tasks.executeTask = () => Promise.resolve(ours);
  const p = waitTaskProcess({}, 'mrvc-build');
  await tick();
  fireEnd(other, 7);
  check('foreign execution: ignored (identity matching)', listeners.size === 1);
  fireEnd(ours, 0);
  check('foreign execution: ours still settles with its own code', (await p) === 0);
}
{
  // fallback: onDidEndTask without onDidEndTaskProcess must not hang forever
  const exec = fakeExec('mrvc-tool');
  tasks.executeTask = () => Promise.resolve(exec);
  const p = waitTaskProcess({}, 'mrvc-tool');
  await tick();
  fireTaskEnd(exec);
  check('task-end fallback: settles with undefined when onDidEndTaskProcess never fires', (await p) === undefined);
  check('task-end fallback: all listeners are released', listeners.size === 0 && taskEndListeners.size === 0);
}
{
  // R9-P3-2: onStarted / onStartFailed hooks & early onDidEndTask before executeTask resolves
  let resolveExec;
  const exec = fakeExec('mrvc-build');
  tasks.executeTask = () => new Promise((resolve) => (resolveExec = resolve));
  let startedExec = null;
  const p = waitTaskProcess({}, 'mrvc-build', undefined, { onStarted: (e) => { startedExec = e; } });
  fireTaskEnd(exec); // arrived BEFORE executeTask resolved
  resolveExec(exec);
  check('early task-end fallback: settles with undefined and invokes onStarted', (await p) === undefined && startedExec === exec);
  check('early task-end fallback: all listeners are released', listeners.size === 0 && taskEndListeners.size === 0);

  let startFailed = false;
  tasks.executeTask = () => { throw new Error('sync start throw'); };
  const pSync = waitTaskProcess({}, 'mrvc-clean-all', undefined, { onStartFailed: () => { startFailed = true; } });
  check('sync executeTask throw: settles undefined and calls onStartFailed', (await pSync) === undefined && startFailed === true);
  check('sync executeTask throw: listeners released', listeners.size === 0 && taskEndListeners.size === 0);

  // R14-P3-3: throwing onStartFailed callback (async reject & sync throw) must still settle undefined and release listeners
  tasks.executeTask = () => Promise.reject(new Error('async start fail'));
  const pAsyncCbThrow = waitTaskProcess({}, 'mrvc-clean', undefined, {
    onStartFailed: () => { throw new Error('callback exploded'); },
  });
  check('R14-P3-3: async reject with throwing onStartFailed still settles undefined', (await pAsyncCbThrow) === undefined);
  check('R14-P3-3: async reject with throwing onStartFailed releases all listeners', listeners.size === 0 && taskEndListeners.size === 0);

  tasks.executeTask = () => { throw new Error('sync start fail'); };
  const pSyncCbThrow = waitTaskProcess({}, 'mrvc-clean', undefined, {
    onStartFailed: () => { throw new Error('sync callback exploded'); },
  });
  check('R14-P3-3: sync throw with throwing onStartFailed still settles undefined', (await pSyncCbThrow) === undefined);
  check('R14-P3-3: sync throw with throwing onStartFailed releases all listeners', listeners.size === 0 && taskEndListeners.size === 0);
}

{
  // a host/stub whose executeTask() resolves without an execution must not
  // leave the waiter (and any build guard behind it) hung
  let failedCalls = 0;
  tasks.executeTask = () => Promise.resolve(undefined);  const pUndef = waitTaskProcess({}, 'mrvc-build', undefined, {
    onStartFailed: () => {
      failedCalls++;
    },
  });
  // race with a timeout so a regression that hangs fails loudly instead of
  // letting Node exit 0 on an empty event loop
  const undefResult = await Promise.race([pUndef, new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 300))]);
  check('undefined execution: resolves undefined', undefResult === undefined);
  check('undefined execution: onStartFailed called once', failedCalls === 1);
  check('undefined execution: all listeners released', listeners.size === 0 && taskEndListeners.size === 0);
}
{
  // a throwing onStarted callback must not hang the waiter or leak listeners
  const exec = fakeExec('mrvc-build');
  tasks.executeTask = () => Promise.resolve(exec);
  const pThrow = waitTaskProcess({}, 'mrvc-build', undefined, {
    onStarted: () => {
      throw new Error('onStarted boom');
    },
  });
  await tick();
  fireEnd(exec, 3);
  const throwResult = await Promise.race([pThrow, new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 300))]);
  check('onStarted throws: waiter still settles with the real exit code', throwResult === 3);
  check('onStarted throws: all listeners released', listeners.size === 0 && taskEndListeners.size === 0);
}

{
  // a listener registration failure must settle like a task that never
  // started (onStartFailed + listeners released) instead of rejecting
  const origReg = tasks.onDidEndTaskProcess;
  tasks.onDidEndTaskProcess = () => {
    throw new Error('register boom');
  };
  let regCalls = 0;
  let regErr = null;
  try {
    tasks.executeTask = () => Promise.resolve(fakeExec('mrvc-build'));
    const pReg = waitTaskProcess({}, 'mrvc-build', undefined, {
      onStartFailed: (err) => {
        regCalls++;
        regErr = err;
      },
    });
    const regResult = await Promise.race([pReg, new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 300))]);
    check('listener registration throws: settles undefined and calls onStartFailed', regResult === undefined && regCalls === 1 && regErr instanceof Error);
    check('listener registration throws: no listeners left', listeners.size === 0 && taskEndListeners.size === 0);
  } finally {
    tasks.onDidEndTaskProcess = origReg;
  }
}

process.exit(failures ? 1 : 0);
