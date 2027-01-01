/**
 * Chip database (pure Node) — scans the MRS2 SDK component tree the same
 * way MRS2 builds its "Target MCU Type" picker:
 *   <SDK/default>/<ARCH>/<series>/NoneOS/*.zip  -> one chip model each
 *   <SDK/default>/<ARCH>/<series>/<series>-flash.json -> series-level
 *       MCU type ("type") and flash download address ("flash_address")
 * Chip series never change the OpenOCD config choice; the address rides on
 * the project .template (written by the properties Chip page).
 */
import * as fs from 'fs';
import * as path from 'path';
import type { MrsInstall } from './toolchain';

export interface ChipSupport {
  readProtectOpts: boolean;
  eraseCodeFlash: boolean;
  memoryAssign: boolean;
  eraseAll: boolean;
  program: boolean;
  verify: boolean;
  resetRun: boolean;
  spiPrintf: boolean;
  debugInterfaceMode: boolean;
}

export interface ChipSeries {
  /** series folder name, e.g. CH32H417 */
  name: string;
  /** RISC-V | ARM (top-level SDK folders) */
  arch: string;
  /** series-level MCU type from <series>-flash.json (defaults to the folder name) */
  mcuType: string;
  /** default flash download address from <series>-flash.json (may be empty) */
  flashAddress: string;
  /** chip models (NoneOS *.zip basenames), sorted */
  chips: string[];
  /** WCH-Link chip ID used by McuCompilerDll (flash.json "id") */
  id: number;
  /** per-chip hardware capability switches (flash.json "support_*") */
  support: ChipSupport;
  /** flash.json "special": one model whose flash control (id/type/support)
   *  differs from the series default — MRS2 swaps the whole control for it
   *  (current SDK: CH32V203CCT reports CH32V205's control, id 206) */
  special?: ChipSpecial;
}

export interface ChipSpecial {
  /** the model (zip basename) the override applies to */
  mcu: string;
  /** override MCU type ("type" of the corresponding control) */
  mcuType: string;
  /** override chip id (the "corresponding" control's id) */
  id: number;
  /** override capability switches (unlisted keys inherit the series values) */
  support: ChipSupport;
}

export interface ChipDb {
  /** false when the SDK component folder is missing (MRS2 without SDK) */
  available: boolean;
  series: ChipSeries[];
}

/** <MRS install components/WCH>/SDK/default (accepts either a resourcesDir
 *  string or a MrsInstall object so custom `components_folder` in MRS 3.2.0
 *  `registry.json` resolves accurately too). */
export function chipDbRoot(
  resourcesDirOrInstall: string | (Pick<MrsInstall, 'resourcesDir'> & Partial<Pick<MrsInstall, 'components' | 'kind'>>)
): string {
  if (typeof resourcesDirOrInstall === 'string') {
    return path.join(resourcesDirOrInstall, 'components', 'WCH', 'SDK', 'default');
  }
  if (resourcesDirOrInstall.kind !== 'toolchain' && resourcesDirOrInstall.components) {
    return path.join(resourcesDirOrInstall.components, 'SDK', 'default');
  }
  return path.join(resourcesDirOrInstall.resourcesDir, 'components', 'WCH', 'SDK', 'default');
}

/**
 * The series a project .template targets: "Series" names the SDK folder
 * directly, "Mcu Type" the flash.json "type" value, "MCU" a specific model —
 * MRS2's own fallback chain, in that order. Shared by the properties page and
 * the download target-chip guard so both resolve a project identically.
 */
export function seriesForTemplate(
  db: ChipDb,
  values: Record<string, string | undefined>
): ChipSeries | undefined {
  const get = (k: string) => (values[k] ?? '').trim();
  const series = get('Series');
  const mcuType = get('Mcu Type');
  const mcu = get('MCU');
  // MRS2 itself also tries `${mcu.slice(0,-1)}.zip` (its getFlashControl):
  // .template MCU values carry the full part number (CH32V203CCT6) while the
  // SDK template zip can drop the last character (CH32V203CCT.zip)
  const mcuShort = mcu.length > 1 ? mcu.slice(0, -1) : mcu;
  // Disambiguate duplicate Series folder names shared between ARM and RISC-V
  // in the MRS SDK (`ARM/CH56X` [CH563, id=0] vs `RISC-V/CH56X` [CH565/569, id=3],
  // and `ARM/CH57X` [CH579, id=0] vs `RISC-V/CH57X` [CH571/573, id=2]):
  //  1) If `MCU` matches one candidate's chip list, pick that exact candidate;
  //  2) Else if `Mcu Type` matches one candidate's mcuType or chip list (e.g.
  //     `{ Series: 'CH57X', 'Mcu Type': 'CH579' }` -> ARM/CH57X, R17-P3-3), pick it;
  //  3) Otherwise prefer RISC-V with a valid WCH-Link flash control `id > 0`.
  const mcuTypeUpper = mcuType.toUpperCase();
  const mcuTypeShort = mcuType.length > 1 ? mcuType.slice(0, -1) : mcuType;
  const pickBest = (candidates: ChipSeries[]): ChipSeries | undefined => {
    if (candidates.length <= 1) return candidates[0];
    if (mcu) {
      const exactMcu = candidates.find((s) => s.chips.includes(mcu) || s.chips.includes(mcuShort));
      if (exactMcu) return exactMcu;
    }
    if (mcuType) {
      const exactMcuTypeChip = candidates.find(
        (s) =>
          s.chips.some((c) => c.toUpperCase() === mcuTypeUpper || c.toUpperCase() === mcuTypeShort.toUpperCase()) ||
          (/^CH563/.test(mcuTypeUpper) && s.arch.toUpperCase() === 'ARM') ||
          (/^CH579/.test(mcuTypeUpper) && s.arch.toUpperCase() === 'ARM')
      );
      if (exactMcuTypeChip) return exactMcuTypeChip;
      const exactCaseMcuType = candidates.filter((s) => s.mcuType === mcuType);
      if (exactCaseMcuType.length === 1) return exactCaseMcuType[0];
      // Never let an ARM folder-name fallback (`id === 0`, e.g. `ARM/CH56X` or `ARM/CH57X`)
      // steal a case-insensitive `CH56x`/`CH57x` lookup from a RISC-V series with `id > 0`.
      const activeMcuTypeMatches = candidates.filter((s) => s.mcuType.toUpperCase() === mcuTypeUpper && s.id > 0);
      if (activeMcuTypeMatches.length > 0) {
        return (
          activeMcuTypeMatches.find((s) => s.arch.toUpperCase() === 'RISC-V') ??
          activeMcuTypeMatches[0]
        );
      }
    }
    return (
      candidates.find((s) => s.arch.toUpperCase() === 'RISC-V' && s.id > 0) ??
      candidates.find((s) => s.arch.toUpperCase() === 'RISC-V') ??
      candidates.find((s) => s.id > 0) ??
      candidates[0]
    );
  };
  // Normalize common MRS2 Mcu-Type-only template spellings when Series & MCU are blank (R17-P3-2 / R18-P3-1 / R18-P3-3 / R19-nit-8)
  const resolveCh581 = (): ChipSeries | undefined =>
    pickBest(db.series.filter((s) => s.name.toUpperCase() === 'CH585' || s.mcuType.toUpperCase() === 'CH585'));
  const resolveMcuTypeAlias = (): ChipSeries | undefined => {
    if (!mcuType) return undefined;
    const direct = pickBest(db.series.filter((s) => s.mcuType === mcuType));
    if (direct) return direct;
    const byChip = pickBest(
      db.series.filter((s) => s.chips.some((c) => c.toUpperCase() === mcuTypeUpper || c.toUpperCase() === mcuTypeShort.toUpperCase()))
    );
    if (byChip) return byChip;
    if (/^CH581/.test(mcuTypeUpper)) return resolveCh581();
    if (mcuTypeUpper === 'CH32F10X') {
      return pickBest(db.series.filter((s) => s.name.toUpperCase() === 'CH32F103' || s.name.toUpperCase().startsWith('CH32F10')));
    }
    if (mcuTypeUpper === 'CH32F20X') return pickBest(db.series.filter((s) => s.name.toUpperCase().startsWith('CH32F20')));
    if (mcuTypeUpper === 'CH32V00X') {
      return mcuType.endsWith('X')
        ? pickBest(db.series.filter((s) => s.mcuType.toUpperCase() === 'CH32V00X' || s.name.toUpperCase() === 'CH32V006'))
        : pickBest(db.series.filter((s) => s.name.toUpperCase() === 'CH32V003'));
    }
    if (mcuTypeUpper === 'CH32X033') return pickBest(db.series.filter((s) => s.name.toUpperCase().startsWith('CH32X03')));
    if (mcuTypeUpper === 'CH56X') return pickBest(db.series.filter((s) => s.name.toUpperCase() === 'CH56X'));
    if (mcuTypeUpper === 'CH32M10X') return pickBest(db.series.filter((s) => s.name.toUpperCase().startsWith('CH32M10')));
    return undefined;
  };
  // R18-P3-1 / R18-P3-3: concrete `MCU` (incl. CH581* -> CH585) MUST take
  // precedence over wildcard `Mcu Type` family aliases when `Series` is blank
  // so e.g. `{ 'Mcu Type': 'CH32F20x', MCU: 'CH32F208WBU6' }` resolves CH32F208.
  return (
    (series ? pickBest(db.series.filter((s) => s.name === series)) : undefined) ??
    (mcu ? pickBest(db.series.filter((s) => s.chips.includes(mcu))) : undefined) ??
    (mcuShort ? pickBest(db.series.filter((s) => s.chips.includes(mcuShort))) : undefined) ??
    (mcu && /^CH581/i.test(mcu) ? resolveCh581() : undefined) ??
    resolveMcuTypeAlias()
  );
}

/**
 * Infer a WCH-Link `chipId` (`flash.json` `id > 0`) from scanned source-file
 * prefixes (`startup_ch32v30x_D8C.S`, `ch32v30x_gpio.c`, `CH58x_sys.c`,
 * `startup_CH585.S`, `startup_ch32v00X.S`, `startup_ch32f10x.S`, …) and
 * optional `.template` hints for EVT projects missing complete `.template`
 * metadata (R16-P3-4 / R17-P3-2).
 */
export function inferChipIdFromSources(
  db: ChipDb,
  sourcePaths: readonly string[],
  hintValues?: Record<string, string | undefined>
): number {
  if (!db.available) return 0;

  const allWithId = db.series.filter((s) => s.id > 0);
  if (!allWithId.length) return 0;

  const chipMatchesPrefix = (chip: string, prefix: string): boolean => {
    const cu = chip.toUpperCase();
    if (cu === prefix || cu.startsWith(prefix)) return true;
    // Full part numbers with trailing package suffix (e.g. CH32V317VCT6 vs SDK zip CH32V317VCT)
    if (cu.length >= 6 && prefix.startsWith(cu)) return true;
    if (prefix.length > 6 && cu.startsWith(prefix.slice(0, -1))) return true;
    return false;
  };

  const findSeriesByToken = (rawTok: string): ChipSeries | undefined => {
    const prefix = rawTok.toUpperCase();
    // Known ARM-only WCH chips whose SDK series carry id=0: never cross-match RISC-V CH56X/CH57X.
    if (/^CH563/.test(prefix) || /^CH579/.test(prefix)) {
      return db.series.find((s) => s.arch.toUpperCase() === 'ARM' && s.chips.some((c) => c.toUpperCase().startsWith(prefix.slice(0, 5))));
    }
    // CH581M shares the CH585 flash control family (id 75) even though MRS3 SDK's CH585 chips list CH584*/CH585* (R17-P3-2)
    if (/^CH581/.test(prefix)) {
      return allWithId.find((s) => s.name.toUpperCase() === 'CH585' || s.mcuType.toUpperCase() === 'CH585');
    }
    // WCH SDK prefix aliases where source files use family wildcards that differ from folder names
    if (prefix === 'CH32F10X') {
      return allWithId.find((s) => s.name.toUpperCase() === 'CH32F103' || s.name.toUpperCase().startsWith('CH32F10'));
    }
    if (prefix === 'CH32F20X') {
      return allWithId.find((s) => s.name.toUpperCase().startsWith('CH32F20'));
    }
    if (prefix === 'CH32V00X') {
      // WCH SDK distinguishes CH32V002/004/005/006/007/CH32M007 (`ch32v00X`, uppercase X -> id 78)
      // from CH32V003 (`ch32v00x`, lowercase x -> id 9).
      if (rawTok.endsWith('X')) {
        return allWithId.find((s) => s.mcuType.toUpperCase() === 'CH32V00X' || s.name.toUpperCase() === 'CH32V006');
      }
      return allWithId.find((s) => s.name.toUpperCase() === 'CH32V003');
    }
    if (prefix === 'CH32X033') {
      return allWithId.find((s) => s.name.toUpperCase().startsWith('CH32X03'));
    }
    // R18-P3-4: MRS3 CH32X315 templates use startup_ch32x3x5.S
    if (prefix === 'CH32X3X5' || /^CH32X315/.test(prefix)) {
      return allWithId.find((s) => s.name.toUpperCase() === 'CH32X315');
    }
    const isArmPrefix = /^CH32F\d/.test(prefix);
    const ordered = isArmPrefix
      ? [
          ...allWithId.filter((s) => s.arch.toUpperCase() === 'ARM'),
          ...allWithId.filter((s) => s.arch.toUpperCase() !== 'ARM'),
        ]
      : [
          ...allWithId.filter((s) => s.arch.toUpperCase() === 'RISC-V'),
          ...allWithId.filter((s) => s.arch.toUpperCase() !== 'RISC-V'),
        ];
    return (
      ordered.find((s) => s.name.toUpperCase() === prefix) ??
      ordered.find((s) => s.mcuType.toUpperCase() === prefix) ??
      ordered.find((s) => s.chips.some((c) => chipMatchesPrefix(c, prefix))) ??
      ordered.find((s) => s.mcuType.toUpperCase().split('/').some((seg) => seg === prefix || `CH${seg}` === prefix))
    );
  };

  // R18-P3-2: apply per-model `series.special` overrides (e.g. CH32V203CCT6 -> id 206)
  // whenever a concrete part token matches `series.special.mcu`, matching `chipForTemplate`.
  const effectiveSeriesId = (series: ChipSeries, rawTok?: string): number => {
    if (series.special && rawTok) {
      const spU = series.special.mcu.toUpperCase();
      const tokU = rawTok.toUpperCase();
      const tokShort = tokU.length > 1 ? tokU.slice(0, -1) : tokU;
      if (spU === tokU || spU === tokShort || (spU.length >= 6 && tokU.startsWith(spU))) {
        return series.special.id > 0 ? series.special.id : 0;
      }
    }
    return series.id > 0 ? series.id : 0;
  };

  // 1. Check any explicit `.template` hints first (Series / Mcu Type / MCU / Target Path)
  if (hintValues) {
    const exact = chipForTemplate(db, hintValues);
    if (exact) return exact.id > 0 ? exact.id : 0;
    for (const field of ['MCU', 'Series', 'Mcu Type', 'Target Path']) {
      const val = (hintValues[field] ?? '').trim();
      if (!val) continue;
      const tokM = val.match(/\b(CH(?:32[A-Z]\d{2,3}[A-Z0-9]*|5\d{2}[A-Z0-9]*))/i);
      if (tokM) {
        const hit = findSeriesByToken(tokM[1]);
        if (hit) return effectiveSeriesId(hit, tokM[1]);
      }
    }
  }

  if (!sourcePaths.length) return 0;

  // 2. Prefer startup_*.S files over generic peripheral drivers (e.g. startup_CH581.S
  //    resolves CH585 [id 75] via CH581 family alias before generic CH58x_sys.c matches CH58X [id 7]).
  const startupFiles: string[] = [];
  const otherFiles: string[] = [];
  for (const p of sourcePaths) {
    const base = p.replace(/\\/g, '/').split('/').pop() ?? '';
    if (/^startup_/i.test(base)) startupFiles.push(base);
    else otherFiles.push(base);
  }
  for (const rawBase of [...startupFiles, ...otherFiles]) {
    const m = rawBase.match(/^startup_(ch[0-9a-z]+?)[_.]/i) ?? rawBase.match(/^(ch[0-9]+[a-z0-9]*?)_/i);
    if (!m) continue;
    const hit = findSeriesByToken(m[1]);
    if (hit) return effectiveSeriesId(hit, m[1]);
  }
  return 0;
}

export interface ChipControl {
  /** the resolved series (SDK folder) */
  series: ChipSeries;
  /** the flash-control id MRS2 would use for this project — the series id, or
   *  the "special" override when the .template MCU is that one model */
  id: number;
  /** display type of the effective control (special.type when overridden) */
  mcuType: string;
  /** capability switches of the effective control */
  support: ChipSupport;
}

/**
 * The project's effective flash control — MRS2's getFlashControl() end result.
 * Kept separate from seriesForTemplate because flash.json may override the
 * whole control for ONE model ("special", e.g. CH32V203CCT -> CH32V205 flash
 * control id 206): comparing the series id against the linked chip would
 * raise a false mismatch on exactly those boards.
 */
export function chipForTemplate(
  db: ChipDb,
  values: Record<string, string | undefined>
): ChipControl | undefined {
  const series = seriesForTemplate(db, values);
  if (!series) return undefined;
  const mcu = (values['MCU'] ?? '').trim();
  const sp = series.special;
  // same zip-name tolerance as seriesForTemplate (CH32V203CCT6 -> CCT.zip)
  if (sp && mcu && (sp.mcu === mcu || sp.mcu === mcu.slice(0, -1))) {
    return { series, id: sp.id, mcuType: sp.mcuType, support: sp.support };
  }
  return { series, id: series.id, mcuType: series.mcuType, support: series.support };
}

export interface ChipTargetMismatch {
  /** the chip on the link (all series sharing its family id, deduped) */
  connected: string;
  /** the project's target chip (its .template MCU, else the control type) */
  expected: string;
}

/**
 * The download target-chip decision, pure so it can be tested without a
 * link: MRS2/MRS3 hand the PROJECT's flash-control id to
 * MRSFunc_FlashOperationExB and the DLL answers 10006 "Chip type mismatch."
 * when the connected chip differs. MRVC flashes through OpenOCD, so the same
 * comparison is made before the spawn — but only on a TRUSTED query result:
 * GetLinkedMCUID without a completed init answers the LINK's own id (LinkE
 * 2.23 -> 2/6, and 6 IS CH32V30x's family id), so an untrusted id must be
 * treated as unknown (skip) instead of compared — otherwise the guard would
 * silently pass a real mismatch for V30x projects and warn falsely for every
 * other family.
 */
export function chipTargetMismatch(
  db: ChipDb,
  values: Record<string, string | undefined>,
  linkedId: number | undefined,
  linkedTrusted: boolean
): ChipTargetMismatch | undefined {
  if (!db.available || !linkedTrusted) return undefined;
  const expected = chipForTemplate(db, values);
  if (!expected || expected.id <= 0) return undefined;
  if (linkedId === undefined || linkedId <= 0) return undefined;
  if (expected.id === linkedId) return undefined;
  const matches = db.series.filter((s) => s.id === linkedId);
  if (!matches.length) return undefined; // id outside this SDK — stay silent
  // several series can share a family id (78 = CH32M007 and CH32V002/4/5/6/7);
  // list every candidate so the warning cannot name the wrong one
  const connected = [...new Set(matches.map((s) => s.mcuType || s.name))].join(' / ');
  const expectedLabel = (values['MCU'] ?? '').trim() || expected.mcuType || expected.series.name;
  return { connected, expected: expectedLabel };
}

/** the bits of a queryMcuId result the guard consumes */
export interface LinkedChipQueryResult {
  result?: number;
  initState?: string;
}

/**
 * The guard's orchestration order, transport-free so the "never query the
 * link without a resolvable project target" rule is testable. EVT trees can
 * ship without .template — the download still works (address inferred from
 * sources) but the target chip is then unknown, and querying the link first
 * would add a pointless OpenDevice round trip (1–3 s on the Windows
 * PowerShell bridge) to every such download. Only a known target reaches
 * the query; its result is trusted only when the init sequence completed.
 */
export async function guardLinkedChip(
  db: ChipDb,
  values: Record<string, string | undefined>,
  query: () => Promise<LinkedChipQueryResult>
): Promise<ChipTargetMismatch | undefined> {
  const expected = chipForTemplate(db, values);
  if (!expected || expected.id <= 0) return undefined;
  const r = await query();
  return chipTargetMismatch(db, values, r.result, r.initState === 'ok');
}

interface ChipDbCacheEntry {
  sig: string;
  db: ChipDb;
}

const chipDbCache = new Map<string, ChipDbCacheEntry>();

/** Clear the in-memory `scanChipDb` cache (for unit tests or explicit refresh). */
export function clearChipDbCache(): void {
  chipDbCache.clear();
}

/** Cheap directory-mtime signature for `sdkDir`, its arch folders, and each
 *  series' `NoneOS` + `<series>-flash.json` so repeated downloads and
 *  Properties opens avoid re-reading 40+ SDK JSON files while still
 *  invalidating immediately if any series SDK payload is updated in place. */
function chipDbSignature(sdkDir: string, archDirs: fs.Dirent[]): string {
  const parts: string[] = [];
  try {
    const rootSt = fs.statSync(sdkDir);
    parts.push(`root:${rootSt.mtimeMs}`);
  } catch {
    return '';
  }
  for (const archDir of archDirs) {
    if (!archDir.isDirectory()) continue;
    const archPath = path.join(sdkDir, archDir.name);
    try {
      const st = fs.statSync(archPath);
      parts.push(`${archDir.name}:${st.mtimeMs}`);
    } catch {
      continue;
    }
    let seriesDirs: fs.Dirent[];
    try {
      seriesDirs = fs.readdirSync(archPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const sDir of seriesDirs) {
      if (!sDir.isDirectory()) continue;
      const noneOs = path.join(archPath, sDir.name, 'NoneOS');
      const noneOsFlashJson = path.join(noneOs, `${sDir.name}-flash.json`);
      let nMtime = 0;
      let fMtime = 0;
      try {
        nMtime = fs.statSync(noneOs).mtimeMs;
      } catch {
        // missing NoneOS
      }
      try {
        fMtime = fs.statSync(noneOsFlashJson).mtimeMs;
      } catch {
        // missing flash.json
      }
      parts.push(`${archDir.name}/${sDir.name}:${nMtime}:${fMtime}`);
    }
  }
  return parts.join('|');
}

export function scanChipDb(sdkDir: string): ChipDb {
  const db: ChipDb = { available: false, series: [] };
  let archDirs: fs.Dirent[];
  try {
    archDirs = fs.readdirSync(sdkDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return db;
  }
  const cacheKey = path.resolve(sdkDir);
  const sig = chipDbSignature(sdkDir, archDirs);
  if (sig) {
    const cached = chipDbCache.get(cacheKey);
    if (cached && cached.sig === sig) return cached.db;
  }
  let degraded = false;
  for (const archDir of archDirs) {
    if (!archDir.isDirectory()) continue;
    const archPath = path.join(sdkDir, archDir.name);
    let seriesDirs: fs.Dirent[];
    try {
      seriesDirs = fs.readdirSync(archPath, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') degraded = true;
      continue;
    }
    for (const seriesDir of seriesDirs.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!seriesDir.isDirectory()) continue;
      const name = seriesDir.name;
      const noneOs = path.join(archPath, name, 'NoneOS');
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(noneOs, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') degraded = true;
        continue; // no NoneOS payload -> not selectable in MRS2 either
      }
      const chips = entries
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
        .map((e) => e.name.slice(0, -4))
        .sort((a, b) => a.localeCompare(b));
      if (!chips.length) continue;
      let mcuType = name;
      let flashAddress = '';
      let id = 0;
      let special: ChipSpecial | undefined;
      const support: ChipSupport = {
        readProtectOpts: false,
        eraseCodeFlash: false,
        memoryAssign: false,
        eraseAll: false,
        program: false,
        verify: false,
        resetRun: false,
        spiPrintf: false,
        debugInterfaceMode: false,
      };
      try {
        const flash = JSON.parse(fs.readFileSync(path.join(noneOs, `${name}-flash.json`), 'utf-8'));
        if (typeof flash.type === 'string' && flash.type) mcuType = flash.type;
        if (typeof flash.flash_address === 'string') flashAddress = flash.flash_address;
        if (typeof flash.id === 'number') id = flash.id;
        for (const key of Object.keys(support) as Array<keyof ChipSupport>) {
          if (typeof flash[`support_${key}`] === 'boolean') support[key] = flash[`support_${key}`];
        }
        // MRS2's per-model override: chip.flashControl = special.corresponding
        const sp = flash.special;
        const cor = sp?.corresponding;
        if (sp && typeof sp.mcu === 'string' && sp.mcu && cor && typeof cor.id === 'number') {
          const spSupport: ChipSupport = { ...support };
          for (const key of Object.keys(spSupport) as Array<keyof ChipSupport>) {
            if (typeof cor[`support_${key}`] === 'boolean') spSupport[key] = cor[`support_${key}`];
          }
          special = {
            mcu: sp.mcu,
            mcuType: typeof cor.type === 'string' && cor.type ? cor.type : mcuType,
            id: cor.id,
            support: spSupport,
          };
        }
      } catch (e) {
        // R16-P3-5: do not poison the session-level cache if flash.json failed
        // with a transient I/O or JSON parse error (EBUSY/EACCES/partial write).
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') degraded = true;
      }
      db.series.push({ name, arch: archDir.name, mcuType, flashAddress, chips, id, support, special });
    }
  }
  db.available = db.series.length > 0;
  if (sig && !degraded) chipDbCache.set(cacheKey, { sig, db });
  return db;
}
