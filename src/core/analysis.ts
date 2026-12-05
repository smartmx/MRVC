/**
 * Post-build static analysis (pure Node) — the open-source equivalent of
 * MRS2's analysis trio:
 *   Static stack usage — MRS2 runs a closed-source parser over the ELF;
 *   MRVC instead compiles with `-fstack-usage` (GCC-native) and aggregates
 *   the per-function `.su` files this module parses.
 *   Function call analysis — MRS2 dumps `-fdump-rtl-expand` files and
 *   converts them with perl/egypt into a dot graph; MRVC parses the same
 *   dump files directly (call sites appear as plain text there; see
 *   parseDumpCalls).
 *
 * A build with `analysisFlags()` emitted into buildDir produces:
 *   <file>.su        one "file:line:col:name TAB size TAB scope" record
 *                    per function
 *   *.NNNr.expand  RTL expand dumps for every C/C++ source (the file name
 *                    carries the source's own suffix and the GCC-version-
 *                    specific pass number; see isExpandDump)
 */

export interface StackRecord {
  /** function name */
  name: string;
  /** static stack bytes for this function itself */
  size: number;
  /** source file the function is defined in */
  file: string;
  line: number;
  /** static (bounds-known) — GCC marks dynamic/unknown frames here */
  isStatic: boolean;
}

export interface CallEdge {
  caller: string;
  callee: string;
}

export interface AnalysisResult {
  stacks: StackRecord[];
  calls: CallEdge[];
  /** functions with dynamic stack frames (alloca / VLA) — bounds unknown */
  dynamic: string[];
  /** sum of own-size over all functions (per-function total, not a
   * worst-case path — MRS2 shows MaxStackSize from its closed-source
   * parser; MRVC reports the comparable per-function sum) */
  totalOwnStack: number;
}

/** parse one GCC .su line: "file:line:col:name TAB size TAB scope" */
export function parseSuLine(line: string): StackRecord | undefined {
  const tab = line.indexOf('\t');
  if (tab <= 0) return undefined;
  const loc = line.slice(0, tab);
  const rest = line.slice(tab + 1);
  const m = loc.match(/^(.*):(\d+):(\d+):(.+)$/);
  if (!m) return undefined;
  const parts = rest.split('\t');
  if (parts.length < 2) return undefined;
  const size = parseInt(parts[0], 10);
  if (!Number.isFinite(size)) return undefined;
  return {
    file: m[1],
    line: parseInt(m[2], 10),
    name: m[4],
    size,
    isStatic: parts[1] === 'static',
  };
}

/** aggregate every .su content into per-function stack records */
export function parseStackUsage(contents: string[]): StackRecord[] {
  const out: StackRecord[] = [];
  const seen = new Set<string>();
  for (const content of contents) {
    for (const line of content.split(/\r?\n/)) {
      const rec = parseSuLine(line);
      if (!rec) continue;
      const key = rec.name + '\x00' + rec.file;
      if (seen.has(key)) continue; // same function compiled in multiple TUs
      seen.add(key);
      out.push(rec);
    }
  }
  out.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
  return out;
}

/** a human-readable report (opened by the Show commands) */
export function stackReport(records: StackRecord[]): string {
  const lines: string[] = [];
  lines.push('# MRVC Static Stack Usage');
  lines.push('');
  lines.push('Per-function static frames from -fstack-usage (build with analysis enabled).');
  lines.push('');
  lines.push('| Function | Size (B) | Static | Location |');
  lines.push('|---|---|---|---|');
  for (const r of records) {
    lines.push('| ' + r.name + ' | ' + r.size + ' | ' + (r.isStatic ? 'yes' : 'dynamic') + ' | ' + r.file + ':' + r.line + ' |');
  }
  const total = records.reduce((n, r) => n + r.size, 0);
  lines.push('');
  lines.push('Functions: ' + records.length + ', total own stack: ' + total + ' bytes.');
  const dyn = records.filter((r) => !r.isStatic);
  if (dyn.length) {
    lines.push('');
    lines.push('Dynamic frames (bounds unknown): ' + dyn.map((r) => r.name).join(', '));
  }
  return lines.join('\r\n') + '\r\n';
}

// RTL dump text markers (plain constants — no pattern literals)
const FUNC_HEADER_MARK = ';; Function ';
const CALL_WORD = 'call';
const QUOTE = '"';

/** word-boundary check for a marker inside a dump line */
function hasWord(line: string, word: string): boolean {
  let idx = line.indexOf(word);
  while (idx !== -1) {
    const before = idx === 0 ? ' ' : line[idx - 1];
    const after = idx + word.length >= line.length ? ' ' : line[idx + word.length];
    const boundaryBefore = !/[A-Za-z0-9_]/.test(before);
    const boundaryAfter = !/[A-Za-z0-9_]/.test(after);
    if (boundaryBefore && boundaryAfter) return true;
    idx = line.indexOf(word, idx + 1);
  }
  return false;
}

function unquote(s: string): string {
  return s.startsWith(QUOTE) && s.endsWith(QUOTE) ? s.slice(1, -1) : s;
}

/**
 * Is this file name a GCC `-fdump-rtl-expand` dump? GCC writes
 * `<source file name>.<pass number>r.expand` — `main.c.191r.expand`,
 * `main.cpp.191r.expand`, `driver.Cxx.205r.expand` — for every C/C++
 * translation unit it compiles.
 *
 * Deliberately NOT keyed on the source suffix (0.3.7 round1 P2.2: a
 * `\.c\.\d+r\.expand` matcher silently ignored every C++ project, because
 * the dump carries the source's own suffix spelling and that set is open —
 * case-variant C++ suffixes, `.cp`, `.c++` ...). Assembly inputs produce no
 * RTL, and no other GCC dump pass is named `expand` with an `r` (RTL) tag —
 * the tree-level one is `...t.expand`. The ONE definition is shared by the
 * extension's report command and the MCP tool so the two cannot drift.
 */
export function isExpandDump(name: string): boolean {
  return /\.\d+r\.expand$/.test(name);
}

/**
 * Extract the call graph from GCC RTL expand dumps. Caller sections start
 * with a ";; Function <name>" header; within a section, lines containing
 * the word "call" (whitespace-bounded) carry the callee.
 *
 * Real GCC (8 / 12 / 15 alike) writes the header as
 * `;; Function main (main, funcdef_no=1, …)` — the demangled name sits
 * before the parenthesised `<mangled>, funcdef_no=|funcid=` bookkeeping.
 * The name is NOT the first token: C++ spells `operator new`,
 * `F::operator()` and `F::operator int` with spaces/parentheses, so the
 * header is split at the LAST ` (` of that marker (round16 #68).
 *
 * Callees resolve the quoted symbol_ref's MANGLED spelling through the
 * dump's own `<function>` headers first, so a C++ member/operator callee
 * carries the same qualified name as its caller section (`NS::G::m`, not
 * the short `m` GCC prints in `<function_decl>`); without a matching
 * header the demangled short name from `<function_decl … NAME>` is used
 * (`_Znwj` → `operator new`), and the quoted name is the fallback
 * (round16 #70 and its follow-up).
 *
 * `seen` may be shared across dumps so merging several TUs does not count
 * a `static inline` edge once per translation unit (round16 #69).
 */
export function parseDumpCalls(dump: string, seen: Set<string> = new Set<string>(), names?: Map<string, string>): CallEdge[] {
  const calls: CallEdge[] = [];
  const functionNames = names ?? (() => {
    const m = new Map<string, string>();
    collectFunctionNames(dump, m);
    return m;
  })();
  let caller = '';
  for (const line of dump.split(/\r?\n/)) {
    if (line.startsWith(FUNC_HEADER_MARK)) {
      caller = parseDumpCaller(line.slice(FUNC_HEADER_MARK.length));
      continue;
    }
    if (!caller) continue;
    // RTL call lines open with "(call ..." — accept any non-alphanumeric
    // boundary around the word so tab-indented lines match too
    if (!hasWord(line, CALL_WORD)) continue;
    const callee = calleeFromLine(line, functionNames);
    if (!callee) continue;
    const key = caller + '\x00' + callee;
    if (seen.has(key)) continue;
    seen.add(key);
    calls.push({ caller, callee });
  }
  return calls;
}

/** split `;; Function <demangled> (<mangled>, funcdef_no=N|funcid=N, …)`
 * into its two names; a bare `;; Function name` header has only the
 * demangled one. */
function headerParts(header: string): { demangled: string; mangled?: string } {
  const bookkeeping = /,\s*(?:funcdef_no|funcdef|funcid)=\d+/.exec(header);
  if (!bookkeeping) return { demangled: header.trim() };
  const before = header.slice(0, bookkeeping.index);
  const open = before.lastIndexOf(' (');
  if (open <= 0) return { demangled: before.trim() };
  const mangled = before.slice(open + 2).trim().replace(/\)$/, '');
  return { demangled: before.slice(0, open).trim(), ...(mangled ? { mangled } : {}) };
}

/** `;; Function <demangled> (<mangled>, funcdef_no=N|funcid=N, …)` → the
 * demangled name; a bare `;; Function name` header keeps the whole text. */
function parseDumpCaller(header: string): string {
  return headerParts(header).demangled;
}

/** mangled → demangled names of every function DEFINED in the dump (its
 * section headers). Inside a section GCC prints only the SHORT demangled
 * name in `<function_decl … NAME>` (`m` for `NS::G::m`, `__conv_op` for a
 * conversion operator), so the quoted symbol_ref's mangled spelling is
 * resolved through this map to give the callee the SAME qualified name its
 * own caller section/.su record uses (round16 #70 follow-up). A function
 * pulled in from a sibling TU resolves through mergeDumpCalls' shared map.
 */
function collectFunctionNames(dump: string, into: Map<string, string>): void {
  for (const line of dump.split(/\r?\n/)) {
    if (!line.startsWith(FUNC_HEADER_MARK)) continue;
    const { demangled, mangled } = headerParts(line.slice(FUNC_HEADER_MARK.length));
    if (mangled) into.set(mangled, demangled);
  }
}

/** demangled NAME from `<function_decl 052c0400 operator new>` on a call
 * line (GCC writes the short name after the node address) */
const FUNCTION_DECL_RE = /<function_decl\s+\S+\s+([^<>]+?)\s*>/;

function calleeFromLine(line: string, functionNames?: Map<string, string>): string | undefined {
  const first = line.indexOf(QUOTE);
  let quoted: string | undefined;
  if (first !== -1) {
    const last = line.indexOf(QUOTE, first + 1);
    if (last !== -1) quoted = unquote(line.slice(first, last + 1));
  }
  // the mangled spelling resolves to the qualified demangled name the
  // function's own header uses (`_ZN2NS1G1mEi` → `NS::G::m`); prefer it
  // over the SHORT <function_decl> name (round16 #70 follow-up)
  if (quoted !== undefined && functionNames) {
    const qualified = functionNames.get(quoted);
    if (qualified) return qualified;
  }
  const decl = FUNCTION_DECL_RE.exec(line);
  if (decl) {
    const name = decl[1].trim();
    if (name) return name;
  }
  return quoted;
}

/** Parse several expand dumps as ONE call graph — the shared `seen` set
 * keeps the dedupe effective across translation units (round16 #69), and
 * the name map spans every dump so a callee defined in a sibling TU still
 * gets its qualified name (round16 #70 follow-up). */
export function mergeDumpCalls(dumps: readonly string[]): CallEdge[] {
  const seen = new Set<string>();
  const names = new Map<string, string>();
  for (const dump of dumps) collectFunctionNames(dump, names);
  const calls: CallEdge[] = [];
  for (const dump of dumps) {
    for (const edge of parseDumpCalls(dump, seen, names)) calls.push(edge);
  }
  return calls;
}

/** render the call edges as a sorted markdown list */
export function callReport(calls: CallEdge[]): string {
  const lines: string[] = [];
  lines.push('# MRVC Function Call Analysis');
  lines.push('');
  lines.push('Caller to callee edges from -fdump-rtl-expand dumps.');
  lines.push('');
  const byCaller = new Map<string, string[]>();
  for (const e of calls) {
    const list = byCaller.get(e.caller) ?? [];
    list.push(e.callee);
    byCaller.set(e.caller, list);
  }
  for (const caller of [...byCaller.keys()].sort()) {
    lines.push('- ' + caller + ' -> ' + byCaller.get(caller)!.sort().join(', '));
  }
  if (!byCaller.size) lines.push('(no call edges found)');
  return lines.join('\r\n') + '\r\n';
}

/** GCC flags that enable both analyses for one compilation */
export function analysisFlags(): string[] {
  return ['-fstack-usage', '-fdump-rtl-expand'];
}
