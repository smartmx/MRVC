/**
 * Fault-injection regression suite for src/core/linkLock.ts
 * (split from tools/multilink-test.js in 0.4.2).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cpMod = require('child_process');
const origSpawn = cpMod.spawn;
const linkLock = require('../out/core/linkLock.js');

const SCRATCH = path.join(__dirname, '..', '.scratch', 'linklock-faults-test');
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.error(`FAIL  ${name}${detail ? "  " + detail : ""}`);
  }
}

async function main() {
            // R10-nit-5 / R11-P3-1 / R11-P3-2 / R11-nit-1: linkLock tail retry, bounded exhaustion (io_error, never ownerless held),
            // lstat EBUSY -> io_error, and un-reclaimable stale lock rename refusal -> io_error
            {
              const nit5Path = path.join(SCRATCH, 'r10-nit-5-tail-vanish.lock');
              const origOpenNit5 = fs.openSync;
              let nit5Calls = 0;
              fs.openSync = function (p, flags) {
                if (p === nit5Path && flags === 'wx') {
                  nit5Calls++;
                  if (nit5Calls <= 7) {
                    const e = new Error('simulated vanished contention EEXIST');
                    e.code = 'EEXIST';
                    throw e;
                  }
                }
                return origOpenNit5.apply(this, arguments);
              };
              let nit5Res;
              try {
                nit5Res = linkLock.tryAcquireLinkLock({ lockPath: nit5Path, owner: 'r10-nit5' });
              } finally {
                fs.openSync = origOpenNit5;
                if (nit5Res?.acquired) nit5Res.handle.release();
              }
              check(
                'R10-nit-5: linkLock tail retries after EEXIST when holder vanished before io.read instead of returning ownerless held',
                nit5Res?.acquired === true && nit5Calls === 8,
                JSON.stringify({ acquired: nit5Res?.acquired, nit5Calls })
              );

              // Bounded exhaustion: perpetual EEXIST on empty path -> bounded calls & io_error (never ownerless held)
              const exhPath = path.join(SCRATCH, 'r11-tail-exhaust.lock');
              let exhCalls = 0;
              fs.openSync = function (p, flags) {
                if (p === exhPath && flags === 'wx') {
                  exhCalls++;
                  const e = new Error('perpetual EEXIST');
                  e.code = 'EEXIST';
                  throw e;
                }
                return origOpenNit5.apply(this, arguments);
              };
              let exhRes;
              try {
                exhRes = linkLock.tryAcquireLinkLock({ lockPath: exhPath, owner: 'r11-exh' });
              } finally {
                fs.openSync = origOpenNit5;
              }
              // R12-P3-12: lstat EBUSY must surface the ORIGINAL EBUSY error (proving readLockInfo rethrew instead of swallowing to tail exhaustion)
              const lstatPath = path.join(SCRATCH, 'r11-lstat-ebusy.lock');
              const origLstat = fs.lstatSync;
              let lstatOpenCalls = 0;
              fs.openSync = function (p, flags) {
                if (p === lstatPath && flags === 'wx') {
                  lstatOpenCalls++;
                  const e = new Error('exists');
                  e.code = 'EEXIST';
                  throw e;
                }
                return origOpenNit5.apply(this, arguments);
              };
              fs.lstatSync = function (p) {
                if (p === lstatPath) {
                  const e = new Error('simulated lstat EBUSY');
                  e.code = 'EBUSY';
                  throw e;
                }
                return origLstat.apply(this, arguments);
              };
              let lstatRes;
              try {
                lstatRes = linkLock.tryAcquireLinkLock({ lockPath: lstatPath, owner: 'r11-lstat' });
              } finally {
                fs.openSync = origOpenNit5;
                fs.lstatSync = origLstat;
              }
              // R12-P3-12 / R13-nit-11: stale rename EPERM wait loop — inject 13 EPERMs (> 12 no-wait cap, immune to slow SMB) then succeed
              const staleRenamePath = path.join(SCRATCH, 'r11-stale-rename.lock');
              fs.writeFileSync(
                staleRenamePath,
                JSON.stringify({ pid: 9999999, nonce: 'deadnonce', owner: 'dead-holder', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              const origRename = fs.renameSync;
              let renameTries = 0;
              fs.renameSync = function (from, to) {
                if (from === staleRenamePath) {
                  renameTries++;
                  if (renameTries <= 13) {
                    const e = new Error('simulated scanner EPERM on rename');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                return origRename.apply(this, arguments);
              };
              let staleRenameRes;
              try {
                staleRenameRes = linkLock.tryAcquireLinkLock({ lockPath: staleRenamePath, owner: 'r11-rename' });
              } finally {
                fs.renameSync = origRename;
                if (staleRenameRes?.acquired) staleRenameRes.handle.release();
                try { fs.unlinkSync(staleRenamePath); } catch {}
              }
              check(
                'R11-P3-1 / R11-P3-2 / R12-P3-12 / R13-nit-11: tail exhaustion is bounded io_error, lstat EBUSY preserves original error on round 1, and stale rename waits >12 EPERMs to succeed',
                exhRes.acquired === false &&
                  exhRes.reason === 'io_error' &&
                  exhCalls >= 7 &&
                  exhCalls <= 15 &&
                  lstatRes.acquired === false &&
                  lstatRes.reason === 'io_error' &&
                  /simulated lstat EBUSY/.test(String(lstatRes.error ?? '')) &&
                  lstatOpenCalls === 1 &&
                  staleRenameRes.acquired === true &&
                  renameTries >= 14,
                JSON.stringify({ exhRes, exhCalls, lstatRes, lstatOpenCalls, staleRenameAcquired: staleRenameRes?.acquired, renameTries })
              );

              // R12-P3-1 / R12-nit-4: exhaust main `io` budget (>55ms of rename EPERM), remove stale lock before tail,
              // then inject 1 tail openSync('wx') EPERM -> fresh tailIo passed into createLock retries and acquires!
              const freshTailPath = path.join(SCRATCH, 'r12-p3-1-fresh-tail.lock');
              fs.writeFileSync(
                freshTailPath,
                JSON.stringify({ pid: 9999999, nonce: 'exhaustmain', owner: 'dead-main', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              const tStartMain = Date.now();
              let tailOpenEpermInjected = false;
              let mainOpenEexists = 0;
              fs.renameSync = function (from, to) {
                if (from === freshTailPath) {
                  if (Date.now() - tStartMain < 65 || mainOpenEexists < 6) {
                    const e = new Error('exhaust main io budget');
                    e.code = 'EPERM';
                    throw e;
                  }
                  try { fs.unlinkSync(freshTailPath); } catch {}
                  const e = new Error('vanished before tail');
                  e.code = 'ENOENT';
                  throw e;
                }
                return origRename.apply(this, arguments);
              };
              fs.openSync = function (p, flags) {
                if (p === freshTailPath && flags === 'wx') {
                  if (fs.existsSync(freshTailPath)) {
                    mainOpenEexists++;
                    return origOpenNit5.apply(this, arguments);
                  }
                  if (!tailOpenEpermInjected) {
                    tailOpenEpermInjected = true;
                    const e = new Error('tail transient EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                return origOpenNit5.apply(this, arguments);
              };
              let freshTailRes;
              try {
                freshTailRes = linkLock.tryAcquireLinkLock({ lockPath: freshTailPath, owner: 'r12-fresh-tail' });
              } finally {
                fs.renameSync = origRename;
                fs.openSync = origOpenNit5;
                if (freshTailRes?.acquired) freshTailRes.handle.release();
                try { fs.unlinkSync(freshTailPath); } catch {}
              }

              // R12-P3-2: parked-barrier non-regular directory returns reason:'symlink' (not ownerless held)
              const parkedDirLock = path.join(SCRATCH, 'r12-p3-2-parked-dir.lock');
              const fakeParkedDir = `${parkedDirLock}.stale.12345.1000.0`;
              fs.mkdirSync(fakeParkedDir, { recursive: true });
              let parkedDirRes;
              try {
                parkedDirRes = linkLock.tryAcquireLinkLock({ lockPath: parkedDirLock, owner: 'r12-parked-dir' });
              } finally {
                if (parkedDirRes?.acquired) parkedDirRes.handle.release();
                fs.rmSync(fakeParkedDir, { recursive: true, force: true });
              }

              // R12-P3-3: own placeholder whose unlinkSync fails 12 times and succeeds on 13th acquires cleanly
              const ownMkPath = path.join(SCRATCH, 'r12-p3-3-own-marker.lock');
              fs.writeFileSync(ownMkPath, `MRVC-LOCK-PLACEHOLDER ${process.pid} 12345\n`, 'utf8');
              const origUnlink = fs.unlinkSync;
              let ownUnlinkCalls = 0;
              fs.unlinkSync = function (p) {
                if (p === ownMkPath) {
                  ownUnlinkCalls++;
                  if (ownUnlinkCalls <= 12) {
                    const e = new Error('transient own-marker EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                return origUnlink.apply(this, arguments);
              };
              let ownMkRes;
              try {
                ownMkRes = linkLock.tryAcquireLinkLock({ lockPath: ownMkPath, owner: 'r12-own-mk' });
              } finally {
                fs.unlinkSync = origUnlink;
                if (ownMkRes?.acquired) ownMkRes.handle.release();
                try { fs.unlinkSync(ownMkPath); } catch {}
              }

              // R12-P3-4 / R13-P3-12: takeStaleLock rename retry re-verifies sameLockFile — live replacement during pause is NOT captured
              // Fail putBack rename/link too so removing the recheck leaves lockPath empty & live lock stranded in parked (not a false positive!)
              const liveSwapPath = path.join(SCRATCH, 'r12-p3-4-live-swap.lock');
              const liveChild = origSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
              fs.writeFileSync(
                liveSwapPath,
                JSON.stringify({ pid: 9999999, nonce: 'stalebefore', owner: 'dead-before', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              const origLinkSync = fs.linkSync;
              let fromLiveRenames = 0;
              fs.renameSync = function (from, to) {
                if (from === liveSwapPath) {
                  fromLiveRenames++;
                  if (fromLiveRenames === 1) {
                    fs.writeFileSync(
                      liveSwapPath,
                      JSON.stringify({ pid: liveChild.pid, nonce: 'livenonce', owner: 'live-replacement', createdAt: Date.now(), renews: true, lease: 60000 }),
                      'utf8'
                    );
                    const e = new Error('transient EPERM during live swap');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                if (to === liveSwapPath || String(from).startsWith(`${liveSwapPath}.stale.`)) {
                  const e = new Error('putBack blocked');
                  e.code = 'EPERM';
                  throw e;
                }
                return origRename.apply(this, arguments);
              };
              fs.linkSync = function (src, dst) {
                if (dst === liveSwapPath) {
                  const e = new Error('putBack link blocked');
                  e.code = 'EEXIST';
                  throw e;
                }
                return origLinkSync.apply(this, arguments);
              };
              let liveSwapRes;
              let liveStillAtPath = false;
              let liveProbeAfter;
              let liveParkedLeft = 0;
              try {
                liveSwapRes = linkLock.tryAcquireLinkLock({ lockPath: liveSwapPath, owner: 'r12-swapper' });
                liveStillAtPath = fs.existsSync(liveSwapPath) && JSON.parse(fs.readFileSync(liveSwapPath, 'utf8')).owner === 'live-replacement';
                liveProbeAfter = linkLock.probeLinkLock({ lockPath: liveSwapPath });
                liveParkedLeft = fs.readdirSync(SCRATCH).filter((n) => n.startsWith(`${path.basename(liveSwapPath)}.stale.`)).length;
              } finally {
                fs.renameSync = origRename;
                fs.linkSync = origLinkSync;
                try { liveChild.kill(); } catch {}
                try { fs.unlinkSync(liveSwapPath); } catch {}
                for (const n of fs.readdirSync(SCRATCH).filter((x) => x.startsWith(`${path.basename(liveSwapPath)}.stale.`))) {
                  try { fs.unlinkSync(path.join(SCRATCH, n)); } catch {}
                }
              }

              // R12-P3-13: probeSingleLinkLock retries one-shot lstat EBUSY on stale global lock instead of failing immediately
              const probeRetryPath = path.join(SCRATCH, 'r12-p3-13-probe-retry.lock');
              fs.writeFileSync(
                probeRetryPath,
                JSON.stringify({ pid: 9999999, nonce: 'deadprobe', owner: 'dead-probe', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              let probeEbusyHits = 0;
              fs.lstatSync = function (p) {
                if (p === probeRetryPath && probeEbusyHits === 0) {
                  probeEbusyHits++;
                  const e = new Error('one-shot probe lstat EBUSY');
                  e.code = 'EBUSY';
                  throw e;
                }
                return origLstat.apply(this, arguments);
              };
              let probeRetryRes;
              try {
                probeRetryRes = linkLock.probeLinkLock({ lockPath: probeRetryPath });
              } finally {
                fs.lstatSync = origLstat;
                try { fs.unlinkSync(probeRetryPath); } catch {}
              }

              check(
                'R12-P3-1/2/3/4/13 / R12-nit-4 / R13-P3-12: fresh tailIo in createLock, parked dir symlink, own-marker 13th unlink, mutation-proof takeStaleLock live-swap guard, and probe transient lstat retry all pass',
                freshTailRes?.acquired === true &&
                  tailOpenEpermInjected === true &&
                  parkedDirRes?.acquired === false &&
                  parkedDirRes?.reason === 'symlink' &&
                  ownMkRes?.acquired === true &&
                  ownUnlinkCalls === 13 &&
                  liveSwapRes?.acquired === false &&
                  liveSwapRes?.reason === 'held' &&
                  liveSwapRes?.owner === 'live-replacement' &&
                  fromLiveRenames === 1 &&
                  liveStillAtPath === true &&
                  liveProbeAfter?.held === true &&
                  liveParkedLeft === 0 &&
                  probeEbusyHits === 1 &&
                  probeRetryRes?.held === false,
                JSON.stringify({
                  freshTailRes: freshTailRes?.acquired,
                  tailOpenEpermInjected,
                  parkedDirRes,
                  ownMkRes: ownMkRes?.acquired,
                  ownUnlinkCalls,
                  liveSwapRes,
                  fromLiveRenames,
                  liveStillAtPath,
                  liveProbeAfter,
                  liveParkedLeft,
                  probeEbusyHits,
                  probeRetryRes,
                })
              );

              // R13-nit-1 + R13-P3-1..6: parked io_error, cross-lock parked live detection, readdir fail-closed,
              // ino-less read-back/unlink cleanup, fstat/write placeholder cleanup, postCross fresh IoWait, and shared sibling IoWait
              const r13LockDir = path.join(SCRATCH, 'r13-locks');
              fs.mkdirSync(r13LockDir, { recursive: true });
              const prevLockEnv13 = process.env.MRVC_LINK_LOCK_PATH;
              process.env.MRVC_LINK_LOCK_PATH = path.join(r13LockDir, 'link-op.lock');
              const origReadFileSync = fs.readFileSync;
              const origReaddirSync = fs.readdirSync;
              const origFstatSync = fs.fstatSync;
              const origWriteFileSync = fs.writeFileSync;
              const liveChild13 = origSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
              try {
                // (1) R13-nit-1 & R14-nit-3: parked unreadable regular file -> createLock barrier io_error + probeParkedLockFile io_error & symlink
                const parkedErrLock = path.join(r13LockDir, 'r13-nit-1-parked-io.lock');
                const parkedErrFile = `${parkedErrLock}.stale.9999999.1000.0`;
                origWriteFileSync(parkedErrFile, '{}', 'utf8');
                fs.readFileSync = function (p) {
                  if (p === parkedErrFile) {
                    const e = new Error('parked-read-EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origReadFileSync.apply(this, arguments);
                };
                let parkedIoRes, parkedProbeIoRes, parkedProbeDirRes;
                let parkedSelfRemoved = false;
                const parkedDirProbeLock = path.join(r13LockDir, 'r14-nit-3-parked-dir.lock');
                const parkedDirProbeEntry = `${parkedDirProbeLock}.stale.9999999.1000.0`;
                fs.mkdirSync(parkedDirProbeEntry, { recursive: true });
                try {
                  parkedProbeIoRes = linkLock.probeLinkLock({ lockPath: parkedErrLock });
                  parkedProbeDirRes = linkLock.probeLinkLock({ lockPath: parkedDirProbeLock });
                  parkedIoRes = linkLock.tryAcquireLinkLock({ lockPath: parkedErrLock, owner: 'r13-parked-io' });
                  parkedSelfRemoved = !fs.existsSync(parkedErrLock);
                } finally {
                  fs.readFileSync = origReadFileSync;
                  try { fs.unlinkSync(parkedErrFile); } catch {}
                  try { fs.unlinkSync(parkedErrLock); } catch {}
                  fs.rmSync(parkedDirProbeEntry, { recursive: true, force: true });
                }

                // (2) R13-P3-1: parked live global blocks device probe/acquire; parked live device blocks global probe/acquire
                const globalPath13 = path.join(r13LockDir, 'link-op.lock');
                const parkedLiveGlobal = `${globalPath13}.stale.9999999.${Date.now()}.1`;
                origWriteFileSync(
                  parkedLiveGlobal,
                  JSON.stringify({ pid: liveChild13.pid, nonce: 'pg1', owner: 'parked-live-global', createdAt: Date.now(), renews: true, lease: 60000 }),
                  'utf8'
                );
                const probeDevVsParkedGlobal = linkLock.probeLinkLock({ deviceId: 'sn:R13_DEV1' });
                const acqDevVsParkedGlobal = linkLock.tryAcquireLinkLock({ deviceId: 'sn:R13_DEV1', owner: 'r13-dev1' });
                if (acqDevVsParkedGlobal.acquired) acqDevVsParkedGlobal.handle.release();
                try { fs.unlinkSync(parkedLiveGlobal); } catch {}

                const devPath13 = linkLock.deviceLinkLockPath('sn:R13_DEV2');
                const parkedLiveDev = `${devPath13}.stale.9999999.${Date.now()}.2`;
                origWriteFileSync(
                  parkedLiveDev,
                  JSON.stringify({ pid: liveChild13.pid, nonce: 'pd2', owner: 'parked-live-dev', createdAt: Date.now(), renews: true, lease: 60000 }),
                  'utf8'
                );
                const probeGlobVsParkedDev = linkLock.probeLinkLock({});
                const acqGlobVsParkedDev = linkLock.tryAcquireLinkLock({ owner: 'r13-glob' });
                if (acqGlobVsParkedDev.acquired) acqGlobVsParkedDev.handle.release();
                try { fs.unlinkSync(parkedLiveDev); } catch {}

                // (3) R13-P3-2 & R14-nit-2: readdirSync EPERM fails closed on probe, global acquire, AND explicit-lockPath createLock parked-barrier!
                const liveDevLock13 = linkLock.tryAcquireLinkLock({ deviceId: 'sn:R13_LIVE_DIR', owner: 'r13-dir-holder' });
                const barrierDirLock = path.join(r13LockDir, 'r14-nit-2-barrier.lock');
                const barrierParkedLive = `${barrierDirLock}.stale.9999999.${Date.now()}.3`;
                origWriteFileSync(
                  barrierParkedLive,
                  JSON.stringify({ pid: liveChild13.pid, nonce: 'bar3', owner: 'barrier-live', createdAt: Date.now(), renews: true, lease: 60000 }),
                  'utf8'
                );
                fs.readdirSync = function (d) {
                  if (path.resolve(String(d)) === path.resolve(r13LockDir)) {
                    const e = new Error('simulated dir EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origReaddirSync.apply(this, arguments);
                };
                let dirProbeRes, dirAcqRes, barrierDirRes;
                let barrierSelfRemoved = false;
                try {
                  dirProbeRes = linkLock.probeLinkLock({});
                  dirAcqRes = linkLock.tryAcquireLinkLock({ owner: 'r13-glob-dir-err' });
                  if (dirAcqRes.acquired) dirAcqRes.handle.release();
                  barrierDirRes = linkLock.tryAcquireLinkLock({ lockPath: barrierDirLock, owner: 'r14-barrier-err' });
                  if (barrierDirRes.acquired) barrierDirRes.handle.release();
                  barrierSelfRemoved = !fs.existsSync(barrierDirLock);
                } finally {
                  fs.readdirSync = origReaddirSync;
                  if (liveDevLock13.acquired) liveDevLock13.handle.release();
                  try { fs.unlinkSync(barrierParkedLive); } catch {}
                  try { fs.unlinkSync(barrierDirLock); } catch {}
                }

                // (4) R13-P3-3 & R14-P3-1 & R14-P3-2:
                // (4a) ino-less read-back EBUSY cleans up lock file
                // (4b) R14-P3-1: lstatSync + readFileSync BOTH EBUSY on stillAtName (NTFS id + ino=0) cleans/backdates via fd (no live renews:true lock!)
                // (4c) R14-P3-2: ino-less release() with readFileSync EBUSY AND with rename EPERM + unlink EBUSY both clean/backdate!
                const idlessPath = path.join(r13LockDir, 'r13-idless.lock');
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.readFileSync = function (p) {
                  if (p === idlessPath) {
                    const e = new Error('idless read-back EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origReadFileSync.apply(this, arguments);
                };
                let idlessRes;
                let idlessCleanAfter = false;
                try {
                  idlessRes = linkLock.tryAcquireLinkLock({ lockPath: idlessPath, owner: 'r13-idless' });
                  idlessCleanAfter =
                    !fs.existsSync(idlessPath) ||
                    (fs.statSync(idlessPath).size === 0 && Date.now() - fs.statSync(idlessPath).mtimeMs > 3600_000);
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.readFileSync = origReadFileSync;
                  if (idlessCleanAfter) {
                    const pAfter = linkLock.probeLinkLock({ lockPath: idlessPath });
                    if (pAfter.held) idlessCleanAfter = false;
                  }
                  try { fs.unlinkSync(idlessPath); } catch {}
                }

                // (4b) R14-P3-1 & R15-P3-16: lstatSync+readFileSync both EBUSY on stillAtName for BOTH NTFS-id AND ino=0
                const stillDenyPath = path.join(r13LockDir, 'r14-p3-1-still-deny.lock');
                const stillDenyIno0Path = path.join(r13LockDir, 'r15-p3-16-still-deny-ino0.lock');
                fs.lstatSync = function (p) {
                  if (p === stillDenyPath || p === stillDenyIno0Path) {
                    const e = new Error('stillAtName lstat EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origLstat.apply(this, arguments);
                };
                fs.readFileSync = function (p) {
                  if (p === stillDenyPath || p === stillDenyIno0Path) {
                    const e = new Error('stillAtName read EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origReadFileSync.apply(this, arguments);
                };
                let stillDenyRes, stillDenyIno0Res;
                let stillDenyNoLiveLeft = false;
                let stillDenyIno0NoLiveLeft = false;
                try {
                  stillDenyRes = linkLock.tryAcquireLinkLock({ lockPath: stillDenyPath, owner: 'r14-still-deny' });
                  fs.fstatSync = function (fd, opts) {
                    const st = origFstatSync.apply(this, arguments);
                    if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                    return st;
                  };
                  stillDenyIno0Res = linkLock.tryAcquireLinkLock({ lockPath: stillDenyIno0Path, owner: 'r15-still-deny-ino0' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.lstatSync = origLstat;
                  fs.readFileSync = origReadFileSync;
                }
                try {
                  stillDenyNoLiveLeft =
                    (!fs.existsSync(stillDenyPath) || Date.now() - fs.statSync(stillDenyPath).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: stillDenyPath }).held === false;
                  stillDenyIno0NoLiveLeft =
                    (!fs.existsSync(stillDenyIno0Path) || Date.now() - fs.statSync(stillDenyIno0Path).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: stillDenyIno0Path }).held === false;
                } finally {
                  try { fs.unlinkSync(stillDenyPath); } catch {}
                  try { fs.unlinkSync(stillDenyIno0Path); } catch {}
                }

                // (4c) R14-P3-2 / R15-nit-2 / R15-P3-1..6: release() ownership & fault-injection matrix
                const relReadPath = path.join(r13LockDir, 'r14-p3-2-rel-read.lock');
                const relUnlinkPath = path.join(r13LockDir, 'r14-p3-2-rel-unlink.lock');
                let relReadCleaned = false;
                let relUnlinkExpired = false;
                let relIno0Acquired = false;
                let r15P31PeerPreserved = false;
                let r15P32CloseRacePreserved = false;
                let r15P33RoFallbackExpired = false;
                let r15P34ResurrectCleaned = false;
                let r15P35NtfsReleaseCleaned = false;
                let r15P36ParkedTransientCleaned = false;
                let r15F2aCloseRacePreserved = false;
                let r15F2bRoRacePreserved = false;
                const origOpenSync = fs.openSync;
                const origCloseSync = fs.closeSync;
                const origFtruncateSync = fs.ftruncateSync;
                const origFutimesSync = fs.futimesSync;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                try {
                  const hRelA = linkLock.tryAcquireLinkLock({ lockPath: relReadPath, owner: 'r14-rel-read', staleMs: 60000 });
                  fs.readFileSync = function (p) {
                    if (p === relReadPath || String(p).startsWith(`${relReadPath}.stale.`)) {
                      const e = new Error('release read EBUSY');
                      e.code = 'EBUSY';
                      throw e;
                    }
                    return origReadFileSync.apply(this, arguments);
                  };
                  if (hRelA.acquired) hRelA.handle.release();
                  fs.readFileSync = origReadFileSync;
                  relReadCleaned =
                    (!fs.existsSync(relReadPath) || Date.now() - fs.statSync(relReadPath).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: relReadPath }).held === false;

                  const hRelB = linkLock.tryAcquireLinkLock({ lockPath: relUnlinkPath, owner: 'r14-rel-unlink', staleMs: 60000 });
                  relIno0Acquired = hRelA.acquired === true && hRelB.acquired === true;
                  fs.renameSync = function (from, to) {
                    if (from === relUnlinkPath) {
                      const e = new Error('release rename EPERM');
                      e.code = 'EPERM';
                      throw e;
                    }
                    return origRename.apply(this, arguments);
                  };
                  fs.unlinkSync = function (p) {
                    if (p === relUnlinkPath) {
                      const e = new Error('release unlink EBUSY');
                      e.code = 'EBUSY';
                      throw e;
                    }
                    return origUnlink.apply(this, arguments);
                  };
                  if (hRelB.acquired) hRelB.handle.release();
                  fs.renameSync = origRename;
                  fs.unlinkSync = origUnlink;
                  relUnlinkExpired =
                    (!fs.existsSync(relUnlinkPath) || Date.now() - fs.statSync(relUnlinkPath).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: relUnlinkPath }).held === false;

                  // R15-P3-1: ino=0 release() must NOT delete a same-size different-owner lock within 2s (no bare size+mtime ownership)
                  const p31Path = path.join(r13LockDir, 'r15-p3-1-peer.lock');
                  const hP31 = linkLock.tryAcquireLinkLock({ lockPath: p31Path, owner: 'p31-ownerA', staleMs: 60000 });
                  if (hP31.acquired) {
                    const origText = origReadFileSync(p31Path, 'utf8');
                    const parsedA = JSON.parse(origText);
                    const peerText = JSON.stringify({ ...parsedA, pid: liveChild13.pid, nonce: 'peer'.padEnd(parsedA.nonce.length, '9'), owner: 'p31-ownerB' });
                    origWriteFileSync(p31Path, peerText, 'utf8');
                    hP31.handle.release();
                    const afterPeer = fs.existsSync(p31Path) ? JSON.parse(origReadFileSync(p31Path, 'utf8')) : null;
                    r15P31PeerPreserved = afterPeer?.owner === 'p31-ownerB' && afterPeer?.pid === liveChild13.pid;
                  }
                  try { fs.unlinkSync(p31Path); } catch {}

                  // R15-P3-2: replacing lockPath inside closeSync after expireOwnedViaFd must NOT unlink the new owner's lock
                  const p32Path = path.join(r13LockDir, 'r15-p3-2-close-race.lock');
                  const hP32 = linkLock.tryAcquireLinkLock({ lockPath: p32Path, owner: 'p32-ownerA', staleMs: 60000 });
                  if (hP32.acquired) {
                    let trackedFd = -1;
                    fs.lstatSync = function (p) {
                      if (p === p32Path) { const e = new Error('p32 lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origLstat.apply(this, arguments);
                    };
                    fs.readFileSync = function (p) {
                      if (p === p32Path) { const e = new Error('p32 read EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origReadFileSync.apply(this, arguments);
                    };
                    fs.openSync = function (p, flags) {
                      const fd = origOpenSync.apply(this, arguments);
                      if (p === p32Path && flags === 'r+') trackedFd = fd;
                      return fd;
                    };
                    fs.closeSync = function (fd) {
                      const out = origCloseSync.apply(this, arguments);
                      if (fd === trackedFd) {
                        trackedFd = -1;
                        origWriteFileSync(p32Path, JSON.stringify({ pid: liveChild13.pid, nonce: 'newowner32', owner: 'p32-new-owner', createdAt: Date.now(), renews: true, lease: 60000 }), 'utf8');
                      }
                      return out;
                    };
                    try { hP32.handle.release(); } finally {
                      fs.lstatSync = origLstat;
                      fs.readFileSync = origReadFileSync;
                      fs.openSync = origOpenSync;
                      fs.closeSync = origCloseSync;
                    }
                    const after32 = fs.existsSync(p32Path) ? JSON.parse(origReadFileSync(p32Path, 'utf8')) : null;
                    r15P32CloseRacePreserved = after32?.owner === 'p32-new-owner';
                  }
                  try { fs.unlinkSync(p32Path); } catch {}

                  // R15-P3-3: lstat + readFileSync + open('r+') ALL EBUSY (while open('r') + utimesSync work) still expires lock
                  const p33Path = path.join(r13LockDir, 'r15-p3-3-ro-fallback.lock');
                  fs.lstatSync = function (p) {
                    if (p === p33Path) { const e = new Error('p33 lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origLstat.apply(this, arguments);
                  };
                  fs.readFileSync = function (p) {
                    if (p === p33Path) { const e = new Error('p33 read EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origReadFileSync.apply(this, arguments);
                  };
                  fs.openSync = function (p, flags) {
                    if (p === p33Path && flags === 'r+') { const e = new Error('p33 r+ EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origOpenSync.apply(this, arguments);
                  };
                  try {
                    const r33 = linkLock.tryAcquireLinkLock({ lockPath: p33Path, owner: 'p33-ro' });
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                    fs.openSync = origOpenSync;
                    r15P33RoFallbackExpired =
                      r33.acquired === false &&
                      r33.reason === 'io_error' &&
                      (!fs.existsSync(p33Path) || Date.now() - fs.statSync(p33Path).mtimeMs > 3600_000) &&
                      linkLock.probeLinkLock({ lockPath: p33Path }).held === false;
                  } finally {
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                    fs.openSync = origOpenSync;
                    try { fs.unlinkSync(p33Path); } catch {}
                  }
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.lstatSync = origLstat;
                  fs.readFileSync = origReadFileSync;
                  fs.renameSync = origRename;
                  fs.unlinkSync = origUnlink;
                  fs.openSync = origOpenSync;
                  fs.closeSync = origCloseSync;
                  try { fs.unlinkSync(relReadPath); } catch {}
                  try { fs.unlinkSync(relUnlinkPath); } catch {}
                }

                // R15-P3-4 / R15-P3-5 / R15-P3-6 (real NTFS id):
                // - P3-5: NTFS release() with lstat+read refused cleans via fd (not only id===undefined)
                // - P3-6: NTFS release() with transient lstat+read refusal on parked does NOT putBack our own lock
                // - P3-4: concurrent barrier restoring our parked lock back to lockPath during release() is cleaned before return
                {
                  const p35Path = path.join(r13LockDir, 'r15-p3-5-ntfs-rel.lock');
                  const hP35 = linkLock.tryAcquireLinkLock({ lockPath: p35Path, owner: 'p35-ntfs', staleMs: 60000 });
                  fs.lstatSync = function (p) {
                    if (p === p35Path) { const e = new Error('p35 lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origLstat.apply(this, arguments);
                  };
                  fs.readFileSync = function (p) {
                    if (p === p35Path) { const e = new Error('p35 read EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origReadFileSync.apply(this, arguments);
                  };
                  try { if (hP35.acquired) hP35.handle.release(); } finally {
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                  }
                  r15P35NtfsReleaseCleaned =
                    hP35.acquired === true &&
                    (!fs.existsSync(p35Path) || Date.now() - fs.statSync(p35Path).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: p35Path }).held === false;
                  try { fs.unlinkSync(p35Path); } catch {}

                  const p36Path = path.join(r13LockDir, 'r15-p3-6-parked-refuse.lock');
                  const hP36 = linkLock.tryAcquireLinkLock({ lockPath: p36Path, owner: 'p36-parked', staleMs: 60000 });
                  let p36LstatHits = 0;
                  let p36ReadHits = 0;
                  fs.lstatSync = function (p) {
                    if (String(p).startsWith(`${p36Path}.stale.`) && p36LstatHits === 0) {
                      p36LstatHits++;
                      const e = new Error('p36 parked lstat EBUSY'); e.code = 'EBUSY'; throw e;
                    }
                    return origLstat.apply(this, arguments);
                  };
                  fs.readFileSync = function (p) {
                    if (String(p).startsWith(`${p36Path}.stale.`) && p36ReadHits === 0) {
                      p36ReadHits++;
                      const e = new Error('p36 parked read EBUSY'); e.code = 'EBUSY'; throw e;
                    }
                    return origReadFileSync.apply(this, arguments);
                  };
                  try { if (hP36.acquired) hP36.handle.release(); } finally {
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                  }
                  r15P36ParkedTransientCleaned =
                    hP36.acquired === true &&
                    !fs.existsSync(p36Path) &&
                    linkLock.probeLinkLock({ lockPath: p36Path }).held === false;
                  try { fs.unlinkSync(p36Path); } catch {}

                  const p34Path = path.join(r13LockDir, 'r15-p3-4-resurrect.lock');
                  const hP34 = linkLock.tryAcquireLinkLock({ lockPath: p34Path, owner: 'p34-resurrect', staleMs: 60000 });
                  fs.renameSync = function (from, to) {
                    const out = origRename.apply(this, arguments);
                    if (from === p34Path && String(to).startsWith(`${p34Path}.stale.`)) {
                      // Simulate concurrent createLock parked-barrier linking parked back to lockPath & removing parked
                      fs.linkSync(to, p34Path);
                      origUnlink(to);
                    }
                    return out;
                  };
                  try { if (hP34.acquired) hP34.handle.release(); } finally {
                    fs.renameSync = origRename;
                  }
                  r15P34ResurrectCleaned =
                    hP34.acquired === true &&
                    (!fs.existsSync(p34Path) || Date.now() - fs.statSync(p34Path).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: p34Path }).held === false;
                  try { fs.unlinkSync(p34Path); } catch {}

                  // review 12-22 F2a: NTFS-id close-race — a peer replaced the lock with a NEW inode
                  // inside closeSync (after expireOwnedViaFd's fd closed). removeOrExpire must verify
                  // the path identity before unlinking and leave the new owner's lock alone.
                  const f2aPath = path.join(r13LockDir, 'r15-f2a-close-race-newid.lock');
                  const hF2a = linkLock.tryAcquireLinkLock({ lockPath: f2aPath, owner: 'f2a-ownerA', staleMs: 60000 });
                  if (hF2a.acquired) {
                    let f2aFd = -1;
                    fs.lstatSync = function (p) {
                      if (p === f2aPath) { const e = new Error('f2a lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origLstat.apply(this, arguments);
                    };
                    fs.readFileSync = function (p) {
                      if (p === f2aPath) { const e = new Error('f2a read EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origReadFileSync.apply(this, arguments);
                    };
                    fs.openSync = function (p, flags) {
                      const fd = origOpenSync.apply(this, arguments);
                      if (p === f2aPath && flags === 'r+') f2aFd = fd;
                      return fd;
                    };
                    fs.closeSync = function (fd) {
                      const out = origCloseSync.apply(this, arguments);
                      if (fd === f2aFd) {
                        f2aFd = -1;
                        fs.lstatSync = origLstat;
                        fs.readFileSync = origReadFileSync;
                        try { origUnlink(f2aPath); } catch {}
                        origWriteFileSync(
                          f2aPath,
                          JSON.stringify({ pid: liveChild13.pid, nonce: 'newownerf2a', owner: 'f2a-new-owner', createdAt: Date.now(), renews: true, lease: 60000 }),
                          'utf8'
                        );
                      }
                      return out;
                    };
                    try { hF2a.handle.release(); } finally {
                      fs.lstatSync = origLstat;
                      fs.readFileSync = origReadFileSync;
                      fs.openSync = origOpenSync;
                      fs.closeSync = origCloseSync;
                    }
                    const afterA = fs.existsSync(f2aPath) ? JSON.parse(origReadFileSync(f2aPath, 'utf8')) : null;
                    r15F2aCloseRacePreserved =
                      afterA?.owner === 'f2a-new-owner' && Date.now() - fs.statSync(f2aPath).mtimeMs < 3600_000;
                  }
                  try { fs.unlinkSync(f2aPath); } catch {}

                  // review 12-22 F2b: read-only fallback race — after the first open('r') fd closed, a
                  // peer replaced the lock with a NEW inode; the path utimes backdate must re-verify
                  // ownership (fresh open('r') + fstat) and not backdate the new owner's lock.
                  const f2bPath = path.join(r13LockDir, 'r15-f2b-ro-utimes-race.lock');
                  const hF2b = linkLock.tryAcquireLinkLock({ lockPath: f2bPath, owner: 'f2b-ownerA', staleMs: 60000 });
                  if (hF2b.acquired) {
                    let f2bRoFd = -1;
                    fs.lstatSync = function (p) {
                      if (p === f2bPath) { const e = new Error('f2b lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origLstat.apply(this, arguments);
                    };
                    fs.readFileSync = function (p) {
                      if (p === f2bPath) { const e = new Error('f2b read EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origReadFileSync.apply(this, arguments);
                    };
                    fs.openSync = function (p, flags) {
                      if (p === f2bPath && flags === 'r+') { const e = new Error('f2b r+ EBUSY'); e.code = 'EBUSY'; throw e; }
                      const fd = origOpenSync.apply(this, arguments);
                      if (p === f2bPath && flags === 'r' && f2bRoFd === -1) f2bRoFd = fd;
                      return fd;
                    };
                    fs.closeSync = function (fd) {
                      const out = origCloseSync.apply(this, arguments);
                      if (fd === f2bRoFd) {
                        f2bRoFd = -1;
                        try { origUnlink(f2bPath); } catch {}
                        origWriteFileSync(
                          f2bPath,
                          JSON.stringify({ pid: liveChild13.pid, nonce: 'newownerf2b', owner: 'f2b-new-owner', createdAt: Date.now(), renews: true, lease: 60000 }),
                          'utf8'
                        );
                      }
                      return out;
                    };
                    try { hF2b.handle.release(); } finally {
                      fs.lstatSync = origLstat;
                      fs.readFileSync = origReadFileSync;
                      fs.openSync = origOpenSync;
                      fs.closeSync = origCloseSync;
                    }
                    const afterB = fs.existsSync(f2bPath) ? JSON.parse(origReadFileSync(f2bPath, 'utf8')) : null;
                    r15F2bRoRacePreserved =
                      afterB?.owner === 'f2b-new-owner' && Date.now() - fs.statSync(f2bPath).mtimeMs < 3600_000;
                  }
                  try { fs.unlinkSync(f2bPath); } catch {}
                }

                // (5) R13-P3-4 & R14-P3-9: placeholder cleanup on (a) fstatSync EBUSY once, (b) ino=0 + partial writeFileSync ENOSPC (tests removeAbandonedPlaceholder),
                //     AND (c) ino=0 + writeFileSync ENOSPC + unlinkSync EPERM (tests ftruncate+futimes independently!)
                const phPath = path.join(r13LockDir, 'r13-ph-fstat.lock');
                origWriteFileSync(
                  phPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph', owner: 'dead-ph', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let phFstatHits = 0;
                fs.fstatSync = function (fd, opts) {
                  if (phFstatHits === 0) {
                    phFstatHits++;
                    const e = new Error('placeholder fstat EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origFstatSync.apply(this, arguments);
                };
                let phRes;
                try {
                  phRes = linkLock.tryAcquireLinkLock({ lockPath: phPath, owner: 'r13-ph-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  if (phRes?.acquired) phRes.handle.release();
                  try { fs.unlinkSync(phPath); } catch {}
                }

                const phPartialPath = path.join(r13LockDir, 'r14-p3-9-ph-partial.lock');
                origWriteFileSync(
                  phPartialPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph2', owner: 'dead-ph2', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let phPartialHits = 0;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.writeFileSync = function (target, data) {
                  if (typeof target === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER') && phPartialHits === 0) {
                    phPartialHits++;
                    origWriteFileSync(target, data.slice(0, 20), 'utf8'); // write partial prefix then fail ENOSPC!
                    const e = new Error('partial ENOSPC');
                    e.code = 'ENOSPC';
                    throw e;
                  }
                  return origWriteFileSync.apply(this, arguments);
                };
                let phPartialRes;
                try {
                  phPartialRes = linkLock.tryAcquireLinkLock({ lockPath: phPartialPath, owner: 'r14-ph-partial-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.writeFileSync = origWriteFileSync;
                  if (phPartialRes?.acquired) phPartialRes.handle.release();
                  try { fs.unlinkSync(phPartialPath); } catch {}
                }

                const phNoUnlinkPath = path.join(r13LockDir, 'r14-p3-9-ph-nounlink.lock');
                origWriteFileSync(
                  phNoUnlinkPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph3', owner: 'dead-ph3', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                const origUtimesSync = fs.utimesSync;
                let phNoUnlinkHits = 0;
                let phUnlinkBlocked = 0;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.writeFileSync = function (target, data) {
                  if (typeof target === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER') && phNoUnlinkHits === 0) {
                    phNoUnlinkHits++;
                    const e = new Error('nounlink ENOSPC');
                    e.code = 'ENOSPC';
                    throw e;
                  }
                  return origWriteFileSync.apply(this, arguments);
                };
                fs.unlinkSync = function (p) {
                  if (p === phNoUnlinkPath && phUnlinkBlocked === 0) {
                    phUnlinkBlocked++;
                    const e = new Error('placeholder unlink EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origUnlink.apply(this, arguments);
                };
                fs.utimesSync = function (p) {
                  if (p === phNoUnlinkPath) {
                    const e = new Error('placeholder path utimes EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origUtimesSync.apply(this, arguments);
                };
                let phNoUnlinkRes;
                try {
                  phNoUnlinkRes = linkLock.tryAcquireLinkLock({ lockPath: phNoUnlinkPath, owner: 'r14-ph-nounlink-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.writeFileSync = origWriteFileSync;
                  fs.unlinkSync = origUnlink;
                  fs.utimesSync = origUtimesSync;
                  if (phNoUnlinkRes?.acquired) phNoUnlinkRes.handle.release();
                  try { fs.unlinkSync(phNoUnlinkPath); } catch {}
                }

                // (5d) R15-P3-17: ino=0 + partial placeholder write ENOSPC + ftruncateSync/futimesSync throwing
                //      independently proves removeAbandonedPlaceholder removes the half-written placeholder!
                const phRemoveOnlyPath = path.join(r13LockDir, 'r15-p3-17-ph-remove-only.lock');
                origWriteFileSync(
                  phRemoveOnlyPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph17', owner: 'dead-ph-17', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let phRemoveOnlyHits = 0;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.writeFileSync = function (target, data) {
                  if (typeof target === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER') && phRemoveOnlyHits === 0) {
                    phRemoveOnlyHits++;
                    origWriteFileSync(target, data.slice(0, 12), 'utf8');
                    const e = new Error('removeOnly ENOSPC');
                    e.code = 'ENOSPC';
                    throw e;
                  }
                  return origWriteFileSync.apply(this, arguments);
                };
                fs.ftruncateSync = function () {
                  const e = new Error('ftruncate disabled'); e.code = 'EPERM'; throw e;
                };
                fs.futimesSync = function () {
                  const e = new Error('futimes disabled'); e.code = 'EPERM'; throw e;
                };
                let phRemoveOnlyRes;
                try {
                  phRemoveOnlyRes = linkLock.tryAcquireLinkLock({ lockPath: phRemoveOnlyPath, owner: 'r15-ph-remove-only-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.writeFileSync = origWriteFileSync;
                  fs.ftruncateSync = origFtruncateSync;
                  fs.futimesSync = origFutimesSync;
                  if (phRemoveOnlyRes?.acquired) phRemoveOnlyRes.handle.release();
                  try { fs.unlinkSync(phRemoveOnlyPath); } catch {}
                }

                // (6) R13-P3-5 & R14-nit-1: deterministically exhaust main io budget (>=60ms AND >=3 EPERMs from FIRST renameSync)
                //     then inject one-shot EBUSY on stale global during postCross -> fresh postCrossIo retries and acquires!
                const devPostPath = linkLock.deviceLinkLockPath('sn:R13_POSTCROSS');
                origWriteFileSync(
                  devPostPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deaddev5', owner: 'dead-dev5', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                origWriteFileSync(
                  globalPath13,
                  JSON.stringify({ pid: 9999999, nonce: 'deadglob5', owner: 'dead-glob5', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let tFirstDevRename = 0;
                let devRenameEperms = 0;
                let postGlobEbusyHits = 0;
                let devRenamedDone = false;
                let postCrossAfterFirstRenameMs = 0;
                fs.renameSync = function (from, to) {
                  if (from === devPostPath) {
                    if (tFirstDevRename === 0) tFirstDevRename = Date.now();
                    if (devRenameEperms < 3 || Date.now() - tFirstDevRename < 60) {
                      devRenameEperms++;
                      const e = new Error('exhaust main io on dev rename');
                      e.code = 'EPERM';
                      throw e;
                    }
                    devRenamedDone = true;
                  }
                  return origRename.apply(this, arguments);
                };
                fs.lstatSync = function (p) {
                  if (p === globalPath13 && devRenamedDone && postGlobEbusyHits === 0) {
                    postGlobEbusyHits++;
                    postCrossAfterFirstRenameMs = Date.now() - tFirstDevRename;
                    const e = new Error('postCross one-shot global EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origLstat.apply(this, arguments);
                };
                let postCrossRes;
                try {
                  postCrossRes = linkLock.tryAcquireLinkLock({ deviceId: 'sn:R13_POSTCROSS', owner: 'r13-postcross' });
                } finally {
                  fs.renameSync = origRename;
                  fs.lstatSync = origLstat;
                  if (postCrossRes?.acquired) postCrossRes.handle.release();
                  try { fs.unlinkSync(devPostPath); } catch {}
                  try { fs.unlinkSync(globalPath13); } catch {}
                }

                // (7) R13-P3-6 & R14-P3-8: clock-independent shared sibling IoWait verification + full traversal check (live sibling at tail)
                const sibPaths = [];
                const sibFirstSeen = new Map();
                for (let k = 0; k < 5; k++) {
                  const sp = linkLock.deviceLinkLockPath(`sn:R13_SIB_${k}`);
                  origWriteFileSync(
                    sp,
                    JSON.stringify({ pid: 9999999, nonce: `sib${k}`, owner: `dead-sib-${k}`, createdAt: Date.now() - 60000, renews: true }),
                    'utf8'
                  );
                  sibPaths.push(sp);
                }
                fs.lstatSync = function (p) {
                  if (sibPaths.includes(p)) {
                    if (!sibFirstSeen.has(p)) sibFirstSeen.set(p, Date.now());
                    if (Date.now() - sibFirstSeen.get(p) < 30) {
                      const e = new Error('sibling transient EBUSY');
                      e.code = 'EBUSY';
                      throw e;
                    }
                  }
                  return origLstat.apply(this, arguments);
                };
                let sibSharedRes, sibTailLiveRes;
                try {
                  sibSharedRes = linkLock.probeLinkLock({});
                } finally {
                  fs.lstatSync = origLstat;
                }
                try {
                  // Replace the LAST sibling with a live child lock (no EBUSY) -> proves probeSiblingDeviceLocks traverses ALL siblings
                  origWriteFileSync(
                    sibPaths[sibPaths.length - 1],
                    JSON.stringify({ pid: liveChild13.pid, nonce: 'livesiblast', owner: 'live-last-sib', createdAt: Date.now(), renews: true, lease: 60000 }),
                    'utf8'
                  );
                  sibTailLiveRes = linkLock.probeLinkLock({});
                } finally {
                  for (const sp of sibPaths) {
                    try { fs.unlinkSync(sp); } catch {}
                  }
                }

                check(
                  'R13-P3-1..6 / R14-P3-1,2,8,9 / R15-P3-1..6,16,17 / R15-nit-2 / review-12-22-F2: parked barrier+probe, cross-lock parked, readdir barrier, stillAtName+release cleanup (NTFS+ino0+RO+peer+closeRace+resurrect+parkedRefuse+newidCloseRace+roRace), placeholder remove+ftruncate, deterministic postCross, and shared sibling budget all pass',
                  parkedIoRes?.acquired === false &&
                    parkedIoRes?.reason === 'io_error' &&
                    /parked-read-EPERM/.test(String(parkedIoRes?.error ?? '')) &&
                    parkedSelfRemoved === true &&
                    parkedProbeIoRes?.held === true &&
                    parkedProbeIoRes?.reason === 'io_error' &&
                    /parked-read-EPERM/.test(String(parkedProbeIoRes?.error ?? '')) &&
                    parkedProbeDirRes?.held === true &&
                    parkedProbeDirRes?.reason === 'symlink' &&
                    probeDevVsParkedGlobal?.held === true &&
                    probeDevVsParkedGlobal?.owner === 'parked-live-global' &&
                    acqDevVsParkedGlobal?.acquired === false &&
                    acqDevVsParkedGlobal?.reason === 'held' &&
                    probeGlobVsParkedDev?.held === true &&
                    probeGlobVsParkedDev?.owner === 'parked-live-dev' &&
                    acqGlobVsParkedDev?.acquired === false &&
                    acqGlobVsParkedDev?.reason === 'held' &&
                    dirProbeRes?.held === true &&
                    dirProbeRes?.reason === 'io_error' &&
                    dirAcqRes?.acquired === false &&
                    dirAcqRes?.reason === 'io_error' &&
                    barrierDirRes?.acquired === false &&
                    barrierDirRes?.reason === 'io_error' &&
                    barrierSelfRemoved === true &&
                    idlessRes?.acquired === false &&
                    idlessRes?.reason === 'io_error' &&
                    idlessCleanAfter === true &&
                    stillDenyRes?.acquired === false &&
                    stillDenyRes?.reason === 'io_error' &&
                    stillDenyNoLiveLeft === true &&
                    stillDenyIno0Res?.acquired === false &&
                    stillDenyIno0Res?.reason === 'io_error' &&
                    stillDenyIno0NoLiveLeft === true &&
                    relIno0Acquired === true &&
                    relReadCleaned === true &&
                    relUnlinkExpired === true &&
                    r15P31PeerPreserved === true &&
                    r15P32CloseRacePreserved === true &&
                    r15P33RoFallbackExpired === true &&
                    r15P34ResurrectCleaned === true &&
                    r15P35NtfsReleaseCleaned === true &&
                    r15P36ParkedTransientCleaned === true &&
                    r15F2aCloseRacePreserved === true &&
                    r15F2bRoRacePreserved === true &&
                    phFstatHits === 1 &&
                    phRes?.acquired === true &&
                    phPartialHits === 1 &&
                    phPartialRes?.acquired === true &&
                    phNoUnlinkHits === 1 &&
                    phNoUnlinkRes?.acquired === true &&
                    phRemoveOnlyHits === 1 &&
                    phRemoveOnlyRes?.acquired === true &&
                    postGlobEbusyHits === 1 &&
                    postCrossAfterFirstRenameMs >= 50 &&
                    postCrossRes?.acquired === true &&
                    sibSharedRes?.held === true &&
                    sibSharedRes?.reason === 'io_error' &&
                    sibFirstSeen.size >= 1 &&
                    sibFirstSeen.size < 5 &&
                    sibTailLiveRes?.held === true &&
                    sibTailLiveRes?.owner === 'live-last-sib',
                  JSON.stringify({
                    parkedIoRes,
                    parkedSelfRemoved,
                    parkedProbeIoRes,
                    parkedProbeDirRes,
                    probeDevVsParkedGlobal,
                    acqDevVsParkedGlobal,
                    probeGlobVsParkedDev,
                    acqGlobVsParkedDev,
                    dirProbeRes,
                    dirAcqRes,
                    stillDenyIno0Res,
                    stillDenyIno0NoLiveLeft,
                    relIno0Acquired,
                    r15P31PeerPreserved,
                    r15P32CloseRacePreserved,
                    r15P33RoFallbackExpired,
                    r15P34ResurrectCleaned,
                    r15P35NtfsReleaseCleaned,
                    r15P36ParkedTransientCleaned,
                    r15F2aCloseRacePreserved,
                    r15F2bRoRacePreserved,
                    phRemoveOnlyHits,
                    phRemoveOnlyAcquired: phRemoveOnlyRes?.acquired,
                    barrierDirRes,
                    barrierSelfRemoved,
                    idlessRes,
                    idlessCleanAfter,
                    stillDenyRes,
                    stillDenyNoLiveLeft,
                    relReadCleaned,
                    relUnlinkExpired,
                    phFstatHits,
                    phAcquired: phRes?.acquired,
                    phPartialHits,
                    phPartialAcquired: phPartialRes?.acquired,
                    phNoUnlinkHits,
                    phNoUnlinkAcquired: phNoUnlinkRes?.acquired,
                    postGlobEbusyHits,
                    postCrossAfterFirstRenameMs,
                    postCrossAcquired: postCrossRes?.acquired,
                    sibSharedRes,
                    sibVisitedCount: sibFirstSeen.size,
                    sibTailLiveRes,
                  })
                );
              } finally {
                fs.readFileSync = origReadFileSync;
                fs.readdirSync = origReaddirSync;
                fs.fstatSync = origFstatSync;
                fs.writeFileSync = origWriteFileSync;
                fs.lstatSync = origLstat;
                fs.renameSync = origRename;
                if (prevLockEnv13 === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
                else process.env.MRVC_LINK_LOCK_PATH = prevLockEnv13;
                try { liveChild13.kill(); } catch {}
                fs.rmSync(r13LockDir, { recursive: true, force: true });
              }
            }
}

main()
  .then(() => {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
    console.log(`\nSummary: ${pass} PASS / ${fail} FAIL`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => {
    console.error(e);
    fs.rmSync(SCRATCH, { recursive: true, force: true });
    process.exit(1);
  });
