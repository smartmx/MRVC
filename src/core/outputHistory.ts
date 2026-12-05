/**
 * Persistent per-directory build write history for safe output cleanup (review
 * round8 P2-B). Stored OUTSIDE any build output directory at
 * `<projectRoot>/.vscode/mrvc/output-history.json`, keyed by canonical
 * platform-folded real directory path so shared multi-config output dirs and
 * renamed/removed source files retain verifiable ownership records.
 *
 * Only files genuinely written by `generateMakefiles` or modified/created
 * during a `make` invocation (verified via pre/post build snapshots) are
 * recorded — untouched pre-existing inputs (e.g. a vendor .o) are never
 * claimed. Every file deletion verifies regular-file status + SHA-256 match
 * via `mayReclaim` and prunes the history entry once unlinked.
 *
 * Pure Node — no vscode imports.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { AnsiArtifactEncoding } from './platformEncoding';

const CASE_FOLD = process.platform === 'win32';
const fold = (s: string): string => (CASE_FOLD ? s.toLowerCase() : s);
const toPosix = (s: string): string => s.split(path.sep).join('/');

export type WrittenFile = { rel: string; sha256: string };

export interface DirHistory {
  files: Map<string, string>;
  encoding?: AnsiArtifactEncoding;
  /** this directory was proven to be a build output directory — set by a
   *  clear whose generated-makefile anchor passed (round16 P3 #31) and by
   *  every recorded write; it survives the removal of individual files, so a
   *  later remove/clear still has ownership evidence after a keep-images
   *  clear deleted the makefile family. */
  owned: boolean;
}

export type PreBuildSnapshot = Map<string, { mtimeMs: number; size: number; sha256: string }>;

interface HistoryEntryJson {
  files: Record<string, string>;
  encoding?: AnsiArtifactEncoding;
  owned?: boolean;
}

interface HistoryFileJson {
  version: number;
  dirs: Record<string, HistoryEntryJson>;
}

export function outputHistoryPath(projectRoot: string): string {
  return path.join(projectRoot, '.vscode', 'mrvc', 'output-history.json');
}

/** Merge newly written files into an existing history map without dropping
 *  prior entries (supports renamed sources and multi-config shared dirs). */
export function updateHistory(previous: ReadonlyMap<string, string>, writes: readonly WrittenFile[]): Map<string, string> {
  const next = new Map<string, string>(previous);
  for (const { rel, sha256 } of writes) {
    next.set(fold(rel), sha256);
  }
  return next;
}

/** True only when `rel` has a recorded hash matching the current file on disk. */
export function mayReclaim(rel: string, currentSha: string, history: ReadonlyMap<string, string>): boolean {
  return history.get(fold(rel)) === currentSha;
}

/** SHA-256 of a regular non-symlink file, or undefined if missing/link/dir. */
export function sha256File(absPath: string): string | undefined {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    return createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return undefined;
  }
}

function resolveSafeChildDir(parentReal: string, childName: string, create: boolean): string | undefined {
  const target = path.join(parentReal, childName);
  let st: fs.Stats | undefined;
  for (let attempt = 0; attempt < 5 && !st; attempt++) {
    try {
      st = fs.lstatSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
      if (!create) return undefined;
      try {
        fs.mkdirSync(target);
      } catch (mkErr) {
        const code = (mkErr as NodeJS.ErrnoException)?.code;
        // (round16 P3 #33) another process created it between this lstat and
        // this mkdir — inspect what it made instead of failing the whole
        // record; the symlink/containment checks below still decide.
        if (code !== 'EEXIST') throw mkErr;
      }
    }
  }
  if (!st) throw new Error(`metadata path keeps vanishing: ${target}`);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing to use linked or non-directory metadata path: ${target}`);
  }
  const realTarget = fs.realpathSync.native(target);
  const parentPrefix = parentReal.endsWith(path.sep) ? parentReal : parentReal + path.sep;
  if (fold(realTarget) === fold(parentReal) || !fold(realTarget).startsWith(fold(parentPrefix))) {
    throw new Error(`refusing to use metadata path outside project root: ${target} -> ${realTarget}`);
  }
  return realTarget;
}

/** Validate and optionally create a nested metadata directory chain under `root`,
 *  refusing symlinks/junctions or paths that resolve outside `root`. */
export function resolveContainedMetaDir(root: string, segments: readonly string[], create: boolean): string | undefined {
  const absRoot = path.resolve(root);
  let curReal: string;
  try {
    curReal = fs.realpathSync.native(absRoot);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (!create) return undefined;
      fs.mkdirSync(absRoot, { recursive: true });
      curReal = fs.realpathSync.native(absRoot);
    } else {
      throw e;
    }
  }
  for (const seg of segments) {
    const next = resolveSafeChildDir(curReal, seg, create);
    if (!next) return undefined;
    curReal = next;
  }
  return curReal;
}

/** Validate a regular metadata file directly inside a containment-checked `realDir`. */
export function assertContainedMetaFile(
  realDir: string,
  fileName: string,
  allowMissing = true
): { path: string; exists: boolean } {
  const p = path.join(realDir, fileName);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT' && allowMissing) {
      return { path: p, exists: false };
    }
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`refusing to access linked or non-regular metadata file: ${p}`);
  }
  const realFile = fs.realpathSync.native(p);
  const dirPrefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
  if (!fold(realFile).startsWith(fold(dirPrefix))) {
    throw new Error(`refusing to access metadata file outside history directory: ${p} -> ${realFile}`);
  }
  return { path: p, exists: true };
}

function resolveSafeHistoryDir(projectRoot: string, create: boolean): string | undefined {
  return resolveContainedMetaDir(projectRoot, ['.vscode', 'mrvc'], create);
}

const HISTORY_LOCK_NAME = 'output-history.lock';
const HISTORY_LOCK_STALE_MS = 15_000;
const HISTORY_IGNORE_ENTRIES = ['output-history.json', HISTORY_LOCK_NAME, `${HISTORY_LOCK_NAME}.stale.*`] as const;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

/** File-system codes that mean "the name is momentarily busy", never fatal:
 *  Windows reports EPERM/EACCES while another process's lock file sits in its
 *  delete-pending window (round16 P3 #32), EBUSY for a held file. */
function lockContentionCode(code: string | undefined): boolean {
  return code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/** the owner-token text this module writes into its lock files
 *  (`<pid>:<createdAt>:<hex nonce>`); a claimed file holding anything else
 *  was not provably written by these lock writers. */
function isOwnerTokenText(text: string): boolean {
  return /^\d+:\d+:[0-9a-f]+$/.test(text.trim());
}

/** Cross-process owner-safe lock around output-history read-modify-write sequences
 *  (review round36 P3 / round37 P3): uses `wx` lockfile creation with a unique
 *  owner token, atomic rename claim for stale-lock recovery (never bare unlink),
 *  and token-verified unlock so one process never removes another's live lock. */
export function withHistoryLock<T>(realMrvcDir: string, fn: () => T, timeoutMs = 1000): T {
  const lockPath = path.join(realMrvcDir, HISTORY_LOCK_NAME);
  const ownerToken = `${process.pid}:${Date.now()}:${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${ownerToken}\n`, 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (e) {
      // EPERM/EACCES are contention on Windows (another process's lock file
      // in its delete-pending window) — wait/reclaim like EEXIST, never fail
      // the whole history write (round16 P3 #32)
      if (!lockContentionCode((e as NodeJS.ErrnoException)?.code)) throw e;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`refusing linked or non-regular lock file: ${lockPath}`);
        }
        if (Date.now() - st.mtimeMs > HISTORY_LOCK_STALE_MS) {
          const claimPath = path.join(realMrvcDir, `${HISTORY_LOCK_NAME}.stale.${process.pid}.${randomBytes(4).toString('hex')}`);
          let claimed = false;
          try {
            fs.renameSync(lockPath, claimPath);
            claimed = true;
          } catch (renErr) {
            const code = (renErr as NodeJS.ErrnoException)?.code;
            // ENOENT: the lock vanished between the lstat and the rename —
            // retry through the bounded wait rather than spinning here
            if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM' && code !== 'EBUSY') throw renErr;
          }
          if (claimed) {
            let keepClaim = false;
            try {
              const claimSt = fs.lstatSync(claimPath);
              if (!claimSt.isSymbolicLink() && claimSt.isFile() && Date.now() - claimSt.mtimeMs > HISTORY_LOCK_STALE_MS) {
                // still stale: nobody's live lock — dropping it is safe
                fs.unlinkSync(claimPath);
                continue;
              }
              if (!claimSt.isSymbolicLink() && claimSt.isFile()) {
                // A LIVE lock was parked by our rename. Verify the claim
                // content is one of this module's owner-token locks before
                // restoring it — unreadable/unrecognized content is never
                // discarded on the assumption that it was safe to drop.
                let claimText: string | undefined;
                try {
                  claimText = fs.readFileSync(claimPath, 'utf-8');
                } catch {
                  claimText = undefined;
                }
                if (claimText === undefined || !isOwnerTokenText(claimText)) {
                  keepClaim = true;
                } else {
                  try {
                    // Non-replace restore WITHOUT hard links (round16 P3
                    // #34): copyFileSync with COPYFILE_EXCL works on volumes
                    // without link support and fails with EEXIST when another
                    // process acquired the name meanwhile, so a live claim is
                    // never overwritten and never silently dropped.
                    fs.copyFileSync(claimPath, lockPath, fs.constants.COPYFILE_EXCL);
                  } catch (copyErr) {
                    const code = (copyErr as NodeJS.ErrnoException)?.code;
                    // EEXIST: a fresh lock now owns the name — safe to drop
                    // the claim. ENOENT: the claim vanished. Anything else:
                    // we neither restored it nor proved it safe to drop —
                    // keep it instead of losing a possibly-live lock.
                    if (code !== 'EEXIST' && code !== 'ENOENT') keepClaim = true;
                  }
                }
              }
            } finally {
              if (!keepClaim) {
                try {
                  fs.unlinkSync(claimPath);
                } catch {
                  // ignore stale claim cleanup failure
                }
              }
            }
            if (keepClaim) {
              // the claim could neither be restored nor proven safe to drop:
              // refuse to enter the critical section instead of running it
              // while the parked (possibly live) holder still may
              throw new Error(`output-history lock claim could not be restored without overwriting: ${claimPath}`);
            }
          }
        }
      } catch (statErr) {
        const code = (statErr as NodeJS.ErrnoException)?.code;
        // ENOENT: the lock vanished between the open and the lstat; EPERM /
        // EACCES / EBUSY: momentary contention — both retry through the
        // bounded wait below instead of failing here.
        if (code !== 'ENOENT' && !lockContentionCode(code)) throw statErr;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for output-history lock: ${lockPath}`);
      }
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const info = assertContainedMetaFile(realMrvcDir, HISTORY_LOCK_NAME, true);
      if (info.exists && fs.readFileSync(info.path, 'utf-8').trim() === ownerToken) {
        fs.unlinkSync(info.path);
      }
    } catch {
      // ignore unlock error or foreign takeover
    }
  }
}

function validateHistoryStore(raw: unknown, file: string): HistoryFileJson {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`corrupted output history "${file}": expected a JSON object — inspect or remove it and rebuild`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error(`unsupported output history version in "${file}": ${String(obj.version)} — inspect or remove it and rebuild`);
  }
  if (!obj.dirs || typeof obj.dirs !== 'object' || Array.isArray(obj.dirs)) {
    throw new Error(`corrupted output history "${file}": missing "dirs" object — inspect or remove it and rebuild`);
  }
  const dirs: Record<string, HistoryEntryJson> = {};
  for (const [k, v] of Object.entries(obj.dirs as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new Error(`corrupted output history "${file}": invalid directory entry for "${k}"`);
    }
    const entry = v as Record<string, unknown>;
    if (!entry.files || typeof entry.files !== 'object' || Array.isArray(entry.files)) {
      throw new Error(`corrupted output history "${file}": invalid files map for "${k}"`);
    }
    if (entry.encoding !== undefined && typeof entry.encoding !== 'string') {
      throw new Error(`corrupted output history "${file}": invalid encoding for "${k}"`);
    }
    if (entry.owned !== undefined && typeof entry.owned !== 'boolean') {
      throw new Error(`corrupted output history "${file}": invalid ownership flag for "${k}"`);
    }
    const cleanFiles: Record<string, string> = {};
    for (const [fk, fv] of Object.entries(entry.files as Record<string, unknown>)) {
      if (typeof fv !== 'string' || !fv) {
        throw new Error(`corrupted output history "${file}": invalid hash entry "${fk}" for "${k}"`);
      }
      cleanFiles[fk] = fv;
    }
    dirs[k] = {
      files: cleanFiles,
      ...(typeof entry.encoding === 'string' ? { encoding: entry.encoding as AnsiArtifactEncoding } : {}),
      ...(entry.owned === true ? { owned: true } : {}),
    };
  }
  return { version: 1, dirs };
}

interface ReadHistoryMeta {
  store: HistoryFileJson;
  filePath?: string;
  size?: number;
  mtimeMs?: number;
}

function readHistoryStoreWithMeta(projectRoot: string): ReadHistoryMeta {
  const realMrvcDir = resolveSafeHistoryDir(projectRoot, false);
  if (!realMrvcDir) return { store: { version: 1, dirs: {} } };
  const fileInfo = assertContainedMetaFile(realMrvcDir, 'output-history.json', true);
  if (!fileInfo.exists) return { store: { version: 1, dirs: {} } };
  let parsed: unknown;
  let rawBuf: Buffer;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(fileInfo.path);
    rawBuf = fs.readFileSync(fileInfo.path);
    parsed = JSON.parse(rawBuf.toString('utf-8'));
  } catch (e) {
    throw new Error(
      `unreadable or corrupted output history "${fileInfo.path}" (${e instanceof Error ? e.message : String(e)}) — refusing unverified deletion; inspect or remove the file and rebuild`
    );
  }
  return {
    store: validateHistoryStore(parsed, fileInfo.path),
    filePath: fileInfo.path,
    size: rawBuf.length,
    mtimeMs: st.mtimeMs,
  };
}

function readHistoryStore(projectRoot: string): HistoryFileJson {
  return readHistoryStoreWithMeta(projectRoot).store;
}

/** Verify the store file read earlier is still present and untouched before
 *  skipping a rewrite (final review P3-2: restores self-healing if an external
 *  actor deleted or truncated output-history.json in the read-to-skip window). */
function historyFileStillIntact(meta: ReadHistoryMeta): boolean {
  if (!meta.filePath || meta.size === undefined || meta.mtimeMs === undefined) return false;
  try {
    const st = fs.lstatSync(meta.filePath, { throwIfNoEntry: false });
    return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size === meta.size && st.mtimeMs === meta.mtimeMs);
  } catch {
    return false;
  }
}

function appendGitignoreEntriesUnlocked(realMrvcDir: string, entries: readonly string[]): void {
  const info = assertContainedMetaFile(realMrvcDir, '.gitignore', true);
  if (!info.exists) {
    fs.writeFileSync(info.path, entries.join('\n') + '\n', { encoding: 'utf-8', flag: 'wx' });
    return;
  }
  const raw = fs.readFileSync(info.path, 'utf-8');
  const lines = raw.split(/\r?\n/);
  const existing = new Set(lines.map((l) => l.trim()).filter((l) => l.length > 0));
  const missing = entries.filter((e) => !existing.has(e) && !existing.has('/' + e));
  if (!missing.length) return;
  const prefix = raw.length === 0 || raw.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(info.path, `${prefix}${missing.join('\n')}\n`, 'utf-8');
}

/** Shared locked append-only maintenance for `<projectRoot>/.vscode/mrvc/.gitignore`
 *  (review round39 P3 / round11 D): serializes receipt and history writers
 *  through the cross-process history lock and verifies every entry is present on
 *  disk afterwards before returning `true`. */
export function ensureMrvcGitignoreEntries(
  mrvcDir: string,
  entries: readonly string[],
  opts?: { alreadyLocked?: boolean }
): boolean {
  try {
    if (!entries.length) return true;
    const realMrvcDir = fs.realpathSync.native(mrvcDir);
    if (opts?.alreadyLocked) {
      appendGitignoreEntriesUnlocked(realMrvcDir, entries);
    } else {
      withHistoryLock(realMrvcDir, () => appendGitignoreEntriesUnlocked(realMrvcDir, entries));
    }
    const info = assertContainedMetaFile(realMrvcDir, '.gitignore', true);
    if (!info.exists) return false;
    const lines = fs.readFileSync(info.path, 'utf-8').split(/\r?\n/).map((l) => l.trim());
    return entries.every((e) => lines.includes(e) || lines.includes('/' + e));
  } catch {
    return false;
  }
}

function ensureHistoryIgnore(realMrvcDir: string): boolean {
  return ensureMrvcGitignoreEntries(realMrvcDir, HISTORY_IGNORE_ENTRIES, { alreadyLocked: true });
}

function writeHistoryStore(projectRoot: string, store: HistoryFileJson): void {
  const realMrvcDir = resolveSafeHistoryDir(projectRoot, true)!;
  const fileInfo = assertContainedMetaFile(realMrvcDir, 'output-history.json', true);
  if (!ensureHistoryIgnore(realMrvcDir)) {
    throw new Error('refusing to write output-history.json: .gitignore entries could not be confirmed');
  }
  const tmp = path.join(realMrvcDir, `output-history.json.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    // compact on disk: output-history.json routinely holds tens of thousands
    // of entries (24k outputs ≈ 2.4 MB pretty-printed); the file is machine
    // state, read by JSON.parse only (round16 perf P1)
    fs.writeFileSync(tmp, JSON.stringify(store) + '\n', { encoding: 'utf-8', flag: 'wx' });
    assertContainedMetaFile(realMrvcDir, 'output-history.json', true);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, fileInfo.path);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          sleepSync(10);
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
}

function resolveContainedRealDir(projectRoot: string, buildDir: string): string | undefined {
  const root = path.resolve(projectRoot);
  const d = path.resolve(root, buildDir);
  try {
    const lst = fs.lstatSync(d);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return undefined;
    const realR = fs.realpathSync.native(root);
    const realD = fs.realpathSync.native(d);
    const realPrefix = realR.endsWith(path.sep) ? realR : realR + path.sep;
    if (fold(realD) === fold(realR) || !fold(realD).startsWith(fold(realPrefix))) return undefined;
    return realD;
  } catch {
    return undefined;
  }
}

function safeChildPath(realDir: string, rel: string): { normRel: string; abs: string } | undefined {
  const normRel = toPosix(rel).replace(/^\/+/, '');
  if (!normRel || normRel === '.' || normRel === '..' || normRel.startsWith('../')) return undefined;
  const abs = path.resolve(realDir, normRel);
  const prefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
  if (!fold(abs).startsWith(fold(prefix))) return undefined;
  return { normRel, abs };
}

/** Load recorded write history for one physical output directory (`realDir`). */
export function loadDirHistory(projectRoot: string, realDir: string): DirHistory {
  const store = readHistoryStore(projectRoot);
  const entry = store.dirs[fold(realDir)];
  if (!entry) return { files: new Map(), owned: false };
  return {
    files: new Map<string, string>(Object.entries(entry.files)),
    encoding: entry.encoding,
    owned: entry.owned === true,
  };
}

/**
 * Record specific relative files genuinely written inside `buildDir` (e.g. from
 * `generateMakefiles`). Never scans arbitrary directory contents.
 */
export function recordWrittenFiles(
  projectRoot: string,
  buildDir: string,
  relPaths: readonly string[],
  encoding?: AnsiArtifactEncoding
): void {
  try {
    const realD = resolveContainedRealDir(projectRoot, buildDir);
    if (!realD) return;
    const writes: WrittenFile[] = [];
    for (const rawRel of relPaths) {
      const target = safeChildPath(realD, rawRel);
      if (!target) continue;
      const sha256 = sha256File(target.abs);
      if (sha256) writes.push({ rel: target.normRel, sha256 });
    }
    commitWrittenFiles(projectRoot, realD, writes, encoding);
  } catch {
    // history recording is best-effort; never fail a build/generate
  }
}

/** Record files whose SHA-256 is already known — the generator hashes the
 *  exact encoded buffer it just wrote, so the same bytes need not be read
 *  back from disk (round16 perf P1). Containment/type checks are unchanged. */
export function recordWrittenFilesWithHashes(
  projectRoot: string,
  buildDir: string,
  hashes: ReadonlyMap<string, string>,
  encoding?: AnsiArtifactEncoding
): void {
  try {
    const realD = resolveContainedRealDir(projectRoot, buildDir);
    if (!realD) return;
    const writes: WrittenFile[] = [];
    for (const [rel, sha256] of hashes) {
      const target = safeChildPath(realD, rel);
      if (!target || !sha256) continue;
      // preserve regular-file / non-symlink parity with recordWrittenFiles
      // without reading file contents back (round16 perf P1 review P3-2)
      const st = fs.lstatSync(target.abs, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      writes.push({ rel: target.normRel, sha256 });
    }
    commitWrittenFiles(projectRoot, realD, writes, encoding);
  } catch {
    // best-effort
  }
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function commitWrittenFiles(
  projectRoot: string,
  realD: string,
  writes: readonly WrittenFile[],
  encoding?: AnsiArtifactEncoding
): void {
  if (!writes.length && !encoding) return;
  const realMrvcDir = resolveSafeHistoryDir(projectRoot, true)!;
  withHistoryLock(realMrvcDir, () => {
    const readMeta = readHistoryStoreWithMeta(projectRoot);
    const store = readMeta.store;
    const dirKey = fold(realD);
    const prevEntry = store.dirs[dirKey];
    const prevMap = new Map<string, string>(prevEntry ? Object.entries(prevEntry.files) : []);
    const nextMap = updateHistory(prevMap, writes);
    const nextEncoding = encoding ?? prevEntry?.encoding;
    const filesObj: Record<string, string> = {};
    for (const [k, v] of nextMap) filesObj[k] = v;
    // Nothing changed and the ownership proof is already on disk (the common
    // case: every build regenerates byte-identical makefiles): skip the
    // whole-file JSON rewrite (round16 perf P1), PROVIDED the store file we
    // read is still intact on disk (final review P3-2: external delete or
    // truncation falls through to writeHistoryStore and self-heals). The
    // IGNORE invariant is never skipped with it (fail closed).
    if (
      prevEntry?.owned === true &&
      prevEntry.encoding === nextEncoding &&
      mapsEqual(prevMap, nextMap) &&
      historyFileStillIntact(readMeta)
    ) {
      if (!ensureHistoryIgnore(realMrvcDir)) {
        throw new Error('refusing to leave output-history.json unignored');
      }
      return;
    }
    store.dirs[dirKey] = {
      files: filesObj,
      encoding: nextEncoding,
      // a recorded write proves this directory is build output (round16 P3 #31)
      owned: true,
    };
    writeHistoryStore(projectRoot, store);
  });
}

/**
 * Record that `buildDir` is (still) proven to be THIS build's output
 * directory. A keep-images clear deletes the generated makefile family — the
 * usual ownership anchor — while the directory keeps existing; this durable
 * directory-level record lets a later remove/clear prove ownership without
 * it (round16 P3 #31). Best effort, like the file records.
 */
export function recordDirOwned(projectRoot: string, buildDir: string): void {
  try {
    const realD = resolveContainedRealDir(projectRoot, buildDir);
    if (!realD) return;
    const realMrvcDir = resolveSafeHistoryDir(projectRoot, true)!;
    withHistoryLock(realMrvcDir, () => {
      const readMeta = readHistoryStoreWithMeta(projectRoot);
      const store = readMeta.store;
      const dirKey = fold(realD);
      const prevEntry = store.dirs[dirKey];
      if (prevEntry?.owned && historyFileStillIntact(readMeta)) {
        if (!ensureHistoryIgnore(realMrvcDir)) {
          throw new Error('refusing to leave output-history.json unignored');
        }
        return;
      }
      store.dirs[dirKey] = {
        files: prevEntry?.files ?? {},
        ...(prevEntry?.encoding ? { encoding: prevEntry.encoding } : {}),
        owned: true,
      };
      writeHistoryStore(projectRoot, store);
    });
  } catch {
    // best-effort: the next anchored clear records it again
  }
}

/** Snapshot candidate output files right BEFORE `make` runs so post-build
 *  recording can tell which files `make` actually created or updated. */
export function snapshotExistingOutputs(buildDir: string, relPaths: readonly string[]): PreBuildSnapshot {
  const snap: PreBuildSnapshot = new Map();
  try {
    const lstDir = fs.lstatSync(buildDir);
    if (lstDir.isSymbolicLink() || !lstDir.isDirectory()) return snap;
    const realD = fs.realpathSync.native(buildDir);
    for (const rawRel of relPaths) {
      const target = safeChildPath(realD, rawRel);
      if (!target) continue;
      try {
        // throwIfNoEntry avoids an exception per absent candidate (the .su
        // entries of a non-analysis build are always absent); non-ENOENT
        // errors still land in the per-file catch below
        const st = fs.lstatSync(target.abs, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        const sha256 = createHash('sha256').update(fs.readFileSync(target.abs)).digest('hex');
        snap.set(fold(target.normRel), { mtimeMs: st.mtimeMs, size: st.size, sha256 });
      } catch {
        // absent or unreadable — omitted from pre-build snapshot
      }
    }
  } catch {
    // best-effort
  }
  return snap;
}

/** Record candidate outputs that were created or modified during `make`.
 *  Pre-existing untouched files are never claimed. */
export function recordBuildOutputs(
  projectRoot: string,
  buildDir: string,
  relPaths: readonly string[],
  before: PreBuildSnapshot
): void {
  try {
    const realD = resolveContainedRealDir(projectRoot, buildDir);
    if (!realD) return;
    const writes: WrittenFile[] = [];
    for (const rawRel of relPaths) {
      const target = safeChildPath(realD, rawRel);
      if (!target) continue;
      try {
        const st = fs.lstatSync(target.abs, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        const prev = before.get(fold(target.normRel));
        if (!prev || st.mtimeMs !== prev.mtimeMs || st.size !== prev.size) {
          // stat alone proves make created/rewrote it: hash once and commit directly
          const sha = createHash('sha256').update(fs.readFileSync(target.abs)).digest('hex');
          writes.push({ rel: target.normRel, sha256: sha });
          continue;
        }
        // same mtime & size: hash once and reuse that digest if content changed
        // (avoids a second read through recordWrittenFiles — round16 perf P1 review P3-2)
        const sha = createHash('sha256').update(fs.readFileSync(target.abs)).digest('hex');
        if (sha !== prev.sha256) writes.push({ rel: target.normRel, sha256: sha });
      } catch {
        // absent
      }
    }
    if (writes.length) commitWrittenFiles(projectRoot, realD, writes);
  } catch {
    // best-effort
  }
}

/** Remove deleted file entries from `realDir`'s history after successful unlink. */
export function pruneDeletedHistory(projectRoot: string, realDir: string, deletedRels: readonly string[]): void {
  if (!deletedRels.length) return;
  try {
    const realMrvcDir = resolveSafeHistoryDir(projectRoot, false);
    if (!realMrvcDir) return;
    withHistoryLock(realMrvcDir, () => {
      const store = readHistoryStore(projectRoot);
      const dirKey = fold(realDir);
      const entry = store.dirs[dirKey];
      if (!entry) return;
      let changed = false;
      for (const rel of deletedRels) {
        const k = fold(rel);
        if (k in entry.files) {
          delete entry.files[k];
          changed = true;
        }
      }
      if (!changed) return;
      // an emptied directory KEEPS its entry when it is a proven build output
      // directory: the ownership flag is the only evidence left after a clear
      // deleted every recorded file (round16 P3 #31)
      if (Object.keys(entry.files).length === 0 && entry.owned !== true) {
        delete store.dirs[dirKey];
      }
      writeHistoryStore(projectRoot, store);
    });
  } catch {
    // best-effort
  }
}
