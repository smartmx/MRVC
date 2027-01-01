/**
 * Post-build FLASH / RAM usage calculation and build-to-build delta tracking
 * (pure Node, zero vscode imports — shared by the VS Code extension status bar
 * and MCP `mrvc_build`).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { Cproject, foldPathOnPlatform } from './cproject';
import { convertLogicToFullPath } from './macros';

export interface LinkerMemoryRegion {
  name: string;
  attrs: string;
  origin: number;
  length: number;
  kind: 'flash' | 'ram' | 'other';
}

export interface LinkerMemoryTotals {
  flashTotal?: number;
  ramTotal?: number;
  regions: LinkerMemoryRegion[];
}

export interface SizeMetrics {
  text: number;
  data: number;
  bss: number;
  flashUsed: number;
  ramUsed: number;
}

export interface MemoryUsageReport extends SizeMetrics {
  projectName: string;
  configName: string;
  elfPath: string;
  linkerScript?: string;
  flashTotal?: number;
  ramTotal?: number;
  flashPct?: number;
  ramPct?: number;
  flashDelta?: number;
  ramDelta?: number;
  textDelta?: number;
  dataDelta?: number;
  bssDelta?: number;
}

/** Normalize an artifact extension consistently (`".axf"` / `" axf "` -> `"axf"`, empty -> `"elf"`). */
export function normalizeArtifactExtension(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/^\.+/, '') || 'elf';
}

/** Evaluate a linker-script numeric expression including parentheses, hex,
 *  unit suffixes (`K`/`KB`/`M`/`MB`/`G`/`GB`), unary `+/-/~ /!`, arithmetic
 *  (`+ - * / %`), shifts (`<< >>`), bitwise (`& ^ |`), comparisons, logical
 *  `&& ||`, and ternary `cond ? a : b` (e.g. `256K`, `0x40000`, `(1 << 20)`,
 *  `1 ? 256K : 128K`, `(448K-256)`, `(0x200C0000+512+256)` — R21-nit-4). */
export function parseLinkerNumber(raw: string): number | undefined {
  const s = raw.replace(/\s+/g, '');
  if (!s) return undefined;
  let pos = 0;

  const toBigInt = (n: number): bigint | undefined => {
    const t = Math.trunc(n);
    if (!Number.isFinite(t) || !Number.isSafeInteger(t)) return undefined;
    return BigInt(t);
  };
  const fromBigInt = (b: bigint): number | undefined => {
    const n = Number(b);
    return Number.isFinite(n) ? n : undefined;
  };

  const parseAtom = (): number | undefined => {
    if (pos >= s.length) return undefined;
    if (s[pos] === '+') {
      pos++;
      return parseAtom();
    }
    if (s[pos] === '-') {
      pos++;
      const v = parseAtom();
      return v === undefined ? undefined : -v;
    }
    if (s[pos] === '~') {
      pos++;
      const v = parseAtom();
      if (v === undefined) return undefined;
      const b = toBigInt(v);
      return b === undefined ? undefined : fromBigInt(~b);
    }
    if (s[pos] === '!') {
      pos++;
      const v = parseAtom();
      return v === undefined ? undefined : v === 0 ? 1 : 0;
    }
    if (s[pos] === '(') {
      pos++;
      const v = parseTernary();
      if (v === undefined || s[pos] !== ')') return undefined;
      pos++;
      return v;
    }
    const rest = s.slice(pos);
    const m = rest.match(/^(0x[0-9a-fA-F]+|\d+)(KB|K|MB|M|GB|G)?/i);
    if (!m) return undefined;
    pos += m[0].length;
    // R22-nit-19: match GNU ld integer literal base semantics (0x hex, leading-0
    // octal rejecting 8/9 digits, otherwise decimal).
    const lit = m[1];
    let base: number;
    if (lit.toLowerCase().startsWith('0x')) {
      base = parseInt(lit.slice(2), 16);
    } else if (lit.length > 1 && lit[0] === '0') {
      if (!/^0[0-7]+$/.test(lit)) return undefined;
      base = parseInt(lit, 8);
    } else {
      base = parseInt(lit, 10);
    }
    if (!Number.isFinite(base)) return undefined;
    const unit = (m[2] ?? '').toUpperCase();
    const mult =
      unit === 'K' || unit === 'KB'
        ? 1024
        : unit === 'M' || unit === 'MB'
          ? 1024 * 1024
          : unit === 'G' || unit === 'GB'
            ? 1024 * 1024 * 1024
            : 1;
    return base * mult;
  };

  const parseMulDiv = (): number | undefined => {
    let acc = parseAtom();
    if (acc === undefined) return undefined;
    while (pos < s.length && (s[pos] === '*' || s[pos] === '/' || s[pos] === '%')) {
      const op = s[pos++];
      const rhs = parseAtom();
      if (rhs === undefined) return undefined;
      if (op === '*') acc *= rhs;
      else if (op === '/') {
        if (rhs === 0) return undefined;
        acc = Math.trunc(acc / rhs);
      } else {
        if (rhs === 0) return undefined;
        acc = Math.trunc(acc) % Math.trunc(rhs);
      }
    }
    return acc;
  };

  const parseAddSub = (): number | undefined => {
    let acc = parseMulDiv();
    if (acc === undefined) return undefined;
    while (pos < s.length && (s[pos] === '+' || s[pos] === '-')) {
      const op = s[pos++];
      const rhs = parseMulDiv();
      if (rhs === undefined) return undefined;
      acc = op === '+' ? acc + rhs : acc - rhs;
    }
    return acc;
  };

  const parseShift = (): number | undefined => {
    let acc = parseAddSub();
    if (acc === undefined) return undefined;
    while (pos + 1 < s.length && ((s[pos] === '<' && s[pos + 1] === '<') || (s[pos] === '>' && s[pos + 1] === '>'))) {
      const op = s.slice(pos, pos + 2);
      pos += 2;
      const rhs = parseAddSub();
      if (rhs === undefined || !Number.isInteger(rhs) || rhs < 0 || rhs > 52) return undefined;
      const a = toBigInt(acc);
      if (a === undefined) return undefined;
      const shifted = op === '<<' ? a << BigInt(rhs) : a >> BigInt(rhs);
      const next = fromBigInt(shifted);
      if (next === undefined) return undefined;
      acc = next;
    }
    return acc;
  };

  const parseRelational = (): number | undefined => {
    let acc = parseShift();
    if (acc === undefined) return undefined;
    while (pos < s.length) {
      if (s[pos] === '<' && s[pos + 1] === '=') {
        pos += 2;
        const rhs = parseShift();
        if (rhs === undefined) return undefined;
        acc = acc <= rhs ? 1 : 0;
      } else if (s[pos] === '>' && s[pos + 1] === '=') {
        pos += 2;
        const rhs = parseShift();
        if (rhs === undefined) return undefined;
        acc = acc >= rhs ? 1 : 0;
      } else if (s[pos] === '<' && s[pos + 1] !== '<') {
        pos++;
        const rhs = parseShift();
        if (rhs === undefined) return undefined;
        acc = acc < rhs ? 1 : 0;
      } else if (s[pos] === '>' && s[pos + 1] !== '>') {
        pos++;
        const rhs = parseShift();
        if (rhs === undefined) return undefined;
        acc = acc > rhs ? 1 : 0;
      } else {
        break;
      }
    }
    return acc;
  };

  const parseEquality = (): number | undefined => {
    let acc = parseRelational();
    if (acc === undefined) return undefined;
    while (pos + 1 < s.length && ((s[pos] === '=' && s[pos + 1] === '=') || (s[pos] === '!' && s[pos + 1] === '='))) {
      const op = s.slice(pos, pos + 2);
      pos += 2;
      const rhs = parseRelational();
      if (rhs === undefined) return undefined;
      acc = (op === '==' ? acc === rhs : acc !== rhs) ? 1 : 0;
    }
    return acc;
  };

  const parseBitAnd = (): number | undefined => {
    let acc = parseEquality();
    if (acc === undefined) return undefined;
    while (pos < s.length && s[pos] === '&' && s[pos + 1] !== '&') {
      pos++;
      const rhs = parseEquality();
      if (rhs === undefined) return undefined;
      const a = toBigInt(acc);
      const b = toBigInt(rhs);
      if (a === undefined || b === undefined) return undefined;
      const next = fromBigInt(a & b);
      if (next === undefined) return undefined;
      acc = next;
    }
    return acc;
  };

  const parseBitXor = (): number | undefined => {
    let acc = parseBitAnd();
    if (acc === undefined) return undefined;
    while (pos < s.length && s[pos] === '^') {
      pos++;
      const rhs = parseBitAnd();
      if (rhs === undefined) return undefined;
      const a = toBigInt(acc);
      const b = toBigInt(rhs);
      if (a === undefined || b === undefined) return undefined;
      const next = fromBigInt(a ^ b);
      if (next === undefined) return undefined;
      acc = next;
    }
    return acc;
  };

  const parseBitOr = (): number | undefined => {
    let acc = parseBitXor();
    if (acc === undefined) return undefined;
    while (pos < s.length && s[pos] === '|' && s[pos + 1] !== '|') {
      pos++;
      const rhs = parseBitXor();
      if (rhs === undefined) return undefined;
      const a = toBigInt(acc);
      const b = toBigInt(rhs);
      if (a === undefined || b === undefined) return undefined;
      const next = fromBigInt(a | b);
      if (next === undefined) return undefined;
      acc = next;
    }
    return acc;
  };

  const parseLogicalAnd = (): number | undefined => {
    let acc = parseBitOr();
    if (acc === undefined) return undefined;
    while (pos + 1 < s.length && s[pos] === '&' && s[pos + 1] === '&') {
      pos += 2;
      const rhs = parseBitOr();
      if (rhs === undefined) return undefined;
      acc = acc !== 0 && rhs !== 0 ? 1 : 0;
    }
    return acc;
  };

  const parseLogicalOr = (): number | undefined => {
    let acc = parseLogicalAnd();
    if (acc === undefined) return undefined;
    while (pos + 1 < s.length && s[pos] === '|' && s[pos + 1] === '|') {
      pos += 2;
      const rhs = parseLogicalAnd();
      if (rhs === undefined) return undefined;
      acc = acc !== 0 || rhs !== 0 ? 1 : 0;
    }
    return acc;
  };

  const parseTernary = (): number | undefined => {
    const cond = parseLogicalOr();
    if (cond === undefined) return undefined;
    if (pos < s.length && s[pos] === '?') {
      pos++;
      const whenTrue = parseTernary();
      if (whenTrue === undefined || s[pos] !== ':') return undefined;
      pos++;
      const whenFalse = parseTernary();
      if (whenFalse === undefined) return undefined;
      return cond !== 0 ? whenTrue : whenFalse;
    }
    return cond;
  };

  const value = parseTernary();
  if (value === undefined || pos !== s.length || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

const LINKER_EXPR_OP_CHARS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '<', '>', '=', '!', '?', ':', '~']);

/** Extract one linker-script numeric expression starting right after `=`.
 *  Stops at `,`, `;`, top-level non-ternary `:`, or a newline after a complete
 *  operand (unless continued by an open parenthesis or binary operator) so an
 *  adjacent or unrecognized region header on the next line can never bleed into
 *  LENGTH while preserving ternary `a ? b : c`, bitwise/shift ops, and
 *  same-line syntax validation (R20-P3-11, R21-nit-3, R21-nit-4). */
function extractLinkerExpr(rhs: string, startIdx: number): string {
  let i = startIdx;
  let depth = 0;
  let ternaryDepth = 0;
  let hasToken = false;
  let lastOp = false;
  let out = '';
  while (i < rhs.length) {
    const ch = rhs[i];
    if (ch === ';' || (ch === ',' && depth === 0)) break;
    if (ch === ':') {
      if (depth === 0 && ternaryDepth === 0) break;
      if (ternaryDepth > 0) ternaryDepth--;
      lastOp = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '?') {
      ternaryDepth++;
      lastOp = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (depth === 0 && hasToken && !lastOp) {
        let j = i + 1;
        while (j < rhs.length && (rhs[j] === ' ' || rhs[j] === '\t' || rhs[j] === '\r' || rhs[j] === '\n')) j++;
        const nextCh = rhs[j];
        if (!nextCh || !LINKER_EXPR_OP_CHARS.has(nextCh) || (nextCh === ':' && ternaryDepth === 0)) break;
      }
      out += ' ';
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
      hasToken = true;
      lastOp = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) break;
      depth--;
      lastOp = false;
      out += ch;
      i++;
      continue;
    }
    if (LINKER_EXPR_OP_CHARS.has(ch)) {
      lastOp = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      // GNU ld makes the comma between origin_spec and length_spec optional:
      // `ORIGIN = 0x08000000 LENGTH = 64K` on ONE line must stop the ORIGIN
      // expression at the next keyword assignment (otherwise LENGTH is
      // swallowed and ORIGIN parses as 0).
      if (depth === 0 && hasToken && !lastOp && /^[ \t]+(?:ORIGIN|org|o|LENGTH|len|l)\s*=/.test(rhs.slice(i))) break;
      out += ch;
      i++;
      continue;
    }
    hasToken = true;
    lastOp = false;
    out += ch;
    i++;
  }
  return out.trim();
}

/** Parse GNU ld `MEMORY { ... }` regions from linker script text. */
export function parseLinkerMemoryRegions(ldText: string): LinkerMemoryTotals {
  // Strip /* ... */ block comments and // line comments
  const stripped = ldText.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\r\n]*/g, '');
  const regions: LinkerMemoryRegion[] = [];
  const memRe = /\bMEMORY\s*\{([\s\S]*?)\}/gi;
  let mm: RegExpExecArray | null;
  while ((mm = memRe.exec(stripped)) !== null) {
    const body = mm[1];
    // Region headers are `<name> [(attrs)] :` followed by GNU ld's case-sensitive
    // ORIGIN/org/o or LENGTH/len/l keyword (the lookahead keeps ternary `a ? b : c`
    // expressions from being mistaken for region names). Supports GNU ld legal
    // unquoted names (including `. $ + - / : = , ~ [ ] \`) and quoted `"..."`
    // names while rejecting digit-leading or disallowed punctuation (R20-P3-11, R21-nit-3).
    // R22-P3-1: keep `,` in the leading separator class so comma-adjacent multi-region
    // declarations (`LENGTH = 1M,RAM (rwx) : ...`) and leading-comma lines are parsed.
    const headRe =
      /(?:^|[\s,;])(?:"([^"\r\n]+)"|([A-Za-z_.$~\/[\]\\][^ \t\r\n{}|*?";()]*?))\s*(?:\(([^)]*)\))?\s*:(?=\s*(?:ORIGIN|org|o|LENGTH|len|l)\s*=)/g;
    const heads: Array<{ name: string; attrs: string; end: number; next: number }> = [];
    let hm: RegExpExecArray | null;
    while ((hm = headRe.exec(body)) !== null) {
      if (heads.length) heads[heads.length - 1].next = hm.index;
      heads.push({
        name: hm[1] ?? hm[2],
        attrs: (hm[3] ?? '').toLowerCase(),
        end: headRe.lastIndex,
        next: body.length,
      });
    }
    for (const h of heads) {
      const rhs = body.slice(h.end, h.next);
      const orgKw = rhs.match(/(?:^|[\s,;])(?:ORIGIN|org|o)\s*=/);
      const lenKw = rhs.match(/(?:^|[\s,;])(?:LENGTH|len|l)\s*=/);
      if (!lenKw || lenKw.index === undefined) continue;
      const orgExpr = orgKw && orgKw.index !== undefined ? extractLinkerExpr(rhs, orgKw.index + orgKw[0].length) : '';
      const lenExpr = extractLinkerExpr(rhs, lenKw.index + lenKw[0].length);
      const origin = orgExpr ? (parseLinkerNumber(orgExpr) ?? 0) : 0;
      const length = parseLinkerNumber(lenExpr);
      if (length === undefined || length <= 0) continue;
      const name = h.name;
      const attrs = h.attrs;
      const upper = name.toUpperCase();
      let kind: 'flash' | 'ram' | 'other' = 'other';
      // Check RAM/SRAM/DTCM/ITCM BEFORE FLASH/ROM/CODE so regions like
      // CH32H417's `RAM_CODE` (executable SRAM) are never misclassified as FLASH.
      if (/RAM|SRAM|DTCM|ITCM/.test(upper)) kind = 'ram';
      else if (/FLASH|ROM|CODE/.test(upper)) kind = 'flash';
      else if (attrs.includes('w')) kind = 'ram';
      else if (attrs.includes('x') || attrs.includes('r')) kind = 'flash';
      regions.push({ name, attrs, origin, length, kind });
    }
  }
  const flashSum = regions.filter((r) => r.kind === 'flash').reduce((a, r) => a + r.length, 0);
  const ramSum = regions.filter((r) => r.kind === 'ram').reduce((a, r) => a + r.length, 0);
  return {
    flashTotal: flashSum > 0 ? flashSum : undefined,
    ramTotal: ramSum > 0 ? ramSum : undefined,
    regions,
  };
}

/** Parse GNU `size` Berkeley-format table (`text data bss dec hex filename`).
 *  Scans all Berkeley tables in `text` so a pre-build step's stale size table
 *  never shadows the final build's output: prefers the LAST table whose
 *  filename matches `expectedFilename`, otherwise returns the LAST table. */
export function parseSizeOutput(text: string, expectedFilename?: string): SizeMetrics | undefined {
  const lines = text.split(/\r?\n/);
  const wantedBase = expectedFilename ? path.basename(expectedFilename).toLowerCase() : '';
  let lastAny: SizeMetrics | undefined;
  let lastMatched: SizeMetrics | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*text\s+data\s+bss\s+dec\s+hex\s+filename\b/i.test(lines[i])) {
      // Scan every row of this Berkeley table: `size` prints one row per file
      // (a table for several ELFs lists them contiguously) and the expected
      // artifact may not be the first row.
      let rowsSeen = 0;
      for (let j = i + 1; j < lines.length; j++) {
        const m = lines[j].trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+[0-9a-fA-F]+\s+(.+)$/);
        if (!m) {
          if (rowsSeen > 0) break; // end of this table
          if (j - i > 4) break; // tolerate only a few stray lines before the first row
          continue;
        }
        rowsSeen++;
        const textSz = Number(m[1]);
        const dataSz = Number(m[2]);
        const bssSz = Number(m[3]);
        const entry: SizeMetrics = {
          text: textSz,
          data: dataSz,
          bss: bssSz,
          flashUsed: textSz + dataSz,
          ramUsed: dataSz + bssSz,
        };
        lastAny = entry;
        if (wantedBase) {
          const rowFile = m[5].trim().replace(/^["']|["']$/g, '');
          const rowBase = path.basename(rowFile.replace(/\\/g, '/')).toLowerCase();
          if (rowBase === wantedBase) lastMatched = entry;
        }
      }
    }
  }
  return lastMatched ?? lastAny;
}

/** Resolve the active configuration's primary linker script (`.ld`) on disk. */
export function resolveLinkerScriptPath(cp: Cproject): string | undefined {
  const keys = cp.isCpp
    ? ['cpp.linker.scriptfile', 'c.linker.scriptfile']
    : ['c.linker.scriptfile', 'cpp.linker.scriptfile'];
  const rawList = keys.flatMap((k) => cp.listOption(k).values);
  const buildDir = path.join(cp.projectRoot, cp.configName);
  for (const raw of rawList) {
    const cleaned = raw.trim().replace(/^["']|["']$/g, '');
    if (!cleaned) continue;
    const expanded = convertLogicToFullPath(cp.projectRoot, cp.projectName, cleaned, cp.linkedFolders);
    const candidates = expanded
      ? [expanded]
      : path.isAbsolute(cleaned)
        ? [cleaned]
        : [path.resolve(buildDir, cleaned), path.resolve(cp.projectRoot, cleaned)];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
      } catch {
        // ignore unreadable candidate
      }
    }
  }
  return undefined;
}

interface StoredSizeSnapshot extends SizeMetrics {
  updatedAt?: number;
}

/** In-memory cache + disk persistence (`~/.mrvc/memory-snapshots.json`) keyed
 *  by `<foldedRoot>\0<configName>` so deltas survive VS Code restarts and stay
 *  consistent across the extension host and MCP server processes (R16-P3-16 / R17-P3-17). */
const previousSnapshots = new Map<string, StoredSizeSnapshot>();
let lastSnapshotTs = 0;
const activeSnapshotLocks = new Set<string>();
const warnedSnapshotKeys = new Set<string>();
const lastResidualSweepByDir = new Map<string, number>();
let snapshotWarnHandler: ((msg: string) => void) | undefined;
const SLEEP_SAB =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
const LIVE_FOREIGN_STALE_MS = 5 * 60 * 1000;
const REMOTE_HOST_STALE_MS = 30 * 1000;
const RESIDUAL_SWEEP_AGE_MS = 24 * 60 * 60 * 1000;
const RESIDUAL_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Optional hook for observing throttled snapshot persistence warnings (R20-P3-12). */
export function setMemorySnapshotWarnHandler(fn: ((msg: string) => void) | undefined): void {
  snapshotWarnHandler = fn;
}

function warnSnapshotOnce(dedupeKey: string, message: string): void {
  if (warnedSnapshotKeys.has(dedupeKey)) return;
  warnedSnapshotKeys.add(dedupeKey);
  try {
    if (snapshotWarnHandler) snapshotWarnHandler(message);
    else console.warn(message);
  } catch {
    // warning callback must never break builds
  }
}

function nextSnapshotTs(): number {
  const now = Date.now();
  lastSnapshotTs = now > lastSnapshotTs ? now : lastSnapshotTs + 1;
  return lastSnapshotTs;
}

const FUTURE_TS_SKEW_MS = 5000;

function normalizeSnapshotTs(ts: unknown, ceiling: number, strictFuture: boolean): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0;
  // R19-nit-4 / R20-nit-5: any disk timestamp ahead of the local clock (even
  // 0 < skew <= 5 s) is clamped to 0 so clock skew on disk can never override
  // a fresh local build measurement; local monotonic timestamps keep up to 5 s
  // of burst headroom.
  if (strictFuture ? ts > ceiling : ts > ceiling + FUTURE_TS_SKEW_MS) return 0;
  return ts;
}

function pickNewerSnapshot(
  disk: StoredSizeSnapshot | undefined,
  mem: StoredSizeSnapshot | undefined
): StoredSizeSnapshot | undefined {
  if (!disk) return mem;
  if (!mem) return disk;
  const ceiling = Math.max(Date.now(), lastSnapshotTs);
  const dTs = normalizeSnapshotTs(disk.updatedAt, ceiling, true);
  const mTs = normalizeSnapshotTs(mem.updatedAt, ceiling, false);
  // R19-nit-4: break same-ms ties in favor of the incoming/local measurement
  return mTs >= dTs ? mem : disk;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw e;
  }
}

function snapshotKey(projectRoot: string, configName: string): string {
  return `${foldPathOnPlatform(path.resolve(projectRoot))}\0${configName}`;
}

function snapshotStorePath(): string | undefined {
  const override = process.env['MRVC_MEMORY_SNAPSHOT_PATH']?.trim();
  if (override === 'none' || override === 'off') return undefined;
  if (override) return path.resolve(override);
  try {
    return path.join(os.homedir(), '.mrvc', 'memory-snapshots.json');
  } catch {
    return undefined;
  }
}

function readDiskSnapshots(): {
  entries: Record<string, StoredSizeSnapshot>;
  corrupt?: boolean;
  unsafe?: boolean;
  ioError?: boolean;
} {
  const file = snapshotStorePath();
  if (!file) return { entries: {} };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { entries: {} };
    // R19-P3-5: transient I/O / permission errors must NOT be treated as corrupt
    return { entries: {}, ioError: true };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    warnSnapshotOnce(`unsafe:${file}`, `MRVC: memory snapshot persistence disabled — non-regular path: ${file}`);
    return { entries: {}, unsafe: true };
  }
  if (st.size > 1024 * 1024) {
    return { entries: {}, corrupt: true };
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(file, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { entries: {} };
    return { entries: {}, ioError: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { entries: {}, corrupt: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { entries: {}, corrupt: true };
  }
  const entries: Record<string, StoredSizeSnapshot> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (
      v &&
      typeof v === 'object' &&
      typeof (v as StoredSizeSnapshot).text === 'number' &&
      typeof (v as StoredSizeSnapshot).data === 'number' &&
      typeof (v as StoredSizeSnapshot).bss === 'number' &&
      typeof (v as StoredSizeSnapshot).flashUsed === 'number' &&
      typeof (v as StoredSizeSnapshot).ramUsed === 'number'
    ) {
      const raw = v as StoredSizeSnapshot;
      entries[k] = {
        text: raw.text,
        data: raw.data,
        bss: raw.bss,
        flashUsed: raw.flashUsed,
        ramUsed: raw.ramUsed,
        ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
      };
    }
  }
  return { entries };
}

function syncWaitMs(ms: number): void {
  if (ms <= 0) return;
  // R21-P3-6: sleep without 100% CPU busy-spinning when SharedArrayBuffer is available.
  if (SLEEP_SAB) {
    try {
      Atomics.wait(SLEEP_SAB, 0, 0, ms);
      return;
    } catch {
      // fall through to Date.now() backoff on restricted runtimes
    }
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // fallback synchronous backoff
  }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** Restore an accidentally displaced live lockfile without overwriting any new
 *  lock that may have appeared at `lockPath` in the meantime (R20-P3-8 / R4-P3-2 /
 *  R21-nit-6). Uses atomic `linkSync` first, then atomic `COPYFILE_EXCL` fallback
 *  for filesystems without hard links (never non-atomic `lstat -> rename`). If
 *  a third process already occupies `lockPath` (EEXIST), preserve `parked` and
 *  emit a throttled diagnostic warning. */
function restoreDisplacedLock(parked: string, lockPath: string): void {
  try {
    fs.linkSync(parked, lockPath);
    try {
      fs.unlinkSync(parked);
    } catch {
      // best-effort cleanup after link restore
    }
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      warnSnapshotOnce(
        `displaced-lock:${lockPath}`,
        `MRVC: displaced live snapshot lock could not be restored because another lock occupies ${lockPath} (preserved at ${parked})`
      );
      return;
    }
  }
  // R21-nit-6: atomic exclusive fallback on filesystems without hardlink support
  try {
    fs.copyFileSync(parked, lockPath, fs.constants.COPYFILE_EXCL);
    try {
      fs.unlinkSync(parked);
    } catch {
      // best-effort cleanup after COPYFILE_EXCL restore
    }
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      warnSnapshotOnce(
        `displaced-lock:${lockPath}`,
        `MRVC: displaced live snapshot lock could not be restored because another lock occupies ${lockPath} (preserved at ${parked})`
      );
      return;
    }
    warnSnapshotOnce(
      `displaced-lock:${lockPath}`,
      `MRVC: failed to restore displaced live snapshot lock for ${lockPath} (preserved at ${parked})`
    );
  }
}

/** Periodically sweep >24h-old displaced/parked lock residuals (`.reclaim.*` /
 *  `.rel.*`) so rare race leftovers never accumulate indefinitely while recent
 *  files remain available for diagnostics (R21-nit-5). */
function sweepOldLockResiduals(lockPath: string): void {
  const dir = path.dirname(lockPath);
  const dirKey = foldPathOnPlatform(path.resolve(dir));
  const now = Date.now();
  const last = lastResidualSweepByDir.get(dirKey) ?? 0;
  if (now - last < RESIDUAL_SWEEP_INTERVAL_MS) return;
  lastResidualSweepByDir.set(dirKey, now);
  const base = path.basename(lockPath);
  const reclaimPrefix = `${base}.reclaim.`;
  const relPrefix = `${base}.rel.`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(reclaimPrefix) && !name.startsWith(relPrefix)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (now - st.mtimeMs > RESIDUAL_SWEEP_AGE_MS) {
          fs.unlinkSync(full);
        }
      } catch {
        // ignore transient races on residual files
      }
    }
  } catch {
    // best-effort hygiene only
  }
}

function tryReclaimStaleLock(lockPath: string): { status: 'reclaimed' | 'retry' | 'busy' | 'abort'; holder?: string } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (e) {
    return { status: (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'retry' : 'abort' };
  }
  // R19-P3-7: never spin or touch symlink/directory lock paths
  if (st.isSymbolicLink() || !st.isFile()) return { status: 'abort' };

  let raw: string | undefined;
  let ownerPid: number | undefined;
  let ownerHost: string | undefined;
  try {
    raw = fs.readFileSync(lockPath, 'utf-8').trim();
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { pid?: unknown; host?: unknown };
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        ownerPid = parsed.pid;
      }
      if (typeof parsed.host === 'string' && parsed.host.trim()) {
        ownerHost = parsed.host.trim();
      }
    } else if (/^\d+:/.test(raw)) {
      const n = Number(raw.split(':', 1)[0]);
      if (Number.isInteger(n) && n > 0) ownerPid = n;
    }
  } catch {
    // unreadable/partial lock handled by age threshold below
  }

  const holder =
    ownerPid !== undefined ? `pid ${ownerPid}${ownerHost ? ` on ${ownerHost}` : ''}` : undefined;
  const now = Date.now();
  const age = now - st.mtimeMs;
  const isFuture = st.mtimeMs > now + FUTURE_TS_SKEW_MS;
  const resolvedLock = foldPathOnPlatform(path.resolve(lockPath));
  const localHost = os.hostname();

  // R20-P3-7 / R20-P3-9 / R21-P3-5:
  // - Own-PID lock when this process is NOT currently holding `lockPath` -> orphan, reclaim immediately.
  // - Foreign PID on a DIFFERENT host (shared FS) -> cannot probe remotely; reclaim if positive age > 30 s.
  // - Dead foreign PID on this host -> reclaim immediately.
  // - Live foreign PID on this host -> NEVER stolen for future mtime or short age (< 5 min);
  //   ONLY reclaimed after positive age > 5 min (300 s, impossible for a <5 ms snapshot write)
  //   so PID reuse or EPERM-protected system PIDs can never lock out snapshot persistence forever.
  // - Unparsable/legacy lock without a valid PID -> reclaim on future mtime or > 5 s age.
  let stale: boolean;
  let reclaimedLiveExpired = false;
  if (ownerPid !== undefined) {
    // Check remote-host ownership BEFORE local `ownerPid === process.pid` so a
    // live remote process on shared storage whose PID happens to match our
    // local PID is never mistaken for our own orphan lock (R22-nit-12).
    if (ownerHost && localHost && ownerHost !== localHost) {
      stale = age > REMOTE_HOST_STALE_MS;
    } else if (ownerPid === process.pid) {
      stale = !activeSnapshotLocks.has(resolvedLock);
    } else if (!isPidAlive(ownerPid)) {
      stale = true;
    } else if (age > LIVE_FOREIGN_STALE_MS) {
      stale = true;
      reclaimedLiveExpired = true;
    } else {
      stale = false;
    }
  } else {
    stale = isFuture || age > 5000;
  }
  if (!stale) return { status: 'busy', holder };

  // R19-P3-6 / R20-P3-8: atomic rename-before-unlink + post-rename identity
  // verification. If a contender replaced the stale lock with a live lock right
  // before our rename, restore the displaced lock instead of deleting it.
  const parked = `${lockPath}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, parked);
  } catch (e) {
    return { status: (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'retry' : 'busy', holder };
  }

  let confirmedStale = false;
  try {
    const pSt = fs.lstatSync(parked);
    if (!pSt.isSymbolicLink() && pSt.isFile()) {
      const sameIdentity = st.ino === 0 || (pSt.ino === st.ino && pSt.dev === st.dev);
      if (raw !== undefined) {
        const pRaw = fs.readFileSync(parked, 'utf-8').trim();
        confirmedStale = sameIdentity && pRaw === raw;
      } else {
        confirmedStale = sameIdentity && pSt.size === st.size && pSt.mtimeMs === st.mtimeMs;
      }
    }
  } catch {
    confirmedStale = false;
  }

  if (!confirmedStale) {
    restoreDisplacedLock(parked, lockPath);
    return { status: 'busy', holder };
  }

  try {
    fs.unlinkSync(parked);
  } catch {
    // best-effort cleanup of verified stale parked lock
  }
  if (reclaimedLiveExpired) {
    warnSnapshotOnce(
      `reclaimed-live-expired:${lockPath}`,
      `MRVC: reclaimed expired snapshot lock ${lockPath} held >5 min by live ${holder ?? 'process'} (likely PID reuse or protected PID)`
    );
  }
  return { status: 'reclaimed', holder };
}

type LockAcquireResult =
  | { release: () => void }
  | { release: null; reason: 'open-error' | 'write-error' | 'abort' | 'timeout' | 'churn'; detail: string };

function tryCreateSnapshotLockOnce(
  lockPath: string,
  resolvedLock: string,
  nonce: string
):
  | { outcome: 'acquired'; release: () => void }
  | { outcome: 'eexist' }
  | { outcome: 'transient-open-error'; reason: 'open-error'; detail: string }
  | { outcome: 'fatal'; reason: 'open-error' | 'write-error'; detail: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    const payload = JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      nonce,
      createdAt: Date.now(),
    });
    fs.writeFileSync(fd, payload, 'utf-8');
    let ownDev = 0;
    let ownIno = 0;
    try {
      const fst = fs.fstatSync(fd);
      ownDev = fst.dev;
      ownIno = fst.ino;
    } catch {
      // best-effort inode capture
    }
    fs.closeSync(fd);
    fd = undefined;
    activeSnapshotLocks.add(resolvedLock);
    let released = false;
    return {
      outcome: 'acquired',
      release: () => {
        if (released) return;
        released = true;
        // R19-P3-6 / R20-P3-8: verify ownership via nonce (+ inode) and park via
        // atomic rename before unlinking so a successor's lock is never deleted
        // even under a read->unlink TOCTOU race.
        try {
          const st = lstatOrNull(lockPath);
          if (!st || st.isSymbolicLink() || !st.isFile()) return;
          if (ownIno !== 0 && (st.ino !== ownIno || st.dev !== ownDev)) return;
          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { nonce?: unknown };
          if (!cur || cur.nonce !== nonce) return;
          const relParked = `${lockPath}.rel.${process.pid}.${nonce.slice(0, 8)}`;
          try {
            fs.renameSync(lockPath, relParked);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException)?.code;
            if (code !== 'ENOENT') {
              warnSnapshotOnce(
                `release:rename:${lockPath}:${code ?? 'err'}`,
                `MRVC: failed to release snapshot lock ${lockPath} (${code ?? (e instanceof Error ? e.message : String(e))})`
              );
            }
            return;
          }
          let stillOurs = false;
          try {
            const pSt = fs.lstatSync(relParked);
            if (!pSt.isSymbolicLink() && pSt.isFile()) {
              const sameIno = ownIno === 0 || (pSt.ino === ownIno && pSt.dev === ownDev);
              const pCur = JSON.parse(fs.readFileSync(relParked, 'utf-8')) as { nonce?: unknown };
              stillOurs = sameIno && Boolean(pCur && pCur.nonce === nonce);
            }
          } catch {
            stillOurs = false;
          }
          if (stillOurs) {
            try {
              fs.unlinkSync(relParked);
            } catch (e) {
              const code = (e as NodeJS.ErrnoException)?.code;
              if (code !== 'ENOENT') {
                warnSnapshotOnce(
                  `release:unlink:${lockPath}:${code ?? 'err'}`,
                  `MRVC: failed to clean up parked snapshot lock ${relParked} (${code ?? (e instanceof Error ? e.message : String(e))})`
                );
              }
            }
          } else {
            restoreDisplacedLock(relParked, lockPath);
          }
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            warnSnapshotOnce(
              `release:${lockPath}:${code ?? 'err'}`,
              `MRVC: failed to verify/release snapshot lock ${lockPath} (${code ?? (e instanceof Error ? e.message : String(e))})`
            );
          }
        } finally {
          activeSnapshotLocks.delete(resolvedLock);
        }
      },
    };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    // R19-P3-8: if writeFileSync fails after openSync('wx') created the lock
    // file, close the descriptor and unlink our orphan lock immediately.
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
      return { outcome: 'fatal', reason: 'write-error', detail: err?.code ?? err?.message ?? 'write failed' };
    }
    // R19-P3-7: retry on genuine EEXIST. R22-nit-18: also signal a bounded
    // transient retry when Windows delete-pending lock cleanup yields
    // EPERM/EBUSY/EACCES while `lstatOrNull(lockPath)` already sees no file.
    if (err?.code === 'EEXIST') return { outcome: 'eexist' };
    if (
      (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') &&
      lstatOrNull(lockPath) === null
    ) {
      return { outcome: 'transient-open-error', reason: 'open-error', detail: err.code };
    }
    return { outcome: 'fatal', reason: 'open-error', detail: err?.code ?? err?.message ?? 'open failed' };
  }
}

function acquireSnapshotLock(lockPath: string): LockAcquireResult {
  const nonce = randomBytes(8).toString('hex');
  const resolvedLock = foldPathOnPlatform(path.resolve(lockPath));
  // R20-P3-6: 1000 ms contention budget preserves concurrent keys when peers
  // hold the lock 0.45–0.95 s, while non-EEXIST errors and dir/symlink locks
  // still fail immediately in <5 ms.
  const deadline = Date.now() + 1000;
  let churnRetries = 0;
  const MAX_CHURN_RETRIES = 64;
  let transientOpenRetries = 0;
  const MAX_TRANSIENT_OPEN_RETRIES = 3;
  let lastHolder: string | undefined;
  for (;;) {
    const attempt = tryCreateSnapshotLockOnce(lockPath, resolvedLock, nonce);
    if (attempt.outcome === 'acquired') return { release: attempt.release };
    if (attempt.outcome === 'transient-open-error') {
      if (++transientOpenRetries <= MAX_TRANSIENT_OPEN_RETRIES && Date.now() < deadline) {
        if (transientOpenRetries > 1) syncWaitMs(5);
        continue;
      }
      return { release: null, reason: attempt.reason, detail: attempt.detail };
    }
    if (attempt.outcome === 'fatal') return { release: null, reason: attempt.reason, detail: attempt.detail };
    const reclaim = tryReclaimStaleLock(lockPath);
    if (reclaim.holder) lastHolder = reclaim.holder;
    if (reclaim.status === 'abort') {
      return { release: null, reason: 'abort', detail: `non-regular or unreadable lock path ${lockPath}` };
    }
    // R20-P3-10: always enforce deadline and retry cap BEFORE continuing on
    // `reclaimed`/`retry` so external lock churn can never spin unbounded.
    if (Date.now() >= deadline) {
      return {
        release: null,
        reason: 'timeout',
        detail: lastHolder ? `held by ${lastHolder}` : 'lock contention timeout',
      };
    }
    if (reclaim.status === 'reclaimed' || reclaim.status === 'retry') {
      if (++churnRetries > MAX_CHURN_RETRIES) {
        return { release: null, reason: 'churn', detail: `exceeded ${MAX_CHURN_RETRIES} lock churn retries` };
      }
      continue;
    }
    syncWaitMs(10);
  }
}

async function acquireSnapshotLockAsync(lockPath: string): Promise<LockAcquireResult> {
  const nonce = randomBytes(8).toString('hex');
  const resolvedLock = foldPathOnPlatform(path.resolve(lockPath));
  // R21-P3-6: non-blocking async contention loop keeps the full 1000 ms budget
  // (preserving concurrent keys) with zero event-loop stall in extension & MCP.
  const deadline = Date.now() + 1000;
  let churnRetries = 0;
  const MAX_CHURN_RETRIES = 64;
  let transientOpenRetries = 0;
  const MAX_TRANSIENT_OPEN_RETRIES = 3;
  let lastHolder: string | undefined;
  for (;;) {
    const attempt = tryCreateSnapshotLockOnce(lockPath, resolvedLock, nonce);
    if (attempt.outcome === 'acquired') return { release: attempt.release };
    if (attempt.outcome === 'transient-open-error') {
      if (++transientOpenRetries <= MAX_TRANSIENT_OPEN_RETRIES && Date.now() < deadline) {
        if (transientOpenRetries > 1) await sleepAsync(5);
        continue;
      }
      return { release: null, reason: attempt.reason, detail: attempt.detail };
    }
    if (attempt.outcome === 'fatal') return { release: null, reason: attempt.reason, detail: attempt.detail };
    const reclaim = tryReclaimStaleLock(lockPath);
    if (reclaim.holder) lastHolder = reclaim.holder;
    if (reclaim.status === 'abort') {
      return { release: null, reason: 'abort', detail: `non-regular or unreadable lock path ${lockPath}` };
    }
    if (Date.now() >= deadline) {
      return {
        release: null,
        reason: 'timeout',
        detail: lastHolder ? `held by ${lastHolder}` : 'lock contention timeout',
      };
    }
    if (reclaim.status === 'reclaimed' || reclaim.status === 'retry') {
      if (++churnRetries > MAX_CHURN_RETRIES) {
        return { release: null, reason: 'churn', detail: `exceeded ${MAX_CHURN_RETRIES} lock churn retries` };
      }
      continue;
    }
    await sleepAsync(10);
  }
}

/** Back up a corrupt snapshot file to a non-clobbering slot using COPYFILE_EXCL
 *  so existing backups, symlinks, and directories are never overwritten (R20-nit-4). */
function backupCorruptSnapshot(file: string): boolean {
  const candidates: string[] = [`${file}.corrupt`];
  const stamp = Date.now();
  candidates.push(`${file}.corrupt.${stamp}`);
  for (let i = 1; i <= 9; i++) {
    candidates.push(`${file}.corrupt.${stamp}.${i}`);
  }
  for (const dest of candidates) {
    try {
      if (lstatOrNull(dest)) continue;
      fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') continue;
      return false;
    }
  }
  return false;
}

function prepareSnapshotWriteTarget(file: string): boolean {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
      warnSnapshotOnce(
        `mkdir:${dir}`,
        `MRVC: memory snapshot persistence skipped — failed to create directory ${dir} (${code})`
      );
      return false;
    }
  }
  const dirSt = fs.lstatSync(dir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    warnSnapshotOnce(`unsafe-dir:${dir}`, `MRVC: memory snapshot persistence disabled — non-regular directory: ${dir}`);
    return false;
  }
  try {
    const fSt = fs.lstatSync(file);
    if (fSt.isSymbolicLink() || !fSt.isFile()) {
      warnSnapshotOnce(`unsafe:${file}`, `MRVC: memory snapshot persistence disabled — non-regular path: ${file}`);
      return false;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      warnSnapshotOnce(`io:${file}`, `MRVC: memory snapshot persistence skipped — unreadable path: ${file}`);
      return false;
    }
  }
  return true;
}

function warnLockAcquireFailure(file: string, lockPath: string, res: Extract<LockAcquireResult, { release: null }>): void {
  warnSnapshotOnce(
    `lock-${res.reason}:${file}`,
    `MRVC: memory snapshot persistence skipped — could not acquire lock ${lockPath} (${res.reason}: ${res.detail})`
  );
}

function buildMergedSnapshotPayload(
  file: string,
  disk: ReturnType<typeof readDiskSnapshots>,
  key: string,
  metrics: StoredSizeSnapshot
): string | null {
  if (disk.unsafe) return null;
  if (disk.ioError) {
    warnSnapshotOnce(`io:${file}`, `MRVC: memory snapshot persistence skipped — repeated read I/O error: ${file}`);
    return null;
  }
  // R18-P3-12 / R19-nit-3 / R20-nit-4: self-heal corrupted/oversized regular
  // snapshot files ONLY after preserving a non-clobbering backup; if backup
  // fails, bail out without overwriting the corrupt source.
  if (disk.corrupt) {
    if (!backupCorruptSnapshot(file)) {
      warnSnapshotOnce(
        `corrupt-backup:${file}`,
        `MRVC: memory snapshot file is corrupt and backup failed — refusing to overwrite: ${file}`
      );
      return null;
    }
  }
  const merged: Record<string, StoredSizeSnapshot> = { ...disk.entries };
  merged[key] = pickNewerSnapshot(merged[key], metrics) ?? metrics;
  // Cap stored keys to prevent unbounded growth across many temporary workspaces
  const keys = Object.keys(merged);
  if (keys.length > 500) {
    for (const oldKey of keys.slice(0, keys.length - 500)) delete merged[oldKey];
  }
  return JSON.stringify(merged);
}

function writeDiskSnapshot(key: string, metrics: StoredSizeSnapshot): void {
  const file = snapshotStorePath();
  if (!file) return;
  const lockPath = `${file}.lock`;
  let releaseLock: (() => void) | null = null;
  let wroteOk = false;
  try {
    if (!prepareSnapshotWriteTarget(file)) return;
    // R18-P3-12: serialize cross-process read-modify-write via a lockfile
    // so concurrent VS Code / MCP builds never drop each other's snapshot keys.
    const lockRes = acquireSnapshotLock(lockPath);
    if (!lockRes.release) {
      warnLockAcquireFailure(file, lockPath, lockRes);
      return;
    }
    releaseLock = lockRes.release;

    // R19-P3-5: retry brief transient I/O errors (EBUSY/EACCES/EPERM) before
    // skipping write — NEVER treat transient read failures as corrupt JSON.
    let disk = readDiskSnapshots();
    for (let retry = 0; disk.ioError && retry < 2; retry++) {
      syncWaitMs(15);
      disk = readDiskSnapshots();
    }
    const payload = buildMergedSnapshotPayload(file, disk, key, metrics);
    if (payload === null) return;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, 'utf-8');
      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.renameSync(tmp, file);
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
          if (attempt < 3) syncWaitMs(15 * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
      wroteOk = true;
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best-effort cleanup
      }
      const code = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
      warnSnapshotOnce(
        `write:${file}`,
        `MRVC: memory snapshot persistence skipped — failed to write ${file} (${code})`
      );
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
    warnSnapshotOnce(
      `persist:${file}`,
      `MRVC: memory snapshot persistence failed for ${file} (${code})`
    );
  } finally {
    releaseLock?.();
    if (wroteOk) sweepOldLockResiduals(lockPath);
  }
}

async function writeDiskSnapshotAsync(key: string, metrics: StoredSizeSnapshot): Promise<void> {
  const file = snapshotStorePath();
  if (!file) return;
  const lockPath = `${file}.lock`;
  let releaseLock: (() => void) | null = null;
  let wroteOk = false;
  try {
    if (!prepareSnapshotWriteTarget(file)) return;
    const lockRes = await acquireSnapshotLockAsync(lockPath);
    if (!lockRes.release) {
      warnLockAcquireFailure(file, lockPath, lockRes);
      return;
    }
    releaseLock = lockRes.release;

    let disk = readDiskSnapshots();
    for (let retry = 0; disk.ioError && retry < 2; retry++) {
      await sleepAsync(15);
      disk = readDiskSnapshots();
    }
    const payload = buildMergedSnapshotPayload(file, disk, key, metrics);
    if (payload === null) return;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, 'utf-8');
      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.renameSync(tmp, file);
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
          if (attempt < 3) await sleepAsync(15 * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
      wroteOk = true;
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best-effort cleanup
      }
      const code = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
      warnSnapshotOnce(
        `write:${file}`,
        `MRVC: memory snapshot persistence skipped — failed to write ${file} (${code})`
      );
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
    warnSnapshotOnce(
      `persist:${file}`,
      `MRVC: memory snapshot persistence failed for ${file} (${code})`
    );
  } finally {
    releaseLock?.();
    if (wroteOk) sweepOldLockResiduals(lockPath);
  }
}

export function clearMemorySnapshots(): void {
  previousSnapshots.clear();
  warnedSnapshotKeys.clear();
  lastResidualSweepByDir.clear();
  const override = process.env['MRVC_MEMORY_SNAPSHOT_PATH']?.trim();
  if (override && override !== 'none' && override !== 'off') {
    try {
      fs.unlinkSync(path.resolve(override));
    } catch {
      // ignore missing file
    }
  }
}

export function getLastMemorySnapshot(projectRoot: string, configName: string): SizeMetrics | undefined {
  const key = snapshotKey(projectRoot, configName);
  const mem = previousSnapshots.get(key);
  const disk = readDiskSnapshots().entries[key];
  const chosen = pickNewerSnapshot(disk, mem);
  if (chosen) previousSnapshots.set(key, chosen);
  return chosen;
}

/** Primary executable artifact path honoring custom `artifactExtension` (default `elf`). */
export function primaryArtifactPath(cp: Cproject): string {
  const buildDir = path.join(cp.projectRoot, cp.configName);
  const ext = normalizeArtifactExtension(cp.artifactExtension);
  return path.join(buildDir, `${cp.outputPrefix}${cp.targetName}.${ext}`);
}

function computeMemoryReport(opts: {
  cp: Cproject;
  sizeExe?: string;
  buildOutputText?: string;
  recordSnapshot?: boolean;
}): { report: MemoryUsageReport; key: string; stamped?: StoredSizeSnapshot } | undefined {
  const { cp } = opts;
  if (cp.artifactType === 'staticLib') return undefined;
  const elfPath = primaryArtifactPath(cp);
  let metrics = opts.buildOutputText ? parseSizeOutput(opts.buildOutputText, elfPath) : undefined;
  if (!metrics && opts.sizeExe && fs.existsSync(elfPath)) {
    const exeCand =
      process.platform === 'win32' && !opts.sizeExe.toLowerCase().endsWith('.exe')
        ? fs.existsSync(opts.sizeExe + '.exe')
          ? opts.sizeExe + '.exe'
          : opts.sizeExe
        : opts.sizeExe;
    if (fs.existsSync(exeCand)) {
      try {
        const out = execFileSync(exeCand, ['--format=berkeley', elfPath], {
          encoding: 'utf-8',
          timeout: 10000,
          windowsHide: true,
        });
        metrics = parseSizeOutput(out, elfPath);
      } catch {
        // best-effort size invocation
      }
    }
  }
  if (!metrics) return undefined;

  const ldPath = resolveLinkerScriptPath(cp);
  let totals: LinkerMemoryTotals = { regions: [] };
  if (ldPath) {
    try {
      totals = parseLinkerMemoryRegions(fs.readFileSync(ldPath, 'utf-8'));
    } catch {
      // unreadable linker script
    }
  }

  const key = snapshotKey(cp.projectRoot, cp.configName);
  const diskAll = readDiskSnapshots().entries;
  const prev = pickNewerSnapshot(diskAll[key], previousSnapshots.get(key));
  const flashPct = totals.flashTotal ? Number(((metrics.flashUsed / totals.flashTotal) * 100).toFixed(1)) : undefined;
  const ramPct = totals.ramTotal ? Number(((metrics.ramUsed / totals.ramTotal) * 100).toFixed(1)) : undefined;
  const report: MemoryUsageReport = {
    ...metrics,
    projectName: cp.projectName,
    configName: cp.configName,
    elfPath,
    ...(ldPath ? { linkerScript: ldPath } : {}),
    ...(totals.flashTotal !== undefined ? { flashTotal: totals.flashTotal, flashPct } : {}),
    ...(totals.ramTotal !== undefined ? { ramTotal: totals.ramTotal, ramPct } : {}),
    ...(prev
      ? {
          flashDelta: metrics.flashUsed - prev.flashUsed,
          ramDelta: metrics.ramUsed - prev.ramUsed,
          textDelta: metrics.text - prev.text,
          dataDelta: metrics.data - prev.data,
          bssDelta: metrics.bss - prev.bss,
        }
      : {}),
  };
  let stamped: StoredSizeSnapshot | undefined;
  if (opts.recordSnapshot !== false) {
    stamped = { ...metrics, updatedAt: nextSnapshotTs() };
    previousSnapshots.set(key, stamped);
  }
  return { report, key, stamped };
}

/** Measure ELF FLASH/RAM usage, match against `.ld` totals, and record diff vs previous build (synchronous API). */
export function measureBuildMemoryUsage(opts: {
  cp: Cproject;
  sizeExe?: string;
  buildOutputText?: string;
  recordSnapshot?: boolean;
}): MemoryUsageReport | undefined {
  const computed = computeMemoryReport(opts);
  if (!computed) return undefined;
  if (computed.stamped) {
    writeDiskSnapshot(computed.key, computed.stamped);
  }
  return computed.report;
}

/** Non-blocking async variant of `measureBuildMemoryUsage` (R21-P3-6): keeps the
 *  full 1000 ms cross-process lock contention budget without stalling the Node
 *  event loop in the VS Code extension host or MCP server. */
export async function measureBuildMemoryUsageAsync(opts: {
  cp: Cproject;
  sizeExe?: string;
  buildOutputText?: string;
  recordSnapshot?: boolean;
}): Promise<MemoryUsageReport | undefined> {
  const computed = computeMemoryReport(opts);
  if (!computed) return undefined;
  if (computed.stamped) {
    await writeDiskSnapshotAsync(computed.key, computed.stamped);
  }
  return computed.report;
}

export function formatByteDelta(delta: number | undefined): string {
  if (delta === undefined || delta === 0) return '';
  return delta > 0 ? `+${delta} B` : `${delta} B`;
}

function fmtBytesCompact(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

/** Compact single-line text for the VS Code status bar. */
export function formatMemoryStatusBar(r: MemoryUsageReport): string {
  const fDelta = r.flashDelta ? ` (${r.flashDelta > 0 ? '+' : ''}${r.flashDelta}B)` : '';
  const rDelta = r.ramDelta ? ` (${r.ramDelta > 0 ? '+' : ''}${r.ramDelta}B)` : '';
  const fPart = r.flashPct !== undefined ? `Flash ${r.flashPct.toFixed(1)}%${fDelta}` : `Flash ${fmtBytesCompact(r.flashUsed)}${fDelta}`;
  const rPart = r.ramPct !== undefined ? `RAM ${r.ramPct.toFixed(1)}%${rDelta}` : `RAM ${fmtBytesCompact(r.ramUsed)}${rDelta}`;
  return `${fPart} · ${rPart}`;
}

/** Pure task classifier for post-build memory tracking (R16-P3-9 / R16-P3-22). */
export interface BuildTaskMemoryDef {
  type?: string;
  task?: string;
  root?: string;
  configName?: string;
  configIndex?: number;
  recordFile?: string;
}

export type BuildTaskMemoryAction = 'measure' | 'clear' | 'skip';

export function classifyBuildTaskForMemory(def: BuildTaskMemoryDef): BuildTaskMemoryAction {
  const t = def.type ?? '';
  if (!def.root) return 'skip';
  if (t === 'mrvc-clean' || t === 'mrvc-clean-all') return 'clear';
  if (t !== 'mrvc-build' && t !== 'mrvc-build-all') return 'skip';
  const taskLabel = def.task ?? '';
  if (taskLabel === 'MRVC: clean' || taskLabel.startsWith('MRVC: clean ')) return 'clear';
  return 'measure';
}

/** Resolve which configuration index in `configNames` a finished build task
 *  belongs to (R17-P3-10). Prefers `pinnedName = def.configName ?? task[name]`:
 *  - If `pinnedName` is known:
 *    - If `def.configIndex` is in bounds and `configNames[def.configIndex] === pinnedName`, returns `def.configIndex`.
 *    - Otherwise searches `configNames.indexOf(pinnedName)` (survives reordered configs).
 *    - If `pinnedName` no longer exists (renamed/deleted during build), returns `-1` so the live active config is never polluted.
 *  - Without `pinnedName`, falls back to in-bounds `def.configIndex`, else `0`. */
export function resolveConfigIndexForMemory(
  configNames: string[],
  def: Pick<BuildTaskMemoryDef, 'configName' | 'configIndex' | 'task'>
): number {
  if (!configNames.length) return -1;
  const cfgTaskMatch = (def.task ?? '').match(/^MRVC: build \[(.+)\]$/);
  const pinnedName = def.configName || cfgTaskMatch?.[1];
  const idx = typeof def.configIndex === 'number' && Number.isInteger(def.configIndex) ? def.configIndex : undefined;
  if (pinnedName) {
    if (idx !== undefined && idx >= 0 && idx < configNames.length && configNames[idx] === pinnedName) {
      return idx;
    }
    return configNames.indexOf(pinnedName);
  }
  if (idx !== undefined && idx >= 0 && idx < configNames.length) return idx;
  return 0;
}

/** Detailed multi-part summary for tooltips, build output, and notifications. */
export function formatMemorySummary(r: MemoryUsageReport): string {
  const fDelta = formatByteDelta(r.flashDelta);
  const rDelta = formatByteDelta(r.ramDelta);
  const fStr =
    r.flashTotal !== undefined && r.flashPct !== undefined
      ? `FLASH: ${r.flashUsed.toLocaleString()} / ${r.flashTotal.toLocaleString()} B (${r.flashPct.toFixed(1)}%${fDelta ? `, ${fDelta}` : ''})`
      : `FLASH: ${r.flashUsed.toLocaleString()} B${fDelta ? ` (${fDelta})` : ''}`;
  const rStr =
    r.ramTotal !== undefined && r.ramPct !== undefined
      ? `RAM: ${r.ramUsed.toLocaleString()} / ${r.ramTotal.toLocaleString()} B (${r.ramPct.toFixed(1)}%${rDelta ? `, ${rDelta}` : ''})`
      : `RAM: ${r.ramUsed.toLocaleString()} B${rDelta ? ` (${rDelta})` : ''}`;
  return `${fStr}  |  ${rStr}  (text=${r.text}, data=${r.data}, bss=${r.bss})`;
}
