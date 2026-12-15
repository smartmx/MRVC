/*
 * Install gate: the extension starts only when at least one install setting
 * (MRS2 IDE / MRS3 IDE / standalone toolchain) passes validation. Otherwise it
 * does not start, reports each checked field with the reason, and starts as
 * soon as the settings are fixed — no window reload. Stubs vscode (mutable
 * settings store, captured messages) and drives installGate() directly.
 *
 * Sections 1-5 run with the host platform forced to 'linux' so the machine's
 * real conventional locations (C:\MounRiver\...) can never leak into a
 * zero-config test; the adoption section runs on the real host, where the
 * conventional scan may find the machine's own install (SKIP elsewhere).
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');

const { setHostPlatformForTests } = require('../out/core/toolchain.js');
const REAL_HOST = process.platform;

const ROOT = path.join(__dirname, '..', '.scratch', 'installgate');
fs.rmSync(ROOT, { recursive: true, force: true });

/** every path this helper writes must stay inside ROOT */
function inside(root, target) {
  const resolved = path.resolve(root, target);
  if (resolved !== path.resolve(root) && !resolved.startsWith(path.resolve(root) + path.sep)) {
    throw new Error('refusing to write outside the scratch root: ' + target);
  }
  return resolved;
}

/** minimal fake IDE install for a host platform (linux/win32 shapes) */
function fakeInstall(name, gen, hostPlatform = 'linux') {
  const rootName = hostPlatform === 'darwin' ? name + '.app' : name;
  const root = inside(ROOT, rootName);
  const appDirName = path.join('resources', 'app');
  const appDir = inside(ROOT, path.join(rootName, appDirName));
  const layer = { win32: 'win32', linux: 'linux', darwin: 'darwin' }[hostPlatform] || 'linux';
  const res = inside(ROOT, path.join(rootName, appDirName, 'resources', layer));
  fs.mkdirSync(inside(ROOT, path.join(rootName, appDirName, 'resources', layer, 'components', 'WCH')), { recursive: true });
  fs.writeFileSync(inside(ROOT, path.join(rootName, appDirName, 'resources', layer, 'components', 'WCH', 'manifest.json')), '{}');
  fs.writeFileSync(
    inside(ROOT, path.join(rootName, appDirName, 'product.json')),
    JSON.stringify({ nameShort: 'MounRiver Studio ' + gen, mrsVersion: gen + '.0.0' })
  );
  if (hostPlatform === 'win32') {
    fs.writeFileSync(inside(ROOT, path.join(rootName, 'MounRiver Studio ' + gen + '.exe')), '');
  } else {
    fs.writeFileSync(inside(ROOT, path.join(rootName, 'mounriver-studio ' + gen)), '');
  }
  return root;
}

/** minimal standalone toolchain root (arch-agnostic: no gcc bytes) */
function fakeStandalone(name) {
  const root = inside(ROOT, name);
  const bin = inside(ROOT, path.join(name, 'Toolchain', 'RISC-V Embedded GCC', 'bin'));
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    inside(ROOT, path.join(name, 'Toolchain', 'sub_manifest.json')),
    JSON.stringify({
      details: [
        {
          name: 'GCC8',
          type: 'RISC-V',
          path: './RISC-V Embedded GCC',
          compiler_c_executable: { folder: './bin', name: 'riscv-none-embed-gcc' },
        },
      ],
    })
  );
  fs.writeFileSync(inside(ROOT, path.join(name, 'Toolchain', 'RISC-V Embedded GCC', 'bin', 'riscv-none-embed-gcc')), '');
  fs.mkdirSync(inside(ROOT, path.join(name, 'OpenOCD', 'OpenOCD', 'bin')), { recursive: true });
  fs.writeFileSync(inside(ROOT, path.join(name, 'OpenOCD', 'OpenOCD', 'bin', 'openocd')), '');
  return root;
}

const INST2 = fakeInstall('fake-mrs2', '2', 'linux');
const INST3 = fakeInstall('fake-mrs3', '3', 'linux');
const TCFIX = fakeStandalone('fake-tc');
const BAD = inside(ROOT, 'nope');
const BAD2 = inside(ROOT, 'nope2');
const BAD3 = inside(ROOT, 'nope3');
/** the stub's schema default for mrs3InstallPath (a path that does not exist) */
const DEFAULT3 = inside(ROOT, 'default-mrs3');

// ---- stub state the test drives ----
const settings = {};
const messages = [];
const configListeners = [];
/** every watcher the stub created, for driving ProjectStore's bump handlers */
const fakeWatchers = [];
const vscodeStub = {
  window: {
    showErrorMessage: (text, ...buttons) => {
      const m = { kind: 'error', text, buttons, reply: () => {} };
      messages.push(m);
      return new Promise((res) => {
        m.reply = res;
      });
    },
    showWarningMessage: (text, ...buttons) => {
      messages.push({ kind: 'warn', text, buttons, reply: () => {} });
      return Promise.resolve(undefined);
    },
    showInformationMessage: (text, ...buttons) => {
      messages.push({ kind: 'info', text, buttons, reply: () => {} });
      return Promise.resolve(undefined);
    },
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({
      get: (k, d) => (k in settings ? settings[k] : d),
      inspect: (k) => ({
        key: 'mrvc.' + k,
        // the schema default is now EMPTY — the fromDefault machinery is
        // exercised by injecting a non-existent default for mrs3InstallPath
        defaultValue: k === 'mrs3InstallPath' ? DEFAULT3 : undefined,
        globalValue: settings[k],
        workspaceValue: undefined,
        workspaceFolderValue: undefined,
      }),
      update: async (k, v) => {
        settings[k] = v;
      },
    }),
    onDidChangeConfiguration: (fn) => {
      configListeners.push(fn);
      return {
        dispose() {
          // real VSCode stops calling a disposed listener — the stub must too,
          // or a stale listener fires alongside the current one
          const i = configListeners.indexOf(fn);
          if (i >= 0) configListeners.splice(i, 1);
        },
      };
    },
    /** fake watchers so a real ProjectStore can be constructed and driven:
     *  every created watcher is recorded with its handlers for the tests */
    createFileSystemWatcher: (pattern) => {
      // `base` records the RelativePattern's folder (workspace folder or
      // linked dir) so a test can pick one specific watcher
      const base = pattern && typeof pattern === 'object' && pattern.base !== undefined ? pattern.base : '';
      const w = {
        pattern: String(pattern.pattern ?? pattern),
        base: base && typeof base === 'object' ? String(base.uri ? base.uri.fsPath : base) : String(base),
        handlers: { change: [], create: [], delete: [] },
        onDidChange: (fn) => {
          w.handlers.change.push(fn);
          return { dispose() {} };
        },
        onDidCreate: (fn) => {
          w.handlers.create.push(fn);
          return { dispose() {} };
        },
        onDidDelete: (fn) => {
          w.handlers.delete.push(fn);
          return { dispose() {} };
        },
        dispose() {},
      };
      fakeWatchers.push(w);
      return w;
    },
  },
  commands: { executeCommand: () => Promise.resolve() },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  /** ProjectStore constructs EventEmitters — a minimal real one so the
   *  onDidChange subscription/fire cycle works in the stub */
  EventEmitter: class {
    constructor() {
      this.handlers = [];
    }
    get event() {
      return (fn) => {
        this.handlers.push(fn);
        return { dispose: () => this.handlers.splice(this.handlers.indexOf(fn), 1) };
      };
    }
    fire(x) {
      for (const fn of [...this.handlers]) fn(x);
    }
    dispose() {
      this.handlers = [];
    }
  },
  /** tree/monitor wiring constructs RelativePattern for every watcher */
  RelativePattern: class {
    constructor(base, pattern) {
      this.base = base;
      this.pattern = pattern;
    }
  },
};
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode-stub';
  return orig.call(this, request, ...args);
};
require.cache['vscode-stub'] = { id: 'vscode-stub', filename: 'vscode-stub', loaded: true, exports: vscodeStub };

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failures++;
};

const { installGate, getInstall } = require('../out/vscode/projects.js');
const context = { subscriptions: [] };
let started = 0;
const onReady = () => {
  started++;
};
const fireConfig = (key) => configListeners.forEach((fn) => fn({ affectsConfiguration: (k) => k === 'mrvc.' + key }));
const flush = () => new Promise((res) => setImmediate(res));
const last = () => messages[messages.length - 1];

(async () => {
  // hermetic: no conventional location exists under a linux host on this box
  setHostPlatformForTests('linux');

  // 1. every field empty -> refuse to start, ask for a path
  check('gate: no path at all -> no start', installGate(context, onReady) === false && started === 0);
  check('gate: ... an error prompt is shown', messages.length === 1 && messages[0].kind === 'error');
  check(
    'gate: ... the prompt says the extension did not start and why',
    /did not start/.test(messages[0].text) && /no MounRiver installation path is configured/.test(messages[0].text)
  );
  check(
    'gate: ... and names all three settings (incl. the standalone toolchain)',
    /mrvc\.mrs2InstallPath/.test(messages[0].text) && /mrvc\.mrs3InstallPath/.test(messages[0].text) && /mrvc\.toolchainOnlyPath/.test(messages[0].text)
  );
  check('gate: ... offers to open the settings', messages[0].buttons[0] === 'Open settings');

  // 2. two paths that do not exist -> refuse, name both with the reason
  settings.mrs2InstallPath = BAD;
  settings.mrs3InstallPath = BAD3;
  check('gate: invalid paths -> no start', installGate(context, onReady) === false && started === 0);
  const invalid = last();
  check('gate: ... each field is named with its value', invalid.kind === 'error' && invalid.text.includes('mrvc.mrs2InstallPath = ' + BAD));
  check('gate: ... and with the reason', invalid.text.includes('the folder does not exist'));
  check('gate: ... a config listener is armed for the fix', configListeners.length === 1);

  // 3. fixing ONE field starts the extension, no reload needed
  settings.mrs3InstallPath = INST3;
  fireConfig('mrs3InstallPath');
  check('gate: fixing one path starts the extension (no reload)', started === 1);
  check('gate: ... and reports the start', messages.some((m) => m.kind === 'info' && /MRVC started/.test(m.text)));
  check('gate: ... afterwards the gate passes', installGate(context, onReady) === true && started === 1);

  // 3b. the standalone toolchain root alone also opens the gate
  settings.mrs2InstallPath = '';
  settings.mrs3InstallPath = '';
  settings.toolchainOnlyPath = TCFIX;
  check('gate: a standalone toolchain root alone starts the extension', installGate(context, onReady) === true && started === 1);
  settings.toolchainOnlyPath = BAD3;
  check('gate: ... an invalid one does not', installGate(context, onReady) === false && started === 1);
  settings.toolchainOnlyPath = TCFIX;
  fireConfig('toolchainOnlyPath');
  check('gate: ... fixing mrvc.toolchainOnlyPath starts it live', started === 2);

  // 4. a wrong-generation value in the OTHER field does not block the start:
  //    the valid field is used and the failure is reported as a warning
  settings.toolchainOnlyPath = '';
  settings.mrs2InstallPath = INST2;
  settings.mrs3InstallPath = INST2;
  check('gate: a valid field starts the extension despite the other one failing', installGate(context, onReady) === true && started === 2);
  {
    const before = messages.length;
    void getInstall();
    const warn = messages.slice(before).find((m) => m.kind === 'warn');
    check(
      'note: the failing field is reported with its reason',
      !!warn && warn.text.includes('mrvc.mrs3InstallPath') && warn.text.includes(INST2) && /it is a MounRiver Studio 2 installation/.test(warn.text)
    );
  }

  // 5. the two values swapped -> both wrong-generation, and the prompt offers
  //    to exchange them; that fix starts the extension
  settings.mrs2InstallPath = INST3;
  settings.mrs3InstallPath = INST2;
  check('gate: swapped values -> no start', installGate(context, onReady) === false && started === 2);
  const swapped = last();
  const swapBtn = swapped.buttons.find((b) => b === 'Swap them');
  check('gate: ... the prompt offers the swap', !!swapBtn);
  check(
    'gate: ... and says what is swapped where (per-field detected generation)',
    /look swapped/.test(swapped.text) && /"mrvc\.mrs2InstallPath" points at MounRiver Studio 3/.test(swapped.text)
  );
  if (swapBtn) {
    swapped.reply(swapBtn);
    await flush();
    check('gate: ... swapping writes both fields exchanged', settings.mrs2InstallPath === INST2 && settings.mrs3InstallPath === INST3);
    fireConfig('mrs2InstallPath');
    check('gate: ... and that starts the extension', started === 3);
  }

  // 6. back to the real host: schema-default silence + adopting a detected
  //    conventional install (only when this machine has one)
  setHostPlatformForTests(REAL_HOST);
  const WIN2 = fakeInstall('fake-win2', '2', 'win32');
  settings.mrs2InstallPath = WIN2;
  settings.mrs3InstallPath = DEFAULT3; // the schema default, and it does not exist
  {
    const before = messages.length;
    void getInstall();
    check(
      'note: a failing field that still holds the SCHEMA default stays silent',
      !messages.slice(before).some((m) => m.kind === 'warn')
    );
  }
  settings.mrs2InstallPath = BAD2;
  settings.mrs3InstallPath = BAD2;
  check('gate: two unusable paths -> no start', installGate(context, onReady) === false && started === 3);
  const promo = last();
  const useBtn = (promo.buttons || []).find((b) => /^Use detected /.test(b));
  if (useBtn) {
    promo.reply(useBtn);
    await flush();
    // the adoption writes whichever GENERATION the machine actually has — an
    // MRS3-only host writes mrs3InstallPath, not mrs2InstallPath (the old
    // mrs2-only assertion false-failed on such machines)
    const adoptedM2 = settings.mrs2InstallPath !== BAD2 && fs.existsSync(settings.mrs2InstallPath);
    const adoptedM3 = settings.mrs3InstallPath !== BAD2 && fs.existsSync(settings.mrs3InstallPath);
    check('gate: adopting the detected install writes a real path', adoptedM2 || adoptedM3, `m2=${settings.mrs2InstallPath} m3=${settings.mrs3InstallPath}`);
    fireConfig(adoptedM2 ? 'mrs2InstallPath' : 'mrs3InstallPath');
    check('gate: ... and that starts the extension', started === 4);
  } else {
    console.log('SKIP  gate: no conventional installation on this machine to adopt');
  }

  // 7. POSIX per-toolchain arch gate on MrsProject.toolchain (round20 §5.4):
  // the UI glue warns on EVERY mismatched call and returns null; the native
  // toolchain passes through untouched
  setHostPlatformForTests('linux');
  {
    const HOSTA = process.arch === 'arm64' ? 'arm64' : 'x64';
    const OTHERA = HOSTA === 'arm64' ? 'x64' : 'arm64';
    const elfBytes = (arch) => {
      const b = Buffer.alloc(24);
      b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46; // \x7fELF
      b.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 18); // e_machine
      return b;
    };
    // minimal project fixture (same shape rename-test uses)
    const projRoot = inside(ROOT, 'arch-proj');
    fs.mkdirSync(path.join(projRoot, 'src'), { recursive: true });
    fs.writeFileSync(
      inside(ROOT, 'arch-proj/.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>ArchProj</name></projectDescription>'
    );
    fs.writeFileSync(
      inside(ROOT, 'arch-proj/.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="c" name="obj" artifactName="${ProjName}">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
    );
    // fake install: two toolchains with distinct binary arches (mac V2.4 shape)
    const mkTc = (name, dirName, gccName, arch) => {
      const bin = inside(ROOT, 'tc-' + dirName + '/bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(inside(ROOT, 'tc-' + dirName + '/bin/' + gccName), elfBytes(arch));
      return {
        name,
        dir: inside(ROOT, 'tc-' + dirName),
        compilerC: inside(ROOT, 'tc-' + dirName + '/bin/' + gccName),
        compilerCpp: '', linkerC: '', linkerCpp: '', debugger: '', objcopy: '', objdump: '', size: '', prefix: '',
      };
    };
    const archInst = {
      root: ROOT, resourcesDir: '', kind: 'ide', components: '', makeBin: '',
      openocdExe: '', openocdCfg: '', linkUtilityExe: '',
      toolchains: [
        mkTc('GCC12', 'gcc12', 'riscv-wch-elf-gcc', OTHERA),
        mkTc('GCC8', 'gcc8', 'riscv-none-embed-gcc', HOSTA),
      ],
      flavor: 'mrs3', label: 'MounRiver Studio 3',
    };
    const { MrsProject } = require('../out/vscode/projects.js');
    const proj = new MrsProject(projRoot);
    const archWarns = () => messages.filter((m) => m.kind === 'warn' && m.text.includes(HOSTA)).length;
    const r1 = proj.toolchain(archInst, 'GCC12');
    check('arch gate: mismatched selection -> null + warned', r1 === null && archWarns() === 1);
    const r2 = proj.toolchain(archInst, 'GCC12');
    check('arch gate: EVERY mismatched call warns again (no silent retries)', r2 === null && archWarns() === 2);
    const r3 = proj.toolchain(archInst, 'GCC8');
    check('arch gate: the native toolchain passes through untouched', !!r3 && r3.name === 'GCC8');
  }

  // 8. build-time tree-refresh suspension (round: linked-folder decorations
  //    blinking white↔blue during a build) — a real ProjectStore is driven
  //    through its fake obj-watcher: unsuspended bumps fire (debounced),
  //    suspended bumps are swallowed, resume fires one catch-up refresh
  {
    // legality gate (0.2.8 contract: 工程名.wvproj + companions .project
    // AND .cproject) — probe debris carrying an incomplete triple must NOT
    // crash the loader with an ENOENT (the reported failure: reading
    // .cproject threw), it is refused with a clear warning instead; and a
    // VANISHED root must not throw either (round6 §2 — the readdirSync in
    // the missing-files probe used to abort the whole workspace scan)
    const badRoot = inside(ROOT, 'debris-proj');
    fs.mkdirSync(badRoot, { recursive: true });
    fs.writeFileSync(
      inside(ROOT, 'debris-proj/.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>Debris</name></projectDescription>'
    );
    const storeCtx0 = {
      subscriptions: [],
      workspaceState: { get: () => undefined, update: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
    };
    const store0 = new (require('../out/vscode/projects.js').ProjectStore)(storeCtx0);
    const before = messages.length;
    const rejected = store0.add(badRoot);
    const last = messages[messages.length - 1];
    check(
      'legality: an incomplete triple is refused with a warning, not an ENOENT',
      rejected === null && messages.length === before + 1 && typeof last?.text === 'string' && last.text.includes('.cproject'),
      rejected ? ' — add() accepted the debris root' : ''
    );
    // round6 §2: a root that VANISHED after discovery must resolve to null
    // without throwing (the readdirSync in the missing-files probe)
    let vanishedOk = true;
    let vanishedResult;
    try {
      vanishedResult = store0.add(inside(ROOT, 'gone-proj'));
    } catch (e) {
      vanishedOk = false;
      vanishedResult = `threw: ${e.message}`;
    }
    check(
      'legality: a vanished/unreadable root resolves to null without throwing',
      vanishedOk && vanishedResult === null
    );
    store0.dispose();
  }
  {
    const projRoot = inside(ROOT, 'watch-proj');
    fs.mkdirSync(path.join(projRoot, 'src'), { recursive: true });
    fs.writeFileSync(
      inside(ROOT, 'watch-proj/WatchProj.wvproj'),
      'WatchProj'
    );
    fs.writeFileSync(
      inside(ROOT, 'watch-proj/.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>WatchProj</name></projectDescription>'
    );
    fs.writeFileSync(
      inside(ROOT, 'watch-proj/.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="c" name="obj" artifactName="${ProjName}">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
    );
    const { ProjectStore } = require('../out/vscode/projects.js');
    const storeCtx = {
      subscriptions: [],
      workspaceState: { get: () => undefined, update: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
    };
    const store = new ProjectStore(storeCtx);
    const proj = store.add(projRoot);
    check(
      'watch: the project is added with its watchers',
      !!proj && fakeWatchers.some((w) => /obj/.test(w.pattern)),
      proj ? '' : ' — last message: ' + (messages[messages.length - 1]?.text ?? '(none)')
    );
    // scoped refresh contract (round19): watcher bumps NEVER fire the full
    // store — they record the changed DIRECTORY and the tree re-reads only
    // that node. Suspend folds dirs into the pending set; resume flushes
    // them merged through the same debounced event.
    const dirEvents = [];
    store.onTreeDirsChanged((dirs) => dirEvents.push(dirs));
    let fullFires = 0;
    store.onDidChange(() => fullFires++);
    const outW = fakeWatchers.find((w) => w.pattern.includes('obj'));
    const srcW = fakeWatchers.find((w) => w.pattern.includes('cxx')); // round53: the glob is now derived from scan.CPP_SOURCE_EXTS
    const bumpObj = (name) => outW.handlers.change.forEach((fn) => fn({ fsPath: path.join(projRoot, 'obj', name) }));
    const createSrc = (name) => srcW.handlers.create.forEach((fn) => fn({ fsPath: path.join(projRoot, 'src', name) }));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const objDir = path.join(projRoot, 'obj');
    const srcDir = path.join(projRoot, 'src');
    // unsuspended: an obj write notes its dir -> 400ms debounce -> exactly
    // one scoped event, and the full-store channel stays silent
    bumpObj('a.o');
    await wait(520);
    check(
      'watch: an unsuspended bump emits one scoped dir event (debounced)',
      JSON.stringify(dirEvents) === JSON.stringify([[objDir]]) && fullFires === 0,
      JSON.stringify(dirEvents)
    );
    // round22 §5.5 negative probe: a bump whose debounce is ALREADY queued,
    // followed immediately by suspend — the queued flush must be cancelled
    bumpObj('pending.o');
    store.suspendTreeRefresh();
    await wait(520);
    check('watch: a pre-suspension pending debounce stays suppressed', dirEvents.length === 1);
    // suspended: a whole build's worth of obj writes emits NOTHING
    for (let i = 0; i < 5; i++) {
      bumpObj('b' + i + '.o');
      await wait(60);
    }
    createSrc('new.c'); // a source dir change folds into the same pending set
    check('watch: suspended bumps emit nothing during the build', dirEvents.length === 1);
    // resume: the flush is debounced, not immediate
    store.resumeTreeRefresh();
    await wait(120);
    check('watch: resume does not flush immediately (debounced)', dirEvents.length === 1);
    // round23 §5.1: dirs folded while suspended must SURVIVE a re-suspend
    // (Build All: member N's flush window overlaps member N+1's task start)
    store.suspendTreeRefresh();
    await wait(600);
    check('watch: pending dirs folded across the re-suspend are not lost', dirEvents.length === 1);
    store.resumeTreeRefresh();
    await wait(600);
    check(
      'watch: resume flushes the merged dir set once (no full-tree fire)',
      dirEvents.length === 2 &&
        JSON.stringify(dirEvents[1].slice().sort()) === JSON.stringify([objDir, srcDir].sort()) &&
        fullFires === 0,
      JSON.stringify(dirEvents)
    );
    // round5 P3: an externally written INVALID .cproject (unsafe config
    // name) must surface a VISIBLE warning — the user would otherwise keep
    // building from the stale model. The reload itself stays silent and the
    // old model is kept; the warning is deduped per defect and reset when
    // the file is fixed.
    {
      const goodProjXml = fs.readFileSync(inside(ROOT, 'watch-proj/.cproject'), 'utf-8');
      const badProjXml = goodProjXml.replace('name="obj"', 'name=".."');
      const projWatcherC = fakeWatchers.find((w) => w.pattern.includes('.cproject'));
      const fireChange = () => projWatcherC.handlers.change.forEach((fn) => fn({ fsPath: path.join(projRoot, '.cproject') }));
      const warns = () => messages.filter((m) => m.kind === 'warn' && m.text.includes('unsafe configuration name')).length;
      fs.writeFileSync(inside(ROOT, 'watch-proj/.cproject'), badProjXml);
      fireChange();
      check('watch: an unsafe config name shows a visible warning', warns() === 1, 'warns=' + warns());
      check('watch: the stale model is kept (no crash, no zombie)', !!store.get(projRoot) && store.get(projRoot).cproject.configName === 'obj');
      fireChange();
      check('watch: the same defect does not spam', warns() === 1);
      fs.writeFileSync(inside(ROOT, 'watch-proj/.cproject'), goodProjXml);
      fireChange();
      check('watch: a fixed file reloads cleanly', !!store.get(projRoot) && store.get(projRoot).cproject.configName === 'obj');
      fs.writeFileSync(inside(ROOT, 'watch-proj/.cproject'), badProjXml);
      fireChange();
      check('watch: a re-broken file warns again', warns() === 2);
    }
    // round2 §3: deleting .cproject (legality broken) turns the loaded
    // project into a zombie — the watcher's delete handler and Refresh must
    // both drop it (previously only .project deletion did)
    fs.rmSync(inside(ROOT, 'watch-proj/.cproject'));
    const projWatcher = fakeWatchers.find((w) => w.pattern.includes('.cproject'));
    projWatcher.handlers.delete.forEach((fn) => fn({ fsPath: path.join(projRoot, '.cproject') }));
    check('watch: deleting .cproject drops the zombie from the store', store.get(projRoot) === null || store.get(projRoot) === undefined);
    store.dispose();
  }
  {
    // sup-3 (2026-12-11): a source file appearing in an IMPLICIT linked
    // folder (a sourceEntries-only link — newer EVT projects keep their
    // shared folders in the MRS2 model, not in .project linkedResources)
    // must fire the scoped project event: the linked-dir watcher always
    // delivered it, but the owner lookup only knew the root + explicit links
    const evtRoot = inside(ROOT, 'evt-shape/EXAM/PDF');
    const sharedStartup = inside(ROOT, 'evt-shape/SRC/Startup');
    const unrelated = inside(ROOT, 'evt-shape/Outside');
    const wsRoot = inside(ROOT, 'evt-shape');
    fs.mkdirSync(inside(ROOT, 'evt-shape/EXAM/PDF'), { recursive: true });
    fs.mkdirSync(sharedStartup, { recursive: true });
    fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(inside(ROOT, 'evt-shape/EXAM/PDF/Pdf.wvproj'), 'Pdf');
    fs.writeFileSync(
      inside(ROOT, 'evt-shape/EXAM/PDF/.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>Pdf</name></projectDescription>'
    );
    fs.writeFileSync(
      inside(ROOT, 'evt-shape/EXAM/PDF/.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="c" name="obj" artifactName="${ProjName}">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name="Startup"/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
    );
    const { ProjectStore } = require('../out/vscode/projects.js');
    const savedFolders = vscodeStub.workspace.workspaceFolders;
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: wsRoot }, name: 'evt-shape', index: 0 }];
    const store = new ProjectStore({
      subscriptions: [],
      workspaceState: { get: () => undefined, update: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
    });
    try {
      const proj = store.add(evtRoot);
      const fold = (p) => (process.platform === 'win32' ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
      const linkW = fakeWatchers.find((w) => fold(w.base) === fold(sharedStartup));
      const wsW = fakeWatchers.find((w) => w.base === wsRoot && w.pattern.includes('cxx'));
      const events = [];
      store.onDidChangeProjects((ev) => events.push(ev));
      const linkNames = proj ? [...proj.cproject.linkedFolders.keys()] : [];
      check(
        'implicit link: the EVT-shaped project resolves its shared folder as an implicit link',
        linkNames.includes('Startup'),
        JSON.stringify(linkNames)
      );
      check('implicit link: the implicit linked folder gets its own file watcher', !!linkW, `bases=${JSON.stringify(fakeWatchers.map((w) => w.base))}`);
      // the editor hands extension code its own path spelling (lower-case
      // drive letter on Windows) — ownership must not depend on it
      const editorSpelling = (p) => p.replace(/^[A-Z]:/, (d) => d.toLowerCase());
      if (linkW) {
        linkW.handlers.create.forEach((fn) => fn({ fsPath: editorSpelling(path.join(sharedStartup, 'new.S')) }));
      }
      check(
        'implicit link: a source file created there fires the scoped project event for its owner',
        events.length === 1 && JSON.stringify(events[0]) === JSON.stringify({ roots: [evtRoot] }),
        JSON.stringify(events)
      );
      if (linkW) {
        linkW.handlers.delete.forEach((fn) => fn({ fsPath: path.join(sharedStartup, 'new.S') }));
      }
      check('implicit link: a source file deleted there fires it too (project-root spelling)', events.length === 2, JSON.stringify(events));
      if (wsW) {
        wsW.handlers.create.forEach((fn) => fn({ fsPath: path.join(unrelated, 'stray.c') }));
      }
      check('implicit link: a file outside every project fires no project event', !!wsW && events.length === 2, JSON.stringify(events));
      // let the scoped tree-dir debounce (400 ms) fire before the store dies
      await new Promise((r) => setTimeout(r, 460));
    } finally {
      store.dispose();
      vscodeStub.workspace.workspaceFolders = savedFolders;
    }
  }

  // ============ 0.3.0-3: install probe cache + toolchain memo ============
  {
    setHostPlatformForTests('linux');
    const projects = require('../out/vscode/projects.js');
    // unique settings state -> exactly ONE selectInstall probe, then cache hits
    settings['mrs2InstallPath'] = INST2;
    settings['mrs3InstallPath'] = '';
    settings['toolchainOnlyPath'] = '';
    settings['mrsVersion'] = 'auto';
    const before = projects.installProbeCountForTests();
    const sel1 = projects.selectMrsInstall();
    const after1 = projects.installProbeCountForTests();
    check('cache: first selectMrsInstall probes once', !!sel1.install && after1 === before + 1);
    const sel2 = projects.selectMrsInstall();
    const sel3 = projects.selectMrsInstall();
    check('cache: unchanged settings hit the cache (no re-probe)', sel2 === sel1 && sel3 === sel1 && projects.installProbeCountForTests() === after1);
    // changing any key input re-probes exactly once, then caches again
    settings['mrsVersion'] = 'mrs2';
    const sel4 = projects.selectMrsInstall();
    const after2 = projects.installProbeCountForTests();
    check('cache: a settings change re-probes once', !!sel4.install && after2 === after1 + 1);
    check('cache: still cached after the change', projects.selectMrsInstall() === sel4 && projects.installProbeCountForTests() === after2);

    // toolchain memo (plain binaries — the arch gate stays quiet on linux)
    const plainTc = (name, dirName, gccName) => {
      const bin = inside(ROOT, 'memo-tc-' + dirName + '/bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, gccName), '');
      return {
        name,
        dir: path.dirname(bin),
        compilerC: path.join(bin, gccName),
        compilerCpp: '', linkerC: '', linkerCpp: '', debugger: '', objcopy: '', objdump: '', size: '',
        prefix: gccName.replace(/gcc$/, ''),
      };
    };
    const memoInst = {
      root: inside(ROOT, 'memo-inst'), resourcesDir: '', kind: 'ide', components: '', makeBin: '',
      openocdExe: '', openocdCfg: '', linkUtilityExe: '',
      toolchains: [plainTc('GCC12', 'gcc12', 'riscv-wch-elf-gcc')],
      flavor: 'mrs3', label: 'MounRiver Studio 3',
    };
    const { MrsProject } = require('../out/vscode/projects.js');
    const projRoot = inside(ROOT, 'memo-proj');
    fs.mkdirSync(projRoot, { recursive: true });
    fs.writeFileSync(
      path.join(projRoot, '.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>memo-proj</name></projectDescription>'
    );
    fs.writeFileSync(
      path.join(projRoot, '.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="c" name="obj" artifactName="${ProjName}">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
    );
    const memoProj = new MrsProject(projRoot);
    const tcA = memoProj.toolchain(memoInst, 'auto');
    const tcB = memoProj.toolchain(memoInst, 'auto');
    check('memo: repeated toolchain() with the same inputs hits the memo', tcA !== null && tcA === tcB);
    memoProj.expireToolchainMemo();
    const tcC = memoProj.toolchain(memoInst, 'auto');
    check('memo: expireToolchainMemo re-resolves to the same toolchain', tcC !== null && tcC.name === tcA.name);
    const tcD = memoProj.toolchain(memoInst, 'GCC12');
    // selectToolchain returns the install's own ToolchainInfo, so 'auto' and
    // 'GCC12' converge on the same element — only the CONTENT can be asserted
    check('memo: a different request resolves the same toolchain', tcD !== null && tcD.name === tcA.name);
    check('memo: null-install inputs are memoized too', memoProj.toolchain(null, 'auto') === memoProj.toolchain(null, 'auto'));
  }

  setHostPlatformForTests(REAL_HOST);
  console.log(failures ? `\n${failures} FAILURES` : '\nall install-gate tests passed');
  fs.rmSync(ROOT, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
})();
