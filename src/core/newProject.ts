/**
 * New-project wizard (pure Node) — MRS2 createProject / createStaticLib
 * minimum equivalent. MRS2's wizard extracts an SDK template zip (a full
 * ready-to-build project: .project/.cproject/.launch/.template + sources)
 * into the target folder, writes an empty <name>.wvproj and renames the
 * project (renameProject semantics). This module reproduces that sequence
 * using MRVC's own renameProject, plus the template discovery the MRS2
 * wizard offers: <SDK>/<ARCH>/<series>/<os>/<chip>.zip.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { renameProject } from './projectFile';
import { Cproject } from './cproject';
import type { MrsInstall } from './toolchain';

export interface TemplateChip {
  /** series folder, e.g. CH32V307 */
  series: string;
  /** RTOS folder, e.g. NoneOS / FreeRTOS / "Harmony LiteOS-M" */
  os: string;
  /** template zip basename without extension, e.g. CH32V307RCT */
  chip: string;
  /** absolute zip path */
  zipPath: string;
}

export interface SdkTemplates {
  arch: 'RISC-V' | 'ARM';
  /** series -> os -> chips */
  series: Map<string, Map<string, TemplateChip[]>>;
}

export type SdkRootInput =
  | string
  | (Pick<MrsInstall, 'resourcesDir'> & Partial<Pick<MrsInstall, 'components' | 'kind'>>);

/** the SDK component dir inside an MRS install (MRS2 findAllSDKOrigin; accepts
 *  either a resourcesDir string or a MrsInstall object so custom
 *  `components_folder` in MRS 3.2.0 `registry.json` resolves accurately too). */
export function sdkRoot(resourcesDirOrInstall: SdkRootInput): string {
  if (typeof resourcesDirOrInstall === 'string') {
    return path.join(resourcesDirOrInstall, 'components', 'WCH', 'SDK', 'default');
  }
  if (resourcesDirOrInstall.kind !== 'toolchain' && resourcesDirOrInstall.components) {
    return path.join(resourcesDirOrInstall.components, 'SDK', 'default');
  }
  return path.join(resourcesDirOrInstall.resourcesDir, 'components', 'WCH', 'SDK', 'default');
}

/** enumerate every template zip MRS2's wizard would offer */
export function scanTemplates(resourcesDirOrInstall: SdkRootInput): SdkTemplates {
  const root = sdkRoot(resourcesDirOrInstall);
  const out: SdkTemplates = { arch: 'RISC-V', series: new Map() };
  for (const arch of ['RISC-V', 'ARM']) {
    const archDir = path.join(root, arch);
    if (!fs.existsSync(archDir)) continue;
    if (arch === 'ARM') out.arch = 'ARM';
    // each level tolerates an unreadable directory (corporate ACLs on the
    // SDK tree are common) — the wizard skips it instead of crashing the
    // whole scan with an unhandled rejection (same shape as chipdb.ts)
    let seriesDirs: fs.Dirent[];
    try {
      seriesDirs = fs.readdirSync(archDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const series of seriesDirs) {
      if (!series.isDirectory()) continue;
      const seriesDir = path.join(archDir, series.name);
      const osMap = out.series.get(series.name) ?? new Map<string, TemplateChip[]>();
      let osDirs: fs.Dirent[];
      try {
        osDirs = fs.readdirSync(seriesDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const os of osDirs) {
        if (!os.isDirectory()) continue;
        // MRS 3.2.0 stores deduplicated series-wide sources in `<series>/SRC/`
        // (copied into newly created projects alongside the chip zip) — never
        // surface `SRC` as an RTOS option.
        if (os.name.toUpperCase() === 'SRC') continue;
        const chips: TemplateChip[] = [];
        let files: fs.Dirent[];
        try {
          files = fs.readdirSync(path.join(seriesDir, os.name), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.isFile() || !f.name.toLowerCase().endsWith('.zip')) continue;
          // -flash.json / -targetProcessor.json are metadata, not templates
          if (/-flash\.json$|-targetProcessor\.json$/i.test(f.name)) continue;
          chips.push({
            series: series.name,
            os: os.name,
            chip: f.name.replace(/\.zip$/i, ''),
            zipPath: path.join(seriesDir, os.name, f.name),
          });
        }
        if (chips.length) {
          const list = osMap.get(os.name) ?? [];
          osMap.set(os.name, list.concat(chips));
        }
      }
      if (osMap.size) out.series.set(series.name, osMap);
    }
  }
  return out;
}

export interface CreateProjectOptions {
  /** new project display name (and folder name) */
  projectName: string;
  /** parent folder — the project folder is created inside it */
  parentDir: string;
  /** artifact type: exe = application project, lib = static library */
  artifactType: 'exe' | 'lib';
}

export interface CreateProjectResult {
  projectRoot: string;
  /** display name renameProject actually applied */
  finalName: string;
  /** artifact type actually written into .cproject ('lib' only when the
   *  static-library flip succeeded; falls back to 'exe' with `warning` when
   *  .cproject could not be rewritten) */
  artifactType: 'exe' | 'lib';
  /** set when static-lib conversion or final rename failed — the project is
   *  created and usable under `finalName` / `artifactType` */
  warning?: string;
}

/** Windows strips trailing dots/spaces from path segments and reserves DOS
 *  device names: Node checks/creates literal "Blink." while PowerShell's
 *  Expand-Archive normalizes it to existing "Blink", overwriting user files
 *  (2026-12-09 review P1-1). Exported so the wizard shares the exact rule. */
export function isUnsafeWinSegment(seg: string): boolean {
  return /^\.+$/.test(seg) || /[. ]$/.test(seg) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(seg);
}

/** Shared project-name predicate used by both core creation and the VS Code
 *  New Project wizard (first-step validation parity, P3-1). */
export function isValidProjectName(raw: string): boolean {
  const name = raw.trim();
  return !!name && !/[\\/:*?"<>|\s]/.test(name) && !/[$`'"&;=]/.test(name) && !isUnsafeWinSegment(name);
}

function findUnsafeWinParentSegment(parentDir: string): string | undefined {
  let rest = parentDir;
  if (/^[A-Za-z]:/.test(rest)) rest = rest.slice(2);
  else if (/^(?:\\\\|\/\/)/.test(rest)) rest = rest.replace(/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/, '');
  for (const seg of rest.split(/[\\/]+/)) {
    if (!seg || seg === '.' || seg === '..') continue;
    if (isUnsafeWinSegment(seg)) return seg;
  }
  return undefined;
}

/**
 * Create a project from an SDK template zip — MRS2 confirmCreateProject
 * sequence: extract zip into <parentDir>/<projectName>, write an empty
 * <projectName>.wvproj, then renameProject from the template's display
 * name to the requested one (renames .launch/.wvproj and rewrites
 * .template Target Path, never moves the folder).
 */
/**
 * Normalize the typed parent-folder input: trim trailing separators EXCEPT
 * on a drive root — "C:" alone must become "C:\", because path.resolve("C:")
 * resolves to THAT DRIVE'S CURRENT DIRECTORY and the project would land
 * somewhere else entirely.
 */
export function normalizeParentDirInput(raw: string): string {
  const v = raw.trim();
  // one branch covers every drive-root shape: "C:", "C:\", "C:/", "C:\\", "C://"
  if (/^[A-Za-z]:[\\/]*$/.test(v)) return v.slice(0, 2) + '\\';
  // "/" (POSIX root) or a UNC share root would otherwise lose its trailing
  // separator and be mistaken for a cancelled pick — keep the root itself
  if (v && /^[\\/]+$/.test(v)) return path.parse(v).root;
  if (v && path.parse(v).root === v) return v;
  const cleaned = v.replace(/[\\/]+$/, '').trim();
  if (/^[A-Za-z]:$/.test(cleaned)) return cleaned + '\\';
  return cleaned;
}

/**
 * POSIX template extraction: system `unzip` first (macOS ships it; most
 * distros have it), falling back to `bsdtar` (macOS's native tar reads zip;
 * libarchive-based Linux builds too — GNU tar does NOT). Windows keeps its
 * inline Expand-Archive path in createProjectFromTemplate, byte-identical
 * to 0.2.x. Pure argv arrays — no shell string is ever composed.
 */
export function extractZipArchivePosix(zip: string, dest: string): void {
  try {
    execFileSync('unzip', ['-o', zip, '-d', dest], { stdio: 'pipe', timeout: 120000 });
    return;
  } catch (e) {
    // ENOENT = the tool is not installed — fall through to bsdtar. Any other
    // failure (broken zip etc.) is real and reported immediately.
    if ((e as { code?: string }).code !== 'ENOENT') {
      throw new Error(`unzip failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    execFileSync('bsdtar', ['-xf', zip, '-C', dest], { stdio: 'pipe', timeout: 120000 });
    return;
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') {
      throw new Error(`bsdtar failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error('no unzip tool available (both unzip and bsdtar missing) — install "unzip" and retry');
}

/** Resolve the MRS 3.2.0+ deduplicated shared `SRC/` directory for a template
 *  zip (`<SDK>/<ARCH>/<SERIES>/SRC`, with MRS 3.2.0's `CH32V203CCT.zip` ->
 *  `CH32V205/SRC` override). Requires an exact-case `'SRC'` entry (never
 *  matches a lowercase `src/` folder on case-insensitive Windows/macOS) and,
 *  when `expectedSeries` is supplied, verifies the zip sits under that series
 *  folder. Returns undefined on classic <= 3.1.0 SDKs where no `SRC` exists. */
export function templateSharedSrcDir(zipPath: string, expectedSeries?: string): string | undefined {
  const absZip = path.resolve(zipPath);
  const seriesDir = path.dirname(path.dirname(absZip));
  if (expectedSeries && path.basename(seriesDir).toLowerCase() !== expectedSeries.trim().toLowerCase()) {
    return undefined;
  }
  const hasExactSrcDir = (parent: string): string | undefined => {
    try {
      const entries = fs.readdirSync(parent, { withFileTypes: true });
      const hit = entries.find((e) => e.name === 'SRC' && e.isDirectory());
      return hit ? path.join(parent, hit.name) : undefined;
    } catch {
      return undefined;
    }
  };
  // MRS 3.2.0's CH32V203/CCT chip ships its shared sources exclusively in the
  // sibling CH32V205/SRC directory (no fallback to CH32V203/SRC, matching real
  // MRS 3.2.0's mrs-team.mrs-vscode extension — R20-P3-23).
  if (
    path.basename(absZip).toLowerCase() === 'ch32v203cct.zip' &&
    path.basename(seriesDir).toLowerCase() === 'ch32v203'
  ) {
    return hasExactSrcDir(path.resolve(absZip, '../../../CH32V205'));
  }
  return hasExactSrcDir(seriesDir);
}

/** Check whether an extracted template project already contains startup/core
 *  sources (self-contained MRS 3.0.0/classic templates, RTOS templates, or ARM
 *  templates like CH563/CH579), so missing shared `<series>/SRC` warnings only
 *  fire for genuinely deduplicated templates lacking their shared sources
 *  (R22-P3-7, R22-nit-8). */
function hasProjectStartupOrCore(dir: string, depth = 0): boolean {
  if (depth > 3) return false;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const low = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (low === 'core' || low === 'startup' || low === 'rvmsis' || low === 'cmsis' || (depth === 0 && low === 'src')) {
          return true;
        }
        if (!low.startsWith('.') && hasProjectStartupOrCore(path.join(dir, entry.name), depth + 1)) {
          return true;
        }
      } else if (entry.isFile()) {
        if (low.endsWith('.s') || low.endsWith('.asm') || low.includes('startup')) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/** Recursively copy files from `srcDir` into `dstDir` ONLY where the target
 *  file does not already exist (chip-specific files extracted from the
 *  template zip take precedence over series-wide `SRC/` files, matching
 *  MRS 3.2.0's `copyFolder(SRC) + decompress(zip)` semantics without hitting
 *  .NET ZipFile.ExtractToDirectory overwrite conflicts). */
function copyMissingTree(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyMissingTree(src, dst);
    } else if (entry.isFile()) {
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
      }
    }
  }
}

export function createProjectFromTemplate(template: TemplateChip, opts: CreateProjectOptions): CreateProjectResult {
  const name = opts.projectName.trim();
  // PowerShell metacharacters are rejected in addition to filesystem-illegal
  // ones: the name is interpolated into the Expand-Archive -Command string,
  // where `$`, backtick and quotes would be evaluated or break quoting.
  // `& ; =` are the makefile/artifact-identity hazards the generator refuses
  // later (artifactName defaults to ${ProjName}), so the rename inside the
  // template flow must reject them HERE — the wizard alone is not a guard
  // for programmatic callers. Whitespace too — renameProject rejects it, and
  // letting a spaced name through would fail creation halfway. Trailing dots,
  // pure-dot names and DOS reserved device names are refused so Win32 path
  // normalization in Expand-Archive can never alias an existing folder.
  if (!isValidProjectName(name)) {
    throw new Error(`Invalid project name "${opts.projectName}"`);
  }
  const rawParent = opts.parentDir.trim();
  if (process.platform === 'win32') {
    const badSeg = findUnsafeWinParentSegment(rawParent);
    if (badSeg) {
      throw new Error(`Invalid parent directory "${opts.parentDir}" (unsafe Windows path segment "${badSeg}")`);
    }
  }
  const parent = path.resolve(rawParent);
  const projectRoot = path.resolve(parent, name);
  // containment: the name is user input — prove the target stays inside
  // the chosen parent folder before touching the disk. path.relative is
  // the strict test: a `parent + sep` prefix check fails on a filesystem
  // ROOT ("D:\", "/") because the root already ends in a separator and the
  // doubled separator matches no normal child path — typing a bare drive
  // root in the wizard location box used to report "Invalid project name"
  // for a perfectly legal child (review P3)
  if (!isInsideParent(parent, projectRoot)) {
    throw new Error(`Invalid project name "${opts.projectName}"`);
  }
  if (fs.existsSync(projectRoot)) {
    throw new Error(`"${projectRoot}" already exists`);
  }
  // extract (PowerShell Expand-Archive ships with Windows; the template
  // zip layout is a plain project folder). Both paths go in as PowerShell
  // SINGLE-quoted literals ('' escapes an inner quote): inside double quotes
  // PowerShell would expand `$vars` and eat backticks in user-typed folder
  // names, silently extracting to a different location
  const zip = path.resolve(template.zipPath);
  // validate the template BEFORE creating anything: a missing zip used to
  // leave an empty project folder behind and every retry then hit
  // "already exists"
  if (!fs.existsSync(zip)) throw new Error(`Template zip not found: ${zip}`);
  fs.mkdirSync(projectRoot, { recursive: true });
  if (process.platform !== 'win32') {
    // POSIX: system unzip (macOS ships it; most distros have it), bsdtar as
    // the fallback — see extractZipArchivePosix. The half-extracted folder
    // would block every retry ("already exists") just like on Windows.
    try {
      extractZipArchivePosix(zip, projectRoot);
    } catch (e) {
      try {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      } catch {
        // keep the partial dir rather than masking the extraction error
      }
      throw new Error(`Template extraction failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    const psLit = (s: string) => {
      // PowerShell's tokenizer also accepts curly quotes as string
      // delimiters and the '' escape does not cover them — refuse such
      // paths instead of silently quoting a different file (code-review H1)
      if (/[\u2018\u2019\u201A\u201B]/.test(s)) {
        throw new Error('path contains a character PowerShell treats as a string delimiter: ' + s);
      }
      return `'${s.replace(/'/g, "''")}'`;
    };
    try {
      // Pin to Windows PowerShell 5.1 with a sanitized PSModulePath (Codex P1-2)
      // and extract via .NET's ZipFile.ExtractToDirectory rather than
      // Expand-Archive -DestinationPath: PowerShell's Expand-Archive treats `[`
      // in an existing destination or parent path as a wildcard pattern and fails
      // on valid Windows names like `[App]` or `x[y` (R15-P3-11). ZipFile uses
      // pure literal OS paths and tolerates the pre-created empty projectRoot.
      const sysRoot = process.env['SystemRoot'] || process.env['SYSTEMROOT'] || 'C:\\Windows';
      const psExeCandidate = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const psExe = fs.existsSync(psExeCandidate) ? psExeCandidate : 'powershell.exe';
      const ps51Modules = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
      const cleanEnv: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (k.toLowerCase() === 'psmodulepath') continue;
        cleanEnv[k] = v;
      }
      cleanEnv['PSModulePath'] = ps51Modules;
      execFileSync(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop; [System.IO.Compression.ZipFile]::ExtractToDirectory(${psLit(zip)}, ${psLit(projectRoot)}) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`,
        ],
        { stdio: 'pipe', timeout: 120000, env: cleanEnv }
      );
    } catch (e) {
      // the half-extracted folder would block every retry ("already exists")
      // and never shows up in the project tree — best-effort remove it
      try {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      } catch {
        // keep the partial dir rather than masking the extraction error
      }
      throw new Error(`Template extraction failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // MRS 3.2.0+ deduplicated SDK templates: supplement extracted chip files with
  // any missing files from `<series>/SRC/` (Core/, Debug/, Peripheral/src/,
  // Startup/, etc.) while preserving chip-specific files from the zip (e.g.
  // Ld/Link.ld, Peripheral/inc/ch32v30x.h).
  const sharedSrc = templateSharedSrcDir(zip, template.series);
  let sharedSrcWarning: string | undefined;
  if (sharedSrc) {
    try {
      copyMissingTree(sharedSrc, projectRoot);
    } catch (e) {
      try {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      } catch {
        // keep partial dir rather than masking copy error
      }
      throw new Error(`Template shared SRC copy failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    // R22-P3-7 / R22-nit-8: only warn when the zip lives in a real SDK series
    // folder (`<series>/<os>/<chip>.zip`) AND the extracted template genuinely
    // lacks startup/core sources (i.e. deduplicated template on an incomplete
    // SDK). Self-contained classic templates (e.g. MRS 3.0.0 CH32V203CCT.zip)
    // and ARM templates already carry Startup/Core and stay silent.
    const seriesDir = path.dirname(path.dirname(zip));
    const seriesName = path.basename(seriesDir);
    const inMatchingSeries =
      Boolean(template.series?.trim()) && seriesName.toLowerCase() === template.series.trim().toLowerCase();
    if (inMatchingSeries && !hasProjectStartupOrCore(projectRoot)) {
      const expectedSrcLabel =
        path.basename(zip).toLowerCase() === 'ch32v203cct.zip' && seriesName.toLowerCase() === 'ch32v203'
          ? 'CH32V205/SRC'
          : `${seriesName}/SRC`;
      sharedSrcWarning =
        `SDK shared source directory ${expectedSrcLabel} was not found — created project without series shared sources (Core/Debug/Peripheral/Startup)`;
    }
  }

  // static-library creation (MRS2 createStaticLib semantics): flip the
  // template's exe build identity to a static library — makefile.ts then
  // emits the archive (ar) recipe and skips the hex/bin/lst/size post
  // steps. Artifact extension flips to CDT's static-lib default "a".
  // Non-fatal: the project is created and usable either way, and the
  // properties page (Build Artifact) can switch the type later.
  let actualArtifactType: 'exe' | 'lib' = 'exe';
  let libWarning: string | undefined;
  if (opts.artifactType === 'lib') {
    let cp: Cproject;
    try {
      cp = Cproject.load(projectRoot);
    } catch (e) {
      // missing or unparsable .cproject means there is NO usable executable
      // project on disk either — clean up the partial folder and fail clearly
      // rather than falsely claiming "kept as executable" (2026-12-10 P3-3)
      try {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      } catch {
        // keep the partial dir rather than masking the load error
      }
      throw new Error(`Template is not a valid MRS project (.cproject unreadable: ${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      cp.setBuildIdentity({ artifactType: 'staticLib', artifactExtension: 'a' });
      cp.save();
      actualArtifactType = 'lib';
    } catch (e) {
      // .cproject loaded cleanly as an executable project, but flipping it to
      // staticLib failed — keep the valid exe project and report actual type
      libWarning = `static-library conversion failed (${e instanceof Error ? e.message : String(e)}) — project was kept as executable ("exe")`;
    }
  }

  // (round30 P2) snapshot the extracted template BEFORE any creation step
  // mutates it: the fresh <name>.wvproj marker below and the launch
  // pre-rename are BOTH steps the failure path must undo — a snapshot taken
  // after them would "restore" the mixed state (pre-renamed launch + two
  // .wvproj markers) instead of the template's original file set.
  // (review L1) a corrupt/third-party zip without a .project must not leave
  // the extracted folder behind blocking every retry ("already exists") —
  // clean it up and report clearly, same shape as extraction failure
  let snapshot: {
    launches: Array<{ name: string; data: Buffer }>;
    project: Buffer;
    wvprojs: Array<{ name: string; data: Buffer }>;
    template: Buffer | undefined;
  };
  try {
    snapshot = {
      launches: fs
        .readdirSync(projectRoot)
        .filter((f) => f.toLowerCase().endsWith('.launch'))
        .map((f) => ({ name: f, data: fs.readFileSync(path.join(projectRoot, f)) })),
      project: fs.readFileSync(path.join(projectRoot, '.project')),
      wvprojs: fs
        .readdirSync(projectRoot)
        .filter((f) => f.toLowerCase().endsWith('.wvproj'))
        .map((f) => ({ name: f, data: fs.readFileSync(path.join(projectRoot, f)) })),
      template: fs.existsSync(path.join(projectRoot, '.template')) ? fs.readFileSync(path.join(projectRoot, '.template')) : undefined,
    };
  } catch (e) {
    try {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    } catch {
      // keep the partial dir rather than masking the snapshot error
    }
    throw new Error(`Template is not a valid MRS project (${e instanceof Error ? e.message : String(e)})`);
  }

  // ONE restore routine for every failure that mutated the extracted
  // template: drop launch/marker files creation added (the pre-renamed
  // launch, the fresh marker) and rewrite every snapshotted file.
  const restoreSnapshot = (): void => {
    const keepL = new Set(snapshot.launches.map((l) => l.name.toLowerCase()));
    const keepW = new Set(snapshot.wvprojs.map((w) => w.name.toLowerCase()));
    for (const f of fs.readdirSync(projectRoot)) {
      const low = f.toLowerCase();
      const added = (low.endsWith('.launch') && !keepL.has(low)) || (low.endsWith('.wvproj') && !keepW.has(low));
      if (added) fs.rmSync(path.join(projectRoot, f), { force: true });
    }
    for (const l of snapshot.launches) fs.writeFileSync(path.join(projectRoot, l.name), l.data);
    fs.writeFileSync(path.join(projectRoot, '.project'), snapshot.project);
    for (const w of snapshot.wvprojs) fs.writeFileSync(path.join(projectRoot, w.name), w.data);
    if (snapshot.template !== undefined) fs.writeFileSync(path.join(projectRoot, '.template'), snapshot.template);
  };

  // (round16 P3 #54) the marker write and the launch pre-rename mutate the
  // extracted template OUTSIDE the rename guard below. A transient EPERM
  // (AV scanner / indexer holding a just-extracted file) used to escape with
  // a HALF-CREATED folder — .project/.cproject/.template plus the new marker
  // and an un-renamed template launch — and every retry then failed with
  // "already exists". Both steps now share the failure cleanup: restore the
  // snapshot and remove the folder this call created so a retry extracts
  // cleanly.
  let oldName: string | undefined;
  try {
    // MRS2: an empty <name>.wvproj marks the project (content gets rebuilt
    // by the IDE on open)
    fs.writeFileSync(path.join(projectRoot, `${name}.wvproj`), '', 'utf-8');

    // the template display name drives the launch migration: the launch named
    // after the TEMPLATE follows the project rename; user-named launches keep
    // their filenames. NEVER rename an arbitrary first launch when several
    // exist — a multi-launch template would clobber a user launch (round28
    // P2-2). Real MRS zips ship the launch as a bare ".launch" (no basename).
    oldName = readProjectDisplayName(projectRoot);
    const launches = fs.readdirSync(projectRoot).filter((f) => f.toLowerCase().endsWith('.launch'));
    const namedLaunch = oldName ? launches.find((f) => f.toLowerCase() === `${oldName!.toLowerCase()}.launch`) : undefined;
    const bareLaunch = launches.find((f) => f.toLowerCase() === '.launch');
    const singleLaunch = launches.length === 1 ? launches[0] : undefined;
    const preRename = namedLaunch ?? bareLaunch ?? singleLaunch; // template-named, then MRS's bare marker, then unambiguous single
    if (preRename && preRename.toLowerCase() !== `${name.toLowerCase()}.launch`) {
      // (round29 P2) a launch already carrying the requested name must NEVER be
      // overwritten by the template launch — fs.renameSync replaces the target
      // on Windows. Pick a unique fallback name ("Name-template",
      // "Name-template-2", …) instead: both launches survive and renameProject
      // migrates every launch's attrs anyway, so nothing is lost.
      let preTarget = `${name}.launch`;
      if (launches.some((f) => f.toLowerCase() === preTarget.toLowerCase())) {
        let k = 1;
        do {
          preTarget = `${name}-template${k > 1 ? '-' + k : ''}.launch`;
          k++;
        } while (launches.some((f) => f.toLowerCase() === preTarget.toLowerCase()));
      }
      fs.renameSync(path.join(projectRoot, preRename), path.join(projectRoot, preTarget));
    }
  } catch (e) {
    let cleaned = false;
    try {
      restoreSnapshot();
      // the folder did not exist before this call — remove it entirely so a
      // retry is not blocked by "already exists"
      fs.rmSync(projectRoot, { recursive: true, force: true });
      cleaned = true;
    } catch {
      // best effort — the error below names the manual cleanup
    }
    throw new Error(
      `project creation failed (${e instanceof Error ? e.message : String(e)})` +
        (cleaned
          ? ' — the partially created folder was removed; retry'
          : ' — restoring the extracted template also failed; delete the folder and retry')
    );
  }

  // rename from the template display name to the requested one
  if (oldName && oldName !== name) {
    // (round29 P3-1 / round30 P2) the snapshot above was taken BEFORE the
    // fresh marker write and the launch pre-rename — the catch below can
    // therefore undo BOTH creation steps as well as the rename itself, and
    // the created project stays fully consistent under the template display
    // name; nothing needs manual repair.
    try {
      renameProject(projectRoot, name);
    } catch (e) {
      // restore the extracted template state exactly (shared routine — the
      // same one the marker/pre-rename cleanup uses)
      try {
        restoreSnapshot();
      } catch {
        // best effort — the warning below still reports the failure
      }
      const actual = readProjectDisplayName(projectRoot) ?? oldName ?? name;
      // real MRS template zips carry NO .wvproj — the fresh marker was ours,
      // and the restore correctly removed it. But a project without ANY
      // marker fails the three-file contract (the project store skips the
      // folder, MRS2 refuses to open it) — write one back under the
      // RESTORED display name so the rolled-back project stays legal and
      // openable (review M1)
      if (snapshot.wvprojs.length === 0) {
        try {
          fs.writeFileSync(path.join(projectRoot, `${actual}.wvproj`), '', 'utf-8');
        } catch {
          // best effort — the warning below still reports the failure
        }
      }
      const renameWarn = `project rename failed (${e instanceof Error ? e.message : String(e)}) — files were restored to the pre-rename state; the project is created as "${actual}" instead of "${name}"`;
      const combinedWarn = [sharedSrcWarning, libWarning, renameWarn].filter(Boolean).join('; ');
      return {
        projectRoot,
        finalName: actual,
        artifactType: actualArtifactType,
        warning: combinedWarn,
      };
    }
  }
  const combinedWarn = [sharedSrcWarning, libWarning].filter(Boolean).join('; ');
  return combinedWarn
    ? { projectRoot, finalName: name, artifactType: actualArtifactType, warning: combinedWarn }
    : { projectRoot, finalName: name, artifactType: actualArtifactType };
}

/** the template's .project display name (undefined when unparsable) */
function readProjectDisplayName(projectRoot: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(projectRoot, '.project'), 'utf-8');
    return (raw.match(/<name>([^<]*)<\/name>/) || [])[1];
  } catch {
    return undefined;
  }
}

/**
 * Strict child-of test via path.relative: `child === parent` and anything
 * outside (escape or a different root) refuse. Works for a filesystem ROOT
 * parent ("D:\", "/") where a `parent + sep` prefix test cannot. ONLY a
 * genuine parent segment escapes: `rel === ".."` or a `..` FOLLOWED BY a
 * separator — a child merely NAMED "..Blink" is a legal directory name and
 * must pass (review round2 P3: startsWith('..') also swallowed it).
 */
export function isInsideParent(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return false;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith(`../`)) return false;
  return true;
}
