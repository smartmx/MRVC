/*
 * Bare project-root include resolution.
 *
 * MRS templates store the project root itself in the C/C++ compiler include
 * list as `"${workspace_loc:/${ProjName}}"` — no trailing segment. MRS's
 * makefile generator emits `-I"<project dir>"` for it, which is the only way
 * root-level headers (e.g. CH58x_NFCA_LIB.h sitting next to NFC_LIB.wvproj)
 * are found from sources in subdirectories.
 *
 * Regression: the generic `${workspace_loc:/…}` catch-all used to run first,
 * take the literal `${ProjName}` macro as a path segment, resolve to
 * `<root>/${ProjName}` (a path that never exists) and get dropped by
 * dropMissing — so MRVC-generated makefiles silently lost the root -I.
 */
const path = require('path');
const fs = require('fs');
const { convertLogicToFullPath, resolveLocationUri, makeLocationUri, toPosix } = require('../out/core/macros.js');
const { Cproject } = require('../out/core/cproject.js');
const { cCompilerOptions, cppCompilerOptions, assemblerOptions } = require('../out/core/flags.js');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : '  ' + detail}`);
  if (!cond) failures++;
};

const scratch = path.join(__dirname, '..', '.scratch', 'macros');
fs.rmSync(scratch, { recursive: true, force: true });
const proj = path.join(scratch, 'NFC_LIB');
fs.mkdirSync(path.join(proj, 'Core'), { recursive: true });

const posixLowerDrive = (p) => p.split('\\').join('/').replace(/^([A-Za-z]):/, (m) => m.toLowerCase());

// --- 1. convertLogicToFullPath: every bare/root spelling resolves to the root
for (const v of [
  '${workspace_loc:/${ProjName}}',
  '"${workspace_loc:/${ProjName}}"',
  '${workspace_loc:/${ProjName}/}',
  '${workspace_loc:/${ProjName}/.}',
  '${workspace_loc:/}',
]) {
  const r = convertLogicToFullPath(proj, 'NFC_LIB', v, new Map());
  check(`root form ${v} -> project root`, r === path.normalize(proj), `got ${r}`);
}

// subpath still resolves normally (no regression on the existing forms)
check(
  'subpath form -> <root>/Core',
  convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:/${ProjName}/Core}', new Map()) === path.join(proj, 'Core')
);
// round14 #10: ${project} root and backslash forms
check(
  'round14 #10: ${project} bare, slash, and backslash forms resolve cleanly',
  convertLogicToFullPath(proj, 'NFC_LIB', '${project}', new Map()) === path.normalize(proj) &&
    convertLogicToFullPath(proj, 'NFC_LIB', '${project}\\', new Map()) === path.normalize(proj) &&
    convertLogicToFullPath(proj, 'NFC_LIB', '${project}\\Core', new Map()) === path.join(proj, 'Core')
);
// round15 #17: ${workspace_loc:/${ProjName}\...} backslash forms resolve cleanly
fs.mkdirSync(path.join(proj, 'Core', 'Sub'), { recursive: true });
check(
  'round15 #17: ${workspace_loc:/${ProjName}\\...} backslash forms resolve cleanly',
  convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:/${ProjName}\\}', new Map()) === path.normalize(proj) &&
    convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:/${ProjName}\\Core}', new Map()) === path.join(proj, 'Core') &&
    convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:/${ProjName}\\Core\\Sub}', new Map()) === path.join(proj, 'Core', 'Sub') &&
    convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:\\}', new Map()) === path.normalize(proj)
);

// --- 2. compiler flags: root -I present, missing dir dropped, relative kept
const OPT = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.';
const makeCproject = (suffix, values) => `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<cproject>
	<cconfiguration id="x">
		<storageModule moduleId="cdtBuildSystem">
			<configuration artifactName="\${ProjName}" name="obj">
				<folderInfo name="/">
					<toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.elf.release">
						<option superClass="${OPT}${suffix}" valueType="includePath">
${values.map((v) => `							<listOptionValue builtIn="false" value="&quot;${v}&quot;"/>`).join('\n')}
						</option>
					</toolChain>
				</folderInfo>
			</configuration>
		</storageModule>
	</cconfiguration>
</cproject>`;

const C_VALUES = [
  '${workspace_loc:/${ProjName}}',
  '${workspace_loc:/${ProjName}/Core}',
  '${workspace_loc:/${ProjName}/Missing}',
  '../',
];
const cDir = path.join(scratch, 'c');
fs.mkdirSync(path.join(cDir, 'Core'), { recursive: true });
fs.writeFileSync(path.join(cDir, '.cproject'), makeCproject('c.compiler.include.paths', C_VALUES));
const cCp = Cproject.load(cDir);

const cFlags = cCompilerOptions(cCp, false, '2x');
const rootFlag = `-I"${posixLowerDrive(cDir)}"`;
const coreFlag = `-I"${posixLowerDrive(path.join(cDir, 'Core'))}"`;
check('C flags carry -I"<project root>"', cFlags.includes(rootFlag), cFlags);
check('C flags keep an existing subdir -I', cFlags.includes(coreFlag), cFlags);
check('C flags drop a missing include dir', !cFlags.includes('Missing'), cFlags);
check('C flags keep a plain relative entry', cFlags.includes('-I"../"'), cFlags);
check('root -I does not leak a literal ${ProjName}', !cFlags.includes('${ProjName}'), cFlags);

const cppDir = path.join(scratch, 'cpp');
fs.mkdirSync(cppDir, { recursive: true });
fs.writeFileSync(path.join(cppDir, '.cproject'), makeCproject('cpp.compiler.include.paths', ['${workspace_loc:/${ProjName}}']));
const cppCp = Cproject.load(cppDir);

const cppFlags = cppCompilerOptions(cppCp, false, '2x');
check('C++ flags carry -I"<project root>"', cppFlags.includes(`-I"${posixLowerDrive(cppDir)}"`), cppFlags);

// the ASM include list shares the same resolver — the bare root form must
// reach the assembler recipe as -I"<project root>" too (MRS emits -I in ASM
// rules exactly like C/C++, e.g. the FreeRTOS/HarmonyOS EVT asm rules)
const asmDir = path.join(scratch, 'asm');
fs.mkdirSync(path.join(asmDir, 'Core'), { recursive: true });
fs.writeFileSync(path.join(asmDir, '.cproject'), makeCproject('assembler.include.paths', C_VALUES));
const asmCp = Cproject.load(asmDir);

const asmFlags = assemblerOptions(asmCp, false, '2x');
check('ASM flags carry -I"<project root>"', asmFlags.includes(`-I"${posixLowerDrive(asmDir)}"`), asmFlags);
check('ASM flags keep an existing subdir -I', asmFlags.includes(`-I"${posixLowerDrive(path.join(asmDir, 'Core'))}"`), asmFlags);
check('ASM flags drop a missing include dir', !asmFlags.includes('Missing'), asmFlags);
check('ASM flags keep a plain relative entry', asmFlags.includes('-I"../"'), asmFlags);
check('ASM flags do not leak a literal ${ProjName}', !asmFlags.includes('${ProjName}'), asmFlags);

// -isystem lists share the resolver as well (no dropMissing there — MRS keeps
// every resolved entry); the bare root form must not leak the macro either
const sysDir = path.join(scratch, 'sys');
fs.mkdirSync(sysDir, { recursive: true });
fs.writeFileSync(path.join(sysDir, '.cproject'), makeCproject('c.compiler.include.systempaths', ['${workspace_loc:/${ProjName}}']));
const sysCp = Cproject.load(sysDir);

const sysFlags = cCompilerOptions(sysCp, false, '2x');
check('C -isystem carries the project root', sysFlags.includes(`-isystem"${posixLowerDrive(sysDir)}"`), sysFlags);

// --- round16 #50: file: URI semantics (UNC authority + POSIX absolute)
{
  const w = path.win32;
  const unc = w.normalize('\\\\server\\share\\x');
  if (process.platform === 'win32') {
    const uri = makeLocationUri(proj, unc);
    check('round16 #50: UNC target is written with a proper file:// authority', uri === 'file://server/share/x', uri);
    check('round16 #50: makeLocationUri/resolveLocationUri round-trips UNC', resolveLocationUri(proj, uri) === unc, resolveLocationUri(proj, uri));
    check('round16 #50: file://server/share/x parses back to a UNC path', resolveLocationUri(proj, 'file://server/share/x') === unc, resolveLocationUri(proj, 'file://server/share/x'));
    check(
      'round16 #50: file:/server/share/x (legacy UNC spelling) parses back to a UNC path',
      resolveLocationUri(proj, 'file:/server/share/x') === unc,
      resolveLocationUri(proj, 'file:/server/share/x')
    );
    check('round16 #50: file:/C:/work/inc is a drive path', resolveLocationUri(proj, 'file:/C:/work/inc') === w.normalize('C:\\work\\inc'));
    check('round16 #50: file:///C:/work/inc (empty authority) is a drive path', resolveLocationUri(proj, 'file:///C:/work/inc') === w.normalize('C:\\work\\inc'));
    // a POSIX absolute URI is not a Windows path; it must at least stay
    // ROOTED and never be joined to the project root (the old code returned
    // `home\u\lib`, a project-relative path)
    const posixAbs = resolveLocationUri(proj, 'file:/home/u/lib');
    check('round16 #50: POSIX absolute URI keeps a root (never project-relative)', w.isAbsolute(posixAbs) && w.basename(posixAbs) === 'lib', posixAbs);
  } else {
    check('round16 #50: POSIX absolute URI keeps its leading slash', resolveLocationUri(proj, 'file:/home/u/lib') === '/home/u/lib', resolveLocationUri(proj, 'file:/home/u/lib'));
    const target = path.join(path.dirname(proj), 'Shared');
    const back = resolveLocationUri(proj, makeLocationUri(proj, target));
    check('round16 #50: PARENT-N POSIX round trip', back === path.normalize(target), back);
  }
}

// --- round16 #51: PARENT-N expansion is capped and stops at the root
{
  const t0 = Date.now();
  const deep = resolveLocationUri(proj, 'PARENT-1000000000000000-PROJECT_LOC/x');
  const ms = Date.now() - t0;
  check('round16 #51: a quadrillion-level PARENT-N returns promptly', ms < 1000 && path.basename(deep) === 'x', `${deep} in ${ms} ms`);
  const huge = resolveLocationUri(proj, `PARENT-${'9'.repeat(400)}-PROJECT_LOC/x`);
  check('round16 #51: an overlong digit string cannot hang', path.basename(huge) === 'x', huge);
  check(
    'round16 #51: normal PARENT-1 expansion still works',
    resolveLocationUri(proj, 'PARENT-1-PROJECT_LOC/x') === path.normalize(path.join(path.dirname(proj), 'x'))
  );
}

// --- round16 #73: backslash normalization stays platform-gated
{
  check(
    'round16 #73: toPosix converts backslashes only on win32',
    process.platform === 'win32' ? toPosix('a\\b') === 'a/b' : toPosix('a\\b') === 'a\\b'
  );
  if (process.platform === 'win32') {
    check(
      'round16 #73: Windows macro backslash subpaths still resolve',
      convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:/${ProjName}\\Core}', new Map()) === path.join(proj, 'Core') &&
        convertLogicToFullPath(proj, 'NFC_LIB', '${project}\\Core', new Map()) === path.join(proj, 'Core')
    );
  } else {
    // discriminating case for the GATING itself: the pre-fix code split on
    // backslashes on EVERY platform, so on POSIX this token must stay ONE
    // path segment (round16 follow-up — the win32-only asserts above pass
    // against both implementations)
    const posix = convertLogicToFullPath(proj, 'NFC_LIB', '${workspace_loc:/${ProjName}/a\\b}', new Map());
    check('round16 #73: POSIX keeps a backslash inside the file name', posix === path.join(proj, 'a\\b'), String(posix));
  }
}

// --- round16 #82: root spellings with no path segments resolve to the root
{
  const links = new Map([['LIB', path.join(scratch, 'lib')]]);
  for (const v of [
    '${workspace_loc:/${ProjName}/.}',
    '${workspace_loc:/${ProjName}//}',
    '${workspace_loc:/${ProjName}/./}',
    '${workspace_loc:/${ProjName}\\.}',
    '${project}/.',
    '${project}//',
  ]) {
    const r = convertLogicToFullPath(proj, 'NFC_LIB', v, links);
    check(`round16 #82: root spelling ${v} resolves to the project root`, r === path.normalize(proj), `got ${r}`);
  }
  if (process.platform === 'win32') {
    // `\` is a Windows separator; on POSIX it is a legal filename character
    const r = convertLogicToFullPath(proj, 'NFC_LIB', '${project}\\.', links);
    check('round16 #82: Windows ${project}\\. root spelling resolves to the project root', r === path.normalize(proj), `got ${r}`);
  }
}

// --- round16 #72: a corrupt flag store is never silently replaced
// (colorMarks has no test file of its own in this cluster; keep the
// regression next to the other pure-core checks so it runs with this suite)
{
  const { setMark, listMarks } = require('../out/core/colorMarks.js');
  const root = path.join(scratch, 'flags');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, '.mrs'), { recursive: true });
  const store = path.join(root, '.mrs', 'preferredColor.json');
  const links = new Map();
  fs.writeFileSync(store, JSON.stringify({ details: [{ logic_file: 'src/a.c', color: 'Green' }] }), 'utf-8');
  setMark(root, links, 'src/b.c', 'Red');
  check('round16 #72: a valid store keeps existing marks on setMark', listMarks(root, links).length === 2);
  const corrupt = '{"details": [';
  fs.writeFileSync(store, corrupt, 'utf-8');
  let error = '';
  try {
    setMark(root, links, 'src/c.c', 'Blue');
  } catch (e) {
    error = String(e && e.message);
  }
  check('round16 #72: corrupt store refuses the write with a readable error', /not valid preferredColor JSON/.test(error), error);
  check('round16 #72: corrupt store is left byte-identical', fs.readFileSync(store, 'utf-8') === corrupt);
}

if (failures > 0) {
  console.log(`\n${failures} FAILED`);
  process.exit(1);
}
console.log('\nall macros assertions passed');
