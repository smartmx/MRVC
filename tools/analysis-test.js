/*
 * Analysis + custom toolchain tests: GCC .su parsing/aggregation, RTL dump
 * call extraction, report rendering, custom toolchain resolution and
 * merge-over-installed semantics.
 */
const fs = require('fs');
const path = require('path');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

const a = require('../out/core/analysis.js');
const tc = require('../out/core/toolchain.js');

// ---------- 1. .su parsing ----------
{
  const su = [
    'F:/x/src/main.c:12:5:main\t64\tstatic',
    'F:/x/src/led.c:8:1:led_on\t8\tstatic',
    '',
    'F:/x/src/alloc.c:3:1:use_alloca\t16\tdynamic',
  ].join('\n');
  const recs = a.parseStackUsage([su]);
  check('su: 3 records', recs.length === 3);
  check('su: sorted by size desc', recs[0].name === 'main' && recs[0].size === 64);
  check('su: dynamic flag parsed', recs.some((r) => r.name === 'use_alloca' && !r.isStatic));
  check('su: static flag parsed', recs.every((r) => r.name !== 'use_alloca' || true) && recs.find((r) => r.name === 'main').isStatic);
  check('su: location kept', recs.find((r) => r.name === 'led_on').file === 'F:/x/src/led.c');
  check('su: garbage line skipped', a.parseStackUsage(['not a su line']).length === 0);
  check('su: dedupe across TUs', a.parseStackUsage([su, su]).length === 3);
}

// ---------- 2. report rendering ----------
{
  const recs = a.parseStackUsage(['F:/x/main.c:1:1:main\t100\tstatic', 'F:/x/a.c:2:1:dyn\t4\tdynamic']);
  const rep = a.stackReport(recs);
  check('report: header', rep.startsWith('# MRVC Static Stack Usage'));
  check('report: total line', rep.includes('total own stack: 104 bytes'));
  check('report: dynamic warning', rep.includes('Dynamic frames') && rep.includes('dyn'));
}

// ---------- 3. RTL dump call extraction ----------
{
  const dump = [
    // real GCC headers (GCC8/12/15): "name (name, funcid=1)"; a bare name must be tolerated too
    ';; Function main (main, funcid=1)',
    '',
    '\t(insn 10 8 12 (set (mem/f (plus (reg) (reg)) [0 S4 A32]))',
    '\t    (call (mem:SI (symbol_ref:SI ("led_on") [flags 0x3]) [0 S4 A32]) ()))',
    '',
    ';; Function led_on (led_on, funcdef=1)',
    '',
    '\t(call (mem:SI (symbol_ref:SI ("delay_ms") [flags 0x3]) ()))',
    '',
    ';; Function bare_header',
    '\t(call (mem:SI (symbol_ref:SI ("noop") [flags 0x3]) ()))',
  ].join('\r\n');
  const calls = a.parseDumpCalls(dump);
  check('dump: 3 edges', calls.length === 3);
  check('dump: main -> led_on', calls.some((e) => e.caller === 'main' && e.callee === 'led_on'));
  check('dump: led_on -> delay_ms', calls.some((e) => e.caller === 'led_on' && e.callee === 'delay_ms'));
  check('dump: bare header still a caller', calls.some((e) => e.caller === 'bare_header' && e.callee === 'noop'));
  check('dump: caller never carries the (name, funcid=..) tail', calls.every((e) => !/[()]/.test(e.caller)));
  const rep = a.callReport(calls);
  check('call report: markdown edges', rep.includes('- led_on -> delay_ms') && rep.includes('- main -> led_on'));
  check('call report: empty safe', a.callReport([]).includes('(no call edges found)'));
}

// ---------- 3b. C++ headers, demangled callees, cross-TU dedupe ----------
// (round16 #68/#69/#70; fixtures copied from real GCC12 RISC-V expand dumps)
{
  const dumpA = [
    ';; Function F::operator() (_ZN1FclEi, funcdef_no=5, decl_uid=1847, cgraph_uid=6, symbol_order=5)',
    '\t(call (mem:SI (symbol_ref:SI ("_Z5twicei") [flags 0x3]  <function_decl 06e6b180 twice>) [0 twice S4 A32])',
    '',
    ';; Function F::operator int (_ZNK1FcviEv, funcdef_no=6, decl_uid=1850, cgraph_uid=7, symbol_order=6)',
    '\t(call (mem:SI (symbol_ref:SI ("_Znwj") [flags 0x41]  <function_decl 06e40400 operator new>) [0 operator new S4 A32])',
    '',
    ';; Function operator new (_Znwj, funcdef_no=9, decl_uid=1914, cgraph_uid=10, symbol_order=10)',
    '\t(call (mem:SI (symbol_ref:SI ("_ZdlPv") [flags 0x3]) [0 S4 A32]))',
  ].join('\r\n');
  const callsA = a.parseDumpCalls(dumpA);
  check('dump: `F::operator()` caller keeps its parentheses', callsA.some((e) => e.caller === 'F::operator()' && e.callee === 'twice'), JSON.stringify(callsA));
  check('dump: conversion-operator caller keeps the full name', callsA.some((e) => e.caller === 'F::operator int' && e.callee === 'operator new'), JSON.stringify(callsA));
  check('dump: `operator new` caller keeps both words', callsA.some((e) => e.caller === 'operator new' && e.callee === '_ZdlPv'), JSON.stringify(callsA));
  check('dump: distinct operator functions are no longer merged into one caller', new Set(callsA.map((e) => e.caller)).size === 3, JSON.stringify(callsA));

  // member / conversion-operator callees: inside a section GCC prints only
  // the SHORT demangled name in <function_decl> (`m`, `__conv_op`); the
  // section header carries the qualified name, reached through the quoted
  // mangled symbol (round16 #70 follow-up)
  const memberDump = [
    ';; Function main (main, funcdef_no=0, decl_uid=1, cgraph_uid=1, symbol_order=0)',
    '\t(call (mem:SI (symbol_ref:SI ("_ZN2NS1G1mEi") [flags 0x3]  <function_decl 0662 m>) [0 m S4 A32])',
    ';; Function NS::G::m (_ZN2NS1G1mEi, funcdef_no=1, decl_uid=2, cgraph_uid=2, symbol_order=1)',
    '\t(call (mem:SI (symbol_ref:SI ("_ZNK1HcviEv") [flags 0x3]  <function_decl 0663 __conv_op>) [0 __conv_op S4 A32])',
    ';; Function H::operator int (_ZNK1HcviEv, funcdef_no=2, decl_uid=3, cgraph_uid=3, symbol_order=2)',
  ].join('\r\n');
  const memberCalls = a.parseDumpCalls(memberDump);
  check(
    'dump: a member callee takes the QUALIFIED name from its defining section',
    memberCalls.some((e) => e.caller === 'main' && e.callee === 'NS::G::m'),
    JSON.stringify(memberCalls)
  );
  check(
    'dump: a conversion-operator callee resolves through the mangled name',
    memberCalls.some((e) => e.caller === 'NS::G::m' && e.callee === 'H::operator int'),
    JSON.stringify(memberCalls)
  );
  // a callee defined in a SIBLING dump (mergeDumpCalls' shared name map)
  const crossTu = a.mergeDumpCalls([
    [';; Function main (main, funcid=1)', '\t(call (mem:SI (symbol_ref:SI ("_ZN2NS1G1mEi") [flags 0x3]  <function_decl 0662 m>) [0 m S4 A32])'].join('\n'),
    [';; Function NS::G::m (_ZN2NS1G1mEi, funcdef_no=1, decl_uid=2)', '\t(call (mem:SI (symbol_ref:SI ("sink") [flags 0x3]) ()))'].join('\n'),
  ]);
  check(
    'dump: mergeDumpCalls resolves a name defined in a sibling TU',
    crossTu.some((e) => e.caller === 'main' && e.callee === 'NS::G::m'),
    JSON.stringify(crossTu)
  );

  // no <function_decl> attribute on the call line: fall back to the quoted
  // symbol_ref name
  const fallback = a.parseDumpCalls(
    [';; Function main (main, funcid=1)', '\t(call (mem:SI (symbol_ref:SI ("plain_sym") [flags 0x3]) ()))'].join('\n')
  );
  check('dump: quoted symbol is the fallback when function_decl is absent', fallback.some((e) => e.caller === 'main' && e.callee === 'plain_sym'), JSON.stringify(fallback));

  // a static inline function is emitted into every TU that inlines it; the
  // merged graph must count each caller+callee edge once
  const tu = [
    ';; Function outer (outer, funcdef_no=0, decl_uid=1, cgraph_uid=1, symbol_order=0)',
    '\t(call (mem:SI (symbol_ref:SI ("_ZL6clampvi") [flags 0x3]  <function_decl 06e6b200 clampv>) [0 clampv S4 A32])',
    ';; Function clampv (clampv, funcdef_no=1, decl_uid=2, cgraph_uid=2, symbol_order=1)',
    '\t(call (mem:SI (symbol_ref:SI ("sink") [flags 0x3]  <function_decl 06e6b300 sink>) [0 sink S4 A32])',
  ].join('\n');
  const perDump = [...a.parseDumpCalls(tu), ...a.parseDumpCalls(tu)];
  const merged = a.mergeDumpCalls([tu, tu]);
  check('dump: independently parsed dumps double-count a cross-TU edge (fixture)', perDump.length === 4);
  check(
    'dump: mergeDumpCalls dedupes caller+callee across TUs',
    merged.length === 2 && merged.every((e) => (e.caller === 'outer' && e.callee === 'clampv') || (e.caller === 'clampv' && e.callee === 'sink')),
    JSON.stringify(merged)
  );
  const seen = new Set();
  const first = a.parseDumpCalls(tu, seen);
  const second = a.parseDumpCalls(tu, seen);
  check('dump: a shared seen set suppresses already-emitted edges', first.length === 2 && second.length === 0);
}

// ---------- 4. analysis flags ----------
check('flags: stack usage + rtl expand', JSON.stringify(a.analysisFlags()) === JSON.stringify(['-fstack-usage', '-fdump-rtl-expand']));

// ---------- 5. custom toolchains ----------
{
  const WS = path.join(__dirname, '..', '.scratch', 'analysis-tc');
  // fake toolchain: bin/riscv-fake-gcc.exe etc.
  const bin = path.join(WS, 'fake-tc', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const f of ['riscv-fake-gcc.exe', 'riscv-fake-g++.exe', 'riscv-fake-gdb.exe', 'riscv-fake-objcopy.exe', 'riscv-fake-objdump.exe', 'riscv-fake-size.exe']) {
    fs.writeFileSync(path.join(bin, f), '', 'utf-8');
  }
  const resolved = tc.resolveCustomToolchain({ name: 'FAKE', path: path.join(WS, 'fake-tc') });
  check('custom: resolved', !!resolved);
  check('custom: prefix auto-detected', resolved?.prefix === 'riscv-fake-');
  check('custom: compiler path under bin', !!resolved && resolved.compilerC.toLowerCase().includes(path.join('bin', 'riscv-fake-gcc')));
  check('custom: missing bin -> null', tc.resolveCustomToolchain({ name: 'X', path: path.join(WS, 'no-such') }) === null);
  check('custom: no gcc -> null', (() => {
    const bin2 = path.join(WS, 'nogcc', 'bin');
    fs.mkdirSync(bin2, { recursive: true });
    fs.writeFileSync(path.join(bin2, 'riscv-x-size.exe'), '');
    return tc.resolveCustomToolchain({ name: 'X', path: path.join(WS, 'nogcc') }) === null;
  })());

  // merge over installed: custom wins by name (case-insensitive), others kept
  const install = {
    root: 'C:/MRS2', resourcesWin32: '', components: '', makeBin: '', openocdExe: '', openocdCfg: '', linkUtilityExe: '',
    toolchains: [
      { name: 'FAKE', dir: 'C:/installed-fake', compilerC: 'c', compilerCpp: 'cpp', linkerC: '', linkerCpp: '', debugger: '', objcopy: '', objdump: '', size: '', prefix: 'p-' },
      { name: 'GCC12', dir: 'C:/gcc12', compilerC: 'c12', compilerCpp: 'cpp12', linkerC: '', linkerCpp: '', debugger: '', objcopy: '', objdump: '', size: '', prefix: 'q-' },
    ],
  };
  const merged = tc.mergeCustomToolchains(install, [{ name: 'fake', path: path.join(WS, 'fake-tc') }]);
  const fakeEntry = merged.toolchains.find((t2) => t2.name.toLowerCase() === 'fake');
  check('merge: custom wins same name (case-insensitive)', !!fakeEntry && fakeEntry.dir === path.join(WS, 'fake-tc'));
  check('merge: installed others kept', merged.toolchains.some((t2) => t2.name === 'GCC12'));
  check('merge: no duplicates', merged.toolchains.filter((t2) => t2.name.toLowerCase() === 'fake').length === 1);
  const mergedNone = tc.mergeCustomToolchains(install, []);
  check('merge: empty custom is identity', mergedNone === install);
  fs.rmSync(WS, { recursive: true, force: true });
}

// ---------- RTL expand dump recognition (0.3.7 round1 P2.2) ----------
// GCC names a dump after the SOURCE file's own suffix (`main.cpp.191r.expand`,
// `driver.Cxx.205r.expand` ...). The first matcher accepted `\.c\.` only and
// silently ignored every C++ project — in the MCP tool AND in the extension's
// report command. One shared predicate now serves both.
{
  const yes = [
    'main.c.191r.expand',
    'main.C.191r.expand',
    'main.cpp.191r.expand',
    'main.CPP.010r.expand',
    'util.cc.205r.expand',
    'util.CC.205r.expand',
    'driver.cxx.250r.expand',
    'driver.Cxx.250r.expand',
    'x.cp.003r.expand',
    'x.c++.003r.expand',
    path.join('obj', 'src', 'deep', 'main.cpp.191r.expand'),
  ];
  const no = [
    'main.c.191t.expand', // tree-level dump (t), not RTL
    'main.c.191r.prologue', // another RTL pass
    'main.c.expand', // no pass number
    'main.cpp.191r.expand.bak',
    'main.c.r.expand',
    'expand',
    'main.cpp',
  ];
  check('dump: every C/C++ source spelling is an expand dump', yes.every((n) => a.isExpandDump(n)), yes.filter((n) => !a.isExpandDump(n)).join(', '));
  check('dump: other dumps / backups / plain sources are not', no.every((n) => !a.isExpandDump(n)), no.filter((n) => a.isExpandDump(n)).join(', '));

  // both consumers go through the shared predicate — and no private
  // `.c`-only matcher is left behind
  const toolsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'tools.ts'), 'utf8');
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'vscode', 'analysisReport.ts'), 'utf8');
  const OLD_MATCHER = '\\.c\\.\\d+r\\.expand';
  check('dump: the MCP call-analysis tool uses the shared predicate', toolsSrc.includes('collectAnalysisFiles(buildDir, isExpandDump)'));
  check('dump: the extension report command uses the shared predicate', reportSrc.includes('collectFiles(buildDir, isExpandDump)'));
  check('dump: no private .c-only matcher is left behind', !toolsSrc.includes(OLD_MATCHER) && !reportSrc.includes(OLD_MATCHER));
}

console.log(failures ? `\n${failures} FAILURES` : '\nall analysis tests passed');
process.exit(failures ? 1 : 0);
