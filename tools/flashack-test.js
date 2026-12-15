/*
 * Flash/power receipt write tests (round41 follow-up): the atomic
 * temp+rename write behind writeFlashAck/writePowerAck retries transient
 * rename failures (EPERM/EBUSY/EACCES — antivirus/indexer holding the file
 * on Windows), gives up as a BEST-EFFORT receipt (never breaks a finished
 * download), cleans its temp file, and the shared .gitignore helper keeps
 * user entries without duplicates.
 * Plus the flash PLAN fingerprint: the script hash is taken over the
 * lower-cased script text, so one firmware path in two spellings (the
 * extension downloads with VS Code's spelling, an MCP client with its own)
 * is one plan — content differences stay deviations.
 * Run: node tools/flashack-test.js
 */
const fs = require('fs');
const path = require('path');
const { writeFlashAck, writePowerAck } = require('../out/core/flashAck.js');

const scratch = path.join(path.dirname(__dirname), '.scratch', 'flashack');
let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  << ${extra ?? ''}`}`);
  if (!cond) failures++;
};

fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
fs.mkdirSync(scratch, { recursive: true });

/** residue probe: the meta dir holds only real content files (no temp or
 *  lock leftovers) after a completed or failed write */
function residue(root) {
  const dir = path.join(root, '.vscode', 'mrvc');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /\.tmp$/.test(n) || /output-history\.lock/.test(n));
}

// ---- baseline: both receipts land atomically, gitignore maintained ----
{
  const root = path.join(scratch, 'base');
  fs.mkdirSync(root, { recursive: true });
  const ack = writeFlashAck(root);
  check('receipt: writeFlashAck returns the ack (no .template -> templateHash null)', !!ack && typeof ack.time === 'string' && ack.templateHash === null && typeof ack.machine === 'string', JSON.stringify(ack));
  const written = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'mrvc', 'flash-verified.json'), 'utf-8'));
  check('receipt: flash-verified.json parses back to the same shape', written.templateHash === null && typeof written.machine === 'string', JSON.stringify(written).slice(0, 120));
  check('receipt: no temp or lock residue', residue(root).length === 0, JSON.stringify(residue(root)));

  const boardCfg = path.join(root, 'board.cfg');
  fs.writeFileSync(boardCfg, '# cfg\n');
  const pack = writePowerAck(root, { voltage: '3v3', delayMs: 100, boardCfgPath: boardCfg, boardCfgSha: null, openocdExe: 'openocd.exe' });
  check('receipt: writePowerAck lands power-verified.json', !!pack && fs.existsSync(path.join(root, '.vscode', 'mrvc', 'power-verified.json')), JSON.stringify(pack));

  const gi = fs.readFileSync(path.join(root, '.vscode', 'mrvc', '.gitignore'), 'utf-8');
  check(
    'receipt: the receipt write covers both receipt entries in .gitignore',
    gi.includes('flash-verified.json') && gi.includes('power-verified.json'),
    gi
  );
  const gi2 = (() => { writeFlashAck(root); return fs.readFileSync(path.join(root, '.vscode', 'mrvc', '.gitignore'), 'utf-8'); })();
  check('receipt: a second write adds no duplicate .gitignore entries', gi2 === gi, gi2);
  // the history side shares the SAME locked helper — a direct call appends
  // its own entries to the file the receipts created, user lines intact
  const { ensureMrvcGitignoreEntries } = require('../out/core/outputHistory.js');
  ensureMrvcGitignoreEntries(path.join(root, '.vscode', 'mrvc'), ['output-history.json', 'output-history.lock', 'output-history.lock.stale.*']);
  const gi3 = fs.readFileSync(path.join(root, '.vscode', 'mrvc', '.gitignore'), 'utf-8');
  check(
    'receipt: the history side appends through the same helper (no duplicates, receipts kept)',
    gi3.includes('output-history.json') && gi3.includes('flash-verified.json') && (gi3.match(/flash-verified\.json/g) || []).length === 1,
    gi3
  );
}

// ---- user entries survive the shared append-only helper ----
{
  const root = path.join(scratch, 'usergi');
  const meta = path.join(root, '.vscode', 'mrvc');
  fs.mkdirSync(meta, { recursive: true });
  fs.writeFileSync(path.join(meta, '.gitignore'), '# my notes\ncustom-keep.txt\n');
  writeFlashAck(root);
  const gi = fs.readFileSync(path.join(meta, '.gitignore'), 'utf-8');
  check('receipt: pre-existing user .gitignore lines survive', gi.includes('# my notes') && gi.includes('custom-keep.txt') && gi.includes('flash-verified.json'), gi);
}

// ---- transient rename failures retry, then succeed ----
{
  const root = path.join(scratch, 'retry1');
  fs.mkdirSync(root, { recursive: true });
  const orig = fs.renameSync;
  let calls = 0;
  try {
    fs.renameSync = function (a, b) {
      calls++;
      if (calls === 1) {
        const e = new Error('EPERM (simulated)');
        e.code = 'EPERM';
        throw e;
      }
      return orig.call(fs, a, b);
    };
    const ack = writeFlashAck(root);
    check('receipt: one EPERM transient is retried and the write succeeds', !!ack && fs.existsSync(path.join(root, '.vscode', 'mrvc', 'flash-verified.json')) && calls >= 2, `calls=${calls}`);
    check('receipt: no temp residue after a retried write', residue(root).length === 0, JSON.stringify(residue(root)));
  } finally {
    fs.renameSync = orig;
  }
}
{
  const root = path.join(scratch, 'retry2');
  fs.mkdirSync(root, { recursive: true });
  const orig = fs.renameSync;
  const codes = ['EACCES', 'EPERM'];
  let calls = 0;
  try {
    fs.renameSync = function (a, b) {
      calls++;
      if (calls <= 2) {
        const e = new Error(`${codes[calls - 1]} (simulated)`);
        e.code = codes[calls - 1];
        throw e;
      }
      return orig.call(fs, a, b);
    };
    const ack = writeFlashAck(root);
    check('receipt: two transients (EACCES + EPERM) still succeed within the retry budget', !!ack && calls === 3, `calls=${calls}`);
    check('receipt: no temp residue after the double retry', residue(root).length === 0, JSON.stringify(residue(root)));
  } finally {
    fs.renameSync = orig;
  }
}

// ---- persistent failure: best-effort null, old receipt intact, temp cleaned ----
{
  const root = path.join(scratch, 'busy');
  fs.mkdirSync(root, { recursive: true });
  const ack1 = writeFlashAck(root);
  const before = fs.readFileSync(path.join(root, '.vscode', 'mrvc', 'flash-verified.json'), 'utf-8');
  const orig = fs.renameSync;
  let calls = 0;
  try {
    fs.renameSync = function () {
      calls++;
      const e = new Error('EBUSY (simulated)');
      e.code = 'EBUSY';
      throw e;
    };
    const ack2 = writeFlashAck(root, { address: '0x00000000', verify: false, reset: false, eraseAll: false, banks: 1, scriptSha: '', firmwarePath: '', firmwareSha: null, boardCfgPath: '', boardCfgSha: null, openocdExe: '', powerOn: null });
    check(
      'receipt: a persistent EBUSY gives up as best-effort null (the download itself is unaffected)',
      ack2 === null && calls === 5,
      `ack2=${JSON.stringify(ack2)} calls=${calls}`
    );
  } finally {
    fs.renameSync = orig;
  }
  check('receipt: the previous receipt survives a failed rewrite untouched', fs.readFileSync(path.join(root, '.vscode', 'mrvc', 'flash-verified.json'), 'utf-8') === before);
  check('receipt: the temp file is cleaned after the failure', residue(root).length === 0, JSON.stringify(residue(root)));
  check('receipt: sanity — the first write of this fixture did succeed', !!ack1 && !!ack1.time);
}

// ---- round11 D: locked history (unconfirmable .gitignore) refuses receipt write ----
{
  const root = path.join(scratch, 'locked_gi');
  const meta = path.join(root, '.vscode', 'mrvc');
  fs.mkdirSync(meta, { recursive: true });
  const lockPath = path.join(meta, 'output-history.lock');
  fs.writeFileSync(lockPath, `99999:${Date.now()}:active\n`, 'utf-8');
  const ackBlocked = writeFlashAck(root);
  const packBlocked = writePowerAck(root, { voltage: '3v3', delayMs: 100, boardCfgPath: path.join(root, 'board.cfg'), boardCfgSha: null, openocdExe: 'openocd.exe' });
  check(
    'round11 D: held lock prevents writing flash/power receipts without .gitignore coverage',
    ackBlocked === null &&
      packBlocked === null &&
      !fs.existsSync(path.join(meta, 'flash-verified.json')) &&
      !fs.existsSync(path.join(meta, 'power-verified.json')) &&
      !fs.existsSync(path.join(meta, '.gitignore')),
    JSON.stringify({ ackBlocked, packBlocked, files: fs.readdirSync(meta) })
  );
  fs.rmSync(lockPath, { force: true });
  const ackOk = writeFlashAck(root);
  const packOk = writePowerAck(root, { voltage: '3v3', delayMs: 100, boardCfgPath: path.join(root, 'board.cfg'), boardCfgSha: null, openocdExe: 'openocd.exe' });
  const giOk = fs.existsSync(path.join(meta, '.gitignore')) ? fs.readFileSync(path.join(meta, '.gitignore'), 'utf-8') : '';
  check(
    'round11 D: once unlocked, both receipts write alongside .gitignore entries',
    !!ackOk && !!packOk && giOk.includes('flash-verified.json') && giOk.includes('power-verified.json') && residue(root).length === 0,
    giOk
  );
}

// ---- round16 P3 #39: an unreadable .template yields the structured stale gate ----
{
  const { checkFlashAck } = require('../out/core/flashAck.js');
  const root = path.join(scratch, 'unreadable_template');
  fs.mkdirSync(root, { recursive: true });
  const tpl = path.join(root, '.template');
  fs.writeFileSync(tpl, 'address=0x00000000\n');
  const ack = writeFlashAck(root);
  check('template: the receipt records the .template SHA-256', !!ack && typeof ack.templateHash === 'string' && ack.templateHash.length === 64, JSON.stringify(ack));
  const gateOk = checkFlashAck(root);
  check('template: an unchanged .template passes the gate', gateOk.ok === true, JSON.stringify(gateOk));
  const origRead = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    if (path.resolve(String(file)) === path.resolve(tpl)) {
      const e = new Error('EACCES: permission denied, open the template');
      e.code = 'EACCES';
      throw e;
    }
    return origRead.call(fs, file, ...rest);
  };
  let gate;
  try {
    gate = checkFlashAck(root);
  } catch (e) {
    gate = { threw: String((e && e.message) || e) };
  } finally {
    fs.readFileSync = origRead;
  }
  check(
    'template: unreadable .template gives the structured stale gate, never a raw fs error',
    gate && gate.ok === false && gate.reason === 'stale' && /could not be read/.test(gate.message) && /EACCES/.test(gate.message),
    JSON.stringify(gate)
  );
  // the read failure is transient: once the file is readable again the same
  // receipt passes — the gate never had to be re-recorded
  const gateAgain = checkFlashAck(root);
  check('template: the gate recovers once the file is readable again', gateAgain.ok === true, JSON.stringify(gateAgain));
}

// ---- flash plan fingerprint: the script hash is taken over the LOWER-CASED
// script text — one firmware path in two spellings (VS Code lower-cases the
// drive letter, an MCP client may not) is one plan; content differences stay
// deviations ----
{
  const { fingerprintFlashPlan, samePlanFingerprint, diffPlanFingerprint, describePlanFingerprint, readFlashAck } = require('../out/core/flashAck.js');
  const { prepareFlash } = require('../out/core/flash.js');
  const { encodeArtifact, ansiArtifactEncoding } = require('../out/core/platformEncoding.js');
  const { createHash } = require('crypto');
  const win = process.platform === 'win32';
  const root = path.join(scratch, 'fingerprint');
  fs.mkdirSync(root, { recursive: true });
  const cfgFile = path.join(root, 'board.cfg');
  fs.writeFileSync(cfgFile, '# board cfg\n');
  const sha = (data) => createHash('sha256').update(data).digest('hex');
  const scriptText = (fw) => `wlink_set_address 0x00000000\nprogram "${fw.replace(/\\/g, '/')}" 0x00000000 verify reset exit\n`;
  const writeScript = (name, text) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mrvc_flash.cfg');
    fs.writeFileSync(file, encodeArtifact(text));
    return file;
  };
  const fpOf = (scriptPath, firmware, over = {}) =>
    fingerprintFlashPlan({
      scriptPath,
      firmware,
      boardCfg: cfgFile,
      openocdExe: path.join(root, 'openocd.exe'),
      address: '0x00000000',
      verify: true,
      reset: true,
      eraseAll: false,
      banks: 1,
      powerOn: null,
      ...over,
    });

  // one firmware path in two spellings: the drive letter (VS Code lower-cases
  // it, a client may not) and a folder segment
  const fwA = path.join(root, 'Obj', 'App.hex');
  const fwB = (win ? (fwA[0] === fwA[0].toLowerCase() ? fwA[0].toUpperCase() : fwA[0].toLowerCase()) : fwA[0]) + fwA.slice(1).replace('Obj', 'obj');
  const sa = writeScript('a', scriptText(fwA));
  const sb = writeScript('b', scriptText(fwB));
  // on a case-sensitive platform the two spellings are two different PATHS:
  // B keeps the second spelling there, Bsame keeps the first one so that the
  // script is the only difference
  const A = fpOf(sa, fwA);
  const B = fpOf(sb, fwB);
  const Bsame = fpOf(sb, fwA);
  const shown = JSON.stringify({ diff: diffPlanFingerprint(A, B), a: describePlanFingerprint(A), b: describePlanFingerprint(B) });
  check(
    'plan: the script hash is sha256 of the LOWER-CASED script text (no platform condition)',
    A.scriptSha === sha(Buffer.from(scriptText(fwA).toLowerCase(), 'utf8')) && B.scriptSha === sha(Buffer.from(scriptText(fwB).toLowerCase(), 'utf8')),
    JSON.stringify({ a: A.scriptSha, b: B.scriptSha })
  );
  check('plan: two spellings of the firmware path give the SAME script hash', A.scriptSha === B.scriptSha, shown);
  check(
    win ? 'plan: the two spellings are one plan on Windows (one path, one script)' : 'plan: on a case-sensitive platform the two spellings are two PATHS (named: firmwarePath), the script being the same',
    JSON.stringify(diffPlanFingerprint(A, B)) === (win ? '[]' : '["firmwarePath"]') && samePlanFingerprint(A, B) === win,
    shown
  );
  check(
    'plan: letter case in the script alone never separates two plans (any platform)',
    samePlanFingerprint(A, Bsame) === true && diffPlanFingerprint(A, Bsame).length === 0,
    JSON.stringify(diffPlanFingerprint(A, Bsame))
  );
  check(
    'plan: the description carries a short script digest (tells two same-looking plans apart)',
    describePlanFingerprint(A).includes('script=' + A.scriptSha.slice(0, 12)) && describePlanFingerprint(B).includes('script=' + B.scriptSha.slice(0, 12)),
    shown
  );

  // letter case never hides a DIFFERENT script or a different file
  const C = fpOf(writeScript('c', scriptText(fwA).replace(' reset exit', ' exit')), fwA);
  check(
    'plan: a script that drops the reset step is a deviation on every platform (named: script)',
    samePlanFingerprint(A, C) === false && JSON.stringify(diffPlanFingerprint(A, C)) === '["script"]',
    JSON.stringify(diffPlanFingerprint(A, C))
  );
  const E = fpOf(sa, path.join(root, 'Other', 'app.hex'));
  check(
    'plan: another image (not merely another spelling) is a deviation on every platform (named: firmwarePath)',
    samePlanFingerprint(A, E) === false && JSON.stringify(diffPlanFingerprint(A, E)) === '["firmwarePath"]',
    JSON.stringify(diffPlanFingerprint(A, E))
  );
  const otherCfg = path.join(root, 'other.cfg');
  fs.writeFileSync(otherCfg, '# another board cfg\n');
  const allOther = {
    address: '0x08000000',
    verify: false,
    reset: false,
    eraseAll: true,
    banks: 2,
    boardCfg: otherCfg,
    openocdExe: path.join(root, 'other-openocd.exe'),
    powerOn: '3v3',
  };
  const Zf = fpOf(writeScript('z', scriptText(fwA).replace(' reset exit', ' exit')), path.join(root, 'Other', 'app.hex'), allOther);
  check(
    'plan: every bound field is named, in receipt order',
    JSON.stringify(diffPlanFingerprint(A, Zf)) ===
      JSON.stringify(['address', 'verify', 'reset', 'eraseAll', 'banks', 'script', 'firmwarePath', 'boardCfgPath', 'boardCfgSha', 'openocdExe', 'powerOn']) &&
      Zf.boardCfgSha !== A.boardCfgSha,
    JSON.stringify(diffPlanFingerprint(A, Zf))
  );

  // a receipt written before the rule holds the hash of the ORIGINAL-case
  // script: it matches no spelling until one more manual download records
  // the lower-case hash (the refusal names the script)
  const preRule = { ...A, scriptSha: sha(fs.readFileSync(sa)) };
  check(
    'plan: a receipt holding the pre-rule hash of the very same script does not match (named: script)',
    preRule.scriptSha !== A.scriptSha && samePlanFingerprint(preRule, A) === false && JSON.stringify(diffPlanFingerprint(preRule, A)) === '["script"]',
    JSON.stringify(diffPlanFingerprint(preRule, A))
  );

  // receipt round trip: the plan is stored as is — ONE script hash, no other
  // field added — and a mistyped script hash reads as corrupt like any field
  const ackRoot = path.join(root, 'proj');
  fs.mkdirSync(ackRoot, { recursive: true });
  const written = writeFlashAck(ackRoot, B);
  const reread = readFlashAck(ackRoot);
  check(
    'plan: the script hash survives the receipt round trip',
    !!written && !!reread && reread.corrupt !== true && !!reread.plan && reread.plan.scriptSha === B.scriptSha,
    JSON.stringify(reread && reread.plan)
  );
  const ackFile = path.join(ackRoot, '.vscode', 'mrvc', 'flash-verified.json');
  const storedKeys = Object.keys(JSON.parse(fs.readFileSync(ackFile, 'utf-8')).plan);
  check(
    'plan: the stored plan carries exactly the receipt keys — one script hash, nothing beside it',
    JSON.stringify(storedKeys) ===
      JSON.stringify(['address', 'verify', 'reset', 'eraseAll', 'banks', 'scriptSha', 'firmwarePath', 'firmwareSha', 'boardCfgPath', 'boardCfgSha', 'openocdExe', 'powerOn']),
    JSON.stringify(storedKeys)
  );
  const edited = JSON.parse(fs.readFileSync(ackFile, 'utf-8'));
  edited.plan.scriptSha = 12;
  fs.writeFileSync(ackFile, JSON.stringify(edited));
  check('plan: a non-string script hash in the receipt reads as corrupt', readFlashAck(ackRoot).corrupt === true, JSON.stringify(readFlashAck(ackRoot)));

  // the text is DECODED before it is lower-cased: in a double-byte ANSI
  // encoding a character's trail byte can be an ASCII letter code, and
  // lower-casing raw bytes would turn it into another character. Probe with
  // such a character when the active code page has one.
  const enc = ansiArtifactEncoding();
  let probe = '';
  if (win && enc !== 'utf-8') {
    const iconv = require('iconv-lite');
    for (let cp = 0x4e00; cp <= 0x9fff && !probe; cp++) {
      const ch = String.fromCharCode(cp);
      const bytes = iconv.encode(ch, enc);
      if (bytes.length === 2 && bytes[1] >= 0x41 && bytes[1] <= 0x5a && iconv.decode(bytes, enc) === ch) probe = ch;
    }
  }
  if (probe) {
    const fwProbe = path.join(root, 'O' + probe + 'bj', 'App.hex');
    const text = scriptText(fwProbe);
    const P = fpOf(writeScript('d', text), fwProbe);
    check(
      'plan: the lower-cased hash is taken over the DECODED text (double-byte trail byte left intact)',
      P.scriptSha === sha(Buffer.from(text.toLowerCase(), 'utf8')),
      JSON.stringify({ enc, probe, cp: probe.codePointAt(0).toString(16) })
    );
    const rawFold = sha(Buffer.from(fs.readFileSync(path.join(root, 'd', 'mrvc_flash.cfg')).map((b) => (b >= 0x41 && b <= 0x5a ? b + 0x20 : b))));
    check('plan: the probe discriminates — lower-casing the raw bytes would give another digest', rawFold !== P.scriptSha, JSON.stringify({ rawFold, hashed: P.scriptSha }));
    const fwProbe2 = path.join(root, 'o' + probe + 'BJ', 'app.HEX');
    const P2 = fpOf(writeScript('e', scriptText(fwProbe2)), fwProbe2);
    check(
      'plan: a path carrying that character hashes the same as its other spelling',
      samePlanFingerprint(P, P2) === true && P.scriptSha === P2.scriptSha,
      JSON.stringify(diffPlanFingerprint(P, P2))
    );
  } else {
    console.log(`INFO  plan: no double-byte probe character for code page "${enc}" — decode-then-lower-case not exercised`);
  }

  // the real generator: another spelling of the same image on disk
  if (win) {
    const obj = path.join(root, 'real', 'Obj');
    fs.mkdirSync(obj, { recursive: true });
    const hex = path.join(obj, 'App.hex');
    fs.writeFileSync(hex, ':0400000021436587AC\n:00000001FF\n');
    const planOf = (firmware, buildDir, over = {}) =>
      prepareFlash({ buildDir, address: '0x00000000', verify: true, reset: true, boardCfg: cfgFile, firmware, eraseAll: false, banks: 1, ...over });
    const pA = planOf(hex, path.join(root, 'realA'));
    const pB = planOf(hex.toUpperCase(), path.join(root, 'realB'));
    const RA = fpOf(pA.scriptPath, hex);
    const RB = fpOf(pB.scriptPath, hex.toUpperCase());
    check(
      'plan: prepareFlash with another spelling of the same image file = the same plan (raw bytes differ, hashes equal)',
      sha(fs.readFileSync(pA.scriptPath)) !== sha(fs.readFileSync(pB.scriptPath)) &&
        RA.scriptSha === RB.scriptSha &&
        samePlanFingerprint(RA, RB) === true &&
        diffPlanFingerprint(RA, RB).length === 0,
      JSON.stringify({ diff: diffPlanFingerprint(RA, RB), a: describePlanFingerprint(RA), b: describePlanFingerprint(RB) })
    );
    const RC = fpOf(planOf(hex, path.join(root, 'realC'), { verify: false }).scriptPath, hex, { verify: false });
    check(
      'plan: prepareFlash with another flag is still a deviation (named: verify, script)',
      samePlanFingerprint(RA, RC) === false && JSON.stringify(diffPlanFingerprint(RA, RC)) === '["verify","script"]',
      JSON.stringify(diffPlanFingerprint(RA, RC))
    );
  }
  // ---- P3-1: existing-but-unparsable / malformed flash-verified.json reads as corrupt (stale), not missing ----
  {
    const { checkFlashAck: checkAck, readFlashAck: readAck } = require('../out/core/flashAck.js');
    const cRoot = path.join(scratch, 'corrupt_json');
    const cMeta = path.join(cRoot, '.vscode', 'mrvc');
    fs.mkdirSync(cMeta, { recursive: true });
    check('corrupt: genuinely absent file is missing', readAck(cRoot) === null && checkAck(cRoot).reason === 'missing');
    fs.writeFileSync(path.join(cMeta, 'flash-verified.json'), '{ not valid json', 'utf-8');
    const rBadJson = readAck(cRoot);
    const gBadJson = checkAck(cRoot);
    check(
      'corrupt: invalid JSON receipt reads as corrupt and gates as stale (not missing)',
      !!rBadJson && rBadJson.corrupt === true && gBadJson.ok === false && gBadJson.reason === 'stale' && /corrupt/i.test(gBadJson.message),
      JSON.stringify({ rBadJson, gBadJson })
    );
    fs.writeFileSync(path.join(cMeta, 'flash-verified.json'), '{}', 'utf-8');
    const gNoTime = checkAck(cRoot);
    check(
      'corrupt: receipt missing time field gates as stale/corrupt (not missing)',
      gNoTime.ok === false && gNoTime.reason === 'stale' && /corrupt/i.test(gNoTime.message),
      JSON.stringify(gNoTime)
    );

    // P3-2 (2026-12-10): power-verified.json shares the same corrupt detection,
    // and non-ENOENT lstat errors (e.g. EACCES) on either receipt gate as corrupt
    const { checkPowerAck: checkPwr, readPowerAck: readPwr } = require('../out/core/flashAck.js');
    check('corrupt power: absent power receipt reports not verified', readPwr(cRoot) === null && /not verified/i.test(checkPwr(cRoot).message));
    fs.writeFileSync(path.join(cMeta, 'power-verified.json'), '{ bad json', 'utf-8');
    const rBadPwr = readPwr(cRoot);
    const gBadPwr = checkPwr(cRoot);
    check(
      'corrupt power: invalid JSON reads as corrupt (not "not verified")',
      !!rBadPwr && rBadPwr.corrupt === true && gBadPwr.ok === false && /corrupt/i.test(gBadPwr.message),
      JSON.stringify({ rBadPwr, gBadPwr })
    );
    fs.writeFileSync(path.join(cMeta, 'power-verified.json'), 'null', 'utf-8');
    const gNullPwr = checkPwr(cRoot);
    check(
      'corrupt power: null JSON reads as corrupt (not "not verified")',
      gNullPwr.ok === false && /corrupt/i.test(gNullPwr.message),
      JSON.stringify(gNullPwr)
    );
    const origLstat = fs.lstatSync;
    try {
      fs.lstatSync = (p, opts) => {
        if (String(p).includes('corrupt_json')) {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return origLstat.call(fs, p, opts);
      };
      const gEaccesFlash = checkAck(cRoot);
      const gEaccesPower = checkPwr(cRoot);
      check(
        'corrupt P3-2: lstat EACCES on flash receipt gates as corrupt/stale (not missing)',
        gEaccesFlash.ok === false && gEaccesFlash.reason === 'stale' && /corrupt/i.test(gEaccesFlash.message),
        JSON.stringify(gEaccesFlash)
      );
      check(
        'corrupt P3-2: lstat EACCES on power receipt gates as corrupt (not "not verified")',
        gEaccesPower.ok === false && /corrupt/i.test(gEaccesPower.message),
        JSON.stringify(gEaccesPower)
      );
    } finally {
      fs.lstatSync = origLstat;
    }
  }
}

try {
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
} catch {
  // SMB share handle release lag
}
console.log(failures ? `\n${failures} FAILURES` : '\nall flashack tests passed');
process.exit(failures ? 1 : 0);
