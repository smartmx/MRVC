/*
 * Unit tests for tools/test-env.js and automated regression checks for the
 * destructive-runner safety guards (build-all, restore-goldens, golden-check,
 * build-test). Completely offline and self-contained inside .scratch.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const testEnv = require('./test-env.js');

const ROOT = path.join(__dirname, '..', '.scratch', 'test-env-test');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('  detail:', detail);
  }
};

function withEnv(overrides, fn) {
  const saved = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function mkDir(...parts) {
  const p = path.join(ROOT, ...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function mkFile(content, ...parts) {
  const p = path.join(ROOT, ...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf-8');
  return p;
}

try {
  // ---------- 1. evtRoot layouts & numeric version ordering ----------
  {
    const r1 = mkDir('r1');
    const exam1 = mkDir('r1', 'CH585EVT', 'EXAM');
    const led1 = mkDir('r1', 'CH585EVT', 'EXAM', 'LED');
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_CH585_EVT: undefined, MRVC_TEST_EVT_ROOT: r1 }, () => {
      check('evtRoot: <FAMILY>EVT/EXAM resolved', testEnv.evtRoot('CH585') === exam1);
      check('evtProject: existing subdir resolved', testEnv.evtProject('CH585', 'LED') === led1);
      check('evtProject: missing subdir returns undefined', testEnv.evtProject('CH585', 'NO_SUCH') === undefined);
    });

    const r2 = mkDir('r2');
    const underExam = mkDir('r2', 'CH587_EVT');
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_CH587_EVT: undefined, MRVC_TEST_EVT_ROOT: r2 }, () => {
      check('evtRoot: <FAMILY>_EVT (EXAM-level underscore) resolved', testEnv.evtRoot('CH587') === underExam);
    });

    const r3 = mkDir('r3');
    const underNested = mkDir('r3', 'CH587_EVT', 'EXAM');
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_CH587_EVT: undefined, MRVC_TEST_EVT_ROOT: r3 }, () => {
      check('evtRoot: <FAMILY>_EVT/EXAM preferred over bare <FAMILY>_EVT', testEnv.evtRoot('CH587') === underNested);
    });

    const r4 = mkDir('r4');
    const directFam = mkDir('r4', 'CH32V307', 'EXAM');
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_CH32V307_EVT: undefined, MRVC_TEST_EVT_ROOT: r4 }, () => {
      check('evtRoot: <FAMILY>/EXAM resolved', testEnv.evtRoot('CH32V307') === directFam);
    });

    const r5 = mkDir('r5');
    mkDir('r5', 'CH585', 'EVT', 'V1_2', 'EXAM');
    const v120 = mkDir('r5', 'CH585', 'EVT', 'V1_20', 'EXAM');
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_CH585_EVT: undefined, MRVC_TEST_EVT_ROOT: r5 }, () => {
      check('evtRoot: numeric version ordering picks V1_20 over V1_2', testEnv.evtRoot('CH585') === v120);
    });
  }

  // ---------- 2. authoritative explicit env vars + trimming ----------
  {
    const rFallback = mkDir('fallback-root');
    mkDir('fallback-root', 'CH585EVT', 'EXAM');
    const exactDir = mkDir('exact-ch585');
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_EVT_ROOT: rFallback, MRVC_TEST_CH585_EVT: `  ${exactDir}  ` }, () => {
      check('evtRoot: explicit per-family path is trimmed and wins over EVT_ROOT', testEnv.evtRoot('CH585') === exactDir);
    });
    withEnv({ MRVC_TEST_LEGACY: '0', MRVC_TEST_EVT_ROOT: rFallback, MRVC_TEST_CH585_EVT: path.join(ROOT, 'typo-does-not-exist') }, () => {
      check('evtRoot: bad explicit per-family path returns undefined (no silent fallback)', testEnv.evtRoot('CH585') === undefined);
    });
    withEnv({ MRVC_TEST_LEGACY: '0' }, () => check('legacyEnabled: false when MRVC_TEST_LEGACY=0', testEnv.legacyEnabled() === false));
    withEnv({ MRVC_TEST_LEGACY: undefined }, () => check('legacyEnabled: true by default', testEnv.legacyEnabled() === true));
  }

  // ---------- 3. MRS generation detection & isMrsInstall ----------
  {
    const fakeBare = mkDir('fake-bare');
    mkDir('fake-bare', 'components');
    check('isMrsInstall: bare components/ without manifest.json is rejected', testEnv.isMrsInstall(fakeBare) === false);

    const fakeMrs2 = mkDir('fake-mrs2');
    mkFile('{}', 'fake-mrs2', 'resources', 'app', 'resources', testEnv.PLATFORM_LAYER, 'components', 'WCH', 'manifest.json');
    mkFile(JSON.stringify({ nameShort: 'MounRiver Studio 2' }), 'fake-mrs2', 'resources', 'app', 'product.json');
    const makeExeName = process.platform === 'win32' ? 'make.exe' : 'make';
    const fakeMake2 = mkFile('', 'fake-mrs2', 'resources', 'app', 'resources', testEnv.PLATFORM_LAYER, 'others', 'Build_Tools', 'Make', 'bin', makeExeName);

    const fakeMrs3 = mkDir('fake-mrs3');
    mkFile('{}', 'fake-mrs3', 'resources', 'app', 'resources', testEnv.PLATFORM_LAYER, 'components', 'WCH', 'manifest.json');
    mkFile('', 'fake-mrs3', 'MounRiver Studio 3.exe');

    check('detectMrsFlavor: product.json identifies mrs2', testEnv.detectMrsFlavor(fakeMrs2) === 'mrs2');
    check('detectMrsFlavor: launcher identifies mrs3', testEnv.detectMrsFlavor(fakeMrs3) === 'mrs3');
    check('isMrsInstall: mrs2 accepted for mrs2, rejected for mrs3', testEnv.isMrsInstall(fakeMrs2, 'mrs2') === true && testEnv.isMrsInstall(fakeMrs2, 'mrs3') === false);
    check('isMrsInstall: mrs3 accepted for mrs3, rejected for mrs2', testEnv.isMrsInstall(fakeMrs3, 'mrs3') === true && testEnv.isMrsInstall(fakeMrs3, 'mrs2') === false);

    const fakeMacApp = mkDir('MounRiver Studio 3.app');
    const macDarwin = mkDir('MounRiver Studio 3.app', 'Contents', 'Resources', 'app', 'resources', 'darwin');
    check('resourcesDir: macOS .app resolves Contents/Resources/app/resources/darwin', testEnv.resourcesDir(fakeMacApp, 'darwin') === macDarwin);

    const fakeMrs32 = mkDir('fake-mrs32-custom');
    mkFile(JSON.stringify({ nameShort: 'MounRiver Studio 3' }), 'fake-mrs32-custom', 'IDE', 'resources', 'app', 'product.json');
    mkFile('', 'fake-mrs32-custom', 'IDE', 'MounRiver Studio 3.exe');
    mkFile(
      JSON.stringify({ components_folder: 'wchcomp', external_resources_path: '../MRSResources' }),
      'fake-mrs32-custom',
      'IDE',
      'registry.json'
    );
    const fake32Wch = mkDir('fake-mrs32-custom', 'MRSResources', 'wchcomp', 'WCH');
    mkFile('{}', 'fake-mrs32-custom', 'MRSResources', 'wchcomp', 'WCH', 'manifest.json');
    check(
      'isMrsInstall/resourcesDir: MRS 3.2.0 split tree with custom components_folder resolves (no SKIP)',
      testEnv.isMrsInstall(fakeMrs32, 'mrs3') === true &&
        testEnv.resourcesDir(fakeMrs32) === path.join(ROOT, 'fake-mrs32-custom', 'MRSResources')
    );
    withEnv({ MRVC_TEST_MRS3: fakeMrs32, MRS3_HOME: undefined }, () => {
      check(
        'toolchainDir(mrs3): split custom components_folder resolves under MRSResources/<components_folder>/WCH',
        testEnv.toolchainDir('mrs3') === path.join(fake32Wch, 'Toolchain')
      );
    });

    withEnv(
      {
        MRVC_TEST_MRS2: `  ${fakeMrs2}  `,
        MRS2_HOME: undefined,
        MRVC_TEST_MRS3: path.join(ROOT, 'nonexistent-mrs3'),
        MRS3_HOME: undefined,
        MRVC_TEST_MAKE: undefined,
      },
      () => {
        check('mrs(mrs2): explicit trimmed override resolves', testEnv.mrs('mrs2') === fakeMrs2);
        check('make(mrs2): resolves bundled make from explicit install', testEnv.make('mrs2') === fakeMake2);
        check('toolchainDir(mrs2): resolves under platform resources layer', testEnv.toolchainDir('mrs2') === path.join(testEnv.resourcesDir(fakeMrs2), 'components', 'WCH', 'Toolchain'));
        check('mrs(mrs3): bad explicit override returns undefined (no silent fallback to conventional)', testEnv.mrs('mrs3') === undefined);
      }
    );

    withEnv({ MRVC_TEST_MRS2: fakeMrs3, MRS2_HOME: undefined }, () => {
      check('mrs(mrs2): pointing MRVC_TEST_MRS2 at an MRS3 install is rejected', testEnv.mrs('mrs2') === undefined);
    });

    const explicitMake = mkFile('', 'custom-bin', makeExeName);
    withEnv({ MRVC_TEST_MAKE: ` ${explicitMake} ` }, () => {
      check('make(): explicit MRVC_TEST_MAKE is trimmed and wins', testEnv.make('mrs2') === explicitMake);
    });
    withEnv({ MRVC_TEST_MAKE: path.join(ROOT, 'no-such-make'), MRVC_TEST_MRS2: fakeMrs2 }, () => {
      check('make(): bad explicit MRVC_TEST_MAKE returns undefined (no silent fallback)', testEnv.make('mrs2') === undefined);
    });
  }

  // ---------- 4. Runner data-safety & zero-work guards ----------
  {
    const cleanEnv = {
      ...process.env,
      MRVC_TEST_LEGACY: '0',
      MRVC_TEST_EVT_ROOT: '',
      MRVC_TEST_CH585_EVT: '',
      MRVC_TEST_MRS2: path.join(ROOT, 'no-mrs2'),
      MRVC_TEST_MRS3: path.join(ROOT, 'no-mrs3'),
    };
    const runTool = (script, args = []) =>
      spawnSync(process.execPath, [path.join(__dirname, script), ...args], { encoding: 'utf-8', env: cleanEnv });
    const emptyDir = mkDir('empty-dir');

    const baNoArgs = runTool('build-all.mjs');
    check('guard build-all: no args exits 2', baNoArgs.status === 2, `status=${baNoArgs.status}`);

    const baBadDir = runTool('build-all.mjs', [path.join(ROOT, 'missing-dir')]);
    check('guard build-all: nonexistent root exits 2', baBadDir.status === 2, `status=${baBadDir.status}`);

    const baEmpty = runTool('build-all.mjs', [emptyDir]);
    check('guard build-all: 0 projects exits 2', baEmpty.status === 2, `status=${baEmpty.status}`);

    const baZeroConc = runTool('build-all.mjs', [emptyDir, '0']);
    check('guard build-all: concurrency=0 exits 2', baZeroConc.status === 2, `status=${baZeroConc.status}`);

    const baNanConc = runTool('build-all.mjs', [emptyDir, 'auto']);
    check('guard build-all: non-numeric concurrency exits 2', baNanConc.status === 2, `status=${baNanConc.status}`);

    const rgNoArgs = runTool('restore-goldens.mjs');
    check('guard restore-goldens: no args exits 2', rgNoArgs.status === 2, `status=${rgNoArgs.status}`);

    const gcBare = runTool('golden-check.mjs');
    check(
      'guard golden-check: no EVT tree SKIPs with exit 0',
      gcBare.status === 0 && /SKIP/.test(gcBare.stdout + gcBare.stderr),
      `status=${gcBare.status}`
    );

    const gcZero = runTool('golden-check.mjs', [emptyDir]);
    check('guard golden-check: explicit dir with 0 goldens exits 2', gcZero.status === 2, `status=${gcZero.status}`);

    const btNoArgs = runTool('build-test.mjs');
    check('guard build-test: no args exits 2', btNoArgs.status === 2, `status=${btNoArgs.status}`);

    const btNoMrs = runTool('build-test.mjs', [emptyDir]);
    check(
      'guard build-test: honors invalid explicit MRVC_TEST_MRS2/3 and exits 2',
      btNoMrs.status === 2 && /MounRiver install not found/.test(btNoMrs.stdout + btNoMrs.stderr),
      `status=${btNoMrs.status}`
    );
  }
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURES` : '\nall test-env and runner-guard tests passed');
process.exit(failures ? 1 : 0);
