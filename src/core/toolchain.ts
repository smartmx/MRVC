/**
 * Locate build tools inside a MounRiver installation and resolve the RISC-V
 * toolchain component from the WCH sub_manifest.json.
 *
 * Two shapes are supported:
 *   IDE install (kind 'ide')       — MRS2/MRS3, same layout on every OS:
 *     Windows  <root>/resources/app/resources/win32   launcher "MounRiver Studio <N>.exe"
 *     Linux    <root>/resources/app/resources/linux   launcher "mounriver-studio <n>" (root or bin/)
 *     macOS    <root(.app)>/Contents/Resources/app/resources/darwin
 *              launcher <root>/Contents/MacOS/Electron (generation comes from product.json)
 *   standalone toolchain (kind 'toolchain') — an unpacked MRS_Toolchain_* package:
 *     <root>/Toolchain/sub_manifest.json + <root>/OpenOCD/…, no IDE, no bundled
 *     make (the system make from PATH is used). These packages are the
 *     MRS2-generation toolchains (GCC8 riscv-none-embed / GCC12+ riscv-wch-elf).
 *
 * The sub_manifest.json schema and the relative component layout are identical
 * across OSes and shapes; executable names lose their .exe suffix outside
 * Windows. Pure Node — no vscode imports.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { foldPathOnPlatform } from './cproject';

/**
 * Test seam: the host platform this module's DETECTION logic reasons about
 * (launcher names, resources layer, conventional locations, arch gate). It is
 * process.platform everywhere in production; the tests point it at linux /
 * darwin to exercise those layouts from any host. Real EXECUTION gates
 * (tasks.ts's bash launch, the wlink bridge) keep reading process.platform —
 * they must follow the machine that actually runs the code.
 */
let hostPlatform: NodeJS.Platform = process.platform;
export function setHostPlatformForTests(p: NodeJS.Platform): void {
  hostPlatform = p;
}
export function host(): NodeJS.Platform {
  return hostPlatform;
}

export interface ToolchainInfo {
  name: string; // GCC8 | GCC12 | GCC15
  dir: string; // absolute component dir
  compilerC: string; // e.g. riscv-wch-elf-gcc
  compilerCpp: string;
  linkerC: string;
  linkerCpp: string;
  debugger: string;
  objcopy: string;
  objdump: string;
  size: string;
  prefix: string;
}

/** which MounRiver generation an install is; "unknown" = the layout checked
 *  out but no branding/version marker could be read (still usable) */
export type MrsFlavor = 'mrs2' | 'mrs3' | 'unknown';

/** Installation layout family:
 *  - 'classic': MRS 2.x and MRS 3.0–3.1.0 (IDE launcher at <root>, components
 *    and others together under <root>/resources/app/resources/<layer>, tools
 *    nested under components/WCH/Others/)
 *  - 'mrs3.2': MRS 3.2.0+ (Windows splits <root>/IDE + <root>/MRSResources via
 *    IDE/registry.json; components/WCH/ flattens LinkUtility, ISPTool,
 *    CommunicationLib, Firmware_Link, WCHToolKit, WCHGUIDesigner, WCHTouchKeyTool) */
export type MrsLayout = 'classic' | 'mrs3.2';

/** Logical WCH component keys that moved between MRS <= 3.1.0 and MRS 3.2.0+ */
export type WchComponentKey =
  | 'CommunicationLib'
  | 'Firmware_Link'
  | 'LinkUtility'
  | 'ISPTool'
  | 'WCHTouchKeyTool'
  | 'WCHGUIDesigner'
  | 'WCHToolKit'
  | 'SDK'
  | 'OpenOCD'
  | 'SVD';

export interface MrsInstall {
  root: string; // install root (.../MounRiver_Studio2, .../MounRiver_Studio3, an .app bundle, a toolchain dir)
  /** Directory containing the IDE launcher executable and `resources/app`
   *  (equals `root` on classic 2.x / 3.0–3.1.0 & POSIX; `<root>/IDE` on
   *  Windows MRS 3.2.0+ split installs). Omitted only on legacy synthetic stubs
   *  — callers fall back to `install.ideRoot ?? install.root`. */
  ideRoot?: string;
  /** The base directory holding `components/WCH/...`:
   *  - classic IDE: `<root>/resources/app/resources/<win32|linux|darwin>`
   *    (macOS: `<root>.app/Contents/Resources/app/resources/darwin`)
   *  - MRS 3.2.0+ Windows split IDE: `<external_resources_path>` (typically
   *    `<root>/MRSResources`, read from `IDE/registry.json`)
   *  - standalone toolchain: `<root>` itself */
  resourcesDir: string;
  /** The IDE's platform resources layer `<appDir>/resources/<win32|linux|darwin>`
   *  where `others/` lives (Make, HexBinStudio, LinkDrv, DemoLib). Equals
   *  `resourcesDir` on classic / POSIX / standalone installs, and points at
   *  `<ideRoot>/resources/app/resources/<layer>` on MRS 3.2.0+ Windows split
   *  installs. Callers should read via `appResourcesDirOf(install)`. */
  appResourcesDir?: string;
  /** 'ide' = a MounRiver Studio installation; 'toolchain' = standalone */
  kind: 'ide' | 'toolchain';
  components: string; // .../components/WCH (ide) or <root> (toolchain)
  makeBin: string; // bundled make's dir ('' for a standalone root — system make)
  openocdExe: string;
  openocdCfg: string; // wch-riscv.cfg next to openocd
  linkUtilityExe: string; // '' outside Windows (the GUI tool is Windows-only)
  toolchains: ToolchainInfo[];
  flavor: MrsFlavor;
  /** branding for messages/logs, e.g. "MounRiver Studio 3" */
  label: string;
  /** exact IDE version detected from `extensions/mrs-team.mrs-vscode/update/version.txt`
   *  (e.g. "3.2.0", "3.1.0", "2.5.0"), falling back to `product.json` `mrsVersion` */
  mrsVersion?: string;
  /** detected installation layout ('classic' for <= 3.1.0, 'mrs3.2' for >= 3.2.0) */
  layout?: MrsLayout;
}

/** label for a standalone toolchain root (no product.json to brand it) */
export const STANDALONE_LABEL = 'MRS Toolchain (standalone)';

/** conventional Windows install locations, per generation (root and the win32
 *  dir). The schema defaults are EMPTY — a package.json default cannot vary by
 *  platform, so the per-OS lists come from conventionalInstalls() at runtime;
 *  these constants stay the Windows lists (the platform every 0.2.x user has).
 *  C: first (the 0.2.4-era convention), D: appended (0.3.6 — installs on a
 *  second drive; when both exist the FIRST hit wins, i.e. C: keeps precedence). */
export const MRS2_DEFAULT_PATHS = [
  'C:\\MounRiver\\MounRiver_Studio2',
  'C:\\MounRiver\\MounRiver_Studio2\\resources\\app\\resources\\win32',
  'D:\\MounRiver\\MounRiver_Studio2',
  'D:\\MounRiver\\MounRiver_Studio2\\resources\\app\\resources\\win32',
];
export const MRS3_DEFAULT_PATHS = [
  'C:\\MounRiver\\MounRiver_Studio3',
  'C:\\MounRiver\\MounRiver_Studio3\\resources\\app\\resources\\win32',
  'D:\\MounRiver\\MounRiver_Studio3',
  'D:\\MounRiver\\MounRiver_Studio3\\resources\\app\\resources\\win32',
];

/**
 * Per-platform conventional IDE locations, probed when the settings are empty:
 *   Windows — the C:\ and D:\MounRiver\... roots (C: since 0.2.4, D: since 0.3.6)
 *   Linux   — the .deb's real prefix (/usr/share/MRS3/MRS-linux-x64); the
 *             tar.xz has no fixed location and the V2.x line ships no Linux IDE
 *   macOS   — /Applications (the arm64 .app)
 * A standalone toolchain root has no conventional location (users unpack it
 * wherever they like), so it is never probed implicitly.
 */
export function conventionalInstalls(): { mrs2: string[]; mrs3: string[] } {
  if (host() === 'win32') return { mrs2: MRS2_DEFAULT_PATHS, mrs3: MRS3_DEFAULT_PATHS };
  if (host() === 'darwin') return { mrs2: [], mrs3: ['/Applications/MounRiver Studio 3.app'] };
  return { mrs2: [], mrs3: ['/usr/share/MRS3/MRS-linux-x64'] };
}

/** '.exe' on Windows, '' elsewhere (POSIX binaries carry no suffix) */
export function platformSuffix(): string {
  return host() === 'win32' ? '.exe' : '';
}

/** the OS resources layer directory name under .../resources/app/resources/ */
export function platformLayerName(): 'win32' | 'linux' | 'darwin' {
  return host() === 'win32' ? 'win32' : host() === 'darwin' ? 'darwin' : 'linux';
}

/** canonical generation label — used in messages when no install of that
 *  generation exists to carry its own product.json branding (a wrong-field
 *  value must never put the other generation's name into such a message) */
export function flavorLabel(flavor: 'mrs2' | 'mrs3'): string {
  return flavor === 'mrs3' ? 'MounRiver Studio 3' : 'MounRiver Studio 2';
}

/** Strip trailing path separators (preserving bare root `/` or `C:\`). */
function stripTrailingSeps(p: string): string {
  const stripped = p.replace(/[\\/]+$/, '');
  return stripped || p;
}

/** a macOS root is accepted as the .app folder itself (with or without trailing
 *  slash — R20-P3-24) or its Contents dir */
function normalizeMacAppRoot(root: string): string | null {
  const clean = stripTrailingSeps(root);
  if (clean.toLowerCase().endsWith('.app')) return clean;
  const parent = stripTrailingSeps(path.dirname(clean));
  if (path.basename(clean).toLowerCase() === 'contents' && parent.toLowerCase().endsWith('.app')) return parent;
  return null;
}

/** where the OS resources layer and components root live for an install root
 *  (supporting both classic <=3.1.0 and MRS 3.2.0+ split IDE/MRSResources). */
interface PlatformLayout {
  root: string; // normalized top-level install root (macOS: .app path)
  ideRoot: string; // directory holding the IDE launcher & resources/app
  res: string; // base directory holding components/WCH (MRSResources on Win 3.2.0)
  appRes: string; // <appDir>/resources/<layer> where `others/` lives
  appDir: string; // <ideRoot>/resources/app (product.json & extensions live here)
  componentsWch: string; // resolved .../components/WCH directory
  splitLayout: boolean; // true for MRS 3.2.0+ split IDE/ + MRSResources/ layout
}

interface MrsRegistryJson {
  external_resources_path?: unknown;
  components_folder?: unknown;
  extension_folder?: unknown;
}

/** Strip a UTF-8 BOM left by Windows tools before JSON.parse (MRS config files
 *  such as registry.json / manifest.json may be written with one). */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Parse a semver-like MRS version string ("3.2.0", "3.1", "2.5.0-beta") into
 *  a numeric [major, minor, patch] triple, or null if unparsable. */
export function parseMrsVersion(version?: string): [number, number, number] | null {
  if (typeof version !== 'string') return null;
  const m = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : 0];
}

/** True when `version` parses and is >= (minMajor, minMinor, minPatch). */
export function isMrsVersionAtLeast(
  version: string | undefined,
  minMajor: number,
  minMinor: number,
  minPatch = 0
): boolean {
  const parsed = parseMrsVersion(version);
  if (!parsed) return false;
  if (parsed[0] !== minMajor) return parsed[0] > minMajor;
  if (parsed[1] !== minMinor) return parsed[1] > minMinor;
  return parsed[2] >= minPatch;
}

/** Return the directory whose `others/` subtree holds bundled Make,
 *  HexBinStudio, LinkDrv, etc. Works for both full MrsInstall objects and
 *  minimal test stubs that only set `resourcesDir`. */
export function appResourcesDirOf(install: Pick<MrsInstall, 'resourcesDir' | 'appResourcesDir'>): string {
  return install.appResourcesDir || install.resourcesDir;
}

/** Read `<ideRoot>/registry.json` (MRS 3.2.0+ Windows external resources
 *  pointer) and/or co-located `<parentRoot>/MRSResources` to locate the
 *  external components tree. */
function resolveSplitExternalResources(
  ideRoot: string,
  parentRoot?: string
): { resDir: string; componentsWch: string } | null {
  let compFolder = 'components';
  let regExtRoot: string | undefined;
  const regPath = path.join(ideRoot, 'registry.json');
  if (fs.existsSync(regPath)) {
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(regPath, 'utf-8'))) as MrsRegistryJson;
      if (typeof parsed?.components_folder === 'string' && parsed.components_folder.trim()) {
        compFolder = parsed.components_folder.trim();
      }
      if (typeof parsed?.external_resources_path === 'string' && parsed.external_resources_path.trim()) {
        const rawExt = parsed.external_resources_path.trim();
        regExtRoot = path.isAbsolute(rawExt) ? path.normalize(rawExt) : path.resolve(ideRoot, rawExt);
      }
    } catch {
      // malformed registry.json -> fall back to sibling MRSResources probe
    }
  }

  const checkExtRoot = (extRoot: string, cf: string): { resDir: string; componentsWch: string } | null => {
    const wch = path.join(extRoot, cf, 'WCH');
    if (fs.existsSync(path.join(wch, 'manifest.json'))) {
      return { resDir: extRoot, componentsWch: wch };
    }
    return null;
  };

  const siblingExtRoot = parentRoot ? path.join(parentRoot, 'MRSResources') : undefined;
  const siblingHit =
    siblingExtRoot
      ? checkExtRoot(siblingExtRoot, compFolder) ?? (compFolder !== 'components' ? checkExtRoot(siblingExtRoot, 'components') : null)
      : null;

  if (regExtRoot) {
    const regHit = checkExtRoot(regExtRoot, compFolder);
    if (regHit) {
      // When a user moves/copies an MRS 3.2.0 folder to another drive without
      // rewriting registry.json, prefer the co-located `<parentRoot>/MRSResources`
      // if registry.json still points outside `parentRoot`.
      if (siblingHit && parentRoot) {
        const pFold = foldPathOnPlatform(path.resolve(parentRoot));
        const rFold = foldPathOnPlatform(path.resolve(regExtRoot));
        const pSep = pFold.endsWith(path.sep) ? '' : path.sep;
        if (rFold !== pFold && !rFold.startsWith(pFold + pSep)) {
          return siblingHit;
        }
      }
      return regHit;
    }
  }

  return siblingHit;
}

function appDirForIdeRoot(ideRoot: string): string {
  return host() === 'darwin'
    ? path.join(ideRoot, 'Contents', 'Resources', 'app')
    : path.join(ideRoot, 'resources', 'app');
}

function locateLayout(inputRoot: string): PlatformLayout | null {
  // R20-nit-13: normalize trailing separators and mixed slashes so InstallInfo
  // fields (`root`, `ideRoot`, `resourcesDir`, `appResourcesDir`) carry
  // canonical spellings regardless of how the user typed the path.
  let root = path.resolve(inputRoot);
  if (host() === 'darwin') {
    const normalized = normalizeMacAppRoot(root);
    if (!normalized) {
      // Also allow macOS path pointing inside <app>/Contents/Resources/app/resources/darwin
      if (fs.existsSync(path.join(root, 'components', 'WCH', 'manifest.json'))) {
        const up = path.dirname(path.dirname(path.dirname(path.dirname(root))));
        const upRoot = normalizeMacAppRoot(up);
        if (upRoot) {
          const upAppDir = appDirForIdeRoot(upRoot);
          const upRes = path.join(upAppDir, 'resources', platformLayerName());
          const wch = path.join(upRes, 'components', 'WCH');
          if (fs.existsSync(path.join(wch, 'manifest.json'))) {
            return { root: upRoot, ideRoot: upRoot, res: upRes, appRes: upRes, appDir: upAppDir, componentsWch: wch, splitLayout: false };
          }
        }
      }
      return null;
    }
    root = normalized;
  }

  const appDir = appDirForIdeRoot(root);
  const appRes = path.join(appDir, 'resources', platformLayerName());
  const classicWch = path.join(appRes, 'components', 'WCH');

  // Shape B (split first): MRS 3.2.0+ top-level root (<root>/IDE + <root>/MRSResources
  // or IDE/registry.json). Checked BEFORE the classic shape: an in-place upgrade
  // may leave stale classic components under <root>/resources/... which must not
  // shadow the split tree.
  if (host() !== 'darwin') {
    const ideSub = path.join(root, 'IDE');
    const ideSubApp = appDirForIdeRoot(ideSub);
    if (fs.existsSync(ideSubApp) || fs.existsSync(path.join(ideSub, 'registry.json'))) {
      const ext = resolveSplitExternalResources(ideSub, root);
      if (ext) {
        return {
          root,
          ideRoot: ideSub,
          res: path.resolve(ext.resDir),
          appRes: path.join(ideSubApp, 'resources', platformLayerName()),
          appDir: ideSubApp,
          componentsWch: path.resolve(ext.componentsWch),
          splitLayout: true,
        };
      }
    }

    // Shape C: user pointed directly at <root>/IDE (contains registry.json or sits beside ../MRSResources)
    if (fs.existsSync(appDir) || fs.existsSync(path.join(root, 'registry.json'))) {
      const resolvedRoot = path.resolve(root);
      const parentCand = path.dirname(resolvedRoot);
      const isIdeDir = path.basename(resolvedRoot).toLowerCase() === 'ide';
      const ext = resolveSplitExternalResources(root, isIdeDir ? parentCand : undefined);
      if (ext) {
        // A directory named IDE whose sibling holds the external resources is
        // always the IDE half of a top root — normalize to that top regardless
        // of where registry.json points, so every sub-path yields the same root.
        const normalizedTop = isIdeDir ? parentCand : root;
        return {
          root: normalizedTop,
          ideRoot: root,
          res: path.resolve(ext.resDir),
          appRes,
          appDir,
          componentsWch: path.resolve(ext.componentsWch),
          splitLayout: true,
        };
      }
    }
  }

  // Shape A: classic IDE root (MRS 2.x, MRS 3.0–3.1.0, Linux/macOS MRS 3.2.0)
  if (fs.existsSync(path.join(classicWch, 'manifest.json'))) {
    return { root, ideRoot: root, res: appRes, appRes, appDir, componentsWch: classicWch, splitLayout: false };
  }

  // Shape D: configured path already IS the resources layer dir (`resources/<layer>` or `MRSResources`)
  const directWch = path.join(root, 'components', 'WCH');
  const hasDirectWch = fs.existsSync(path.join(directWch, 'manifest.json'));
  if (hasDirectWch) {
    // D1: classic 4-hop climb (<install>/resources/app/resources/<layer>)
    const up = path.dirname(path.dirname(path.dirname(path.dirname(root))));
    const upAppDir = appDirForIdeRoot(up);
    const upRes = path.join(upAppDir, 'resources', platformLayerName());
    const upWch = path.join(upRes, 'components', 'WCH');
    if (fs.existsSync(path.join(upWch, 'manifest.json'))) {
      const upRoot = host() === 'darwin' ? normalizeMacAppRoot(up) : up;
      if (upRoot) {
        return { root: upRoot, ideRoot: upRoot, res: upRes, appRes: upRes, appDir: upAppDir, componentsWch: upWch, splitLayout: false };
      }
    }
  }
  // D2: MRS 3.2.0+ `<install>/MRSResources` with sibling `<install>/IDE`
  // (also when registry.json's components_folder is non-default, so the
  //  default `components/WCH/manifest.json` probe above did not match)
  if (host() !== 'darwin') {
    const up1 = path.dirname(path.resolve(root));
    const ideSibling = path.join(up1, 'IDE');
    const ideSiblingApp = appDirForIdeRoot(ideSibling);
    const rootBase = path.basename(path.resolve(root)).toLowerCase();
    const siblingHasRegistry = fs.existsSync(path.join(ideSibling, 'registry.json'));
    if (fs.existsSync(ideSiblingApp) && (siblingHasRegistry || rootBase === 'mrsresources' || hasDirectWch)) {
      const ext = resolveSplitExternalResources(ideSibling, up1);
      if (ext && foldPathOnPlatform(path.resolve(ext.resDir)) === foldPathOnPlatform(path.resolve(root))) {
        return {
          root: up1,
          ideRoot: ideSibling,
          res: root,
          appRes: path.join(ideSiblingApp, 'resources', platformLayerName()),
          appDir: ideSiblingApp,
          componentsWch: ext.componentsWch,
          splitLayout: true,
        };
      }
    }
  }

  // Shape E: user pointed directly at `<install>/IDE/resources/app/resources/<layer>`
  if (host() !== 'darwin' && path.basename(path.resolve(root)).toLowerCase() === platformLayerName()) {
    const up4 = path.dirname(path.dirname(path.dirname(path.dirname(path.resolve(root)))));
    if (fs.existsSync(path.join(up4, 'registry.json')) || path.basename(up4).toLowerCase() === 'ide') {
      const parentCand = path.dirname(up4);
      const isIdeDir = path.basename(up4).toLowerCase() === 'ide';
      const ext = resolveSplitExternalResources(up4, isIdeDir ? parentCand : undefined);
      if (ext) {
        const up4App = appDirForIdeRoot(up4);
        const normalizedTop = isIdeDir ? parentCand : up4;
        return {
          root: normalizedTop,
          ideRoot: up4,
          res: ext.resDir,
          appRes: path.join(up4App, 'resources', platformLayerName()),
          appDir: up4App,
          componentsWch: ext.componentsWch,
          splitLayout: true,
        };
      }
    }
  }

  return null;
}

/** Check whether `requested` resolves to the exact same normalized install root
 *  as `installRoot` (accepts classic `<root>/resources/app/resources/<layer>`
 *  and MRS 3.2.0 `<root>/IDE`, `<root>/MRSResources`, `<root>/IDE/resources/...`). */
export function resolvesToInstallRoot(requested: string, installRoot: string): boolean {
  const reqF = foldPathOnPlatform(path.resolve(requested));
  const rootF = foldPathOnPlatform(path.resolve(installRoot));
  if (reqF === rootF) return true;
  const layout = locateLayout(requested);
  if (!layout) return false;
  return foldPathOnPlatform(path.resolve(layout.root)) === rootF;
}

function readRootNames(root: string): string[] | null {
  try {
    return fs.readdirSync(root);
  } catch {
    return null;
  }
}

/**
 * The generation's launcher program, per host OS (relative to the root):
 *   Windows  "MounRiver Studio <N>.exe" in the root
 *   Linux    "mounriver-studio <n>" in the root or bin/ (the .deb ships bin/)
 *   macOS    Contents/MacOS/Electron — the same Electron stub for both
 *            generations, so on macOS the generation can only come from
 *            product.json (always present in a real bundle; an unmarked tree
 *            passes the launcher step for either generation)
 */
export function launcherFileNames(gen: 'mrs2' | 'mrs3'): string[] {
  if (host() === 'darwin') return [path.join('Contents', 'MacOS', 'Electron')];
  if (host() === 'win32') return [gen === 'mrs3' ? 'MounRiver Studio 3.exe' : 'MounRiver Studio 2.exe'];
  const n = gen === 'mrs3' ? '3' : '2';
  return [`mounriver-studio ${n}`, path.join('bin', `mounriver-studio ${n}`)];
}

function hasLauncher(root: string, gen: 'mrs2' | 'mrs3'): boolean {
  const wanted = launcherFileNames(gen);
  if (host() === 'darwin') {
    return wanted.every((rel) => fs.existsSync(path.join(root, rel)));
  }
  const names = readRootNames(root);
  const rootHit = (n: string): boolean => !!names && names.some((f) => f.toLowerCase() === n.toLowerCase());
  if (wanted.some(rootHit)) return true;
  const binNames = readRootNames(path.join(root, 'bin'));
  const binBase = wanted[0];
  return !!binNames && binNames.some((f) => f.toLowerCase() === binBase.toLowerCase());
}

/**
 * The IDE launcher binary of an install, resolved to an absolute path —
 * '' for a toolchain-only install (there is no IDE to open) and '' when the
 * launcher is missing. Mirrors hasLauncher's matching, including the
 * case-insensitive root/bin fallback the Linux .deb layout needs; the
 * returned name may contain spaces ("mounriver-studio 2"), which spawn()
 * handles as a single argv[0].
 */
export function installLauncherPath(install: MrsInstall): string {
  if (install.kind !== 'ide') return '';
  const base = install.ideRoot || install.root;
  const gen = install.flavor === 'mrs3' ? 'mrs3' : 'mrs2';
  const wanted = launcherFileNames(gen);
  if (host() === 'darwin') return path.join(base, ...wanted);
  const rootHit = path.join(base, wanted[0]);
  if (fs.existsSync(rootHit)) return rootHit;
  const binHit = path.join(base, 'bin', wanted[0]);
  if (fs.existsSync(binHit)) return binHit;
  // case-insensitive fallback over the actual directory listings
  const binNames = readRootNames(path.join(base, 'bin'));
  const inBin = binNames?.find((f) => f.toLowerCase() === wanted[0].toLowerCase());
  if (inBin) return path.join(base, 'bin', inBin);
  const names = readRootNames(base);
  const inRoot = names?.find((f) => f.toLowerCase() === wanted[0].toLowerCase());
  if (inRoot) return path.join(base, inRoot);
  return '';
}

/**
 * CLI arguments that make the MRS launcher open a project file.
 *
 * TWO separate argv elements, `-m <path>` — the exact form MRS's own
 * installers register for the shell context menu (install-openwith.bat:
 * `"<exe>" "-m" "%1"`). The bundled extension's internal `-m=<path>` (equals
 * form) is NOT equivalent on a real desktop: it opens a window titled after
 * the project but leaves the workspace EMPTY (explorer blank, and the mrs
 * extension's getProjectProperties crashes with JSON.parse(undefined) since
 * no project is in the tree — real-desktop evidence 2026-11-12).
 */
export function mrsOpenProjectArgs(wvprojPath: string): string[] {
  return ['-m', wvprojPath];
}

/**
 * The detached Windows launch argv for opening a project: PowerShell
 * Start-Process, launched with -WorkingDirectory = the project root and the
 * .wvproj given as an ABSOLUTE path.
 *
 * MRS itself refuses a relative .wvproj ("The following file path is not
 * absolute", 2026-11-12 user report) — the earlier -WorkingDirectory +
 * relative-basename form was wrong even though it avoided quoting.
 * PS 5.1's Start-Process -ArgumentList does NOT quote elements, so the
 * absolute path is passed with EMBEDDED double quotes; probe-verified that
 * the quotes survive the EncodedCommand channel and the child receives one
 * argv token even when the path contains spaces (2026-11-12 follow-up).
 * -FilePath and -WorkingDirectory are real PS parameters: PS binds and
 * quotes them itself, so space-containing install paths and project roots
 * are fine.
 */
export function mrsWindowsLaunchArgv(launcher: string, wvprojPath: string, workingDir: string): string[] {
  const psQuote = (s: string): string => "'" + s.replace(/'/g, "''") + "'";
  // -EncodedCommand (base64 UTF-16LE) instead of -Command: the plain -Command
  // channel STRIPS the inner quotes when the script is passed through Node's
  // argv quoting (probe-verified — the whole Start-Process line lost every
  // quote), while -EncodedCommand delivers the script verbatim.
  const quotedProject = '"' + wvprojPath + '"';
  const script =
    `Start-Process -FilePath ${psQuote(launcher)} -WorkingDirectory ${psQuote(workingDir)} -ArgumentList ${psQuote('-m')},${psQuote(quotedProject)}`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
}

/**
 * The launch argv for a platform, decided PURELY (every platform is testable
 * on any host — round-11 P3-1):
 *   - win32: the PowerShell Start-Process wrapper with -WorkingDirectory +
 *     the ABSOLUTE .wvproj (embedded quotes — see mrsWindowsLaunchArgv).
 *     Detached and instant-completing (2026-11-12).
 *   - POSIX (2026-11-17 redesign after five detached forms all died): the
 *     task process IS the IDE — `sh -c 'exec "$1"…'` with cwd=$HOME. Linux
 *     appends `--no-sandbox` (the official MounRiverStudio3.desktop launches
 *     through beforeinstall/load.sh, which ALWAYS passes it). The task
 *     therefore lives exactly as long as the MRS window (no detached pile-up
 *     possible) and the IDE's own output streams into the task terminal.
 *     Before the exec, every ELECTRON_* / VSCODE_* variable is unset by
 *     prefix (grep -oE over `env` + unset loop) — task-env options merge
 *     additively and can never remove them, while the rest of the desktop
 *     session (XAUTHORITY, WAYLAND_DISPLAY, TMPDIR, XDG_*, DBUS) passes
 *     through untouched (round-42 P3: a whitelist dropped those and would
 *     break Wayland/XWayland/macOS launches).
 */
export function mrsLaunchSpec(
  platform: NodeJS.Platform,
  launcher: string,
  wvprojPath: string,
  workingDir: string
): { argv: string[]; cwd?: string } {
  if (platform === 'win32') {
    return { argv: mrsWindowsLaunchArgv(launcher, wvprojPath, workingDir), cwd: workingDir };
  }
  const noSandbox = platform === 'linux' ? ['--no-sandbox'] : [];
  const args = [launcher, ...mrsOpenProjectArgs(wvprojPath), ...noSandbox];
  const quoted = args.map((_, i) => `"$${i + 1}"`).join(' ');
  // Round-42 P3: the env -i whitelist carried only X11/Linux basics and
  // DROPPED XAUTHORITY / WAYLAND_DISPLAY / TMPDIR (and the macOS session
  // vars) — a Wayland/XWayland or macOS launch could fail on missing auth
  // or temp dirs. Invert the strategy: keep the WHOLE desktop environment
  // (it demonstrably opens the IDE from a desktop terminal) and strip only
  // the poison PREFIXES the extension host injects. `env` + grep -oE emits
  // the NAMES of every ELECTRON_*/VSCODE_* variable (name chars only, a
  // hostile value can never inject a shell word); unset them, then exec.
  // This replaces the fixed whitelist AND the earlier hard-coded unset list,
  // and cannot miss a VSCode variable we have not enumerated yet.
  const script =
    'for v in $(env | grep -oE "^(ELECTRON_|VSCODE_)[A-Za-z0-9_]*"); do unset "$v"; done; ' +
    `exec ${quoted}`;
  return { argv: ['sh', '-c', script, 'mrvc', ...args], cwd: os.homedir() };
}

/**
 * Environment for a DETACHED MRS GUI launch (the open-with path). The
 * extension host carries ELECTRON_* / VSCODE_* variables that poison a
 * spawned VSCode fork: ELECTRON_RUN_AS_NODE turns the GUI binary into a
 * plain Node process (the window never opens — the Linux failure mode of the
 * 2026-11-16 user report; the silent-build twin of this is mrsTaskEnv) and
 * VSCODE_IPC_HOOK points at THIS VSCode, which the fork may try to talk to.
 * Unlike mrsTaskEnv this deliberately does NOT set VSCODE_PORTABLE: the GUI
 * must start with MRS's own profile and settings.
 */
export function mrsGuiEnv(base: NodeJS.ProcessEnv): { [key: string]: string } {
  const env: { [key: string]: string } = {};
  for (const key of Object.keys(base)) {
    if (key.startsWith('ELECTRON_') || key.startsWith('VSCODE_')) continue;
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Read the authoritative MRS IDE version from
 *  `<appDir>/extensions/mrs-team.mrs-vscode/update/version.txt` (MRS's own
 *  `getMRSLocalVersion()` source — e.g. `{"version":"3.2.0",...}` or `"3.1.0"`).
 *  `product.json`'s `mrsVersion` stays `"3.0.0"` on both 3.1.0 and 3.2.0, so
 *  `update/version.txt` is the exact discriminator when present. */
function readExtensionUpdateVersion(appDir: string): string | undefined {
  const candidates = [
    path.join(appDir, 'extensions', 'mrs-team.mrs-vscode', 'update', 'version.txt'),
  ];
  // Also tolerate versioned extension folder names like mrs-team.mrs-vscode-1.1.0
  try {
    const extRoot = path.join(appDir, 'extensions');
    if (fs.existsSync(extRoot)) {
      for (const name of fs.readdirSync(extRoot)) {
        if (/^mrs-team\.mrs-vscode-/i.test(name)) {
          candidates.push(path.join(extRoot, name, 'update', 'version.txt'));
        }
      }
    }
  } catch {
    // ignore unreadable extensions dir
  }
  for (const vf of candidates) {
    if (!fs.existsSync(vf)) continue;
    try {
      const raw = stripBom(fs.readFileSync(vf, 'utf-8')).trim();
      if (!raw) continue;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as { version?: unknown };
        if (typeof parsed?.version === 'string' && parseMrsVersion(parsed.version)) {
          return parsed.version.trim();
        }
      } else if (parseMrsVersion(raw)) {
        return raw;
      }
    } catch {
      // malformed version.txt -> try next candidate
    }
  }
  return undefined;
}

/** Detect whether `components/WCH` uses the MRS 3.2.0+ flat component layout
 *  (direct `./CommunicationLib`, `./LinkUtility`, `./Firmware_Link`, `./ISPTool`,
 *  etc.) rather than the classic `Others/` nesting. */
function hasFlat32Components(componentsWch: string): boolean {
  const manifestPath = path.join(componentsWch, 'manifest.json');
  try {
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(stripBom(fs.readFileSync(manifestPath, 'utf-8'))) as {
        components?: Array<{ id?: unknown; path?: unknown }>;
      };
      if (Array.isArray(parsed?.components)) {
        const flatIds = new Set(['CommunicationLib', 'Firmware_Link', 'LinkUtility', 'ISPTool', 'WCHToolKit', 'WCHGUIDesigner', 'WCHTouchKeyTool']);
        if (
          parsed.components.some(
            (c) =>
              typeof c?.id === 'string' &&
              flatIds.has(c.id) &&
              typeof c?.path === 'string' &&
              !/[/\\]others[/\\]/i.test(c.path)
          )
        ) {
          return true;
        }
      }
    }
  } catch {
    // fall through to directory probe
  }
  if (fs.existsSync(path.join(componentsWch, 'Others'))) return false;
  return (
    fs.existsSync(path.join(componentsWch, 'LinkUtility')) ||
    fs.existsSync(path.join(componentsWch, 'CommunicationLib')) ||
    fs.existsSync(path.join(componentsWch, 'Firmware_Link')) ||
    fs.existsSync(path.join(componentsWch, 'ISPTool'))
  );
}

/** Determine layout family ('mrs3.2' vs 'classic') from the resolved layout
 *  structure, detected version, and `components/WCH/manifest.json`. */
function detectLayoutFamily(layout: PlatformLayout, mrsVersion?: string): MrsLayout {
  if (layout.splitLayout) return 'mrs3.2';
  if (isMrsVersionAtLeast(mrsVersion, 3, 2, 0)) return 'mrs3.2';
  if (hasFlat32Components(layout.componentsWch)) return 'mrs3.2';
  return 'classic';
}

/**
 * Probe the generation, exact version and layout family. Both MRS2 and MRS3
 * carry a `mrsVersion` key in `product.json` ("2.0.0" / "3.0.0") for the
 * generation, while `extensions/mrs-team.mrs-vscode/update/version.txt` carries
 * the exact IDE release version ("3.1.0" vs "3.2.0"). The branding string and
 * launcher name remain the fallbacks.
 */
function detectFlavorInLayout(
  layout: PlatformLayout | null,
  root: string
): {
  flavor: MrsFlavor;
  label: string;
  mrsVersion?: string;
  layout?: MrsLayout;
} {
  let label = '';
  let exactVersion: string | undefined;
  let detectedLayout: MrsLayout | undefined;
  if (layout) {
    exactVersion = readExtensionUpdateVersion(layout.appDir);
    detectedLayout = detectLayoutFamily(layout, exactVersion);
  }
  try {
    const pj = layout ? path.join(layout.appDir, 'product.json') : '';
    if (pj && fs.existsSync(pj)) {
      const j = JSON.parse(stripBom(fs.readFileSync(pj, 'utf-8'))) as {
        mrsVersion?: string;
        nameShort?: string;
        applicationName?: string;
      };
      label = (j.nameShort ?? '').trim();
      const prodVer = (j.mrsVersion ?? '').trim();
      const mrsVersion = exactVersion || (parseMrsVersion(prodVer) ? prodVer : undefined);
      if (layout && !exactVersion && mrsVersion) {
        detectedLayout = detectLayoutFamily(layout, mrsVersion);
      }
      const verText = mrsVersion ?? prodVer;
      const dot = verText.indexOf('.');
      const major = dot > 0 ? verText.slice(0, dot) : '';
      if (major === '2' || major === '3') {
        const fallback = major === '3' ? 'MounRiver Studio 3' : 'MounRiver Studio 2';
        return {
          flavor: major === '3' ? 'mrs3' : 'mrs2',
          label: label || fallback,
          ...(mrsVersion ? { mrsVersion } : {}),
          ...(detectedLayout ? { layout: detectedLayout } : {}),
        };
      }
      const branding = `${j.nameShort ?? ''} ${j.applicationName ?? ''}`.toLowerCase();
      if (/studio\s*3|studio-3/.test(branding)) {
        return {
          flavor: 'mrs3',
          label: label || 'MounRiver Studio 3',
          ...(mrsVersion ? { mrsVersion } : {}),
          ...(detectedLayout ? { layout: detectedLayout } : {}),
        };
      }
      if (/studio\s*2|studio-2/.test(branding)) {
        return {
          flavor: 'mrs2',
          label: label || 'MounRiver Studio 2',
          ...(mrsVersion ? { mrsVersion } : {}),
          ...(detectedLayout ? { layout: detectedLayout } : {}),
        };
      }
    }
  } catch {
    // malformed product.json -> fall through to the launcher-name probe
  }
  const launcher = detectLauncherFlavor(layout?.ideRoot ?? root) ?? detectLauncherFlavor(path.join(root, 'IDE'));
  if (launcher) {
    const fallback = launcher === 'mrs3' ? 'MounRiver Studio 3' : 'MounRiver Studio 2';
    return {
      flavor: launcher,
      label: label || fallback,
      ...(exactVersion ? { mrsVersion: exactVersion } : {}),
      ...(detectedLayout ? { layout: detectedLayout } : {}),
    };
  }
  return {
    flavor: 'unknown',
    label: label || 'MounRiver Studio',
    ...(exactVersion ? { mrsVersion: exactVersion } : {}),
    ...(detectedLayout ? { layout: detectedLayout } : {}),
  };
}

/** Public probe: locate `root`'s layout first, then derive flavor/version/layout
 *  from that resolved structure. Internal callers that already hold a resolved
 *  PlatformLayout use detectFlavorInLayout directly so the result matches the
 *  layout they are building the install from. */
export function detectFlavor(root: string): {
  flavor: MrsFlavor;
  label: string;
  mrsVersion?: string;
  layout?: MrsLayout;
} {
  return detectFlavorInLayout(locateLayout(root), root);
}

interface WchComponentSpec {
  /** Component id(s) in `components/WCH/manifest.json` (MRS 3.2.0+) */
  manifestIds: string[];
  /** Relative path under `components/WCH` in MRS 3.2.0+ */
  mrs32Rel: string[];
  /** Relative path under `components/WCH` in classic MRS <= 3.1.0 */
  classicRel: string[];
  /** Subdirectory inside the component folder ('default', 'OpenOCD', or '') */
  subDir: string;
}

const WCH_COMPONENTS: Record<WchComponentKey, WchComponentSpec> = {
  CommunicationLib: {
    manifestIds: ['CommunicationLib'],
    mrs32Rel: ['CommunicationLib', 'default'],
    classicRel: ['Others', 'CommunicationLib', 'default'],
    subDir: 'default',
  },
  Firmware_Link: {
    manifestIds: ['Firmware_Link'],
    mrs32Rel: ['Firmware_Link', 'default'],
    classicRel: ['Others', 'Firmware_Link', 'default'],
    subDir: 'default',
  },
  LinkUtility: {
    manifestIds: ['LinkUtility', 'SWDTool'],
    mrs32Rel: ['LinkUtility', 'default'],
    classicRel: ['Others', 'SWDTool', 'default'],
    subDir: 'default',
  },
  ISPTool: {
    manifestIds: ['ISPTool', 'WCHISPTool'],
    mrs32Rel: ['ISPTool', 'default'],
    classicRel: ['Others', 'WCHISPTool', 'default'],
    subDir: 'default',
  },
  WCHTouchKeyTool: {
    manifestIds: ['WCHTouchKeyTool'],
    mrs32Rel: ['WCHTouchKeyTool', 'default'],
    classicRel: ['Others', 'WCHTouchKeyTool', 'default'],
    subDir: 'default',
  },
  WCHGUIDesigner: {
    manifestIds: ['WCHGUIDesigner'],
    mrs32Rel: ['WCHGUIDesigner', 'default'],
    classicRel: ['Others', 'WCHGUIDesigner', 'default'],
    subDir: 'default',
  },
  WCHToolKit: {
    manifestIds: ['WCHToolKit'],
    mrs32Rel: ['WCHToolKit', 'default'],
    classicRel: ['Others', 'WCHToolKit', 'default'],
    subDir: 'default',
  },
  SDK: {
    manifestIds: ['SDK'],
    mrs32Rel: ['SDK', 'default'],
    classicRel: ['SDK', 'default'],
    subDir: 'default',
  },
  OpenOCD: {
    manifestIds: ['OpenOCD'],
    mrs32Rel: ['OpenOCD', 'OpenOCD'],
    classicRel: ['OpenOCD', 'OpenOCD'],
    subDir: 'OpenOCD',
  },
  SVD: {
    manifestIds: ['SVD'],
    mrs32Rel: ['SVD'],
    classicRel: ['Others', 'SVD'],
    subDir: '',
  },
};

/** Resolve a WCH component directory (e.g. CommunicationLib, Firmware_Link,
 *  LinkUtility, ISPTool, WCHToolKit, SDK, SVD) automatically adapting to
 *  MRS <= 3.1.0 (`components/WCH/Others/...`) vs MRS 3.2.0+ (flat
 *  `components/WCH/<id>/...` + `manifest.json`). Returns the first existing
 *  candidate on disk, or the primary layout-expected path when absent. */
export function resolveWchComponentDir(
  install: Pick<MrsInstall, 'resourcesDir'> & Partial<Pick<MrsInstall, 'components' | 'kind' | 'layout' | 'mrsVersion'>>,
  key: WchComponentKey
): string {
  const spec = WCH_COMPONENTS[key];
  const wchBase =
    install.kind !== 'toolchain' && install.components
      ? install.components
      : path.join(install.resourcesDir, 'components', 'WCH');
  const prefer32 = install.layout === 'mrs3.2' || isMrsVersionAtLeast(install.mrsVersion, 3, 2, 0);

  const manifestCandidates: string[] = [];
  try {
    const mp = path.join(wchBase, 'manifest.json');
    if (fs.existsSync(mp)) {
      const parsed = JSON.parse(stripBom(fs.readFileSync(mp, 'utf-8'))) as {
        components?: Array<{ id?: unknown; path?: unknown }>;
      };
      if (Array.isArray(parsed?.components)) {
        for (const id of spec.manifestIds) {
          const hit = parsed.components.find((c) => c?.id === id && typeof c?.path === 'string' && c.path.trim());
          if (hit && typeof hit.path === 'string') {
            const compRoot = path.resolve(wchBase, hit.path.trim());
            // R20-nit-22 / R21-P3-8: avoid doubling `default/default` when
            // manifest path already targets `.../default`, while preserving
            // genuine same-named nested layouts like real MRS 3.2.0
            // `OpenOCD/OpenOCD` (`subDir !== 'default'` or nested dir exists).
            if (spec.subDir) {
              const nested = path.join(compRoot, spec.subDir);
              const sameTail = path.basename(compRoot).toLowerCase() === spec.subDir.toLowerCase();
              if (sameTail && spec.subDir.toLowerCase() === 'default' && !fs.existsSync(nested)) {
                manifestCandidates.push(compRoot);
              } else {
                manifestCandidates.push(nested, compRoot);
              }
            } else {
              manifestCandidates.push(compRoot);
            }
          }
        }
      }
    }
  } catch {
    // ignore unreadable/malformed manifest.json
  }

  const p32 = path.join(wchBase, ...spec.mrs32Rel);
  const pClassic = path.join(wchBase, ...spec.classicRel);
  const ordered = prefer32
    ? [...manifestCandidates, p32, pClassic]
    : [pClassic, ...manifestCandidates, p32];

  const seen = new Set<string>();
  const uniq: string[] = [];
  for (const cand of ordered) {
    const k = foldPathOnPlatform(path.resolve(cand));
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(cand);
  }
  for (const cand of uniq) {
    if (fs.existsSync(cand)) return cand;
  }
  return prefer32 ? (manifestCandidates[0] ?? p32) : pClassic;
}

/** the install root ships the generation's launcher program — presence-only
 *  probe (per-OS launcher names; the "bin/mounriver-studio <n>" form has no
 *  distinct flavor spelling, so it is checked through the root-level name) */
function detectLauncherFlavor(root: string): 'mrs2' | 'mrs3' | null {
  if (host() === 'darwin') return null; // Electron stub names no generation
  const names = readRootNames(root);
  if (!names) return null;
  const hit = (n: string): boolean => names.some((f) => f.toLowerCase() === n.toLowerCase());
  if (hit('MounRiver Studio 3.exe') || hit('mounriver-studio 3')) return 'mrs3';
  if (hit('MounRiver Studio 2.exe') || hit('mounriver-studio 2')) return 'mrs2';
  return null;
}

/** why a configured install path can not be used */
export type InstallPathProblem =
  /** the directory does not exist */
  | 'missing'
  /** exists, but has no components/WCH/manifest.json — not a MounRiver tree */
  | 'not-install'
  /** exists, but is not a standalone toolchain root (no Toolchain sub_manifest
   *  + OpenOCD, or no RISC-V gcc resolves from the manifest) */
  | 'not-toolchain'
  /** it IS an installation, but of the OTHER generation */
  | 'wrong-generation'
  /** the generation's launcher program is absent */
  | 'no-launcher'
  /** (Linux/macOS) the toolchain binaries are built for another CPU arch —
   *  e.g. the arm64-only macOS IDE configured on an Intel Mac */
  | 'wrong-arch';

export interface InstallPathCheck {
  /** the configured value (trimmed) */
  path: string;
  ok: boolean;
  install?: MrsInstall;
  problem?: InstallPathProblem;
  /** the generation the path itself declares (for the reason message) */
  foundFlavor?: MrsFlavor;
  /** (wrong-arch) the arch the binaries were built for, e.g. "arm64" */
  foundArch?: string;
}

/**
 * Read a toolchain binary's header and compare its CPU arch with this host.
 *   ELF      e_machine: 0x3E x86-64 / 0xB7 AArch64
 *   Mach-O   cputype:   0x00000007 x86_64 / 0x0100000C arm64 (both byte orders)
 *   FAT      universal — always a match
 * 'unknown' passes (a header we cannot read must not reject an install).
 */
export function checkBinaryArch(file: string): { verdict: 'match' | 'mismatch' | 'unknown'; arch?: string } {
  let host = '';
  if (process.arch === 'x64') host = 'x64';
  else if (process.arch === 'arm64') host = 'arm64';
  else return { verdict: 'unknown' };
  let head: Buffer;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      head = Buffer.alloc(24);
      const read = fs.readSync(fd, head, 0, 24, 0);
      if (read < 20) return { verdict: 'unknown' };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { verdict: 'unknown' };
  }
  let arch = '';
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    const machine = head[18] | (head[19] << 8);
    if (machine === 0x3e) arch = 'x64';
    else if (machine === 0xb7) arch = 'arm64';
    else return { verdict: 'unknown' };
  } else if (head[0] === 0xcf && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe) {
    const cpu = head.readUInt32LE(4);
    if (cpu === 0x0100000c) arch = 'arm64';
    else if (cpu === 0x00000007) arch = 'x64';
    else return { verdict: 'unknown' };
  } else if (head[0] === 0xfe && head[1] === 0xed && head[2] === 0xfa && head[3] === 0xce) {
    const cpu = head.readUInt32BE(4);
    if (cpu === 0x0100000c) arch = 'arm64';
    else if (cpu === 0x00000007) arch = 'x64';
    else return { verdict: 'unknown' };
  } else if (
    (head[0] === 0xca && head[1] === 0xfe && head[2] === 0xba && head[3] === 0xbe) ||
    (head[0] === 0xbe && head[1] === 0xba && head[2] === 0xfe && head[3] === 0xca)
  ) {
    return { verdict: 'match' }; // universal binary
  } else {
    return { verdict: 'unknown' };
  }
  return arch === host ? { verdict: 'match' } : { verdict: 'mismatch', arch };
}

/**
 * Platform-correct existence of a manifest-named tool BINARY. The manifest
 * carries BARE file names (riscv-none-embed-gcc) and that is what makefile
 * recipes must keep using — but executability differs: Windows runs only
 * `foo.exe` (CreateProcess/PATHEXT), POSIX only the bare name. A POSIX
 * package copied onto Windows (bare files, no .exe) must therefore be
 * rejected, not accepted because the bytes exist. Never rewrite the emitted
 * paths — bare names stay in ToolchainInfo for the recipes.
 */
function toolFileExists(p: string): boolean {
  const s = platformSuffix();
  return fs.existsSync(s === '' ? p : p + s);
}

/** the real on-disk spelling of a manifest-named binary (for direct reads
 *  like the arch header, and for tool paths handed to OTHER programs —
 *  e.g. cpptools' compilerPath — that stat the file instead of relying on
 *  CreateProcess's .exe fallback) */
export function withRealSuffix(p: string): string {
  const s = platformSuffix();
  return s === '' ? p : fs.existsSync(p + s) ? p + s : p;
}

/** (Linux/macOS) the first existing gcc of the install decides the arch gate;
 *  Windows binaries are not checked (x86-only toolchains, no arch variance).
 *
 *  "At least one toolchain matches" semantics: a MIXED-ARCH package (mac
 *  V2.4: GCC8 x86_64, GCC12/15 arm64) must not be rejected wholesale because
 *  its FIRST manifest entry mismatches — the host can still build natively
 *  with GCC12/15. The install is rejected only when toolchain binaries exist
 *  and NONE matches the host (the arm64-only macOS MRS3 IDE on an Intel
 *  Mac) — binaries whose arch cannot be read do not count as matches, so one
 *  clearly-mismatched binary with no matching sibling still rejects. Which
 *  toolchain the project actually selects is judged at selection time
 *  (toolchainArchProblem). */
function archGate(install: MrsInstall): InstallPathCheck | null {
  if (host() === 'win32') return null;
  let sawBinary = false;
  let firstMismatch: string | undefined;
  for (const t of install.toolchains) {
    if (!toolFileExists(t.compilerC)) continue;
    sawBinary = true;
    const arch = checkBinaryArch(withRealSuffix(t.compilerC));
    if (arch.verdict === 'match') return null; // one native toolchain is enough
    if (arch.verdict === 'mismatch' && !firstMismatch) firstMismatch = arch.arch;
    // an 'unknown' binary is not a match; rejection still requires one we
    // COULD read that clearly mismatches (round20 §5.2 wording)
  }
  if (sawBinary && firstMismatch) {
    return { path: install.root, ok: false, problem: 'wrong-arch', foundArch: firstMismatch };
  }
  return null;
}

/**
 * Selection-time arch gate (POSIX): judge the toolchain the project
 * ACTUALLY selected. Mixed-arch packages pass startup via their native
 * toolchains and fail here only when the selected one mismatches the host
 * (e.g. GCC8 — x86_64 — chosen on Apple Silicon; it would run only under
 * Rosetta 2). Returns the mismatch details for the message, or null.
 * Windows always null; unreadable/missing binaries pass (never reject on
 * what we cannot read).
 */
export function toolchainArchProblem(
  tc: ToolchainInfo,
  /** defaults to the module's host seam (setHostPlatformForTests) so the
   *  vscode-layer glue in MrsProject.toolchain is testable from any host */
  platform: NodeJS.Platform = host()
): { toolchain: string; foundArch: string; hostArch: string } | null {
  if (platform === 'win32') return null;
  if (!toolFileExists(tc.compilerC)) return null;
  const arch = checkBinaryArch(withRealSuffix(tc.compilerC));
  if (arch.verdict !== 'mismatch') return null;
  return { toolchain: tc.name, foundArch: arch.arch ?? '?', hostArch: process.arch };
}

/**
 * Validate ONE configured IDE path for ONE generation: the directory must
 * exist, be a MounRiver installation for THIS OS (the WCH manifest marker in
 * the platform layer), declare that generation (product.json / launcher name —
 * an unmarked tree can not be verified and fails here), ship the launcher
 * program, and — outside Windows — carry toolchain binaries for this CPU.
 * This is the startup criterion: the extension starts only when at least one
 * field passes it.
 */
export function checkInstallPath(configured: string, expect: 'mrs2' | 'mrs3'): InstallPathCheck {
  const root = configured.trim();
  if (!fs.existsSync(root)) return { path: root, ok: false, problem: 'missing' };
  const layout = locateLayout(root);
  if (!layout) return { path: root, ok: false, problem: 'not-install' };
  const { flavor } = detectFlavorInLayout(layout, layout.root);
  if (flavor !== 'unknown' && flavor !== expect) {
    return { path: root, ok: false, problem: 'wrong-generation', foundFlavor: flavor };
  }
  if (!hasLauncher(layout.ideRoot, expect)) {
    return { path: root, ok: false, problem: 'no-launcher', foundFlavor: flavor };
  }
  const install = buildInstall(layout);
  const arch = archGate(install);
  if (arch) return arch;
  return { path: root, ok: true, install, foundFlavor: flavor };
}

/**
 * Validate ONE configured standalone-toolchain root: Toolchain/ + OpenOCD/ at
 * the top, a RISC-V toolchain resolvable from Toolchain/sub_manifest.json, and
 * (outside Windows) binaries for this CPU.
 */
export function checkToolchainPath(configured: string): InstallPathCheck {
  const root = configured.trim();
  if (!fs.existsSync(root)) return { path: root, ok: false, problem: 'missing' };
  const install = buildStandaloneInstall(root);
  if (!install) return { path: root, ok: false, problem: 'not-toolchain' };
  const arch = archGate(install);
  if (arch) return arch;
  return { path: root, ok: true, install, foundFlavor: install.flavor };
}

/**
 * First valid candidate wins. `configured` comes first so an explicit setting
 * beats the conventional locations; `opts.defaults` replaces the built-in
 * conventional list (MRS2 first, then MRS3; tests inject hermetic paths).
 */
export function locateInstall(
  configured?: string | string[],
  opts: { defaults?: string[] } = {}
): MrsInstall | null {
  const configuredList = (Array.isArray(configured) ? configured : configured ? [configured] : [])
    .map((p) => p.trim())
    .filter(Boolean);
  const defaults = opts.defaults ?? [...conventionalInstalls().mrs2, ...conventionalInstalls().mrs3];
  const seen = new Set<string>();
  for (const root of [...configuredList, ...defaults]) {
    const key = foldPathOnPlatform(path.resolve(root));
    if (seen.has(key)) continue;
    seen.add(key);
    const layout = locateLayout(root);
    if (layout) return buildInstall(layout);
  }
  return null;
}

function buildInstall(layout: PlatformLayout): MrsInstall {
  const { root, ideRoot, res, appRes, componentsWch } = layout;
  const components = componentsWch;
  const makeBin = path.join(appRes, 'others', 'Build_Tools', 'Make', 'bin');
  const openocdBin = path.join(components, 'OpenOCD', 'OpenOCD', 'bin');
  const detected = detectFlavorInLayout(layout, root);
  const layoutKind: MrsLayout = detected.layout ?? (layout.splitLayout ? 'mrs3.2' : 'classic');
  const partialForComp: Pick<MrsInstall, 'resourcesDir' | 'components' | 'kind' | 'layout' | 'mrsVersion'> = {
    resourcesDir: res,
    components,
    kind: 'ide',
    layout: layoutKind,
    mrsVersion: detected.mrsVersion,
  };
  return {
    root,
    ideRoot,
    resourcesDir: res,
    appResourcesDir: appRes,
    kind: 'ide',
    components,
    makeBin,
    openocdExe: path.join(openocdBin, 'openocd' + platformSuffix()),
    openocdCfg: path.join(openocdBin, 'wch-riscv.cfg'),
    // the WCH-LinkUtility GUI ships only in the Windows installs; POSIX
    // flashing goes through OpenOCD, so there is no utility to point at.
    // MRS <= 3.1.0: components/WCH/Others/SWDTool/default/WCH-LinkUtility.exe
    // MRS 3.2.0+:   components/WCH/LinkUtility/default/WCH-LinkUtility.exe
    linkUtilityExe:
      host() === 'win32'
        ? path.join(resolveWchComponentDir(partialForComp, 'LinkUtility'), 'WCH-LinkUtility.exe')
        : '',
    toolchains: loadToolchains(components),
    flavor: detected.flavor,
    label: detected.label,
    ...(detected.mrsVersion ? { mrsVersion: detected.mrsVersion } : {}),
    layout: layoutKind,
  };
}

/** the standalone shape: Toolchain/ and OpenOCD/ at the top of the root (the
 *  unpacked MRS_Toolchain_* packages); no IDE, no bundled make */
function buildStandaloneInstall(inputRoot: string): MrsInstall | null {
  const root = path.resolve(inputRoot);
  if (!fs.existsSync(path.join(root, 'Toolchain', 'sub_manifest.json'))) return null;
  if (!fs.existsSync(path.join(root, 'OpenOCD'))) return null;
  // the standalone manifest sits at <root>/Toolchain/sub_manifest.json — the
  // same relative shape the IDE layout keeps under components/, so the plain
  // loader resolves it when handed the root. At least one compiler binary
  // must really exist (bare or — on Windows — .exe): a manifest whose gcc is
  // nowhere on disk is a broken unpack, and the arch gate would silently
  // skip it.
  const toolchains = loadToolchains(root);
  if (!toolchains.some((t) => toolFileExists(t.compilerC))) return null;
  const openocdBin = path.join(root, 'OpenOCD', 'OpenOCD', 'bin');
  return {
    root,
    ideRoot: root,
    resourcesDir: root,
    appResourcesDir: root,
    kind: 'toolchain',
    components: root,
    makeBin: '',
    openocdExe: path.join(openocdBin, 'openocd' + platformSuffix()),
    openocdCfg: path.join(openocdBin, 'wch-riscv.cfg'),
    linkUtilityExe: '',
    toolchains,
    flavor: 'mrs2', // the shipped MRS_Toolchain_* packages are MRS2-generation
    label: STANDALONE_LABEL,
    layout: 'classic',
  };
}

interface ManifestDetail {
  name: string;
  path: string;
  status?: number;
  type?: string;
  compiler_c_executable?: { folder: string; name: string };
  compiler_cpp_executable?: { folder: string; name: string };
  linker_c_executable?: { folder: string; name: string };
  linker_cpp_executable?: { folder: string; name: string };
  debugger_executable?: { folder: string; name: string };
  objdump_executable?: { folder: string; name: string };
  other_tool_dir?: string;
  other_tool_prefix?: string;
}

function loadToolchains(componentsDir: string): ToolchainInfo[] {
  const manifest = path.join(componentsDir, 'Toolchain', 'sub_manifest.json');
  const out: ToolchainInfo[] = [];
  if (!fs.existsSync(manifest)) return out;
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(manifest, 'utf-8'))) as { details?: ManifestDetail[] };
    for (const d of data.details ?? []) {
      if (d.type !== 'RISC-V') continue;
      const dir = path.resolve(componentsDir, 'Toolchain', d.path.replace(/^\.\//, ''));
      const prefix = d.other_tool_prefix ?? '';
      const toolDir = path.join(dir, d.other_tool_dir ?? 'bin');
      const bin = (sub?: { folder: string; name: string }, fallback = '') =>
        sub ? path.join(dir, sub.folder.replace(/^\.\//, ''), sub.name) : path.join(toolDir, fallback);
      const compilerC = bin(d.compiler_c_executable, prefix + 'gcc');
      // MRS 3.2.0 lists optional downloadable toolchains (e.g. GCC8/GCC12) with
      // negative `status` (-2) even though they are not installed (their folder
      // or an empty skeleton bin/ may exist). Skip negative-status entries
      // unless the compiler binary itself is on disk, so selectToolchain and
      // mrvc_get_install_info never pick a non-existent compiler directory.
      if (typeof d.status === 'number' && d.status < 0 && !toolFileExists(compilerC)) continue;
      out.push({
        name: d.name,
        dir,
        compilerC,
        compilerCpp: bin(d.compiler_cpp_executable, prefix + 'g++'),
        linkerC: bin(d.linker_c_executable, prefix + 'gcc'),
        linkerCpp: bin(d.linker_cpp_executable, prefix + 'g++'),
        debugger: bin(d.debugger_executable, prefix + 'gdb'),
        objcopy: path.join(toolDir, prefix + 'objcopy'),
        objdump: bin(d.objdump_executable, prefix + 'objdump'),
        size: path.join(toolDir, prefix + 'size'),
        prefix,
      });
    }
  } catch {
    // malformed manifest -> empty toolchain list
  }
  return out;
}

/** bundled make for an install, else the system make from PATH ('' = none) */
export function resolveMakeExe(install: MrsInstall | null): string {
  if (install?.makeBin) {
    const bundled = path.join(install.makeBin, 'make' + platformSuffix());
    if (fs.existsSync(bundled)) return bundled;
  }
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'make' + platformSuffix());
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // an unreadable PATH entry must not break the search
    }
  }
  return '';
}

/**
 * How the install settings combine into ONE active installation:
 *   mrvc.mrs2InstallPath / mrvc.mrs3InstallPath — IDE roots, each validated
 *     for its own generation
 *   mrvc.toolchainOnlyPath — a standalone toolchain root (no generation pin;
 *     these packages are the MRS2-generation toolchains)
 *
 * Startup criterion: at least one field must pass its validation, otherwise
 * `install` is null and the caller must not start (the gate asks the user for
 * a correct path). When ALL fields are empty the platform's conventional IDE
 * locations are validated and adopted silently (fromDefault-marked: this is
 * the zero-config experience — on Windows the same C:\MounRiver\... roots the
 * 0.2.x schema defaults pointed at); an installation found at a conventional
 * location while fields ARE configured is only OFFERED for one-click adoption
 * (`detected`), never used silently.
 *
 * Among the valid candidates `mrvc.mrsVersion` picks: mrs2 → IDE2 →
 * standalone → IDE3; mrs3 → IDE3 → IDE2 → standalone; auto → IDE3 → IDE2 →
 * standalone. A pin whose generation is not valid falls back down that order
 * and is reported (pinnedFellBack), so the user always knows which install is
 * active.
 */
export interface InstallSelection {
  install: MrsInstall | null;
  requested: 'auto' | 'mrs2' | 'mrs3';
  /** every non-empty field plus the zero-config conventional hits, validated */
  checks: InstallFieldCheck[];
  /** the fields that FAILED validation (reported, never substituted) */
  failedFields: InstallFieldCheck[];
  /** every field is empty AND no conventional location holds an install —
   *  nothing to check at all */
  notConfigured: boolean;
  /** the two IDE fields hold each other's generation (a plausible mis-edit):
   *  the gate can offer to swap the two values */
  swappedFields: boolean;
  /** an installation found at a conventional location — offered for one-click
   *  adoption when no field is valid, never used by itself (null as soon as a
   *  field passes validation) */
  detected: MrsInstall | null;
  /** the preferred generation is not valid and `install` is a fallback */
  pinnedFellBack?: 'mrs2' | 'mrs3';
  /** auto only: both IDE generations valid (explicit fields or conventional) */
  bothValid: boolean;
  mrs2Label: string;
  mrs3Label: string;
  /** branding for the standalone candidate in notes ("MRS Toolchain …") */
  toolchainLabel: string;
  /** the configured values (trimmed) — lets a "swap them" action write them
   *  back without re-reading the settings */
  mrs2PathValue: string;
  mrs3PathValue: string;
  toolchainPathValue: string;
}

/** one of the install settings, validated */
export interface InstallFieldCheck extends InstallPathCheck {
  field: 'mrs2InstallPath' | 'mrs3InstallPath' | 'toolchainOnlyPath';
  /** the value was not a user choice (schema default or the zero-config
   *  conventional probe): its failure is listed in the gate's diagnostics but
   *  not warned about at every start — a user who only has MRS2 must not be
   *  nagged about the MRS3 slot */
  fromDefault?: boolean;
}

/** the policy that turns the settings into one active install */
export function selectInstall(
  opts: {
    mrs2Path?: string;
    mrs3Path?: string;
    toolchainPath?: string;
    version?: string;
    /** the settings' schema defaults: a value equal to its default is a
     *  suggestion, not a user choice (its failure is not warned about) */
    mrs2Default?: string;
    mrs3Default?: string;
  },
  defaults: { mrs2?: string[]; mrs3?: string[] } = {}
): InstallSelection {
  const raw2 = (opts.mrs2Path ?? '').trim();
  const raw3 = (opts.mrs3Path ?? '').trim();
  const rawT = (opts.toolchainPath ?? '').trim();
  const requested: InstallSelection['requested'] =
    opts.version === 'mrs2' || opts.version === 'mrs3' ? opts.version : 'auto';
  const fromDefault = (value: string, dflt?: string): boolean => !!dflt && value === dflt.trim();
  // each field is validated independently: an IDE field for its own
  // generation, the toolchain field for the standalone shape
  const c2: InstallFieldCheck | null = raw2
    ? { field: 'mrs2InstallPath', fromDefault: fromDefault(raw2, opts.mrs2Default), ...checkInstallPath(raw2, 'mrs2') }
    : null;
  const c3: InstallFieldCheck | null = raw3
    ? { field: 'mrs3InstallPath', fromDefault: fromDefault(raw3, opts.mrs3Default), ...checkInstallPath(raw3, 'mrs3') }
    : null;
  const ct: InstallFieldCheck | null = rawT ? { field: 'toolchainOnlyPath', ...checkToolchainPath(rawT) } : null;
  let v2 = c2?.ok ? c2.install! : null;
  let v3 = c3?.ok ? c3.install! : null;
  const vt = ct?.ok ? ct.install! : null;
  // zero-config: with every field empty the platform's conventional IDE
  // locations are validated and adopted (marked fromDefault — this is not a
  // user choice; the Windows roots here are the ones the 0.2.x schema
  // defaults carried). `defaults` (the tests' hermetic lists) replaces them.
  const implicit: InstallFieldCheck[] = [];
  if (!raw2 && !raw3 && !rawT) {
    const convM2 = defaults.mrs2 ?? conventionalInstalls().mrs2;
    const convM3 = defaults.mrs3 ?? conventionalInstalls().mrs3;
    const probe = (gen: 'mrs2' | 'mrs3', list: string[]): InstallFieldCheck | null => {
      for (const p of list) {
        const c = checkInstallPath(p, gen);
        if (c.ok) return { field: gen === 'mrs3' ? 'mrs3InstallPath' : 'mrs2InstallPath', fromDefault: true, ...c };
      }
      return null;
    };
    const i2 = probe('mrs2', convM2);
    const i3 = probe('mrs3', convM3);
    if (i2) {
      v2 = i2.install!;
      implicit.push(i2);
    }
    if (i3) {
      v3 = i3.install!;
      implicit.push(i3);
    }
  }
  const checks = [...implicit, ...([c2, c3, ct].filter((c): c is InstallFieldCheck => !!c))];
  const failedFields = checks.filter((c) => !c.ok);
  const notConfigured = checks.length === 0;
  const swappedFields =
    !!c2 && !!c3 && c2.problem === 'wrong-generation' && c3.problem === 'wrong-generation' &&
    c2.foundFlavor === 'mrs3' && c3.foundFlavor === 'mrs2';

  let install: MrsInstall | null = null;
  let pinnedFellBack: 'mrs2' | 'mrs3' | undefined;
  if (requested === 'mrs2') {
    // the pin is a preference: when its generation is not valid the ranking
    // (standalone toolchain next, then the other IDE) applies and is reported
    install = v2 ?? vt ?? v3;
    if (!v2 && (vt || v3)) pinnedFellBack = 'mrs2';
  } else if (requested === 'mrs3') {
    install = v3 ?? v2 ?? vt;
    if (!v3 && (v2 || vt)) pinnedFellBack = 'mrs3';
  } else {
    install = v3 ?? v2 ?? vt; // auto prefers MRS3, then MRS2, then standalone
  }
  // only when no field is valid: look at the conventional locations, merely to
  // OFFER them (the caller asks the user before adopting). A candidate is
  // offered only when it passes the same startup criterion (round16 P3 #29):
  // a tree locateLayout recognizes but checkInstallPath rejects (no launcher)
  // must not become a "Use detected" button whose path the next validation
  // refuses again.
  const detected = install
    ? null
    : ((): MrsInstall | null => {
        const lists: Array<['mrs2' | 'mrs3', string[]]> = [
          ['mrs2', defaults.mrs2 ?? conventionalInstalls().mrs2],
          ['mrs3', defaults.mrs3 ?? conventionalInstalls().mrs3],
        ];
        for (const [gen, list] of lists) {
          for (const p of list) {
            const c = checkInstallPath(p, gen);
            if (c.ok) return c.install!;
          }
        }
        return null;
      })();
  return {
    install,
    requested,
    checks,
    failedFields,
    notConfigured,
    swappedFields,
    detected,
    pinnedFellBack,
    bothValid: requested === 'auto' && !!v2 && !!v3,
    mrs2Label: v2?.label ?? flavorLabel('mrs2'),
    mrs3Label: v3?.label ?? flavorLabel('mrs3'),
    toolchainLabel: vt?.label ?? STANDALONE_LABEL,
    mrs2PathValue: raw2,
    mrs3PathValue: raw3,
    toolchainPathValue: rawT,
  };
}

/**
 * A user-provided toolchain (mrvc.customToolchains setting). MRS2's
 * equivalent stores the same shape in toolchain_local.json and references
 * entries from .cproject as ${Local:Toolchain:<name>}; MRVC keeps the list
 * in settings and matches by name (case-insensitive) in selectToolchain.
 */
export interface CustomToolchain {
  name: string;
  /** toolchain root folder containing bin/ */
  path: string;
  /** executable prefix; auto-detected from bin/ when omitted */
  prefix?: string;
}

/** build a ToolchainInfo from a custom entry: prefix auto-detected from
 * the first *gcc* executable in bin/ when not given explicitly */
export function resolveCustomToolchain(entry: CustomToolchain): ToolchainInfo | null {
  const binDir = path.join(entry.path, 'bin');
  if (!fs.existsSync(binDir)) return null;
  /** a bin/ that cannot be listed (a plain file, no permission) makes this
   *  one custom entry invalid (round16 P3 #30) — it must never escape as an
   *  exception that breaks every getInstall() caller. */
  let entries: string[];
  try {
    entries = fs.readdirSync(binDir);
  } catch {
    return null;
  }
  let prefix = entry.prefix;
  if (!prefix) {
    const gcc = entries.find((f) => /^.*gcc\.exe$/i.test(f) || /^.*gcc$/i.test(f));
    if (!gcc) return null;
    prefix = gcc.slice(0, gcc.toLowerCase().lastIndexOf('gcc'));
  }
  // Windows executables carry .exe in the directory listing even though
  // makefiles reference the bare prefix+name — check both forms
  const has = (f: string): boolean =>
    fs.existsSync(path.join(binDir, prefix + f)) || fs.existsSync(path.join(binDir, prefix + f + '.exe'));
  if (!has('gcc')) return null;
  return {
    name: entry.name,
    dir: entry.path,
    compilerC: path.join(binDir, prefix + 'gcc'),
    compilerCpp: path.join(binDir, prefix + 'g++'),
    linkerC: path.join(binDir, prefix + 'gcc'),
    linkerCpp: path.join(binDir, prefix + 'g++'),
    debugger: path.join(binDir, prefix + 'gdb'),
    objcopy: path.join(binDir, prefix + 'objcopy'),
    objdump: path.join(binDir, prefix + 'objdump'),
    size: path.join(binDir, prefix + 'size'),
    prefix,
  };
}

/**
 * Merge custom toolchains over the MRS2-installed ones (same name —
 * case-insensitive — custom wins). Unresolvable entries (missing bin/,
 * no gcc) are skipped.
 */
export function mergeCustomToolchains(install: MrsInstall, custom: CustomToolchain[]): MrsInstall {
  if (!Array.isArray(custom) || !custom.length) return install;
  const resolved: ToolchainInfo[] = [];
  const customNames = new Set<string>();
  for (const entry of custom) {
    // a malformed entry (no path, non-string name/path/prefix) is skipped like a
    // missing bin/: one bad settings row must not break every getInstall() or
    // selectToolchain() caller (round16 P3 #30 / R18-P3-6)
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      !entry.path.trim() ||
      typeof entry.name !== 'string' ||
      !entry.name.trim() ||
      (entry.prefix !== undefined && typeof entry.prefix !== 'string')
    ) {
      continue;
    }
    try {
      const tc = resolveCustomToolchain(entry);
      if (tc && typeof tc.name === 'string' && tc.name.trim()) {
        const lower = tc.name.toLowerCase();
        resolved.push(tc);
        customNames.add(lower);
      }
    } catch {
      /* unreadable bin/ or odd fields — treat the entry as invalid */
    }
  }
  const installed = install.toolchains.filter((t) => typeof t?.name === 'string' && !customNames.has(t.name.toLowerCase()));
  return { ...install, toolchains: [...resolved, ...installed] };
}

export interface MissingToolchainInfo {
  /** Requested toolchain name that is not installed (e.g. "GCC12", "GCC8", "GCC15") */
  requested: string;
  /** Where the request came from: `.cproject` ('project') or `mrvc.toolchain` ('setting') */
  source: 'project' | 'setting';
  /** Installed toolchain names currently available in this MRS installation */
  available: string[];
}

/** Check whether a toolchain's compiler executable actually exists on disk
 *  using platform-correct executable rules (R20-nit-14: on Windows, a bare
 *  extensionless POSIX binary must not satisfy a manifest-named compiler path). */
export function isToolchainInstalledOnDisk(t: ToolchainInfo): boolean {
  // the compiler binary itself decides "installed" (a pre-created empty
  // bin/ skeleton must not count); synthetic records without compilerC fall
  // back to the old bin/ presence probe
  if (typeof t.compilerC === 'string' && t.compilerC) {
    if (host() === 'win32') {
      return /\.(exe|cmd|bat)$/i.test(t.compilerC) ? fs.existsSync(t.compilerC) : toolFileExists(t.compilerC);
    }
    return toolFileExists(t.compilerC);
  }
  return fs.existsSync(path.join(t.dir, 'bin'));
}

/** Partition `install.toolchains` into disk-available vs missing entries using
 *  the same rule as `findMissingRequestedToolchain` (keeps synthetic test stubs
 *  whose `install.root` does not exist on disk working — R20-nit-10). */
export function partitionInstalledToolchains(install: MrsInstall): {
  installed: ToolchainInfo[];
  missing: ToolchainInfo[];
} {
  const valid = Array.isArray(install.toolchains) ? install.toolchains.filter((t) => t && typeof t.name === 'string') : [];
  const installed = valid.filter(isToolchainInstalledOnDisk);
  const realRootOnDisk = Boolean(install.root && fs.existsSync(install.root));
  if (installed.length > 0 || realRootOnDisk) {
    const instSet = new Set(installed);
    return { installed, missing: valid.filter((t) => !instSet.has(t)) };
  }
  return { installed: valid, missing: [] };
}

function resolveRequestedToolchainName(
  request: string,
  rvGccVersion?: string,
  storedPrefix?: string
): { name: string; source: 'setting' | 'project' } | null {
  const req = typeof request === 'string' ? request.trim() : 'auto';
  if (req && req.toLowerCase() !== 'auto') {
    return { name: req, source: 'setting' };
  }
  if (rvGccVersion === '12') return { name: 'GCC12', source: 'project' };
  if (rvGccVersion === '15') return { name: 'GCC15', source: 'project' };
  if (rvGccVersion === '8') return { name: 'GCC8', source: 'project' };
  // R20-nit-9: unrecognized numeric rvGcc (e.g. `.14`) requests `GCC<n>`
  // explicitly instead of silently falling through to storedPrefix or first-installed.
  if (rvGccVersion && /^\d+$/.test(rvGccVersion)) {
    return { name: `GCC${rvGccVersion}`, source: 'project' };
  }
  if (storedPrefix === 'riscv-none-embed-') return { name: 'GCC8', source: 'project' };
  if (storedPrefix === 'riscv-wch-elf-') return { name: 'GCC12', source: 'project' };
  if (storedPrefix === 'riscv32-wch-elf-') return { name: 'GCC15', source: 'project' };
  return null;
}

/**
 * Check whether the toolchain requested by `mrvc.toolchain` or the project's
 * `.cproject` (`rvGccVersion` / `storedPrefix`) is actually installed in
 * `install`. Returns null when the requested toolchain is available (or when
 * no specific toolchain was requested and at least one toolchain is installed),
 * or a structured descriptor so build commands can alert the user and offer
 * one-click navigation to Project Properties / Settings instead of silently
 * compiling with a different GCC version.
 */
export function findMissingRequestedToolchain(
  install: MrsInstall | null,
  request: string,
  rvGccVersion?: string,
  storedPrefix?: string
): MissingToolchainInfo | null {
  if (!install || !Array.isArray(install.toolchains)) return null;
  const pool = partitionInstalledToolchains(install).installed;
  const available = pool.map((t) => t.name);
  const byName = new Set(available.map((n) => n.toLowerCase()));
  const wanted = resolveRequestedToolchainName(request, rvGccVersion, storedPrefix);

  if (wanted) {
    if (byName.has(wanted.name.toLowerCase())) return null;
    return { requested: wanted.name, source: wanted.source, available };
  }
  if (available.length === 0) {
    return { requested: 'RISC-V GCC', source: 'project', available: [] };
  }
  return null;
}

/**
 * Pick the toolchain for a project. Preference order:
 *   1. explicit request (GCC8/GCC12/GCC15, custom names, from settings)
 *   2. rvGcc option recorded in .cproject
 *   3. legacy command.prefix mapping
 *   4. first installed
 */
export function selectToolchain(
  install: MrsInstall | null,
  request: string,
  rvGccVersion?: string,
  storedPrefix?: string
): ToolchainInfo | null {
  if (!install || !Array.isArray(install.toolchains) || !install.toolchains.length) return null;
  // names fold: the settings value may spell 'gcc12' for an installed
  // 'GCC12', and the custom/installed merge dedup is already
  // case-insensitive — matching must agree (the doc comment says so too)
  const validToolchains = install.toolchains.filter((t) => t && typeof t.name === 'string');
  if (!validToolchains.length) return null;
  const installedToolchains = validToolchains.filter(isToolchainInstalledOnDisk);
  // Prefer toolchains actually present on disk when at least one exists (so a
  // manifest listing uninstalled GCC8/GCC12 alongside installed GCC15 never
  // picks a missing directory); keep full list fallback for synthetic tests.
  const pool = installedToolchains.length > 0 ? installedToolchains : validToolchains;
  const byName = new Map(pool.map((t) => [t.name.toLowerCase(), t]));
  const firstInstalled = () => pool[0];

  // R18-P3-7: malformed non-string `mrvc.toolchain` falls back safely to 'auto'
  const req = typeof request === 'string' ? request.trim() : 'auto';
  if (req && req !== 'auto' && byName.has(req.toLowerCase())) {
    return byName.get(req.toLowerCase())!;
  }
  if (rvGccVersion === '12') return byName.get('gcc12') ?? firstInstalled();
  if (rvGccVersion === '15') return byName.get('gcc15') ?? firstInstalled();
  if (rvGccVersion === '8') return byName.get('gcc8') ?? firstInstalled();
  if (rvGccVersion && /^\d+$/.test(rvGccVersion)) {
    return byName.get(`gcc${rvGccVersion}`) ?? firstInstalled();
  }
  if (storedPrefix === 'riscv-none-embed-') return byName.get('gcc8') ?? firstInstalled();
  if (storedPrefix === 'riscv-wch-elf-') return byName.get('gcc12') ?? firstInstalled();
  if (storedPrefix === 'riscv32-wch-elf-') return byName.get('gcc15') ?? firstInstalled();
  return firstInstalled();
}
