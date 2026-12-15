/*
 * Assembly navigation tests (0.3.8): the pure-Node core of the .s/.S
 * Go-to-Definition provider (src/core/asmNav.ts) — comment/register/
 * mnemonic masking, #include/.include extraction, GAS numeric labels
 * (1b/1f), local .equ/.set/#define labels, GNU ld symbol lookup with
 * block-comment skipping, include resolution over -I dirs, and the
 * owning-project ranking that keeps EVT-style cross-project duplicate
 * symbols (main/SystemInit/handlers) from mis-jumping.
 *
 * Run: node tools/asmnav-test.js   (needs the compiled out/core/asmNav.js)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || detail === undefined ? '' : '  ' + detail}`);
  if (!cond) failures++;
};

const {
  isInLineComment,
  isInBlockComment,
  extractAsmCursorTarget,
  findLocalAsmDefinitions,
  findLinkerScriptSymbol,
  indexAsmDefinitions,
  indexLinkerScriptSymbolsFromText,
  resolveIncludeDir,
  resolveIncludeFile,
  rankWorkspaceSymbolCandidates,
} = require('../out/core/asmNav.js');

// ---- comment masking
check('mask: `call main # note` cursor in the comment is masked', isInLineComment('call main # note', 13) === true);
check('mask: `// SystemInit` cursor inside is masked', isInLineComment('// SystemInit', 5) === true);
check('mask: a #include line is NOT a comment at the directive', isInLineComment('#include "ch32v30x.h"', 2) === false);
check('mask: plain code is not masked', isInLineComment('la a0, SystemInit', 6) === false);

// ---- cursor target extraction
const at = (line, col) => extractAsmCursorTarget(line, col);
let t = at('#include "ch32v30x.h"', 10);
check('target: #include spec extracted', t !== null && t.kind === 'include' && t.spec === 'ch32v30x.h', JSON.stringify(t));
t = at('.include "macros.inc"', 12);
check('target: .include spec extracted', t !== null && t.kind === 'include' && t.spec === 'macros.inc', JSON.stringify(t));
t = at('bne a0, a1, 1b', 13);
check('target: 1b is a backward numeric label', t !== null && t.kind === 'numeric-label' && t.label === '1' && t.dir === 'b', JSON.stringify(t));
t = at('1: bne a0, a1, 1f', 15);
check('target: 1f is a forward numeric label', t !== null && t.kind === 'numeric-label' && t.dir === 'f', JSON.stringify(t));
t = at('addi sp,sp,-16', 12);
check('target: an immediate number is not navigable', t === null, JSON.stringify(t));
t = at('mv sp, a0', 3);
check('target: ABI register sp is not navigable', t === null, JSON.stringify(t));
check('target: x10 register form is not navigable', at('csrr x10, mepc', 6) === null);
t = at('fmv.s fa3, ft0', 7);
check('target: float ABI register fa3 is not navigable', t === null, JSON.stringify(t));
check('target: float ABI register ft0 is not navigable', at('fmv.s fa3, ft0', 12) === null);
t = at('call main', 5);
check('target: call main yields the symbol', t !== null && t.kind === 'symbol' && t.name === 'main', JSON.stringify(t));
// GNU-as local labels carry a leading dot — the token must keep it, or the
// lookup would search "Lloop" and miss (or mismatch) the real `.Lloop:`
t = at('j .Lloop', 4);
check('target: .Lloop keeps its leading dot', t !== null && t.kind === 'symbol' && t.name === '.Lloop', JSON.stringify(t));
t = at('j .Ldone', 2);
check('target: .Ldone extracted at the dot itself', t !== null && t.kind === 'symbol' && t.name === '.Ldone', JSON.stringify(t));
t = at('la a0, SystemInit', 10);
check('target: la a0, SystemInit yields the symbol', t !== null && t.kind === 'symbol' && t.name === 'SystemInit', JSON.stringify(t));
t = at('la gp, __global_pointer$', 9);
check('target: linker symbols keep their trailing $', t !== null && t.kind === 'symbol' && t.name === '__global_pointer$', JSON.stringify(t));
t = at('.word NMI_Handler', 6);
check('target: .word handler reference yields the symbol', t !== null && t.kind === 'symbol' && t.name === 'NMI_Handler', JSON.stringify(t));
check('target: ret is masked as a zero-operand mnemonic', at('ret', 1) === null);
check('target: cursor on whitespace yields nothing', at('la a0, SystemInit', 5) === null);
check('target: cursor inside a # comment yields nothing', at('call main # note', 12) === null);
// H1 companion: block comments (WCH startup banners) mask the document too
const bannerOne = ['/* banner with main inside */', 'call main'].join('\n');
check('block: inside a same-line banner is masked', isInBlockComment(bannerOne, bannerOne.indexOf('main')) === true);
check('block: code after the closer is not masked', isInBlockComment(bannerOne, bannerOne.lastIndexOf('main')) === false);
const bannerMulti = ['/*', ' * main lives here', ' */', 'call main'].join('\n');
check('block: a banner opened by an EARLIER line masks inner words', isInBlockComment(bannerMulti, bannerMulti.indexOf('lives')) === true);
check('block: code after the multi-line banner is clean', isInBlockComment(bannerMulti, bannerMulti.lastIndexOf('main')) === false);

// round16 #52: strings and line comments are skipped, block comments do NOT
// nest — a stray `/*` in a string/comment must not silence the rest of the file
{
  const strDoc = ['  .string "src/*.c"', 'call main'].join('\n');
  check('block: `/*` inside a quoted string does not open a comment', isInBlockComment(strDoc, strDoc.lastIndexOf('main')) === false);
  const lineDoc = ['// glob src/*.c', 'call main'].join('\n');
  check('block: `/*` inside a `//` comment does not open a comment', isInBlockComment(lineDoc, lineDoc.lastIndexOf('main')) === false);
  const hashDoc = ['# glob src/*.c', 'call main'].join('\n');
  check('block: `/*` inside a `#` comment does not open a comment', isInBlockComment(hashDoc, hashDoc.lastIndexOf('main')) === false);
  const dirDoc = ['#define GLOB "src/*.c"', 'call main'].join('\n');
  check('block: `/*` inside a string on a cpp directive line does not open a comment', isInBlockComment(dirDoc, dirDoc.lastIndexOf('main')) === false);
  const nestedDoc = ['/* outer /* inner */', 'call main'].join('\n');
  check('block: block comments are not nestable (the first `*/` closes)', isInBlockComment(nestedDoc, nestedDoc.lastIndexOf('main')) === false);
  const openDoc = ['/* banner', 'call main'].join('\n');
  check('block: a real unterminated banner still masks later lines', isInBlockComment(openDoc, openDoc.lastIndexOf('main')) === true);
  const escDoc = ['  .string "a\\"/*b"', 'call main'].join('\n');
  check('block: an escaped quote keeps the scanner inside the string', isInBlockComment(escDoc, escDoc.lastIndexOf('main')) === false);
}

// ---- round16 #53: -I dirs resolve with path.win32 semantics against the
// BUILD directory (the makefile cwd), never the extension host cwd/current
// drive — `C:inc` is drive-relative and `\inc` is root-relative
{
  const w = path.win32;
  const same = resolveIncludeDir('C:inc', 'C:\\work\\proj\\obj');
  check('incdir: C:inc on the build drive resolves under the build dir', same === w.normalize('C:\\work\\proj\\obj\\inc'), same);
  const cross = resolveIncludeDir('C:inc', 'D:\\work\\proj\\obj');
  check('incdir: C:inc on another drive resolves on that drive root (never host cwd)', cross === w.normalize('C:\\inc'), cross);
  const rooted = resolveIncludeDir('\\inc', 'D:\\work\\proj\\obj');
  check('incdir: \\inc resolves on the BUILD drive root', rooted === w.normalize('D:\\inc'), rooted);
  const rel = resolveIncludeDir('inc', 'D:\\work\\proj\\obj');
  check('incdir: an ordinary relative dir resolves under the build dir', rel === w.normalize('D:\\work\\proj\\obj\\inc'), rel);
  const abs = resolveIncludeDir('E:\\sdk\\inc', 'D:\\work\\proj\\obj');
  check('incdir: a fully qualified dir is kept', abs === w.normalize('E:\\sdk\\inc'), abs);
  const fwd = resolveIncludeDir('C:inc', 'D:/work/obj');
  check('incdir: forward-slash build dir spells the drive the same way', fwd === w.normalize('C:\\inc'), fwd);
}

// ---- local definitions (labels / .equ / #define / numeric)
const doc = [
  '1: bne a0, a1, 1f',
  '2: j handle_reset',
  '1: nop',
  '.equ STACK_SIZE, 0x400',
  '#define USE_API 1',
  'handle_reset:',
  '  call main',
  '  j 1b',
  '.equ eq, 1',
  '#define def 1',
].join('\n');
const nl = (dir) => findLocalAsmDefinitions(doc, { kind: 'numeric-label', label: '1', dir }, 7);
let hits = nl('b');
check('numeric: 1b from line 7 lands on the NEAREST 1: above (line 2)', hits.length === 1 && hits[0].line === 2, JSON.stringify(hits));
hits = nl('f');
check('numeric: 1f has no label below — empty', hits.length === 0, JSON.stringify(hits));
hits = findLocalAsmDefinitions(doc, { kind: 'numeric-label', label: '1', dir: 'f' }, 0);
check('numeric: 1f from line 0 lands on line 2', hits.length === 1 && hits[0].line === 2, JSON.stringify(hits));
hits = findLocalAsmDefinitions(doc, { kind: 'symbol', name: 'handle_reset' }, 1);
check('label: handle_reset defined at line 5 (cursor line 1 self-alias skipped)', hits.length === 1 && hits[0].line === 5, JSON.stringify(hits));
hits = findLocalAsmDefinitions(doc, { kind: 'symbol', name: 'STACK_SIZE' }, 6);
check('.equ: STACK_SIZE found on line 3', hits.length === 1 && hits[0].line === 3, JSON.stringify(hits));
hits = findLocalAsmDefinitions(doc, { kind: 'symbol', name: 'USE_API' }, 6);
check('#define: USE_API found on line 4', hits.length === 1 && hits[0].line === 4, JSON.stringify(hits));
hits = findLocalAsmDefinitions(doc, { kind: 'symbol', name: 'eq' }, 0);
check('.equ: short name `eq` column points at the symbol (not inside .equ)', hits.length === 1 && hits[0].line === 8 && hits[0].col === 5, JSON.stringify(hits));
hits = findLocalAsmDefinitions(doc, { kind: 'symbol', name: 'def' }, 0);
check('#define: short name `def` column points at the symbol', hits.length === 1 && hits[0].line === 9 && hits[0].col === 8, JSON.stringify(hits));

// ---- .L local labels (review P2): the dotted token must match the dotted
// definition, and a bare same-name label must NOT shadow it
{
  const ldoc = ['.Lloop:', '  j .Lloop', 'Lloop:', '  nop', '  j .Lloop'].join('\n');
  const lh = findLocalAsmDefinitions(ldoc, { kind: 'symbol', name: '.Lloop' }, 1);
  check('.L: the dotted reference resolves to the DOTTED label (line 0)', lh.length === 1 && lh[0].line === 0, JSON.stringify(lh));
  const lh2 = findLocalAsmDefinitions(ldoc, { kind: 'symbol', name: '.Lloop' }, 4);
  check('.L: the later dotted reference still finds only line 0', lh2.length === 1 && lh2[0].line === 0, JSON.stringify(lh2));
  const bh = findLocalAsmDefinitions(ldoc, { kind: 'symbol', name: 'Lloop' }, 4);
  check('.L: the bare Lloop still finds its own bare label (line 2)', bh.length === 1 && bh[0].line === 2, JSON.stringify(bh));
}

// ---- same-line backward numeric label (review P3): the legal one-liner
// `1: j 1b` must resolve to THIS line's `1:` — the reference column puts
// the definition strictly before it
{
  const sdoc = ['1: nop', '2: j 1b', '1: j 1b', '3: nop'].join('\n');
  const sh = findLocalAsmDefinitions(sdoc, { kind: 'numeric-label', label: '1', dir: 'b' }, 2, 7);
  check('same-line: 1b at col 7 lands on THIS line 2 label', sh.length === 1 && sh[0].line === 2, JSON.stringify(sh));
  const sh2 = findLocalAsmDefinitions(sdoc, { kind: 'numeric-label', label: '1', dir: 'b' }, 1, 7);
  check('same-line: without a same-line def, 1b from line 1 lands on line 0', sh2.length === 1 && sh2[0].line === 0, JSON.stringify(sh2));
  const sh3 = findLocalAsmDefinitions(sdoc, { kind: 'numeric-label', label: '1', dir: 'b' }, 2, -1);
  check('same-line: no column given keeps the legacy cross-line search (line 1 has no 1:, so line 0)', sh3.length === 1 && sh3[0].line === 0, JSON.stringify(sh3));
}

// ---- GNU ld script lookup (block comments blanked, line numbers true)
const tmpDir = path.join(os.tmpdir(), 'mrvc-asmnav-test');
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(path.join(tmpDir, 'inc'), { recursive: true });
const ldFile = path.join(tmpDir, 'Link.ld');
fs.writeFileSync(
  ldFile,
  ['/* the old _eusrstack note lives in a comment */', '_eusrstack = ORIGIN(FLASH) + LENGTH(FLASH);', 'PROVIDE(_sbss = _ebss);', 'PROVIDE_HIDDEN(__global_pointer$ = . + 0x800);', 'PROVIDE(OV = .);', ''].join('\n')
);
let ld = findLinkerScriptSymbol(ldFile, '_eusrstack');
check('ld: _eusrstack assignment found on line 1 (comment on line 0 skipped)', ld !== null && ld.line === 1 && ld.col === 0, JSON.stringify(ld));
ld = findLinkerScriptSymbol(ldFile, '_sbss');
check('ld: PROVIDE(_sbss = …) found on line 2', ld !== null && ld.line === 2, JSON.stringify(ld));
ld = findLinkerScriptSymbol(ldFile, '__global_pointer$');
check('ld: PROVIDE_HIDDEN with $ suffix found on line 3', ld !== null && ld.line === 3, JSON.stringify(ld));
ld = findLinkerScriptSymbol(ldFile, 'comment');
check('ld: a word inside the block comment is not a symbol', ld === null, JSON.stringify(ld));
ld = findLinkerScriptSymbol(ldFile, 'OV');
check('ld: short name `OV` column points at the symbol (not inside PROVIDE)', ld !== null && ld.line === 4 && ld.col === 8, JSON.stringify(ld));
ld = findLinkerScriptSymbol(path.join(tmpDir, 'missing.ld'), '_eusrstack');
check('ld: a missing script file degrades to null', ld === null);

// ---- include resolution over -I dirs
fs.writeFileSync(path.join(tmpDir, 'main.S'), '');
fs.writeFileSync(path.join(tmpDir, 'header.h'), '');
fs.writeFileSync(path.join(tmpDir, 'inc', 'ch32v30x.h'), '');
const incDirs = [path.join(tmpDir, 'inc')];
let inc = resolveIncludeFile('header.h', path.join(tmpDir, 'main.S'), incDirs);
check('include: sibling header resolves next to the .S first', inc !== null && path.basename(inc) === 'header.h', String(inc));
inc = resolveIncludeFile('ch32v30x.h', path.join(tmpDir, 'main.S'), incDirs);
check('include: -I dir member resolves through the include path', inc !== null && path.basename(inc) === 'ch32v30x.h', String(inc));
inc = resolveIncludeFile('nope.h', path.join(tmpDir, 'main.S'), incDirs);
check('include: an unknown header degrades to null', inc === null);

// ---- owning-project ranking (EVT duplicate-symbol guard)
const A = path.join(tmpDir, 'projA');
const B = path.join(tmpDir, 'projB');
const projectFiles = new Set([
  path.join(A, 'main.c'),
  path.join(A, 'main.h'),
  path.join(A, 'startup.S'),
].map((f) => f.toLowerCase()));
const candidates = [
  { name: 'SystemInit', file: path.join(B, 'system_B.c'), line: 4, col: 0, kindTag: 'function' },
  { name: 'SystemInit', file: path.join(A, 'main.h'), line: 2, col: 0, kindTag: 'function' },
  { name: 'SystemInit', file: path.join(A, 'main.c'), line: 10, col: 0, kindTag: 'function' },
  { name: 'SystemInit', file: path.join(A, 'startup.S'), line: 33, col: 6, kindTag: 'other' },
  { name: 'SystemInit', file: path.join(A, 'main.c'), line: 10, col: 0, kindTag: 'function' }, // exact duplicate
  { name: 'SystemInitX', file: path.join(A, 'main.c'), line: 99, col: 0, kindTag: 'function' }, // not exact
];
const ranked = rankWorkspaceSymbolCandidates(candidates, 'SystemInit', {
  currentFile: path.join(A, 'startup.S'),
  currentLine: 33,
  projectFiles,
  projectRoot: A,
});
check(
  'rank: owning-project .c first, then .h, foreign project last; self-line, duplicate and non-exact dropped',
  ranked.length === 3 &&
    ranked[0].file === path.join(A, 'main.c') &&
    ranked[0].line === 10 &&
    ranked[1].file === path.join(A, 'main.h') &&
    ranked[2].file === path.join(B, 'system_B.c'),
  JSON.stringify(ranked.map((r) => `${r.file}:${r.line}`))
);

// H1: cpptools names functions WITH their parameter list — the ranking must
// strip it (keeping class qualifiers, so members do not answer globals)
const cppNames = [
  { name: 'SystemInit(void)', file: path.join(A, 'main.c'), line: 10, col: 0, kindTag: 'function' },
  { name: 'Foo::SystemInit(void)', file: path.join(B, 'cxx.cpp'), line: 3, col: 0, kindTag: 'function' },
  { name: 'SystemInitEx(void)', file: path.join(A, 'main.h'), line: 5, col: 0, kindTag: 'function' },
  { name: 'SystemInit', file: path.join(A, 'main.h'), line: 2, col: 0, kindTag: 'variable' },
];
const rankedCpp = rankWorkspaceSymbolCandidates(cppNames, 'SystemInit', {
  currentFile: path.join(A, 'startup.S'),
  currentLine: 33,
  projectFiles,
  projectRoot: A,
});
check(
  'rank: `SystemInit(void)` matches the bare symbol alongside plain entries',
  rankedCpp.length === 2 && rankedCpp[0].file === path.join(A, 'main.c') && rankedCpp[0].line === 10 && rankedCpp[1].file === path.join(A, 'main.h'),
  JSON.stringify(rankedCpp.map((r) => `${r.file}:${r.line}`))
);
check(
  'rank: Foo::SystemInit(void) and SystemInitEx(void) do NOT answer SystemInit',
  rankedCpp.every((r) => r.file !== path.join(B, 'cxx.cpp') && r.line !== 5),
  JSON.stringify(rankedCpp.map((r) => `${r.file}:${r.line}`))
);
const rankedMain = rankWorkspaceSymbolCandidates(
  [{ name: 'main(int, char **)', file: path.join(A, 'main.c'), line: 12, col: 0, kindTag: 'function' }],
  'main',
  { currentFile: path.join(A, 'startup.S'), currentLine: 33, projectFiles, projectRoot: A }
);
check('rank: `main(int, char **)` matches bare main', rankedMain.length === 1 && rankedMain[0].line === 12, JSON.stringify(rankedMain));

// ---- Batch 3: single-pass indexers + registerAsmNavigation three-tier cache
{
  // 1. indexAsmDefinitions parity
  const asmText = [
    '1: j 1b',
    'Reset_Handler:',
    '  .equ STACK_TOP, 0x2000',
    '  .set ALIAS_SYM, 1',
    '  #define IRQ_VEC 0x40',
    '.Lloop:',
    '  ret',
  ].join('\n');
  const idx = indexAsmDefinitions(asmText);
  check(
    'indexAsmDefinitions: indexes labels, .L*, .equ, .set, #define and skips numeric labels',
    idx.get('Reset_Handler')?.[0]?.line === 1 &&
      idx.get('STACK_TOP')?.[0]?.line === 2 &&
      idx.get('ALIAS_SYM')?.[0]?.line === 3 &&
      idx.get('IRQ_VEC')?.[0]?.line === 4 &&
      idx.get('.Lloop')?.[0]?.line === 5 &&
      !idx.has('1'),
    JSON.stringify([...idx.entries()])
  );

  // 2. indexLinkerScriptSymbolsFromText parity
  const ldText = [
    '/* _fake = 0; */',
    '_eusrstack = ORIGIN(RAM) + LENGTH(RAM);',
    'PROVIDE( __global_pointer$ = . + 0x800 );',
    'PROVIDE_HIDDEN(OV = .);',
    '_eusrstack = 999;', // second def must not overwrite first
  ].join('\n');
  const ldIdx = indexLinkerScriptSymbolsFromText(ldText);
  check(
    'indexLinkerScriptSymbolsFromText: indexes assignments/PROVIDE/PROVIDE_HIDDEN, skips comments, keeps first hit',
    !ldIdx.has('_fake') &&
      ldIdx.get('_eusrstack')?.line === 1 &&
      ldIdx.get('__global_pointer$')?.line === 2 &&
      ldIdx.get('OV')?.line === 3 &&
      ldIdx.get('OV')?.col === 'PROVIDE_HIDDEN('.length,
    JSON.stringify([...ldIdx.entries()])
  );
}

// 3. integration test for registerAsmNavigation caching + invalidation
(async () => {
  const Module = require('module');
  const origResolve = Module._resolveFilename;
  let registeredProvider = null;
  const openDocs = [];
  /** onDidCloseTextDocument listeners the provider registered (2026-12-11 sup-4) */
  const closeListeners = [];
  const fakeVscode = {
    Uri: { file: (p) => ({ scheme: 'file', fsPath: p }) },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Location: class { constructor(uri, pos) { this.uri = uri; this.range = { start: pos }; } },
    SymbolKind: { Function: 11, Method: 5, Variable: 12, Constant: 13 },
    workspace: {
      get textDocuments() { return openDocs; },
      onDidCloseTextDocument: (cb) => {
        closeListeners.push(cb);
        return {
          dispose() {
            const i = closeListeners.indexOf(cb);
            if (i >= 0) closeListeners.splice(i, 1);
          },
        };
      },
    },
    commands: { executeCommand: async () => [] },
    languages: {
      registerDefinitionProvider: (_sel, prov) => {
        registeredProvider = prov;
        return { dispose() { registeredProvider = null; } };
      },
    },
  };
  Module._resolveFilename = function (req, parent, ...rest) {
    if (req === 'vscode') return 'vscode-stub-asmnav';
    return origResolve.call(this, req, parent, ...rest);
  };
  require.cache['vscode-stub-asmnav'] = { id: 'vscode-stub-asmnav', filename: 'vscode-stub-asmnav', loaded: true, exports: fakeVscode };

  try {
    const { registerAsmNavigation } = require('../out/vscode/asmNavigation.js');
    const { Cproject } = require('../out/core/cproject.js');
    const navProjDir = path.join(tmpDir, 'nav-proj');
    fs.mkdirSync(path.join(navProjDir, 'src'), { recursive: true });
    const mainS = path.join(navProjDir, 'src', 'main.S');
    const helperS = path.join(navProjDir, 'src', 'helper.S');
    const ldFile = path.join(navProjDir, 'Link.ld');
    fs.writeFileSync(mainS, '  j HelperSym\n  la sp, _eusrstack\n  j LaterSym\n');
    fs.writeFileSync(helperS, 'HelperSym:\n  ret\n');
    fs.writeFileSync(ldFile, '_eusrstack = 0x20004000;\n');
    fs.writeFileSync(
      path.join(navProjDir, '.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>NavProj</name><natures><nature>org.eclipse.cdt.core.cnature</nature></natures></projectDescription>'
    );
    fs.writeFileSync(
      path.join(navProjDir, '.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain>' +
        `<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.scriptfile" valueType="stringList"><listOptionValue value="${ldFile}"/></option>` +
        '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>' +
        '</toolChain></folderInfo></cconfiguration></cproject>'
    );
    const cp = Cproject.load(navProjDir);
    const projListeners = [];
    const proj = {
      root: navProjDir,
      projectName: 'NavProj',
      buildDir: path.join(navProjDir, 'obj'),
      cproject: cp,
      logicPathOf: (f) => (path.resolve(f).toLowerCase().startsWith(path.resolve(navProjDir).toLowerCase() + path.sep) ? 'src/' + path.basename(f) : undefined),
    };
    const store = {
      all: [proj],
      active: proj,
      onDidChangeProjects: (cb) => { projListeners.push(cb); return { dispose() {} }; },
    };
    const disp = registerAsmNavigation(store);
    const makeDoc = (filePath, text, version = 1) => {
      const lines = text.split('\n');
      return {
        uri: { scheme: 'file', fsPath: filePath },
        version,
        getText: () => text,
        offsetAt: (pos) => lines.slice(0, pos.line).reduce((a, l) => a + l.length + 1, 0) + pos.character,
        lineAt: (n) => ({ text: lines[n] || '' }),
      };
    };
    const docMain = makeDoc(mainS, fs.readFileSync(mainS, 'utf-8'));
    const tok = { isCancellationRequested: false };

    // First F12 populates project scan + sibling .S + .ld caches
    const r1 = await registeredProvider.provideDefinition(docMain, { line: 0, character: 6 }, tok);
    check('nav cache: first F12 resolves sibling .S HelperSym', Array.isArray(r1) && r1.some((l) => l.uri.fsPath === helperS && l.range.start.line === 0));

    // Second F12 hits caches (verify fs.readFileSync is NOT called again for helper.S or Link.ld)
    const origRead = fs.readFileSync;
    let readsOnHit = 0;
    fs.readFileSync = function (p, ...args) {
      if (String(p).includes('nav-proj')) readsOnHit++;
      return origRead.call(fs, p, ...args);
    };
    let r2;
    try {
      r2 = await registeredProvider.provideDefinition(docMain, { line: 1, character: 10 }, tok);
    } finally {
      fs.readFileSync = origRead;
    }
    check('nav cache: second F12 resolves .ld symbol with 0 disk reads (cache hit)', Array.isArray(r2) && r2.some((l) => l.uri.fsPath === ldFile && l.range.start.line === 0) && readsOnHit === 0, `reads=${readsOnHit}`);

    // Unsaved open document edit in helper.S is picked up via doc.version without saving to disk
    openDocs.push(makeDoc(helperS, '/* edited */\n\nHelperSym:\n  ret\n', 2));
    const rOpen = await registeredProvider.provideDefinition(docMain, { line: 0, character: 6 }, tok);
    check('nav cache: open unsaved sibling .S reflects updated line via doc.version', Array.isArray(rOpen) && rOpen.some((l) => l.uri.fsPath === helperS && l.range.start.line === 2));
    openDocs.length = 0;

    // Adding a new sibling .S + firing scoped onDidChangeProjects invalidates project scan cache
    const extraS = path.join(navProjDir, 'src', 'extra.S');
    fs.writeFileSync(extraS, 'LaterSym:\n  ret\n');
    for (const cb of projListeners) cb({ roots: [navProjDir] });
    const r3 = await registeredProvider.provideDefinition(docMain, { line: 2, character: 5 }, tok);
    check('nav cache: scoped onDidChangeProjects invalidates project cache and discovers new sibling .S', Array.isArray(r3) && r3.some((l) => l.uri.fsPath === extraS && l.range.start.line === 0));

    disp.dispose();

    // 2026-12-11 P3-3: newly created .ld script and recovered stale linked folder work WITHOUT a project invalidation event
    const p33Dir = path.join(tmpDir, 'nav-p33');
    const p33LdDir = path.join(p33Dir, 'Ld');
    const p33LdFile = path.join(p33LdDir, 'Link.ld');
    const p33MissingLink = path.join(tmpDir, 'nav-p33-linked');
    fs.mkdirSync(path.join(p33Dir, 'src'), { recursive: true });
    const p33MainS = path.join(p33Dir, 'src', 'main.S');
    fs.writeFileSync(p33MainS, '  la sp, _late_stack\n  call LateLinkedSym\n');
    fs.writeFileSync(
      path.join(p33Dir, '.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>NavP33</name>' +
        '<natures><nature>org.eclipse.cdt.core.cnature</nature></natures>' +
        '<linkedResources><link><name>LinkedAsm</name><type>2</type>' +
        `<location>${p33MissingLink.replace(/\\/g, '/')}</location></link></linkedResources></projectDescription>`
    );
    fs.writeFileSync(
      path.join(p33Dir, '.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain>' +
        '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.scriptfile" valueType="stringList">' +
        '<listOptionValue builtIn="false" value="&quot;${workspace_loc:/${ProjName}/Ld/Link.ld}&quot;"/></option>' +
        '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>' +
        '</toolChain></folderInfo></cconfiguration></cproject>'
    );
    const cpP33 = Cproject.load(p33Dir, { repairProject: false });
    const projP33 = {
      root: p33Dir,
      projectName: 'NavP33',
      buildDir: path.join(p33Dir, 'obj'),
      cproject: cpP33,
      logicPathOf: (f) => (path.resolve(f).toLowerCase().startsWith(path.resolve(p33Dir).toLowerCase()) ? 'src/main.S' : undefined),
    };
    const storeP33 = { all: [projP33], active: projP33, onDidChangeProjects: () => ({ dispose() {} }) };
    const dispP33 = registerAsmNavigation(storeP33);
    const docP33 = makeDoc(p33MainS, fs.readFileSync(p33MainS, 'utf-8'));

    // F12 #1 while Link.ld and LinkedAsm are both absent
    const rLdMiss = await registeredProvider.provideDefinition(docP33, { line: 0, character: 12 }, tok);
    const rLinkMiss = await registeredProvider.provideDefinition(docP33, { line: 1, character: 10 }, tok);
    check('nav P3-3: absent .ld and stale linked folder degrade to null without throwing', rLdMiss === null && rLinkMiss === null);

    // Create Link.ld AND the previously missing linked folder + sibling .S WITHOUT firing any store event
    fs.mkdirSync(p33LdDir, { recursive: true });
    fs.writeFileSync(p33LdFile, 'PROVIDE(_late_stack = 0x20008000);\n');
    fs.mkdirSync(p33MissingLink, { recursive: true });
    const linkedS = path.join(p33MissingLink, 'late.S');
    fs.writeFileSync(linkedS, 'LateLinkedSym:\n  ret\n');

    const rLdHit = await registeredProvider.provideDefinition(docP33, { line: 0, character: 12 }, tok);
    check(
      'nav P3-3: newly created .ld is found on next F12 without needing store invalidation',
      Array.isArray(rLdHit) && rLdHit.some((l) => l.uri.fsPath === p33LdFile && l.range.start.line === 0),
      JSON.stringify(rLdHit)
    );
    const rLinkHit = await registeredProvider.provideDefinition(docP33, { line: 1, character: 10 }, tok);
    check(
      'nav P3-3: recovered linked folder is rescanned on next F12 (failed scan not permanently cached)',
      Array.isArray(rLinkHit) && rLinkHit.some((l) => l.uri.fsPath === linkedS && l.range.start.line === 0),
      JSON.stringify(rLinkHit)
    );
    dispP33.dispose();

    // 2026-12-11: the include half of P3-3 (include dirs are existence-
    // filtered, so they must not be cached in the project entry) and sup-4
    // (a reopened document is a NEW model whose version counter starts at 1)
    const p34Dir = path.join(tmpDir, 'nav-p34');
    const p34SrcDir = path.join(p34Dir, 'src');
    const p34MainS = path.join(p34SrcDir, 'main.S');
    const p34HelperS = path.join(p34SrcDir, 'helper.S');
    const p34LdFile = path.join(p34Dir, 'Link.ld');
    const p34IncDir = path.join(tmpDir, 'nav-p34-inc');
    fs.mkdirSync(p34SrcDir, { recursive: true });
    fs.writeFileSync(p34MainS, '  j HelperSym\n  .include "late.h"\n  la sp, _stack_top\n');
    fs.writeFileSync(p34HelperS, 'HelperSym:\n  ret\n');
    fs.writeFileSync(p34LdFile, '_stack_top = 0x20004000;\n');
    fs.writeFileSync(
      path.join(p34Dir, '.project'),
      '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>NavP34</name><natures><nature>org.eclipse.cdt.core.cnature</nature></natures></projectDescription>'
    );
    fs.writeFileSync(
      path.join(p34Dir, '.cproject'),
      '<?xml version="1.0" encoding="UTF-8"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain>' +
        '<tool id="t.asm" name="GNU RISC-V Cross Assembler" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.assembler">' +
        '<option id="o.inc" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.assembler.include.paths" valueType="includePath">' +
        `<listOptionValue builtIn="false" value="${p34IncDir.replace(/\\/g, '/')}"/></option></tool>` +
        '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.scriptfile" valueType="stringList">' +
        `<listOptionValue builtIn="false" value="${p34LdFile.replace(/\\/g, '/')}"/></option>` +
        '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries>' +
        '</toolChain></folderInfo></cconfiguration></cproject>'
    );
    const cpP34 = Cproject.load(p34Dir, { repairProject: false });
    const projP34 = {
      root: p34Dir,
      projectName: 'NavP34',
      buildDir: path.join(p34Dir, 'obj'),
      cproject: cpP34,
      logicPathOf: (f) => (path.resolve(f).toLowerCase().startsWith(path.resolve(p34Dir).toLowerCase() + path.sep) ? 'src/main.S' : undefined),
    };
    const storeP34 = { all: [projP34], active: projP34, onDidChangeProjects: () => ({ dispose() {} }) };
    const dispP34 = registerAsmNavigation(storeP34);
    check('nav sup-4: the provider subscribes to document closes to drop open-document entries', closeListeners.length === 1, `listeners=${closeListeners.length}`);
    const docP34 = makeDoc(p34MainS, fs.readFileSync(p34MainS, 'utf-8'));
    const at34 = (line, character) => registeredProvider.provideDefinition(docP34, { line, character }, tok);
    const has = (r, file, line) => Array.isArray(r) && r.some((l) => l.uri.fsPath === file && l.range.start.line === line);
    const lines = (r) => (r === null || r === undefined ? 'null' : Array.isArray(r) ? r.map((l) => `${path.basename(l.uri.fsPath)}:${l.range.start.line}`).join(',') : `${path.basename(r.uri.fsPath)}:${r.range.start.line}`);

    // include dir absent at the first F12 (existence-filtered) -> null
    const rIncMiss = await at34(1, 14);
    check('nav P3-3: #include into a not-yet-existing include dir resolves to null', rIncMiss === null, lines(rIncMiss));
    // the directory appears — a DIRECTORY is not a source file, so no project event fires
    fs.mkdirSync(p34IncDir, { recursive: true });
    const lateH = path.join(p34IncDir, 'late.h');
    fs.writeFileSync(lateH, '#define LATE 1\n');
    const rIncHit = await at34(1, 14);
    check(
      'nav P3-3: include dir created after the first F12 resolves WITHOUT a project event (include dirs not cached)',
      !!rIncHit && rIncHit.uri.fsPath === lateH,
      lines(rIncHit)
    );

    // (a) sibling .S: open v1 -> cached; closed, changed on disk, reopened (new document, version 1 again)
    const helperV1 = 'HelperSym:\n  ret\n';
    const helperV2 = '/* a */\n/* b */\n/* c */\nHelperSym:\n  ret\n';
    openDocs.push(makeDoc(p34HelperS, helperV1, 1));
    const rH1 = await at34(0, 6);
    check('nav sup-4: open sibling .S (v1) resolves from the open text', has(rH1, p34HelperS, 0), lines(rH1));
    fs.writeFileSync(p34HelperS, helperV2);
    openDocs.length = 0;
    openDocs.push(makeDoc(p34HelperS, helperV2, 1));
    const rH2 = await at34(0, 6);
    check(
      'nav sup-4: reopened sibling .S (new document, version 1 again) is re-indexed, not served from the stale entry',
      has(rH2, p34HelperS, 3),
      lines(rH2)
    );
    // (b) the SAME document object at a new version is still re-indexed
    const sameDoc = openDocs[0];
    let sameText = helperV2;
    sameDoc.getText = () => sameText; // the model's text now changes in place, as the editor does
    sameDoc.version = 2;
    sameText = helperV1;
    const rH3 = await at34(0, 6);
    check('nav sup-4: same open document at a new version is re-indexed', has(rH3, p34HelperS, 0), lines(rH3));
    // (c) the close notification drops the open entry: the next lookup reads the file from disk
    for (const cb of [...closeListeners]) cb(sameDoc);
    openDocs.length = 0;
    fs.writeFileSync(p34HelperS, '/* x */\n/* x */\n/* x */\n/* x */\nHelperSym:\n  ret\n');
    const rH4 = await at34(0, 6);
    check('nav sup-4: after the document closed, the sibling .S is read from disk again', has(rH4, p34HelperS, 4), lines(rH4));

    // (d) the same identity rule for the .ld index
    const ldV1 = '_stack_top = 0x20004000;\n';
    const ldV2 = '/* a */\n/* b */\n/* c */\n_stack_top = 0x20004000;\n';
    openDocs.push(makeDoc(p34LdFile, ldV1, 1));
    const rL1 = await at34(2, 10);
    check('nav sup-4: open .ld (v1) resolves from the open text', has(rL1, p34LdFile, 0), lines(rL1));
    fs.writeFileSync(p34LdFile, ldV2);
    openDocs.length = 0;
    openDocs.push(makeDoc(p34LdFile, ldV2, 1));
    const rL2 = await at34(2, 10);
    check('nav sup-4: reopened .ld (new document, version 1 again) is re-indexed', has(rL2, p34LdFile, 3), lines(rL2));
    openDocs.length = 0;

    // 2026-12-11 R-3: disk symbol cache detects same-size, same-mtime rewrite via ctimeMs/ino
    {
      const sameTime = new Date(1700000000000);
      const diskV1 = 'HelperSym:\n  ret\n'; // 17 B, symbol on line 0
      const diskV2 = '\n\nHelperSym:\nret\n'; // 17 B, symbol on line 2
      fs.writeFileSync(p34HelperS, diskV1);
      fs.utimesSync(p34HelperS, sameTime, sameTime);
      const rD1 = await at34(0, 6);
      fs.writeFileSync(p34HelperS, diskV2);
      fs.utimesSync(p34HelperS, sameTime, sameTime);
      const rD2 = await at34(0, 6);
      check(
        'nav R-3: same-size same-mtime rewrite of closed sibling .S invalidates disk cache via ctimeMs',
        has(rD1, p34HelperS, 0) && has(rD2, p34HelperS, 2),
        `${lines(rD1)} -> ${lines(rD2)}`
      );
    }
    dispP34.dispose();
    check('nav sup-4: disposing the provider releases the document-close subscription', closeListeners.length === 0, `listeners=${closeListeners.length}`);

    // 2026-12-11 R-2 / sup-7: implicit .cproject linked folder ownership + no active/matches[0] guessing
    {
      const r2Base = path.join(tmpDir, 'nav-r2');
      const srcStartup = path.join(r2Base, 'SRC', 'Startup');
      const projADir = path.join(r2Base, 'EXAM', 'ProjA');
      const projBDir = path.join(r2Base, 'EXAM', 'ProjB');
      const outsideDir = path.join(r2Base, 'Outside');
      fs.mkdirSync(srcStartup, { recursive: true });
      fs.mkdirSync(projADir, { recursive: true });
      fs.mkdirSync(projBDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const sharedS = path.join(srcStartup, 'shared.S');
      const outsideS = path.join(outsideDir, 'orphan.S');
      const linkA = path.join(projADir, 'LinkA.ld');
      const linkB = path.join(projBDir, 'LinkB.ld');
      fs.writeFileSync(sharedS, '  la sp, _eusrstack\n');
      fs.writeFileSync(outsideS, '  la sp, _eusrstack\n');
      fs.writeFileSync(linkA, '_eusrstack = 0x20004000;\n');
      fs.writeFileSync(linkB, '_eusrstack = 0x20008000;\n');
      for (const [dir, name, ld, hasStartup] of [
        [projADir, 'ProjA', linkA, true],
        [projBDir, 'ProjB', linkB, false],
      ]) {
        fs.writeFileSync(
          path.join(dir, '.project'),
          `<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>${name}</name><natures><nature>org.eclipse.cdt.core.cnature</nature></natures></projectDescription>`
        );
        fs.writeFileSync(
          path.join(dir, '.cproject'),
          '<?xml version="1.0" encoding="UTF-8"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain>' +
            '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.c.linker.scriptfile" valueType="stringList">' +
            `<listOptionValue builtIn="false" value="${ld.replace(/\\/g, '/')}"/></option>` +
            '<sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>' +
            (hasStartup ? '<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name="Startup"/>' : '') +
            '</sourceEntries></toolChain></folderInfo></cconfiguration></cproject>'
        );
      }
      const { MrsProject } = require('../out/vscode/projects.js');
      const mA = new MrsProject(projADir);
      const mB = new MrsProject(projBDir);
      const storeR2 = { all: [mA, mB], active: mB, onDidChangeProjects: () => ({ dispose() {} }) };
      const dispR2 = registerAsmNavigation(storeR2);
      const docShared = makeDoc(sharedS, fs.readFileSync(sharedS, 'utf-8'));
      const docOutside = makeDoc(outsideS, fs.readFileSync(outsideS, 'utf-8'));

      // (1) ProjA owns SRC/Startup implicitly via .cproject sourceEntries while active=ProjB -> must resolve LinkA.ld
      const rImp = await registeredProvider.provideDefinition(docShared, { line: 0, character: 12 }, tok);
      check(
        'nav R-2: implicit .cproject linked Startup resolves owning ProjA LinkA.ld (not active ProjB)',
        mA.logicPathOf(sharedS) === undefined && mA.ownsSourcePath(sharedS) === true && has(rImp, linkA, 0) && !has(rImp, linkB, 0),
        lines(rImp)
      );

      // (2) sup-7: file outside every project must NOT borrow active ProjB's LinkB.ld
      const rOut = await registeredProvider.provideDefinition(docOutside, { line: 0, character: 12 }, tok);
      check('nav R-2 / sup-7: file outside every project returns null instead of borrowing active project Link.ld', rOut === null, lines(rOut));

      // (3) sup-7: file owned by BOTH projects with active=null must NOT guess matches[0]
      mB.cproject.linkedFolders.set('Startup', srcStartup);
      storeR2.active = null;
      const rAmb = await registeredProvider.provideDefinition(docShared, { line: 0, character: 12 }, tok);
      check('nav R-2 / sup-7: ambiguously shared file with no active project returns null (does not guess matches[0])', rAmb === null, lines(rAmb));

      // (4) setting active=mB resolves ambiguity in favor of active project mB
      storeR2.active = mB;
      const rAct = await registeredProvider.provideDefinition(docShared, { line: 0, character: 12 }, tok);
      check('nav R-2 / sup-7: setting active project disambiguates shared file to LinkB.ld', has(rAct, linkB, 0), lines(rAct));
      dispR2.dispose();
    }
  } finally {
    Module._resolveFilename = origResolve;
    delete require.cache['vscode-stub-asmnav'];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log(failures ? '\n' + failures + ' FAILURES' : '\nall asm navigation tests passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('UNCAUGHT', e);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
