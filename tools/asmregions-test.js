/*
 * Assembly inactive-region tests (0.4.0): the pure conditional-compilation
 * evaluator (src/core/asmRegions.ts) over synthetic texts, the project-macro
 * source builder (asmMacroSource) over hand-written .cproject fixtures, the
 * editor integration layer (src/vscode/asmInactive.ts) under a scripted
 * vscode double, and — when the real corpus + GCC8 toolchain are present —
 * a cross-check of every dimmed line against real `gcc -E` output.
 *
 * Run: npx tsc && node esbuild.js && node tools/asmregions-test.js
 */
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || detail === undefined ? '' : '  ' + detail}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { asmInactiveRegions, asmMacroSource } = require('../out/core/asmRegions.js');

const nl = (...lines) => lines.join('\n');
const EMPTY = { defs: [], undefs: [] };
const R = (text, src = EMPTY) => JSON.stringify(asmInactiveRegions(text, src));

// ---------------------------------------------------------------------------
// A. core evaluator
// ---------------------------------------------------------------------------

// ---- basics
check('core: no conditionals -> []', R(nl('nop', 'call main')) === '[]');
check('core: #if 1 -> []', R(nl('#if 1', 'X', '#endif', 'Y')) === '[]');
check('core: #if 0 dims the branch', R(nl('#if 0', 'X', '#endif', 'Y')) === '[{"start":0,"end":1}]');
check('core: #ifdef X with -DX -> []', R(nl('#ifdef X', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('core: #ifdef X without -DX dims', R(nl('#ifdef X', 'a', '#endif')) === '[{"start":0,"end":1}]');
check('core: #ifndef X without -DX -> []', R(nl('#ifndef X', 'a', '#endif')) === '[]');
check('core: #ifndef X with -DX dims', R(nl('#ifndef X', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":0,"end":1}]');
check('core: #if 0 then #else — empty branch dims the directive line itself', R(nl('#if 0', '#else', 'a', '#endif')) === '[{"start":0,"end":0}]');
check('core: #if 1 then #else dims the else branch', R(nl('#if 1', 'a', '#else', 'b', '#endif')) === '[{"start":2,"end":3}]');
check('core: #elif second true dims the first branch', R(nl('#if 0', 'a', '#elif 1', 'b', '#endif')) === '[{"start":0,"end":1}]');
check('core: all #elif false, #else taken', R(nl('#if 0', 'a', '#elif 0', 'b', '#else', 'c', '#endif')) === '[{"start":0,"end":1},{"start":2,"end":3}]');
check('core: all #elif false, no #else', R(nl('#if 0', 'a', '#elif 0', 'b', '#endif')) === '[{"start":0,"end":1},{"start":2,"end":3}]');
check('core: nesting inside a dead branch is not evaluated (#if ((( must not throw)', R(nl('#if 0', 'a', '#if (((', 'b', '#endif', 'c', '#endif')) === '[{"start":0,"end":5}]');
check('core: unclosed #if runs to EOF', R(nl('a', '#if 0', 'b')) === '[{"start":1,"end":2}]');
check('core: CRLF text', R('#if 0\r\nX\r\n#endif\r\nY') === '[{"start":0,"end":1}]');
check('core: indented directives', R(nl('  #if 0', '  X', '  #endif')) === '[{"start":0,"end":1}]');
check('core: trailing block comment on the directive', R(nl('#if X /* c */', 'a', '#endif')) === '[{"start":0,"end":1}]');
check('core: trailing // comment on the directive', R(nl('#if 1 // c', 'a', '#endif')) === '[]');
check('core: block comment closing on the line still yields a directive', R(nl('/* h', '*/ #if 0', 'a', '#endif')) === '[{"start":1,"end":2}]');
check('core: a fake block inside a multi-line comment must not touch the stack', R(nl('/*', '#if 0', 'X', '#endif', '*/', 'call main')) === '[]');
check('core: spliced expression (comment in the continuation), false', R(nl('#if (0 && /* c */ \\', '1) || 0', 'a', '#endif')) === '[{"start":0,"end":2}]');
check('core: spliced expression (comment in the continuation), true', R(nl('#if (1 && /* c */ \\', '0) || 1', 'a', '#endif')) === '[]');
check('core: "# note" passthrough lines are not directives', R(nl('# note', 'call main', '# 12')) === '[]');

// ---- #elifdef / #elifndef (C23): the DISPLAY parses them by their standard
// meaning regardless of the toolchain generation — the oldest toolchain the
// extension supports does not know the two directives (they are plain lines
// there), the newer ones do; the user ruled (2026-12-10) that the editor must
// keep parsing them normally instead of degrading to the old toolchain's
// reading. The highlighting grammar parses them as conditional lines too.
check('elifdef: taken after a false #if dims the first branch', R(nl('#if A', 'a', '#elifdef B', 'b', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":1}]');
check('elifndef: taken when the macro is undefined', R(nl('#if 0', 'a', '#elifndef B', 'b', '#endif')) === '[{"start":0,"end":1}]');
check('elifdef: not taken when the macro is undefined', R(nl('#if 1', 'a', '#elifdef B', 'b', '#endif')) === '[{"start":2,"end":3}]');
check('elifdef: a branch after the taken one stays dimmed (macro defined)', R(nl('#if 1', 'a', '#elifdef B', 'b', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":2,"end":3}]');
check('elifndef: macro defined -> the #else branch is taken', R(nl('#if 0', 'a', '#elifndef B', 'b', '#else', 'c', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":1},{"start":2,"end":3}]');
check('chain: #if/#elif/#elifdef/#else, third branch taken', R(nl('#if A', 'a', '#elif B', 'b', '#elifdef C', 'c', '#else', 'd', '#endif'), { defs: ['C'], undefs: [] }) === '[{"start":0,"end":1},{"start":2,"end":3},{"start":6,"end":7}]');
check('chain: nothing defined -> #else taken', R(nl('#if A', 'a', '#elif B', 'b', '#elifdef C', 'c', '#else', 'd', '#endif')) === '[{"start":0,"end":1},{"start":2,"end":3},{"start":4,"end":5}]');
check('chain: second branch taken -> later branches dimmed', R(nl('#if A', 'a', '#elif B', 'b', '#elifdef C', 'c', '#else', 'd', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":1},{"start":4,"end":5},{"start":6,"end":7}]');
check('elifdef: nested inside a dead branch is not evaluated (one region)', R(nl('#if 0', '#ifdef X', 'a', '#elifdef B', 'b', '#endif', 'c', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":6}]');
check('elifdef: an in-file #define feeds it', R(nl('#define B', '#if 0', 'a', '#elifdef B', 'b', '#endif')) === '[{"start":1,"end":2}]');
check('elifdef: an in-file #undef before it makes it not taken', R(nl('#define B', '#undef B', '#if 0', 'a', '#elifdef B', 'b', '#endif')) === '[{"start":2,"end":3},{"start":4,"end":5}]');
check('elifdef: -U beats the same-name -D', R(nl('#if 0', 'a', '#elifdef B', 'b', '#endif'), { defs: ['B'], undefs: ['B'] }) === '[{"start":0,"end":1},{"start":2,"end":3}]');
check('elifdef: a built-in macro is unsure — the provably-false first branch still dims, the elif branch stays', R(nl('#if 0', 'a', '#elifdef __riscv_xlen', 'b', '#endif')) === '[{"start":0,"end":1}]');
check('elifdef: unsure branch after a taken branch is still dimmed', R(nl('#if 1', 'a', '#elifdef __riscv_xlen', 'b', '#endif')) === '[{"start":2,"end":3}]');
check('elifdef: same result as the equivalent #elif defined()', R(nl('#if 0', 'a', '#elif defined(__riscv_xlen)', 'b', '#endif')) === '[{"start":0,"end":1}]');
check('elifndef: a -U of a built-in makes it provably taken', R(nl('#if 0', 'a', '#elifndef __riscv_xlen', 'b', '#endif'), { defs: [], undefs: ['__riscv_xlen'] }) === '[{"start":0,"end":1}]');
check('elifdef: spaces/tabs and a trailing comment', R(nl('#  if  0', 'a', '#\telifdef   B  /* note */', 'b', '#  endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":1}]');
check('elifndef: indented', R(nl('  #if 0', '  a', '  #elifndef B', '  b', '  #endif')) === '[{"start":0,"end":1}]');
check('elifdef: a function-like macro is unsure', R(nl('#if 0', 'a', '#elifdef FN', 'b', '#endif'), { defs: ['FN(x)=x'], undefs: [] }) === '[{"start":0,"end":1}]');
check('elifdef: a missing operand is unsure', R(nl('#if 0', 'a', '#elifdef', 'b', '#endif')) === '[{"start":0,"end":1}]');
check('elifdef: a #define inside the dead branch is ignored', R(nl('#if 0', 'a', '#elifdef B', '#define Z 1', '#endif', '#if Z', 'z', '#endif')) === '[{"start":0,"end":1},{"start":2,"end":3},{"start":5,"end":6}]');
check('elifdef: a #define inside the taken elifdef branch counts later', R(nl('#if 0', 'a', '#elifdef B', '#define Z 1', '#endif', '#if Z', 'z', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":1}]');
check('elifdef: a #define inside an unsure branch makes the macro unsure', R(nl('#if 0', 'a', '#elifdef __riscv_xlen', '#define Z 1', '#endif', '#if Z', 'z', '#endif')) === '[{"start":0,"end":1}]');
check('elifdef: after an unsure #if the whole frame stays undecided', R(nl('#ifdef __riscv_xlen', 'a', '#elifdef B', 'b', '#endif'), { defs: ['B'], undefs: [] }) === '[]');
check('elifdef: unclosed frame runs to EOF', R(nl('a', '#if 0', 'b', '#elifdef B', 'c')) === '[{"start":1,"end":2},{"start":3,"end":4}]');
check('elifdef: a stray one without #if is tolerated', R(nl('a', '#elifdef B', 'b', '#endif'), { defs: ['B'], undefs: [] }) === '[]');
check('elifdef: CRLF text', R('#if 0\r\na\r\n#elifdef B\r\nb\r\n#endif', { defs: ['B'], undefs: [] }) === '[{"start":0,"end":1}]');
check('elifdef: #elifdefx / #ELIFDEF look-alikes are not directives', R(nl('#elifdefx B', '#elifdef', '#ELIFDEF B', 'nop'), { defs: ['B'], undefs: [] }) === '[]');
check('elifdef: a look-alike inside a dead branch is just a line', R(nl('#if 0', '#elifdefx B', 'a', '#elifdef B', 'b', '#endif'), { defs: ['B'], undefs: [] }) === '[{"start":0,"end":2}]');

// ---- macro sources
check('macro: -DX means 1', R(nl('#if X', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('macro: -DX=0 dims', R(nl('#if X', 'a', '#endif'), { defs: ['X=0'], undefs: [] }) === '[{"start":0,"end":1}]');
check('macro: -DX=2+3 body evaluates as an expression (== 5)', R(nl('#if X == 5', 'a', '#endif'), { defs: ['X=2+3'], undefs: [] }) === '[]');
check('macro: -DX=2+3 body evaluates as an expression (== 4 dims)', R(nl('#if X == 4', 'a', '#endif'), { defs: ['X=2+3'], undefs: [] }) === '[{"start":0,"end":1}]');
check('macro: quoted "X=4" entry (one layer of double quotes stripped)', R(nl('#if X == 4', 'a', '#endif'), { defs: ['"X=4"'], undefs: [] }) === '[]');
check('macro: -U beats the same-name -D', R(nl('#if X', 'a', '#endif'), { defs: ['X'], undefs: ['X'] }) === '[{"start":0,"end":1}]');
check('macro: -U__foo makes defined(__foo) a provable NO', R(nl('#if defined(__foo)', 'a', '#endif'), { defs: [], undefs: ['__foo'] }) === '[{"start":0,"end":1}]');
check('macro: in-file #define before the #if', R(nl('#define X 2', '#if X == 2', 'a', '#endif')) === '[]');
check('macro: in-file #define after the #if does not count', R(nl('#if X', 'a', '#endif', '#define X 2', '#if X', 'b', '#endif')) === '[{"start":0,"end":1}]');
check('macro: #define inside a dead branch is ignored', R(nl('#if 0', '#define X 1', '#endif', '#ifdef X', 'a', '#endif')) === '[{"start":0,"end":1},{"start":3,"end":4}]');
check('macro: #define inside an unknown branch makes the macro unknown', R(nl('#ifdef __riscv', '#define X 1', '#endif', '#if X', 'a', '#endif')) === '[]');
check('macro: #undef', R(nl('#define X 1', '#undef X', '#if X', 'a', '#endif')) === '[{"start":2,"end":3}]');
check('macro: redefinition overrides', R(nl('#define X 1', '#define X 0', '#if X', 'a', '#endif')) === '[{"start":2,"end":3}]');

// ---- expressions
check('expr: defined(X) with -DX', R(nl('#if defined(X)', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('expr: defined X without parens', R(nl('#if defined X', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('expr: defined(Y) unknown Y dims (plain name is provably undefined)', R(nl('#if defined(Y)', 'a', '#endif')) === '[{"start":0,"end":1}]');
check('expr: defined defined is malformed', R(nl('#if defined defined', 'a', '#endif')) === '[]');
check('expr: arithmetic', R(nl('#if 2+3*4 == 14', 'a', '#endif')) === '[]');
check('expr: modulo', R(nl('#if (7 % 3) == 1', 'a', '#endif')) === '[]');
check('expr: unary minus and relation', R(nl('#if -1 < 0', 'a', '#endif')) === '[]');
check('expr: shift', R(nl('#if (1 << 4) == 16', 'a', '#endif')) === '[]');
check('expr: bitwise or over hex', R(nl('#if (0xff | 0x100) == 511', 'a', '#endif')) === '[]');
check('expr: 0 && unknown-built-in is provably false', R(nl('#if 0 && __UNK', 'a', '#endif')) === '[{"start":0,"end":1}]');
check('expr: 1 || unknown-built-in is provably true', R(nl('#if 1 || __UNK', 'a', '#endif')) === '[]');
check('expr: 1 && unknown-built-in stays unknown (no dimming)', R(nl('#if 1 && __UNK', 'a', '#endif')) === '[]');
check('expr: a plain undefined name is provably 0 (1 && UNK dims)', R(nl('#if 1 && UNK', 'a', '#endif')) === '[{"start":0,"end":1}]');
check('expr: taken ternary skips a dead division by zero (true branch)', R(nl('#if 1 ? 1 : 1/0', 'a', '#endif')) === '[]');
check('expr: taken ternary skips a dead division by zero (false branch)', R(nl('#if 0 ? 1/0 : 1', 'a', '#endif')) === '[]');
check('expr P2-1: unknown ternary with differing non-zero branches does not fold into == 2', R(nl('#if (__UNK ? 1 : 2) == 2', 'live_when_unk_0', '#endif')) === '[]');
check('expr P2-1: unknown ternary with differing non-zero branches does not dim #else', R(nl('#if (__UNK ? 1 : 2) == 1', 'a', '#else', 'live_when_unk_0', '#endif')) === '[]');
check('expr P2-1: unknown ternary with identical branch values still folds', R(nl('#if (__UNK ? 5 : 5) == 5', 'a', '#else', 'dead', '#endif')) === '[{"start":2,"end":3}]');
check('expr P2-2: multi-line block comment inside #if continues logical directive (0 || 1)', R(nl('#if 0 /* multi-line', ' comment */ || 1', 'live', '#endif')) === '[]');
check('expr P2-2: multi-line block comment inside false #if still dims dead body', R(nl('#if 0 /* multi-line', ' comment */', 'dead', '#endif')) === '[{"start":0,"end":2}]');
check('expr P2-2: multi-line block comment inside #define continues macro body', R(nl('#define A /* multi-line', ' comment */ 1', '#if A', 'live', '#else', 'dead', '#endif')) === '[{"start":4,"end":5}]');
check('expr: 1/0 is unknown (no dimming)', R(nl('#if 1/0', 'a', '#endif')) === '[]');
check('expr: hex', R(nl('#if 0x10 == 16', 'a', '#endif')) === '[]');
check('expr: octal', R(nl('#if 010 == 8', 'a', '#endif')) === '[]');
check('expr: binary', R(nl('#if 0b101 == 5', 'a','#endif')) === '[]');
check('expr: L suffix', R(nl('#if 2L == 2', 'a', '#endif')) === '[]');
check('expr: char vs number stays unknown (GCC reads char constants as unsigned)', R(nl("#if 'A' == 65", 'a', '#endif')) === '[]');
check('expr: bare char constant stays unknown', R(nl("#if 'a'", 'a', '#endif')) === '[]');
check('expr: char vs char comparison stays unknown (signed math would dim)', R(nl("#if 'A' > 'B'", 'a', '#endif')) === '[]');
check('expr: unsigned-char trap ~65536 > z stays unknown', R(nl("#if ~65536 > 'z'", 'a', '#endif')) === '[]');
check('expr: escaped char constants stay unknown', R(nl("#if '\\n' == 10", 'a', '#endif')) === '[]');
check('expr: hex-escaped char constants stay unknown', R(nl("#if '\\x41' == 'A'", 'a', '#endif')) === '[]');
check('expr: 2^64-1 hex literal stays unknown (GCC wraps it to -1)', R(nl('#if 0xFFFFFFFFFFFFFFFF == -1', 'a', '#endif')) === '[]');
check('expr: literal beyond 2^64 stays unknown (truncation)', R(nl('#if 0x10000000000000000 == 0', 'a', '#endif')) === '[]');
check('expr: 2^63 literal stays unknown', R(nl('#if 9223372036854775808', 'a', '#endif')) === '[]');
check('expr: 2^64-1 decimal literal stays unknown', R(nl('#if 18446744073709551615', 'a', '#endif')) === '[]');
check('expr: in-range arithmetic still wraps like GCC (INT64_MAX+1 < 0), #else dims', R(nl('#if 9223372036854775807 + 1 < 0', 'a', '#else', 'b', '#endif')) === '[{"start":2,"end":3}]');
check('expr: float is unknown', R(nl('#if 1.5', 'a', '#endif')) === '[]');
check('expr: illegal octal is unknown', R(nl('#if 08', 'a', '#endif')) === '[]');
check('expr: unsigned suffix is unknown', R(nl('#if 1u', 'a', '#endif')) === '[]');
check('expr: empty #if is unknown', R(nl('#if', 'a', '#endif')) === '[]');
check('expr: garbage #if is unknown', R(nl('#if @', 'a', '#endif')) === '[]');
check('expr: trailing tokens are unknown', R(nl('#if 1 2', 'a', '#endif')) === '[]');
check('expr: unbalanced parens are unknown', R(nl('#if (1', 'a', '#endif')) === '[]');
check('expr: #ifdef __riscv (built-in) stays untouched', R(nl('#ifdef __riscv', 'a', '#endif')) === '[]');
check('expr: #if ENABLE_INTERRUPT_NEST without -D dims (project does not define the macro)', R(nl('#if ENABLE_INTERRUPT_NEST', 'call main', '#endif')) === '[{"start":0,"end":1}]');
check('expr: function-like macro stays unknown', R(nl('#define F(a) a', '#if F(1)', 'x', '#endif')) === '[]');
check('expr: chained macro expansion', R(nl('#define A B', '#define B 2', '#if A == 2', 'x', '#endif')) === '[]');
check('expr: self-referential macro terminates and evaluates to 0', R(nl('#define A A', '#if A', 'x', '#endif')) === '[{"start":1,"end":2}]');
// P3-1: macro-generated `defined` must NOT expand its operand before processDefined
check(
  'expr P3-1: #define TARGET OTHER + #define HAS defined(TARGET) preserves live branch',
  R(nl('#define TARGET OTHER', '#define HAS defined(TARGET)', '#if HAS', 'live:', '#endif')) === '[]'
);
check(
  'expr P3-1: #define D defined + #if D(TARGET) preserves live branch',
  R(nl('#define TARGET OTHER', '#define D defined', '#if D(TARGET)', 'live:', '#endif')) === '[]'
);
// sup-2 (2026-12-11): a body ending in `defined (` borrows the next outer
// token as the parenthesized operand — cpp reads THAT name with expansion
// disabled (GCC8 -E verified), so it must not be expanded here either
check(
  'expr sup-2: #define D defined ( + #if D TARGET ) asks defined(TARGET), not defined(OTHER)',
  R(nl('#define TARGET OTHER', '#define D defined (', '#if D TARGET )', 'live:', '#endif')) === '[]'
);
check(
  'expr sup-2: #define D defined ( + #if ! D TARGET ) dims the untaken !defined(TARGET) branch',
  R(nl('#define TARGET OTHER', '#define D defined (', '#if ! D TARGET )', 'dead:', '#endif')) === '[{"start":2,"end":3}]'
);
check(
  'expr sup-2: two-level macro (E -> D -> defined () keeps the operand unexpanded',
  R(nl('#define TARGET OTHER', '#define D defined (', '#define E D', '#if E TARGET )', 'live:', '#endif')) === '[]'
);
check(
  'expr sup-2 control: a body ending in a plain ( still expands the following name',
  R(nl('#define TARGET OTHER', '#define LP (', '#if LP TARGET )', 'dead:', '#endif')) === '[{"start":2,"end":3}]'
);
// P3-3: closing `*/` on a line that started with code, or line after `\`, is NOT a directive
check(
  'expr P3-3: `foo /* c` followed by `*/ #else` does not flip active branch',
  R(nl('#if 1', 'foo /* c', '*/ #else', 'LIVE:', '#endif')) === '[]'
);
check(
  'expr P3-3: `foo /* c` followed by `*/ #if 0` does not start an inactive group',
  R(nl('#if 1', 'foo /* c', '*/ #if 0', 'LIVE:', '#endif')) === '[]'
);
check(
  'expr P3-3: code line ending with backslash before `#if 0` is not a directive',
  R(nl('foo \\', '#if 0', 'LIVE:')) === '[]'
);
check(
  'expr P3-3: pure leading banner `/* ...\n*/ #if 0` still recognizes #if 0',
  R(nl('/* banner', '*/ #if 0', 'dead:', '#endif')) === '[{"start":1,"end":2}]'
);
// P3-4: backslash line-splice joins without inserting a space (`#el\`+`se` -> `#else`)
check(
  'expr P3-4: backslash-split #else and #endif keywords are recognized',
  R(nl('#if 0', 'dead:', '#el\\', 'se', 'live:', '#end\\', 'if')) === '[{"start":0,"end":1}]'
);
// P3-5: rv64 built-in _LP64 stays unknown (never dimmed)
check('expr P3-5: #ifdef _LP64 stays unknown (no dimming)', R(nl('#ifdef _LP64', 'rv64_live:', '#endif')) === '[]');
// nit-9: nested #if in unknown outer, reverse short-circuit, #undef in unknown branch
check('expr nit-9: nested #if 0 inside unknown #ifdef __riscv is not dimmed', R(nl('#ifdef __riscv', '#if 0', 'x', '#endif', '#endif')) === '[]');
check('expr nit-9: reverse short-circuit (__UNK && 0) dims, (__UNK || 1) keeps live', R(nl('#if __UNK && 0', 'dead', '#endif', '#if __UNK || 1', 'live', '#else', 'dead2', '#endif')) === '[{"start":0,"end":1},{"start":5,"end":6}]');
check('expr nit-9: #undef inside unknown branch turns known macro unknown', R(nl('#define F 1', '#ifdef __riscv', '#undef F', '#endif', '#if F', 'x', '#endif')) === '[]');
// nit-20: pathological doubling macro and deep parentheses degrade safely to unknown
{
  const dbl = [];
  for (let i = 0; i < 20; i++) dbl.push(`D${i}=D${i + 1}+D${i + 1}`);
  dbl.push('D20=1');
  check('expr nit-20: exponential macro blowup hits token budget cleanly (no crash)', R(nl('#if D0', 'x', '#endif'), { defs: dbl, undefs: [] }) === '[]');
  const deep = '('.repeat(300) + '1' + ')'.repeat(300);
  check('expr nit-20: 300-deep nested parens hit parse depth limit cleanly (no RangeError)', R(nl(`#if ${deep}`, 'x', '#endif')) === '[]');
}
{
  const defs = [];
  for (let i = 0; i < 40; i++) defs.push(`M${i}=M${i + 1}`);
  defs.push('M40=1');
  check('expr: deep expansion chain resolves', R(nl('#if M0', 'x', '#endif'), { defs, undefs: [] }) === '[]');
  const long = [];
  for (let i = 0; i < 80; i++) long.push(`M${i}=M${i + 1}`);
  long.push('M80=1');
  check('expr: over-deep expansion degrades to unknown without crashing', R(nl('#if M0', 'x', '#endif'), { defs: long, undefs: [] }) === '[]');
}

// ---- #include influence
check('include: guard else dims, later unknown-macro #if is not judged after an #include', R(nl('#ifndef G', '#define G', '#else', 'alt', '#endif', '#include "x.h"', '#if UNKNOWN_MACRO', 'a', '#endif')) === '[{"start":2,"end":3}]');
check('include: without the #include the unknown macro is provably undefined', R(nl('#ifndef G', '#define G', '#else', 'alt', '#endif', '#if UNKNOWN_MACRO', 'a', '#endif')) === '[{"start":2,"end":3},{"start":5,"end":6}]');
check('include: #include inside a dead branch does not taint', R(nl('#if 0', '#include "x.h"', '#endif', '#if UNK', 'a', '#endif')) === '[{"start":0,"end":1},{"start":3,"end":4}]');
check('include: an #undef-ed macro turns unknown once a header was included', R(nl('#undef X', '#include "a.h"', '#if defined(X)', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('include: control — #undef without #include keeps defined(X) provable', R(nl('#undef X', '#if defined(X)', 'a', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":1,"end":2}]');
// 2026-12-12 user ruling (option 2): after a live #include NOTHING established
// before it stays known — a header may undefine / redefine any macro and
// headers are never read. The same holds for the whole file of an opaque
// source: the generated recipe (and intellisenseArgs) put -include after
// every -D/-U, so the command-line meanings lie before a header too. Until
// then the known meanings stayed readable after an #include, which dimmed a
// LIVE branch as soon as a header redefined one of them.
check('include: a -D macro is unknown after a live #include (a header may undefine it)', R(nl('#include "undef_d.h"', '#if X == 1', 'AAA', '#else', 'BBB', '#endif'), { defs: ['X=1'], undefs: [] }) === '[]');
check('include: control — without the #include the same -D macro dims #else', R(nl('#if X == 1', 'AAA', '#else', 'BBB', '#endif'), { defs: ['X=1'], undefs: [] }) === '[{"start":2,"end":3}]');
check('include: defined(X) is unknown after a live #include', R(nl('#include "a.h"', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('include: control — without the #include #ifdef X is live and #else dims', R(nl('#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":2,"end":3}]');
check('include: a -U name is unknown after a live #include (a header may define it)', R(nl('#include "a.h"', '#ifdef X', 'a', '#endif'), { defs: [], undefs: ['X'] }) === '[]');
check('include: control — without the #include the -U name is provably undefined', R(nl('#ifdef X', 'a', '#endif'), { defs: [], undefs: ['X'] }) === '[{"start":0,"end":1}]');
check('include: a function-like -D macro: !defined(F) is unknown after #include', R(nl('#include "a.h"', '#if !defined(F)', 'a', '#endif'), { defs: ['F(a)=(a)'], undefs: [] }) === '[]');
check('include: control — without the #include !defined(F) is false', R(nl('#if !defined(F)', 'a', '#endif'), { defs: ['F(a)=(a)'], undefs: [] }) === '[{"start":0,"end":1}]');
check('include: an in-file #define from before the #include is unknown after it', R(nl('#define D 1', '#include "a.h"', '#if D', 'a', '#else', 'b', '#endif')) === '[]');
check('include: control — without the #include the in-file #define decides', R(nl('#define D 1', '#if D', 'a', '#else', 'b', '#endif')) === '[{"start":3,"end":4}]');
check('include: a #define AFTER the #include is known again', R(nl('#include "a.h"', '#define D 1', '#if D', 'a', '#else', 'b', '#endif')) === '[{"start":4,"end":5}]');
check('include: an #undef AFTER the #include makes defined() provable', R(nl('#include "a.h"', '#undef X', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":2,"end":3}]');
check('include: #define inside an unknown group after an #include stays unknown', R(nl('#include "a.h"', '#ifdef __riscv', '#define D 1', '#endif', '#if D', 'a', '#else', 'b', '#endif')) === '[]');
check('include: #undef inside an unknown group after an #include turns a macro unknown', R(nl('#include "a.h"', '#define D 1', '#ifdef __riscv', '#undef D', '#endif', '#if D', 'a', '#else', 'b', '#endif')) === '[]');
check('include: #include inside a merely unknown group counts too', R(nl('#ifdef __riscv', '#include "a.h"', '#endif', '#if X', 'a', '#else', 'b', '#endif'), { defs: ['X=1'], undefs: [] }) === '[]');
check('include: control — an unknown group without #include leaves the -D macro known', R(nl('#ifdef __riscv', 'nop', '#endif', '#if X', 'a', '#else', 'b', '#endif'), { defs: ['X=1'], undefs: [] }) === '[{"start":5,"end":6}]');
check('include: #include inside a dead branch leaves a -D macro known', R(nl('#if 0', '#include "a.h"', '#endif', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":0,"end":1},{"start":5,"end":6}]');
check('include: #include_next is treated like #include', R(nl('#include_next "a.h"', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('include: #import is treated like #include', R(nl('#import "a.h"', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('include: an indented "#  include" counts', R(nl('#  include "a.h"', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[]');
check('include: "#include" inside a comment does not count', R(nl('/* #include "a.h" */', '#ifdef X', 'a', '#else', 'b', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":3,"end":4}]');
check('include: literal conditions are still decided after an #include', R(nl('#include "a.h"', '#if 0', 'a', '#else', 'b', '#endif')) === '[{"start":1,"end":2}]');
check('include: 0 && unknown-macro still dims after an #include (short-circuit)', R(nl('#include "a.h"', '#if 0 && X', 'a', '#endif'), { defs: ['X=1'], undefs: [] }) === '[{"start":1,"end":2}]');
check('include: opaque source no longer evaluates -D macros (the preinclude runs after the command line)', R(nl('#if X', 'a', '#endif', '#if UNK', 'b', '#endif'), { defs: ['X=1'], undefs: [], opaque: true }) === '[]');
check('include: control — the same text without a preinclude dims #if UNK', R(nl('#if X', 'a', '#endif', '#if UNK', 'b', '#endif'), { defs: ['X=1'], undefs: [] }) === '[{"start":3,"end":4}]');
check('include: opaque source — #if X == 1 is not decided', R(nl('#if X == 1', 'a', '#else', 'b', '#endif'), { defs: ['X=1'], undefs: [], opaque: true }) === '[]');
check('include: opaque source — a -U name is unknown again', R(nl('#ifdef X', 'a', '#else', 'b', '#endif'), { defs: [], undefs: ['X'], opaque: true }) === '[]');
check('include: opaque source — a #define inside the file is known from there on', R(nl('#define D 1', '#if D', 'a', '#else', 'b', '#endif'), { defs: [], undefs: [], opaque: true }) === '[{"start":3,"end":4}]');
check('include: opaque source — literal conditions are still decided', R(nl('#if 0', 'a', '#else', 'b', '#endif'), { defs: [], undefs: [], opaque: true }) === '[{"start":0,"end":1}]');

// ---- macro-expanded directives: cpp NEVER processes a directive produced by
// macro expansion — directives are recognized before expansion, and the
// expanded `#...` line passes through to the assembler as a comment. Verified
// on GCC8/12/15 (2026-12-14): `#define UNFX #undef X` + lone `UNFX` keeps X
// defined (the -E output even shows the body re-expanded to " #undef 1");
// `#define INC #include "h.h"` does not read the header; a lone #if/#endif
// from a macro errors "#endif without #if". The evaluator ignores such lines
// as well. (An earlier probe run was misread the other way and a tracked
// "fix" was proposed — honouring these would dim branches cpp keeps.)
check('macro-dir: a lone invocation of an include-body macro has no effect', R(nl('#define INC #include "h.h"', 'INC', '#if X == 1', 'AAA', '#else', 'BBB', '#endif'), { defs: ['X=1'], undefs: [] }) === '[{"start":4,"end":5}]');
check('macro-dir: a lone invocation of an undef-body macro has no effect', R(nl('#define UNFX #undef X', 'UNFX', '#ifdef X', 'AAA', '#else', 'BBB', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":4,"end":5}]');
check('macro-dir: a define-body macro invoked alone does not define', R(nl('#define DEFX #define X 1', 'DEFX', '#if X == 1', 'AAA', '#else', 'BBB', '#endif')) === '[{"start":2,"end":3}]');
check('macro-dir: a function-like include-body invocation has no effect', R(nl('#define FI() #include "h.h"', 'FI()', '#ifdef X', 'AAA', '#else', 'BBB', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":4,"end":5}]');
check('macro-dir: an invocation behind a label does not count', R(nl('#define INC #include "h.h"', 'INC:', '#ifdef X', 'AAA', '#else', 'BBB', '#endif'), { defs: ['X'], undefs: [] }) === '[{"start":4,"end":5}]');

// ---------------------------------------------------------------------------
// asmMacroSource over hand-written .cproject fixtures
// ---------------------------------------------------------------------------

const { Cproject } = require('../out/core/cproject.js');
const OPT = 'ilg.gnumcueclipse.managedbuild.cross.riscv.option.';
const FIXTURES = path.join(__dirname, '..', '.scratch', 'asmregions');
fs.rmSync(FIXTURES, { recursive: true, force: true });

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const listValues = (vals) =>
  vals && vals.length ? vals.map((v) => `<listOptionValue builtIn="false" value="&quot;${escAttr(v)}&quot;"/>`).join('\n') + '\n\t\t\t\t\t' : '';
const makeCproject = (o) => `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<cproject>
	<cconfiguration id="x">
		<storageModule moduleId="cdtBuildSystem">
			<configuration artifactName="\${ProjName}" name="obj">
				<folderInfo name="/">
					<toolChain superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.elf.release">
						<option superClass="${OPT}assembler.defs" valueType="definedSymbols">
							${listValues(o.asmDefs)}
						</option>
						<option superClass="${OPT}assembler.undefs" valueType="undefinedSymbols">
							${listValues(o.asmUndefs)}
						</option>
						${o.usepp === undefined ? '' : `<option superClass="${OPT}assembler.usepreprocessor" valueType="boolean" value="${escAttr(o.usepp)}"/>`}
						${o.other === undefined ? '' : `<option superClass="${OPT}assembler.other" valueType="string" value="${escAttr(o.other)}"/>`}
						${o.targetOther === undefined ? '' : `<option superClass="${OPT}target.other" valueType="string" value="${escAttr(o.targetOther)}"/>`}
						${o.asmOtherWarn === undefined ? '' : `<option superClass="${OPT}assembler.otherwarnings" valueType="string" value="${escAttr(o.asmOtherWarn)}"/>`}
						${o.incFiles === undefined ? '' : `<option superClass="${OPT}assembler.include.files" valueType="includePath">\n\t\t\t\t\t\t\t${o.incFiles.map((v) => `<listOptionValue builtIn="false" value="&quot;${escAttr(v)}&quot;"/>`).join('\n\t\t\t\t\t\t\t')}\n\t\t\t\t\t\t</option>`}
					</toolChain>
				</folderInfo>
			</configuration>
		</storageModule>
	</cconfiguration>
</cproject>`;
let fixtureSeq = 0;
const loadFixture = (o) => {
  const dir = path.join(FIXTURES, 'pp-' + ++fixtureSeq);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.cproject'), makeCproject(o));
  return Cproject.load(dir);
};
const srcJson = (cp) => {
  const s = asmMacroSource(cp);
  return s ? JSON.stringify(s) : 'null';
};

{
  const cp = loadFixture({ asmDefs: ['ENABLE_INTERRUPT_NEST=1', 'X'], asmUndefs: ['FOO'] });
  check('msrc: defaults carry defs and undefs', srcJson(cp) === '{"defs":["ENABLE_INTERRUPT_NEST=1","X"],"undefs":["FOO"]}', srcJson(cp));
}
{
  const cp = loadFixture({ asmDefs: ['X'], usepp: 'false' });
  check('msrc: assembler without preprocessor -> null', asmMacroSource(cp) === null);
}
{
  const cp = loadFixture({ asmDefs: ['X'], other: '-DFOO' });
  check('msrc: -D inside the free-text flags -> null', asmMacroSource(cp) === null);
}
{
  const cp = loadFixture({ asmDefs: ['X'], other: '-UFOO' });
  check('msrc: -U inside the free-text flags -> null', asmMacroSource(cp) === null);
}
{
  const cp = loadFixture({ asmDefs: ['X=1'], other: '-include pre.h' });
  const s = asmMacroSource(cp);
  check('msrc: -include in the free-text flags -> opaque, defs kept', !!s && s.opaque === true && s.defs.join() === 'X=1', JSON.stringify(s));
}
{
  const cp = loadFixture({ asmDefs: ['X=1'], incFiles: ['pre.h'] });
  const s = asmMacroSource(cp);
  check('msrc: -include files option -> opaque, defs kept', !!s && s.opaque === true && s.defs.join() === 'X=1', JSON.stringify(s));
}
{
  const cp = loadFixture({ asmDefs: ['X'], other: '-Wa,-adhlns="$@.lst"' });
  const s = asmMacroSource(cp);
  check('msrc: ordinary free-text flags stay readable (with XML-escaped quotes)', !!s && s.defs.join() === 'X' && s.opaque === undefined && cp.optionValue('assembler.other') === '-Wa,-adhlns="$@.lst"', JSON.stringify(s));
}
// P3-2: hidden -D/-U/-x assembler/-Wp,/-include across all free-text fields
{
  check('msrc P3-2: target.other -DFOO -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], targetOther: '-DFOO' })) === null);
  check('msrc P3-2: assembler.otherwarnings -UFOO -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], asmOtherWarn: '-UFOO' })) === null);
  check('msrc P3-2: -Wp,-DFOO -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], other: '-Wp,-DFOO' })) === null);
  check('msrc P3-2: quoted "-DFOO" -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], other: '"-DFOO"' })) === null);
  check('msrc P3-2: -x assembler -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], other: '-x assembler' })) === null);
  const sInc = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '-includeinc.h' }));
  check('msrc P3-2: attached -includeinc.h -> opaque', !!sInc && sInc.opaque === true);
  const sWpInc = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '-Wp,-include,pre.h' }));
  check('msrc P3-2: -Wp,-include,pre.h -> opaque', !!sWpInc && sWpInc.opaque === true);
}
// 2026-12-11 P3-1: GCC long-form preprocessor aliases (--define-macro / --undefine-macro / --include / --imacros)
{
  check('msrc P3-1: --define-macro=FOO=1 -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], other: '--define-macro=FOO=1' })) === null);
  check('msrc P3-1: --define-macro FOO -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], other: '--define-macro FOO' })) === null);
  check('msrc P3-1: -Wp,--define-macro,FOO -> null', asmMacroSource(loadFixture({ asmDefs: ['X'], other: '-Wp,--define-macro,FOO' })) === null);
  check('msrc P3-1: --undefine-macro=FOO -> null', asmMacroSource(loadFixture({ asmDefs: ['FOO'], other: '--undefine-macro=FOO' })) === null);
  check('msrc P3-1: --undefine-macro FOO -> null', asmMacroSource(loadFixture({ asmDefs: ['FOO'], targetOther: '--undefine-macro FOO' })) === null);
  const sLongIncEq = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '--include=pre.h' }));
  check('msrc P3-1: --include=pre.h -> opaque', !!sLongIncEq && sLongIncEq.opaque === true);
  const sLongIncSp = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '--include pre.h' }));
  check('msrc P3-1: --include pre.h -> opaque', !!sLongIncSp && sLongIncSp.opaque === true);
  const sLongImEq = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '--imacros=pre.h' }));
  check('msrc P3-1: --imacros=pre.h -> opaque', !!sLongImEq && sLongImEq.opaque === true);
  const sLongImSp = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '-Wp,--imacros,pre.h' }));
  check('msrc P3-1: -Wp,--imacros,pre.h -> opaque', !!sLongImSp && sLongImSp.opaque === true);
  const sIncDir = asmMacroSource(loadFixture({ asmDefs: ['X=1'], other: '--include-directory=inc' }));
  check('msrc P3-1 control: --include-directory is not misclassified as --include', !!sIncDir && sIncDir.opaque === undefined);
}
// 2026-12-11 R-1: -fpreprocessed / -traditional-cpp disable/alter preprocessing -> null
{
  check('msrc R-1: -fpreprocessed -> null', asmMacroSource(loadFixture({ asmDefs: ['FOO'], other: '-fpreprocessed' })) === null);
  check('msrc R-1: -Wp,-fpreprocessed -> null', asmMacroSource(loadFixture({ asmDefs: ['FOO'], targetOther: '-Wp,-fpreprocessed' })) === null);
  check('msrc R-1: -traditional-cpp -> null', asmMacroSource(loadFixture({ asmDefs: ['FOO'], other: '-traditional-cpp' })) === null);
}
// 2026-12-11 R-5: unclosed `defined ( TARGET` in macro body with `)` at call site
{
  check(
    'expr R-5: #define D defined ( TARGET + #if D ) keeps TARGET unexpanded',
    R(nl('#define TARGET OTHER', '#define D defined ( TARGET', '#if D )', 'LIVE_MARKER:', '#endif')) === '[]'
  );
  check(
    'expr R-5: #define D defined(TARGET + #if D ) (no space) keeps TARGET unexpanded',
    R(nl('#define TARGET OTHER', '#define D defined(TARGET', '#if D )', 'LIVE_MARKER:', '#endif')) === '[]'
  );
  check(
    'expr R-5: two-level E -> D defined ( TARGET + #if E ) keeps TARGET unexpanded',
    R(nl('#define TARGET OTHER', '#define D defined ( TARGET', '#define E D', '#if E )', 'LIVE_MARKER:', '#endif')) === '[]'
  );
  check(
    'expr R-5: unclosed defined ( MISSING + #if D ) still dims undefined target',
    R(nl('#define D defined ( MISSING', '#if D )', 'DEAD_MARKER:', '#endif')) === '[{"start":1,"end":2}]'
  );
}
// 2026-12-11 nit-1: Phase 2 backslash-newline splice runs before Phase 3 comment scanning
{
  check(
    'nit-1: /* banner \\ + */ #if 0 recognizes #if 0 on physical line 1',
    R(nl('/* banner \\', '*/ #if 0', 'dead:', '#endif')) === '[{"start":1,"end":2}]'
  );
  check(
    'nit-1: /\\ + * c + */ #else recognizes #else after spliced block comment',
    R(nl('#if 1', 'ok:', '/\\', '* c', '*/ #else', 'dead:', '#endif')) === '[{"start":4,"end":5}]'
  );
  check(
    'nit-1 control: code before spliced block comment still disqualifies #if 0',
    R(nl('foo /* c \\', '*/ #if 0', 'live:', '#endif')) === '[]'
  );
  check(
    'nit-1 control: spliced // comment still swallows following #if 0',
    R(nl('// comment \\', '#if 0', 'live:', '#endif')) === '[]'
  );
}

// ---------------------------------------------------------------------------
// B. integration layer (scripted vscode double)
// ---------------------------------------------------------------------------

const settings = {
  'mrvc.asm.dimInactive': true,
  'mrvc.asm.inactiveOpacity': 0.55,
};
const fakeVscode = {
  Range: class Range {
    constructor(startLine, startCharacter, endLine, endCharacter) {
      this.startLine = startLine;
      this.startCharacter = startCharacter;
      this.endLine = endLine;
      this.endCharacter = endCharacter;
    }
  },
  DecorationRangeBehavior: { OpenOpen: 0, ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3 },
  Disposable: class Disposable {
    constructor(cb) {
      this._cb = cb;
    }
    dispose() {
      const cb = this._cb;
      this._cb = undefined;
      if (cb) cb();
    }
  },
  window: {
    visibleTextEditors: [],
    decoTypes: [],
    createTextEditorDecorationType: (opts) => {
      const t = { opts, disposed: false, dispose() { t.disposed = true; } };
      fakeVscode.window.decoTypes.push(t);
      return t;
    },
    activeCbs: [],
    onDidChangeActiveTextEditor: (cb) => reg(fakeVscode.window.activeCbs, cb),
    visibleCbs: [],
    onDidChangeVisibleTextEditors: (cb) => reg(fakeVscode.window.visibleCbs, cb),
  },
  workspace: {
    docCbs: [],
    onDidChangeTextDocument: (cb) => reg(fakeVscode.workspace.docCbs, cb),
    openDocCbs: [],
    onDidOpenTextDocument: (cb) => reg(fakeVscode.workspace.openDocCbs, cb),
    closeDocCbs: [],
    onDidCloseTextDocument: (cb) => reg(fakeVscode.workspace.closeDocCbs, cb),
    cfgCbs: [],
    onDidChangeConfiguration: (cb) => reg(fakeVscode.workspace.cfgCbs, cb),
    getConfiguration: (section) => ({
      get: (k, d) => (settings[section + '.' + k] !== undefined ? settings[section + '.' + k] : d),
    }),
  },
};
function reg(list, cb) {
  list.push(cb);
  return { dispose() { const i = list.indexOf(cb); if (i >= 0) list.splice(i, 1); } };
}
const fireActive = (editor) => fakeVscode.window.activeCbs.forEach((cb) => cb(editor));
const fireVisible = (editors) => fakeVscode.window.visibleCbs.forEach((cb) => cb(editors));
const fireDocChange = (doc) => fakeVscode.workspace.docCbs.forEach((cb) => cb({ document: doc }));
const fireOpenDoc = (doc) => fakeVscode.workspace.openDocCbs.forEach((cb) => cb(doc));
const fireCloseDoc = (doc) => fakeVscode.workspace.closeDocCbs.forEach((cb) => cb(doc));
const fireConfig = () =>
  fakeVscode.workspace.cfgCbs.forEach((cb) => cb({ affectsConfiguration: (sec) => String(sec).indexOf('mrvc.asm') === 0 }));

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return fakeVscode;
  if (request === './asmAssociations') return { ASM_LANGUAGE_ID: 'mrvc-qingke' };
  return origLoad.apply(this, arguments);
};

const ROOT = path.join(FIXTURES, 'ws', 'proj');
const fakeCp = (opts = {}) => ({
  optionBool: (suffix, dflt) => (suffix === 'assembler.usepreprocessor' ? (opts.usepp !== undefined ? opts.usepp : dflt) : dflt),
  optionValue: (suffix) => (suffix === 'assembler.other' ? opts.other : undefined),
  listOption: (suffix) => ({
    values:
      suffix === 'assembler.defs'
        ? opts.defs || []
        : suffix === 'assembler.undefs'
          ? opts.undefs || []
          : suffix === 'assembler.include.files'
            ? opts.incFiles || []
            : [],
    elements: [],
    option: undefined,
  }),
});
const makeStore = () => {
  const store = {
    all: [],
    active: null,
    cbs: [],
    onDidChange(cb) {
      store.cbs.push(cb);
      return { dispose() { const i = store.cbs.indexOf(cb); if (i >= 0) store.cbs.splice(i, 1); } };
    },
    fire() {
      for (const cb of [...store.cbs]) cb();
    },
  };
  return store;
};
const makeProject = (root, cp) => ({
  root,
  cproject: cp,
  logicCalls: 0,
  logicPathOf(fsPath) {
    this.logicCalls++;
    const norm = process.platform === 'win32' ? path.normalize(fsPath).toLowerCase() : path.normalize(fsPath);
    const normRoot = process.platform === 'win32' ? path.normalize(root).toLowerCase() : path.normalize(root);
    return norm.indexOf(normRoot) === 0 ? fsPath : undefined;
  },
});
const makeEditor = (text, opts = {}) => {
  const state = { text };
  const lines = () => state.text.split('\n');
  const editor = {
    document: {
      uri: { fsPath: opts.fsPath !== undefined ? opts.fsPath : path.join(ROOT, 'a.S'), scheme: opts.scheme !== undefined ? opts.scheme : 'file' },
      languageId: opts.languageId !== undefined ? opts.languageId : 'mrvc-qingke',
      getText: () => state.text,
      lineCount: () => lines().length,
      lineAt: (n) => ({ text: lines()[n] === undefined ? '' : lines()[n] }),
    },
    calls: [],
    setDecorations(type, ranges) {
      editor.calls.push({ type, ranges });
    },
    setText(t) {
      state.text = t;
    },
  };
  // lineCount/lineAt are METHOD calls in the real vscode API, and our
  // integration layer calls doc.lineCount - 1 / doc.lineAt(end).text.length —
  // expose them as value-shaped accessors instead (see the module under test)
  Object.defineProperty(editor.document, 'lineCount', { get: () => lines().length });
  return editor;
};

(async () => {
  const { registerAsmInactiveRegions, ASM_INACTIVE_DEBOUNCE_MS } = require('../out/vscode/asmInactive.js');
  const waitDebounce = () => sleep(ASM_INACTIVE_DEBOUNCE_MS + 120);
  const lastPaint = (ed) => ed.calls[ed.calls.length - 1];

  // ---- initial application: #if 0 dimmed, #if 1 not
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    store.all.push(proj);
    const ed = makeEditor(nl('#if 0', 'X', '#endif', 'Y', 'Z'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: initial apply dims the #if 0 branch', ed.calls.length === 1 && ed.calls[0].ranges.length === 1, JSON.stringify(ed.calls));
    const r = ed.calls.length && ed.calls[0].ranges[0];
    const lastLineLen = 'X'.length;
    check(
      'int: region covers the directive line start to the branch end-of-line',
      !!r && r.startLine === 0 && r.startCharacter === 0 && r.endLine === 1 && r.endCharacter === lastLineLen,
      JSON.stringify(r)
    );
    check('int: dimInactive default true ran an ownership lookup', proj.logicCalls >= 1);
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    const ed = makeEditor(nl('#if 1', 'X', '#endif', 'Y'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: #if 1 produces no region', ed.calls.every((c) => c.ranges.length === 0), JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- setting off: clears and stops computing
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    store.all.push(proj);
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    const callsBefore = ed.calls.length;
    const logicBefore = proj.logicCalls;
    settings['mrvc.asm.dimInactive'] = false;
    fireConfig();
    await sleep(30);
    check('int: disabling cleared the decoration', ed.calls.length > callsBefore && lastPaint(ed).ranges.length === 0, JSON.stringify(ed.calls));
    const logicAfterClear = proj.logicCalls;
    fireDocChange(ed.document);
    await waitDebounce();
    check('int: disabling stops computing (no ownership lookups)', proj.logicCalls === logicAfterClear && logicAfterClear === logicBefore, `${proj.logicCalls}`);
    d.dispose();
    settings['mrvc.asm.dimInactive'] = true;
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- opacity settings (clamped)
  for (const [value, expect] of [[0.3, '0.3'], [5, '1'], [0.01, '0.1'], [undefined, '0.55']]) {
    if (value !== undefined) settings['mrvc.asm.inactiveOpacity'] = value;
    else delete settings['mrvc.asm.inactiveOpacity'];
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    fakeVscode.window.visibleTextEditors.push(makeEditor(nl('#if 0', 'X', '#endif')));
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    const t = fakeVscode.window.decoTypes[fakeVscode.window.decoTypes.length - 1];
    check(`int: opacity ${value === undefined ? 'default' : value} -> "${expect}"`, !!t && t.opts.opacity === expect, t && String(t.opts.opacity));
    check('int: rangeBehavior OpenOpen', !!t && t.opts.rangeBehavior === fakeVscode.DecorationRangeBehavior.OpenOpen);
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- document change event: debounced re-apply
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: pre-edit dimming present', ed.calls.length === 1 && ed.calls[0].ranges.length === 1);
    ed.setText(nl('#if 1', 'X', '#endif'));
    fireDocChange(ed.document);
    await sleep(50); // inside the debounce window: nothing may have happened yet
    check('int: edits wait for the debounce window', ed.calls.length === 1, JSON.stringify(ed.calls));
    await waitDebounce();
    check('int: after the debounce the region is gone', ed.calls.length > 1 && lastPaint(ed).ranges.length === 0, JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- store change: project macro edit re-evaluates
  {
    const store = makeStore();
    const opts = { defs: [] };
    const cp = fakeCp(opts);
    store.all.push(makeProject(ROOT, cp));
    const ed = makeEditor(nl('#ifdef X', 'a', '#endif', 'b'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: X undefined dims the #ifdef', ed.calls.length === 1 && ed.calls[0].ranges.length === 1);
    opts.defs = ['X']; // the .cproject was rewritten behind our back
    store.fire();
    await waitDebounce();
    check('int: store change re-applies with the new macros', ed.calls.length > 1 && lastPaint(ed).ranges.length === 0, JSON.stringify(ed.calls));
    opts.defs = [];
    store.fire();
    await waitDebounce();
    check('int: flipping back re-dims', lastPaint(ed).ranges.length === 1, JSON.stringify(lastPaint(ed)));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- 2026-12-12 include rule through the editor layer: a live #include
  // typed in above a decided group takes the dimming back (the header may
  // override the project -D), and a #define typed in below it decides again
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: ['X=1'] })));
    const ed = makeEditor(nl('#if X == 1', 'a', '#else', 'b', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: include rule — without an #include the project -D dims #else', ed.calls.length === 1 && lastPaint(ed).ranges.length === 1, JSON.stringify(ed.calls));
    ed.setText(nl('#include "h.h"', '#if X == 1', 'a', '#else', 'b', '#endif'));
    fireDocChange(ed.document);
    await waitDebounce();
    check('int: include rule — a live #include typed in above takes the dimming back', ed.calls.length > 1 && lastPaint(ed).ranges.length === 0, JSON.stringify(lastPaint(ed)));
    ed.setText(nl('#include "h.h"', '#define X 1', '#if X == 1', 'a', '#else', 'b', '#endif'));
    fireDocChange(ed.document);
    await waitDebounce();
    check('int: include rule — a #define typed in below the include decides again', lastPaint(ed).ranges.length === 1, JSON.stringify(lastPaint(ed)));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- language-mode switch clears the stale decorations, switching back re-dims
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: dimmed before the language switch', ed.calls.length === 1 && ed.calls[0].ranges.length === 1, JSON.stringify(ed.calls));
    ed.document.languageId = 'c'; // Change Language Mode fires onDidOpenTextDocument
    fireOpenDoc(ed.document);
    await waitDebounce();
    check('int: re-pointed language cleared the decoration', ed.calls.length > 1 && lastPaint(ed).ranges.length === 0, JSON.stringify(lastPaint(ed)));
    ed.document.languageId = 'mrvc-qingke';
    fireOpenDoc(ed.document);
    await waitDebounce();
    check('int: switching back re-dims', lastPaint(ed).ranges.length === 1, JSON.stringify(lastPaint(ed)));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- non-assembly / non-file editors are untouched
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    store.all.push(proj);
    const edC = makeEditor(nl('#if 0', 'X', '#endif'), { languageId: 'c' });
    const edV = makeEditor(nl('#if 0', 'X', '#endif'), { scheme: 'untitled' });
    fakeVscode.window.visibleTextEditors.push(edC, edV);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: non-assembly language untouched', edC.calls.length === 0 && proj.logicCalls === 0, JSON.stringify(edC.calls));
    check('int: non-file scheme untouched', edV.calls.length === 0);
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- documents without conditionals skip the project lookup entirely
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    store.all.push(proj);
    const ed = makeEditor(nl('start:', '  nop', '  j start'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: plain assembly does no ownership lookup', proj.logicCalls === 0 && ed.calls.length === 0);
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- empty store: one shared discovery, then correct dimming
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    let ensureCalls = 0;
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store, async () => {
      ensureCalls++;
      await sleep(5);
      store.all.push(proj);
    });
    await sleep(80);
    check('int: empty store awaited discovery exactly once', ensureCalls === 1, String(ensureCalls));
    check('int: discovery result gets dimmed', ed.calls.length === 1 && ed.calls[0].ranges.length === 1, JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }
  {
    const store = makeStore();
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store); // no ensureDiscovery passed
    await sleep(30);
    check('int: empty store without discovery stays clean and quiet', ed.calls.length === 0, JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- barren workspace (discovery finds no project): scan runs exactly once
  {
    const store = makeStore();
    let ensureCalls = 0;
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store, async () => {
      ensureCalls++;
      await sleep(5); // discovery finds nothing — the store stays empty
    });
    await sleep(80);
    check('int: barren workspace awaited discovery once on the first apply', ensureCalls === 1, String(ensureCalls));
    fireDocChange(ed.document);
    await waitDebounce();
    fireDocChange(ed.document);
    await waitDebounce();
    check('int: barren workspace does not re-scan on later edits', ensureCalls === 1, String(ensureCalls));
    check('int: barren workspace stays clean', ed.calls.every((c) => c.ranges.length === 0), JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- file outside every project: cleared
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    const ed = makeEditor(nl('#if 0', 'X', '#endif'), { fsPath: path.join(FIXTURES, 'ws', 'other', 'b.S') });
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: file outside every project is not dimmed', ed.calls.length === 0, JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- plain assembler project (usepreprocessor=false): cleared
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: ['X'], usepp: false })));
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check('int: assembler without preprocessor is not dimmed', ed.calls.length === 0, JSON.stringify(ed.calls));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- dispose stops every channel
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    store.all.push(proj);
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    const paintsBefore = ed.calls.length;
    d.dispose();
    check('int: dispose cleared the decorations', ed.calls.length > paintsBefore && lastPaint(ed).ranges.length === 0, JSON.stringify(ed.calls));
    const decoType = fakeVscode.window.decoTypes[fakeVscode.window.decoTypes.length - 1];
    check('int: dispose disposed the decoration type', !!decoType && decoType.disposed === true);
    ed.setText(nl('#if 0', 'Y', 'Z', '#endif'));
    fireDocChange(ed.document);
    store.fire();
    fireConfig();
    await waitDebounce();
    check('int: dispose stops re-applying', ed.calls.length === paintsBefore + 1, JSON.stringify(ed.calls));
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- P3-1: failed discovery retries on the next event (never locks discoveryExhausted)
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    let attempts = 0;
    const d = registerAsmInactiveRegions(store, async () => {
      attempts++;
      if (attempts === 1) throw new Error('transient discovery failure');
      store.all.push(proj);
    });
    await sleep(30);
    check('int P3-1: first failed discovery did not dim', attempts === 1 && ed.calls.length === 0, JSON.stringify({ attempts, calls: ed.calls }));
    fireActive(ed);
    await sleep(30);
    check('int P3-1: next event retries discovery and applies dimming', attempts === 2 && ed.calls.length === 1 && lastPaint(ed).ranges.length === 1, JSON.stringify({ attempts, calls: ed.calls }));
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- P3-2: dispose during pending discovery does NOT leak a decoration type or paint late
  {
    const store = makeStore();
    const proj = makeProject(ROOT, fakeCp({ defs: [] }));
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    let resolveDisc;
    const typesBefore = fakeVscode.window.decoTypes.length;
    const d = registerAsmInactiveRegions(
      store,
      () => new Promise((res) => { resolveDisc = () => { store.all.push(proj); res(); }; })
    );
    d.dispose();
    resolveDisc();
    await sleep(30);
    check(
      'int P3-2: dispose during in-flight discovery creates no leaked decoration type and skips paint',
      fakeVscode.window.decoTypes.length === typesBefore && ed.calls.length === 0,
      JSON.stringify({ newTypes: fakeVscode.window.decoTypes.length - typesBefore, calls: ed.calls.length })
    );
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- P3-3: split-pane visible editors & leading block-comment #if both dim
  {
    const store = makeStore();
    store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    const edSplit = makeEditor(nl('/* note */ #if 0', 'X', '#endif'));
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    fakeVscode.window.visibleTextEditors.push(edSplit);
    fireVisible([edSplit]);
    await sleep(30);
    check(
      'int P3-3: onDidChangeVisibleTextEditors paints newly-visible split editor with /* note */ #if',
      edSplit.calls.length === 1 && lastPaint(edSplit).ranges.length === 1,
      JSON.stringify(edSplit.calls)
    );
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  // ---- P3-8 / P3-9 / nit-1 / nit-8: closed editor pruning, ambiguous shared
  // file without active project, active-project preference, BOM pre-filter,
  // and barren discoveryExhausted reset after store.fire()
  {
    const sharedDir = path.join(FIXTURES, 'ws', 'shared');
    const sharedFile = path.join(sharedDir, 'startup.S');
    const pA = makeProject(path.join(FIXTURES, 'ws', 'pA'), fakeCp({ defs: [] }));
    const pB = makeProject(path.join(FIXTURES, 'ws', 'pB'), fakeCp({ defs: ['USE_HSI=1'] }));
    const ownShared = (orig) => function (f) { return f === sharedFile ? 'shared/startup.S' : orig.call(this, f); };
    pA.logicPathOf = ownShared(pA.logicPathOf);
    pB.logicPathOf = ownShared(pB.logicPathOf);
    const store = makeStore();
    store.all.push(pA, pB);
    const edShared = makeEditor('\uFEFF#ifdef USE_HSI\n  live_b\n#endif\n', { fsPath: sharedFile });
    fakeVscode.window.visibleTextEditors.push(edShared);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check(
      'int P3-9: shared linked file with NO active project stays untouched (not arbitrarily dimmed by matches[0])',
      edShared.calls.every((c) => c.ranges.length === 0),
      JSON.stringify(edShared.calls)
    );
    store.active = pA;
    store.fire();
    await waitDebounce();
    check(
      'int nit-8 / nit-1: BOM-prefixed shared file dims under active project pA',
      edShared.calls.length > 0 && lastPaint(edShared).ranges.length === 1,
      JSON.stringify(edShared.calls)
    );
    store.active = pB;
    store.fire();
    await waitDebounce();
    check(
      'int nit-8: switching active project to pB clears dim on enabled branch',
      lastPaint(edShared).ranges.length === 0,
      JSON.stringify(edShared.calls)
    );
    // P3-8: closing the document prunes it from dimmed (no stale clear on dispose)
    store.active = pA;
    store.fire();
    await waitDebounce();
    const callsBeforeClose = edShared.calls.length;
    fakeVscode.window.visibleTextEditors.length = 0;
    fireCloseDoc(edShared.document);
    d.dispose();
    check(
      'int P3-8: closing a dimmed document removes it from dimmed set (dispose does not touch closed editor)',
      edShared.calls.length === callsBeforeClose,
      JSON.stringify({ callsBeforeClose, afterDispose: edShared.calls.length })
    );
  }
  {
    // nit-8: barren workspace resets discoveryExhausted when store.fire() fires
    const store = makeStore();
    const ed = makeEditor(nl('#if 0', 'X', '#endif'));
    fakeVscode.window.visibleTextEditors.push(ed);
    let discCalls = 0;
    const d = registerAsmInactiveRegions(store, async () => {
      discCalls++;
      if (discCalls >= 2) store.all.push(makeProject(ROOT, fakeCp({ defs: [] })));
    });
    await sleep(30);
    store.fire(); // resets discoveryExhausted
    await waitDebounce();
    check(
      'int nit-8: store.onDidChange resets discoveryExhausted so later discovery succeeds',
      discCalls === 2 && ed.calls.length > 0 && lastPaint(ed).ranges.length === 1,
      JSON.stringify({ discCalls, calls: ed.calls })
    );
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }
  {
    // 2026-12-11 R-2: implicit .cproject sourceEntries link (ownsSourcePath=true, logicPathOf=undefined)
    // is recognized as owner by asmInactive so shared Startup files dim properly
    const impRoot = path.join(FIXTURES, 'ws', 'imp-proj');
    const impShared = path.join(FIXTURES, 'ws', 'SRC', 'Startup', 'shared.S');
    const store = makeStore();
    const impProj = {
      root: impRoot,
      cproject: fakeCp({ defs: [] }),
      logicPathOf: () => undefined,
      ownsSourcePath: (f) => path.resolve(f).toLowerCase() === path.resolve(impShared).toLowerCase(),
    };
    store.all.push(impProj);
    const edImp = makeEditor(nl('#if 0', 'DEAD_STARTUP:', '#endif'), { fsPath: impShared });
    fakeVscode.window.visibleTextEditors.push(edImp);
    const d = registerAsmInactiveRegions(store);
    await sleep(30);
    check(
      'int R-2: implicit linked folder (ownsSourcePath=true, logicPathOf=undefined) dims inactive branch',
      edImp.calls.length === 1 && lastPaint(edImp).ranges.length === 1,
      JSON.stringify(edImp.calls)
    );
    // 2026-12-11 nit-3: hiding an editor via onDidChangeVisibleTextEditors clears its decorations before pruning
    const paintsBeforeHide = edImp.calls.length;
    fakeVscode.window.visibleTextEditors.length = 0;
    fireVisible([]);
    check(
      'int nit-3: hiding a dimmed editor clears its decorations before pruning from dimmed set',
      edImp.calls.length === paintsBeforeHide + 1 && lastPaint(edImp).ranges.length === 0,
      JSON.stringify(edImp.calls)
    );
    d.dispose();
    fakeVscode.window.visibleTextEditors.length = 0;
  }

  settings['mrvc.asm.dimInactive'] = true;
  delete settings['mrvc.asm.inactiveOpacity'];

  // ---------------------------------------------------------------------------
  // C. cross-check against the real preprocessor (optional)
  // ---------------------------------------------------------------------------

  const testEnv = require('./test-env.js');
  const { intellisenseArgs } = require('../out/core/flags.js');
  const { execFileSync } = require('child_process');

  const evtRoot = testEnv.evtRoot('CH585');
  const tcDir = testEnv.toolchainDir('mrs2') ?? testEnv.toolchainDir('mrs3');
  const gccPath = tcDir
    ? path.join(tcDir, 'RISC-V Embedded GCC', 'bin', 'riscv-none-embed-gcc' + (process.platform === 'win32' ? '.exe' : ''))
    : undefined;
  if (!evtRoot || !gccPath || !fs.existsSync(gccPath)) {
    console.log('SKIP  real-preprocessor cross-check (CH585 corpus or GCC8 toolchain not found on this machine)');
  } else {
    const tmpOut = path.join(os.tmpdir(), `mrvc-asmregions-pp-${process.pid}.out`);
    const normP = (p) => (process.platform === 'win32' ? String(p).replace(/\//g, '\\').toLowerCase() : String(p));
    const normWs = (s) => s.replace(/\s+/g, ' ').trim();

    // simplified cross-line comment stripper for the comparison (strings are
    // deliberately not modeled — a mismatch just skips the line)
    const codeParts = (text) => {
      const parts = [];
      let inBlock = false;
      for (const line of text.split(/\r\n|\n|\r/)) {
        let code = '';
        let i = 0;
        while (i < line.length) {
          if (inBlock) {
            const close = line.indexOf('*/', i);
            if (close === -1) {
              i = line.length;
            } else {
              i = close + 2;
              inBlock = false;
            }
            code += ' ';
            continue;
          }
          const two = line.slice(i, i + 2);
          if (two === '/*') {
            inBlock = true;
            i += 2;
            code += ' ';
            continue;
          }
          if (two === '//') break;
          code += line[i];
          i++;
        }
        parts.push(code);
      }
      return parts;
    };

    const walk = (dir, acc) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === 'obj') continue; // build output only
          walk(full, acc);
        } else if (/\.[sS]$/.test(e.name)) {
          acc.push(full);
        }
      }
    };

    const allAsm = [];
    walk(evtRoot, allAsm);
    const HAS_COND = /(?:^|\n)[ \t]*#[ \t]*(?:if|ifdef|ifndef)\b/;
    const candidates = [];
    for (const f of allAsm) {
      let txt;
      try {
        txt = fs.readFileSync(f).toString('latin1');
      } catch {
        continue;
      }
      if (HAS_COND.test(txt)) candidates.push(f);
    }

    let filesCompared = 0;
    let filesSkipped = 0;
    let linesOn = 0;
    let linesOff = 0;
    const wrongGrey = [];
    const missing = [];

    // Synthetic include-rule files (2026-12-12 user ruling): headers written
    // here undefine / redefine what the command line established, and one
    // project preincludes such a header. To the loop below they are ordinary
    // corpus files — the headers sit next to the .S files so the quoted
    // #include resolves, and each project root carries its own .cproject.
    const incRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mrvc-asmregions-inc-${process.pid}-`));
    // fixture names are literals; the guard keeps every write inside incRoot
    const incPath = (rel) => {
      if (!/^[A-Za-z0-9_-]+(?:[\\/][A-Za-z0-9_.-]+)*$/.test(rel)) throw new Error(`bad fixture name: ${rel}`);
      const full = path.resolve(incRoot, rel);
      if (!full.startsWith(path.resolve(incRoot) + path.sep)) throw new Error(`outside incRoot: ${rel}`);
      return full;
    };
    const incSet = new Set();
    const incFilesOf = (name, defs, extra, headers, sources) => {
      const dir = incPath(name);
      fs.mkdirSync(dir, { recursive: true });
      for (const [h, body] of Object.entries(headers)) fs.writeFileSync(incPath(`${name}/${h}`), body);
      fs.writeFileSync(incPath(`${name}/.cproject`), makeCproject({ asmDefs: defs, asmUndefs: [], ...extra }));
      const out = [];
      for (const [f, body] of Object.entries(sources)) {
        const full = incPath(`${name}/${f}`);
        fs.writeFileSync(full, body);
        incSet.add(full);
        out.push(full);
      }
      return out;
    };
    const incHeaders = { 'h_undef.h': '#undef X\n', 'h_redef.h': '#undef X\n#define X 2\n', 'h_fn.h': '#undef F\n' };
    const incPlain = incFilesOf('plain', ['X=1', 'F(a)=(a)'], {}, incHeaders, {
      // cpp keeps BBB: the header removed X. The evaluator cannot know that,
      // so it must leave BOTH branches undimmed (missed grey, never wrong grey).
      'inc_undef.S': nl('#include "h_undef.h"', '#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      'inc_redef.S': nl('#include "h_redef.h"', '#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      'inc_fn.S': nl('#include "h_fn.h"', '#if defined(F)', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      // a #define after the include re-establishes knowledge: BBB is dead again
      'inc_after.S': nl('#include "h_redef.h"', '#define X 1', '#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      // cpp never processes an include inside a dead branch: X stays 1
      'inc_dead.S': nl('#if 0', '#include "h_redef.h"', '#endif', '#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      // macro-expanded directives are not directives for cpp either: the
      // undef/include inside the macro body never happens, X stays 1 — the
      // evaluator (which ignores the lone invocation line too) must dim BBB
      // exactly where cpp drops it
      'dir_undef.S': nl('#define UNFX #undef X', 'UNFX', '#ifdef X', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      'dir_inc.S': nl('#define INC #include "h_undef.h"', 'INC', '#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
    });
    const incPre = incFilesOf(
      'preinc',
      ['X=1'],
      { incFiles: [incPath('preinc/pre_undef.h')] },
      { 'pre_undef.h': '#undef X\n' },
      {
        // -include runs AFTER -DX=1 on the generated command line: X is gone
        'pre_undef.S': nl('#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
        'pre_after.S': nl('#define X 1', '#if X == 1', 'AAA', '#else', 'BBB', '#endif', 'CCC'),
      }
    );
    candidates.push(...incPlain, ...incPre);
    let incCompared = 0;
    let incOnUndimmed = 0;
    let incDimmedOff = 0;
    const incWrong = [];
    const incMissing = [];

    for (const file of candidates) {
      // nearest enclosing project root
      let projRoot = path.dirname(file);
      while (!fs.existsSync(path.join(projRoot, '.cproject'))) {
        const parent = path.dirname(projRoot);
        if (parent === projRoot) break;
        projRoot = parent;
      }
      if (!fs.existsSync(path.join(projRoot, '.cproject'))) {
        filesSkipped++;
        continue;
      }
      let cp;
      try {
        cp = Cproject.load(projRoot);
      } catch {
        filesSkipped++;
        continue;
      }
      let args;
      try {
        args = intellisenseArgs(cp, 'asm');
      } catch {
        filesSkipped++;
        continue;
      }
      const xi = args.indexOf('-x');
      if (xi === -1 || args[xi + 1] !== 'assembler-with-cpp') {
        filesSkipped++;
        continue;
      }
      try {
        execFileSync(gccPath, [...args, '-E', '-o', tmpOut, file], { encoding: 'buffer', timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
      } catch {
        filesSkipped++;
        continue;
      }
      const srcText = fs.readFileSync(file).toString('latin1');
      const srcParts = codeParts(srcText);
      const outLines = fs.readFileSync(tmpOut).toString('latin1').split(/\r\n|\n|\r/);
      const verdict = new Map(); // 0-based source line -> 'on' | 'off' | 'skip'
      let inMain = false;
      let curLine = 0;
      let mappingBroke = false;
      for (const ol of outLines) {
        const marker = /^#\s+(\d+)\s+"((?:[^"\\]|\\.)*)/.exec(ol);
        if (marker) {
          // cpp escapes backslashes (and quotes) inside the marker filename
          const markedFile = marker[2].replace(/\\(.)/g, '$1');
          inMain = normP(markedFile) === normP(file);
          curLine = inMain ? parseInt(marker[1], 10) : 0;
          continue;
        }
        if (!inMain || mappingBroke) continue;
        const lineNo = curLine - 1; // curLine is 1-based
        curLine++;
        if (lineNo < 0 || lineNo >= srcParts.length) {
          mappingBroke = true; // line-count drift — wait for the next marker
          continue;
        }
        if (ol.trim() === '') {
          verdict.set(lineNo, 'off');
          continue;
        }
        const srcNorm = normWs(srcParts[lineNo]);
        if (srcNorm === '' || srcNorm.startsWith('#')) continue; // blank / comment / directive lines
        verdict.set(lineNo, normWs(ol) === srcNorm ? 'on' : 'skip');
      }
      const src = asmMacroSource(cp);
      if (!src) {
        filesSkipped++;
        continue;
      }
      let regions;
      try {
        regions = asmInactiveRegions(srcText, src);
      } catch {
        filesSkipped++;
        continue;
      }
      filesCompared++;
      const isInc = incSet.has(file);
      if (isInc) incCompared++;
      const got = new Set();
      for (const r of regions) {
        for (let l = r.start + 1; l <= r.end; l++) got.add(l); // the directive line itself is not a code line
      }
      for (const [lineNo, v] of verdict) {
        if (v === 'on') {
          linesOn++;
          if (got.has(lineNo)) {
            wrongGrey.push(`${file}:${lineNo + 1}`);
            if (isInc) incWrong.push(`${file}:${lineNo + 1}`);
          } else if (isInc) {
            incOnUndimmed++;
          }
        } else if (v === 'off') {
          const srcNorm = normWs(srcParts[lineNo]);
          if (srcNorm === '' || srcNorm.startsWith('#')) continue;
          linesOff++;
          if (!got.has(lineNo)) {
            missing.push(`${file}:${lineNo + 1}`);
            if (isInc) incMissing.push(`${file}:${lineNo + 1}`);
          } else if (isInc) {
            incDimmedOff++;
          }
        }
      }
    }

    if (filesCompared === 0) {
      console.log(`SKIP  real-preprocessor cross-check (0 comparable files; skipped ${filesSkipped})`);
    } else {
      check(
        'cross: at least one real EVT assembly file compared against GCC -E',
        filesCompared > 0 && linesOn + linesOff > 0,
        `files=${filesCompared} on=${linesOn} off=${linesOff}`
      );
      check(
        'cross: no gcc-enabled line is dimmed (no wrong grey)',
        wrongGrey.length === 0,
        wrongGrey.slice(0, 10).join('; ')
      );
      console.log(
        `cross: files compared ${filesCompared}, skipped ${filesSkipped}, gcc-enabled code lines ${linesOn}, gcc-disabled code lines ${linesOff}, missed-grey ${missing.length}`
      );
      if (missing.length) {
        console.log('cross: missed-grey lines (report only — conservative evaluator strategy):');
        for (const m of missing.slice(0, 40)) console.log('  ' + m);
      }
      // 2026-12-12 include rule: the synthetic header-override files must have
      // reached the comparison at all (a failed cpp call skips a file
      // silently); every line cpp keeps must be undimmed, exactly the four
      // overridden AAA branches may be missed, and the five files whose
      // knowledge is intact (re-established after the include, include inside
      // a dead branch, or a macro-expanded directive cpp never honours) must
      // still dim BBB.
      // AAA sits on 1-based line 3 of the three include files and on line 2 of the preinclude file
      const incMissedWant = [...incPlain.slice(0, 3).map((f) => `${f}:3`), `${incPre[0]}:2`].sort();
      check(
        'cross: include rule — every synthetic header-override file compared against GCC -E',
        incCompared === incSet.size,
        `compared=${incCompared} of=${incSet.size}`
      );
      check(
        'cross: include rule — no line cpp keeps is dimmed although a header overrode the macros',
        incWrong.length === 0,
        incWrong.join('; ')
      );
      check(
        'cross: include rule — every line cpp keeps is undimmed; a later #define or a dead-branch include still dims its dead branch',
        incOnUndimmed === 18 && incDimmedOff === 5,
        `onUndimmed=${incOnUndimmed} dimmedOff=${incDimmedOff}`
      );
      check(
        'cross: include rule — missed grey is exactly the overridden AAA branch of the four override files',
        JSON.stringify([...incMissing].sort()) === JSON.stringify(incMissedWant),
        [...incMissing].map((m) => m.slice(m.lastIndexOf(path.sep) + 1)).join(' ')
      );
    }
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      // already gone
    }
    fs.rmSync(incRoot, { recursive: true, force: true });
  }

  fs.rmSync(FIXTURES, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILURES` : '\nall asmregions tests passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('UNCAUGHT', e);
  process.exit(1);
});
