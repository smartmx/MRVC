/**
 * Flash/Power verification receipts (0.3.6) — the gates that let the MCP
 * server touch hardware.
 *
 *  - flash: the extension writes <root>/.vscode/mrvc/flash-verified.json
 *    after every successful manual download, recording the SHA-256 of the
 *    project's .template (null when the project has none) AND the
 *    FINGERPRINT of the flash plan that actually ran (round4 P1): script
 *    body SHA (binds address/verify/reset/eraseAll/banks and the firmware
 *    path), firmware path, board cfg path AND content, the openocd binary
 *    and the power-on rail. The MCP server computes the same fingerprint for
 *    the plan it is about to run and refuses unless it matches field by
 *    field. The script hash is taken over the lower-cased script text (the
 *    script spells the firmware path the way its caller did); paths compare
 *    case-insensitively on Windows; content hashes (.template, board cfg)
 *    stay exact.
 *  - power: a marker-verified MANUAL Power-Off Reset (round5 P1) writes
 *    <root>/.vscode/mrvc/power-verified.json with its own sequence
 *    fingerprint (voltage/delay/board cfg/openocd) — the flash receipt does
 *    NOT authorize rail switches.
 *
 * Locality + machine binding (round6 P3.2): every receipt records a machine
 * id (hostname+user hash) and the write path maintains a .gitignore in
 * .vscode/mrvc/ so the receipts never leave the machine through a commit.
 * A receipt copied with the project fails the machine check and reads as
 * unverified on the receiving machine.
 *
 * Receipt shape validation (round6 P3.3): a hand-edited or incompatible
 * receipt (plan fields missing/mistyped) is reported as CORRUPT with a
 * "re-run the manual step" message instead of surfacing as a generic
 * internal error.
 *
 * The firmware CONTENT is deliberately recorded but NOT compared: rebuilding
 * the project produces a new binary at the same path, and "rebuild then
 * re-flash" is the core AI workflow the receipt gate exists to enable — the
 * parameters are what the user verified, not the binary bytes.
 *
 * Pure Node (crypto/os are builtins) — shared by the extension (writes) and
 * the MCP server (reads + compares).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';
import { foldPathOnPlatform } from './cproject';
import { decodeArtifact, encodeArtifact } from './platformEncoding';
import { assertContainedMetaFile, ensureMrvcGitignoreEntries, resolveContainedMetaDir } from './outputHistory';
import type { PowerVoltage } from './flash';
import { normalizeDeviceId } from './wlinkDevices';

function normDeviceId(id: string | null | undefined): string {
  return id ? normalizeDeviceId(id) : '';
}

export interface FlashPlanFingerprint {
  address: string;
  verify: boolean;
  reset: boolean;
  eraseAll: boolean;
  banks: number;
  /** sha256 of the generated flash script body, taken over its LOWER-CASED
   *  text — binds the address, verify/reset, eraseAll/banks expansion and the
   *  firmware path inside it, none of them by letter case: the script spells
   *  the path the way its caller did, and the extension (VS Code lower-cases
   *  the drive letter) and an MCP client routinely spell one path differently.
   *  The path itself is still bound by firmwarePath. */
  scriptSha: string;
  firmwarePath: string;
  /** informational only (see module header): NOT part of the comparison */
  firmwareSha: string | null;
  boardCfgPath: string;
  boardCfgSha: string | null;
  openocdExe: string;
  /** the rail the plan powers back up (power-off-reset downloads); the MCP
   *  never produces this, so a recorded powerOn refuses the flash with a
   *  dedicated hint instead of a bare mismatch */
  powerOn: PowerVoltage | null;
  /** stable WCH-Link deviceId (0.4.1 multi-device mode); omitted/null when
   *  multi-device mode is disabled so legacy receipts remain valid */
  deviceId?: string | null;
  /** explicit routing mode recorded when the receipt was written (0.4.1 R6-P2-1):
   *  `'legacy'` when written with multi-device disabled / standalone toolchain,
   *  `'multi'` when written via multi-device resolution. Informational routing
   *  metadata — NOT part of plan-mismatch diffing. */
  linkMode?: 'legacy' | 'multi';
}

export interface FlashAck {
  /** ISO timestamp of the verified download */
  time: string;
  /** sha256 of the raw .template bytes; null when the project has no .template */
  templateHash: string | null;
  /** the fingerprint of the plan that actually ran — null in legacy receipts */
  plan: FlashPlanFingerprint | null;
  /** machine binding (round6 P3.2) — receipts do not survive project copies */
  machine?: string;
  /** set by readFlashAck when the parsed receipt exists but its shape is
   *  unusable (hand-edited / incompatible version) */
  corrupt?: boolean;
}

export function flashAckPath(root: string): string {
  return path.join(root, '.vscode', 'mrvc', 'flash-verified.json');
}

function templatePath(root: string): string {
  return path.join(root, '.template');
}

/** the .template hash state: `hash: null` means "the project has none"; an
 *  unreadable template (EACCES/EBUSY — a scanner or an editor holding it) is
 *  reported instead of thrown, so the hardware gate can stay structured
 *  (round16 P3 #39). */
type TemplateHashState = { ok: true; hash: string | null } | { ok: false; error: string };

function templateHashState(root: string): TemplateHashState {
  try {
    return { ok: true, hash: createHash('sha256').update(fs.readFileSync(templatePath(root))).digest('hex') };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, hash: null };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** sha256 of the raw .template bytes — null when the project has none */
export function templateHashOf(root: string): string | null {
  const state = templateHashState(root);
  if (!state.ok) throw new Error(`the project .template could not be read: ${state.error}`);
  return state.hash;
}

function sha256File(file: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/** sha256 of the generated flash script, taken over its lower-cased text
 *  (address and Windows paths have their own folding elsewhere in the
 *  fingerprint). The file is written in the system ANSI code page
 *  (prepareFlash), so the text is DECODED first: lower-casing raw bytes
 *  would turn the trail byte of a double-byte character into a different
 *  character. Unreadable → '' (best-effort, as the hash always was — callers
 *  fingerprint a file they have just written). */
function scriptSha(file: string): string {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return '';
  }
  return createHash('sha256').update(decodeArtifact(bytes).toLowerCase(), 'utf8').digest('hex');
}

/** Pure in-memory equivalent of `scriptSha(file)` (0.4.1 R2-P2-2): passes the
 *  text through `encodeArtifact` + `decodeArtifact` so the hash is byte-for-byte
 *  identical to what `prepareFlash` writes on disk in ANSI/GBK code pages,
 *  without touching the filesystem before the gate and lock are acquired. */
function scriptShaText(text: string): string {
  return createHash('sha256').update(decodeArtifact(encodeArtifact(text)).toLowerCase(), 'utf8').digest('hex');
}

/** forward slashes + Windows case folding — the two spellings a receipt and
 *  a later MCP run may legitimately differ in */
function normPath(p: string): string {
  return foldPathOnPlatform(path.resolve(p)).replace(/\\/g, '/');
}

/** stable per-machine id: hostname + user (receipts must not travel with
 *  the project — round6 P3.2). Best-effort: hostname alone on failure. */
export function machineId(): string {
  try {
    return createHash('sha256')
      .update(os.hostname() + '\n' + (os.userInfo().username ?? ''))
      .digest('hex')
      .slice(0, 32);
  } catch {
    return createHash('sha256').update(os.hostname()).digest('hex').slice(0, 32);
  }
}

/** keep the receipts out of version control — a nested .gitignore covers
 *  both files without touching the project's own .gitignore (round6 P3.2).
 *  round7 P3.2: an EXISTING ignore file is read and only the missing
 *  receipt entries are APPENDED — user entries are preserved, no duplicates. */
const RECEIPT_IGNORE_ENTRIES = ['flash-verified.json', 'power-verified.json'];

function ensureLocalIgnore(realMrvcDir: string): void {
  const ok = ensureMrvcGitignoreEntries(realMrvcDir, RECEIPT_IGNORE_ENTRIES);
  if (!ok) {
    throw new Error(
      'hardware receipt was NOT saved: could not confirm the .vscode/mrvc/.gitignore entry (another MRVC task is updating it) — the hardware operation succeeded; re-run once the other task finishes'
    );
  }
}

const RENAME_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function writeAckAtomically(realMrvcDir: string, fileName: string, content: string): void {
  const info = assertContainedMetaFile(realMrvcDir, fileName, true);
  const tmp = path.join(realMrvcDir, `${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf-8', flag: 'wx' });
    assertContainedMetaFile(realMrvcDir, fileName, true);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, info.path);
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
}

/**
 * Fingerprint the plan that ACTUALLY ran (or the one the caller is about to
 * run — the same core data feeds both sides). `scriptPath` must be the
 * written flash script (prepareFlash's plan.scriptPath).
 */
export function fingerprintFlashPlan(o: {
  scriptPath?: string;
  scriptText?: string;
  firmware: string;
  boardCfg: string;
  openocdExe: string;
  address: string;
  verify: boolean;
  reset: boolean;
  eraseAll: boolean;
  banks: number;
  powerOn: PowerVoltage | null;
  deviceId?: string | null;
  linkMode?: 'legacy' | 'multi';
}): FlashPlanFingerprint {
  const normDev = normDeviceId(o.deviceId);
  const sha = o.scriptText !== undefined ? scriptShaText(o.scriptText) : o.scriptPath ? scriptSha(o.scriptPath) : '';
  return {
    address: o.address.toLowerCase(),
    verify: o.verify,
    reset: o.reset,
    eraseAll: o.eraseAll,
    banks: o.banks,
    scriptSha: sha,
    firmwarePath: normPath(o.firmware),
    firmwareSha: sha256File(o.firmware),
    boardCfgPath: normPath(o.boardCfg),
    boardCfgSha: sha256File(o.boardCfg),
    openocdExe: normPath(o.openocdExe),
    powerOn: o.powerOn ?? null,
    ...(normDev ? { deviceId: normDev } : {}),
    ...(o.linkMode === 'legacy' || o.linkMode === 'multi' ? { linkMode: o.linkMode } : {}),
  };
}

/** the bound fields on which the two plans differ, by their receipt key
 *  (empty = same plan). Refusal messages name them: the descriptions print
 *  folded paths, so a script-only mismatch used to show two identical-looking
 *  lines. The firmware content sha is informational — see the module header. */
export function diffPlanFingerprint(a: FlashPlanFingerprint, b: FlashPlanFingerprint): string[] {
  const diff: string[] = [];
  if (a.address !== b.address) diff.push('address');
  if (a.verify !== b.verify) diff.push('verify');
  if (a.reset !== b.reset) diff.push('reset');
  if (a.eraseAll !== b.eraseAll) diff.push('eraseAll');
  if (a.banks !== b.banks) diff.push('banks');
  if (a.scriptSha !== b.scriptSha) diff.push('script');
  if (normPath(a.firmwarePath) !== normPath(b.firmwarePath)) diff.push('firmwarePath');
  if (normPath(a.boardCfgPath) !== normPath(b.boardCfgPath)) diff.push('boardCfgPath');
  if (a.boardCfgSha !== b.boardCfgSha) diff.push('boardCfgSha');
  if (normPath(a.openocdExe) !== normPath(b.openocdExe)) diff.push('openocdExe');
  if (a.powerOn !== b.powerOn) diff.push('powerOn');
  if (normDeviceId(a.deviceId) !== normDeviceId(b.deviceId)) diff.push('deviceId');
  return diff;
}

/** field-by-field comparison of the bound fields — the boolean form of
 *  diffPlanFingerprint */
export function samePlanFingerprint(a: FlashPlanFingerprint, b: FlashPlanFingerprint): boolean {
  return diffPlanFingerprint(a, b).length === 0;
}

/** one readable line describing a recorded plan — refusal messages embed it
 *  so the AI can align its arguments to the verified plan exactly (the script
 *  digest is shortened: it is for telling two plans apart, not for reuse) */
export function describePlanFingerprint(f: FlashPlanFingerprint): string {
  return (
    `address=${f.address} verify=${f.verify} reset=${f.reset} eraseAll=${f.eraseAll} banks=${f.banks} ` +
    `firmware="${f.firmwarePath}" boardCfg="${f.boardCfgPath}" openocd="${f.openocdExe}" script=${f.scriptSha.slice(0, 12)}` +
    (f.powerOn ? ` powerOn=${f.powerOn}` : '') +
    (f.deviceId ? ` device=${f.deviceId}` : '')
  );
}

/** record a verified download (the extension calls this after OpenOCD
 *  exited 0, with the fingerprint of the plan that ran; never throws — a
 *  receipt is an enhancement, not a requirement the download should fail
 *  over) */
export function writeFlashAck(root: string, plan?: FlashPlanFingerprint): FlashAck | null {
  try {
    const realMrvcDir = resolveContainedMetaDir(root, ['.vscode', 'mrvc'], true)!;
    ensureLocalIgnore(realMrvcDir);
    const ack: FlashAck = {
      time: new Date().toISOString(),
      templateHash: templateHashOf(root),
      plan: plan ?? null,
      machine: machineId(),
    };
    writeAckAtomically(realMrvcDir, 'flash-verified.json', JSON.stringify(ack, null, 1));
    return ack;
  } catch {
    return null;
  }
}

/** runtime shape check for a parsed flash plan (round6 P3.3) */
function validFlashPlan(p: unknown): p is FlashPlanFingerprint {
  if (!p || typeof p !== 'object') return false;
  const f = p as FlashPlanFingerprint;
  return (
    typeof f.address === 'string' &&
    typeof f.verify === 'boolean' &&
    typeof f.reset === 'boolean' &&
    typeof f.eraseAll === 'boolean' &&
    typeof f.banks === 'number' &&
    typeof f.scriptSha === 'string' &&
    typeof f.firmwarePath === 'string' &&
    typeof f.boardCfgPath === 'string' &&
    typeof f.openocdExe === 'string' &&
    (f.powerOn === null || f.powerOn === '3v3' || f.powerOn === '5v') &&
    (f.deviceId === undefined || f.deviceId === null || (typeof f.deviceId === 'string' && !/^idx:/i.test(f.deviceId.trim()))) &&
    (f.linkMode === undefined || f.linkMode === 'legacy' || f.linkMode === 'multi')
  );
}

/** Distinguish genuinely absent receipts (ENOENT) from existing or
 *  unreadable/stat-failed receipts (EACCES/EPERM/symlink; ENOTDIR on POSIX —
 *  note Windows lstatSync returns ENOENT when traversing through a regular
 *  file) so hardware gates report corrupt instead of "never verified" (P3-2). */
function probeReceiptPresence(root: string, fileName: string): 'absent' | 'present' | 'unreadable' {
  const rawCandidate = path.join(path.resolve(root), '.vscode', 'mrvc', fileName);
  try {
    fs.lstatSync(rawCandidate);
    return 'present';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

export function readFlashAck(root: string): FlashAck | null {
  let presence = probeReceiptPresence(root, 'flash-verified.json');
  const corruptReceipt = (): FlashAck => ({ time: '', templateHash: null, plan: null, corrupt: true });
  if (presence === 'unreadable') return corruptReceipt();
  try {
    const realMrvcDir = resolveContainedMetaDir(root, ['.vscode', 'mrvc'], false);
    if (!realMrvcDir) return presence === 'present' ? corruptReceipt() : null;
    const info = assertContainedMetaFile(realMrvcDir, 'flash-verified.json', true);
    if (!info.exists) return presence === 'present' ? corruptReceipt() : null;
    presence = 'present';
    const parsed = JSON.parse(fs.readFileSync(info.path, 'utf-8')) as FlashAck;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.time !== 'string') {
      return corruptReceipt();
    }
    // shape check: a present-but-malformed plan is CORRUPT (distinct from
    // legacy) so the caller reports "re-run the manual step", never a
    // generic internal error
    const corrupt = parsed.plan !== null && parsed.plan !== undefined && !validFlashPlan(parsed.plan);
    return {
      time: parsed.time,
      templateHash: parsed.templateHash ?? null,
      plan: corrupt || parsed.plan === undefined ? null : parsed.plan,
      machine: typeof parsed.machine === 'string' ? parsed.machine : undefined,
      corrupt: corrupt || undefined,
    };
  } catch {
    // distinguish an existing/unreadable/malformed receipt (corrupt → stale)
    // from a genuinely absent receipt (ENOENT → missing)
    return presence !== 'absent' ? corruptReceipt() : null;
  }
}

/**
 * The parameter-freshness + locality half of the flash gate: the .template
 * hash must still match AND the receipt must have been created on THIS
 * machine (a project copied elsewhere reads as unverified). The
 * plan-fingerprint half lives in the MCP flash handler.
 */
export function checkFlashAck(root: string): { ok: true; ack: FlashAck } | { ok: false; reason: 'missing' | 'stale'; message: string } {
  const ack = readFlashAck(root);
  if (!ack) {
    return {
      ok: false,
      reason: 'missing',
      message:
        `flash parameters not verified for this project yet (no ${flashAckPath(root)}). ` +
        'Ask the user to run Download in the MRVC extension once with the current settings ' +
        '(project right-click → Download) — MRVC records the receipt after a successful download, ' +
        'and this tool refuses to touch hardware before that.',
    };
  }
  if (ack.corrupt) {
    return {
      ok: false,
      reason: 'stale',
      message:
        'the flash receipt is corrupt or from an incompatible version — ask the user to run Download in the MRVC extension once; MRVC rewrites the receipt in the new format.',
    };
  }
  if (ack.machine !== machineId()) {
    return {
      ok: false,
      reason: 'stale',
      message:
        'the flash receipt was created on another machine (the project was copied or moved?) — run Download once in the MRVC extension on THIS machine to verify the hardware setup here.',
    };
  }
  const current = templateHashState(root);
  if (!current.ok) {
    // a transient read failure (AV/scanner/editor holding .template) must
    // surface as the SAME structured stale gate, never as a raw fs error
    // escaping the MCP tool (round16 P3 #39)
    return {
      ok: false,
      reason: 'stale',
      message:
        `the .template flash parameters could not be read (${current.error}) — ask the user to make the file readable and run Download in the MRVC extension again before using this tool.`,
    };
  }
  if (ack.templateHash !== current.hash) {
    return {
      ok: false,
      reason: 'stale',
      message:
        'the .template flash parameters changed after the last verified download — ask the user to run Download in the MRVC extension again with the current parameters before using this tool.',
    };
  }
  return { ok: true, ack };
}

// ----------------------------------------------------------------- power --

export interface PowerPlanFingerprint {
  voltage: PowerVoltage;
  delayMs: number;
  boardCfgPath: string;
  boardCfgSha: string | null;
  openocdExe: string;
  deviceId?: string | null;
  linkMode?: 'legacy' | 'multi';
}

export interface PowerAck {
  time: string;
  plan: PowerPlanFingerprint;
  machine?: string;
  /** set by readPowerAck when the parsed receipt exists but its shape is
   *  unusable (hand-edited / incompatible version) */
  corrupt?: boolean;
}

export function powerAckPath(root: string): string {
  return path.join(root, '.vscode', 'mrvc', 'power-verified.json');
}

/** fingerprint the power sequence that ACTUALLY ran (or the one about to —
 *  the same fields feed both sides) */
export function fingerprintPowerPlan(o: {
  voltage: PowerVoltage;
  delayMs: number;
  boardCfg: string;
  openocdExe: string;
  deviceId?: string | null;
  linkMode?: 'legacy' | 'multi';
}): PowerPlanFingerprint {
  const normDev = normDeviceId(o.deviceId);
  return {
    voltage: o.voltage,
    delayMs: o.delayMs,
    boardCfgPath: normPath(o.boardCfg),
    boardCfgSha: sha256File(o.boardCfg),
    openocdExe: normPath(o.openocdExe),
    ...(normDev ? { deviceId: normDev } : {}),
    ...(o.linkMode === 'legacy' || o.linkMode === 'multi' ? { linkMode: o.linkMode } : {}),
  };
}

export function samePowerFingerprint(a: PowerPlanFingerprint, b: PowerPlanFingerprint): boolean {
  return (
    a.voltage === b.voltage &&
    a.delayMs === b.delayMs &&
    normPath(a.boardCfgPath) === normPath(b.boardCfgPath) &&
    a.boardCfgSha === b.boardCfgSha &&
    normPath(a.openocdExe) === normPath(b.openocdExe) &&
    normDeviceId(a.deviceId) === normDeviceId(b.deviceId)
  );
}

/** one readable line describing a verified power sequence */
export function describePowerFingerprint(f: PowerPlanFingerprint): string {
  return (
    `voltage=${f.voltage} delayMs=${f.delayMs} boardCfg="${f.boardCfgPath}" openocd="${f.openocdExe}"` +
    (f.deviceId ? ` device=${f.deviceId}` : '')
  );
}

/** record a marker-verified manual Power-Off Reset (the extension's reset
 *  command calls this after both passes passed the verdict) */
export function writePowerAck(root: string, plan: PowerPlanFingerprint): PowerAck | null {
  try {
    const realMrvcDir = resolveContainedMetaDir(root, ['.vscode', 'mrvc'], true)!;
    ensureLocalIgnore(realMrvcDir);
    const ack: PowerAck = { time: new Date().toISOString(), plan, machine: machineId() };
    writeAckAtomically(realMrvcDir, 'power-verified.json', JSON.stringify(ack, null, 1));
    return ack;
  } catch {
    return null;
  }
}

/** runtime shape check for a parsed power plan (round6 P3.3) */
function validPowerPlan(p: unknown): p is PowerPlanFingerprint {
  if (!p || typeof p !== 'object') return false;
  const f = p as PowerPlanFingerprint;
  return (
    (f.voltage === '3v3' || f.voltage === '5v') &&
    typeof f.delayMs === 'number' &&
    typeof f.boardCfgPath === 'string' &&
    typeof f.openocdExe === 'string' &&
    (f.deviceId === undefined || f.deviceId === null || (typeof f.deviceId === 'string' && !/^idx:/i.test(f.deviceId.trim()))) &&
    (f.linkMode === undefined || f.linkMode === 'legacy' || f.linkMode === 'multi')
  );
}

export function readPowerAck(root: string): PowerAck | null {
  let presence = probeReceiptPresence(root, 'power-verified.json');
  const corruptReceipt = (): PowerAck => ({
    time: '',
    plan: { voltage: '3v3', delayMs: 0, boardCfgPath: '', boardCfgSha: null, openocdExe: '' },
    corrupt: true,
  });
  if (presence === 'unreadable') return corruptReceipt();
  try {
    const realMrvcDir = resolveContainedMetaDir(root, ['.vscode', 'mrvc'], false);
    if (!realMrvcDir) return presence === 'present' ? corruptReceipt() : null;
    const info = assertContainedMetaFile(realMrvcDir, 'power-verified.json', true);
    if (!info.exists) return presence === 'present' ? corruptReceipt() : null;
    presence = 'present';
    const parsed = JSON.parse(fs.readFileSync(info.path, 'utf-8')) as PowerAck;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.time !== 'string' || !parsed.plan) {
      return corruptReceipt();
    }
    const corrupt = !validPowerPlan(parsed.plan);
    return {
      time: parsed.time,
      plan: corrupt ? ({ voltage: '3v3', delayMs: 0, boardCfgPath: '', boardCfgSha: null, openocdExe: '' } as PowerPlanFingerprint) : parsed.plan,
      machine: typeof parsed.machine === 'string' ? parsed.machine : undefined,
      corrupt: corrupt || undefined,
    };
  } catch {
    return presence !== 'absent' ? corruptReceipt() : null;
  }
}

/**
 * The power gate's receipt half: a marker-verified manual Power-Off Reset
 * must exist, be well-formed and belong to THIS machine. The plan-fingerprint
 * comparison against the requested sequence lives in the MCP handler.
 */
export function checkPowerAck(root: string): { ok: true; ack: PowerAck } | { ok: false; message: string } {
  const ack = readPowerAck(root);
  if (!ack || ack.corrupt) {
    return {
      ok: false,
      message: ack?.corrupt
        ? 'the power receipt is corrupt or from an incompatible version — ask the user to run Power-Off Reset in the MRVC extension once; MRVC rewrites the receipt in the new format.'
        : `power sequence not verified for this project yet (no ${powerAckPath(root)}). Ask the user to run Power-Off Reset in the MRVC extension once (Info view row / command palette) with the desired rail — MRVC records the receipt after a marker-verified sequence, and this tool refuses before that.`,
    };
  }
  if (ack.machine !== machineId()) {
    return {
      ok: false,
      message:
        'the power receipt was created on another machine (the project was copied or moved?) — run Power-Off Reset once in the MRVC extension on THIS machine to verify the hardware setup here.',
    };
  }
  return { ok: true, ack };
}
