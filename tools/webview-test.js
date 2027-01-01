/*
 * Webview render verification: stub the vscode module, load the compiled
 * ConfigView, capture the REAL generated properties-page HTML (all script
 * blocks with interpolations resolved and template escapes evaluated),
 * then syntax-check every <script> block the browser would execute.
 * Also asserts the CSP meta and the jsonForScript escaping.
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');
const testEnv = require('./test-env.js');

// each createWebviewPanel() yields a FRESH panel (multi-session Properties):
// `stubPanel` always points at the newest one, `panels` keeps every panel
let stubPanel;
const panels = [];
// the Properties session panel of the main store (PROJ): its position in
// `panels` is not stable — earlier fixtures create panels too
let projPanel;
const makePanel = () => {
  const p = {
    title: '',
    revealCount: 0,
    disposed: false,
    reveal() {
      this.revealCount++;
    },
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      for (const cb of this._disposeCbs.splice(0)) cb();
    },
    _disposeCbs: [],
    onDidDispose(cb) {
      this._disposeCbs.push(cb);
      return { dispose() {} };
    },
    webview: {
      _handlers: [],
      _posted: [],
      onDidReceiveMessage(cb) {
        this._handlers.push(cb);
        return { dispose() {} };
      },
      postMessage(msg) {
        this._posted.push(msg);
        return Promise.resolve(true);
      },
    },
  };
  panels.push(p);
  stubPanel = p;
  return p;
};
const vscodeStub = {
  window: {
    createWebviewPanel: makePanel,
    showErrorMessage: () => undefined,
    // real VSCode returns a Thenable; announceInstallNotes chains .then on it
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => undefined,
    showOpenDialog: () => Promise.resolve([]),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    setStatusBarMessage: () => undefined,
    createTreeView: () => ({ dispose() {} }),
    createTerminal: () => ({ show() {}, sendText() {} }),
    withProgress: (_o, t) => t({ isCancellationRequested: false }),
    showQuickPick: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
  },
  ProgressLocation: { Notification: 15, Window: 10 },
  workspace: {
    // mrvc.mrs2InstallPath resolves to a real MRS2 install when one exists
    // on this machine (default C:\MounRiver otherwise) — the chip picker
    // render path then exercises a live SDK scan where available. The
    // extension requires a CONFIGURED install, so the stub models the setting
    // the way a real settings.json would: a global value that `inspect` reports.
    getConfiguration: () => ({
      get: (k, d) => {
        if (k === 'mrs2InstallPath') {
          const found = testEnv.mrs('mrs2');
          if (found) return found;
        }
        return d;
      },
      inspect: (k) => ({
        key: 'mrvc.' + k,
        globalValue:
          k === 'mrs2InstallPath'
            ? testEnv.mrs('mrs2')
            : undefined,
        workspaceValue: undefined,
        workspaceFolderValue: undefined,
      }),
      update: async () => {},
    }),
    workspaceFolders: [],
    createFileSystemWatcher: () => ({ onDidChange() { return { dispose() {} }; }, onDidCreate() { return { dispose() {} }; }, onDidDelete() { return { dispose() {} }; }, dispose() {} }),
    onDidChangeWorkspaceFolders() { return { dispose() {} }; },
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: () => Promise.resolve() },
  tasks: {
    taskExecutions: [],
    _endListeners: [],
    onDidEndTaskProcess(cb) {
      this._endListeners.push(cb);
      return { dispose: () => { const i = this._endListeners.indexOf(cb); if (i >= 0) this._endListeners.splice(i, 1); } };
    },
    _fireEnd(exec, exitCode) {
      for (const cb of [...this._endListeners]) cb({ execution: exec, exitCode });
    },
    executeTask: () => Promise.resolve({ task: {}, terminate() {} }),
  },
  Task: class {
    constructor(definition, scope, name, execution, problemMatchers) {
      if (typeof scope === 'string') {
        this.definition = definition;
        this.name = scope;
        this.source = name;
        this.execution = execution;
        this.problemMatchers = problemMatchers;
      } else {
        this.definition = definition;
        this.scope = scope;
        this.name = name;
        this.source = execution;
        this.execution = problemMatchers;
      }
    }
  },
  ProcessExecution: class {
    constructor(processPath, args, options) {
      this.process = processPath;
      this.args = args;
      this.options = options;
    }
  },
  Uri: { file: (f) => ({ fsPath: f, with: () => ({}) }) },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TaskGroup: { Build: 'build' },
  TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
  TaskPanelKind: { Shared: 1, Dedicated: 2 },
  FileDecoration: class {},
  ThemeColor: class {},
  QuickPickItemKind: { Separator: -1, Default: 0 },
  EventEmitter: class {
    constructor() {
      this.listeners = [];
      this.event = (cb) => {
        this.listeners.push(cb);
        return { dispose: () => { const i = this.listeners.indexOf(cb); if (i >= 0) this.listeners.splice(i, 1); } };
      };
    }
    fire(v) { for (const cb of [...this.listeners]) cb(v); }
    dispose() { this.listeners = []; }
  },
  RelativePattern: class {},
  ViewColumn: { Active: 1 },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode-stub';
  return origResolve.call(this, request, ...args);
};
require.cache['vscode-stub'] = { id: 'vscode-stub', filename: 'vscode-stub', loaded: true, exports: vscodeStub };

const { ConfigView } = require(path.join(__dirname, '..', 'out', 'vscode', 'configView.js'));

// field metadata for the P3-2 assertions (literal path keeps static analysis quiet)
const { FIELDS } = require('../out/vscode/configView.js');

let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || extra === undefined ? '' : ` | ${extra}`}`);
  if (!cond) failures++;
};

const { Cproject, validateBuildIdentityField } = require(path.join(__dirname, '..', 'out', 'core', 'cproject.js'));
const { readTemplate } = require(path.join(__dirname, '..', 'out', 'core', 'templateFile.js'));
const { readProjectFile } = require(path.join(__dirname, '..', 'out', 'core', 'projectFile.js'));
const { syncableRows } = require('../out/vscode/syncPage.js');

/** Drive the config-view confirm overlay: take its script VERBATIM out of
 * the rendered HTML and run it against a fake DOM. The round16 P2-7 defect
 * was a confirm that never resolved inside the sandboxed webview, so the
 * test must observe the promises settle: clean → true without opening;
 * Discard → true; Cancel/Escape → false; a superseding request resolves the
 * earlier one false (round16 follow-up — text matching alone could not
 * catch a settleConfirm bound to the wrong button/value). */
async function driveConfirmOverlay(html) {
  const start = html.indexOf('let confirmResolve = null;');
  const end = html.indexOf('const rebaseAndFlash', start);
  check('webview: confirm overlay block located', start >= 0 && end > start);
  const handlers = {};
  const dlg = { hidden: true, addEventListener: (ev, fn) => (handlers['dlg:' + ev] = fn) };
  const msgEl = { textContent: '' };
  const mkBtn = (name) => ({ addEventListener: (ev, fn) => (handlers[name + ':' + ev] = fn), focus() {} });
  const okBtn = mkBtn('ok');
  const cancelBtn = mkBtn('cancel');
  const fakeDocument = {
    getElementById: (id) =>
      id === 'confirmdlg' ? dlg : id === 'confirmdmsg' ? msgEl : id === 'confirmdok' ? okBtn : id === 'confirmdcancel' ? cancelBtn : null,
  };
  let dirty = false;
  const src = html.slice(start, end);
  const api = new Function('document', 'pageDirty', `${src}; return { confirmDiscard, settleConfirm };`)(fakeDocument, () => dirty);
  const cleanRes = await api.confirmDiscard('clean?');
  check('webview: a clean page resolves true without opening the overlay', cleanRes === true && dlg.hidden === true);
  dirty = true;
  const discardP = api.confirmDiscard('discard?');
  check('webview: dirty page opens the overlay with the message', dlg.hidden === false && msgEl.textContent === 'discard?');
  handlers['ok:click']();
  check('webview: Discard resolves true and closes the overlay', (await discardP) === true && dlg.hidden === true);
  const cancelP = api.confirmDiscard('cancel?');
  handlers['cancel:click']();
  check('webview: Cancel resolves false and closes the overlay', (await cancelP) === false && dlg.hidden === true);
  const escP = api.confirmDiscard('escape?');
  handlers['dlg:keydown']({ key: 'Enter' });
  check('webview: other keys leave the overlay open', dlg.hidden === false);
  handlers['dlg:keydown']({ key: 'Escape' });
  check('webview: Escape resolves false', (await escP) === false && dlg.hidden === true);
  const first = api.confirmDiscard('first?');
  const second = api.confirmDiscard('second?');
  check('webview: a superseding request resolves the earlier one false', (await first) === false && dlg.hidden === false && msgEl.textContent === 'second?');
  api.settleConfirm(true);
  check('webview: the newer request still settles true', (await second) === true && dlg.hidden === true);
}

(async () => {
  // ---- standalone webview & SyncPage assertions (run even without EVT LED tree) ----
  {
    const r14W = path.join(__dirname, '..', '.scratch', 'r14-webview-standalone');
    fs.rmSync(r14W, { recursive: true, force: true });
    fs.mkdirSync(r14W, { recursive: true });
    fs.writeFileSync(path.join(r14W, '.project'), '<?xml version="1.0"?><projectDescription><name>S</name></projectDescription>');
    fs.writeFileSync(
      path.join(r14W, '.cproject'),
      '<?xml version="1.0"?><cproject><cconfiguration id="x" name="obj"><storageModule moduleId="cdtBuildSystem" version="4.0.0"><configuration id="x" artifactName="S" name="obj"><folderInfo><toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.elf.release"><tool id="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.linker.1" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.linker"/></toolChain></folderInfo></configuration></storageModule></cconfiguration></cproject>'
    );
    fs.writeFileSync(path.join(r14W, '.template'), 'Series=CH32V30X\nMCU=CH32V307VCT6\nAddress=0x08000000\n');

    // round13 P2 #4 + round14 #11: exported syncableRows aligns bool model defaults
    const projS = {
      root: r14W,
      projectName: 'S',
      projectDisplayName: 'S',
      cproject: Cproject.load(r14W, { repairProject: false }),
      projectFile: readProjectFile(r14W),
      template: readTemplate(r14W),
      toolchain: () => undefined,
      logicPathOf: () => undefined,
      reload() {
        this.cproject = Cproject.load(r14W, { repairProject: false });
      },
      buildDir: path.join(r14W, 'obj'),
      hexPath: path.join(r14W, 'obj', 'S.hex'),
    };
    const rows = syncableRows(projS);
    const rowVal = (suf) => rows.find((r) => r.field.suffix === suf)?.value;
    check('round13 P2 #4 / round14 #11: omitted createflash seeds "1"', rowVal('addtools.createflash') === '1', String(rowVal('addtools.createflash')));
    check('round13 P2 #4 / round14 #11: omitted c.linker.gcsections seeds "1"', rowVal('c.linker.gcsections') === '1', String(rowVal('c.linker.gcsections')));
    check('round13 P2 #4 / round14 #11: omitted createlisting & printsize align with Cproject default ("0")', rowVal('addtools.createlisting') === '0' && rowVal('addtools.printsize') === '0');

    // round14 #8: ConfigView fieldHtml renders omitted createlisting & printsize UNCHECKED (aligns with readBool)
    const standaloneStore = {
      active: projS,
      all: [projS],
      onDidChange: () => ({ dispose() {} }),
      get: (r) => (r === projS.root ? projS : undefined),
      setActive() {},
      // a BuildManager run suspends watcher-driven tree refreshes for the
      // whole run; the stub has no watchers but needs the methods
      suspendTreeRefresh() {},
      resumeTreeRefresh() {},
    };
    const standaloneCtx = { subscriptions: [], extensionUri: { fsPath: path.join(__dirname, '..') } };
    const viewS = new ConfigView(standaloneStore, standaloneCtx);
    await viewS.show(projS);
    const htmlS = stubPanel.webview.html;
    const initS = viewS.initialFor(r14W);
    const tagChecked = (key) => new RegExp(`<input[^>]*data-key="${key}"[^>]*checked`).test(htmlS);
    check(
      'round14 #8: Properties HTML renders omitted createlisting/printsize unchecked and createflash checked',
      !tagChecked('lst') && !tagChecked('size') && tagChecked('flash') && initS?.get('lst') === '0' && initS?.get('size') === '0' && initS?.get('flash') === '1',
      JSON.stringify({ lstInit: initS?.get('lst'), sizeInit: initS?.get('size'), flashInit: initS?.get('flash') })
    );

    // round14 #3: build identity validation in core & ConfigView Apply
    check(
      'round14 #3: validateBuildIdentityField validates dangerous identity strings and allows ProjName/empty when permitted',
      typeof validateBuildIdentityField('artifactName', 'bad#1') === 'string' &&
        typeof validateBuildIdentityField('outputPrefix', 'dir/pre', { allowEmpty: true }) === 'string' &&
        typeof validateBuildIdentityField('artifactExtension', 'elf;rm', { allowEmpty: true }) === 'string' &&
        validateBuildIdentityField('artifactName', '${ProjName}', { allowProjNameMacro: true }) === undefined &&
        validateBuildIdentityField('outputPrefix', '', { allowEmpty: true }) === undefined
    );
    const beforeCp = fs.readFileSync(path.join(r14W, '.cproject'), 'utf8');
    const untouchedS = Object.fromEntries(initS ?? []);
    const badPanel = stubPanel;
    const badValues = { ...untouchedS, artifactname: 'fw#bad' };
    for (const h of badPanel.webview._handlers) await h({ command: 'save', values: badValues });
    await new Promise((r) => setTimeout(r, 100));
    const afterCp = fs.readFileSync(path.join(r14W, '.cproject'), 'utf8');
    check('round14 #3: ConfigView save rejects invalid artifactname without modifying .cproject', afterCp === beforeCp);

    // round15 #12: Apply persists trimmed identity values so leading/trailing spaces never break makefile generation
    const { generateMakefiles: genMk15 } = require(path.join(__dirname, '..', 'out', 'core', 'makefile.js'));
    const trimValues = { ...untouchedS, artifactname: '   ', artifactext: ' axf ', outprefix: ' pre_ ' };
    for (const h of badPanel.webview._handlers) await h({ command: 'save', values: trimValues });
    await new Promise((r) => setTimeout(r, 100));
    const trimmedCp = Cproject.load(r14W, { repairProject: false });
    let genOkAfterTrim = false;
    try {
      genMk15(trimmedCp, {
        name: 'GCC12', dir: '', prefix: 'riscv-wch-elf-',
        compilerC: 'riscv-wch-elf-gcc', compilerCpp: 'riscv-wch-elf-g++',
        linkerC: 'riscv-wch-elf-gcc', linkerCpp: 'riscv-wch-elf-g++',
        debugger: 'riscv-wch-elf-gdb', objcopy: 'riscv-wch-elf-objcopy',
        objdump: 'riscv-wch-elf-objdump', size: 'riscv-wch-elf-size',
      });
      genOkAfterTrim = true;
    } catch {
      genOkAfterTrim = false;
    }
    check(
      'round15 #12: ConfigView save persists trimmed artifactname/artifactext/outprefix and generates makefiles cleanly',
      trimmedCp.artifactNameRaw === '${ProjName}' &&
        trimmedCp.artifactExtension === 'axf' &&
        trimmedCp.outputPrefix === 'pre_' &&
        genOkAfterTrim,
      JSON.stringify({ raw: trimmedCp.artifactNameRaw, ext: trimmedCp.artifactExtension, pre: trimmedCp.outputPrefix, genOkAfterTrim })
    );

    // round15 #5 third point: describeLinkLockFailure distinguishes held vs symlink/io_error
    const powerCycleMod = require('../out/vscode/powerCycle.js');
    const heldDesc = powerCycleMod.describeLinkLockFailure({ acquired: false, lockPath: '/tmp/l', reason: 'held', owner: 'mcp:mrvc_flash', pid: 42 });
    const symDesc = powerCycleMod.describeLinkLockFailure({ acquired: false, lockPath: '/tmp/l', reason: 'symlink', error: 'symlink dir' });
    check(
      'round15 #5: describeLinkLockFailure reports holder for held and diagnostic error for symlink/io_error',
      heldDesc.isBusy === true && heldDesc.message.includes('mcp:mrvc_flash') && heldDesc.message.includes('42') &&
        symDesc.isBusy === false && symDesc.message.includes('/tmp/l'),
      JSON.stringify({ heldDesc, symDesc })
    );

    // round15 #6: powerOffBeforeDownload restores ON even when OFF fails without cancellation
    {
      const fakeOcd = path.join(r14W, 'fake-ocd.exe');
      const fakeCfg = path.join(r14W, 'fake.cfg');
      fs.writeFileSync(fakeOcd, 'ocd');
      fs.writeFileSync(fakeCfg, 'cfg');
      const savedExec = vscodeStub.tasks.executeTask;
      const savedGetCfg = vscodeStub.workspace.getConfiguration;
      const seenTasks = [];
      vscodeStub.workspace.getConfiguration = () => ({
        get: (k, d) => (k === 'openocd.path' ? fakeOcd : k === 'openocd.config' ? fakeCfg : d),
        inspect: () => ({}),
        update: async () => {},
      });
      vscodeStub.tasks.executeTask = (task) => {
        seenTasks.push(task.definition.task);
        const exec = { task, terminate() {} };
        setTimeout(() => vscodeStub.tasks._fireEnd(exec, 1), 15);
        return Promise.resolve(exec);
      };
      const origSleep = powerCycleMod.sleep;
      try {
        const resOff = await powerCycleMod.powerOffBeforeDownload(
          projS,
          { root: r14W, openocdExe: fakeOcd, openocdCfg: fakeCfg, flavor: 'mrs2', label: 'MRS2', resourcesDir: r14W, makeBin: r14W, toolchains: [] },
          vscodeStub.workspace.getConfiguration(),
          '3v3'
        );
        check(
          'round15 #6: non-cancelled OFF failure triggers ON restore pass',
          resOff === null && seenTasks.includes('power-off') && seenTasks.includes('power-on'),
          JSON.stringify({ resOff, seenTasks })
        );
      } finally {
        vscodeStub.tasks.executeTask = savedExec;
        vscodeStub.workspace.getConfiguration = savedGetCfg;
        void origSleep;
      }
    }

    // round16 #17 (was round15 #15): openLinkUtility holds the cross-process
    // lock but does NOT raise the in-process operation latch, and build
    // gates IGNORE a utility-owned lock (a utility session does not write
    // outputs) — a Build during it must start, while flash/power stay strict.
    {
      const cp = require('child_process');
      const { EventEmitter } = require('events');
      const flashMod = require('../out/vscode/flash.js');
      const projectsMod = require('../out/vscode/projects.js');
      const tasksMod = require('../out/vscode/tasks.js');
      const { BuildManager } = tasksMod;
      const fakeUtil = path.join(r14W, 'WCH-LinkUtility.exe');
      fs.writeFileSync(fakeUtil, 'util');
      const savedGetInstall = projectsMod.getInstall;
      const savedSpawn = cp.spawn;
      const savedWarn = vscodeStub.window.showWarningMessage;
      const savedErr = vscodeStub.window.showErrorMessage;
      const warnings = [];
      const errors = [];
      vscodeStub.window.showWarningMessage = (m) => {
        warnings.push(m);
        return undefined;
      };
      vscodeStub.window.showErrorMessage = (m) => {
        errors.push(m);
        return undefined;
      };
      const spawned = [];
      cp.spawn = (cmd, args, opts) => {
        if (String(cmd) === fakeUtil) {
          const child = new EventEmitter();
          child.cmd = cmd;
          child.args = args;
          child.opts = opts;
          spawned.push(child);
          return child;
        }
        return savedSpawn.call(cp, cmd, args, opts);
      };
      projectsMod.getInstall = () => ({ linkUtilityExe: fakeUtil, makeBin: r14W, openocdExe: r14W, openocdCfg: r14W, resourcesDir: r14W, toolchains: [] });
      const prevLockEnv = process.env.MRVC_LINK_LOCK_PATH;
      process.env.MRVC_LINK_LOCK_PATH = path.join(r14W, 'r15-util.lock');
      try {
        flashMod.openLinkUtility();
        await new Promise((r) => setTimeout(r, 30));
        const activeWhileUtil = powerCycleMod.linkOpActive();
        const lockFileExists = fs.existsSync(process.env.MRVC_LINK_LOCK_PATH);
        const utilProc = spawned[0];
        const bt = new BuildManager(standaloneStore);
        // the build must reach runInner (past the link gate): stub it out so
        // the fixture needs no toolchain/make, and count the call
        const origRunInner = BuildManager.prototype.runInner;
        let started = 0;
        BuildManager.prototype.runInner = async function () {
          started++;
        };
        try {
          await bt.run('build', projS);
        } finally {
          BuildManager.prototype.runInner = origRunInner;
        }
        const buildStarted = started === 1;
        const busyWarned = warnings.some((w) => /WCH-Link/i.test(String(w)));
        utilProc.emit('exit', 0, null);
        await new Promise((r) => setTimeout(r, 30));
        const releasedAfterEnd = !fs.existsSync(process.env.MRVC_LINK_LOCK_PATH);
        // Re-opening after exit must acquire cleanly (no stuck lock!) and release on spawn error too
        flashMod.openLinkUtility();
        const utilProc2 = spawned[1];
        const lockExists2 = fs.existsSync(process.env.MRVC_LINK_LOCK_PATH);
        utilProc2.emit('error', new Error('simulated spawn error'));
        const releasedAfterErr = !fs.existsSync(process.env.MRVC_LINK_LOCK_PATH);
        check(
          'round16 #17: utility holds the link lock via direct process spawn (not ConPTY task), allows Build, and releases immediately on exit/error',
          Boolean(utilProc) &&
            !activeWhileUtil &&
            lockFileExists &&
            buildStarted &&
            !busyWarned &&
            releasedAfterEnd &&
            Boolean(utilProc2) &&
            lockExists2 &&
            releasedAfterErr,
          JSON.stringify({
            spawned: spawned.length,
            activeWhileUtil,
            lockFileExists,
            buildStarted,
            busyWarned,
            releasedAfterEnd,
            lockExists2,
            releasedAfterErr,
            warnings,
            errors,
          })
        );
      } finally {
        projectsMod.getInstall = savedGetInstall;
        cp.spawn = savedSpawn;
        vscodeStub.window.showWarningMessage = savedWarn;
        vscodeStub.window.showErrorMessage = savedErr;
        if (prevLockEnv === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
        else process.env.MRVC_LINK_LOCK_PATH = prevLockEnv;
      }
    }

    // review 12-21: a transient bindToChildPid refusal right after spawning the
    // utility is retried for a short window, so a host exit while the GUI still
    // runs keeps the lock (detached to the child PID) instead of releasing it
    {
      const cp = require('child_process');
      const { EventEmitter } = require('events');
      const linkLockMod = require('../out/core/linkLock.js');
      const flashMod = require('../out/vscode/flash.js');
      const projectsMod = require('../out/vscode/projects.js');
      const fakeUtil = path.join(r14W, 'WCH-LinkUtility-retry.exe');
      fs.writeFileSync(fakeUtil, 'util retry');
      const savedGetInstall = projectsMod.getInstall;
      const savedSpawn = cp.spawn;
      const savedAcquire = linkLockMod.tryAcquireLinkLock;
      const prevLockEnv = process.env.MRVC_LINK_LOCK_PATH;
      const lockFile = path.join(r14W, 'r1221-bind-retry.lock');
      process.env.MRVC_LINK_LOCK_PATH = lockFile;
      let bindAttempts = 0;
      linkLockMod.tryAcquireLinkLock = (opts) => {
        const res = savedAcquire(opts);
        if (res.acquired && res.handle.bindToChildPid) {
          const origBind = res.handle.bindToChildPid;
          res.handle.bindToChildPid = (pid) => {
            bindAttempts++;
            return bindAttempts === 1 ? false : origBind(pid);
          };
        }
        return res;
      };
      const spawnedRetry = [];
      cp.spawn = (cmd, args, opts) => {
        if (String(cmd) === fakeUtil) {
          const child = new EventEmitter();
          child.pid = 424242;
          child.exitCode = null;
          child.signalCode = null;
          spawnedRetry.push(child);
          return child;
        }
        return savedSpawn.call(cp, cmd, args, opts);
      };
      projectsMod.getInstall = () => ({ linkUtilityExe: fakeUtil });
      let lockAfterDeactivate = null;
      let payloadPid = null;
      let firstAttempt = 0;
      try {
        flashMod.openLinkUtility();
        firstAttempt = bindAttempts;
        await new Promise((r) => setTimeout(r, 260));
        const attemptsAfterBind = bindAttempts;
        // R15-nit-4: wait past multiple retry intervals to prove stopBindRetry() halted the timer after success
        await new Promise((r) => setTimeout(r, 350));
        const attemptsAfterWait = bindAttempts;
        try {
          payloadPid = JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid;
        } catch {
          payloadPid = null;
        }
        flashMod.releaseActiveLinkUtilityLocks(); // host deactivate while the GUI "runs"
        lockAfterDeactivate = fs.existsSync(lockFile);
        check(
          'review 12-21 / R15-nit-4: a transient bindToChildPid refusal is retried, stops immediately after success, and host deactivate keeps the lock for the running GUI child',
          spawnedRetry.length === 1 &&
            firstAttempt === 1 &&
            attemptsAfterBind === 2 &&
            attemptsAfterWait === attemptsAfterBind &&
            payloadPid === 424242 &&
            lockAfterDeactivate === true,
          JSON.stringify({ spawned: spawnedRetry.length, firstAttempt, attemptsAfterBind, attemptsAfterWait, payloadPid, lockAfterDeactivate })
        );
        try { fs.unlinkSync(lockFile); } catch {}

        // R15-P3-15 & R15-nit-4: persistent bindToChildPid refusal hits the 10-retry cap (11 total attempts),
        // does not keep firing past the cap, and onDeactivate makes a final sync bind attempt + detaches
        // instead of deleting the lock while the GUI child is still running.
        let persistentAttempts = 0;
        let allowFinalBind = false;
        linkLockMod.tryAcquireLinkLock = (opts) => {
          const res = savedAcquire(opts);
          if (res.acquired && res.handle.bindToChildPid) {
            const origBind = res.handle.bindToChildPid;
            res.handle.bindToChildPid = (pid) => {
              persistentAttempts++;
              return allowFinalBind ? origBind(pid) : false;
            };
          }
          return res;
        };
        flashMod.openLinkUtility();
        await new Promise((r) => setTimeout(r, 1250));
        const attemptsAtCap = persistentAttempts;
        await new Promise((r) => setTimeout(r, 260));
        const attemptsAfterCap = persistentAttempts;
        allowFinalBind = true;
        flashMod.releaseActiveLinkUtilityLocks();
        const lockKeptAfterExhaust = fs.existsSync(lockFile);
        let finalPid = null;
        try { finalPid = JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid; } catch {}
        try { fs.unlinkSync(lockFile); } catch {}

        // Even if the final sync bind ALSO fails while GUI child is alive, onDeactivate detaches rather than unlinking
        let neverBoundAttempts = 0;
        linkLockMod.tryAcquireLinkLock = (opts) => {
          const res = savedAcquire(opts);
          if (res.acquired && res.handle.bindToChildPid) {
            res.handle.bindToChildPid = () => {
              neverBoundAttempts++;
              return false;
            };
          }
          return res;
        };
        flashMod.openLinkUtility();
        flashMod.releaseActiveLinkUtilityLocks(); // deactivate before first 100ms tick while child is alive
        const lockKeptWhenNeverBound = fs.existsSync(lockFile);
        check(
          'R15-P3-15 / R15-nit-4: bindToChildPid retry caps at 10 retries, final sync bind runs on deactivate, and running GUI child detaches instead of deleting lock',
          attemptsAtCap === 11 &&
            attemptsAfterCap === 11 &&
            persistentAttempts === 12 &&
            lockKeptAfterExhaust === true &&
            finalPid === 424242 &&
            neverBoundAttempts === 2 &&
            lockKeptWhenNeverBound === true,
          JSON.stringify({ attemptsAtCap, attemptsAfterCap, persistentAttempts, lockKeptAfterExhaust, finalPid, neverBoundAttempts, lockKeptWhenNeverBound })
        );
      } finally {
        linkLockMod.tryAcquireLinkLock = savedAcquire;
        projectsMod.getInstall = savedGetInstall;
        cp.spawn = savedSpawn;
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // already gone
        }
        if (prevLockEnv === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
        else process.env.MRVC_LINK_LOCK_PATH = prevLockEnv;
      }
    }

    // round16 follow-up: the utility exemption must not swallow the whole
    // build gate — a lock owned by anything else refuses the build entry
    // (the old assertions stay green if linkLockBuildBlock is deleted).
    {
      const linkLock = require('../out/core/linkLock.js');
      const tasksMod = require('../out/vscode/tasks.js');
      const { BuildManager } = tasksMod;
      const warnings = [];
      const savedWarn = vscodeStub.window.showWarningMessage;
      vscodeStub.window.showWarningMessage = (m) => {
        warnings.push(m);
        return undefined;
      };
      const prevLockEnv = process.env.MRVC_LINK_LOCK_PATH;
      process.env.MRVC_LINK_LOCK_PATH = path.join(r14W, 'r16-flash.lock');
      const lock = linkLock.tryAcquireLinkLock({ owner: 'test:flash' });
      try {
        check('round16 follow-up: the test lock was acquired', lock.acquired === true, JSON.stringify(lock));
        const bt = new BuildManager(standaloneStore);
        const origRunInner = BuildManager.prototype.runInner;
        let started = 0;
        BuildManager.prototype.runInner = async function () {
          started++;
        };
        try {
          await bt.run('build', projS);
        } finally {
          BuildManager.prototype.runInner = origRunInner;
        }
        check(
          'round16 follow-up: a non-utility lock REFUSES a Build',
          started === 0 && warnings.some((w) => /WCH-Link/i.test(String(w))),
          JSON.stringify({ started, warnings })
        );
      } finally {
        if (lock.acquired) lock.handle.release();
        vscodeStub.window.showWarningMessage = savedWarn;
        if (prevLockEnv === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
        else process.env.MRVC_LINK_LOCK_PATH = prevLockEnv;
      }
    }

    // round15 #16: recoverSolutionPath awaits updateMrsSetting, checks addSolution null, and never emits false success or unhandledRejection
    {
      const { recoverSolutionPath } = require('../out/vscode/solutionLife.js');
      const slnDir = path.join(r14W, 'sln-test');
      fs.mkdirSync(slnDir, { recursive: true });
      fs.writeFileSync(path.join(slnDir, 'demo.wvsln'), 'Solution\n');
      const savedFolders = vscodeStub.workspace.workspaceFolders;
      const savedGetCfg = vscodeStub.workspace.getConfiguration;
      const savedInfo = vscodeStub.window.showInformationMessage;
      const savedErr = vscodeStub.window.showErrorMessage;
      let unhandled = 0;
      const onRej = () => { unhandled++; };
      process.on('unhandledRejection', onRej);
      const infos = [];
      const errs = [];
      vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: slnDir } }];
      vscodeStub.window.showInformationMessage = (m) => { infos.push(m); };
      vscodeStub.window.showErrorMessage = (m) => { errs.push(m); };
      try {
        // Case A: updateMrsSetting rejects
        vscodeStub.workspace.getConfiguration = () => ({
          get: (_k, d) => d,
          inspect: () => ({}),
          update: () => Promise.reject(new Error('settings read-only')),
        });
        await recoverSolutionPath({ addSolution: (f) => ({ file: f }) }, 'old.wvsln');
        // Case B: addSolution returns null
        await recoverSolutionPath({ addSolution: () => null }, 'old.wvsln');
        await new Promise((r) => setTimeout(r, 30));
        check(
          'round15 #16: recoverSolutionPath handles rejected update & null addSolution cleanly without unhandledRejection or false success toast',
          unhandled === 0 && infos.length === 0 && errs.length === 2,
          JSON.stringify({ unhandled, infos, errs })
        );
      } finally {
        process.removeListener('unhandledRejection', onRej);
        vscodeStub.workspace.workspaceFolders = savedFolders;
        vscodeStub.workspace.getConfiguration = savedGetCfg;
        vscodeStub.window.showInformationMessage = savedInfo;
        vscodeStub.window.showErrorMessage = savedErr;
      }
    }

    // round16 P3-85: Apply re-posts the Download Settings chip context so the
    // hardware buttons act on the NEW chip identity / support mask
    {
      const ctxMsgs = badPanel.webview._posted.filter((m) => m.command === 'dlCtx');
      check(
        'round16 #85: Apply posts a fresh DL_CTX (chip id + support mask)',
        ctxMsgs.length >= 1 &&
          ctxMsgs.every(
            (m) =>
              m.ctx &&
              m.ctx.support &&
              typeof m.ctx.chipId === 'number' &&
              typeof m.ctx.mcuType === 'string' &&
              typeof m.ctx.support.readProtectOpts === 'boolean' &&
              typeof m.ctx.support.memoryAssign === 'boolean' &&
              typeof m.ctx.support.eraseCodeFlash === 'boolean' &&
              typeof m.ctx.support.spiPrintf === 'boolean'
          ),
        JSON.stringify(ctxMsgs[0] && ctxMsgs[0].ctx)
      );
    }

    // round16 P3-28: outputPrefix has no home in a .cproject without a C/C++
    // linker <tool>; the Apply must fail loudly and keep the value
    // un-baselined so the next Apply retries instead of silently skipping
    {
      const r16N = path.join(__dirname, '..', '.scratch', 'r16-webview-nolinker');
      fs.rmSync(r16N, { recursive: true, force: true });
      fs.mkdirSync(r16N, { recursive: true });
      fs.writeFileSync(path.join(r16N, '.project'), '<?xml version="1.0"?><projectDescription><name>N</name></projectDescription>');
      fs.writeFileSync(
        path.join(r16N, '.cproject'),
        '<?xml version="1.0"?><cproject><cconfiguration id="x" name="obj"><storageModule moduleId="cdtBuildSystem" version="4.0.0"><configuration id="x" artifactName="N" name="obj"><folderInfo><toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.elf.release"><tool id="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.compiler.1" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.compiler"/></toolChain></folderInfo></configuration></storageModule></cconfiguration></cproject>'
      );
      fs.writeFileSync(path.join(r16N, '.template'), 'Series=CH32V30X\r\nMCU=CH32V307VCT6\r\nAddress=0x08000000\r\n');
      const projN = {
        root: r16N,
        projectName: 'N',
        projectDisplayName: 'N',
        cproject: Cproject.load(r16N, { repairProject: false }),
        projectFile: readProjectFile(r16N),
        template: readTemplate(r16N),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {
          this.cproject = Cproject.load(r16N, { repairProject: false });
        },
        buildDir: path.join(r16N, 'obj'),
        hexPath: path.join(r16N, 'obj', 'N.hex'),
      };
      const storeN = { active: projN, all: [projN], onDidChange: () => ({ dispose() {} }), get: (r) => (r === r16N ? projN : undefined) };
      const viewN = new ConfigView(storeN, { subscriptions: [], extensionUri: { fsPath: path.join(__dirname, '..') } });
      await viewN.show(projN);
      const panelN = stubPanel;
      // round16 follow-up: drive the confirm overlay on a SYNTHETIC project
      // so this behavior check runs on machines without the EVT tree too
      await driveConfirmOverlay(panelN.webview.html);
      const initN = viewN.initialFor(r16N);
      // snapshot BEFORE Apply: initialFor() returns the LIVE baseline map, so
      // comparing against it afterwards would be vacuously true
      const initPrefix = initN?.get('outprefix') ?? '';
      const valuesN = { ...Object.fromEntries(initN ?? []), outprefix: 'pre_' };
      const reportedN = [];
      const savedErrN = vscodeStub.window.showErrorMessage;
      vscodeStub.window.showErrorMessage = (m) => { reportedN.push(m); };
      try {
        for (const h of panelN.webview._handlers) await h({ command: 'save', values: valuesN });
      } finally {
        vscodeStub.window.showErrorMessage = savedErrN;
      }
      await new Promise((r) => setTimeout(r, 100));
      check(
        'round16 #28: outputPrefix without a linker <tool> reports failure and stays re-appliable',
        !panelN.webview._posted.some((m) => m.command === 'saved') &&
          initPrefix !== 'pre_' &&
          viewN.initialFor(r16N)?.get('outprefix') === initPrefix &&
          reportedN.length === 1 &&
          /outputPrefix/.test(reportedN[0]),
        JSON.stringify({ posted: panelN.webview._posted.map((m) => m.command), base: viewN.initialFor(r16N)?.get('outprefix'), init: initPrefix, reported: reportedN })
      );
      viewN.dispose();
      fs.rmSync(r16N, { recursive: true, force: true });
    }

    // round16 P3-84: tree rels must stay POSIX at every depth so the lazy
    // tree's data-parent lookups match (path.normalize produced a\b on Windows)
    {
      const treeRoot = path.join(__dirname, '..', '.scratch', 'r16-webview-tree');
      fs.rmSync(treeRoot, { recursive: true, force: true });
      fs.mkdirSync(path.join(treeRoot, 'a', 'b', 'c'), { recursive: true });
      const treeView = new ConfigView(
        { active: null, all: [], onDidChange: () => ({ dispose() {} }) },
        { subscriptions: [], extensionUri: { fsPath: path.join(__dirname, '..') } }
      );
      const t1 = treeView.listImmediate(treeRoot, '', 'dir', 'obj');
      const t2 = t1.length === 1 ? treeView.listImmediate(treeRoot, t1[0].rel, 'dir', 'obj') : [];
      const t3 = t2.length === 1 ? treeView.listImmediate(treeRoot, t2[0].rel, 'dir', 'obj') : [];
      check(
        'round16 #84: tree rels stay POSIX at third level (expansion works on Windows)',
        t1.length === 1 &&
          t1[0].rel === 'a' &&
          t2.length === 1 &&
          t2[0].rel === 'a/b' &&
          t3.length === 1 &&
          t3[0].rel === 'a/b/c' &&
          [t1, t2, t3].every((rows) => rows.every((r) => !r.rel.includes('\\'))),
        JSON.stringify({ t1, t2, t3 })
      );
      treeView.dispose();
      fs.rmSync(treeRoot, { recursive: true, force: true });
    }

    // 0.4.2 missing-toolchain reminder navigation: ConfigView.show(proj, page) renders
    // the requested page, posts selectPage to an existing panel, and ignores unknown pages
    const viewJump = new ConfigView(standaloneStore, standaloneCtx);
    await viewJump.show(projS, 'dlset');
    const jumpPanel = stubPanel;
    const jumpHtml = jumpPanel.webview.html;
    const jumpInitialOk = jumpHtml.includes('showPage("dlset")');
    await viewJump.show(projS, 'target');
    const jumpExistingOk =
      jumpPanel.webview.html === jumpHtml &&
      jumpPanel.revealCount >= 1 &&
      jumpPanel.webview._posted.some((m) => m.command === 'selectPage' && m.page === 'target');
    const viewJumpBad = new ConfigView(standaloneStore, standaloneCtx);
    await viewJumpBad.show(projS, 'no-such-page');
    const jumpBadOk = stubPanel.webview.html.includes('showPage("target")') && !stubPanel.webview.html.includes('no-such-page');
    viewJump.dispose();
    viewJumpBad.dispose();
    check(
      '0.4.2: ConfigView.show initial page renders, existing panel gets selectPage, unknown page falls back to target',
      jumpInitialOk && jumpExistingOk && jumpBadOk,
      JSON.stringify({ jumpInitialOk, jumpExistingOk, jumpBadOk })
    );

    // R3-P2-2: prefix-only legacy .cproject (command.prefix="riscv-wch-elf-", no target.rvGcc)
    // renders GCC12 selected (not browser-default GCC8), no-op Apply stays byte-identical, and
    // switching to GCC8 writes target.rvGcc.8 + syncs command.prefix="riscv-none-embed-".
    {
      const pfxDir = path.join(r14W, 'PrefixOnlyLegacy');
      fs.mkdirSync(pfxDir, { recursive: true });
      fs.writeFileSync(path.join(pfxDir, 'PrefixOnlyLegacy.wvproj'), '');
      fs.writeFileSync(path.join(pfxDir, '.project'), '<?xml version="1.0"?><projectDescription><name>PrefixOnlyLegacy</name></projectDescription>');
      const pfxCproj = path.join(pfxDir, '.cproject');
      const pfxXml =
        '<?xml version="1.0" encoding="UTF-8"?>\n<cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain id="t1">' +
        '<option id="p1" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.command.prefix" value="riscv-wch-elf-" valueType="string"/>' +
        '</toolChain></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>';
      fs.writeFileSync(pfxCproj, pfxXml, 'utf-8');
      fs.writeFileSync(path.join(pfxDir, '.template'), 'Series=CH32V30X\r\nMCU=CH32V307VCT6\r\nAddress=0x08000000\r\n');
      const projPfx = {
        root: pfxDir,
        projectName: 'PrefixOnlyLegacy',
        projectDisplayName: 'PrefixOnlyLegacy',
        cproject: Cproject.load(pfxDir, { repairProject: false }),
        projectFile: readProjectFile(pfxDir),
        template: readTemplate(pfxDir),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {
          this.cproject = Cproject.load(pfxDir, { repairProject: false });
        },
        buildDir: path.join(pfxDir, 'obj'),
        hexPath: path.join(pfxDir, 'obj', 'PrefixOnlyLegacy.hex'),
      };
      const storePfx = { active: projPfx, all: [projPfx], onDidChange: () => ({ dispose() {} }), get: (r) => (r === pfxDir ? projPfx : undefined) };
      const viewPfx = new ConfigView(storePfx, standaloneCtx);
      await viewPfx.show(projPfx, 'target');
      const pfxPanel = stubPanel;
      const rendered12 = /<option value="12" selected>WCH Toolchain \(GCC12\)<\/option>/.test(pfxPanel.webview.html);
      const initPfx = Object.fromEntries(viewPfx.initialFor(pfxDir) ?? []);
      // No-op Apply echoing initial baseline ('12') leaves .cproject byte-identical
      for (const h of pfxPanel.webview._handlers) await h({ command: 'save', values: { ...initPfx, tc: '12' } });
      const noopIdentical = fs.readFileSync(pfxCproj, 'utf-8') === pfxXml;
      // Switching to GCC8 writes target.rvGcc.8 and updates command.prefix -> riscv-none-embed-
      for (const h of pfxPanel.webview._handlers) await h({ command: 'save', values: { ...initPfx, tc: '8' } });
      const cpAfter8 = Cproject.load(pfxDir, { repairProject: false });
      const { findMissingRequestedToolchain } = require('../out/core/toolchain.js');
      const gcc8OnlyInst = { root: '', toolchains: [{ name: 'GCC8', dir: '/fake/gcc8', compilerC: '/fake/gcc8/bin/riscv-none-embed-gcc' }] };
      const missingAfter8 = findMissingRequestedToolchain(gcc8OnlyInst, 'auto', cpAfter8.rvGccVersion, cpAfter8.explicitStoredPrefix);
      viewPfx.dispose();
      check(
        'R3-P2-2: prefix-only legacy project renders GCC12 selected, preserves no-op Apply, and switches cleanly to GCC8',
        rendered12 &&
          noopIdentical &&
          cpAfter8.rvGccVersion === '8' &&
          cpAfter8.explicitStoredPrefix === 'riscv-none-embed-' &&
          missingAfter8 === null,
        JSON.stringify({ rendered12, noopIdentical, rvGcc: cpAfter8.rvGccVersion, pref: cpAfter8.explicitStoredPrefix, missingAfter8 })
      );
    }

    // R20-P3-17 / R20-P3-18 / R20-nit-8:
    // (a) literal `target.rvGcc` value="default" renders `(current) default` selected and stays byte-identical on unmodified Apply (no flip to GCC8/riscv-none-embed-);
    // (b) absent `target.rvGcc` + custom prefix renders `(default)` selected, unmodified Apply leaves absent, picking GCC8 writes rvGcc.8 while preserving custom prefix;
    // (c) Cproject.syncCommandPrefixForRvGcc (shared by configView/syncPage/solutionLife) syncs WCH prefix and preserves custom prefix.
    {
      const defDir = path.join(r14W, 'LiteralDefaultRvGcc');
      fs.mkdirSync(defDir, { recursive: true });
      fs.writeFileSync(path.join(defDir, 'LiteralDefaultRvGcc.wvproj'), '');
      fs.writeFileSync(path.join(defDir, '.project'), '<?xml version="1.0"?><projectDescription><name>LiteralDefaultRvGcc</name></projectDescription>');
      const defCproj = path.join(defDir, '.cproject');
      const defXml =
        '<?xml version="1.0" encoding="UTF-8"?>\n<cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain id="t1">' +
        '<option id="r1" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc" value="default" valueType="enumerated"/>' +
        '<option id="p1" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.command.prefix" value="riscv-wch-elf-" valueType="string"/>' +
        '</toolChain></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>';
      fs.writeFileSync(defCproj, defXml, 'utf-8');
      fs.writeFileSync(path.join(defDir, '.template'), 'Series=CH32V30X\r\nMCU=CH32V307VCT6\r\nAddress=0x08000000\r\n');
      const projDef = {
        root: defDir,
        projectName: 'LiteralDefaultRvGcc',
        projectDisplayName: 'LiteralDefaultRvGcc',
        cproject: Cproject.load(defDir, { repairProject: false }),
        projectFile: readProjectFile(defDir),
        template: readTemplate(defDir),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {
          this.cproject = Cproject.load(defDir, { repairProject: false });
        },
        buildDir: path.join(defDir, 'obj'),
        hexPath: path.join(defDir, 'obj', 'LiteralDefaultRvGcc.hex'),
      };
      const storeDef = { active: projDef, all: [projDef], onDidChange: () => ({ dispose() {} }), get: (r) => (r === defDir ? projDef : undefined) };
      const viewDef = new ConfigView(storeDef, standaloneCtx);
      await viewDef.show(projDef, 'target');
      const defPanel = stubPanel;
      const renderedCurDefault = /<option value="default" selected>\(current\) default<\/option>/.test(defPanel.webview.html);
      const initDef = Object.fromEntries(viewDef.initialFor(defDir) ?? []);
      for (const h of defPanel.webview._handlers) await h({ command: 'save', values: { ...initDef, tc: 'default' } });
      const literalDefaultUnchanged = fs.readFileSync(defCproj, 'utf-8') === defXml;
      viewDef.dispose();

      // Absent rvGcc + custom prefix
      const custDir = path.join(r14W, 'CustomPrefixNoRvGcc');
      fs.mkdirSync(custDir, { recursive: true });
      fs.writeFileSync(path.join(custDir, 'CustomPrefixNoRvGcc.wvproj'), '');
      fs.writeFileSync(path.join(custDir, '.project'), '<?xml version="1.0"?><projectDescription><name>CustomPrefixNoRvGcc</name></projectDescription>');
      const custCproj = path.join(custDir, '.cproject');
      const custXml =
        '<?xml version="1.0" encoding="UTF-8"?>\n<cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain id="t1">' +
        '<option id="p1" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.command.prefix" value="my-custom-rv-" valueType="string"/>' +
        '</toolChain></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>';
      fs.writeFileSync(custCproj, custXml, 'utf-8');
      fs.writeFileSync(path.join(custDir, '.template'), 'Series=CH32V30X\r\nMCU=CH32V307VCT6\r\nAddress=0x08000000\r\n');
      const projCust = {
        root: custDir,
        projectName: 'CustomPrefixNoRvGcc',
        projectDisplayName: 'CustomPrefixNoRvGcc',
        cproject: Cproject.load(custDir, { repairProject: false }),
        projectFile: readProjectFile(custDir),
        template: readTemplate(custDir),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {
          this.cproject = Cproject.load(custDir, { repairProject: false });
        },
        buildDir: path.join(custDir, 'obj'),
        hexPath: path.join(custDir, 'obj', 'CustomPrefixNoRvGcc.hex'),
      };
      const storeCust = { active: projCust, all: [projCust], onDidChange: () => ({ dispose() {} }), get: (r) => (r === custDir ? projCust : undefined) };
      const viewCust = new ConfigView(storeCust, standaloneCtx);
      await viewCust.show(projCust, 'target');
      const custPanel = stubPanel;
      const renderedDefOpt = /<option value="default" selected>\(default\)<\/option>/.test(custPanel.webview.html);
      const initCust = Object.fromEntries(viewCust.initialFor(custDir) ?? []);
      // Explicitly pick GCC8 -> must write target.rvGcc.8 while preserving custom prefix
      for (const h of custPanel.webview._handlers) await h({ command: 'save', values: { ...initCust, tc: '8' } });
      const cpCustAfter = Cproject.load(custDir, { repairProject: false });
      viewCust.dispose();

      // Shared Cproject.syncCommandPrefixForRvGcc check (including R21-nit-19 dotless rvGcc12/15 spelling)
      const cpSync = Cproject.load(defDir, { repairProject: false });
      cpSync.setOptionValue('target.rvGcc', 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.15');
      cpSync.syncCommandPrefixForRvGcc('ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.15');
      const dottedSyncPref = cpSync.explicitStoredPrefix;
      cpSync.syncCommandPrefixForRvGcc('ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc12');
      const dotless12Pref = cpSync.explicitStoredPrefix;
      cpSync.syncCommandPrefixForRvGcc('ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc15');
      const dotless15Pref = cpSync.explicitStoredPrefix;
      check(
        'R20-P3-17 / R20-P3-18 / R20-nit-8 / R21-nit-19: literal default rvGcc stays untouched on Apply; absent rvGcc lets explicit GCC8 save while preserving custom prefix; syncCommandPrefixForRvGcc handles dotted and dotless rvGcc spellings',
        renderedCurDefault &&
          literalDefaultUnchanged &&
          renderedDefOpt &&
          cpCustAfter.rvGccVersion === '8' &&
          cpCustAfter.explicitStoredPrefix === 'my-custom-rv-' &&
          dottedSyncPref === 'riscv32-wch-elf-' &&
          dotless12Pref === 'riscv-wch-elf-' &&
          dotless15Pref === 'riscv32-wch-elf-',
        JSON.stringify({
          renderedCurDefault,
          literalDefaultUnchanged,
          renderedDefOpt,
          custRv: cpCustAfter.rvGccVersion,
          custPref: cpCustAfter.explicitStoredPrefix,
          dottedSyncPref,
          dotless12Pref,
          dotless15Pref,
        })
      );

      // R21-nit-8 (hermetic — never skipped when EVT tree is absent): directly drive
      // BOTH real call sites `SyncPage` (syncPage.ts:261) and `modifySolutionToolchainCmd`
      // (solutionLife.ts:274) and assert target `.cproject` updates `command.prefix` on disk.
      const { SyncPage } = require('../out/vscode/syncPage.js');
      const { modifySolutionToolchainCmd } = require('../out/vscode/solutionLife.js');
      const syncTgtDir = path.join(r14W, 'SyncTargetHerm');
      const solTgtDir = path.join(r14W, 'SolTargetHerm');
      fs.mkdirSync(syncTgtDir, { recursive: true });
      fs.mkdirSync(solTgtDir, { recursive: true });
      const mkHermRv8 = (dir, name) => {
        fs.writeFileSync(path.join(dir, `${name}.wvproj`), '<project/>');
        fs.writeFileSync(path.join(dir, '.project'), `<?xml version="1.0"?><projectDescription><name>${name}</name></projectDescription>`);
        fs.writeFileSync(
          path.join(dir, '.cproject'),
          '<?xml version="1.0"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings">' +
            '<cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem">' +
            '<configuration name="obj" artifactName="${ProjName}"><folderInfo>' +
            '<toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.base">' +
            '<option id="o.rv" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc" value="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.8" valueType="enumerated"/>' +
            '<option id="o.cp" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.command.prefix" value="riscv-none-embed-" valueType="string"/>' +
            '</toolChain></folderInfo></configuration></storageModule></cconfiguration></storageModule></cproject>'
        );
      };
      mkHermRv8(syncTgtDir, 'SyncTargetHerm');
      mkHermRv8(solTgtDir, 'SolTargetHerm');
      const syncProjObj = {
        root: syncTgtDir,
        projectName: 'SyncTargetHerm',
        cproject: Cproject.load(syncTgtDir, { repairProject: false }),
        template: { values: {} },
        toolchain: () => undefined,
        reload() { this.cproject = Cproject.load(syncTgtDir, { repairProject: false }); },
        buildDir: path.join(syncTgtDir, 'obj'),
      };
      const solProjObj = {
        root: solTgtDir,
        projectName: 'SolTargetHerm',
        cproject: Cproject.load(solTgtDir, { repairProject: false }),
        template: { values: {} },
        toolchain: () => undefined,
        reload() { this.cproject = Cproject.load(solTgtDir, { repairProject: false }); },
        buildDir: path.join(solTgtDir, 'obj'),
      };
      const origWithProg = vscodeStub.window.withProgress;
      const origCreateQp = vscodeStub.window.createQuickPick;
      const origShowInfo = vscodeStub.window.showInformationMessage;
      vscodeStub.window.withProgress = (_o, fn) => fn({ report() {} }, { isCancellationRequested: false });
      try {
        const syncStore = { active: syncProjObj, all: [syncProjObj], reloadProject(p) { p.reload(); } };
        const sp = new SyncPage(syncStore);
        sp.open();
        const spPanel = stubPanel;
        const RVBASE = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.';
        for (const h of spPanel.webview._handlers) {
          h({ command: 'applySync', items: [{ suffix: 'target.rvGcc', type: 'enum', enumBase: RVBASE, value: '15' }] });
        }
        await new Promise((r) => setTimeout(r, 120));
        const syncAfter15 = Cproject.load(syncTgtDir, { repairProject: false });
        // Also verify verbatim dotless rvGcc12 via SyncPage (R21-nit-19 + R21-nit-8)
        for (const h of spPanel.webview._handlers) {
          h({
            command: 'applySync',
            items: [{ suffix: 'target.rvGcc', type: 'enum', enumBase: RVBASE, value: 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc12', raw: true }],
          });
        }
        await new Promise((r) => setTimeout(r, 120));
        const syncAfterDotless12 = Cproject.load(syncTgtDir, { repairProject: false });

        // Drive solutionLife.ts modifySolutionToolchainCmd -> GCC15
        vscodeStub.window.createQuickPick = () => {
          let acceptCb;
          const qp = {
            items: [],
            activeItems: [],
            selectedItems: [],
            placeholder: '',
            ignoreFocusOut: false,
            onDidAccept(cb) { acceptCb = cb; return { dispose() {} }; },
            onDidHide() { return { dispose() {} }; },
            show() {
              qp.selectedItems = [qp.items.find((x) => x.version === '15')];
              setImmediate(() => acceptCb && acceptCb());
            },
            dispose() {},
          };
          return qp;
        };
        vscodeStub.window.showInformationMessage = (_m, _o, btn) => Promise.resolve(btn);
        const solStore = { active: solProjObj, all: [solProjObj], reloadProject(p) { p.reload(); } };
        await modifySolutionToolchainCmd(solStore);
        const solAfter15 = Cproject.load(solTgtDir, { repairProject: false });
        check(
          'R21-nit-8 / R21-nit-19 (hermetic): SyncPage and modifySolutionToolchainCmd call sites both mirror command.prefix on disk (including dotless rvGcc12)',
          syncAfter15.rvGccVersion === '15' &&
            syncAfter15.explicitStoredPrefix === 'riscv32-wch-elf-' &&
            syncAfterDotless12.rvGccVersion === '12' &&
            syncAfterDotless12.explicitStoredPrefix === 'riscv-wch-elf-' &&
            solAfter15.rvGccVersion === '15' &&
            solAfter15.explicitStoredPrefix === 'riscv32-wch-elf-',
          JSON.stringify({
            sync15: { rv: syncAfter15.rvGccVersion, pref: syncAfter15.explicitStoredPrefix },
            sync12: { rv: syncAfterDotless12.rvGccVersion, pref: syncAfterDotless12.explicitStoredPrefix },
            sol15: { rv: solAfter15.rvGccVersion, pref: solAfter15.explicitStoredPrefix },
          })
        );
      } finally {
        vscodeStub.window.withProgress = origWithProg;
        vscodeStub.window.createQuickPick = origCreateQp;
        vscodeStub.window.showInformationMessage = origShowInfo;
      }
    }

    viewS.dispose();
    fs.rmSync(r14W, { recursive: true, force: true });
  }

  const resolveProjectDir = (candidate) => {
    if (!candidate) return undefined;
    if (fs.existsSync(path.join(candidate, '.cproject'))) return candidate;
    try {
      for (const e of fs.readdirSync(candidate, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const sub = path.join(candidate, e.name);
        if (fs.existsSync(path.join(sub, '.cproject'))) return sub;
      }
    } catch {}
    return undefined;
  };
  const PROJ =
    resolveProjectDir(testEnv.evtProject('CH585', 'LED')) ??
    resolveProjectDir(testEnv.evtProject('CH394Q', 'CH394Q__DHCP_CLIENT')) ??
    resolveProjectDir(testEnv.evtRoot('CH394Q'));
  if (!PROJ) {
    console.log(failures ? `\n${failures} FAILURES` : 'SKIP  webview render (no real LED/CH394Q project found)');
    process.exit(failures ? 1 : 0);
  }
  // build the stub store from the REAL project files so render() exercises
  // the genuine option model
  const realCp = Cproject.load(PROJ);
  const realTpl = readTemplate(PROJ);
  const realPf = readProjectFile(PROJ);
const store = {
  // multi-session wiring: ConfigView subscribes onDidChange and resolves
  // sessions via get(root) — method shorthand so {...store} spreads (the
  // dup/cpp sub-stores) keep resolving against their OWN active
  _changeCbs: [],
  onDidChange(cb) {
    this._changeCbs.push(cb);
    // a REAL unsubscription — a no-op dispose would make the "listener
    // unregistered on dispose" assertion below vacuous
    return {
      dispose: () => {
        const i = this._changeCbs.indexOf(cb);
        if (i >= 0) this._changeCbs.splice(i, 1);
      },
    };
  },
  get(root) {
    return root === this.active.root ? this.active : undefined;
  },
  active: {
    root: PROJ,
    projectName: 'LED<x>"</script>', // hostile name: injection probe
    projectDisplayName: 'LED<x>',
    buildDir: path.join(PROJ, 'obj'),
    // resolveDownloadTarget() stats this path — a real MrsProject always
    // returns a string (round-13 P3: the mock tripped a Node DEP0187 warning)
    hexPath: path.join(PROJ, 'obj', 'LED.hex'),
    kernel: undefined,
    template: realTpl,
    cproject: realCp,
    projectFile: realPf,
    toolchain: () => null,
    logicPathOf: () => undefined,
    reload() {},
  },
  all: [],
};
const ctx = { subscriptions: [], extensionUri: { fsPath: path.join(__dirname, '..') } };
// minimal store for single-project ConfigView fixtures: the constructor only
// requires an onDidChange subscription source (syncWithStore is never fired)
const stubStore = (active) => ({ active, all: [], onDidChange: () => ({ dispose() {} }) });
const view = new ConfigView(store, ctx);
(async () => {
await view.show(store.active);
projPanel = stubPanel;
  const html = stubPanel.webview.html;
  check('HTML rendered (non-empty)', html.length > 5000);
  check('panel title set', stubPanel.title.includes('LED'));
  // Configuration control in the header: a <select> when the project has
  // several configurations, the old read-only field otherwise. The switch
  // itself is core-tested in configswitch-test; here we only pin the wiring.
  {
    const cfgNames = realCp.configurationNames;
    check(
      cfgNames.length > 1 ? 'header: multi-config project renders a selector' : 'header: single-config project keeps the read-only field',
      cfgNames.length > 1 ? html.includes('<select id="cfgsel"') : html.includes('Configuration <input type="text"')
    );
    check(
      'header: every configuration is offered',
      cfgNames.length <= 1 || cfgNames.every((n) => html.includes(`<option value="${n}"`))
    );
    check(
      'webview: switch wiring present (collect + confirm + message)',
      html.includes('function collectFormValues()') &&
        html.includes("command: 'switchConfig'") &&
        html.includes('Switch configuration?')
    );
    // round16 P2-7: VS Code's webview iframe is sandboxed WITHOUT
    // allow-modals, where the native confirm() returns false without ever
    // showing a dialog. The dirty-page discard flow must be an in-page
    // promise overlay, and no native confirm call may remain.
    check(
      'webview: dirty confirm is an in-page promise overlay (no native confirm)',
      html.includes('id="confirmdlg"') &&
        /function confirmDiscard\(message\)[\s\S]{0,400}new Promise/.test(html) &&
        html.includes('settleConfirm(true)') &&
        !/\bconfirm\s*\(/.test(html)
    );
    check(
      'webview: every switch/Manage action awaits the discard confirmation',
      (html.match(/await manageDiscardOk\(\)/g) || []).length >= 5 &&
        /await confirmDiscard\('Switch configuration\? Unapplied changes/.test(html)
    );
    await driveConfirmOverlay(html);
    // MRS "配置管理": Manage button + dialog (add / rename / delete / activate)
    check('header: Manage button present', html.includes('id="cfgmanage"'));
    check(
      'webview: Manage dialog + operations wired',
      html.includes('id="cfgmodal"') &&
        ['addConfig', 'renameConfig', 'deleteConfig'].every((c) => html.includes(`command: '${c}'`))
    );
    check(
      'webview: Manage dialog lists every configuration',
      cfgNames.every((n) => html.includes(`data-name="${n}"`))
    );
    // P3-2: ONE dirty baseline for the selector and every Manage path;
    // Apply success re-baselines it (no false "unsaved" after Apply).
    check(
      'webview: dirty state is shared by selector and Manage operations',
      html.includes('const pageDirty =') &&
        html.includes('const manageDiscardOk =') &&
        (html.match(/manageDiscardOk\(\)/g) || []).length >= 4
    );
    check(
      'webview: saved re-baselines the dirty snapshot',
      /e\.data\.command === 'saved'[\s\S]{0,400}rebaseAndFlash\(\)/.test(html) && /e\.data\.command === 'savedDl'[\s\S]{0,2000}rebaseAndFlash\(\)/.test(html)
    );
    // P3-3: empty Add/Rename input is reported, not silently dropped
    check('webview: empty configuration name shows an error', html.includes("'Name is required.'"));
    // 0.3.7: Manage rows are addressed BY INDEX (duplicate names would make a
    // name-keyed selection act on the wrong row) and the Copy-from dropdown
    // reports the row, not the name
    check(
      'webview: Manage rows carry data-index and the Copy-from list is index-valued',
      html.includes('data-index=') &&
        html.includes('copyFromIndex: Number(cfgSource.value)') &&
        html.includes('Number(r.dataset.index)')
    );
  }
  // 0.3.7 duplicate configuration names: only imported projects have them —
  // the dialog must SAY the two rows share one output directory. Rendered
  // from a scratch copy of the real project whose .cproject has the one
  // configuration block duplicated under the same name.
  {
    const fsx = fs;
    const dupRoot = path.join(__dirname, '..', '.scratch', 'webview-dup');
    fsx.rmSync(dupRoot, { recursive: true, force: true });
    fsx.mkdirSync(dupRoot, { recursive: true });
    for (const f of ['.project', '.template']) {
      const s = path.join(PROJ, f);
      if (fsx.existsSync(s)) fsx.copyFileSync(s, path.join(dupRoot, f));
    }
    {
      const cpRaw = fsx.readFileSync(path.join(PROJ, '.cproject'), 'utf-8');
      const m = cpRaw.match(/<cconfiguration\b[\s\S]*?<\/cconfiguration>/);
      if (m) {
        const block = m[0];
        const dupBlock = block.replace(/(id="[^"]*?)(\d*)"/g, (all, head, num) => `${head}${num}9"`);
        const at = cpRaw.indexOf(block) + block.length;
        fsx.writeFileSync(path.join(dupRoot, '.cproject'), cpRaw.slice(0, at) + '\n\t' + dupBlock + cpRaw.slice(at), 'utf-8');
      }
    }
    let dupCp = null;
    try {
      dupCp = Cproject.load(dupRoot);
    } catch {
      dupCp = null;
    }
    check(
      'dup: scratch copy loads with a repeated configuration name',
      !!dupCp && dupCp.configurationNames.length === 2 && dupCp.duplicateConfigurationNames.length === 1,
      dupCp ? JSON.stringify(dupCp.configurationNames) : 'load failed'
    );
    if (dupCp && dupCp.duplicateConfigurationNames.length === 1) {
      const dupStore = {
        onDidChange: () => ({ dispose() {} }), // never fired in this fixture
        active: {
          root: dupRoot,
          projectName: 'Dup',
          projectDisplayName: 'Dup',
          buildDir: path.join(dupRoot, dupCp.configName),
          hexPath: path.join(dupRoot, dupCp.configName, 'Dup.hex'),
          kernel: undefined,
          template: readTemplate(dupRoot),
          cproject: dupCp,
          projectFile: realPf,
          toolchain: () => null,
          logicPathOf: () => undefined,
          reload() {},
        },
        all: [],
      };
      const dupView = new ConfigView(dupStore, ctx);
      await dupView.show(dupStore.active);
      const dupHtml = stubPanel.webview.html;
      check('dup: the dialog carries the duplicate-name note', /id="cfgmodal"[\s\S]*?class="cfgnote"/.test(dupHtml));
      check(
        'dup: the note names the duplicated configuration and says the folders are shared',
        dupHtml.includes('Duplicate configuration name(s)') && dupHtml.includes(dupCp.duplicateConfigurationNames[0])
      );
      check(
        'dup: both rows render (same name, distinct indices)',
        (dupHtml.match(new RegExp(`class="cfgrow[^"]*" data-name="${dupCp.configurationNames[0]}" data-index="`, 'g')) || []).length === 2
      );
      // unregister its store listener (shared _changeCbs array) so the
      // multi-session block's exact `length === 0` assertion holds
      dupView.dispose();
    }
  }
  // round-2 P3-1: Apply sends saveDl and save back to back. Only the property
  // save may re-baseline the dirty snapshot — a saveDl 'saved' would hide the
  // still-unapplied fields when the property save fails.
  {
    const host = fs.readFileSync(path.join(__dirname, '..', 'src', 'vscode', 'configView.ts'), 'utf-8');
    const start = host.indexOf("if (m.command === 'saveDl'");
    const end = host.indexOf("if (m.command === 'dlOp'", start);
    const block = start >= 0 && end > start ? host.slice(start, end) : '';
    check(
      'host: download-settings save does not reset the property dirty baseline',
      block.includes("command: 'savedDl'") && !block.includes("command: 'saved'"),
      block.slice(0, 120)
    );
  }
  // round-11 P3-2: 'default' must only exist where CDT defines it as a real
  // enumerated choice (align / debugging.level / debugging.format) — the
  // phantom entries on cpp std / abi version made "Default" a silent no-op
  {
    const keys = (k) => ((FIELDS.find((f) => f.key === k) || {}).options || []).map(([v]) => v);
    check(
      'fields: cpp std exposes gnucpp11 + the real Toolchain-default choice',
      keys('cppstd').includes('gnucpp11') && keys('cppstd').includes('default')
    );
    check('fields: cpp std default label mirrors MRS2 (Toolchain default)', (FIELDS.find((f) => f.key === 'cppstd').options || []).some(([v, l]) => v === 'default' && /Toolchain default/.test(l)));
    check(
      'fields: cpp abi version exposes 0 + the real Toolchain-default choice',
      keys('cppabi').includes('0') && keys('cppabi').includes('default')
    );
    check('fields: real default choices kept (align / debug level / debug format)', keys('align').includes('default') && keys('dbglevel').includes('default') && keys('dbgformat').includes('default'));
  }
  // Target Processor page parity with MRS2 (user report 2026-11-16): the F
  // extension select and the RVV checkbox were missing, Tuning was a text
  // box instead of the model enum select, and choices must carry the real
  // compiler flag hints
  {
    const page = (k) => (FIELDS.find((f) => f.key === k) || {}).page;
    const opts = (k) => FIELDS.find((f) => f.key === k) || {};
    const labels = (k) => (opts(k).options || []).map(([v, l]) => l);
    check('target: Floating point (F extension) select on the target page', page('fp') === 'target' && opts('fp').type === 'enum');
    check(
      'target: Floating point choices mirror MRS2 (none/RVF/RVFD/RVFDQ)',
      ['none', 'single', 'double', 'quad'].every((v) => (opts('fp').options || []).some(([k]) => k === v))
    );
    check('target: Vector Cryptography (RVV) checkbox exists', page('rvv') === 'target' && opts('rvv').type === 'bool');
    check('target: Tuning is a select with the MRS2 model choices', opts('tune').type === 'enum' && ['default', 'rocket', 'generic', 'size'].every((v) => (opts('tune').options || []).some(([k]) => k === v)));
    check('target: Code model hints carry the real -mcmodel flags', labels('codemodel').some((l) => l.includes('(-mcmodel=medany)')) && labels('codemodel').some((l) => l.includes('(-mcmodel=medlow)')));
    check(
      'target: Code model lists exactly the MRS2 choices (no Medium Medium)',
      (opts('codemodel').options || []).map(([v]) => v).join(',') === 'default,any,low'
    );
    check('target: Architecture hints carry the real -march flags', labels('arch').some((l) => l.includes('(-march=rv32i*)')) && labels('arch').some((l) => l.includes('(-march=rv64g*)')));
    check('target: Integer/Float ABI hints carry the real flags', labels('abi').some((l) => l.includes('(-mabi=ilp32*)')) && labels('fpabi').some((l) => l.includes('precision(')));
    check('target: Align default keeps the MRS2 hint (-mtune)', labels('align').some((l) => l === 'Toolchain default (-mtune)'));
    // Small data limit / Generate map are one-line el-inputs in MRS2; the
    // "Other ... flags" fields keep the tall textarea
    check(
      'target: Small data limit renders as a one-line input',
      /<input type="text" data-key="sdl"[^>]*>/.test(html) && !/<textarea data-key="sdl"/.test(html)
    );
    check(
      'linker: Generate map renders as a one-line input',
      /<input type="text" data-key="mapfile"[^>]*>/.test(html) && !/<textarea data-key="mapfile"/.test(html)
    );
    check(
      'target: Other target flags keeps the tall textarea',
      /<textarea data-key="targetother"/.test(html)
    );
    // order: RVM, RVA, Floating point, RVC, RVXW, RVB, RVV, Zmmul (MRS2 page)
    const order = ['rvm', 'rva', 'fp', 'rvc', 'rvxw', 'rvb', 'rvv', 'rvzmmul'].map((k) => FIELDS.findIndex((f) => f.key === k));
    check('target: extension controls appear in MRS2 order', order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])));
  }
  // C++ Compiler pages parity with MRS2 (user report 2026-11-16): Includes
  // gained system/file lists, Optimization absorbed the -fno-* dialect
  // switches + ABI version, Miscellaneous gained the three build switches,
  // Warnings follow MRS order/wording, symbol and include lists use the
  // Add/Edit/Delete table
  {
    const f = (k) => FIELDS.find((x) => x.key === k) || {};
    const page = (k) => f(k).page;
    check(
      'cpp: Includes has paths + system paths + include files',
      ['cppincs', 'cppsysincs', 'cppfileincs'].every((k) => page(k) === 'cpp.inc' && f(k).type === 'list')
    );
    check('cpp: ABI version sits on Optimization (MRS layout)', page('cppabi') === 'cpp.opt');
    check(
      'cpp: -fno-* dialect switches sit on Optimization (MRS layout)',
      ['cppnoexc', 'cppnortti', 'cppnocxa', 'cppnthreads'].every((k) => page(k) === 'cpp.opt')
    );
    check(
      'cpp: Miscellaneous has listing/save-temps/verbose/other flags',
      page('cppasmlisting') === 'cpp.misc' && page('cppsavetemps') === 'cpp.misc' && page('cppverbose') === 'cpp.misc' && page('cppother') === 'cpp.misc'
    );
    check(
      'cpp: Misc labels mirror MRS2 wording',
      (f('cppsavetemps').label || '').includes('Use with caution!') && (f('cppasmlisting').label || '').includes('-Wa,-adhlns=')
    );
    check(
      'cpp: Warnings order matches MRS2',
      ['cppwarnabi', 'cppctordtor', 'cppnoexcept', 'cppnonvdtor', 'cppstrictnull', 'cppsignpromo', 'cppwarneffc']
        .map((k) => FIELDS.findIndex((x) => x.key === k))
        .every((v, i, a) => v >= 0 && (i === 0 || v > a[i - 1]))
    );
    check(
      'cpp: Warning labels mirror MRS2 wording',
      (f('cppctordtor').label || '').includes('-Wctor-dtor-privacy') &&
        (f('cppstrictnull').label || '').includes('uncast NULL') &&
        (f('cppwarneffc').label || '').includes('Effective C++')
    );
    check(
      'cpp: Language standard carries the full MRS2 list',
      ['default', 'ansi', 'gnucpp98', 'cpp0x', 'cpp11', 'gnucpp0x', 'gnucpp11', 'cpp1y', 'cpp14', 'gnucpp1y', 'gnucpp14', 'cpp1z', 'cpp17', 'gnucpp1z', 'gnucpp17', 'cpp2a', 'gnucpp2a'].every(
        (v) => (f('cppstd').options || []).some(([k]) => k === v)
      )
    );
    check(
      'cpp: ABI version options carry MRS2 labels (default + 0..13)',
      (f('cppabi').options || []).length === 15 && (f('cppabi').options || []).some(([v, l]) => v === '0' && l === '0 (most conforming)')
    );
    // C++ Linker mirrors the C Linker layout (round34 P3)
    check(
      'cpp: Linker General mirrors the C layout',
      ['cppscript', 'cppnostart', 'cppnodeflibs', 'cppnostdlibs', 'cppgcsec', 'cppprintgc', 'cppstrip'].every((k) => page(k) === 'cppld.general')
    );
    check(
      'cpp: Linker Miscellaneous mirrors the C layout',
      ['cppldflags', 'cppotherobjs', 'cppmapfile', 'cppcref', 'cppprintmap', 'cppnano', 'cppfloatprintf', 'cppfloatscanf', 'cppnosys', 'cppldverbose', 'cppwchprintf', 'cppwchprintfloat', 'cppiqmath', 'cpppicolibc', 'cppldother'].every(
        (k) => page(k) === 'cppld.misc'
      )
    );
    check(
      'picolibc: both linkers expose the MRS2 enum with model default disabled',
      ['picolibc', 'cpppicolibc'].every(
        (k) =>
          f(k).type === 'enum' &&
          f(k).def === 'disabled' &&
          (f(k).options || []).map(([v]) => v).join(',') === 'disabled,double,integer,minimal' &&
          page(k) === (k === 'picolibc' ? 'ld.misc' : 'cppld.misc')
      )
    );
  }
  // path-entry validation (user request 2026-11-16): malformed macros abort,
  // unknown macros / missing targets ask before writing
  {
    const { checkPathEntries, pathSyntaxProblem } = require('../out/vscode/configView.js');
    const none = new Map();
    const s1 = pathSyntaxProblem('${workspace_loc:/${ProjName}/inc');
    check('path gate: unclosed macro is malformed', !!s1.problem && /unclosed/.test(s1.problem));
    const s2 = pathSyntaxProblem('${workspace_loc:/${ProjName}/inc}');
    check(
      'path gate: nested workspace_loc syntax accepted',
      !s2.problem && s2.names.length === 2 && s2.names.includes('workspace_loc') && s2.names.includes('ProjName')
    );
    const u = checkPathEntries({ incs: '${workspac_loc:/${ProjName}/inc}' }, none, PROJ);
    check('path gate: unknown macro flagged', u.unknown.length === 1 && u.unknown[0].includes('workspac_loc'));
    const missing = checkPathEntries({ incs: '${workspace_loc:/${ProjName}/__mrvc_missing__}' }, none, PROJ);
    check('path gate: missing folder flagged', missing.missing.length === 1);
    const okRoot = checkPathEntries({ incs: '${workspace_loc:/${ProjName}/}' }, new Map([['incs', 'old']]), PROJ);
    check('path gate: existing project root accepted', okRoot.malformed.length === 0 && okRoot.missing.length === 0);
    const untouched = checkPathEntries(
      { incs: '${workspace_loc:/${ProjName}/__mrvc_missing__}' },
      new Map([['incs', '${workspace_loc:/${ProjName}/__mrvc_missing__}']]),
      PROJ
    );
    check('path gate: pre-existing rows are not re-reported', untouched.missing.length === 0);
    const textMode = checkPathEntries({ defs: '${BAD', ldflags: '${BAD' }, none, PROJ);
    check('path gate: symbol/flag lists are not path-checked', textMode.malformed.length === 0);
    // round16 P3-87: a literal `}` is a legal Windows file-name character;
    // only the doubled tail of an already-closed macro stays malformed
    const literalBrace = pathSyntaxProblem('{gen}/inc');
    check('path gate: a literal `}` in a folder name is accepted', !literalBrace.problem && literalBrace.names.length === 0, JSON.stringify(literalBrace));
    const literalBraceEntries = checkPathEntries({ incs: '{gen}/inc' }, none, PROJ);
    check(
      'path gate: `{gen}/inc` is not reported malformed (only the existence prompt)',
      literalBraceEntries.malformed.length === 0,
      JSON.stringify(literalBraceEntries)
    );
    const doubledBrace = pathSyntaxProblem('${a}}');
    check('path gate: unbalanced `${a}}` is still malformed', !!doubledBrace.problem && /unexpected/.test(doubledBrace.problem), JSON.stringify(doubledBrace));
    // round16 P3-83: the linked-MCU id is only trusted when the link init
    // completed; otherwise the raw id is shown and never mapped to a chip type
    const { describeMcuQuery } = require('../out/vscode/configView.js');
    const db6 = { available: true, series: [{ id: 6, mcuType: 'CH32V30x' }] };
    const verifiedQ = describeMcuQuery(6, 'ok', db6);
    const unverifiedQ = describeMcuQuery(6, 'failed', db6);
    check(
      'round16 #83: verified query resolves the chip-db type',
      verifiedQ.verified === true && verifiedQ.mcuType === 'CH32V30x' && /Linked MCU type: CH32V30x/.test(verifiedQ.text),
      JSON.stringify(verifiedQ)
    );
    check(
      'round16 #83: unverified query shows the raw id, never the chip-db type',
      unverifiedQ.verified === false &&
        unverifiedQ.mcuType === undefined &&
        /Linked MCU chip id: 6/.test(unverifiedQ.text) &&
        /unverified/.test(unverifiedQ.text),
      JSON.stringify(unverifiedQ)
    );
  }
  check('CSP meta present', html.includes("http-equiv=\"Content-Security-Policy\""));
  check('hostile project name escaped in PROJ_NAME (no </script> leak)', !/>const PROJ_NAME = \"LED<x>\"<\/script>/.test(html) || html.includes('\\u003C'));
  // nonce policy: script-src must not allow 'unsafe-inline' (style-src may),
  // and every <script> tag must carry the nonce the CSP declares
  const csp = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/) || [])[1] ?? '';
  const scriptSrc = (csp.match(/script-src ([^;]*)/) || [])[1] ?? '';
  const cspNonce = (scriptSrc.match(/'nonce-([0-9a-f]+)'/) || [])[1];
  check('CSP gates scripts by nonce (no unsafe-inline in script-src)', !!cspNonce && !scriptSrc.includes("'unsafe-inline'"));
  const scriptTags = [...html.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
  check(
    `every script tag carries the CSP nonce (${scriptTags.length} tags)`,
    scriptTags.length >= 2 && scriptTags.every((attrs) => attrs.includes(`nonce="${cspNonce}"`))
  );
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  check(`captured ${scripts.length} script blocks`, scripts.length >= 2);
  scripts.forEach((s, i) => {
    try {
      new Function(s);
      check(`script block ${i + 1} syntax OK (${s.length} chars)`, true);
    } catch (e) {
      check(`script block ${i + 1} syntax OK`, false);
      console.log('   error:', e.message);
      const ln = (e.stack.match(/<anonymous>:(\d+)/) || [])[1];
      if (ln) console.log('   near line', Number(ln) - 2, ':', s.split('\n')[Number(ln) - 3]);
    }
  });
  // key content assertions
  check('string fields render as textarea with data-stype', html.includes('data-stype="string"'));
  check('newline-collapsing regex present (single-backslash form)', /\|\\s\*\\r\?\\n\\s\*\|/.test('') || scripts.some((s) => s.includes('/\\s*\\r?\\n\\s*/g') || s.includes('replace(/\\s*\\r?\\n\\s*/g')));
  check('chip picker present (CHIP_DB)', scripts.some((s) => s.includes('CHIP_DB')));
  check('download settings present (DL_CTX)', scripts.some((s) => s.includes('DL_CTX')));
  // the Chip page address input and the Download page "Program Address"
  // input write the SAME .template key — Apply posts saveDl then save, so
  // without the lockstep wiring the second write rolls the first one back
  check(
    'apply: chip/dl address inputs locked in lockstep (no rollback)',
    scripts.some((s) => s.includes("getElementById('dl-address')") && s.includes('[data-key="address"]') && s.includes("addEventListener('input'"))
  );

  // ---- MRS2-parity linker pages (user report 2026-11-16) ----
  {
    // Script files (-T) is an Add/Edit/Delete table like MRS2, not a textarea
    check('linker: Script files renders as the table widget (lb-add)', html.includes('class="lb-add" data-lkey="script"'));
    check('linker: Script files table carries its listrows key', html.includes('class="listrows" data-key="script"'));
    // field page regrouping: MRS2 puts everything but the script/standard
    // switches on Miscellaneous, and only -l/-L on Libraries
    const page = (k) => (FIELDS.find((f) => f.key === k) || {}).page;
    check('linker: MRS2 grouping (script=General)', page('script') === 'ld.general');
    check('linker: MRS2 grouping (libs/libpaths=Libraries)', page('libs') === 'ld.libs' && page('libpaths') === 'ld.libs');
    check(
      'linker: MRS2 grouping (flags/objects/map/specs=Miscellaneous)',
      ['ldflags', 'otherobjs', 'mapfile', 'nano', 'floatprintf', 'floatscanf', 'nosys', 'cref', 'printmap', 'ldverbose', 'ldother', 'wchprintf', 'wchprintfloat', 'iqmath'].every(
        (k) => page(k) === 'ld.misc'
      )
    );
    const migrated = ['nano', 'nosys', 'floatprintf', 'floatscanf', 'mapfile', 'cref', 'printmap', 'ldverbose', 'ldother'];
    check(
      'linker: General no longer holds the migrated misc fields',
      !FIELDS.some((f) => f.page === 'ld.general' && migrated.includes(f.key))
    );
    // Generate map: EVT projects never persist c.linker.mapfilename — MRS2
    // renders the toolchain default instead of a blank box (user report
    // 2026-11-16), so an unstored option must fall back to that default
    {
      const mapField = FIELDS.find((f) => f.key === 'mapfile');
      const stored = realCp.optionValue('c.linker.mapfilename');
      check(
        'linker: Generate map resolves default-or-stored like MRS2',
        stored !== undefined ? mapField.get(realCp) === stored : mapField.get(realCp) === '"${BuildArtifactFileBaseName}.map"'
      );
      check('linker: Generate map never renders blank', mapField.get(realCp) !== '');
    }
    // Linker flags: the MRS model defaults c.linker.flags to [] — an empty
    // stringList renders an empty table (ADC_DMA's -print-memory-usage row is
    // STORED in that project, not a default; user audit 2026-11-16)
    {
      const flagsField = FIELDS.find((f) => f.key === 'ldflags');
      const storedFlags = realCp.listOption('c.linker.flags').values;
      check(
        'linker: Linker flags is stored-or-empty (no invented default)',
        flagsField.get(realCp) === storedFlags.join('\n')
      );
      const pathsField = FIELDS.find((f) => f.key === 'libpaths');
      const storedPaths = realCp.listOption('c.linker.paths').values;
      check('linker: Library search path is stored-or-empty', pathsField.get(realCp) === storedPaths.join('\n'));
    }
    // Target / tool options whose MRS model constructors carry defaults that
    // EVT projects do not persist: the page must show those defaults rather
    // than a blank/first-unrelated choice (user audit 2026-11-16)
    {
      const enumDisplay = (key) => {
        const f = FIELDS.find((x) => x.key === key);
        const raw = realCp.optionValue(f.suffix);
        return raw === undefined || raw === '' ? (f.def ?? 'default') : raw;
      };
      const cmRaw = realCp.optionValue('target.codemodel');
      check(
        'defaults: Code model falls back to Toolchain default (not MedAny)',
        (cmRaw === undefined || cmRaw === '' ? enumDisplay('codemodel') === 'default' : true) &&
          (FIELDS.find((f) => f.key === 'codemodel').options || []).some(([v]) => v === 'default')
      );
      check(
        'defaults: Integer ABI has the Toolchain default choice',
        (FIELDS.find((f) => f.key === 'abi').options || []).some(([v]) => v === 'default')
      );
      check(
        'defaults: Architecture has the Toolchain Default choice',
        (FIELDS.find((f) => f.key === 'arch').options || []).some(([v]) => v === 'default')
      );
      const sdl = FIELDS.find((f) => f.key === 'sdl');
      check('defaults: Small data limit shows 8 when unstored', sdl.get(realCp) === (realCp.optionValue('target.smalldatalimit') ?? '8'));
      const tune = FIELDS.find((f) => f.key === 'tune');
      check('defaults: Tuning is the MRS2 model enum with default fallback', tune.type === 'enum' && tune.def === 'default');
      const sizeFmt = FIELDS.find((f) => f.key === 'sizefmt');
      const szRaw = realCp.optionValue('printsize.format');
      check(
        'defaults: Size format falls back to berkeley (MRS model default)',
        szRaw === undefined || szRaw === '' ? sizeFmt.def === 'berkeley' : true
      );
      const flashFmt = FIELDS.find((f) => f.key === 'flashfmt');
      const flRaw = realCp.optionValue('createflash.choice');
      check(
        'defaults: Output format falls back to ihex (MRS model default)',
        flRaw === undefined || flRaw === '' ? flashFmt.def === 'ihex' : true
      );
      check(
        'defaults: addtools Create switches default to checked like MRS2',
        ['flash', 'lst', 'size'].every((k) => FIELDS.find((f) => f.key === k).def === 'true')
      );
    }
    // the project-source pick conversion must be the MRS2 stored spelling and
    // must survive the render template (the old unescaped form emitted
    // '[object Object]/rel' instead of the macro)
    check('render: no [object Object] interpolation leak', !html.includes('[object Object]'));
    check(
      'linker: project-source picks convert to the workspace_loc macro',
      scripts.some((s) => s.includes("'${workspace_loc:/${ProjName}/'"))
    );
    // dialog modes are emitted for the webview and drive the OS picker
    check(
      'list dialogs: LIST_MODES emitted (script=ldfile, libs=text)',
      scripts.some((s) => s.includes('const LIST_MODES = {') && s.includes('"script":"ldfile"') && s.includes('"libs":"text"'))
    );
    check(
      'list dialogs: C++ symbol/include lists get their modes',
      scripts.some(
        (s) => s.includes('"cppdefs":"text"') && s.includes('"cppundefs":"text"') && s.includes('"cppsysincs":"dir"') && s.includes('"cppfileincs":"file"')
      )
    );
    check(
      'list dialogs: symbol lists get their own modal nouns (round34 P3)',
      scripts.some(
        (s) =>
          s.includes("defs: 'defined symbol'") &&
          s.includes("cppundefs: 'undefined symbol'") &&
          s.includes("asmdefs: 'defined symbol'") &&
          s.includes("ldflags: 'linker flag'") &&
          s.includes("cppldflags: 'linker flag'")
      )
    );
    check(
      'list dialogs: text mode hides the source row / browse controls',
      scripts.some((s) => s.includes("getElementById('msrcrow')") && s.includes("mode === 'text'"))
    );
    const cvSrc = fs.readFileSync(path.join(__dirname, '..', 'out', 'vscode', 'configView.js'), 'utf8');
    check('list dialogs: ldfile picker filters to .ld', cvSrc.includes("'Linker script': ['ld']"));
  }

  // ---- collectDl must scope to the PAGE, not the nav item ----
  // nav items also carry data-page and precede #content in the document;
  // the bare '[data-page="dlset"]' selector resolved to the nav div, every
  // checkbox lookup missed, and Apply persisted ALL boxes as false while
  // still reporting "Saved" (user report 2026-11-12). The behavioral probe
  // below runs the REAL emitted collectDl against a document whose nav item
  // shadows the page: only the '.page'-qualified selector can find the boxes.
  {
    const main = scripts.find((s) => s.includes('function collectDl'));
    // checkbox keys ONLY, from the markup (not the script text): select and
    // text inputs also carry data-dlkey, and collectDl's own selector literal
    // would match the naive regex
    const dlKeys = [
      ...html.replace(/<script[^>]*>[\s\S]*?<\/script>/g, '').matchAll(/<input type="checkbox" data-dlkey="([^"]+)"/g),
    ].map((m) => m[1]);
    check('collectDl: page-qualified selector emitted', !!main && main.includes(".page[data-page=\"dlset\"]"));
    // extract exactly the collectDl function (balanced braces) and run it
    let fn = '';
    if (main) {
      const start = main.indexOf('function collectDl');
      const open = main.indexOf('{', start);
      let depth = 0, inStr = '';
      for (let i = open; i < main.length; i++) {
        const ch = main[i];
        if (inStr) {
          if (ch === inStr && main[i - 1] !== '\\') inStr = '';
          continue;
        }
        if (ch === "'" || ch === '"') inStr = ch;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            fn = main.slice(start, i + 1);
            break;
          }
        }
      }
    }
    if (fn && dlKeys.length) {
      // user checked every box on the page
      const checkedSet = new Set(dlKeys);
      const navItem = { querySelector: () => null }; // the nav subtree has no inputs
      const page = {
        querySelector: (sel) => {
          const m = String(sel).match(/\[data-dlkey="([^"]+)"\]/);
          return m && checkedSet.has(m[1]) ? { checked: true } : null;
        },
      };
      const doc = {
        querySelector: (sel) =>
          sel === '.page[data-page="dlset"]' ? page : sel === '[data-page="dlset"]' ? navItem : null,
      };
      let dl = null;
      try {
        dl = new Function('document', 'dlEl', fn + '\n;return collectDl();')(doc, () => ({ value: '' }));
      } catch (e) {
        check('collectDl: runs against the emitted page (no throw)', false);
        console.log('   error:', e.message);
      }
      const okKeys = !!dl && dlKeys.length === 8 && dlKeys.every((k) => dl[k] === 'true');
      check(
        `collectDl: nav shadow does not swallow the page — all checked boxes report true`,
        okKeys
      );
      if (!okKeys) {
        console.log('   dl =', JSON.stringify(dl));
        console.log('   dlKeys =', JSON.stringify(dlKeys));
      }
    } else {
      check('collectDl: extracted from the emitted script with dl keys present', false);
    }
  }

  // ---- preprocessor consistency wiring (0.3.3, Apply-only trigger) ----
  // the old pre-save macroConflicts modal is GONE; the check now runs AFTER
  // a successful Apply (configView save handler -> ppCheckAfterApply) and
  // the detection itself lives in core/ppConsistency (ppcheck-test covers it)
  {
    const compiled = fs.readFileSync(path.join(__dirname, '..', 'out', 'vscode', 'configView.js'), 'utf-8');
    check('pp wiring: save handler calls ppCheckAfterApply', compiled.includes('ppCheckAfterApply'));
    check('pp wiring: the pre-save conflict modal is removed', !compiled.includes('macroConflictTitle'));
    const ppCompiled = fs.readFileSync(path.join(__dirname, '..', 'out', 'vscode', 'ppCheck.js'), 'utf-8');
    check('pp wiring: check is silent when consistent (no prompt on the clean path)', ppCompiled.includes('if (!divergences.length)'));
  }

  // ---- first-run disclaimer wiring (once per installation) ----
  {
    const extSrc = fs.readFileSync(path.join(__dirname, '..', 'out', 'extension.js'), 'utf-8');
    check('disclaimer: activation shows the modal and marks it seen via globalState', extSrc.includes('disclaimerShown') && extSrc.includes('showInformationMessage'));
    // the guard precedes the dialog INSIDE showDisclaimerOnce (bundle-wide
    // indexOf would compare against an earlier unrelated call site)
    const fnStart = extSrc.indexOf('function showDisclaimerOnce');
    const fnBody = extSrc.slice(fnStart, fnStart + 500);
    check('disclaimer: seen flag short-circuits BEFORE the dialog (no re-nag on reload)', fnBody.indexOf('disclaimerShown') < fnBody.indexOf('showInformationMessage'));
    const i18nCompiled = fs.readFileSync(path.join(__dirname, '..', 'out', 'core', 'i18n.js'), 'utf-8');
    check('disclaimer: i18n carries title + detail + ack in both languages', ['disclaimerTitle', 'disclaimerDetail', 'disclaimerAck'].every((k) => i18nCompiled.includes(k)) && i18nCompiled.includes('我已知晓'));
  }

  // ---- batch Clean All / Delete Output must respect the build guard ----
  // (a running `make all` and `make clean` on the same obj/ collided before)
  {
    const { BuildManager } = require(path.join(__dirname, '..', 'out', 'vscode', 'tasks.js'));
    const key = path.resolve('X:/proj').toLowerCase();
    const fakeSelf = {
      building: new Map([[key, {}]]),
      cleaning: new Map(),
      store: { suspendTreeRefresh() {}, resumeTreeRefresh() {} },
      // cleanOne delegates to cleanOneInner on `this` — the stub supplies it
      cleanOneInner: () => Promise.resolve({ project: 'P', ok: true, detail: 'inner' }),
      // the 0.3.9 build/link gate is consulted before the building map
      linkGateRefusal: () => undefined,
      guardHeld: function (k) {
        return this.building.has(k) || this.cleaning.has(k);
      },
    };
    const fakeProj = { root: 'X:/proj', projectName: 'P', buildDir: 'X:/proj/obj' };
    const r1 = await BuildManager.prototype.cleanOne.call(fakeSelf, fakeProj, { makeBin: 'X:/make' });
    check('batch clean: skipped while the project is building', r1.ok === true && r1.detail.length > 0);
    const r2 = await BuildManager.prototype.deleteOutputOne.call(fakeSelf, fakeProj, false);
    check('batch delete outputs: skipped while the project is building', r2.ok === true && r2.detail.length > 0);
    const freeSelf = {
      building: new Map(),
      cleaning: new Map(),
      store: { suspendTreeRefresh() {}, resumeTreeRefresh() {} },
      cleanOneInner: () => Promise.resolve({ project: 'P', ok: true, detail: 'inner-free' }),
      linkGateRefusal: () => undefined,
      guardHeld: function (k) {
        return this.building.has(k) || this.cleaning.has(k);
      },
    };
    const r3 = await BuildManager.prototype.cleanOne.call(freeSelf, fakeProj, { makeBin: 'X:/make' });
    check('batch clean: proceeds (not just always skipping)', r3.ok === true && r3.detail !== r1.detail);
  }

  // ---- Sync Setting Across Projects page ----
  const { SyncPage } = require(path.join(__dirname, '..', 'out', 'vscode', 'syncPage.js'));
  const syncPanel = {
    html: '', title: '', reveal() {}, dispose() {},
    onDidDispose() { return { dispose() {} }; },
    webview: {
      onDidReceiveMessage(h) { syncHandlers.push(h); return { dispose() {} }; },
      postMessage(m) { syncPosted.push(m); return Promise.resolve(true); },
    },
  };
  const syncHandlers = [];
  const syncPosted = [];
  const vscodePatch = {
    window: {
      ...vscodeStub.window,
      createWebviewPanel: () => syncPanel,
      withProgress: (_o, task) => task({ report() {} }, { isCancellationRequested: false }).then(() => undefined),
      createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
      showWarningMessage: (...a) => { syncWarnArgs = a; return Promise.resolve('Apply'); },
      showErrorMessage: () => undefined,
      showInformationMessage: () => undefined,
    },
  };
  let syncWarnArgs = null;
  // re-stub with the patched window for a fresh SyncPage instance
  const origResolve2 = Module._resolveFilename;
  Module._resolveFilename = function (request, ...args) {
    if (request === 'vscode') return 'vscode-stub2';
    return origResolve2.call(this, request, ...args);
  };
  require.cache['vscode-stub2'] = { id: 'vscode-stub2', filename: 'vscode-stub2', loaded: true, exports: { ...vscodeStub, window: vscodePatch.window, ProgressLocation: { Notification: 15 } } };
  delete require.cache[path.join(__dirname, '..', 'out', 'vscode', 'syncPage.js')];
  const { SyncPage: SyncPage2 } = require(path.join(__dirname, '..', 'out', 'vscode', 'syncPage.js'));

  // a second scratch project so the batch has 2 targets. The FIRST member
  // is a scratch COPY of the real project too — the batch WRITES every
  // member's .cproject, and pointing it at the real EVT tree polluted the
  // reference tree permanently (and made these assertions trivially green
  // after the first run)
  const scratch1 = path.join(__dirname, '..', '.scratch', 'sync-first');
  fs.rmSync(scratch1, { recursive: true, force: true });
  fs.cpSync(PROJ, scratch1, { recursive: true });
  const scratch2 = path.join(__dirname, '..', '.scratch', 'sync-second');
  fs.rmSync(scratch2, { recursive: true, force: true });
  fs.cpSync(PROJ, scratch2, { recursive: true });
  const cp2 = Cproject.load(scratch2);
  const member1 = { root: scratch1, projectName: 'LED1', cproject: Cproject.load(scratch1), toolchain: () => undefined, reload() {}, buildDir: path.join(scratch1, 'obj') };
  const store2 = {
    active: member1,
    all: [member1, { root: scratch2, projectName: 'LED2', cproject: cp2, toolchain: () => undefined, reload() {}, buildDir: path.join(scratch2, 'obj') }],
    reloadProject() {},
  };
  const sp = new SyncPage2(store2);
  sp.open();
  const syncHtml = syncPanel.webview.html;
  check('sync page rendered', syncHtml.includes('Sync Setting Across Projects'));
  check('sync page: sync checkboxes default unchecked', !/class="syncbox" checked/.test(syncHtml) && (syncHtml.match(/class="syncbox"/g) || []).length >= 100);
  check('sync page: value controls seeded', syncHtml.includes('data-val="nocommon"') && syncHtml.includes('data-val="optlevel"'));
  check('sync page: unique page keys + breadcrumb display', syncHtml.includes('data-page="opt"') && syncHtml.includes('data-page="warn"') && syncHtml.includes('Warnings') && !syncHtml.includes('data-page="Warnings"'));
  check('sync page: cpp-only rows annotated', syncHtml.includes('cpponly'));
  // unset enums now seed their MODEL default via shared readEnum (f.def) or
  // a synthetic (default) for fields without any def (align/dbglevel/
  // dbgformat in the LED base); the stronger invariant is: EVERY enum select
  // renders one selected option (no browser first-option fallback)
  check('sync page: unset enums seed an explicit choice (model default or (default))', (() => {
    const selects = [...syncHtml.matchAll(/<select class="valbox" data-val="[^"]*">([\s\S]*?)<\/select>/g)];
    return selects.length > 10 && selects.every((m) => /<option value="[^"]+" selected>/.test(m[1]));
  })());
  check('sync page: hostile string escaped', !syncHtml.includes('LED<x>"</script>') || syncHtml.includes('\\u003C'));
  // 0.3.1 additions ride along automatically (the page derives from FIELDS):
  // the Target-page RVV checkbox (custom get/set, enumerated storage) is the
  // one field that used to be filtered out
  check('sync page: picolibc + RVV rows present (0.3.1 fields)', syncHtml.includes('data-val="picolibc"') && syncHtml.includes('data-val="rvv"') && syncHtml.includes('Vector Cryptography extensions (RVV)'));
  // nonce policy on the sync page too (script-src gated, every tag tagged)
  {
    const cspS = (syncHtml.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/) || [])[1] ?? '';
    const ssS = (cspS.match(/script-src ([^;]*)/) || [])[1] ?? '';
    const nS = (ssS.match(/'nonce-([0-9a-f]+)'/) || [])[1];
    const tagsS = [...syncHtml.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
    check('sync page: CSP nonce policy', !!nS && !ssS.includes("'unsafe-inline'") && tagsS.length >= 1 && tagsS.every((a) => a.includes(`nonce="${nS}"`)));
  }
  // round-46/47: the collector is the COMPILED exported function injected
  // into the page via toString() — calling it here executes the EXACT code
  // the browser runs (no eval needed, no drift possible). The DOM-reading
  // half of the page script stays pinned by the source check below.
  const syncCollector = require('../out/vscode/syncPage.js').collectSyncItems;
  const collectorMeta = {
    rvGcc: { suffix: 'target.rvGcc', type: 'enum', enumBase: 'X.' },
    nocommon: { suffix: 'optimization.nocommon', type: 'bool' },
  };
  const ctlRaw = { key: 'rvGcc', syncChecked: true, value: 'future-full-id', dataCurrent: true };
  const ctlSuffix = { key: 'rvGcc', syncChecked: true, value: 'futurechoice' };
  const ctlKnown = { key: 'rvGcc', syncChecked: true, value: '8' };
  const ctlUnchecked = { key: 'rvGcc', syncChecked: false, value: '8', dataCurrent: true };
  const ctlBool = { key: 'nocommon', syncChecked: true, boolChecked: false };
  const rawItems = syncCollector(collectorMeta, [ctlRaw]);
  check('collector behavior: verbatim id -> raw true and kept', rawItems.length === 1 && rawItems[0].raw === true && rawItems[0].value === 'future-full-id');
  const suffixItems = syncCollector(collectorMeta, [ctlSuffix]);
  check('collector behavior: unknown suffix without data-current -> raw stays falsy', suffixItems[0].raw === false && suffixItems[0].value === 'futurechoice');
  const knownItems = syncCollector(collectorMeta, [ctlKnown]);
  check('collector behavior: known choice -> raw stays falsy, registered value sent', !knownItems[0].raw && knownItems[0].value === '8');
  const uncheckedItems = syncCollector(collectorMeta, [ctlUnchecked]);
  check('collector behavior: unchecked syncbox filtered out', uncheckedItems.length === 0);
  const boolItems = syncCollector(collectorMeta, [ctlBool]);
  check('collector behavior: bool control sends its checked state', boolItems[0].value === '0' && !boolItems[0].raw);
  const scriptsSync = [...syncHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const collectorSrc = scriptsSync.find((s) => s.includes('applySync')) || '';
  check(
    'collector: page injects the shared collector and reads the data-current marker',
    collectorSrc.includes('const collectSyncItems = ') && collectorSrc.includes("hasAttribute('data-current')")
  );

  // drive the batch: tick two bool boxes + one enum, then applySync
  // (simulate the webview collector on the real HTML)
  const { execSync } = require('child_process');
  const items = [
    { suffix: 'optimization.nocommon', type: 'bool', value: '1' },
    { suffix: 'c.linker.gcsections', type: 'bool', value: '0' },
  ];
  (async () => {
    for (const h of syncHandlers) h({ command: 'applySync', items });
    await new Promise((r) => setTimeout(r, 300));
    const c1 = Cproject.load(scratch1);
    const c2 = Cproject.load(scratch2);
    check('sync batch: checked flag applied to both projects', c1.optionBool('optimization.nocommon') === true && c2.optionBool('optimization.nocommon') === true);
    check('sync batch: second flag applied to both', c1.optionBool('c.linker.gcsections') === false && c2.optionBool('c.linker.gcsections') === false);
    check('sync batch: untouched option unchanged', c1.optionBool('warnings.allwarn') === (store.active.cproject.optionBool('warnings.allwarn')));
    check('sync batch: done message posted', syncPosted.some((m) => m.command === 'syncDone' && m.text.includes('2/2 OK')));
    // applying a 'default'-seeded enum must leave the option UNSET in every
    // target (no explicit first-option value written)
    for (const h of syncHandlers)
      h({ command: 'applySync', items: [{ suffix: 'mrvc.test.absent.enum', type: 'enum', enumBase: 'mrvc.test.absent.enum.', value: 'default' }] });
    await new Promise((r) => setTimeout(r, 300));
    check('sync batch: default-valued enum leaves the option unset', !Cproject.load(scratch1).optionValue('mrvc.test.absent.enum'));
    // RVV rides the sync batch through its own setter (enumerated storage:
    // checked -> ...isa.rvv.zve64x_zvl64b_zvbb, unchecked -> empty suffix)
    for (const h of syncHandlers)
      h({ command: 'applySync', items: [{ suffix: 'target.isa.rvv', type: 'bool', value: '1' }] });
    await new Promise((r) => setTimeout(r, 300));
    // value ids for the isa.* options carry NO `target.` segment (they are
    // OPT_BASE + 'isa.rvv.…', unlike the option's superClass suffix)
    const RVV = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.isa.rvv.';
    const rvv1 = Cproject.load(scratch1).optionValue('target.isa.rvv');
    check('sync batch: RVV checked writes the enumerated on-value', rvv1 === RVV + 'zve64x_zvl64b_zvbb');
    for (const h of syncHandlers)
      h({ command: 'applySync', items: [{ suffix: 'target.isa.rvv', type: 'bool', value: '0' }] });
    await new Promise((r) => setTimeout(r, 300));
    check('sync batch: RVV unchecked writes the MRS empty-suffix form', Cproject.load(scratch1).optionValue('target.isa.rvv') === RVV);

    // round-43 P2-1: a base-infix enum id (...option.base.<suffix><choice>)
    // must render its choice selected (not fall back to the first option)
    {
      const bs = path.join(__dirname, '..', '.scratch', 'sync-base-form');
      fs.rmSync(bs, { recursive: true, force: true });
      fs.cpSync(PROJ, bs, { recursive: true });
      const cpB = Cproject.load(bs);
      cpB.setOptionValue('target.rvGcc', 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.base.target.rvGcc.12');
      cpB.save();
      const baseB = { root: bs, projectName: 'LEDB', cproject: Cproject.load(bs), toolchain: () => undefined, reload() {}, buildDir: path.join(bs, 'obj') };
      const storeB = { active: baseB, all: [baseB], reloadProject() {} };
      const bp = {
        title: '',
        reveal() {},
        dispose() {},
        onDidDispose() {
          return { dispose() {} };
        },
        webview: {
          htmlHolder: '',
          get html() {
            return this.htmlHolder;
          },
          set html(v) {
            this.htmlHolder = v;
          },
          handlers: [],
          onDidReceiveMessage(h) {
            this.handlers.push(h);
            return { dispose() {} };
          },
          postMessage() {
            return Promise.resolve(true);
          },
        },
      };
      // SyncPage2 talks to the patched window object it was loaded with
      vscodePatch.window.createWebviewPanel = () => bp;
      const sb = new SyncPage2(storeB);
      sb.open();
      delete vscodePatch.window.createWebviewPanel;
      check('sync base-form: GCC12 choice rendered selected, no first-option fallback', /<option value="12" selected>WCH Toolchain \(GCC12\)<\/option>/.test(bp.webview.html));
      // real Apply: the collector sends value '12' (a registered CHOICE), so
      // the stored id must be the NORMAL enum id — the toolchain stays GCC12
      const RVGCC = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.';
      for (const h of bp.webview.handlers)
        h({ command: 'applySync', items: [{ suffix: 'target.rvGcc', type: 'enum', enumBase: RVGCC, value: '12' }] });
      await new Promise((r) => setTimeout(r, 300));
      check('sync base-form: Apply writes the normal enum id (toolchain stays GCC12)', Cproject.load(bs).optionValue('target.rvGcc') === RVGCC + '12');
      // round-44 P2-1: the "(current)" value is a COMPLETE raw id — the
      // writer must echo it verbatim (no double enumBase prefix)
      const unknownId = 'ilg.other.tool.option.target.rvGcc.futurechoice';
      const cpB2 = Cproject.load(bs);
      cpB2.setOptionValue('target.rvGcc', unknownId);
      cpB2.save();
      baseB.cproject = Cproject.load(bs); // re-seed the render source too
      sb.open(); // re-render from the updated project
      check('sync base-form: unknown id rendered as (current) with data-current', /<option value="ilg\.other\.tool\.option\.target\.rvGcc\.futurechoice" data-current="1" selected>/.test(bp.webview.html));
      for (const h of bp.webview.handlers)
        h({ command: 'applySync', items: [{ suffix: 'target.rvGcc', type: 'enum', enumBase: RVGCC, value: unknownId, raw: true }] });
      await new Promise((r) => setTimeout(r, 300));
      check('sync base-form: unknown raw id echoed verbatim (no double prefix)', Cproject.load(bs).optionValue('target.rvGcc') === unknownId);
      fs.rmSync(bs, { recursive: true, force: true });
    }

    // round-45 P2: an unknown suffix under a KNOWN enumBase is NOT raw —
    // Apply must write enumBase + suffix, and the rendered (current) option
    // must NOT carry data-current
    {
      const bs2 = path.join(__dirname, '..', '.scratch', 'sync-unknown-suffix');
      fs.rmSync(bs2, { recursive: true, force: true });
      fs.cpSync(PROJ, bs2, { recursive: true });
      const AL = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.align.';
      const futureId = AL + 'futurechoice';
      const cpA = Cproject.load(bs2);
      cpA.setOptionValue('target.align', futureId);
      cpA.save();
      const baseA = { root: bs2, projectName: 'LEDA', cproject: Cproject.load(bs2), toolchain: () => undefined, reload() {}, buildDir: path.join(bs2, 'obj') };
      const storeA = { active: baseA, all: [baseA], reloadProject() {} };
      const ap = { html: '', title: '', reveal() {}, dispose() {}, onDidDispose() { return { dispose() {} }; }, webview: { handlers: [], htmlHolder: '', get html() { return this.htmlHolder; }, set html(v) { this.htmlHolder = v; }, onDidReceiveMessage(h) { this.handlers.push(h); return { dispose() {} }; }, postMessage() { return Promise.resolve(true); } } };
      vscodePatch.window.createWebviewPanel = () => ap;
      const sa = new SyncPage2(storeA);
      sa.open();
      delete vscodePatch.window.createWebviewPanel;
      const mAlign = ap.webview.html.match(/<select class="valbox" data-val="align">([\s\S]*?)<\/select>/);
      check(
        'sync unknown-suffix: (current) entry rendered WITHOUT data-current',
        !!mAlign && /<option value="futurechoice" selected>\(current\) futurechoice<\/option>/.test(mAlign[1]) && !mAlign[1].includes('data-current')
      );
      // collector contract: no data-current -> raw stays falsy -> the writer
      // composes enumBase + suffix
      for (const h of ap.webview.handlers)
        h({ command: 'applySync', items: [{ suffix: 'target.align', type: 'enum', enumBase: AL, value: 'futurechoice' }] });
      await new Promise((r) => setTimeout(r, 300));
      check('sync unknown-suffix: Apply writes enumBase + suffix (no bare suffix)', Cproject.load(bs2).optionValue('target.align') === futureId);
      fs.rmSync(bs2, { recursive: true, force: true });
    }

    // round-43 P2-2: base project uses its MODEL default (option absent) and
    // the target has an EXPLICIT value — choosing '(default)' must write the
    // field's model default choice (fp -> none), not silently no-op
    {
      const dB = path.join(__dirname, '..', '.scratch', 'sync-def-base');
      const dT = path.join(__dirname, '..', '.scratch', 'sync-def-target');
      fs.rmSync(dB, { recursive: true, force: true });
      fs.rmSync(dT, { recursive: true, force: true });
      fs.cpSync(PROJ, dB, { recursive: true });
      fs.cpSync(PROJ, dT, { recursive: true });
      // base: REMOVE the fp option entirely (model default none shows)
      const cpDb = Cproject.load(dB);
      cpDb.setOptionValue('target.isa.fp', undefined);
      cpDb.save();
      // target: EXPLICIT single precision
      const cpDt = Cproject.load(dT);
      cpDt.setOptionValue('target.isa.fp', 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.isa.fp.single');
      cpDt.save();
      const memberDb = { root: dB, projectName: 'LEDd0', cproject: Cproject.load(dB), toolchain: () => undefined, reload() {}, buildDir: path.join(dB, 'obj') };
      const memberDt = { root: dT, projectName: 'LEDd1', cproject: Cproject.load(dT), toolchain: () => undefined, reload() {}, buildDir: path.join(dT, 'obj') };
      const storeD = { active: memberDb, all: [memberDb, memberDt], reloadProject() {} };
      const sd = new SyncPage2(storeD);
      const dPanel = { html: '', title: '', reveal() {}, dispose() {}, onDidDispose() { return { dispose() {} }; }, webview: { onDidReceiveMessage(h) { syncHandlers.push(h); return { dispose() {} }; }, postMessage(m) { syncPosted.push(m); return Promise.resolve(true); } } };
      vscodePatch.window.createWebviewPanel = () => dPanel;
      sd.open();
      delete vscodePatch.window.createWebviewPanel;
      for (const h of syncHandlers)
        h({ command: 'applySync', items: [{ suffix: 'target.isa.fp', type: 'enum', enumBase: 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.isa.fp.', value: 'default' }] });
      await new Promise((r) => setTimeout(r, 300));
      // fp has def='none' -> the TARGET now carries the explicit none id
      const FP = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.isa.fp.';
      check('sync default: target fp rewritten to the model default choice (none)', Cproject.load(dT).optionValue('target.isa.fp') === FP + 'none');
      // an enum with NO model default and NO real 'default' choice
      // (optimization.level: no def, options lack 'default'): a '(default)'
      // sync must be reported as SKIPPED, not OK — target keeps its stored
      // choice. A REAL enum field this time (round-44 P3-1: messagelength is
      // boolean, so the fd lookup trivially missed and proved nothing)
      const cpNo = Cproject.load(dT);
      const OL = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.optimization.level.';
      const targetLevelBefore = Cproject.load(dT).optionValue('optimization.level');
      check('sync default: the probe target stores an explicit optimization.level', !!targetLevelBefore);
      for (const h of syncHandlers)
        h({ command: 'applySync', items: [{ suffix: 'optimization.level', type: 'enum', enumBase: OL, value: 'default' }] });
      await new Promise((r) => setTimeout(r, 300));
      check(
        'sync default: no-model-default enum keeps target value and is reported skipped',
        syncPosted.some((m) => m.command === 'syncDone' && m.text.includes('skipped')) &&
          Cproject.load(dT).optionValue('optimization.level') === targetLevelBefore
      );
      fs.rmSync(dB, { recursive: true, force: true });
      fs.rmSync(dT, { recursive: true, force: true });
    }

    // round-43 P3-1: a second applySync while the first is in flight is
    // refused with a warning instead of interleaving two write loops
    {
      for (const h of syncHandlers) h({ command: 'applySync', items: [{ suffix: 'optimization.nocommon', type: 'bool', value: '1' }] });
      let warned = 0;
      const savedWarn = vscodePatch.window.showWarningMessage;
      vscodePatch.window.showWarningMessage = () => {
        warned++;
        return Promise.resolve(undefined);
      };
      for (const h of syncHandlers) h({ command: 'applySync', items: [{ suffix: 'optimization.nocommon', type: 'bool', value: '0' }] });
      await new Promise((r) => setTimeout(r, 300));
      vscodePatch.window.showWarningMessage = savedWarn;
      check('sync busy: overlapping applySync refused', warned >= 1);
    }

    // ---- Macro Definitions Across Projects (dedicated page) ----
    const macroPanel = {
      html: '', title: '', reveal() {}, dispose() {},
      onDidDispose() { return { dispose() {} }; },
      webview: {
        onDidReceiveMessage(h) { macroHandlers.push(h); return { dispose() {} }; },
        postMessage(m) { macroPosted.push(m); return Promise.resolve(true); },
      },
    };
    const macroHandlers = [];
    const macroPosted = [];
    // per-project review decisions: each element is an action string consumed
    // by ONE showQuickPick call ('apply'/'skip'/'applyRest'/'skipRest'), or
    // undefined (= Esc — cancels all remaining)
    const macroQuickPicks = [];
    const vscodePatch3 = {
      window: {
        ...vscodeStub.window,
        createWebviewPanel: () => macroPanel,
        withProgress: (_o, task) => task({ report() {} }, { isCancellationRequested: false }).then(() => undefined),
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        showWarningMessage: (...a) => {
          macroWarnArgs = a;
          // the user always clicks the FIRST BUTTON (confirm). a[0] is the
          // message text itself — buttons start at a[1]. A modal with no
          // buttons resolves undefined (dismiss).
          const buttons = a.slice(1).filter((x) => typeof x === 'string');
          return Promise.resolve(buttons[0]);
        },
        showQuickPick: (items) => {
          const action = macroQuickPicks.shift();
          macroQuickPickItems = items;
          return Promise.resolve(action === undefined ? undefined : (items || []).find((i) => i.action === action));
        },
        showErrorMessage: () => undefined,
        showInformationMessage: () => undefined,
      },
    };
    let macroWarnArgs = null;
    let macroQuickPickItems = null;
    const origResolve3 = Module._resolveFilename;
    Module._resolveFilename = function (request, ...args) {
      if (request === 'vscode') return 'vscode-stub3';
      return origResolve3.call(this, request, ...args);
    };
    require.cache['vscode-stub3'] = { id: 'vscode-stub3', filename: 'vscode-stub3', loaded: true, exports: { ...vscodeStub, window: vscodePatch3.window, ProgressLocation: { Notification: 15 } } };
    delete require.cache[path.join(__dirname, '..', 'out', 'vscode', 'macroBatch.js')];
    const { MacroBatchPage } = require(path.join(__dirname, '..', 'out', 'vscode', 'macroBatch.js'));
    // fresh scratch pair (the sync scratch dirs were already loaded above)
    const mscratch1 = path.join(__dirname, '..', '.scratch', 'macro-page-1');
    const mscratch2 = path.join(__dirname, '..', '.scratch', 'macro-page-2');
    fs.rmSync(mscratch1, { recursive: true, force: true });
    fs.rmSync(mscratch2, { recursive: true, force: true });
    fs.cpSync(PROJ, mscratch1, { recursive: true });
    fs.cpSync(PROJ, mscratch2, { recursive: true });
    // ensure both scratch projects start with DEBUG=0 (CH585/LED has it out of
    // the box; CH394Q fallback projects may not) and seed PRIVATE_MACRO on m1
    // so "unmentioned stays untouched" has a real macro to assert against
    for (const [idx, root] of [mscratch1, mscratch2].entries()) {
      const pre = Cproject.load(root);
      const cur = pre.listOption('c.compiler.defs').values;
      const needsDebug0 = !cur.includes('DEBUG=0');
      if (needsDebug0 || idx === 0) {
        const next = needsDebug0 ? [...cur.filter((v) => !/^DEBUG(?:=|$)/.test(v)), 'DEBUG=0'] : [...cur];
        if (idx === 0) next.push('PRIVATE_MACRO');
        pre.setOptionList('c.compiler.defs', next);
        pre.save();
      }
    }
    const mbStore = {
      active: null,
      all: [mscratch1, mscratch2].map((root, i) => ({
        root,
        projectName: 'M' + (i + 1),
        cproject: Cproject.load(root),
        toolchain: () => undefined,
        reload() {},
        buildDir: path.join(root, 'obj'),
      })),
      reloadProject() {},
    };
    const mp = new MacroBatchPage(mbStore);
    mp.open();
    const mHtml = macroPanel.webview.html;
    check('macro page rendered', mHtml.includes('Macro Definitions Across Projects'));
    // Form A: read-only per-project summary + editor + target selection
    check('macro page: per-project summary (2 sections, open)', (mHtml.match(/<details class="proj" open>/g) || []).length === 2 && mHtml.includes('id="summary"'));
    check('macro page: summary rows carry pane tags + macro filter', mHtml.includes('class="mrow') && mHtml.includes('id="mfilter"'));
    check('macro page: three editor panes with sync checkboxes', (mHtml.match(/class="syncbox"/g) || []).length === 3);
    check('macro page: textareas start EMPTY (no union prefill)', (mHtml.match(/<textarea data-pane="[^"]*" spellcheck="false"><\/textarea>/g) || []).length === 3);
    check('macro page: undo button present', mHtml.includes('id="undo"'));
    check('macro page: per-pane stats + rules line + add-missing switch', mHtml.includes('data-stat=') && mHtml.includes('id="rules"') && mHtml.includes('id="addmissing"'));
    check('macro page: target project list (2 tick boxes, default unchecked, select all/none + filter)', (mHtml.match(/class="tbox"/g) || []).length === 2 && !/class="tbox" checked/.test(mHtml) && mHtml.includes('id="all"') && mHtml.includes('id="none"') && mHtml.includes('id="tfilter"') && mHtml.includes('id="tcount"'));
    check('macro page: CSP nonce gates scripts', !/script-src [^;]*'unsafe-inline'/.test(mHtml) && /script-src [^;]*'nonce-[0-9a-f]+'/.test(mHtml));

  // ---- buildMakeArgs: the mrvc.build.verbose setting must reach the make
  // command line (it was a declared-but-unimplemented setting before) ----
  {
    const tasksMod = require(path.join(__dirname, '..', 'out', 'vscode', 'tasks.js'));
    const buildMakeArgs = tasksMod.buildMakeArgs;
    const defaultJobs = tasksMod.defaultJobs;
    const realCpus = require('os').cpus().length;
    check('verbose normal: plain -j + all', JSON.stringify(buildMakeArgs('build', 8, 'normal')) === JSON.stringify(['-j8', 'all']));
    check('verbose full: --trace + VERBOSE=1 before -j', JSON.stringify(buildMakeArgs('build', 4, 'full')) === JSON.stringify(['--trace', 'VERBOSE=1', '-j4', 'all']));
    check('verbose concise: -s', JSON.stringify(buildMakeArgs('build', 4, 'concise')) === JSON.stringify(['-s', '-j4', 'all']));
    check('verbose clean: never -j, targets clean', JSON.stringify(buildMakeArgs('clean', 4, 'full')) === JSON.stringify(['--trace', 'VERBOSE=1', 'clean']));
    check('verbose unknown value falls back to normal', JSON.stringify(buildMakeArgs('rebuild', 2, 'bogus')) === JSON.stringify(['-j2', 'all']));
    check('defaultJobs = cpus-1, at least 1', defaultJobs() === Math.max(1, realCpus - 1) && defaultJobs() >= 1);
  }
    check('macro page: panes carry the suffix metadata', mHtml.includes('c.compiler.defs') && mHtml.includes('cpp.compiler.defs') && mHtml.includes('assembler.defs'));
    // selective sync: apply to ONLY the first project (targets filter) —
    // the per-project review gets ONE decision: apply
    macroQuickPicks.push('apply');
    for (const h of macroHandlers)
      h({
        command: 'applyMacros',
        panes: [
          { key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'DEBUG=1\nNEW_MACRO=42' },
          { key: 'cppdefs', suffix: 'cpp.compiler.defs', cppOnly: true, text: 'CPP_ONLY=1' },
        ],
        addMissing: true,
        targets: [mscratch1],
      });
    await new Promise((r) => setTimeout(r, 300));
    const mAfter1 = Cproject.load(mscratch1).listOption('c.compiler.defs').values;
    const mAfter2 = Cproject.load(mscratch2).listOption('c.compiler.defs').values;
    check('macro page: review QuickPick carried before/after + change lines', !!macroQuickPickItems && macroQuickPickItems.some((i) => (i.label || '').includes('Before')) && macroQuickPickItems.some((i) => (i.label || '').includes('After')) && macroQuickPickItems.some((i) => (i.label || '').includes('⇒')) && macroQuickPickItems.some((i) => (i.label || '').includes('+ NEW_MACRO=42')));
    check('macro page: target #1 written (DEBUG updated + NEW_MACRO added)', mAfter1.includes('DEBUG=1') && mAfter1.includes('NEW_MACRO=42'));
    check('macro page: target #2 NOT touched (selective sync)', !mAfter2.includes('DEBUG=1') && !mAfter2.includes('NEW_MACRO=42') && mAfter2.includes('DEBUG=0'));
    check('macro page: unmentioned macros preserved (PRIVATE_MACRO survives)', mAfter1.includes('PRIVATE_MACRO') && mAfter1.every((v) => !v.startsWith('DEBUG=0')));
    check('macro page: C++ pane skipped on C projects', !Cproject.load(mscratch1).listOption('cpp.compiler.defs').values.includes('CPP_ONLY=1'));
    check('macro page: done message posted (1/1 written)', macroPosted.some((m) => m.command === 'macroDone' && m.text.includes('1/1 written')));
    // skip decision: nothing written for the reviewed project
    macroQuickPicks.push('skip');
    const beforeSkip = JSON.stringify(Cproject.load(mscratch1).listOption('c.compiler.defs').values);
    for (const h of macroHandlers)
      h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'DEBUG=7' }], addMissing: false, targets: [mscratch1] });
    await new Promise((r) => setTimeout(r, 300));
    check('macro page: skip decision writes nothing', JSON.stringify(Cproject.load(mscratch1).listOption('c.compiler.defs').values) === beforeSkip);
    // applyRest: first review SKIPS m1, second decision applies to ALL remaining
    macroQuickPicks.push('skip', 'applyRest');
    for (const h of macroHandlers)
      h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'DEBUG=8' }], addMissing: false, targets: [mscratch1, mscratch2] });
    await new Promise((r) => setTimeout(r, 300));
    check('macro page: applyRest writes every remaining project', !Cproject.load(mscratch1).listOption('c.compiler.defs').values.includes('DEBUG=8') && Cproject.load(mscratch2).listOption('c.compiler.defs').values.includes('DEBUG=8'));
    check('macro page: applyRest done message (1/1 written, 1 skipped in review)', macroPosted.some((m) => m.command === 'macroDone' && m.text.includes('1/1 written') && m.text.includes('1 skipped')));
    // Esc on the first review cancels ALL remaining without writing
    macroQuickPicks.push(undefined);
    for (const h of macroHandlers)
      h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'DEBUG=9' }], addMissing: false, targets: [mscratch1, mscratch2] });
    await new Promise((r) => setTimeout(r, 300));
    check('macro page: Esc on review cancels everything', !Cproject.load(mscratch1).listOption('c.compiler.defs').values.includes('DEBUG=9') && !Cproject.load(mscratch2).listOption('c.compiler.defs').values.includes('DEBUG=9'));
    // empty targets must be refused without writing anything
    const beforeEmpty = Cproject.load(mscratch1).listOption('c.compiler.defs').values;
    for (const h of macroHandlers)
      h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'DEBUG=9' }], addMissing: false, targets: [] });
    await new Promise((r) => setTimeout(r, 300));
    check('macro page: empty targets refused (warning, no write)', macroWarnArgs !== null && JSON.stringify(Cproject.load(mscratch1).listOption('c.compiler.defs').values) === JSON.stringify(beforeEmpty));

    // ---- undo last apply: restore the BEFORE macros of everything the
    // last successful apply wrote (m1: DEBUG=1+NEW_MACRO=42 → back to DEBUG=0;
    // m2: DEBUG=8 → back to DEBUG=0), and the second undo has nothing to do
    const beforeUndo1 = Cproject.load(mscratch1).listOption('c.compiler.defs').values;
    const beforeUndo2 = Cproject.load(mscratch2).listOption('c.compiler.defs').values;
    check('undo fixture: both scratch projects were written earlier', beforeUndo1.includes('DEBUG=1') && beforeUndo2.includes('DEBUG=8'));
    for (const h of macroHandlers) h({ command: 'undoMacros' });
    await new Promise((r) => setTimeout(r, 300));
    const afterUndo1 = Cproject.load(mscratch1).listOption('c.compiler.defs').values;
    const afterUndo2 = Cproject.load(mscratch2).listOption('c.compiler.defs').values;
    // replacement semantics: only the LAST apply's projects ride the undo —
    // m1 was written by an EARLIER apply and keeps that earlier change
    check('undo: m2 restored (DEBUG=0 back, DEBUG=8 gone)', afterUndo2.includes('DEBUG=0') && !afterUndo2.includes('DEBUG=8'));
    check('undo: m1 untouched (earlier apply, not in the last snapshot)', afterUndo1.includes('DEBUG=1') && afterUndo1.includes('NEW_MACRO=42') && !afterUndo1.includes('DEBUG=0'));
    check('undo: stored shape intact on the restored project (quoted listOptionValue)', fs.readFileSync(mscratch2 + '/.cproject', 'utf-8').includes('&quot;DEBUG=0&quot;'));
    // the snapshot is consumed: a second undo reports nothing to undo
    const stable = JSON.stringify(Cproject.load(mscratch1).listOption('c.compiler.defs').values);
    for (const h of macroHandlers) h({ command: 'undoMacros' });
    await new Promise((r) => setTimeout(r, 300));
    check('undo: second undo is a no-op (snapshot consumed)', JSON.stringify(Cproject.load(mscratch1).listOption('c.compiler.defs').values) === stable);

    // ---- skip-review fast mode: writes WITHOUT any review QuickPick
    // (the decision queue stays empty — a review call would consume an
    // undefined = Esc = cancel everything, so success proves the review
    // never ran); Undo still snapshots the before state
    macroQuickPicks.length = 0;
    macroQuickPickItems = null;
    for (const h of macroHandlers)
      h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'DEBUG=11\nFAST=1' }], addMissing: true, skipReview: true, targets: [mscratch1, mscratch2] });
    await new Promise((r) => setTimeout(r, 300));
    const fastAfter1 = Cproject.load(mscratch1).listOption('c.compiler.defs').values;
    const fastAfter2 = Cproject.load(mscratch2).listOption('c.compiler.defs').values;
    check('skip review: both projects written without any QuickPick', macroQuickPickItems === null && fastAfter1.includes('DEBUG=11') && fastAfter1.includes('FAST=1') && fastAfter2.includes('DEBUG=11') && fastAfter2.includes('FAST=1'));
    check('skip review: done message (2/2 written, 0 skipped)', macroPosted.some((m) => m.command === 'macroDone' && m.text.includes('2/2 written') && m.text.includes('0 skipped')));
    for (const h of macroHandlers) h({ command: 'undoMacros' });
    await new Promise((r) => setTimeout(r, 300));
    const fastUndo1 = Cproject.load(mscratch1).listOption('c.compiler.defs').values;
    const fastUndo2 = Cproject.load(mscratch2).listOption('c.compiler.defs').values;
    // each project restores to ITS OWN pre-apply state (m1: the earlier
    // apply's DEBUG=1; m2: the pristine DEBUG=0) — the fast-mode additions
    // are gone either way
    check('skip review: undo still restores the fast-mode apply', !fastUndo1.includes('DEBUG=11') && !fastUndo1.includes('FAST=1') && fastUndo1.includes('DEBUG=1') && !fastUndo2.includes('DEBUG=11') && !fastUndo2.includes('FAST=1') && fastUndo2.includes('DEBUG=0'));
    // re-entry guard (after the undo chain above): a second apply while one
    // is running must be refused — busy hint posted, second write never lands
    {
      const tBusyHint = require(path.join(__dirname, '..', 'out', 'core', 'i18n.js')).t('macroBatchBusy');
      const postedBefore = macroPosted.length;
      for (const h of macroHandlers) {
        h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'BUSY=1' }], addMissing: true, skipReview: true, targets: [mscratch1] });
        h({ command: 'applyMacros', panes: [{ key: 'defs', suffix: 'c.compiler.defs', cppOnly: false, text: 'BUSY=2' }], addMissing: true, skipReview: true, targets: [mscratch1] });
      }
      await new Promise((r) => setTimeout(r, 300));
      const busyPosted = macroPosted.slice(postedBefore).some((m) => m.command === 'macroDone' && m.text === tBusyHint);
      check('re-entry: the overlapped second apply is refused with the busy hint', busyPosted);
      check('re-entry: exactly one write landed (BUSY=1 from the first, BUSY=2 refused)', Cproject.load(mscratch1).listOption('c.compiler.defs').values.includes('BUSY=1') && !Cproject.load(mscratch1).listOption('c.compiler.defs').values.includes('BUSY=2'));
    }
    fs.rmSync(mscratch1, { recursive: true, force: true });
    fs.rmSync(mscratch2, { recursive: true, force: true });

    // ---- properties Apply: 'default' on a REAL enum choice (round-11 P3-2) ----
    // the handler used to map 'default' to setOptionValue(undefined), which
    // keeps an enumerated value attribute by design — switching a stored
    // non-default choice back to Default was a silent no-op
    {
      const scratchA = path.join(__dirname, '..', '.scratch', 'apply-default');
      fs.rmSync(scratchA, { recursive: true, force: true });
      fs.cpSync(PROJ, scratchA, { recursive: true });
      const projA = {
        root: scratchA,
        projectName: 'LED',
        projectDisplayName: 'LED',
        buildDir: path.join(scratchA, 'obj'),
        hexPath: path.join(scratchA, 'obj', 'LED.hex'),
        kernel: undefined,
        template: readTemplate(scratchA),
        cproject: Cproject.load(scratchA),
        projectFile: readProjectFile(scratchA),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {},
      };
      const handlersA = [];
      const panelA = {
        html: '',
        title: '',
        reveal() {},
        dispose() {},
        onDidDispose() { return { dispose() {} }; },
        webview: {
          onDidReceiveMessage(h) { handlersA.push(h); return { dispose() {} }; },
          postMessage() { return Promise.resolve(true); },
        },
      };
      const savedCreate = vscodeStub.window.createWebviewPanel;
      vscodeStub.window.createWebviewPanel = () => panelA;
      const viewA = new ConfigView(stubStore(projA), ctx);
      await viewA.show(projA);
      vscodeStub.window.createWebviewPanel = savedCreate;
      const ENUM = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.align.';
      for (const h of handlersA) h({ command: 'save', values: { align: 'strict', picolibc: 'double' } });
      await new Promise((r) => setTimeout(r, 300));
      check('apply: non-default enum written (align=strict)', Cproject.load(scratchA).optionValue('target.align') === ENUM + 'strict');
      check(
        'apply: picolibc enum written with the MRS2 value id',
        Cproject.load(scratchA).optionValue('c.linker.picolibc') ===
          'ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.picolibc.double'
      );
      for (const h of handlersA) h({ command: 'save', values: { align: 'default' } });
      await new Promise((r) => setTimeout(r, 300));
      check(
        "apply: switching back to 'default' writes the REAL enum value (no silent clear)",
        Cproject.load(scratchA).optionValue('target.align') === ENUM + 'default'
      );
      fs.rmSync(scratchA, { recursive: true, force: true });
    }

    // ---- unknown enum choices are echoed back, never replaced (round-11
    // follow-up to the P1 incident: a stored value our list does not know
    // must not be silently overwritten by the <select>'s first entry) ----
    {
      const scratchC = path.join(__dirname, '..', '.scratch', 'apply-unknown-enum');
      fs.rmSync(scratchC, { recursive: true, force: true });
      fs.cpSync(PROJ, scratchC, { recursive: true });
      const ENUM = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.align.';
      const seeded = Cproject.load(scratchC);
      seeded.setOptionValue('target.align', ENUM + 'futurechoice');
      seeded.save();
      const projC = {
        root: scratchC,
        projectName: 'LED',
        projectDisplayName: 'LED',
        buildDir: path.join(scratchC, 'obj'),
        hexPath: path.join(scratchC, 'obj', 'LED.hex'),
        kernel: undefined,
        template: readTemplate(scratchC),
        cproject: Cproject.load(scratchC),
        projectFile: readProjectFile(scratchC),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {},
      };
      const handlersC = [];
      const panelC = {
        html: '',
        title: '',
        reveal() {},
        dispose() {},
        onDidDispose() { return { dispose() {} }; },
        webview: {
          onDidReceiveMessage(h) { handlersC.push(h); return { dispose() {} }; },
          postMessage() { return Promise.resolve(true); },
        },
      };
      const savedCreate2 = vscodeStub.window.createWebviewPanel;
      vscodeStub.window.createWebviewPanel = () => panelC;
      const viewC = new ConfigView(stubStore(projC), ctx);
      await viewC.show(projC);
      vscodeStub.window.createWebviewPanel = savedCreate2;
      check('unknown enum: rendered as a selected "(current)" option', /<option value="futurechoice" selected>\(current\) futurechoice<\/option>/.test(panelC.webview.html));
      for (const h of handlersC) h({ command: 'save', values: { align: 'futurechoice' } });
      await new Promise((r) => setTimeout(r, 300));
      check('unknown enum: Apply echoes it back unchanged', Cproject.load(scratchC).optionValue('target.align') === ENUM + 'futurechoice');
      fs.rmSync(scratchC, { recursive: true, force: true });
    }

    // ---- Apply with NOTHING edited must leave .cproject byte-identical ----
    // (the diff baseline: the handler writes only fields whose posted value
    // differs from what the page rendered)
    {
      const scratchD = path.join(__dirname, '..', '.scratch', 'apply-noop');
      fs.rmSync(scratchD, { recursive: true, force: true });
      fs.cpSync(PROJ, scratchD, { recursive: true });
      const cpFile = path.join(scratchD, '.cproject');
      const before = fs.readFileSync(cpFile);
      const projD = {
        root: scratchD,
        projectName: 'LED',
        projectDisplayName: 'LED',
        buildDir: path.join(scratchD, 'obj'),
        hexPath: path.join(scratchD, 'obj', 'LED.hex'),
        kernel: undefined,
        template: readTemplate(scratchD),
        cproject: Cproject.load(scratchD),
        projectFile: readProjectFile(scratchD),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {},
      };
      const handlersD = [];
      const panelD = {
        html: '',
        title: '',
        reveal() {},
        dispose() {},
        onDidDispose() { return { dispose() {} }; },
        webview: {
          onDidReceiveMessage(h) { handlersD.push(h); return { dispose() {} }; },
          postMessage() { return Promise.resolve(true); },
        },
      };
      const savedCreate3 = vscodeStub.window.createWebviewPanel;
      vscodeStub.window.createWebviewPanel = () => panelD;
      const viewD = new ConfigView(stubStore(projD), ctx);
      await viewD.show(projD);
      vscodeStub.window.createWebviewPanel = savedCreate3;
      // every control posts back the value it rendered — exactly what the
      // page does when the user clicks Apply without editing anything
      const untouched = Object.fromEntries(viewD.initialFor(projD.root) ?? []);
      check('apply noop: snapshot covers the whole form', Object.keys(untouched).length > 100);
      for (const h of handlersD) h({ command: 'save', values: untouched });
      await new Promise((r) => setTimeout(r, 300));
      const after = fs.readFileSync(cpFile);
      check('apply noop: no-edit Apply leaves .cproject byte-identical', before.equals(after));
      fs.rmSync(scratchD, { recursive: true, force: true });
    }

    // ---- Apply refuses a structurally damaged .cproject (pre-write gate) ----
    // the lenient parser can read it, a strict one cannot — rewriting it would
    // cement the damage, so the gate must abort BEFORE any write
    {
      const scratchE = path.join(__dirname, '..', '.scratch', 'apply-broken-xml');
      fs.rmSync(scratchE, { recursive: true, force: true });
      fs.cpSync(PROJ, scratchE, { recursive: true });
      const cpFileE = path.join(scratchE, '.cproject');
      fs.appendFileSync(cpFileE, '\nGARBAGE AFTER ROOT\n');
      const beforeE = fs.readFileSync(cpFileE);
      const projE = {
        root: scratchE,
        projectName: 'LED',
        projectDisplayName: 'LED',
        buildDir: path.join(scratchE, 'obj'),
        hexPath: path.join(scratchE, 'obj', 'LED.hex'),
        kernel: undefined,
        template: readTemplate(scratchE),
        cproject: Cproject.load(scratchE),
        projectFile: readProjectFile(scratchE),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {},
      };
      const handlersE = [];
      const panelE = {
        html: '',
        title: '',
        reveal() {},
        dispose() {},
        onDidDispose() { return { dispose() {} }; },
        webview: {
          onDidReceiveMessage(h) { handlersE.push(h); return { dispose() {} }; },
          postMessage() { return Promise.resolve(true); },
        },
      };
      const savedCreateE = vscodeStub.window.createWebviewPanel;
      vscodeStub.window.createWebviewPanel = () => panelE;
      const viewE = new ConfigView(stubStore(projE), ctx);
      await viewE.show(projE);
      vscodeStub.window.createWebviewPanel = savedCreateE;
      const savedErr = vscodeStub.window.showErrorMessage;
      let errorMsgE = '';
      vscodeStub.window.showErrorMessage = (msg) => {
        errorMsgE = String(msg);
      };
      for (const h of handlersE) h({ command: 'save', values: { align: 'strict' } });
      await new Promise((r) => setTimeout(r, 300));
      vscodeStub.window.showErrorMessage = savedErr;
      check('apply gate: damaged .cproject refused before any write', /damaged/.test(errorMsgE) && fs.readFileSync(cpFileE).equals(beforeE));
      // second corruption shape: an XML LEXICAL error (bare & in character
      // data) — the same gate must refuse it (round-13 P2)
      fs.writeFileSync(cpFileE, fs.readFileSync(cpFileE, 'utf-8').replace('</cconfiguration>', 'AT&T</cconfiguration>'));
      const beforeE2 = fs.readFileSync(cpFileE);
      errorMsgE = '';
      vscodeStub.window.showErrorMessage = (msg) => {
        errorMsgE = String(msg);
      };
      for (const h of handlersE) h({ command: 'save', values: { align: 'strict' } });
      await new Promise((r) => setTimeout(r, 300));
      vscodeStub.window.showErrorMessage = savedErr;
      check(
        'apply gate: XML lexical error (bare &) refused before any write',
        /damaged/.test(errorMsgE) && fs.readFileSync(cpFileE).equals(beforeE2)
      );
      // third corruption shape: an invalid XML character reference (&#0;) —
      // round-14 P2; the shape is a legal reference, the CODE POINT is not
      fs.writeFileSync(cpFileE, fs.readFileSync(cpFileE, 'utf-8').replace('</cconfiguration>', '&#0;</cconfiguration>'));
      const beforeE3 = fs.readFileSync(cpFileE);
      errorMsgE = '';
      vscodeStub.window.showErrorMessage = (msg) => {
        errorMsgE = String(msg);
      };
      for (const h of handlersE) h({ command: 'save', values: { align: 'strict' } });
      await new Promise((r) => setTimeout(r, 300));
      vscodeStub.window.showErrorMessage = savedErr;
      check(
        'apply gate: invalid character reference refused before any write',
        /damaged/.test(errorMsgE) && fs.readFileSync(cpFileE).equals(beforeE3)
      );
      // fourth corruption shape: invalid UTF-8 bytes — a text-level read
      // would show U+FFFD and pass, the fatal decode must refuse (round-14 P2)
      const bytesE = fs.readFileSync(cpFileE);
      const atE = bytesE.indexOf(Buffer.from('<cconfiguration'));
      fs.writeFileSync(cpFileE, Buffer.concat([bytesE.subarray(0, atE), Buffer.from([0x80]), bytesE.subarray(atE)]));
      const beforeE4 = fs.readFileSync(cpFileE);
      errorMsgE = '';
      vscodeStub.window.showErrorMessage = (msg) => {
        errorMsgE = String(msg);
      };
      for (const h of handlersE) h({ command: 'save', values: { align: 'strict' } });
      await new Promise((r) => setTimeout(r, 300));
      vscodeStub.window.showErrorMessage = savedErr;
      check(
        'apply gate: invalid UTF-8 refused before any write',
        /damaged/.test(errorMsgE) && fs.readFileSync(cpFileE).equals(beforeE4)
      );
      fs.rmSync(scratchE, { recursive: true, force: true });
    }

    // ---- path-entry validation on Apply (user request 2026-11-16) ----
    // a typo in ${workspace_loc:/${ProjName}/...} silently breaks the build;
    // the gate refuses malformed macros outright and asks about unknown
    // macros / missing folders before writing anything
    {
      const { t } = require('../out/core/i18n.js');
      const scratchP = path.join(__dirname, '..', '.scratch', 'path-gate');
      fs.rmSync(scratchP, { recursive: true, force: true });
      fs.cpSync(PROJ, scratchP, { recursive: true });
      const cpFileP = path.join(scratchP, '.cproject');
      const projP = {
        root: scratchP,
        projectName: 'LED',
        projectDisplayName: 'LED',
        buildDir: path.join(scratchP, 'obj'),
        hexPath: path.join(scratchP, 'obj', 'LED.hex'),
        kernel: undefined,
        template: readTemplate(scratchP),
        cproject: Cproject.load(scratchP),
        projectFile: readProjectFile(scratchP),
        toolchain: () => null,
        logicPathOf: () => undefined,
        reload() {},
      };
      const handlersP = [];
      const panelP = {
        html: '',
        title: '',
        reveal() {},
        dispose() {},
        onDidDispose() { return { dispose() {} }; },
        webview: {
          onDidReceiveMessage(h) { handlersP.push(h); return { dispose() {} }; },
          postMessage() { return Promise.resolve(true); },
        },
      };
      const savedCreateP = vscodeStub.window.createWebviewPanel;
      vscodeStub.window.createWebviewPanel = () => panelP;
      const viewP = new ConfigView(stubStore(projP), ctx);
      await viewP.show(projP);
      vscodeStub.window.createWebviewPanel = savedCreateP;
      const savedWarnP = vscodeStub.window.showWarningMessage;
      const savedErrP = vscodeStub.window.showErrorMessage;
      const missingEntry = '${workspace_loc:/${ProjName}/__mrvc_missing__}';
      // 1) missing folder + user backs out (dialog dismissed) → no write
      let warnedP = 0;
      vscodeStub.window.showWarningMessage = () => {
        warnedP++;
        return Promise.resolve(undefined);
      };
      const beforeP = fs.readFileSync(cpFileP);
      for (const h of handlersP) h({ command: 'save', values: { incs: missingEntry } });
      await new Promise((r) => setTimeout(r, 300));
      check(
        'path gate: dismissing the missing-path prompt writes nothing',
        warnedP === 1 && fs.readFileSync(cpFileP).equals(beforeP)
      );
      // 2) same entry, user continues → row lands in the .cproject
      vscodeStub.window.showWarningMessage = () => {
        warnedP++;
        return Promise.resolve(t('propertiesPathContinue'));
      };
      for (const h of handlersP) h({ command: 'save', values: { incs: missingEntry } });
      await new Promise((r) => setTimeout(r, 300));
      check(
        'path gate: continuing writes the acknowledged entry',
        warnedP === 2 && Cproject.load(scratchP).listOption('c.compiler.include.paths').values.includes(missingEntry)
      );
      // 3) malformed macro is a hard error — never prompts, never writes
      const beforeP3 = fs.readFileSync(cpFileP);
      let errorMsgP = '';
      let warnedP3 = 0;
      vscodeStub.window.showWarningMessage = () => {
        warnedP3++;
        return Promise.resolve(undefined);
      };
      vscodeStub.window.showErrorMessage = (msg) => {
        errorMsgP = String(msg);
      };
      for (const h of handlersP) h({ command: 'save', values: { incs: '${workspace_loc:/${ProjName}/oops' } });
      await new Promise((r) => setTimeout(r, 300));
      check(
        'path gate: malformed macro is a hard error with no prompt and no write',
        /unclosed/.test(errorMsgP) && warnedP3 === 0 && fs.readFileSync(cpFileP).equals(beforeP3)
      );
      // 4) unknown macro is only a confirmation, like a missing folder
      let unknownDetailP = '';
      vscodeStub.window.showWarningMessage = (_msg, opts) => {
        unknownDetailP = String(opts && opts.detail);
        return Promise.resolve(t('propertiesPathBack'));
      };
      vscodeStub.window.showErrorMessage = (msg) => {
        errorMsgP = String(msg);
      };
      for (const h of handlersP) h({ command: 'save', values: { incs: '${workspac_loc:/${ProjName}/inc}' } });
      await new Promise((r) => setTimeout(r, 300));
      check(
        'path gate: unknown macro asks before writing',
        /workspac_loc/.test(unknownDetailP) && fs.readFileSync(cpFileP).equals(beforeP3)
      );
      vscodeStub.window.showWarningMessage = savedWarnP;
      vscodeStub.window.showErrorMessage = savedErrP;
      fs.rmSync(scratchP, { recursive: true, force: true });
    }

    // ---- project store: the Refresh button re-renders unchanged workspaces ----
    // (user report 2026-11-12: files deleted inside a project stayed in the
    // tree — discovery fires nothing when the project SET is unchanged)
    {
      const { ProjectStore } = require('../out/vscode/projects.js');
      const storeR = new ProjectStore({ subscriptions: [] });
      let fired = 0;
      storeR.onDidChange(() => fired++);
      await storeR.refreshWorkspace();
      check('refresh: an unchanged workspace still fires a view refresh', fired >= 1);
      storeR.dispose();
    }

    // ---- C++ project render: the C++ Compiler pages must appear and show
    // the MRS2-aligned controls (user report 2026-11-16) ----
    {
      const cppCandidates = [
        process.env.MRVC_TEST_CPP_PROJECT,
        ...(testEnv.legacyEnabled() ? ['F:/MyProjects/MRS2_VSCODE/TEST/FingerCode/FingerCode/FingerCode'] : []),
      ].filter(Boolean);
      const CPP = cppCandidates.find((p) => fs.existsSync(path.join(p, '.cproject')));
      if (!CPP) {
        console.log('SKIP  C++ render (no C++ project tree found)');
      } else {
        const cppCp = Cproject.load(CPP);
        const storeCpp = {
          ...store,
          active: {
            ...store.active,
            root: CPP,
            projectName: 'FingerCode',
            projectDisplayName: 'FingerCode',
            buildDir: path.join(CPP, 'obj'),
            hexPath: path.join(CPP, 'obj', 'FingerCode.hex'),
            template: readTemplate(CPP),
            cproject: cppCp,
            projectFile: readProjectFile(CPP),
          },
        };
        await view.show(storeCpp.active);
        const h = stubPanel.webview.html;
        check('cpp render: C++ Compiler Optimization page is present', h.includes('data-page="cpp.opt"'));
        check('cpp render: Includes list controls render', h.includes('data-key="cppincs"') && h.includes('data-key="cppsysincs"') && h.includes('data-key="cppfileincs"'));
        check('cpp render: ABI version + -fno-* switches render on Optimization', h.includes('data-key="cppabi"') && h.includes('data-key="cppnoexc"'));
        check('cpp render: Miscellaneous switches render', h.includes('data-key="cppasmlisting"') && h.includes('data-key="cppsavetemps"') && h.includes('data-key="cppverbose"'));
        check(
          'cpp render: Linker pages expose the mirrored fields',
          h.includes('data-key="cppnodeflibs"') &&
            h.includes('data-key="cppldflags"') &&
            h.includes('data-key="cppmapfile"') &&
            h.includes('data-key="cppcref"') &&
            h.includes('data-key="cpppicolibc"')
        );
        check(
          'cpp render: stored gnu++17 is selected in the standard select',
          /<option value="gnucpp17"\s+selected>GNU ISO 2017 C\+\+ \(-std=gnu\+\+17\)<\/option>/.test(h)
        );
        check('cpp render: stored ABI 0 shows the MRS2 label', /<option value="0"\s+selected>0 \(most conforming\)<\/option>/.test(h));
        check('cpp render: picolibc shows the stored disabled choice', /<option value="disabled"\s+selected>Disabled<\/option>/.test(h));
        check('cpp render: no [object Object] interpolation leak', !h.includes('[object Object]'));
      }
    }

    fs.rmSync(scratch2, { recursive: true, force: true });

    // ---- multi-session Properties panels (antigravity multiproperties) ----
    {
      const panelA = projPanel; // view's session for the main store (captured at show time)
      const n0 = panels.length;
      // re-show of the ALREADY-OPEN project: reveal only — no new panel, the
      // rendered HTML (and any unsaved edits it carries) stays untouched
      const htmlA = panelA.webview.html;
      const revealsBefore = panelA.revealCount;
      await view.show(store.active);
      check('multi: re-show of the open project adds no panel', panels.length === n0);
      check('multi: re-show reveals without re-rendering', panelA.webview.html === htmlA && panelA.revealCount === revealsBefore + 1);
      // a different project root gets its own panel and its own title
      const projB = {
        ...store.active,
        root: PROJ + 'B',
        projectName: 'LEDb',
        buildDir: path.join(PROJ + 'B', 'obj'),
        hexPath: path.join(PROJ + 'B', 'obj', 'x.hex'),
      };
      await view.show(projB);
      const panelB = stubPanel;
      check('multi: a second project gets its OWN panel', panels.length === n0 + 1 && panelB !== panelA);
      check('multi: the second panel carries its own title', panelB.title === 'Properties - LEDb');
      // 'close' through the panel's own message channel disposes it and drops
      // the session — reopening then creates a FRESH panel
      for (const h of panelB.webview._handlers) await h({ command: 'close' });
      check('multi: close disposes the panel', panelB.disposed === true);
      await view.show(projB);
      const panelB2 = stubPanel;
      check('multi: reopening after close creates a fresh panel', panels.length === n0 + 2 && !panelB2.disposed);
      // store sync: the store no longer knows projB -> syncWithStore disposes
      // the orphan panel(s); the project that IS in the store survives
      for (const cb of store._changeCbs) cb();
      check('multi: store removal disposed the orphan panel', panelB2.disposed === true);
      check('multi: the surviving project panel is untouched', !panelA.disposed);
      // duplicate project names -> folder hint in the title (EVT multi-project)
      const projC = { ...store.active, root: PROJ + 'C' }; // same projectName as A
      store.all = [store.active, projC];
      const nBeforeC = panels.length;
      await view.show(projC);
      const panelC = stubPanel;
      const hintC = path.basename(PROJ + 'C'); // folder name differs from the project name -> hint = folder
      check(
        'multi: duplicate project names get a folder hint in the title',
        panels.length === nBeforeC + 1 && panelC.title.endsWith(`(${hintC})`),
        `panels=${panels.length} title=${JSON.stringify(panelC.title)}`
      );
      store.all = [];

      // ---- configuration-identity gate (review P2): after an EXTERNAL
      // configuration switch (MRS / MCP reordered .cproject), the still-open
      // panel renders the OLD configuration — Apply must refuse instead of
      // writing the drafts into the NEW active one ----
      {
        const cfgA = path.join(__dirname, '..', '.scratch', 'cfgid');
        fs.rmSync(cfgA, { recursive: true, force: true });
        fs.mkdirSync(cfgA, { recursive: true });
        for (const f of ['.project', '.template']) {
          const s = path.join(PROJ, f);
          if (fs.existsSync(s)) fs.copyFileSync(s, path.join(cfgA, f));
        }
        // duplicate the config block, then rename the ROW-1 copy via our own
        // core API (row-indexed — regex surgery would hit the wrong name=),
        // so the fixture has two distinct configurations (the PROJ tree
        // ships only one)
        const cpRaw = fs.readFileSync(path.join(PROJ, '.cproject'), 'utf-8');
        const mBlock = cpRaw.match(/<cconfiguration\b[\s\S]*?<\/cconfiguration>/);
        if (mBlock) {
          const block = mBlock[0];
          const second = block.replace(/(id="[^"]*?)(\d*)"/g, (all, head, num) => `${head}${num}9"`);
          const at = cpRaw.indexOf(block) + block.length;
          fs.writeFileSync(path.join(cfgA, '.cproject'), cpRaw.slice(0, at) + '\n\t' + second + cpRaw.slice(at), 'utf-8');
        }
        const cpCfg = Cproject.load(cfgA);
        const namesCfg = cpCfg.configurationNames;
        if (namesCfg.length > 1) {
          const { renameConfiguration, switchConfiguration: switchCfg } = require('../out/core/configSwitch.js');
          renameConfiguration(cfgA, namesCfg[0], 'dbg', 1);
          const namesNow = Cproject.load(cfgA).configurationNames;
          const projCfg = {
            root: cfgA,
            projectName: 'Cfg',
            projectDisplayName: 'Cfg',
            buildDir: path.join(cfgA, namesCfg[0]),
            hexPath: path.join(cfgA, namesCfg[0], 'x.hex'),
            kernel: undefined,
            template: readTemplate(cfgA),
            cproject: Cproject.load(cfgA),
            projectFile: readProjectFile(cfgA),
            toolchain: () => null,
            logicPathOf: () => undefined,
            reload() {
              this.cproject = Cproject.load(cfgA);
              this.template = readTemplate(cfgA);
            },
          };
          const viewCfg = new ConfigView(stubStore(projCfg), ctx);
          await viewCfg.show(projCfg);
          const panelCfg = stubPanel;
          // EXTERNAL switch: reorder .cproject so the OTHER configuration
          // becomes active (what an MCP mrvc_switch / MRS save would do)
          switchCfg(cfgA, namesNow[1]);
          projCfg.reload();
          const untouchedCfg = Object.fromEntries(viewCfg.initialFor(cfgA) ?? []);
          const bytesBefore = fs.readFileSync(path.join(cfgA, '.cproject'));
          for (const h of panelCfg.webview._handlers) await h({ command: 'save', values: untouchedCfg });
          await new Promise((r) => setTimeout(r, 300));
          check(
            'cfgid: Apply after an EXTERNAL config switch is refused (no silent rewrite)',
            fs.readFileSync(path.join(cfgA, '.cproject')).equals(bytesBefore) && !panelCfg.webview._posted.some((m) => m.command === 'saved'),
            JSON.stringify(panelCfg.webview._posted).slice(0, 120)
          );
          // the offered reload path re-baselines — a second Apply then writes
          for (const h of panelCfg.webview._handlers) await h({ command: 'save', values: untouchedCfg });
          await new Promise((r) => setTimeout(r, 300));
          // the stub dialog picks nothing (= cancel) — still untouched after
          // the second refusal
          check(
            'cfgid: repeated Apply stays refused until the page is reloaded',
            fs.readFileSync(path.join(cfgA, '.cproject')).equals(bytesBefore)
          );
          // re-base the session onto the externally switched configuration:
          // the modal returns the RELOAD choice once — the re-render records
          // the NEW active configuration's fingerprint, so the saveDl
          // sequence below passes the identity gate
          const savedWarn = vscodeStub.window.showWarningMessage;
          vscodeStub.window.showWarningMessage = async () => 'Reload the page (discard these edits)';
          for (const h of panelCfg.webview._handlers) await h({ command: 'save', values: untouchedCfg });
          await new Promise((r) => setTimeout(r, 300));
          vscodeStub.window.showWarningMessage = savedWarn;

          // round3 P2: saveDl commits only fields the user actually CHANGED —
          // an external .template edit (another window's Target Path save)
          // survives a saveDl whose form still carries the render-time value
          const tplFile = path.join(cfgA, '.template');
          const tplBeforeText = fs.readFileSync(tplFile, 'utf8');
          const renderedTarget = (tplBeforeText.match(/Target Path[ \t]*=[ \t]*(.+)/) || [])[1] || 'obj/x.hex';
          // NOTE: the external overwrite below touches ONLY Target Path — the
          // Erase All sequence later needs its render-time value intact so
          // the three posted states never collide with the baseline
          fs.writeFileSync(tplFile, tplBeforeText.replace(/Target Path[ \t]*=[ \t]*.+/, 'Target Path = obj\\EXT.elf'));
          const dlValues = {
            Address: '0x00000000',
            'Flash Type': 'Internal',
            CLKSpeed: '1',
            'Target Path': renderedTarget, // the RENDER-time value — externally overwritten meanwhile
            eraseAll: 'true', // flip to true this round
            program: 'true',
            verify: 'true',
            reset: 'true',
            sdiPrintf: 'false',
            disableCodeProtect: 'false',
            clearCodeFlash: 'false',
            disablePower: 'false',
          };
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: dlValues });
          await new Promise((r) => setTimeout(r, 300));
          const tplAfter = fs.readFileSync(tplFile, 'utf8');
          check('cfgid: saveDl commits the field the user changed (Erase All=true)', /Erase All[ \t]*=[ \t]*true/.test(tplAfter), tplAfter.slice(0, 200));

          // round4 P1: the saveDl baseline must REBASE after every commit —
          // a second saveDl in the SAME panel that UNCHECKS a field has to
          // write the new value, not skip it as "unchanged since first
          // render" while the disk keeps the checked value from Apply #1
          const mkDl = (eraseAll) => ({ ...dlValues, eraseAll });
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: mkDl('false') });
          await new Promise((r) => setTimeout(r, 300));
          const tplMid = fs.readFileSync(tplFile, 'utf8');
          check('cfgid: second saveDl UNCHECKS against the LAST commit (baseline rebased)', /Erase All[ \t]*=[ \t]*false/.test(tplMid), JSON.stringify(tplMid));
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: mkDl('true') });
          await new Promise((r) => setTimeout(r, 300));
          const tplEnd = fs.readFileSync(tplFile, 'utf8');
          check(
            'cfgid: third saveDl CHECKS again against the last commit (disk follows the checkbox, not the first render)',
            /Erase All[ \t]*=[ \t]*true/.test(tplEnd),
            JSON.stringify(tplEnd)
          );

          // round5 P1: an EXTERNAL same-field edit survives TWO unedited
          // Applies. The savedDl payload carries the merged disk values and
          // the front-end refreshes its controls to them — the stale
          // checkbox is corrected on the spot instead of being re-committed
          // by the next Apply.
          const tplFile5 = path.join(cfgA, '.template');
          fs.writeFileSync(tplFile5, 'Erase All=false\r\nTarget Path=obj\\EXT.elf\r\n'); // external editor turns it OFF
          const stalePosted = { ...mkDl('true') }; // the panel still shows true
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: stalePosted });
          await new Promise((r) => setTimeout(r, 300));
          // the panel has been REFRESHED to false by the savedDl payload —
          // simulate the corrected panel posting what it now SHOWS
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: { ...mkDl('false') } });
          await new Promise((r) => setTimeout(r, 300));
          const tpl5 = fs.readFileSync(tplFile5, 'utf8');
          check(
            'cfgid: TWO applies after an external OFF keep the disk OFF (controls refreshed by savedDl)',
            /Erase All[ \t]*=[ \t]*false/.test(tpl5),
            JSON.stringify(tpl5)
          );
          // and a genuine user check ON still lands (differs from baseline)
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: mkDl('true') });
          await new Promise((r) => setTimeout(r, 300));
          const tpl5b = fs.readFileSync(tplFile5, 'utf8');
          check('cfgid: the panel checking ON lands (user decision vs refreshed baseline)', /Erase All[ \t]*=[ \t]*true/.test(tpl5b), JSON.stringify(tpl5b));

          // round6 P1-C: an external edit that REMOVES the key entirely —
          // the display model renders it OFF, the next unedited Apply must
          // NOT re-add the key to disk (twice), and a real user OFF→ON still
          // writes it
          const tplFile6 = path.join(cfgA, '.template');
          fs.writeFileSync(tplFile6, 'Target Path=obj\\EXT.elf\r\nProgram=true\r\n'); // key REMOVED
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: mkDl('true') }); // panel posts its stale true
          await new Promise((r) => setTimeout(r, 300));
          // savedDl refreshed the panel to OFF — the corrected panel posts OFF
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: mkDl('false') });
          await new Promise((r) => setTimeout(r, 300));
          const tpl6 = fs.readFileSync(tplFile6, 'utf8');
          check(
            'cfgid: an externally REMOVED key is not re-added by no-op applies',
            !/Erase All[ \t]*=/.test(tpl6),
            JSON.stringify(tpl6)
          );
          // the refreshed panel shows OFF; a user checking ON writes the key
          for (const h of panelCfg.webview._handlers) await h({ command: 'saveDl', values: mkDl('true') });
          await new Promise((r) => setTimeout(r, 300));
          const tpl6b = fs.readFileSync(tplFile6, 'utf8');
          check('cfgid: checking ON after a removed key writes it back', /Erase All[ \t]*=[ \t]*true/.test(tpl6b), JSON.stringify(tpl6b));

          viewCfg.dispose();
        } else {
          console.log('SKIP  cfgid (fixture project has a single configuration)');
        }
        fs.rmSync(cfgA, { recursive: true, force: true });
      }

      // ---- (review round7 P2-D) Target Path: the editable field shows the
      // STORED .template value; the resolved target moves to a read-only
      // hint. An unedited Apply no longer rewrites a stale cross-project
      // Target Path into the project's own artifact ----
      {
        const dA = path.join(__dirname, '..', '.scratch', 'dl-target');
        fs.rmSync(dA, { recursive: true, force: true });
        fs.mkdirSync(dA, { recursive: true });
        for (const f of ['.project', '.cproject', '.template']) {
          const s = path.join(PROJ, f);
          if (fs.existsSync(s)) fs.copyFileSync(s, path.join(dA, f));
        }
        // the MACRAW shape: a cross-project Target Path that does not exist,
        // while the project's own artifact does
        fs.mkdirSync(path.join(dA, 'obj'), { recursive: true });
        fs.writeFileSync(path.join(dA, 'obj', 'self.hex'), 'firmware\n');
        let tplText = fs.readFileSync(path.join(dA, '.template'), 'utf8');
        tplText = /Target Path[ \t]*=/.test(tplText)
          ? tplText.replace(/Target Path[ \t]*=.+/, 'Target Path = ../master/latest.hex')
          : 'Target Path = ../master/latest.hex\r\n' + tplText;
        fs.writeFileSync(path.join(dA, '.template'), tplText);
        const projD = {
          root: dA,
          projectName: 'D',
          projectDisplayName: 'D',
          buildDir: path.join(dA, 'obj'),
          hexPath: path.join(dA, 'obj', 'self.hex'),
          kernel: undefined,
          template: readTemplate(dA),
          cproject: Cproject.load(dA),
          projectFile: readProjectFile(dA),
          toolchain: () => null,
          logicPathOf: () => undefined,
          reload() {
            this.cproject = Cproject.load(dA);
            this.template = readTemplate(dA);
          },
        };
        const viewD = new ConfigView(stubStore(projD), ctx);
        await viewD.show(projD);
        const htmlD = stubPanel.webview.html;
        const mInput = htmlD.match(/id="dl-target"[^>]*value="([^"]*)"/);
        const mEff = htmlD.match(/id="dl-effective">([^<]*)</);
        check('dl: the Target File input shows the STORED .template value', !!mInput && mInput[1] === '../master/latest.hex', JSON.stringify(mInput && mInput[1]));
        check('dl: the effective target is a separate read-only hint', !!mEff && /self\.hex$/.test(mEff[1]), JSON.stringify(mEff && mEff[1]));
        check('dl: the hint carries no data-dlkey (never collected)', !!mEff && !/<span id="dl-effective"[^>]*data-dlkey/.test(htmlD), JSON.stringify(mEff && mEff[1]));

        // unedited Apply: the stale cross-project Target Path survives untouched
        const dlD = {
          Address: '0x08000000',
          'Flash Type': 'Internal',
          CLKSpeed: '1',
          'Target Path': '../master/latest.hex', // exactly what the input shows
          eraseAll: 'false',
          program: 'true',
          verify: 'true',
          reset: 'false',
          sdiPrintf: 'false',
          disableCodeProtect: 'false',
          clearCodeFlash: 'false',
          disablePower: 'false',
        };
        for (const h of stubPanel.webview._handlers) await h({ command: 'saveDl', values: dlD });
        await new Promise((r) => setTimeout(r, 300));
        const tplAfterD = fs.readFileSync(path.join(dA, '.template'), 'utf8');
        check('dl: an UNEDITED Apply keeps the stale cross-project Target Path', /Target Path[ \t]*=[ \t]*\.\.\/master\/latest\.hex/.test(tplAfterD), JSON.stringify(tplAfterD.slice(0, 200)));
        const savedDlMsgs = stubPanel.webview._posted.filter((m) => m.command === 'savedDl');
        check('dl: savedDl carries the effective target for the hint', savedDlMsgs.length >= 1 && typeof savedDlMsgs[0].effectiveTarget === 'string' && /self\.hex$/.test(savedDlMsgs[0].effectiveTarget), JSON.stringify(savedDlMsgs[0]));
        // an explicit edit still writes (the only way the target changes here)
        for (const h of stubPanel.webview._handlers) await h({ command: 'saveDl', values: { ...dlD, 'Target Path': 'obj/self.hex' } });
        await new Promise((r) => setTimeout(r, 300));
        const tplEdit = fs.readFileSync(path.join(dA, '.template'), 'utf8');
        check('dl: an explicit edit writes the new target', /Target Path[ \t]*=[ \t]*obj(\/|\\)self\.hex/.test(tplEdit), JSON.stringify(tplEdit.slice(0, 200)));
        viewD.dispose();

        // ABSENT keys: a session that RENDERED without Target Path / Flash Type /
        // DebugInterfaceMode / CLKSpeed must not add any of them on an unedited Apply
        fs.writeFileSync(path.join(dA, '.template'), 'Address=0x08000000\r\n');
        const projD2 = { ...projD, template: readTemplate(dA) };
        projD2.reload = function () {
          this.template = readTemplate(dA);
        };
        const viewD2 = new ConfigView(stubStore(projD2), ctx);
        await viewD2.show(projD2);
        const htmlD2 = stubPanel.webview.html;
        const mInput2 = htmlD2.match(/id="dl-target"[^>]*value="([^"]*)"/);
        const mEff2 = htmlD2.match(/id="dl-effective">([^<]*)</);
        check('dl: an absent key renders an empty input (the hint still resolves)', !!mInput2 && mInput2[1] === '' && !!mEff2 && /self\.hex$/.test(mEff2[1]), JSON.stringify([mInput2 && mInput2[1], mEff2 && mEff2[1]]));
        const dlMinimalPosted = { ...dlD, 'Target Path': '', DebugInterfaceMode: '0' };
        for (const h of stubPanel.webview._handlers) await h({ command: 'saveDl', values: dlMinimalPosted });
        await new Promise((r) => setTimeout(r, 300));
        const tplAbsent = fs.readFileSync(path.join(dA, '.template'), 'utf8');
        check(
          'dl: an unedited Apply on absent keys does NOT add Target Path / Flash Type / DebugInterfaceMode / CLKSpeed',
          !/Target Path[ \t]*=|Flash Type[ \t]*=|DebugInterfaceMode[ \t]*=|CLKSpeed[ \t]*=/.test(tplAbsent),
          JSON.stringify(tplAbsent)
        );
        // an explicit user change on one absent key writes ONLY that key
        for (const h of stubPanel.webview._handlers) await h({ command: 'saveDl', values: { ...dlMinimalPosted, CLKSpeed: '2' } });
        await new Promise((r) => setTimeout(r, 300));
        const tplClk = fs.readFileSync(path.join(dA, '.template'), 'utf8');
        check(
          'dl: explicitly editing CLKSpeed writes CLKSpeed=2 without inventing other absent keys',
          /CLKSpeed[ \t]*=[ \t]*2/.test(tplClk) && !/Target Path[ \t]*=|Flash Type[ \t]*=|DebugInterfaceMode[ \t]*=/.test(tplClk),
          JSON.stringify(tplClk)
        );
        viewD2.dispose();
        fs.rmSync(dA, { recursive: true, force: true });
      }

      // ---- cross-panel Apply diff isolation (per-session baselines) ----
      {
        const isoA = path.join(__dirname, '..', '.scratch', 'apply-iso-a');
        const isoB = path.join(__dirname, '..', '.scratch', 'apply-iso-b');
        fs.rmSync(isoA, { recursive: true, force: true });
        fs.rmSync(isoB, { recursive: true, force: true });
        fs.cpSync(PROJ, isoA, { recursive: true });
        fs.cpSync(PROJ, isoB, { recursive: true });
        // deterministic fixtures: A=most, B=none — the baselines MUST differ
        const OPT_BASE = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.'; // enum ids are stored as full ids (align-test parity)
        const cpA = Cproject.load(isoA);
        cpA.setOptionValue('optimization.level', 'most');
        cpA.save();
        const cpB = Cproject.load(isoB);
        cpB.setOptionValue('optimization.level', 'none');
        cpB.save();
        const bytesB = fs.readFileSync(path.join(isoB, '.cproject'));
        const mkIso = (root, name) => ({
          root,
          projectName: name,
          projectDisplayName: name,
          buildDir: path.join(root, 'obj'),
          hexPath: path.join(root, 'obj', 'x.hex'),
          kernel: undefined,
          template: readTemplate(root),
          cproject: Cproject.load(root),
          projectFile: readProjectFile(root),
          toolchain: () => null,
          logicPathOf: () => undefined,
          reload() {},
        });
        const viewIso = new ConfigView(stubStore(mkIso(isoA, 'IsoA')), ctx);
        await viewIso.show(mkIso(isoA, 'IsoA'));
        const panelIsoA = stubPanel;
        await viewIso.show(mkIso(isoB, 'IsoB')); // second panel; A's baseline must survive this render
        const untouchedA = Object.fromEntries(viewIso.initialFor(isoA) ?? []);
        check('iso: baseline captured for panel A', Object.keys(untouchedA).length > 100);
        // the user edits ONLY the optimization level — to exactly the value
        // B's baseline holds ('none'). A SHARED baseline would classify the
        // edit as unchanged and silently swallow it; a per-session baseline
        // (A rendered 'most') must write it.
        const edited = { ...untouchedA, optlevel: 'none' };
        for (const h of panelIsoA.webview._handlers) await h({ command: 'save', values: edited });
        await new Promise((r) => setTimeout(r, 300));
        check(
          'iso: an edit matching the OTHER panel baseline still lands (per-session diff baseline)',
          Cproject.load(isoA).optionValue('optimization.level') === OPT_BASE + 'optimization.level.none',
          String(Cproject.load(isoA).optionValue('optimization.level'))
        );
        check('iso: project B was never written', fs.readFileSync(path.join(isoB, '.cproject')).equals(bytesB));
        viewIso.dispose();
        fs.rmSync(isoA, { recursive: true, force: true });
        fs.rmSync(isoB, { recursive: true, force: true });
      }

      // ---- WCH-Link ops are serialised across panels ----
      {
        const projectsMod = require('../out/vscode/projects.js');
        const wlinkMod = require('../out/core/wlink.js');
        const savedInstall = projectsMod.getInstall;
        const savedRun = wlinkMod.runWlinkOp;
        projectsMod.getInstall = () => ({ resourcesDir: 'X:/nonexistent-resources' });
        let started = 0;
        wlinkMod.runWlinkOp = () => {
          started++;
          return new Promise(() => {}); // never resolves — holds the busy lock
        };
        for (const h of panelA.webview._handlers) await h({ command: 'dlOp', op: 'queryMcuId', chipId: 6 });
        check('iso-dl: the first panel operation started (busy lock held)', started === 1);
        for (const h of panelC.webview._handlers) await h({ command: 'dlOp', op: 'queryMcuId', chipId: 6 });
        check(
          'iso-dl: the overlapping operation of a second panel is refused with the busy hint',
          started === 1 && panelC.webview._posted.some((m) => m.command === 'dlLog' && m.text.includes('Another WCH-Link operation')),
          JSON.stringify(panelC.webview._posted).slice(0, 140)
        );
        projectsMod.getInstall = savedInstall;
        wlinkMod.runWlinkOp = savedRun;
      }

      // view-level dispose closes the still-open session panels and detaches
      // the store listener — assert the PRE-dispose liveness explicitly (no
      // hard-coded panel indices: they would depend on whether the external
      // C++ fixture tree exists on this machine)
      check('multi: pre-dispose state (A and C still open)', !panelA.disposed && !panelC.disposed);
      view.dispose();
      check('multi: view.dispose closes its open panels', panelA.disposed && panelC.disposed);
      check('multi: the store listener is unregistered on dispose', store._changeCbs.length === 0, String(store._changeCbs.length));
      const disposedNow = panels.filter((p) => p.disposed).length;
      for (const cb of store._changeCbs) cb();
      check('multi: disposed view ignores store events', panels.filter((p) => p.disposed).length === disposedNow);
    }

    console.log(failures ? `\n${failures} FAILURES` : '\nwebview render verification passed');
    process.exit(failures ? 1 : 0);
  })();
})();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
