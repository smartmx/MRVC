/*
 * Cross-process WCH-Link lock (src/core/linkLock.ts) — round15 P2 #13/#14:
 *  1. a live holder RENEWS its lease, so an operation that legitimately runs
 *     long (multi-configuration build, download waiting on a modal) is never
 *     reclaimed as "expired" (#13)
 *  2. the lease is all there is for a lock of this build: a holder that stops
 *     renewing for a whole lease loses it, whatever process wears its PID —
 *     no process start time is asked for
 *  3. a lock written by an older build, which never renews, keeps its lock
 *     while its process lives (#13, mixed versions during an upgrade), unless
 *     the PID provably changed hands
 *  4. an empty / half-written lock left by a failed or crashed create no
 *     longer blocks every hardware operation until the stale age (#14)
 *  5. a lock of our own PID without a live handle is reclaimed at once
 *  6. a payload write failure leaves no lock file behind (#14)
 *  7. the exit hook cleans an unreleased lock and the lease timer never
 *     keeps a process alive
 *  8. a lock REPLACED between "judged reclaimable" and the take is put back
 *     unharmed — two processes must never both hold the link; a lock that
 *     stands at the name and is not the reclaimer's own is never replaced
 *  9. two reclaimers breaking the same stale lock in step, a reclaimer that
 *     crashed mid-way, file-system refusals that pass by themselves, a lock
 *     file that cannot be read, a stat that reports a link that is not there
 * 10. release() takes nothing but its own file, however long it was held up
 * 11. a creator whose file a reclaimer parked waits for it and is not fobbed
 *     off with "busy" by its own returned file
 * 12. three processes racing for one lock while stale lock files keep
 *     appearing (dead holders' and abandoned empty ones): never two holders,
 *     nobody's lock taken from under them
 *
 * Run: node tools/linklock-test.js   (needs `npx tsc` for out/)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { spawn, spawnSync } = cp;

let failures = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || detail === undefined ? '' : '  ' + detail}`);
  if (!cond) failures++;
};

const DEV = path.join(__dirname, '..');
const OUT = path.join(DEV, 'out', 'core', 'linkLock.js');
const core = require(OUT);
// the system temp volume: local, like ~/.mrvc — a network share would turn
// every syscall here into milliseconds and the timings below into noise
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mrvc-linklock-'));
/** hard links (NTFS and most shares; not FAT/exFAT) — one restore path needs them */
const hasHardLinks = (() => {
  try {
    const a = path.join(ROOT, 'a.probe');
    fs.writeFileSync(a, 'x');
    fs.linkSync(a, path.join(ROOT, 'b.probe'));
    fs.unlinkSync(path.join(ROOT, 'b.probe'));
    fs.unlinkSync(a);
    return true;
  } catch {
    return false;
  }
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lockAt = (name) => path.join(ROOT, name + '.lock');
/** a lock file as an OLDER build would have left it: payload present, no renewal */
const writePayload = (file, payload, mtimeMs) => {
  fs.writeFileSync(file, JSON.stringify(payload));
  const at = new Date(mtimeMs);
  fs.utimesSync(file, at, at);
};
/** kill a helper child and wait until it is really gone */
const stop = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const guard = setTimeout(resolve, 5000);
    child.once('exit', () => {
      clearTimeout(guard);
      resolve();
    });
    child.kill();
  });
const exited = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
  });
/** what a reclaim may leave next to a lock (`<lock>.stale.*`): none may remain */
const leftovers = (lockPath) => fs.readdirSync(path.dirname(lockPath)).filter((f) => f.startsWith(path.basename(lockPath) + '.stale.'));
const anyLeftovers = () => fs.readdirSync(ROOT).filter((f) => f.includes('.stale.'));
const readLock = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};
const token = (name) => path.join(ROOT, name + '.token');
/** wait, inside a synchronous call, for a file a child creates (its event loop does not run meanwhile) */
const waitSync = (file, ms = 10000) => {
  const until = Date.now() + ms;
  while (!fs.existsSync(file)) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + file);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
  }
};

/** run `script` in a child and resolve once it has printed one JSON line
 *  (the child may keep running: `child` is returned with the report). With
 *  `input` the child also gets a stdin pipe the parent can write to. */
function startReporter(script, { input = false } = {}) {
  const child = spawn(process.execPath, ['-e', script], { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    const guard = setTimeout(() => {
      child.kill();
      reject(new Error('child did not report within 20 s: ' + buf));
    }, 20000);
    child.stdout.on('data', (d) => {
      buf += d;
      const line = buf.split('\n').find((l) => l.startsWith('{'));
      if (line) {
        clearTimeout(guard);
        resolve({ child, report: JSON.parse(line) });
      }
    });
    child.once('error', (e) => {
      clearTimeout(guard);
      reject(e);
    });
  });
}

/** a child process that acquires `lockPath` with the CURRENT build (it
 *  renews the lease) and stays alive until the parent kills it */
function startHolder(lockPath, staleMs) {
  return startReporter(`
    const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)});
    const r = tryAcquireLinkLock({ lockPath: ${JSON.stringify(lockPath)}, owner: 'child', staleMs: ${staleMs} });
    if (!r.acquired) { process.stdout.write(JSON.stringify({ refused: r.reason }) + '\\n'); process.exit(2); }
    process.stdout.write(JSON.stringify({ held: true }) + '\\n');
    setTimeout(() => {}, 60000);`);
}

/** a child that acquires `lockPath` with the CURRENT build, renews for a
 *  moment and then FREEZES its event loop for seconds: alive and still sure
 *  it holds the lock, but unable to renew the lease. Resolves once frozen. */
function startFrozenHolder(lockPath, staleMs, freezeMs) {
  return startReporter(`
    const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)});
    const r = tryAcquireLinkLock({ lockPath: ${JSON.stringify(lockPath)}, owner: 'frozen', staleMs: ${staleMs} });
    if (!r.acquired) { process.stdout.write(JSON.stringify({ refused: r.reason }) + '\\n'); process.exit(2); }
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ frozen: true }) + '\\n');
      setTimeout(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${freezeMs}); }, 100);
    }, 500);`);
}

/** a bare child that only sleeps — a stand-in for an unrelated process that
 *  inherited a PID. It has been alive for well over a second when this
 *  resolves, so a lock back-dated by a fraction of a second is younger than it. */
async function startSleeper() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  await sleep(1500);
  return child;
}

/** An orchestrated child: `body` runs with the module, `say(object)` for one
 *  JSON line to the parent, `waitFor(file)` to block (synchronously, inside
 *  a wrapped fs call) until the parent creates a file, `signal(file)` to
 *  create one. `next(pred)` resolves with the first report line `pred`
 *  accepts that was not taken yet. */
const CHILD = `
  const fs = require('fs');
  const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)});
  const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const waitFor = (file) => { while (!fs.existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); };
  const signal = (file) => { try { fs.closeSync(fs.openSync(file, 'wx')); } catch {} }; // once is enough
  const nonceAt = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).nonce; } catch { return 'MISSING'; } };`;
function startChild(body, { input = false } = {}) {
  const child = spawn(process.execPath, ['-e', CHILD + body], { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'inherit'] });
  const lines = [];
  const taken = [];
  let wake = null;
  child.stdout.on('data', (d) => {
    for (const l of d.toString().split('\n')) {
      if (l.startsWith('{')) {
        lines.push(JSON.parse(l));
        if (wake) wake();
      }
    }
  });
  const next = (pred, ms = 15000) =>
    new Promise((resolve, reject) => {
      const guard = setTimeout(() => {
        wake = null;
        reject(new Error('child did not report in time; it said: ' + JSON.stringify(lines)));
      }, ms);
      const look = () => {
        const i = lines.findIndex((l, k) => !taken[k] && pred(l));
        if (i >= 0) {
          taken[i] = true;
          clearTimeout(guard);
          wake = null;
          resolve(lines[i]);
        } else {
          wake = look;
        }
      };
      look();
    });
  return { child, lines, next };
}

const plain = (r) => JSON.stringify({ acquired: r.acquired, reason: r.reason, owner: r.owner, pid: r.pid, error: r.error });
const DEAD = (nonce, owner) => ({ pid: 9999999, nonce, owner, createdAt: Date.now() - 5000 });

(async () => {
  const exitListeners = process.listenerCount('exit');
  const keptForLater = []; // locks with a parked copy on disk that a later take must sweep

  // ---- 1. lease renewal -----------------------------------------------------
  {
    const L = lockAt('lease');
    const STALE = 1000; // lease runs out 1 s after the last renewal
    const { child, report } = await startHolder(L, STALE);
    check('lease: the child holder acquired the lock', report.held === true, JSON.stringify(report));
    const created = fs.statSync(L).mtimeMs;
    await sleep(2500); // two and a half leases later the child is still alive
    const renewed = fs.statSync(L).mtimeMs;
    check(
      'lease: a live holder touches its lock well before the stale age',
      renewed - created >= 1000,
      `renewed +${Math.round(renewed - created)} ms, age ${Math.round(Date.now() - renewed)} ms`
    );
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: STALE });
    check('lease: an alive holder past the stale age is NOT reclaimed (round15 P2 #13)', !r.acquired && r.reason === 'held' && r.owner === 'child', plain(r));
    await stop(child);
    const after = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: STALE });
    check('lease: once the holder process is gone its lock is reclaimed', after.acquired === true, plain(after));
    if (after.acquired) after.handle.release();
    check('lease: release removes the lock file', !fs.existsSync(L));
  }

  // ---- 2. the lease is all there is for a lock of this build ----------------
  // (start-time queries go through child_process.spawnSync on win32 and
  // darwin; linux reads /proc, where no spawn can be counted)
  const canCountQueries = process.platform !== 'linux' || !fs.existsSync('/proc/self/stat');
  {
    const L = lockAt('frozen');
    const STALE = 1500;
    const { child, report } = await startFrozenHolder(L, STALE, 5000);
    check('frozen: the child holder acquired the lock and froze', report.frozen === true, JSON.stringify(report));
    await sleep(2500); // the child is alive but could not renew for well over a lease
    const origSpawnSync = cp.spawnSync;
    let queries = 0;
    cp.spawnSync = (...a) => {
      queries++;
      return origSpawnSync(...a);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: STALE });
    } finally {
      cp.spawnSync = origSpawnSync;
    }
    check('frozen: a holder of this build that stopped renewing for a whole lease loses it', r.acquired === true, plain(r));
    if (canCountQueries) {
      check('frozen: no process start time is asked for (the PID being alive proves nothing)', queries === 0, `${queries} quer${queries === 1 ? 'y' : 'ies'}`);
    } else {
      console.log('SKIP  frozen: query count — this platform reads /proc instead of spawning');
    }
    await exited(child); // thaws, never released: its exit hook must spare OUR lock
    check('frozen: the thawed holder exits on its own', child.exitCode === 0, String(child.exitCode));
    const mine = readLock(L);
    check('frozen: the lock still belongs to the new holder after the old one exited', mine?.pid === process.pid && mine.owner === 'parent', JSON.stringify(mine));
    if (r.acquired) r.handle.release();
    check('frozen: no parked file is left behind', leftovers(L).length === 0, leftovers(L).join(','));
  }
  {
    // The lease is the HOLDER's — it renews on that rhythm — so a checker
    // that happens to pass a shorter one must not take a lock that is alive.
    const L = lockAt('holder-lease');
    const { child } = await startHolder(L, 5000); // touches its lock every second
    await sleep(1600); // mid-lease: the file is up to a second old
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 500 });
    check('holder lease: a checker with a shorter lease does not take a live holder’s lock', !r.acquired && r.reason === 'held' && r.owner === 'child', plain(r));
    await stop(child);
    const after = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 500 });
    check('holder lease: once the holder is gone, the short-lease checker gets the lock', after.acquired === true, plain(after));
    if (after.acquired) after.handle.release();
  }
  {
    // A reclaimer holds the name for a few syscalls with its placeholder:
    // the holder's renewal must sit that out, not stop for good (the file
    // comes back, and one lease later nobody must find it expired).
    const L = lockAt('renew-resume');
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 500 }); // touches its lock every 100 ms
    check('renew: the lock is acquired', r.acquired === true, plain(r));
    const before = fs.statSync(L).mtimeMs;
    const backup = fs.readFileSync(L);
    fs.writeFileSync(L, 'MRVC-LOCK-PLACEHOLDER 424242 1\n'); // parked by a reclaimer
    await sleep(350); // several renewal ticks see "not ours at this instant"
    fs.writeFileSync(L, backup); // … and swapped back over the placeholder
    await sleep(350);
    const after = fs.statSync(L).mtimeMs;
    check('renew: the lease is renewed again once the file is back', after - before >= 300, `mtime +${Math.round(after - before)} ms`);
    const held = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 500 });
    check('renew: the lock still guards the link', !held.acquired && held.reason === 'held', plain(held));
    r.handle.release();
    check('renew: release removes the lock file', !fs.existsSync(L));
  }

  // ---- 3. lease expired, PID alive: a lock written by an older build --------
  const canReadStart = core.processStartMsForTests(process.pid) !== undefined;
  {
    const own = canReadStart ? core.processStartMsForTests(process.pid) : undefined;
    check('start time: this process started in the past', typeof own === 'number' && own > 0 && own <= Date.now(), String(own));
  }
  {
    const L = lockAt('legacy');
    const child = await startSleeper();
    // an older build acquired the lock 600 ms ago (while this process already
    // ran) and never renewed it: its lease is out, its process is alive
    const since = Date.now() - 600;
    writePayload(L, { pid: child.pid, nonce: 'legacy0000000000', owner: 'legacy', createdAt: since }, since);
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    check('legacy: an alive holder that never renews (older version) keeps its lock (round15 P2 #13)', !r.acquired && r.reason === 'held' && r.pid === child.pid, plain(r));
    await stop(child);
    const after = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    check('legacy: when that holder exits its lock is reclaimed', after.acquired === true, plain(after));
    if (after.acquired) after.handle.release();
  }
  if (!canReadStart) {
    console.log('SKIP  reuse: this platform exposes no process start time');
  } else {
    const L = lockAt('reused');
    const child = await startSleeper();
    // the holder crashed two hours ago — recent enough that only the start
    // time (not the absolute age limit) can tell its PID was inherited by
    // the sleeper, which started a moment ago
    const crashedAt = Date.now() - 2 * 60 * 60 * 1000;
    writePayload(L, { pid: child.pid, nonce: 'reused000000000', owner: 'crashed', createdAt: crashedAt }, crashedAt);
    const origReuse = cp.spawnSync;
    let queries = 0;
    cp.spawnSync = (...a) => {
      queries++;
      return origReuse(...a);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 1000 });
    } finally {
      cp.spawnSync = origReuse;
    }
    check('reuse: a dead holder whose PID now belongs to a YOUNGER process is reclaimed', r.acquired === true, plain(r));
    if (canCountQueries) {
      // not the age of the file that decided it: the process start time was asked for — once
      check('reuse: the start time is what decided it, and it was asked for once', queries === 1, `${queries} quer${queries === 1 ? 'y' : 'ies'}`);
    }
    if (r.acquired) r.handle.release();
    check('reuse: no parked file is left behind', leftovers(L).length === 0, leftovers(L).join(','));
    await stop(child);
  }
  if (!canCountQueries) {
    console.log('SKIP  no-start-time: this platform always answers from /proc');
  } else {
    const L = lockAt('nostart');
    const child = await startSleeper();
    // the same live older-version holder as above, but the platform gives no
    // start time (no query tool, or a process this user may not inspect):
    // MRVC holders run as the current user, so this is not the holder
    const since = Date.now() - 600;
    writePayload(L, { pid: child.pid, nonce: 'nostart00000000', owner: 'legacy', createdAt: since }, since);
    const origSpawnSync = cp.spawnSync;
    let queries = 0;
    cp.spawnSync = () => {
      queries++;
      return { status: 1, stdout: '' };
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    } finally {
      cp.spawnSync = origSpawnSync;
    }
    check('no start time: the query was attempted once', queries === 1, String(queries));
    check('no start time: without an answer the expired lease decides, as it did before leases existed', r.acquired === true, plain(r));
    if (r.acquired) r.handle.release();
    await stop(child);
  }
  {
    // Two processes go for the same expired older-version lock at once. The
    // start-time query takes about half a second on Windows — plenty of time
    // for the first to have taken the lock and created its own. The second
    // must then find THAT lock and back off, not carry it away.
    const L = lockAt('contenders');
    const child = await startSleeper();
    const crashedAt = Date.now() - 10 * 1000; // older than the sleeper, so the PID counts as reused
    writePayload(L, { pid: child.pid, nonce: 'crashed00000000', owner: 'crashed', createdAt: crashedAt }, crashedAt);
    const script = (who) => `
      const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)});
      const r = tryAcquireLinkLock({ lockPath: ${JSON.stringify(L)}, owner: ${JSON.stringify(who)}, staleMs: 300 });
      process.stdout.write(JSON.stringify({ acquired: r.acquired, reason: r.reason, owner: r.owner, pid: r.pid }) + '\\n');
      // the winner holds until the parent is done looking ("go" on stdin)
      if (r.acquired) process.stdin.once('data', () => r.handle.release());`;
    const names = ['first', 'second'];
    const both = await Promise.all([startReporter(script('first'), { input: true }), startReporter(script('second'), { input: true })]);
    // an acquired result carries no owner field — the name is the acquirer's
    both.forEach((c, i) => (c.who = names[i]));
    const winners = both.filter((c) => c.report.acquired);
    check('contenders: exactly one of two simultaneous acquirers gets the lock', winners.length === 1, both.map((c) => c.who + ': ' + c.report.acquired).join(' / '));
    const loser = both.find((c) => !c.report.acquired);
    if (winners.length === 1 && loser) {
      const [winner] = winners;
      check('contenders: the other is told who holds it', loser.report.reason === 'held' && loser.report.pid === winner.child.pid, JSON.stringify(loser.report));
      const onDisk = readLock(L);
      check('contenders: the lock on disk is the winner’s own, intact', onDisk?.pid === winner.child.pid && onDisk?.owner === winner.who, JSON.stringify(onDisk));
      await sleep(700);
      const later = readLock(L);
      check('contenders: … and still there a moment later', later?.pid === winner.child.pid && later?.owner === winner.who, JSON.stringify(later));
    }
    for (const c of winners) c.child.stdin.end('go\n');
    check('contenders: no parked file is left behind', leftovers(L).length === 0, leftovers(L).join(','));
    await Promise.all(both.map((c) => exited(c.child)));
    const after = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    check('contenders: the lock is free once both are gone', after.acquired === true, plain(after));
    if (after.acquired) after.handle.release();
    await stop(child);
  }

  // ---- 4. malformed (empty / half-written) lock files -----------------------
  {
    const L = lockAt('malformed');
    const GRACE = 400;
    for (const [label, body] of [['empty', ''], ['half-written', '{"pid":12']]) {
      fs.writeFileSync(L, body);
      const fresh = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: GRACE });
      check(`malformed: a just-created ${label} lock is given its grace`, !fresh.acquired && fresh.reason === 'held', plain(fresh));
      // same file once its creator is clearly not coming back any more
      const abandoned = new Date(Date.now() - 10 * 1000);
      fs.utimesSync(L, abandoned, abandoned);
      const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: GRACE });
      check(`malformed: an abandoned ${label} lock is reclaimed after the grace (round15 P2 #14)`, r.acquired === true, plain(r));
      if (r.acquired) r.handle.release();
    }
    // left behind by an earlier session (old mtime): no wait at all under the default threshold
    fs.writeFileSync(L, '');
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(L, hourAgo, hourAgo);
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('malformed: an old empty lock is reclaimed immediately under the default threshold', r.acquired === true, plain(r));
    if (r.acquired) r.handle.release();
    check('malformed: no parked file is left behind', leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 5. our own PID --------------------------------------------------------
  {
    const L = lockAt('own');
    const first = core.tryAcquireLinkLock({ lockPath: L, owner: 'first' });
    check('own: acquisition succeeds on a free path', first.acquired === true, plain(first));
    const again = core.tryAcquireLinkLock({ lockPath: L, owner: 'again' });
    check('own: a second acquisition by the same process is refused while held', !again.acquired && again.reason === 'held', plain(again));
    // what a release that could not unlink leaves behind: our PID, no live handle
    const LEAKED = lockAt('leaked');
    fs.writeFileSync(LEAKED, JSON.stringify({ pid: process.pid, nonce: 'leaked000000000', owner: 'leaked', createdAt: Date.now() }));
    const r = core.tryAcquireLinkLock({ lockPath: LEAKED, owner: 'parent' });
    check('own: a leaked lock carrying our PID but no live handle is reclaimed at once', r.acquired === true, plain(r));
    if (r.acquired) r.handle.release();
    first.handle.release();
    check('own: release removes the lock file', !fs.existsSync(L));
    check('own: the exit hook is unregistered on release', process.listenerCount('exit') === exitListeners, String(process.listenerCount('exit')));
    // what a reclaimer can put back over a lock of ours: an earlier file of
    // our own PID whose nonce no live handle carries — release() takes it too
    const Z = lockAt('zombie');
    const held = core.tryAcquireLinkLock({ lockPath: Z, owner: 'zombie' });
    check('own: acquisition succeeds on a free path (zombie case)', held.acquired === true, plain(held));
    fs.writeFileSync(Z, JSON.stringify({ pid: process.pid, nonce: 'earlier0000000', owner: 'zombie', createdAt: Date.now() - 1000, renews: true }));
    held.handle.release();
    check('own: release also removes a file of our own PID that no live handle carries', !fs.existsSync(Z));
    check('own: the exit hook is unregistered after that release', process.listenerCount('exit') === exitListeners, String(process.listenerCount('exit')));
  }

  // ---- 6. payload write failure ---------------------------------------------
  {
    const L = lockAt('writefail');
    const orig = fs.writeFileSync;
    fs.writeFileSync = function (fd, data, enc) {
      if (typeof fd === 'number') throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' });
      return orig.call(fs, fd, data, enc);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    } finally {
      fs.writeFileSync = orig;
    }
    check('write failure: reported as io_error', !r.acquired && r.reason === 'io_error', plain(r));
    check('write failure: leaves NO lock file behind (round15 P2 #14)', !fs.existsSync(L));
    const next = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('write failure: the next acquisition succeeds', next.acquired === true, plain(next));
    if (next.acquired) next.handle.release();
  }

  // ---- 7. exit hook + the lease timer never keeps a process alive -----------
  {
    const A = lockAt('exit-a');
    const B = lockAt('exit-b');
    const r = spawnSync(
      process.execPath,
      [
        '-e',
        `const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)});
         const a = tryAcquireLinkLock({ lockPath: ${JSON.stringify(A)}, owner: 'exit-a' });
         a.handle.release();
         const b = tryAcquireLinkLock({ lockPath: ${JSON.stringify(B)}, owner: 'exit-b' });
         process.stdout.write(b.acquired ? 'DONE' : 'NOPE');`,
      ],
      { encoding: 'utf8', timeout: 10000 }
    );
    // status null = killed by the timeout: something kept the child alive
    check('exit: a process holding a lock exits on its own (the lease timer is unrefed)', r.status === 0 && r.stdout === 'DONE', JSON.stringify({ status: r.status, stdout: r.stdout }));
    check('exit: the exit hook removed the unreleased lock', !fs.existsSync(A) && !fs.existsSync(B));
  }

  // ---- 8. dead PID: reclaimed at once (existing behaviour) ------------------
  {
    const L = lockAt('dead');
    writePayload(L, { pid: 9999999, nonce: 'deadbeef00000000', owner: 'dead', createdAt: Date.now() }, Date.now());
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('dead: a lock whose holder PID is gone is reclaimed immediately', r.acquired === true, plain(r));
    if (r.acquired) r.handle.release();
    check('dead: no parked file is left behind', leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 9. the lock changes hands between judgment and take ------------------
  // Every case starts from the same stale lock (dead PID, or an empty file
  // abandoned before it was written) and injects, around the reclaiming
  // rename, a different file than the one judged; some also inject a third
  // process that grabs the freed name in the instant before the reclaimer
  // plants its placeholder. None of it may cost a live lock, replace a lock
  // that is not the reclaimer's own, or hand the link to a second process.
  {
    const STALE = 1000;
    const holder = await startSleeper(); // stands in for the live holders
    /** payloads of the injected files; re-bound per case (a case with a parked copy owns its holder) */
    let VICTIM = { pid: holder.pid, nonce: 'victim000000000', owner: 'victim', createdAt: 0, renews: true, lease: STALE };
    let GAP = { pid: holder.pid, nonce: 'gap00000000000', owner: 'gap', createdAt: 0, renews: true };
    const JUNK2 = { pid: 9999998, nonce: 'otherdead00000', owner: 'dead2', createdAt: 0 };
    const cases = [
      {
        // another acquirer was first: its fresh lock sits there when the rename comes
        id: 'live',
        atTake: (L) => writePayload(L, VICTIM, Date.now()),
        expect: () => VICTIM,
        keepsTimestamp: true,
        parkedLeft: 0,
      },
      {
        // a creator that had its empty file taken while it was still writing:
        // its payload lands on the parked file before the reclaimer looks at
        // it — that is a live lock now, it goes back
        id: 'late-write',
        startsEmpty: true,
        beforeParkedRead: (parked) => writePayload(parked, VICTIM, Date.now()),
        expect: () => VICTIM,
        keepsTimestamp: true,
        parkedLeft: 0,
      },
      {
        // a third process created its own lock in the gap before the
        // placeholder: that file is not the reclaimer's to replace. It stays,
        // the parked lock is left on disk while its holder may live
        id: 'live+gap',
        ownHolder: true,
        atTake: (L) => writePayload(L, VICTIM, Date.now()),
        atGap: (L) => writePayload(L, GAP, Date.now()),
        expect: () => GAP,
        keepsTimestamp: false,
        parkedLeft: 1,
      },
      {
        // R10-P3-1: a detached childBound GUI lock (renews:false, childBound:true)
        // caught in the gap must ALSO keep its parked copy on disk when putBack fails
        id: 'live-childbound+gap',
        ownHolder: true,
        atTake: (L) => writePayload(L, { ...VICTIM, renews: false, childBound: true }, Date.now()),
        atGap: (L) => writePayload(L, GAP, Date.now()),
        expect: () => GAP,
        keepsTimestamp: false,
        parkedLeft: 1,
      },
      {
        // same, but the third process released again before the put-back: the
        // name is free, the lock returns through the hard link
        id: 'live+gap-cleared',
        needsLinks: true,
        atTake: (L) => writePayload(L, VICTIM, Date.now()),
        atGap: (L) => {
          writePayload(L, GAP, Date.now());
          return () => fs.rmSync(L, { force: true });
        },
        expect: () => VICTIM,
        keepsTimestamp: true,
        parkedLeft: 0,
      },
      {
        // a different abandoned file appeared, and a third process took the
        // name: the abandoned file is dropped, not put in a holder's way
        id: 'junk+gap',
        atTake: (L) => writePayload(L, JUNK2, Date.now() - 7000),
        atGap: (L) => writePayload(L, GAP, Date.now()),
        expect: () => GAP,
        keepsTimestamp: false,
        parkedLeft: 0,
      },
    ];
    for (const c of cases) {
      if (c.needsLinks && !hasHardLinks) {
        console.log(`SKIP  swap (${c.id}): this volume has no hard links`);
        continue;
      }
      // a parked copy that stays behind goes at the next take once its holder is gone and its planter is long done (checked at the end of the suite)
      const own = c.ownHolder ? await startSleeper() : undefined;
      const pid = own ? own.pid : holder.pid;
      VICTIM = { ...VICTIM, pid, createdAt: Date.now() - 100 };
      GAP = { ...GAP, pid, createdAt: Date.now() };
      const L = lockAt('swap-' + c.id);
      if (c.startsEmpty) {
        fs.writeFileSync(L, '');
        const old = new Date(Date.now() - 10000);
        fs.utimesSync(L, old, old);
      } else {
        writePayload(L, DEAD('deadbeef00000000', 'dead'), Date.now() - 5000);
      }
      const state = { taken: false, parked: undefined, wrote: false, gapped: false, afterGap: null, mtime: undefined };
      const origRename = fs.renameSync;
      const origOpen = fs.openSync;
      const origLstat = fs.lstatSync;
      fs.renameSync = function (from, to, ...rest) {
        if (!state.taken && from === L) {
          state.taken = true;
          state.parked = to;
          if (c.atTake) {
            fs.rmSync(L, { force: true });
            c.atTake(L);
          }
          state.mtime = fs.existsSync(L) ? fs.statSync(L).mtimeMs : undefined;
        }
        return origRename.call(fs, from, to, ...rest);
      };
      fs.openSync = function (file, flags, mode) {
        // the first exclusive create after the take is the reclaimer's placeholder
        if (state.taken && !state.gapped && file === L && c.atGap) {
          state.gapped = true;
          state.afterGap = c.atGap(L) || null;
        }
        try {
          return origOpen.call(fs, file, flags, mode);
        } finally {
          if (state.afterGap) {
            state.afterGap();
            state.afterGap = null;
          }
        }
      };
      fs.lstatSync = function (file, ...rest) {
        // the reclaimer's first look at the file it parked
        if (file === state.parked && c.beforeParkedRead && !state.wrote) {
          state.wrote = true;
          state.parked = undefined;
          c.beforeParkedRead(file);
          state.mtime = fs.statSync(file).mtimeMs;
        }
        return origLstat.call(fs, file, ...rest);
      };
      let r;
      try {
        r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: STALE });
      } finally {
        fs.renameSync = origRename;
        fs.openSync = origOpen;
        fs.lstatSync = origLstat;
      }
      const want = c.expect();
      check(`swap (${c.id}): the race was injected`, state.taken === true && (c.atGap ? state.gapped === true : true) && (c.beforeParkedRead ? state.wrote === true : true));
      check(`swap (${c.id}): nothing is taken from a live holder (no second holder)`, !r.acquired && r.reason === 'held' && r.pid === want.pid && r.owner === want.owner, plain(r));
      const text = fs.existsSync(L) ? fs.readFileSync(L, 'utf8') : 'MISSING';
      check(`swap (${c.id}): the lock on disk is ${want.owner}’s, byte for byte`, text === JSON.stringify(want), text);
      if (c.keepsTimestamp) {
        const afterMtime = fs.existsSync(L) ? fs.statSync(L).mtimeMs : -1;
        check(`swap (${c.id}): with its original timestamp (plus any credited park time)`, state.mtime !== undefined && afterMtime >= state.mtime && afterMtime - state.mtime <= 500, `${state.mtime} vs ${afterMtime}`);
      }
      check(`swap (${c.id}): ${c.parkedLeft ? 'only the parked copy of the lock that could not be put back' : 'no parked file or placeholder'} is left behind`, leftovers(L).length === c.parkedLeft, leftovers(L).join(','));
      // the restored lock behaves like any other: held while its holder lives …
      const held = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: STALE });
      check(`swap (${c.id}): it still guards the link while its holder lives`, !held.acquired && held.reason === 'held', plain(held));
      fs.rmSync(L, { force: true }); // released on the holder's behalf; the next case starts clean
      if (own) {
        await stop(own); // its holder is gone; the parked copy is checked at the end of the suite
        keptForLater.push(L);
      }
    }
    await stop(holder);
  }

  // ---- 9b. two reclaimers breaking the same stale lock IN STEP ---------------
  // P is this process. Q is emulated at the two points where the two can
  // collide: Q's rename and placeholder run just before P's rename (so P's
  // rename catches Q's placeholder), Q's check and cleanup run while P reads
  // the file it parked. Neither may lose its lock or leave a placeholder
  // behind, and P must not be told the link is busy by a file nobody holds.
  {
    const L = lockAt('in-step');
    const JUDGED = DEAD('deadbeef00000000', 'dead');
    writePayload(L, JUDGED, Date.now() - 5000);
    const parkedQ = `${L}.stale.424242.q`;
    const markerQ = 'MRVC-LOCK-PLACEHOLDER 424242 123\n';
    const state = { parkedP: undefined, q: false };
    const origRename = fs.renameSync;
    const origRead = fs.readFileSync;
    fs.renameSync = function (from, to, ...rest) {
      if (from === L && state.parkedP === undefined) {
        state.parkedP = to;
        // Q: judged the same file, and is a hair ahead — its rename and placeholder
        origRename.call(fs, L, parkedQ);
        fs.writeFileSync(L, markerQ, { flag: 'wx' });
      }
      return origRename.call(fs, from, to, ...rest);
    };
    fs.readFileSync = function (file, ...rest) {
      if (file === state.parkedP && !state.q) {
        state.q = true;
        // Q: what it caught is the file it judged — removed; its own placeholder only if still there
        fs.unlinkSync(parkedQ);
        if (origRead.call(fs, L, 'utf8') === markerQ) fs.unlinkSync(L);
      }
      return origRead.call(fs, file, ...rest);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 1000 });
    } finally {
      fs.renameSync = origRename;
      fs.readFileSync = origRead;
    }
    check('in step: both reclaimers got to the same stale lock', state.parkedP !== undefined && state.q === true);
    const own = readLock(L);
    check('in step: the stale lock is gone and P holds it through its own file — nobody is fobbed off with “busy”', r.acquired === true && own?.pid === process.pid && own?.owner === 'parent', plain(r) + ' ' + JSON.stringify(own));
    if (r.acquired) r.handle.release();
    check('in step: no parked file or placeholder is left behind', leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 9c. a reclaimer's placeholder at the lock path ----------------------
  {
    // its planter died: nobody will finish that take — not a moment of grace
    const DEADP = lockAt('marker-dead');
    fs.writeFileSync(DEADP, 'MRVC-LOCK-PLACEHOLDER 9999999 999\n');
    const t0 = Date.now();
    const r = core.tryAcquireLinkLock({ lockPath: DEADP, owner: 'parent', staleMs: 1000 });
    check('placeholder: one left by a reclaimer that died is taken at once', r.acquired === true && Date.now() - t0 < 500, plain(r) + ` after ${Date.now() - t0} ms`);
    if (r.acquired) r.handle.release();
    check('placeholder (dead): no parked file is left behind', leftovers(DEADP).length === 0, leftovers(DEADP).join(','));
  }
  {
    // our own leftover (a cleanup that failed)
    const OWN = lockAt('marker-own');
    fs.writeFileSync(OWN, `MRVC-LOCK-PLACEHOLDER ${process.pid} 999\n`);
    const r = core.tryAcquireLinkLock({ lockPath: OWN, owner: 'parent', staleMs: 1000 });
    check('placeholder: one of this very process is cleared and the lock taken', r.acquired === true, plain(r));
    if (r.acquired) r.handle.release();
  }
  {
    // its planter lives: waited for — up to the grace period, which then ends it
    const child = await startSleeper();
    const L = lockAt('marker-live');
    const GRACE = 400;
    fs.writeFileSync(L, `MRVC-LOCK-PLACEHOLDER ${child.pid} 999\n`);
    const t0 = Date.now();
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: GRACE });
    const waited = Date.now() - t0;
    check('placeholder: one of a live planter is waited for until the grace period ends it', r.acquired === true && waited >= GRACE - 60, plain(r) + ` after ${waited} ms`);
    if (r.acquired) r.handle.release();
    await stop(child);
  }
  {
    // the same under the default lease (grace 5 s): the wait is bounded, and
    // ends in "held" rather than in an error
    const child = await startSleeper();
    const L = lockAt('marker-slow');
    fs.writeFileSync(L, `MRVC-LOCK-PLACEHOLDER ${child.pid} 999\n`);
    const t0 = Date.now();
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    const waited = Date.now() - t0;
    check('placeholder: under the default lease the wait stays bounded and ends in “held”', !r.acquired && r.reason === 'held' && waited >= 900 && waited < 3000, plain(r) + ` after ${waited} ms`);
    fs.rmSync(L, { force: true });
    await stop(child);
  }

  // ---- 9d. transient faults inside a reclaim and a create ----------------------
  {
    // the placeholder's text cannot be written (EIO): the empty file just
    // created must not go on answering "held" for the grace period
    const L = lockAt('fault-placeholder');
    writePayload(L, { pid: 9999999, nonce: 'deadbeef00000000', owner: 'dead', createdAt: Date.now() }, Date.now());
    const origWrite = fs.writeFileSync;
    let failed = 0;
    fs.writeFileSync = function (fd, data, ...rest) {
      if (typeof fd === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER ')) {
        failed++;
        throw Object.assign(new Error('simulated EIO on the placeholder'), { code: 'EIO' });
      }
      return origWrite.call(fs, fd, data, ...rest);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 1000 });
    } finally {
      fs.writeFileSync = origWrite;
    }
    const mine = fs.readdirSync(ROOT).filter((f) => f.startsWith('fault-placeholder'));
    check('fault (placeholder): the write failed as intended', failed === 1, String(failed));
    check('fault (placeholder): the stale lock is still reclaimed and only the new lock is left', r.acquired === true && mine.length === 1, plain(r) + ' ' + mine.join(','));
    if (r.acquired) r.handle.release();
  }
  {
    // the read-back of the finished lock file is refused once (a scanner
    // holding it for a moment): waited out, not held against the acquirer
    const L = lockAt('fault-readback');
    const origLstat = fs.lstatSync;
    let refused = 0;
    fs.lstatSync = function (file, ...rest) {
      if (file === L && refused === 0) {
        refused++;
        throw Object.assign(new Error('simulated EACCES on the read-back'), { code: 'EACCES' });
      }
      return origLstat.call(fs, file, ...rest);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    } finally {
      fs.lstatSync = origLstat;
    }
    check('fault (read-back): the stat was refused once as intended', refused === 1, String(refused));
    check('fault (read-back): a read-back refused for a moment is waited out and the lock is acquired', r.acquired === true && readLock(L)?.pid === process.pid, plain(r));
    if (r.acquired) r.handle.release();
    check('fault (read-back): release removes the lock file', !fs.existsSync(L));
  }
  {
    // the exclusive create is refused for a moment (EPERM: a name that is
    // still delete-pending): looked at again, not reported as an error
    const L = lockAt('fault-create');
    const origOpen = fs.openSync;
    let refused = 0;
    fs.openSync = function (file, flags, mode) {
      if (file === L && flags === 'wx' && refused === 0) {
        refused++;
        throw Object.assign(new Error('simulated EPERM: the name is still delete-pending'), { code: 'EPERM' });
      }
      return origOpen.call(fs, file, flags, mode);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    } finally {
      fs.openSync = origOpen;
    }
    check('fault (create): the exclusive create failed once as intended', refused === 1, String(refused));
    check('fault (create): a name that could not be created at that moment is tried again, not reported as an error', r.acquired === true, plain(r));
    if (r.acquired) r.handle.release();
  }
  {
    // the same for as long as a reader keeps a just-released lock name in
    // delete-pending (a millisecond or two; 12 here — longer than the part
    // of the wait budget that is waited without a real sleep): waited out,
    // no busy loop of rounds, no error
    const L = lockAt('fault-create-long');
    const origOpen = fs.openSync;
    let refused = 0;
    let from = 0;
    fs.openSync = function (file, flags, mode) {
      if (file === L && flags === 'wx') {
        if (from === 0) from = Date.now();
        if (Date.now() - from < 12) {
          refused++;
          throw Object.assign(new Error('simulated EPERM: the name is still delete-pending'), { code: 'EPERM' });
        }
      }
      return origOpen.call(fs, file, flags, mode);
    };
    let r;
    const t0 = Date.now();
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    } finally {
      fs.openSync = origOpen;
    }
    const waited = Date.now() - t0;
    check('fault (create, 12 ms): the create was refused for a while as intended', refused >= 2, `${refused} refusals`);
    check('fault (create, 12 ms): the name is taken once it clears, without an error', r.acquired === true && waited >= 10, plain(r) + ` after ${waited} ms`);
    if (r.acquired) r.handle.release();
  }
  {
    // a refusal that does not end (EPERM for good): reported as the I/O
    // error it is, within the wait budget
    const L = lockAt('fault-create-forever');
    const origOpen = fs.openSync;
    fs.openSync = function (file, flags, mode) {
      if (file === L && flags === 'wx') throw Object.assign(new Error('simulated EPERM for good'), { code: 'EPERM' });
      return origOpen.call(fs, file, flags, mode);
    };
    let r;
    const t0 = Date.now();
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    } finally {
      fs.openSync = origOpen;
    }
    const waited = Date.now() - t0;
    check('fault (create, for good): a lasting refusal is reported as io_error', !r.acquired && r.reason === 'io_error', plain(r));
    check('fault (create, for good): after the wait budget, not a moment sooner or much later', waited >= 45 && waited < 500, `${waited} ms`);
  }

  // ---- 9e. a lock file that cannot be read is never judged -------------------
  {
    const L = lockAt('unreadable');
    const { child, report } = await startHolder(L, 1000);
    check('unreadable: the child holder acquired the lock', report.held === true, JSON.stringify(report));
    // to anyone who cannot read it, the file has "no payload" — and one that
    // is older than the grace period of a short-lease checker is abandoned
    const past = new Date(Date.now() - 600);
    fs.utimesSync(L, past, past);
    const origRead = fs.readFileSync;
    let refusedReads = 0;
    fs.readFileSync = function (file, ...rest) {
      if (file === L) {
        refusedReads++;
        throw Object.assign(new Error('simulated EBUSY: a scanner holds the lock file'), { code: 'EBUSY' });
      }
      return origRead.call(fs, file, ...rest);
    };
    let r;
    const t0 = Date.now();
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 100 });
    } finally {
      fs.readFileSync = origRead;
    }
    const waited = Date.now() - t0;
    check('unreadable: the lock file was refused as intended', refusedReads >= 2, `${refusedReads} refused reads`);
    check('unreadable: reported as io_error after the wait budget — neither taken nor called "held"', !r.acquired && r.reason === 'io_error' && waited >= 45, plain(r) + ` after ${waited} ms`);
    check('unreadable: the holder’s file is untouched', readLock(L)?.pid === child.pid, JSON.stringify(readLock(L)));
    const held = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 100 });
    check('unreadable: readable again, it guards the link as before', !held.acquired && held.reason === 'held' && held.owner === 'child', plain(held));
    await stop(child);
    fs.rmSync(L, { force: true });
  }

  // ---- 9f. a release that is refused ----------------------------------------
  {
    // the rename out of the way is refused (held open for a moment): the
    // file is removed where it stands
    const L = lockAt('release-rename');
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('release (rename refused): the lock is acquired', r.acquired === true, plain(r));
    const origRename = fs.renameSync;
    let refused = 0;
    fs.renameSync = function (from, to, ...rest) {
      if (from === L) {
        refused++;
        throw Object.assign(new Error('simulated EPERM on the rename'), { code: 'EPERM' });
      }
      return origRename.call(fs, from, to, ...rest);
    };
    try {
      r.handle.release();
    } finally {
      fs.renameSync = origRename;
    }
    check('release (rename refused): the rename was refused as intended', refused === 1, String(refused));
    check('release (rename refused): the lock file is gone all the same', !fs.existsSync(L) && leftovers(L).length === 0, leftovers(L).join(','));
  }
  {
    // refused, and the unlink too (a scanner holds the file without sharing
    // delete): the file may stay, but dated back so that nobody reads it as
    // a held lock for a whole lease
    const L = lockAt('release-expire');
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('release (unlink refused): the lock is acquired', r.acquired === true, plain(r));
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    fs.renameSync = function (from, to, ...rest) {
      if (from === L) throw Object.assign(new Error('simulated EPERM on the rename'), { code: 'EPERM' });
      return origRename.call(fs, from, to, ...rest);
    };
    fs.unlinkSync = function (file, ...rest) {
      if (file === L) throw Object.assign(new Error('simulated EBUSY on the unlink'), { code: 'EBUSY' });
      return origUnlink.call(fs, file, ...rest);
    };
    try {
      r.handle.release();
    } finally {
      fs.renameSync = origRename;
      fs.unlinkSync = origUnlink;
    }
    const age = fs.existsSync(L) ? Date.now() - fs.statSync(L).mtimeMs : NaN;
    check('release (unlink refused): the file that could not be removed is dated half a day back', fs.existsSync(L) && age >= 11 * 60 * 60 * 1000, `age ${Math.round(age / 60000)} min`);
    const child = spawnSync(
      process.execPath,
      ['-e', `const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)}); const r = tryAcquireLinkLock({ lockPath: ${JSON.stringify(L)}, owner: 'other' }); if (r.acquired) r.handle.release(); process.stdout.write(r.acquired ? 'OK' : JSON.stringify(r));`],
      { encoding: 'utf8', timeout: 10000 }
    );
    check('release (unlink refused): another process takes the lock at once instead of finding it held for a lease', child.stdout === 'OK', child.stdout + child.stderr);
    check('release (unlink refused): nothing is left behind', !fs.existsSync(L) && leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 9g. a stat that reports a link where a plain file is ------------------
  {
    // seen on an SMB share while the name is renamed/replaced/deleted: only
    // a link readlink can name is refused as one
    const L = lockAt('ghost-link');
    writePayload(L, DEAD('deadbeef00000000', 'dead'), Date.now() - 5000); // so that the lock file is looked at before it is created
    const origLstat = fs.lstatSync;
    let ghosts = 0;
    fs.lstatSync = function (file, ...rest) {
      const st = origLstat.call(fs, file, ...rest);
      if (file === L && ghosts === 0) {
        ghosts++;
        return new Proxy(st, { get: (target, key) => (key === 'isSymbolicLink' ? () => true : Reflect.get(target, key)) });
      }
      return st;
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    } finally {
      fs.lstatSync = origLstat;
    }
    check('ghost link: the false stat was served as intended', ghosts === 1, String(ghosts));
    check('ghost link: a plain file stat’ed as a link for a moment is neither refused as a link nor judged anything', r.acquired === true && readLock(L)?.pid === process.pid, plain(r));
    if (r.acquired) r.handle.release();
    check('ghost link: the stale lock it covered was reclaimed cleanly', leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 10. release takes nothing but its own file ---------------------------
  {
    // A holder is held up inside release() for longer than its lease. Its
    // expired lock is taken by another process, which acquires and holds.
    // When the first resumes, the file at the lock path is the SECOND's —
    // it must still be there afterwards.
    const L = lockAt('release-takeover');
    const GO = token('release-go');
    const old = startChild(
      `
      const L = ${JSON.stringify(L)};
      const r = tryAcquireLinkLock({ lockPath: L, owner: 'old', staleMs: 300 });
      say({ held: r.acquired });
      const realRename = fs.renameSync;
      let releasing = false;
      fs.renameSync = function (from, to, ...rest) {
        if (releasing && from === L) { say({ paused: true }); waitFor(${JSON.stringify(GO)}); } // held up right before release moves its file
        return realRename.call(fs, from, to, ...rest);
      };
      process.stdin.once('data', () => { releasing = true; r.handle.release(); say({ released: true }); });`,
      { input: true }
    );
    check('release takeover: the first holder acquired the lock', (await old.next((l) => 'held' in l)).held === true);
    old.child.stdin.end('go\n'); // half-close: the child gets EOF once it is done and exits
    await old.next((l) => l.paused === true);
    await sleep(700); // its lease (300 ms) ran out while it was held up
    const second = startChild(
      `
      const L = ${JSON.stringify(L)};
      const r = tryAcquireLinkLock({ lockPath: L, owner: 'second', staleMs: 300 });
      say({ acquired: r.acquired, reason: r.reason, pid: r.pid, nonce: nonceAt(L) });
      process.stdin.once('data', () => { say({ still: nonceAt(L) }); r.handle.release(); say({ released: true }); });`,
      { input: true }
    );
    const taken = await second.next((l) => 'acquired' in l);
    check('release takeover: the second process took the expired lock', taken.acquired === true, JSON.stringify(taken));
    fs.closeSync(fs.openSync(GO, 'wx')); // the first holder resumes: its release runs to the end
    await old.next((l) => l.released === true);
    second.child.stdin.end('go\n'); // half-close: the child gets EOF once it is done and exits
    const after = await second.next((l) => 'still' in l);
    check('release takeover: the second holder’s file survived the first holder’s release', after.still === taken.nonce && taken.nonce !== 'MISSING', `${taken.nonce} → ${after.still}`);
    await second.next((l) => l.released === true);
    await Promise.all([exited(old.child), exited(second.child)]);
    check('release takeover: nothing is left behind', !fs.existsSync(L) && leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 11. a reclaimer that was held up, and the creator whose file it parked
  {
    // A reclaimer is held up after planting its placeholder, with a live
    // lock parked. Past the grace period a second process takes the
    // placeholder and acquires. The first must not put its parked lock back
    // OVER that process's lock (two holders).
    const L = lockAt('putback-takeover');
    const GO = token('putback-go');
    const holder = await startSleeper();
    const VICTIM = { pid: holder.pid, nonce: 'victim000000000', owner: 'victim', createdAt: Date.now(), renews: true, lease: 2000 };
    writePayload(L, DEAD('deadbeef00000000', 'dead'), Date.now() - 5000);
    const slow = startChild(`
      const L = ${JSON.stringify(L)};
      const realRename = fs.renameSync;
      const realLstat = fs.lstatSync;
      let swapped = false;
      let paused = false;
      fs.renameSync = function (from, to, ...rest) {
        // between its second look and its take another acquirer's fresh lock appeared
        if (from === L && !swapped) { swapped = true; fs.rmSync(L, { force: true }); fs.writeFileSync(L, ${JSON.stringify(JSON.stringify(VICTIM))}); }
        return realRename.call(fs, from, to, ...rest);
      };
      fs.lstatSync = function (file, ...rest) {
        // held up between its placeholder and its look at the parked file
        if (typeof file === 'string' && file.startsWith(L + '.stale.') && !paused) { paused = true; say({ parked: true }); waitFor(${JSON.stringify(GO)}); }
        return realLstat.call(fs, file, ...rest);
      };
      const r = tryAcquireLinkLock({ lockPath: L, owner: 'slow', staleMs: 300 });
      say({ acquired: r.acquired, reason: r.reason, pid: r.pid });`);
    await slow.next((l) => l.parked === true);
    await sleep(450); // past the grace period of a 300 ms lease
    const second = startChild(`
      const L = ${JSON.stringify(L)};
      const r = tryAcquireLinkLock({ lockPath: L, owner: 'second', staleMs: 300 });
      say({ acquired: r.acquired, reason: r.reason, pid: r.pid, nonce: nonceAt(L) });
      if (r.acquired) process.stdin.once('data', () => { say({ still: nonceAt(L) }); r.handle.release(); say({ released: true }); });`, { input: true });
    const taken = await second.next((l) => 'acquired' in l);
    // Parked-barrier: VICTIM's live lock sits parked while the placeholder expired,
    // so `second` refuses to double-hold and restores VICTIM back to the lock path.
    check('put-back takeover: second refuses to double-hold while victim’s live lock is parked', taken.acquired === false && taken.reason === 'held' && taken.pid === holder.pid, JSON.stringify(taken));
    check('put-back takeover: second restored victim’s live lock to the lock path', taken.nonce === VICTIM.nonce && readLock(L)?.nonce === VICTIM.nonce, `${taken.nonce} / ${readLock(L)?.nonce}`);
    fs.closeSync(fs.openSync(GO, 'wx')); // the held-up reclaimer resumes
    const first = await slow.next((l) => 'acquired' in l, 20000);
    check('put-back takeover: the held-up reclaimer is refused and told victim holds it', first.acquired === false && first.reason === 'held' && first.pid === holder.pid, JSON.stringify(first));
    second.child.stdin.end();
    await Promise.all([exited(slow.child), exited(second.child)]);
    check('put-back takeover: victim’s lock stands intact with no parked files left', readLock(L)?.nonce === VICTIM.nonce && leftovers(L).length === 0, `${readLock(L)?.nonce} ${leftovers(L).join(',')}`);
    await stop(holder); // once victim dies, the next acquirer takes it cleanly
    const after = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    check('put-back takeover: once victim is gone, the lock is acquired cleanly', after.acquired === true && leftovers(L).length === 0, plain(after) + ' ' + leftovers(L).join(','));
    if (after.acquired) after.handle.release();
  }
  {
    // Parked-barrier under killed reclaimer: a live holder's lock was moved to
    // `.stale.*` and the lock path was left free (reclaimer killed before
    // planting a placeholder). The next acquirer sees the parked live lock,
    // backs off instead of double-holding, and restores it to the lock path.
    const L = lockAt('parked-barrier');
    const holder = await startSleeper();
    const LIVE = { pid: holder.pid, nonce: 'liveparked000000', owner: 'victim', createdAt: Date.now(), renews: true, lease: 5000 };
    const parked = `${L}.stale.9999999.${Date.now()}.1`;
    writePayload(parked, LIVE, Date.now());
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 1000 });
    check('parked-barrier: refuses to double-hold when a live lock is parked', !r.acquired && r.reason === 'held' && r.pid === holder.pid, plain(r));
    check('parked-barrier: restores the parked live lock to the lock path', readLock(L)?.nonce === LIVE.nonce && leftovers(L).length === 0, `${JSON.stringify(readLock(L))} ${leftovers(L).join(',')}`);
    await stop(holder);
    const r2 = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 1000 });
    check('parked-barrier: once the holder exits, acquisition succeeds cleanly', r2.acquired === true && leftovers(L).length === 0, plain(r2));
    if (r2.acquired) r2.handle.release();
  }
  {
    // Release while parked (dropOwnParked) + release pre-check:
    // (a) If a holder's lock was parked aside while it finished, release() removes
    //     the parked copy so it can never be put back as a zombie.
    // (b) If a holder's lease expired and another process holds L, release() sees
    //     L is no longer ours before renaming and leaves L untouched.
    const L = lockAt('release-parked');
    const a = core.tryAcquireLinkLock({ lockPath: L, owner: 'holder', staleMs: 5000 });
    check('release-parked: acquired', a.acquired === true, plain(a));
    const parked = `${L}.stale.9999999.${Date.now()}.1`;
    fs.renameSync(L, parked);
    let renamed = false;
    const origRename = fs.renameSync;
    fs.renameSync = function (from, to, ...rest) {
      if (from === L) renamed = true;
      return origRename.call(fs, from, to, ...rest);
    };
    try {
      a.handle.release();
    } finally {
      fs.renameSync = origRename;
    }
    check('release-parked: release does not rename when lock path is not ours', renamed === false);
    check('release-parked: release removes our parked copy so it cannot return as a zombie', !fs.existsSync(parked) && !fs.existsSync(L));

    const L2 = lockAt('release-precheck');
    const b = core.tryAcquireLinkLock({ lockPath: L2, owner: 'old', staleMs: 5000 });
    check('release-precheck: acquired', b.acquired === true, plain(b));
    fs.rmSync(L2, { force: true });
    const other = await startSleeper();
    const OTHER = { pid: other.pid, nonce: 'successor0000000', owner: 'successor', createdAt: Date.now(), renews: true, lease: 5000 };
    writePayload(L2, OTHER, Date.now());
    let renamed2 = false;
    fs.renameSync = function (from, to, ...rest) {
      if (from === L2) renamed2 = true;
      return origRename.call(fs, from, to, ...rest);
    };
    try {
      b.handle.release();
    } finally {
      fs.renameSync = origRename;
    }
    check('release-precheck: release leaves successor lock untouched without renaming it', renamed2 === false && readLock(L2)?.nonce === OTHER.nonce);
    await stop(other);
    fs.rmSync(L2, { force: true });
  }
  {
    // A creator is held up between creating its (empty) lock file and
    // writing it. Past the grace period a reclaimer takes the empty file;
    // the creator's payload lands on the parked file. Put back, that file
    // must not become a lock nobody holds: the creator waits for the
    // reclaimer, finds its own file back — and takes the lock properly.
    const L = lockAt('late-creator');
    const GO = token('late-go');
    const WRITTEN = token('late-written');
    const creator = startChild(`
      const L = ${JSON.stringify(L)};
      const realOpen = fs.openSync;
      const realWrite = fs.writeFileSync;
      let opened = false;
      let wrote = false;
      fs.openSync = function (file, flags, mode) {
        const fd = realOpen.call(fs, file, flags, mode);
        if (file === L && flags === 'wx' && !opened) { opened = true; say({ opened: true }); waitFor(${JSON.stringify(GO)}); } // held up between the create and the write
        return fd;
      };
      fs.writeFileSync = function (fd, data, ...rest) {
        const out = realWrite.call(fs, fd, data, ...rest);
        if (typeof fd === 'number' && !wrote) { wrote = true; signal(${JSON.stringify(WRITTEN)}); }
        return out;
      };
      const r = tryAcquireLinkLock({ lockPath: L, owner: 'creator', staleMs: 300 });
      say({ acquired: r.acquired, reason: r.reason, owner: r.owner, pid: r.pid, nonce: r.acquired ? nonceAt(L) : undefined });
      if (r.acquired) process.stdin.once('data', () => { r.handle.release(); say({ released: true }); });`, { input: true });
    await creator.next((l) => l.opened === true);
    await sleep(450); // past the grace period of a 300 ms lease: the empty file counts as abandoned
    const origLstat = fs.lstatSync;
    let resumed = false;
    fs.lstatSync = function (file, ...rest) {
      if (typeof file === 'string' && file.startsWith(L + '.stale.') && !resumed) {
        // the reclaimer (this process) has planted its placeholder and is about to examine the parked file
        resumed = true;
        fs.closeSync(fs.openSync(GO, 'wx'));
        waitSync(WRITTEN); // the creator's payload lands on the parked file first
      }
      return origLstat.call(fs, file, ...rest);
    };
    let r;
    try {
      r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    } finally {
      fs.lstatSync = origLstat;
    }
    check('late creator: the race was injected', resumed === true);
    check('late creator: the reclaimer is refused and told who holds it', !r.acquired && r.reason === 'held' && r.pid === creator.child.pid, plain(r));
    const got = await creator.next((l) => 'acquired' in l, 20000);
    check('late creator: the creator is not fobbed off with “busy” by its own returned file — it gets the lock', got.acquired === true, JSON.stringify(got));
    const onDisk = readLock(L);
    check('late creator: through a fresh file of its own at the lock path', onDisk?.pid === creator.child.pid && onDisk?.nonce === got.nonce, JSON.stringify(onDisk));
    const held = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 300 });
    check('late creator: which guards the link', !held.acquired && held.reason === 'held' && held.pid === creator.child.pid, plain(held));
    creator.child.stdin.end('go\n'); // half-close: the child gets EOF once it is done and exits
    await creator.next((l) => l.released === true);
    await exited(creator.child);
    check('late creator: nothing is left behind — no parked copy of the creator’s first file', !fs.existsSync(L) && leftovers(L).length === 0, leftovers(L).join(','));
  }

  // ---- 11b. parked files of a reclaimer that died are swept ------------------
  {
    const L = lockAt('sweep');
    const child = await startSleeper();
    const old = Date.now() - 60000;
    const dead = `${L}.stale.9999999.${old}.1`;
    writePayload(dead, { pid: 9999998, nonce: 'gone0000000000', owner: 'gone', createdAt: old }, old);
    const fresh = `${L}.stale.${child.pid}.${Date.now()}.2`;
    writePayload(fresh, { pid: 9999998, nonce: 'busy0000000000', owner: 'busy', createdAt: Date.now() }, Date.now());
    const free = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('sweep: the lock is acquired on a free name', free.acquired === true, plain(free));
    free.handle.release();
    check('sweep: nothing is swept while no take happens', fs.existsSync(dead) && fs.existsSync(fresh));
    writePayload(L, DEAD('deadbeef00000000', 'dead'), Date.now() - 5000);
    const r = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('sweep: a take removes what a dead reclaimer parked', r.acquired === true && !fs.existsSync(dead), plain(r));
    check('sweep: … and leaves what a live process parked a moment ago', fs.existsSync(fresh));
    if (r.acquired) r.handle.release();
    await stop(child);
    writePayload(L, DEAD('deadbeef00000000', 'dead'), Date.now() - 5000);
    const again = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent' });
    check('sweep: what its (by now dead) planter left goes at the next take', again.acquired === true && !fs.existsSync(fresh), plain(again));
    if (again.acquired) again.handle.release();
  }

  // ---- 12. contention: three processes, one lock, stale files raining in ----
  // Racers acquire, hold 10–70 ms, release — for a few seconds, with a chaos
  // process planting reclaimable lock files (a dead holder's, or an empty one
  // abandoned before it was written) whenever the name is free. The hold
  // intervals of different processes must never overlap and no holder may
  // find its lock file replaced or gone.
  for (const mode of ['free', 'dead', 'empty']) {
    const L = lockAt('stress-' + mode);
    const SECS = 4;
    const racer = `
      const fs = require('fs');
      const { tryAcquireLinkLock } = require(${JSON.stringify(OUT)});
      const L = ${JSON.stringify(L)};
      const end = Date.now() + ${SECS * 1000};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const nonce = () => { try { const p = JSON.parse(fs.readFileSync(L, 'utf8')); return typeof p.nonce === 'string' ? p.nonce : 'NO-NONCE'; } catch { return 'MISSING'; } };
      (async () => {
        while (Date.now() < end) {
          const r = tryAcquireLinkLock({ lockPath: L, owner: 'racer', staleMs: 2000 }); // a long lease: a racer slowed down by the machine must not lose its lock
          if (r.acquired) {
            const enter = Date.now();
            const atEnter = nonce();
            await sleep(10 + Math.random() * 60);
            const exit = Date.now();
            const atExit = nonce();
            r.handle.release();
            process.stdout.write(JSON.stringify({ enter, exit, atEnter, atExit }) + '\\n');
          }
        }
        process.stdout.write('END\\n');
      })();`;
    const chaos = `
      const fs = require('fs');
      const L = ${JSON.stringify(L)};
      const end = Date.now() + ${SECS * 1000};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      (async () => {
        while (Date.now() < end) {
          // only while the name is free — never over a live lock
          try {
            const fd = fs.openSync(L, 'wx');
            if (${JSON.stringify(mode)} === 'dead') fs.writeFileSync(fd, JSON.stringify({ pid: 9999999, nonce: 'dead', owner: 'dead', createdAt: Date.now() }));
            fs.closeSync(fd);
            if (${JSON.stringify(mode)} === 'empty') { const t = new Date(Date.now() - 60 * 1000); fs.utimesSync(L, t, t); } // abandoned before it was written
          } catch {}
          await sleep(5 + Math.random() * 30);
        }
      })();`;
    const racers = [1, 2, 3].map(() => spawn(process.execPath, ['-e', racer], { stdio: ['ignore', 'pipe', 'inherit'] }));
    const plant = mode === 'free' ? undefined : spawn(process.execPath, ['-e', chaos], { stdio: 'ignore' });
    // 'close', not 'exit': the last lines must have arrived
    const lines = await Promise.all(
      racers.map(
        (child) =>
          new Promise((resolve, reject) => {
            let buf = '';
            child.stdout.on('data', (d) => (buf += d));
            child.once('error', reject);
            child.once('close', (code) => (code === 0 ? resolve(buf) : reject(new Error('racer exited ' + code))));
          })
      )
    );
    if (plant) plant.kill();
    const holds = lines
      .join('\n')
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l))
      .sort((a, b) => a.enter - b.enter);
    // holds are sorted by entry: any later hold that began before an earlier
    // one ended is two holders at once (one process never holds twice at a time)
    let double = 0;
    for (let i = 0; i < holds.length; i++) {
      for (let j = i + 1; j < holds.length; j++) {
        if (holds[j].enter >= holds[i].exit) break;
        if (holds[j].atEnter !== holds[i].atEnter) double++;
      }
    }
    const changed = holds.filter((h) => h.atEnter !== h.atExit || h.atEnter === 'MISSING' || h.atEnter === 'NO-NONCE').length;
    const finished = lines.filter((l) => l.includes('END')).length;
    check(`stress (${mode}): all three racers ran to the end`, finished === 3, String(finished));
    check(`stress (${mode}): holds were taken`, holds.length >= 3, String(holds.length));
    check(`stress (${mode}): never two holders at once (${holds.length} holds)`, double === 0, `${double} overlapping holds`);
    check(`stress (${mode}): no holder found its lock replaced or gone`, changed === 0, String(changed));
    check(`stress (${mode}): no parked file or placeholder is left behind`, leftovers(L).length === 0, leftovers(L).join(','));
    fs.rmSync(L, { force: true });
  }

  // ---- 13. the parked copies left above ---------------------------------------
  for (const L of keptForLater) {
    // (a few seconds have passed: whoever parked them is long done, and their holder is gone)
    writePayload(L, DEAD('sweep0000000000', 'dead'), Date.now() - 5000);
    const sweep = core.tryAcquireLinkLock({ lockPath: L, owner: 'parent', staleMs: 1000 });
    check(`sweep (${path.basename(L)}): the parked copy is gone at the next take once its holder is gone`, sweep.acquired === true && leftovers(L).length === 0, plain(sweep) + ' ' + leftovers(L).join(','));
    if (sweep.acquired) sweep.handle.release();
  }
  check('sweep: no parked file or placeholder is left anywhere in the lock directory', anyLeftovers().length === 0, anyLeftovers().join(','));

  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(ROOT, { recursive: true, force: true });
      break;
    } catch {
      await sleep(200 * (i + 1));
    }
  }

  console.log(failures ? `linklock tests FAILED (${failures})` : 'all linklock tests passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
