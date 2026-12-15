/*
 * Assembly syntax-highlight tests (0.3.8): MRVC ships its OWN RISC-V
 * TextMate grammar (syntaxes/qingke-risc-v.tmLanguage, authored in-repo —
 * instruction/register/CSR data assembled from the open RISC-V ISA manual
 * and the WCH QingKe V2/V3/V4/V5 manuals; no third-party code or license
 * is bundled). Guards the package.json contributions, the grammar's XML
 * plist well-formedness, the instruction/CSR coverage, the absence of any
 * third-party attribution, and the language configuration.
 *
 * 0.4.0 adds the C preprocessor line rules (directive word, defined, macro
 * names — the same scope family the C/C++ grammar uses) and completes the
 * GNU as directive set (both name lists = what the WCH toolchains accept,
 * plus the .cfi_* family rule).
 * Run: node tools/asmhighlight-test.js
 */
const fs = require('fs');
const path = require('path');

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || detail === undefined ? '' : '  ' + detail}`);
  if (!cond) failures++;
};

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/* the files the contribution MUST point at — these exact literals are
   asserted against package.json AND used directly in every fs call */
const TM = path.join(root, 'syntaxes', 'qingke-risc-v.tmLanguage');
const LANGCFG = path.join(root, 'syntaxes', 'qingke-risc-v-language-configuration.json');

// ---- package.json contributions: the language id is mrvc-qingke
// and it claims NO extensions — the .s/.S binding is opt-in per folder,
// written by applyAsmAssociations into each workspace's files.associations
// (v0.3.8 user-directed design: a global claim would hijack the extensions
// for every folder and race installed assembly extensions)
const LANG_ID = 'mrvc-qingke';
const languages = pkg.contributes.languages || [];
const grammars = pkg.contributes.grammars || [];
const lang = languages.find((l) => l.id === LANG_ID);
check('pkg: the mrvc-qingke language is contributed', !!lang, JSON.stringify(languages.map((l) => l.id)));
check(
  'pkg: the language claims NO extensions (opt-in via files.associations)',
  !!lang && lang.extensions === undefined,
  JSON.stringify(lang && lang.extensions)
);
check(
  'pkg: the display alias is exactly MRVC QingKe (no RISC-V suffix)',
  !!lang && Array.isArray(lang.aliases) && lang.aliases.length === 1 && lang.aliases[0] === 'MRVC QingKe',
  JSON.stringify(lang && lang.aliases)
);
check(
  'pkg: NO language claims extensions (every mode is opt-in via associations)',
  languages.every((l) => l.extensions === undefined),
  JSON.stringify(languages.filter((l) => l.extensions !== undefined).map((l) => l.id))
);
check(
  'pkg: the language configuration points at the grammar folder',
  !!lang && lang.configuration === './syntaxes/qingke-risc-v-language-configuration.json' && fs.existsSync(LANGCFG),
  JSON.stringify(lang && lang.configuration)
);
const grammar = grammars.find((g) => g.language === LANG_ID);
check('pkg: the grammar is bound to mrvc-qingke with scope source.mrvc-qingke', !!grammar && grammar.scopeName === 'source.mrvc-qingke', JSON.stringify(grammars.map((g) => [g.language, g.scopeName])));
check(
  'pkg: the grammar points at the own qingke-risc-v file',
  !!grammar && grammar.path === './syntaxes/qingke-risc-v.tmLanguage' && fs.existsSync(TM),
  JSON.stringify(grammar && grammar.path)
);

// ---- grammar plist: well-formed XML, WCH additions, base sanity
const src = fs.readFileSync(TM, 'utf8');

/* minimal plist XML parser (same shape as .scratch/tm-extract.js) */
function parsePlist(src) {
  let i = 0;
  const skipWs = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src.startsWith('<!--', i)) {
        const end = src.indexOf('-->', i);
        if (end < 0) throw new Error('unclosed comment');
        i = end + 3;
        continue;
      }
      return;
    }
  };
  const readText = (tag) => {
    const end = src.indexOf('</' + tag + '>', i);
    if (end < 0) throw new Error('unclosed ' + tag);
    const text = src.slice(i, end);
    i = end + tag.length + 3;
    return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  };
  function parseValue() {
    skipWs();
    if (src.startsWith('<array>', i)) {
      i += 7;
      const arr = [];
      skipWs();
      while (!src.startsWith('</array>', i)) {
        arr.push(parseValue());
        skipWs();
      }
      i += 8;
      return arr;
    }
    if (src.startsWith('<dict>', i)) {
      i += 6;
      const dict = {};
      skipWs();
      while (!src.startsWith('</dict>', i)) {
        skipWs();
        if (!src.startsWith('<key>', i)) throw new Error('expected <key> at ' + i + ': ' + src.slice(i, i + 40));
        i += 5;
        const key = readText('key');
        skipWs();
        dict[key.trim()] = parseValue();
        skipWs();
      }
      i += 7;
      return dict;
    }
    if (src.startsWith('<string>', i)) {
      i += 8;
      return readText('string');
    }
    if (src.startsWith('<true/>', i)) return (i += 7), true;
    if (src.startsWith('<false/>', i)) return (i += 8), false;
    if (src.startsWith('<integer>', i)) return (i += 9), parseInt(readText('integer'), 10);
    throw new Error('unknown plist node at ' + i + ': ' + src.slice(i, i + 40));
  }
  const start = src.indexOf('<plist');
  i = src.indexOf('>', start) + 1;
  return parseValue();
}

/* rules are probed SEMANTICALLY: a TextMate rule is a regex, so a literal
   substring grep on an alternation like (?:lbusp|lhusp|...) always reports
   0 hits — compile each rule instead and push real tokens through it */
let rules = [];
try {
  const plist = parsePlist(src);
  rules = Array.isArray(plist.patterns) ? plist.patterns : [];
  const isRule = (r) =>
    (typeof r.match === 'string' || (typeof r.begin === 'string' && typeof r.end === 'string')) &&
    (typeof r.name === 'string' || (r.captures && typeof r.captures === 'object'));
  check(
    'grammar: the tmLanguage parses as a well-formed plist with the full rule set',
    rules.length > 50 && rules.every(isRule),
    String(rules.length)
  );
} catch (e) {
  check('grammar: the tmLanguage parses as a well-formed plist with the full rule set', false, e.message);
}
// compile EXACTLY what the rule says: the case-insensitive flag only when
// the rule itself carries `(?i)` — hardcoding 'i' here would hide rules
// that forgot their flag (real TextMate/Oniguruma defaults to sensitive).
// The extended (?x) form is banned in the grammar so plain patterns stay
// testable verbatim in JavaScript.
const ruleSource = (r) => (typeof r.match === 'string' ? r.match : r.begin);
const ruleRegex = (r) => {
  let pattern = ruleSource(r);
  let flags = '';
  const flagMatch = pattern.match(/^\(\?([a-z]+)\)/);
  if (flagMatch) {
    pattern = pattern.slice(flagMatch[0].length);
    if (flagMatch[1].indexOf('i') >= 0) flags += 'i';
  }
  return new RegExp(pattern, flags);
};
// mirror the real tokenizer: the rule whose match starts EARLIEST in the
// token wins (ties go to rule order) — a plain any-position test would let
// e.g. the register rule claim `cbo.zero` via its inner `zero`
const scopeOf = (token) => {
  let best = null;
  for (const r of rules) {
    const m = token.match(ruleRegex(r));
    if (m && (best === null || m.index < best.index)) best = { index: m.index, rule: r };
  }
  if (!best) return '(none)';
  const hit = best.rule;
  if (typeof hit.name === 'string') return hit.name;
  // capture-shaped rule (label/preprocessor): the scope lives on capture 1 —
  // checked BY GROUP NUMBER so a misplaced group cannot pass silently
  const cap1 = hit.captures && hit.captures['1'];
  return cap1 && cap1.name ? cap1.name : '(unnamed)';
};
const probe = (family, token, want) => {
  const got = scopeOf(token);
  check(`grammar: ${family} — ${token}`, got === want, `${got} (want ${want})`);
};

// capture-N scope of the rule that claims a token — the directive rules put
// their scopes on capture 1 (the #) and capture 2+ (the directive word, the
// macro name), so the group is checked BY NUMBER; a group that exists in the
// rule but did not take part in this match must not pass silently
const scopeOfGroup = (token, group) => {
  let best = null;
  for (const r of rules) {
    const m = token.match(ruleRegex(r));
    if (m && (best === null || m.index < best.index)) best = { index: m.index, rule: r, m };
  }
  if (!best) return '(none)';
  const cap = best.rule.captures && best.rule.captures[String(group)];
  if (!cap || !cap.name) return '(unnamed)';
  return best.m[group] === undefined ? '(group did not participate)' : cap.name;
};
const probeGroup = (family, token, group, want) => {
  const got = scopeOfGroup(token, group);
  check(`grammar: ${family} — ${token} [group ${group}]`, got === want, `${got} (want ${want})`);
};
// scope of the FIRST match in `expr` under the nested patterns of a begin/end
// rule (same earliest-match rule order) — the conditional line carries its
// own sub-rules for the expression after the directive word
const innerScopeOf = (rule, expr) => {
  let best = null;
  for (const r of rule.patterns || []) {
    const m = expr.match(ruleRegex(r));
    if (m && (best === null || m.index < best.index)) best = { index: m.index, rule: r };
  }
  if (!best) return '(none)';
  return typeof best.rule.name === 'string' ? best.rule.name : '(unnamed)';
};

// H1: block comments MUST be a begin/end state rule — TextMate tokenizes
// line by line, a `match` rule can never span lines
const beginComment = rules.find((r) => r.begin === '/\\*' && r.end === '\\*/');
check(
  'grammar: block comments are a begin/end state rule (match cannot span lines)',
  !!beginComment && beginComment.name === 'comment.block.riscv',
  JSON.stringify(beginComment && beginComment.name)
);
// and the state machine holds the scope across the banner lines, releasing
// it after the closer
{
  const beginRe = new RegExp(beginComment.begin);
  const endRe = new RegExp(beginComment.end);
  let inside = false;
  const banner = ['/*', ' * Copyright (c) 2021 Qinheng, sets a0/a1 and jumps to main', ' */', 'add a0, a1'];
  const states = banner.map((line) => {
    if (!inside) {
      if (!beginRe.test(line)) return 'code';
      inside = !endRe.test(line.slice(line.indexOf('/*') + 2));
      return 'comment';
    }
    if (endRe.test(line)) inside = false;
    return 'comment';
  });
  check(
    'grammar: a multi-line /* */ banner holds the comment scope until the closer',
    JSON.stringify(states) === JSON.stringify(['comment', 'comment', 'comment', 'code']),
    JSON.stringify(states)
  );
}

// the grammar is MRVC's own: the header names the DATA sources only (the
// open ISA manual + the QingKe manuals) and carries no upstream attribution
check(
  'grammar: the header states MRVC authorship and names the data sources',
  src.includes('Authored in-repo for MRVC') && src.includes('QingKe V2/V3/V4/V5'),
  src.slice(0, 160)
);
check(
  'grammar: NO third-party attribution remains (project names, licenses, copyrights)',
  !/(sunshaoce|zhwu95|kubigenov|shao-ce|zhuanhao|riscv-support|third-party|copyright|mit license)/i.test(src),
  (src.match(/(sunshaoce|zhwu95|kubigenov|shao-ce|zhuanhao|riscv-support|third-party|copyright|mit license)/i) || ['clean'])[0]
);
// the scope name must be MRVC's own: TextMate grammars are indexed GLOBALLY
// by scopeName, so reusing a shared source.riscv would let a co-installed
// RISC-V grammar overwrite ours (losing the WCH block) or vice versa
check(
  'grammar: the scopeName is the unique source.mrvc-qingke (no shared source.riscv)',
  src.includes('<string>source.mrvc-qingke</string>') && !src.includes('source.riscv'),
  src.includes('<string>source.mrvc-qingke</string>') ? 'unique' : 'missing'
);
// VS Code ignores the plist's fileTypes (contributes.languages rules) — the
// key stays out so nobody mistakes the grammar for claiming .riscv/.asm
check(
  'grammar: no fileTypes key (no .riscv/.asm claim)',
  !src.includes('<key>fileTypes</key>'),
  '<key>fileTypes</key>'
);
// guard rail first: an unknown word must match NOTHING, so every probe
// below proves its family rule rather than a loose fallback
probe('sanity', 'zzznotaninstruction', '(none)');

// WCH XW compressed stack-pointer forms (+ plain byte/half in the C rule)
['c.lbusp', 'c.lhusp', 'c.sbsp', 'c.shsp'].forEach((t) => probe('WCH XW', t, 'support.function.riscv.wch'));
['c.lbu', 'c.lhu', 'c.sb', 'c.sh'].forEach((t) => probe('Zc byte/half', t, 'support.function.riscv.c'));
// WCH V3B custom instructions — mnemonics from the WCH SDK core headers
// (ASM_MCPY/ASM_MRSLU/ASM_MRSL/ASM_WEXTI inline asm; the QingKe V3 manual
// documents the family without mnemonics)
['mcpy', 'mrslu', 'mrsl', 'wexti'].forEach((t) => probe('WCH V3B', t, 'support.function.riscv.wch'));
// WCH vendor CSRs from the QingKe manuals (17 names — `mie` at WCH's
// non-standard 0xBC8 stays covered by the standard rule)
const wchCsrs = [
  'gintenr',
  'intsyscr',
  'inestcr',
  'corecfgr',
  'cstrcr',
  'cache_strtg_ctlr',
  'cpmpocr',
  'cache_pmp_ovr',
  'cmcr',
  'opcache_ctlr',
  'cinfor',
  'meminfo',
  'hw_popdm_addr',
  'memary_cfgr',
  'tcm_rrduty_cfgr',
  'dbgmcu_0',
  'mcount_inhibit',
];
wchCsrs.forEach((n) => probe('WCH CSR', n, 'variable.other.csr.wch'));

// ISA coverage: one representative token per family/scope
[
  ['add', 'support.function.riscv.i'],
  ['ld', 'support.function.riscv.i'],
  ['sd', 'support.function.riscv.i'],
  ['bltz', 'support.function.riscv.i'],
  ['mulhsu', 'support.function.riscv.m'],
  ['remu', 'support.function.riscv.m'],
  ['amoadd.w', 'support.function.riscv.a'],
  ['lr.w.aq', 'support.function.riscv.a'],
  ['sc.d', 'support.function.riscv.a'],
  ['flw', 'support.function.riscv.f'],
  ['fcvt.s.w', 'support.function.riscv.f'],
  ['fld', 'support.function.riscv.d'],
  ['fcvt.s.d', 'support.function.riscv.d'],
  ['c.addi', 'support.function.riscv.c'],
  ['c.ldsp', 'support.function.riscv.c'],
  ['c.addi16sp', 'support.function.riscv.c'],
  ['csrw', 'support.function.riscv.zicsr'],
  ['csrrci', 'support.function.riscv.zicsr'],
  ['fence.i', 'support.function.riscv.zifencei'],
  ['rdcycleh', 'support.function.riscv.zicntr'],
  ['mret', 'support.function.riscv.privileged'],
  ['sfence.vma', 'support.function.riscv.privileged'],
  ['sh1add.uw', 'support.function.riscv.zba'],
  ['orc.b', 'support.function.riscv.zbb'],
  ['rev8', 'support.function.riscv.zbb'],
  ['clmulr', 'support.function.riscv.zbc'],
  ['bseti', 'support.function.riscv.zbs'],
  ['xperm8', 'support.function.riscv.zbkx'],
  ['cbo.zero', 'support.function.riscv.zicbo'],
  ['prefetch.r', 'support.function.riscv.zicbo'],
  ['czero.nez', 'support.function.riscv.zicond'],
  ['wrs.sto', 'support.function.riscv.zawrs'],
  ['fli.d', 'support.function.riscv.zfa'],
  ['fcvt.h.s', 'support.function.riscv.zfh'],
  ['aes32esmi', 'support.function.riscv.zk'],
  ['sm4ks', 'support.function.riscv.zk'],
  ['sha512sig0', 'support.function.riscv.zk'],
  ['vsetivli', 'support.function.riscv.v'],
  ['vluxei8.v', 'support.function.riscv.v'],
  ['vsse32.v', 'support.function.riscv.v'],
  ['vadd.vx', 'support.function.riscv.v'],
  ['vwadd.wv', 'support.function.riscv.v'],
  ['vnclip.wi', 'support.function.riscv.v'],
  ['vmseq.vi', 'support.function.riscv.v'],
  ['vmand.mm', 'support.function.riscv.v'],
  ['vmsbf.m', 'support.function.riscv.v'],
  ['vredmax.vs', 'support.function.riscv.v'],
  ['vfredusum.vs', 'support.function.riscv.v'],
  ['vfdiv.vf', 'support.function.riscv.v'],
  ['vfncvt.rtz.xu.f.w', 'support.function.riscv.v'],
  ['la', 'support.function.riscv.pseudo'],
  ['tail', 'support.function.riscv.pseudo'],
  ['.word', 'storage.type.riscv'],
  ['.option', 'storage.modifier.riscv'],
  ['%pcrel_hi(', 'support.function.relocation.riscv'],
  ['main:', 'entity.name.label.riscv'],
  ['pmpcfg3', 'variable.other.csr.riscv'],
  ['mcause', 'variable.other.csr.riscv'],
  ['stimecmp', 'variable.other.csr.riscv'],
  ['a3', 'variable.other.register.riscv'],
  ['ft9', 'variable.other.register.riscv'],
  ['v17', 'variable.other.register.riscv'],
  // H3: plain compressed loads/stores (the `sp?` regression) + phantom negatives
  ['c.lw', 'support.function.riscv.c'],
  ['c.sw', 'support.function.riscv.c'],
  ['c.ld', 'support.function.riscv.c'],
  ['c.sd', 'support.function.riscv.c'],
  ['c.flw', 'support.function.riscv.c'],
  ['c.fsw', 'support.function.riscv.c'],
  ['c.fld', 'support.function.riscv.c'],
  ['c.fsd', 'support.function.riscv.c'],
  ['c.lws', '(none)'],
  ['c.sws', '(none)'],
  // H4: csrr (read-only CSR pseudo) + uppercase mnemonics — every rule must
  // carry its own (?i); the test compiles case-sensitively otherwise
  ['csrr', 'support.function.riscv.zicsr'],
  ['CSRW', 'support.function.riscv.zicsr'],
  ['C.LBUSP', 'support.function.riscv.wch'],
  ['MCPY', 'support.function.riscv.wch'],
  ['MUL', 'support.function.riscv.m'],
  ['LR.W', 'support.function.riscv.a'],
  ['VADD.VX', 'support.function.riscv.v'],
  ['FENCE.I', 'support.function.riscv.zifencei'],
  // M1: RV64 *w words, fence.tso, float pseudos and RV64 float conversions
  ['addw', 'support.function.riscv.i'],
  ['sraiw', 'support.function.riscv.i'],
  ['mulw', 'support.function.riscv.m'],
  ['remuw', 'support.function.riscv.m'],
  ['fence.tso', 'support.function.riscv.zifencei'],
  ['fabs.s', 'support.function.riscv.f'],
  ['fmv.s', 'support.function.riscv.f'],
  ['frcsr', 'support.function.riscv.f'],
  ['fcvt.l.d', 'support.function.riscv.d'],
  ['fneg.d', 'support.function.riscv.d'],
  ['fmv.h', 'support.function.riscv.zfh'],
  ['negw', 'support.function.riscv.pseudo'],
  ['sgtz', 'support.function.riscv.pseudo'],
  // M2: the directive lookbehind keeps symbol-suffix dots uncolored; the
  // label scope lives on capture 1 (not the colon); the preprocessor rules
  // put the # punctuation on capture 1 — the directive word is capture 2
  // (see the preprocessor section right below)
  ['foo.size', '(none)'],
  ['1:', 'entity.name.label.riscv'],
  ['#include', 'punctuation.definition.directive.riscv'],
].forEach(([t, want]) => probe('ISA', t, want));

// ---- assembler directives (0.4.0 coverage audit): both name lists are the
// union of the directives the GNU as of the WCH toolchains accepts (every
// candidate was assembled by the installed GCC8/GCC12/GCC15 assemblers;
// "unknown pseudo-op" = not a directive), plus two names kept on purpose:
// `inst` (another assembler's spelling of .insn) and `rodata` (GNU as
// spells it `.section .rodata`). Every name must match its class, so a name
// lost in a later edit fails here by name. `.ABORT` is the uppercase-only
// twin of `.abort` and is covered by the case-insensitivity checks below
const DIRECTIVES = {
  'storage.type.riscv': [
    'byte', '2byte', '4byte', '8byte', 'half', 'hword', 'short', 'word', 'long', 'int', 'quad', 'dword', 'octa',
    'float', 'double', 'single', 'float16',
    'ascii', 'asciz', 'string8', 'string16', 'string32', 'string64', 'string',
    'zero', 'space', 'skip', 'fill', 'sleb128', 'uleb128', 'dtprelword', 'dtpreldword', 'incbin', 'inst',
    'dc', 'dc.a', 'dc.b', 'dc.d', 'dc.l', 'dc.s', 'dc.w', 'dc.x',
    'dcb', 'dcb.b', 'dcb.d', 'dcb.l', 'dcb.s', 'dcb.w', 'dcb.x',
    'ds', 'ds.b', 'ds.d', 'ds.l', 'ds.p', 'ds.s', 'ds.w', 'ds.x'
  ],
  'storage.modifier.riscv': [
    'text', 'data', 'rodata', 'bss', 'sect', 'section', 'subsection', 'pushsection', 'popsection', 'previous',
    'globl', 'global', 'local', 'extern', 'weak', 'common', 'comm', 'lcomm',
    'hidden', 'internal', 'protected', 'weakref', 'variant_cc', 'type', 'size', 'set', 'equ', 'equiv', 'eqv',
    'gnu_attribute', 'symver', 'tls_common', 'vtable_entry', 'vtable_inherit',
    'align', 'p2align', 'p2alignl', 'p2alignw', 'balign', 'balignl', 'balignw',
    'org', 'offset', 'struct',
    'macro', 'endm', 'exitm', 'rept', 'endr', 'irp', 'irpc', 'purgem', 'altmacro', 'noaltmacro',
    'if', 'ifdef', 'ifndef', 'ifb', 'ifnb', 'ifc', 'ifnc', 'ifeq', 'ifne', 'ifge', 'ifgt', 'ifle', 'iflt', 'ifnotdef',
    'elseif', 'else', 'endif',
    'abort', 'err', 'errif', 'error', 'warning', 'fail',
    'func', 'endfunc', 'include',
    'option', 'attribute', 'insn', 'reloc', 'linkonce', 'attach_to_group', 'nops',
    'ident', 'file', 'line', 'linefile', 'appfile', 'appline', 'loc', 'loc_mark_labels',
    'stabd', 'stabn', 'stabs', 'eject', 'lflags', 'psize', 'spc', 'ttl', 'sbttl', 'title', 'list', 'nolist', 'print', 'mri', 'version', 'end',
    // the .cfi_* family (matched by the family rule, not by a name list)
    'cfi_startproc', 'cfi_endproc', 'cfi_def_cfa', 'cfi_def_cfa_offset', 'cfi_def_cfa_register',
    'cfi_offset', 'cfi_rel_offset', 'cfi_register', 'cfi_restore', 'cfi_same_value', 'cfi_undefined',
    'cfi_remember_state', 'cfi_restore_state', 'cfi_return_column', 'cfi_signal_frame', 'cfi_personality',
    'cfi_lsda', 'cfi_window_save', 'cfi_sections', 'cfi_fde_data', 'cfi_val_encoded_addr',
    'cfi_adjust_cfa_offset', 'cfi_escape', 'cfi_val_offset', 'cfi_negate_ra_state', 'cfi_label'
  ]
};
for (const [scope, names] of Object.entries(DIRECTIVES)) {
  names.forEach((n) => probe('directive', '.' + n, scope));
}
[
  // whole directives in use, case-insensitively; the family rule takes any .cfi_<word>
  ['.cfi_startproc', 'storage.modifier.riscv'],
  ['.CFI_STARTPROC', 'storage.modifier.riscv'],
  ['.cfi_def_cfa_offset 16', 'storage.modifier.riscv'],
  ['.cfi_offset 8, -16', 'storage.modifier.riscv'],
  ['.dc.a', 'storage.type.riscv'],
  ['.DC.W', 'storage.type.riscv'],
  ['.STRING8', 'storage.type.riscv'],
  ['.INT 5', 'storage.type.riscv'],
  ['.ABORT', 'storage.modifier.riscv'],
  ['.COMMON foo, 4, 4', 'storage.modifier.riscv'],
  ['.IRPC', 'storage.modifier.riscv'],
  // whole words only: local labels (.L…), symbol suffixes, longer words
  ['.Loffset', '(none)'],
  ['.Lsingle', '(none)'],
  ['foo.offset', '(none)'],
  ['.cfi', '(none)'],
  ['.cfi_', '(none)'],
  ['.ints', '(none)'],
  ['.fillx', '(none)'],
  ['.dcx', '(none)'],
  ['.string8x', '(none)'],
  ['.irpx', '(none)'],
  ['.sectx', '(none)'],
  ['.instxyz', '(none)'],
  // names no installed WCH assembler accepts
  ['.ln', '(none)'],
  ['.val', '(none)'],
  ['.tag', '(none)'],
  ['.dtpoff', '(none)'],
  ['.code', '(none)'],
  ['.thumb', '(none)']
].forEach(([t, want]) => probe('directive', t, want));

// ---- C preprocessor lines (0.4.0, user report): the directive word and
// the macro names carry the SAME scope family the C/C++ grammar uses, so
// themes colour them the way they colour C — the old rule put one
// `meta.preprocessor` scope on the prefix, which no mainstream theme colours
const condLine = rules.find(
  (r) => r.begin === '^[ \\t]*(#)[ \\t]*(ifdef|ifndef|elifdef|elifndef|elif|if)\\b'
);
check(
  'preprocessor: the conditional line is a begin/end context with its own 7 sub-rules',
  !!condLine && typeof condLine.end === 'string' && Array.isArray(condLine.patterns) && condLine.patterns.length === 7,
  JSON.stringify(condLine && { end: condLine.end, n: condLine.patterns && condLine.patterns.length })
);
const COND = 'keyword.control.directive.conditional.riscv';
const HASH = 'punctuation.definition.directive.riscv';
const MACRO = 'entity.name.function.preprocessor.riscv';
[
  ['#if ENABLE_INTERRUPT_NEST', 1, HASH],
  ['#if ENABLE_INTERRUPT_NEST', 2, COND],
  ['#ifdef __APPLE__', 2, COND],
  ['#ifndef __START', 2, COND],
  ['#elif defined (__STARTUP_CLEAR_BSS)', 2, COND],
  ['#elifdef FOO', 2, COND],
  ['#elifndef FOO', 2, COND],
  ['#if', 2, COND],
  ['#elif A', 2, COND],
  ['\t#ifdef __APPLE__', 1, HASH],
  ['\t#ifdef __APPLE__', 2, COND],
  ['  # ifndef __START', 2, COND],
  ['#else', 1, HASH],
  ['#else', 2, COND],
  ['#endif', 2, COND],
  ['\t# endif /* note */', 2, COND],
  ['#define SYMBOL(Symbol) Symbol', 1, HASH],
  ['#define SYMBOL(Symbol) Symbol', 2, 'keyword.control.directive.define.riscv'],
  ['#define SYMBOL(Symbol) Symbol', 3, '(group did not participate)'],
  ['#define SYMBOL(Symbol) Symbol', 4, MACRO],
  ['# define X 1', 2, 'keyword.control.directive.define.riscv'],
  ['# define X 1', 4, MACRO],
  ['#define', 4, '(group did not participate)'],
  ['#undef FOO', 2, '(group did not participate)'],
  ['#undef FOO', 3, 'keyword.control.directive.undef.riscv'],
  ['#undef FOO', 4, MACRO],
  ['#include', 2, 'keyword.control.import.include.riscv'],
  ['#include_next "a.inc"', 2, 'keyword.control.import.include.riscv'],
  ['# include "x.h"', 2, 'keyword.control.import.include.riscv'],
  ['#pragma once', 2, 'keyword.control.directive.riscv'],
  ['#line 1', 2, 'keyword.control.directive.riscv'],
  ['#error x', 2, 'keyword.control.directive.riscv'],
  ['#warning y', 2, 'keyword.control.directive.riscv'],
].forEach(([t, g, want]) => probeGroup('preprocessor directive', t, g, want));
// the #include path keeps the ordinary string scope
probe('preprocessor', '"trampolines/gnu.inc"', 'string.quoted.double.riscv');
if (condLine) {
  [
    ['ENABLE_INTERRUPT_NEST', MACRO],
    ['__STARTUP_CLEAR_BSS', MACRO],
    ['A', MACRO],
    ['defined (__STARTUP_CLEAR_BSS)', 'keyword.control.definition.riscv'],
    ['defined(__riscv_xlen)', 'keyword.control.definition.riscv'],
    ['0x400', 'constant.numeric.riscv'],
    ['8', 'constant.numeric.riscv'],
    ['/* note */', 'comment.block.riscv'],
    ['// note', 'comment.line.double-slash.riscv'],
    ['"x.h"', 'string.quoted.double.riscv'],
    ["'A'", 'constant.character.riscv'],
    ['&&', '(none)'],
    ['==', '(none)'],
    ['!', '(none)'],
    ['<<', '(none)'],
  ].forEach(([e, want]) =>
    check(
      `grammar: conditional expression — ${e}`,
      innerScopeOf(condLine, e) === want,
      `${innerScopeOf(condLine, e)} (want ${want})`
    )
  );
  const endRe = new RegExp(condLine.end);
  check('preprocessor: the conditional context closes at the end of the line', endRe.test('#if A\n') === true, String(endRe.test('#if A\n')));
  check(
    'preprocessor: a line ending with a backslash keeps the context open (continued expression)',
    endRe.test('#if A \\\n') === false,
    String(endRe.test('#if A \\\n'))
  );
  // P3-9: `//` inside `#if` must be a begin/end rule using the same `(?<!\\)(?=\n)`
  // terminator so `#if A // note \` keeps the continued line inside comment scope
  // rather than leaking macro scope onto the next line
  const slashSub = condLine.patterns.find((p) => p.name === 'comment.line.double-slash.riscv');
  check(
    'preprocessor P3-9: // inside #if is a backslash-continued begin/end comment rule',
    !!slashSub && slashSub.begin === '//' && slashSub.end === '(?<!\\\\)(?=\\n)',
    JSON.stringify(slashSub)
  );
  if (slashSub && slashSub.end) {
    const slashEndRe = new RegExp(slashSub.end);
    check('preprocessor P3-9: // ending with \\ stays open across the line break (comment continues)', slashEndRe.test('// note \\\n') === false);
    check('preprocessor P3-9: // closes on the following non-continued line', slashEndRe.test('add a0, a1\n') === true);
  }
}
// top-level `//` line comment also honours C backslash line-continuation
{
  const topSlash = rules.find((r) => r.name === 'comment.line.double-slash.riscv');
  check(
    'comment P3-3: top-level // is a backslash-continued begin/end comment rule',
    !!topSlash && topSlash.begin === '//' && topSlash.end === '(?<!\\\\)(?=\\n)',
    JSON.stringify(topSlash)
  );
  if (topSlash && topSlash.end) {
    const topEndRe = new RegExp(topSlash.end);
    check('comment P3-3: top-level // ending with \\ stays open across the line break', topEndRe.test('// note \\\n') === false);
    check('comment P3-3: top-level // closes on a non-continued line', topEndRe.test('addi a0, a0, 1\n') === true);
  }
  probe('comment', '// top-level note', 'comment.line.double-slash.riscv');
}

// ---- nit-2 (2026-12-10): multi-line TextMate begin/end state-machine test
// proving backslash-continued `//` comments keep comment scope onto line 2
// (both inside `#if` and at top level) and close cleanly on line 3 ----
{
  const tokenizeLines = (lines) => {
    // minimal TextMate stack machine honouring rule order + begin/end nesting
    const stack = [{ name: 'source.mrvc-qingke', patterns: rules, endRe: null }];
    const perLineScopes = [];
    for (const rawLine of lines) {
      const line = rawLine + '\n';
      let pos = 0;
      const lineScopes = [];
      while (pos < line.length) {
        const top = stack[stack.length - 1];
        const sub = top.patterns || [];
        let bestEnd = null;
        if (top.endRe) {
          top.endRe.lastIndex = pos;
          const em = top.endRe.exec(line);
          if (em) bestEnd = em;
        }
        let bestRule = null;
        for (const r of sub) {
          const re = new RegExp(ruleRegex(r).source, ruleRegex(r).flags + 'g');
          re.lastIndex = pos;
          const m = re.exec(line);
          if (m && (bestRule === null || m.index < bestRule.m.index)) bestRule = { rule: r, m };
        }
        // TextMate: if end matches at or before the next child rule, close first
        if (bestEnd && (!bestRule || bestEnd.index <= bestRule.m.index)) {
          if (bestEnd.index > pos) lineScopes.push({ text: line.slice(pos, bestEnd.index), scope: top.name });
          pos = bestEnd.index + bestEnd[0].length;
          stack.pop();
          // prevent zero-width spin at '\n'
          if (bestEnd[0].length === 0 && stack.length === 1 && pos === line.length - 1) pos = line.length;
          continue;
        }
        if (bestRule) {
          if (bestRule.m.index > pos) lineScopes.push({ text: line.slice(pos, bestRule.m.index), scope: top.name });
          const r = bestRule.rule;
          if (typeof r.begin === 'string' && typeof r.end === 'string') {
            pos = bestRule.m.index + bestRule.m[0].length;
            const flags = r.end.startsWith('(?i)') ? 'ig' : 'g';
            const endSrc = r.end.replace(/^\(\?[a-z]+\)/, '');
            stack.push({ name: r.name || top.name, patterns: r.patterns || [], endRe: new RegExp(endSrc, flags) });
            lineScopes.push({ text: bestRule.m[0], scope: r.name || top.name });
          } else {
            const sc = typeof r.name === 'string' ? r.name : (r.captures && r.captures['1'] && r.captures['1'].name) || top.name;
            lineScopes.push({ text: bestRule.m[0], scope: sc });
            pos = bestRule.m.index + Math.max(1, bestRule.m[0].length);
          }
          continue;
        }
        lineScopes.push({ text: line.slice(pos).replace(/\n$/, ''), scope: top.name });
        pos = line.length;
      }
      perLineScopes.push(lineScopes.filter((s) => s.text.trim().length > 0));
    }
    return perLineScopes;
  };

  // 1. `#if A // note \` -> line 2 stays purely in // comment scope (no macro leak), line 3 returns to top-level
  const seqIf = tokenizeLines(['#if A // note \\', 'FOO', 'addi a0, a0, 1']);
  check(
    'multiline nit-2: #if //\\ keeps line 2 in comment scope (no macro scope leak)',
    seqIf[1].length > 0 && seqIf[1].every((s) => s.scope === 'comment.line.double-slash.riscv'),
    JSON.stringify(seqIf[1])
  );
  check(
    'multiline nit-2: #if //\\ closes on line 2 so line 3 tokenizes instruction normally',
    seqIf[2].some((s) => s.text === 'addi' && s.scope === 'support.function.riscv.i'),
    JSON.stringify(seqIf[2])
  );

  // 2. top-level `// note \` -> line 2 stays purely in // comment scope, line 3 returns to instruction
  const seqTop = tokenizeLines(['// note \\', 'addi a0, a0, 1', 'addi a1, a1, 2']);
  check(
    'multiline nit-2: top-level //\\ keeps line 2 in comment scope',
    seqTop[1].length > 0 && seqTop[1].every((s) => s.scope === 'comment.line.double-slash.riscv'),
    JSON.stringify(seqTop[1])
  );
  check(
    'multiline nit-2: top-level //\\ closes on line 2 so line 3 tokenizes instruction normally',
    seqTop[2].some((s) => s.text === 'addi' && s.scope === 'support.function.riscv.i'),
    JSON.stringify(seqTop[2])
  );
}
// `# comment` lines stay comments: only whole, lower-case directive words match
[
  ['# Copyright 2023 - a GAS comment', 'comment.line.number-sign.riscv'],
  ['#ifx this is a comment too', 'comment.line.number-sign.riscv'],
  ['#ifdefx', 'comment.line.number-sign.riscv'],
  ['#IF FOO', 'comment.line.number-sign.riscv'],
  ['#Else', 'comment.line.number-sign.riscv'],
  ['# comment', 'comment.line.number-sign.riscv'],
].forEach(([t, want]) => probe('preprocessor look-alike stays a comment', t, want));

// ---- no third-party license notice: the grammar is MRVC's own
check(
  'license: no third-party grammar license file ships (own-authored grammar)',
  !fs.existsSync(path.join(root, 'syntaxes', 'riscv-THIRD-PARTY-LICENSE.txt')),
  'the vendored-copy license file must stay deleted'
);

// ---- language configuration (MRVC's own)
const langCfg = JSON.parse(fs.readFileSync(LANGCFG, 'utf8'));
check(
  'langcfg: line comment #, block comment /* */, and the bracket pairs',
  langCfg.comments &&
    langCfg.comments.lineComment === '#' &&
    Array.isArray(langCfg.comments.blockComment) &&
    langCfg.comments.blockComment[0] === '/*' &&
    langCfg.comments.blockComment[1] === '*/' &&
    Array.isArray(langCfg.brackets) &&
    langCfg.brackets.length === 3,
  JSON.stringify(langCfg).slice(0, 160)
);

// ---- applyAsmAssociations: the opt-in .s/.S → mrvc-qingke writer
// (stub vscode the way intellisense-test does — needs the compiled out/)
const Module = require('module');
const WS = path.join(root, '.scratch', 'asm-assoc-ws');
const WS2 = path.join(root, '.scratch', 'asm-assoc-ws2');
fs.rmSync(WS, { recursive: true, force: true });
fs.rmSync(WS2, { recursive: true, force: true });
const settingsFile = path.join(WS, '.vscode', 'settings.json');
const settingsFile2 = path.join(WS2, '.vscode', 'settings.json');
const readFileText = (f) => {
  try {
    return fs.readFileSync(f, 'utf-8');
  } catch {
    return null;
  }
};
const readSettings = () => readFileText(settingsFile);
// merged getConfiguration values per folder (undefined = the schema default
// {}, while null/[] are served VERBATIM like the real API does)
let workspaceFolders = [];
const mergedByWs = new Map();
const vscodeStub = {
  workspace: {
    get workspaceFolders() {
      return workspaceFolders;
    },
    getConfiguration: (section, uri) => ({
      get: (k, d) => {
        if (section !== 'files' || k !== 'associations') return d;
        const v = mergedByWs.get(uri.fsPath);
        return v === undefined ? d : v;
      },
    }),
  },
  window: {},
  Uri: { file: (f) => ({ fsPath: f }) },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode-stub-asm';
  return origResolve.call(this, request, ...args);
};
require.cache['vscode-stub-asm'] = { id: 'vscode-stub-asm', filename: 'vscode-stub-asm', loaded: true, exports: vscodeStub };
try {
  const { applyAsmAssociations, LST_LANGUAGE_ID, MAP_LANGUAGE_ID } = require('../out/vscode/asmAssociations.js');
  const { writeWorkspaceCacheSettings } = require('../out/vscode/intellisense.js');
  const { stripJsonc } = require('../out/core/jsonc.js');
  const folder = (p, name, scheme) => ({ uri: { fsPath: p, scheme: scheme ?? 'file' }, name, index: 0 });
  const parseSettings = (text) => JSON.parse(stripJsonc(text));

  // 1. fresh folder inside a loaded MRS project: the assembler pair, *.lst
  //    and *.map are all written (no per-project output-dir glob — an
  //    EVT-style tree exploded that into dozens of lines, user feedback)
  workspaceFolders = [folder(WS, 'ws')];
  mergedByWs.clear();
  const r1 = applyAsmAssociations([WS]);
  const s1 = readSettings();
  const parsed1 = s1 !== null ? JSON.parse(s1) : null;
  check(
    'assoc: a fresh folder gets *.s/*.S → mrvc-qingke, *.lst and *.map defaults',
    r1.written.length === 1 &&
      parsed1 !== null &&
      parsed1['files.associations']?.['*.s'] === LANG_ID &&
      parsed1['files.associations']?.['*.S'] === LANG_ID &&
      parsed1['files.associations']?.['*.lst'] === LST_LANGUAGE_ID &&
      parsed1['files.associations']?.['*.map'] === MAP_LANGUAGE_ID,
    JSON.stringify(r1) + ' | ' + (s1 || 'null').slice(0, 200)
  );

  // 1b. migration: the per-output-dir globs the previous build generated are
  //     pruned where they still carry MRVC's own map language — the plain
  //     *.map replaces them (plain-JSON settings files)
  mergedByWs.clear();
  const legacyDirs = { 'adc/adc_x/obj/*.map': MAP_LANGUAGE_ID, 'ble/ble_uart/obj/*.map': MAP_LANGUAGE_ID };
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { ...legacyDirs } }));
  mergedByWs.set(WS, { ...legacyDirs });
  const r1b = applyAsmAssociations([WS]);
  const assoc1b = JSON.parse(readSettings())['files.associations'];
  check(
    'assoc: per-output-dir *.map globs from the old build are pruned, plain *.map replaces them',
    r1b.written.length === 1 && assoc1b['*.map'] === MAP_LANGUAGE_ID && assoc1b['adc/adc_x/obj/*.map'] === undefined && assoc1b['ble/ble_uart/obj/*.map'] === undefined,
    JSON.stringify(assoc1b)
  );

  // 1c. a per-dir glob the USER repointed survives the migration untouched
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { 'ble/obj/*.map': 'json' } }));
  mergedByWs.set(WS, { 'ble/obj/*.map': 'json' });
  const r1c = applyAsmAssociations([WS]);
  const assoc1c = JSON.parse(readSettings())['files.associations'];
  check(
    'assoc: a user-repointed per-dir *.map entry is never pruned',
    r1c.written.length === 1 && assoc1c['ble/obj/*.map'] === 'json' && assoc1c['*.map'] === MAP_LANGUAGE_ID,
    JSON.stringify(assoc1c)
  );

  // 1d. a JSONC settings file cannot take removals: its old per-dir keys
  //     stay (still pointing at mrvc-ld-map), its comments survive, and the
  //     new families are still merged in
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, ['{', '  // my notes', '  "files.associations": {', '    "adc/obj/*.map": "mrvc-ld-map"', '  }', '}', ''].join('\n'));
  mergedByWs.set(WS, { 'adc/obj/*.map': 'mrvc-ld-map' });
  const r1d = applyAsmAssociations([WS]);
  const s1d = readSettings();
  const parsed1d = parseSettings(s1d);
  check(
    'assoc: a JSONC file keeps comments AND its old per-dir keys (removal skipped)',
    r1d.written.length === 1 &&
      s1d.includes('// my notes') &&
      parsed1d['files.associations']['adc/obj/*.map'] === 'mrvc-ld-map' &&
      parsed1d['files.associations']['*.map'] === MAP_LANGUAGE_ID &&
      parsed1d['files.associations']['*.lst'] === LST_LANGUAGE_ID,
    s1d.slice(0, 240)
  );

  // 2. idempotent: every family now carries its entries (a real VSCode
  //    merged view includes the workspace file) — skip
  mergedByWs.set(WS, { '*.s': LANG_ID, '*.S': LANG_ID, '*.lst': LST_LANGUAGE_ID, '*.map': MAP_LANGUAGE_ID });
  const r2 = applyAsmAssociations([WS]);
  check('assoc: the second run skips (own entries already present)', r2.skipped.length === 1 && r2.written.length === 0, JSON.stringify(r2));

  // 3. a user association for *.S blocks the whole assembler pair, but the
  //    INDEPENDENT .lst family still gets its default
  mergedByWs.set(WS, { '*.S': 'another-asm-mode' });
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { '*.S': 'another-asm-mode' } }));
  const r3 = applyAsmAssociations([WS]);
  const parsed3 = JSON.parse(readSettings());
  check(
    'assoc: a user *.S value skips the assembler pair, *.lst still written',
    r3.written.length === 1 && parsed3['files.associations']['*.S'] === 'another-asm-mode' && parsed3['files.associations']['*.s'] === undefined && parsed3['files.associations']['*.lst'] === LST_LANGUAGE_ID,
    JSON.stringify(parsed3).slice(0, 200)
  );

  // 3b. same for *.s (the pair is all-or-nothing — MRVC never creates a
  //     mixed pair)
  mergedByWs.set(WS, { '*.s': 'arm' });
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { '*.s': 'arm' } }));
  const r3b = applyAsmAssociations([WS]);
  const parsed3b = JSON.parse(readSettings());
  check(
    'assoc: a user value on ONE glob skips the pair (all-or-nothing)',
    r3b.written.length === 1 && parsed3b['files.associations']['*.s'] === 'arm' && parsed3b['files.associations']['*.S'] === undefined,
    JSON.stringify(parsed3b).slice(0, 200)
  );

  // 3c. a user *.map value keeps their choice; the other families still get
  //     their defaults
  mergedByWs.set(WS, { '*.map': 'json' });
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { '*.map': 'json' } }));
  const r3c = applyAsmAssociations([WS]);
  const parsed3c = JSON.parse(readSettings());
  check(
    'assoc: a user *.map value keeps their choice; s/S and lst still written',
    r3c.written.length === 1 && parsed3c['files.associations']['*.map'] === 'json' && parsed3c['files.associations']['*.s'] === LANG_ID && parsed3c['files.associations']['*.lst'] === LST_LANGUAGE_ID,
    JSON.stringify(parsed3c).slice(0, 240)
  );

  // 4. sibling associations and settings survive the merge
  mergedByWs.set(WS, {});
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { '*.foo': 'bar' }, 'editor.tabSize': 2 }));
  const r4 = applyAsmAssociations([WS]);
  const parsed4 = JSON.parse(readSettings());
  check(
    'assoc: sibling associations and settings survive the merge',
    r4.written.length === 1 && parsed4['files.associations']['*.foo'] === 'bar' && parsed4['files.associations']['*.s'] === LANG_ID && parsed4['editor.tabSize'] === 2,
    JSON.stringify(parsed4).slice(0, 200)
  );

  // 4b. JSONC comments inside and around files.associations survive (review H3)
  mergedByWs.set(WS, {});
  const jsonc = [
    '{',
    '  // MRVC cache notes',
    '  "files.associations": {',
    '    "*.h": "c" // C headers',
    '  },',
    '  "editor.tabSize": 2',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(settingsFile, jsonc);
  const r4b = applyAsmAssociations([WS]);
  const s4b = readSettings();
  const parsed4b = parseSettings(s4b);
  check(
    'assoc: JSONC comments inside files.associations survive the write',
    r4b.written.length === 1 &&
      s4b.includes('// MRVC cache notes') &&
      s4b.includes('// C headers') &&
      parsed4b['files.associations']['*.h'] === 'c' &&
      parsed4b['files.associations']['*.s'] === LANG_ID &&
      parsed4b['files.associations']['*.S'] === LANG_ID &&
      parsed4b['editor.tabSize'] === 2,
    s4b.slice(0, 240)
  );

  // 4c. an inline associations object is extended to still-valid JSONC
  mergedByWs.set(WS, {});
  fs.writeFileSync(settingsFile, '{\n  "files.associations": {"*.h": "c"},\n  "editor.tabSize": 2\n}\n');
  const r4c = applyAsmAssociations([WS]);
  const s4c = readSettings();
  let parsed4c = null;
  try {
    parsed4c = parseSettings(s4c);
  } catch {
    parsed4c = null;
  }
  check(
    'assoc: an inline associations object is extended to valid JSONC',
    r4c.written.length === 1 && parsed4c !== null && parsed4c['files.associations']['*.h'] === 'c' && parsed4c['files.associations']['*.s'] === LANG_ID && parsed4c['editor.tabSize'] === 2,
    s4c.slice(0, 200)
  );

  // 5. an unparsable settings.json is left untouched and reported
  fs.writeFileSync(settingsFile, '{{{ broken');
  const r5 = applyAsmAssociations([WS]);
  check('assoc: an unparsable settings.json is reported, not touched', r5.unreadable.length === 1 && readSettings() === '{{{ broken', JSON.stringify(r5));

  // 6. merged `files.associations: null` must not throw (review M1: the
  //    real API returns null verbatim — defaultValue only covers undefined)
  fs.rmSync(settingsFile, { force: true });
  mergedByWs.set(WS, null);
  const r6 = applyAsmAssociations([WS]);
  const parsed6 = JSON.parse(readSettings());
  check(
    'assoc: a null merged files.associations is coerced, the write proceeds',
    r6.written.length === 1 && r6.unreadable.length === 0 && parsed6['files.associations']['*.s'] === LANG_ID,
    JSON.stringify(r6)
  );

  // 7. a hand-edited ARRAY in files.associations is never overwritten
  mergedByWs.set(WS, {});
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': ['*.h'] }));
  const r7 = applyAsmAssociations([WS]);
  check(
    'assoc: an array in files.associations is reported, not overwritten',
    r7.unreadable.length === 1 && JSON.parse(readSettings())['files.associations'][0] === '*.h',
    JSON.stringify(r7)
  );

  // 7b. a disk `files.associations: null` carries nothing — replaced
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': null }, null, 2));
  const r7b = applyAsmAssociations([WS]);
  const parsed7b = JSON.parse(readSettings());
  check(
    'assoc: a disk null associations value is replaced by the object',
    r7b.written.length === 1 && parsed7b['files.associations']['*.S'] === LANG_ID,
    JSON.stringify(r7b)
  );

  // 8. a workspace folder WITHOUT an MRS project is left alone (review H2)
  mergedByWs.clear();
  workspaceFolders = [folder(WS2, 'docs')];
  const r8 = applyAsmAssociations([]);
  check(
    'assoc: a folder without an MRS project is not touched',
    r8.noProjects.length === 1 && r8.written.length === 0 && readFileText(settingsFile2) === null,
    JSON.stringify(r8)
  );

  // 8b. a non-file workspace folder (remote/virtual) is skipped (review M1)
  workspaceFolders = [folder(WS2, 'remote', 'vscode-remote')];
  const r8b = applyAsmAssociations([WS2]);
  check(
    'assoc: a non-file folder is skipped',
    r8b.noProjects.length === 1 && r8b.written.length === 0 && readFileText(settingsFile2) === null,
    JSON.stringify(r8b)
  );

  // 8c. multi-root: only the folder holding a project is written
  fs.rmSync(settingsFile, { force: true });
  mergedByWs.clear();
  workspaceFolders = [folder(WS, 'ws'), folder(WS2, 'docs')];
  const r8c = applyAsmAssociations([WS]);
  check(
    'assoc: multi-root — only the folder holding a project is written',
    r8c.written.length === 1 && r8c.noProjects.length === 1 && readFileText(settingsFile2) === null && JSON.parse(readSettings())['files.associations']['*.s'] === LANG_ID,
    JSON.stringify(r8c)
  );

  // 9. the legacy pre-release id counts as a plain user value — hands off
  //    (no migration code: the pre-release never shipped); the independent
  //    families still get their defaults
  mergedByWs.set(WS, { '*.s': 'mrvc-qingke-risc-v', '*.S': 'mrvc-qingke-risc-v' });
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': { '*.s': 'mrvc-qingke-risc-v', '*.S': 'mrvc-qingke-risc-v' } }, null, 2));
  const r9 = applyAsmAssociations([WS]);
  const assoc9 = JSON.parse(readSettings())['files.associations'];
  check(
    'assoc: a stale pre-release id pair is left untouched; lst/map defaults still written',
    r9.written.length === 1 && assoc9['*.s'] === 'mrvc-qingke-risc-v' && assoc9['*.S'] === 'mrvc-qingke-risc-v' && assoc9['*.lst'] === LST_LANGUAGE_ID && assoc9['*.map'] === MAP_LANGUAGE_ID,
    JSON.stringify(assoc9)
  );

  // 10. the exported object writer itself (review H3): array guard...
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': [] }));
  const g1 = writeWorkspaceCacheSettings(settingsFile, [{ key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object' }]);
  check(
    'writer: an array in place of the object is unreadable',
    g1 === 'unreadable' && Array.isArray(JSON.parse(readSettings())['files.associations']),
    g1
  );

  // 10b. ...structural equality (a fresh literal is never ===; an equivalent
  //      object must not force a JSONC rewrite)
  const equalFile = '{ // keep me\n  "files.associations": { "*.s": "mrvc-qingke", "*.S": "mrvc-qingke" }\n}\n';
  fs.writeFileSync(settingsFile, equalFile);
  const g2 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.s': LANG_ID, '*.S': LANG_ID }, kind: 'object' },
  ]);
  check('writer: an equivalent object value is "unchanged" (no rewrite)', g2 === 'unchanged' && readSettings() === equalFile, g2);

  // 10c. ...and a line-end comment behind the last entry stays on its line
  fs.writeFileSync(settingsFile, '{\n  "files.associations": {\n    "*.h": "c" // C headers\n  }\n}\n');
  const g3 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.h': 'c', '*.s': LANG_ID }, kind: 'object' },
  ]);
  const s10c = readSettings();
  check(
    'writer: a line-end comment behind the last entry stays on its line',
    g3 === 'written' && s10c.includes('"*.h": "c", // C headers') && parseSettings(s10c)['files.associations']['*.s'] === LANG_ID,
    s10c
  );

  // ---- nested `files.associations` form (0.4.0 defect): a hand-written
  // settings file may carry the setting as files:{associations:{...}}.
  // `toValuesTree` mirrors VS Code's real `addToValueTree` semantics (nit-13):
  // top-level keys apply in file order; a dotted key expands into nested
  // objects (skipping if an intermediate segment is already a non-object),
  // and a later plain key (like `"files": { ... }`) overwrites the entire
  // subtree unconditionally.
  const toValuesTree = (obj, depth = 0) => {
    const root = {};
    const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
    for (const [rawKey, value] of Object.entries(obj)) {
      const parts = rawKey.split('.');
      let curr = root;
      let ok = true;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        if (!Object.prototype.hasOwnProperty.call(curr, seg)) curr[seg] = {};
        else if (!isObj(curr[seg])) { ok = false; break; }
        curr = curr[seg];
      }
      if (!ok) continue;
      const last = parts[parts.length - 1];
      // do not split glob keys (`*.s`, `*.S`) inside `associations` maps
      curr[last] = isObj(value) && last !== 'associations' && depth < 1 ? toValuesTree(value, depth + 1) : value;
    }
    return root;
  };
  const eff = (parsed, glob) => {
    const tree = toValuesTree(parsed);
    const whole = tree.files && typeof tree.files === 'object' && !Array.isArray(tree.files) ? tree.files.associations : undefined;
    return whole !== null && typeof whole === 'object' && !Array.isArray(whole) ? whole[glob] : undefined;
  };

  workspaceFolders = [folder(WS, 'ws')];

  // N1. nested plain JSON whose *.s/*.S carry a user value: the managed
  //     entries join INSIDE the nested object, no top-level key appears
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, JSON.stringify({ files: { associations: { '*.s': 'another-asm-mode', '*.S': 'another-asm-mode' } } }, null, 2));
  mergedByWs.set(WS, { '*.s': 'another-asm-mode', '*.S': 'another-asm-mode' });
  const rn1 = applyAsmAssociations([WS]);
  const pn1 = JSON.parse(readSettings());
  check(
    'assoc nested: user-valued *.s/*.S in a nested object stay; lst/map join inside; no top-level key',
    rn1.written.length === 1 &&
      pn1['files.associations'] === undefined &&
      pn1.files.associations['*.s'] === 'another-asm-mode' &&
      pn1.files.associations['*.S'] === 'another-asm-mode' &&
      pn1.files.associations['*.lst'] === LST_LANGUAGE_ID &&
      pn1.files.associations['*.map'] === MAP_LANGUAGE_ID &&
      eff(pn1, '*.s') === 'another-asm-mode' &&
      eff(pn1, '*.S') === 'another-asm-mode',
    JSON.stringify(rn1) + ' | ' + JSON.stringify(pn1)
  );

  // N2. nested plain JSON without any asm entry: all four families land
  //     inside the nested object
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, JSON.stringify({ files: { associations: { '*.h': 'c' } } }, null, 2));
  mergedByWs.set(WS, { '*.h': 'c' });
  const rn2 = applyAsmAssociations([WS]);
  const pn2 = JSON.parse(readSettings());
  check(
    'assoc nested: all four families join an existing nested object',
    rn2.written.length === 1 &&
      pn2['files.associations'] === undefined &&
      pn2.files.associations['*.h'] === 'c' &&
      pn2.files.associations['*.s'] === LANG_ID &&
      pn2.files.associations['*.S'] === LANG_ID &&
      pn2.files.associations['*.lst'] === LST_LANGUAGE_ID &&
      pn2.files.associations['*.map'] === MAP_LANGUAGE_ID,
    JSON.stringify(pn2)
  );

  // N3. nested JSONC with comments in several places and a trailing comma:
  //     every comment survives, entries join inside, second run skips
  mergedByWs.clear();
  fs.writeFileSync(
    settingsFile,
    [
      '{',
      '  // leading note',
      '  "files": {',
      '    // inside files',
      '    "associations": {',
      '      "*.h": "c", // C headers',
      '      "*.md": "markdown",',
      '    },',
      '    "search.exclude": {',
      '      "**/obj": true',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n')
  );
  const rn3 = applyAsmAssociations([WS]);
  const s3n = readSettings();
  const pn3 = parseSettings(s3n);
  const rn3b = applyAsmAssociations([WS]);
  check(
    'assoc nested: JSONC comments and siblings survive; entries join inside; second run skipped',
    rn3.written.length === 1 &&
      s3n.includes('// leading note') &&
      s3n.includes('// inside files') &&
      s3n.includes('// C headers') &&
      pn3['files.associations'] === undefined &&
      pn3.files.associations['*.h'] === 'c' &&
      pn3.files.associations['*.md'] === 'markdown' &&
      pn3.files.associations['*.s'] === LANG_ID &&
      pn3.files.associations['*.lst'] === LST_LANGUAGE_ID &&
      pn3.files.associations['*.map'] === MAP_LANGUAGE_ID &&
      pn3.files['search.exclude']['**/obj'] === true &&
      rn3b.skipped.length === 1 &&
      rn3b.written.length === 0,
    s3n.slice(0, 400) + ' | ' + JSON.stringify(rn3b)
  );

  // N4. a one-line inline files object stays one valid object after the insert
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, '{\n  // inline files\n  "files": { "associations": { "*.h": "c" } },\n  "editor.tabSize": 2\n}\n');
  const rn4 = applyAsmAssociations([WS]);
  const s4n = readSettings();
  let pn4 = null;
  try {
    pn4 = parseSettings(s4n);
  } catch {
    pn4 = null;
  }
  check(
    'assoc nested: an inline files object is extended to valid JSONC, comments intact',
    rn4.written.length === 1 &&
      pn4 !== null &&
      s4n.includes('// inline files') &&
      pn4.files.associations['*.h'] === 'c' &&
      pn4.files.associations['*.s'] === LANG_ID &&
      pn4.files.associations['*.map'] === MAP_LANGUAGE_ID &&
      pn4['editor.tabSize'] === 2,
    s4n
  );

  // N5. both definitions, the FLAT key later (the shape the defect produced):
  //     the editor applies flat — the missing pair joins the FLAT key and the
  //     nested object stays semantically untouched
  mergedByWs.clear();
  fs.writeFileSync(
    settingsFile,
    JSON.stringify(
      {
        files: { associations: { '*.s': 'another-asm-mode', '*.S': 'another-asm-mode' } },
        'files.associations': { '*.lst': LST_LANGUAGE_ID, '*.map': MAP_LANGUAGE_ID },
      },
      null,
      2
    )
  );
  mergedByWs.set(WS, { '*.lst': LST_LANGUAGE_ID, '*.map': MAP_LANGUAGE_ID }); // the editor resolves the LATER flat key
  const rn5 = applyAsmAssociations([WS]);
  const pn5 = JSON.parse(readSettings());
  check(
    'assoc nested: flat key later wins — the pair joins the flat key, nested object untouched',
    rn5.written.length === 1 &&
      pn5['files.associations']['*.s'] === LANG_ID &&
      pn5['files.associations']['*.S'] === LANG_ID &&
      pn5['files.associations']['*.lst'] === LST_LANGUAGE_ID &&
      pn5['files.associations']['*.map'] === MAP_LANGUAGE_ID &&
      pn5.files.associations['*.s'] === 'another-asm-mode' &&
      pn5.files.associations['*.S'] === 'another-asm-mode' &&
      pn5.files.associations['*.lst'] === undefined &&
      pn5.files.associations['*.map'] === undefined &&
      eff(pn5, '*.s') === LANG_ID &&
      eff(pn5, '*.lst') === LST_LANGUAGE_ID,
    JSON.stringify(pn5) + ' | ' + JSON.stringify(rn5)
  );

  // N6. both definitions, the NESTED key later: honoured = nested — lst/map
  //     join the nested object, the flat key stays untouched
  mergedByWs.clear();
  fs.writeFileSync(
    settingsFile,
    JSON.stringify(
      {
        'files.associations': { '*.lst': LST_LANGUAGE_ID, '*.map': MAP_LANGUAGE_ID },
        files: { associations: { '*.s': 'another-asm-mode', '*.S': 'another-asm-mode' } },
      },
      null,
      2
    )
  );
  mergedByWs.set(WS, { '*.s': 'another-asm-mode', '*.S': 'another-asm-mode' }); // the editor resolves the LATER nested key
  const rn6 = applyAsmAssociations([WS]);
  const pn6 = JSON.parse(readSettings());
  check(
    'assoc nested: nested key later wins — lst/map join the nested object, flat key untouched',
    rn6.written.length === 1 &&
      pn6.files.associations['*.s'] === 'another-asm-mode' &&
      pn6.files.associations['*.lst'] === LST_LANGUAGE_ID &&
      pn6.files.associations['*.map'] === MAP_LANGUAGE_ID &&
      pn6['files.associations']['*.lst'] === LST_LANGUAGE_ID &&
      pn6['files.associations']['*.map'] === MAP_LANGUAGE_ID &&
      pn6['files.associations']['*.s'] === undefined &&
      eff(pn6, '*.s') === 'another-asm-mode' &&
      eff(pn6, '*.lst') === LST_LANGUAGE_ID,
    JSON.stringify(pn6) + ' | ' + JSON.stringify(rn6)
  );

  // N7. a nested associations ARRAY is a hand edit — reported, never touched
  mergedByWs.clear();
  const rawN7 = JSON.stringify({ files: { associations: ['*.h'] } }, null, 2);
  fs.writeFileSync(settingsFile, rawN7);
  const rn7 = applyAsmAssociations([WS]);
  check(
    'assoc nested: an array inside the nested object is reported, bytes untouched',
    rn7.unreadable.length === 1 && rn7.written.length === 0 && readSettings() === rawN7,
    JSON.stringify(rn7)
  );

  // N8. a `files` SCALAR conflicts with `files.associations` under VS Code's
  //     toValuesTree (intermediate segment is non-object) — reported unreadable,
  //     bytes untouched (2026-12-10 P3-6 / nit-13)
  mergedByWs.clear();
  const rawN8 = JSON.stringify({ files: 5, 'files.associations': { '*.map': 'json' } });
  fs.writeFileSync(settingsFile, rawN8);
  mergedByWs.set(WS, { '*.map': 'json' });
  const rn8 = applyAsmAssociations([WS]);
  check(
    'assoc nested P3-6: a scalar files member conflicts with files.associations (unreadable, bytes untouched)',
    rn8.unreadable.length === 1 && rn8.written.length === 0 && readSettings() === rawN8,
    JSON.stringify(rn8) + ' | ' + readSettings()
  );

  // N9. the writer's `container` field directly: the leaf merges INSIDE the
  //     container object without any top-level dotted key, plain and JSONC
  // 9a. plain JSON, files absent — the container object is created fresh...
  fs.writeFileSync(settingsFile, JSON.stringify({ 'editor.tabSize': 2 }, null, 2));
  const gw1 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.s': LANG_ID, '*.S': LANG_ID }, kind: 'object', container: 'files' },
  ]);
  const pnw1 = JSON.parse(readSettings());
  check(
    'writer container: a missing files object is created with the leaf nested inside',
    gw1 === 'written' && pnw1['files.associations'] === undefined && pnw1.files.associations['*.s'] === LANG_ID && pnw1['editor.tabSize'] === 2,
    gw1 + ' | ' + JSON.stringify(pnw1)
  );
  // 9b. ...and the second call is a no-op
  const gw2 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.s': LANG_ID, '*.S': LANG_ID }, kind: 'object', container: 'files' },
  ]);
  check('writer container: the plain second call is unchanged (no rewrite)', gw2 === 'unchanged', gw2);

  // 9c. JSONC "files": {} — the leaf is inserted into the empty object
  fs.writeFileSync(settingsFile, '{\n  // notes\n  "files": {}\n}\n');
  const gw3 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.lst': LST_LANGUAGE_ID }, kind: 'object', container: 'files' },
  ]);
  const s9c = readSettings();
  check(
    'writer container: an empty JSONC files object takes the inserted leaf',
    gw3 === 'written' && parseSettings(s9c).files.associations['*.lst'] === LST_LANGUAGE_ID && s9c.includes('// notes'),
    gw3 + ' | ' + s9c
  );

  // 9d. JSONC files object with siblings and comments — the leaf is
  //     inserted, every comment and sibling survives
  fs.writeFileSync(
    settingsFile,
    ['{', '  "files": {', '    // build outputs', '    "search.exclude": {', '      "**/obj": true // generated', '    },', '    "files.exclude": { "**/*.o": true }', '  }', '}', ''].join('\n')
  );
  const gw4 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object', container: 'files' },
  ]);
  const s9d = readSettings();
  const pw9d = parseSettings(s9d);
  check(
    'writer container: siblings and comments survive the leaf insert',
    gw4 === 'written' &&
      s9d.includes('// build outputs') &&
      s9d.includes('// generated') &&
      pw9d.files.associations['*.s'] === LANG_ID &&
      pw9d.files['search.exclude']['**/obj'] === true &&
      pw9d.files['files.exclude']['**/*.o'] === true &&
      pw9d['files.associations'] === undefined,
    gw4 + ' | ' + s9d
  );

  // 9e. an existing nested associations object: ONLY the differing value
  //     token is replaced, the line-end comment stays on its line, and the
  //     JSONC second call is a no-op
  fs.writeFileSync(settingsFile, '{\n  "files": {\n    "associations": {\n      "*.h": "c" // C headers\n    }\n  }\n}\n');
  const writeH = { key: 'files.associations', value: { '*.h': 'cpp', '*.s': LANG_ID }, kind: 'object', container: 'files' };
  const gw5 = writeWorkspaceCacheSettings(settingsFile, [writeH]);
  const s9e = readSettings();
  const gw6 = writeWorkspaceCacheSettings(settingsFile, [writeH]);
  check(
    'writer container: only the differing value token is replaced; second call unchanged',
    gw5 === 'written' &&
      gw6 === 'unchanged' &&
      s9e.includes('"*.h": "cpp", // C headers') &&
      parseSettings(s9e).files.associations['*.h'] === 'cpp' &&
      parseSettings(s9e).files.associations['*.s'] === LANG_ID,
    `${gw5} ${gw6} | ${s9e}`
  );

  // 9f. a scalar `files` is a hand edit — unreadable in both flavors, bytes
  //     untouched
  fs.writeFileSync(settingsFile, JSON.stringify({ files: 'oops' }));
  const gw7 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object', container: 'files' },
  ]);
  const raw9f = readSettings();
  fs.writeFileSync(settingsFile, '{\n  "files": "oops" // hand edit\n}\n');
  const gw8 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object', container: 'files' },
  ]);
  const raw9g = readSettings();
  check(
    'writer container: a scalar files object is unreadable (plain and JSONC), bytes untouched',
    gw7 === 'unreadable' &&
      gw8 === 'unreadable' &&
      raw9f === JSON.stringify({ files: 'oops' }) &&
      raw9g === '{\n  "files": "oops" // hand edit\n}\n',
    `${gw7} ${gw8}`
  );

  // N10. a container write is for OBJECT settings only: a string/number kind
  //      with a container is refused, the file is never touched
  fs.writeFileSync(settingsFile, JSON.stringify({ files: { encoding: 'utf8' } }, null, 2));
  const rawN10 = readSettings();
  const gwN10 = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: 'x', kind: 'string', container: 'files' },
  ]);
  check(
    'writer container: a non-object kind with a container is unreadable, bytes untouched',
    gwN10 === 'unreadable' && readSettings() === rawN10,
    gwN10 + ' | ' + readSettings()
  );

  // N11. ONE-LINE objects: in `{"*.S":"riscv"}` the last value token ends
  //      exactly where the closer sits, so the separator and the new-entry
  //      block share one offset — the comma must end up in front of the new
  //      entries. (Before: the comma landed behind them, `…\n,}`, and the
  //      whole file stopped parsing.) Dotted form…
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, '{\n  // my settings\n  "files.associations": {"*.S":"riscv"}\n}\n');
  mergedByWs.set(WS, { '*.S': 'riscv' });
  const rn11 = applyAsmAssociations([WS]);
  const s11 = readSettings();
  const rn11b = applyAsmAssociations([WS]);
  let p11 = null;
  try {
    p11 = parseSettings(s11);
  } catch {
    p11 = null;
  }
  check(
    'assoc one-line: a dotted one-line object without a space before } stays parsable, comma in front of the new entries',
    rn11.written.length === 1 &&
      p11 !== null &&
      s11.includes('{"*.S":"riscv",') &&
      !s11.includes(',}') &&
      p11['files.associations']['*.S'] === 'riscv' &&
      p11['files.associations']['*.lst'] === LST_LANGUAGE_ID &&
      p11['files.associations']['*.map'] === MAP_LANGUAGE_ID &&
      s11.includes('// my settings') &&
      rn11b.skipped.length === 1 &&
      readSettings() === s11,
    rn11.written.length + ' | ' + s11
  );
  // …and nested form
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, '{\n  // my settings\n  "files": {\n    "associations": {"*.S":"riscv"}\n  }\n}\n');
  mergedByWs.set(WS, { '*.S': 'riscv' });
  const rn12 = applyAsmAssociations([WS]);
  const s12 = readSettings();
  const rn12b = applyAsmAssociations([WS]);
  let p12 = null;
  try {
    p12 = parseSettings(s12);
  } catch {
    p12 = null;
  }
  check(
    'assoc one-line: a nested one-line object without a space before } stays parsable, entries join inside',
    rn12.written.length === 1 &&
      p12 !== null &&
      p12['files.associations'] === undefined &&
      s12.includes('{"*.S":"riscv",') &&
      !s12.includes(',}') &&
      p12.files.associations['*.S'] === 'riscv' &&
      p12.files.associations['*.lst'] === LST_LANGUAGE_ID &&
      p12.files.associations['*.map'] === MAP_LANGUAGE_ID &&
      rn12b.skipped.length === 1 &&
      readSettings() === s12,
    rn12.written.length + ' | ' + s12
  );

  // N13. a ONE-LINE commented root (no managed key yet): the new top-level
  //      property is appended with its separator in front, the file stays
  //      parsable
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, '{ /* notes */ "files.encoding": "gbk"}\n');
  mergedByWs.set(WS, { 'files.encoding': 'gbk' });
  const rn13 = applyAsmAssociations([WS]);
  const s13 = readSettings();
  let p13 = null;
  try {
    p13 = parseSettings(s13);
  } catch {
    p13 = null;
  }
  check(
    'assoc one-line: a one-line commented root takes the new key and stays parsable',
    rn13.written.length === 1 &&
      p13 !== null &&
      s13.includes('"files.encoding": "gbk",') &&
      !s13.includes(',}') &&
      p13['files.associations']['*.s'] === LANG_ID &&
      p13['files.encoding'] === 'gbk',
    rn13.written.length + ' | ' + s13
  );

  // N14 (P2-1): leading trailing-comma on closer line (`, }`) in root, nested
  // `files`, and nested `associations` must stay valid parsable JSONC
  for (const [label, content, useContainer] of [
    ['root , }', '{\n  "editor.tabSize": 2 // note\n, }\n', false],
    ['nested files , }', '{\n  "files": {\n    "exclude": { "**/obj": true } // note\n  , }\n}\n', true],
    ['nested associations , }', '{\n  "files": {\n    "associations": {\n      "*.h": "c" // note\n    , }\n  }\n}\n', true],
  ]) {
    fs.writeFileSync(settingsFile, content);
    const rw = writeWorkspaceCacheSettings(settingsFile, [
      { key: 'files.associations', value: { '*.s': LANG_ID, '*.S': LANG_ID }, kind: 'object', container: useContainer ? 'files' : undefined },
    ]);
    const txt = readSettings();
    let parsed = null;
    try { parsed = parseSettings(txt); } catch { parsed = null; }
    check(
      `writer P2-1 (${label}): leading trailing-comma on closer line stays parsable`,
      rw === 'written' && parsed !== null && eff(parsed, '*.s') === LANG_ID && txt.includes('// note'),
      rw + ' | ' + txt
    );
  }

  // N15 (P3-7): closing `*/ }` of multi-line block comment on closer line must
  // NOT swallow inserted entries into the comment (no silent failure or growth)
  for (const [label, content, useContainer] of [
    ['root */ }', '{\n  "editor.tabSize": 2 /* note\n*/ }\n', false],
    ['nested associations */ }', '{\n  "files": {\n    "associations": {\n      "*.h": "c" /* note\n*/ }\n  }\n}\n', true],
  ]) {
    fs.writeFileSync(settingsFile, content);
    const rw1 = writeWorkspaceCacheSettings(settingsFile, [
      { key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object', container: useContainer ? 'files' : undefined },
    ]);
    const txt1 = readSettings();
    let p1 = null;
    try { p1 = parseSettings(txt1); } catch { p1 = null; }
    const rw2 = writeWorkspaceCacheSettings(settingsFile, [
      { key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object', container: useContainer ? 'files' : undefined },
    ]);
    check(
      `writer P3-7 (${label}): closing */ on closer line keeps entries outside comment and second pass is unchanged`,
      rw1 === 'written' && p1 !== null && eff(p1, '*.s') === LANG_ID && rw2 === 'unchanged' && readSettings() === txt1,
      `${rw1}/${rw2} | ${txt1}`
    );
  }

  // N16 (P3-6): flat `files.associations` followed by `files` WITHOUT
  // `associations` — VS Code's toValuesTree discards the earlier flat key, so
  // MRVC must write into the later `files` object (and reject duplicate keys)
  mergedByWs.clear();
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ 'files.associations': { '*.s': LANG_ID, '*.S': LANG_ID }, files: { exclude: { '**/obj': true } } }, null, 2)
  );
  const rn16 = applyAsmAssociations([WS]);
  const pn16 = JSON.parse(readSettings());
  check(
    'assoc P3-6: trailing files object without associations becomes carrier so effective associations work',
    rn16.written.length === 1 && eff(pn16, '*.s') === LANG_ID && eff(pn16, '*.lst') === LST_LANGUAGE_ID && pn16.files.exclude['**/obj'] === true,
    JSON.stringify(rn16) + ' | ' + JSON.stringify(pn16)
  );
  const dupRaw = '{\n  // dup\n  "files": { "associations": { "*.h": "c" } },\n  "files": { "associations": { "*.S": "riscv" } }\n}\n';
  fs.writeFileSync(settingsFile, dupRaw);
  const rnDup = applyAsmAssociations([WS]);
  check('assoc P3-6: duplicate top-level files key in JSONC is unreadable and untouched', rnDup.unreadable.length === 1 && readSettings() === dupRaw);

  // N17 (nit-10 / nit-2 / nit-3): container removeKeys, JSONC dual-def order,
  // non-string sibling preserved, and plain-JSON no-op keeps original formatting
  fs.writeFileSync(settingsFile, JSON.stringify({ files: { associations: { 'a/obj/*.map': MAP_LANGUAGE_ID, '*.h': 'c' } } }, null, 2));
  const gwRm = writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.h': 'c', '*.map': MAP_LANGUAGE_ID }, kind: 'object', removeKeys: ['a/obj/*.map'], container: 'files' },
  ]);
  const pnRm = JSON.parse(readSettings());
  check(
    'writer nit-10: container removeKeys prunes old per-dir map glob inside nested files.associations',
    gwRm === 'written' && pnRm.files.associations['a/obj/*.map'] === undefined && pnRm.files.associations['*.map'] === MAP_LANGUAGE_ID
  );
  const dualJsonc = '{\n  // dual\n  "files.associations": { "*.h": "c" },\n  "files": { "associations": { "*.S": "riscv" } }\n}\n';
  mergedByWs.clear();
  mergedByWs.set(WS, { '*.S': 'riscv' });
  fs.writeFileSync(settingsFile, dualJsonc);
  const rnDual = applyAsmAssociations([WS]);
  const pnDual = parseSettings(readSettings());
  check(
    'assoc nit-10: JSONC dual definitions honor later nested files object',
    rnDual.written.length === 1 && eff(pnDual, '*.S') === 'riscv' && eff(pnDual, '*.lst') === LST_LANGUAGE_ID
  );
  const nonStrRaw = '{\n  // keep\n  "files.associations": {\n    "*.x": { "nested": 1 /* note */ },\n    "*.h": "c"\n  }\n}\n';
  fs.writeFileSync(settingsFile, nonStrRaw);
  writeWorkspaceCacheSettings(settingsFile, [
    { key: 'files.associations', value: { '*.x': 'ignored', '*.h': 'c', '*.s': LANG_ID }, kind: 'object' },
  ]);
  const nonStrAfter = readSettings();
  check('writer nit-2: non-string sibling value and its comment stay untouched', nonStrAfter.includes('/* note */') && parseSettings(nonStrAfter)['files.associations']['*.s'] === LANG_ID);
  const compactPlain = '{"files.associations":{"*.s":"mrvc-qingke"}}';
  fs.writeFileSync(settingsFile, compactPlain);
  const noopPlain = writeWorkspaceCacheSettings(settingsFile, [{ key: 'files.associations', value: { '*.s': LANG_ID }, kind: 'object' }]);
  check('writer nit-3: plain-JSON no-op returns unchanged without reformatting bytes', noopPlain === 'unchanged' && readSettings() === compactPlain);

  // N18 (2026-12-11 R-4 / R-6): JSONC/BOM single-entry `null` is replaced (no mixed .s/.S pair),
  // and an invalid DEAD definition shape does not block a valid winning carrier
  mergedByWs.clear();
  const nullEntryJsonc = '\uFEFF{\n  // keep comment\n  "files.associations": {\n    "*.s": null, // was cleared\n    "*.h": "c"\n  }\n}\n';
  fs.writeFileSync(settingsFile, nullEntryJsonc);
  const rnNull1 = applyAsmAssociations([WS]);
  const sNull1 = readSettings();
  const pNull1 = parseSettings(sNull1);
  mergedByWs.set(WS, { '*.s': LANG_ID, '*.S': LANG_ID, '*.lst': LST_LANGUAGE_ID, '*.map': MAP_LANGUAGE_ID, '*.h': 'c' });
  const rnNull2 = applyAsmAssociations([WS]);
  check(
    'assoc R-4: JSONC/BOM single-entry null (*.s: null) is replaced cleanly without mixed pair and keeps comments',
    rnNull1.written.length === 1 &&
      pNull1['files.associations']['*.s'] === LANG_ID &&
      pNull1['files.associations']['*.S'] === LANG_ID &&
      pNull1['files.associations']['*.h'] === 'c' &&
      sNull1.includes('// keep comment') &&
      sNull1.includes('// was cleared') &&
      rnNull2.skipped.length === 1 &&
      readSettings() === sNull1,
    `${JSON.stringify(rnNull1)} | ${sNull1}`
  );
  // Nested JSONC single-entry null
  mergedByWs.clear();
  const nullNestedJsonc = '{\n  // nested null\n  "files": {\n    "associations": {\n      "*.s": null,\n      "*.h": "c"\n    }\n  }\n}\n';
  fs.writeFileSync(settingsFile, nullNestedJsonc);
  const rnNullNested = applyAsmAssociations([WS]);
  const pNullNested = parseSettings(readSettings());
  check(
    'assoc R-4: nested JSONC single-entry null (*.s: null) is replaced inside files.associations',
    rnNullNested.written.length === 1 &&
      pNullNested.files.associations['*.s'] === LANG_ID &&
      pNullNested.files.associations['*.S'] === LANG_ID,
    JSON.stringify(pNullNested)
  );
  // R-6: dead invalid definition before valid winning carrier succeeds in both directions
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, JSON.stringify({ 'files.associations': 'oops', files: { associations: { '*.h': 'c' } } }, null, 2));
  const rnDeadFlat = applyAsmAssociations([WS]);
  const pDeadFlat = JSON.parse(readSettings());
  check(
    'assoc R-6: invalid dead flat files.associations before valid files.associations object writes into winning nested carrier',
    rnDeadFlat.written.length === 1 &&
      pDeadFlat['files.associations'] === 'oops' &&
      pDeadFlat.files.associations['*.s'] === LANG_ID &&
      pDeadFlat.files.associations['*.h'] === 'c',
    JSON.stringify(rnDeadFlat) + ' | ' + JSON.stringify(pDeadFlat)
  );
  mergedByWs.clear();
  fs.writeFileSync(settingsFile, JSON.stringify({ files: { associations: ['*.h'] }, 'files.associations': { '*.h': 'c' } }, null, 2));
  const rnDeadNested = applyAsmAssociations([WS]);
  const pDeadNested = JSON.parse(readSettings());
  check(
    'assoc R-6: invalid dead nested files.associations array before valid flat files.associations writes into winning flat carrier',
    rnDeadNested.written.length === 1 &&
      Array.isArray(pDeadNested.files.associations) &&
      pDeadNested['files.associations']['*.s'] === LANG_ID &&
      pDeadNested['files.associations']['*.h'] === 'c',
    JSON.stringify(rnDeadNested) + ' | ' + JSON.stringify(pDeadNested)
  );
  // R-6 control: scalar `files` still breaks toValuesTree regardless of key order -> unreadable
  mergedByWs.clear();
  const scalarFilesRaw = JSON.stringify({ files: 'oops', 'files.associations': { '*.h': 'c' } }, null, 2);
  fs.writeFileSync(settingsFile, scalarFilesRaw);
  const rnScalarFiles = applyAsmAssociations([WS]);
  check(
    'assoc R-6 control: non-object files still marks workspace unreadable and leaves bytes untouched',
    rnScalarFiles.unreadable.length === 1 && readSettings() === scalarFilesRaw
  );
} finally {
  Module._resolveFilename = origResolve;
  delete require.cache['vscode-stub-asm'];
  fs.rmSync(WS, { recursive: true, force: true });
  fs.rmSync(WS2, { recursive: true, force: true });
}

console.log(failures ? '\n' + failures + ' FAILURES' : '\nall assembly highlight tests passed');
process.exit(failures ? 1 : 0);
