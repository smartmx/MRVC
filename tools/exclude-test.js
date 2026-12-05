/*
 * Exclude/Include From Build tests (scratch copies + read-only real trees).
 * Covers: state query (named-entry + root-entry styles), token write
 * placement (MRS2 conventions), root-entry creation, persistence across
 * save/reload, scan + makefile effects, and token removal.
 */
const path = require('path');
const fs = require('fs');
const { Cproject } = require('../out/core/cproject.js');
const { scanSources, isLogicExcluded, isOutputDirLogicPath, exclusionFsPaths } = require('../out/core/scan.js');
const { generateMakefiles } = require('../out/core/makefile.js');

// real EVT trees resolved through the shared environment contract
const testEnv = require('./test-env.js');
const treeRoot = (key) => testEnv.evtRoot(key);
const CH585_EXAM = treeRoot('CH585');
const BLE_UART = CH585_EXAM && path.join(CH585_EXAM, 'BLE', 'BLE_UART');
const HAS_BLE_DIR = !!BLE_UART && fs.existsSync(path.join(BLE_UART, '.cproject'));
const BLE_CP = HAS_BLE_DIR ? Cproject.load(BLE_UART) : null;
// Named-entry sections (1, 3-6) exercise projects whose .cproject declares
// separate APP/HAL/StdPeriphDriver sourceEntries without a root entry; other
// EVT snapshots that use a single root entry skip these sections cleanly.
const HAS_BLE_NAMED =
  !!BLE_CP &&
  !!BLE_CP.sourceEntries.find((e) => e.name === 'APP') &&
  !!BLE_CP.sourceEntries.find((e) => e.name === 'HAL') &&
  !!BLE_CP.sourceEntries.find((e) => e.name === 'StdPeriphDriver') &&
  BLE_CP.sourceEntries.filter((e) => e.name === '').length === 0;
const USBPD = treeRoot('CH587') && path.join(treeRoot('CH587'), 'USBPD');
const DEVELOP_DIR = path.dirname(__dirname); // .../develop
const scratch = path.join(DEVELOP_DIR, '.scratch', 'exclude');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

// ---------- 1. query semantics on the untouched real tree ----------
if (HAS_BLE_NAMED) {
  const cp = BLE_CP;
  // real folder APP with its own named entry, folder-relative tokens
  check('named real-dir file excluded (APP)', isLogicExcluded(cp, 'APP/ble_uart_service/ble_uart_service.c') === true);
  check('named real-dir nested file not excluded (APP)', isLogicExcluded(cp, 'APP/peripheral_main.c') === false);
  // linked folder HAL, folder-relative tokens in named entry
  check('named linked file excluded (HAL/KEY.c)', isLogicExcluded(cp, 'HAL/KEY.c') === true);
  check('named linked file not excluded (HAL/other.c)', isLogicExcluded(cp, 'HAL/other.c') === false);
  // linked StdPeriphDriver named entry
  const spdEntry = cp.sourceEntries.find((e) => e.name === 'StdPeriphDriver');
  const spdExcl = spdEntry && (spdEntry.excluding.includes('CH59x_usbdev.c') ? 'CH59x_usbdev.c' : spdEntry.excluding[0]);
  if (spdExcl) {
    check(`named linked file excluded (${spdExcl})`, isLogicExcluded(cp, 'StdPeriphDriver/' + spdExcl) === true);
  }
  check('named linked file not excluded (timer0)', isLogicExcluded(cp, 'StdPeriphDriver/CH59x_timer0.c') === false);
  // the top-level Profile link is NOT excluded even though 'Profile' is a
  // token inside the HAL entry (cross-folder marker, applies inside HAL only)
  check('top-level link not marked by foreign token (Profile)', isLogicExcluded(cp, 'Profile') === false);
  check('HAL subfolder marker applies inside HAL (Profile)', isLogicExcluded(cp, 'HAL/Profile/anything.c') === true);
} else {
  console.log(`SKIP  1. real-tree query semantics (${HAS_BLE_DIR ? 'BLE_UART has no named APP/HAL/StdPeriphDriver entries' : 'BLE_UART not present'})`);
}

// ---------- 2. root-entry style (CH32V307 HOST_IAP) query ----------
{
  const host = treeRoot('CH32V307') && findProjectWith(treeRoot('CH32V307'), 'usb_host_iap_0.c');
  if (!host) {
    console.log('SKIP  2. root-entry style query (CH32V307 tree not present)');
  } else {
    check('root-entry style project found', !!host);
    const cp = Cproject.load(host);
    check('root entry full-path token excluded', isLogicExcluded(cp, 'User/usb_host_iap_0.c') === true);
    check('root entry full-path header token excluded', isLogicExcluded(cp, 'User/usb_host_iap_0.h') === true);
    check('root entry non-excluded file', isLogicExcluded(cp, 'User/ch32v30x_it.c') === false);
  }
}

// ---------- 2.5 case-insensitive token matching (Windows fs semantics) ----------
// USBPD excludes 'StdPeriphDriver/ch58x_led.c' (lowercase) while the file on
// disk is 'CH58x_led.c' (uppercase) — same file on a case-insensitive fs.
{
  const expect = process.platform === 'win32';
  const usbpdProj =
    USBPD && fs.existsSync(path.join(USBPD, '.cproject')) && fs.readFileSync(path.join(USBPD, '.cproject'), 'utf-8').includes('ch58x_led.c')
      ? USBPD
      : treeRoot('CH587') && findProjectWith(treeRoot('CH587'), 'ch58x_led.c');
  if (usbpdProj) {
    const usbpd = Cproject.load(usbpdProj);
    check('case-mismatched token excluded (led .c)', isLogicExcluded(usbpd, 'StdPeriphDriver/CH58x_led.c') === expect);
    check('case-mismatched token excluded (led .h)', isLogicExcluded(usbpd, 'StdPeriphDriver/inc/CH58x_led.h') === expect);
    check('case-mismatch still excludes exact case', isLogicExcluded(usbpd, 'StdPeriphDriver/ch58x_led.c') === expect);
  } else {
    console.log('SKIP  2.5 case-insensitive matching (USBPD project with ch58x_led.c not present)');
  }
}

// ---------- 3. write path on a scratch copy ----------
if (HAS_BLE_NAMED) {
fs.rmSync(scratch, { recursive: true, force: true });
fs.cpSync(BLE_UART, scratch, { recursive: true });
// round18 gate: the copied EVT .project climbs PARENT-N outside scratch
// (even into the repo root) — repoint every link at a materialized scratch
// dir (link NAMES stay, so all exclusion assertions are unaffected)
const { readProjectFile, changeLinkedFolderTarget, unscannableLinkedTarget } = require('../out/core/projectFile.js');
for (const l of readProjectFile(scratch).linkedResources) {
  if (!unscannableLinkedTarget(l.location)) continue;
  const newLoc = path.join(scratch, 'links', l.name);
  fs.mkdirSync(newLoc, { recursive: true });
  changeLinkedFolderTarget(scratch, l.name, newLoc);
}
// link targets point outside the project and are gone in the scratch copy —
// the write path only manipulates XML, scans use the real APP/ tree
const cp = Cproject.load(scratch);
const appOrig = cp.sourceEntries.find((e) => e.name === 'APP').excluding.slice();
const spdOrig = cp.sourceEntries.find((e) => e.name === 'StdPeriphDriver').excluding.slice();

// 3a. real folder with named entry -> folder-relative token into APP entry
cp.excludeResource('APP/foo.c');
let app = cp.sourceEntries.find((e) => e.name === 'APP');
check('APP token appended', app.excluding.join('|') === [...appOrig, 'foo.c'].join('|'));
check('other entries untouched (StdPeriphDriver)', cp.sourceEntries.find((e) => e.name === 'StdPeriphDriver').excluding.join('|') === spdOrig.join('|'));
check('no root entry created when named entry covers it', cp.sourceEntries.filter((e) => e.name === '').length === 0);

// 3b. idempotent
cp.excludeResource('APP/foo.c');
check('duplicate exclude is a no-op', cp.sourceEntries.find((e) => e.name === 'APP').excluding.length === appOrig.length + 1);

// 3c. linked content -> named entry of the link
cp.excludeResource('StdPeriphDriver/CH59x_new.c');
check('link content token into StdPeriphDriver entry', cp.sourceEntries.find((e) => e.name === 'StdPeriphDriver').excluding.join('|') === [...spdOrig, 'CH59x_new.c'].join('|'));

// 3d. resource without named entry -> root entry created, excluding first attr
cp.excludeResource('User/deep/x.c');
const rootEntries = cp.sourceEntries.filter((e) => e.name === '');
check('root entry created', rootEntries.length === 1 && rootEntries[0].excluding.join('|') === 'User/deep/x.c');

// ---------- 4. persistence + scan + makefile effect ----------
cp.save();
const cp2 = Cproject.load(scratch);
check('exclusion survives save/reload (APP/foo.c)', isLogicExcluded(cp2, 'APP/foo.c') === true);
check('exclusion survives save/reload (link content)', isLogicExcluded(cp2, 'StdPeriphDriver/CH59x_new.c') === true);
check('exclusion survives save/reload (root entry)', isLogicExcluded(cp2, 'User/deep/x.c') === true);
check('untouched files still included after reload', isLogicExcluded(cp2, 'StdPeriphDriver/CH59x_timer0.c') === false);

// scan + generated makefile honour the exclusion (real file in scratch APP/)
fs.writeFileSync(path.join(scratch, 'APP', 'foo.c'), 'int foo(void){return 1;}\n');
const appScan = scanSources(cp2).get('APP') ?? [];
check('scan drops excluded APP/foo.c', appScan.some((f) => f.logicName === 'APP/foo.c') === false);
generateMakefiles(cp2, goldenTc());
check('generated makefiles have no foo.o while excluded', !mkText(cp2).includes('foo.o'));

cp2.includeResource('APP/foo.c');
cp2.save();
const cp3 = Cproject.load(scratch);
check('include restores scan', (scanSources(cp3).get('APP') ?? []).some((f) => f.logicName === 'APP/foo.c') === true);
generateMakefiles(cp3, goldenTc());
check('generated makefiles have foo.o again', mkText(cp3).includes('foo.o'));
app = cp3.sourceEntries.find((e) => e.name === 'APP');
check('APP entry back to original tokens', app.excluding.join('|') === appOrig.join('|'));

// ---------- 5. emptied lists keep excluding="" (MRS2 style) ----------
for (const t of appOrig) cp3.includeResource('APP/' + t);
const appEl = cp3.sourceEntries.find((e) => e.name === 'APP').element;
check('emptied APP entry keeps excluding attr as empty string', appEl.attr('excluding') === '');
// original tokens must all be removable by includeResource
check('all original APP tokens removed', cp3.sourceEntries.find((e) => e.name === 'APP').excluding.length === 0);

// ---------- 6. serialized XML sanity ----------
cp3.save();
const raw = fs.readFileSync(path.join(scratch, '.cproject'), 'utf-8');
check('serialized .cproject still has all named entries', (raw.match(/kind="sourcePath"/g) || []).length >= 8);
check('new root entry written with excluding as first attribute', /<entry excluding="User\/deep\/x\.c" flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""\/>/.test(raw));
} else {
  console.log(`SKIP  3-6. write path / persistence / serialization (${HAS_BLE_DIR ? 'BLE_UART has no named APP/StdPeriphDriver entries' : 'BLE_UART not present'})`);
}

// ---------- 7. case-variant link-name marker must not exclude the link ----------
// root entry marker `stdperiphdriver` (lowercase) vs link name `StdPeriphDriver`:
// with folded matching the marker must still be recognized and NOT nuke the
// whole linked folder — but only while the paired named entry exists (CDT
// union semantics). A root token naming the link WITHOUT its entry is a real
// exclusion (that is the state Exclude From Build on a linked folder writes).
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-marker');
  const proj = path.join(base, 'proj');
  const libs = path.join(base, 'libs', 'StdPeriphDriver');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(libs, 'inc'), { recursive: true });
  fs.writeFileSync(path.join(libs, 'keep.c'), 'int keep(void){return 1;}\n');
  fs.writeFileSync(path.join(libs, 'inc', 'keep.h'), '');
  fs.writeFileSync(
    path.join(proj, '.project'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>marker</name>\n<linkedResources>\n<link>\n<name>StdPeriphDriver</name>\n<type>2</type>\n<location>${libs}</location>\n</link>\n</linkedResources>\n</projectDescription>`
  );
  // paired case-variant entry: the token is a "don't double-scan" marker
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry excluding="stdperiphdriver" flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="stdperiphdriver"/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>`
  );
  const cp = Cproject.load(proj);
  const files = (scanSources(cp).get('StdPeriphDriver') ?? []).map((f) => f.logicName);
  check('case-variant marker: linked .c still scanned', files.includes('StdPeriphDriver/keep.c'));
  check('case-variant marker: query says not excluded', isLogicExcluded(cp, 'StdPeriphDriver/keep.c') === false);
  const mapped = exclusionFsPaths(cp, proj);
  check('case-variant marker: skipped by decoration mapping', mapped.length === 0);
  check('case-variant marker: link itself not excluded', isLogicExcluded(cp, 'StdPeriphDriver') === false);

  // now remove the paired entry (what Exclude From Build on the folder does):
  // the same token becomes a REAL exclusion of the whole link
  cp.excludeResource('StdPeriphDriver');
  check('marker removed: link excluded once entry is gone', isLogicExcluded(cp, 'StdPeriphDriver') === true);
  check('marker removed: content excluded', isLogicExcluded(cp, 'StdPeriphDriver/keep.c') === true);
  check('marker removed: scanner drops the whole link', (scanSources(cp).get('StdPeriphDriver') ?? []).length === 0);
  check('marker removed: decoration maps the link', exclusionFsPaths(cp, proj).includes(libs));
  cp.includeResource('StdPeriphDriver');
  check('marker restored: include rebuilds entry + clears token', isLogicExcluded(cp, 'StdPeriphDriver/keep.c') === false && (scanSources(cp).get('StdPeriphDriver') ?? []).some((f) => f.logicName === 'StdPeriphDriver/keep.c'));
}

// ---------- 7.5 write path with case-MISMATCHED tokens (win32 fs) ----------
// the entry token spells the file differently from the disk/logic path
// (USBPD-style). Literal matching left the old token in place on include
// (restore silently no-oped) and let exclude append a duplicate variant.
{
  const expectFold = process.platform === 'win32';
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-case');
  const proj = path.join(base, 'proj');
  const libs = path.join(base, 'libs', 'StdPeriphDriver');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(libs, { recursive: true });
  fs.writeFileSync(path.join(libs, 'Keep.c'), 'int keep(void){return 1;}\n');
  fs.writeFileSync(
    path.join(proj, '.project'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>case</name>\n<linkedResources>\n<link>\n<name>StdPeriphDriver</name>\n<type>2</type>\n<location>${libs}</location>\n</link>\n</linkedResources>\n</projectDescription>`
  );
  // named entry spelled LOWERCASE with a lowercase token; disk file is Keep.c
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry excluding="keep.c" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="stdperiphdriver"/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>`
  );
  const cp = Cproject.load(proj);
  check('7.5 mismatched token excluded (query folds)', isLogicExcluded(cp, 'StdPeriphDriver/Keep.c') === expectFold);

  cp.includeResource('StdPeriphDriver/Keep.c');
  const entry = cp.sourceEntries.find((e) => e.name === 'stdperiphdriver');
  check('7.5 include removes mismatched-case token', entry.excluding.length === 0 || !expectFold);
  cp.save();
  const cpReload = Cproject.load(proj);
  check('7.5 restore persists (file scannable again)', expectFold === false || (scanSources(cpReload).get('StdPeriphDriver') ?? []).some((f) => f.logicName === 'StdPeriphDriver/Keep.c'));

  cpReload.excludeResource('StdPeriphDriver/Keep.c');
  cpReload.excludeResource('StdPeriphDriver/keep.c');
  const entry2 = cpReload.sourceEntries.find((e) => e.name === 'stdperiphdriver');
  check('7.5 exclude does not duplicate case variants', entry2.excluding.length === 1 || !expectFold);
  check('7.5 first spelling wins', entry2.excluding[0] === 'Keep.c' || !expectFold);
}

// ---------- 7.6 real folder + case-MISMATCHED named entry: no double scan.
// The root walk spells files with the disk case, the entry walk with the
// entry's case — exact-match dedupe kept BOTH, doubling every .o (duplicate
// symbols at link time). Needs no root marker token (hand-written files).
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-dupcase');
  const proj = path.join(base, 'proj');
  const appDir = path.join(proj, 'APP');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(appDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'main.c'), 'int a;\n');
  fs.writeFileSync(path.join(appDir, 'sub', 'x.c'), 'int b;\n');
  fs.writeFileSync(path.join(proj, '.project'), '<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>dupcase</name>\n</projectDescription>');
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name="app"/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>`
  );
  const cpDup = Cproject.load(proj);
  const dupAll = [...scanSources(cpDup).values()].flat().map((f) => f.logicName);
  check('dup-case: no case-variant duplicates', dupAll.length === new Set(dupAll.map((n) => n.toLowerCase())).size);
  check('dup-case: each file present exactly once', dupAll.filter((n) => n.toLowerCase() === 'app/main.c').length === 1 && dupAll.filter((n) => n.toLowerCase() === 'app/sub/x.c').length === 1);
  check('dup-case: disk spelling wins (root walk first)', dupAll.every((n) => !n.startsWith('app/')));
  fs.rmSync(base, { recursive: true, force: true });
}

// ---------- 8. bare-name root tokens resolve into linked folders (CH585) ----------
{
  if (!CH585_EXAM) {
    console.log('SKIP  8. bare-token CH585 project (CH585 tree not present)');
  } else {
    const host = findProjectWith(CH585_EXAM, 'CH58x_usbhostClass.c');
    check('bare-token CH585 project found', !!host);
    if (host) {
      const cp = Cproject.load(host);
      const mapped = exclusionFsPaths(cp, host);
      const hits = mapped.filter((p) => /ch58x_usbhostclass\.c$/i.test(p));
      check(`bare token maps into a linked folder (hits: ${hits.length})`, hits.length > 0);
      const links = [...cp.linkedFolders.values()];
      check('mapped path lives under one of the project links', hits.every((p) => links.some((l) => p.startsWith(l))));
      check('mapping stays consistent with the scanner', isLogicExcluded(cp, 'StdPeriphDriver/CH58x_usbhostClass.c') === true);
    }
  }
}

// ---------- 9. mixed style (CH585 EVT): root-entry markers + named entries ----------
// HOST_IAP shape: the root entry lists every top folder as a bare-name
// "don't double-scan" marker while each folder also carries its own named
// sourceEntry (some with no excluding at all). CDT union semantics re-include
// every named-entry folder — Startup is a real (non-linked) folder, so before
// the fix the whole tree greys it out even though it builds.
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-mixed');
  const proj = path.join(base, 'proj');
  const libs = path.join(base, 'libs');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(proj, 'Startup'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'User'), { recursive: true });
  fs.mkdirSync(path.join(libs, 'Ld'), { recursive: true });
  fs.mkdirSync(path.join(libs, 'StdPeriphDriver'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'Startup', 'startup_CH585.S'), 'int startup(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'User', 'main.c'), 'int main(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'User', 'system_ch32v00x.c'), '');
  fs.writeFileSync(path.join(proj, 'User', 'system_ch32v00x.h'), '');
  fs.writeFileSync(path.join(libs, 'Ld', 'Link.ld'), '');
  fs.writeFileSync(path.join(libs, 'StdPeriphDriver', 'CH58x_usbhostClass.c'), '');
  fs.writeFileSync(path.join(libs, 'StdPeriphDriver', 'CH58x_usbhostBase.c'), '');
  fs.writeFileSync(path.join(libs, 'StdPeriphDriver', 'keep.c'), '');
  fs.writeFileSync(
    path.join(proj, '.project'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>mixed</name>\n<linkedResources>\n<link>\n<name>Ld</name>\n<type>2</type>\n<location>${path.join(libs, 'Ld')}</location>\n</link>\n<link>\n<name>StdPeriphDriver</name>\n<type>2</type>\n<location>${path.join(libs, 'StdPeriphDriver')}</location>\n</link>\n</linkedResources>\n</projectDescription>`
  );
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry excluding="StdPeriphDriver|RVMSIS|Flashlib|Udisk_Lib|User/system_ch32v00x.h|User/system_ch32v00x.c|Startup|Peripheral|Ld|Debug|Core" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name=""/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="Ld"/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="RVMSIS"/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="Startup"/>\n<entry excluding="CH58x_usbhostClass.c|CH58x_usbhostBase.c" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="StdPeriphDriver"/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="Udisk_Lib"/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>`
  );
  const cp = Cproject.load(proj);
  check('mixed: top-level real folder re-included by named entry (Startup)', isLogicExcluded(cp, 'Startup') === false);
  check('mixed: file inside re-included folder (startup_CH585.S)', isLogicExcluded(cp, 'Startup/startup_CH585.S') === false);
  check('mixed: top-level linked folder (Ld)', isLogicExcluded(cp, 'Ld') === false);
  check('mixed: top-level linked folder (StdPeriphDriver)', isLogicExcluded(cp, 'StdPeriphDriver') === false);
  check('mixed: named entry without excluding, dir missing on disk (RVMSIS)', isLogicExcluded(cp, 'RVMSIS') === false);
  check('mixed: link content token still excludes (usbhostClass)', isLogicExcluded(cp, 'StdPeriphDriver/CH58x_usbhostClass.c') === true);
  check('mixed: link content not excluded (keep)', isLogicExcluded(cp, 'StdPeriphDriver/keep.c') === false);
  check('mixed: root full-path token excludes (system .c)', isLogicExcluded(cp, 'User/system_ch32v00x.c') === true);
  check('mixed: root full-path token excludes (system .h)', isLogicExcluded(cp, 'User/system_ch32v00x.h') === true);
  check('mixed: non-excluded root file (main.c)', isLogicExcluded(cp, 'User/main.c') === false);
  const mapped = exclusionFsPaths(cp, proj);
  check('mixed: Startup not in decoration mapping', !mapped.includes(path.join(proj, 'Startup')));
  check('mixed: Ld link not in decoration mapping', !mapped.includes(path.join(libs, 'Ld')));
  check('mixed: excluded link file still decorated', mapped.includes(path.join(libs, 'StdPeriphDriver', 'CH58x_usbhostClass.c')));
  check('mixed: excluded root file decorated', mapped.includes(path.join(proj, 'User', 'system_ch32v00x.c')));
  const startup = (scanSources(cp).get('Startup') ?? []).map((f) => f.logicName);
  check('mixed: scanner includes startup file', startup.includes('Startup/startup_CH585.S'));
  const spd = (scanSources(cp).get('StdPeriphDriver') ?? []).map((f) => f.logicName);
  check('mixed: scanner drops excluded link file', !spd.includes('StdPeriphDriver/CH58x_usbhostClass.c'));
  check('mixed: scanner keeps other link files', spd.includes('StdPeriphDriver/keep.c'));
}

// ---------- 10. real HOST_IAP regression (present-only guard) ----------
{
  const HOST_IAP = CH585_EXAM && path.join(CH585_EXAM, 'USB', 'USBHS', 'HOST_IAP', 'HOST_IAP');
  if (HOST_IAP && fs.existsSync(HOST_IAP)) {
    const cp = Cproject.load(HOST_IAP);
    check('real HOST_IAP: Startup not excluded', isLogicExcluded(cp, 'Startup') === false);
    check('real HOST_IAP: startup file not excluded', isLogicExcluded(cp, 'Startup/startup_CH585.S') === false);
    check('real HOST_IAP: Startup not in decoration mapping', !exclusionFsPaths(cp, HOST_IAP).includes(path.join(HOST_IAP, 'Startup')));
    check('real HOST_IAP: usbhostClass still excluded', isLogicExcluded(cp, 'StdPeriphDriver/CH58x_usbhostClass.c') === true);
    check('real HOST_IAP: scanner keeps startup file', (scanSources(cp).get('Startup') ?? []).some((f) => f.logicName === 'Startup/startup_CH585.S'));
  } else {
    console.log('SKIP  10. real HOST_IAP regression (tree not present)');
  }
}

// ---------- 11. Exclude/Include of a top-level folder WITH its own named
// entry must be REAL: the entry is removed (CDT semantics — a lone root
// token is only a "don't double-scan" marker while the entry re-includes
// the folder), the scanner drops the folder, and Include rebuilds the entry
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-toplevel');
  const proj = path.join(base, 'proj');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(proj, 'Startup'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'User'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'Startup', 'startup_CH585.S'), 'int startup(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'User', 'main.c'), 'int main(void){return 0;}\n');
  fs.writeFileSync(
    path.join(proj, '.project'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>toplevel</name>\n</projectDescription>`
  );
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n<entry excluding="Startup|User" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name=""/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="Startup"/>\n<entry flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="User"/>\n</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>`
  );
  const cp = Cproject.load(proj);
  check('toplevel: folder with entry starts included', isLogicExcluded(cp, 'Startup') === false);
  cp.excludeResource('Startup');
  check('toplevel: named entry removed by exclude', !cp.sourceEntries.some((e) => e.name === 'Startup'));
  check('toplevel: root token becomes the real exclusion', cp.sourceEntries.find((e) => e.name === '').excluding.includes('Startup'));
  check('toplevel: query now says excluded', isLogicExcluded(cp, 'Startup') === true);
  check('toplevel: query says content excluded', isLogicExcluded(cp, 'Startup/startup_CH585.S') === true);
  check('toplevel: scanner drops the folder', (scanSources(cp).get('Startup') ?? []).length === 0);
  check('toplevel: other folders unaffected', (scanSources(cp).get('User') ?? []).some((f) => f.logicName === 'User/main.c'));
  check('toplevel: decoration maps the excluded folder', exclusionFsPaths(cp, proj).includes(path.join(proj, 'Startup')));
  cp.save();
  const cp2 = Cproject.load(proj);
  check('toplevel: exclusion survives save/reload', isLogicExcluded(cp2, 'Startup/startup_CH585.S') === true);
  cp2.includeResource('Startup');
  check('toplevel: include rebuilds the named entry', cp2.sourceEntries.some((e) => e.name === 'Startup' && e.excluding.length === 0));
  check('toplevel: root token stripped by include', !cp2.sourceEntries.find((e) => e.name === '').excluding.includes('Startup'));
  check('toplevel: query back to included', isLogicExcluded(cp2, 'Startup') === false);
  check('toplevel: scanner re-includes the folder', (scanSources(cp2).get('Startup') ?? []).some((f) => f.logicName === 'Startup/startup_CH585.S'));
  // the CH587-style shape (token without an entry) stays idempotent
  cp2.excludeResource('Startup');
  check('toplevel: re-exclude appends no duplicate token', cp2.sourceEntries.find((e) => e.name === '').excluding.filter((t) => t === 'Startup').length === 1);
  check('toplevel: no duplicate entry created', cp2.sourceEntries.filter((e) => e.name === 'Startup').length === 0);
  cp2.includeResource('Startup');
  check('toplevel: include rebuilds exactly one entry', cp2.sourceEntries.filter((e) => e.name === 'Startup').length === 1);
}

// ---------- 12. a bare token is a path, not a basename (finger_11_27) -------
// Real project (F:/WCHprojects/指纹code/.../finger_11_27): the root entry
// carries the stale token `lib` while the project has FRFXLL/src/lib (the
// fingerprint library). Matching `lib` by basename dropped that whole folder
// from the build — MRS2 builds it — and the link died on undefined FRFXLL*
// references. CDT semantics: a token is relative to the entry's own folder.
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-basename');
  const proj = path.join(base, 'proj');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(proj, 'FRFXLL', 'src', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'afis'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'lib'), { recursive: true }); // a REAL root lib/ for the control case
  fs.writeFileSync(path.join(proj, 'FRFXLL', 'src', 'lib', 'FRFXLLExport.cpp'), 'int f(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'afis', 'match.cpp'), 'int m(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'lib', 'helper.c'), 'int h(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'main.c'), 'int main(void){return 0;}\n');
  fs.writeFileSync(
    path.join(proj, '.project'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>basename</name>\n<natures>\n' +
      '<nature>org.eclipse.cdt.core.cnature</nature>\n<nature>org.eclipse.cdt.core.ccnature</nature>\n</natures>\n</projectDescription>'
  );
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n' +
      '<entry excluding="lib|afis/match.cpp" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name=""/>\n' +
      '</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
  );
  const cp = Cproject.load(proj);
  check('basename: nested FRFXLL/src/lib NOT excluded by the bare token `lib`', isLogicExcluded(cp, 'FRFXLL/src/lib') === false);
  check('basename: its files are scanned', (scanSources(cp).get('FRFXLL/src/lib') ?? []).length === 1);
  check('basename: the real root lib/ IS excluded (token still works as a path)', isLogicExcluded(cp, 'lib') === true);
  check('basename: a path token still excludes its file', isLogicExcluded(cp, 'afis/match.cpp') === true);
  check('basename: sibling file in that folder kept', isLogicExcluded(cp, 'main.c') === false);
  // control: with no root lib/ at all, the token still names the PATH `lib`
  // (nothing to exclude there) and must not resurrect a basename match
  fs.rmSync(path.join(proj, 'lib'), { recursive: true, force: true });
  const cp2 = Cproject.load(proj);
  check(
    'basename: the token still names the path <base>/lib, nothing else',
    isLogicExcluded(cp2, 'lib') === true && isLogicExcluded(cp2, 'FRFXLL/src/lib') === false
  );
  check('basename: scanner keeps the library folder', (scanSources(cp2).get('FRFXLL/src/lib') ?? []).length === 1);
  fs.rmSync(base, { recursive: true, force: true });
}

// ---------- 13. decorations mirror the engine: bare tokens are paths --------
// exclusionFsPaths (tree decorations) used to search linked folders to ANY
// depth for a bare token — the exact semantics the scanner just dropped — so a
// folder could show as excluded (grey) while it still builds. A bare root
// token names a direct child of a walk root: for a linked folder that is the
// link target's own root, nothing deeper.
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-decor');
  const proj = path.join(base, 'proj');
  const libs = path.join(base, 'libs');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(proj, 'app'), { recursive: true });
  fs.mkdirSync(path.join(libs, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'app', 'main.c'), 'int main(void){return 0;}\n');
  fs.writeFileSync(path.join(libs, 'root.c'), 'int root(void){return 0;}\n');
  fs.writeFileSync(path.join(libs, 'sub', 'deep.c'), 'int deep(void){return 0;}\n');
  fs.writeFileSync(
    path.join(proj, '.project'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>decor</name>\n<linkedResources>\n<link>\n<name>StdPeriphDriver</name>\n<type>2</type>\n<location>${libs}</location>\n</link>\n</linkedResources>\n</projectDescription>`
  );
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n<cconfiguration id="x" name="obj">\n<folderInfo>\n<toolChain>\n<sourceEntries>\n' +
      '<entry excluding="deep.c" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name=""/>\n' +
      '<entry excluding="root.c" flags="VALUE_WORKSPACE_PATH|RESOLVED" kind="sourcePath" name="StdPeriphDriver"/>\n' +
      '</sourceEntries>\n</toolChain>\n</folderInfo>\n</cconfiguration>\n</cproject>'
  );
  const cp = Cproject.load(proj);
  const mapped = exclusionFsPaths(cp, proj);
  check(
    "decor: a NAMED entry's bare token still maps to the link root child (root.c)",
    mapped.includes(path.join(libs, 'root.c'))
  );
  check(
    'decor: a ROOT bare token matching only a NESTED link file is not decorated',
    !mapped.includes(path.join(libs, 'sub', 'deep.c'))
  );
  check('decor: ... and that nested file is still scanned (built, not grey)', (scanSources(cp).get('StdPeriphDriver/sub') ?? []).some((f) => f.logicName === 'StdPeriphDriver/sub/deep.c'));
  check("decor: the named entry's direct child is excluded by the engine too", isLogicExcluded(cp, 'StdPeriphDriver/root.c') === true);
  fs.rmSync(base, { recursive: true, force: true });
}

// ---------- 14. output-dir exclusion boundary (top-level only + named sourceEntry + linked shadow) ----
{
  const base = path.join(DEVELOP_DIR, '.scratch', 'excl-outdir');
  const proj = path.join(base, 'proj');
  const linkObj = path.join(base, 'ext_lib_obj');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(proj, 'obj'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'Debug'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'User', 'obj'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'User', 'Debug'), { recursive: true });
  fs.mkdirSync(path.join(linkObj, 'obj'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'obj', 'gen.c'), 'int gen(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'Debug', 'gen_dbg.c'), 'int gendbg(void){return 0;}\n');
  fs.writeFileSync(path.join(proj, 'User', 'obj', 'nested_obj.c'), 'int no(void){return 1;}\n');
  fs.writeFileSync(path.join(proj, 'User', 'Debug', 'nested_dbg.c'), 'int nd(void){return 2;}\n');
  fs.writeFileSync(path.join(linkObj, 'obj', 'linked_sub.c'), 'int lo(void){return 3;}\n');
  // A (round11): linked folder pointing to ANOTHER project root (has .cproject)
  // excludes its top-level config output dir (`Lib/obj/math.s`) while sparing
  // `Lib/Vendor/obj/real.c`, whether or not `.wvproj` exists; B (round11):
  // root source file matching an inactive config name (`board.c`) is NOT treated
  // as an output directory
  const libProjDir = path.join(base, 'lib_proj');
  fs.mkdirSync(path.join(libProjDir, 'obj'), { recursive: true });
  fs.mkdirSync(path.join(libProjDir, 'Vendor', 'obj'), { recursive: true });
  fs.mkdirSync(path.join(libProjDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(libProjDir, 'obj', 'math.s'), '/* save-temps */\n');
  fs.writeFileSync(path.join(libProjDir, 'Vendor', 'obj', 'real.c'), 'int v_real(void){return 4;}\n');
  fs.writeFileSync(path.join(libProjDir, 'src', 'math.c'), 'int m_add(void){return 5;}\n');
  fs.writeFileSync(
    path.join(libProjDir, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject><cconfiguration id="lc1" name="obj"><folderInfo><toolChain/></folderInfo></cconfiguration></cproject>'
  );
  fs.writeFileSync(path.join(proj, 'board.c'), 'int board_init(void){return 6;}\n');
  fs.writeFileSync(path.join(linkObj, 'board.c'), 'int linked_board(void){return 7;}\n');
  fs.writeFileSync(
    path.join(proj, '.project'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<projectDescription>\n<name>outdir</name>\n<linkedResources>\n` +
      `<link>\n<name>LinkedLib</name>\n<type>2</type>\n<location>${linkObj}</location>\n</link>\n` +
      `<link>\n<name>Lib</name>\n<type>2</type>\n<location>${libProjDir}</location>\n</link>\n` +
      `</linkedResources>\n</projectDescription>`
  );
  fs.writeFileSync(
    path.join(proj, '.cproject'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<cproject>\n' +
      '<cconfiguration id="c1" name="obj"><folderInfo><toolChain><sourceEntries>' +
      '<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>' +
      '<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name="obj"/>' +
      '</sourceEntries></toolChain></folderInfo></cconfiguration>' +
      '<cconfiguration id="c2" name="Debug"><folderInfo><toolChain><sourceEntries>' +
      '<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>' +
      '</sourceEntries></toolChain></folderInfo></cconfiguration>' +
      '<cconfiguration id="c3" name="board.c"><folderInfo><toolChain><sourceEntries>' +
      '<entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/>' +
      '</sourceEntries></toolChain></folderInfo></cconfiguration>' +
      '</cproject>'
  );
  const cpOut = Cproject.load(proj);
  const scanned = [...scanSources(cpOut).values()].flat().map((f) => f.logicName);
  check('outdir: top-level active output dir (obj/) excluded even with named entry', !scanned.includes('obj/gen.c'));
  check('outdir: top-level inactive output dir (Debug/) excluded', !scanned.includes('Debug/gen_dbg.c'));
  check('outdir: nested User/obj/ NOT falsely excluded', scanned.includes('User/obj/nested_obj.c'));
  check('outdir: nested User/Debug/ NOT falsely excluded', scanned.includes('User/Debug/nested_dbg.c'));
  check('outdir: linked non-project LinkedLib/obj/ NOT falsely excluded', scanned.includes('LinkedLib/obj/linked_sub.c'));
  check('outdir A: linked project Lib/obj/math.s excluded even without .wvproj', !scanned.includes('Lib/obj/math.s') && scanned.includes('Lib/src/math.c'));
  check('outdir A: linked project nested Lib/Vendor/obj/real.c NOT excluded', scanned.includes('Lib/Vendor/obj/real.c'));
  check('outdir B: root file colliding with config name (board.c) IS scanned and isOutputDirLogicPath=false', scanned.includes('board.c') && isOutputDirLogicPath(cpOut, 'board.c') === false);
  check('outdir: isOutputDirLogicPath detects top-level active/inactive dirs and linked-project output', isOutputDirLogicPath(cpOut, 'obj/gen.c') === true && isOutputDirLogicPath(cpOut, 'Debug/gen_dbg.c') === true && isOutputDirLogicPath(cpOut, 'Lib/obj/math.s') === true);
  check('outdir: isOutputDirLogicPath spares nested & linked non-project/file paths', isOutputDirLogicPath(cpOut, 'User/obj/nested_obj.c') === false && isOutputDirLogicPath(cpOut, 'LinkedLib/obj/linked_sub.c') === false && isOutputDirLogicPath(cpOut, 'Lib/Vendor/obj/real.c') === false && isOutputDirLogicPath(cpOut, 'LinkedLib/board.c') === false);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

console.log(failures ? `\n${failures} FAILURES` : '\nall exclude tests passed');
process.exit(failures ? 1 : 0);

// ---------- helpers ----------
/** concatenated text of every generated .mk file under the build dir */
function mkText(cp) {
  const out = [];
  const buildRoot = path.resolve(scratch, cp.configName);
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.resolve(dir, e.name);
      if (!full.startsWith(buildRoot + path.sep)) continue; // stay inside build dir
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.mk') || e.name === 'makefile') out.push(fs.readFileSync(full, 'utf-8'));
    }
  };
  walk(buildRoot);
  return out.join('\n');
}

function findProjectWith(root, needle) {
  const rootAbs = path.resolve(root);
  const stack = [rootAbs];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.resolve(dir, e.name);
      if (!full.startsWith(rootAbs + path.sep)) continue; // stay inside scan root
      if (fs.existsSync(path.join(full, '.cproject'))) {
        if (fs.readFileSync(path.join(full, '.cproject'), 'utf-8').includes(needle)) return full;
      }
      stack.push(full);
    }
  }
  return undefined;
}

function goldenTc() {
  return {
    name: 'GCC8',
    dir: '',
    compilerC: 'riscv-none-embed-gcc',
    compilerCpp: 'riscv-none-embed-g++',
    linkerC: 'riscv-none-embed-gcc',
    linkerCpp: 'riscv-none-embed-g++',
    debugger: 'riscv-none-embed-gdb',
    objcopy: 'riscv-none-embed-objcopy',
    objdump: 'riscv-none-embed-objdump',
    size: 'riscv-none-embed-size',
    prefix: 'riscv-none-embed-',
  };
}
