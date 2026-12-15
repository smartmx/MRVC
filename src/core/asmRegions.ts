/**
 * Conditional-compilation evaluation for `mrvc-qingke` assembly (0.4.0,
 * user-adjudicated feature). PURE LOGIC — zero vscode imports.
 *
 * The assembler tool runs .s/.S through the C preprocessor when the project's
 * `assembler.usepreprocessor` is on (`-x assembler-with-cpp`), so the
 * #if/#ifdef/#elif/#else blocks an assembly file carries are decided by the
 * project's assembler -D/-U lists, the compiler's built-in macros and any
 * in-file / included #defines. We can only READ the project lists and the
 * file itself: assembler-mode built-ins start with `__` (plus `_LP64` on
 * rv64 targets — verified over the shipped GCC8/12/15 toolchains) and
 * included headers are unreadable.
 * Character constants (GCC reads them as UNSIGNED char values on RISC-V,
 * which flips comparisons like `~65536 > 'z'`) and integer literals at or
 * beyond 2^63 (which GCC wraps modulo 2^64, so `0xFFFFFFFFFFFFFFFF == -1`)
 * are not evaluated at all — they stay UNKNOWN.
 * Everything the project configuration cannot prove is therefore UNKNOWN,
 * and UNKNOWN conditions produce NO region — not dimming is the conservative
 * answer. Evaluation is three-valued (yes / no / unknown) with C
 * short-circuit semantics, so `0 && unknown` is still provably false and its
 * branch can be dimmed like any decided one.
 * Headers are never read either: from a live `#include` on, every macro
 * meaning established before it (-D, an earlier in-file #define, an #undef)
 * degrades to UNKNOWN — a header may undefine or redefine any of them — and
 * only a #define / #undef after that line makes a macro known again. An
 * opaque source (a header preincluded after the command line) is "after an
 * include" from its first line on.
 */
import { Cproject } from './cproject';

export interface AsmMacroSource {
  /** -D entries as configured: "NAME", "NAME=BODY", "NAME(a,b)=BODY" */
  defs: readonly string[];
  /** -U entries */
  undefs: readonly string[];
  /** true = a header is read BEFORE this file and AFTER the command line
   *  (-include/-imacros, the assembler include-files list): nothing the
   *  command line established survives it, so the whole file counts as
   *  "after an #include" */
  opaque?: boolean;
}

export interface InactiveRegion {
  /** 0-based line of the directive opening the inactive branch
   *  (#if/#ifdef/#ifndef/#elif.../#else) */
  start: number;
  /** 0-based last line of that branch (line before the next #elif/#else/#endif);
   *  always >= start */
  end: number;
}

/** three-valued condition result; 'unknown' never yields a region */
type Tri = 'yes' | 'no' | 'unknown';

/** macro table entry; kind 'undef' marks a name the command line explicitly
 *  took away (a missing key means "not defined or unknowable" — the split
 *  matters: -U__x makes `defined(__x)` a provable NO, a never-heard-of __x
 *  stays UNKNOWN) */
type Macro =
  | { kind: 'obj'; body: string }
  | { kind: 'fn' }
  | { kind: 'unknown' }
  | { kind: 'undef' };
const UNDEF: Macro = { kind: 'undef' };

/** Split a free-text compiler/assembler option string into shell-like tokens
 *  (stripping surrounding quotes) and expand `-Wp,<arg1>,<arg2>` passthroughs
 *  so hidden `-D`/`-U`/`-include`/`-imacros` flags are never missed (P3-2). */
function tokenizeOptionFlags(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasTok = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === '\\' && i + 1 < raw.length) cur += raw[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      hasTok = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (hasTok) {
        out.push(cur);
        cur = '';
        hasTok = false;
      }
      continue;
    }
    cur += c;
    hasTok = true;
  }
  if (hasTok) out.push(cur);
  // expand `-Wp,a,b` into individual preprocessor tokens
  const expanded: string[] = [];
  for (const tok of out) {
    if (tok.startsWith('-Wp,')) {
      for (const part of tok.slice(4).split(',')) {
        if (part.length) expanded.push(part);
      }
    } else {
      expanded.push(tok);
    }
  }
  return expanded;
}

const ASM_FREE_TEXT_OPTIONS = [
  'target.other',
  'optimization.other',
  'warnings.other',
  'debugging.other',
  'assembler.other',
  'assembler.otherwarnings',
] as const;

/**
 * Build the project-side macro picture for assembly preprocessing, or null
 * when nothing can be evaluated for this project: the assembler runs without
 * the preprocessor, or any free-text option reaching the assembler command
 * carries `-D`/`-U`/`--define-macro`/`--undefine-macro` or `-x assembler`
 * overrides we cannot evaluate safely.
 */
export function asmMacroSource(cp: Cproject): AsmMacroSource | null {
  if (!cp.optionBool('assembler.usepreprocessor', true)) return null; // plain assembler: no cpp at all
  const defs = cp.listOption('assembler.defs').values.filter((v) => v.length > 0);
  const undefs = cp.listOption('assembler.undefs').values.filter((v) => v.length > 0);
  let opaque = false;
  for (const key of ASM_FREE_TEXT_OPTIONS) {
    const raw = cp.optionValue(key);
    if (!raw) continue;
    const toks = tokenizeOptionFlags(raw);
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      // short & GCC long-form macro overrides (2026-12-11 P3-1): `-Wp,` is
      // already split by tokenizeOptionFlags so `-Wp,--define-macro,FOO` lands here too
      if (
        t === '-D' ||
        t.startsWith('-D') ||
        t === '-U' ||
        t.startsWith('-U') ||
        t === '--define-macro' ||
        t.startsWith('--define-macro=') ||
        t === '--undefine-macro' ||
        t.startsWith('--undefine-macro=')
      ) {
        return null;
      }
      if (
        t === '-xassembler' ||
        (t === '-x' && toks[i + 1] === 'assembler') ||
        t === '-fpreprocessed' ||
        t === '-traditional-cpp'
      ) {
        return null;
      }
      if (
        t === '-include' ||
        t.startsWith('-include') ||
        t === '--include' ||
        t.startsWith('--include=') ||
        t === '-imacros' ||
        t.startsWith('-imacros') ||
        t === '--imacros' ||
        t.startsWith('--imacros=')
      ) {
        opaque = true;
      }
    }
  }
  if (cp.listOption('assembler.include.files').values.some((v) => v.length > 0)) opaque = true;
  return opaque ? { defs, undefs, opaque: true } : { defs, undefs };
}

// ---- expression tokenizer --------------------------------------------------

type Tok =
  | { t: 'num'; v: bigint }
  | { t: 'unk' }
  | { t: 'id'; name: string }
  | { t: 'op'; op: string };

type OpTok = Extract<Tok, { t: 'op' }>;
type IdTok = Extract<Tok, { t: 'id' }>;

const PP_NUMBER = /^\.?[0-9](?:[eEpP][+-]|[A-Za-z0-9_.])*/;
/** whole character constant including a u8/u/U/L prefix — recognized only to
 *  keep it out of the identifier/number rules; its VALUE stays UNKNOWN (GCC
 *  reads 'x' as an unsigned char on RISC-V and we do not model that) */
const CHAR_CONST = /^(?:u8|u|U|L)?'(?:\\.|[^'\\])*'/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*/;
const TWO_CHAR_OPS: readonly string[] = ['&&', '||', '==', '!=', '<=', '>=', '<<', '>>'];
const ONE_CHAR_OPS = '+-*/%!~<>&^|?:()';

const isOpTok = (t: Tok | undefined, op?: string): t is OpTok =>
  !!t && t.t === 'op' && (op === undefined || t.op === op);
const isIdTok = (t: Tok | undefined): t is IdTok => !!t && t.t === 'id';

/** integer literals only: decimal / hex / octal / binary with an optional
 *  l/ll suffix. Floats (1.5), illegal octals (08), unsigned spellings (1u)
 *  and anything at or beyond 2^63 (GCC would wrap it modulo 2^64, e.g.
 *  `0xFFFFFFFFFFFFFFFF == -1` — unsigned semantics we do not model) stay
 *  UNKNOWN. Arithmetic overflow of in-range operands still wraps to signed
 *  64 bit exactly like GCC's intmax evaluation (see wrap64). */
function parseNumber(text: string): bigint | null {
  const m = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|0[0-7]*|[1-9][0-9]*)(?:[lL]{1,2})?$/.exec(text);
  if (!m) return null;
  const body = m[1];
  let v: bigint;
  if (/^0[xX]/.test(body) || /^0[bB]/.test(body)) v = BigInt(body);
  else if (body.length > 1 && body[0] === '0') v = BigInt('0o' + body.slice(1)); // octal
  else v = BigInt(body);
  return v < (1n << 63n) ? v : null;
}

/** tokenize a #if expression; null = a token we refuse (string literal,
 *  comma, stray punctuation) — the caller answers UNKNOWN */
function tokenizeExpr(s: string): Tok[] | null {
  const toks: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const rest = s.slice(i);
    const ch = CHAR_CONST.exec(rest);
    if (ch) {
      // the token is recognized only to consume it: GCC evaluates character
      // constants as UNSIGNED values on RISC-V, so `'A' == 65` and
      // `~65536 > 'z'` cannot be decided without unsigned semantics
      toks.push({ t: 'unk' });
      i += ch[0].length;
      continue;
    }
    if (c === '"') return null; // string literals never occur in a valid #if
    const num = PP_NUMBER.exec(rest);
    if (num) {
      const v = parseNumber(num[0]);
      toks.push(v === null ? { t: 'unk' } : { t: 'num', v });
      i += num[0].length;
      continue;
    }
    const id = IDENTIFIER.exec(rest);
    if (id) {
      toks.push({ t: 'id', name: id[0] });
      i += id[0].length;
      continue;
    }
    const two = rest.slice(0, 2);
    if (TWO_CHAR_OPS.includes(two)) {
      toks.push({ t: 'op', op: two });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.includes(c)) {
      toks.push({ t: 'op', op: c });
      i++;
      continue;
    }
    return null; // comma, dot, brace... — nothing a #if could use
  }
  return toks;
}

// ---- three-valued evaluation context ---------------------------------------

interface EvalCtx {
  table: Map<string, Macro>;
  tainted: boolean;
}

/** names the compiler may predefine without appearing in project -D lists */
const isBuiltinMacroName = (name: string): boolean =>
  name.startsWith('__') || name === '_LP64' || name === 'true' || name === 'false';

/** is `name` defined, per the table and what we know about unseen sources */
function definedness(ctx: EvalCtx, name: string): Tri {
  const e = ctx.table.get(name);
  if (!e) {
    // not in the table: unseen sources, compiler built-ins and the boolean
    // keywords keep us from saying "no"; a bare unknown assembly-level name
    // is definitely undefined (cpp would replace it with 0)
    if (ctx.tainted || isBuiltinMacroName(name)) return 'unknown';
    return 'no';
  }
  if (e.kind === 'undef') return 'no';
  return e.kind === 'unknown' ? 'unknown' : 'yes';
}

/** replace every `defined X` / `defined(X)` group with its three-valued
 *  constant; false = malformed (missing identifier / unbalanced parens) */
function processDefined(ctx: EvalCtx, toks: Tok[]): boolean {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!(isIdTok(t) && t.name === 'defined')) continue;
    const a = toks[i + 1];
    const b = toks[i + 2];
    const c = toks[i + 3];
    let end: number;
    let name: string;
    if (isIdTok(a)) {
      if (a.name === 'defined') return false; // `defined defined` — cpp errors too
      name = a.name;
      end = i + 2;
    } else if (isOpTok(a, '(') && isIdTok(b) && isOpTok(c, ')')) {
      if (b.name === 'defined') return false; // `defined(defined)` likewise
      name = b.name;
      end = i + 4;
    } else {
      return false;
    }
    const v = definedness(ctx, name);
    toks.splice(i, end - i, v === 'yes' ? { t: 'num', v: 1n } : v === 'no' ? { t: 'num', v: 0n } : { t: 'unk' });
  }
  return true;
}

const EXPAND_DEPTH_LIMIT = 64;
const EXPAND_TOKEN_BUDGET = 4096;
const PARSE_DEPTH_LIMIT = 128;

/** copy the operand of a `defined` operator (`NAME`, `( NAME )`, or an
 *  unclosed `( NAME` at the end of a macro replacement list whose closing `)`
 *  arrives from the call site — 2026-12-11 R-5) verbatim so macro-generated
 *  `defined(TARGET)` never expands `TARGET` before `processDefined` evaluates
 *  its definedness (2026-12-10 P3-1). Returns the number of operand tokens
 *  consumed (0 if not a well-formed operand). */
function copyDefinedOperand(toks: Tok[], start: number, out: Tok[]): number {
  const a = toks[start];
  const b = toks[start + 1];
  const c = toks[start + 2];
  if (isIdTok(a)) {
    out.push(a);
    return 1;
  }
  if (isOpTok(a, '(') && isIdTok(b)) {
    if (isOpTok(c, ')')) {
      out.push(a, b, c);
      return 3;
    }
    if (c === undefined) {
      out.push(a, b);
      return 2;
    }
  }
  return 0;
}

/** expand object-like macros recursively; a name currently being expanded
 *  stays put (cpp's self-reference paint), so #define A A terminates.
 *  Returns null when a pathological expansion exceeds EXPAND_TOKEN_BUDGET
 *  (nit-20), causing the expression to degrade safely to UNKNOWN. */
function expandToks(
  ctx: EvalCtx,
  toks: Tok[],
  expanding: Set<string>,
  depth: number,
  budget: { left: number }
): Tok[] | null {
  const out: Tok[] = [];
  for (let i = 0; i < toks.length; i++) {
    if (budget.left <= 0) return null;
    const tok = toks[i];
    // protect operands of `defined` from macro expansion (P3-1)
    if (isIdTok(tok) && tok.name === 'defined') {
      out.push(tok);
      budget.left--;
      const consumed = copyDefinedOperand(toks, i + 1, out);
      budget.left -= consumed;
      if (budget.left < 0) return null;
      i += consumed;
      continue;
    }
    if (tok.t !== 'id' || expanding.has(tok.name)) {
      out.push(tok);
      budget.left--;
      continue;
    }
    const e = ctx.table.get(tok.name);
    if (!e || e.kind !== 'obj') {
      out.push(tok);
      budget.left--;
      continue;
    }
    if (depth >= EXPAND_DEPTH_LIMIT) {
      out.push({ t: 'unk' });
      budget.left--;
      continue;
    }
    const body = tokenizeExpr(e.body);
    if (!body) {
      out.push({ t: 'unk' });
      budget.left--;
      continue;
    }
    expanding.add(tok.name);
    const expanded = expandToks(ctx, body, expanding, depth + 1, budget);
    expanding.delete(tok.name);
    if (!expanded) return null;
    out.push(...expanded);
    // if this macro ended with `defined` (e.g. `#define D defined` + `#if D(X)`),
    // keep the immediately following operand in `toks` unexpanded too
    const tail = out[out.length - 1];
    if (isIdTok(tail) && tail.name === 'defined') {
      const consumed = copyDefinedOperand(toks, i + 1, out);
      budget.left -= consumed;
      if (budget.left < 0) return null;
      i += consumed;
    } else if (isOpTok(tail, '(')) {
      const beforeTail = out[out.length - 2];
      if (isIdTok(beforeTail) && beforeTail.name === 'defined') {
        // `#define D defined (` + `#if D TARGET )`: the body's `(` and the
        // next outer token form the parenthesized operand. cpp reads that
        // operand name with expansion disabled, so expanding it here (e.g.
        // TARGET -> OTHER) asked about the wrong macro (2026-12-11 sup-2)
        const next = toks[i + 1];
        if (isIdTok(next)) {
          out.push(next);
          budget.left--;
          if (budget.left < 0) return null;
          i += 1;
        }
      }
    }
  }
  return out;
}

/** give every remaining identifier its value: function-like and unknown
 *  macros are opaque, explicitly undefined names are 0, and names we cannot
 *  vouch for (tainted file, built-ins, true/false) stay UNKNOWN */
function resolveIds(ctx: EvalCtx, toks: Tok[]): Tok[] {
  return toks.map((tok): Tok => {
    if (tok.t !== 'id') return tok;
    const e = ctx.table.get(tok.name);
    if (e && (e.kind === 'fn' || e.kind === 'unknown')) return { t: 'unk' };
    if (e && e.kind === 'undef') return { t: 'num', v: 0n };
    // an obj macro (only reachable when self-reference was blocked) or a
    // name not in the table: 0 unless we cannot vouch for the file's macros
    if (ctx.tainted || isBuiltinMacroName(tok.name)) return { t: 'unk' };
    return { t: 'num', v: 0n };
  });
}

// ---- expression parser (recursive descent, evaluated in place) -------------

type Val = bigint | null; // null = UNKNOWN value

interface ParseResult {
  v: Val;
  i: number;
}

const wrap64 = (v: bigint): bigint => BigInt.asIntN(64, v);

/** arithmetic / bitwise / comparison on definite values; UNKNOWN operands
 *  and impossible operations (division by zero, out-of-range shifts) are
 *  UNKNOWN. Every arithmetic result wraps to signed 64 bit like cpp's
 *  intmax_t. */
function applyArith(op: string, a: Val, b: Val): Val {
  if (a === null || b === null) return null;
  switch (op) {
    case '+':
      return wrap64(a + b);
    case '-':
      return wrap64(a - b);
    case '*':
      return wrap64(a * b);
    case '/':
      return b === 0n ? null : wrap64(a / b);
    case '%':
      return b === 0n ? null : wrap64(a % b);
    case '<<':
      return b < 0n || b > 63n ? null : wrap64(a << b);
    case '>>':
      return b < 0n || b > 63n ? null : wrap64(a >> b);
    case '&':
      return wrap64(a & b);
    case '^':
      return wrap64(a ^ b);
    case '|':
      return wrap64(a | b);
    case '==':
      return a === b ? 1n : 0n;
    case '!=':
      return a !== b ? 1n : 0n;
    case '<':
      return a < b ? 1n : 0n;
    case '>':
      return a > b ? 1n : 0n;
    case '<=':
      return a <= b ? 1n : 0n;
    case '>=':
      return a >= b ? 1n : 0n;
    default:
      return null;
  }
}

function parseBinaryChain(
  toks: Tok[],
  i: number,
  ops: readonly string[],
  next: (toks: Tok[], i: number) => ParseResult | null
): ParseResult | null {
  let left: ParseResult | null = next(toks, i);
  if (!left) return null;
  for (;;) {
    const t: Tok | undefined = toks[left.i];
    if (!isOpTok(t) || !ops.includes(t.op)) return left;
    const right = next(toks, left.i + 1);
    if (!right) return null;
    left = { v: applyArith(t.op, left.v, right.v), i: right.i };
  }
}

function parseMul(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['*', '/', '%'], parseUnary);
}
function parseAdd(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['+', '-'], parseMul);
}
function parseShift(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['<<', '>>'], parseAdd);
}
function parseRelational(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['<', '>', '<=', '>='], parseShift);
}
function parseEquality(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['==', '!='], parseRelational);
}
function parseBitAnd(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['&'], parseEquality);
}
function parseBitXor(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['^'], parseBitAnd);
}
function parseBitOr(toks: Tok[], i: number): ParseResult | null {
  return parseBinaryChain(toks, i, ['|'], parseBitXor);
}

/** && with C short-circuit semantics over UNKNOWN values */
function parseLand(toks: Tok[], i: number): ParseResult | null {
  let left = parseBitOr(toks, i);
  if (!left) return null;
  while (isOpTok(toks[left.i], '&&')) {
    const right = parseBitOr(toks, left.i + 1);
    if (!right) return null;
    let v: Val;
    if (left.v === null) {
      // an unknown left side is only salvaged by a definitely-false right
      v = right.v !== null && right.v === 0n ? 0n : null;
    } else if (left.v === 0n) {
      v = 0n; // short-circuit: the right side is not even evaluated
    } else {
      v = right.v === null ? null : right.v !== 0n ? 1n : 0n;
    }
    left = { v, i: right.i };
  }
  return left;
}

/** || — symmetric to && */
function parseLor(toks: Tok[], i: number): ParseResult | null {
  let left = parseLand(toks, i);
  if (!left) return null;
  while (isOpTok(toks[left.i], '||')) {
    const right = parseLand(toks, left.i + 1);
    if (!right) return null;
    let v: Val;
    if (left.v === null) {
      // an unknown left side is only salvaged by a definitely-true right
      v = right.v !== null && right.v !== 0n ? 1n : null;
    } else if (left.v !== 0n) {
      v = 1n; // short-circuit
    } else {
      v = right.v === null ? null : right.v !== 0n ? 1n : 0n;
    }
    left = { v, i: right.i };
  }
  return left;
}

const UNARY_OPS: readonly string[] = ['!', '~', '+', '-'];

let parseDepth = 0;

function parseUnary(toks: Tok[], i: number): ParseResult | null {
  if (++parseDepth > PARSE_DEPTH_LIMIT) {
    parseDepth--;
    return null;
  }
  try {
    const t = toks[i];
    if (isOpTok(t) && UNARY_OPS.includes(t.op)) {
      const r = parseUnary(toks, i + 1);
      if (!r) return null;
      if (r.v === null) return { v: null, i: r.i };
      switch (t.op) {
        case '!':
          return { v: r.v === 0n ? 1n : 0n, i: r.i };
        case '~':
          return { v: wrap64(~r.v), i: r.i };
        case '+':
          return { v: wrap64(r.v), i: r.i };
        default:
          return { v: wrap64(-r.v), i: r.i };
      }
    }
    return parsePrimary(toks, i);
  } finally {
    parseDepth--;
  }
}

function parsePrimary(toks: Tok[], i: number): ParseResult | null {
  const t = toks[i];
  if (!t) return null;
  if (t.t === 'num') return { v: t.v, i: i + 1 };
  if (t.t === 'unk') return { v: null, i: i + 1 };
  if (isOpTok(t, '(')) {
    if (++parseDepth > PARSE_DEPTH_LIMIT) {
      parseDepth--;
      return null;
    }
    try {
      const r = parseCond(toks, i + 1);
      if (!r || !isOpTok(toks[r.i], ')')) return null;
      return { v: r.v, i: r.i + 1 };
    } finally {
      parseDepth--;
    }
  }
  return null;
}

/** cond ? a : b — a definite condition evaluates only the taken branch;
 *  an unknown one only collapses when both branches yield the exact same
 *  value (collapsing different non-zero values like `1` vs `2` would corrupt
 *  surrounding comparisons such as `(UNK ? 1 : 2) == 2`) */
function parseCond(toks: Tok[], i: number): ParseResult | null {
  const cond = parseLor(toks, i);
  if (!cond) return null;
  if (!isOpTok(toks[cond.i], '?')) return cond;
  const thenR = parseCond(toks, cond.i + 1);
  if (!thenR || !isOpTok(toks[thenR.i], ':')) return null;
  const elseR = parseCond(toks, thenR.i + 1);
  if (!elseR) return null;
  let v: Val;
  if (cond.v !== null) {
    v = cond.v !== 0n ? thenR.v : elseR.v;
  } else if (thenR.v !== null && elseR.v !== null && thenR.v === elseR.v) {
    v = thenR.v;
  } else {
    v = null;
  }
  return { v, i: elseR.i };
}

/** parse and evaluate a fully resolved token stream; null = syntax error
 *  (unbalanced parens, empty expression, trailing tokens) */
function parseTop(toks: Tok[]): ParseResult | null {
  const r = parseCond(toks, 0);
  if (!r || r.i !== toks.length) return null;
  return r;
}

/** full #if expression pipeline: tokenize, defined, macro-expand (with
 *  re-processing of `defined` coming out of macro bodies), resolve leftover
 *  identifiers, parse + evaluate */
function evalIfExpr(ctx: EvalCtx, rest: string): Tri {
  let toks = tokenizeExpr(rest);
  if (!toks) return 'unknown';
  if (!processDefined(ctx, toks)) return 'unknown';
  const budget = { left: EXPAND_TOKEN_BUDGET };
  for (let round = 0; round < 8; round++) {
    const next = expandToks(ctx, toks, new Set<string>(), 0, budget);
    if (!next) return 'unknown';
    toks = next;
    if (!processDefined(ctx, toks)) return 'unknown';
    if (!toks.some((t) => isIdTok(t) && t.name === 'defined')) break;
  }
  if (toks.some((t) => isIdTok(t) && t.name === 'defined')) return 'unknown';
  parseDepth = 0;
  const r = parseTop(resolveIds(ctx, toks));
  if (!r || r.v === null) return 'unknown';
  return r.v !== 0n ? 'yes' : 'no';
}

/** #ifdef / #ifndef / #elifdef / #elifndef over a single identifier */
function evalIfdefLike(ctx: EvalCtx, rest: string, negate: boolean): Tri {
  const m = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
  if (!m) return 'unknown';
  const v = definedness(ctx, m[1]);
  if (!negate) return v;
  return v === 'yes' ? 'no' : v === 'no' ? 'yes' : 'unknown';
}

// ---- logical line splicing (Phase 2) & comment scanning (Phase 3) ----------

interface LogicalLine {
  /** first physical line index (0-based) */
  start: number;
  /** last physical line index (0-based, inclusive) */
  end: number;
  /** Phase 2 spliced raw text (`\`+newline already deleted) */
  raw: string;
  /** character offsets in `raw` where physical lines `start+1..end` begin */
  lineOffsets: number[];
}

interface ScannedLine {
  /** logical line content with each comment span replaced by one space */
  code: string;
  /** first significant character (after whitespace and comments) is '#' */
  directive: boolean;
  /** 0-based physical line where '#' sits when `directive` is true (else `start`) */
  hashLine: number;
  /** first physical line index of this logical line */
  start: number;
  /** last physical line index of this logical line (inclusive) */
  end: number;
  /** an unclosed block comment is still open at the end of this logical line —
   *  in C/GCC cpp a multi-line `/* ... * /` started on a directive line
   *  continues the same directive onto the following logical lines */
  inBlockEnd: boolean;
}

/**
 * C Translation Phase 2: splice trailing `\` + newline before comment or
 * directive scanning (2026-12-11 nit-1). Handles `/* banner \` + `* / #if 0`,
 * `/\` + `* c` + `* / #else`, `// comment \` + `#if 0`, and `#el\` + `se`
 * identically to GCC's preprocessor.
 */
function spliceLogicalLines(lines: readonly string[]): LogicalLine[] {
  const out: LogicalLine[] = [];
  let i = 0;
  while (i < lines.length) {
    const start = i;
    let raw = lines[i];
    const lineOffsets: number[] = [];
    while (raw.endsWith('\\') && i + 1 < lines.length) {
      raw = raw.slice(0, -1);
      lineOffsets.push(raw.length);
      i++;
      raw += lines[i];
    }
    out.push({ start, end: i, raw, lineOffsets });
    i++;
  }
  return out;
}

/** Map a character offset in a spliced LogicalLine back to its 0-based physical line. */
function physLineAt(log: LogicalLine, offset: number): number {
  let line = log.start;
  for (const off of log.lineOffsets) {
    if (offset >= off) line++;
    else break;
  }
  return line;
}

/**
 * Per-logical-line Phase 3 scan with cross-line state for block comments.
 * String and character literals are honored (backslash escapes) and end with
 * the logical line. A logical line whose first significant character is `#` is
 * a directive line; comments on it are replaced by one space (cpp passes
 * `# note` through, `# if` after a comment is a directive).
 */
function scanLogicalLines(lines: readonly string[]): ScannedLine[] {
  const logical = spliceLogicalLines(lines);
  const out: ScannedLine[] = [];
  let inBlock = false;
  let blockHadCode = false;
  for (const log of logical) {
    const raw = log.raw;
    let code = '';
    let directive = false;
    let hashLine = log.start;
    // a logical line continuing a multi-line block comment that started AFTER
    // code (e.g. `foo /* c\n*/ #else`) is NOT at the start of a logical line,
    // so `#` on it can never begin a directive (2026-12-10 P3-3). A pure
    // leading banner `/* ...\n*/ #if 0` has `blockHadCode === false` and still
    // recognizes `#if 0`.
    let decided: boolean = inBlock && blockHadCode;
    let pendingSpace = false; // a finished comment span owes the code one space
    let i = 0;
    while (i < raw.length) {
      const c = raw[i];
      if (inBlock) {
        const close = raw.indexOf('*/', i);
        pendingSpace = true;
        if (close === -1) {
          i = raw.length;
        } else {
          i = close + 2;
          inBlock = false;
          blockHadCode = false;
        }
        continue;
      }
      const two = raw.slice(i, i + 2);
      if (two === '/*') {
        pendingSpace = true;
        inBlock = true;
        blockHadCode = decided;
        i += 2;
        continue;
      }
      if (two === '//') {
        pendingSpace = true;
        i = raw.length;
        continue;
      }
      if (c === '"' || c === "'") {
        if (pendingSpace) {
          code += ' ';
          pendingSpace = false;
        }
        decided = true;
        code += c;
        i++;
        while (i < raw.length) {
          const ch = raw[i];
          code += ch;
          i++;
          if (ch === '\\') {
            if (i < raw.length) {
              code += raw[i];
              i++;
            }
          } else if (ch === c) {
            break;
          }
        }
        // an unterminated literal ends with the logical line
        continue;
      }
      if (/\s/.test(c)) {
        if (pendingSpace) {
          code += ' ';
          pendingSpace = false;
        }
        code += c;
        i++;
        continue;
      }
      if (!decided) {
        if (c === '#') {
          decided = true;
          directive = true;
          hashLine = physLineAt(log, i);
          if (pendingSpace) {
            code += ' ';
            pendingSpace = false;
          }
          code += '#';
          i++;
          continue;
        }
        decided = true;
      }
      if (pendingSpace) {
        code += ' ';
        pendingSpace = false;
      }
      code += c;
      i++;
    }
    out.push({ code, directive, hashLine, start: log.start, end: log.end, inBlockEnd: inBlock });
  }
  return out;
}

// ---- branch state machine --------------------------------------------------

interface Branch {
  line: number;
  end: number;
  status: 'active' | 'inactive' | 'unknown';
}

type FrameState =
  | 'inherited-inactive'
  | 'inherited-unknown'
  | 'pending-false'
  | 'pending-unknown'
  | 'decided';

interface Frame {
  state: FrameState;
  branches: Branch[];
}

/**
 * Line ranges of preprocessor branches that are DEFINITELY not selected.
 * Regions are ascending and non-overlapping; unsure conditions (unknown
 * macros, function-like macros, opaque sources, syntax errors) yield no
 * region at all, and groups nested inside a dead branch are skipped — they
 * are already covered by the outer region.
 */
export function asmInactiveRegions(text: string, macros: AsmMacroSource): InactiveRegion[] {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r\n|\n|\r/);
  const ctx: EvalCtx = { table: new Map<string, Macro>(), tainted: macros.opaque === true };

  // command line: every -D first, then every -U — the makefile recipe order,
  // so an -U always beats a same-name -D
  for (const rawDef of macros.defs) {
    let entry = rawDef.trim();
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?(?:=(.*))?$/.exec(entry);
    if (m) {
      ctx.table.set(m[1], m[2] !== undefined ? { kind: 'fn' } : { kind: 'obj', body: m[3] ?? '1' });
    } else {
      const id = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(entry);
      if (id) ctx.table.set(id[1], { kind: 'unknown' });
      else ctx.tainted = true; // unrecognizable spelling: trust nothing
    }
  }
  for (const rawUndef of macros.undefs) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(rawUndef.trim());
    if (m) ctx.table.set(m[1], UNDEF);
  }

  // An opaque source means a header is read BEFORE this file and AFTER the
  // command line: the generated assembler recipe puts -include after every
  // -D/-U, so by the same rule as an in-file #include nothing the command
  // line established can be trusted — the whole file lies "after an include".
  // (A free-text -include / -imacros is emitted last, same conclusion.)
  if (macros.opaque === true) ctx.table.clear();

  const phys = scanLogicalLines(lines);
  const stack: Frame[] = [];
  const out: InactiveRegion[] = [];
  const lastLine = lines.length - 1;

  const cur = (): 'active' | 'inactive' | 'unknown' => {
    const f = stack[stack.length - 1];
    return f ? f.branches[f.branches.length - 1].status : 'active';
  };

  const closeFrame = (f: Frame): void => {
    // inherited groups are already covered by the outer inactive region
    if (f.state === 'inherited-inactive' || f.state === 'inherited-unknown') return;
    for (const b of f.branches) {
      if (b.status === 'inactive') out.push({ start: b.line, end: Math.max(b.line, b.end) });
    }
  };

  const condOf = (kind: string, rest: string): Tri => {
    if (kind === 'if' || kind === 'elif') return evalIfExpr(ctx, rest);
    return evalIfdefLike(ctx, rest, kind === 'ifndef' || kind === 'elifndef');
  };

  let i = 0;
  while (i < phys.length) {
    const p = phys[i];
    if (!p.directive) {
      i++;
      continue;
    }
    // backslash continuations were already spliced in Phase 2; here we only
    // join multi-line block comments started on the directive line (by one space)
    let text = p.code;
    let last = i;
    while (phys[last].inBlockEnd && last + 1 < phys.length) {
      last++;
      text += ' ' + phys[last].code;
    }
    const dirStart = p.hashLine;
    const dirEnd = phys[last].end;
    const after = text.slice(text.indexOf('#') + 1);
    const nameM = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
    const name = nameM ? nameM[1] : '';
    const rest = nameM ? after.slice(nameM[0].length) : '';

    if (name === 'if' || name === 'ifdef' || name === 'ifndef') {
      const outer = cur();
      let state: FrameState;
      let status: Branch['status'];
      if (outer === 'inactive') {
        state = 'inherited-inactive';
        status = 'inactive'; // nested inside a dead branch: never evaluated
      } else if (outer === 'unknown') {
        state = 'inherited-unknown';
        status = 'unknown';
      } else {
        const v = condOf(name, rest);
        if (v === 'yes') {
          state = 'decided';
          status = 'active';
        } else if (v === 'no') {
          state = 'pending-false';
          status = 'inactive';
        } else {
          state = 'pending-unknown';
          status = 'unknown';
        }
      }
      stack.push({ state, branches: [{ line: dirStart, end: dirEnd, status }] });
    } else if (name === 'elif' || name === 'elifdef' || name === 'elifndef' || name === 'else') {
      const f = stack[stack.length - 1];
      if (f) {
        const prev = f.branches[f.branches.length - 1];
        prev.end = Math.max(prev.end, dirStart - 1);
        let status: Branch['status'];
        if (f.state === 'inherited-inactive' || f.state === 'inherited-unknown') {
          status = prev.status; // the outer level already decided this group
        } else if (f.state === 'decided') {
          status = 'inactive'; // a branch was taken — everything after is dead
        } else if (f.state === 'pending-unknown') {
          status = 'unknown';
        } else if (name === 'else') {
          f.state = 'decided';
          status = 'active'; // every condition failed: #else must be taken
        } else {
          const v = condOf(name, rest);
          if (v === 'yes') {
            f.state = 'decided';
            status = 'active';
          } else if (v === 'no') {
            status = 'inactive';
          } else {
            f.state = 'pending-unknown';
            status = 'unknown';
          }
        }
        f.branches.push({ line: dirStart, end: dirEnd, status });
      }
    } else if (name === 'endif') {
      const f = stack.pop();
      if (f) {
        const prev = f.branches[f.branches.length - 1];
        prev.end = Math.max(prev.end, dirStart - 1);
        closeFrame(f);
      }
    } else if (name === 'define' || name === 'undef') {
      // directives inside dead branches never happen; inside unknown branches
      // they MIGHT, so the macro degrades to unknown unless every possible
      // outcome agrees
      const c = cur();
      if (c !== 'inactive') {
        if (name === 'define') {
          const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?(.*)$/.exec(rest);
          if (m) {
            const isFn = m[2] !== undefined;
            const body = (m[3] ?? '').trim();
            if (c === 'active') {
              ctx.table.set(m[1], isFn ? { kind: 'fn' } : { kind: 'obj', body });
            } else {
              const e = ctx.table.get(m[1]);
              const same = !!e && (isFn ? e.kind === 'fn' : e.kind === 'obj' && e.body === body);
              if (!same) ctx.table.set(m[1], { kind: 'unknown' });
            }
          }
        } else {
          const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
          if (m) {
            if (c === 'active') {
              ctx.table.set(m[1], UNDEF);
            } else {
              const e = ctx.table.get(m[1]);
              if (e && (e.kind === 'fn' || e.kind === 'obj')) ctx.table.set(m[1], { kind: 'unknown' });
            }
          }
        }
      }
    } else if (name === 'include' || name === 'include_next' || name === 'import') {
      // A header can define, undefine or redefine anything, and headers are
      // never read — so from this line on NOTHING stays known (2026-12-12
      // user ruling): every -D meaning and every earlier in-file #define a
      // header might have overridden degrades to unknown, and so does an
      // explicitly undefined name (a header may bring it back). Only a
      // #define / #undef AFTER this line makes a macro known again. The
      // previous rule kept the known meanings readable after an #include,
      // which dimmed a LIVE branch as soon as a header redefined one of
      // them. Inside a dead branch cpp never processes the include, so the
      // table is left alone there; inside a merely UNKNOWN branch the header
      // may be processed, so it counts.
      if (cur() !== 'inactive') {
        ctx.tainted = true;
        ctx.table.clear();
      }
    }
    i = last + 1;
  }

  // unclosed groups end with the file
  while (stack.length) {
    const f = stack.pop()!;
    f.branches[f.branches.length - 1].end = lastLine;
    closeFrame(f);
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}
