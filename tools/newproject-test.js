/*
 * New-project wizard tests (pure Node): template scanning against the real
 * MRS2 SDK, creation from a real template zip (extract -> empty wvproj ->
 * renameProject), and failure paths. Writes only into .scratch.
 */
const fs = require('fs');
const path = require('path');
const testEnv = require('./test-env.js');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

const { sdkRoot, scanTemplates, createProjectFromTemplate, isValidProjectName, isUnsafeWinSegment, normalizeParentDirInput, extractZipArchivePosix, isInsideParent } = require('../out/core/newProject.js');
const { chipDbRoot } = require('../out/core/chipdb.js');
const { Cproject } = require('../out/core/cproject.js');
const { scanSources } = require('../out/core/scan.js');

// prefer an env override, then the common install roots (MRS3 SDK is drop-in)
const MRS_ROOT = testEnv.mrs('mrs2') ?? testEnv.mrs('mrs3');
const RES = MRS_ROOT
  ? testEnv.resourcesDir(MRS_ROOT)
  : path.join('Z:', 'no-such-mrs', 'resources', 'app', 'resources', testEnv.PLATFORM_LAYER);
check('sdkRoot joins resourcesWin32', sdkRoot(RES).endsWith(path.join('components', 'WCH', 'SDK', 'default')));
check('chipDbRoot agrees on SDK location', path.basename(chipDbRoot(RES)) === 'default');

// Hermetic pure-JS store-method ZIP builder (R21-nit-10): runs on ALL platforms
// and clean CI hosts without PowerShell or a real MRS SDK installation.
function writeMinimalZip(zipFile, files) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name.replace(/\\/g, '/'), 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.writeFileSync(zipFile, Buffer.concat([...locals, ...centrals, eocd]));
}

// Hermetic MRS 3.2.0 shared `<series>/SRC` overlay + CH32V203CCT -> CH32V205/SRC
// mapping + missing CH32V205/SRC warning (R20-P3-23 / R21-nit-10 / R21-nit-17).
// Runs unconditionally on every platform even when no real MRS SDK is installed.
{
  const { templateSharedSrcDir } = require('../out/core/newProject.js');
  const HERM_WS = path.join(__dirname, '..', '.scratch', 'newproject-hermetic');
  fs.rmSync(HERM_WS, { recursive: true, force: true });
  fs.mkdirSync(HERM_WS, { recursive: true });
  try {
    const fakeSdk32 = path.join(HERM_WS, 'fake-sdk32', 'components', 'WCH', 'SDK', 'default');
    const v203None = path.join(fakeSdk32, 'RISC-V', 'CH32V203', 'NoneOS');
    const v203Src = path.join(fakeSdk32, 'RISC-V', 'CH32V203', 'SRC');
    const v205Src = path.join(fakeSdk32, 'RISC-V', 'CH32V205', 'SRC');
    fs.mkdirSync(v203None, { recursive: true });
    fs.mkdirSync(path.join(v203Src, 'Core'), { recursive: true });
    fs.mkdirSync(path.join(v205Src, 'Core'), { recursive: true });
    fs.writeFileSync(path.join(v203Src, 'Core', 'core_v203.c'), '// v203\n');
    fs.writeFileSync(path.join(v205Src, 'Core', 'core_v205.c'), '// v205\n');
    fs.writeFileSync(path.join(v203Src, 'Link.ld'), 'GENERIC_LD');
    const v203Zip = path.join(v203None, 'CH32V203C8T.zip');
    const v203CctZip = path.join(v203None, 'CH32V203CCT.zip');
    writeMinimalZip(v203Zip, {
      '.project': '<?xml version="1.0"?><projectDescription><name>Tpl</name></projectDescription>',
      '.cproject':
        '<?xml version="1.0"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>',
      'Link.ld': 'CHIP_SPECIFIC_LD',
    });
    fs.copyFileSync(v203Zip, v203CctZip);
    const scanFake32 = scanTemplates(path.join(HERM_WS, 'fake-sdk32'));
    const hasSrcAsOs = scanFake32.series.get('CH32V203')?.has('SRC') === true;
    const createdC8t = createProjectFromTemplate(
      { series: 'CH32V203', os: 'NoneOS', chip: 'CH32V203C8T', zipPath: v203Zip },
      { projectName: 'SrcOverlayApp', parentDir: HERM_WS, artifactType: 'exe' }
    );
    const createdCct = createProjectFromTemplate(
      { series: 'CH32V203', os: 'NoneOS', chip: 'CH32V203CCT', zipPath: v203CctZip },
      { projectName: 'CctOverlayApp', parentDir: HERM_WS, artifactType: 'exe' }
    );
    check(
      'MRS 3.2.0 SDK SRC overlay (hermetic): skips SRC as RTOS, copies missing SRC files without overwriting zip files, and maps CH32V203CCT -> CH32V205/SRC',
      !hasSrcAsOs &&
        templateSharedSrcDir(v203Zip) === v203Src &&
        templateSharedSrcDir(v203CctZip) === v205Src &&
        fs.existsSync(path.join(createdC8t.projectRoot, 'Core', 'core_v203.c')) &&
        fs.readFileSync(path.join(createdC8t.projectRoot, 'Link.ld'), 'utf-8') === 'CHIP_SPECIFIC_LD' &&
        fs.existsSync(path.join(createdCct.projectRoot, 'Core', 'core_v205.c')) &&
        !createdCct.warning
    );
    const otherCctZip = path.join(fakeSdk32, 'RISC-V', 'CH32V999', 'NoneOS', 'CH32V203CCT.zip');
    check(
      'MRS 3.2.0 SDK SRC overlay (hermetic): CH32V203CCT -> CH32V205/SRC override only applies under the CH32V203 series; NoneOS stays listed and CCT gets no v203-only core',
      templateSharedSrcDir(otherCctZip, 'CH32V999') === undefined &&
        templateSharedSrcDir(otherCctZip) !== v205Src &&
        (scanFake32.series.get('CH32V203')?.get('NoneOS')?.length ?? 0) >= 1 &&
        !fs.existsSync(path.join(createdCct.projectRoot, 'Core', 'core_v203.c'))
    );
    // R20-P3-23 / R21-nit-17: when CH32V205/SRC is absent, CH32V203CCT.zip must NOT fall back to CH32V203/SRC
    // AND must report a non-empty warning via CreateProjectResult.warning!
    fs.rmSync(v205Src, { recursive: true, force: true });
    const createdCctNoFallback = createProjectFromTemplate(
      { series: 'CH32V203', os: 'NoneOS', chip: 'CH32V203CCT', zipPath: v203CctZip },
      { projectName: 'CctNoFallbackApp', parentDir: HERM_WS, artifactType: 'exe' }
    );
    check(
      'R20-P3-23 / R21-nit-10 / R21-nit-17 (hermetic): CH32V203CCT.zip skips CH32V203/SRC fallback and reports warning when CH32V205/SRC is missing',
      templateSharedSrcDir(v203CctZip) === undefined &&
        !fs.existsSync(path.join(createdCctNoFallback.projectRoot, 'Core', 'core_v203.c')) &&
        typeof createdCctNoFallback.warning === 'string' &&
        createdCctNoFallback.warning.includes('CH32V205/SRC')
    );

    // R22-P3-7: self-contained classic CH32V203CCT.zip (already carries Core/Startup inside zip,
    // like MRS 3.0.0) must NOT emit a false missing-CH32V205/SRC warning!
    const classicSdk = path.join(HERM_WS, 'classic-sdk', 'components', 'WCH', 'SDK', 'default');
    const classicV203 = path.join(classicSdk, 'RISC-V', 'CH32V203', 'NoneOS');
    fs.mkdirSync(classicV203, { recursive: true });
    const classicCctZip = path.join(classicV203, 'CH32V203CCT.zip');
    writeMinimalZip(classicCctZip, {
      '.project': '<?xml version="1.0"?><projectDescription><name>Tpl</name></projectDescription>',
      '.cproject':
        '<?xml version="1.0"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>',
      'Core/core_riscv.c': '// self-contained classic core\n',
      'Startup/startup_ch32v20x.S': '// self-contained startup\n',
    });
    const createdClassicCct = createProjectFromTemplate(
      { series: 'CH32V203', os: 'NoneOS', chip: 'CH32V203CCT', zipPath: classicCctZip },
      { projectName: 'ClassicCctApp', parentDir: HERM_WS, artifactType: 'exe' }
    );
    // R22-nit-8: other deduplicated templates (e.g. CH32V203C8T.zip) missing their own `<series>/SRC`
    // also surface a clear warning naming `CH32V203/SRC`.
    fs.rmSync(v203Src, { recursive: true, force: true });
    const createdC8tMissingSrc = createProjectFromTemplate(
      { series: 'CH32V203', os: 'NoneOS', chip: 'CH32V203C8T', zipPath: v203Zip },
      { projectName: 'C8tMissingSrcApp', parentDir: HERM_WS, artifactType: 'exe' }
    );
    check(
      'R22-P3-7 / R22-nit-8 (hermetic): self-contained classic CH32V203CCT emits no false SRC warning, while deduplicated CH32V203C8T missing CH32V203/SRC warns clearly',
      createdClassicCct.warning === undefined &&
        fs.existsSync(path.join(createdClassicCct.projectRoot, 'Core', 'core_riscv.c')) &&
        typeof createdC8tMissingSrc.warning === 'string' &&
        createdC8tMissingSrc.warning.includes('CH32V203/SRC')
    );
  } finally {
    fs.rmSync(HERM_WS, { recursive: true, force: true });
  }
}

if (!fs.existsSync(sdkRoot(RES))) {
  console.log('SKIP  new-project real-SDK checks (MRS2/MRS3 SDK not present)');
  console.log(failures ? `\n${failures} FAILURES` : '\nall hermetic newproject tests passed');
  process.exit(failures ? 1 : 0);
}

// 1. template scan
const db = scanTemplates(RES);
const v307 = db.series.get('CH32V307');
check('scan: CH32V307 series found', !!v307);
check('scan: NoneOS os family', !!v307?.get('NoneOS'));
const rct = v307?.get('NoneOS')?.find((c) => c.chip === 'CH32V307RCT');
check('scan: CH32V307RCT template found', !!rct);
check('scan: metadata jsons excluded', !v307?.get('NoneOS')?.some((c) => c.chip.endsWith('-flash') || c.chip.endsWith('-targetProcessor')));
const total = [...db.series.values()].reduce((n, m) => n + [...m.values()].reduce((k, l) => k + l.length, 0), 0);
console.log(`       templates discovered: ${total} across ${db.series.size} series`);
check('scan: large template set', total > 200);

// 2. create from a real template into scratch
const WS = path.join(__dirname, '..', '.scratch', 'newproject-ws');
fs.rmSync(WS, { recursive: true, force: true });
fs.mkdirSync(WS, { recursive: true });

const created = createProjectFromTemplate(rct, { projectName: 'MyApp', parentDir: WS, artifactType: 'exe' });
check('create: project folder created', fs.existsSync(path.join(WS, 'MyApp')));
check('create: final name applied', created.finalName === 'MyApp');
check('create: empty wvproj marker', fs.existsSync(path.join(WS, 'MyApp', 'MyApp.wvproj')));
check('create: old wvproj gone', !fs.existsSync(path.join(WS, 'MyApp', 'CH32V307RCT6.wvproj')));

// 3. the created project is a working MRS project: loads, scans, renamed
const cp = Cproject.load(path.join(WS, 'MyApp'));
check('create: .cproject loads, display name renamed', cp.projectName === 'MyApp');
const files = [...scanSources(cp).values()].flat();
check('create: sources scanned from template', files.length > 5);
check('create: .template Target Path renamed', (() => {
  const raw = fs.readFileSync(path.join(WS, 'MyApp', '.template'), 'utf-8');
  return raw.includes('MyApp.hex');
})());
check('create: .launch renamed', fs.existsSync(path.join(WS, 'MyApp', 'MyApp.launch')));

// 4. failure paths
let threw = '';
try {
  createProjectFromTemplate(rct, { projectName: 'MyApp', parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check('create: existing folder refused', threw.includes('already exists'));
threw = '';
try {
  createProjectFromTemplate(rct, { projectName: '../escape', parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check('create: path traversal refused', threw.includes('Invalid project name'));
check('create: nothing written outside', !fs.existsSync(path.join(WS, 'escape')));
threw = '';
try {
  createProjectFromTemplate(rct, { projectName: 'My$Project', parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check('create: PowerShell metacharacters refused ($)', threw.includes('Invalid project name'));
threw = '';
try {
  createProjectFromTemplate(rct, { projectName: "O'Brien", parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check("create: single quote refused (O'Brien)", threw.includes('Invalid project name'));
threw = '';
try {
  createProjectFromTemplate(rct, { projectName: 'My App', parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check('create: whitespace in name refused (renameProject would)', threw.includes('Invalid project name'));
check('create: whitespace name wrote nothing', !fs.existsSync(path.join(WS, 'My App')));
threw = '';
// missing template zip: refused BEFORE any directory is created (a stale
// empty folder used to make every retry hit "already exists")
try {
  createProjectFromTemplate({ series: 'CH32V307', os: 'NoneOS', chip: 'GHOST', zipPath: path.join(WS, 'ghost.zip') }, { projectName: 'Ghost', parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check('create: missing zip refused', threw.includes('Template zip not found'));
check('create: missing zip left no folder', !fs.existsSync(path.join(WS, 'Ghost')));
threw = '';
// corrupt zip (real file, not an archive): extraction fails and the
// half-created folder is cleaned up so a retry starts fresh
fs.writeFileSync(path.join(WS, 'broken.zip'), 'this is not a zip archive', 'utf-8');
try {
  createProjectFromTemplate({ series: 'CH32V307', os: 'NoneOS', chip: 'BROKEN', zipPath: path.join(WS, 'broken.zip') }, { projectName: 'Broken', parentDir: WS, artifactType: 'exe' });
} catch (e) {
  threw = String(e.message || e);
}
check('create: broken zip reports extraction failure', threw.includes('Template extraction failed'));
check('create: broken zip cleaned its folder', !fs.existsSync(path.join(WS, 'Broken')));

// 5. static-lib creation flips the build identity (MRS2 createStaticLib):
// .cproject carries buildArtefactType=staticLibrary (+ buildProperties entry)
// and CDT's static-lib extension "a" — makefile.ts then emits the ar recipe
// and skips hex/bin/lst/size
const lib = createProjectFromTemplate(rct, { projectName: 'MyLib', parentDir: WS, artifactType: 'lib' });
check('create: lib artifact project created', fs.existsSync(path.join(WS, 'MyLib', 'MyLib.wvproj')));
void lib;
{
  const lcp = Cproject.load(path.join(WS, 'MyLib'));
  check('staticLib: buildArtefactType=staticLib', /buildArtefactType=org\.eclipse\.cdt\.build\.core\.buildArtefactType\.staticLib(,|$)/.test(lcp.buildConfigEl.attr('buildProperties') ?? ''));
  check('staticLib: standalone buildArtefactType attr', (lcp.buildConfigEl.attr('buildArtefactType') ?? '').endsWith('.staticLib'));
  check('staticLib: artifactExtension flipped to a', lcp.buildConfigEl.attr('artifactExtension') === 'a');
  check('staticLib: cp.artifactType reads back staticLib', lcp.artifactType === 'staticLib');
  const ecp = Cproject.load(path.join(WS, 'MyApp'));
  check('exe twin untouched: MyApp stays exe', ecp.artifactType === 'exe');
}

// 5b. multi-launch template (round28 P2-2): the launch named after the
// TEMPLATE becomes the project launch, user-named launches keep their
// filenames and their attrs migrate — nothing is lost
{
  const tplDir = path.join(WS, 'multilaunch-tpl');
  fs.mkdirSync(tplDir, { recursive: true });
  const launchXml = (marker) =>
    '<?xml version="1.0" encoding="UTF-8"?><launchConfiguration type="cdt.launch.application">' +
    '<stringAttribute key="org.eclipse.cdt.launch.PROGRAM_NAME" value="obj/Template.elf"/>' +
    '<stringAttribute key="org.eclipse.cdt.launch.PROJECT_ATTR" value="Template"/>' +
    '<stringAttribute key="marker" value="' + marker + '"/>' +
    '<listAttribute key="org.eclipse.debug.core.MAPPED_RESOURCE_PATHS"><listEntry value="/Template/src/main.c"/></listAttribute>' +
    '</launchConfiguration>';
  fs.writeFileSync(path.join(tplDir, '.project'), '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>Template</name></projectDescription>');
  fs.writeFileSync(
    path.join(tplDir, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
  );
  fs.writeFileSync(path.join(tplDir, 'Template.launch'), launchXml('TEMPLATE'));
  fs.writeFileSync(path.join(tplDir, 'b.launch'), launchXml('B'));
  const multiZip = path.join(WS, 'multilaunch.zip');
  require('child_process').execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', 'Compress-Archive -Path ' + JSON.stringify(tplDir + '\\*') + ' -DestinationPath ' + JSON.stringify(multiZip) + ' -Force'],
    { stdio: 'pipe', timeout: 120000 }
  );
  const created2 = createProjectFromTemplate(
    { series: 'CH32V307', os: 'NoneOS', chip: 'MULTI', zipPath: multiZip },
    { projectName: 'MyApp2', parentDir: WS, artifactType: 'exe' }
  );
  void created2;
  const proj2 = path.join(WS, 'MyApp2');
  check('multilaunch: both launches survive creation', fs.existsSync(path.join(proj2, 'MyApp2.launch')) && fs.existsSync(path.join(proj2, 'b.launch')));
  const projectLaunch = fs.readFileSync(path.join(proj2, 'MyApp2.launch'), 'utf8');
  check(
    'multilaunch: project-named launch carries the new attrs',
    projectLaunch.includes('value="MyApp2"') && projectLaunch.includes('/MyApp2/src/main.c') && projectLaunch.includes('TEMPLATE')
  );
  const userLaunch = fs.readFileSync(path.join(proj2, 'b.launch'), 'utf8');
  check(
    'multilaunch: the user-named b.launch keeps its marker and follows the new project attrs',
    userLaunch.includes('B') && userLaunch.includes('value="MyApp2"') && userLaunch.includes('/MyApp2/src/main.c'),
    userLaunch.slice(0, 200)
  );
}

// 5c. template already carries a launch named after the REQUESTED project
// (round29 P2 regression): the template launch must NEVER overwrite it —
// the template launch lands on a unique "-template" name and BOTH survive
{
  const tplDir = path.join(WS, 'userlaunch-tpl');
  fs.mkdirSync(tplDir, { recursive: true });
  const launchXml = (marker, program) =>
    '<?xml version="1.0" encoding="UTF-8"?><launchConfiguration type="cdt.launch.application">' +
    '<stringAttribute key="org.eclipse.cdt.launch.PROGRAM_NAME" value="obj/' + program + '"/>' +
    '<stringAttribute key="org.eclipse.cdt.launch.PROJECT_ATTR" value="Template"/>' +
    '<stringAttribute key="marker" value="' + marker + '"/>' +
    '<listAttribute key="org.eclipse.debug.core.MAPPED_RESOURCE_PATHS"><listEntry value="/Template/src/main.c"/></listAttribute>' +
    '</launchConfiguration>';
  fs.writeFileSync(path.join(tplDir, '.project'), '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>Template</name></projectDescription>');
  fs.writeFileSync(
    path.join(tplDir, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
  );
  fs.writeFileSync(path.join(tplDir, 'Template.launch'), launchXml('TEMPLATE', 'Template.elf'));
  fs.writeFileSync(path.join(tplDir, 'MyApp3.launch'), launchXml('USER', 'user.elf'));
  const zip3 = path.join(WS, 'userlaunch.zip');
  require('child_process').execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', 'Compress-Archive -Path ' + JSON.stringify(tplDir + '\\*') + ' -DestinationPath ' + JSON.stringify(zip3) + ' -Force'],
    { stdio: 'pipe', timeout: 120000 }
  );
  const created3 = createProjectFromTemplate(
    { series: 'CH32V307', os: 'NoneOS', chip: 'USERLAUNCH', zipPath: zip3 },
    { projectName: 'MyApp3', parentDir: WS, artifactType: 'exe' }
  );
  const proj3 = path.join(WS, 'MyApp3');
  check('userlaunch: creation succeeds without warning', !created3.warning, created3.warning);
  check('userlaunch: BOTH launches survive', fs.existsSync(path.join(proj3, 'MyApp3-template.launch')) && fs.existsSync(path.join(proj3, 'MyApp3.launch')));
  const tplLaunch = fs.readFileSync(path.join(proj3, 'MyApp3-template.launch'), 'utf8');
  check(
    'userlaunch: the TEMPLATE launch moved to the unique -template name with migrated attrs',
    tplLaunch.includes('TEMPLATE') && tplLaunch.includes('value="MyApp3"') && tplLaunch.includes('/MyApp3/src/main.c') && tplLaunch.includes('MyApp3.elf'),
    tplLaunch.slice(0, 200)
  );
  const userL = fs.readFileSync(path.join(proj3, 'MyApp3.launch'), 'utf8');
  check(
    'userlaunch: the USER launch is NOT overwritten — its marker survives and its attrs follow the project',
    userL.includes('USER') && userL.includes('value="MyApp3"') && userL.includes('/MyApp3/src/main.c'),
    userL.slice(0, 200)
  );
  check('userlaunch: .project display name applied', fs.readFileSync(path.join(proj3, '.project'), 'utf8').includes('<name>MyApp3</name>'));
}

// 5d. rename FAILURE rollback (round30 P2 regression): the snapshot must be
// taken BEFORE the fresh <name>.wvproj marker write and the launch
// pre-rename, so a failing renameProject restores the directory to the
// template's ORIGINAL file set (single marker, launch name = .project name)
{
  const tplDir = path.join(WS, 'rollback-tpl');
  fs.mkdirSync(tplDir, { recursive: true });
  const fixture = {
    '.project': '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>Template</name></projectDescription>',
    '.cproject':
      '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>',
    'Template.launch':
      '<?xml version="1.0" encoding="UTF-8"?><launchConfiguration type="cdt.launch.application">' +
      '<stringAttribute key="org.eclipse.cdt.launch.PROGRAM_NAME" value="obj/Template.elf"/>' +
      '<stringAttribute key="org.eclipse.cdt.launch.PROJECT_ATTR" value="Template"/>' +
      '<stringAttribute key="marker" value="TEMPLATE"/>' +
      '<listAttribute key="org.eclipse.debug.core.MAPPED_RESOURCE_PATHS"><listEntry value="/Template/src/main.c"/></listAttribute>' +
      '</launchConfiguration>',
    'Template.wvproj': '',
    '.template': ['Vendor=WCH', 'MCU=CH32V307', 'Address=0x00000000', 'Target Path=obj\\Template.hex', ''].join('\r\n'),
    'main.c': 'int main(void) { return 0; }\n',
  };
  for (const [f, body] of Object.entries(fixture)) fs.writeFileSync(path.join(tplDir, f), body);
  const zip4 = path.join(WS, 'rollback.zip');
  require('child_process').execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', 'Compress-Archive -Path ' + JSON.stringify(tplDir + '\\*') + ' -DestinationPath ' + JSON.stringify(zip4) + ' -Force'],
    { stdio: 'pipe', timeout: 120000 }
  );
  // fault injection: renameProject throws before writing anything
  const pf = require('../out/core/projectFile.js');
  const origRename = pf.renameProject;
  pf.renameProject = () => {
    throw new Error('simulated .project write failure');
  };
  let res;
  try {
    res = createProjectFromTemplate(
      { series: 'CH32V307', os: 'NoneOS', chip: 'ROLLBACK', zipPath: zip4 },
      { projectName: 'MyApp4', parentDir: WS, artifactType: 'exe' }
    );
  } finally {
    pf.renameProject = origRename;
  }
  const proj4 = path.join(WS, 'MyApp4');
  check('rollback: structured warning returned, finalName = template name', !!res && !!res.warning && res.finalName === 'Template', JSON.stringify(res).slice(0, 200));
  const listing4 = fs.readdirSync(proj4).filter((f) => !f.startsWith('.')).sort().join(',');
  check('rollback: visible file list equals the template original', listing4 === 'Template.launch,Template.wvproj,main.c', listing4);
  check('rollback: dotfiles equal the template original', fs.readdirSync(proj4).filter((f) => f.startsWith('.')).sort().join(',') === '.cproject,.project,.template');
  check('rollback: pre-renamed launch undone', !fs.existsSync(path.join(proj4, 'MyApp4.launch')) && fs.existsSync(path.join(proj4, 'Template.launch')));
  check('rollback: single marker — the fresh MyApp4.wvproj is gone', !fs.existsSync(path.join(proj4, 'MyApp4.wvproj')) && fs.existsSync(path.join(proj4, 'Template.wvproj')));
  check(
    'rollback: Template.launch byte-identical (attrs untouched)',
    fs.readFileSync(path.join(proj4, 'Template.launch'), 'utf8') === fixture['Template.launch']
  );
  check('rollback: .project display name restored', fs.readFileSync(path.join(proj4, '.project'), 'utf8').includes('<name>Template</name>'));
  check(
    'rollback: .template Target Path restored',
    fs.readFileSync(path.join(proj4, '.template'), 'utf8') === fixture['.template']
  );
}

// 5e. rollback of a REAL no-marker template (round31/antigravity M1
// regression): real MRS template zips carry NO .wvproj — after a failed
// rename the restore removes our fresh marker, so core must write ONE back
// under the restored display name or the project breaks the three-file
// contract (store.add skips it and the wizard swallowed the warning)
{
  const tplDir = path.join(WS, 'rollback-nomarker-tpl');
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, '.project'), '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>Template</name></projectDescription>');
  fs.writeFileSync(
    path.join(tplDir, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
  );
  fs.writeFileSync(
    path.join(tplDir, 'Template.launch'),
    '<?xml version="1.0" encoding="UTF-8"?><launchConfiguration type="cdt.launch.application">' +
      '<stringAttribute key="org.eclipse.cdt.launch.PROGRAM_NAME" value="obj/Template.elf"/>' +
      '<stringAttribute key="org.eclipse.cdt.launch.PROJECT_ATTR" value="Template"/>' +
      '<listAttribute key="org.eclipse.debug.core.MAPPED_RESOURCE_PATHS"><listEntry value="/Template/src/main.c"/></listAttribute>' +
      '</launchConfiguration>'
  );
  fs.writeFileSync(path.join(tplDir, 'main.c'), 'int main(void) { return 0; }\n');
  const zip5 = path.join(WS, 'rollback-nomarker.zip');
  require('child_process').execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', 'Compress-Archive -Path ' + JSON.stringify(tplDir + '\\*') + ' -DestinationPath ' + JSON.stringify(zip5) + ' -Force'],
    { stdio: 'pipe', timeout: 120000 }
  );
  const pf2 = require('../out/core/projectFile.js');
  const origRename2 = pf2.renameProject;
  pf2.renameProject = () => {
    throw new Error('simulated .project write failure');
  };
  let res5;
  try {
    res5 = createProjectFromTemplate(
      { series: 'CH32V307', os: 'NoneOS', chip: 'ROLLBACK2', zipPath: zip5 },
      { projectName: 'MyApp5', parentDir: WS, artifactType: 'exe' }
    );
  } finally {
    pf2.renameProject = origRename2;
  }
  const proj5 = path.join(WS, 'MyApp5');
  const markers5 = fs.readdirSync(proj5).filter((f) => f.toLowerCase().endsWith('.wvproj'));
  check('rollback-nomarker: warning returned', !!res5 && !!res5.warning && res5.finalName === 'Template', JSON.stringify(res5).slice(0, 160));
  check(
    'rollback-nomarker: EXACTLY one marker under the restored name (three-file contract holds)',
    markers5.length === 1 && markers5[0] === 'Template.wvproj' && fs.readFileSync(path.join(proj5, 'Template.wvproj'), 'utf8') === '',
    markers5.join(',')
  );
  check('rollback-nomarker: no leftover MyApp5.wvproj', !fs.existsSync(path.join(proj5, 'MyApp5.wvproj')));
}

// 5f. a corrupt template WITHOUT .project must fail cleanly and remove the
// extracted folder (review L1) — no half-created dir blocks every retry
{
  const tplDir = path.join(WS, 'bad-tpl');
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, 'main.c'), 'int main(void) { return 0; }\n');
  const zip6 = path.join(WS, 'bad-tpl.zip');
  require('child_process').execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', 'Compress-Archive -Path ' + JSON.stringify(tplDir + '\\*') + ' -DestinationPath ' + JSON.stringify(zip6) + ' -Force'],
    { stdio: 'pipe', timeout: 120000 }
  );
  let threw6 = '';
  try {
    createProjectFromTemplate(
      { series: 'CH32V307', os: 'NoneOS', chip: 'BADPROJ', zipPath: zip6 },
      { projectName: 'BadProj', parentDir: WS, artifactType: 'exe' }
    );
  } catch (e) {
    threw6 = e instanceof Error ? e.message : String(e);
  }
  check('badproj: missing .project reports clearly', threw6.includes('not a valid MRS project'), threw6.slice(0, 160));
  check('badproj: the half-created folder was cleaned up', !fs.existsSync(path.join(WS, 'BadProj')));
}

// 6. typed parent-folder normalization (the wizard location box) - a bare
// or slashed drive letter must become a ROOT, never resolve to that drive's
// current directory; normal paths just lose their trailing separator
check('normalize: bare drive -> root', normalizeParentDirInput('C:') === 'C:\\');
check('normalize: drive with backslash -> root kept', normalizeParentDirInput('C:\\') === 'C:\\');
check('normalize: drive with slash -> root backslash', normalizeParentDirInput('D:/') === 'D:\\');
check('normalize: doubled separator -> root', normalizeParentDirInput('C:\\\\') === 'C:\\' && normalizeParentDirInput('C://') === 'C:\\');
check('normalize: plain path trimmed', normalizeParentDirInput('F:/MyProjects/') === 'F:/MyProjects');
check('normalize: plain path untouched', normalizeParentDirInput('F:\\MyProjects') === 'F:\\MyProjects');
check('normalize: whitespace trimmed', normalizeParentDirInput('  F:\\x  ') === 'F:\\x');
// round37 P3: the filesystem root must survive trailing-separator trimming
check('normalize: filesystem root kept', normalizeParentDirInput('/') === '/' && normalizeParentDirInput('//') === '/');

// review P3: the containment test must accept a child of a filesystem ROOT —
// a `parent + sep` prefix check fails there (the root already ends in its
// separator; the doubled separator matches no normal child path), which used
// to report "Invalid project name" for a perfectly legal "D:\Blink"
check('contain: drive-root parent accepts its child', isInsideParent('D:\\', 'D:\\Blink') === true);
check('contain: posix root parent accepts its child', isInsideParent('/', '/Blink') === true);
check('contain: plain parent accepts its child', isInsideParent(WS, path.join(WS, 'X')) === true);
// a child merely NAMED "..Blink" is a legal directory name — only a real
// parent segment (rel === '..' or '../…') escapes (review round2 P3)
check('contain: a dot-dot-PREFIXED name is a legal child', isInsideParent(WS, path.join(WS, '..Blink')) === true);
check('contain: a dot-dot-PREFIXED name under the posix root passes', isInsideParent('/', '/..Blink') === true);
check('contain: a sibling is outside', isInsideParent(WS, path.join(WS, '..', 'X')) === false);
check('contain: an escape is outside', isInsideParent(WS, path.join(WS, 'X', '..', '..')) === false);
check('contain: the parent itself is not a child', isInsideParent(WS, WS) === false);
check('contain: the bare parent marker is outside', isInsideParent(WS, path.join(WS, '..')) === false);

// 7. POSIX template extraction (extractZipArchivePosix) — run the real
// system unzip when one exists; the fallback-to-bsdtar / no-tool paths
// degrade accordingly. The zip fixture is built with PowerShell (host is
// win32) so the bytes are a genuine zip either way.
{
  const PZ = path.join(WS, 'posix-zip');
  fs.mkdirSync(path.join(PZ, 'src'), { recursive: true });
  fs.writeFileSync(path.join(PZ, 'src', 'main.c'), 'int main(void) { return 0; }\n');
  fs.writeFileSync(path.join(PZ, 'README'), 'fixture\n');
  const zip = path.join(WS, 'posix-fixture.zip');
  // python zipfile writes forward-slash entries AND keeps arcnames (the CLI
  // form -m zipfile -c stores basenames only; PowerShell's Compress-Archive
  // writes backslash ones, which Info-ZIP unzip refuses — neither is a shape
  // any real POSIX-side template zip would have)
  const pySrc = `import zipfile; zf = zipfile.ZipFile(${JSON.stringify(zip)}, 'w'); zf.write('src/main.c', 'src/main.c'); zf.write('README', 'README'); zf.close()`;
  require('child_process').execFileSync('python', ['-c', pySrc], { cwd: PZ, stdio: 'pipe', timeout: 60000 });
  const hasUnzip = (() => {
    try {
      require('child_process').execFileSync('unzip', ['-v'], { stdio: 'pipe' });
      return true;
    } catch (e) {
      return (e && e.code) !== 'ENOENT';
    }
  })();
  const dest = path.join(WS, 'posix-out');
  fs.mkdirSync(dest, { recursive: true });
  if (hasUnzip) {
    extractZipArchivePosix(zip, dest);
    check('posix extract: unzip run extracts the zip (main.c present)', fs.existsSync(path.join(dest, 'src', 'main.c')) && fs.readFileSync(path.join(dest, 'README'), 'utf-8') === 'fixture\n');
  } else {
    let threw = '';
    try {
      extractZipArchivePosix(zip, dest);
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }
    check('posix extract: no unzip tool -> clear guidance error', threw.includes('no unzip tool available'));
  }
  // a broken zip must fail loudly (unzip exits non-zero, not ENOENT)
  const broken = path.join(WS, 'broken-posix.zip');
  fs.writeFileSync(broken, 'PK\x03\x04 not really a zip');
  const bdest = path.join(WS, 'posix-broken');
  fs.mkdirSync(bdest, { recursive: true });
  let brokenMsg = '';
  if (hasUnzip) {
    try {
      extractZipArchivePosix(broken, bdest);
    } catch (e) {
      brokenMsg = e instanceof Error ? e.message : String(e);
    }
    check(`posix extract: a broken zip fails loudly (${JSON.stringify(brokenMsg.slice(0, 40))})`, brokenMsg.includes('unzip failed'));
  }
}

// ---- P3-1 / P3-9 (2026-12-10): shared project-name validation parity +
// trailing-space parentDir normalization (no literal trailing-space dirs) ----
{
  check('name predicate: rejects trailing dot, pure dots, and DOS reserved names', !isValidProjectName('Blink.') && !isValidProjectName('...') && !isValidProjectName('CON') && !isValidProjectName('NUL.txt') && !isValidProjectName('aux'));
  check('name predicate: accepts normal project names', isValidProjectName('Blink') && isValidProjectName('my_app-1.2'));
  check('isUnsafeWinSegment: flags trailing space and trailing dot', isUnsafeWinSegment('Blink ') && isUnsafeWinSegment('Blink.'));
  // core creation refuses unsafe names BEFORE touching an existing sibling
  // whose .project matches a template entry name
  const blinkDir = path.join(WS, 'Blink');
  fs.mkdirSync(blinkDir, { recursive: true });
  const sentinelProject = path.join(blinkDir, '.project');
  fs.writeFileSync(sentinelProject, 'SENTINEL_PROJECT_DO_NOT_OVERWRITE', 'utf-8');
  for (const bad of ['Blink.', '...', 'CON', 'NUL.txt', 'AUX']) {
    let err = '';
    try {
      createProjectFromTemplate(rct, { projectName: bad, parentDir: WS, artifactType: 'exe' });
    } catch (e) {
      err = String(e.message || e);
    }
    check(`create: unsafe name "${bad}" refused`, err.includes('Invalid project name'));
  }
  check('create: existing Blink/.project sentinel untouched after unsafe-name attempts', fs.readFileSync(sentinelProject, 'utf-8') === 'SENTINEL_PROJECT_DO_NOT_OVERWRITE');
  // P3-9: normalizeParentDirInput strips trailing separators AND trailing space
  check('normalizeParentDirInput: strips trailing space before slash', normalizeParentDirInput('C:\\work\\Blink \\') === 'C:\\work\\Blink');
  check('normalizeParentDirInput: drive root with stray space + slash keeps backslash', normalizeParentDirInput('C: \\') === 'C:\\');
  if (process.platform === 'win32') {
    let spErr = '';
    try {
      createProjectFromTemplate(rct, { projectName: 'Child', parentDir: path.join(WS, 'Blink ') + '\\', artifactType: 'exe' });
    } catch (e) {
      spErr = String(e.message || e);
    }
    check('create P3-9: Windows parentDir with trailing-space segment before slash is refused', spErr.includes('Invalid parent directory'));
    const trimTarget = path.join(WS, 'TrimTarget');
    fs.mkdirSync(trimTarget, { recursive: true });
    const trimCreated = createProjectFromTemplate(rct, { projectName: 'TrimChild', parentDir: trimTarget + ' ', artifactType: 'exe' });
    check(
      'create P3-9: parentDir with trailing whitespace trims consistently (no literal space dir)',
      path.resolve(trimCreated.projectRoot) === path.resolve(trimTarget, 'TrimChild') && fs.existsSync(path.join(trimTarget, 'TrimChild', '.project'))
    );
  }
  // P3-3: when Cproject.load succeeds (valid exe project) but saving the
  // staticLib flip fails (e.g. transient EPERM), creation keeps the usable exe
  // project, reports actual artifactType='exe' + warning, and remains loadable
  {
    const origSave = Cproject.prototype.save;
    let threwOnce = false;
    Cproject.prototype.save = function () {
      if (!threwOnce) {
        threwOnce = true;
        throw new Error('EPERM: simulated transient lock');
      }
      return origSave.call(this);
    };
    let libFailRes;
    try {
      libFailRes = createProjectFromTemplate(rct, { projectName: 'LibSaveFail', parentDir: WS, artifactType: 'lib' });
    } finally {
      Cproject.prototype.save = origSave;
    }
    const loadedExe = Cproject.load(libFailRes.projectRoot);
    check(
      'create P3-3: loadable project with failed lib save keeps usable exe, reports artifactType="exe" + warning',
      libFailRes.artifactType === 'exe' &&
        /static-library conversion failed/i.test(String(libFailRes.warning || '')) &&
        loadedExe.artifactType === 'exe'
    );
  }
  // Codex P1-2: Windows extraction must survive an inherited PowerShell 7
  // PSModulePath whose Microsoft.PowerShell.Archive calls the .NET Core-only
  // 3-arg ZipFile.ExtractToDirectory overload (throws in Windows PowerShell 5.1).
  if (process.platform === 'win32') {
    const fakePwsh7Mods = path.join(WS, 'pwsh7-modules');
    const fakeArchiveDir = path.join(fakePwsh7Mods, 'Microsoft.PowerShell.Archive');
    fs.mkdirSync(fakeArchiveDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeArchiveDir, 'Microsoft.PowerShell.Archive.psm1'),
      `function Expand-Archive { throw 'Cannot find an overload for "ExtractToDirectory" and the argument count: "3".' }\n`,
      'utf-8'
    );
    const savedModEntries = [];
    for (const k of Object.keys(process.env)) {
      if (k.toLowerCase() === 'psmodulepath') {
        savedModEntries.push([k, process.env[k]]);
        delete process.env[k];
      }
    }
    const prevModPath = savedModEntries.length ? savedModEntries[0][1] : '';
    process.env.PSModulePath = [
      fakePwsh7Mods,
      'C:\\Program Files\\PowerShell\\Modules',
      prevModPath,
    ]
      .filter(Boolean)
      .join(';');
    let pwsh7Res;
    let pwsh7Err = '';
    try {
      pwsh7Res = createProjectFromTemplate(rct, { projectName: 'Pwsh7EnvApp', parentDir: WS, artifactType: 'exe' });
    } catch (e) {
      pwsh7Err = e instanceof Error ? e.message : String(e);
    } finally {
      delete process.env.PSModulePath;
      for (const [k, v] of savedModEntries) process.env[k] = v;
    }
    check(
      'create Codex P1-2 (win32): polluted PowerShell 7 PSModulePath does not break template extraction',
      !pwsh7Err &&
        !!pwsh7Res &&
        fs.existsSync(path.join(pwsh7Res.projectRoot, '.project')) &&
        fs.existsSync(path.join(pwsh7Res.projectRoot, '.cproject')),
      pwsh7Err
    );

    // R15-P3-11: project names and parent dirs containing `[` must extract cleanly on Windows
    // (ZipFile.ExtractToDirectory uses literal OS paths instead of Expand-Archive wildcards).
    const bracketParent = path.join(WS, '[2026] work');
    fs.mkdirSync(bracketParent, { recursive: true });
    const bApp = createProjectFromTemplate(rct, { projectName: '[App]', parentDir: WS, artifactType: 'exe' });
    const bUnpaired = createProjectFromTemplate(rct, { projectName: 'x[y', parentDir: WS, artifactType: 'exe' });
    const bParent = createProjectFromTemplate(rct, { projectName: 'BracketParApp', parentDir: bracketParent, artifactType: 'exe' });
    check(
      'create R15-P3-11 (win32): bracketed project names ([App], x[y) and bracketed parentDir ([2026] work) extract cleanly',
      fs.existsSync(path.join(bApp.projectRoot, '.project')) &&
        fs.existsSync(path.join(bApp.projectRoot, '.cproject')) &&
        fs.existsSync(path.join(bUnpaired.projectRoot, '.project')) &&
        fs.existsSync(path.join(bParent.projectRoot, '.project'))
    );
  }
}

fs.rmSync(WS, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURES` : '\nall newproject tests passed');
process.exit(failures ? 1 : 0);
