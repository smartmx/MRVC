/*
 * Installation selection tests (pure Node, hermetic).
 *
 * Covers: flavour probing (product.json mrsVersion / branding / launcher),
 * the per-OS IDE layouts (win32 / linux / darwin, driven through
 * setHostPlatformForTests so every layout runs on any host), the start-up
 * VALIDATION of the three install settings (exists / is an install / right
 * generation / ships the launcher / arch matches), the standalone-toolchain
 * shape (MRS_Toolchain_* packages), and the mrvc.mrsVersion preference over
 * the valid candidates (with the fallback report). Fake trees live in
 * .scratch — the real installations are never touched.
 */
const fs = require('fs');
const path = require('path');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

const {
  detectFlavor,
  locateInstall,
  checkInstallPath,
  checkToolchainPath,
  checkBinaryArch,
  toolchainArchProblem,
  launcherFileNames,
  installLauncherPath,
  mrsOpenProjectArgs,
  mrsWindowsLaunchArgv,
  mrsLaunchSpec,
  mrsGuiEnv,
  conventionalInstalls,
  selectInstall,
  setHostPlatformForTests,
  MRS2_DEFAULT_PATHS,
  MRS3_DEFAULT_PATHS,
  STANDALONE_LABEL,
} = require('../out/core/toolchain.js');
const { mrsToolAvailability, MRS_TOOL_CONTEXT_KEYS } = require('../out/core/mrsTools.js');

const REAL_HOST = process.platform;
const ROOT = path.join(__dirname, '..', '.scratch', 'mrsinstall');
fs.rmSync(ROOT, { recursive: true, force: true });

/** every path this helper writes must stay inside ROOT */
function inside(root, target) {
  const resolved = path.resolve(root, target);
  if (resolved !== path.resolve(root) && !resolved.startsWith(path.resolve(root) + path.sep)) {
    throw new Error('refusing to write outside the scratch root: ' + target);
  }
  return resolved;
}

/** a minimal ELF header claiming the given arch ('x64' | 'arm64') */
function elfBytes(arch) {
  const b = Buffer.alloc(24);
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46; // \x7fELF
  b.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 18); // e_machine
  return b;
}

const HOST_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const OTHER_ARCH = HOST_ARCH === 'arm64' ? 'x64' : 'arm64';

/**
 * Fake IDE tree for the given host platform:
 *   win32  <root>/resources/app/resources/win32 + "MounRiver Studio <N>.exe"
 *   linux  <root>/resources/app/resources/linux + "mounriver-studio <n>"
 *   darwin <name>.app/Contents/Resources/app/resources/darwin + Contents/MacOS/Electron
 * opts: { host, flavor ('mrs2'|'mrs3'|'none'), noProduct, noLauncher,
 *         launcherInBin (linux), gcc (undefined | arch | 'plain') }
 * Returns { root, res }.
 */
function fakeIde(name, opts = {}) {
  const hostPlatform = opts.host || 'win32';
  const gen = opts.flavor === 'mrs3' ? '3' : '2';
  let root = inside(ROOT, hostPlatform === 'darwin' ? name + '.app' : name);
  const appDir =
    hostPlatform === 'darwin'
      ? inside(root, path.join('Contents', 'Resources', 'app'))
      : inside(root, path.join('resources', 'app'));
  const layer = { win32: 'win32', linux: 'linux', darwin: 'darwin' }[hostPlatform];
  const res = inside(appDir, path.join('resources', layer));
  fs.mkdirSync(inside(res, path.join('components', 'WCH')), { recursive: true });
  fs.writeFileSync(inside(res, path.join('components', 'WCH', 'manifest.json')), '{}');
  if (!opts.noProduct) {
    fs.writeFileSync(
      inside(appDir, 'product.json'),
      JSON.stringify({ nameShort: 'MounRiver Studio ' + gen, mrsVersion: gen + '.0.0' })
    );
  }
  if (!opts.noLauncher) {
    if (hostPlatform === 'darwin') {
      fs.mkdirSync(inside(root, path.join('Contents', 'MacOS')), { recursive: true });
      fs.writeFileSync(inside(root, path.join('Contents', 'MacOS', 'Electron')), '');
    } else if (hostPlatform === 'linux') {
      const dir = opts.launcherInBin ? inside(root, 'bin') : root;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(inside(dir, `mounriver-studio ${gen}`), '');
    } else {
      fs.writeFileSync(inside(root, `MounRiver Studio ${gen}.exe`), '');
    }
  }
  if (opts.gcc) {
    const bin = inside(res, path.join('components', 'WCH', 'Toolchain', 'RISC-V Embedded GCC12', 'bin'));
    fs.mkdirSync(bin, { recursive: true });
    const details = [
      {
        name: 'GCC12',
        type: 'RISC-V',
        path: './RISC-V Embedded GCC12',
        compiler_c_executable: { folder: './bin', name: 'riscv-wch-elf-gcc' },
      },
    ];
    fs.writeFileSync(inside(bin, 'riscv-wch-elf-gcc'), opts.gcc === 'plain' ? '' : elfBytes(opts.gcc));
    // a SECOND toolchain with its own arch — the mixed-arch package shape
    // (mac V2.4: GCC8 x86_64 + GCC12/15 arm64 in one install)
    if (opts.gcc2) {
      const bin2 = inside(res, path.join('components', 'WCH', 'Toolchain', 'RISC-V Embedded GCC', 'bin'));
      fs.mkdirSync(bin2, { recursive: true });
      details.push({
        name: 'GCC8',
        type: 'RISC-V',
        path: './RISC-V Embedded GCC',
        compiler_c_executable: { folder: './bin', name: 'riscv-none-embed-gcc' },
      });
      fs.writeFileSync(inside(bin2, 'riscv-none-embed-gcc'), opts.gcc2 === 'plain' ? '' : elfBytes(opts.gcc2));
    }
    fs.writeFileSync(
      inside(res, path.join('components', 'WCH', 'Toolchain', 'sub_manifest.json')),
      JSON.stringify({ details })
    );
  }
  return { root, res };
}

/** fake standalone toolchain root: Toolchain/sub_manifest.json + OpenOCD/ +
 *  a gcc binary (opts.gcc: undefined | arch | 'plain'; opts.exe: Windows
 *  spelling — binaries carry .exe like a real Windows toolchain package) */
function fakeStandalone(name, opts = {}) {
  const root = inside(ROOT, name);
  const suffix = opts.exe ? '.exe' : '';
  const bin = inside(root, path.join('Toolchain', 'RISC-V Embedded GCC', 'bin'));
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    inside(root, path.join('Toolchain', 'sub_manifest.json')),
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
  fs.writeFileSync(inside(bin, 'riscv-none-embed-gcc' + suffix), opts.gcc === undefined ? '' : opts.gcc === 'plain' ? '' : elfBytes(opts.gcc));
  fs.mkdirSync(inside(root, path.join('OpenOCD', 'OpenOCD', 'bin')), { recursive: true });
  fs.writeFileSync(inside(root, path.join('OpenOCD', 'OpenOCD', 'bin', 'openocd' + suffix)), '');
  return root;
}

const MISSING = path.join(ROOT, 'does-not-exist');
// hermetic conventions: the real C:\MounRiver\... (or /usr/share, /Applications)
// paths must never leak into the selection
const HERM = { mrs2: [], mrs3: [] };

try {
  // ============ Windows host layouts (the 0.2.x behaviour, unchanged) ============
  setHostPlatformForTests('win32');
  const inst2 = fakeIde('fake-mrs2', { host: 'win32', flavor: 'mrs2' });
  const inst3 = fakeIde('fake-mrs3', { host: 'win32', flavor: 'mrs3' });
  const instUnknown = fakeIde('fake-unknown', { host: 'win32', flavor: 'mrs2', noProduct: true, noLauncher: true });
  const instNoLauncher = fakeIde('fake-noexe', { host: 'win32', flavor: 'mrs2', noLauncher: true });
  const instLauncher = fakeIde('fake-launcher2', { host: 'win32', flavor: 'mrs2', noProduct: true, noLauncher: true, launcherName: null });

  // 1. flavour probing (win)
  {
    const f2 = detectFlavor(inst2.root);
    check('flavor: mrsVersion 2.0.0 -> mrs2 with branding label', f2.flavor === 'mrs2' && f2.label === 'MounRiver Studio 2');
    const f3 = detectFlavor(inst3.root);
    check('flavor: mrsVersion 3.0.0 -> mrs3 with branding label', f3.flavor === 'mrs3' && f3.label === 'MounRiver Studio 3');
    const fx = detectFlavor(instUnknown.root);
    check('flavor: no marker at all -> unknown, generic label', fx.flavor === 'unknown' && fx.label === 'MounRiver Studio');
    const fm = detectFlavor(MISSING);
    check('flavor: unreadable root -> unknown (no throw)', fm.flavor === 'unknown');
    check(
      'launcher names: win form',
      launcherFileNames('mrs2')[0] === 'MounRiver Studio 2.exe' && launcherFileNames('mrs3')[0] === 'MounRiver Studio 3.exe'
    );
  }

  // 1b. Windows GUI tools availability (0.3.7, user request: the `…` menu's
  // tool entries hide on Linux/macOS and pure-toolchain roots — the fake IDE
  // trees here have NO tools dirs, so availability is false; a tree WITH the
  // tools dirs is true). PER TOOL (0.3.7 round1 P3.1): the first cut had ONE
  // key for all six, so a single missing exe hid the five working tools.
  {
    const allFalse = (avail) => Object.values(avail).every((v) => v === false);
    const onlyFalse = (avail, key) => Object.keys(avail).filter((k) => avail[k] === false).join(',') === key;
    const bare = locateInstall(inst2.root, { defaults: [] });
    check('tools: a Windows IDE without the tools dirs -> every key false', !!bare && allFalse(mrsToolAvailability(bare, 'win32')));
    // add the six common tools to inst2's win32 layer at the exact resolved
    // positions (linkUtilityExe = components/WCH/Others/SWDTool/default/ —
    // the REAL install layout; the fixture used to put it one level too
    // high, which the unchecked value never noticed)
    const res2 = path.join(inst2.root, 'resources', 'app', 'resources', 'win32');
    const put = (rel) => {
      fs.mkdirSync(path.dirname(path.join(res2, rel)), { recursive: true });
      fs.writeFileSync(path.join(res2, rel), '');
    };
    put('components/WCH/Others/SWDTool/default/WCH-LinkUtility.exe');
    put('components/WCH/Others/WCHISPTool/default/WchIspStudio.exe');
    put('components/WCH/Others/WCHTouchKeyTool/default/WCHTouchKeyTool.exe');
    put('components/WCH/Others/WCHGUIDesigner/default/WCHGUIDesigner.exe');
    put('others/HexBinStudio/HexBinStudio.exe');
    // PARTIAL install: COMTransmit is missing — only its own entry hides
    // (wchToolKit is false here too: the fixture never puts that MRS3 exe)
    const partial = mrsToolAvailability(locateInstall(inst2.root, { defaults: [] }), 'win32');
    check(
      'tools: five of six present -> exactly the missing tool is false',
      onlyFalse(partial, 'comTransmit,wchToolKit') && partial.linkUtility && partial.ispStudio && partial.touchkeyTool && partial.uiDesigner && partial.hexBinStudio,
      JSON.stringify(partial)
    );
    put('others/COMTransmit/COMTransmit.exe');
    const withTools = locateInstall(inst2.root, { defaults: [] });
    const full = mrsToolAvailability(withTools, 'win32');
    check('tools: all six on disk -> the six shared keys true', !!withTools && full.linkUtility && full.ispStudio && full.touchkeyTool && full.uiDesigner && full.hexBinStudio && full.comTransmit);
    check('tools: WCHToolKit has its own key (MRS2 ships no such component)', full.wchToolKit === false);
    // one distinct context key per tool
    check('tools: one distinct context key per tool', Object.keys(MRS_TOOL_CONTEXT_KEYS).length === 7 && new Set(Object.values(MRS_TOOL_CONTEXT_KEYS)).size === 7);
    // the exes present but the host is not Windows: nothing to launch there
    check('tools: a non-Windows host -> every key false even with the exes on disk', allFalse(mrsToolAvailability(withTools, 'linux')));
    // a POSIX layer install can never have the Windows exes
    setHostPlatformForTests('linux');
    const instLinux = fakeIde('fake-mrs3-linux', { host: 'linux', flavor: 'mrs3' });
    const linuxInstall = locateInstall(instLinux.root, { defaults: [] });
    check('tools: a Linux IDE layout -> every key false (no Windows exes)', !!linuxInstall && allFalse(mrsToolAvailability(linuxInstall, 'linux')));
    setHostPlatformForTests('win32');
    check('tools: no install at all -> every key false, no throw', allFalse(mrsToolAvailability(undefined, 'win32')) && allFalse(mrsToolAvailability(null, 'win32')));

    // each `…` menu entry is gated on ITS OWN key (and nothing shared)
    const pkgTools = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const titleMenu = pkgTools.contributes.menus['view/title'];
    const expectedKey = {
      'mrvc.flashUtility': 'mrvc.tool.linkUtility',
      'mrvc.ispTool': 'mrvc.tool.ispStudio',
      'mrvc.touchkeyTool': 'mrvc.tool.touchkey',
      'mrvc.uiDesigner': 'mrvc.tool.uiDesigner',
      'mrvc.hexBinTool': 'mrvc.tool.hexBinStudio',
      'mrvc.comTransmit': 'mrvc.tool.comTransmit',
      'mrvc.wchToolKit': 'mrvc.tool.wchToolKit',
    };
    for (const [cmd, key] of Object.entries(expectedKey)) {
      const item = titleMenu.find((i) => i.command === cmd);
      const keysInWhen = item ? Object.values(MRS_TOOL_CONTEXT_KEYS).filter((k) => (item.when || '').includes(k)) : [];
      check(`tools: menu ${cmd} is gated on ${key} only`, !!item && keysInWhen.length === 1 && keysInWhen[0] === key && !(item.when || '').includes('mrvc.winTools'), item && item.when);
    }
    check('tools: WCHToolKit also requires the MRS3 install (kept)', (titleMenu.find((i) => i.command === 'mrvc.wchToolKit') || {}).when.includes('mrvc.mrs3Active'));
  }

  // 2. locateInstall (win)
  {
    const a = locateInstall(inst2.root, { defaults: [] });
    check('locate: install root accepted, flavour attached', !!a && a.flavor === 'mrs2' && a.root === inst2.root);
    check('locate: resourcesDir is the platform layer dir', !!a && a.resourcesDir === inst2.res && a.kind === 'ide');
    check(
      'locate: makeBin falls under the fake win32 tree',
      !!a && a.makeBin === path.join(inst2.res, 'others', 'Build_Tools', 'Make', 'bin')
    );
    check(
      'locate: openocd + WCH-LinkUtility derived from the components dir (win suffixes)',
      !!a && a.openocdExe.endsWith('openocd.exe') && a.openocdCfg.endsWith('wch-riscv.cfg') && a.linkUtilityExe.endsWith('WCH-LinkUtility.exe')
    );
    const b = locateInstall(inst2.res, { defaults: [] });
    check('locate: the win32 dir itself accepted, root restored (4 dirname hops)', !!b && b.root === inst2.root);
    check('locate: invalid path -> null (hermetic defaults)', locateInstall(MISSING, { defaults: [] }) === null);
    const c = locateInstall([MISSING, inst3.root], { defaults: [] });
    check('locate: first VALID candidate of a list wins', !!c && c.root === inst3.root && c.flavor === 'mrs3');
  }

  // 3. checkInstallPath (win)
  {
    const ok2 = checkInstallPath(inst2.root, 'mrs2');
    check('check: a genuine MRS2 tree passes', ok2.ok === true && ok2.install.flavor === 'mrs2');
    const ok3 = checkInstallPath(inst3.root, 'mrs3');
    check('check: a genuine MRS3 tree passes', ok3.ok === true && ok3.install.flavor === 'mrs3');
    const missing = checkInstallPath(MISSING, 'mrs2');
    check('check: a non-existent folder -> "missing"', !missing.ok && missing.problem === 'missing');
    const plainDir = checkInstallPath(ROOT, 'mrs2');
    check('check: a folder that is not an install -> "not-install"', !plainDir.ok && plainDir.problem === 'not-install');
    const wrong = checkInstallPath(inst3.root, 'mrs2');
    check(
      'check: an MRS3 tree in the MRS2 field -> "wrong-generation" + the found flavour',
      !wrong.ok && wrong.problem === 'wrong-generation' && wrong.foundFlavor === 'mrs3'
    );
    const noExe = checkInstallPath(instNoLauncher.root, 'mrs2');
    check('check: an install without the launcher exe -> "no-launcher"', !noExe.ok && noExe.problem === 'no-launcher');
    const unmarked = checkInstallPath(instUnknown.root, 'mrs2');
    check('check: an unmarked tree can not be verified -> rejected', !unmarked.ok && unmarked.problem === 'no-launcher');
    const padded = checkInstallPath('  ' + inst2.root + '  ', 'mrs2');
    check('check: the value is trimmed', padded.ok === true);
    const archSkip = checkBinaryArch(__filename);
    check('arch: a non-binary file is "unknown" (never rejects)', archSkip.verdict === 'unknown');
  }

  // 3b. standalone on the Windows host: the .exe spelling real Windows
  // toolchain packages ship (round13 §4.2 — bare manifest names resolve to
  // foo.exe on disk through CreateProcess, so existence checks must too)
  {
    const tcWin = fakeStandalone('fake-tc-win', { exe: true });
    const okWin = checkToolchainPath(tcWin);
    check('standalone(win): the .exe-spelled package passes', okWin.ok === true && okWin.install.kind === 'toolchain');
    check(
      'standalone(win): the manifest gcc exists only as .exe on disk',
      okWin.ok === true &&
        fs.existsSync(path.join(tcWin, 'Toolchain', 'RISC-V Embedded GCC', 'bin', 'riscv-none-embed-gcc.exe')) &&
        !fs.existsSync(path.join(tcWin, 'Toolchain', 'RISC-V Embedded GCC', 'bin', 'riscv-none-embed-gcc'))
    );
    const bareOnWin = fakeStandalone('fake-tc-win-bare');
    check('standalone(win): POSIX-spelled binaries on Windows -> "not-toolchain"', checkToolchainPath(bareOnWin).ok === false);
  }

  // ============ Linux host layouts ============
  setHostPlatformForTests('linux');
  {
    const lin3 = fakeIde('fake-lin3', { host: 'linux', flavor: 'mrs3' });
    const f = detectFlavor(lin3.root);
    check('linux flavor: product.json decides', f.flavor === 'mrs3' && f.label === 'MounRiver Studio 3');
    check('linux launcher names: mounriver-studio <n>', launcherFileNames('mrs3')[0] === 'mounriver-studio 3');
    const ok = checkInstallPath(lin3.root, 'mrs3');
    check('linux check: a genuine MRS3 tree passes', ok.ok === true && ok.install.kind === 'ide');
    check(
      'linux build: openocd carries NO suffix and the link utility is absent',
      ok.ok && ok.install.openocdExe.endsWith('openocd') && ok.install.linkUtilityExe === ''
    );
    const binForm = fakeIde('fake-lin3-bin', { host: 'linux', flavor: 'mrs3', launcherInBin: true });
    const okBin = checkInstallPath(binForm.root, 'mrs3');
    check('linux check: the bin/ launcher form passes too (deb layout)', okBin.ok === true);
    const noLauncher = fakeIde('fake-lin3-nolaunch', { host: 'linux', flavor: 'mrs3', noLauncher: true });
    const miss = checkInstallPath(noLauncher.root, 'mrs3');
    check('linux check: no launcher -> "no-launcher" (named mounriver-studio 3)', !miss.ok && miss.problem === 'no-launcher');
    const winTreeOnLinux = inst2; // a win32-layer tree is not a Linux install
    const foreign = checkInstallPath(winTreeOnLinux.root, 'mrs2');
    check('linux check: a Windows-layer tree is "not-install" here', !foreign.ok && foreign.problem === 'not-install');
    check(
      'conventional: linux mrs3 is the .deb prefix, mrs2 has none',
      conventionalInstalls().mrs3[0] === '/usr/share/MRS3/MRS-linux-x64' && conventionalInstalls().mrs2.length === 0
    );

    // arch gate (linux): a gcc claiming another CPU rejects the install
    const badArch = fakeIde('fake-lin-badarch', { host: 'linux', flavor: 'mrs3', gcc: OTHER_ARCH });
    const rejected = checkInstallPath(badArch.root, 'mrs3');
    check(
      'linux arch: binaries for another CPU -> "wrong-arch" + the found arch',
      !rejected.ok && rejected.problem === 'wrong-arch' && rejected.foundArch === OTHER_ARCH
    );
    const goodArch = fakeIde('fake-lin-goodarch', { host: 'linux', flavor: 'mrs3', gcc: HOST_ARCH });
    const accepted = checkInstallPath(goodArch.root, 'mrs3');
    check('linux arch: matching binaries pass', accepted.ok === true);
    // MIXED-ARCH package (mac V2.4 shape: GCC8 x86_64 + GCC12/15 arm64): the
    // startup gate passes when AT LEAST ONE toolchain matches, in any order
    const mixedA = fakeIde('fake-lin-mixed-a', { host: 'linux', flavor: 'mrs3', gcc: OTHER_ARCH, gcc2: HOST_ARCH });
    check('mixed: passes when the SECOND toolchain matches (order-independent)', checkInstallPath(mixedA.root, 'mrs3').ok === true);
    const mixedB = fakeIde('fake-lin-mixed-b', { host: 'linux', flavor: 'mrs3', gcc: HOST_ARCH, gcc2: OTHER_ARCH });
    check('mixed: passes when the FIRST toolchain matches', checkInstallPath(mixedB.root, 'mrs3').ok === true);
  }

  // ============ macOS host layouts ============
  setHostPlatformForTests('darwin');
  {
    const mac3 = fakeIde('fake-mac3', { host: 'darwin', flavor: 'mrs3' });
    const f = detectFlavor(mac3.root);
    check('darwin flavor: product.json inside Contents decides', f.flavor === 'mrs3' && f.label === 'MounRiver Studio 3');
    const ok = checkInstallPath(mac3.root, 'mrs3');
    check('darwin check: the .app bundle passes', ok.ok === true && ok.install.root === mac3.root);
    const contentsForm = checkInstallPath(path.join(mac3.root, 'Contents'), 'mrs3');
    check('darwin check: the Contents dir is accepted too', contentsForm.ok === true);
    check(
      'darwin build: no .exe suffix anywhere, link utility absent',
      ok.ok && ok.install.openocdExe.endsWith('openocd') && ok.install.linkUtilityExe === '' && ok.install.makeBin.endsWith('bin')
    );
    const wrongGen = checkInstallPath(mac3.root, 'mrs2');
    check('darwin check: wrong generation still detected (product.json)', !wrongGen.ok && wrongGen.problem === 'wrong-generation');
    check(
      'conventional: darwin mrs3 is /Applications, mrs2 has none',
      conventionalInstalls().mrs3[0] === '/Applications/MounRiver Studio 3.app' && conventionalInstalls().mrs2.length === 0
    );
    // the arch story of the Intel Mac: the arm64-only macOS IDE must reject
    const badArch = fakeIde('fake-mac-badarch', { host: 'darwin', flavor: 'mrs3', gcc: OTHER_ARCH });
    const rejected = checkInstallPath(badArch.root, 'mrs3');
    check(
      'darwin arch: an arm64 IDE on an x64 host -> "wrong-arch"',
      !rejected.ok && rejected.problem === 'wrong-arch' && rejected.foundArch === OTHER_ARCH
    );
    const goodArch = fakeIde('fake-mac-goodarch', { host: 'darwin', flavor: 'mrs3', gcc: HOST_ARCH });
    check('darwin arch: matching binaries pass', checkInstallPath(goodArch.root, 'mrs3').ok === true);
    // the mac V2.4 mixed-arch shape on Apple Silicon: startup passes (GCC12/15
    // are native), and ALL-mismatch still rejects (an Intel-only tree on arm64)
    const mixed = fakeIde('fake-mac-mixed', { host: 'darwin', flavor: 'mrs3', gcc: OTHER_ARCH, gcc2: HOST_ARCH });
    check('mixed(darwin): the mac-V2.4 shape passes startup on Apple Silicon', checkInstallPath(mixed.root, 'mrs3').ok === true);
    const allBad = fakeIde('fake-mac-allbad', { host: 'darwin', flavor: 'mrs3', gcc: OTHER_ARCH, gcc2: OTHER_ARCH });
    const allBadCheck = checkInstallPath(allBad.root, 'mrs3');
    check('mixed(darwin): ALL toolchains mismatching still rejects', !allBadCheck.ok && allBadCheck.problem === 'wrong-arch');
  }

  // selection-time gate: the toolchain the project ACTUALLY selects is judged
  // per toolchain (toolchainArchProblem) — mixed packages pass startup via
  // their native toolchains; a mismatched selection fails at build time
  {
    setHostPlatformForTests('linux'); // the fixtures below are linux-shaped
    const good = fakeIde('fake-lin-archsel-good', { host: 'linux', flavor: 'mrs3', gcc: HOST_ARCH });
    const tcGood = checkInstallPath(good.root, 'mrs3').install.toolchains[0];
    check('archsel: a matching toolchain passes the selection gate', toolchainArchProblem(tcGood, 'linux') === null);
    const bad = fakeIde('fake-lin-archsel-bad', { host: 'linux', flavor: 'mrs3', gcc: OTHER_ARCH, gcc2: HOST_ARCH });
    // the MIXED package passes startup; toolchains[0] (GCC12) is the mismatched
    // one — exactly the selection the gate exists to catch
    const tcBad = checkInstallPath(bad.root, 'mrs3').install.toolchains[0];
    const p = toolchainArchProblem(tcBad, 'linux');
    check(
      'archsel: a mismatched selection reports toolchain / found arch / host arch',
      !!p && p.toolchain === 'GCC12' && p.foundArch === OTHER_ARCH && p.hostArch === process.arch
    );
    check('archsel: the selection gate is a no-op on win32', toolchainArchProblem(tcBad, 'win32') === null);
  }

  // ============ standalone toolchain roots ============
  setHostPlatformForTests('linux');
  {
    const tcRoot = fakeStandalone('fake-tc', { gcc: HOST_ARCH });
    const ok = checkToolchainPath(tcRoot);
    check('standalone: a genuine toolchain root passes', ok.ok === true && ok.install.kind === 'toolchain');
    check('standalone: flavour is mrs2-generation with the standalone label', ok.ok && ok.install.flavor === 'mrs2' && ok.install.label === STANDALONE_LABEL);
    check(
      'standalone: openocd from OpenOCD/OpenOCD/bin, makeBin empty, resourcesDir = root',
      ok.ok && ok.install.openocdExe.endsWith('openocd') && ok.install.makeBin === '' && ok.install.resourcesDir === tcRoot
    );
    check(
      'standalone: the manifest resolves the gcc (no .exe suffix)',
      ok.ok && ok.install.toolchains.length === 1 && ok.install.toolchains[0].compilerC.endsWith('riscv-none-embed-gcc')
    );
    const noTc = checkToolchainPath(path.join(tcRoot, 'OpenOCD'));
    check('standalone: a random dir -> "not-toolchain"', !noTc.ok && noTc.problem === 'not-toolchain');
    const missing = checkToolchainPath(MISSING);
    check('standalone: missing -> "missing"', !missing.ok && missing.problem === 'missing');
    const badArch = fakeStandalone('fake-tc-badarch', { gcc: OTHER_ARCH });
    const rejected = checkToolchainPath(badArch);
    check('standalone: wrong-CPU binaries -> "wrong-arch"', !rejected.ok && rejected.problem === 'wrong-arch' && rejected.foundArch === OTHER_ARCH);
    const noGcc = fakeStandalone('fake-tc-nogcc');
    fs.rmSync(path.join(noGcc, 'Toolchain', 'RISC-V Embedded GCC', 'bin', 'riscv-none-embed-gcc'));
    const empty = checkToolchainPath(noGcc);
    check('standalone: manifest with no resolvable RISC-V gcc -> "not-toolchain"', !empty.ok && empty.problem === 'not-toolchain');
  }

  // ============ installLauncherPath (0.3.0 "open with MRS") ============
  {
    setHostPlatformForTests('win32');
    const w3 = fakeIde('fake-l-win3', { host: 'win32', flavor: 'mrs3' });
    check(
      'launcher: win mrs3 resolves to the root exe',
      installLauncherPath({ root: w3.root, kind: 'ide', flavor: 'mrs3' }) === path.join(w3.root, 'MounRiver Studio 3.exe')
    );
    check('launcher: toolchain-only install resolves to empty', installLauncherPath({ root: w3.root, kind: 'toolchain', flavor: 'mrs3' }) === '');
    check('launcher: missing launcher -> empty', installLauncherPath({ root: path.join(ROOT, 'none-win'), kind: 'ide', flavor: 'mrs2' }) === '');

    setHostPlatformForTests('linux');
    const l3 = fakeIde('fake-l-lin3', { host: 'linux', flavor: 'mrs3', launcherInBin: true });
    check(
      'launcher: linux .deb launcher resolves in bin/ (name keeps the space)',
      installLauncherPath({ root: l3.root, kind: 'ide', flavor: 'mrs3' }) === path.join(l3.root, 'bin', 'mounriver-studio 3')
    );
    const l2 = fakeIde('fake-l-lin2', { host: 'linux', flavor: 'mrs2' });
    check(
      'launcher: linux root-form launcher resolves',
      installLauncherPath({ root: l2.root, kind: 'ide', flavor: 'mrs2' }) === path.join(l2.root, 'mounriver-studio 2')
    );

    setHostPlatformForTests('darwin');
    const d3 = fakeIde('fake-l-mac3', { host: 'darwin', flavor: 'mrs3' });
    check(
      'launcher: darwin resolves Contents/MacOS/Electron',
      installLauncherPath({ root: d3.root, kind: 'ide', flavor: 'mrs3' }) === path.join(d3.root, 'Contents', 'MacOS', 'Electron')
    );

    // the project-open contract: TWO separate argv elements `-m <abs .wvproj>`
    // — the installers' shell-context form (install-openwith.bat). The
    // extension's internal `-m=<path>` equals-form is NOT equivalent on a
    // real desktop: window titled after the project but workspace EMPTY
    // (explorer blank + getProjectProperties JSON.parse(undefined) crash,
    // 2026-11-12 real-desktop evidence).
    const args = mrsOpenProjectArgs(path.join(w3.root, 'Demo.wvproj'));
    check(
      'open args: -m and the abs .wvproj as two separate arguments',
      args.length === 2 && args[0] === '-m' && args[1] === path.join(w3.root, 'Demo.wvproj')
    );
    check('open args: never the equals form', !args.some((a) => a.startsWith('-m=')));

    // real-argv probe: MRS refuses a RELATIVE .wvproj ("not absolute", user
    // report 2026-11-12), so the ABSOLUTE path is passed with embedded
    // quotes — this probe proves it arrives as ONE token even with spaces.
    if (process.platform === 'win32') {
      const { spawnSync } = require('child_process');
      const workDir = path.join(ROOT, 'work dir with spaces');
      const spaced = path.join(workDir, 'demo.wvproj');
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(spaced, '');
      const argv = mrsWindowsLaunchArgv(process.execPath, spaced, workDir);
      check('open args: wrapper is powershell -EncodedCommand (quote-safe channel)', argv[0] === 'powershell.exe' && argv.includes('-EncodedCommand'));
      // decode the base64 UTF-16LE script and lock the REAL contract text
      const script = Buffer.from(argv[argv.length - 1], 'base64').toString('utf16le');
      check(
        'open args: decoded script carries the ABSOLUTE .wvproj (quoted) — MRS rejects relative paths',
        script.includes(`-WorkingDirectory '${workDir}'`) && script.includes(`-ArgumentList '-m','"${spaced}"'`)
      );
      // runtime delivery: same Start-Process shape targeting a cmd echo probe
      // (the spaced absolute path must reach the child as ONE argument)
      const probeDir = path.join(ROOT, 'argvprobe');
      fs.mkdirSync(probeDir, { recursive: true });
      const probeCmd = path.join(probeDir, 'probe.cmd');
      const outFile = path.join(probeDir, 'argv.json');
      fs.writeFileSync(probeCmd, `@echo %1^|%~2 > "${outFile}"\r\n`);
      const probeScript =
        `Start-Process -FilePath 'cmd.exe' -WorkingDirectory '${workDir}' -ArgumentList '/c','${probeCmd}','-m','"${spaced}"'`;
      const enc = Buffer.from(probeScript, 'utf16le').toString('base64');
      fs.rmSync(outFile, { force: true });
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
        encoding: 'utf-8',
        timeout: 60000,
      });
      // Start-Process is async (it reports the LAUNCH, not the completion) —
      // wait for the probe's output file to appear before asserting
      let delivered = '';
      for (let i = 0; i < 40 && !fs.existsSync(outFile); i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
      if (fs.existsSync(outFile)) delivered = fs.readFileSync(outFile, 'utf-8').trim();
      check(
        'open args: Start-Process delivers the spaced ABSOLUTE path as one argv token',
        delivered === `-m|${spaced}`
      );
    }

    // platform split (round-11 P3-1 + 2026-11-12 fix): BOTH platforms pass
    // the absolute .wvproj; the Windows wrapper embeds quotes so even a
    // space-containing file name is no longer refused. The helper is pure,
    // so every platform is testable on any host.
    {
      const spacedProject = path.join(w3.root, 'my demo.wvproj');
      const win = mrsLaunchSpec('win32', 'C:/MRS/MounRiver Studio 2.exe', spacedProject, w3.root);
      const winScript = Buffer.from(win.argv[win.argv.length - 1], 'base64').toString('utf16le');
      check(
        'launch spec: win32 passes the spaced absolute .wvproj as a quoted argument',
        win.argv[0] === 'powershell.exe' && winScript.includes(`-ArgumentList '-m','"${spacedProject}"'`)
      );
      const linux = mrsLaunchSpec('linux', '/opt/MRS/mounriver-studio2', spacedProject, w3.root);
      check(
        'launch spec: POSIX passes the space-containing absolute .wvproj via sh',
        linux.argv[0] === 'sh' && linux.argv.includes(spacedProject) && linux.argv.includes('/opt/MRS/mounriver-studio2')
      );
      // 2026-11-16 Linux fix: the .deb's own desktop entry launches through
      // beforeinstall/load.sh, which ALWAYS appends --no-sandbox — without it
      // a root session (or a sandbox-less environment) never opens a window
      check('launch spec: linux appends --no-sandbox (official load.sh form)', linux.argv.includes('--no-sandbox') && linux.argv[linux.argv.length - 1] === '--no-sandbox');
      // 2026-11-17 redesign: five detached wrapper forms (nohup/setsid/env -i
      // variants) all died silently inside the task while the IDENTICAL
      // command from a desktop terminal opened the IDE — so POSIX goes
      // FOREGROUND: the task process IS the IDE (sh execs the launcher),
      // cwd=$HOME. Round-42 P3: the environment keeps the WHOLE desktop
      // session (XAUTHORITY / WAYLAND_DISPLAY / TMPDIR / XDG_* / DBUS pass
      // through) and strips only the ELECTRON_* / VSCODE_* poison PREFIXES
      // via an unset loop over `env | grep -oE`.
      const linuxScript = linux.argv[2];
      check(
        'launch spec: linux goes foreground via exec with poison-prefix unset',
        /for v in \$\(env \| grep -oE "\^\(ELECTRON_\|VSCODE_\)\[A-Za-z0-9_\]\*"\); do unset "\$v"; done; exec "\$1"/.test(linuxScript) &&
          !/nohup|setsid|mktemp|env -i|&\s*$/.test(linuxScript)
      );
      check('launch spec: linux GUI still gets --no-sandbox in the exec args', linux.argv.includes('--no-sandbox') && linux.argv[linux.argv.length - 1] === '--no-sandbox');
      const darwin = mrsLaunchSpec('darwin', '/Applications/MRS.app/Contents/MacOS/Electron', spacedProject, w3.root);
      check('launch spec: POSIX cwd is $HOME (the proven working manual form)', linux.cwd === require('os').homedir() && darwin.cwd === require('os').homedir());
      check('launch spec: darwin also uses the quoted POSIX form', darwin.argv.includes(spacedProject));
      check('launch spec: darwin does NOT get --no-sandbox (no desktop-load.sh twin)', !darwin.argv.includes('--no-sandbox'));
      check('launch spec: win32 keeps the project root as -WorkingDirectory', win.cwd === w3.root);
      const plain = mrsLaunchSpec('win32', 'C:/MRS/MRS2.exe', path.join(w3.root, 'demo.wvproj'), w3.root);
      check('launch spec: win32 plain path uses the encoded PS wrapper', plain.argv[0] === 'powershell.exe');
    }

    // 2026-11-16 Linux fix: the extension host env poisons the spawned GUI
    // (ELECTRON_RUN_AS_NODE -> plain Node, no window; VSCODE_IPC_HOOK ->
    // talks to THIS VSCode). The GUI env drops both families and, unlike the
    // silent-build env, must NOT set VSCODE_PORTABLE (the GUI opens with
    // MRS's own profile).
    {
      const env = mrsGuiEnv({ PATH: '/usr/bin', HOME: '/root', ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', VSCODE_IPC_HOOK: '/tmp/vscode.sock', VSCODE_PORTABLE: '/old' });
      check('gui env: ELECTRON_* family dropped', env.ELECTRON_RUN_AS_NODE === undefined && env.ELECTRON_NO_ATTACH_CONSOLE === undefined);
      check('gui env: VSCODE_* family dropped', env.VSCODE_IPC_HOOK === undefined && env.VSCODE_PORTABLE === undefined);
      check('gui env: ordinary vars kept, no portable override', env.PATH === '/usr/bin' && env.HOME === '/root' && !('VSCODE_PORTABLE' in env));
      check('gui env: never introduces VSCODE_PORTABLE', !Object.keys(env).some((k) => k.startsWith('VSCODE_') || k.startsWith('ELECTRON_')));
    }
  }

  // ============ selectInstall: the three-candidate policy ============
  setHostPlatformForTests('win32');
  // exe: true — this host is win32, where only the .exe spelling is executable
  const tcWin = fakeStandalone('fake-tc-sel', { exe: true, gcc: HOST_ARCH });
  {
    const only2 = selectInstall({ mrs2Path: inst2.root }, HERM);
    check(
      'select: a valid MRS2 path activates MRS2, nothing flagged',
      !!only2.install && only2.install.flavor === 'mrs2' && !only2.bothValid &&
        only2.failedFields.length === 0 && only2.pinnedFellBack === undefined && !only2.notConfigured
    );
    const only3 = selectInstall({ mrs3Path: inst3.root }, HERM);
    check('select: a valid MRS3 path activates MRS3', !!only3.install && only3.install.flavor === 'mrs3');
    const onlyTc = selectInstall({ toolchainPath: tcWin }, HERM);
    check('select: a standalone root alone activates the toolchain', !!onlyTc.install && onlyTc.install.kind === 'toolchain');
    check('select: ... its check is named toolchainOnlyPath', onlyTc.checks[0].field === 'toolchainOnlyPath');

    const mixed = selectInstall({ mrs2Path: MISSING, mrs3Path: inst3.root }, HERM);
    check('select: valid + invalid -> the valid install is used', !!mixed.install && mixed.install.flavor === 'mrs3');
    check(
      'select: ... the failing field and its reason are reported',
      mixed.failedFields.length === 1 && mixed.failedFields[0].field === 'mrs2InstallPath' && mixed.failedFields[0].problem === 'missing'
    );
    check('select: ... and no adoption offer is made while a field resolves', mixed.detected === null);

    const both = selectInstall({ mrs2Path: inst2.root, mrs3Path: inst3.root }, HERM);
    check('select: auto with both valid -> MRS3 active', !!both.install && both.install.flavor === 'mrs3');
    check('select: auto with both valid -> bothValid reported', both.bothValid === true);
    check('select: auto with both valid -> labels for the note', both.mrs2Label === 'MounRiver Studio 2' && both.mrs3Label === 'MounRiver Studio 3');
    const pinned2 = selectInstall({ mrs2Path: inst2.root, mrs3Path: inst3.root, version: 'mrs2' }, HERM);
    check('select: version=mrs2 -> MRS2 active', !!pinned2.install && pinned2.install.flavor === 'mrs2');
    check('select: a satisfied preference never falls back', pinned2.pinnedFellBack === undefined && pinned2.bothValid === false);
    const pinned3 = selectInstall({ mrs2Path: inst2.root, mrs3Path: inst3.root, version: 'mrs3' }, HERM);
    check('select: version=mrs3 -> MRS3 active', !!pinned3.install && pinned3.install.flavor === 'mrs3');

    // the ranking with the standalone candidate
    const autoTc = selectInstall({ toolchainPath: tcWin, mrs2Path: inst2.root }, HERM);
    check('select: auto -> MRS2 IDE over the standalone toolchain', !!autoTc.install && autoTc.install.flavor === 'mrs2');
    const pin2Tc = selectInstall({ toolchainPath: tcWin, mrs3Path: inst3.root, version: 'mrs2' }, HERM);
    check('select: mrs2 pin -> the standalone toolchain over MRS3', !!pin2Tc.install && pin2Tc.install.kind === 'toolchain');
    check('select: ... and the fallback is reported', pin2Tc.pinnedFellBack === 'mrs2');
    const pin3Tc = selectInstall({ toolchainPath: tcWin, mrs2Path: inst2.root, version: 'mrs3' }, HERM);
    check('select: mrs3 pin -> MRS2 IDE (next in rank) over the toolchain', !!pin3Tc.install && pin3Tc.install.flavor === 'mrs2' && pin3Tc.pinnedFellBack === 'mrs3');

    const pref3by2 = selectInstall({ mrs2Path: inst2.root, mrs3Path: MISSING, version: 'mrs3' }, HERM);
    check('select: version=mrs3 with an invalid MRS3 value -> MRS2 used', !!pref3by2.install && pref3by2.install.flavor === 'mrs2');
    check('select: ... and the fallback is reported', pref3by2.pinnedFellBack === 'mrs3');
    check('select: ... with the invalid field still reported', pref3by2.failedFields.length === 1 && pref3by2.failedFields[0].field === 'mrs3InstallPath');
    const pref2by3 = selectInstall({ mrs2Path: MISSING, mrs3Path: inst3.root, version: 'mrs2' }, HERM);
    check('select: version=mrs2 with an invalid MRS2 value -> MRS3 used', !!pref2by3.install && pref2by3.install.flavor === 'mrs3' && pref2by3.pinnedFellBack === 'mrs2');

    const swapped = selectInstall({ mrs2Path: inst3.root, mrs3Path: inst2.root }, HERM);
    check('select: swapped values -> no active install', swapped.install === null);
    check('select: swapped values -> both fields flagged wrong-generation', swapped.failedFields.length === 2);
    check('select: swapped values -> swappedFields set for the swap action', swapped.swappedFields === true);
    check('select: swapped values -> path values exposed for that action', swapped.mrs2PathValue === inst3.root && swapped.mrs3PathValue === inst2.root);
    const wrongOne = selectInstall({ mrs2Path: inst3.root }, HERM);
    check('select: a single wrong-generation value is not a swap', wrongOne.swappedFields === false && wrongOne.install === null);

    const none = selectInstall({ mrs2Path: MISSING, mrs3Path: MISSING }, HERM);
    check('select: nothing valid -> no active install', none.install === null);
    check('select: nothing valid -> both fields reported', none.failedFields.length === 2 && none.notConfigured === false);
    check('select: nothing valid + no convention -> nothing to offer', none.detected === null);

    const offered = selectInstall({ mrs2Path: MISSING, mrs3Path: MISSING }, { mrs2: [MISSING], mrs3: [inst3.root] });
    check('select: ... the MRS3 convention is only OFFERED (detected)', offered.install === null && !!offered.detected && offered.detected.flavor === 'mrs3');
    const offered2 = selectInstall({ mrs2Path: MISSING, mrs3Path: MISSING }, { mrs2: [inst2.root], mrs3: [inst3.root] });
    check('select: ... the scan keeps MRS2 first for the offer', !!offered2.detected && offered2.detected.flavor === 'mrs2');

    // ZERO-CONFIG: with every field empty the conventional locations are
    // validated and ADOPTED directly (marked fromDefault — not a user choice)
    const zero = selectInstall({}, { mrs2: [inst2.root], mrs3: [inst3.root] });
    check(
      'select: zero-config adopts the conventional installs (no detected limbo)',
      !!zero.install && zero.install.flavor === 'mrs3' && zero.notConfigured === false && zero.bothValid === true
    );
    check(
      'select: ... the adopted candidates are marked fromDefault',
      zero.checks.length === 2 && zero.checks.every((c) => c.fromDefault === true && c.ok)
    );
    const zeroEmpty = selectInstall({}, HERM);
    check('select: zero-config with nothing anywhere -> notConfigured', zeroEmpty.install === null && zeroEmpty.notConfigured === true && zeroEmpty.failedFields.length === 0);

    const trimmed = selectInstall({ mrs2Path: '  ' + inst2.root + '  ' }, HERM);
    check('select: configured paths are trimmed', !!trimmed.install && trimmed.install.flavor === 'mrs2');

    const byDefault = selectInstall({ mrs2Path: MISSING, mrs2Default: MISSING, mrs3Path: inst3.root }, HERM);
    check('select: a failing schema-default value is marked as such', byDefault.failedFields[0].fromDefault === true);
    const userValue = selectInstall({ mrs2Path: MISSING, mrs2Default: inst2.root, mrs3Path: inst3.root }, HERM);
    check('select: a user value that fails is not a default', userValue.failedFields[0].fromDefault === false);

    check(
      'defaults: the Windows conventional lists are unchanged',
      MRS2_DEFAULT_PATHS[0].includes('MounRiver_Studio2') && MRS3_DEFAULT_PATHS[0].includes('MounRiver_Studio3')
    );
    // 0.3.6: D-drive conventional locations appended AFTER the C: entries
    // (C: keeps precedence when both exist)
    check(
      'defaults: D-drive conventional locations appended (root + win32 layer)',
      MRS2_DEFAULT_PATHS[2] === 'D:\\MounRiver\\MounRiver_Studio2' &&
        MRS2_DEFAULT_PATHS[3].endsWith('resources\\app\\resources\\win32') &&
        MRS3_DEFAULT_PATHS[2] === 'D:\\MounRiver\\MounRiver_Studio3' &&
        MRS3_DEFAULT_PATHS[3].endsWith('resources\\app\\resources\\win32')
    );
  }

  // ============ MRS 3.1.0 vs MRS 3.2.0 automatic version & layout detection ============
  {
    const {
      parseMrsVersion,
      isMrsVersionAtLeast,
      resolveWchComponentDir,
      resolvesToInstallRoot,
      selectToolchain,
      findMissingRequestedToolchain,
    } = require('../out/core/toolchain.js');
    const { resolveMrsTools } = require('../out/core/mrsTools.js');
    const { resolveCommLib } = require('../out/core/wlinkBridge.js');
    const { wchlinkFirmwareCfgPath } = require('../out/core/wlink.js');
    const { resolveWchLinkDll } = require('../out/core/wlinkDevices.js');
    const { chipDbRoot } = require('../out/core/chipdb.js');
    const { sdkRoot } = require('../out/core/newProject.js');
    const { findSvdFile } = require('../out/core/debugConfig.js');

    check(
      'version helpers: parseMrsVersion & isMrsVersionAtLeast distinguish 3.1.0 vs 3.2.0',
      JSON.stringify(parseMrsVersion('3.2.0')) === '[3,2,0]' &&
        isMrsVersionAtLeast('3.2.0', 3, 2, 0) === true &&
        isMrsVersionAtLeast('3.2.1', 3, 2, 0) === true &&
        isMrsVersionAtLeast('3.1.0', 3, 2, 0) === false &&
        isMrsVersionAtLeast('2.5.0', 3, 2, 0) === false &&
        isMrsVersionAtLeast(undefined, 3, 2, 0) === false
    );

    // 1. Windows MRS 3.1.0 classic layout
    setHostPlatformForTests('win32');
    const mrs31 = inside(ROOT, 'fake-mrs310');
    const app31 = inside(mrs31, path.join('resources', 'app'));
    const res31 = inside(app31, path.join('resources', 'win32'));
    const wch31 = inside(res31, path.join('components', 'WCH'));
    fs.mkdirSync(inside(app31, path.join('extensions', 'mrs-team.mrs-vscode', 'update')), { recursive: true });
    fs.writeFileSync(inside(app31, 'product.json'), JSON.stringify({ nameShort: 'MounRiver Studio 3', mrsVersion: '3.0.0' }));
    fs.writeFileSync(inside(app31, path.join('extensions', 'mrs-team.mrs-vscode', 'update', 'version.txt')), JSON.stringify({ version: '3.1.0' }));
    fs.writeFileSync(inside(mrs31, 'MounRiver Studio 3.exe'), '');
    fs.mkdirSync(wch31, { recursive: true });
    fs.writeFileSync(inside(wch31, 'manifest.json'), JSON.stringify({ version: '1.0', components: [{ id: 'OpenOCD', path: './OpenOCD' }] }));
    const put31 = (rel, content = '') => {
      const f = inside(res31, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
    };
    put31('others/Build_Tools/Make/bin/make.exe');
    put31('others/HexBinStudio/HexBinStudio.exe');
    put31('others/COMTransmit/COMTransmit.exe');
    put31('components/WCH/Others/SWDTool/default/WCH-LinkUtility.exe');
    put31('components/WCH/Others/WCHISPTool/default/WchIspStudio.exe');
    put31('components/WCH/Others/WCHTouchKeyTool/default/WCHTouchKeyTool.exe');
    put31('components/WCH/Others/WCHGUIDesigner/default/WCHGUIDesigner.exe');
    put31('components/WCH/Others/WCHToolKit/default/WCHToolKit.exe');
    put31('components/WCH/Others/CommunicationLib/default/load.wcfg', 'mcudll=McuCompilerDll.dll\nlibdll=libusb-1.0.dll\n');
    put31('components/WCH/Others/CommunicationLib/default/McuCompilerDll.dll');
    put31('components/WCH/Others/Firmware_Link/default/wchlink.wcfg', '[Default]\n');

    const chk31 = checkInstallPath(mrs31, 'mrs3');
    const tools31 = chk31.install ? resolveMrsTools(chk31.install) : null;
    const comm31 = chk31.install ? resolveCommLib(chk31.install, 'win32') : null;
    const wcfg31 = chk31.install ? wchlinkFirmwareCfgPath(chk31.install) : '';
    check(
      'MRS 3.1.0 (win32): detects version=3.1.0 layout=classic, launcher at root, tools/CommLib/Firmware_Link under Others/',
      chk31.ok &&
        chk31.install.mrsVersion === '3.1.0' &&
        chk31.install.layout === 'classic' &&
        chk31.install.ideRoot === mrs31 &&
        installLauncherPath(chk31.install) === path.join(mrs31, 'MounRiver Studio 3.exe') &&
        !!tools31?.linkUtility &&
        tools31.linkUtility.includes(path.join('Others', 'SWDTool')) &&
        !!tools31.ispStudio &&
        !!tools31.hexBinStudio &&
        !!tools31.comTransmit &&
        !!tools31.wchToolKit &&
        !!comm31 &&
        comm31.dir.includes(path.join('Others', 'CommunicationLib')) &&
        wcfg31.includes(path.join('Others', 'Firmware_Link'))
    );

    // 2. Windows MRS 3.2.0 split layout (IDE/ + MRSResources/ + registry.json + flat components + status=-2 toolchains)
    const mrs32 = inside(ROOT, 'fake-mrs320');
    const ide32 = inside(mrs32, 'IDE');
    const app32 = inside(ide32, path.join('resources', 'app'));
    const appRes32 = inside(app32, path.join('resources', 'win32'));
    const extRes32 = inside(mrs32, 'MRSResources');
    const wch32 = inside(extRes32, path.join('components', 'WCH'));
    fs.mkdirSync(inside(app32, path.join('extensions', 'mrs-team.mrs-vscode', 'update')), { recursive: true });
    fs.writeFileSync(inside(app32, 'product.json'), JSON.stringify({ nameShort: 'MounRiver Studio 3', mrsVersion: '3.0.0' }));
    fs.writeFileSync(inside(app32, path.join('extensions', 'mrs-team.mrs-vscode', 'update', 'version.txt')), JSON.stringify({ version: '3.2.0', date: '2026/12/29' }));
    fs.writeFileSync(inside(ide32, 'MounRiver Studio 3.exe'), '');
    fs.writeFileSync(
      inside(ide32, 'registry.json'),
      JSON.stringify({ components_folder: 'components', extension_folder: 'builtIn', external_resources_path: extRes32.replace(/\\/g, '/') })
    );
    fs.mkdirSync(wch32, { recursive: true });
    fs.writeFileSync(
      inside(wch32, 'manifest.json'),
      JSON.stringify({
        version: '1.0',
        components: [
          { id: 'OpenOCD', path: './OpenOCD' },
          { id: 'SDK', path: './SDK' },
          { id: 'Toolchain', path: './Toolchain' },
          { id: 'CommunicationLib', path: './CommunicationLib' },
          { id: 'Firmware_Link', path: './Firmware_Link' },
          { id: 'LinkUtility', path: './LinkUtility' },
          { id: 'ISPTool', path: './ISPTool' },
          { id: 'WCHToolKit', path: './WCHToolKit' },
          { id: 'WCHGUIDesigner', path: './WCHGUIDesigner' },
          { id: 'WCHTouchKeyTool', path: './WCHTouchKeyTool' },
        ],
      })
    );
    const put32App = (rel, content = '') => {
      const f = inside(appRes32, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
    };
    const put32Wch = (rel, content = '') => {
      const f = inside(wch32, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
    };
    put32App('others/Build_Tools/Make/bin/make.exe');
    put32App('others/HexBinStudio/HexBinStudio.exe');
    put32App('others/LinkDrv/WCHLink/WCHLinkDll.dll');
    put32Wch('OpenOCD/OpenOCD/bin/openocd.exe');
    put32Wch('OpenOCD/OpenOCD/bin/wch-riscv.cfg');
    put32Wch('LinkUtility/default/WCH-LinkUtility.exe');
    put32Wch('ISPTool/default/WchIspStudio.exe');
    put32Wch('WCHTouchKeyTool/default/WCHTouchKeyTool.exe');
    put32Wch('WCHGUIDesigner/default/WCHGUIDesigner.exe');
    put32Wch('WCHToolKit/default/WCHToolKit.exe');
    put32Wch('CommunicationLib/default/load.wcfg', 'mcudll=McuCompilerDll.dll\nlibdll=libusb-1.0.dll\n');
    put32Wch('CommunicationLib/default/McuCompilerDll.dll');
    put32Wch('CommunicationLib/default/WCHLinkDll64.dll');
    put32Wch('Firmware_Link/default/wchlink.wcfg', '[Default]\nCH32V307Ver=44\n');
    put32Wch('SDK/default/RISC-V/CH32V307/NoneOS/CH32V307xx.svd', '<device/>');
    put32Wch('SDK/default/RISC-V/CH32V307/NoneOS/CH32V307-flash.json', JSON.stringify({ type: 'CH32V30x', id: 6 }));
    put32Wch('Toolchain/RISC-V Embedded GCC15/bin/riscv32-wch-elf-gcc.exe');
    // optional 3.2.0 toolchains may exist as empty skeletons (bin/ pre-created,
    // no compiler binary): status<0 must still count as NOT installed
    put32Wch('Toolchain/RISC-V Embedded GCC12/bin/.keep');
    put32Wch('Toolchain/RISC-V Embedded GCC/bin/.keep');
    put32Wch(
      'Toolchain/sub_manifest.json',
      JSON.stringify({
        details: [
          { name: 'GCC15', type: 'RISC-V', status: 2, path: './RISC-V Embedded GCC15', other_tool_dir: 'bin', other_tool_prefix: 'riscv32-wch-elf-', compiler_c_executable: { folder: './bin', name: 'riscv32-wch-elf-gcc' } },
          { name: 'GCC12', type: 'RISC-V', status: -2, path: './RISC-V Embedded GCC12', other_tool_dir: 'bin', other_tool_prefix: 'riscv-wch-elf-', compiler_c_executable: { folder: './bin', name: 'riscv-wch-elf-gcc' } },
          { name: 'GCC8', type: 'RISC-V', status: -2, path: './RISC-V Embedded GCC', other_tool_dir: 'bin', other_tool_prefix: 'riscv-none-embed-', compiler_c_executable: { folder: './bin', name: 'riscv-none-embed-gcc' } },
        ],
      })
    );

    const chk32 = checkInstallPath(mrs32, 'mrs3');
    const i32 = chk32.install;
    const extWchApp = inside(ROOT, 'fake-wch-cn-app');
    fs.mkdirSync(inside(extWchApp, 'COMTransmit_v1'), { recursive: true });
    fs.writeFileSync(inside(extWchApp, path.join('COMTransmit_v1', 'COMTransmit.exe')), '');
    const tools32 = i32 ? resolveMrsTools(i32, { externalAppBase: extWchApp }) : null;
    const comm32 = i32 ? resolveCommLib(i32, 'win32') : null;
    const wcfg32 = i32 ? wchlinkFirmwareCfgPath(i32) : '';
    const dll32 = i32 ? resolveWchLinkDll(i32) : null;
    const svd32 = i32 ? findSvdFile(i32, 'CH32V307', 'CH32V307VCT6', 'CH32V30x') : undefined;
    const picked32ForGcc12Proj = i32 ? selectToolchain(i32, 'auto', '12', 'riscv-wch-elf-') : null;
    check(
      'MRS 3.2.0 (win32): detects version=3.2.0 layout=mrs3.2, IDE launcher, split MRSResources, flat tools/CommLib/Firmware_Link/SDK/SVD, skips status=-2 GCC8/GCC12',
      chk32.ok &&
        i32.root === mrs32 &&
        i32.ideRoot === ide32 &&
        i32.resourcesDir === extRes32 &&
        i32.appResourcesDir === appRes32 &&
        i32.mrsVersion === '3.2.0' &&
        i32.layout === 'mrs3.2' &&
        installLauncherPath(i32) === path.join(ide32, 'MounRiver Studio 3.exe') &&
        i32.makeBin === path.join(appRes32, 'others', 'Build_Tools', 'Make', 'bin') &&
        i32.linkUtilityExe === path.join(wch32, 'LinkUtility', 'default', 'WCH-LinkUtility.exe') &&
        !!tools32?.linkUtility &&
        !!tools32.ispStudio &&
        tools32.ispStudio.endsWith(path.join('ISPTool', 'default', 'WchIspStudio.exe')) &&
        !!tools32.touchkeyTool &&
        !!tools32.uiDesigner &&
        !!tools32.hexBinStudio &&
        !!tools32.wchToolKit &&
        tools32.comTransmit.endsWith(path.join('COMTransmit_v1', 'COMTransmit.exe')) &&
        !!comm32 &&
        comm32.dir === path.join(wch32, 'CommunicationLib', 'default') &&
        wcfg32 === path.join(wch32, 'Firmware_Link', 'default', 'wchlink.wcfg') &&
        !!dll32 &&
        chipDbRoot(i32) === path.join(wch32, 'SDK', 'default') &&
        sdkRoot(i32) === path.join(wch32, 'SDK', 'default') &&
        svd32 === path.join(wch32, 'SDK', 'default', 'RISC-V', 'CH32V307', 'NoneOS', 'CH32V307xx.svd') &&
        i32.toolchains.map((t) => t.name).join(',') === 'GCC15' &&
        picked32ForGcc12Proj?.name === 'GCC15'
    );

    // 3. MRS 3.2.0 sub-path normalization: IDE/, MRSResources/, IDE/resources/app/resources/win32 all normalize to mrs32
    const chk32Ide = checkInstallPath(ide32, 'mrs3');
    const chk32Res = checkInstallPath(extRes32, 'mrs3');
    const chk32AppRes = checkInstallPath(appRes32, 'mrs3');
    check(
      'MRS 3.2.0 sub-paths (IDE/, MRSResources/, IDE/resources/app/resources/win32) all validate and normalize to top root',
      chk32Ide.ok &&
        chk32Ide.install.root === mrs32 &&
        chk32Res.ok &&
        chk32Res.install.root === mrs32 &&
        chk32AppRes.ok &&
        chk32AppRes.install.root === mrs32 &&
        resolvesToInstallRoot(ide32, mrs32) &&
        resolvesToInstallRoot(extRes32, mrs32) &&
        resolvesToInstallRoot(appRes32, mrs32)
    );

    // 4. Moved MRS 3.2.0 copy where registry.json still points to a non-existent old drive -> falls back to co-located MRSResources
    const moved32 = inside(ROOT, 'moved-mrs320');
    const movedIde = inside(moved32, 'IDE');
    const movedApp = inside(movedIde, path.join('resources', 'app'));
    const movedWch = inside(moved32, path.join('MRSResources', 'components', 'WCH'));
    fs.mkdirSync(movedApp, { recursive: true });
    fs.mkdirSync(movedWch, { recursive: true });
    fs.writeFileSync(inside(movedApp, 'product.json'), JSON.stringify({ nameShort: 'MounRiver Studio 3', mrsVersion: '3.0.0' }));
    fs.writeFileSync(inside(movedIde, 'MounRiver Studio 3.exe'), '');
    fs.writeFileSync(
      inside(movedIde, 'registry.json'),
      JSON.stringify({ components_folder: 'components', external_resources_path: 'Z:/DeletedDrive/MRSResources' })
    );
    fs.writeFileSync(inside(movedWch, 'manifest.json'), JSON.stringify({ version: '1.0', components: [{ id: 'LinkUtility', path: './LinkUtility' }] }));
    const chkMoved = checkInstallPath(moved32, 'mrs3');
    check(
      'MRS 3.2.0 moved/portable copy falls back to co-located MRSResources when registry.json target is gone',
      chkMoved.ok &&
        chkMoved.install.layout === 'mrs3.2' &&
        chkMoved.install.resourcesDir === inside(moved32, 'MRSResources') &&
        resolveWchComponentDir(chkMoved.install, 'LinkUtility') === path.join(movedWch, 'LinkUtility', 'default')
    );

    // 5. Linux MRS 3.2.0 (non-split resources/app/resources/linux, flat components/WCH/CommunicationLib & Firmware_Link)
    setHostPlatformForTests('linux');
    const lin32 = fakeIde('fake-mrs320-linux', { host: 'linux', flavor: 'mrs3' });
    const lin32App = inside(lin32.root, path.join('resources', 'app'));
    fs.mkdirSync(inside(lin32App, path.join('extensions', 'mrs-team.mrs-vscode', 'update')), { recursive: true });
    fs.writeFileSync(inside(lin32App, path.join('extensions', 'mrs-team.mrs-vscode', 'update', 'version.txt')), JSON.stringify({ version: '3.2.0' }));
    const lin32Wch = inside(lin32.res, path.join('components', 'WCH'));
    fs.writeFileSync(
      inside(lin32Wch, 'manifest.json'),
      JSON.stringify({ version: '1.0', components: [{ id: 'CommunicationLib', path: './CommunicationLib' }, { id: 'Firmware_Link', path: './Firmware_Link' }] })
    );
    fs.mkdirSync(inside(lin32Wch, path.join('CommunicationLib', 'default')), { recursive: true });
    fs.writeFileSync(inside(lin32Wch, path.join('CommunicationLib', 'default', 'libmcuupdate.so')), '');
    fs.mkdirSync(inside(lin32Wch, path.join('Firmware_Link', 'default')), { recursive: true });
    fs.writeFileSync(inside(lin32Wch, path.join('Firmware_Link', 'default', 'wchlink.wcfg')), '[Default]\n');
    const chkLin32 = checkInstallPath(lin32.root, 'mrs3');
    const linComm32 = chkLin32.install ? resolveCommLib(chkLin32.install, 'linux') : null;
    const linWcfg32 = chkLin32.install ? wchlinkFirmwareCfgPath(chkLin32.install) : '';
    check(
      'MRS 3.2.0 (linux): detects version=3.2.0 layout=mrs3.2 and resolves flat libmcuupdate.so & wchlink.wcfg',
      chkLin32.ok &&
        chkLin32.install.mrsVersion === '3.2.0' &&
        chkLin32.install.layout === 'mrs3.2' &&
        !!linComm32 &&
        linComm32.mcuDll === path.join(lin32Wch, 'CommunicationLib', 'default', 'libmcuupdate.so') &&
        linWcfg32 === path.join(lin32Wch, 'Firmware_Link', 'default', 'wchlink.wcfg')
    );

    // 6. MRS 3.2.0 custom components_folder + UTF-8 BOM registry + relative external path
    setHostPlatformForTests('win32');
    const mrs32Custom = inside(ROOT, 'fake-mrs320-custom');
    const ideC = inside(mrs32Custom, 'IDE');
    const appC = inside(ideC, 'resources/app');
    const appResC = inside(appC, 'resources/win32');
    const extC = inside(mrs32Custom, 'MRSResources');
    const wchC = inside(extC, 'wchcomp/WCH');
    fs.mkdirSync(inside(appC, 'extensions/mrs-team.mrs-vscode/update'), { recursive: true });
    fs.writeFileSync(inside(appC, 'product.json'), JSON.stringify({ nameShort: 'MounRiver Studio 3', mrsVersion: '3.0.0' }));
    fs.writeFileSync(inside(appC, 'extensions/mrs-team.mrs-vscode/update/version.txt'), JSON.stringify({ version: '3.2.0' }));
    fs.writeFileSync(inside(ideC, 'MounRiver Studio 3.exe'), '');
    fs.writeFileSync(
      inside(ideC, 'registry.json'),
      '\uFEFF' + JSON.stringify({ components_folder: 'wchcomp', external_resources_path: '../MRSResources' })
    );
    fs.mkdirSync(inside(appResC, 'others/Build_Tools/Make/bin'), { recursive: true });
    fs.writeFileSync(inside(appResC, 'others/Build_Tools/Make/bin/make.exe'), '');
    fs.mkdirSync(inside(wchC, 'OpenOCD/OpenOCD/bin'), { recursive: true });
    fs.writeFileSync(inside(wchC, 'OpenOCD/OpenOCD/bin/openocd.exe'), '');
    fs.writeFileSync(
      inside(wchC, 'manifest.json'),
      JSON.stringify({
        version: '1.0',
        components: [
          { id: 'OpenOCD', path: './OpenOCD' },
          { id: 'LinkUtility', path: './LinkUtility' },
          { id: 'CommunicationLib', path: './CommunicationLib' },
        ],
      })
    );
    fs.mkdirSync(inside(wchC, 'LinkUtility/default'), { recursive: true });
    fs.writeFileSync(inside(wchC, 'LinkUtility/default/WCH-LinkUtility.exe'), '');
    fs.mkdirSync(inside(wchC, 'CommunicationLib/default'), { recursive: true });
    fs.writeFileSync(inside(wchC, 'CommunicationLib/default/load.wcfg'), 'mcudll=McuCompilerDll.dll\nlibdll=libusb-1.0.dll\n');
    fs.writeFileSync(inside(wchC, 'CommunicationLib/default/McuCompilerDll.dll'), '');
    const chkC = checkInstallPath(mrs32Custom, 'mrs3');
    const chkCIde = checkInstallPath(ideC, 'mrs3');
    const chkCRes = checkInstallPath(extC, 'mrs3');
    const chkCApp = checkInstallPath(appResC, 'mrs3');
    const toolsC = chkC.install ? resolveMrsTools(chkC.install) : null;
    const commC = chkC.install ? resolveCommLib(chkC.install, 'win32') : null;
    check(
      'MRS 3.2.0 custom components_folder + BOM registry + relative external path: root/IDE/MRSResources/layer sub-paths normalize to one top root',
      chkC.ok &&
        chkC.install.root === mrs32Custom &&
        chkC.install.layout === 'mrs3.2' &&
        chkC.install.mrsVersion === '3.2.0' &&
        chkC.install.components === wchC &&
        chkCIde.ok &&
        chkCIde.install.root === mrs32Custom &&
        chkCRes.ok &&
        chkCRes.install.root === mrs32Custom &&
        chkCApp.ok &&
        chkCApp.install.root === mrs32Custom &&
        resolvesToInstallRoot(ideC, mrs32Custom) &&
        resolvesToInstallRoot(extC, mrs32Custom) &&
        resolvesToInstallRoot(appResC, mrs32Custom) &&
        !!toolsC?.linkUtility &&
        toolsC.linkUtility === inside(wchC, 'LinkUtility/default/WCH-LinkUtility.exe') &&
        !!commC &&
        commC.dir === inside(wchC, 'CommunicationLib/default')
    );

    // 7. external resources outside the install parent: every supported sub-path keeps the same root
    const mrs32Ext = inside(ROOT, 'fake-mrs320-ext');
    const ideE = inside(mrs32Ext, 'IDE');
    const appE = inside(ideE, 'resources/app');
    const appResE = inside(appE, 'resources/win32');
    const sharedE = inside(ROOT, 'fake-mrs320-shared');
    const wchE = inside(sharedE, 'components/WCH');
    fs.mkdirSync(inside(appE, 'extensions/mrs-team.mrs-vscode/update'), { recursive: true });
    fs.writeFileSync(inside(appE, 'product.json'), JSON.stringify({ nameShort: 'MounRiver Studio 3', mrsVersion: '3.0.0' }));
    fs.writeFileSync(inside(appE, 'extensions/mrs-team.mrs-vscode/update/version.txt'), JSON.stringify({ version: '3.2.0' }));
    fs.writeFileSync(inside(ideE, 'MounRiver Studio 3.exe'), '');
    fs.writeFileSync(
      inside(ideE, 'registry.json'),
      JSON.stringify({ components_folder: 'components', external_resources_path: sharedE.replace(/\\/g, '/') })
    );
    fs.mkdirSync(inside(appResE, 'others/Build_Tools/Make/bin'), { recursive: true });
    fs.writeFileSync(inside(appResE, 'others/Build_Tools/Make/bin/make.exe'), '');
    fs.mkdirSync(inside(wchE, 'OpenOCD/OpenOCD/bin'), { recursive: true });
    fs.writeFileSync(inside(wchE, 'OpenOCD/OpenOCD/bin/openocd.exe'), '');
    fs.writeFileSync(inside(wchE, 'manifest.json'), JSON.stringify({ version: '1.0', components: [{ id: 'OpenOCD', path: './OpenOCD' }] }));
    const chkE = checkInstallPath(mrs32Ext, 'mrs3');
    const chkEIde = checkInstallPath(ideE, 'mrs3');
    const chkEApp = checkInstallPath(appResE, 'mrs3');
    check(
      'MRS 3.2.0 resources outside the install parent: top/IDE/layer sub-paths all normalize to the same top root',
      chkE.ok &&
        chkE.install.root === mrs32Ext &&
        chkE.install.resourcesDir === sharedE &&
        chkEIde.ok &&
        chkEIde.install.root === mrs32Ext &&
        chkEIde.install.ideRoot === ideE &&
        chkEIde.install.resourcesDir === sharedE &&
        chkEApp.ok &&
        chkEApp.install.root === mrs32Ext &&
        resolvesToInstallRoot(ideE, mrs32Ext) &&
        resolvesToInstallRoot(appResE, mrs32Ext)
    );

    // 8. in-place upgrade leftovers: stale classic files at the same root must not shadow the 3.2 split tree
    const mixed = inside(ROOT, 'fake-mrs320-mixed');
    const oldWch = inside(mixed, 'resources/app/resources/win32/components/WCH');
    const ideM = inside(mixed, 'IDE');
    const appM = inside(ideM, 'resources/app');
    const appResM = inside(appM, 'resources/win32');
    const extM = inside(mixed, 'MRSResources');
    const wchM = inside(extM, 'components/WCH');
    fs.mkdirSync(inside(oldWch, 'Others/CommunicationLib/default'), { recursive: true });
    fs.writeFileSync(
      inside(oldWch, 'manifest.json'),
      JSON.stringify({ version: '1.0', components: [{ id: 'CommunicationLib', path: './Others/CommunicationLib' }] })
    );
    fs.writeFileSync(inside(oldWch, 'Others/CommunicationLib/default/load.wcfg'), 'mcudll=McuCompilerDll.dll\nlibdll=libusb-1.0.dll\n');
    fs.writeFileSync(inside(oldWch, 'Others/CommunicationLib/default/McuCompilerDll.dll'), '');
    fs.mkdirSync(inside(appM, 'extensions/mrs-team.mrs-vscode/update'), { recursive: true });
    fs.writeFileSync(inside(appM, 'product.json'), JSON.stringify({ nameShort: 'MounRiver Studio 3', mrsVersion: '3.0.0' }));
    fs.writeFileSync(inside(appM, 'extensions/mrs-team.mrs-vscode/update/version.txt'), JSON.stringify({ version: '3.2.0' }));
    fs.writeFileSync(inside(ideM, 'MounRiver Studio 3.exe'), '');
    fs.writeFileSync(inside(ideM, 'registry.json'), JSON.stringify({ components_folder: 'components', external_resources_path: '../MRSResources' }));
    fs.mkdirSync(inside(appResM, 'others/Build_Tools/Make/bin'), { recursive: true });
    fs.writeFileSync(inside(appResM, 'others/Build_Tools/Make/bin/make.exe'), '');
    fs.mkdirSync(inside(wchM, 'OpenOCD/OpenOCD/bin'), { recursive: true });
    fs.writeFileSync(inside(wchM, 'OpenOCD/OpenOCD/bin/openocd.exe'), '');
    fs.mkdirSync(inside(wchM, 'CommunicationLib/default'), { recursive: true });
    fs.writeFileSync(inside(wchM, 'CommunicationLib/default/load.wcfg'), 'mcudll=McuCompilerDll.dll\nlibdll=libusb-1.0.dll\n');
    fs.writeFileSync(inside(wchM, 'CommunicationLib/default/McuCompilerDll.dll'), '');
    fs.writeFileSync(
      inside(wchM, 'manifest.json'),
      JSON.stringify({ version: '1.0', components: [{ id: 'OpenOCD', path: './OpenOCD' }, { id: 'CommunicationLib', path: './CommunicationLib' }] })
    );
    const chkM = checkInstallPath(mixed, 'mrs3');
    const chkMIde = checkInstallPath(ideM, 'mrs3');
    const commM = chkM.install ? resolveCommLib(chkM.install, 'win32') : null;
    check(
      'MRS 3.2.0 in-place upgrade leftovers: split tree wins over stale classic components at the same root (layout/version consistent for top and IDE sub-path)',
      chkM.ok &&
        chkM.install.layout === 'mrs3.2' &&
        chkM.install.mrsVersion === '3.2.0' &&
        chkM.install.root === mixed &&
        chkM.install.resourcesDir === extM &&
        chkM.install.components === wchM &&
        !!commM &&
        commM.dir === inside(wchM, 'CommunicationLib/default') &&
        chkMIde.ok &&
        chkMIde.install.root === mixed &&
        chkMIde.install.layout === 'mrs3.2' &&
        chkMIde.install.mrsVersion === '3.2.0' &&
        chkMIde.install.resourcesDir === extM
    );

    // 9. findMissingRequestedToolchain: detects uninstalled GCC12/GCC8 vs installed GCC15 & respects setting override
    {
      const missProj12 = findMissingRequestedToolchain(i32, 'auto', '12', 'riscv-wch-elf-');
      const okProj15 = findMissingRequestedToolchain(i32, 'auto', '15', 'riscv32-wch-elf-');
      const okSetting15 = findMissingRequestedToolchain(i32, 'GCC15', '12', 'riscv-wch-elf-');
      const missSetting8 = findMissingRequestedToolchain(i32, 'GCC8', '15', 'riscv32-wch-elf-');
      const missPrefix12 = findMissingRequestedToolchain(i32, 'auto', '', 'riscv-wch-elf-');
      const missEmpty = findMissingRequestedToolchain({ ...i32, toolchains: [] }, 'auto', '12', '');
      check(
        'findMissingRequestedToolchain: flags missing GCC12/GCC8 (project & setting), allows installed GCC15 & setting override',
        missProj12?.requested === 'GCC12' &&
          missProj12.source === 'project' &&
          JSON.stringify(missProj12.available) === '["GCC15"]' &&
          okProj15 === null &&
          okSetting15 === null &&
          missSetting8?.requested === 'GCC8' &&
          missSetting8.source === 'setting' &&
          missPrefix12?.requested === 'GCC12' &&
          missEmpty?.requested === 'GCC12' &&
          JSON.stringify(missEmpty.available) === '[]'
      );
    }
    setHostPlatformForTests('win32');

    // R20-P3-24 / R20-nit-13 / R20-nit-14 / R20-nit-22 / R20-nit-9
    {
      const {
        isToolchainInstalledOnDisk,
        findMissingRequestedToolchain,
        resolveWchComponentDir,
      } = require('../out/core/toolchain.js');

      // R20-P3-24: macOS .app path with trailing separator is accepted
      setHostPlatformForTests('darwin');
      const macApp = path.join(ROOT, 'MounRiver Studio 3.app');
      const macRes = path.join(macApp, 'Contents', 'Resources', 'app', 'resources', 'darwin');
      fs.mkdirSync(path.join(macRes, 'components', 'WCH', 'Toolchain', 'RISC-V Embedded GCC12', 'bin'), { recursive: true });
      fs.mkdirSync(path.join(macApp, 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(macApp, 'Contents', 'MacOS', 'Electron'), '');
      fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'app', 'product.json'), JSON.stringify({ mrsVersion: '3.0.0', nameShort: 'MounRiver Studio 3' }));
      fs.writeFileSync(path.join(macRes, 'components', 'WCH', 'manifest.json'), '{}');
      fs.writeFileSync(
        path.join(macRes, 'components', 'WCH', 'Toolchain', 'sub_manifest.json'),
        JSON.stringify({ details: [{ name: 'GCC12', type: 'RISC-V', path: './RISC-V Embedded GCC12', compiler_c_executable: { folder: './bin', name: 'riscv-wch-elf-gcc' } }] })
      );
      fs.writeFileSync(path.join(macRes, 'components', 'WCH', 'Toolchain', 'RISC-V Embedded GCC12', 'bin', 'riscv-wch-elf-gcc'), '');
      const macSlashCheck = checkInstallPath(macApp + '/', 'mrs3');
      check(
        'R20-P3-24: macOS .app/ path with trailing slash is recognized by checkInstallPath',
        macSlashCheck.ok === true && macSlashCheck.install?.root === path.resolve(macApp),
        JSON.stringify({ ok: macSlashCheck.ok, problem: macSlashCheck.problem, root: macSlashCheck.install?.root })
      );

      // R20-nit-13: trailing slash / mixed separators normalize cleanly on InstallInfo fields
      setHostPlatformForTests('win32');
      const normRoot = path.join(ROOT, 'Norm32');
      const normIde = path.join(normRoot, 'IDE');
      const normRes = path.join(normRoot, 'MRSResources');
      fs.mkdirSync(path.join(normIde, 'resources', 'app', 'resources', 'win32'), { recursive: true });
      fs.mkdirSync(path.join(normRes, 'components', 'WCH', 'SWDTool', 'default'), { recursive: true });
      fs.writeFileSync(path.join(normIde, 'MounRiver Studio 3.exe'), '');
      fs.writeFileSync(path.join(normIde, 'registry.json'), JSON.stringify({ external_resources_path: '../MRSResources' }));
      fs.writeFileSync(path.join(normIde, 'resources', 'app', 'product.json'), JSON.stringify({ mrsVersion: '3.0.0', nameShort: 'MounRiver Studio 3' }));
      // R20-nit-22: manifest path already ending in `/default` must NOT double-append `/default/default`
      // R21-P3-8: manifest `{ id: 'OpenOCD', path: './OpenOCD' }` with nested `OpenOCD/OpenOCD` on disk
      // MUST still resolve to `.../OpenOCD/OpenOCD` (not parent `.../WCH/OpenOCD`)!
      fs.mkdirSync(path.join(normRes, 'components', 'WCH', 'OpenOCD', 'OpenOCD', 'bin'), { recursive: true });
      fs.writeFileSync(
        path.join(normRes, 'components', 'WCH', 'manifest.json'),
        JSON.stringify({
          components: [
            { id: 'LinkUtility', path: './SWDTool/default' },
            { id: 'OpenOCD', path: './OpenOCD' },
          ],
        })
      );
      const mixedInput = normRoot.replace(/\\/g, '/') + '/';
      const normChk = checkInstallPath(mixedInput, 'mrs3');
      const resolvedLu = normChk.install ? resolveWchComponentDir(normChk.install, 'LinkUtility') : '';
      const resolvedOcd = normChk.install ? resolveWchComponentDir(normChk.install, 'OpenOCD') : '';
      check(
        'R20-nit-13 / R20-nit-22 / R21-P3-8: checkInstallPath normalizes paths; resolveWchComponentDir avoids doubling /default while preserving nested OpenOCD/OpenOCD',
        normChk.ok === true &&
          normChk.install?.root === path.resolve(normRoot) &&
          normChk.install?.ideRoot === path.resolve(normIde) &&
          normChk.install?.resourcesDir === path.resolve(normRes) &&
          !/[\\/]$/.test(normChk.install?.root || '') &&
          resolvedLu === path.resolve(normRes, 'components', 'WCH', 'SWDTool', 'default') &&
          resolvedOcd === path.resolve(normRes, 'components', 'WCH', 'OpenOCD', 'OpenOCD'),
        JSON.stringify({ ok: normChk.ok, root: normChk.install?.root, resolvedLu, resolvedOcd })
      );

      // R20-nit-14: Windows isToolchainInstalledOnDisk rejects bare POSIX file without .exe, accepts .exe
      const bareDir = path.join(ROOT, 'win-bare-tc', 'bin');
      fs.mkdirSync(bareDir, { recursive: true });
      const bareGcc = path.join(bareDir, 'riscv-wch-elf-gcc');
      fs.writeFileSync(bareGcc, '');
      const bareRejected = isToolchainInstalledOnDisk({ name: 'GCC12', dir: path.dirname(bareDir), compilerC: bareGcc }) === false;
      fs.writeFileSync(bareGcc + '.exe', '');
      const exeAccepted =
        isToolchainInstalledOnDisk({ name: 'GCC12', dir: path.dirname(bareDir), compilerC: bareGcc }) === true &&
        isToolchainInstalledOnDisk({ name: 'GCC12', dir: path.dirname(bareDir), compilerC: bareGcc + '.exe' }) === true;
      check(
        'R20-nit-14: Windows isToolchainInstalledOnDisk rejects bare extensionless POSIX file and accepts .exe',
        bareRejected && exeAccepted,
        JSON.stringify({ bareRejected, exeAccepted })
      );

      // R20-nit-9: unrecognized numeric rvGcc (e.g. "14") is reported missing as GCC14 instead of silently falling back
      const miss14 = findMissingRequestedToolchain(
        { root: '', toolchains: [{ name: 'GCC15', dir: '/fake/15', compilerC: '/fake/15/bin/gcc' }] },
        'auto',
        '14',
        'riscv-none-embed-'
      );
      check(
        'R20-nit-9: unknown numeric rvGccVersion ("14") reports missing GCC14 instead of bypassing gate via prefix/first-installed',
        miss14?.requested === 'GCC14' && miss14?.source === 'project',
        JSON.stringify(miss14)
      );
    }
  }
} finally {
  setHostPlatformForTests(REAL_HOST);
}

// ---- 0.3.6 install auto-fill planner (pure decision layer, core/installFill) ----
{
  const { planInstallFill } = require('../out/core/installFill.js');
  const both = planInstallFill(
    { mrs2Path: '', mrs3Path: '', version: 'auto' },
    { mrs2: 'D:/a/Studio2', mrs3: 'D:/a/Studio3' }
  );
  check(
    'fill: both empty + both found -> write both, prompt generation choice',
    JSON.stringify(both.writes) === JSON.stringify({ mrs2Path: 'D:/a/Studio2', mrs3Path: 'D:/a/Studio3' }) &&
      both.promptGeneration === true,
    JSON.stringify(both)
  );
  const one = planInstallFill(
    { mrs2Path: 'C:/keep/Studio2', mrs3Path: '', version: 'auto' },
    { mrs3: 'D:/a/Studio3' }
  );
  check(
    'fill: set mrs2 untouched, empty mrs3 filled, prompt still fires (both valid)',
    JSON.stringify(one.writes) === JSON.stringify({ mrs3Path: 'D:/a/Studio3' }) && one.promptGeneration === true,
    JSON.stringify(one)
  );
  const explicit = planInstallFill(
    { mrs2Path: '', mrs3Path: '', version: 'mrs3' },
    { mrs2: 'D:/a/Studio2', mrs3: 'D:/a/Studio3' }
  );
  check(
    'fill: an explicit version preference suppresses the prompt',
    explicit.promptGeneration === false && Object.keys(explicit.writes).length === 2,
    JSON.stringify(explicit)
  );
  const none = planInstallFill({ mrs2Path: '', mrs3Path: '', version: 'auto' }, {});
  check('fill: nothing found -> no writes, no prompt', Object.keys(none.writes).length === 0 && none.promptGeneration === false, JSON.stringify(none));
  const only2 = planInstallFill({ mrs2Path: '', mrs3Path: '', version: 'auto' }, { mrs2: 'D:/a/Studio2' });
  check(
    'fill: only MRS2 found -> write MRS2, no prompt (nothing to choose)',
    only2.writes.mrs2Path === 'D:/a/Studio2' && only2.writes.mrs3Path === undefined && only2.promptGeneration === false,
    JSON.stringify(only2)
  );
  const userKept = planInstallFill({ mrs2Path: 'C:/x', mrs3Path: 'D:/y', version: 'auto' }, {});
  check(
    'fill: both settings already set -> no writes, the choice prompt still fires once',
    Object.keys(userKept.writes).length === 0 && userKept.promptGeneration === true,
    JSON.stringify(userKept)
  );
  // round7 P3.1: an existing path counts for the prompt only if the caller
  // validated it — an invalid MRS2 must not be offered as a choice
  const invalid2 = planInstallFill(
    { mrs2Path: 'C:/invalid', mrs3Path: '', version: 'auto' },
    { mrs3: 'D:/a/Studio3' },
    { mrs2: false }
  );
  check(
    'fill: an INVALID existing MRS2 does not count for the choice prompt',
    invalid2.promptGeneration === false && invalid2.writes.mrs3Path === 'D:/a/Studio3',
    JSON.stringify(invalid2)
  );
  const valid2 = planInstallFill(
    { mrs2Path: 'C:/valid', mrs3Path: '', version: 'auto' },
    { mrs3: 'D:/a/Studio3' },
    { mrs2: true }
  );
  check(
    'fill: a VALID existing MRS2 counts (prompt fires with mrs3 filled)',
    valid2.promptGeneration === true && valid2.writes.mrs3Path === 'D:/a/Studio3',
    JSON.stringify(valid2)
  );
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURES` : '\nall mrsinstall tests passed');
process.exit(failures ? 1 : 0);
