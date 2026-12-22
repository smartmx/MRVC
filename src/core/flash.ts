/**
 * Flash script builder (pure Node). Produces the OpenOCD cfg used for
 * downloading and the argv for the openocd invocation.
 */
import * as fs from 'fs';
import * as path from 'path';
import { encodeArtifact } from './platformEncoding';
import { isOutsideRelPath } from './macros';

export const ADDRESS_RE = /^0x[0-9a-fA-F]{1,8}$/;
/** safe OpenOCD `adapter serial <serial>` token (no whitespace or Tcl metacharacters) */
export const ADAPTER_SERIAL_RE = /^[A-Za-z0-9_.:-]+$/;

/**
 * Display/apply form of a resolved download target for the Download Settings
 * page: an ABSOLUTE path inside the project becomes relative to the project
 * root (MRS's Target Path convention), one outside the root stays absolute,
 * and an UNRESOLVED raw value — the recorded Target Path when neither it nor
 * the project artifact exists (project not built) — is shown exactly as
 * recorded. path.relative() must never see that raw string: it would resolve
 * it against the process cwd and produce a garbage path (review round2 §2).
 */
export function displayTargetPath(projectRoot: string, resolved: string): string {
  if (!resolved) return '';
  if (!path.isAbsolute(resolved)) return resolved;
  const rel = path.relative(projectRoot, resolved);
  return isOutsideRelPath(rel) ? resolved : rel;
}

/**
 * Infer the flash download address from the project's source-file names —
 * EVT trees ship WITHOUT .template, and the SDK's per-series flash.json
 * rule is: only the CH5xx wireless families (CH56x/57x/58x/59x, minus
 * CH564) download at 0x00000000, every other series (ch32*, CH564,
 * CH641/643) at 0x08000000. Sources carry the family as a filename prefix
 * (ch32v30x_gpio.c, startup_ch32h417_v3f.S, CH58x_uart0.c, startup_CH585.S).
 * Returns undefined when no chip prefix is found — the caller falls back.
 */
export function inferFlashAddress(sourcePaths: string[]): string | undefined {
  for (const p of sourcePaths) {
    const base = p.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
    const m = base.match(/^startup_(ch[0-9a-z]+?)[_.]/) ?? base.match(/^(ch[0-9]+[a-z0-9]*?)_/);
    if (!m) continue;
    const chip = m[1];
    if (chip.startsWith('ch564')) return '0x08000000'; // CH564 differs from CH56x
    if (/^ch5[6-9]/.test(chip)) return '0x00000000'; // CH5xx wireless families
    if (/^ch(3|6)/.test(chip)) return '0x08000000'; // ch32*/CH64x families
  }
  return undefined;
}

/**
 * Lowest address an Intel HEX data record loads at (extended-linear-address
 * segments folded in); undefined when the content holds no data records.
 * WCH EVT hex images link at 0x00000000; a user linker script with a
 * non-zero ORIGIN produces a hex whose own addresses already sit at the
 * physical base — those must not be shifted by the download address again.
 */
export function hexBaseAddress(content: string): number | undefined {
  let upper = 0;
  let base: number | undefined;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(':')) continue;
    if (line.length < 11) continue;
    const type = parseInt(line.slice(7, 9), 16);
    if (type === 0x01) break; // EOF
    if (type === 0x04) {
      upper = parseInt(line.slice(9, 13), 16) << 16;
    } else if (type === 0x00) {
      const addr = upper + parseInt(line.slice(3, 7), 16);
      if (base === undefined || addr < base) base = addr;
    }
  }
  return base;
}

/**
 * (review round6 P2) ONE strict scan that validates the Intel HEX structure
 * AND returns the lowest writable byte address. Replaces the loose
 * hexBaseAddress for the flash gate: it enforces record shape, declared
 * length, checksum, control-record rules, EOF termination (records AFTER
 * EOF refuse — an EOF-first file checksums fine but the data after it was
 * previously still counted as writable bytes), at least one data record,
 * and correct record ORDER for extended-address records. Returns the base
 * of the first (lowest) data record so prepareFlash never re-parses.
 */
function checkedHexBase(text: string): number {
  let eof = false;
  let upper = 0;
  let base: number | undefined;
  // type → fixed payload length in bytes (1=EOF, 2=seg addr, 3=start addr,
  // 4=ext linear addr, 5=start linear addr)
  const fixedLength: Record<number, number> = { 1: 0, 2: 2, 3: 4, 4: 2, 5: 4 };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (eof) throw new Error('Intel HEX: record after EOF — rebuild the project first');
    if (!/^:(?:[0-9a-fA-F]{2}){5,}$/.test(line)) throw new Error('Intel HEX: malformed record — rebuild the project first');
    const b = Buffer.from(line.slice(1), 'hex');
    const n = b[0];
    const addr = b.readUInt16BE(1);
    const type = b[3];
    if (b.length !== n + 5) throw new Error('Intel HEX: record length field does not match its content — rebuild the project first');
    if ((b.reduce((sum, v) => sum + v, 0) & 255) !== 0) throw new Error('Intel HEX: bad record checksum — rebuild the project first');
    if (type === 0) {
      // data record — counts toward writable bytes only when non-empty
      if (n > 0 && base === undefined) base = upper + addr;
      else if (n > 0) base = Math.min(base ?? Infinity, upper + addr);
      continue;
    }
    if (fixedLength[type] !== n || addr !== 0) throw new Error('Intel HEX: malformed control record — rebuild the project first');
    if (type === 1) eof = true;
    if (type === 2) upper = b.readUInt16BE(4) * 16;
    if (type === 4) upper = b.readUInt16BE(4) * 65536;
  }
  if (!eof || base === undefined) throw new Error('Intel HEX: missing EOF record or no data records — rebuild the project first');
  return base;
}

export interface FlashOptions {
  /** project build dir (obj/) — the generated script lands here */
  buildDir: string;
  address: string;
  verify: boolean;
  reset: boolean;
  boardCfg: string;
  firmware: string;
  /** .template "Erase All=true" — scrub every flash bank before writing
   * (write_image erase only clears the sectors the image occupies) */
  eraseAll?: boolean;
  /** how many flash banks to scrub in eraseAll mode — dual-core board cfgs
   * expose two (core1's bank sits at 0x00005000); default 1 */
  banks?: number;
  /** .template "SDIPrintf=true" — the WCH-Link's SDI printf decoder enable.
   *  NOT emitted into the flash script: MRS flips the switch through the
   *  native DLL (MRSFunc_FlashOperationExB with flags RESET|SDIPrintf), and
   *  OpenOCD's own `sdi_printf` re-enumerates the link and kills the very
   *  session it rides in (hardware evidence 2026-11-12: "SDI_PRINTF ENABLE"
   *  then exit 1 before init). vscode/flash runs the native reset+enable
   *  pass AFTER the OpenOCD download, with the monitor already reading. */
  sdiPrintf?: boolean;
  /** power-off-reset download (mrvc.flash.resetMode=powerOff): switch the
   * link's target rail back ON at config time — the FIRST script step, so
   * the chip is up when init runs (the preceding off pass + delay did the
   * de-energising). Both rails share one power state (fork-verified); only
   * the actually-fed rail is commanded, mirroring wch-vscode's flow. */
  powerOn?: PowerVoltage;
  /** POSIX OpenOCD multi-WCH-Link selection (`-c "adapter serial <serial>"`,
   *  0.4.1). Passed on argv rather than inside mrvc_flash.cfg so the script
   *  body and its receipt scriptSha stay independent of transport flags. */
  adapterSerial?: string;
  /** Optional per-invocation filename tag (`mrvc_flash.<tag>.cfg`, 0.4.1 R3-P3-1):
   *  keeps concurrent cross-process flashes of the same project to distinct
   *  probes from truncating or overwriting each other's script while keeping
   *  the script text (and therefore receipt `scriptSha`) byte-for-byte identical. */
  scriptTag?: string;
}

const SCRIPT_TAG_RE = /^[A-Za-z0-9_-]{1,48}$/;

/** Generate a per-invocation script tag safe for `<buildDir>/mrvc_flash.<tag>.cfg`. */
export function freshFlashScriptTag(): string {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Best-effort cleanup of a tagged per-invocation OpenOCD script after OpenOCD exits. */
export function cleanupFlashScript(scriptPath: string): void {
  try {
    fs.rmSync(scriptPath, { force: true });
  } catch {
    // ignore cleanup failure (e.g. transient AV lock)
  }
}

/** the WCH-Link's two selectable target-rail voltages (pow3v3 / pow5v) */
export type PowerVoltage = '3v3' | '5v';

/** argv tail pointing OpenOCD's log at a file — the transient-failure
 *  classifier (re-enumerating WCH-Link) reads it. ONLY for the internal
 *  passes (SDI-printf enable / power off-on): the MAIN download must NOT
 *  take -l — --log_output redirects the whole progress echo into the file,
 *  silencing the task terminal (the 0.2.9 "looks like a no-op" complaint
 *  returns). The fork also eats backslashes in the argument (Jim Tcl), so
 *  callers pass FORWARD-slash paths — the flat "MyProjectsMRS2...log" file
 *  the user found in the project root is the backslash-eaten form. */
export function openocdLogArgs(logPath: string): string[] {
  return ['-l', logPath.replace(/\\/g, '/')];
}

/**
 * Does this OpenOCD output look like a TRANSIENT link-open failure (WCH-Link
 * still re-enumerating after the previous session / replug) rather than a
 * deterministic one? Mirrors the classification wch-vscode ships for its
 * power-cycle passes, TIGHTENED to WCH/USB/link context: the bare "cannot
 * open" verbs also matched firmware/file open errors, which are deterministic
 * (the cost was a wasted retry on the internal passes). These strings mean
 * "the USB device was not openable YET" and a short backoff + retry succeeds.
 */
const TRANSIENT_OPEN_RE =
  /wlink open error|unknown wch-link|(?:unable to open|couldn't open|cannot open|can't open|failed to open)[^;\r\n]*(?:usb|wch[- ]?link|link\b)/i;

export function transientOpenOcdFailure(logText: string): boolean {
  return TRANSIENT_OPEN_RE.test(logText);
}

export interface FlashPlan {
  scriptPath: string;
  args: string[];
}

export interface BuiltFlashPlan extends FlashPlan {
  /** Generated OpenOCD Tcl script content (LF-terminated, unencoded UTF-8 text). */
  scriptText: string;
}

/**
 * Pure (side-effect-free) flash plan builder: validates all inputs and the
 * firmware file (readable, non-empty, valid Intel HEX) and builds the OpenOCD
 * script text + argv WITHOUT touching disk (0.4.1 R2-P2-2). Callers that need
 * to verify a receipt fingerprint BEFORE acquiring a hardware lock call this,
 * and only call `prepareFlash` once the gate passes and locks are held.
 */
export function buildFlashPlan(opts: FlashOptions): BuiltFlashPlan {
  if (!ADDRESS_RE.test(opts.address)) {
    throw new Error(`Invalid flash address "${opts.address}" (expected form 0x00000000)`);
  }
  if (opts.adapterSerial !== undefined && !ADAPTER_SERIAL_RE.test(opts.adapterSerial)) {
    throw new Error(`Invalid adapter serial "${opts.adapterSerial}"`);
  }
  if (opts.scriptTag !== undefined && !SCRIPT_TAG_RE.test(opts.scriptTag)) {
    throw new Error(`Invalid flash script tag "${opts.scriptTag}"`);
  }
  // (review round7) pure input validation comes BEFORE the firmware gate — a
  // line break in the path must produce the H2 refusal, not an incidental
  // "image not found" from statSync
  if (/[\r\n]/.test(opts.firmware)) {
    throw new Error('invalid firmware path (line break): ' + opts.firmware);
  }
  // (review round3 P1) BOTH download entries share this gate — the VS Code
  // manual flow used to check existence only, so an EMPTY (or unreadable)
  // BIN reached the plan and OpenOCD would erase the chip before failing to
  // open the image at write time. The gate OPENS the file and, for Intel
  // HEX, verifies every record's checksum and requires at least one record
  // (an all-garbage "hex" refuses). Throwing here means NO executable
  // erase/program plan is produced at all.
  let fwStat: fs.Stats;
  try {
    fwStat = fs.statSync(opts.firmware);
  } catch {
    throw new Error(`firmware image not found: ${opts.firmware} — build the project first`);
  }
  if (!fwStat.isFile() || fwStat.size === 0) {
    throw new Error(`firmware image is empty or not a regular file: ${opts.firmware} — build the project first`);
  }
  try {
    const fd = fs.openSync(opts.firmware, 'r');
    fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    fs.closeSync(fd);
  } catch (e) {
    throw new Error(`firmware image is not readable: ${opts.firmware} (${e instanceof Error ? e.message : String(e)})`);
  }
  let hexBase: number | undefined;
  if (/\.hex$/i.test(opts.firmware)) {
    // (review round6 P2) ONE strict scan validates the whole structure —
    // record shape, declared length, checksum, control-record rules, EOF
    // termination (nothing may follow EOF), at least one writable data
    // record — and returns the lowest data address in the same pass, so the
    // old separate hexBaseAddress re-read (which ignored record order and
    // counted bytes after an early EOF) is gone.
    const hexText = fs.readFileSync(opts.firmware, 'utf-8');
    hexBase = checkedHexBase(hexText);
  }
  let bank = opts.address;
  let offset = opts.address;
  if (hexBase !== undefined) {
    const addr = parseInt(opts.address, 16);
    if (hexBase > 0) {
      if (addr >= hexBase) {
        offset = '0x' + (addr - hexBase).toString(16);
      } else {
        bank = '0x' + hexBase.toString(16);
        offset = '0x0';
      }
    }
  }
  // Firmware path: forward slashes (Jim Tcl eats backslashes inside double
  // quotes — "E:\x\y" becomes E:xy) + quotes to keep spaces one argument.
  // Jim Tcl ALSO evaluates [cmd] / $var / \" inside double quotes, so a
  // bracketed path (D:\Work\CH32[v2]\obj\app.hex) would abort the download
  // — and a crafted one could inject Tcl commands (code-review H2). Escape
  // the meta-characters (line breaks were refused up front). Normal paths
  // are byte-for-byte unchanged, so receipt plan fingerprints stay valid;
  // only paths carrying these characters produce a different script, and
  // with those the pre-fix script errored anyway.
  const fwPosix = opts.firmware
    .replace(/\\/g, '/')
    .replace(/(["$\\[\]])/g, '\\$1');
  const steps: string[] = [];
  // power-off-reset download: the rail goes back up at config time, BEFORE
  // anything else in the session (the off pass + delay de-energised it)
  if (opts.powerOn) steps.push(`pow${opts.powerOn} on`);
  if (opts.eraseAll) {
    // explicit expansion of OpenOCD's program proc (extracted verbatim from
    // openocd.exe — its unconditional `init` means we cannot prepend an
    // erase to a `program` call) with the full-chip erase inserted between
    // reset init and the write. wlink_set_address stays first: the WCH
    // driver captures the bank base at probe time, i.e. during init.
    // The progress echoes mirror the proc's own output (it echoes these in
    // Tcl; the bare write_image/verify_image commands log nothing at the
    // default level — without them the download looks like a no-op in the
    // task log). Errors still abort the script with a visible Error line
    // and a non-zero exit, so the caller reports the failure as before.
    steps.push(`wlink_set_address ${bank}`);
    steps.push('init');
    steps.push('reset init');
    const nBanks = Math.max(1, opts.banks ?? 1);
    for (let b = 0; b < nBanks; b++) steps.push(`flash erase_sector ${b} 0 last`);
    steps.push('echo "** Programming Started **"');
    steps.push(`flash write_image erase "${fwPosix}" ${offset}`);
    steps.push('echo "** Programming Finished **"');
    if (opts.verify) {
      steps.push('echo "** Verify Started **"');
      steps.push(`verify_image "${fwPosix}" ${offset}`);
      steps.push('echo "** Verified OK **"');
    }
    if (opts.reset) {
      steps.push('poll off');
      steps.push('echo "** Resetting Target **"');
      steps.push('reset run');
    }
    steps.push('shutdown');
  } else {
    steps.push(`wlink_set_address ${bank}`);
    const prog = ['program', `"${fwPosix}"`, offset];
    if (opts.verify) prog.push('verify');
    if (opts.reset) prog.push('reset');
    prog.push('exit');
    steps.push(prog.join(' '));
  }

  const scriptFile = opts.scriptTag ? `mrvc_flash.${opts.scriptTag}.cfg` : 'mrvc_flash.cfg';
  const scriptPath = path.join(opts.buildDir, scriptFile);
  const scriptText = steps.join('\n') + '\n';
  // NO -l here (see openocdLogArgs): the main download keeps its terminal
  // progress; the internal passes (enable / power) carry their own logs.
  const args = ['-f', opts.boardCfg];
  if (opts.adapterSerial) args.push('-c', `adapter serial ${opts.adapterSerial}`);
  args.push('-f', scriptPath);
  return { scriptPath, args, scriptText };
}

/**
 * Build AND write the OpenOCD flash script to `<buildDir>/mrvc_flash.cfg`
 * (or `<buildDir>/mrvc_flash.<scriptTag>.cfg` when `scriptTag` is set);
 * returns the scriptPath, argv, and exact scriptText that was written.
 */
export function prepareFlash(opts: FlashOptions): BuiltFlashPlan {
  const built = buildFlashPlan(opts);
  // 0.1.6 及更早版本写的是 mrs2_flash.cfg —— 顺手清掉旧名残留。尽力而为：
  // 文件被杀软/索引器瞬时锁住时删除会抛 EPERM/EBUSY，清理失败不该中止下载
  try {
    fs.rmSync(path.join(opts.buildDir, 'mrs2_flash.cfg'), { force: true });
  } catch {
    // keep going — the stale file is harmless
  }
  fs.mkdirSync(path.dirname(built.scriptPath), { recursive: true });
  // same ANSI-codepage reasoning as the makefiles (makefile.ts): OpenOCD's
  // Jim Tcl reads these bytes on the system code page — a UTF-8 firmware
  // path with Chinese characters would not open. ASCII content is
  // byte-identical in GBK.
  fs.writeFileSync(built.scriptPath, encodeArtifact(built.scriptText));
  return built;
}
