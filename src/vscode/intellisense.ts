/**
 * Workspace IntelliSense configuration: merge every loaded project's
 * compile commands into `.vscode/compile_commands.json` and point
 * `.vscode/c_cpp_properties.json` at it (cpptools reads per-file entries,
 * so each project keeps its own defines and include paths).
 *
 * Writes are hash-gated: identical content never touches the disk, so the
 * frequent store refreshes (source-file saves) do not restart the
 * IntelliSense engine.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectStore, getInstall, MrsProject } from './projects';
import { Cproject, foldPathOnPlatform } from '../core/cproject';
import { classifySourceExt } from '../core/scan';
import { ToolchainInfo, withRealSuffix } from '../core/toolchain';
import { buildCompileEntries, partitionByReference, contextDatabases, versionAtLeast, picolibcIncludeDir, serializeCompileDb, CompileCommandEntry } from '../core/intellisense';
import { projectIncludeDirs } from '../core/flags';
import { assertContainedMetaFile, resolveContainedMetaDir } from '../core/outputHistory';
import { t } from '../core/i18n';
import {
  stripJsonc,
  matchBracket,
  skipWs,
  indentOf,
  reindent,
  objectProps,
  objectPropsAt,
  arrayElements,
  hadTrailingCommaFn,
  ValueSpan,
} from '../core/jsonc';

const CONFIG_NAME = 'MRVC';

const RENAME_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function assertRegularOrMissing(file: string): void {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`refusing to write linked or non-regular metadata file: ${file}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
  }
}

function writeIfChanged(file: string, content: string): boolean {
  assertRegularOrMissing(file);
  try {
    if (fs.readFileSync(file, 'utf-8') === content) return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
  }
  const prior = fs.lstatSync(file, { throwIfNoEntry: false });
  if (prior) fs.accessSync(file, fs.constants.W_OK);
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', prior ? 0o600 : 0o666);
    try {
      fs.writeFileSync(fd, content, 'utf-8');
      if (prior && process.platform !== 'win32') fs.fchmodSync(fd, prior.mode & 0o777);
    } finally {
      fs.closeSync(fd);
    }
    assertRegularOrMissing(file);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          Atomics.wait(RENAME_SLEEP_BUF, 0, 0, 10);
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure
    }
    throw e;
  }
  return true;
}

type PropsWrite = 'written' | 'unchanged' | 'unreadable';

/** one pending surgical splice over the raw settings text (raw offsets);
 *  `seq` is the push order, kept so that edits at the same offset are applied
 *  in a defined order */
type SpliceEdit = { start: number; end: number; text: string; seq?: number };

const CACHE_PATH_KEY = 'C_Cpp.intelliSenseCachePath';
const CACHE_SIZE_KEY = 'C_Cpp.intelliSenseCacheSize';

/** one workspace-settings key MRVC manages: the value plus the type a hand
 *  edit must keep (a path stays a string, a size stays a number, the
 *  files.associations object stays an object). `removeKeys` asks for keys to
 *  DELETE inside a managed object (plain-JSON files only — a JSONC file
 *  cannot have entries surgically removed without comma/comment surgery, so
 *  there the removal is silently skipped and the caller keeps its entries) */
export interface WorkspaceSettingWrite {
  key: string;
  value: string | number | Record<string, string>;
  kind: 'string' | 'number' | 'object';
  removeKeys?: readonly string[];
  /** the top-level object property that carries `key` in nested form
   *  ('files' for 'files.associations'); undefined = the key is a root
   *  property. Object settings only — a write with `kind` 'string' or
   *  'number' and a `container` is refused as 'unreadable' */
  container?: string;
}

/**
 * Write managed keys into ONE workspace settings.json — preserving
 * everything else exactly like writePropsFile does for c_cpp_properties.json:
 * plain-JSON files (and absent ones) re-serialize whole; JSONC files get a
 * surgical value-span splice so user comments and sibling settings stay
 * byte-for-byte; unparsable files are never touched. A hand edit that turned
 * a managed key into the wrong type is respected by leaving the file alone —
 * never overwrite what we do not understand. MRVC only writes when the
 * corresponding setting is configured, and never deletes what it finds.
 */
export function writeWorkspaceCacheSettings(settingsFile: string, writes: WorkspaceSettingWrite[]): PropsWrite {
  let raw: string;
  try {
    const st = fs.lstatSync(settingsFile);
    if (st.isSymbolicLink() || !st.isFile()) return 'unreadable';
    raw = fs.readFileSync(settingsFile, 'utf-8');
  } catch {
    raw = ''; // absent — a fresh plain-JSON file is created below
  }
  const trailingCommas = new Map<number, number>();
  const stripped = stripJsonc(raw, trailingCommas);
  let parsed: Record<string, unknown> | undefined;
  if (raw !== '') {
    try {
      parsed = JSON.parse(stripped) as Record<string, unknown>;
    } catch {
      return 'unreadable';
    }
    if (!isPlainObject(parsed)) return 'unreadable';
  }
  // a container write merges entries INSIDE a nested object — it exists for
  // object settings only (a scalar leaf has no entries to merge)
  if (writes.some((w) => w.container && w.kind !== 'object')) return 'unreadable';
  if (raw === stripped) {
    const settings = (parsed ?? {}) as Record<string, unknown>;
    let changed = false;
    for (const w of writes) {
      if (w.container) {
        // ---- container write: the leaf merges INSIDE the nested container
        // object — creating a second top-level definition of the same setting
        // would shadow the user's nested form (the editor applies the later
        // key in the file), so the dotted key must never be created alongside
        const leaf = containerLeafOf(w.key, w.container);
        const existingContainer = settings[w.container];
        if (existingContainer !== undefined && existingContainer !== null && !isPlainObject(existingContainer)) return 'unreadable';
        const files = isPlainObject(existingContainer) ? existingContainer : {};
        const existing = files[leaf];
        if (existing !== undefined && existing !== null) {
          // `typeof [] === 'object'` — an array in place of the associations
          // object is a hand edit we must not overwrite (review H3)
          if (typeof existing !== w.kind || (w.kind === 'object' && Array.isArray(existing))) return 'unreadable';
        }
        const mergedContainer = { ...files };
        if (w.kind === 'object') {
          const value = w.value as Record<string, string>;
          const merged = { ...(isPlainObject(existing) ? existing : {}), ...value };
          // removals happen AFTER the merge so a pruned key cannot re-enter
          // through `value`, and the equality check sees the final shape
          for (const k of w.removeKeys ?? []) delete merged[k];
          if (sameSettingValue(existing, merged)) continue;
          mergedContainer[leaf] = merged;
        } else {
          if (existing === w.value) continue;
          mergedContainer[leaf] = w.value;
        }
        settings[w.container] = mergedContainer;
        changed = true;
        continue;
      }
      const existing = settings[w.key];
      if (existing !== undefined && existing !== null) {
        // `typeof [] === 'object'` — an array in place of the associations
        // object is a hand edit we must not overwrite (review H3)
        if (typeof existing !== w.kind || (w.kind === 'object' && Array.isArray(existing))) return 'unreadable';
      }
      if (w.kind === 'object') {
        const value = w.value as Record<string, string>;
        const merged = { ...(isPlainObject(existing) ? existing : {}), ...value };
        // removals happen AFTER the merge so a pruned key cannot re-enter
        // through `value`, and the equality check sees the final shape
        for (const k of w.removeKeys ?? []) delete merged[k];
        if (sameSettingValue(existing, merged)) continue;
        settings[w.key] = merged;
        changed = true;
        continue;
      }
      if (existing === w.value) continue;
      settings[w.key] = w.value;
      changed = true;
    }
    if (!changed && raw !== '') return 'unchanged';
    return writeIfChanged(settingsFile, JSON.stringify(settings, null, 2) + '\n') ? 'written' : 'unchanged';
  }
  // ---- JSONC path: splice only our value spans / insert our properties ----
  const props = objectProps(stripped, trailingCommas);
  if (!props) return 'unreadable';
  const rootOpen = skipWs(stripped, 0);
  const rootClose = matchBracket(stripped, rootOpen);
  if (rootClose < 0) return 'unreadable';
  const edits: SpliceEdit[] = [];
  const pending: WorkspaceSettingWrite[] = [];
  for (const w of writes) {
    if (w.container) {
      // ---- container write: the same surgical machinery one level down —
      // the leaf merges INSIDE the container object, so no second top-level
      // definition of the setting appears to shadow the user's nested form
      // (the editor applies the later top-level key in the file)
      const leaf = containerLeafOf(w.key, w.container);
      const containerMatches = props.filter((p) => p.key === w.container);
      if (containerMatches.length > 1) return 'unreadable'; // duplicate top-level key — never edit a shadowed copy
      const mine = containerMatches[0];
      if (!mine) {
        pending.push(w); // the container object itself must be created fresh
        continue;
      }
      let frag: unknown;
      try {
        frag = JSON.parse(stripped.slice(mine.value.start, mine.value.end));
      } catch {
        return 'unreadable';
      }
      const keyIndent = indentOf(stripped, mine.keyStart);
      if (frag === null) {
        // null carries nothing to preserve — replace the token outright
        edits.push({
          start: mine.value.start,
          end: valueTokenEnd(stripped, mine.value.start, mine.value.end),
          text: formatContainerObject(leaf, w.value as Record<string, string>, keyIndent),
        });
        continue;
      }
      if (!isPlainObject(frag)) return 'unreadable'; // scalar/array where the container object must sit — hand edit
      const openPos = skipWs(stripped, mine.value.start);
      if (stripped[openPos] !== '{') return 'unreadable';
      const objClose = matchBracket(stripped, openPos);
      if (objClose < 0) return 'unreadable';
      const nested = objectPropsAt(stripped, openPos, trailingCommas);
      if (!nested) return 'unreadable';
      const leafMatches = nested.filter((p) => p.key === leaf);
      if (leafMatches.length > 1) return 'unreadable';
      const leafProp = leafMatches[0];
      if (!leafProp) {
        // insert the leaf property INTO the container object — the same
        // layout rules as a root-level insert, one level down
        const propIndent = objectInsertIndent(raw, stripped, keyIndent, objClose, nested, true);
        pushObjectInserts(edits, raw, stripped, trailingCommas, keyIndent, openPos, nested, propIndent, [
          `"${leaf}": ${formatSettingObject(w.value as Record<string, string>, propIndent)}`,
        ]);
        continue;
      }
      let leafFrag: unknown;
      try {
        leafFrag = JSON.parse(stripped.slice(leafProp.value.start, leafProp.value.end));
      } catch {
        return 'unreadable';
      }
      if (leafFrag === null) {
        // null carries nothing to preserve — replace the token outright
        edits.push({
          start: leafProp.value.start,
          end: valueTokenEnd(stripped, leafProp.value.start, leafProp.value.end),
          text: formatSettingObject(w.value as Record<string, string>, indentOf(stripped, leafProp.keyStart)),
        });
        continue;
      }
      if (!isPlainObject(leafFrag)) return 'unreadable'; // scalar/array where an object must sit — hand edit
      const leafOpen = skipWs(stripped, leafProp.value.start);
      if (stripped[leafOpen] !== '{') return 'unreadable';
      if (!mergeEntriesIntoObject(edits, raw, stripped, trailingCommas, leafProp.keyStart, leafOpen, w.value as Record<string, string>)) {
        return 'unreadable';
      }
      continue;
    }
    const keyMatches = props.filter((p) => p.key === w.key);
    if (keyMatches.length > 1) return 'unreadable';
    const mine = keyMatches[0];
    if (!mine) {
      pending.push(w);
      continue;
    }
    let frag: unknown;
    try {
      frag = JSON.parse(stripped.slice(mine.value.start, mine.value.end));
    } catch {
      return 'unreadable';
    }
    if (w.kind !== 'object') {
      if (frag !== null && typeof frag !== w.kind) return 'unreadable'; // hand edit — never touch
      if (frag === w.value) continue; // already the desired value
      edits.push({ start: mine.value.start, end: valueTokenEnd(stripped, mine.value.start, mine.value.end), text: JSON.stringify(w.value) });
      continue;
    }
    // ---- kind 'object': merge key-by-key INSIDE the existing object, so
    // the user's sibling entries, comments and layout survive (review H3).
    // Replacing the whole value span would flatten the object to one line
    // and permanently drop every comment inside it. NOTE: `removeKeys` is
    // plain-JSON only — a JSONC file keeps its stale entries (surgical
    // removal would need comma/comment reconstruction around the gap).
    if (frag !== null && !isPlainObject(frag)) return 'unreadable'; // scalar/array where an object must sit
    if (frag === null) {
      // null carries nothing to preserve — replace the token outright
      edits.push({
        start: mine.value.start,
        end: valueTokenEnd(stripped, mine.value.start, mine.value.end),
        text: formatSettingObject(w.value as Record<string, string>, indentOf(stripped, mine.keyStart)),
      });
      continue;
    }
    const openPos = skipWs(stripped, mine.value.start);
    if (stripped[openPos] !== '{') return 'unreadable';
    if (!mergeEntriesIntoObject(edits, raw, stripped, trailingCommas, mine.keyStart, openPos, w.value as Record<string, string>)) return 'unreadable';
  }
  if (pending.length) {
    const rootIndent = indentOf(stripped, rootOpen) + '  ';
    const empty = stripped.slice(rootOpen + 1, rootClose).trim() === '';
    const body = pending
      .map((w) => {
        if (w.container) {
          // a container write creates the whole container object fresh, with
          // the leaf property nested inside
          const value = formatContainerObject(containerLeafOf(w.key, w.container), w.value as Record<string, string>, rootIndent);
          return `"${w.container}": ${value}`;
        }
        const value = w.kind === 'object' ? formatSettingObject(w.value as Record<string, string>, rootIndent) : JSON.stringify(w.value);
        return `"${w.key}": ${value}`;
      })
      .join(`,\n${rootIndent}`);
    if (empty) {
      edits.push({ start: rootClose, end: rootClose, text: `\n${rootIndent}${body}\n${indentOf(stripped, rootClose)}` });
    } else {
      // non-empty root: the separator goes right behind the LAST value token
      // (before any trailing line-end comment) and the entries take the
      // closer's own line ONLY when the RAW text before `}` is pure
      // whitespace — a leading trailing comma (`, }`, P2-1) or block comment
      // closer (`*/ }`, P3-7) on that line must fall back to inserting right
      // before `}` so we neither splice before `,` nor inside `/* ... */`.
      const last = props[props.length - 1];
      if (!hadTrailingCommaFn(trailingCommas, rootClose)) {
        const tokenEnd = valueTokenEnd(stripped, last.value.start, last.value.end);
        edits.push({ start: tokenEnd, end: tokenEnd, text: ',' });
      }
      const closerLineStart = stripped.lastIndexOf('\n', rootClose - 1) + 1;
      if (/^[ \t]*$/.test(raw.slice(closerLineStart, rootClose))) {
        edits.push({ start: closerLineStart, end: closerLineStart, text: `${rootIndent}${body}\n` });
      } else {
        edits.push({ start: rootClose, end: rootClose, text: `\n${rootIndent}${body}\n${indentOf(stripped, rootOpen)}` });
      }
    }
  }
  if (!edits.length) return 'unchanged';
  // back to front. Two edits can sit at the SAME offset: in a one-line object
  // such as {"*.h":"c"} the last value token ends exactly where the closer
  // sits, so the separator and the new-entry block share one position. A
  // later-applied edit lands in FRONT of an earlier-applied one, and the
  // separator is always pushed first — so at equal offsets the later-pushed
  // edit must be applied first, keeping the comma in front of the entries
  // (`…"c",\n"*.lst": …\n}` — the other order writes `…\n,}` and breaks the file)
  edits.forEach((e, i) => (e.seq = i));
  edits.sort((a, b) => b.start - a.start || b.end - a.end || (b.seq ?? 0) - (a.seq ?? 0));
  let out = raw;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return writeIfChanged(settingsFile, out) ? 'written' : 'unchanged';
}

/** plain (non-array) object test — `typeof [] === 'object'` would let an
 * array through every object guard (review H3) */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** end of the VALUE TOKEN inside a span that may include trailing
 * whitespace/comments (objectProps extends the LAST property's span to the
 * container's closer, and a comment before a comma is blanked to spaces on
 * the stripped view) — splicing the raw span would delete the user's
 * line-end comment. */
function valueTokenEnd(stripped: string, start: number, end: number): number {
  let i = end;
  while (i > start && /\s/.test(stripped[i - 1])) i--;
  return i;
}

/** managed-setting equality: scalars by identity, objects entry-wise — a
 * freshly built `{ ...existing }` literal is never `===` the parsed one, so
 * the identity test alone would rewrite an unchanged object every pass */
function sameSettingValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

/** render a `kind: 'object'` value over several lines at the property's own
 * indent — the inserted body stays readable instead of one long line */
function formatSettingObject(value: Record<string, string>, indent: string): string {
  const entries = Object.entries(value);
  if (!entries.length) return '{}';
  const inner = indent + '  ';
  const lines = entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  return `{\n${lines.join(',\n')}\n${indent}}`;
}

/** the leaf key of a container write — the part after `container.`
 * ('associations' for { key: 'files.associations', container: 'files' }) */
function containerLeafOf(key: string, container: string): string {
  return key.slice(container.length + 1);
}

/** render a fresh container object with the leaf property nested inside —
 * `"files": { "associations": { … } }` at the given property indent */
function formatContainerObject(leaf: string, value: Record<string, string>, indent: string): string {
  const inner = indent + '  ';
  return `{\n${inner}"${leaf}": ${formatSettingObject(value, inner)}\n${indent}}`;
}

/** indent for properties spliced into an existing object: one level below the
 * closer when it sits on its own raw line (else below the owning key),
 * optionally matching the object's own first property when its line is clean */
function objectInsertIndent(raw: string, stripped: string, keyIndent: string, objClose: number, nested: Array<{ keyStart: number }> | null, matchPropsIndent: boolean): string {
  const closerLineStart = stripped.lastIndexOf('\n', objClose - 1) + 1;
  const closerOnOwnLine = /^[ \t]*$/.test(raw.slice(closerLineStart, objClose));
  const closeIndent = closerOnOwnLine ? indentOf(stripped, objClose) : keyIndent;
  if (!matchPropsIndent || !nested || !nested.length) return closeIndent + '  ';
  const firstLineStart = stripped.lastIndexOf('\n', nested[0].keyStart - 1) + 1;
  return /^[ \t]*$/.test(raw.slice(firstLineStart, nested[0].keyStart)) ? indentOf(stripped, nested[0].keyStart) : keyIndent + '  ';
}

/** splice prepared `"key": value` lines into an existing object span — the
 * shared layout core for the root level and a nested container's leaf: the
 * separator goes right behind the last value token, BEFORE any line-end
 * comment, and the entries take the closer's own line ONLY when the RAW text
 * before `}` is pure whitespace (guards `, }` P2-1 and `* / }` P3-7) */
function pushObjectInserts(
  edits: SpliceEdit[],
  raw: string,
  stripped: string,
  trailingCommas: Map<number, number>,
  keyIndent: string,
  openPos: number,
  nested: Array<{ keyStart: number; value: ValueSpan }> | null,
  propIndent: string,
  lines: string[]
): void {
  if (!lines.length) return;
  const objClose = matchBracket(stripped, openPos);
  const closerLineStart = stripped.lastIndexOf('\n', objClose - 1) + 1;
  const closerOnOwnLine = /^[ \t]*$/.test(raw.slice(closerLineStart, objClose));
  const closeIndent = closerOnOwnLine ? indentOf(stripped, objClose) : keyIndent;
  if (nested && nested.length && !hadTrailingCommaFn(trailingCommas, objClose)) {
    // the separator goes right behind the last value token, BEFORE any
    // line-end comment, so `"*.h": "c", // note` keeps its note in place
    const last = nested[nested.length - 1];
    const tokenEnd = valueTokenEnd(stripped, last.value.start, last.value.end);
    edits.push({ start: tokenEnd, end: tokenEnd, text: ',' });
  }
  const body = lines.map((l) => propIndent + l).join(',\n');
  if (closerOnOwnLine) edits.push({ start: closerLineStart, end: closerLineStart, text: `${body}\n` });
  else edits.push({ start: objClose, end: objClose, text: `\n${body}\n${closeIndent}` });
}

/** key-by-key merge of string entries INSIDE an existing object span (the
 * object opens at `openPos`, its owning key sits at `keyStart`) so the user's
 * sibling entries, comments and layout survive; entries that are missing are
 * inserted at the end. Returns false when the span is not a readable object —
 * the caller reports 'unreadable' and never touches the file. Shared by the
 * root level and a nested container's leaf. */
function mergeEntriesIntoObject(edits: SpliceEdit[], raw: string, stripped: string, trailingCommas: Map<number, number>, keyStart: number, openPos: number, value: Record<string, string>): boolean {
  const objClose = matchBracket(stripped, openPos);
  if (objClose < 0) return false;
  const nested = objectPropsAt(stripped, openPos, trailingCommas);
  if (!nested) return false;
  const keyIndent = indentOf(stripped, keyStart);
  const inserts: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(value)) {
    const p = nested.find((np) => np.key === k);
    if (!p) {
      inserts.push([k, v]);
      continue;
    }
    let pv: unknown;
    try {
      pv = JSON.parse(stripped.slice(p.value.start, p.value.end));
    } catch {
      return false;
    }
    // leave hand-edited non-string values (objects/arrays with comments) untouched (nit-2),
    // but replace `null` entries with the target string (2026-12-11 R-4 / sup-5) so
    // `"*.s": null` never leaves a mixed `.s`/`.S` pair in JSONC settings files
    if ((pv !== null && typeof pv !== 'string') || pv === v) continue;
    // replace ONLY the value token: a line-end comment behind it survives
    edits.push({ start: p.value.start, end: valueTokenEnd(stripped, p.value.start, p.value.end), text: JSON.stringify(v) });
  }
  if (!inserts.length) return true;
  const lines = inserts.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  pushObjectInserts(edits, raw, stripped, trailingCommas, keyIndent, openPos, nested, objectInsertIndent(raw, stripped, keyIndent, objClose, nested, true), lines);
  return true;
}

/**
 * Add/update the MRVC configuration entry in one c_cpp_properties.json.
 * Plain-JSON files (and absent ones) are re-serialized whole — byte-stable
 * with what MRVC wrote before. Files carrying JSONC features (comments,
 * trailing commas, BOM) get a surgical splice of ONLY our entry: the strip
 * preserves offsets, so every user comment stays byte-for-byte. 'unreadable'
 * means the file cannot be understood and is never touched.
 */
function writePropsFile(propsFile: string, mine: Record<string, unknown>): PropsWrite {
  let raw: string;
  try {
    raw = fs.readFileSync(propsFile, 'utf-8');
  } catch {
    raw = ''; // absent — a fresh plain-JSON file is created below
  }
  const trailingCommas = new Map<number, number>();
  const stripped = stripJsonc(raw, trailingCommas);
  let parsed: Record<string, unknown> | undefined;
  if (raw !== '') {
    try {
      parsed = JSON.parse(stripped) as Record<string, unknown>;
    } catch {
      return 'unreadable';
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'unreadable';
  }
  if (raw === stripped) {
    const props = (parsed ?? {}) as { configurations?: Array<Record<string, unknown>>; [k: string]: unknown };
    if (!Array.isArray(props.configurations)) props.configurations = [];
    const idx = props.configurations.findIndex((c) => c && c.name === CONFIG_NAME);
    if (idx >= 0) {
      props.configurations[idx] = { ...props.configurations[idx], ...mine };
      // keys we retired must not survive the merge in already-written files
      // (cppCompilerPath: cpptools' schema rejects it)
      delete props.configurations[idx].cppCompilerPath;
    } else props.configurations.push(mine);
    // declare the schema version only when the user's file doesn't carry one
    if (props.version === undefined) props.version = 4;
    return writeIfChanged(propsFile, JSON.stringify(props, null, 2) + '\n') ? 'written' : 'unchanged';
  }

  // ---- JSONC path: splice only our entry into the original text ----
  const props = objectProps(stripped, trailingCommas);
  if (!props) return 'unreadable';
  const rootOpen = skipWs(stripped, 0);
  const rootClose = matchBracket(stripped, rootOpen);
  if (rootClose < 0) return 'unreadable';
  /** raw text carries a trailing comma whose OWN container closes at
   * `closer` — the raw file still HAS that comma, so adding our own
   * separator there would produce ", ," and an unparsable file. Matching
   * by closer (not by offset range) keeps a NESTED element's trailing
   * comma from suppressing the container's separator: `{"a": {"x": 1,}}`
   * needs a comma between its properties, only `{"a": {...},}` doesn't. */
  const hadTrailingComma = (closer: number): boolean => hadTrailingCommaFn(trailingCommas, closer);
  const rootIndent = indentOf(stripped, rootOpen) + '  ';
  const entryJson = JSON.stringify(mine, null, 2);
  const cfg = props.find((p) => p.key === 'configurations');
  if (cfg && stripped[cfg.value.start] !== '[') return 'unreadable';
  const hasVersion = props.some((p) => p.key === 'version');
  // edits never overlap; apply back-to-front so earlier offsets stay valid
  const edits: Array<{ start: number; end: number; text: string }> = [];

  if (cfg) {
    const cfgOpen = cfg.value.start;
    const cfgClose = matchBracket(stripped, cfgOpen);
    const spans = cfgClose >= 0 ? arrayElements(stripped, cfgOpen, trailingCommas) : null;
    if (!spans || cfgClose < 0) return 'unreadable';
    let replaced = false;
    for (const sp of spans) {
      let frag: Record<string, unknown>;
      try {
        frag = JSON.parse(stripped.slice(sp.start, sp.end)) as Record<string, unknown>;
      } catch {
        return 'unreadable';
      }
      if (!frag || frag.name !== CONFIG_NAME) continue;
      const merged = { ...frag, ...mine };
      // retired keys must not survive the merge in already-written entries
      // (cppCompilerPath: cpptools' schema rejects it)
      delete merged.cppCompilerPath;
      edits.push({
        start: sp.start,
        end: sp.end,
        text: reindent(JSON.stringify(merged, null, 2), indentOf(stripped, sp.start)),
      });
      replaced = true;
      break;
    }
    if (!replaced) {
      const ind = spans.length ? indentOf(stripped, spans[0].start) : rootIndent + '  ';
      const entryText = reindent(entryJson, ind);
      if (spans.length === 0) {
        const closeOwnLine = stripped.lastIndexOf('\n', cfgClose - 1) > cfgOpen;
        const fill = closeOwnLine ? `\n${ind}${entryText}\n${indentOf(stripped, cfgClose)}` : ` ${entryText} `;
        edits.push({ start: cfgOpen + 1, end: cfgClose, text: fill });
      } else {
        // insert before ']': a trailing comma already in the file separates
        const sep = hadTrailingComma(cfgClose) ? '' : ',';
        edits.push({ start: cfgClose, end: cfgClose, text: `${sep}\n${ind}${entryText}` });
      }
    }
    if (!hasVersion) edits.push({ start: rootOpen + 1, end: rootOpen + 1, text: `\n${rootIndent}"version": 4,` });
  } else {
    // no configurations property — append one (folding in version when also
    // missing, so both edits land as one insert and cannot collide). An
    // EMPTY root object (possibly comment-only or BOM-prefixed) has no
    // property to separate from: the leading comma would be the first
    // token and parse as `{,` — only add a separator after an existing
    // property, and only when the raw text doesn't already carry one.
    const sep = props.length === 0 ? '' : hadTrailingComma(rootClose) ? '' : ',';
    const verLine = hasVersion ? '' : `\n${rootIndent}"version": 4,`;
    const entryText = reindent(entryJson, rootIndent + '  ');
    const text = `${sep}${verLine}\n${rootIndent}"configurations": [\n${rootIndent}  ${entryText}\n${rootIndent}]`;
    edits.push({ start: rootClose, end: rootClose, text });
  }

  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = raw;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return writeIfChanged(propsFile, out) ? 'written' : 'unchanged';
}

export interface IntellisenseResult {
  projects: number;
  entries: number;
  updated: boolean;
  /** number of projects whose toolchain or compile-entry scan failed in this
   *  pass (used to self-heal after a later build once missing links recover) */
  failedProjects?: number;
  /** folded resolved roots of the failed projects (undefined on outer catch so
   *  the caller preserves prior failure tracking instead of clearing it) */
  failedProjectRoots?: string[];
  /** true when an async time-sliced pass was superseded before writing disk */
  cancelled?: boolean;
  error?: string;
}

export interface CachedProjectScan {
  cp: Cproject;
  cpRev: number;
  projectName: string;
  tcSig: string;
  tc: ToolchainInfo | null;
  failed: boolean;
  entries: CompileCommandEntry[];
  includeDirs: Array<[string, string]>;
  failedFallbackIncludes: Array<[string, string]>;
  browseRecursive: Array<[string, string]>;
  browseNonRecursive: Array<[string, string]>;
}

/**
 * Per-project incremental cache for IntelliSense database generation (Batch 3).
 * Keyed by folded resolved project root; each entry verifies Cproject instance,
 * Cproject.rev, projectName, and resolved ToolchainInfo signature on hit, and
 * can be selectively invalidated per root (from ProjectStore's scoped
 * onDidChangeProjects event) so editing 1 project or adding 1 source file in
 * a 100+ project EVT tree only rescans the affected project(s).
 */
export class IntellisenseCache {
  private readonly entries = new Map<string, CachedProjectScan>();

  get size(): number {
    return this.entries.size;
  }

  get(rootKey: string): CachedProjectScan | undefined {
    return this.entries.get(rootKey);
  }

  set(rootKey: string, value: CachedProjectScan): void {
    this.entries.set(rootKey, value);
  }

  delete(rootKey: string): void {
    this.entries.delete(rootKey);
  }

  invalidate(roots?: Iterable<string>): void {
    if (!roots) {
      this.entries.clear();
      return;
    }
    for (const r of roots) {
      this.entries.delete(foldPathOnPlatform(path.resolve(r)));
    }
  }

  pruneExcept(liveRootKeys: Set<string>): void {
    for (const k of [...this.entries.keys()]) {
      if (!liveRootKeys.has(k)) this.entries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Generation-tracked runner for IntelliSense passes plus the completion
 * channel a REPORTING caller uses when its own pass was superseded
 * (2026-12-11 C-P3-2). A pass is superseded when `invalidate()` (a newer
 * refresh request) or `dispose()` happens before it finishes. A superseded
 * pass never writes disk, and the debounced rebuild that superseded it may
 * still be pending — so a caller that must report an outcome (the manual
 * Update IntelliSense command) waits for the successor pass instead of
 * falling silent. Pure coordination, no vscode access.
 */
export class IntellisensePassRunner {
  private gen = 0;
  private disposed = false;
  private lastCompletedGen = 0;
  private lastCompleted: IntellisenseResult | undefined;
  private readonly waiters: Array<(r: IntellisenseResult) => void> = [];

  /**
   * @param pass runs one scan; it receives the cancellation predicate and
   *  must honor it between slices and before writing disk
   * @param onCompleted bookkeeping for a pass that completed (wrote disk)
   */
  constructor(
    private readonly pass: (isCancelled: () => boolean) => Promise<IntellisenseResult>,
    private readonly onCompleted: (r: IntellisenseResult) => void = () => {}
  ) {}

  /** a newer refresh request arrived: whatever is in flight is superseded */
  invalidate(): void {
    this.gen++;
  }

  /**
   * Run one pass. Resolves with its result when it completed. A superseded
   * pass resolves cancelled — except for a `reportWhenSuperseded` caller,
   * who gets the outcome of the successor pass instead (an already-completed
   * one at once). Rejects only when `pass` or `onCompleted` throws; waiting
   * callers are resolved first in that case.
   */
  async run(reportWhenSuperseded = false): Promise<IntellisenseResult> {
    const myGen = ++this.gen;
    let r: IntellisenseResult;
    try {
      r = await this.pass(() => this.disposed || myGen !== this.gen);
    } catch (err) {
      // 2026-12-11 R-7: if THIS pass was still the active successor when it
      // threw, release waiting reporting callers before rethrowing so no caller
      // hangs until dispose()
      if (myGen === this.gen) {
        const msg = err instanceof Error ? err.message : String(err);
        const failResult: IntellisenseResult = { projects: 0, entries: 0, updated: false, error: msg };
        this.lastCompletedGen = myGen;
        this.lastCompleted = failResult;
        const waiters = this.waiters.splice(0);
        for (const w of waiters) w(failResult);
      }
      throw err;
    }
    if (this.disposed || myGen !== this.gen || r.cancelled) {
      if (!reportWhenSuperseded || this.disposed) return { ...r, cancelled: true };
      if (this.lastCompletedGen > myGen && this.lastCompleted) return this.lastCompleted;
      return new Promise<IntellisenseResult>((resolve) => this.waiters.push(resolve));
    }
    this.lastCompletedGen = myGen;
    this.lastCompleted = r;
    try {
      this.onCompleted(r);
    } finally {
      // whoever waits for this pass reports this outcome — also when the
      // bookkeeping threw, so no caller is left pending forever
      const waiters = this.waiters.splice(0);
      for (const w of waiters) w(r);
    }
    return r;
  }

  dispose(): void {
    this.disposed = true;
    this.gen++;
    // a reporting caller still waiting for a successor must not stay pending
    // forever (its own pass was superseded and nothing runs after this)
    const waiters = this.waiters.splice(0);
    for (const w of waiters) w({ projects: 0, entries: 0, updated: false, cancelled: true });
  }
}

/** per-project database directory inside the workspace .vscode */
export function dbDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vscode', 'mrvc', 'cc');
}

/** database file name: project name + path hash — project names repeat in
 * EVT trees, the absolute path is the disambiguator */
export function dbFileName(projectRoot: string, projectName: string): string {
  let h = 5381;
  const norm = foldPathOnPlatform(path.resolve(projectRoot));
  for (let i = 0; i < norm.length; i++) h = ((h << 5) + h + norm.charCodeAt(i)) | 0;
  return `${projectName.replace(/[^\w.-]+/g, '_')}-${(h >>> 0).toString(16)}.json`;
}

/** the compile_commands.json cpptools actually reads */
/** merged shared-entries database (all projects' linked-folder files) */
export function sharedDbFile(workspaceRoot: string): string {
  return path.join(dbDir(workspaceRoot), '_shared.json');
}

/** compose a database path and prove it stays inside the cc directory —
 * dbFileName already sanitizes project names to [A-Za-z0-9_.-], this guard
 * keeps the containment invariant explicit before any disk access */
function ccDbPath(ccDir: string, fileName: string): string | null {
  const root = path.resolve(ccDir);
  const p = path.resolve(root, fileName);
  return p === root || p.startsWith(root + path.sep) ? p : null;
}

/** Remove stale per-project compile-database `.json` files in `.vscode/mrvc/cc`
 *  whose name+hash no longer matches any currently loaded/failed project (or
 *  the fixed `_shared.json` / `_active.json` slots). Only unlinks regular
 *  non-symlink `.json` files contained inside `ccDir`; never throws. */
function pruneStaleCcFiles(ccDir: string, keepFoldedNames: ReadonlySet<string>): boolean {
  let removed = false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(ccDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith('.json')) continue;
    if (keepFoldedNames.has(foldPathOnPlatform(entry.name))) continue;
    const full = ccDbPath(ccDir, entry.name);
    if (!full) continue;
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      fs.unlinkSync(full);
      removed = true;
    } catch {
      // locked or vanished concurrently — best-effort cleanup
    }
  }
  return removed;
}

/** fixed slot 2: the ACTIVE project's private entries — switching projects
 * copies a private database over this file (cpptools watches it and
 * re-parses just the changed database) */
export function activeCcFile(workspaceRoot: string): string {
  return path.join(dbDir(workspaceRoot), '_active.json');
}

/**
 * Switch the IntelliSense context: copy the project's own database over the
 * active compile_commands.json. cpptools watches that file and re-parses
 * with the project's macros/includes. Returns false when the file did not
 * change (same project re-selected) or the database is missing.
 */
export function switchContext(workspaceRoot: string, projectRoot: string, projectName: string): boolean {
  // copy the project's PRIVATE database over the _active.json slot — the
  // shared database (_shared.json) is declared separately in the
  // c_cpp_properties array and stays stable across context switches
  try {
    const realCcDir = resolveContainedMetaDir(workspaceRoot, ['.vscode', 'mrvc', 'cc'], false);
    if (!realCcDir) return false;
    const src = ccDbPath(realCcDir, dbFileName(projectRoot, projectName));
    const dst = ccDbPath(realCcDir, '_active.json');
    if (!src || !dst) return false;
    const srcInfo = assertContainedMetaFile(realCcDir, path.basename(src), true);
    if (!srcInfo.exists) return false;
    const dstInfo = assertContainedMetaFile(realCcDir, '_active.json', true);
    const content = fs.readFileSync(srcInfo.path, 'utf-8');
    return writeIfChanged(dstInfo.path, content);
  } catch {
    return false;
  }
}

/**
 * Which loaded project owns a file? Same rule the scanner uses: the file is
 * under the project root OR under one of its linked folders (shared SRC
 * trees legitimately belong to several projects — when `preferredRoot` is
 * given, e.g. the current IntelliSense context or active project, it wins
 * whenever it also owns `fsPath`, preventing shared-file F12 jumps from
 * flipping _active.json to another project and thrashing cpptools).
 */
export function resolveProjectForFile(
  projects: Array<{ root: string; projectName: string; isOwner: (fsPath: string) => boolean }>,
  fsPath: string,
  preferredRoot?: string
): { root: string; projectName: string } | undefined {
  const norm = path.resolve(fsPath);
  if (preferredRoot) {
    const prefKey = foldPathOnPlatform(path.resolve(preferredRoot));
    const pref = projects.find((p) => foldPathOnPlatform(path.resolve(p.root)) === prefKey);
    if (pref && pref.isOwner(norm)) return pref;
  }
  return projects.find((p) => p.isOwner(norm));
}

const CPPTOLS_ID = 'ms-vscode.cpptools';
const CLANGD_ID = 'llvm-vs-code-extensions.vscode-clangd';
const CPPTOLS_MIN = [1, 23, 5]; // multi-database compileCommands needs >= 1.23.5

/**
 * One-shot guidance after projects load: code navigation (Go to Definition)
 * comes from the C/C++ extension consuming the databases MRVC generates —
 * without it the databases exist but nothing reads them (the exact
 * confusion reported on an offline machine, where an Extension Pack VSIX
 * was installed without its dependency). Skipped when the user picked
 * clangd instead, or after "Don't ask again" (globalState).
 */
export function maybePromptCppTools(context: vscode.ExtensionContext, store: ProjectStore): void {
  if (!store.all.length) return;
  if (context.globalState.get<boolean>('mrvc.cpptoolsDontAsk')) return;
  if (vscode.extensions.getExtension(CLANGD_ID)) return; // clangd route — not our business

  const ext = vscode.extensions.getExtension(CPPTOLS_ID);
  let message: string;
  if (!ext) {
    message = t('cpptoolsMissing');
  } else {
    const ver = String(ext.packageJSON?.version ?? '0');
    if (versionAtLeast(ver, CPPTOLS_MIN)) return; // installed and new enough
    message = t('cpptoolsTooOld', ver);
  }

  void vscode.window.showInformationMessage(message, t('installCpptools'), t('cpptoolsDontAsk')).then((pick) => {
    if (pick === t('installCpptools')) {
      // offline machines may not have a marketplace link — surface a clear
      // fallback instead of failing silently
      vscode.commands
        .executeCommand('extension.open', CPPTOLS_ID)
        .then(undefined, () => vscode.window.showErrorMessage(t('cpptoolsOpenFailed')));
    } else if (pick === t('cpptoolsDontAsk')) {
      void context.globalState.update('mrvc.cpptoolsDontAsk', true);
    }
  });
}

/** collect existing directories from a list of compile arguments (-I<dir>,
 *  -isystem<dir>, and two-token "-isystem <dir>" used by picolibc) into a
 *  folded-key Map so duplicates across projects collapse cleanly */
function collectIncludeDirs(args: readonly string[], out: Map<string, string>): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let dir = '';
    if (a.startsWith('-I') && a.length > 2) dir = a.slice(2);
    else if (a.startsWith('-isystem') && a.length > 8) dir = a.slice(8);
    else if ((a === '-isystem' || a === '-I') && i + 1 < args.length) dir = args[++i];
    if (!dir) continue;
    const abs = path.resolve(dir);
    const key = foldPathOnPlatform(abs);
    if (!out.has(key)) out.set(key, abs);
  }
}

/** collect scoped Tag Parser browse.path entries for one project:
 *   - non-recursive `<root>/*` for root-level files (avoids descending into
 *     obj/ or .vscode/)
 *   - each non-dot, non-output immediate subdirectory of `<root>` (recursive)
 *   - each existing linked-folder target (recursive)
 *  Keeping obj/ and unrelated workspace subtrees out of browse.path prevents
 *  cpptools from indexing build outputs and non-project folders. */
function collectProjectBrowseDirs(
  projectRoot: string,
  cp: Cproject,
  recursiveOut: Map<string, string>,
  nonRecursiveOut: Map<string, string>
): void {
  const absRoot = path.resolve(projectRoot);
  const rootKey = foldPathOnPlatform(absRoot);
  if (!nonRecursiveOut.has(rootKey)) {
    nonRecursiveOut.set(rootKey, path.join(absRoot, '*'));
  }
  const configNames = cp.configurationNames.length ? cp.configurationNames : ['obj'];
  const outputNames = new Set(configNames.map((n) => foldPathOnPlatform(n)));
  try {
    for (const ent of fs.readdirSync(absRoot, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      if (outputNames.has(foldPathOnPlatform(ent.name))) continue;
      const full = path.join(absRoot, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        try {
          isDir = fs.statSync(full).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const k = foldPathOnPlatform(full);
      if (!recursiveOut.has(k)) recursiveOut.set(k, full);
    }
  } catch {
    // unreadable root — non-recursive root entry stays
  }
  for (const target of cp.linkedFolders.values()) {
    if (!target) continue;
    try {
      const abs = path.resolve(target);
      if (!fs.statSync(abs).isDirectory()) continue;
      const k = foldPathOnPlatform(abs);
      if (!recursiveOut.has(k)) recursiveOut.set(k, abs);
    } catch {
      // skip missing/unreadable linked targets
    }
  }
}

/** prune recursive browse.path entries whose ancestor directory is ALREADY in
 *  the recursive set (e.g. `SRC/StdPeriphDriver/inc` when `SRC/StdPeriphDriver`
 *  is already recursively browsed), then combine with non-recursive `<root>/*`
 *  entries in deterministic sorted order. */
function finalizeBrowsePaths(recursiveMap: Map<string, string>, nonRecursiveMap: Map<string, string>): string[] {
  const keys = [...recursiveMap.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const keptKeys: string[] = [];
  const keptPaths: string[] = [];
  for (const k of keys) {
    const covered = keptKeys.some((anc) => {
      const prefix = anc.endsWith(path.sep) ? anc : anc + path.sep;
      return k.startsWith(prefix);
    });
    if (covered) continue;
    keptKeys.push(k);
    keptPaths.push(recursiveMap.get(k)!);
  }
  for (const [k, p] of nonRecursiveMap) {
    const covered = keptKeys.some((anc) => {
      const prefix = anc.endsWith(path.sep) ? anc : anc + path.sep;
      return k === anc || k.startsWith(prefix);
    });
    if (!covered) keptPaths.push(p);
  }
  return keptPaths.sort();
}

function scanOneProject(
  p: MrsProject,
  install: ReturnType<typeof getInstall>,
  tcRequest: string,
  cache?: IntellisenseCache
): CachedProjectScan {
  const absRoot = path.resolve(p.root);
  const rootKey = foldPathOnPlatform(absRoot);
  let resolvedTc: ToolchainInfo | null = null;
  let tcFailed = false;
  try {
    resolvedTc = p.toolchain(install, tcRequest);
  } catch {
    tcFailed = true;
  }
  const tcSig = tcFailed
    ? 'err'
    : resolvedTc
      ? `${resolvedTc.name}\0${resolvedTc.dir}\0${resolvedTc.compilerC}\0${resolvedTc.compilerCpp}`
      : 'null';
  const cpRev = p.cproject.rev ?? 0;
  const cached = cache?.get(rootKey);
  if (
    cached &&
    !cached.failed &&
    cached.cp === p.cproject &&
    cached.cpRev === cpRev &&
    cached.projectName === p.projectName &&
    cached.tcSig === tcSig
  ) {
    return cached;
  }

  const browseRec = new Map<string, string>();
  const browseNonRec = new Map<string, string>();
  const incDirs = new Map<string, string>();
  const failedFallbacks = new Map<string, string>();

  try {
    collectProjectBrowseDirs(absRoot, p.cproject, browseRec, browseNonRec);
  } catch {
    // best-effort browse scoping
  }

  const recordFailedFallback = (tc?: ToolchainInfo | null): void => {
    // failed projects produce no compile_commands entries, so cpptools falls
    // back to includePath for every file in them — add their non-output
    // subdirs and existing linked folders recursively (`/**`), PLUS their
    // explicit external -I/-isystem include dirs (and picolibc when tc was
    // resolved) so headers outside the root still resolve without obj/ (P3-4)
    for (const [k, dir] of browseRec) {
      if (!failedFallbacks.has(k)) failedFallbacks.set(k, path.join(dir, '**'));
    }
    try {
      for (const rawDir of projectIncludeDirs(p.cproject)) {
        const abs = path.resolve(rawDir);
        const k = foldPathOnPlatform(abs);
        if (!incDirs.has(k)) incDirs.set(k, abs);
      }
      if (tc) {
        const cPicl = p.cproject.optionEnum('c.linker.picolibc');
        const cppPicl = p.cproject.isCpp ? p.cproject.optionEnum('cpp.linker.picolibc') : undefined;
        if ((cPicl && cPicl !== 'disabled') || (cppPicl && cppPicl !== 'disabled')) {
          const picl = picolibcIncludeDir(tc);
          if (picl) {
            const abs = path.resolve(picl);
            const k = foldPathOnPlatform(abs);
            if (!incDirs.has(k)) incDirs.set(k, abs);
          }
        }
      }
    } catch {
      // best-effort include fallback
    }
  };

  let entries: CompileCommandEntry[] = [];
  let failed = false;
  if (tcFailed || !resolvedTc) {
    failed = true;
    recordFailedFallback(null);
  } else {
    try {
      entries = buildCompileEntries(p.cproject, resolvedTc);
      // entries in one project share the same per-language flags — harvest
      // unique compiler-flag combinations once per language instead of
      // scanning every file's argument array
      const seenCompiler = new Set<string>();
      for (const e of entries) {
        const cls = classifySourceExt(path.basename(e.file));
        const lang =
          cls?.kind === 'cpp'
            ? 'cpp'
            : cls?.kind === 'asm'
              ? cls.ext === 'S'
                ? 'S'
                : 's'
              : e.arguments.includes('assembler-with-cpp')
                ? 'S'
                : e.arguments.includes('assembler')
                  ? 's'
                  : 'c';
        const sig = e.arguments[0] + '\0' + lang;
        if (seenCompiler.has(sig)) continue;
        seenCompiler.add(sig);
        collectIncludeDirs(e.arguments, incDirs);
      }
    } catch {
      failed = true; // broken project must not block the rest
      entries = [];
      recordFailedFallback(resolvedTc);
    }
  }

  const result: CachedProjectScan = {
    cp: p.cproject,
    cpRev,
    projectName: p.projectName,
    tcSig,
    // the resolved toolchain stays usable when only the entries failed to
    // build: finalize takes compilerPath / cStandard from the first project
    // whose toolchain RESOLVED, exactly as before the per-project scan cache
    // (an all-entries-failed workspace used to lose compilerPath, C-P3-1)
    tc: tcFailed ? null : resolvedTc,
    failed,
    entries,
    includeDirs: [...incDirs.entries()],
    failedFallbackIncludes: [...failedFallbacks.entries()],
    browseRecursive: [...browseRec.entries()],
    browseNonRecursive: [...browseNonRec.entries()],
  };
  // P3-2 (2026-12-11): do not cache failed scans (e.g. transiently missing
  // linked folder or unavailable toolchain) so subsequent passes retry and
  // self-heal once the underlying condition recovers
  if (failed) {
    cache?.delete(rootKey);
  } else {
    cache?.set(rootKey, result);
  }
  return result;
}

function finalizeIntellisensePass(
  store: ProjectStore,
  folder: vscode.WorkspaceFolder,
  all: MrsProject[],
  scans: CachedProjectScan[],
  cache?: IntellisenseCache
): IntellisenseResult {
  resolveContainedMetaDir(folder.uri.fsPath, ['.vscode'], true);
  const ccDir = resolveContainedMetaDir(folder.uri.fsPath, ['.vscode', 'mrvc', 'cc'], true)!;
  let firstTc: ToolchainInfo | null = null;
  let firstCp: Cproject | null = null;
  let entries = 0;
  let ccUpdated = false;
  const perProject: CompileCommandEntry[][] = [];
  const loaded: MrsProject[] = [];
  // projects whose toolchain did not resolve (or whose entries failed to
  // build): they contribute no entries, but their per-project database must
  // still be REWRITTEN — leaving the previous content on disk would feed a
  // stale database to cpptools forever (switchContext copies it verbatim
  // and nothing ever regenerates it). An empty own-entry list yields the
  // full canonical fallback database for the context class.
  const failed: MrsProject[] = [];
  // exact include directories (-I / -isystem, incl. two-token picolibc) and
  // scoped browse.path directories (loaded projects' non-output source trees
  // + linked folders + includeDirs), replacing the slow `${workspaceFolder}/**`
  // wildcard that forced cpptools to recursively scan obj/ and unrelated dirs
  const includeDirs = new Map<string, string>();
  const failedFallbackIncludes = new Map<string, string>();
  const projectRoots = new Map<string, string>();
  const browseRecursive = new Map<string, string>();
  const browseNonRecursive = new Map<string, string>();

  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    const scan = scans[i];
    const absRoot = path.resolve(p.root);
    const rootKey = foldPathOnPlatform(absRoot);
    if (!projectRoots.has(rootKey)) projectRoots.set(rootKey, absRoot);
    for (const [k, dir] of scan.browseRecursive) {
      if (!browseRecursive.has(k)) browseRecursive.set(k, dir);
    }
    for (const [k, dir] of scan.browseNonRecursive) {
      if (!browseNonRecursive.has(k)) browseNonRecursive.set(k, dir);
    }
    for (const [k, dir] of scan.includeDirs) {
      if (!includeDirs.has(k)) includeDirs.set(k, dir);
    }
    for (const [k, glob] of scan.failedFallbackIncludes) {
      if (!failedFallbackIncludes.has(k)) failedFallbackIncludes.set(k, glob);
    }
    // compilerPath / cStandard come from the first project whose toolchain
    // resolved — whether or not its entries built (a workspace whose entries
    // all failed to build must still name its compiler, C-P3-1)
    if (!firstTc && scan.tc) {
      firstTc = scan.tc;
      firstCp = p.cproject;
    }
    if (scan.failed) {
      failed.push(p);
    } else {
      entries += scan.entries.length;
      perProject.push(scan.entries);
      loaded.push(p);
    }
  }
  cache?.pruneExcept(new Set(projectRoots.keys()));
  for (const [k, dir] of includeDirs) {
    // a project with `-I "${workspace_loc:/${ProjName}}"` is already covered
    // by `<root>/*` + its non-output subdirectories — adding the bare root
    // recursively would pull `<root>/obj/` back into cpptools' Tag Parser
    if (projectRoots.has(k)) continue;
    if (!browseRecursive.has(k)) browseRecursive.set(k, dir);
  }
  const split = partitionByReference(perProject);
  // failed projects ride at the tail with an empty own-entry list — their
  // databases become pure canonical fallbacks (current, not stale)
  const databases = contextDatabases(
    [...split.contextEntries, ...failed.map(() => [] as CompileCommandEntry[])],
    [...loaded.map((p) => p.root), ...failed.map((p) => p.root)]
  );
  const newDbTexts = databases.map((d) => serializeCompileDb(d));
  const newDbSet = new Set(newDbTexts);
  const keepDbNames = new Set<string>([foldPathOnPlatform('_shared.json'), foldPathOnPlatform('_active.json')]);
  [...loaded, ...failed].forEach((p, i) => {
    const fileName = dbFileName(p.root, p.projectName);
    keepDbNames.add(foldPathOnPlatform(fileName));
    const dbFile = ccDbPath(ccDir, fileName);
    // one compact entry per line: keeps file size & cpptools parse cost
    // nearly identical to single-line JSON while staying readable & searchable
    if (dbFile && writeIfChanged(dbFile, newDbTexts[i])) ccUpdated = true;
  });
  if (writeIfChanged(sharedDbFile(folder.uri.fsPath), serializeCompileDb(split.sharedEntries))) ccUpdated = true;
  if (pruneStaleCcFiles(ccDir, keepDbNames)) ccUpdated = true;
  const activeFile = activeCcFile(folder.uri.fsPath);
  // every generated database covers the same context-class file set — keep
  // _active.json untouched ONLY when its exact serialized content still
  // matches one of the newly generated project databases (so user-selected
  // project context and hash-gate idempotency survive, while toolchain or
  // define-only changes immediately refresh _active.json even before any
  // editor/tree selection established ctxProject — 2026-12-10 P3-6).
  const seedActive = (): void => {
    const seed = loaded.find((p) => p === store.active) ?? loaded[0];
    if (!seed) return;
    const src = ccDbPath(ccDir, dbFileName(seed.root, seed.projectName));
    if (!src) return;
    try {
      if (writeIfChanged(activeFile, fs.readFileSync(src, 'utf-8'))) ccUpdated = true;
    } catch {
      // seed is best-effort; the tree watcher fills it on first selection
    }
  };
  if (!fs.existsSync(activeFile)) {
    seedActive();
  } else {
    try {
      const curText = fs.readFileSync(activeFile, 'utf-8');
      if (!newDbSet.has(curText)) seedActive();
    } catch {
      seedActive(); // unreadable content — reseed
    }
  }

  // 2. c_cpp_properties.json — add/update only OUR configuration entry,
  // leaving any user-defined configurations AND their comments untouched
  // (writePropsFile). EVERY workspace folder gets one: cpptools resolves
  // IntelliSense per root, so files edited under folder[2] of a multi-root
  // workspace must find the databases too — those entries point at the
  // primary folder's .vscode/mrvc/cc with absolute paths.
  const fallbackIncludePathMap = new Map<string, string>(includeDirs);
  for (const [k, r] of projectRoots) {
    if (!fallbackIncludePathMap.has(k)) fallbackIncludePathMap.set(k, r);
  }
  for (const [k, glob] of failedFallbackIncludes) {
    fallbackIncludePathMap.set(`glob:${k}`, glob);
  }
  const scopedIncludePath = [...fallbackIncludePathMap.values()].sort();
  const scopedBrowsePath = finalizeBrowsePaths(browseRecursive, browseNonRecursive);
  let propsUpdated = false;
  const unreadableFolders: string[] = [];
  for (const wf of vscode.workspace.workspaceFolders ?? []) {
    const wfKey = foldPathOnPlatform(path.resolve(wf.uri.fsPath));
    const isPrimary = wfKey === foldPathOnPlatform(path.resolve(folder.uri.fsPath));
    const wfPrefix = wfKey.endsWith(path.sep) ? wfKey : wfKey + path.sep;
    const hasProjectInFolder = [...projectRoots.keys()].some((k) => k === wfKey || k.startsWith(wfPrefix));
    // multi-root workspaces may hold a non-MRS folder (primary OR secondary,
    // e.g. plain C/C++ code or shared headers): keep its own
    // `${workspaceFolder}/**` include fallback and `${workspaceFolder}`
    // browse root so it never loses header resolution or Tag Parser indexing
    const folderIncludePath = !hasProjectInFolder
      ? ['${workspaceFolder}/**', ...scopedIncludePath]
      : scopedIncludePath.length
        ? scopedIncludePath
        : ['${workspaceFolder}'];
    const folderBrowsePath = !hasProjectInFolder
      ? ['${workspaceFolder}', ...scopedBrowsePath]
      : scopedBrowsePath.length
        ? scopedBrowsePath
        : ['${workspaceFolder}/*'];
    const mine: Record<string, unknown> = {
      name: CONFIG_NAME,
      compileCommands: isPrimary
        ? ['${workspaceFolder}/.vscode/mrvc/cc/_shared.json', '${workspaceFolder}/.vscode/mrvc/cc/_active.json']
        : [sharedDbFile(folder.uri.fsPath), activeCcFile(folder.uri.fsPath)],
      // non-recursive fallback for standalone headers outside the compile
      // databases: exact project -I/-isystem dirs + project roots
      // (plus recursive non-output subdirs for failed projects, and
      // `${workspaceFolder}/**` for workspace folders that contain no MRS projects)
      includePath: folderIncludePath,
      // scoped Tag Parser browse.path: loaded projects' non-output source
      // trees + linked folders + include dirs, with limitSymbolsToIncludedHeaders
      // so cpptools only indexes headers actually referenced by code
      browse: {
        path: folderBrowsePath,
        limitSymbolsToIncludedHeaders: true,
      },
      intelliSenseMode: 'gcc-x64',
    };
    if (firstTc) {
      // the real on-disk spelling: cpptools stats compilerPath, and on
      // Windows the manifest's bare name has no file behind it (only
      // name.exe does) — round13 §4.4 / round14 §2.4
      mine.compilerPath = withRealSuffix(firstTc.compilerC);
      // no cppCompilerPath: cpptools' c_cpp_properties schema rejects that
      // property and flags it in the Problems panel — compilerPath serves
      // both C and C++
    }
    if (firstCp) {
      // cpptools accepts c99/c11/c17/c23 and gnu* variants; exotic CDT
      // names (ansi, iso9899:199409) fall back to gnu11 instead of an
      // invalid value cpptools would reject
      const std = firstCp.languageStandard;
      mine.cStandard = /^(c|gnu)(9[09]|1[178]|2[03])$/.test(std) ? std : 'gnu11';
      mine.cppStandard = 'gnu++14';
    }
    try {
      const wfVscodeDir = resolveContainedMetaDir(wf.uri.fsPath, ['.vscode'], true)!;
      const propsInfo = assertContainedMetaFile(wfVscodeDir, 'c_cpp_properties.json', true);
      const r = writePropsFile(propsInfo.path, mine);
      if (r === 'written') propsUpdated = true;
      else if (r === 'unreadable') unreadableFolders.push(wf.name);
    } catch {
      unreadableFolders.push(wf.name);
    }
  }

  // 3. the cache overrides: when configured, MRVC writes
  // C_Cpp.intelliSenseCachePath (from mrvc.intellisense.cachePath) and
  // C_Cpp.intelliSenseCacheSize (from mrvc.intellisense.cacheSize, MB)
  // into each workspace folder's .vscode/settings.json (a workspace value
  // beats the user-level one), so the ipch cache lands on a chosen drive
  // with a chosen cap instead of filling C:. Per-key opt-out: an EMPTY
  // path setting skips the path key, a 0 size setting skips the size key —
  // the OTHER key is still written (round24 §5.2 wording).
  const cacheOverrides = applyCacheOverrides();
  // every problem AT ONCE (round31 §3.3): a user shouldn't have to fix
  // one and re-run to discover the next — the reported error is a
  // multi-line list of everything that went wrong in this pass
  const problems: string[] = [];
  if (cacheOverrides.invalidSettings.length) {
    problems.push(t('invalidCacheSettings', cacheOverrides.invalidSettings.join('; ')));
  }
  if (unreadableFolders.length) {
    problems.push(t('cppPropertiesUnreadable', unreadableFolders.join(', ')));
  }
  if (cacheOverrides.unreadable.length) {
    problems.push(t('cacheSettingsUnreadable', cacheOverrides.unreadable.join(', ')));
  }
  const failedProjectRoots = failed.map((p) => foldPathOnPlatform(path.resolve(p.root)));
  if (problems.length) {
    return {
      projects: all.length,
      entries,
      updated: ccUpdated || propsUpdated,
      failedProjects: failed.length,
      failedProjectRoots,
      error: problems.join('\n'),
    };
  }

  return { projects: all.length, entries, updated: ccUpdated || propsUpdated, failedProjects: failed.length, failedProjectRoots };
}

/** Prune orphaned project cc/*.json files when no MRS projects remain loaded
 *  in the workspace (Codex P3-1). Never creates `.vscode/mrvc/cc` in a generic
 *  workspace (`create = false`) and preserves `_shared.json`, `_active.json`,
 *  and non-.json files while keeping symlink containment guards intact. */
function pruneOrphanCcOnEmpty(workspaceRoot: string): boolean {
  try {
    const ccDir = resolveContainedMetaDir(workspaceRoot, ['.vscode', 'mrvc', 'cc'], false);
    if (!ccDir) return false;
    return pruneStaleCcFiles(ccDir, new Set<string>([foldPathOnPlatform('_shared.json'), foldPathOnPlatform('_active.json')]));
  } catch {
    return false;
  }
}

/** Rebuild and (conditionally) write the two .vscode files synchronously. Never throws. */
export function ensureIntellisenseConfig(store: ProjectStore, cache?: IntellisenseCache): IntellisenseResult {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { projects: 0, entries: 0, updated: false, error: 'no workspace folder' };
  try {
    const all = store.all;
    // nothing loaded (e.g. a generic Eclipse workspace activated us, or the last
    // MRS project was removed) — do not pollute .vscode with an empty database,
    // but still prune any stale project cc/*.json files if cc/ already exists.
    if (!all.length) {
      cache?.clear();
      const pruned = pruneOrphanCcOnEmpty(folder.uri.fsPath);
      return { projects: 0, entries: 0, updated: pruned };
    }
    const install = getInstall();
    const tcRequest = vscode.workspace.getConfiguration('mrvc').get<string>('toolchain', 'auto') || 'auto';
    const scans = all.map((p) => scanOneProject(p, install, tcRequest, cache));
    return finalizeIntellisensePass(store, folder, all, scans, cache);
  } catch (e) {
    return { projects: 0, entries: 0, updated: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Time-sliced asynchronous variant of `ensureIntellisenseConfig` (Batch 3):
 * uses the same per-project `IntellisenseCache` and yields back to the Node
 * event loop BETWEEN projects — once a slice has run `sliceMs` (default
 * 16 ms) — so scanning a 100+ project EVT tree keeps F12, typing, and tree
 * clicks responsive (one project's scan and the final write-out of
 * `finalizeIntellisensePass` each run synchronously). Checks `isCancelled()`
 * between slices and before writing disk so a superseded pass exits cleanly
 * without writing stale files. Never throws.
 */
export async function ensureIntellisenseConfigAsync(
  store: ProjectStore,
  opts?: { cache?: IntellisenseCache; sliceMs?: number; isCancelled?: () => boolean }
): Promise<IntellisenseResult> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { projects: 0, entries: 0, updated: false, error: 'no workspace folder' };
  const cache = opts?.cache;
  const sliceMs = typeof opts?.sliceMs === 'number' && opts.sliceMs >= 0 ? opts.sliceMs : 16;
  const isCancelled = opts?.isCancelled;
  try {
    const all = store.all.slice();
    if (!all.length) {
      cache?.clear();
      const pruned = pruneOrphanCcOnEmpty(folder.uri.fsPath);
      return { projects: 0, entries: 0, updated: pruned };
    }
    const install = getInstall();
    const tcRequest = vscode.workspace.getConfiguration('mrvc').get<string>('toolchain', 'auto') || 'auto';
    const scans: CachedProjectScan[] = [];
    let sliceStart = Date.now();
    for (let i = 0; i < all.length; i++) {
      if (isCancelled?.()) return { projects: 0, entries: 0, updated: false, cancelled: true };
      scans.push(scanOneProject(all[i], install, tcRequest, cache));
      if (i + 1 < all.length && Date.now() - sliceStart >= sliceMs) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (isCancelled?.()) return { projects: 0, entries: 0, updated: false, cancelled: true };
        sliceStart = Date.now();
      }
    }
    if (isCancelled?.()) return { projects: 0, entries: 0, updated: false, cancelled: true };
    return finalizeIntellisensePass(store, folder, all, scans, cache);
  } catch (e) {
    return { projects: 0, entries: 0, updated: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface CacheOverridesResult {
  /** workspace folders whose settings.json could not be parsed */
  unreadable: string[];
  /** settings whose hand-edited value had the wrong runtime type — skipped,
   *  surfaced so the user learns WHY a key was not written */
  invalidSettings: string[];
}

/**
 * The cache overrides ALONE (round23 §5.4): writing the two workspace
 * settings keys needs no project scan, no toolchain resolution and no
 * database rebuild — a cheap entry for the settings-change listener (a full
 * ensureIntellisenseConfig on a big EVT workspace would stall the host just
 * because the user edited a cache setting). Runtime-typed (round24 §5.1 /
 * round25 §5.1): a hand-edited non-string path or non-number size is
 * skipped and REPORTED via invalidSettings instead of throwing inside the
 * configuration listener.
 */
export function applyCacheOverrides(): CacheOverridesResult {
  const writes: WorkspaceSettingWrite[] = [];
  const invalidSettings: string[] = [];
  // runtime types: get<T> is a compile-time assertion only — a hand-edited
  // settings value can be anything
  const rawPath = vscode.workspace.getConfiguration('mrvc').get<unknown>('intellisense.cachePath', '');
  // v0.3.8 user ruling: cache governance is GATED by cachePath — with no
  // path configured NOTHING is written. The old behavior let the size key
  // ride alone, so the schema default (5120) landed uninvited in every
  // workspace's settings.json at activation. cacheSize only takes effect
  // once a cachePath is set.
  if (rawPath === undefined || rawPath === null || (typeof rawPath === 'string' && rawPath.trim() === '')) {
    return { unreadable: [], invalidSettings: [] };
  }
  if (typeof rawPath !== 'string') {
    // present but the wrong type: reported so the user can fix it — still
    // nothing written (a size-only write was the old standalone shape)
    return { unreadable: [], invalidSettings: ['mrvc.intellisense.cachePath: not a string (skipped)'] };
  }
  const t = rawPath.trim();
  if (t) writes.push({ key: CACHE_PATH_KEY, value: t, kind: 'string' });
  const rawSize = vscode.workspace.getConfiguration('mrvc').get<unknown>('intellisense.cacheSize', 0);
  if (typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0) {
    // round26 §4.1: a fractional MB would floor to 0 (= "no cap" for
    // cpptools) — reject non-integers instead of writing a silent 0
    if (!Number.isInteger(rawSize)) {
      invalidSettings.push(`mrvc.intellisense.cacheSize: ${rawSize} is not a whole number of MB (skipped)`);
    } else {
      writes.push({ key: CACHE_SIZE_KEY, value: rawSize, kind: 'number' });
    }
  } else if (typeof rawSize === 'number' && rawSize < 0) {
    // round28 §3.2: a NEGATIVE value is reported (0 stays the silent opt-out)
    invalidSettings.push(`mrvc.intellisense.cacheSize: ${rawSize} MB is not a positive cap (skipped)`);
  } else if (rawSize !== undefined && rawSize !== null && rawSize !== 0 && typeof rawSize !== 'number') {
    invalidSettings.push('mrvc.intellisense.cacheSize: not a number (skipped)');
  }
  const unreadable: string[] = [];
  if (!writes.length) return { unreadable, invalidSettings };
  for (const wf of vscode.workspace.workspaceFolders ?? []) {
    try {
      const wfVscode = resolveContainedMetaDir(wf.uri.fsPath, ['.vscode'], true)!;
      const settingsInfo = assertContainedMetaFile(wfVscode, 'settings.json', true);
      const r = writeWorkspaceCacheSettings(settingsInfo.path, writes);
      if (r === 'unreadable') unreadable.push(wf.name);
    } catch {
      unreadable.push(wf.name);
    }
  }
  return { unreadable, invalidSettings };
}
