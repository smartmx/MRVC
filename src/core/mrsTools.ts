/**
 * MRS Tools launcher paths (pure Node) — resolves the external tools that
 * MRS2/MRS3's Tools menu starts across both classic (<= 3.1.0) and MRS 3.2.0+
 * layouts:
 *   classic <= 3.1.0:
 *     component layout: <res>/components/WCH/Others/<comp>/default/<exe>
 *     flat others:      <appRes>/others/<dir>/<exe>
 *   MRS 3.2.0+:
 *     flat components:  <components>/<LinkUtility|ISPTool|WCHTouchKeyTool|WCHGUIDesigner|WCHToolKit>/default/<exe>
 *     flat others:      <appRes>/others/HexBinStudio/HexBinStudio.exe
 *     COMTransmit:      external WCH app (`C:\WCH.CN\App\COMTransmit*\COMTransmit.exe`) when not bundled
 * Every entry is existence-checked: the GUI tools ship only in the Windows
 * installs, so on Linux/macOS (and for a standalone toolchain root) all of
 * them resolve to '' and the commands degrade to a not-found message.
 */
import * as fs from 'fs';
import * as path from 'path';
import { appResourcesDirOf, isMrsVersionAtLeast, MrsInstall, resolveWchComponentDir, WchComponentKey } from './toolchain';

export interface MrsTools {
  linkUtility: string;
  ispStudio: string;
  touchkeyTool: string;
  uiDesigner: string;
  hexBinStudio: string;
  comTransmit: string;
  /** MRS3-only: the WCH ToolKit launcher (component WCHToolKit). MRS2 ships no
   *  such component, so this resolves to '' there — and the menu item, gated on
   *  the ACTIVE installation being MRS3, is not offered at all. */
  wchToolKit: string;
}

/** Optional external COMTransmit lookup (matching MRS 3.2.0's `callComTransmit`
 *  which scans `C:\WCH.CN\App\COMTransmit*\COMTransmit.exe` after COMTransmit
 *  was unbundled from the IDE tree). */
function findExternalComTransmit(appBase = 'C:\\WCH.CN\\App'): string {
  try {
    if (!fs.existsSync(appBase)) return '';
    for (const entry of fs.readdirSync(appBase)) {
      if (!entry.toLowerCase().includes('comtransmit')) continue;
      const cand = path.join(appBase, entry, 'COMTransmit.exe');
      if (fs.existsSync(cand)) return cand;
    }
  } catch {
    // ignore unreadable directory
  }
  return '';
}

/** resolve every tool executable; empty string = that component is missing.
 *  linkUtility is existence-checked like the rest (0.3.7 round1 P3.1 exposed
 *  it: `install.linkUtilityExe` is only the EXPECTED path, and the old
 *  all-six gate happened to mask the unchecked value — with one key per tool
 *  it would have shown a launcher whose exe is absent) */
export function resolveMrsTools(install: MrsInstall, opts?: { externalAppBase?: string }): MrsTools {
  const appRes = appResourcesDirOf(install);
  const othersFlat = path.join(appRes, 'others');
  const compTool = (key: WchComponentKey, exeName: string): string => {
    const p = path.join(resolveWchComponentDir(install, key), exeName);
    return fs.existsSync(p) ? p : '';
  };
  const flatTool = (rel: string): string => {
    const p = path.join(othersFlat, rel);
    return fs.existsSync(p) ? p : '';
  };
  const linkUtilityCand = install.linkUtilityExe ?? '';
  const linkUtility =
    linkUtilityCand && fs.existsSync(linkUtilityCand)
      ? linkUtilityCand
      : compTool('LinkUtility', 'WCH-LinkUtility.exe');
  const isMrs32 = install.layout === 'mrs3.2' || isMrsVersionAtLeast(install.mrsVersion, 3, 2, 0);
  const bundledComTransmit = flatTool(path.join('COMTransmit', 'COMTransmit.exe'));
  const comTransmit =
    bundledComTransmit ||
    (isMrs32 && install.kind === 'ide' ? findExternalComTransmit(opts?.externalAppBase) : '');
  return {
    linkUtility,
    ispStudio: compTool('ISPTool', 'WchIspStudio.exe'),
    touchkeyTool: compTool('WCHTouchKeyTool', 'WCHTouchKeyTool.exe'),
    uiDesigner: compTool('WCHGUIDesigner', 'WCHGUIDesigner.exe'),
    hexBinStudio: flatTool(path.join('HexBinStudio', 'HexBinStudio.exe')),
    comTransmit,
    wchToolKit: compTool('WCHToolKit', 'WCHToolKit.exe'),
  };
}

/**
 * Context key each `…` menu entry is gated on, by tool (0.3.7).
 * wchToolKit's entry is additionally gated on `mrvc.mrs3Active` in the menu
 * itself — MRS2 ships no such component.
 */
export const MRS_TOOL_CONTEXT_KEYS: Record<keyof MrsTools, string> = {
  linkUtility: 'mrvc.tool.linkUtility',
  ispStudio: 'mrvc.tool.ispStudio',
  touchkeyTool: 'mrvc.tool.touchkey',
  uiDesigner: 'mrvc.tool.uiDesigner',
  hexBinStudio: 'mrvc.tool.hexBinStudio',
  comTransmit: 'mrvc.tool.comTransmit',
  wchToolKit: 'mrvc.tool.wchToolKit',
};

/**
 * Which of the `…` menu's tools exist in the effective install — PER TOOL
 * (0.3.7 round1 P3.1: the first cut used ONE key for all six, so a single
 * missing exe hid the five working tools behind it). The GUI tools ship only
 * in Windows IDE installs: on Linux/macOS and for a standalone toolchain
 * root every exe is absent and every key is false without any further
 * check. Existence is the truth for Windows.
 */
export function mrsToolAvailability(
  install: MrsInstall | null | undefined,
  platform: NodeJS.Platform = process.platform
): Record<keyof MrsTools, boolean> {
  const tools = install && platform === 'win32' ? resolveMrsTools(install) : undefined;
  const out = {} as Record<keyof MrsTools, boolean>;
  for (const key of Object.keys(MRS_TOOL_CONTEXT_KEYS) as Array<keyof MrsTools>) {
    out[key] = !!tools && tools[key] !== '';
  }
  return out;
}
