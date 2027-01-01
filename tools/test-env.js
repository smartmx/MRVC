/**
 * Shared environment resolution for the test scripts.
 *
 * Goal: every suite must be runnable on ANY machine.
 *   - Real test corpora (EVT trees) are optional: point MRVC_TEST_EVT_ROOT at
 *     the directory that holds them, or set a per-family override
 *     MRVC_TEST_<FAMILY>_EVT. Without either, a suite SKIPs (exit 0) instead
 *     of failing. The legacy developer paths are kept only as a best-effort
 *     fallback so the original dev machine needs no configuration.
 *   - The MounRiver install (make / toolchain / chip database) resolves from
 *     MRVC_TEST_MRS2 / MRVC_TEST_MRS3 (or MRS2_HOME / MRS3_HOME), then the
 *     platform's conventional install locations. When an explicit override is
 *     set, it is trimmed and authoritative (no silent fallback on typos).
 *     Tests that need it SKIP when none is found.
 *
 * Central environment contract (handled here; documented in README's 开发 section):
 *   MRVC_TEST_EVT_ROOT   path-delimited list of directories to search for
 *                        <FAMILY>EVT/EXAM, <FAMILY>_EVT/EXAM, <FAMILY>_EVT,
 *                        <FAMILY>/EXAM, <FAMILY>/EVT/V* /EXAM, <FAMILY>/V* /EXAM,
 *                        <FAMILY>EVT/V* /EXAM or <FAMILY>_EVT/V* /EXAM layouts
 *   MRVC_TEST_<FAMILY>_EVT  exact EXAM directory for one family (highest priority;
 *                        no silent fallback when set to a non-existent path)
 *   MRVC_TEST_MRS2       MRS2 install root        (default: platform conventional)
 *   MRVC_TEST_MRS3       MRS3 install root        (default: platform conventional)
 *   MRS2_HOME/MRS3_HOME  fallback names for the same
 *   MRVC_TEST_MAKE       explicit make executable (default: from the install)
 *   MRVC_TEST_LEGACY=0   disable hardcoded legacy developer path fallbacks
 *                        (does not disable platform conventional MRS roots;
 *                        set MRVC_TEST_MRS2/MRS3 explicitly to override those)
 *
 * Suite-specific environment variables (read directly by individual suites):
 *   MRVC_TEST_CH592_RTOS exact CH592 RTOS source tree (tools/enhancements-test.js)
 *   MRVC_TEST_CPP_PROJECT C++ project directory       (tools/webview-test.js)
 */
const fs = require('fs');
const path = require('path');

const PLATFORM_LAYER = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

/** Legacy developer EVT fallbacks — best effort only (opt out with MRVC_TEST_LEGACY=0). */
const LEGACY_EVT = {
  CH585: ['E:/Projects/MRS_VSCODE/TEST/CH585EVT/EXAM', 'F:/CH585/EVT/V1_2/EXAM', 'E:/WORK/CH585/V1_7/EXAM'],
  CH587: ['E:/Projects/MRS_VSCODE/TEST/CH587EVT/EXAM', 'F:/CH587/EVT/V1_0/EXAM', 'E:/WORK/CH587/V1_1/EXAM'],
  CH573: ['F:/CH573/EVT/V2_4/EXAM'],
  CH32V307: ['E:/Projects/MRS_VSCODE/TEST/CH32V307EVT/EXAM', 'F:/CH32V307/EVT/V2_9/EXAM'],
  CH32H417: ['E:/Projects/MRS_VSCODE/TEST/CH32H417EVT/EXAM', 'F:/CH32H417/EVT/V1_0/EXAM'],
  CH592: ['E:/Projects/MRS_VSCODE/TEST/CH592EVT/EXAM', 'F:/CH592/EVT/V1_0/EXAM'],
  CH394Q: ['F:/MyProjects/MRS2_VSCODE/CH394QEVT', 'F:/MyProjects/MRS2_VSCODE/CH394QEVT/CH394Q__DHCP_CLIENT'],
};

/** Conventional install roots a fresh machine would have. */
const CONVENTIONAL_MRS = {
  win32: {
    mrs2: ['C:/MounRiver/MounRiver_Studio2', 'D:/MounRiver/MounRiver_Studio2'],
    mrs3: ['C:/MounRiver/MounRiver_Studio3', 'D:/MounRiver/MounRiver_Studio3'],
  },
  linux: { mrs2: [], mrs3: ['/usr/share/MRS3/MRS-linux-x64'] },
  darwin: { mrs2: [], mrs3: ['/Applications/MounRiver Studio 3.app'] },
};

function isDir(p) {
  try {
    return !!p && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
function legacyEnabled() {
  return process.env.MRVC_TEST_LEGACY !== '0';
}
function envScalar(name) {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
function envList(name) {
  const v = process.env[name];
  return v ? v.split(path.delimiter).map((s) => s.trim()).filter(Boolean) : [];
}

/** Resolve MRS 3.2.0+ split `MRSResources` (via IDE/registry.json or sibling MRSResources) when present.
 *  Returns { res, compFolder } so callers can locate the WCH components dir too. */
function splitExternalResourcesInfo(installRoot) {
  if (!installRoot) return undefined;
  const ideDir = path.join(installRoot, 'IDE');
  const regPath = path.join(ideDir, 'registry.json');
  let compFolder = 'components';
  if (isFile(regPath)) {
    try {
      const regText = fs.readFileSync(regPath, 'utf-8').replace(/^\uFEFF/, '');
      const reg = JSON.parse(regText);
      if (typeof reg.components_folder === 'string' && reg.components_folder.trim()) compFolder = reg.components_folder.trim();
      if (typeof reg.external_resources_path === 'string' && reg.external_resources_path.trim()) {
        const raw = reg.external_resources_path.trim();
        const ext = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ideDir, raw);
        if (isFile(path.join(ext, compFolder, 'WCH', 'manifest.json'))) return { res: ext, compFolder };
      }
    } catch {
      // fall through to sibling MRSResources
    }
  }
  const sib = path.join(installRoot, 'MRSResources');
  if (isFile(path.join(sib, compFolder, 'WCH', 'manifest.json'))) return { res: sib, compFolder };
  if (compFolder !== 'components' && isFile(path.join(sib, 'components', 'WCH', 'manifest.json'))) {
    return { res: sib, compFolder: 'components' };
  }
  return undefined;
}

function splitExternalResourcesDir(installRoot) {
  const info = splitExternalResourcesInfo(installRoot);
  return info ? info.res : undefined;
}

/** The `components/WCH` dir of an install (classic, POSIX 3.2 single-tree, or
 *  the Windows 3.2 split MRSResources with its registry components_folder). */
function wchComponentsDir(installRoot, layer = PLATFORM_LAYER) {
  if (!installRoot) return undefined;
  if (layer === 'darwin') {
    const mac = path.join(installRoot, 'Contents', 'Resources', 'app', 'resources', 'darwin', 'components', 'WCH');
    if (isFile(path.join(mac, 'manifest.json'))) return mac;
  }
  const classic = path.join(installRoot, 'resources', 'app', 'resources', layer, 'components', 'WCH');
  if (isFile(path.join(classic, 'manifest.json'))) return classic;
  const split = splitExternalResourcesInfo(installRoot);
  if (split) return path.join(split.res, split.compFolder, 'WCH');
  return classic;
}

/** Components base dir: `<install>/MRSResources` on MRS 3.2.0+ split Windows,
 *  else `<install>/resources/app/resources/<layer>` (macOS: `Contents/Resources/...`). */
function resourcesDir(installRoot, layer = PLATFORM_LAYER) {
  if (!installRoot) return undefined;
  if (layer === 'darwin') {
    const mac = path.join(installRoot, 'Contents', 'Resources', 'app', 'resources', 'darwin');
    if (isDir(mac)) return mac;
  }
  const classic = path.join(installRoot, 'resources', 'app', 'resources', layer);
  if (isFile(path.join(classic, 'components', 'WCH', 'manifest.json'))) return classic;
  const split = splitExternalResourcesDir(installRoot);
  if (split) return split;
  return classic;
}

/** IDE platform resources layer (where `others/Build_Tools/Make/bin` lives). */
function appResourcesDir(installRoot, layer = PLATFORM_LAYER) {
  if (!installRoot) return undefined;
  if (layer === 'darwin') {
    const mac = path.join(installRoot, 'Contents', 'Resources', 'app', 'resources', 'darwin');
    if (isDir(mac)) return mac;
  }
  const ideRes = path.join(installRoot, 'IDE', 'resources', 'app', 'resources', layer);
  if (isDir(ideRes)) return ideRes;
  return path.join(installRoot, 'resources', 'app', 'resources', layer);
}

/**
 * Detect MRS generation ('mrs2' | 'mrs3' | 'unknown') using the same signals
 * as src/core/toolchain.ts: product.json branding first, then launcher name.
 */
function detectMrsFlavor(root) {
  if (!root || !isDir(root)) return 'unknown';
  const prodCandidates = [
    path.join(root, 'Contents', 'Resources', 'app', 'product.json'),
    path.join(root, 'resources', 'app', 'product.json'),
    path.join(root, 'IDE', 'resources', 'app', 'product.json'),
  ];
  for (const prod of prodCandidates) {
    if (!isFile(prod)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(prod, 'utf-8'));
      const branding = `${j.nameShort ?? ''} ${j.applicationName ?? ''}`.toLowerCase();
      if (/studio\s*3|studio-3/.test(branding)) return 'mrs3';
      if (/studio\s*2|studio-2/.test(branding)) return 'mrs2';
    } catch {
      // malformed product.json -> fall through to launcher probe
    }
  }
  for (const dir of [root, path.join(root, 'IDE')]) {
    try {
      if (!isDir(dir)) continue;
      const names = fs.readdirSync(dir).map((n) => n.toLowerCase());
      if (names.includes('mounriver studio 3.exe') || names.includes('mounriver-studio 3')) return 'mrs3';
      if (names.includes('mounriver studio 2.exe') || names.includes('mounriver-studio 2')) return 'mrs2';
    } catch {
      // unreadable dir
    }
  }
  return 'unknown';
}

/**
 * Is this directory a MounRiver install root (optionally matching 'mrs2'|'mrs3')?
 * Requires the WCH manifest marker (no loose `components/` directory match) and
 * rejects cross-generation mismatches when generation metadata/launcher is present.
 */
function isMrsInstall(root, expectedKind) {
  if (!root || !isDir(root)) return false;
  const wch = wchComponentsDir(root, PLATFORM_LAYER);
  const hasManifest =
    (!!wch && isFile(path.join(wch, 'manifest.json'))) ||
    isFile(path.join(root, 'resources', 'app', 'resources', 'win32', 'components', 'WCH', 'manifest.json')) ||
    isFile(path.join(root, 'components', 'WCH', 'manifest.json'));
  if (!hasManifest) return false;
  if (expectedKind === 'mrs2' || expectedKind === 'mrs3') {
    const flavor = detectMrsFlavor(root);
    if (flavor !== 'unknown' && flavor !== expectedKind) return false;
  }
  return true;
}

/**
 * Resolve the MRS install root for 'mrs2'/'mrs3'.
 * Order: MRVC_TEST_MRSx > MRSx_HOME > conventional (win C:/D:, linux .deb,
 * macOS .app). When an explicit override var is set (non-empty after trim),
 * it is authoritative — typos do not silently fall back to conventional roots.
 */
function mrs(kind = 'mrs2') {
  const explicit = (
    kind === 'mrs2'
      ? [envScalar('MRVC_TEST_MRS2'), envScalar('MRS2_HOME')]
      : [envScalar('MRVC_TEST_MRS3'), envScalar('MRS3_HOME')]
  ).filter(Boolean);
  if (explicit.length > 0) {
    return explicit.find((p) => isDir(p) && isMrsInstall(p, kind));
  }
  const conventional = CONVENTIONAL_MRS[process.platform]?.[kind] ?? CONVENTIONAL_MRS.win32[kind];
  return conventional.find((p) => isDir(p) && isMrsInstall(p, kind));
}

/** Bundled make executable (or authoritative MRVC_TEST_MAKE override). */
function make(kind = 'mrs2') {
  const explicitMake = envScalar('MRVC_TEST_MAKE');
  if (explicitMake !== undefined) return isFile(explicitMake) ? explicitMake : undefined;
  const root = mrs(kind);
  if (!root) return undefined;
  const dir = path.join(appResourcesDir(root, PLATFORM_LAYER) ?? '', 'others', 'Build_Tools', 'Make', 'bin');
  const exe = process.platform === 'win32' ? 'make.exe' : 'make';
  const p = path.join(dir, exe);
  return isFile(p) ? p : undefined;
}

/** Directory holding the RISC-V GCC toolchains (for PATH injection). */
function toolchainDir(kind = 'mrs2') {
  const root = mrs(kind);
  if (!root) return undefined;
  const wch = wchComponentsDir(root, PLATFORM_LAYER);
  return path.join(wch ?? path.join(resourcesDir(root, PLATFORM_LAYER) ?? '', 'components', 'WCH'), 'Toolchain');
}

/** Search a root list for an EXAM directory of `family` (any version, newest first). */
function searchRoots(family, roots) {
  const fam = String(family).toUpperCase();
  for (const root of roots) {
    if (!isDir(root)) continue;
    const direct = [
      path.join(root, fam + 'EVT', 'EXAM'),
      path.join(root, fam + '_EVT', 'EXAM'),
      path.join(root, fam + '_EVT'),
      path.join(root, fam, 'EXAM'),
    ];
    for (const d of direct) if (isDir(d)) return d;
    // <root>/<FAM>/EVT/V*/EXAM, <root>/<FAM>/V*/EXAM, <root>/<FAM>EVT/V*/EXAM, <root>/<FAM>_EVT/V*/EXAM
    const famDirs = [path.join(root, fam), path.join(root, fam + 'EVT'), path.join(root, fam + '_EVT')].filter(isDir);
    for (const fd of famDirs) {
      const versionHosts = [fd, path.join(fd, 'EVT')].filter(isDir);
      for (const vh of versionHosts) {
        let versions = [];
        try {
          versions = fs.readdirSync(vh).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        } catch {
          continue;
        }
        for (const v of versions) {
          const d = path.join(vh, v, 'EXAM');
          if (isDir(d)) return d;
        }
      }
    }
  }
  return undefined;
}

/**
 * EXAM directory for a chip family ('CH585', 'CH32V307', ...).
 * Order: MRVC_TEST_<FAMILY>_EVT (exact, authoritative when set) >
 * MRVC_TEST_EVT_ROOT search > legacy developer fallbacks (unless MRVC_TEST_LEGACY=0).
 */
function evtRoot(family) {
  const fam = String(family).toUpperCase();
  const exact = envScalar('MRVC_TEST_' + fam + '_EVT');
  if (exact !== undefined) return isDir(exact) ? exact : undefined;
  const fromRoots = searchRoots(fam, envList('MRVC_TEST_EVT_ROOT'));
  if (fromRoots) return fromRoots;
  if (legacyEnabled()) {
    const legacy = LEGACY_EVT[fam] || [];
    // legacy entries point at the family EXAM root (or, for CH394Q, the
    // family folder / single-project fallback) and are returned as-is
    return legacy.find((p) => isDir(p));
  }
  return undefined;
}

/** A project inside the family's EXAM tree, e.g. evtProject('CH585','LED'). */
function evtProject(family, rel) {
  const root = evtRoot(family);
  if (!root) return undefined;
  const p = path.join(root, ...String(rel).split('/'));
  return isDir(p) ? p : undefined;
}

module.exports = {
  PLATFORM_LAYER,
  legacyEnabled,
  evtRoot,
  evtProject,
  mrs,
  make,
  toolchainDir,
  resourcesDir,
  appResourcesDir,
  detectMrsFlavor,
  isMrsInstall,
  isDir,
  isFile,
};
