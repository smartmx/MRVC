/*
 * MRS Tools path resolution tests: all tool executables must resolve against
 * the real installation (MRS2, and MRS3 when present); missing installations
 * degrade to empty strings. Also pins the MRS3-only WCHToolKit menu gating.
 */
const path = require('path');
const fs = require('fs');
const testEnv = require('./test-env.js');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

const { resolveMrsTools } = require('../out/core/mrsTools.js');
const { locateInstall } = require('../out/core/toolchain.js');

// prefer an env override, then the common install roots — lets the
// real-install assertions run on any machine with MRS2 installed
const MRS2_ROOT = testEnv.mrs('mrs2');
const inst2 = MRS2_ROOT ? locateInstall(MRS2_ROOT, { defaults: [] }) : null;

if (process.platform === 'win32' && inst2) {
  const t = resolveMrsTools(inst2);
  check('linkUtility resolved', !!t.linkUtility && fs.existsSync(t.linkUtility));
  check('ispStudio resolved (WchIspStudio.exe)', !!t.ispStudio && fs.existsSync(t.ispStudio) && /WchIspStudio\.exe$/.test(t.ispStudio));
  check('touchkeyTool resolved (WCHTouchKeyTool.exe)', !!t.touchkeyTool && fs.existsSync(t.touchkeyTool) && /WCHTouchKeyTool\.exe$/.test(t.touchkeyTool));
  check('uiDesigner resolved (WCHGUIDesigner.exe)', !!t.uiDesigner && fs.existsSync(t.uiDesigner) && /WCHGUIDesigner\.exe$/.test(t.uiDesigner));
  check('hexBinStudio resolved (flat others layout)', !!t.hexBinStudio && fs.existsSync(t.hexBinStudio) && /HexBinStudio\.exe$/.test(t.hexBinStudio));
  check('comTransmit resolved (flat others layout)', !!t.comTransmit && fs.existsSync(t.comTransmit) && /COMTransmit\.exe$/.test(t.comTransmit));
  check('all six shared tools present', [t.linkUtility, t.ispStudio, t.touchkeyTool, t.uiDesigner, t.hexBinStudio, t.comTransmit].every((p) => !!p));
  // MRS2 ships no WCHToolKit component: the MRS3-only entry stays empty here
  check('MRS2: no WCHToolKit component (MRS3-only tool) -> empty', t.wchToolKit === '');
} else {
  console.log('SKIP  real MRS2 installation not present');
}

// MRS3 — supports both classic (<= 3.1.0) and MRS 3.2.0+ split IDE/MRSResources layouts.
// GUI .exe tools only ship in Windows installs; on Linux/macOS resolveMrsTools degrades cleanly.
const MRS3_ROOT = testEnv.mrs('mrs3');
const inst3 = MRS3_ROOT ? locateInstall(MRS3_ROOT, { defaults: [] }) : null;
if (inst3) {
  const t3 = resolveMrsTools(inst3);
  if (process.platform === 'win32') {
    check(
      'MRS3: WCHToolKit resolved (WCHToolKit.exe)',
      !!t3.wchToolKit && fs.existsSync(t3.wchToolKit) && /WCHToolKit\.exe$/.test(t3.wchToolKit)
    );
    // MRS 3.2.0+ unbundled COMTransmit.exe (optional external install under C:\WCH.CN\App);
    // verify the bundled shared tools resolve across both 3.1.0 and 3.2.0+.
    const bundledSharedOk =
      !!t3.linkUtility &&
      !!t3.ispStudio &&
      !!t3.touchkeyTool &&
      !!t3.uiDesigner &&
      !!t3.hexBinStudio &&
      (inst3.layout === 'mrs3.2' || !!t3.comTransmit);
    check(
      `MRS3 (${inst3.mrsVersion || inst3.layout || 'classic'}): shared tools resolve`,
      bundledSharedOk
    );
  } else {
    check('MRS3 (POSIX): Windows GUI tool paths degrade cleanly to empty strings', Object.values(t3).every((v) => v === ''));
  }
} else {
  console.log('SKIP  real MRS3 installation not present');
}

// the menu item is gated on the ACTIVE installation being MRS3
{
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
  const cmd = pkg.contributes.commands.find((c) => c.command === 'mrvc.wchToolKit');
  check('menu: the mrvc.wchToolKit command is declared', !!cmd && typeof cmd.title === 'string');
  const item = pkg.contributes.menus['view/title'].find((m) => m.command === 'mrvc.wchToolKit');
  check('menu: it lives in the tools group of the view title menu', !!item && item.group === '4_tools@7');
  check('menu: shown only when MRS3 is the active installation', !!item && item.when.includes('mrvc.mrs3Active'));
  const nls = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.nls.json'), 'utf-8'));
  const nlsZh = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.nls.zh-cn.json'), 'utf-8'));
  check(
    'menu: both titles exist and mark the MRS3-only tool',
    /MRS3/.test(nls['command.mrvc.wchToolKit.title'] ?? '') && /MRS3/.test(nlsZh['command.mrvc.wchToolKit.title'] ?? '')
  );
}

// missing installation -> all empty, no throw
const empty = resolveMrsTools({
  root: '', resourcesDir: 'Z:/no/such/dir', kind: 'ide', components: '', makeBin: '', openocdExe: '', openocdCfg: '', linkUtilityExe: '', toolchains: [],
});
check('missing installation degrades to empty paths', Object.values(empty).every((v) => v === ''));

console.log(failures ? `\n${failures} FAILURES` : '\nall mrsTools tests passed');
process.exit(failures ? 1 : 0);
