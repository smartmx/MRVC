/**
 * "ReBuild Project All Configurations" orchestration (0.3.4, user request;
 * the MRS `mrs-vscode.rebuildAllConfig` counterpart).
 *
 * MRS semantics (reverse-engineered from build.ts cleanAllConfig/buildAllConfig
 * + handler.ts rebuildAllTempFromSourceProgressMonitor):
 *   phase 1  clean every configuration in ITS OWN output directory; the first
 *            configuration without a makefile ends the clean phase (later ones
 *            are not cleaned either); a failed clean only reports — the build
 *            phase ALWAYS runs.
 *   phase 2  build every configuration in file order, per-config
 *            toolchain/options/target, makefiles regenerated per config; the
 *            first failing configuration aborts the rest.
 *
 * This test drives the REAL compiled BuildManager with a task-API stub (no
 * make, no VS Code host) and pins the sequencing, the per-config build dirs,
 * the record-file rule (canonical record ONLY for the active configuration)
 * and the guard lifecycle.
 */
import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require_ = createRequire(import.meta.url);
const Module = require_('module');
const here = path.dirname(fileURLToPath(import.meta.url));
const DEVELOP_DIR = path.join(here, '..');

// the build entries probe the cross-process link lock (round16 P3 #17):
// never let a real ~/.mrvc lock on this machine decide the test outcome
process.env.MRVC_LINK_LOCK_PATH = path.join(DEVELOP_DIR, '.scratch', 'rebuildconfigs', 'link-op.lock');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : '  ' + detail}`);
  if (!cond) failures++;
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

const listeners = new Set();
const taskEndListeners = new Set();
let executed = [];
let messages = [];
let cleanMode = 'success'; // success | fail | end-only
let buildFailIndex = -1; // 0-based index of the BUILD task that exits 1
let buildCount = 0;

function emitEnd(exec, exitCode) {
  for (const cb of [...listeners]) cb({ execution: exec, exitCode });
}
function emitTaskEnd(exec) {
  for (const cb of [...taskEndListeners]) cb({ execution: exec });
}
function makeToken() {
  let requested = false;
  const callbacks = [];
  return {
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

const settings = { 'toolchain': 'auto', 'build.parallelJobs': 1, 'build.analysis': false };
const vscodeStub = {
  EventEmitter,
  ProcessExecution,
  Task,
  TaskGroup: { Build: 1, Test: 2 },
  TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
  TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
  ProgressLocation: { Notification: 15 },
  workspace: {
    getConfiguration: () => ({
      get: (key, def) => (key in settings ? settings[key] : def),
      inspect: () => ({ defaultValue: undefined }),
    }),
  },
  window: {
    withProgress: (_opts, cb) => cb({ report() {} }, makeToken()),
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
      taskEndListeners.add(cb);
      return { dispose: () => taskEndListeners.delete(cb) };
    },
    executeTask: (task) => {
      const exec = { task, terminate: () => Promise.resolve() };
      executed.push(task);
      if (task.definition.type === 'mrvc-clean') {
        if (cleanMode === 'end-only') queueMicrotask(() => emitTaskEnd(exec));
        else queueMicrotask(() => emitEnd(exec, cleanMode === 'fail' ? 1 : 0));
      } else {
        const idx = buildCount++;
        queueMicrotask(() => emitEnd(exec, idx === buildFailIndex ? 1 : 0));
      }
      return Promise.resolve(exec);
    },
  },
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode-rebuildconfigs-stub';
  return origResolve.call(this, request, ...args);
};
require_.cache['vscode-rebuildconfigs-stub'] = {
  id: 'vscode-rebuildconfigs-stub',
  filename: 'vscode-rebuildconfigs-stub',
  loaded: true,
  exports: vscodeStub,
};

const CANONICAL_RECORD = '/tmp/mrvc-canonical-record.txt';
const projects = require_(path.join(DEVELOP_DIR, 'out', 'vscode', 'projects.js'));
projects.getInstall = () => ({ root: '/fake/mrs', makeBin: '/fake/mrs/bin', label: 'Fake MRS' });
const makefile = require_(path.join(DEVELOP_DIR, 'out', 'core', 'makefile.js'));
const genCalls = [];
makefile.generateMakefiles = (cp) => {
  genCalls.push(cp.configName);
  return {};
};
const toolchain = require_(path.join(DEVELOP_DIR, 'out', 'core', 'toolchain.js'));
toolchain.resolveMakeExe = () => '/fake/mrs/bin/make';
const tcCalls = [];
toolchain.selectToolchain = (_install, _req, rvGcc) => {
  tcCalls.push(rvGcc ?? 'auto');
  return { dir: `/fake/tc/${rvGcc ?? 'auto'}`, prefix: 'riscv-wch-elf-' };
};
const buildLog = require_(path.join(DEVELOP_DIR, 'out', 'core', 'buildLog.js'));
const realBuildRecordFile = buildLog.buildRecordFile;
buildLog.buildRecordFile = () => CANONICAL_RECORD;
const taskWrapper = require_(path.join(DEVELOP_DIR, 'out', 'core', 'taskWrapper.js'));
const cleanDirs = [];
const buildDirs = [];
const buildRecords = [];
taskWrapper.writeCleanTaskWrapper = (_root, spec) => {
  cleanDirs.push(spec.buildDir);
  return '/tmp/mrvc-clean.cmd';
};
taskWrapper.writeBuildTaskWrapper = (_root, spec) => {
  buildDirs.push(spec.buildDir);
  buildRecords.push(spec.recordFile);
  return '/tmp/mrvc-build.cmd';
};
const cprojectMod = require_(path.join(DEVELOP_DIR, 'out', 'core', 'cproject.js'));
const realLoadConfigAt = cprojectMod.Cproject.loadConfigAt.bind(cprojectMod.Cproject);
let scopeConfigs = [];
const loadConfigAtStub = (_root, i) => scopeConfigs[i];
cprojectMod.Cproject.loadConfigAt = loadConfigAtStub;
require_(path.join(DEVELOP_DIR, 'out', 'core', 'i18n.js')).setLanguage('en');

const { BuildManager } = require_(path.join(DEVELOP_DIR, 'out', 'vscode', 'tasks.js'));

const scratchRoot = path.join(DEVELOP_DIR, '.scratch', 'rebuildconfigs');
fs.rmSync(scratchRoot, { recursive: true, force: true });

function makeProject(names, builtConfigs) {
  const root = path.join(scratchRoot, 'proj');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  for (const name of builtConfigs ?? []) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'makefile'), '# fixture\n');
  }
  return {
    root,
    projectName: 'AllCfgProbe',
    buildDir: path.join(root, names[0]),
    cproject: { configurationNames: names },
    toolchain: () => ({ dir: '/fake/tc', prefix: 'riscv-wch-elf-' }),
    reload() {},
  };
}
function makeScopeConfigs(names) {
  return names.map((n, i) => ({
    configName: n,
    rvGccVersion: i === 0 ? undefined : '12',
    storedPrefix: 'riscv-wch-elf-',
    artifactType: 'exe',
    targetName: 'AllCfgProbe',
  }));
}
const store = {
  active: null,
  all: [],
  setActive() {},
  suspendTreeRefresh() {},
  resumeTreeRefresh() {},
  reloadActive() {},
  reloadActiveQuiet() {},
  reloadProjectQuiet() {},
  // round4 P3: per-config scoped refresh — the multi-config flows must note
  // EACH configuration's dir, not just the active buildDir
  noteTreeDirs: (...dirs) => notedDirs.push(...dirs.filter(Boolean)),
};
const notedDirs = [];
const manager = new BuildManager(store);

function reset(names) {
  executed = [];
  messages = [];
  genCalls.length = 0;
  tcCalls.length = 0;
  cleanDirs.length = 0;
  buildDirs.length = 0;
  buildRecords.length = 0;
  notedDirs.length = 0;
  cleanMode = 'success';
  buildFailIndex = -1;
  buildCount = 0;
  scopeConfigs = makeScopeConfigs(names);
}

const taskNames = (type) => executed.filter((t) => t.definition.type === type).map((t) => t.name);

// 1. two built configurations: clean BOTH first, then build BOTH (MRS phase order)
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, names);
  await manager.rebuildAllConfigs({ project });
  check('two cfg: two clean tasks then two build tasks', executed.length === 4 && buildCount === 2, executed.map((t) => t.definition.type).join(','));
  check('two cfg: clean order follows the file order', cleanDirs.map((d) => path.basename(d)).join(',') === 'obj1,obj', cleanDirs.join(','));
  check('two cfg: build order follows the file order', buildDirs.map((d) => path.basename(d)).join(',') === 'obj1,obj', buildDirs.join(','));
  check('two cfg: makefiles generated per config', genCalls.join(',') === 'obj1,obj', genCalls.join(','));
  check('two cfg: toolchain resolved per config', tcCalls.join(',') === 'auto,12', tcCalls.join(','));
  check(
    'two cfg: canonical record ONLY for the active configuration',
    // the side record must live in the SAME per-project directory as the
    // canonical record — the old `!includes('mrs-cache')` was vacuous (the
    // canonical path is stubbed) and could not catch the #90 regression
    // (round16 follow-up)
    buildRecords[0] === CANONICAL_RECORD &&
      path.normalize(path.dirname(buildRecords[1])).toLowerCase() === path.normalize(path.dirname(CANONICAL_RECORD)).toLowerCase() &&
      path.basename(buildRecords[1]) === 'mrvc-rebuildall-config-record.log',
    buildRecords.join(' | ')
  );
  // #90's actual invariant: two projects must never share a record dir
  check(
    'records: two projects get distinct record directories',
    path.dirname(realBuildRecordFile(path.join(scratchRoot, 'projA'))) !==
      path.dirname(realBuildRecordFile(path.join(scratchRoot, 'projB'))),
    `${realBuildRecordFile(path.join(scratchRoot, 'projA'))} | ${realBuildRecordFile(path.join(scratchRoot, 'projB'))}`
  );
  check('two cfg: task names carry the configuration', taskNames('mrvc-build')[0].includes('[obj1]') && taskNames('mrvc-build')[1].includes('[obj]'), taskNames('mrvc-build').join(' | '));
  // R18-P3-16: verify clean & build TaskDefinition carry distinct configName / configIndex
  const cleanDefs = executed.filter((t) => t.definition.type === 'mrvc-clean').map((t) => t.definition.configName);
  const buildDefs = executed.filter((t) => t.definition.type === 'mrvc-build').map((t) => `${t.definition.configName}@${t.definition.configIndex}`);
  check(
    'two cfg (R18-P3-16): clean and build task definitions carry distinct configName and configIndex',
    cleanDefs.join(',') === 'obj1,obj' && buildDefs.join(',') === 'obj1@0,obj@1',
    `clean=${cleanDefs.join(',')} build=${buildDefs.join(',')}`
  );
  check('two cfg: finished message counts the configurations', messages.some((m) => m.includes('rebuilt 2 configuration')), messages.join(' | '));
  check('two cfg: the guard is released', manager.buildInFlightForTests(project.root) === false);
  check(
    'two cfg: BOTH configuration dirs were noted for the scoped refresh',
    [...new Set(notedDirs.map((d) => path.basename(d)))].sort().join(',') === 'obj,obj1',
    notedDirs.join(' | ')
  );
}

// 2. second configuration never built: clean phase stops after obj1, build still runs BOTH
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, ['obj1']);
  await manager.rebuildAllConfigs({ project });
  check('missing makefile: only the built configuration is cleaned', taskNames('mrvc-clean').length === 1 && cleanDirs[0].endsWith('obj1'), cleanDirs.join(','));
  check('missing makefile: the build phase still runs both configurations', buildCount === 2 && genCalls.join(',') === 'obj1,obj', `${buildCount} ${genCalls.join(',')}`);
  check('missing makefile: finished normally', messages.some((m) => m.includes('rebuilt 2 configuration')), messages.join(' | '));
}

// 3. a failing configuration aborts the remaining builds (MRS "Build Failed.")
{
  const names = ['obj1', 'obj', 'dbg'];
  reset(names);
  const project = makeProject(names, names);
  buildFailIndex = 1; // the SECOND configuration's build exits 1
  await manager.rebuildAllConfigs({ project });
  check('first failure: all three configurations were cleaned', taskNames('mrvc-clean').length === 3, String(taskNames('mrvc-clean').length));
  check('first failure: build stops after the failing configuration', buildCount === 2, String(buildCount));
  check('first failure: the error names the configuration', messages.some((m) => m.includes('build of configuration "obj" failed')), messages.join(' | '));
  check('first failure: the guard is released', manager.buildInFlightForTests(project.root) === false);
}

// 4. a failed clean only reports — the build phase still runs (MRS parity)
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, names);
  cleanMode = 'fail';
  await manager.rebuildAllConfigs({ project });
  check('clean fail: the clean phase reported and stopped', taskNames('mrvc-clean').length === 1, String(taskNames('mrvc-clean').length));
  check('clean fail: the build phase still runs both configurations', buildCount === 2, String(buildCount));
  check('clean fail: the warning names the configuration', messages.some((m) => m.includes('clean of configuration "obj1" failed')), messages.join(' | '));
}

// 4b. a clean task that ends without a process exit code (terminal closed /
// ConPTY drop -> onDidEndTask fallback settles undefined) must be treated as a
// failed clean, not as a silent success that rebuilds on stale objects
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, names);
  cleanMode = 'end-only';
  await manager.rebuildAllConfigs({ project });
  check('clean end-only: the clean phase reported and stopped', taskNames('mrvc-clean').length === 1, String(taskNames('mrvc-clean').length));
  check(
    'clean end-only: the warning names the configuration and the unknown exit code',
    messages.some((m) => m.includes('clean of configuration "obj1" failed') && m.includes('unknown')),
    messages.join(' | ')
  );
  check('clean end-only: the build phase still runs both configurations', buildCount === 2, String(buildCount));
  check('clean end-only: the guard is released', manager.buildInFlightForTests(project.root) === false);
}

// 5. single configuration: one clean + one build (menu stays useful)
{
  const names = ['obj'];
  reset(names);
  const project = makeProject(names, ['obj']);
  await manager.rebuildAllConfigs({ project });
  check('single cfg: one clean + one build', taskNames('mrvc-clean').length === 1 && buildCount === 1, `${taskNames('mrvc-clean').length}/${buildCount}`);
}

// 6. the single-build guard refuses a second run while one is in flight
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, names);
  // R9-P3-14: match tasks.ts projectGuardKey (realpath-normalized via linkLock)
  // so mapped network drives / junctions (e.g. Y:\ -> \\server\share\...) align.
  const { normalizeLockProjectRoot } = require_(path.join(DEVELOP_DIR, 'out', 'core', 'linkLock.js'));
  const { foldPathOnPlatform } = require_(path.join(DEVELOP_DIR, 'out', 'core', 'cproject.js'));
  const guardKey = normalizeLockProjectRoot(project.root) ?? foldPathOnPlatform(path.resolve(project.root));
  manager.building.set(guardKey, {});
  await manager.rebuildAllConfigs({ project });
  check('busy: refused with the already-building message', messages.some((m) => m.toLowerCase().includes('already building')), messages.join(' | '));
  check('busy: no task started', executed.length === 0);
  manager.building.delete(guardKey);
}

// 7. MRVC-specific "Clean Project All Configurations": every configuration's
//    output dir cleaned independently — skipped when never built, failures
//    never stop the run, download chain untouched
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, names);
  await manager.cleanAllConfigs({ project });
  check(
    'cleanAll: every built configuration is cleaned, no build runs',
    cleanDirs.map((d) => path.basename(d)).join(',') === 'obj1,obj' && buildCount === 0 && executed.every((t) => t.definition.type === 'mrvc-clean'),
    `${cleanDirs.join(',')} builds=${buildCount}`
  );
  check('cleanAll: finished message counts the configurations', messages.some((m) => m.includes('cleaned the output of 2 configuration')), messages.join(' | '));
  check('cleanAll: the guard is released', manager.buildInFlightForTests(project.root) === false);
  check(
    'cleanAll: BOTH configuration dirs were noted for the scoped refresh',
    notedDirs.map((d) => path.basename(d)).sort().join(',') === 'obj,obj1',
    notedDirs.join(' | ')
  );

  // a never-built configuration is skipped, the built one still cleaned
  reset(names);
  const projectB = makeProject(names, ['obj']);
  await manager.cleanAllConfigs({ project: projectB });
  check('cleanAll: a configuration without a makefile is skipped', cleanDirs.map((d) => path.basename(d)).join(',') === 'obj' && taskNames('mrvc-clean').length === 1, cleanDirs.join(','));
  check('cleanAll: the skipped run still reports success', messages.some((m) => m.includes('cleaned the output of 1 configuration')), messages.join(' | '));

  // a failed clean never stops the run — the next configuration still cleans
  reset(names);
  const projectC = makeProject(names, names);
  cleanMode = 'fail';
  await manager.cleanAllConfigs({ project: projectC });
  check('cleanAll: both configurations attempted despite the first failing', cleanDirs.map((d) => path.basename(d)).join(',') === 'obj1,obj', cleanDirs.join(','));
  check('cleanAll: the failure names the configuration', messages.some((m) => m.includes('clean failed for configuration(s) obj1')), messages.join(' | '));
  check('cleanAll: the guard is released after a failed run', manager.buildInFlightForTests(projectC.root) === false);

  // busy: refused like every other make path (R9-P3-14: realpath guard key)
  reset(names);
  const projectD = makeProject(names, names);
  const { normalizeLockProjectRoot } = require_(path.join(DEVELOP_DIR, 'out', 'core', 'linkLock.js'));
  const keyOf = require_(path.join(DEVELOP_DIR, 'out', 'core', 'cproject.js')).foldPathOnPlatform;
  const guardKeyD = normalizeLockProjectRoot(projectD.root) ?? keyOf(path.resolve(projectD.root));
  manager.building.set(guardKeyD, {});
  await manager.cleanAllConfigs({ project: projectD });
  check('cleanAll busy: refused with the already-building message', messages.some((m) => m.toLowerCase().includes('already building')), messages.join(' | '));
  check('cleanAll busy: no task started', executed.length === 0);
  manager.building.delete(guardKeyD);
}

// 7b. a listener-registration failure inside waitTaskProcess must not leak the
// build/clean guard or abort the batch summary (cleanOneInner / buildOneInner
// rejection paths)
{
  const names = ['obj1'];
  reset(names);
  const project = makeProject(names, names);
  const origOnEnd = vscodeStub.tasks.onDidEndTaskProcess;
  vscodeStub.tasks.onDidEndTaskProcess = () => {
    throw new Error('listener registration boom');
  };
  try {
    await manager.cleanAllConfigs({ project });
    check(
      'cleanAll rejection: member reported as start-failed and the clean guard released',
      messages.some((m) => m.includes('failed to start clean task for configuration(s) obj1') && m.includes('listener registration boom')) &&
        manager.buildInFlightForTests(project.root) === false,
      JSON.stringify({ messages, inFlight: manager.buildInFlightForTests(project.root) })
    );
    reset(names);
    const projectB = makeProject(names, names);
    const prevAll = store.all;
    store.all = [projectB];
    try {
      await manager.buildAll();
    } finally {
      store.all = prevAll;
    }
    check(
      'buildAll rejection: member reported failed and the build guard released',
      manager.buildInFlightForTests(projectB.root) === false,
      JSON.stringify({ messages, inFlight: manager.buildInFlightForTests(projectB.root) })
    );
  } finally {
    vscodeStub.tasks.onDidEndTaskProcess = origOnEnd;
  }
}

// the Problems-panel path fix (user report 2026-11-24): GCC diagnostics are
// printed relative to the BUILD directory (`../<folder>/<file>.c` — make runs
// there), and the $mrvcgcc matcher used to resolve them against the WORKSPACE
// folder, so `../` cancelled the project folder segment and every entry
// pointed at a file outside the project ("由于找不到该文件" on click). The fix
// has two halves: each build task must run IN its build directory, and the
// wrapper's terminal copy absolute-izes the diagnostic prefix (the matcher
// then takes them as-is with fileLocation "absolute").
{
  const names = ['obj1', 'obj'];
  reset(names);
  const project = makeProject(names, names);
  await manager.rebuildAllConfigs({ project });
  const buildTasks = executed.filter((t) => t.definition.type === 'mrvc-build');
  check(
    'cwd: each configuration build runs in ITS OWN build directory',
    buildTasks.length === 2 &&
      buildTasks.map((t) => t.execution.options && t.execution.options.cwd).join(',') ===
        [path.join(project.root, 'obj1'), path.join(project.root, 'obj')].join(','),
    buildTasks.map((t) => t.execution.options && t.execution.options.cwd).join(',')
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(DEVELOP_DIR, 'package.json'), 'utf8'));
  const matcher = (pkg.contributes.problemMatchers || []).find((m) => m.name === 'mrvcgcc');
  // the diagnostics are made ABSOLUTE in the build wrapper's terminal copy —
  // the matcher just takes them as-is (VS Code's FileLocationKind schema is
  // case-sensitive and a 1-item array is absolute-only: "autodetect" was
  // doubly invalid and the matcher never registered, round6 P2.1)
  check(
    'cwd: the mrvcgcc matcher takes the (absolute) diagnostics as-is',
    !!matcher && matcher.fileLocation === 'absolute',
    JSON.stringify(matcher && matcher.fileLocation)
  );
}

// 8. R12-P3-9 / R12-P3-7 / R13-P3-11 / R13-nit-6: public rebuildAllConfigs (phase1 clean &
//    phase2 build) and cleanAllConfigs surface dedicated localized start-failed messages,
//    preserve non-Error reasons, enforce stop/continue semantics, and release guards.
{
  const i18n = require_(path.join(DEVELOP_DIR, 'out', 'core', 'i18n.js'));
  const origExec = vscodeStub.tasks.executeTask;
  const names = ['obj1', 'obj'];
  // (a) phase 1 clean reject with non-Error string -> warns with rebuildAllCleanStartFailed,
  //     stops remaining phase1 cleans (cleanAttempts === 1), proceeds to build both configs
  reset(names);
  const projA = makeProject(names, names);
  let cleanAttemptsA = 0;
  vscodeStub.tasks.executeTask = (task) => {
    if (task.definition.type === 'mrvc-clean') {
      cleanAttemptsA++;
      return Promise.reject('CLEAN_STR_BOOM');
    }
    return origExec(task);
  };
  try {
    await manager.rebuildAllConfigs({ project: projA });
  } finally {
    vscodeStub.tasks.executeTask = origExec;
  }
  check(
    'R12-P3-9 / R13-P3-11: rebuildAllConfigs phase1 clean non-Error reject uses dedicated template, stops phase1 cleans (===1), runs build phase, and releases guard',
    messages.some(
      (m) =>
        /failed to start clean task/i.test(m) &&
        /proceeding to build/i.test(m) &&
        m.includes('"obj1"') &&
        m.includes('CLEAN_STR_BOOM') &&
        !/\(exit /i.test(m)
    ) &&
      cleanAttemptsA === 1 &&
      buildCount === 2 &&
      manager.buildInFlightForTests(projA.root) === false,
    `${messages.join(' | ')} (cleanAttemptsA=${cleanAttemptsA}, buildCount=${buildCount})`
  );

  // (b) phase 2 build reject with Error -> reports rebuildAllBuildStartFailed (ONLY 1 message!), skips remaining configs, releases guard
  reset(names);
  const projB = makeProject(names, names);
  let buildAttempts = 0;
  vscodeStub.tasks.executeTask = (task) => {
    if (task.definition.type === 'mrvc-build') {
      buildAttempts++;
      return Promise.reject(new Error('BUILD_PHASE2_START_FAIL'));
    }
    return origExec(task);
  };
  try {
    await manager.rebuildAllConfigs({ project: projB });
  } finally {
    vscodeStub.tasks.executeTask = origExec;
  }
  check(
    'R12-P3-9 / R13-P3-11 / R14-P3-6: rebuildAllConfigs phase2 build reject emits ONLY dedicated start-failed error, aborts remaining configs (===1), and releases guard',
    messages.length === 1 &&
      /failed to start build task/i.test(messages[0]) &&
      /remaining configurations skipped/i.test(messages[0]) &&
      messages[0].includes('"obj1"') &&
      messages[0].includes('BUILD_PHASE2_START_FAIL') &&
      !messages.some((m) => /\(exit /i.test(m)) &&
      buildAttempts === 1 &&
      manager.buildInFlightForTests(projB.root) === false,
    `${messages.join(' | ')} (count=${messages.length}, buildAttempts=${buildAttempts})`
  );

  // (c) cleanAllConfigs reject under zh-cn: continues across ALL 3 configs (cleanAttempts === 3),
  //     R14-P3-6 (ONLY 1 message, no cleanAllConfigsFailed), R13-nit-6 & R14-nit-4 (null + Error('') + real reason),
  //     plus R14-P3-3 (revoked Proxy in cleanAllConfigs does NOT hang waitTaskProcess or leak guard)
  const names3 = ['obj1', 'obj2', 'obj3'];
  reset(names3);
  const projC = makeProject(names3, names3);
  let cleanAttemptsC = 0;
  const revokedC = Proxy.revocable({}, {});
  revokedC.revoke();
  i18n.setLanguage('zh-cn');
  vscodeStub.tasks.executeTask = () => {
    cleanAttemptsC++;
    if (cleanAttemptsC === 1) return Promise.reject(null);
    if (cleanAttemptsC === 2) return Promise.reject(new Error(''));
    return Promise.reject('THIRD_REAL_REASON');
  };
  try {
    await manager.cleanAllConfigs({ project: projC });
  } finally {
    i18n.setLanguage('en');
    vscodeStub.tasks.executeTask = origExec;
  }
  const cleanAll3Ok =
    cleanAttemptsC === 3 &&
    messages.length === 1 &&
    /清理任务启动失败/.test(messages[0]) &&
    messages[0].includes('obj1, obj2, obj3') &&
    messages[0].includes('THIRD_REAL_REASON') &&
    !/退出码/.test(messages[0]) &&
    !messages.some((m) => /编译配置.*清理失败/.test(m)) &&
    manager.buildInFlightForTests(projC.root) === false;

  // R14-P3-3: revoked Proxy rejection in cleanAllConfigs settles cleanly, reports localized default, and releases guard
  reset(names);
  const projProxy = makeProject(names, names);
  i18n.setLanguage('zh-cn');
  vscodeStub.tasks.executeTask = () => Promise.reject(revokedC.proxy);
  try {
    await manager.cleanAllConfigs({ project: projProxy });
  } finally {
    i18n.setLanguage('en');
    vscodeStub.tasks.executeTask = origExec;
  }
  const cleanProxyOk =
    messages.length === 1 &&
    /清理任务启动失败/.test(messages[0]) &&
    messages[0].includes('任务启动失败') &&
    manager.buildInFlightForTests(projProxy.root) === false;

  // R15-nit-1: verify firstStartReason guard preserves the FIRST real reason when later configs reject empty/null
  reset(names3);
  const projFirstReal = makeProject(names3, names3);
  let cleanAttemptsFirst = 0;
  i18n.setLanguage('zh-cn');
  vscodeStub.tasks.executeTask = () => {
    cleanAttemptsFirst++;
    if (cleanAttemptsFirst === 1) return Promise.reject('FIRST_REAL_REASON');
    if (cleanAttemptsFirst === 2) return Promise.reject(new Error(''));
    return Promise.reject(null);
  };
  try {
    await manager.cleanAllConfigs({ project: projFirstReal });
  } finally {
    i18n.setLanguage('en');
    vscodeStub.tasks.executeTask = origExec;
  }
  const cleanFirstRealOk =
    cleanAttemptsFirst === 3 &&
    messages.length === 1 &&
    /清理任务启动失败/.test(messages[0]) &&
    messages[0].includes('FIRST_REAL_REASON') &&
    !messages[0].includes('任务启动失败）') &&
    manager.buildInFlightForTests(projFirstReal.root) === false;

  check(
    'R12-P3-9 / R14-P3-3 / R14-P3-6 / R14-nit-4 / R15-nit-1: cleanAllConfigs preserves first real reason across null/empty, emits 1 message, and settles cleanly on revoked Proxy',
    cleanAll3Ok && cleanProxyOk && cleanFirstRealOk,
    `${messages.join(' | ')} (cleanAll3Ok=${cleanAll3Ok}, cleanProxyOk=${cleanProxyOk}, cleanFirstRealOk=${cleanFirstRealOk}, cleanAttemptsC=${cleanAttemptsC})`
  );
}

// 0.4.2 missing-toolchain preflight: Rebuild All Configurations must not clean any
// configuration when one config's toolchain is not installed (all configs are
// checked before phase 1; the prompt names the offending configuration)
{
  const namesTc = ['obj', 'dbg'];
  reset(namesTc);
  const projTc = makeProject(namesTc, namesTc); // both config dirs carry a makefile -> phase1 WOULD clean
  const tcRoot = path.join(scratchRoot, 'fake-mrs32-tc');
  const gcc15Bin = path.join(tcRoot, 'GCC15', 'bin');
  fs.mkdirSync(gcc15Bin, { recursive: true });
  const gccExe = path.join(gcc15Bin, process.platform === 'win32' ? 'riscv32-wch-elf-gcc.exe' : 'riscv32-wch-elf-gcc');
  fs.writeFileSync(gccExe, '');
  scopeConfigs = [
    { configName: namesTc[0], rvGccVersion: undefined, storedPrefix: '', artifactType: 'exe', targetName: 'AllCfgProbe' },
    { configName: namesTc[1], rvGccVersion: '12', storedPrefix: 'riscv-wch-elf-', artifactType: 'exe', targetName: 'AllCfgProbe' },
  ];
  const origGetInstTc = projects.getInstall;
  const origWarnTc = vscodeStub.window.showWarningMessage;
  const warnTc = [];
  vscodeStub.window.showWarningMessage = (m, ...btns) => {
    warnTc.push({ message: String(m), buttons: btns });
    return Promise.resolve(undefined);
  };
  projects.getInstall = () => ({
    root: tcRoot,
    makeBin: path.join(tcRoot, 'bin'),
    label: 'Fake MRS 3.2',
    resourcesDir: tcRoot,
    toolchains: [{ name: 'GCC15', dir: path.join(tcRoot, 'GCC15'), compilerC: gccExe, prefix: 'riscv32-wch-elf-' }],
  });
  try {
    await manager.rebuildAllConfigs({ project: projTc });
  } finally {
    projects.getInstall = origGetInstTc;
    vscodeStub.window.showWarningMessage = origWarnTc;
  }
  check(
    '0.4.2: rebuildAllConfigs missing-toolchain preflight aborts before phase1 clean (config "dbg" wants GCC12; installed GCC15 only) and offers Open Project Properties',
    executed.length === 0 &&
      warnTc.length === 1 &&
      warnTc[0].message.includes('GCC12') &&
      warnTc[0].message.includes('dbg') &&
      warnTc[0].buttons[0] === 'Open Project Properties',
    JSON.stringify({ executed: executed.length, warn: warnTc.map((w) => w.buttons) })
  );
}

// R20-nit-19: exercise real on-disk `.cproject` branch of `readLiveConfigNames()`
// when `<cconfiguration>` list mutates on disk during phase 1 clean
{
  const namesDisk = ['obj', 'oldcfg'];
  reset(namesDisk);
  const diskProj = makeProject(namesDisk, namesDisk);
  const makeCprojXml = (cfgNames) =>
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject><storageModule moduleId="org.eclipse.cdt.core.settings">' +
    cfgNames
      .map(
        (n, idx) =>
          `<cconfiguration id="c${idx}"><storageModule moduleId="cdtBuildSystem"><configuration id="c${idx}" name="${n}" artifactName="\${ProjName}"><folderInfo><toolChain id="t${idx}"/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration>`
      )
      .join('') +
    '</storageModule></cproject>';
  fs.writeFileSync(path.join(diskProj.root, '.project'), '<?xml version="1.0"?><projectDescription><name>DiskLive</name></projectDescription>');
  fs.writeFileSync(path.join(diskProj.root, '.cproject'), makeCprojXml(['obj', 'oldcfg']));
  // Replace stub loadConfigAt with real Cproject.loadConfigAt for this disk-backed test
  cprojectMod.Cproject.loadConfigAt = realLoadConfigAt;
  let mutatedOnDisk = false;
  const origExecDisk = vscodeStub.tasks.executeTask;
  vscodeStub.tasks.executeTask = (task) => {
    if (!mutatedOnDisk && task.definition.type === 'mrvc-clean') {
      mutatedOnDisk = true;
      // Mutate `.cproject` on disk mid-Phase-1: drop `oldcfg`, add `rel`
      fs.writeFileSync(path.join(diskProj.root, '.cproject'), makeCprojXml(['obj', 'rel']));
      fs.mkdirSync(path.join(diskProj.root, 'rel'), { recursive: true });
    }
    return origExecDisk(task);
  };
  try {
    await manager.rebuildAllConfigs({ project: diskProj });
  } finally {
    vscodeStub.tasks.executeTask = origExecDisk;
    cprojectMod.Cproject.loadConfigAt = loadConfigAtStub;
  }
  const builtDirs = executed.filter((e) => e.definition.type === 'mrvc-build').map((e) => e.definition.configName);
  check(
    'R20-nit-19: rebuildAllConfigs reads live on-disk .cproject (not fallback) when configurations mutate during Phase 1',
    mutatedOnDisk &&
      JSON.stringify(builtDirs) === JSON.stringify(['obj', 'rel']) &&
      !builtDirs.includes('oldcfg') &&
      messages.some((m) => /2/.test(m)),
    JSON.stringify({ mutatedOnDisk, builtDirs, messages })
  );
}

fs.rmSync(scratchRoot, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
