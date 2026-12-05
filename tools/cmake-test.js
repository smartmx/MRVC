/*
 * CMakeLists generator tests: run the REAL LED project through the
 * generator (writing to a scratch output file, never touching the project)
 * and verify the MRS2-shaped output — manual header, toolchain set() block,
 * relative sources (linked folders as <linkName>/...), flags from the
 * makefile option model, executable target + POST_BUILD objcopy/size.
 */
const fs = require('fs');
const testEnv = require('./test-env.js');
const path = require('path');

const WS = path.join(__dirname, '..', '.scratch', 'cmake-ws');
fs.rmSync(WS, { recursive: true, force: true });
fs.mkdirSync(WS, { recursive: true });

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('  detail:', typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
};

const { Cproject } = require('../out/core/cproject.js');
const { locateInstall, selectToolchain } = require('../out/core/toolchain.js');
const { buildCMakeContent, safeExportDirName, samePathOnDisk } = require('../out/core/cmake.js');

// round38 P3: the self-copy guard must see through Windows case variants
check('samePathOnDisk: case variant recognised on Windows', process.platform !== 'win32' || samePathOnDisk(path.join(WS, 'export'), path.join(WS, 'EXPORT')));
check('samePathOnDisk: identical path matches', samePathOnDisk(WS, WS));
check('samePathOnDisk: distinct paths stay distinct', !samePathOnDisk(path.join(WS, 'a'), path.join(WS, 'b')));

// round37 P2: an untrusted .project display name must never escape the
// folder the user picked (the export dir is `${projectName}_cmake`)
check('export name: traversal / separators refused', safeExportDirName('../victim') === undefined && safeExportDirName('a/b') === undefined && safeExportDirName('..') === undefined);
check('export name: reserved / trailing characters refused', safeExportDirName('LED:1') === undefined && safeExportDirName('LED.') === undefined);
check('export name: ordinary project name kept', safeExportDirName('  LED  ') === 'LED');

// ---- synthetic fixtures (machine independent) ------------------------------
// The real EVT tree below is optional on some machines, but every finding
// this file covers must stay exercisable: these fixtures are hand-written
// .project/.cproject pairs plus a stub toolchain.
const SYN_TC = {
  name: 'GCC12',
  dir: 'C:/toolchain/RISC-V Embedded GCC12',
  prefix: 'riscv-wch-elf-',
  compilerC: 'riscv-wch-elf-gcc',
  compilerCpp: 'riscv-wch-elf-g++',
  linkerC: 'riscv-wch-elf-gcc',
  linkerCpp: 'riscv-wch-elf-g++',
  objcopy: 'riscv-wch-elf-objcopy',
  objdump: 'riscv-wch-elf-objdump',
  size: 'riscv-wch-elf-size',
};

function writeFixtureProject(dir, opts = {}) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'main.c'), 'int main(void) { return 0; }\n');
  const name = opts.name || 'synproj';
  const natures = opts.cpp ? '<natures><nature>org.eclipse.cdt.core.ccnature</nature></natures>' : '';
  const links = (opts.links || [])
    .map(
      ([linkName, target]) =>
        '<link><name>' + linkName + '</name><type>2</type><locationURI>' + target.replace(/\\/g, '/') + '</locationURI></link>'
    )
    .join('');
  fs.writeFileSync(
    path.join(dir, '.project'),
    '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>' +
      name +
      '</name>' +
      natures +
      (links ? '<linkedResources>' + links + '</linkedResources>' : '') +
      '</projectDescription>'
  );
  fs.writeFileSync(
    path.join(dir, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\r\n<cproject>\r\n<cconfiguration id="syn.cfg" name="' +
      (opts.configName || 'Debug') +
      '"><storageModule moduleId="cdtBuildSystem"><configuration artifactName="' +
      (opts.artifactName || name) +
      '" artifactExtension="' +
      (opts.artifactExtension || 'elf') +
      '" buildArtefactType="org.eclipse.cdt.build.core.buildArtefactType.exe" id="syn.cfg.inner"><folderInfo><toolChain>' +
      '<tool superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.linker" outputPrefix="' +
      (opts.outputPrefix || '') +
      '"/><tool superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.cpp.linker"/>' +
      '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>' +
      '</toolChain></folderInfo></configuration></storageModule></cconfiguration></cproject>'
  );
  return dir;
}

const synLine = (raw, needle) => raw.split(/\r?\n/).find((l) => l.includes(needle)) || '';

// round16 P2 item 11 (+ item 13): linker script and -L search paths inside
// linked folders must be rewritten to the export layout (`Ld/Link.ld`,
// `StdPeriphDriver`), because the export copies those targets; USER_OBJS
// and the WCH helper libraries must be part of the link.
{
  const base = path.join(WS, 'syn-links');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(path.join(base, 'Ld'), { recursive: true });
  fs.mkdirSync(path.join(base, 'StdPeriphDriver'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'objs'), { recursive: true });
  fs.writeFileSync(path.join(base, 'Ld', 'Link.ld'), 'ENTRY(_start)\n');
  fs.writeFileSync(path.join(base, 'StdPeriphDriver', 'CH59x_adc.c'), 'int adc(void) { return 1; }\n');
  fs.writeFileSync(path.join(base, 'StdPeriphDriver', 'extra2.o'), 'OBJ2');
  fs.writeFileSync(path.join(proj, 'objs', 'extra.o'), 'OBJ1');
  writeFixtureProject(proj, {
    name: 'adcproj',
    links: [
      ['Ld', path.join(base, 'Ld')],
      ['StdPeriphDriver', path.join(base, 'StdPeriphDriver')],
    ],
  });
  let cpSyn = Cproject.load(proj);
  cpSyn.setOptionList('c.linker.scriptfile', ['Ld/Link.ld']);
  cpSyn.setOptionList('c.linker.paths', ['${workspace_loc:/${ProjName}/StdPeriphDriver}']);
  cpSyn.setOptionList('c.linker.otherobjs', ['${workspace_loc:/${ProjName}/objs/extra.o}', '${workspace_loc:/${ProjName}/StdPeriphDriver/extra2.o}']);
  cpSyn.setOptionList('c.linker.libs', ['m']);
  cpSyn.setOptionBool('c.linker.iqmath', true, true);
  cpSyn.save();
  cpSyn = Cproject.load(proj);

  const expFile = path.join(WS, 'syn-links-export.txt');
  buildCMakeContent(cpSyn, SYN_TC, expFile, { forExport: true });
  const expRaw = fs.readFileSync(expFile, 'utf-8');
  const expLink = synLine(expRaw, 'LINK_FLAGS "');
  check(
    'export: -T linker script mapped to the copied link folder',
    expLink.includes('-T \\"${CMAKE_CURRENT_SOURCE_DIR}/Ld/Link.ld\\"'),
    expLink
  );
  check(
    'export: -L search path mapped to the copied link folder',
    expLink.includes('-L\\"${CMAKE_CURRENT_SOURCE_DIR}/StdPeriphDriver\\"'),
    expLink
  );
  check(
    'export: LINK_FLAGS carries no original-machine absolute path',
    // CMake-escape the scraped line before comparing: the file doubles every
    // backslash, so a raw `base` substring test could never match (and thus
    // could never fail) — round16 follow-up
    !expLink.replace(/\\\\/g, '\\').includes(base) &&
      !expLink.replace(/\\\\/g, '\\').toLowerCase().includes(base.replace(/\\/g, '/').toLowerCase()),
    expLink
  );
  check('export: linked sources use the copied layout', expRaw.includes('"StdPeriphDriver/CH59x_adc.c"'));
  const objBlock = expRaw.slice(expRaw.indexOf('set(USER_OBJS'), expRaw.indexOf('CMAKE_C_FLAGS'));
  check(
    'export: USER_OBJS mapped into the export tree',
    objBlock.includes('"${CMAKE_CURRENT_SOURCE_DIR}/objs/extra.o"') &&
      objBlock.includes('"${CMAKE_CURRENT_SOURCE_DIR}/StdPeriphDriver/extra2.o"'),
    objBlock
  );
  check(
    'export: USER_OBJS linked before the libraries',
    expRaw.includes('target_link_libraries(\r\n"${TARGET_ARTIFACT}" \r\n${USER_OBJS}\r\n"m"\r\n"IQmath_RV32"'),
    expRaw.slice(expRaw.indexOf('target_link_libraries'))
  );
  check('export: WCH helper library -lIQmath_RV32 on the link line', expRaw.includes('"IQmath_RV32"'));
  check('export: configured user library kept', expRaw.includes('\r\n"m"\r\n'));

  const inFile = path.join(WS, 'syn-links-inplace.txt');
  buildCMakeContent(cpSyn, SYN_TC, inFile);
  const inRaw = fs.readFileSync(inFile, 'utf-8');
  const inLink = synLine(inRaw, 'LINK_FLAGS "');
  // the script stays the resolved absolute path (the scratch tree may live on
  // any drive — Y: on this machine), unlike the export mode above
  check('in-place: absolute linker script kept (makefile parity)', /[A-Za-z]:[\\/].*Link\.ld/.test(inLink), inLink);
  const inObj = inRaw.slice(inRaw.indexOf('set(USER_OBJS'), inRaw.indexOf('CMAKE_C_FLAGS'));
  check(
    'in-place: in-project object source-anchored, linked object absolute',
    inObj.includes('"${CMAKE_CURRENT_SOURCE_DIR}/objs/extra.o"') && /"[A-Za-z]:[^"]*extra2\.o"/.test(inObj),
    inObj
  );
  fs.rmSync(base, { recursive: true, force: true });
}

// round16 follow-up: USER_OBJS / -T / -L stored under a CONFIGURATION OUTPUT
// directory are skipped by the export tree copy while the mapped flag keeps
// pointing there — the generator reports them as explicit export inputs.
{
  const base = path.join(WS, 'syn-cfginput');
  const proj = writeFixtureProject(path.join(base, 'proj'), { name: 'cfgproj', configName: 'obj' });
  fs.mkdirSync(path.join(proj, 'obj', 'libs'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'obj', 'vendor.a'), 'AR');
  fs.writeFileSync(path.join(proj, 'obj', 'link.ld'), 'ENTRY(_start)\n');
  fs.writeFileSync(path.join(proj, 'obj', 'libs', 'helper.a'), 'AR2');
  let cp = Cproject.load(proj);
  cp.setOptionList('c.linker.otherobjs', ['${workspace_loc:/${ProjName}/obj/vendor.a}']);
  cp.setOptionList('c.linker.scriptfile', ['${workspace_loc:/${ProjName}/obj/link.ld}']);
  cp.setOptionList('c.linker.paths', ['${workspace_loc:/${ProjName}/obj/libs}']);
  cp.save();
  cp = Cproject.load(proj);
  const file = path.join(WS, 'syn-cfginput-export.txt');
  const built = buildCMakeContent(cp, SYN_TC, file, { forExport: true });
  const inputs = built.exportInputs || [];
  check(
    'export: USER_OBJ under a configuration output dir reported for copy',
    inputs.some((i) => i.rel === 'obj/vendor.a' && i.dir !== true && fs.existsSync(i.src)),
    JSON.stringify(inputs)
  );
  check(
    'export: -T script under a configuration output dir reported for copy',
    inputs.some((i) => i.rel === 'obj/link.ld' && i.dir !== true),
    JSON.stringify(inputs)
  );
  check(
    'export: -L dir under a configuration output dir reported as a directory copy',
    inputs.some((i) => i.rel === 'obj/libs' && i.dir === true),
    JSON.stringify(inputs)
  );
  const raw = fs.readFileSync(file, 'utf-8');
  const objBlock = raw.slice(raw.indexOf('set(USER_OBJS'), raw.indexOf('CMAKE_C_FLAGS'));
  check('export: the USER_OBJ flag still anchors to the copied path', objBlock.includes('"${CMAKE_CURRENT_SOURCE_DIR}/obj/vendor.a"'), objBlock);
  // in-place generation writes into the REAL tree: nothing to copy
  const inplace = buildCMakeContent(cp, SYN_TC, path.join(WS, 'syn-cfginput-inplace.txt'));
  check('in-place: no export inputs reported', !(inplace.exportInputs && inplace.exportInputs.length));
  fs.rmSync(base, { recursive: true, force: true });
}

// round16 follow-up: the export applies the makefile option gate as well —
// cmake writes flags into flags.make nearly verbatim, so `$(shell …)` or a
// make-escaped `$$(cmd)` would execute in the exported tree
{
  const proj = writeFixtureProject(path.join(WS, 'syn-makegate'), { name: 'gate' });
  const exportFile = (n) => path.join(WS, 'syn-makegate-export' + n + '.txt');
  const gen = (value, n) => {
    let cp = Cproject.load(proj);
    cp.setOptionValue('c.compiler.other', value);
    cp.save();
    cp = Cproject.load(proj);
    try {
      buildCMakeContent(cp, SYN_TC, exportFile(n), { forExport: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, msg: String(e.message || e) };
    }
  };
  const fn = gen('$(shell echo PWN)', 1);
  check('export: a make function in option text refuses the generated CMakeLists', fn.ok === false && fn.msg.includes('make') && fn.msg.includes('shell'), fn.msg);
  const sub = gen('$$(touch PWN)', 2);
  check('export: a make-escaped shell substitution refuses the generated CMakeLists', sub.ok === false && sub.msg.includes('command substitution'), sub.msg);
  const plain = gen('-DVERSION=$(USER_DEFINE)', 3);
  check(
    'export: a plain variable reference still generates',
    plain.ok === true && fs.readFileSync(exportFile(3), 'utf-8').includes('$(USER_DEFINE)'),
    plain.msg
  );
  // second external review: the escaped opener is literal, but make still
  // scans inside it — a nested `$(shell …)` executes in the exported tree,
  // and a nested `$$(cmd)` reaches sh as a command substitution.
  const nestedFn = gen('-DX=$${a$(shell echo PWN)}', 4);
  check(
    'export: a make function nested in an escaped brace refuses the generated CMakeLists',
    nestedFn.ok === false && nestedFn.msg.includes('make function') && nestedFn.msg.includes('shell'),
    nestedFn.msg
  );
  const nestedSub = gen('-DX=$${x:-$$(echo PWN)}', 5);
  check(
    'export: a shell substitution nested in an escaped brace refuses the generated CMakeLists',
    nestedSub.ok === false && nestedSub.msg.includes('command substitution'),
    nestedSub.msg
  );
}

// round16 P2 item 12: a C++ project links with the cpp.linker option set.
{
  const proj = writeFixtureProject(path.join(WS, 'syn-cpp'), { name: 'cppproj', cpp: true });
  let cpCpp = Cproject.load(proj);
  check('cpp fixture detected as C++', cpCpp.isCpp === true);
  cpCpp.setOptionList('c.linker.flags', ['--c-marker']);
  cpCpp.setOptionList('cpp.linker.flags', ['--cpp-marker']);
  cpCpp.save();
  cpCpp = Cproject.load(proj);
  const file = path.join(WS, 'syn-cpp.txt');
  buildCMakeContent(cpCpp, SYN_TC, file);
  const raw = fs.readFileSync(file, 'utf-8');
  const link = synLine(raw, 'LINK_FLAGS "');
  check('C++ LINK_FLAGS come from the cpp option set', link.includes('-Xlinker --cpp-marker'), link);
  check('C++ LINK_FLAGS ignore the C option set', !link.includes('--c-marker'), link);
  fs.rmSync(proj, { recursive: true, force: true });
}

// round16 P2 item 16: backticks are refused in every value written into
// CMakeLists (a sh recipe would command-substitute them), matching the
// makefile generator's backtick gate.
{
  const projName = writeFixtureProject(path.join(WS, 'syn-tick-name'), { name: 'bad`name' });
  const cpName = Cproject.load(projName);
  let nameThrew = false;
  try {
    buildCMakeContent(cpName, SYN_TC, path.join(WS, 'syn-tick-name.txt'));
  } catch (e) {
    nameThrew = /backtick/.test(e instanceof Error ? e.message : String(e));
  }
  check('backtick in PROJECT_NAME refused with an actionable error', nameThrew);

  const projArt = writeFixtureProject(path.join(WS, 'syn-tick-art'), { name: 'okname', artifactName: 'x`id`' });
  const cpArt = Cproject.load(projArt);
  let artThrew = false;
  try {
    buildCMakeContent(cpArt, SYN_TC, path.join(WS, 'syn-tick-art.txt'));
  } catch (e) {
    artThrew = /backtick/.test(e instanceof Error ? e.message : String(e));
  }
  check('backtick in TARGET_ARTIFACT refused', artThrew);

  // a source FILE name carrying a backtick (legal on NTFS) is refused too
  const projSrc = writeFixtureProject(path.join(WS, 'syn-tick-src'), { name: 'okname2' });
  fs.writeFileSync(path.join(projSrc, 'src', 'bad`file.c'), 'int bad(void) { return 0; }\n');
  let srcThrew = false;
  try {
    buildCMakeContent(Cproject.load(projSrc), SYN_TC, path.join(WS, 'syn-tick-src.txt'));
  } catch (e) {
    srcThrew = /backtick/.test(e instanceof Error ? e.message : String(e));
  }
  check('backtick in a source file name refused', srcThrew);
  check('refused generation writes no CMakeLists with a backtick', !fs.existsSync(path.join(WS, 'syn-tick-name.txt')) && !fs.existsSync(path.join(WS, 'syn-tick-src.txt')));
  fs.rmSync(path.join(WS, 'syn-tick-name'), { recursive: true, force: true });
  fs.rmSync(path.join(WS, 'syn-tick-art'), { recursive: true, force: true });
  fs.rmSync(path.join(WS, 'syn-tick-src'), { recursive: true, force: true });
}

// round16 P3 item 92: forced includes (-include file) are resolved by the
// compiler from the build dir; relative ones must be anchored to
// ${CMAKE_CURRENT_SOURCE_DIR}, and the anchor must survive escaping.
{
  const proj = writeFixtureProject(path.join(WS, 'syn-inc'), { name: 'incproj' });
  fs.mkdirSync(path.join(proj, 'inc'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'inc', 'conf.h'), '#pragma once\n');
  let cpInc = Cproject.load(proj);
  cpInc.setOptionList('c.compiler.include.files', ['${workspace_loc:/${ProjName}/inc/conf.h}']);
  cpInc.save();
  cpInc = Cproject.load(proj);
  for (const forExport of [false, true]) {
    const file = path.join(WS, forExport ? 'syn-inc-export.txt' : 'syn-inc-inplace.txt');
    buildCMakeContent(cpInc, SYN_TC, file, { forExport });
    const line = synLine(fs.readFileSync(file, 'utf-8'), 'set(CMAKE_C_FLAGS');
    check(
      `forced include anchored to CMAKE_CURRENT_SOURCE_DIR (${forExport ? 'export' : 'in-place'})`,
      line.includes('-include\\"${CMAKE_CURRENT_SOURCE_DIR}/inc/conf.h\\"'),
      line
    );
  }
  fs.rmSync(proj, { recursive: true, force: true });
}

// round16 P3 items 93/94/95: post-build steps honor createflash /
// printSize settings, size carries the configured arguments, and the target
// product name follows outputPrefix + artifact name + extension.
{
  const proj = writeFixtureProject(path.join(WS, 'syn-flash'), { name: 'pfxproj', artifactName: 'app', outputPrefix: 'boot_' });
  let cpF = Cproject.load(proj);
  cpF.setOptionBool('addtools.createflash', false, true);
  cpF.setOptionBool('addtools.printsize', true, true);
  cpF.setOptionBool('addtools.createlisting', true, true);
  cpF.setOptionValue('printsize.format', 'gnu');
  cpF.setOptionBool('printsize.hex', true, true);
  cpF.setOptionBool('printsize.totals', true, true);
  cpF.setOptionValue('printsize.other', '--size-extra');
  cpF.save();
  cpF = Cproject.load(proj);
  const file = path.join(WS, 'syn-flash.txt');
  buildCMakeContent(cpF, SYN_TC, file);
  const raw = fs.readFileSync(file, 'utf-8');
  check('TARGET_ARTIFACT = outputPrefix + artifactName + artifactExtension', raw.includes('set(TARGET_ARTIFACT "boot_app.elf")'), synLine(raw, 'TARGET_ARTIFACT'));
  check(
    'createflash=false emits no hex/bin POST_BUILD (objcopy) command',
    !raw.includes('COMMAND "${CMAKE_OBJCOPY}"') && !raw.includes('.hex"') && !raw.includes('.bin"')
  );
  check('createList still emits the objdump step', raw.includes('COMMAND "${CMAKE_OBJDUMP}"') && raw.includes('"boot_app.lst"'));
  check(
    'printSize passes the configured format/hex/totals/other arguments',
    raw.includes('COMMAND "${CMAKE_SIZE}" ARGS --format=gnu -x --totals --size-extra "$<TARGET_FILE:${TARGET_ARTIFACT}>"'),
    synLine(raw, 'CMAKE_SIZE')
  );
  check('image names use the product stem, not TARGET_ARTIFACT+ext', !raw.includes('${TARGET_ARTIFACT}.hex') && !raw.includes('${TARGET_ARTIFACT}.lst'));

  const projOn = writeFixtureProject(path.join(WS, 'syn-flash-on'), { name: 'pfx2', artifactName: 'app', outputPrefix: 'boot_' });
  let cpOn = Cproject.load(projOn);
  cpOn.setOptionBool('addtools.createflash', true, true);
  cpOn.save();
  cpOn = Cproject.load(projOn);
  const fileOn = path.join(WS, 'syn-flash-on.txt');
  buildCMakeContent(cpOn, SYN_TC, fileOn);
  const rawOn = fs.readFileSync(fileOn, 'utf-8');
  check(
    'createflash=true emits the prefixed hex image',
    rawOn.includes('COMMAND "${CMAKE_OBJCOPY}" ARGS -O ihex') && rawOn.includes('"boot_app.hex"'),
    synLine(rawOn, 'OBJCOPY')
  );
  check('the linker map keeps the makefile name (<targetName>.map)', synLine(rawOn, 'LINK_FLAGS "').includes('app.map'));
  fs.rmSync(proj, { recursive: true, force: true });
  fs.rmSync(projOn, { recursive: true, force: true });
}

// round16 P3 item 61: the export copy filter matches scanSources — nested
// obj/build dirs and dot FILES are copied, only root-level configuration
// output directories (by name or realpath alias) are skipped.
{
  const Module = require('module');
  const stubPath = require.resolve('./vscode-stub.js');
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain) {
    if (request === 'vscode') return stubPath;
    return origResolve.call(this, request, parent, isMain);
  };
  let copyTree;
  try {
    ({ copyTree } = require('../out/vscode/cmakeExport.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }
  const src = path.join(WS, 'syn-copy', 'proj');
  fs.mkdirSync(path.join(src, 'src', 'build'), { recursive: true });
  fs.mkdirSync(path.join(src, 'src', 'obj'), { recursive: true });
  fs.mkdirSync(path.join(src, 'Debug', 'obj'), { recursive: true });
  fs.mkdirSync(path.join(src, '.git'), { recursive: true });
  fs.writeFileSync(path.join(src, 'src', 'build', 'nested2.c'), '// n2\n');
  fs.writeFileSync(path.join(src, 'src', 'obj', 'nested.c'), '// n\n');
  fs.writeFileSync(path.join(src, '.hidden.c'), '// h\n');
  fs.writeFileSync(path.join(src, 'Debug', 'obj', 'stale.o'), 'stale');
  fs.writeFileSync(path.join(src, '.git', 'HEAD'), 'ref');
  const dst = path.join(WS, 'syn-copy', 'out');
  copyTree(src, dst, undefined, ['Debug']);
  check('copyTree: nested src/build + src/obj copied', fs.existsSync(path.join(dst, 'src', 'build', 'nested2.c')) && fs.existsSync(path.join(dst, 'src', 'obj', 'nested.c')));
  check('copyTree: dot FILE copied', fs.existsSync(path.join(dst, '.hidden.c')));
  check('copyTree: configuration output dir skipped', !fs.existsSync(path.join(dst, 'Debug')));
  check('copyTree: dot DIRECTORY skipped', !fs.existsSync(path.join(dst, '.git')));
  // a root-level `build` dir IS a source dir unless a configuration is named so
  fs.mkdirSync(path.join(src, 'build'), { recursive: true });
  fs.writeFileSync(path.join(src, 'build', 'rootbuild.c'), '// rb\n');
  const dst2 = path.join(WS, 'syn-copy', 'out2');
  copyTree(src, dst2, undefined, ['Debug']);
  check('copyTree: root build dir (not a config name) copied', fs.existsSync(path.join(dst2, 'build', 'rootbuild.c')));
  // a junction/symlink alias of a configuration dir must be skipped too
  const aliasRoot = path.join(WS, 'syn-copy', 'alias');
  fs.mkdirSync(path.join(aliasRoot, 'Debug'), { recursive: true });
  fs.writeFileSync(path.join(aliasRoot, 'Debug', 'stale.o'), 'x');
  fs.writeFileSync(path.join(aliasRoot, 'main.c'), '// m\n');
  let aliasOk = true;
  try {
    fs.symlinkSync(path.join(aliasRoot, 'Debug'), path.join(aliasRoot, 'outalias'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    aliasOk = false;
  }
  if (aliasOk) {
    // the export dir sits OUTSIDE the copied tree here; the command always
    // passes its own destination as the self-copy guard (3rd argument)
    const dst3 = path.join(WS, 'syn-copy', 'alias-out');
    copyTree(aliasRoot, dst3, undefined, ['Debug']);
    check('copyTree: realpath alias of a config dir skipped', !fs.existsSync(path.join(dst3, 'outalias')) && fs.existsSync(path.join(dst3, 'main.c')));
  } else {
    console.log('SKIP  copyTree: alias probe (host refuses symlinks)');
  }
  fs.rmSync(path.join(WS, 'syn-copy'), { recursive: true, force: true });
}

// real EVT tree resolved through the shared environment contract
const PROJ = testEnv.evtProject('CH585', 'LED');
// The synthetic blocks below (export helpers included) must run on EVERY
// machine; only this section and the later PROJ-copying blocks need the EVT
// tree. realTc is reused by those later blocks.
const realTc = (() => {
const MRS2_ROOT = testEnv.mrs('mrs2');
if (!PROJ || !MRS2_ROOT) {
  console.log('SKIP  cmake-test real-project section (need EVT LED tree + MRS2 install)');
  return undefined;
}
const cp = Cproject.load(PROJ);
const tc = selectToolchain(locateInstall(MRS2_ROOT), 'auto', cp.rvGccVersion, cp.storedPrefix);
check('toolchain resolved', !!tc && !!tc.compilerC);

const file = path.join(WS, 'CMakeLists.txt');
const built = buildCMakeContent(cp, tc, file);
const raw = fs.readFileSync(file, 'utf-8');

check('25 sources (2 root + 1 Startup + 22 StdPeriph) and 2 include dirs', built.sourceCount === 25 && built.includeCount === 2);
check('in-place: linked sources as ../SRC/... climb-out paths', raw.includes('"../SRC/Startup/startup_CH585.S"') && raw.includes('"../SRC/StdPeriphDriver/CH58x_adc.c"'));
check('in-place: includes as ../SRC/... paths', raw.includes('"../SRC/StdPeriphDriver/inc"') && raw.includes('"../SRC/RVMSIS"'));
check('CRLF endings', raw.includes('\r\n'));
check('bilingual manual present', raw.includes('[Chinese Manual]') && raw.includes('[English Manual]') && raw.includes('cmake -B build -G "Unix Makefiles"'));
check('cmake minimum 3.16 + Generic system + static-lib guard', raw.includes('cmake_minimum_required(VERSION 3.16)') && raw.includes('set(CMAKE_SYSTEM_NAME Generic)') && raw.includes('set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)'));

check('toolchain folder is absolute posix', raw.includes(`set(TOOLCHAIN_FOLDER "${tc.dir.replace(/\\/g, '/')}"`));
check('toolchain prefix from tc', raw.includes(`set(TOOLCHAIN_PREFIX "${tc.prefix}"`));
check('compilers under ${TOOLCHAIN_FOLDER}/bin with .exe suffix', (raw.match(/\$\{TOOLCHAIN_FOLDER\}\/bin\//g) || []).length >= 7 && raw.includes('riscv-wch-elf-gcc.exe'));
check('bin tools carry the tc prefix (riscv-wch-elf-objcopy)', raw.includes('${TOOLCHAIN_FOLDER}/bin/${prefix}'.replace('${prefix}', 'riscv-wch-elf-objcopy')) || raw.includes('riscv-wch-elf-objcopy'));
check('compiler works skips', (raw.match(/COMPILER_WORKS TRUE/g) || []).length === 3);

check('project name from .project display name', raw.includes('set(PROJECT_NAME "LED")'));
// round16 P3 item 95: the target carries outputPrefix + artifact name +
// extension (the makefile's product name), not the bare artifactName
const ledStem = cp.outputPrefix + cp.targetName;
const ledArtifact = ledStem + '.' + (cp.artifactExtension || 'elf');
check('target artifact from outputPrefix + targetName + extension', raw.includes(`set(TARGET_ARTIFACT "${ledArtifact}")`), ledArtifact);
check('project() declares C ASM CXX', raw.includes('project("${PROJECT_NAME}" LANGUAGES C ASM CXX)'));
check('macro-prefix-map relative path line', raw.includes('add_compile_options(-fmacro-prefix-map=${CMAKE_SOURCE_DIR}=..)'));

check('sources are quoted relative posix paths', raw.includes('set(SRC_FILES \r\n"'));
check('startup .S as in-place climb-out path', raw.includes('"../SRC/Startup/startup_CH585.S"'));
check('StdPeriphDriver sources as climb-out paths', raw.includes('"../SRC/StdPeriphDriver/CH58x_adc.c"'));
check('root sources keep their relative path', raw.includes('"src/Main.c"'));
const srcStart = raw.indexOf('SRC_FILES');
const srcEnd = raw.indexOf('set(USER_OBJS') >= 0 ? raw.indexOf('set(USER_OBJS') : raw.indexOf('CMAKE_C_FLAGS');
check('no absolute paths in SRC_FILES', !/"[A-Za-z]:[\\/]/.test(raw.slice(srcStart, srcEnd)));

check('include_directories block exists', /include_directories\(/.test(raw));
check('per-language flags set', /set\(CMAKE_C_FLAGS "/.test(raw) && /set\(CMAKE_ASM_FLAGS "/.test(raw));
check('c flags carry the ISA march', /set\(CMAKE_C_FLAGS "[^"]*-march=/.test(raw));
check('executable target + LINK_FLAGS with linker script', /add_executable\("\$\{TARGET_ARTIFACT\}" \$\{SRC_FILES\}( \$\{USER_OBJS\})?\)/.test(raw) && /LINK_FLAGS "[^"]*-T /.test(raw));
check('target_link_libraries present', /target_link_libraries\(/.test(raw));

check('POST_BUILD block exists', raw.includes('add_custom_command(TARGET "${TARGET_ARTIFACT}" \r\nPOST_BUILD'));
check('hex generation via quoted prefixed objcopy', /COMMAND "\$\{CMAKE_OBJCOPY\}" ARGS -O ihex/.test(raw));
check('objcopy section flags carried', /-O ihex( ?-j \.\w+)* "\$<TARGET_FILE:\$\{TARGET_ARTIFACT\}>"/.test(raw) && raw.includes(`"${ledStem}.hex"`));
check('size command gated by printSize option', raw.includes('COMMAND "${CMAKE_SIZE}"') === cp.printSize);

// idempotent regeneration (same content)
const first = fs.readFileSync(file, 'utf-8');
buildCMakeContent(cp, tc, file);
check('regeneration is deterministic', fs.readFileSync(file, 'utf-8') === first);
return tc;
})();
const tc = realTc;

// ---- export helpers (vscode layer, pure functions) ----
{
  const Module = require('module');
  const stubPath = require.resolve('./vscode-stub.js');
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain) {
    if (request === 'vscode') return stubPath;
    return origResolve.call(this, request, parent, isMain);
  };
  const { copyTree, isSafeLinkName, copyLinkedFolders, copyExportInputs } = require('../out/vscode/cmakeExport.js');

  // link-name guard: separators / Windows-illegal chars / dot-names refused
  check('linkname: plain name ok', isSafeLinkName('SRC') && isSafeLinkName('我的库') && isSafeLinkName('lib v2'));
  check('linkname: traversal refused', !isSafeLinkName('..') && !isSafeLinkName('.') && !isSafeLinkName('..\\evil') && !isSafeLinkName('a/b'));
  check('linkname: windows-illegal refused', !isSafeLinkName('a:b') && !isSafeLinkName('a*b') && !isSafeLinkName('a?b') && !isSafeLinkName('a"b'));
  // trailing dots/spaces are stripped by Windows on create ("Lib." and "Lib"
  // would merge into one directory); DOS device names make mkdir fail and
  // abort the whole export
  check('linkname: trailing dot/space refused', !isSafeLinkName('Lib.') && !isSafeLinkName('Lib '));
  check('linkname: DOS reserved device names refused', !isSafeLinkName('CON') && !isSafeLinkName('nul') && !isSafeLinkName('Com1') && !isSafeLinkName('LPT4'));
  check('linkname: reserved as substring still fine', isSafeLinkName('console') && isSafeLinkName('my lib') && isSafeLinkName('Library.v2'));

  // export target INSIDE the project must not copy itself into the export
  const xw = path.join(WS, 'export-self');
  fs.rmSync(xw, { recursive: true, force: true });
  const projSrc = path.join(xw, 'proj');
  fs.mkdirSync(path.join(projSrc, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(projSrc, 'Main.c'), 'int main(void){return 0;}\n');
  fs.writeFileSync(path.join(projSrc, 'sub', 'Extra.c'), '// x\n');
  // simulate the export dir already existing inside the project (it does:
  // the command rm+mkdirs it before copyTree runs)
  const dst = path.join(projSrc, 'proj_cmake');
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(dst, 'CMakeLists.txt'), '# portable\n');
  copyTree(projSrc, dst, path.resolve(dst));
  check('export-in-project: no nested self copy', !fs.existsSync(path.join(dst, 'proj_cmake')));
  check('export-in-project: project files copied', fs.existsSync(path.join(dst, 'Main.c')) && fs.existsSync(path.join(dst, 'sub', 'Extra.c')));
  // regular out-of-project export unaffected (no skipDir passed)
  const plain = path.join(xw, 'plain');
  copyTree(projSrc, plain);
  check('plain export still recursive', fs.existsSync(path.join(plain, 'Main.c')) && fs.existsSync(path.join(plain, 'sub', 'Extra.c')));

  // export dir INSIDE a LINKED-FOLDER target must not nest either (the
  // link-target copy is the third copyTree call — EVT's biggest tree, and
  // a shared scratch dir is exactly where users point the export)
  const libDir = path.join(xw, 'LIB');
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, 'a.c'), '// a\n');
  const dst2 = path.join(libDir, 'proj_cmake');
  fs.mkdirSync(dst2, { recursive: true });
  copyLinkedFolders(new Map([['LIB', libDir]]), dst2);
  check('export-in-link: no nested self copy', !fs.existsSync(path.join(dst2, 'LIB', 'proj_cmake')));
  check('export-in-link: target copied under link name', fs.existsSync(path.join(dst2, 'LIB', 'a.c')));
  // unsafe link names still skipped, missing targets tolerated
  copyLinkedFolders(
    new Map([
      ['..\\evil', libDir],
      ['gone', path.join(xw, 'missing')],
    ]),
    dst2
  );
  check('export-in-link: unsafe names + missing targets skipped', fs.existsSync(path.join(dst2, 'LIB', 'a.c')) && !fs.existsSync(path.join(dst2, 'evil')) && !fs.existsSync(path.join(dst2, 'gone')));

  // round16 follow-up: link inputs under a configuration output dir are
  // copied explicitly (the tree copy omits `<config>/`), and ONLY those
  {
    const inputSrc = path.join(xw, 'inputs');
    fs.mkdirSync(path.join(inputSrc, 'obj', 'libs'), { recursive: true });
    fs.mkdirSync(path.join(inputSrc, 'src'), { recursive: true });
    fs.writeFileSync(path.join(inputSrc, 'obj', 'vendor.a'), 'AR');
    fs.writeFileSync(path.join(inputSrc, 'obj', 'libs', 'helper.a'), 'AR2');
    fs.writeFileSync(path.join(inputSrc, 'obj', 'stale.o'), 'STALE');
    fs.writeFileSync(path.join(inputSrc, 'src', 'main.c'), 'int main(void){return 0;}\n');
    const inputDst = path.join(xw, 'inputs_cmake');
    copyTree(inputSrc, inputDst, path.resolve(inputDst), ['obj']);
    check('export inputs: the config output dir is skipped by the tree copy', !fs.existsSync(path.join(inputDst, 'obj')));
    copyExportInputs(
      [
        { src: path.join(inputSrc, 'obj', 'vendor.a'), rel: 'obj/vendor.a' },
        { src: path.join(inputSrc, 'obj', 'libs'), rel: 'obj/libs', dir: true },
        { src: path.join(inputSrc, 'obj', 'vendor.a'), rel: '../escape.a' },
        { src: path.join(inputSrc, 'obj', 'vendor.a'), rel: 'src/main.c' },
      ],
      inputDst
    );
    check('export inputs: USER_OBJ copied into the skipped output dir', fs.readFileSync(path.join(inputDst, 'obj', 'vendor.a'), 'utf-8') === 'AR');
    check(
      'export inputs: -L directory copied without unrelated outputs',
      fs.existsSync(path.join(inputDst, 'obj', 'libs', 'helper.a')) && !fs.existsSync(path.join(inputDst, 'obj', 'stale.o'))
    );
    check('export inputs: traversal outside the export refused', !fs.existsSync(path.join(xw, 'escape.a')));
    check('export inputs: an already-copied file is not overwritten', fs.readFileSync(path.join(inputDst, 'src', 'main.c'), 'utf-8') === 'int main(void){return 0;}\n');
    // a -L dir that CONTAINS the export destination must not copy the
    // (partially filled) export into itself
    const containSrc = path.join(xw, 'contain');
    fs.mkdirSync(path.join(containSrc, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(containSrc, 'lib', 'a.a'), 'A');
    const containDst = path.join(containSrc, 'lib', 'export');
    fs.mkdirSync(containDst, { recursive: true });
    fs.writeFileSync(path.join(containDst, 'partial.txt'), 'P');
    copyExportInputs([{ src: path.join(containSrc, 'lib'), rel: 'libcopy', dir: true }], containDst);
    check(
      'export inputs: a -L dir containing the export does not copy the export into itself',
      fs.existsSync(path.join(containDst, 'libcopy', 'a.a')) && !fs.existsSync(path.join(containDst, 'libcopy', 'export'))
    );
  }

  // round39 P3: the guard must not pay a realpath PER ENTRY — patch the fs
  // module and count native realpath calls across a normal 240-file export
  {
    const perfRoot = path.join(xw, 'perf-src');
    const perfSub = path.join(perfRoot, 'sub');
    fs.mkdirSync(perfSub, { recursive: true });
    for (let i = 0; i < 120; i++) {
      fs.writeFileSync(path.join(perfRoot, `f${i}.c`), '// f\n');
      fs.writeFileSync(path.join(perfSub, `g${i}.c`), '// g\n');
    }
    const origReal = fs.realpathSync.native;
    let realCalls = 0;
    fs.realpathSync.native = (...args) => {
      realCalls++;
      return origReal.apply(fs, args);
    };
    try {
      const dstOut = path.join(xw, 'perf-dst');
      realCalls = 0;
      copyTree(perfRoot, dstOut, dstOut);
      const copied = fs.readdirSync(path.join(dstOut, 'sub')).length + fs.readdirSync(dstOut).filter((n) => n.endsWith('.c')).length;
      check('copyTree perf: all 240 files copied', copied === 240);
      // 1 = the once-per-export skipDir realpath (dst not created yet -> throws,
      // which still counts); files and the not-yet-existing sub stay at zero,
      // so with skipReal unknown the sub check fell back to the fold compare
      check('copyTree perf: 240-file export pays exactly one realpath', realCalls === 1);
      // the case-variant self-copy guard keeps working through the fold fast path
      const dstIn = path.join(perfRoot, 'EXPORT');
      fs.mkdirSync(dstIn, { recursive: true });
      realCalls = 0;
      copyTree(perfRoot, dstIn, dstIn);
      check('copyTree perf: case-variant export dir skipped, no nesting', !fs.existsSync(path.join(dstIn, 'export')) && !fs.existsSync(path.join(dstIn, 'EXPORT')));
      // 2 = skipDir precompute (dst exists now) + the one non-matching
      // subdirectory; the matched EXPORT entry itself costs zero
      check('copyTree perf: matched entry skipped with zero realpath', realCalls === 2);
    } finally {
      fs.realpathSync.native = origReal;
    }
    fs.rmSync(perfRoot, { recursive: true, force: true });
  }

  // round40 P3: a junction/symlink ALIAS of the export dir reports
  // isDirectory()===false — the guard must still recognise it (the old
  // behaviour copied the alias and died with EPERM)
  {
    const jw = path.join(xw, 'junction-case');
    const realDir = path.join(jw, 'realExport');
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'x.c'), '// x\n');
    fs.writeFileSync(path.join(jw, 'top.c'), '// top\n');
    const alias = path.join(jw, 'alias');
    let aliasOk = true;
    try {
      fs.symlinkSync(realDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      aliasOk = false; // host refuses symlinks — skip this probe
    }
    if (aliasOk) {
      // realistic shape: the command passes the export dir BOTH as dst and
      // skipDir; the junction `alias` points at that same dir
      copyTree(jw, realDir, realDir);
      check('junction alias: skipped without EPERM', !fs.existsSync(alias + '/alias') && !fs.existsSync(path.join(realDir, 'alias')));
      check('junction alias: sibling files still copied', fs.existsSync(path.join(realDir, 'top.c')));
    } else {
      console.log('SKIP  junction alias probe (host refuses symlinks)');
    }
  }
  fs.rmSync(xw, { recursive: true, force: true });
}

// The synthetic blocks above (export helpers included) already ran — their
// failures must fail the suite even when the optional real tree or MRS2 install is absent.
if (!PROJ || !tc) {
  fs.rmSync(WS, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILURES` : '\nall cmake tests passed (real-tree fixtures skipped)');
  process.exit(failures ? 1 : 0);
}

// ---- forced includes (-include), system paths and assembler includes ----
// previously the generator harvested only bare -I from C/C++ (skipIncludes
// removes ALL include forms from the flag strings) and dropped assembler
// includes entirely — CMake builds lost those paths
{
  const projInc = path.join(WS, 'proj-inc');
  fs.cpSync(PROJ, projInc, { recursive: true });
  // round18 gate: materialize the copied EVT tree's PARENT-linked SRC dirs
  const { readProjectFile: readPfInc } = require('../out/core/projectFile.js');
  for (const l of readPfInc(projInc).linkedResources) fs.mkdirSync(l.location, { recursive: true });
  fs.mkdirSync(path.join(projInc, 'sysinc'), { recursive: true });
  fs.mkdirSync(path.join(projInc, 'asminc'), { recursive: true });
  fs.writeFileSync(path.join(projInc, 'sysinc', 'force.h'), '#pragma once\n');
  const cpInc = Cproject.load(projInc);
  cpInc.addToListOption('c.compiler.include.systempaths', path.join(projInc, 'sysinc'));
  cpInc.addToListOption('c.compiler.include.files', path.join(projInc, 'sysinc', 'force.h'));
  cpInc.addToListOption('assembler.include.paths', path.join(projInc, 'asminc'));
  cpInc.save();
  const cpIncR = Cproject.load(projInc);
  const fileInc = path.join(WS, 'CMakeLists-inc.txt');
  const builtInc = buildCMakeContent(cpIncR, tc, fileInc);
  const rawInc = fs.readFileSync(fileInc, 'utf-8');
  const incBlock = (rawInc.match(/include_directories\([\s\S]*?\)\r\n/) || [''])[0];
  check('systempaths reach include_directories', incBlock.includes('"sysinc"'));
  check('assembler include paths reach include_directories', incBlock.includes('"asminc"'));
  // round16 P3 item 92: the compile cwd is `<proj>/build`, so the relative
  // forced include is anchored to the source dir
  check(
    'forced -include file stays in CMAKE_C_FLAGS, anchored to the source tree',
    /set\(CMAKE_C_FLAGS "[\s\S]*?-include\\"\$\{CMAKE_CURRENT_SOURCE_DIR\}\/sysinc\/force\.h\\"/.test(rawInc)
  );
  check('include count reflects the harvest', builtInc.includeCount >= 2);
  fs.rmSync(projInc, { recursive: true, force: true });
}

// ---- static-library project exports as add_library (MRS2 lib branch) ----
// previously isExecutable was hardcoded true: a lib's sources hit the
// executable link path and failed on undefined `main`
{
  const projLib = path.join(WS, 'proj-lib');
  fs.cpSync(PROJ, projLib, { recursive: true });
  const { readProjectFile: readPfLib } = require('../out/core/projectFile.js');
  for (const l of readPfLib(projLib).linkedResources) fs.mkdirSync(l.location, { recursive: true });
  const cpLib = Cproject.load(projLib);
  cpLib.setBuildIdentity({ artifactType: 'staticLib', artifactExtension: 'a' });
  cpLib.save();
  const cpLibR = Cproject.load(projLib);
  const fileLib = path.join(WS, 'CMakeLists-lib.txt');
  const builtLib = buildCMakeContent(cpLibR, tc, fileLib);
  const rawLib = fs.readFileSync(fileLib, 'utf-8');
  check('static lib: add_library emitted, no add_executable', /add_library\("\$\{TARGET_ARTIFACT\}" \$\{SRC_FILES\}( \$\{USER_OBJS\})?\)/.test(rawLib) && !rawLib.includes('add_executable'));
  check('static lib: archive rules via CMAKE_AR', rawLib.includes('CMAKE_C_ARCHIVE_CREATE "<CMAKE_AR> crs') && rawLib.includes('CMAKE_ASM_ARCHIVE_CREATE'));
  check('static lib: no link flags / post-build steps', !rawLib.includes('LINK_FLAGS "') && !rawLib.includes('add_custom_command'));
  check('static lib: result reports library', builtLib.isExecutable === false);
  fs.rmSync(projLib, { recursive: true, force: true });
}

// ---- picolibc reaches CMAKE link flags (round37 P2) ----
{
  const projP = path.join(WS, 'proj-picolibc');
  fs.cpSync(PROJ, projP, { recursive: true });
  const { readProjectFile: readPfP } = require('../out/core/projectFile.js');
  for (const l of readPfP(projP).linkedResources) fs.mkdirSync(l.location, { recursive: true });
  const cpP = Cproject.load(projP);
  cpP.setOptionValue('c.linker.picolibc', 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.picolibc.minimal');
  cpP.save();
  const cpPR = Cproject.load(projP);
  const fileP = path.join(WS, 'CMakeLists-picolibc.txt');
  buildCMakeContent(cpPR, tc, fileP);
  const rawP = fs.readFileSync(fileP, 'utf-8');
  check(
    'CMake link flags: picolibc minimal emits __m_ defsyms + specs',
    rawP.includes('vfprintf=__m_vfprintf') && rawP.includes('vfscanf=__m_vfscanf') && rawP.includes('--specs=picolibc.specs')
  );
  check('CMake link flags: nano suppressed while picolibc is active', !rawP.includes('--specs=nano.specs'));
  const cflagsP = rawP.split(/\r?\n/).find((l) => l.startsWith('set(CMAKE_C_FLAGS')) || '';
  check(
    'CMake compile flags: picolibc specs reach CMAKE_C_FLAGS (round38 P2)',
    cflagsP.includes('--specs=picolibc.specs') && !cflagsP.includes('--specs=nano.specs')
  );
  fs.rmSync(projP, { recursive: true, force: true });
}

fs.rmSync(WS, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURES` : '\nall cmake tests passed');
process.exit(failures ? 1 : 0);
