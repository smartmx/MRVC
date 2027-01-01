/**
 * Hardware debug configuration generator for `.vscode/launch.json` (pure Node,
 * zero vscode imports — 0.4.2).
 *
 * Supports two styles:
 *  - `cortex-debug` (marus25.cortex-debug: full peripheral/register/SVD view)
 *  - `cppdbg`       (ms-vscode.cpptools: works out-of-the-box with MRVC's
 *                    existing dependency, launching OpenOCD as debugServer)
 *
 * Automatically wires:
 *  - Active configuration's primary artifact path (honoring custom `artifactExtension`)
 *  - Resolved RISC-V / ARM GDB executable (`tc.debugger`)
 *  - OpenOCD executable & board cfg (`wch-riscv.cfg` / `wch-dual-core.cfg` / `wch-arm.cfg`)
 *  - Dual-core master/slave GDB port routing (CH32H417 V3F=3333, V5F=3334 +
 *    `set breakpoint always-inserted on` for slave core)
 *  - O(1) chipdb-backed SVD file lookup under the MRS SDK (covering shared
 *    `CH32V00Xxx.svd` and EVT templates with empty `Series=`) without cross-arch
 *    fallback for ARM series that ship no SVD
 *  - POSIX multi-WCH-Link `adapter serial <SERIAL>` when a unique `sn:` project
 *    binding is saved in `.vscode/mrvc/wchlink-target.json`
 *  - Lossless JSONC surgical merge into `.vscode/launch.json` preserving
 *    existing user comments, mode bits, W_OK check, EPERM/EBUSY retries, and
 *    refusing symlinks (including dangling ones)
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { Cproject, foldPathOnPlatform } from './cproject';
import { MrsInstall, resolveWchComponentDir, ToolchainInfo } from './toolchain';
import { ADAPTER_SERIAL_RE } from './flash';
import { readWchLinkBinding } from './wlinkDevices';
import { chipDbRoot, scanChipDb, seriesForTemplate } from './chipdb';
import { isOutsideRelPath } from './macros';
import { primaryArtifactPath } from './memoryUsage';
import {
  arrayElements,
  hadTrailingCommaFn,
  indentOf,
  matchBracket,
  objectProps,
  reindent,
  skipWs,
  stripJsonc,
} from './jsonc';

export type DebugConfigKind = 'cortex-debug' | 'cppdbg';

export interface DebugKernelInfo {
  kernelName: string;
  isMaster?: boolean;
  mate?: string;
  masterGdbPort?: number;
  slaveGdbPort?: number;
}

export interface DebugConfigInputs {
  projectRoot: string;
  workspaceRoot: string;
  projectName: string;
  cp: Cproject;
  install: MrsInstall;
  toolchain: ToolchainInfo;
  openocdExe: string;
  boardCfg: string;
  kind: DebugConfigKind;
  /** Optional chip series / Mcu Type / MCU name from `.template` (used for SVD lookup). */
  series?: string;
  mcu?: string;
  mcuType?: string;
  /** Optional dual-core metadata (`.kernel` / `.wvproj` basic.kernel). */
  kernel?: DebugKernelInfo;
  /** Dual-core only: generate an attach-only `cppdbg` entry (no `debugServerPath`) for simultaneous debugging against an already-running OpenOCD started by the mate core. Default `false` (standalone launch owning OpenOCD so either core can be F5-debugged directly). */
  dualCoreAttach?: boolean;
  /** Optional mate core project root (used as POSIX WCH-Link binding fallback when only one core has `.vscode/mrvc/wchlink-target.json`).
   *  Pass `null` to explicitly disable mate binding fallback when a caller already
   *  validated and rejected an untrusted `.kernel` `mate` path (R20-nit-2). */
  mateProjectRoot?: string | null;
  /** Platform override for unit testing. */
  platform?: NodeJS.Platform;
}

export interface GeneratedDebugEntry {
  name: string;
  config: Record<string, unknown>;
}

/** Resolve the full executable path (appending `.exe` on Windows when needed). */
function resolveExePath(p: string, platform: NodeJS.Platform): string {
  if (!p) return '';
  if (platform === 'win32' && !p.toLowerCase().endsWith('.exe')) {
    if (fs.existsSync(p + '.exe')) return p + '.exe';
    if (!fs.existsSync(p)) return p + '.exe';
  }
  return p;
}

/** Known ARM-only WCH MCU prefixes that must never cross-match RISC-V SVDs. */
function isKnownArmOnlyNeedles(needles: string[]): boolean {
  return needles.some((n) => /^CH32F\d/i.test(n) || /^CH563/i.test(n) || /^CH579/i.test(n));
}

/** Best-effort search for a matching `.svd` file under MRS SDK / Others dirs.
 *  Queries `chipdb.seriesForTemplate` first so every SDK series — including
 *  `CH32V002/004/005/006/007/CH32M007` sharing `CH32V00Xxx.svd` and EVT
 *  templates whose `Series=` field is blank — resolves in O(1), while ARM
 *  series that ship no SVD (CH563/CH579) never cross-match RISC-V SVDs. */
export function findSvdFile(
  install: MrsInstall,
  series?: string,
  mcu?: string,
  mcuType?: string
): string | undefined {
  const sdkRoot = chipDbRoot(install);
  const standaloneSvdDir = resolveWchComponentDir(install, 'SVD');
  let matchedSeriesArch: string | undefined;
  if (series || mcu || mcuType) {
    try {
      const db = scanChipDb(sdkRoot);
      const matchedSeries = seriesForTemplate(db, {
        Series: series,
        'Mcu Type': mcuType,
        MCU: mcu,
      });
      if (matchedSeries) {
        matchedSeriesArch = matchedSeries.arch.toUpperCase();
        const seriesNoneOs = path.join(sdkRoot, matchedSeries.arch, matchedSeries.name, 'NoneOS');
        try {
          const entries = fs.readdirSync(seriesNoneOs, { withFileTypes: true });
          const svds = entries
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.svd'))
            .map((e) => path.join(seriesNoneOs, e.name))
            .sort((a, b) => a.localeCompare(b));
          if (svds.length > 0) return svds[0];
        } catch {
          // ignore missing NoneOS
        }
        // R16-P3-11: chipdb matched a concrete series (e.g. ARM/CH56X or ARM/CH57X)
        // whose SDK folder carries no SVD. Only search standalone SVD dir (never
        // cross-arch into another SDK architecture folder such as RISC-V/CH56Xxx.svd).
        if (!fs.existsSync(standaloneSvdDir)) return undefined;
      }
    } catch {
      // fall through to generic directory walk
    }
  }

  const needles = [mcu, series, mcuType]
    .map((s) => (s ?? '').trim().toUpperCase())
    .filter((s) => s.length >= 4);
  if (!needles.length) return undefined;
  const armOnly = matchedSeriesArch === 'ARM' || isKnownArmOnlyNeedles(needles);
  const roots = matchedSeriesArch
    ? [standaloneSvdDir]
    : [
        standaloneSvdDir,
        armOnly ? path.join(sdkRoot, 'ARM') : sdkRoot,
      ];
  const candidates: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || candidates.length > 500) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase().endsWith('.svd')) {
        candidates.push(full);
      } else if (e.isDirectory() && depth < 4) {
        walk(full, depth + 1);
      }
    }
  };
  for (const r of roots) walk(r, 0);
  if (!candidates.length) return undefined;
  const stripWildcardSuffix = (base: string): string => base.replace(/X+$/i, '');
  for (const needle of needles) {
    const needleCore = stripWildcardSuffix(needle);
    const exact = candidates.find((c) => path.basename(c, path.extname(c)).toUpperCase() === needle);
    if (exact) return exact;
    const prefix = candidates.find((c) => {
      const base = path.basename(c, path.extname(c)).toUpperCase();
      const baseCore = stripWildcardSuffix(base);
      return (
        needle.startsWith(base) ||
        base.startsWith(needle) ||
        (baseCore.length >= 4 && needleCore.length >= 4 && (needleCore.startsWith(baseCore) || baseCore.startsWith(needleCore)))
      );
    });
    if (prefix) return prefix;
  }
  return undefined;
}

/** Convert an absolute path under `workspaceRoot` into `${workspaceFolder}/...` when portable. */
function toWorkspaceRelative(absPath: string, workspaceRoot: string): string {
  const rel = path.relative(workspaceRoot, absPath);
  if (rel === '') return '${workspaceFolder}';
  if (!isOutsideRelPath(rel)) {
    return '${workspaceFolder}/' + rel.replace(/\\/g, '/');
  }
  return absPath;
}

/** Resolve a dual-core `.kernel` `mate` path to an absolute directory path.
 *  Real MRS3 `.kernel` writes `path.relative(projectDir, mateDir)` using `/`
 *  (e.g. `../V5F`, `../../V5F`); `.wvproj` stores `basic.kernel.mate` with
 *  Windows backslashes (`..\V5F`) even when read on macOS/Linux — separators
 *  are normalized on non-Windows hosts; bare sibling directory names (`V5F`)
 *  are also supported for compatibility (R19-P3-1). */
export function resolveMateProjectRoot(
  projectRoot: string,
  kernelMate?: unknown,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (typeof kernelMate !== 'string') return undefined;
  const rawTrimmed = kernelMate.trim();
  if (!rawTrimmed || rawTrimmed === '.' || rawTrimmed === '..') return undefined;
  const trimmed = platform === 'win32' ? rawTrimmed : rawTrimmed.replace(/\\/g, '/');
  const absProject = path.resolve(projectRoot);
  if (path.isAbsolute(trimmed) || /[\\/]/.test(trimmed)) {
    const resolved = path.resolve(absProject, trimmed);
    return resolved === absProject ? undefined : resolved;
  }
  const sibling = path.resolve(path.dirname(absProject), trimmed);
  if (sibling !== absProject) return sibling;
  return undefined;
}

export interface DualCoreLaunchCheckOptions {
  /** Board cfg basename (matched only when it is a dual-core cfg, never non-dual overrides like `wch-riscv.cfg`). */
  boardCfgBase?: string;
  /** Current project root — entries owned by this same project never promote Attach (R20-P3-2). */
  projectRoot?: string;
  /** Mate core project root — when provided, entries belonging to unrelated projects in a shared workspace are ignored (R20-P3-2). */
  mateProjectRoot?: string;
  /** Current core's GDB port (e.g. 3333 or 3334). */
  thisCorePort?: number;
  /** Mate core's GDB port (e.g. 3334 or 3333). */
  mateCorePort?: number;
  /** Additional workspace roots (e.g. multi-root workspace folders) whose `.vscode/launch.json` should also be checked (R20-P3-1). */
  extraWorkspaceRoots?: string[];
  /** Workspace folder name -> path entries for expanding `${workspaceFolder:<Name>}` variables (R21-P3-3). */
  workspaceFolders?: Array<{ name: string; path: string }>;
}

function buildWorkspaceFolderMap(
  workspaceRoot: string,
  extraWorkspaceRoots?: string[],
  workspaceFolders?: Array<{ name: string; path: string }>
): Map<string, string> {
  const map = new Map<string, string>();
  const add = (name: string, p: string, overwrite: boolean) => {
    const trimmedName = name.trim();
    const trimmedPath = p.trim();
    if (!trimmedName || !trimmedPath) return;
    const key = process.platform === 'win32' ? trimmedName.toLowerCase() : trimmedName;
    if (overwrite || !map.has(key)) map.set(key, trimmedPath);
  };
  for (const r of [workspaceRoot, ...(extraWorkspaceRoots ?? [])]) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const resolved = path.resolve(r);
    const base = path.basename(resolved);
    if (base) add(base, resolved, false);
  }
  for (const f of workspaceFolders ?? []) {
    if (typeof f?.name === 'string' && typeof f?.path === 'string') {
      add(f.name, f.path, true);
    }
  }
  return map;
}

function resolveWsVarPath(
  raw: unknown,
  wsRoot: string,
  folderMap?: Map<string, string>
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let unresolvedNamed = false;
  const expanded = trimmed
    // R21-P3-3: expand VS Code `${workspaceFolder:<Name>}` using folder map / wsRoot basename
    .replace(/\$\{workspaceFolder:([^}]+)\}/g, (match, name: string) => {
      const lookup = process.platform === 'win32' ? name.trim().toLowerCase() : name.trim();
      const hit = folderMap?.get(lookup);
      if (hit !== undefined) return hit;
      const wsBase = path.basename(path.resolve(wsRoot));
      if (
        wsBase &&
        (process.platform === 'win32' ? wsBase.toLowerCase() === lookup : wsBase === lookup)
      ) {
        return wsRoot;
      }
      unresolvedNamed = true;
      return match;
    })
    // R21-P3-3 / R21-P3-4: expand `${workspaceFolder}` and legacy `${workspaceRoot}` via
    // callback so `$&`, `$$`, `$'`, `` $` `` in `wsRoot` are never interpreted as replacement patterns.
    .replace(/\$\{(?:workspaceFolder|workspaceRoot)\}/g, () => wsRoot);
  if (unresolvedNamed) return undefined;
  return path.resolve(wsRoot, expanded);
}

function sameFoldedPath(a: string, b: string): boolean {
  return foldPathOnPlatform(path.resolve(a)) === foldPathOnPlatform(path.resolve(b));
}

export function isUnderFoldedDir(candidate: string, dir: string): boolean {
  const c = foldPathOnPlatform(path.resolve(candidate));
  const d = foldPathOnPlatform(path.resolve(dir));
  // R22-nit: a filesystem-root dir (C:\ or /) already ends with the separator;
  // appending another one would never match its children.
  const sep = d.endsWith(path.sep) ? '' : path.sep;
  return c === d || c.startsWith(d + sep);
}

/** Extract case-folded basenames of all `-f` / `--file` OpenOCD config
 *  arguments so custom board cfg matching checks exact basenames rather than
 *  raw substrings (R22-nit-1). */
function extractOpenOcdCfgBasenames(rawArgs: string): string[] {
  const out: string[] = [];
  const tokens: string[] = [];
  const tokRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokRe.exec(rawArgs)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let cfgPath = '';
    if (tok === '-f' || tok === '--file') {
      cfgPath = tokens[++i] ?? '';
    } else if (tok.startsWith('-f') && tok.length > 2) {
      cfgPath = tok.slice(2);
    } else if (tok.startsWith('--file=')) {
      cfgPath = tok.slice('--file='.length);
    } else {
      continue;
    }
    const trimmed = cfgPath.trim();
    if (!trimmed) continue;
    const base = trimmed.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
    if (base) out.push(base);
  }
  return out;
}

/** Check whether `<workspaceRoot>/.vscode/launch.json` (or mate / multi-root
 *  workspace folders) already defines a dual-core Launch configuration that
 *  starts OpenOCD with `wch-dual-core.cfg` for the mate core (so generating
 *  this core's config can promote Attach to first place, avoiding two competing
 *  OpenOCD servers — R19-P3-2 / R20-P3-1 / R20-P3-2). */
export function hasDualCoreLaunchConfig(
  workspaceRoot: string,
  boardCfgOrOpts?: string | DualCoreLaunchCheckOptions
): boolean {
  const opts: DualCoreLaunchCheckOptions =
    typeof boardCfgOrOpts === 'string' ? { boardCfgBase: boardCfgOrOpts } : (boardCfgOrOpts ?? {});
  const baseNeedle = opts.boardCfgBase ? opts.boardCfgBase.toLowerCase() : '';
  const hasScopeFilter = Boolean(
    opts.projectRoot ||
      opts.mateProjectRoot ||
      opts.thisCorePort !== undefined ||
      opts.mateCorePort !== undefined
  );

  const rawRoots: string[] = [workspaceRoot];
  if (Array.isArray(opts.extraWorkspaceRoots)) rawRoots.push(...opts.extraWorkspaceRoots);
  if (opts.mateProjectRoot) rawRoots.push(opts.mateProjectRoot);
  const folderMap = buildWorkspaceFolderMap(workspaceRoot, opts.extraWorkspaceRoots, opts.workspaceFolders);
  const seenRoots = new Set<string>();
  const roots: string[] = [];
  for (const r of rawRoots) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const key = foldPathOnPlatform(path.resolve(r));
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push(r);
  }

  for (const wsRoot of roots) {
    try {
      const launchPath = path.join(wsRoot, '.vscode', 'launch.json');
      const st = lstatOrNull(launchPath);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 1024 * 1024) continue;
      const raw = fs.readFileSync(launchPath, 'utf-8');
      const stripped = stripJsonc(raw);
      if (!stripped.trim()) continue;
      const parsed = JSON.parse(stripped) as { configurations?: unknown };
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.configurations)) continue;
      const matched = parsed.configurations.some((c) => {
        if (!c || typeof c !== 'object') return false;
        const obj = c as Record<string, unknown>;
        if (obj['type'] !== 'cppdbg') return false;
        if (typeof obj['debugServerPath'] !== 'string' || !obj['debugServerPath'].trim()) return false;
        const rawArgs = typeof obj['debugServerArgs'] === 'string' ? obj['debugServerArgs'] : '';
        const args = rawArgs.toLowerCase();
        const cfgBases = extractOpenOcdCfgBasenames(rawArgs);
        const hasRawCwd = typeof obj['cwd'] === 'string' && obj['cwd'].trim().length > 0;
        const hasRawProg = typeof obj['program'] === 'string' && obj['program'].trim().length > 0;
        const entryCwd = resolveWsVarPath(obj['cwd'], wsRoot, folderMap);
        const entryProg = resolveWsVarPath(obj['program'], wsRoot, folderMap);
        const addr = typeof obj['miDebuggerServerAddress'] === 'string' ? obj['miDebuggerServerAddress'] : '';
        const portM = addr.match(/:(\d+)\s*$/);
        const entryPort = portM ? Number(portM[1]) : undefined;

        const cwdIsMate = Boolean(opts.mateProjectRoot && entryCwd && sameFoldedPath(entryCwd, opts.mateProjectRoot));
        const progIsMate = Boolean(opts.mateProjectRoot && entryProg && isUnderFoldedDir(entryProg, opts.mateProjectRoot));
        const ownedByMate = cwdIsMate || progIsMate;

        // R20-P3-2 / R21-nit-2 / R22-nit-1: accept genuine dual-core OpenOCD servers,
        // and also accept a custom non-"dual-core" cfg (e.g. `wch-ch32h417.cfg`) ONLY
        // when owned by `mateProjectRoot` and matching an exact `-f` basename (never
        // substring-matching unrelated cfgs like `notmy.cfg`/`*.cfg.bak` or standard
        // single-core `wch-riscv.cfg`/`wch-arm.cfg`).
        const isDualServer =
          cfgBases.includes('wch-dual-core.cfg') ||
          (baseNeedle.length > 0 && baseNeedle.includes('dual-core') && cfgBases.includes(baseNeedle)) ||
          (args.includes('$_targetname.0') && args.includes('$_targetname.1')) ||
          (ownedByMate &&
            baseNeedle.length > 0 &&
            baseNeedle !== 'wch-riscv.cfg' &&
            baseNeedle !== 'wch-arm.cfg' &&
            cfgBases.includes(baseNeedle));
        if (!isDualServer) return false;
        if (!hasScopeFilter) return true;

        if (opts.projectRoot) {
          const cwdIsThis = Boolean(entryCwd && sameFoldedPath(entryCwd, opts.projectRoot));
          const progIsThis = Boolean(
            entryProg &&
              isUnderFoldedDir(entryProg, opts.projectRoot) &&
              (!opts.mateProjectRoot || !isUnderFoldedDir(entryProg, opts.mateProjectRoot))
          );
          if (cwdIsThis || progIsThis) return false;
          if (!hasRawCwd && !hasRawProg && opts.thisCorePort !== undefined && entryPort === opts.thisCorePort) {
            return false;
          }
        }

        if (opts.mateProjectRoot) {
          if (ownedByMate) return true;
          if (hasRawCwd || hasRawProg) return false;
          if (entryPort !== undefined && opts.mateCorePort !== undefined) {
            return entryPort === opts.mateCorePort;
          }
          return true;
        }

        // R21-P3-2 / R22-nit-2: when `mateProjectRoot` is unresolved, enforce port
        // bounds and reject entries targeting projects outside this project's
        // dual-core pair parent directory (e.g. Board1/V3F must not promote Attach
        // for Board2/V5F, while preserving direct siblings in a flat workspace).
        if (entryPort !== undefined) {
          if (opts.thisCorePort !== undefined && entryPort === opts.thisCorePort) return false;
          if (opts.mateCorePort !== undefined && entryPort !== opts.mateCorePort) return false;
        }
        if (opts.projectRoot && (hasRawCwd || hasRawProg)) {
          const pairParent = path.dirname(path.resolve(opts.projectRoot));
          const cwdSibling = entryCwd ? sameFoldedPath(path.dirname(path.resolve(entryCwd)), pairParent) : false;
          const progSibling =
            !entryCwd && entryProg
              ? isUnderFoldedDir(entryProg, pairParent) &&
                !sameFoldedPath(path.dirname(path.resolve(entryProg)), pairParent)
              : false;
          if (!cwdSibling && !progSibling) return false;
        }
        return true;
      });
      if (matched) return true;
    } catch {
      // ignore unreadable launch.json in this root
    }
  }
  return false;
}

/** Resolve POSIX OpenOCD `adapter serial` from `.vscode/mrvc/wchlink-target.json`
 *  when valid, falling back to a dual-core mate project root if only the mate
 *  carries a saved binding (R18-P2-1, R19-P3-1, R20-nit-2). */
function boundPosixAdapterSerial(
  projectRoot: string,
  platform: NodeJS.Platform,
  mateProjectRoot?: string | null,
  kernelMate?: unknown
): string | undefined {
  if (platform === 'win32') return undefined;
  const readValid = (root: string): string | undefined => {
    const binding = readWchLinkBinding(root);
    if (!binding || !binding.deviceId.startsWith('sn:')) return undefined;
    const serial = (binding.serial ?? binding.deviceId.slice(3)).trim();
    return serial && ADAPTER_SERIAL_RE.test(serial) ? serial : undefined;
  };
  const direct = readValid(projectRoot);
  if (direct) return direct;
  if (mateProjectRoot === null) return undefined;
  if (mateProjectRoot) {
    const fromMate = readValid(mateProjectRoot);
    if (fromMate) return fromMate;
    return undefined;
  }
  const mateCand = resolveMateProjectRoot(projectRoot, kernelMate);
  if (mateCand) {
    return readValid(mateCand);
  }
  return undefined;
}

/** Strictly validate a GDB TCP port (integer 1..65535); rejects strings and
 *  out-of-range values so untrusted kernel fields can never inject OpenOCD `-c`
 *  Tcl commands (R17-P2-2). */
function sanitizeGdbPort(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : fallback;
}

/** Build one launch.json configuration object for the requested debug style. */
export function buildDebugLaunchEntry(inputs: DebugConfigInputs): GeneratedDebugEntry {
  if (inputs.cp.artifactType === 'staticLib') {
    throw new Error(`static library project "${inputs.projectName}" does not produce an executable image for debugging`);
  }
  const platform = inputs.platform ?? process.platform;
  // R19-P3-3: validate openocdExe and boardCfg before embedding into debugServerArgs
  if (typeof inputs.openocdExe !== 'string' || !inputs.openocdExe.trim() || /[\r\n]/.test(inputs.openocdExe)) {
    throw new Error(`invalid OpenOCD executable path for "${inputs.projectName}"`);
  }
  if (typeof inputs.boardCfg !== 'string' || !inputs.boardCfg.trim() || /["\r\n]/.test(inputs.boardCfg)) {
    throw new Error(
      `invalid OpenOCD board config path for "${inputs.projectName}" (must be a non-empty path without quotes or newlines)`
    );
  }
  const elfAbs = primaryArtifactPath(inputs.cp);
  const elfRef = toWorkspaceRelative(elfAbs, inputs.workspaceRoot);
  const gdbExe = resolveExePath(inputs.toolchain.debugger, platform);
  const openocdExe = resolveExePath(inputs.openocdExe, platform);
  const adapterSerial = boundPosixAdapterSerial(
    inputs.projectRoot,
    platform,
    inputs.mateProjectRoot,
    inputs.kernel?.mate
  );
  const svdFile = findSvdFile(inputs.install, inputs.series, inputs.mcu, inputs.mcuType);

  // Dual-core routing (R16-P2-3 / R17-P2-1 / R17-P2-2 / R18-P2-1 / R18-nit-10):
  // CH32H417 `wch-dual-core.cfg` binds fixed per-target GDB ports (core 0 master
  // = 3333, core 1 slave = 3334). Cortex-Debug passes `-c "gdb_port 50000+"`
  // BEFORE `-f wch-dual-core.cfg` and then connects to 50000+, so refuse
  // Cortex-Debug on dual-core and direct users to `cppdbg`.
  const isDualCore = Boolean(inputs.kernel);
  const isSlaveCore = inputs.kernel?.isMaster === false;
  const masterPort = sanitizeGdbPort(inputs.kernel?.masterGdbPort, 3333);
  const slavePort = sanitizeGdbPort(inputs.kernel?.slaveGdbPort, 3334);
  if (isDualCore && masterPort === slavePort) {
    throw new Error(
      `dual-core project "${inputs.projectName}" (${inputs.kernel?.kernelName}) configures identical master and slave GDB ports (${masterPort}) — assign distinct ports in .kernel`
    );
  }
  const gdbPort = isSlaveCore ? slavePort : masterPort;

  if (inputs.kind === 'cortex-debug') {
    if (isDualCore) {
      throw new Error(
        `Cortex-Debug is not supported for dual-core project "${inputs.projectName}" (${inputs.kernel?.kernelName}) because wch-dual-core.cfg binds fixed per-core GDB ports (${masterPort}/${slavePort}) — use the C/C++ Extension (cppdbg + OpenOCD + GDB) configuration instead`
      );
    }
    const name = `MRVC Debug: ${inputs.projectName} [${inputs.cp.configName}] (Cortex-Debug)`;
    const config: Record<string, unknown> = {
      name,
      type: 'cortex-debug',
      request: 'launch',
      cwd: '${workspaceFolder}',
      executable: elfRef,
      servertype: 'openocd',
      serverpath: openocdExe,
      gdbPath: gdbExe,
      configFiles: [inputs.boardCfg],
      runToEntryPoint: 'main',
      ...(adapterSerial ? { openOCDLaunchCommands: [`adapter serial ${adapterSerial}`] } : {}),
      ...(svdFile ? { svdFile } : {}),
    };
    return { name, config };
  }

  const attachOnly = isDualCore && inputs.dualCoreAttach === true;
  const name = attachOnly
    ? `MRVC Attach: ${inputs.projectName} [${inputs.cp.configName}] (OpenOCD + GDB)`
    : `MRVC Debug: ${inputs.projectName} [${inputs.cp.configName}] (OpenOCD + GDB)`;
  const setupCommands: Array<{ description: string; text: string; ignoreFailures: boolean }> = [
    ...(isSlaveCore
      ? [{ description: 'Keep hardware breakpoints inserted for dual-core slave', text: 'set breakpoint always-inserted on', ignoreFailures: true }]
      : []),
    { description: 'Reset and halt target MCU', text: 'monitor reset halt', ignoreFailures: false },
    { description: 'Load ELF firmware into flash', text: 'load', ignoreFailures: false },
    { description: 'Break at main()', text: 'thbreak main', ignoreFailures: true },
  ];

  // R18-P2-1: standalone Launch mode emits `debugServerPath`/`debugServerArgs`/
  // `serverStarted` for BOTH master and slave cores (configuring both `.0` and
  // `.1` ports when customized) so pressing F5 on either core standalone always
  // succeeds and matches MRS3's slave-owns-OpenOCD flow too. Explicit
  // `dualCoreAttach: true` generates an attach-only entry (no second OpenOCD)
  // for simultaneous two-core debugging alongside the mate's running server.
  if (attachOnly) {
    const config: Record<string, unknown> = {
      name,
      type: 'cppdbg',
      request: 'launch',
      program: elfRef,
      cwd: toWorkspaceRelative(inputs.projectRoot, inputs.workspaceRoot),
      MIMode: 'gdb',
      miDebuggerPath: gdbExe,
      miDebuggerServerAddress: `localhost:${gdbPort}`,
      filterStderr: true,
      stopAtEntry: false,
      setupCommands,
    };
    return { name, config };
  }

  const serverArgsParts = [`-f "${inputs.boardCfg}"`];
  if (adapterSerial) serverArgsParts.push(`-c "adapter serial ${adapterSerial}"`);
  if (isDualCore) {
    if (masterPort !== 3333) serverArgsParts.push(`-c "$_TARGETNAME.0 configure -gdb-port ${masterPort}"`);
    if (slavePort !== 3334) serverArgsParts.push(`-c "$_TARGETNAME.1 configure -gdb-port ${slavePort}"`);
  }
  const config: Record<string, unknown> = {
    name,
    type: 'cppdbg',
    request: 'launch',
    program: elfRef,
    cwd: toWorkspaceRelative(inputs.projectRoot, inputs.workspaceRoot),
    MIMode: 'gdb',
    miDebuggerPath: gdbExe,
    miDebuggerServerAddress: `localhost:${gdbPort}`,
    debugServerPath: openocdExe,
    debugServerArgs: serverArgsParts.join(' '),
    serverStarted: `Listening on port ${gdbPort} for gdb connections`,
    filterStderr: true,
    stopAtEntry: false,
    setupCommands,
  };
  return { name, config };
}

/** Direct lstat check that catches dangling symlinks too (`existsSync` would
 *  return `false` for a broken link and skip symlink refusal). */
function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw e;
  }
}

/** Re-verify right before atomic rename that `p` is still missing or a plain regular file. */
function assertRegularOrMissing(p: string): void {
  const st = lstatOrNull(p);
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new Error(`refusing to overwrite non-regular file: ${p}`);
  }
}

/** Trim trailing whitespace on the stripped view so inline comments sitting
 *  behind a value stay untouched during surgical replacement. */
function trimValueEnd(stripped: string, start: number, end: number): number {
  let e = end;
  while (e > start && /\s/.test(stripped[e - 1])) e--;
  return e;
}

/** Losslessly splice `entry` into an existing JSONC `launch.json` text while
 *  preserving comments, formatting, and all other entries. Returns `null` if
 *  the file structure cannot be spliced safely (caller falls back to rewrite). */
function spliceLaunchJsonc(
  raw: string,
  entry: GeneratedDebugEntry,
  replaceIndex?: number,
  expectedCount?: number
): { text: string; replaced: boolean } | null {
  const trailingCommas = new Map<number, number>();
  const stripped = stripJsonc(raw, trailingCommas);
  const rootOpen = skipWs(stripped, 0);
  if (stripped[rootOpen] !== '{') return null;
  const rootClose = matchBracket(stripped, rootOpen);
  if (rootClose < 0) return null;
  const props = objectProps(stripped, trailingCommas);
  if (!props) return null;

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s: string) => (eol === '\r\n' ? s.replace(/\r?\n/g, '\r\n') : s);

  const cfgProp = props.find((p) => p.key === 'configurations');
  if (cfgProp && stripped[cfgProp.value.start] === '[') {
    const arrOpen = cfgProp.value.start;
    const arrClose = matchBracket(stripped, arrOpen);
    if (arrClose < 0) return null;
    const elems = arrayElements(stripped, arrOpen, trailingCommas);
    if (!elems) return null;
    if (expectedCount !== undefined && elems.length !== expectedCount) return null;

    // 1. Replace an existing entry at the exact resolved array index (R22-P3-4:
    //    avoids clobbering an earlier live duplicate when migrating a later stale slot).
    if (replaceIndex !== undefined) {
      if (replaceIndex < 0 || replaceIndex >= elems.length) return null;
      const sp = elems[replaceIndex];
      const vEnd = trimValueEnd(stripped, sp.start, sp.end);
      const elemIndent = indentOf(raw, sp.start);
      const formatted = toEol(reindent(JSON.stringify(entry.config, null, 2), elemIndent));
      const text = raw.slice(0, sp.start) + formatted + raw.slice(vEnd);
      return { text, replaced: true };
    }

    // 2. Append a new entry to the existing `configurations` array
    const closeIndent = indentOf(raw, arrClose);
    const elemIndent = elems.length > 0 ? indentOf(raw, elems[0].start) : indentOf(raw, arrOpen) + '  ';
    const formatted = toEol(reindent(JSON.stringify(entry.config, null, 2), elemIndent));
    const closeLineStart = raw.lastIndexOf('\n', arrClose - 1) + 1;
    const closerOnOwnLine = /^\s*$/.test(raw.slice(closeLineStart, arrClose));

    if (elems.length === 0) {
      if (closerOnOwnLine) {
        const beforeCloseLine = raw.slice(0, closeLineStart);
        const sep = beforeCloseLine.endsWith('\n') ? '' : eol;
        return {
          text: beforeCloseLine + sep + elemIndent + formatted + eol + raw.slice(closeLineStart),
          replaced: false,
        };
      }
      return {
        text: raw.slice(0, arrClose) + eol + elemIndent + formatted + eol + closeIndent + raw.slice(arrClose),
        replaced: false,
      };
    }

    const last = elems[elems.length - 1];
    const lastEnd = trimValueEnd(stripped, last.start, last.end);
    const hasTrailing = hadTrailingCommaFn(trailingCommas, arrClose);
    const beforeInsert = hasTrailing
      ? raw.slice(0, closerOnOwnLine ? closeLineStart : arrClose)
      : raw.slice(0, lastEnd) + ',' + raw.slice(lastEnd, closerOnOwnLine ? closeLineStart : arrClose);
    const afterInsert = raw.slice(closerOnOwnLine ? closeLineStart : arrClose);
    const text = closerOnOwnLine
      ? beforeInsert + elemIndent + formatted + eol + afterInsert
      : beforeInsert + eol + elemIndent + formatted + eol + closeIndent + afterInsert;
    return { text, replaced: false };
  }

  // 3. Root object exists without a `"configurations"` array — insert it before `rootClose`
  if (!cfgProp) {
    const propIndent = props.length > 0 ? indentOf(raw, props[0].keyStart) : indentOf(raw, rootOpen) + '  ';
    const closeIndent = indentOf(raw, rootClose);
    const closeLineStart = raw.lastIndexOf('\n', rootClose - 1) + 1;
    const closerOnOwnLine = /^\s*$/.test(raw.slice(closeLineStart, rootClose));
    const cfgBlock = toEol(reindent(`"configurations": ${JSON.stringify([entry.config], null, 2)}`, propIndent));
    if (props.length === 0) {
      return {
        text:
          raw.slice(0, rootClose) +
          eol +
          propIndent +
          `"version": "0.2.0",` +
          eol +
          propIndent +
          cfgBlock +
          eol +
          closeIndent +
          raw.slice(rootClose),
        replaced: false,
      };
    }
    const last = props[props.length - 1];
    const lastEnd = trimValueEnd(stripped, last.value.start, last.value.end);
    const hasTrailing = hadTrailingCommaFn(trailingCommas, rootClose);
    const beforeInsert = hasTrailing
      ? raw.slice(0, closerOnOwnLine ? closeLineStart : rootClose)
      : raw.slice(0, lastEnd) + ',' + raw.slice(lastEnd, closerOnOwnLine ? closeLineStart : rootClose);
    const afterInsert = raw.slice(closerOnOwnLine ? closeLineStart : rootClose);
    const text = closerOnOwnLine
      ? beforeInsert + propIndent + cfgBlock + eol + afterInsert
      : beforeInsert + eol + propIndent + cfgBlock + eol + closeIndent + afterInsert;
    return { text, replaced: false };
  }

  return null;
}

/** Merge a generated launch entry into `<workspaceRoot>/.vscode/launch.json`
 *  (replacing any existing entry with the same `name`, preserving all other
 *  entries and JSONC comments). Writes atomically via exclusive temp file +
 *  mode preservation + W_OK check + EPERM/EBUSY retry; refuses symlink targets
 *  (including dangling symlinks). */
export function writeLaunchJsonEntry(
  workspaceRoot: string,
  entry: GeneratedDebugEntry,
  opts?: { workspaceFolders?: Array<{ name: string; path: string }> }
): { launchPath: string; replaced: boolean; name: string } {
  const vscodeDir = path.join(workspaceRoot, '.vscode');
  const dirStat = lstatOrNull(vscodeDir);
  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`.vscode is not a regular directory: ${vscodeDir}`);
    }
  } else {
    fs.mkdirSync(vscodeDir, { recursive: true });
  }
  const launchPath = path.join(vscodeDir, 'launch.json');
  const fileStat = lstatOrNull(launchPath);
  let outText: string | undefined;
  let replaced = false;
  let effectiveName = entry.name;

  if (fileStat) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(`refusing to overwrite non-regular file: ${launchPath}`);
    }
    // Respect existing read-only protection before creating a temp replacement (R16-P3-14)
    fs.accessSync(launchPath, fs.constants.W_OK);
    const raw = fs.readFileSync(launchPath, 'utf-8');
    // R16-nit-6: treat comment-only / BOM-only JSONC files as empty instead of throwing
    const stripped = stripJsonc(raw);
    if (stripped.trim()) {
      const parsed = JSON.parse(stripped) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`existing launch.json root is not a JSON object: ${launchPath}`);
      }
      // Two projects in one workspace may share a display name (e.g. two
      // `App` projects with config `obj`): never let an entry for another
      // project be silently overwritten by the same generated name, while
      // keeping same-project updates idempotent even when `targetName`,
      // `outputPrefix`, or `artifactExtension` change (R20-P3-3, R20-nit-1).
      const existingConfigs = Array.isArray(parsed['configurations'])
        ? (parsed['configurations'] as Array<Record<string, unknown>>)
        : [];
      const wsBaseName = path.basename(path.resolve(workspaceRoot));
      const folderMap = buildWorkspaceFolderMap(workspaceRoot, undefined, opts?.workspaceFolders);
      // R21-P3-3 / P3-2: strip `${workspaceFolder:<sameWs or custom alias>}`,
      // `${workspaceFolder}`, and `${workspaceRoot}`.
      const stripWsPrefix = (rawPath: string): string => {
        const norm = rawPath.replace(/\\/g, '/');
        const namedM = norm.match(/^\$\{workspaceFolder:([^}]+)\}(?:\/(.*))?$/);
        if (namedM) {
          const fName = namedM[1].trim();
          const rest = (namedM[2] ?? '').replace(/^\/+|\/+$/g, '');
          const lookup = process.platform === 'win32' ? fName.toLowerCase() : fName;
          const mappedPath = folderMap.get(lookup);
          const sameWs =
            (mappedPath !== undefined && sameFoldedPath(mappedPath, workspaceRoot)) ||
            (Boolean(wsBaseName) &&
              (process.platform === 'win32'
                ? fName.toLowerCase() === wsBaseName.toLowerCase()
                : fName === wsBaseName));
          return sameWs ? rest : rest ? `${fName}/${rest}` : fName;
        }
        return norm
          .replace(/^\$\{(?:workspaceFolder|workspaceRoot)\}(?:\/|$)/, '')
          .replace(/^\/+|\/+$/g, '');
      };
      // P3-2: resolve the entry's owning project directory on disk. Aligns with
      // `ownerKey`: when `cwd` is bare `${workspaceFolder}` / `.` (such as
      // Cortex-Debug, where `cwd` is always `${workspaceFolder}`), inspect
      // `program`/`executable` and lift `<proj>/<cfg>/<elf>` to `<proj>` so
      // directory rename/move works even before the renamed project is built.
      const resolveEntryDir = (cfg: Record<string, unknown> | undefined): string | undefined => {
        if (!cfg) return undefined;
        const rawCwd = typeof cfg['cwd'] === 'string' ? cfg['cwd'].trim() : '';
        const normCwd = rawCwd ? stripWsPrefix(rawCwd) : '';
        if (normCwd && normCwd !== '.') {
          const resolvedCwd = resolveWsVarPath(rawCwd, workspaceRoot, folderMap);
          if (resolvedCwd) return resolvedCwd;
        }
        const art = resolveWsVarPath(cfg['program'] ?? cfg['executable'], workspaceRoot, folderMap);
        if (art) {
          const artDir = path.dirname(art);
          const parentDir = path.dirname(artDir);
          if (isUnderFoldedDir(artDir, workspaceRoot)) {
            // P3-R2: primaryArtifactPath is always `<projectRoot>/<configName>/<elf>`,
            // so when `artDir !== workspaceRoot`, `parentDir` is the owning project root
            // (for a root project `<ws>/obj/App.elf`, `parentDir === workspaceRoot`,
            // keeping it protected even before `<ws>/obj` has been built!).
            if (!sameFoldedPath(artDir, workspaceRoot)) {
              return parentDir;
            }
            return artDir;
          }
          return parentDir || artDir;
        }
        return rawCwd ? resolveWsVarPath(rawCwd, workspaceRoot, folderMap) : undefined;
      };
      // R22-P3-6: namespace sub-directory `cwd` keys (`dir:`) separately from
      // artifact-directory keys (`art:`) so a workspace-root project whose
      // artifact lives at `${workspaceFolder}/obj/App.elf` (`art:obj`) never
      // collides with a literal sub-project at `${workspaceFolder}/obj` (`dir:obj`).
      const ownerKey = (cfg: Record<string, unknown> | undefined): string => {
        if (!cfg) return '';
        const cwd = typeof cfg['cwd'] === 'string' ? cfg['cwd'].trim() : '';
        const normCwd = cwd ? stripWsPrefix(cwd) : '';
        if (normCwd && normCwd !== '.') {
          return 'dir:' + (process.platform === 'win32' ? normCwd.toLowerCase() : normCwd);
        }
        const art = cfg['program'] ?? cfg['executable'];
        if (typeof art !== 'string' || !art.trim()) {
          return cwd ? 'dir:.' : '';
        }
        const normArt = art.trim().replace(/\\/g, '/');
        const slash = normArt.lastIndexOf('/');
        const dirPart = slash >= 0 ? normArt.slice(0, slash) : '';
        const key = stripWsPrefix(dirPart) || '.';
        return 'art:' + (process.platform === 'win32' ? key.toLowerCase() : key);
      };
      const entryOwner = ownerKey(entry.config);
      const entryDir = resolveEntryDir(entry.config);
      const entryDirExists = Boolean(entryDir && fs.existsSync(entryDir));
      const entryStrictlyUnderWs = Boolean(
        entryDir && isUnderFoldedDir(entryDir, workspaceRoot) && !sameFoldedPath(entryDir, workspaceRoot)
      );
      const STANDARD_MRVC_SETUP_CMDS = new Set([
        'set breakpoint always-inserted on',
        'monitor reset halt',
        'load',
        'thbreak main',
      ]);
      const artRelUnderDir = (cfg: Record<string, unknown>, dir: string): string | undefined => {
        const art = resolveWsVarPath(cfg['program'] ?? cfg['executable'], workspaceRoot, folderMap);
        if (!art || !isUnderFoldedDir(art, dir)) return undefined;
        const rel = path.relative(path.resolve(dir), path.resolve(art)).replace(/\\/g, '/');
        return rel ? (process.platform === 'win32' ? rel.toLowerCase() : rel) : undefined;
      };
      const newArtRel = entryDir ? artRelUnderDir(entry.config, entryDir) : undefined;
      const hasCustomSetupCommands = (c: Record<string, unknown>): boolean => {
        const sc = c['setupCommands'];
        if (!Array.isArray(sc) || sc.length === 0) return false;
        return sc.some((item) => {
          if (!item || typeof item !== 'object') return true;
          const txt =
            typeof (item as Record<string, unknown>)['text'] === 'string'
              ? ((item as Record<string, unknown>)['text'] as string).trim()
              : '';
          return !STANDARD_MRVC_SETUP_CMDS.has(txt);
        });
      };
      // R21-P3-12 / P3-2 / R22-P3-3: treat an existing entry as the stale
      // predecessor of this project when BOTH old and new dirs lie strictly
      // inside this workspaceRoot, the old dir no longer exists, the entries
      // share `type`/`request`, no custom user `setupCommands` are present
      // (protecting multi-root aliases and hand-written entries), and the
      // artifact lives in the same relative configuration dir (allowing the
      // project folder to be renamed/moved across parents and the artifact
      // name to change with the project rename).
      const relDirOf = (rel: string): string => {
        const slash = rel.lastIndexOf('/');
        return slash >= 0 ? rel.slice(0, slash) : '';
      };
      const isStaleMovedCollision = (c: Record<string, unknown>): boolean => {
        if (!entryDirExists || !entryDir || !entryStrictlyUnderWs) return false;
        if (c['type'] !== entry.config['type'] || c['request'] !== entry.config['request']) return false;
        if (hasCustomSetupCommands(c)) return false;
        const oldDir = resolveEntryDir(c);
        if (!oldDir) return false;
        if (!isUnderFoldedDir(oldDir, workspaceRoot) || sameFoldedPath(oldDir, workspaceRoot)) return false;
        if (fs.existsSync(oldDir)) return false;
        if (newArtRel) {
          const oldArtRel = artRelUnderDir(c, oldDir);
          if (!oldArtRel || relDirOf(oldArtRel) !== relDirOf(newArtRel)) return false;
        }
        return true;
      };
      const isCfgObj = (c: unknown): c is Record<string, unknown> => Boolean(c && typeof c === 'object');
      const collides = (n: string): boolean =>
        existingConfigs.some(
          (c) =>
            isCfgObj(c) &&
            c['name'] === n &&
            ownerKey(c) !== entryOwner &&
            !isStaleMovedCollision(c)
        );
      const pickBestStaleIdx = (indices: number[]): number => {
        if (indices.length <= 1) return indices[0];
        const targetBase = entryDir ? path.basename(path.resolve(entryDir)).toLowerCase() : '';
        let bestIdx = indices[0];
        let bestScore = -1;
        for (const idx of indices) {
          const oldDir = resolveEntryDir(existingConfigs[idx]);
          const oldBase = oldDir ? path.basename(path.resolve(oldDir)).toLowerCase() : '';
          let lcp = 0;
          while (lcp < targetBase.length && lcp < oldBase.length && targetBase[lcp] === oldBase[lcp]) lcp++;
          if (lcp > bestScore) {
            bestScore = lcp;
            bestIdx = idx;
          }
        }
        return bestIdx;
      };
      const computeTaggedName = (): string => {
        const cfgCwd = typeof entry.config['cwd'] === 'string' ? (entry.config['cwd'] as string) : '';
        const cwdTag = cfgCwd && cfgCwd !== '.' && cfgCwd !== '${workspaceFolder}' ? stripWsPrefix(cfgCwd) : '';
        const artVal = entry.config['program'] ?? entry.config['executable'];
        const artDirTag =
          typeof artVal === 'string'
            ? stripWsPrefix(artVal.replace(/\\/g, '/').replace(/\/[^/]*$/, ''))
            : '';
        const tag = (cwdTag || artDirTag).trim() || 'project';
        let cand = `${entry.name} [${tag}]`;
        let n = 2;
        while (collides(cand)) cand = `${entry.name} [${tag} #${n++}]`;
        return cand;
      };
      let effectiveEntry = entry;
      let replaceTargetIdx: number | undefined;
      const ownExactIdx = existingConfigs.findIndex(
        (c) => isCfgObj(c) && c['name'] === effectiveName && ownerKey(c) === entryOwner
      );
      // If this project already owns a tagged entry (`<base> [...]`) and does not
      // own the untagged entry (e.g. the other project's untagged entry was
      // deleted), update its existing tagged entry in place instead of creating a duplicate.
      const ownTaggedIdx =
        ownExactIdx < 0 && entryOwner
          ? existingConfigs.findIndex(
              (c) =>
                isCfgObj(c) &&
                typeof c['name'] === 'string' &&
                (c['name'] as string).startsWith(effectiveName + ' [') &&
                ownerKey(c) === entryOwner
            )
          : -1;
      if (ownExactIdx >= 0) {
        replaceTargetIdx = ownExactIdx;
      } else if (ownTaggedIdx >= 0) {
        effectiveName = existingConfigs[ownTaggedIdx]['name'] as string;
        effectiveEntry = { name: effectiveName, config: { ...entry.config, name: effectiveName } };
        replaceTargetIdx = ownTaggedIdx;
      } else {
        const baseLiveIndices: number[] = [];
        const baseStaleIndices: number[] = [];
        const taggedStaleIndices: number[] = [];
        for (let i = 0; i < existingConfigs.length; i++) {
          const c = existingConfigs[i];
          if (!isCfgObj(c) || typeof c['name'] !== 'string' || ownerKey(c) === entryOwner) continue;
          const cname = c['name'] as string;
          if (cname === entry.name) {
            if (isStaleMovedCollision(c)) baseStaleIndices.push(i);
            else baseLiveIndices.push(i);
          } else if (cname.startsWith(entry.name + ' [') && isStaleMovedCollision(c)) {
            taggedStaleIndices.push(i);
          }
        }
        if (baseLiveIndices.length > 0) {
          // Base slot is owned by another live project -> use a tagged name and
          // migrate the closest stale candidate by exact array index (R22-P3-4 /
          // R22-nit-3 / R22-nit-4).
          effectiveName = computeTaggedName();
          effectiveEntry = { name: effectiveName, config: { ...entry.config, name: effectiveName } };
          const exactStaleIdx = existingConfigs.findIndex(
            (c) => isCfgObj(c) && c['name'] === effectiveName && ownerKey(c) !== entryOwner && isStaleMovedCollision(c)
          );
          if (exactStaleIdx >= 0) {
            replaceTargetIdx = exactStaleIdx;
          } else if (taggedStaleIndices.length > 0) {
            replaceTargetIdx = pickBestStaleIdx(taggedStaleIndices);
          } else if (baseStaleIndices.length > 0) {
            replaceTargetIdx = pickBestStaleIdx(baseStaleIndices);
          }
        } else if (baseStaleIndices.length > 0 && taggedStaleIndices.length > 0) {
          // R22-P3-5: both the base slot and a `[tag]` slot are stale -> keep
          // tagged identity and migrate the stale `[tag]` slot instead of leaving
          // it orphaned behind a reused base slot.
          effectiveName = computeTaggedName();
          effectiveEntry = { name: effectiveName, config: { ...entry.config, name: effectiveName } };
          replaceTargetIdx = pickBestStaleIdx(taggedStaleIndices);
        } else if (baseStaleIndices.length > 0) {
          replaceTargetIdx = pickBestStaleIdx(baseStaleIndices);
        } else if (taggedStaleIndices.length > 0) {
          replaceTargetIdx = pickBestStaleIdx(taggedStaleIndices);
        }
      }
      const spliced = spliceLaunchJsonc(raw, effectiveEntry, replaceTargetIdx, existingConfigs.length);
      if (spliced) {
        JSON.parse(stripJsonc(spliced.text));
        outText = spliced.text;
        replaced = spliced.replaced;
      } else {
        const doc = parsed as { version?: string; configurations?: Array<Record<string, unknown>>; [k: string]: unknown };
        if (!doc.version) doc.version = '0.2.0';
        const configs = Array.isArray(doc.configurations) ? [...doc.configurations] : [];
        const existingIdx =
          replaceTargetIdx !== undefined && replaceTargetIdx >= 0 && replaceTargetIdx < configs.length
            ? replaceTargetIdx
            : -1;
        replaced = existingIdx >= 0;
        if (replaced) configs[existingIdx] = effectiveEntry.config;
        else configs.push(effectiveEntry.config);
        doc.configurations = configs;
        outText = JSON.stringify(doc, null, 2) + '\n';
      }
    }
  }

  if (outText === undefined) {
    outText = JSON.stringify({ version: '0.2.0', configurations: [entry.config] }, null, 2) + '\n';
  }

  const tmp = path.join(vscodeDir, `.launch.json.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'wx', fileStat ? 0o600 : 0o666);
    fs.writeFileSync(fd, outText, 'utf-8');
    if (fileStat && process.platform !== 'win32') {
      try {
        fs.fchmodSync(fd, fileStat.mode & 0o777);
      } catch {
        // best-effort permission preservation
      }
    }
    fs.closeSync(fd);
    fd = undefined;

    for (let attempt = 0; ; attempt++) {
      assertRegularOrMissing(launchPath);
      try {
        fs.renameSync(tmp, launchPath);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
          const until = Date.now() + 20 * (attempt + 1);
          while (Date.now() < until) {
            // brief synchronous backoff matching intellisense.ts atomic writer
          }
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (lstatOrNull(tmp)) fs.unlinkSync(tmp);
    } catch {
      // best-effort cleanup
    }
    throw e;
  }
  return { launchPath, replaced, name: effectiveName };
}
