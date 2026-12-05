import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawnSync } from 'child_process';

export interface AcquireLinkLockOptions {
  /** Human-readable description of the operation holding the lock. */
  owner?: string;
  /** Override lock file path (defaults to MRVC_LINK_LOCK_PATH or ~/.mrvc/link-op.lock). */
  lockPath?: string;
  /** The lease in milliseconds, counted from the holder's last renewal, after
   *  which an existing lock counts as expired and is taken over (default
   *  30 min). It is recorded in the lock and a holder renews it while it
   *  holds the lock, so the lease of the HOLDER decides when its lock
   *  expires — a caller with a shorter one does not take a live lock. A lock
   *  written by an older build never renews; its holder is kept while its
   *  process runs, at most 6 hours. */
  staleMs?: number;
}

export interface LinkLockHandle {
  lockPath: string;
  release(): void;
  /** Touch the lock now, synchronously (round16 P3 #36): the interval that
   *  renews a held lock cannot run while the holder is inside a long
   *  synchronous loop (an export walking a large tree), so such a holder
   *  calls this between phases to keep its lease fresh. Best effort, like
   *  the interval: a missing/replaced/deleted lock is left alone. */
  renew(): void;
}

export type AcquireLinkLockResult =
  | { acquired: true; handle: LinkLockHandle; lockPath: string }
  | {
      acquired: false;
      lockPath: string;
      owner?: string;
      pid?: number;
      reason: 'held' | 'symlink' | 'io_error';
      error?: string;
    };

interface LockPayload {
  pid: number;
  nonce: string;
  owner: string;
  createdAt: number;
  /** in every lock this build writes: the holder renews the file's mtime
   *  while it holds the lock. Absent from files left by older builds. */
  renews?: boolean;
  /** the lease the holder acquired with (staleMs): when its lock expires.
   *  Absent from files left by older builds. */
  lease?: number;
}

interface LockInfo {
  payload?: LockPayload;
  /** false when the payload carried no usable `createdAt` and the file's
   *  mtime stood in for it */
  createdAtKnown: boolean;
  mtimeMs: number;
  size: number;
  /** the text of a reclaimer's placeholder (takeStaleLock), when that is
   *  what the file holds */
  marker?: string;
  /** the process that planted that placeholder, when its text names one */
  markerPid?: number;
  /** dev:ino — what tells the file read from whatever stands at the name a
   *  moment later. Undefined where the file system reports none. */
  id?: string;
}

/** What a reclaimer plants at the lock path while it examines the file it
 *  took (takeStaleLock). Deliberately NOT JSON: the file reads as "a creator
 *  between open() and write()" to everyone else — no holder, given the grace
 *  period — and its text names the process that planted it, so that only
 *  that one removes it and everyone can wait for it to be done. */
const PLACEHOLDER_PREFIX = 'MRVC-LOCK-PLACEHOLDER ';

/** A file moved out of the lock's way (takeStaleLock, release) keeps the lock
 *  file's name plus this infix, the moving process's PID and the time. */
const PARKED_INFIX = '.stale.';

const DEFAULT_STALE_MS = 30 * 60 * 1000;
/** Bounded look-again cycles for one acquisition. Two are the normal fare
 *  for a stale lock (take it, create our own); every race with another
 *  process costs one more, so the rest is margin under contention. */
const MAX_ROUNDS = 6;
/** A lock file WITHOUT a readable payload is either a creator still between
 *  open() and write() (milliseconds) or an abandoned empty / half-written
 *  file. Past this grace it counts as abandoned instead of blocking every
 *  hardware operation until the stale threshold (round15 P2 #14). */
const MAX_MALFORMED_GRACE_MS = 5_000;
/** Nobody keeps the link for ever. A lock written by an older build never
 *  renews; its holder — still running, the process start time says so — keeps
 *  it at most this long. The same bound ends every lock whose file carries no
 *  usable creation time. */
const HARD_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** A process start time comes from a different clock (boot time + ticks, 1 s
 *  resolution on some platforms) than the wall-clock `createdAt` in the lock. */
const START_CLOCK_TOLERANCE_MS = 3_000;
/** A lock file without payload that was written a moment ago is a creator
 *  between open() and write(). Look again for a few milliseconds (no
 *  sleeping) before the link is reported as busy. */
const CREATOR_WINDOW_MS = 50;
const CREATOR_SPIN_MS = 5;
/** File-system refusals that pass by themselves: a lock name lingering in
 *  delete-pending while another process still has the released file open for
 *  reading (exclusive create answers EPERM), a file held for a moment by a
 *  scanner, a rename refused while a reader has the file open. One
 *  acquisition waits them out for this long in total; past it the refusal is
 *  reported as what it is — an I/O error, never a judgement about the lock. */
const IO_WAIT_MS = 50;
/** of that, how long is waited without a real sleep (one costs 15 ms on Windows) */
const IO_SPIN_MS = 4;
const TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** How long an acquisition waits for another process's reclaimer placeholder
 *  to clear (bound by the grace period as well): its owner finishes within a
 *  few syscalls, or — a slow share, contention — in fractions of a second. */
const PLACEHOLDER_WAIT_MS = 1_000;
/** A parked file is touched by nobody while its owner may still be at work:
 *  any take is over within fractions of a second, even on a slow share. */
const PARKED_MIN_AGE_MS = 2_000;
/** How far back a file of this process that could not be unlinked is dated:
 *  past every lease, so the next reader finds it expired instead of held. */
const EXPIRED_MS = 12 * 60 * 60 * 1000;

export function defaultLinkLockPath(): string {
  const override = process.env.MRVC_LINK_LOCK_PATH?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.mrvc', 'link-op.lock');
}

/** owner stamped by the WCH-LinkUtility session (vscode flash.ts). It holds
 *  the same cross-process lock while its GUI runs, but build-type operations
 *  ignore it (round16 P3 #17): a utility session does not write the project's
 *  output tree, while flash/power operations still refuse on it. */
export const LINK_UTILITY_OWNER = 'vscode:WCH-LinkUtility';

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists under another user/elevation; only ESRCH proves absence.
    return code !== 'ESRCH';
  }
}

/** dev:ino of a file — or undefined where the file system reports none */
function fileIdentity(st: fs.BigIntStats): string | undefined {
  return st.ino === 0n ? undefined : `${st.dev}:${st.ino}`;
}

function isRegular(st: fs.BigIntStats): boolean {
  return !st.isSymbolicLink() && st.isFile();
}

/** Whether a symbolic link (or junction) really stands there: `readlink` can
 *  name it. A stat taken while the name is renamed, replaced or deleted may
 *  come back as a reparse point of no kind there is (seen on an SMB share). */
function namesALink(file: string): boolean {
  try {
    fs.readlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function nonRegular(lockPath: string): Error {
  return Object.assign(new Error(`Refusing non-regular lock file: ${lockPath}`), { code: 'MRVC_SYMLINK' });
}

function placeholderPid(marker: string): number | undefined {
  const m = /^MRVC-LOCK-PLACEHOLDER (\d+) /.exec(marker);
  return m ? Number(m[1]) : undefined;
}

/** The file at a lock-related path, as far as it can be read right now.
 *  Undefined when nothing stands there. Throws `MRVC_SYMLINK` for a link or
 *  a non-regular file, and the file system's own error when a file stands
 *  there but cannot be read — such a file is never judged (see IoWait): a
 *  live lock refused for a moment by a scanner must not pass for an abandoned
 *  one. */
function readLockInfo(file: string): LockInfo | undefined {
  let st: fs.BigIntStats | undefined;
  try {
    st = fs.lstatSync(file, { bigint: true });
  } catch {
    return undefined;
  }
  for (let look = 0; st.isSymbolicLink() && !namesALink(file) && look < 2; look++) {
    try {
      st = fs.lstatSync(file, { bigint: true });
    } catch {
      return undefined;
    }
  }
  if (!isRegular(st)) throw nonRegular(file);
  const id = fileIdentity(st);
  const mtimeMs = Number(st.mtimeNs) / 1e6;
  const size = Number(st.size);
  if (st.size === 0n) return { createdAtKnown: false, mtimeMs, size, id }; // nothing written yet
  const raw = fs.readFileSync(file, 'utf8');
  if (raw.startsWith(PLACEHOLDER_PREFIX)) {
    return { createdAtKnown: false, mtimeMs, size, id, marker: raw, markerPid: placeholderPid(raw) };
  }
  let parsed: Partial<LockPayload> | undefined;
  try {
    parsed = JSON.parse(raw) as Partial<LockPayload>;
  } catch {
    // Partially written or malformed lock file: no payload identifies a holder.
  }
  if (parsed && typeof parsed.pid === 'number' && typeof parsed.nonce === 'string') {
    const recorded = parsed.createdAt;
    const createdAtKnown = typeof recorded === 'number' && Number.isFinite(recorded);
    return {
      payload: {
        pid: parsed.pid,
        nonce: parsed.nonce,
        owner: typeof parsed.owner === 'string' ? parsed.owner : 'unknown',
        createdAt: createdAtKnown ? recorded : mtimeMs,
        renews: parsed.renews === true,
        lease: typeof parsed.lease === 'number' && Number.isFinite(parsed.lease) && parsed.lease > 0 ? parsed.lease : undefined,
      },
      createdAtKnown,
      mtimeMs,
      size,
      id,
    };
  }
  return { createdAtKnown: false, mtimeMs, size, id };
}

function readLock(file: string): LockInfo | undefined {
  try {
    return readLockInfo(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined; // vanished between the stat and the read
    throw err;
  }
}

/** whether two reads saw the same lock file: same file (identity), same
 *  text (or placeholder marker), same size and same mtime. For a file without
 *  payload the mtime is all there is — one past the grace period cannot share
 *  it with a file created just now. */
function sameLockFile(a: LockInfo, b: LockInfo): boolean {
  return (
    a.id === b.id &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size &&
    a.marker === b.marker &&
    a.payload?.pid === b.payload?.pid &&
    a.payload?.nonce === b.payload?.nonce
  );
}

/** Wall-clock start time (ms since the epoch) of a live process, or undefined
 *  when it cannot be established (a process we may not query, a failed
 *  query). Consulted ONLY for a lock file written by an older build — one
 *  that never renews its lease — once that lease ran out: it tells a holder
 *  whose long build or download is legitimately still running from a crashed
 *  holder whose PID the OS already handed to a NEW process (round15 P2 #13). */
function processStartMs(pid: number): number | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'win32') {
    const exe = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const r = spawnSync(
      fs.existsSync(exe) ? exe : 'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `$ErrorActionPreference='Stop'; ([DateTimeOffset]([System.Diagnostics.Process]::GetProcessById(${pid})).StartTime).ToUnixTimeMilliseconds()`,
      ],
      { encoding: 'utf8', timeout: 8000, windowsHide: true }
    );
    const ms = Number((r.stdout ?? '').trim());
    return r.status === 0 && Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  if (process.platform === 'linux') {
    try {
      // /proc/<pid>/stat field 22 (starttime) counts clock ticks since boot;
      // the remaining fields start at 3 (state) once the comm "…)" is gone.
      // USER_HZ is 100 on every Linux kernel a userspace process sees.
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      const btime = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1]);
      if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return undefined;
      return btime * 1000 + startTicks * 10;
    } catch {
      return undefined;
    }
  }
  // darwin and other POSIX: elapsed time since the process started
  const r = spawnSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 8000 });
  // [[dd-]hh:]mm:ss
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec((r.stdout ?? '').trim());
  if (r.status !== 0 || !m) return undefined;
  const seconds = Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
  return Date.now() - seconds * 1000;
}

/** Test seam for the PID-reuse discriminator (the unit tests SKIP that case
 *  on a platform where no process start time can be read). */
export function processStartMsForTests(pid: number): number | undefined {
  return processStartMs(pid);
}

/** nonces of the locks THIS process holds right now, keyed by lock path */
const heldNonces = new Set<string>();
const nonceKey = (lockPath: string, nonce: string): string => `${lockPath}\u0000${nonce}`;

/** a usable lease length: callers pass nothing or a positive number of ms */
function leaseMs(staleMs: number | undefined): number {
  return typeof staleMs === 'number' && Number.isFinite(staleMs) && staleMs > 0 ? staleMs : DEFAULT_STALE_MS;
}

/** how often a holder touches its lock: a fifth of the lease, kept between
 *  20 ms and one minute (a nonsensical lease must not become a busy loop) */
function renewalIntervalMs(staleMs: number): number {
  return Math.min(60_000, Math.max(20, Math.floor(leaseMs(staleMs) / 5)));
}

/** age of a lock file's last write. A timestamp in the future — the system
 *  clock was set back after the file was written — counts as no age at all:
 *  the grace period and the lease start now, instead of when the clock
 *  catches up with the file. */
function lockAgeMs(info: LockInfo, now: number): number {
  return now - Math.min(info.mtimeMs, now);
}

/** Decide whether an existing lock file may be taken over. Conservative by
 *  design: every doubt resolves to "held" — refusing an operation is
 *  recoverable, two WCH-Link sessions on one probe are not. */
function isReclaimable(info: LockInfo, lockPath: string, staleMs: number, malformedGraceMs: number, hardMaxMs: number, now: number): boolean {
  if (info.markerPid !== undefined && (info.markerPid === process.pid || !isPidAlive(info.markerPid))) {
    // A reclaimer's placeholder whose planter is gone (or is this process,
    // and no take of ours is in flight): nobody will finish that take.
    return true;
  }
  const p = info.payload;
  if (!p) {
    // Empty / half-written file: its creator finishes within milliseconds
    // (round15 P2 #14); past the grace nobody is coming.
    return lockAgeMs(info, now) > malformedGraceMs;
  }
  if (p.pid === process.pid) {
    // Ours only while a live handle in THIS process carries that nonce (a
    // re-entrant acquisition is refused like anyone else's). Otherwise the
    // file was left by a release that could not unlink, or by a predecessor
    // that happened to get our PID: nothing here holds it. (The registry is
    // per thread; every MRVC process that takes this lock is single-threaded.)
    return !heldNonces.has(nonceKey(lockPath, p.nonce));
  }
  if (!isPidAlive(p.pid)) return true;
  // The lease of the HOLDER decides when its lock expires: that is the rhythm
  // it renews on, and a checker that happens to pass a shorter staleMs must
  // not take a lock that is alive and renewing.
  if (lockAgeMs(info, now) <= Math.max(staleMs, p.lease ?? 0)) return false;

  // The lease ran out although the PID is alive.
  if (p.renews) {
    // Written by a build that renews while it holds the lock (this one): a
    // whole lease without a renewal means nobody is coming back for it — the
    // holder crashed and the OS handed its PID on, or its release could not
    // unlink the file. The expiry stands, whatever process wears the PID
    // now; no process start time is asked for (a PowerShell round trip on
    // the caller's thread).
    return true;
  }
  // Written by an OLDER build, which never renews: its long build or
  // download may legitimately still be running, so it is kept — but not for ever.
  if (lockAgeMs(info, now) > hardMaxMs) return true;
  if (!info.createdAtKnown) return false;
  const startedAt = processStartMs(p.pid);
  // No answer — a process this user may not query (MRVC holders run as the
  // current user, so it is not the holder) or no query tool at all: the
  // lease decides, exactly as it did before leases existed.
  if (startedAt === undefined) return true;
  // A process younger than the lock cannot be the one that wrote it. (Both
  // times are wall clock: on Windows a clock set back by more than the
  // holder's uptime before it wrote its lock makes the holder itself look
  // younger than its lock. Left as it is — a rare case, and the lock is only
  // taken after its lease ran out anyway.)
  return startedAt > p.createdAt + START_CLOCK_TOLERANCE_MS;
}

/** A synchronous wait of a few milliseconds, where one is due: busy-waiting
 *  burns the CPU for the rest of the acquisition's thread. */
function sleep(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // no SharedArrayBuffer / no waiting here: nothing else to do
    }
  }
}

/** One acquisition's patience with file-system refusals that pass by
 *  themselves. Its budget is shared by every step of the acquisition, so
 *  that no step can wait longer than IO_WAIT_MS in total. */
interface IoWait {
  /** false once enough has been waited: the next refusal is reported */
  more(): boolean;
  /** wait a little before trying again */
  pause(): void;
  /** the file as it can be read right now — undefined when nothing stands
   *  there; a refusal is waited out, then thrown */
  read(file: string): LockInfo | undefined;
  /** stat of the file at the path, undefined when it is not there */
  stat(file: string): fs.BigIntStats | undefined;
}

function makeIoWait(): IoWait {
  let deadline: number | undefined;
  let spinUntil = 0;
  const more = (): boolean => {
    if (deadline === undefined) {
      deadline = Date.now() + IO_WAIT_MS;
      spinUntil = Date.now() + IO_SPIN_MS;
    }
    return Date.now() < deadline;
  };
  const pause = (): void => {
    if (Date.now() >= spinUntil) sleep(1);
  };
  const transient = (err: unknown): boolean => TRANSIENT_CODES.has((err as NodeJS.ErrnoException).code ?? '');
  return {
    more,
    pause,
    read: (file) => {
      for (;;) {
        try {
          return readLock(file);
        } catch (err) {
          if (!transient(err) || !more()) throw err;
          pause();
        }
      }
    },
    stat: (file) => {
      for (;;) {
        try {
          return fs.lstatSync(file, { bigint: true });
        } catch (err) {
          if (!transient(err) || !more()) return undefined;
          pause();
        }
      }
    },
  };
}

function parkedName(lockPath: string): string {
  return `${lockPath}${PARKED_INFIX}${process.pid}.${Date.now()}.${process.hrtime.bigint()}`;
}

function parkedBy(name: string): { pid?: number; at?: number } {
  const digits = (s: string | undefined): number | undefined => (s !== undefined && /^\d+$/.test(s) ? Number(s) : undefined);
  const [pid, at] = name.split('.');
  return { pid: digits(pid), at: digits(at) };
}

/** Remove a lock file that must not block anyone. Where the unlink is
 *  refused for a moment (another process holds the file without sharing
 *  delete) and the file is still known to be this process's own, its mtime —
 *  the expiry clock of every lock — is dated back instead, so that the next
 *  reader finds it expired rather than held for a whole lease (round15 P2
 *  #14). `stat` and `utimes` go through where a read or an unlink is refused. */
function removeOrExpire(lockPath: string, id?: string): void {
  try {
    fs.unlinkSync(lockPath);
    return;
  } catch {
    // refused for a moment: below
  }
  if (id === undefined) return;
  try {
    // never a live lock of someone else's that appeared there in the meantime
    if (fileIdentity(fs.lstatSync(lockPath, { bigint: true })) !== id) return;
    const past = new Date(Date.now() - EXPIRED_MS);
    fs.utimesSync(lockPath, past, past);
  } catch {
    // gone meanwhile
  }
}

function drop(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // Best effort: what stays is swept with the other parked files.
  }
}

/** A lock parked for examination cannot be renewed meanwhile — its holder
 *  would come back with that much of its lease gone. The time is given back,
 *  so that it goes back exactly as viable as it was when it was taken. */
function creditParkTime(file: string, mtimeMs: number, takenAt: number): void {
  const parkedFor = Date.now() - takenAt;
  if (parkedFor < 50) return;
  try {
    const at = new Date(mtimeMs + parkedFor);
    fs.utimesSync(file, at, at);
  } catch {
    // Best effort.
  }
}

/** the placeholder this process planted, as far as the file at the lock path tells: by identity, else by its text */
function holds(lockPath: string, mine: { id?: string; text: string }): boolean {
  try {
    if (mine.id !== undefined) return fileIdentity(fs.lstatSync(lockPath, { bigint: true })) === mine.id;
    return fs.readFileSync(lockPath, 'utf8') === mine.text;
  } catch {
    return false;
  }
}

function removePlaceholder(lockPath: string, mine: { id?: string; text: string }): void {
  try {
    if (holds(lockPath, mine)) removeOrExpire(lockPath, mine.id);
  } catch {
    // Best effort: a placeholder left behind is reclaimed after the grace period.
  }
}

/** Whether anything stands at the path. A stat that fails for any other
 *  reason than "not there" counts as standing: an unknown file is never
 *  replaced. */
function stands(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Put a parked file back where it was taken from. It goes back over this
 *  process's own placeholder — an atomic swap — or into a free name, through
 *  an exclusive hard link. A file that is not ours and stands at the name is
 *  NEVER replaced: whoever created it may have verified it and hold the lock
 *  already; replacing it would hand the link to the parked file's owner too.
 *
 *  `live`: the parked file is worth putting back. `keep`: a file that could
 *  not be put back is left on disk rather than deleted (one that could not be
 *  read, a lock somebody may hold). */
function putBack(parked: string, lockPath: string, mine: { id?: string; text: string } | undefined, io: IoWait, live: boolean, keep: boolean): void {
  let back = false;
  if (live) {
    back = swapOverOwnPlaceholder(parked, lockPath, mine, io);
    if (!back) back = linkIntoFreeName(parked, lockPath, io);
  }
  if (!back && !keep) drop(parked);
  if (mine) removePlaceholder(lockPath, mine);
}

function swapOverOwnPlaceholder(parked: string, lockPath: string, mine: { id?: string; text: string } | undefined, io: IoWait): boolean {
  for (;;) {
    if (!mine || !holds(lockPath, mine)) return false; // never planted, or gone from the name: nothing of ours to swap with
    try {
      fs.renameSync(parked, lockPath);
      return true;
    } catch {
      // a reader holds the placeholder or the parked file open for a moment
    }
    if (!io.more()) break;
    io.pause();
  }
  // The swap will not go through: the placeholder goes away and the file is linked into the free name instead
  removePlaceholder(lockPath, mine);
  return false;
}

function linkIntoFreeName(parked: string, lockPath: string, io: IoWait): boolean {
  for (;;) {
    try {
      fs.linkSync(parked, lockPath);
      drop(parked); // the file now has two names
      return true;
    } catch {
      // the name is taken, delete-pending for a moment, or the file system has no hard links
    }
    if (stands(lockPath)) return false; // someone else's file
    try {
      // no hard links here (the name is free), or delete-pending (it clears in a moment)
      fs.renameSync(parked, lockPath);
      return true;
    } catch {
      // delete-pending
    }
    if (!io.more()) return false;
    io.pause();
  }
}

/** Remove a lock file just judged reclaimable — and nothing but that file.
 *  The file is RENAMED out of the way — never unlinked in place, and never
 *  blindly overwritten by a rename-over — because rename(lockPath, parked)
 *  atomically captures whatever actually stood at the lock path so it can be
 *  inspected and undone if the lock changed hands in between.
 *
 *  A placeholder goes to the freed name at once, and what the rename actually
 *  caught is examined: removed while it is still something anyone may take,
 *  put back unharmed the moment it is not. The placeholder reads as "a
 *  creator between open() and write()" to everyone else (no payload: given
 *  the grace period) and names its planter, so that only that one removes it
 *  while the others wait for it to be done. Even if a third process slips
 *  into the brief window between the rename and the placeholder, createLock's
 *  parked-barrier check inspects any parked file before returning acquired,
 *  backs off, and restores the live lock. What cannot be put back is left on
 *  disk only when this build wrote it — a holder of this build may have
 *  verified it before the take, and a creator of this build waits for the
 *  placeholder and never lets its own file come back as a lock nobody holds.
 *  An older build does neither: its creator, told "held" by its own returned
 *  file, would be locked out for a whole lease. */
function takeStaleLock(lockPath: string, judged: LockInfo, reclaimable: (info: LockInfo, now: number) => boolean, io: IoWait): void {
  let current: LockInfo | undefined;
  try {
    current = io.read(lockPath);
  } catch {
    return; // not readable right now: nothing is taken that could not be looked at
  }
  if (!current || !sameLockFile(current, judged)) return; // changed since it was judged — look again
  const parked = parkedName(lockPath);
  let takenAt = 0;
  try {
    fs.renameSync(lockPath, parked);
    takenAt = Date.now();
  } catch {
    return; // vanished, held open for a moment, or taken by another reclaimer — look again
  }
  const mine: { id?: string; text: string } = { text: `${PLACEHOLDER_PREFIX}${process.pid} ${process.hrtime.bigint()}\n` };
  let opened = false; // the empty file at the lock path is this process's own
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    opened = true;
    try {
      mine.id = fileIdentity(fs.fstatSync(fd, { bigint: true }));
      fs.writeFileSync(fd, mine.text);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // A third process created its own lock in that instant (nothing opened) —
    // not touched. Or the text could not be written: an empty file of ours
    // is standing there and would answer "held" to everyone for the grace
    // period — take it away.
    if (opened) removePlaceholder(lockPath, mine);
  }
  let caught: LockInfo | undefined;
  try {
    caught = io.read(parked);
  } catch {
    // Not readable just now: nothing is judged that could not be read — back it goes, as if it were alive
    putBack(parked, lockPath, mine, io, true, true);
    return;
  }
  if (caught === undefined) {
    // vanished from under the examination (e.g. its holder released and dropped its own parked copy)
  } else if (caught.marker === undefined && !sameLockFile(caught, judged) && !reclaimable(caught, takenAt)) {
    // Something else was caught: a live lock, or a file whose creator wrote
    // it after the judgment. Judged as of the take — this process may have
    // been held up since, and the parked file could not be renewed. It goes
    // back where it came from. What cannot be put back is left on disk only
    // when this build wrote it — a holder of this build may have verified it
    // before the take, and a creator of this build waits for the placeholder
    // and never lets its own file come back as a lock nobody holds. An older
    // build does neither: its creator, told "held" by its own returned file,
    // would be locked out for a whole lease.
    if (caught.payload !== undefined) creditParkTime(parked, caught.mtimeMs, takenAt);
    putBack(parked, lockPath, mine, io, true, caught.payload?.renews === true);
    return;
  } else {
    // The file that was judged — unchanged, so what was judged still holds —
    // (or anything else anyone may take, or another reclaimer's placeholder:
    // two processes breaking the same stale lock in step, dropped as its
    // owner manages without it): dropped.
    drop(parked);
  }
  if (mine.id !== undefined) removePlaceholder(lockPath, mine);
}

/** `<lock>.stale.<pid>.<time>.<tick>` files are parked by a reclaimer
 *  (takeStaleLock) or by a release, and removed by whoever parked them when
 *  done. One left by a process that died in between is cleared here — at the
 *  next take, the one place the lock's directory is read anyway. */
function sweepParked(lockPath: string, reclaimable: (info: LockInfo, now: number) => boolean, io: IoWait): void {
  const dir = path.dirname(lockPath);
  const prefix = path.basename(lockPath) + PARKED_INFIX;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const parked = parkedBy(name.slice(prefix.length));
    if (parked.pid !== undefined && isPidAlive(parked.pid) && parked.at !== undefined && Date.now() - parked.at < PARKED_MIN_AGE_MS) continue; // its owner may still be at work
    const file = path.join(dir, name);
    let info: LockInfo | undefined;
    try {
      info = io.read(file);
    } catch {
      continue; // not readable: not judged
    }
    if (!info) continue;
    // judged as of the moment it was parked: nothing could renew it since
    const parkedAt = parked.at ?? Date.now();
    if (info.marker === undefined && !reclaimable(info, parkedAt)) {
      // a lock somebody may still hold: back to the name as far as that is free
      creditParkTime(file, info.mtimeMs, parkedAt);
      putBack(file, lockPath, undefined, io, true, true);
    } else {
      drop(file);
    }
  }
}

/** Remove a lock file THIS process just created but could not finish writing:
 *  left in place, every later acquisition would read it as held (round15 P2
 *  #14). Only the file this attempt created is — known by its identity,
 *  which `lstat` still gives where the text cannot be read for a moment — or
 *  an empty / half-written file, or one carrying the nonce of this attempt. */
function removeAbandonedCreate(lockPath: string, nonce: string, id: string | undefined, io: IoWait): void {
  if (id !== undefined) {
    const st = io.stat(lockPath);
    if (st && fileIdentity(st) === id) removeOrExpire(lockPath, id);
    return;
  }
  try {
    const left = io.read(lockPath);
    if (left && left.marker === undefined && (!left.payload || (left.payload.pid === process.pid && left.payload.nonce === nonce))) removeOrExpire(lockPath);
  } catch {
    // Best effort: a file of this PID without a handle is reclaimed by this process's next acquisition.
  }
}

function dropOwnParked(lockPath: string, id: string | undefined, nonce: string): void {
  const dir = path.dirname(lockPath);
  const prefix = path.basename(lockPath) + PARKED_INFIX;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const file = path.join(dir, name);
    try {
      if (id !== undefined) {
        const st = fs.lstatSync(file, { bigint: true });
        if (fileIdentity(st) === id) {
          fs.unlinkSync(file);
          return;
        }
      } else {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockPayload>;
        if (parsed.pid === process.pid && parsed.nonce === nonce) {
          fs.unlinkSync(file);
          return;
        }
      }
    } catch {
      // gone or unreadable
    }
  }
}

function makeHandle(lockPath: string, nonce: string, staleMs: number, id: string | undefined): LinkLockHandle {
  const key = nonceKey(lockPath, nonce);
  heldNonces.add(key);
  let released = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const identityAt = (file: string): string | undefined => {
    try {
      return fileIdentity(fs.lstatSync(file, { bigint: true }));
    } catch {
      return undefined; // nothing there
    }
  };
  /** the file this handle created, at `file` */
  const isThisFile = (file: string): boolean => id !== undefined && identityAt(file) === id;
  /** an earlier file of our PID that no live handle carries any more — one
   *  a reclaimer put back over the lock. Left alone, it answers "held" to
   *  everyone else until its lease ran out. */
  const isZombieOfOurs = (file: string): boolean => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockPayload>;
      return parsed.pid === process.pid && typeof parsed.nonce === 'string' && !heldNonces.has(nonceKey(lockPath, parsed.nonce));
    } catch {
      return false; // not readable, not a lock file
    }
  };
  const release = (): void => {
    if (released) return;
    released = true;
    if (timer) clearInterval(timer);
    process.removeListener('exit', release);
    heldNonces.delete(key);
    const io = makeIoWait();

    // If the lock path no longer holds our file (our lease ran out and another
    // process took over, or a reclaimer parked our file for a moment), leave
    // whatever stands at the lock path alone and clear any parked copy of ours
    // so it is never put back as a zombie.
    if (!isThisFile(lockPath) && !isZombieOfOurs(lockPath)) {
      dropOwnParked(lockPath, id, nonce);
      return;
    }

    // Out of the way first, by a rename — which can be undone — and deleted
    // only once it is known to be this handle's file. Checking the name and
    // then unlinking would remove whatever another process put there, should
    // this process be held up in between for longer than its lease.
    const parked = parkedName(lockPath);
    let takenAt = 0;
    try {
      fs.renameSync(lockPath, parked);
      takenAt = Date.now();
    } catch {
      if (isThisFile(lockPath)) removeOrExpire(lockPath, id);
      else if (isZombieOfOurs(lockPath)) removeOrExpire(lockPath);
      else dropOwnParked(lockPath, id, nonce);
      return;
    }
    if (isThisFile(parked)) {
      removeOrExpire(parked, id);
      return;
    }
    if (isZombieOfOurs(parked)) {
      removeOrExpire(parked);
      return;
    }
    // Someone else's file stood at the lock path: a reclaimer's placeholder,
    // a creator's file, or the lock of the process that took over after this
    // handle's lease ran out. Back where it came from — as far as that goes
    // without touching a file that is not ours — and clear any parked copy of
    // our own lock.
    let viable = false;
    let caught: LockInfo | undefined;
    try {
      caught = readLock(parked);
      viable = caught?.payload !== undefined;
    } catch {
      // not readable: it could be anybody's lock
      viable = true;
    }
    if (caught?.payload !== undefined) creditParkTime(parked, caught.mtimeMs, takenAt);
    putBack(parked, lockPath, undefined, io, true, viable);
    dropOwnParked(lockPath, id, nonce);
  };
  const renew = (): void => {
    if (released) return;
    try {
      const st = fs.lstatSync(lockPath, { bigint: true });
      if (!isRegular(st)) return;
      if (id !== undefined ? fileIdentity(st) !== id : !saysOurs(lockPath, nonce)) {
        // Not ours at this instant: replaced, removed — or parked by a
        // reclaimer for the few syscalls of its check, about to come back.
        // Touch nothing; the next tick looks again.
        return;
      }
      const now = new Date();
      fs.utimesSync(lockPath, now, now);
    } catch {
      // Best effort: the lease tolerates several missed ticks before it reads as stale.
    }
  };
  // Lease renewal: the lock's mtime is its expiry clock. A holder touches it
  // well before that age, so an operation that legitimately runs long — a
  // multi-configuration build, a download waiting on a modal the user has
  // not answered — is never reclaimed as "expired" (round15 P2 #13).
  timer = setInterval(renew, renewalIntervalMs(staleMs));
  timer.unref(); // a lock must never keep its process alive
  process.once('exit', release);
  return { lockPath, release, renew };
}

function saysOurs(file: string, nonce: string): boolean {
  try {
    const info = readLockInfo(file);
    return info?.payload?.pid === process.pid && info.payload.nonce === nonce;
  } catch {
    return false;
  }
}

/** A lock file without payload that was written a moment ago is a creator
 *  between open() and write() — or a reclaimer holding the name for the
 *  duration of its check (takeStaleLock). Both are over within a few
 *  syscalls: look again for a few milliseconds (no sleeping) before
 *  reporting the link as busy. */
function looksLikeCreator(info: LockInfo, now: number): boolean {
  return info.payload === undefined && lockAgeMs(info, now) < CREATOR_WINDOW_MS;
}

/**
 * Acquire a cross-process advisory lock protecting WCH-Link hardware access
 * (shared across VS Code extension host processes and standalone MCP server
 * processes).
 *
 * Liveness of an existing lock, most reliable signal first: a dead holder PID
 * frees it at once; a live holder renews the lock's mtime while it holds it,
 * so a fresh mtime means held; a lease that ran out is final for a lock this
 * build wrote, and for one written by an older build (which never renews) a
 * process start time decides between a holder still running (kept) and a
 * reused PID (freed). A file that cannot be read is never judged. A stale
 * file is taken only after a second look and a second check (takeStaleLock)
 * — what stands between two processes both holding the link.
 *
 * The lock is renewed until `release()` or the exit of this process — a
 * holder that never releases keeps the link for ever, so every caller
 * releases as soon as its operation settles (all four do, in a `finally`).
 */
export function tryAcquireLinkLock(options?: AcquireLinkLockOptions): AcquireLinkLockResult {
  const lockPath = options?.lockPath ? path.resolve(options.lockPath) : defaultLinkLockPath();
  const staleMs = leaseMs(options?.staleMs);
  const malformedGraceMs = Math.min(MAX_MALFORMED_GRACE_MS, staleMs);
  const hardMaxMs = Math.max(HARD_MAX_AGE_MS, staleMs * 2);
  const owner = options?.owner || 'wchlink';
  const dir = path.dirname(lockPath);
  const io = makeIoWait();
  const refused = (err: { code?: string; message: string }): AcquireLinkLockResult => ({
    acquired: false,
    lockPath,
    reason: err.code === 'MRVC_SYMLINK' ? 'symlink' : 'io_error',
    error: err.message,
  });
  const heldBy = (info: LockInfo | undefined): AcquireLinkLockResult => ({
    acquired: false,
    lockPath,
    owner: info?.payload?.owner,
    pid: info?.payload?.pid,
    reason: 'held',
  });

  try {
    if (fs.existsSync(dir)) {
      if (namesALink(dir)) {
        return {
          acquired: false,
          lockPath,
          reason: 'symlink',
          error: `Refusing symlink lock directory: ${dir}`,
        };
      }
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch (err) {
    return refused(err as Error);
  }

  const rules = (info: LockInfo, at: number): boolean => isReclaimable(info, lockPath, staleMs, malformedGraceMs, hardMaxMs, at);

  /** nonces of this call whose file vanished from the name before it could
   *  be verified. A reclaimer may have parked such a file and put it back
   *  later — as a lock nobody holds, blocking everyone else for a lease. */
  const lost = new Set<string>();
  const forgetParked = (): void => {
    if (lost.size === 0) return;
    const mine = new Set(lost);
    lost.clear();
    const prefix = path.basename(lockPath) + PARKED_INFIX;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const file = path.join(dir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockPayload>;
        if (parsed.pid === process.pid && typeof parsed.nonce === 'string' && mine.has(parsed.nonce)) fs.unlinkSync(file);
      } catch {
        // not a file of ours, gone — or on its way back right now: checked below
      }
    }
    // Also remove if a reclaimer or backing-off creator already put one of our
    // lost nonces back at the lock path itself.
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockPayload>;
      if (parsed.pid === process.pid && typeof parsed.nonce === 'string' && mine.has(parsed.nonce) && !heldNonces.has(nonceKey(lockPath, parsed.nonce))) {
        removeOrExpire(lockPath);
      }
    } catch {
      // not ours or gone
    }
  };

  /** one lock of our own at `lockPath`: the result — or undefined when the
   *  path is taken, was replaced under us before the read-back, or could not
   *  be created just this moment. */
  let waitedOut = false; // set by createLock: the name was refused for a moment and waited out — costs no round
  const createLock = (nonce: string): AcquireLinkLockResult | undefined => {
    let created = false;
    let id: string | undefined;
    let writtenAt = 0;
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      created = true;
      try {
        id = fileIdentity(fs.fstatSync(fd, { bigint: true }));
        writtenAt = Date.now();
        const payload: LockPayload = {
          pid: process.pid,
          nonce,
          owner,
          createdAt: writtenAt,
          renews: true,
          lease: staleMs,
        };
        fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      // Whatever failed after our file was created, it must not stay behind
      // as a finished-looking lock (round15 P2 #14).
      if (created) removeAbandonedCreate(lockPath, nonce, id, io);
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return undefined;
      if (code && TRANSIENT_CODES.has(code)) {
        if (io.more()) {
          io.pause();
          waitedOut = true;
          return undefined;
        }
      }
      return refused(err as Error);
    }
    // Read-back: the name must still carry THIS file — a lock taken away as
    // "abandoned" while it was being written must not be reported as
    // acquired (two holders). The identity says so; its text stands in where
    // the file system reports none.
    const stillAtName = (): AcquireLinkLockResult | true | undefined => {
      const now = io.stat(lockPath);
      if (!now || !isRegular(now) || (id !== undefined && fileIdentity(now) !== id)) {
        lost.add(nonce);
        return undefined;
      }
      if (id === undefined) {
        let mine: LockInfo | undefined;
        try {
          mine = io.read(lockPath);
        } catch (err) {
          return refused(err as Error);
        }
        if (mine?.payload?.pid !== process.pid || mine.payload.nonce !== nonce) {
          lost.add(nonce);
          return undefined;
        }
      }
      // If this process stalled after writing for half the lease or more (e.g.
      // inside the parked-barrier scan), the lock may already be expired or
      // about to be reclaimed: back off instead of returning an expired hold.
      if (Date.now() - writtenAt >= staleMs / 2) {
        removeAbandonedCreate(lockPath, nonce, id, io);
        lost.add(nonce);
        return undefined;
      }
      return true;
    };
    const firstCheck = stillAtName();
    if (firstCheck !== true) return firstCheck;

    // Parked-barrier check: rename(lockPath, parked) in takeStaleLock or
    // release leaves the parked file in `dir` at the exact atomic instant
    // `lockPath` becomes free. If this open('wx') slipped into the brief
    // window before the placeholder or putBack while a LIVE lock sits parked,
    // back off, restore the live lock, and report held instead of double-holding.
    const prefix = path.basename(lockPath) + PARKED_INFIX;
    let parkedNames: string[] | undefined;
    try {
      parkedNames = fs.readdirSync(dir);
    } catch {
      parkedNames = undefined;
    }
    let sawParked = false;
    if (parkedNames) {
      for (const name of parkedNames) {
        if (!name.startsWith(prefix)) continue;
        sawParked = true;
        const file = path.join(dir, name);
        let pInfo: LockInfo | undefined;
        let unreadable = false;
        try {
          pInfo = io.read(file);
        } catch {
          unreadable = true;
        }
        if (!unreadable && !pInfo) continue; // vanished while checking
        if (pInfo && ((id !== undefined && pInfo.id === id) || (pInfo.payload?.pid === process.pid && pInfo.payload.nonce === nonce))) {
          // our own unreturned lock was parked right after we created it
          drop(file);
          lost.add(nonce);
          return undefined;
        }
        if (pInfo && (pInfo.marker !== undefined || pInfo.payload === undefined)) continue;
        const parkedAt = parkedBy(name.slice(prefix.length)).at ?? Date.now();
        if (unreadable || (pInfo && !rules(pInfo, parkedAt))) {
          removeAbandonedCreate(lockPath, nonce, id, io);
          lost.add(nonce);
          if (pInfo?.payload !== undefined) {
            creditParkTime(file, pInfo.mtimeMs, parkedAt);
            linkIntoFreeName(file, lockPath, io);
          }
          return heldBy(pInfo);
        }
      }
    }
    if (sawParked) {
      const secondCheck = stillAtName();
      if (secondCheck !== true) return secondCheck;
    }
    return { acquired: true, lockPath, handle: makeHandle(lockPath, nonce, staleMs, id) };
  };

  try {
    let rounds = 0;
    let afterWait = false;
    for (;;) {
      if (!afterWait && rounds++ >= MAX_ROUNDS) break;
      afterWait = false;
      const made = createLock(crypto.randomBytes(8).toString('hex'));
      if (made) return made;
      if (waitedOut) {
        afterWait = true;
        continue;
      }

      let info: LockInfo | undefined;
      try {
        info = io.read(lockPath);
      } catch (err) {
        return refused(err as Error);
      }
      if (!info) continue; // Disappeared between openSync and lstatSync; retry immediately.

      // A creator between open() and write() — or a reclaimer holding the
      // name for a moment — is not a holder: give it a few more looks before
      // the link is reported as busy.
      const until = Date.now() + CREATOR_SPIN_MS;
      while (!info.payload && looksLikeCreator(info, Date.now()) && Date.now() < until) {
        try {
          info = io.read(lockPath);
        } catch (err) {
          return refused(err as Error);
        }
        if (!info) break;
      }
      if (!info) continue;

      if (info.marker !== undefined) {
        if (info.markerPid === process.pid) {
          // our own leftover from a cleanup that failed
          removePlaceholder(lockPath, { text: info.marker });
          continue;
        }
        // Another process is breaking a stale lock right now. Its
        // placeholder makes way for a real lock within a few syscalls — or
        // for a file of THIS process the reclaimer took a liking to: told
        // busy now, such a file could come back later and block everyone
        // for a lease with no holder. So wait for the reclaimer to be done;
        // the grace period and the planter's PID bound the wait.
        const lookFrom = Date.now();
        for (;;) {
          if (Date.now() - lookFrom > IO_SPIN_MS) sleep(1);
          try {
            info = io.read(lockPath);
          } catch (err) {
            return refused(err as Error);
          }
          if (!info || info.marker === undefined || info.markerPid === process.pid || rules(info, Date.now())) break;
          if (Date.now() - lookFrom >= PLACEHOLDER_WAIT_MS) break;
        }
        if (!info) continue;
        if (info.marker !== undefined && info.markerPid === process.pid) {
          removePlaceholder(lockPath, { text: info.marker });
          continue;
        }
        if (info.marker !== undefined && !rules(info, Date.now())) {
          // done waiting: the planter lives, the placeholder is within the grace period
          forgetParked();
          return heldBy(info);
        }
      }

      // Removed only after a second look and a second check — see takeStaleLock.
      if (!rules(info, Date.now())) return heldBy(info);
      sweepParked(lockPath, rules, io);
      takeStaleLock(lockPath, info, rules, io);
    }

    // Rounds exhausted under contention: report who holds it by now — or, if
    // the name is free by now, take it.
    let last: LockInfo | undefined;
    try {
      last = io.read(lockPath);
    } catch (err) {
      return refused(err as Error);
    }
    return last ? heldBy(last) : createLock(crypto.randomBytes(8).toString('hex')) ?? heldBy(undefined);
  } finally {
    forgetParked();
  }
}

export interface LinkLockProbeResult {
  held: boolean;
  lockPath: string;
  owner?: string;
  pid?: number;
  reason?: 'held' | 'symlink' | 'io_error';
  error?: string;
}

/**
 * The current state of the link lock, WITHOUT taking, reclaiming, parking or
 * clearing anything (round16 P3 #17/#43/#99): build-side operations use this
 * to refuse while another process or window holds the link, where
 * tryAcquireLinkLock would instead try to take an expired lock and could
 * disturb a live operation. Every doubt resolves to "held", like the
 * acquisition itself; a stale or dead holder's lock reads as free, exactly
 * as an acquisition would judge it.
 */
export function probeLinkLock(options?: { lockPath?: string; staleMs?: number }): LinkLockProbeResult {
  const lockPath = options?.lockPath ? path.resolve(options.lockPath) : defaultLinkLockPath();
  const staleMs = leaseMs(options?.staleMs);
  const malformedGraceMs = Math.min(MAX_MALFORMED_GRACE_MS, staleMs);
  const hardMaxMs = Math.max(HARD_MAX_AGE_MS, staleMs * 2);
  let info: LockInfo | undefined;
  try {
    info = readLock(lockPath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { held: true, lockPath, reason: e.code === 'MRVC_SYMLINK' ? 'symlink' : 'io_error', error: e.message };
  }
  if (!info) return { held: false, lockPath };
  if (info.marker !== undefined) {
    // A reclaimer is at work (or a reclaimer died mid-take): the name is in
    // flux — held while its planter lives, free once it is gone.
    const alive = info.markerPid !== undefined && info.markerPid !== process.pid && isPidAlive(info.markerPid);
    return alive ? { held: true, lockPath, pid: info.markerPid, reason: 'held' } : { held: false, lockPath };
  }
  if (isReclaimable(info, lockPath, staleMs, malformedGraceMs, hardMaxMs, Date.now())) return { held: false, lockPath };
  return { held: true, lockPath, owner: info.payload?.owner, pid: info.payload?.pid, reason: 'held' };
}
