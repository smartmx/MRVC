/*
 * Power-off reset builder tests (pure Node, no filesystem at all — the
 * builders emit argv and decisions only). Covers: the off/on pass shapes
 * (port disables, rail switch, init/halt ordering, shutdown, -l tail), the
 * 3v3/5v rail mapping, the delay clamp, and the pass verdicts (transient
 * retry vs the expected init failure of the OFF pass vs real ON failures).
 */
import { createRequire } from 'module';
import Module from 'module';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const DEVELOP_DIR = path.dirname(here);
const { preparePowerPass, clampPowerOffDelay, powerPassVerdict, freshLogPath } = require(path.join(DEVELOP_DIR, 'out', 'core', 'powerCycle.js'));
const { openocdLogArgs } = require(path.join(DEVELOP_DIR, 'out', 'core', 'flash.js'));
const { linkSupportsPowerOutput } = require(path.join(DEVELOP_DIR, 'out', 'core', 'wlink.js'));

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

const CFG = 'C:/MRS/bin/wch-riscv.cfg';
const LOG = 'E:/prj/obj/mrvc_power_off.log';

// 1. the OFF pass: ports disabled, rail down, explicit success marker, init
// (expected to fail after the chip loses power), shutdown — plus the -l tail
{
  const args = preparePowerPass({ boardCfg: CFG, voltage: '3v3', state: 'off', logPath: LOG });
  check(
    'off pass: exact argv shape (marker after the rail switch, round-10 P2-1)',
    JSON.stringify(args) ===
      JSON.stringify([
        '-f', CFG,
        '-c', 'gdb_port disabled', '-c', 'telnet_port disabled', '-c', 'tcl_port disabled',
        '-c', 'pow3v3 off',
        '-c', 'echo MRVC_POWER_OFF_OK',
        '-c', 'init',
        '-c', 'shutdown',
        ...openocdLogArgs(LOG),
      ])
  );
  check('off pass: no halt ever', !args.includes('halt'));
}

// 2. the ON pass: rail up + its own marker, init, optional halt, shutdown
{
  const plain = preparePowerPass({ boardCfg: CFG, voltage: '3v3', state: 'on', logPath: LOG.replace('_off', '_on') });
  check('on pass: rail up then init, no halt by default', plain.includes('-c') && plain[plain.indexOf('pow3v3 on') - 1] === '-c' && !plain.includes('halt'));
  check(
    'on pass: MRVC_POWER_ON_OK marker after the rail switch (round-11 P2-1)',
    plain.indexOf('echo MRVC_POWER_ON_OK') > plain.indexOf('pow3v3 on') && plain.indexOf('echo MRVC_POWER_ON_OK') < plain.indexOf('init')
  );
  const halted = preparePowerPass({ boardCfg: CFG, voltage: '5v', state: 'on', halt: true, logPath: LOG.replace('_off', '_on') });
  check('on pass: 5v rail mapped to pow5v', halted.includes('pow5v on'));
  check(
    'on pass: halt right after init, before shutdown',
    halted.indexOf('halt') > halted.indexOf('init') && halted.indexOf('halt') < halted.indexOf('shutdown')
  );
}

// 3. the delay clamp: schema range 0-10000, non-finite falls back to 100
{
  check('clamp: default shape unchanged', clampPowerOffDelay(100) === 100);
  check('clamp: negative to 0', clampPowerOffDelay(-5) === 0);
  check('clamp: above maximum to 10000', clampPowerOffDelay(20000) === 10000);
  check('clamp: NaN to 100', clampPowerOffDelay(Number.NaN) === 100);
  check('clamp: Infinity to 100', clampPowerOffDelay(Number.POSITIVE_INFINITY) === 100);
  check('clamp: fractional rounds', clampPowerOffDelay(150.6) === 151);
}

// 4. verdicts (round-10 P2-1 + round-11 P2-1: the pass's own MARKER is the
// only success evidence — unknown failures, never-started tasks AND a clean
// exit 0 with no log at all must NOT masquerade as success)
{
  const TRANSIENT = 'Error: wlink open error!';
  const REAL = 'Error: target examination failed';
  const MARK = 'MRVC_POWER_OFF_OK';
  const MARK_ON = 'MRVC_POWER_ON_OK';
  check(
    'verdict: marker present (either state, even with the post-switch init failure) -> done',
    powerPassVerdict('off', 1, MARK + '\n' + REAL, 0).action === 'done' &&
      powerPassVerdict('on', 1, MARK_ON + '\n' + REAL, 0).action === 'done'
  );
  check(
    'verdict: clean exit 0 WITHOUT a log/marker -> fail (missing build dir, round-11 P2-1)',
    powerPassVerdict('off', 0, '', 0).action === 'fail' && powerPassVerdict('on', 0, '', 0).action === 'fail'
  );
  check(
    "verdict: the other pass's marker is not evidence",
    powerPassVerdict('off', 0, MARK_ON, 0).action === 'fail' && powerPassVerdict('on', 0, MARK, 0).action === 'fail'
  );
  check(
    'verdict: transient retries then fails (attempts 0,1 retry / 2 fail)',
    powerPassVerdict('on', 1, TRANSIENT, 0).action === 'retry' &&
      powerPassVerdict('on', 1, TRANSIENT, 1).action === 'retry' &&
      powerPassVerdict('on', 1, TRANSIENT, 2).action === 'fail'
  );
  check('verdict: OFF pass WITHOUT the marker + unknown error -> fail (round-10 P2-1)', powerPassVerdict('off', 1, REAL, 0).action === 'fail');
  check('verdict: ON pass WITHOUT the marker + unknown error -> fail', powerPassVerdict('on', 1, REAL, 0).action === 'fail');
  check('verdict: a pass that never started (undefined) -> fail, either state', powerPassVerdict('off', undefined, '', 0).action === 'fail' && powerPassVerdict('on', undefined, '', 0).action === 'fail');
  check(
    'verdict: undefined + marker -> fail (never started; a marker could only be stale, round-12 P3-1)',
    powerPassVerdict('off', undefined, MARK, 0).action === 'fail' && powerPassVerdict('on', undefined, MARK_ON, 0).action === 'fail'
  );
}

// 5. the unsupported-link gate inputs (WCH manuals: rail control is
// LinkE/DAPLink/LinkW ONLY — the plain WCH-Link must be rejected BEFORE the
// passes run, and unknown ids are never guessed)
{
  check('gate: plain WCH-Link (0/1) has NO rail control', linkSupportsPowerOutput(0) === false && linkSupportsPowerOutput(1) === false);
  check('gate: LinkE (2/18) supported', linkSupportsPowerOutput(2) === true && linkSupportsPowerOutput(18) === true);
  check('gate: DAPLink (4) supported', linkSupportsPowerOutput(4) === true);
  check('gate: LinkW (5/133) supported', linkSupportsPowerOutput(5) === true && linkSupportsPowerOutput(133) === true);
  check('gate: unknown id / no query result -> undefined (never guessed)', linkSupportsPowerOutput(99) === undefined && linkSupportsPowerOutput(undefined) === undefined);
}

// 6. the OFF-pass tolerance must NOT swallow a missing pow command: an old
// OpenOCD fork (or a build without the rail commands) reports
// "invalid command name" — that is a real failure on BOTH passes, never the
// expected init failure of the power-down
{
  check('verdict: invalid command name fails the OFF pass', powerPassVerdict('off', 1, 'invalid command name "pow3v3"', 0).action === 'fail');
  check('verdict: invalid command name fails the ON pass', powerPassVerdict('on', 1, 'invalid command name "pow5v"', 0).action === 'fail');
}

// 7. freshLogPath (round-12 P3-2, moved in round16 P3 #6): the two failure
// modes round 11 fixed must stay fixed — metadata-dir creation, and the
// unique-name fallback when the old log cannot be deleted. The log now lands
// in <root>/.vscode/mrvc/power so an MRVC power log never blocks
// mrvc_delete_output. A private temp dir per run; nothing outside it is
// touched.
{
  const ROOT2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-power-'));
  try {
    const buildDir = path.join(ROOT2, 'obj');
    const powerDir = path.join(ROOT2, '.vscode', 'mrvc', 'power');
    const p1 = freshLogPath(ROOT2, buildDir, 'mrvc_power_off', 0);
    check(
      'fresh log: missing metadata dir is created, primary name returned under .vscode/mrvc/power',
      fs.existsSync(powerDir) && p1 === path.join(powerDir, 'mrvc_power_off.log')
    );
    // deterministic stand-in for an indexer/AV lock: a DIRECTORY at the
    // primary log name makes rmSync(force) throw, exactly like a held file
    const primary = path.join(powerDir, 'mrvc_power_on.log');
    fs.mkdirSync(primary);
    const p2 = freshLogPath(ROOT2, buildDir, 'mrvc_power_on', 1);
    check(
      'fresh log: held primary falls back to a unique name in the same dir',
      p2 !== primary && path.dirname(p2) === powerDir && path.basename(p2).startsWith('mrvc_power_on.') && fs.statSync(primary).isDirectory()
    );
    let escaped = false;
    try {
      freshLogPath(ROOT2, path.join(ROOT2, '..', 'outside-the-root'), 'mrvc_power_off', 0);
    } catch {
      escaped = true;
    }
    check('fresh log: a build dir outside the project root is rejected', escaped);
    check(
      'fresh log: the log does NOT land in the build dir (delete-output stays possible)',
      !fs.existsSync(path.join(buildDir, 'mrvc_power_off.log'))
    );
  } finally {
    fs.rmSync(ROOT2, { recursive: true, force: true });
  }
}

// 6. download-side single-sample contract (round49 P2): powerOffBeforeDownload
//    must run the OFF pass with the CALLER's voltage — never re-read the
//    session rail. A switch made inside a pre-download modal would otherwise
//    split one download across two voltages (OFF at the new value, the plan's
//    ON step at the old one). Driven through the real vscode/powerCycle module
//    with vscode/taskRunner/projects stubbed; the task stub writes the OFF
//    success marker so the pass completes on the first attempt.
{
  const ROOT6 = path.join(os.tmpdir(), 'mrvc-powerrail-test');
  fs.rmSync(ROOT6, { recursive: true, force: true });
  const buildDir = path.join(ROOT6, 'obj');
  fs.mkdirSync(buildDir, { recursive: true });
  const openocd = path.join(ROOT6, 'openocd.exe');
  const boardCfg = path.join(ROOT6, 'wch-riscv.cfg');
  fs.writeFileSync(openocd, '');
  fs.writeFileSync(boardCfg, '');

  let settings = { 'flash.powerOffDelayMs': 0, 'openocd.config': boardCfg };
  const tasks = [];
  const vscodeStub = {
    window: {
      showErrorMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showInformationMessage: async () => undefined,
    },
    workspace: {
      getConfiguration: () => ({ get: (key, dflt) => (key in settings ? settings[key] : dflt) }),
    },
    Task: class {
      constructor(def, name, source, execution) {
        this.def = def;
        this.name = name;
        this.execution = execution;
      }
    },
    ProcessExecution: class {
      constructor(command, args, options) {
        this.command = command;
        this.args = args;
        this.options = options;
      }
    },
    TaskRevealKind: { Always: 1 },
    TaskPanelKind: { Dedicated: 1 },
  };
  const projectsStub = { getInstall: () => ({ openocdCfg: boardCfg }), ProjectStore: class {} };
  const taskRunnerStub = {
    // the OpenOCD pass "runs": write its own success marker into the log the
    // recipe carries via -l, then exit 0 — exactly what the real task does
    waitTaskProcess: async (task) => {
      tasks.push(task);
      const args = task.execution.args;
      const log = args[args.indexOf('-l') + 1];
      fs.writeFileSync(log, task.def.task === 'power-off' ? 'MRVC_POWER_OFF_OK\n' : 'MRVC_POWER_ON_OK\n');
      return 0;
    },
  };

  // round16 P3 #66: flash.js consumes the build registry from ./tasks; the
  // behavior check at the end drives the REAL download entry, so these are
  // the only exports it needs to reach its first exit (getInstall null).
  const flashTasksStub = { anyBuildActive: () => false, beginExternalBuild: () => () => {} };

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const from = (parent && parent.filename) || '';
    if (request === 'vscode') return vscodeStub;
    if (request === './projects' && /powerCycle\.js$/.test(from)) return projectsStub;
    if (request === './taskRunner' && /powerCycle\.js$/.test(from)) return taskRunnerStub;
    if (request === './projects' && /flash\.js$/.test(from)) return { getInstall: () => null, ProjectStore: class {} };
    if (request === './tasks' && /flash\.js$/.test(from)) return flashTasksStub;
    return originalLoad.apply(this, arguments);
  };
  try {
    const { powerOffBeforeDownload } = require(path.join(DEVELOP_DIR, 'out', 'vscode', 'powerCycle.js'));
    const { notePowerOutputRail, resetPowerOutputRail } = require(path.join(DEVELOP_DIR, 'out', 'core', 'powerState.js'));
    const project = { projectName: 'Demo', root: ROOT6, buildDir };
    const cfg = vscodeStub.workspace.getConfiguration();

    // the desync scenario: the session rail has ALREADY been switched to 5 V
    // (as it would be by a QuickPick in a pre-download modal), but the plan
    // was generated with the earlier 3.3 V sample — the OFF pass must use
    // the injected sample, not the session value
    notePowerOutputRail('5v');
    let returned = await powerOffBeforeDownload(project, { openocdExe: openocd }, cfg, '3v3');
    check('rail: OFF pass uses the caller sample, not the switched session rail', returned === '3v3' && tasks.some((tk) => tk.execution.args.includes('pow3v3 off')));
    check('rail: the switched 5 V never leaks into the OFF argv', tasks.every((tk) => !tk.execution.args.includes('pow5v off')));

    // the matching case: injected 5 V lands on the 5 V rail commands
    tasks.length = 0;
    returned = await powerOffBeforeDownload(project, { openocdExe: openocd }, cfg, '5v');
    check('rail: an injected 5 V sample drives pow5v off and is returned', returned === '5v' && tasks.some((tk) => tk.execution.args.includes('pow5v off')));

    // undefined sample (no power-off flow) → no pass at all
    tasks.length = 0;
    returned = await powerOffBeforeDownload(project, { openocdExe: openocd }, cfg, undefined);
    check('rail: an undefined sample runs no pass and returns null', returned === null && tasks.length === 0);

    // wiring: flash.ts samples the rail EXACTLY once and hands that sample to
    // powerOffBeforeDownload; powerOffBeforeDownload itself never re-reads it
    const flashSrc = fs.readFileSync(path.join(DEVELOP_DIR, 'src', 'vscode', 'flash.ts'), 'utf8');
    const pcSrc = fs.readFileSync(path.join(DEVELOP_DIR, 'src', 'vscode', 'powerCycle.ts'), 'utf8');
    check('rail: flash.ts samples the session rail exactly once', (flashSrc.match(/powerOutputRail\(/g) || []).length === 1);
    check('rail: flash.ts passes its sample into the OFF pass', /powerOffBeforeDownload\(view,\s*install,\s*cfg,\s*powerOn,\s*token\b/.test(flashSrc));
    const fnStart = pcSrc.indexOf('export async function powerOffBeforeDownload');
    const fnEnd = pcSrc.indexOf('\nexport ', fnStart + 10);
    check('rail: powerOffBeforeDownload never re-reads the session rail', !(pcSrc.slice(fnStart, fnEnd).includes('powerOutputRail(')));

    // round50 P3: while an mrvc-flash task is in flight the rail switch must
    // be refuse-able — the in-flight latch lives in the same module. A task
    // whose completion we hold back keeps the latch raised until it resolves.
    const { executeFlashTask, flashTaskActive, linkOpActive, runLinkOperation } = require(path.join(DEVELOP_DIR, 'out', 'vscode', 'powerCycle.js'));
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const originalWait = taskRunnerStub.waitTaskProcess;
    taskRunnerStub.waitTaskProcess = async (task) => {
      tasks.push(task);
      const args = task.execution.args;
      const log = args[args.indexOf('-l') + 1];
      await gate;
      fs.writeFileSync(log, task.def.task === 'power-off' ? 'MRVC_POWER_OFF_OK\n' : 'MRVC_POWER_ON_OK\n');
      return 0;
    };
    check('rail: latch idle before any task', flashTaskActive() === false && linkOpActive() === false);
    const pending = powerOffBeforeDownload(project, { openocdExe: openocd }, cfg, '3v3');
    await new Promise((r) => setTimeout(r, 10)); // let the task start
    check('rail: task latch raised while the OFF pass is in flight', flashTaskActive() === true);
    release();
    await pending;
    check('rail: task latch cleared after the pass resolves', flashTaskActive() === false);

    // round51 P3: the OPERATION latch must span the whole download/reset
    // lifecycle — including the powerOffDelayMs sleep AFTER the OFF task has
    // ended, where the task-level latch is already zero (a probe there used
    // to read false and the QuickPick could rewrite the Info row mid-op).
    settings['flash.powerOffDelayMs'] = 150;
    tasks.length = 0;
    let probeDuringDelay = false;
    let probeTaskLevel = false;
    const op = runLinkOperation(async () => {
      const r = await powerOffBeforeDownload(project, { openocdExe: openocd }, cfg, '3v3');
      return r;
    });
    await new Promise((r) => setTimeout(r, 60)); // OFF done, inside the 150 ms sleep
    probeDuringDelay = linkOpActive();
    probeTaskLevel = flashTaskActive();
    const opResult = await op;
    check('rail: operation latch raised through the powerOffDelayMs window', probeDuringDelay === true && opResult === '3v3');
    check('rail: the task-level latch alone misses the delay window (why op level exists)', probeTaskLevel === false);
    check('rail: operation latch cleared after it completes', linkOpActive() === false);
    settings['flash.powerOffDelayMs'] = 0;

    // wiring: the QuickPick command consults the OPERATION latch before
    // showing options, and both entries run under runLinkOperation
    const extSrc = fs.readFileSync(path.join(DEVELOP_DIR, 'src', 'extension.ts'), 'utf8');
    const cmdStart = extSrc.indexOf("reg('mrvc.powerOutputRail'");
    const cmdEnd = extSrc.indexOf('});', cmdStart + 10);
    check('rail: switch command refuses while a link operation is in flight', extSrc.slice(cmdStart, cmdEnd).includes('if (linkOpActive())'));
    check('rail: i18n carries the busy notice', /powerRailBusy:\s*\{/.test(fs.readFileSync(path.join(DEVELOP_DIR, 'src', 'core', 'i18n.ts'), 'utf8')));
    // round16 P3 #66: the download entry's latch is asserted by DRIVING the
    // real entry (the old source-text match broke on every legal call-shape
    // change and hid real regressions). With getInstall null the pipeline
    // exits at its first check; the operation latch must be raised from the
    // call until it settles — removing runLinkOperation turns this red.
    const lockPath = path.join(ROOT6, 'link-op.lock');
    const prevLockPath = process.env.MRVC_LINK_LOCK_PATH;
    process.env.MRVC_LINK_LOCK_PATH = lockPath;
    try {
      const flash = require(path.join(DEVELOP_DIR, 'out', 'vscode', 'flash.js'));
      const pending = flash.downloadProject({ active: null }, { projectName: 'Demo', root: ROOT6 });
      const latchDuringDownload = linkOpActive() === true;
      // sample the LOCK while the pipeline is still pending: asserting only
      // that it is gone afterwards would pass even if the acquisition were
      // deleted entirely (round16 follow-up)
      const lockHeldDuringDownload = fs.existsSync(lockPath);
      const downloadResult = await pending;
      check(
        'rail: the download entry runs under the operation latch and HOLDS the link lock',
        latchDuringDownload && lockHeldDuringDownload && downloadResult === false
      );
      check('rail: the operation latch is released after the download settles', linkOpActive() === false);
      check('rail: the download entry releases its link lock', !fs.existsSync(lockPath));
    } finally {
      if (prevLockPath === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
      else process.env.MRVC_LINK_LOCK_PATH = prevLockPath;
    }
    check('rail: the Power-Off Reset entry runs under the operation latch', /runLinkOperation\(\(\) => powerOffResetInner\(store,\s*project\b/.test(pcSrc));
    taskRunnerStub.waitTaskProcess = originalWait;

    resetPowerOutputRail();
  } finally {
    Module._load = originalLoad;
    fs.rmSync(ROOT6, { recursive: true, force: true });
  }
}

console.log(failures ? `\n${failures} FAILURES` : '\nall power-cycle tests passed');
process.exit(failures ? 1 : 0);
