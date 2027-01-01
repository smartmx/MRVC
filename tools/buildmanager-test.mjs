/**
 * BuildManager guard lifecycle (round16 P2).
 *
 * A rebuild runs a clean task BEFORE the build task. The single-build guard
 * must cover the whole flow: a failed or cancelled clean, or a wrapper write
 * that throws, must release it — otherwise the project stays "already
 * building" until the window reloads. This test drives the REAL compiled
 * BuildManager with a task-API stub (no make, no VS Code host).
 */
import path from 'path';
import fs from 'fs';
import os from 'os';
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
let executed = [];
let messages = [];
let cleanMode = 'success'; // success | fail | hang
let lastExec = null; // the most recent task execution stub (release a hang)
let tokenSeq = 0;

function emitEnd(exec, exitCode) {
  for (const cb of [...listeners]) cb({ execution: exec, exitCode });
}
function makeToken() {
  let requested = false;
  const callbacks = [];
  return {
    id: ++tokenSeq,
    get isCancellationRequested() {
      return requested;
    },
    onCancellationRequested(cb) {
      callbacks.push(cb);
      return { dispose: () => callbacks.splice(callbacks.indexOf(cb) >>> 0, 1) };
    },
    cancel() {
      requested = true;
      for (const cb of [...callbacks]) cb();
    },
  };
}

class Task {
  constructor(definition, name, source, execution, problemMatchers) {
    this.definition = definition;
    this.name = name;
    this.source = source;
    this.execution = execution;
    this.problemMatchers = problemMatchers;
    this.group = undefined;
    this.presentationOptions = undefined;
  }
}
class ProcessExecution {
  constructor(command, args, options) {
    this.command = command;
    this.args = args;
    this.options = options;
  }
}
class EventEmitter {
  constructor() {
    this.listeners = [];
  }
  event(cb) {
    this.listeners.push(cb);
    return { dispose: () => this.listeners.splice(this.listeners.indexOf(cb) >>> 0, 1) };
  }
  fire(value) {
    for (const cb of [...this.listeners]) cb(value);
  }
  dispose() {
    this.listeners = [];
  }
}

// the build entries probe the cross-process link lock (round16 P3 #17):
// never let a real ~/.mrvc lock on this machine decide the test outcome
process.env.MRVC_LINK_LOCK_PATH = path.join(here, '..', '.scratch', 'buildmanager-guard', 'link-op.lock');

const settings = {
  'toolchain': 'auto',
  'build.parallelJobs': 1,
  'build.analysis': false,
};
const endOnlyListeners = new Set();
function emitEndOnly(execution) {
  for (const cb of [...endOnlyListeners]) cb({ execution });
}
const executedCommands = [];
const vscodeStub = {
  EventEmitter,
  ProcessExecution,
  Task,
  TaskGroup: { Build: 1, Test: 2 },
  TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
  TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
  ProgressLocation: { Notification: 15 },
  commands: {
    executeCommand: (cmd, ...args) => {
      executedCommands.push({ cmd, args });
      return Promise.resolve();
    },
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({
      get: (key, def) => (key in settings ? settings[key] : def),
      inspect: () => ({ defaultValue: undefined }),
    }),
  },
  window: {
    withProgress: (_opts, cb) => {
      const token = makeToken();
      return cb({ report() {} }, token);
    },
    showErrorMessage: (m) => {
      messages.push(String(m));
      return Promise.resolve(undefined);
    },
    showWarningMessage: (m) => {
      messages.push(String(m));
      return Promise.resolve(undefined);
    },
    showInformationMessage: (m) => {
      messages.push(String(m));
      return Promise.resolve(undefined);
    },
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  tasks: {
    onDidEndTaskProcess(cb) {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    },
    onDidEndTask(cb) {
      endOnlyListeners.add(cb);
      return { dispose: () => endOnlyListeners.delete(cb) };
    },
    executeTask: (task) => {
      const exec = {
        task,
        terminated: 0,
        pending: false,
        terminate() {
          this.terminated++;
          if (this.pending) {
            this.pending = false;
            queueMicrotask(() => emitEnd(exec, undefined));
          }
          return Promise.resolve();
        },
      };
      lastExec = exec;
      executed.push(task);
      // the batch-clean task type ("MRVC: Clean All", cleanOneInner) obeys the
      // same fail/hang script as the per-project clean: the guard test needs a
      // clean that stays in flight (round16 P2 #5)
      if (task.definition.type === 'mrvc-clean' || task.definition.type === 'mrvc-clean-all') {
        if (cleanMode === 'fail') queueMicrotask(() => emitEnd(exec, 1));
        else if (cleanMode === 'end-only') queueMicrotask(() => emitEndOnly(exec));
        else if (cleanMode === 'hang') exec.pending = true;
        else queueMicrotask(() => emitEnd(exec, 0));
      } else {
        queueMicrotask(() => emitEnd(exec, 0));
      }
      return Promise.resolve(exec);
    },
  },
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode-buildmanager-stub';
  return origResolve.call(this, request, ...args);
};
require_.cache['vscode-buildmanager-stub'] = {
  id: 'vscode-buildmanager-stub',
  filename: 'vscode-buildmanager-stub',
  loaded: true,
  exports: vscodeStub,
};

// stub the filesystem/toolchain seams BEFORE tasks.js resolves them
const projects = require_(path.join(DEVELOP_DIR, 'out', 'vscode', 'projects.js'));
projects.getInstall = () => ({ root: '/fake/mrs', makeBin: '/fake/mrs/bin', label: 'Fake MRS', resourcesDir: '/fake/res' });
const makefile = require_(path.join(DEVELOP_DIR, 'out', 'core', 'makefile.js'));
makefile.generateMakefiles = () => ({});
const toolchain = require_(path.join(DEVELOP_DIR, 'out', 'core', 'toolchain.js'));
toolchain.resolveMakeExe = () => '/fake/mrs/bin/make';
const buildLog = require_(path.join(DEVELOP_DIR, 'out', 'core', 'buildLog.js'));
buildLog.buildRecordFile = () => '/tmp/mrvc-build-record.txt';
const taskWrapper = require_(path.join(DEVELOP_DIR, 'out', 'core', 'taskWrapper.js'));
taskWrapper.writeBuildTaskWrapper = () => '/tmp/mrvc-build.cmd';
taskWrapper.writeCleanTaskWrapper = () => '/tmp/mrvc-clean.cmd';require_(path.join(DEVELOP_DIR, 'out', 'core', 'i18n.js')).setLanguage('en');

const { BuildManager, sanitizeParallelJobs, anyBuildActive } = require_(path.join(DEVELOP_DIR, 'out', 'vscode', 'tasks.js'));
const flash = require_(path.join(DEVELOP_DIR, 'out', 'vscode', 'flash.js'));
const outputHistory = require_(path.join(DEVELOP_DIR, 'out', 'core', 'outputHistory.js'));

// round37 P3: settings.json is user input — a string must never reach `-j`
check('parallelJobs: non-number falls back to automatic', sanitizeParallelJobs('8;rm -rf x', 7) === 7);
check('parallelJobs: zero/fraction/infinity fall back', sanitizeParallelJobs(0, 7) === 7 && sanitizeParallelJobs(2.5, 7) === 7 && sanitizeParallelJobs(Infinity, 7) === 7);
check('parallelJobs: positive integer kept and capped', sanitizeParallelJobs(12, 7) === 12 && sanitizeParallelJobs(999, 7) === 64);

const root = path.join(here, '..', '.scratch', 'buildmanager-guard');
const project = {
  root,
  projectName: 'GuardProbe',
  buildDir: path.join(root, 'obj'),
  cproject: {},
  kernel: false,
  toolchain: () => ({ dir: '/fake/mrs/toolchain', prefix: 'riscv-wch-elf-' }),
  reload() {},
};
const store = {
  active: project,
  all: [project],
  setActive(p) {
    this.active = p;
  },
  suspendTreeRefresh() {},
  resumeTreeRefresh() {},
  reloadActive() {},
  reloadActiveQuiet() {},
  reloadProjectQuiet() {},
};
const manager = new BuildManager(store);

function resetRunState() {
  executed = [];
  messages = [];
  cleanMode = 'success';
}
function hasAlreadyBuilding() {
  return messages.some((m) => m.toLowerCase().includes('already building'));
}
function cleanCount() {
  return executed.filter((t) => t.definition.type === 'mrvc-clean').length;
}

// 1. a failed clean releases the guard and the next rebuild starts a task
{
  resetRunState();
  cleanMode = 'fail';
  await manager.run('rebuild', project);
  check(
    'clean exit 1: the clean task ran, failed, and aborted before build',
    cleanCount() === 1 &&
      executed.filter((t) => t.definition.type === 'mrvc-build').length === 0 &&
      messages.some((m) => m.includes('clean failed') && m.includes('exit 1')),
    JSON.stringify({ executed: executed.map((t) => t.definition.type), messages })
  );
  check('clean exit 1: the guard is released', manager.buildInFlightForTests(root) === false);

  // R15-P3-12: end-only clean (onDidEndTask without exit code -> undefined) MUST abort single-project rebuild
  resetRunState();
  cleanMode = 'end-only';
  await manager.run('rebuild', project);
  check(
    'R15-P3-12: single-project rebuild aborts before build when clean ends without exit code (undefined -> exit unknown)',
    cleanCount() === 1 &&
      executed.filter((t) => t.definition.type === 'mrvc-build').length === 0 &&
      messages.some((m) => m.includes('clean failed') && m.includes('exit unknown')) &&
      manager.buildInFlightForTests(root) === false,
    JSON.stringify({ executed: executed.map((t) => t.definition.type), messages })
  );

  resetRunState();
  await manager.run('rebuild', project);
  check('clean exit 1: the second rebuild is not refused', !hasAlreadyBuilding());
  check('clean exit 1: the second rebuild runs clean + build', cleanCount() === 1 && executed.length === 2);
  check('clean exit 1: the guard is released again', manager.buildInFlightForTests(root) === false);
  // the task cwd must be the BUILD directory (where make runs — belt and
  // braces with the wrapper's own `cd`); the path fix itself lives in the
  // wrapper: its terminal copy absolute-izes the `../` diagnostic prefix,
  // which used to be resolved against the workspace folder, cancelling the
  // project folder segment and pointing every Problems entry at a file
  // outside the project (user report 2026-11-24)
  const buildExec = executed.find((t) => t.definition.type === 'mrvc-build').execution;
  check('cwd: the build task runs in the build directory', buildExec.options && buildExec.options.cwd === project.buildDir, String(buildExec.options && buildExec.options.cwd));
}

// 2. cancelling during the clean phase releases the guard
{
  resetRunState();
  cleanMode = 'hang';
  // capture the progress token without depending on the manager's internals
  let captured;
  const original = vscodeStub.window.withProgress;
  vscodeStub.window.withProgress = (opts, cb) => {
    const token = makeToken();
    captured = token;
    return cb({ report() {} }, token);
  };
  const first = manager.run('rebuild', project);
  await tick();
  check('cancel clean: the clean task started and is waiting', cleanCount() === 1);
  captured.cancel();
  await first;
  check('cancel clean: the guard is released', manager.buildInFlightForTests(root) === false);
  check('cancel clean: a cancellation message is shown', messages.some((m) => m.toLowerCase().includes('cancelled')));
  vscodeStub.window.withProgress = original;

  resetRunState();
  await manager.run('rebuild', project);
  check('cancel clean: the next rebuild is not refused', !hasAlreadyBuilding());
  check('cancel clean: the next rebuild runs clean + build', cleanCount() === 1 && executed.length === 2);
}

// 3. a wrapper write that throws releases the guard
{
  resetRunState();
  taskWrapper.writeCleanTaskWrapper = () => {
    throw new Error('wrapper write failed');
  };
  let threw = false;
  try {
    await manager.run('rebuild', project);
  } catch {
    threw = true;
  }
  check('wrapper throw: the rebuild rejects', threw);
  check('wrapper throw: no task started', executed.length === 0);
  check('wrapper throw: the guard is released', manager.buildInFlightForTests(root) === false);
  taskWrapper.writeCleanTaskWrapper = () => '/tmp/mrvc-clean.cmd';

  resetRunState();
  await manager.run('rebuild', project);
  check('wrapper throw: the next rebuild is not refused', !hasAlreadyBuilding());
  check('wrapper throw: the next rebuild runs clean + build', cleanCount() === 1 && executed.length === 2);
}

// 4. a wrapper/task construction failure in Build All releases the guard
{
  resetRunState();
  taskWrapper.writeBuildTaskWrapper = () => {
    throw new Error('batch wrapper write failed');
  };
  let threw = false;
  try {
    await manager.buildAll();
  } catch {
    threw = true;
  }
  check('buildAll wrapper throw: does not escape as a rejection', threw === false);
  check('buildAll wrapper throw: the guard is released', manager.buildInFlightForTests(root) === false);
  check('buildAll wrapper throw: the failure is summarized', messages.some((m) => m.includes('0/1 OK')));

  taskWrapper.writeBuildTaskWrapper = () => '/tmp/mrvc-build.cmd';
  resetRunState();
  await manager.buildAll();
  check('buildAll after throw: the next Build All is not refused', !messages.some((m) => m.toLowerCase().includes('build all already running')));
  check('buildAll after throw: a build-all task starts', executed.length === 1 && executed[0].definition.type === 'mrvc-build-all');
}

// 5. Clean All holds the per-project guard for its whole run (round16 P2 #5):
// a manual Build during the clean must be refused, not race `make` on obj/
{
  resetRunState();
  fs.mkdirSync(project.buildDir, { recursive: true });
  fs.writeFileSync(path.join(project.buildDir, 'makefile'), '# fixture\n');
  cleanMode = 'hang';
  const cleaning = manager.cleanAll();
  await tick();
  check(
    'cleanAll guard: the clean task is in flight and holds the project',
    executed.filter((t) => t.definition.type === 'mrvc-clean-all').length === 1 && manager.buildInFlightForTests(root) === true
  );
  check('cleanAll guard: the module-level registry reports the project active', anyBuildActive(root) === true);
  await manager.run('build', project);
  check('cleanAll guard: a manual Build during the clean is refused', hasAlreadyBuilding());
  check('cleanAll guard: no build task was started', executed.every((t) => t.definition.type !== 'mrvc-build'));
  emitEnd(lastExec, 0);
  await cleaning;
  check(
    'cleanAll guard: released after the clean ends',
    manager.buildInFlightForTests(root) === false && anyBuildActive(root) === false
  );
  fs.rmSync(project.buildDir, { recursive: true, force: true });
}

// 6. a clean-wrapper write failure inside Clean All settles as a per-project
// failure, the batch summary still runs and the guard is released (round16 P3 #89)
{
  resetRunState();
  fs.mkdirSync(project.buildDir, { recursive: true });
  fs.writeFileSync(path.join(project.buildDir, 'makefile'), '# fixture\n');
  taskWrapper.writeCleanTaskWrapper = () => {
    throw new Error('clean wrapper write failed');
  };
  let threw = false;
  try {
    await manager.cleanAll();
  } catch {
    threw = true;
  }
  check('cleanAll wrapper throw: does not reject', threw === false);
  check('cleanAll wrapper throw: the guard is released', manager.buildInFlightForTests(root) === false);
  check('cleanAll wrapper throw: the failure is summarized', messages.some((m) => m.includes('0/1 OK')));
  taskWrapper.writeCleanTaskWrapper = () => '/tmp/mrvc-clean.cmd';
  fs.rmSync(project.buildDir, { recursive: true, force: true });
}

// 7. rebuild pins buildDir before clean/reload so an external config switch
// mid-clean cannot split snapshot/record onto a different output dir (P3-1)
{
  resetRunState();
  const objDir = path.join(root, 'obj');
  const debugDir = path.join(root, 'Debug');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(objDir, { recursive: true });
  fs.mkdirSync(debugDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, 'main.o'), 'before-obj');
  fs.writeFileSync(path.join(debugDir, 'main.o'), 'before-debug');
  const origBuildDir = project.buildDir;
  const origGen = makefile.generateMakefiles;
  const origReload = store.reloadProjectQuiet;
  const origExec = vscodeStub.tasks.executeTask;
  const origSnap = outputHistory.snapshotExistingOutputs;
  let snapDir;
  project.buildDir = objDir;
  makefile.generateMakefiles = () => ({ outputs: ['main.o'] });
  store.reloadProjectQuiet = (p) => {
    // simulate external config switch discovered after the clean phase
    p.buildDir = debugDir;
  };
  outputHistory.snapshotExistingOutputs = (dir, rels) => {
    snapDir = dir;
    return origSnap(dir, rels);
  };
  vscodeStub.tasks.executeTask = (task) => {
    if (task.definition.type === 'mrvc-build') {
      // make runs in the original objDir and updates its output there
      fs.writeFileSync(path.join(objDir, 'main.o'), 'after-obj-rebuilt');
    }
    return origExec(task);
  };
  try {
    await manager.run('rebuild', project);
  } finally {
    project.buildDir = origBuildDir;
    makefile.generateMakefiles = origGen;
    store.reloadProjectQuiet = origReload;
    vscodeStub.tasks.executeTask = origExec;
    outputHistory.snapshotExistingOutputs = origSnap;
  }
  const { loadDirHistory } = require_(path.join(DEVELOP_DIR, 'out', 'core', 'outputHistory.js'));
  const objHist = loadDirHistory(root, fs.realpathSync.native(objDir));
  const dbgHist = loadDirHistory(root, fs.realpathSync.native(debugDir));
  check('rebuild pinned buildDir: snapshot uses the original build dir', snapDir === objDir);
  check('rebuild pinned buildDir: records output under the original build dir', objHist.files.has('main.o'));
  check('rebuild pinned buildDir: does not record under the post-reload dir', !dbgHist.files.has('main.o'));
  fs.rmSync(root, { recursive: true, force: true });
}

// 8. Build All pins buildDir before the make await: an external config reload
// during a member build must not move the task-end record to the new dir
{
  resetRunState();
  const objDir = path.join(root, 'obj');
  const debugDir = path.join(root, 'Debug');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(objDir, { recursive: true });
  fs.mkdirSync(debugDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, 'main.o'), 'before-obj');
  fs.writeFileSync(path.join(debugDir, 'main.o'), 'before-debug');
  const origGen = makefile.generateMakefiles;
  const origExec = vscodeStub.tasks.executeTask;
  project.buildDir = objDir;
  makefile.generateMakefiles = () => ({ outputs: ['main.o'] });
  vscodeStub.tasks.executeTask = (task) => {
    if (task.definition.type === 'mrvc-build-all') {
      // make runs in objDir; an external config switch reloads the project
      // before the end event reaches the manager
      fs.writeFileSync(path.join(objDir, 'main.o'), 'after-obj-rebuilt');
      project.buildDir = debugDir;
    }
    return origExec(task);
  };
  try {
    await manager.buildAll();
  } finally {
    project.buildDir = objDir;
    makefile.generateMakefiles = origGen;
    vscodeStub.tasks.executeTask = origExec;
  }
  const { loadDirHistory } = require_(path.join(DEVELOP_DIR, 'out', 'core', 'outputHistory.js'));
  const objHist = loadDirHistory(root, fs.realpathSync.native(objDir));
  const dbgHist = loadDirHistory(root, fs.realpathSync.native(debugDir));
  check('Build All pinned buildDir: records output under the original build dir', objHist.files.has('main.o'));
  check('Build All pinned buildDir: does not record under the post-reload dir', !dbgHist.files.has('main.o'));
  fs.rmSync(root, { recursive: true, force: true });
}

// 9. Build And Download pins the pre-build configuration/template state:
// a config switch during make must not redirect the download to another dir
{
  resetRunState();
  const objDir = path.join(root, 'obj');
  const debugDir = path.join(root, 'Debug');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(objDir, { recursive: true });
  fs.mkdirSync(debugDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, 'main.o'), 'before-obj');
  fs.writeFileSync(path.join(debugDir, 'main.o'), 'before-debug');
  const origGen = makefile.generateMakefiles;
  const origExec = vscodeStub.tasks.executeTask;
  const origReload = store.reloadProjectQuiet;
  const origDownload = flash.downloadProject;
  const origCp = project.cproject;
  const origTemplate = project.template ?? { values: {} };
  project.buildDir = objDir;
  project.template = origTemplate;
  let gotPin;
  makefile.generateMakefiles = () => ({ outputs: ['main.o'] });
  store.reloadProjectQuiet = (p) => {
    // external config switch discovered mid-build
    p.cproject = { switched: true };
    p.template = { values: { switched: '1' } };
    p.buildDir = debugDir;
  };
  vscodeStub.tasks.executeTask = (task) => {
    if (task.definition.type === 'mrvc-build') fs.writeFileSync(path.join(objDir, 'main.o'), 'after-obj-rebuilt');
    return origExec(task);
  };
  flash.downloadProject = async (_store, _project, _token, pin) => {
    gotPin = pin;
    return true;
  };
  try {
    await manager.run('build', project, { andDownload: true });
  } finally {
    project.buildDir = objDir;
    project.cproject = origCp;
    project.template = origTemplate;
    makefile.generateMakefiles = origGen;
    store.reloadProjectQuiet = origReload;
    vscodeStub.tasks.executeTask = origExec;
    flash.downloadProject = origDownload;
  }
  check(
    'Build And Download pins the pre-build cproject/template',
    gotPin && gotPin.cproject === origCp && gotPin.template === origTemplate
  );
  const { loadDirHistory } = require_(path.join(DEVELOP_DIR, 'out', 'core', 'outputHistory.js'));
  const objHist = loadDirHistory(root, fs.realpathSync.native(objDir));
  check('Build And Download records output under the pinned build dir', objHist.files.has('main.o'));
  fs.rmSync(root, { recursive: true, force: true });
}

// 8. R12-P3-9 / R12-P3-7 / R12-nit-1 / R13-P3-9 / R13-P3-10 / R13-P3-11 / R13-nit-7:
//    public BuildManager entries (run build/clean/rebuild, buildAndDownload, buildAll, cleanAll,
//    compileFile) report start failures via dedicated localized templates, preserve Error/string/
//    plain-object reasons, survive null-prototype/throwing-toString rejections, enforce abort
//    semantics, and release guards.
{
  const i18n = require_(path.join(DEVELOP_DIR, 'out', 'core', 'i18n.js'));
  const makefile = require_(path.join(DEVELOP_DIR, 'out', 'core', 'makefile.js'));
  const origExec = vscodeStub.tasks.executeTask;
  const origGen = makefile.generateMakefiles;
  const origChannel = vscodeStub.window.createOutputChannel;
  const origDownload = flash.downloadProject;
  const chanLines = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-bm-r12-'));
  const objDir = path.join(root, 'obj');
  const srcDir = path.join(root, 'User');
  fs.mkdirSync(objDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, 'makefile'), 'clean:\n\t@true\n');
  const mainC = path.join(srcDir, 'main.c');
  fs.writeFileSync(mainC, 'int main(void) { return 0; }\n');
  const proj = {
    projectName: 'r12-start-fail',
    root,
    buildDir: objDir,
    hexPath: path.join(objDir, 'r12-start-fail.hex'),
    cproject: {
      projectRoot: root,
      configName: 'obj',
      targetName: 'r12-start-fail',
      outputPrefix: '',
      configurationNames: ['obj'],
      hasCpp: false,
      linkedFolders: [],
      sourceEntries: [],
    },
    template: { values: {} },
    toolchain: () => ({ id: 'gcc12', dir: '/fake/tc', prefix: 'riscv-none-embed-' }),
    logicPathOf: (p) => path.relative(root, p).replace(/\\/g, '/'),
    reload() {},
  };
  makefile.generateMakefiles = () => ({ outputs: [] });
  vscodeStub.window.createOutputChannel = () => ({ appendLine(l) { chanLines.push(l); }, show() {}, dispose() {} });
  const prevAll = store.all;
  const prevBatchChannel = manager.buildAllChannel;
  manager.buildAllChannel = undefined;
  store.all = [proj];
  try {
    // (a) run('build') under zh-cn with non-Error string rejection -> exact param order + localized '编译'
    messages.length = 0;
    i18n.setLanguage('zh-cn');
    vscodeStub.tasks.executeTask = () => Promise.reject('STRING_BUILD_START');
    await manager.run('build', proj);
    check(
      'R12-P3-9 / R13-P3-11: run("build") zh-cn renders exact localized action ("编译") and param order with string reason',
      messages.length === 1 &&
        messages[0].includes('启动工程“r12-start-fail”的 编译 任务失败：STRING_BUILD_START') &&
        !manager.isBuilding(root)
    );

    // (b) run('clean') under zh-cn with plain object {message, code} -> R13-P3-9 + R13-P3-10 ('清理', no [object Object])
    messages.length = 0;
    i18n.setLanguage('zh-cn');
    vscodeStub.tasks.executeTask = () => Promise.reject({ message: 'OBJ_CLEAN_REASON', code: 42 });
    await manager.run('clean', proj);
    check(
      'R13-P3-9 / R13-P3-10: run("clean") zh-cn localizes action ("清理") and extracts plain-object message (no [object Object])',
      messages.length === 1 &&
        messages[0].includes('启动工程“r12-start-fail”的 清理 任务失败：OBJ_CLEAN_REASON') &&
        !messages[0].includes('[object Object]') &&
        !manager.isBuilding(root)
    );

    // (c) run('rebuild') clean reject -> rebuildCleanStartFailed, aborts without starting build task
    messages.length = 0;
    i18n.setLanguage('en');
    let buildStartedOnCleanFail = 0;
    vscodeStub.tasks.executeTask = (task) => {
      if (task.definition.type === 'mrvc-clean') return Promise.reject(new Error('REBUILD_CLEAN_BOOM'));
      if (task.definition.type === 'mrvc-build') buildStartedOnCleanFail++;
      return origExec(task);
    };
    await manager.run('rebuild', proj);
    check(
      'R12-P3-9 / R13-P3-11: run("rebuild") clean reject reports rebuildCleanStartFailed, aborts build task, and releases guard',
      buildStartedOnCleanFail === 0 &&
        messages.length === 1 &&
        /clean task failed to start/i.test(messages[0]) &&
        /rebuild aborted/i.test(messages[0]) &&
        messages[0].includes('REBUILD_CLEAN_BOOM') &&
        !/\(exit /i.test(messages[0]) &&
        !manager.isBuilding(root)
    );

    // (d) run('rebuild') build-phase reject under zh-cn with Object.create(null) -> R13-P3-10 ('重建') + R13-nit-7 (no TypeError)
    messages.length = 0;
    i18n.setLanguage('zh-cn');
    vscodeStub.tasks.executeTask = (task) =>
      task.definition.type === 'mrvc-build' ? Promise.reject(Object.create(null)) : origExec(task);
    await manager.run('rebuild', proj);
    check(
      'R13-P3-10 / R13-nit-7: run("rebuild") build reject localizes "重建" and handles Object.create(null) without throwing',
      messages.length === 1 &&
        messages[0].includes('启动工程“r12-start-fail”的 重建 任务失败：任务启动失败') &&
        !manager.isBuilding(root)
    );

    // (d2) throwing toString(), empty {}, revoked Proxy, throwing-getPrototypeOf Proxy, .reason/.error, JSON fallback, empty/whitespace, circular -> R13-P3-9 / R14-P3-3 / R14-nit-4
    messages.length = 0;
    const revBm = Proxy.revocable({}, {});
    revBm.revoke();
    const trapProto = new Proxy({}, { getPrototypeOf() { throw new Error('proto trap'); } });
    const circ = {};
    circ.self = circ;
    const getterFallback = { get message() { throw new Error('getter boom'); }, reason: 'FALLBACK_REASON' };
    vscodeStub.tasks.executeTask = () => Promise.reject({ toString() { throw new Error('toString boom'); } });
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject({});
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject(revBm.proxy);
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject(trapProto);
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject('');
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject('   ');
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject(circ);
    await manager.run('build', proj);
    const defaultFallbacksOk =
      messages.length === 7 &&
      messages.every((m) => m.includes('任务启动失败') && !m.includes('[object Object]'));

    messages.length = 0;
    vscodeStub.tasks.executeTask = () => Promise.reject({ reason: 'REASON_FIELD_VAL' });
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject({ error: 'ERROR_FIELD_VAL' });
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject({ code: 42, detail: 'X' });
    await manager.run('build', proj);
    vscodeStub.tasks.executeTask = () => Promise.reject(getterFallback);
    await manager.run('build', proj);
    const structuredExtractOk =
      messages.length === 4 &&
      messages[0].includes('REASON_FIELD_VAL') &&
      messages[1].includes('ERROR_FIELD_VAL') &&
      messages[2].includes('{"code":42,"detail":"X"}') &&
      messages[3].includes('FALLBACK_REASON');

    check(
      'R13-P3-9 / R14-P3-3 / R14-nit-4: Proxy/empty/circular fall back cleanly; .reason/.error/JSON/getter-fallback extract real reasons',
      defaultFallbacksOk && structuredExtractOk && !manager.isBuilding(root)
    );

    // (e) buildAndDownload build reject -> buildStartFailedNoDownload, 1 message only, downloadProject NOT called
    messages.length = 0;
    i18n.setLanguage('en');
    let dlCalls = 0;
    flash.downloadProject = async () => {
      dlCalls++;
      return true;
    };
    vscodeStub.tasks.executeTask = () => Promise.reject(new Error('DL_BUILD_START_BOOM'));
    await manager.buildAndDownload(proj);
    check(
      'R12-P3-9 / R13-P3-11: buildAndDownload reject reports dedicated buildStartFailedNoDownload (1 error, download skipped, 0 downloads)',
      dlCalls === 0 &&
        messages.length === 1 &&
        /failed to start/i.test(messages[0]) &&
        /download skipped/i.test(messages[0]) &&
        messages[0].includes('DL_BUILD_START_BOOM') &&
        !/exit code/i.test(messages[0]) &&
        !manager.isBuilding(root)
    );

    // (f) cleanAll & buildAll under zh-cn with null + plain-object rejection -> localized default + guard released
    chanLines.length = 0;
    i18n.setLanguage('zh-cn');
    vscodeStub.tasks.executeTask = () => Promise.reject(null);
    await manager.cleanAll();
    const guardAfterCleanAll = manager.isBuilding(root) || anyBuildActive(root);
    await manager.buildAll();
    const guardAfterBuildAll = manager.isBuilding(root) || anyBuildActive(root);
    vscodeStub.tasks.executeTask = () => Promise.reject({ message: 'BATCH_OBJ_REASON' });
    await manager.buildAll();
    check(
      'R12-P3-7 / R13-P3-9 / R13-P3-11: cleanAll & buildAll use localized default on null, extract object message, and release guards',
      chanLines.filter((l) => /\[FAIL\]/.test(l) && l.includes('任务启动失败') && !l.includes('task failed to start')).length >= 2 &&
        chanLines.some((l) => /\[FAIL\]/.test(l) && l.includes('BATCH_OBJ_REASON') && !l.includes('[object Object]')) &&
        !guardAfterCleanAll &&
        !guardAfterBuildAll &&
        !manager.isBuilding(root) &&
        !anyBuildActive(root)
    );

    // (f2) R14-P3-7: public rebuildAll (rebuildOne clean fail aborts without running build), buildSolution & cleanSolution (correct workers + empty members)
    i18n.setLanguage('en');
    chanLines.length = 0;
    let rebAllCleanCalls = 0;
    let rebAllBuildCalls = 0;
    vscodeStub.tasks.executeTask = (task) => {
      if (task.definition.type === 'mrvc-clean-all' || task.definition.type === 'mrvc-clean') {
        rebAllCleanCalls++;
        return Promise.reject(new Error('REBALL_CLEAN_BOOM'));
      }
      if (task.definition.type === 'mrvc-build-all' || task.definition.type === 'mrvc-build') {
        rebAllBuildCalls++;
      }
      return origExec(task);
    };
    await manager.rebuildAll();
    const rebuildAllOk =
      rebAllCleanCalls === 1 &&
      rebAllBuildCalls === 0 &&
      chanLines.some((l) => /\[FAIL\]/.test(l) && /REBALL_CLEAN_BOOM/.test(l)) &&
      !manager.isBuilding(root) &&
      !anyBuildActive(root);

    // buildSolution: runs ONLY build worker; empty members shows error & runs 0 tasks
    const solTypesBuild = [];
    messages.length = 0;
    vscodeStub.tasks.executeTask = (task) => {
      solTypesBuild.push(task.definition.type);
      return origExec(task);
    };
    await manager.buildSolution({ name: 'EmptySol', members: [] });
    const emptyBuildSolOk = solTypesBuild.length === 0 && messages.some((m) => /EmptySol/.test(m));
    messages.length = 0;
    await manager.buildSolution({ name: 'MySol', members: [proj] });
    const buildSolOk =
      solTypesBuild.length === 1 &&
      /build/.test(solTypesBuild[0]) &&
      !manager.isBuilding(root) &&
      !anyBuildActive(root);

    // cleanSolution: runs ONLY clean worker; empty members shows error & runs 0 tasks
    const solTypesClean = [];
    messages.length = 0;
    vscodeStub.tasks.executeTask = (task) => {
      solTypesClean.push(task.definition.type);
      return origExec(task);
    };
    await manager.cleanSolution({ name: 'EmptyCleanSol', members: [] });
    const emptyCleanSolOk = solTypesClean.length === 0 && messages.some((m) => /EmptyCleanSol/.test(m));
    messages.length = 0;
    await manager.cleanSolution({ name: 'MySol', members: [proj] });
    const cleanSolOk =
      solTypesClean.length === 1 &&
      /clean/.test(solTypesClean[0]) &&
      !manager.isBuilding(root) &&
      !anyBuildActive(root);

    check(
      'R14-P3-7: rebuildAll aborts build on clean start fail; buildSolution & cleanSolution dispatch dedicated workers, handle empty members, and release guards',
      rebuildAllOk && emptyBuildSolOk && buildSolOk && emptyCleanSolOk && cleanSolOk
    );

    // (g) compileFile public entry -> R13-P3-10: Error (en), string (zh), null (zh) use compileFileStartFailed + release guard
    i18n.setLanguage('en');
    messages.length = 0;
    vscodeStub.tasks.executeTask = () => Promise.reject(new Error('CF_START_ERR'));
    await manager.compileFile({ project: proj, fsPath: mainC });
    const cfEnOk =
      messages.length === 1 &&
      messages[0].includes('compile task for "main.c" failed to start (CF_START_ERR)') &&
      !/exit /i.test(messages[0]) &&
      !manager.isBuilding(root);

    i18n.setLanguage('zh-cn');
    messages.length = 0;
    vscodeStub.tasks.executeTask = () => Promise.reject('CF_STR_ERR');
    await manager.compileFile({ project: proj, fsPath: mainC });
    const cfZhStrOk =
      messages.length === 1 &&
      messages[0].includes('文件“main.c”的编译任务启动失败（CF_STR_ERR）') &&
      !/退出码/.test(messages[0]) &&
      !manager.isBuilding(root);

    messages.length = 0;
    vscodeStub.tasks.executeTask = () => Promise.reject(null);
    await manager.compileFile({ project: proj, fsPath: mainC });
    const cfZhNullOk =
      messages.length === 1 &&
      messages[0].includes('文件“main.c”的编译任务启动失败（任务启动失败）') &&
      !manager.isBuilding(root);

    check(
      'R13-P3-10: compileFile start rejections (Error/string/null, en/zh-cn) surface compileFileStartFailed and release guard',
      cfEnOk && cfZhStrOk && cfZhNullOk
    );

    // (h) Missing configured toolchain prompt on compile: aborts compile, shows reminder
    // with "Open Project Properties" button, clicking opens mrvc.configure on page:'target';
    // clean is NOT blocked; setting-sourced missing toolchain also offers Settings;
    // installing the toolchain mid-session re-probes via refreshInstallCache and succeeds.
    {
      const origGetInst = projects.getInstall;
      const origShowWarn = vscodeStub.window.showWarningMessage;
      const prevTcSetting = settings['toolchain'];
      let nextWarnPick = null;
      const warnCalls = [];
      vscodeStub.window.showWarningMessage = (m, ...btns) => {
        messages.push(String(m));
        warnCalls.push({ message: String(m), buttons: btns });
        const chosen = typeof nextWarnPick === 'function' ? nextWarnPick(btns) : nextWarnPick;
        return Promise.resolve(chosen);
      };
      vscodeStub.tasks.executeTask = origExec;
      const tcRoot = path.join(root, 'fake-mrs-tc');
      const gcc15Bin = path.join(tcRoot, 'GCC15', 'bin');
      const gcc12Bin = path.join(tcRoot, 'GCC12', 'bin');
      fs.mkdirSync(gcc15Bin, { recursive: true });
      const gccSuffix = process.platform === 'win32' ? '.exe' : '';
      const gcc15Exe = path.join(gcc15Bin, 'riscv32-wch-elf-gcc');
      fs.writeFileSync(gcc15Exe + gccSuffix, '');
      const gcc15Info = { name: 'GCC15', dir: path.join(tcRoot, 'GCC15'), compilerC: gcc15Exe, prefix: 'riscv32-wch-elf-' };
      let installedList = [gcc15Info];
      projects.getInstall = () => ({
        root: tcRoot,
        makeBin: '/fake/mrs/bin',
        label: 'Fake MRS 3.2',
        resourcesDir: tcRoot,
        toolchains: installedList,
      });
      const projNeed12 = {
        ...proj,
        cproject: {
          ...proj.cproject,
          rvGccVersion: '12',
          storedPrefix: 'riscv-wch-elf-',
        },
        expireToolchainMemo() {},
      };
      try {
        // 1. Build with GCC12 missing -> aborts, warns in zh-cn, clicking button opens Project Properties on 'target'
        i18n.setLanguage('zh-cn');
        settings['toolchain'] = 'auto';
        executed.length = 0;
        warnCalls.length = 0;
        executedCommands.length = 0;
        nextWarnPick = (btns) => btns[0];
        await manager.run('build', projNeed12);
        await tick();
        const buildWarnOk =
          executed.length === 0 &&
          warnCalls.length === 1 &&
          warnCalls[0].message.includes('GCC12') &&
          warnCalls[0].message.includes('GCC15') &&
          warnCalls[0].buttons[0] === '打开工程属性' &&
          executedCommands.length === 1 &&
          executedCommands[0].cmd === 'mrvc.configure' &&
          executedCommands[0].args[0]?.project === projNeed12 &&
          executedCommands[0].args[0]?.page === 'target';

        // 2. Clean with GCC12 missing -> NOT blocked by missing toolchain
        fs.mkdirSync(projNeed12.buildDir, { recursive: true });
        fs.writeFileSync(path.join(projNeed12.buildDir, 'makefile'), '# ok\n');
        executed.length = 0;
        warnCalls.length = 0;
        await manager.run('clean', projNeed12);
        const cleanNotBlockedOk = executed.length === 1 && warnCalls.length === 0;

        // 3. compileFile with GCC12 missing -> aborts & opens Project Properties on click
        i18n.setLanguage('en');
        executed.length = 0;
        warnCalls.length = 0;
        executedCommands.length = 0;
        nextWarnPick = (btns) => btns[0];
        await manager.compileFile({ project: projNeed12, fsPath: mainC });
        await tick();
        const cfMissingOk =
          executed.length === 0 &&
          warnCalls.length === 1 &&
          warnCalls[0].message.includes('GCC12') &&
          warnCalls[0].buttons[0] === 'Open Project Properties' &&
          executedCommands[0]?.cmd === 'mrvc.configure' &&
          executedCommands[0]?.args[0]?.page === 'target';

        // 4. Setting mrvc.toolchain = 'GCC8' (not installed) -> offers BOTH Project Properties & Toolchain Settings
        settings['toolchain'] = 'GCC8';
        executed.length = 0;
        warnCalls.length = 0;
        executedCommands.length = 0;
        nextWarnPick = (btns) => btns[1];
        await manager.run('build', projNeed12);
        await tick();
        const settingMissingOk =
          executed.length === 0 &&
          warnCalls.length === 1 &&
          warnCalls[0].message.includes('GCC8') &&
          warnCalls[0].buttons.includes('Open Project Properties') &&
          warnCalls[0].buttons.includes('Open Toolchain Settings') &&
          executedCommands[0]?.cmd === 'workbench.action.openSettings' &&
          executedCommands[0]?.args[0] === 'mrvc.toolchain';

        // 5. buildAll with missing GCC12 -> fails member cleanly and offers Open Project Properties on batch toast
        settings['toolchain'] = 'auto';
        store.all = [projNeed12];
        executed.length = 0;
        warnCalls.length = 0;
        executedCommands.length = 0;
        nextWarnPick = (btns) => btns[0];
        await manager.buildAll();
        await tick();
        const batchMissingOk =
          executed.length === 0 &&
          warnCalls.length === 1 &&
          warnCalls[0].buttons[0] === 'Open Project Properties' &&
          executedCommands[0]?.cmd === 'mrvc.configure' &&
          executedCommands[0]?.args[0]?.project === projNeed12;

        // 5b. rebuildAll with missing GCC12 -> the clean phase must NOT run for a project that cannot build
        executed.length = 0;
        warnCalls.length = 0;
        executedCommands.length = 0;
        nextWarnPick = (btns) => btns[0];
        await manager.rebuildAll();
        await tick();
        const rebuildAllMissingOk =
          executed.length === 0 &&
          warnCalls.length === 1 &&
          warnCalls[0].buttons[0] === 'Open Project Properties' &&
          executedCommands[0]?.cmd === 'mrvc.configure' &&
          executedCommands[0]?.args[0]?.project === projNeed12 &&
          executedCommands[0]?.args[0]?.page === 'target';

        // 6. Installing GCC12 mid-session: the first probe still misses, refreshInstallCache()
        //    swaps in the re-probed install and expireToolchainMemo() drops the memo -> build proceeds
        fs.mkdirSync(gcc12Bin, { recursive: true });
        const gcc12Exe = path.join(gcc12Bin, 'riscv-wch-elf-gcc');
        fs.writeFileSync(gcc12Exe + gccSuffix, '');
        const origRefresh = projects.refreshInstallCache;
        let refreshed = 0;
        let expired = 0;
        projects.refreshInstallCache = () => {
          refreshed++;
          installedList = [gcc15Info, { name: 'GCC12', dir: path.join(tcRoot, 'GCC12'), compilerC: gcc12Exe, prefix: 'riscv-wch-elf-' }];
          origRefresh();
        };
        projNeed12.expireToolchainMemo = () => {
          expired++;
        };
        executed.length = 0;
        warnCalls.length = 0;
        try {
          await manager.run('build', projNeed12);
        } finally {
          projects.refreshInstallCache = origRefresh;
        }
        const recoveredBuildOk = refreshed === 1 && expired === 1 && executed.length === 1 && warnCalls.length === 0;

        check(
          'missing-toolchain prompt: build/compileFile/setting/buildAll/rebuildAll warn and open Project Properties on target page; clean is unaffected; rebuildAll skips clean; newly installed toolchain re-probes and builds immediately',
          buildWarnOk && cleanNotBlockedOk && cfMissingOk && settingMissingOk && batchMissingOk && rebuildAllMissingOk && recoveredBuildOk
        );

        // R3-P2-1: sibling MrsProject.toolchain memo must invalidate automatically when
        // install.toolchains gains a newly installed toolchain (even when only the first
        // project called expireToolchainMemo and install.root stayed identical).
        {
          const sibDir = path.join(root, 'SiblingNeed12');
          fs.mkdirSync(sibDir, { recursive: true });
          fs.writeFileSync(path.join(sibDir, 'SiblingNeed12.wvproj'), '<project/>');
          fs.writeFileSync(path.join(sibDir, '.project'), '<?xml version="1.0"?><projectDescription><name>SiblingNeed12</name></projectDescription>');
          fs.writeFileSync(
            path.join(sibDir, '.cproject'),
            '<?xml version="1.0"?><cproject><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain>' +
              '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc" value="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.12" valueType="enumerated"/>' +
              '</toolChain></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></cproject>'
          );
          const sibProj = new projects.MrsProject(sibDir);
          const inst15Only = { root: tcRoot, flavor: 'mrs3', label: 'MRS3', makeBin: '', toolchains: [gcc15Info] };
          const inst15And12 = {
            root: tcRoot,
            flavor: 'mrs3',
            label: 'MRS3',
            makeBin: '',
            toolchains: [gcc15Info, { name: 'GCC12', dir: path.join(tcRoot, 'GCC12'), compilerC: gcc12Exe, prefix: 'riscv-wch-elf-' }],
          };
          const beforeTc = sibProj.toolchain(inst15Only, 'auto');
          // Do NOT call sibProj.expireToolchainMemo() — simulate sibling project after another project triggered refreshInstallCache()
          const afterTc = sibProj.toolchain(inst15And12, 'auto');
          check(
            'R3-P2-1: sibling MrsProject.toolchain memo invalidates when install.toolchains changes under same install.root',
            beforeTc?.name === 'GCC15' && afterTc?.name === 'GCC12',
            JSON.stringify({ before: beforeTc?.name, after: afterTc?.name })
          );

          // R20-P3-15: classic layout `status:2` pre-listed toolchain (same `install.toolchains` array,
          // binary appears on disk later) invalidates MrsProject.toolchain memo without reload or expireToolchainMemo.
          const classic12Bin = path.join(tcRoot, 'ClassicGCC12', 'bin');
          const classic12Exe = path.join(classic12Bin, 'riscv-wch-elf-gcc');
          const classicInst = {
            root: tcRoot,
            flavor: 'mrs3',
            label: 'ClassicMRS3',
            makeBin: '',
            toolchains: [
              gcc15Info,
              { name: 'GCC12', dir: path.join(tcRoot, 'ClassicGCC12'), compilerC: classic12Exe, prefix: 'riscv-wch-elf-' },
            ],
          };
          const classicBefore = sibProj.toolchain(classicInst, 'auto');
          fs.mkdirSync(classic12Bin, { recursive: true });
          fs.writeFileSync(classic12Exe + gccSuffix, '');
          const classicAfter = sibProj.toolchain(classicInst, 'auto');
          check(
            'R20-P3-15: classic status:2 pre-listed toolchain invalidates memo automatically once compiler binary appears on disk',
            classicBefore?.name === 'GCC15' && classicAfter?.name === 'GCC12',
            JSON.stringify({ classicBefore: classicBefore?.name, classicAfter: classicAfter?.name })
          );

          // R20-P3-16 / R20-P3-19: external on-disk `.cproject` edit (same byte length: `.15` -> `.12`)
          // ahead of file watcher is caught BEFORE clean in rebuildAll AND before makefile gen in run('build') / compileFile.
          const extDir = path.join(root, 'ExtMutProj');
          fs.mkdirSync(path.join(extDir, 'obj'), { recursive: true });
          fs.writeFileSync(path.join(extDir, 'ExtMutProj.wvproj'), '<project/>');
          fs.writeFileSync(path.join(extDir, '.project'), '<?xml version="1.0"?><projectDescription><name>ExtMutProj</name></projectDescription>');
          const extCprojXml = (ver) =>
            '<?xml version="1.0"?><cproject><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain>' +
            `<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc" value="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.${ver}" valueType="enumerated"/>` +
            '</toolChain></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></cproject>';
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('15'));
          fs.writeFileSync(path.join(extDir, 'obj', 'makefile'), 'clean:\n\t@echo clean\n');
          fs.writeFileSync(path.join(extDir, 'main.c'), 'int main(){return 0;}\n');
          const extProj = new projects.MrsProject(extDir);
          // Only GCC15 installed
          installedList = [gcc15Info];
          // Externally mutate `.cproject` on disk to rvGcc=12 WITHOUT calling extProj.reload()
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('12'));
          settings['toolchain'] = 'auto';
          store.all = [extProj];
          executed.length = 0;
          warnCalls.length = 0;
          await manager.rebuildAll();
          const p316Ok = executed.length === 0 && warnCalls.length === 1;
          // Reload back to 15, then mutate on disk to 12 again for single-project build & compileFile (R20-P3-19)
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('15'));
          extProj.reload();
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('12'));
          executed.length = 0;
          warnCalls.length = 0;
          await manager.run('build', extProj);
          const p319BuildOk = executed.length === 0 && warnCalls.length === 1 && warnCalls[0].message.includes('GCC12');
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('15'));
          extProj.reload();
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('12'));
          executed.length = 0;
          warnCalls.length = 0;
          await manager.compileFile({ project: extProj, fsPath: path.join(extDir, 'main.c') });
          const p319CfOk = executed.length === 0 && warnCalls.length === 1 && warnCalls[0].message.includes('GCC12');
          check(
            'R20-P3-16 / R20-P3-19: external .cproject edit (.15 -> .12) ahead of watcher is caught before clean in rebuildAll and before build/compileFile',
            p316Ok && p319BuildOk && p319CfOk,
            JSON.stringify({ p316Ok, p319BuildOk, p319CfOk })
          );

          // R20-P3-19 follow-up: an external build-exclusion edit ahead of the watcher must be
          // honoured by compileFile's pre-checks (they must run on the live .cproject, not the stale cache)
          const extCprojExcl = (excl) =>
            extCprojXml('15').replace(
              '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>',
              `<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""${excl ? ' excluding="main.c"' : ''}/></sourceEntries>`
            );
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojExcl(false));
          extProj.reload();
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojExcl(true));
          executed.length = 0;
          warnCalls.length = 0;
          messages.length = 0;
          await manager.compileFile({ project: extProj, fsPath: path.join(extDir, 'main.c') });
          const exclLiveOk =
            executed.length === 0 && messages.length === 1 && /excluded from the build/i.test(String(messages[0]));
          check(
            'R20-P3-19 follow-up: external exclusion edit ahead of watcher is honoured by compileFile pre-checks (no task, excluded message)',
            exclLiveOk,
            JSON.stringify({ executed: executed.length, messages })
          );
          // restore the fixture state expected by the following R20-P3-20 check (missing GCC12)
          fs.writeFileSync(path.join(extDir, '.cproject'), extCprojXml('12'));
          extProj.reload();

          // R20-P3-20: if refreshInstallCache() transiently makes getInstall() return null,
          // checkBuildToolchainInstalled must fail-closed (preserve initialMissing, never clean/fallback-build).
          const origGetInst20 = projects.getInstall;
          const origRefresh20 = projects.refreshInstallCache;
          let refreshedNull = false;
          projects.getInstall = () =>
            refreshedNull
              ? null
              : {
                  root: tcRoot,
                  makeBin: '/fake/mrs/bin',
                  label: 'Fake MRS 3.2',
                  resourcesDir: tcRoot,
                  toolchains: [gcc15Info],
                };
          projects.refreshInstallCache = () => {
            refreshedNull = true;
          };
          executed.length = 0;
          warnCalls.length = 0;
          store.all = [extProj];
          try {
            await manager.rebuildAll();
          } finally {
            projects.getInstall = origGetInst20;
            projects.refreshInstallCache = origRefresh20;
          }
          check(
            'R20-P3-20: transient getInstall()===null after refreshInstallCache fails closed (no clean, no fallback build)',
            refreshedNull === true && executed.length === 0 && warnCalls.length === 1,
            JSON.stringify({ refreshedNull, executed: executed.length, warns: warnCalls.length })
          );

          // R20-nit-7 / R20-nit-11: batch toast offers count button + QuickPick for >=2 missing projects
          // AND offers "Open Toolchain Settings" when mrvc.toolchain setting triggered the refusal.
          const projNeed12B = { ...projNeed12, projectName: 'Need12B', root: path.join(root, 'Need12B') };
          store.all = [projNeed12, projNeed12B];
          settings['toolchain'] = 'GCC8';
          executed.length = 0;
          warnCalls.length = 0;
          executedCommands.length = 0;
          nextWarnPick = (btns) => btns.find((b) => /Settings/.test(b));
          await manager.buildAll();
          await tick();
          const nit7And11Ok =
            warnCalls.length === 1 &&
            warnCalls[0].buttons.some((b) => /\(2\)/.test(b)) &&
            warnCalls[0].buttons.includes('Open Toolchain Settings') &&
            executedCommands[0]?.cmd === 'workbench.action.openSettings' &&
            executedCommands[0]?.args[0] === 'mrvc.toolchain';
          check(
            'R20-nit-7 / R20-nit-11: batch toast surfaces multi-project count button and Open Toolchain Settings when setting caused refusal',
            nit7And11Ok,
            JSON.stringify({ buttons: warnCalls[0]?.buttons, cmds: executedCommands })
          );

          // R4-P3-3: single-project clean & batch cleanAll also reload `.cproject` from disk
          // when active configuration name changed externally ahead of the file watcher.
          const clDir = path.join(root, 'CleanDiskSwitch');
          fs.mkdirSync(path.join(clDir, 'obj'), { recursive: true });
          fs.mkdirSync(path.join(clDir, 'rel'), { recursive: true });
          fs.writeFileSync(path.join(clDir, 'CleanDiskSwitch.wvproj'), '<project/>');
          fs.writeFileSync(path.join(clDir, '.project'), '<?xml version="1.0"?><projectDescription><name>CleanDiskSwitch</name></projectDescription>');
          const clXml = (cfgName) =>
            `<?xml version="1.0"?><cproject><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="${cfgName}" artifactName="\${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></cproject>`;
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('obj'));
          fs.writeFileSync(path.join(clDir, 'obj', 'makefile'), 'clean:\n\t@echo clean-obj\n');
          fs.writeFileSync(path.join(clDir, 'rel', 'makefile'), 'clean:\n\t@echo clean-rel\n');
          const clProj = new projects.MrsProject(clDir);
          // Externally switch active configuration on disk from `obj` -> `rel` without calling clProj.reload()
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('rel'));
          settings['toolchain'] = 'auto';
          installedList = [gcc15Info];
          executed.length = 0;
          await manager.run('clean', clProj);
          const singleCleanHitRel = executed.length === 1 && executed[0].definition?.configName === 'rel';
          // Reset back to `obj`, then externally mutate to `rel` again for batch cleanAll
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('obj'));
          clProj.reload();
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('rel'));
          store.all = [clProj];
          executed.length = 0;
          await manager.cleanAll();
          const batchCleanHitRel = executed.length === 1 && executed[0].definition?.configName === 'rel';
          check(
            'R4-P3-3: single-project clean and batch cleanAll reload external .cproject config changes before resolving buildDir',
            singleCleanHitRel && batchCleanHitRel,
            JSON.stringify({ singleCleanHitRel, batchCleanHitRel, defs: executed.map((e) => e.definition) })
          );

          // R21-P3-9: cleanAllConfigs reloads external `.cproject` config additions ahead of file watcher
          const prevNoteTreeDirs = store.noteTreeDirs;
          store.noteTreeDirs = () => {};
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('obj'));
          clProj.reload();
          const twoCfgXml =
            '<?xml version="1.0"?><cproject>' +
            '<cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration>' +
            '<cconfiguration id="c2"><storageModule moduleId="cdtBuildSystem"><configuration name="rel" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration>' +
            '</cproject>';
          fs.writeFileSync(path.join(clDir, '.cproject'), twoCfgXml);
          executed.length = 0;
          await manager.cleanAllConfigs({ project: clProj });
          const cleanAllCfgsHit = executed.map((e) => e.definition?.configName);
          check(
            'R21-P3-9: cleanAllConfigs reloads externally added .cproject configurations ahead of watcher',
            cleanAllCfgsHit.includes('obj') && cleanAllCfgsHit.includes('rel') && cleanAllCfgsHit.length === 2,
            JSON.stringify(cleanAllCfgsHit)
          );

          // R21-P3-10: corrupt `.cproject` must NOT poison `cprojectDiskRaw` — 1st AND 2nd call
          // to reloadIfDiskChanged / run('build') / rebuildAll must fail closed (0 clean, 0 build)!
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('obj'));
          clProj.reload();
          fs.writeFileSync(path.join(clDir, '.cproject'), '<?xml version="1.0"?><cproject/>');
          let err1 = false;
          let err2 = false;
          try { clProj.reloadIfDiskChanged(); } catch { err1 = true; }
          try { clProj.reloadIfDiskChanged(); } catch { err2 = true; }
          store.all = [clProj];
          executed.length = 0;
          await manager.run('build', clProj);
          await manager.run('build', clProj);
          await manager.rebuildAll();
          await manager.rebuildAll();
          const corruptTasksRan = executed.length;
          check(
            'R21-P3-10: corrupt .cproject does not poison cprojectDiskRaw (repeated reloadIfDiskChanged/build/rebuildAll all fail closed with 0 tasks)',
            err1 && err2 && corruptTasksRan === 0,
            JSON.stringify({ err1, err2, corruptTasksRan })
          );

          // R21-P3-11: deleted `.cproject` OR `.cproject` replaced by directory must fail closed
          // on reloadIfDiskChanged, build, clean, cleanAllConfigs, and rebuildAll (0 tasks).
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('obj'));
          clProj.reload();
          fs.unlinkSync(path.join(clDir, '.cproject'));
          let missingThrew = false;
          try { clProj.reloadIfDiskChanged(); } catch { missingThrew = true; }
          executed.length = 0;
          await manager.run('build', clProj);
          await manager.run('clean', clProj);
          await manager.cleanAllConfigs({ project: clProj });
          await manager.rebuildAllConfigs({ project: clProj });
          await manager.rebuildAll();
          const missingTasksRan = executed.length;
          // Replace `.cproject` with a directory
          fs.mkdirSync(path.join(clDir, '.cproject'));
          let dirThrew = false;
          try { clProj.reloadIfDiskChanged(); } catch { dirThrew = true; }
          executed.length = 0;
          await manager.run('build', clProj);
          await manager.rebuildAllConfigs({ project: clProj });
          const dirTasksRan = executed.length;
          fs.rmSync(path.join(clDir, '.cproject'), { recursive: true, force: true });
          check(
            'R21-P3-11 / 2027-01-01 P3-1: deleted or directory-replaced .cproject throws in reloadIfDiskChanged and blocks build/clean/cleanAllConfigs/rebuildAllConfigs/rebuildAll',
            missingThrew && missingTasksRan === 0 && dirThrew && dirTasksRan === 0,
            JSON.stringify({ missingThrew, missingTasksRan, dirThrew, dirTasksRan })
          );

          // R22-P3-8: rebuildAllConfigs pre-flight must fail closed (0 cleans, 0 builds) when
          // `.cproject` exists but a non-active `<cconfiguration>` is broken (e.g. missing `<toolChain>`).
          const brokenNonActiveXml =
            '<?xml version="1.0"?><cproject>' +
            '<cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration>' +
            '<cconfiguration id="c2"><storageModule moduleId="cdtBuildSystem"><configuration name="rel" artifactName="${ProjName}"><folderInfo/><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration>' +
            '</cproject>';
          fs.writeFileSync(path.join(clDir, '.cproject'), brokenNonActiveXml);
          clProj.reload();
          executed.length = 0;
          await manager.rebuildAllConfigs({ project: clProj });
          const brokenNonActiveTasks = executed.length;
          check(
            'R22-P3-8: rebuildAllConfigs fails closed before Phase 1 clean when a non-active configuration lacks <toolChain>',
            brokenNonActiveTasks === 0,
            JSON.stringify({ brokenNonActiveTasks, defs: executed.map((e) => e.definition) })
          );

          // R22-nit-6 / R22-nit-7: when `.cproject` changes externally while `.template` is
          // unreadable (replaced by a directory), reload() keeps the previous template cleanly
          // so cleanAllConfigs succeeds on the FIRST run, AND later restoring `.template` is
          // picked up on the next reloadIfDiskChanged()!
          fs.writeFileSync(path.join(clDir, '.template'), 'MCU=OLD_MCU\n');
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('obj'));
          clProj.reload();
          fs.unlinkSync(path.join(clDir, '.template'));
          fs.mkdirSync(path.join(clDir, '.template'));
          fs.writeFileSync(path.join(clDir, '.cproject'), clXml('rel'));
          executed.length = 0;
          await manager.cleanAllConfigs({ project: clProj });
          const firstCleanOk =
            executed.length === 1 &&
            executed[0].definition?.configName === 'rel' &&
            clProj.cproject.configName === 'rel' &&
            clProj.template.values['MCU'] === 'OLD_MCU';
          fs.rmSync(path.join(clDir, '.template'), { recursive: true, force: true });
          fs.writeFileSync(path.join(clDir, '.template'), 'MCU=NEW_MCU\n');
          const retriedTemplate = clProj.reloadIfDiskChanged();
          const templateRecovered = retriedTemplate === true && clProj.template.values['MCU'] === 'NEW_MCU';
          if (prevNoteTreeDirs === undefined) delete store.noteTreeDirs;
          else store.noteTreeDirs = prevNoteTreeDirs;
          check(
            'R22-nit-6 / R22-nit-7: unreadable .template keeps previous template so cleanAllConfigs succeeds on first run, and restoring .template retries cleanly',
            firstCleanOk && templateRecovered,
            JSON.stringify({ firstCleanOk, retriedTemplate, mcuAfter: clProj.template.values['MCU'] })
          );
        }
      } finally {
        settings['toolchain'] = prevTcSetting;
        projects.getInstall = origGetInst;
        vscodeStub.window.showWarningMessage = origShowWarn;
      }
    }
  } finally {
    i18n.setLanguage('en');
    store.all = prevAll;
    manager.buildAllChannel = prevBatchChannel;
    flash.downloadProject = origDownload;
    makefile.generateMakefiles = origGen;
    vscodeStub.tasks.executeTask = origExec;
    vscodeStub.window.createOutputChannel = origChannel;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// leave the stub factory in place (this test loads its own module cache);
// no later test in this process runs a real wrapper
process.exit(failures ? 1 : 0);
