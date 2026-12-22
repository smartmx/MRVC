/*
 * Multi-WCH-Link unit & integration tests (0.4.1):
 *   - Activation gate: mrvc.wchlink.multiDevice + full MounRiver Studio IDE requirement
 *   - Stable deviceId mapping (sn:<SERIAL>, duplicate-serial demotion to loc:<LOC>, fallback)
 *   - Windows CH375/cfgmgr32, Linux sysfs, macOS ioreg parsers
 *   - Target resolution priority (explicit > project > default > single; refuse ambiguous/offline)
 *   - Project binding storage (.vscode/mrvc/wchlink-target.json, .gitignore, foreign machine)
 *   - OpenOCD adapter serial injection (argv only, scriptSha unchanged, injection rejected)
 *   - Native McuCompilerDll PS script generation (SetLinkIndex, FlashOperationExB, Opt33VOut/50VOut)
 *   - POSIX libmcuupdate fail-closed for linkIndex > 0
 *   - Per-device cross-process linkLock isolation + global lock mutual exclusion
 *   - Flash/power receipt deviceId binding & legacy compatibility
 *
 * Run: node tools/multilink-test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const wlinkDevices = require('../out/core/wlinkDevices.js');
const wlink = require('../out/core/wlink.js');
const flash = require('../out/core/flash.js');
const powerCycle = require('../out/core/powerCycle.js');
const linkLock = require('../out/core/linkLock.js');
const flashAck = require('../out/core/flashAck.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('PASS  ' + name);
  } else {
    fail++;
    console.log('FAIL  ' + name + (detail !== undefined ? '  ' + detail : ''));
  }
}

const SCRATCH = path.join(__dirname, '..', '.scratch', 'multilink-test');
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

const savedLockEnv = process.env.MRVC_LINK_LOCK_PATH;
process.env.MRVC_LINK_LOCK_PATH = path.join(SCRATCH, 'locks', 'link-op.lock');

async function main() {
  // 1. Activation gate: must require BOTH setting enabled AND install.kind === 'ide'
  {
    const ideInstall = { kind: 'ide', root: 'C:\\MounRiver\\MounRiver_Studio3' };
    const tcInstall = { kind: 'toolchain', root: 'C:\\WCH\\Toolchain' };
    const gDisabled = wlinkDevices.isMultiLinkEffective(false, ideInstall);
    check('gate: disabled setting returns disabled', !gDisabled.enabled && gDisabled.reason === 'disabled', JSON.stringify(gDisabled));
    const gNoInstall = wlinkDevices.isMultiLinkEffective(true, null);
    check('gate: null install returns requires-ide', !gNoInstall.enabled && gNoInstall.reason === 'requires-ide', JSON.stringify(gNoInstall));
    const gTc = wlinkDevices.isMultiLinkEffective(true, tcInstall);
    check('gate: standalone toolchain returns requires-ide', !gTc.enabled && gTc.reason === 'requires-ide', JSON.stringify(gTc));
    const gIde = wlinkDevices.isMultiLinkEffective(true, ideInstall);
    check('gate: enabled + full IDE is effective', gIde.enabled === true, JSON.stringify(gIde));
  }

  // 2. normalizeDeviceId & matchesDeviceId
  {
    check('id: normalizeDeviceId trims & preserves sn: prefix', wlinkDevices.normalizeDeviceId('  sn:188C8F069D76  ') === 'sn:188C8F069D76');
    check('id: normalizeDeviceId lowercases loc: prefix & path', wlinkDevices.normalizeDeviceId('LOC:PCIROOT(0)#USB(4)') === 'loc:pciroot(0)#usb(4)');
    check('id: normalizeDeviceId lowercases bare token', wlinkDevices.normalizeDeviceId('8D248F061256') === '8d248f061256');
    check('id: normalizeDeviceId empty -> empty', wlinkDevices.normalizeDeviceId('   ') === '');
    const dev = { index: 1, deviceId: 'sn:8D248F061256', serial: '8D248F061256', location: 'PCIROOT(0)#USB(1)', label: 'WCH-Link #1' };
    check('id: matchesDeviceId matches exact sn: case-insensitively', wlinkDevices.matchesDeviceId(dev, 'sn:8d248f061256'));
    check('id: matchesDeviceId matches bare serial', wlinkDevices.matchesDeviceId(dev, '8D248F061256'));
    check('id: matchesDeviceId matches loc: fallback', wlinkDevices.matchesDeviceId(dev, 'loc:PCIROOT(0)#USB(1)'));
    check('id: matchesDeviceId rejects non-matching serial', !wlinkDevices.matchesDeviceId(dev, 'sn:188C8F069D76'));
  }

  // 3. Windows instance ID & parent USB serial extraction
  {
    const devPath = '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&442cf&0&0000#{5446f048-98b4-4ef0-96e8-27994bac0d00}';
    check(
      'win: parseWindowsDeviceInstanceId parses CH375 path',
      wlinkDevices.parseWindowsDeviceInstanceId(devPath) === 'USB\\VID_1A86&PID_8010&MI_00\\7&442CF&0&0000',
      wlinkDevices.parseWindowsDeviceInstanceId(devPath)
    );
    check(
      'win: extractUsbSerialFromParentId extracts real serial',
      wlinkDevices.extractUsbSerialFromParentId('USB\\VID_1A86&PID_8010\\188C8F069D76') === '188C8F069D76'
    );
    check(
      'win: extractUsbSerialFromParentId rejects Windows generated &-instance',
      wlinkDevices.extractUsbSerialFromParentId('USB\\VID_1A86&PID_8010\\7&442CF&0&0000') === undefined
    );
    const enumScript = wlinkDevices.buildPsEnumWchLinksScript('C:\\MounRiver\\comm', 'WCHLinkDll.dll');
    check(
      'win: buildPsEnumWchLinksScript replaces # with single backslash in PS -replace',
      enumScript.includes("-replace '#', '\\'") && !enumScript.includes("-replace '#', '\\\\'")
    );
    check(
      'win P3-3: GetPropStr resizes buffer on CR_BUFFER_SMALL (0x1A)',
      enumScript.includes('r == 0x1A') && enumScript.includes('buf = new byte[sz]')
    );
  }

  // 4. assignDeviceIds (unique serials, duplicate serial demotion, missing serial)
  {
    const unique = wlinkDevices.assignDeviceIds([
      { index: 0, serial: '188C8F069D76', location: 'PCI(0)#USB(4)', locationInfo: 'Port_#0004.Hub_#0002', serialPort: 'COM3' },
      { index: 1, serial: '8D248F061256', location: 'PCI(0)#USB(1)', locationInfo: 'Port_#0001.Hub_#0002', serialPort: 'COM4' },
    ]);
    check('assign: unique serials get sn:<SERIAL>', unique[0].deviceId === 'sn:188C8F069D76' && unique[1].deviceId === 'sn:8D248F061256');
    check('assign: label includes serial & COM port', unique[0].label.includes('188C8F069D76') && unique[0].label.includes('COM3'), unique[0].label);

    const dup = wlinkDevices.assignDeviceIds([
      { index: 0, serial: 'SAME0001', location: 'PCI(0)#USB(4)' },
      { index: 1, serial: 'SAME0001', location: 'PCI(0)#USB(1)' },
    ]);
    check('assign: duplicate serials demoted to loc:', dup[0].deviceId === 'loc:pci(0)#usb(4)' && dup[1].deviceId === 'loc:pci(0)#usb(1)', JSON.stringify(dup));

    const noSn = wlinkDevices.assignDeviceIds([{ index: 0, location: '1-2.3' }]);
    check('assign: missing serial uses loc:', noSn[0].deviceId === 'loc:1-2.3', noSn[0].deviceId);
  }

  // 5. Cross-platform enum parsers (Windows JSON, Linux sysfs, macOS ioreg)
  {
    const winJson = JSON.stringify({
      devices: [
        {
          index: 0,
          deviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&1&0&0000#{guid}',
          parentId: 'USB\\VID_1A86&PID_8010\\188C8F069D76',
          locPath: 'PCIROOT(0)#PCI(1400)#USBROOT(0)#USB(4)',
          locInfo: 'Port_#0004.Hub_#0002',
          comPort: 'COM3',
          friendlyName: 'WCH-Link SERIAL (COM3)',
        },
        {
          index: 1,
          deviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&2&0&0000#{guid}',
          parentId: 'USB\\VID_1A86&PID_8010\\8D248F061256',
          locPath: 'PCIROOT(0)#PCI(1400)#USBROOT(0)#USB(1)',
          locInfo: 'Port_#0001.Hub_#0002',
          comPort: 'COM4',
          friendlyName: 'WCH-Link SERIAL (COM4)',
        },
      ],
    });
    const winDevs = wlinkDevices.parseWindowsEnumJson(winJson);
    check(
      'parse win: 2 devices with true serials & COM ports',
      winDevs.length === 2 &&
        winDevs[0].deviceId === 'sn:188C8F069D76' &&
        winDevs[0].serialPort === 'COM3' &&
        winDevs[1].deviceId === 'sn:8D248F061256' &&
        winDevs[1].serialPort === 'COM4',
      JSON.stringify(winDevs)
    );

    const linuxDevs = wlinkDevices.parseLinuxSysfsEntries([
      { dirName: '1-2', idVendor: '1a86', idProduct: '8010', serial: 'AA112233', ttyName: 'ttyACM0' },
      { dirName: '1-4', idVendor: '1a86', idProduct: '8010', serial: 'BB445566', ttyName: 'ttyACM1' },
      { dirName: '1-5', idVendor: '1a86', idProduct: '7523', serial: 'IGNORE_CH340', ttyName: 'ttyUSB0' },
    ]);
    check(
      'parse linux: filters 1a86:8010 only & maps /dev/ttyACM*',
      linuxDevs.length === 2 &&
        linuxDevs[0].deviceId === 'sn:AA112233' &&
        linuxDevs[0].serialPort === '/dev/ttyACM0' &&
        linuxDevs[1].deviceId === 'sn:BB445566' &&
        linuxDevs[1].serialPort === '/dev/ttyACM1',
      JSON.stringify(linuxDevs)
    );

    const macIoreg = `
+-o WCH-Link@01100000  <class IOUSBHostDevice, id 0x100000123>
  {
    "idVendor" = 6790
    "idProduct" = 32784
    "USB Serial Number" = "MACSN0001"
    "locationID" = 17825792
    "IOCalloutDevice" = "/dev/cu.usbmodemMACSN00011"
  }
+-o WCH-Link@01200000  <class IOUSBHostDevice, id 0x100000456>
  {
    "idVendor" = 6790
    "idProduct" = 32784
    "USB Serial Number" = "MACSN0002"
    "locationID" = 18874368
    "IOCalloutDevice" = "/dev/cu.usbmodemMACSN00021"
  }
`;
    const macDevs = wlinkDevices.parseMacIoregOutput(macIoreg);
    check(
      'parse mac: extracts both 1a86:8010 devices with serial & callout tty',
      macDevs.length === 2 &&
        macDevs[0].deviceId === 'sn:MACSN0001' &&
        macDevs[0].serialPort === '/dev/cu.usbmodemMACSN00011' &&
        macDevs[1].deviceId === 'sn:MACSN0002',
      JSON.stringify(macDevs)
    );

    // P2-3: WCH-Links attached behind a nested USB Hub / Type-C dock (where the
    // parent Hub is ALSO an IOUSBHostDevice with a non-WCH idVendor)
    const macHubIoreg = `
+-o USB2.0 Hub@14100000  <class IOUSBHostDevice, id 0x100000100>
  {
    "idVendor" = 1507
    "idProduct" = 1544
    "locationID" = 336592896
  }
  | +-o USB2.0 Hub@14110000  <class IOUSBHostDevice, id 0x100000101>
  |   {
  |     "idVendor" = 1507
  |     "idProduct" = 1544
  |   }
  |   | +-o WCH-Link@14112000  <class IOUSBHostDevice, id 0x100000201>
  |   |   {
  |   |     "idVendor" = 6790
  |   |     "idProduct" = 32784
  |   |     "USB Serial Number" = "HUBSN001"
  |   |     "locationID" = 336666624
  |   |   }
  |   |   +-o WCH-Link@1  <class IOUSBHostInterface, id 0x100000202>
  |   |     +-o IOSerialBSDClient  <class IOSerialBSDClient, id 0x100000203>
  |   |       {
  |   |         "IOCalloutDevice" = "/dev/cu.usbmodemHUBSN0011"
  |   |       }
  |   | +-o WCH-Link@14113000  <class IOUSBHostDevice, id 0x100000301>
  |   |   {
  |   |     "idVendor" = 6790
  |   |     "idProduct" = 32784
  |   |     "USB Serial Number" = "HUBSN002"
  |   |     "locationID" = 336670720
  |   |   }
  |   |   +-o WCH-Link@1  <class IOUSBHostInterface, id 0x100000302>
  |   |     +-o IOSerialBSDClient  <class IOSerialBSDClient, id 0x100000303>
  |   |       {
  |   |         "IOCalloutDevice" = "/dev/cu.usbmodemHUBSN0021"
  |   |       }
`;
    const macHubDevs = wlinkDevices.parseMacIoregOutput(macHubIoreg);
    check(
      'parse mac P2-3: detects WCH-Links nested inside chained USB Hubs & keeps per-device callout tty isolated',
      macHubDevs.length === 2 &&
        macHubDevs[0].deviceId === 'sn:HUBSN001' &&
        macHubDevs[0].serialPort === '/dev/cu.usbmodemHUBSN0011' &&
        macHubDevs[1].deviceId === 'sn:HUBSN002' &&
        macHubDevs[1].serialPort === '/dev/cu.usbmodemHUBSN0021',
      JSON.stringify(macHubDevs)
    );
  }

  // 6. Target resolution priority & fail-closed rules
  {
    const devs = wlinkDevices.assignDeviceIds([
      { index: 0, serial: '188C8F069D76', location: 'LOC0', serialPort: 'COM3' },
      { index: 1, serial: '8D248F061256', location: 'LOC1', serialPort: 'COM4' },
    ]);
    const rExp = wlinkDevices.resolveTargetWchLink(devs, {
      explicitDeviceId: '8D248F061256',
      projectDeviceId: 'sn:188C8F069D76',
      defaultDeviceId: 'sn:188C8F069D76',
    });
    check('resolve: explicit wins over project & default', rExp.ok && rExp.source === 'explicit' && rExp.device.index === 1);

    const rProj = wlinkDevices.resolveTargetWchLink(devs, {
      projectDeviceId: 'sn:8D248F061256',
      defaultDeviceId: 'sn:188C8F069D76',
    });
    check('resolve: project binding wins over workspace default', rProj.ok && rProj.source === 'project' && rProj.device.index === 1);

    const rDef = wlinkDevices.resolveTargetWchLink(devs, { defaultDeviceId: 'sn:8D248F061256' });
    check('resolve: workspace default used when no project binding', rDef.ok && rDef.source === 'default' && rDef.device.index === 1);

    const rAmb = wlinkDevices.resolveTargetWchLink(devs, {});
    check('resolve: 2 devices with no binding -> ambiguous (never falls back to 0)', !rAmb.ok && rAmb.reason === 'ambiguous' && rAmb.devices.length === 2);

    const rMissMulti = wlinkDevices.resolveTargetWchLink(devs, { projectDeviceId: 'sn:OFFLINE9999' });
    check('resolve: >=2 devices with offline bound device -> not-found (never falls back to 0)', !rMissMulti.ok && rMissMulti.reason === 'not-found' && rMissMulti.requestedId === 'sn:OFFLINE9999' && rMissMulti.devices.length === 2);

    const rSingle = wlinkDevices.resolveTargetWchLink([devs[1]], {});
    check('resolve: single device auto-resolves', rSingle.ok && rSingle.source === 'single' && rSingle.device.index === 1);

    const rSingleIgnoresOld = wlinkDevices.resolveTargetWchLink([devs[1]], {
      projectDeviceId: 'sn:OFFLINE9999',
      defaultDeviceId: 'sn:OFFLINE8888',
    });
    check(
      'resolve: single device ignores offline saved preferences directly (source=single)',
      rSingleIgnoresOld.ok && rSingleIgnoresOld.source === 'single' && rSingleIgnoresOld.device.index === 1,
      JSON.stringify(rSingleIgnoresOld)
    );

    const rSingleExplicitStrict = wlinkDevices.resolveTargetWchLink([devs[1]], { explicitDeviceId: 'sn:OFFLINE9999' });
    check(
      'resolve: explicit deviceId stays strict even when 1 device is attached',
      !rSingleExplicitStrict.ok && rSingleExplicitStrict.reason === 'not-found'
    );

    const rNone = wlinkDevices.resolveTargetWchLink([], {});
    check('resolve: empty list -> none', !rNone.ok && rNone.reason === 'none');
  }

  // 6b. Behavioral test for resolveLinkForOperation (VS Code picker orchestration)
  {
    const Module = require('module');
    const origLoad = Module._load;
    const origEnum = wlinkDevices.enumerateWchLinks;
    let fakeDevices = [];
    let warnCalls = 0;
    let pickCalls = 0;
    let lastPlaceholder = '';
    let pickIndex = 0;
    let multiFlag = true;

    const vscodeStub = {
      ConfigurationTarget: { Global: 1 },
      ProgressLocation: { Notification: 15 },
      workspace: {
        getConfiguration: () => ({
          get: (k, d) => (k === 'wchlink.multiDevice' ? multiFlag : k === 'wchlink.defaultDevice' ? '' : d),
        }),
      },
      window: {
        showErrorMessage: () => undefined,
        showInformationMessage: async () => undefined,
        withProgress: async (_opts, fn) => fn(),
        showWarningMessage: async () => {
          warnCalls++;
          return undefined;
        },
        showQuickPick: async (items, opts) => {
          pickCalls++;
          lastPlaceholder = opts?.placeHolder || '';
          return items[pickIndex];
        },
      },
    };

    const projPicker = path.join(SCRATCH, 'proj-picker');
    fs.mkdirSync(projPicker, { recursive: true });
    const oldDev = { index: 0, deviceId: 'sn:OLD000000001', serial: 'OLD000000001', label: '#0 WCH-Link [SN:OLD000000001]' };
    wlinkDevices.writeWchLinkBinding(projPicker, oldDev);
    const bindFile = wlinkDevices.wchLinkBindingPath(projPicker);
    const beforeBytes = fs.readFileSync(bindFile, 'utf8');

    const devNew0 = { index: 0, deviceId: 'sn:NEW000000001', serial: 'NEW000000001', label: '#0 WCH-Link [SN:NEW000000001] (COM3)' };
    const devNew1 = { index: 1, deviceId: 'sn:NEW000000002', serial: 'NEW000000002', label: '#1 WCH-Link [SN:NEW000000002] (COM4)' };
    const ideInstall = { kind: 'ide', root: 'C:\\MounRiver\\MounRiver_Studio3' };
    const fakeProj = { projectName: 'Demo', root: projPicker };

    Module._load = function (request, parent, isMain) {
      if (request === 'vscode') return vscodeStub;
      if (request === '../core/wlinkDevices') {
        return { ...wlinkDevices, enumerateWchLinks: async () => ({ devices: fakeDevices }) };
      }
      if (request === './projects') return { getInstall: () => ideInstall };
      return origLoad.apply(this, arguments);
    };
    const pickerModPath = require.resolve('../out/vscode/wlinkPicker.js');
    delete require.cache[pickerModPath];
    try {
      const { resolveLinkForOperation } = require(pickerModPath);

      // Case 1: 1 connected link while saved binding points to an offline old link ->
      // directly returns the sole link without warnings/QuickPick and leaves binding untouched
      fakeDevices = [devNew0];
      warnCalls = 0;
      pickCalls = 0;
      const outSingle = await resolveLinkForOperation(ideInstall, fakeProj, { interactive: true });
      const afterSingleBytes = fs.readFileSync(bindFile, 'utf8');
      check(
        'picker: single connected link downloads directly without prompt and preserves existing binding',
        outSingle.ok &&
          outSingle.target.deviceId === 'sn:NEW000000001' &&
          warnCalls === 0 &&
          pickCalls === 0 &&
          afterSingleBytes === beforeBytes,
        JSON.stringify({ outSingle, warnCalls, pickCalls })
      );

      // Case 2: 2 connected links while saved binding points to an offline old link ->
      // opens QuickPick directly (no modal warning) and auto-updates wchlink-target.json
      fakeDevices = [devNew0, devNew1];
      warnCalls = 0;
      pickCalls = 0;
      pickIndex = 1;
      const outMulti = await resolveLinkForOperation(ideInstall, fakeProj, { interactive: true });
      const updatedBinding = wlinkDevices.readWchLinkBinding(projPicker);
      check(
        'picker: >=2 links with offline binding opens QuickPick directly (no modal warning) and auto-updates binding',
        outMulti.ok &&
          outMulti.target.deviceId === 'sn:NEW000000002' &&
          warnCalls === 0 &&
          pickCalls === 1 &&
          lastPlaceholder.includes('sn:OLD000000001') &&
          Boolean(updatedBinding && updatedBinding.deviceId === 'sn:NEW000000002'),
        JSON.stringify({ outMulti, warnCalls, pickCalls, lastPlaceholder, updatedBinding })
      );

      // Case 3: switch OFF + single probe -> single-device direct download stays
      // unconditional (no prompt, binding untouched, legacy target without deviceId)
      multiFlag = false;
      fakeDevices = [devNew0];
      warnCalls = 0;
      pickCalls = 0;
      const bytesAfterCase2 = fs.readFileSync(bindFile, 'utf8');
      const outSingleOff = await resolveLinkForOperation(ideInstall, fakeProj, { interactive: true });
      const afterSingleOffBytes = fs.readFileSync(bindFile, 'utf8');
      check(
        'picker: single probe works with multiDevice switch off (legacy target, no prompt, binding untouched)',
        outSingleOff.ok &&
          outSingleOff.target.multiActive === false &&
          outSingleOff.target.deviceId === undefined &&
          warnCalls === 0 &&
          pickCalls === 0 &&
          afterSingleOffBytes === bytesAfterCase2,
        JSON.stringify({ outSingleOff, warnCalls, pickCalls })
      );

      // Case 4: switch OFF + 2 probes -> multi-device selection/routing stays
      // gated by the switch (legacy single-link target, no QuickPick)
      fakeDevices = [devNew0, devNew1];
      warnCalls = 0;
      pickCalls = 0;
      const outMultiOff = await resolveLinkForOperation(ideInstall, fakeProj, { interactive: true });
      check(
        'picker: >=2 probes with multiDevice switch off falls back to legacy target without QuickPick',
        outMultiOff.ok && outMultiOff.target.multiActive === false && warnCalls === 0 && pickCalls === 0,
        JSON.stringify({ outMultiOff, warnCalls, pickCalls })
      );

      // Case 5: select command works with the switch off (no enable prompt)
      const picker = require(pickerModPath);
      warnCalls = 0;
      pickCalls = 0;
      pickIndex = 0;
      await picker.selectWchLinkCmd({ active: fakeProj, setActive: () => undefined }, { project: fakeProj });
      const boundAfterSelect = wlinkDevices.readWchLinkBinding(projPicker);
      check(
        'picker: selectWchLinkCmd works with multiDevice switch off (QuickPick shown, binding saved)',
        pickCalls === 1 && Boolean(boundAfterSelect && boundAfterSelect.deviceId === 'sn:NEW000000001'),
        JSON.stringify({ warnCalls, pickCalls, boundAfterSelect })
      );
      multiFlag = true;
    } finally {
      Module._load = origLoad;
      delete require.cache[pickerModPath];
      void origEnum;
    }
  }

  // 6c. Behavioral test for flashAllWchLinksCmd (sequential download to all links, continue on failure)
  {
    const Module = require('module');
    const origLoad = Module._load;
    const projAll = path.join(SCRATCH, 'proj-all');
    const buildDirAll = path.join(projAll, 'obj');
    fs.mkdirSync(buildDirAll, { recursive: true });
    const hexFile = path.join(buildDirAll, 'demo.hex');
    const cfgFile = path.join(SCRATCH, 'all-board.cfg');
    const fakeOcd = path.join(SCRATCH, 'all-openocd.exe');
    fs.writeFileSync(hexFile, ':020000000102FB\n:00000001FF\n', 'utf8');
    fs.writeFileSync(cfgFile, 'adapter driver wlinke\n', 'utf8');
    fs.writeFileSync(fakeOcd, '', 'utf8');
    fs.writeFileSync(path.join(projAll, '.template'), 'Address=0x00000000\nMCU=CH32V307VCT6\n', 'utf8');

    // Pre-existing binding must remain untouched by batch download
    const origBound = { index: 0, deviceId: 'sn:KEEPBOUND001', serial: 'KEEPBOUND001', label: '#0 WCH-Link [SN:KEEPBOUND001]' };
    wlinkDevices.writeWchLinkBinding(projAll, origBound);
    const bindFile = wlinkDevices.wchLinkBindingPath(projAll);
    const beforeBind = fs.readFileSync(bindFile, 'utf8');

    const batchDevices = [
      { index: 0, deviceId: 'sn:BATCH0000001', serial: 'BATCH0000001', label: '#0 WCH-Link [SN:BATCH0000001] (COM3)' },
      { index: 1, deviceId: 'sn:BATCH0000002', serial: 'BATCH0000002', label: '#1 WCH-Link [SN:BATCH0000002] (COM4)' },
      { index: 2, deviceId: 'sn:BATCH0000003', serial: 'BATCH0000003', label: '#2 WCH-Link [SN:BATCH0000003] (COM5)' },
    ];
    let currentInstall = {
      kind: 'ide',
      root: SCRATCH,
      resourcesDir: SCRATCH,
      openocdExe: fakeOcd,
      openocdCfg: cfgFile,
    };
    let lastNativeErase = null;
    const channelLines = [];
    const warnings = [];
    const attempted = [];
    let batchMultiFlag = true;

    const vscodeStub = {
      ConfigurationTarget: { Global: 1 },
      ProgressLocation: { Notification: 15 },
      TaskRevealKind: { Always: 1, Never: 3 },
      TaskPanelKind: { Dedicated: 2 },
      Task: class Task {
        constructor(def, name, src, exec) {
          this.definition = def;
          this.name = name;
          this.source = src;
          this.execution = exec;
        }
      },
      ProcessExecution: class ProcessExecution {
        constructor(exe, args, opts) {
          this.exe = exe;
          this.args = args;
          this.options = opts;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (k, d) => {
            if (k === 'wchlink.multiDevice') return batchMultiFlag;
            if (k === 'flash.resetMode') return 'nrst';
            if (k === 'flash.verify' || k === 'flash.reset') return true;
            return d;
          },
          update: async () => undefined,
        }),
      },
      window: {
        createOutputChannel: () => ({
          clear: () => {
            channelLines.length = 0;
          },
          appendLine: (s) => channelLines.push(s),
          show: () => undefined,
        }),
        withProgress: async (_opts, fn) => fn({ report: () => undefined }, { isCancellationRequested: false }),
        showErrorMessage: (m) => warnings.push(m),
        showWarningMessage: (m) => {
          warnings.push(m);
          return Promise.resolve(undefined);
        },
        showInformationMessage: () => Promise.resolve(undefined),
      },
    };

    const flashModPath = require.resolve('../out/vscode/flash.js');
    const pickerModPath2 = require.resolve('../out/vscode/wlinkPicker.js');
    const powerModPath = require.resolve('../out/vscode/powerCycle.js');
    for (const p of [flashModPath, pickerModPath2, powerModPath]) delete require.cache[p];

    Module._load = function (request, parent, isMain) {
      if (request === 'vscode') return vscodeStub;
      if (request === '../core/wlinkDevices') {
        return { ...wlinkDevices, enumerateWchLinks: async () => ({ devices: batchDevices }) };
      }
      if (request === '../core/wlink') {
        return {
          ...wlink,
          checkWCHLinkFirmware: async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' }),
          runWlinkFlash: async (_inst, opts) => {
            attempted.push(`dll:${opts.linkIndex}`);
            lastNativeErase = opts.erase;
            if (opts.linkIndex === 1) return { ok: true, code: 0 };
            return { ok: false, code: 10002, error: 'simulated native failure' };
          },
        };
      }
      if (request === '../core/chipdb') {
        return {
          chipDbRoot: () => SCRATCH,
          scanChipDb: () => ({ available: true }),
          chipForTemplate: () => ({ id: 6, name: 'CH32V307' }),
          guardLinkedChip: async () => undefined,
        };
      }
      if (request === './projects') return { getInstall: () => currentInstall, ProjectStore: class {} };
      if (request === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
      if (request === './taskRunner') {
        return {
          waitTaskProcess: async (task) => {
            const serialIdx = task.execution.args.indexOf('-c');
            const serialArg = serialIdx >= 0 ? task.execution.args[serialIdx + 1] : 'idx0';
            attempted.push(`ocd:${serialArg}`);
            if (serialArg.includes('BATCH0000002')) return 0;
            return 1; // fail device #0 (and #2 on POSIX)
          },
        };
      }
      return origLoad.apply(this, arguments);
    };
    try {
      const { flashAllWchLinksCmd } = require(flashModPath);
      const fakeProject = {
        projectName: 'BatchDemo',
        root: projAll,
        buildDir: buildDirAll,
        hexPath: hexFile,
        kernel: undefined,
        cproject: { configName: 'obj', targetName: 'demo', outputPrefix: '' },
        template: { values: { Address: '0x00000000', MCU: 'CH32V307VCT6' } },
        toolchain: () => null,
        reload: () => undefined,
      };
      const fakeStore = { active: fakeProject, setActive: () => undefined };

      const summary = await flashAllWchLinksCmd(fakeStore, fakeProject);
      const afterBind = fs.readFileSync(bindFile, 'utf8');
      check(
        'batch: attempts ALL 3 devices sequentially without stopping on #0 failure (1 ok / 2 fail)',
        Boolean(summary && summary.total === 3 && summary.succeeded === 1 && summary.failed === 2 && summary.skipped === 0 && !summary.cancelled && attempted.length === 3),
        JSON.stringify({ summary, attempted })
      );
      check(
        'batch: preserves existing project wchlink-target.json unchanged',
        afterBind === beforeBind
      );
      if (process.platform === 'win32') {
        check('batch P1-1: native DLL flash honors .template Erase All=false (never hardcodes erase=true)', lastNativeErase === false, String(lastNativeErase));
      }
      // P2-1: unbound project batch download with >=2 devices must NOT write a random last-device flash-verified.json
      wlinkDevices.clearWchLinkBinding(projAll);
      const ackFileAll = flashAck.flashAckPath(projAll);
      if (fs.existsSync(ackFileAll)) fs.unlinkSync(ackFileAll);
      await flashAllWchLinksCmd(fakeStore, fakeProject);
      check('batch P2-1: unbound >=2-device batch download does not pollute flash-verified.json', !fs.existsSync(ackFileAll));
      check(
        'batch: writes per-device [FAIL]/[OK] lines into output channel',
        channelLines.some((l) => l.startsWith('[FAIL]') && l.includes('BATCH0000001')) &&
          channelLines.some((l) => l.startsWith('[OK]') && l.includes('BATCH0000002')) &&
          channelLines.some((l) => l.startsWith('[FAIL]') && l.includes('BATCH0000003')),
        JSON.stringify(channelLines)
      );

      // Switch OFF: batch download must still work (does not depend on mrvc.wchlink.multiDevice)
      attempted.length = 0;
      batchMultiFlag = false;
      const summaryOff = await flashAllWchLinksCmd(fakeStore, fakeProject);
      check(
        'batch: works with multiDevice switch off (all 3 devices attempted)',
        Boolean(summaryOff && summaryOff.total === 3 && summaryOff.succeeded === 1 && summaryOff.failed === 2 && attempted.length === 3),
        JSON.stringify({ summaryOff, attempted })
      );

      // Standalone toolchain must be refused cleanly
      attempted.length = 0;
      currentInstall = { kind: 'toolchain', root: SCRATCH, resourcesDir: SCRATCH, openocdExe: fakeOcd, openocdCfg: cfgFile };
      const tcRes = await flashAllWchLinksCmd(fakeStore, fakeProject);
      check('batch: standalone toolchain refused without flashing any device', tcRes === undefined && attempted.length === 0);
    } finally {
      Module._load = origLoad;
      for (const p of [flashModPath, pickerModPath2, powerModPath]) delete require.cache[p];
    }
  }

  // 7. Project binding file read / write / clear + .gitignore + machine binding
  {
    const proj = path.join(SCRATCH, 'proj-bind');
    fs.mkdirSync(proj, { recursive: true });
    const dev = { index: 1, deviceId: 'sn:8D248F061256', serial: '8D248F061256', location: 'LOC1', label: '#1 WCH-Link [SN:8D248F061256] (COM4)' };
    const written = wlinkDevices.writeWchLinkBinding(proj, dev);
    check('binding: writeWchLinkBinding returns binding record', Boolean(written && written.deviceId === 'sn:8D248F061256'));
    check(
      'binding: writeWchLinkBinding strips volatile #N slot prefix from persisted label',
      written?.label === 'WCH-Link [SN:8D248F061256] (COM4)',
      written?.label
    );
    const readBack = wlinkDevices.readWchLinkBinding(proj);
    check('binding: readWchLinkBinding reads same deviceId', Boolean(readBack && readBack.deviceId === 'sn:8D248F061256'));
    // Legacy on-disk binding with `#1 ` prefix is also sanitized on read
    {
      const bp = wlinkDevices.wchLinkBindingPath(proj);
      const legacyJson = JSON.parse(fs.readFileSync(bp, 'utf8'));
      legacyJson.label = '#1 WCH-Link [SN:8D248F061256] (COM4)';
      fs.writeFileSync(bp, JSON.stringify(legacyJson), 'utf8');
      const legacyRead = wlinkDevices.readWchLinkBinding(proj);
      check(
        'binding: readWchLinkBinding sanitizes legacy #N prefix from existing binding files',
        legacyRead?.label === 'WCH-Link [SN:8D248F061256] (COM4)',
        legacyRead?.label
      );
    }
    const gitignore = fs.readFileSync(path.join(proj, '.vscode', 'mrvc', '.gitignore'), 'utf8');
    check('binding: .vscode/mrvc/.gitignore includes wchlink-target.json', gitignore.includes('wchlink-target.json'), gitignore);

    // Foreign machine binding must be ignored
    const bindPath = wlinkDevices.wchLinkBindingPath(proj);
    check('binding P2-5: uses unified flashAck.machineId() (32 hex)', written.machine === flashAck.machineId() && written.machine.length === 32, written.machine);
    const foreign = JSON.parse(fs.readFileSync(bindPath, 'utf8'));
    foreign.machine = '00000000000000000000000000000000';
    fs.writeFileSync(bindPath, JSON.stringify(foreign), 'utf8');
    check('binding: foreign machine binding is ignored', wlinkDevices.readWchLinkBinding(proj) === null);

    // P2-5: missing machine field must also be rejected
    delete foreign.machine;
    fs.writeFileSync(bindPath, JSON.stringify(foreign), 'utf8');
    check('binding P2-5: missing machine field is rejected', wlinkDevices.readWchLinkBinding(proj) === null);

    // Clear removes file
    check('binding: clearWchLinkBinding deletes file', wlinkDevices.clearWchLinkBinding(proj) === true && !fs.existsSync(bindPath));

    // P2-5: fail-closed when .vscode/mrvc/.gitignore cannot be confirmed (directory stands at .gitignore)
    const projFailClosed = path.join(SCRATCH, 'proj-bind-failclosed');
    fs.mkdirSync(path.join(projFailClosed, '.vscode', 'mrvc', '.gitignore'), { recursive: true });
    const fcRes = wlinkDevices.writeWchLinkBinding(projFailClosed, dev);
    check(
      'binding P2-5: writeWchLinkBinding fails closed when .gitignore is a directory',
      fcRes === null && !fs.existsSync(wlinkDevices.wchLinkBindingPath(projFailClosed))
    );
  }

  // 8. OpenOCD adapterSerial in flash.ts & powerCycle.ts (argv only; scriptSha unchanged; invalid rejected)
  {
    const buildDir = path.join(SCRATCH, 'proj-flash', 'obj');
    fs.mkdirSync(buildDir, { recursive: true });
    const cfg = path.join(SCRATCH, 'wch-riscv.cfg');
    const fw = path.join(buildDir, 'app.hex');
    fs.writeFileSync(cfg, 'adapter driver wlinke\n', 'utf8');
    fs.writeFileSync(fw, ':020000000102FB\n:00000001FF\n', 'utf8');

    const pPlain = flash.prepareFlash({ buildDir, address: '0x00000000', verify: true, reset: true, boardCfg: cfg, firmware: fw });
    const scriptPlain = fs.readFileSync(pPlain.scriptPath, 'utf8');
    const pSerial = flash.prepareFlash({
      buildDir,
      address: '0x00000000',
      verify: true,
      reset: true,
      boardCfg: cfg,
      firmware: fw,
      adapterSerial: '8D248F061256',
    });
    const scriptSerial = fs.readFileSync(pSerial.scriptPath, 'utf8');
    check('flash: adapterSerial adds -c "adapter serial ..." on argv', pSerial.args.includes('adapter serial 8D248F061256'), JSON.stringify(pSerial.args));
    check('flash: adapterSerial does NOT alter mrvc_flash.cfg text', scriptPlain === scriptSerial);
    check('flash: adapterSerial placed after -f boardCfg and before -f mrvc_flash.cfg', pSerial.args.indexOf('adapter serial 8D248F061256') > pSerial.args.indexOf(cfg) && pSerial.args.indexOf('adapter serial 8D248F061256') < pSerial.args.indexOf(pSerial.scriptPath));

    let badSerialThrew = false;
    try {
      flash.prepareFlash({ buildDir, address: '0x00000000', verify: true, reset: true, boardCfg: cfg, firmware: fw, adapterSerial: 'BAD; shutdown' });
    } catch {
      badSerialThrew = true;
    }
    check('flash: invalid/injection adapterSerial is rejected', badSerialThrew);

    const pwrArgs = powerCycle.preparePowerPass({ boardCfg: cfg, voltage: '3v3', state: 'off', logPath: path.join(buildDir, 'pwr.log'), adapterSerial: '8D248F061256' });
    check(
      'power: adapterSerial inserted before init/pow3v3',
      pwrArgs.includes('adapter serial 8D248F061256') && pwrArgs.indexOf('adapter serial 8D248F061256') < pwrArgs.indexOf('init'),
      JSON.stringify(pwrArgs)
    );
  }

  // 9. wlink.ts native scripts (SetLinkIndex, FlashOperationExB flags, Opt33VOut/50VOut) & POSIX fail-closed
  {
    const fakeComm = { dir: 'C:\\MounRiver\\comm', mcuDll: 'C:\\MounRiver\\comm\\McuCompilerDll.dll', ch375Dll: 'C:\\MounRiver\\comm\\CH375DLL.dll' };
    const psQuery = wlink.buildPsScript(fakeComm, 'queryMcuId', { chipId: 6, clkSpeed: 1, dbgMode: 0, linkIndex: 2 });
    check('wlink: buildPsScript emits SetLinkIndex(2)', psQuery.includes('McuCompiler_SetLinkIndex') && psQuery.includes('SetLinkIndex(2)'));
    const psLegacy = wlink.buildPsScript(fakeComm, 'queryMcuId', { chipId: 6, clkSpeed: 1, dbgMode: 0 });
    check('wlink: buildPsScript omits SetLinkIndex call when linkIndex unset', !psLegacy.includes('[McuLink]::SetLinkIndex('));

    const psFw = wlink.buildPsFirmwareCheckScript(fakeComm, 'C:\\MounRiver\\wchlink.wcfg', 1);
    check('wlink: buildPsFirmwareCheckScript emits SetLinkIndex(1)', psFw.includes('SetLinkIndex(1)'));

    check(
      'wlink: flashOperationFlags matches MRS bitmask (Erase+Program+Verify+Reset=15, +SDI=31)',
      wlink.flashOperationFlags({ erase: true, program: true, verify: true, reset: true, sdiPrint: false }) === 15 &&
        wlink.flashOperationFlags({ erase: true, program: true, verify: true, reset: true, sdiPrint: true }) === 31
    );

    const psFlash = wlink.buildPsFlashScript(fakeComm, {
      chipId: 6,
      clkSpeed: 1,
      dbgMode: 0,
      address: 0,
      firmwarePath: 'C:\\proj\\app.hex',
      erase: true,
      program: true,
      verify: true,
      reset: true,
      sdiPrint: false,
      powerOn: '3v3',
      linkIndex: 1,
    });
    check(
      'wlink: buildPsFlashScript emits SetLinkIndex(1), Opt33VOut(1), FlashOperationExB',
      psFlash.includes('SetLinkIndex(1)') && psFlash.includes('Opt33VOut(1)') && psFlash.includes('FlashOperationExB(6, 1, 15, [uint32]0,')
    );

    // Fix 2 & Fix 3: McuCompilerDll exports use CallingConvention.Cdecl (32-bit MRS2 parity),
    // while CH375GetDeviceName stays CallingConvention.StdCall and re-targets shifted slots in-process.
    const psFlashVerified = wlink.buildPsFlashScript(fakeComm, {
      chipId: 6,
      clkSpeed: 1,
      dbgMode: 0,
      address: 0x08000000,
      firmwarePath: 'C:\\proj\\app.hex',
      erase: true,
      program: true,
      verify: true,
      reset: true,
      linkIndex: 1,
      expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&26ba54d8&0&0000#{f8d5edca-b647-4e9c-9bd3-a5bd2328d55c}',
    });
    const psPwrVerified = wlink.buildPsPowerScript(fakeComm, {
      voltage: '3v3',
      state: 'off',
      linkIndex: 1,
      expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&26ba54d8&0&0000#{f8d5edca-b647-4e9c-9bd3-a5bd2328d55c}',
    });
    const psDapSwitch = wlink.buildPsSwitchDapToRvScript(fakeComm);
    check(
      'wlink: all McuCompilerDll P/Invoke scripts use CallingConvention.Cdecl (32-bit MRS2 parity)',
      psQuery.includes('CallingConvention.Cdecl') &&
        !psQuery.includes('McuCompilerDll.dll", CallingConvention = CallingConvention.StdCall') &&
        psFw.includes('CallingConvention.Cdecl') &&
        !psFw.includes('McuCompilerDll.dll", CallingConvention = CallingConvention.StdCall') &&
        psFlash.includes('CallingConvention.Cdecl') &&
        !psFlash.includes('McuCompilerDll.dll", CallingConvention = CallingConvention.StdCall') &&
        psPwrVerified.includes('CallingConvention.Cdecl') &&
        !psPwrVerified.includes('McuCompilerDll.dll", CallingConvention = CallingConvention.StdCall') &&
        psDapSwitch.includes('CallingConvention.Cdecl') &&
        !psDapSwitch.includes('McuCompilerDll.dll", CallingConvention = CallingConvention.StdCall')
    );
    check(
      'wlink: expectedDeviceName emits in-process CH375GetDeviceName slot verification, hotplug re-targeting, and fail-closed mismatch',
      psFlashVerified.includes('EntryPoint = "CH375GetDeviceName"') &&
        psFlashVerified.includes('CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName"') &&
        psFlashVerified.includes('SetLinkIndex($idx)') &&
        psFlashVerified.includes('hotplug mismatch') &&
        psFlashVerified.includes('re-targeted by hardware device path') &&
        psPwrVerified.includes('EntryPoint = "CH375GetDeviceName"') &&
        psPwrVerified.includes('SetLinkIndex($idx)') &&
        psPwrVerified.includes('hotplug mismatch')
    );
    // Reject unsafe PowerShell chars in expectedDeviceName
    let badDevNameRejected = false;
    try {
      wlink.buildPsFlashScript(fakeComm, {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        address: 0,
        firmwarePath: 'C:\\proj\\app.hex',
        erase: false,
        program: true,
        verify: true,
        reset: true,
        linkIndex: 1,
        expectedDeviceName: 'bad\nname',
      });
    } catch {
      badDevNameRejected = true;
    }
    check('wlink: expectedDeviceName rejects unsafe PowerShell control characters', badDevNameRejected);

    // review 12-22 F1: the slot-verify DllImport must load the WCHLinkDll that
    // resolveWchLinkDll found by FULL PATH (a legacy 32-bit MRS2 layout keeps
    // WCHLinkDll.dll under others\LinkDrv\WCHLink, not beside McuCompilerDll.dll
    // in CommunicationLib); without the option (or an invalid hint) the
    // historical commLib.dir + bitness guess remains as fallback.
    const f1Dev = '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&f1f1f1&0&0000#{guid-f1}';
    const f1LinkDrvDir = 'C:\\MounRiver\\MounRiver_Studio2\\resources\\win32\\others\\LinkDrv\\WCHLink';
    const psDrvLayout = wlink.buildPsFlashScript(fakeComm, {
      chipId: 6,
      clkSpeed: 1,
      dbgMode: 0,
      address: 0,
      firmwarePath: 'C:\\proj\\app.hex',
      erase: true,
      program: true,
      verify: true,
      reset: true,
      linkIndex: 1,
      expectedDeviceName: f1Dev,
      wchLinkDll: { dir: f1LinkDrvDir, dllName: 'WCHLinkDll.dll' },
    });
    const psPwrDrvLayout = wlink.buildPsPowerScript(fakeComm, {
      voltage: '5v',
      state: 'on',
      linkIndex: 1,
      expectedDeviceName: f1Dev,
      wchLinkDll: { dir: f1LinkDrvDir, dllName: 'WCHLinkDll.dll' },
    });
    const f1DrvImport =
      '[DllImport(@"' +
      path.join(f1LinkDrvDir, 'WCHLinkDll.dll') +
      '", CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName")]';
    const f1FallbackImport =
      '[DllImport(@"' +
      path.join(fakeComm.dir, 'WCHLinkDll64.dll') +
      '", CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName")]';
    let f1BadDllIgnored = false;
    try {
      const psBadDll = wlink.buildPsFlashScript(fakeComm, {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        address: 0,
        firmwarePath: 'C:\\proj\\app.hex',
        erase: false,
        program: true,
        verify: true,
        reset: true,
        linkIndex: 1,
        expectedDeviceName: f1Dev,
        wchLinkDll: { dir: 'C:\\x', dllName: 'evil";x.dll' },
      });
      f1BadDllIgnored = !psBadDll.includes('evil') && psBadDll.includes(f1FallbackImport);
    } catch {
      f1BadDllIgnored = false;
    }
    // on-disk layouts: legacy 32-bit MRS2 (LinkDrv only) vs 64-bit commLib layout
    const f1Root = path.join(SCRATCH, 'f1-wchlink-layout');
    const f1Pe = (machine) => {
      const b = Buffer.alloc(0x60);
      b.write('MZ', 0, 'ascii');
      b.writeUInt32LE(0x40, 0x3c);
      b.write('PE\0\0', 0x40, 'ascii');
      b.writeUInt16LE(machine, 0x44);
      return b;
    };
    const f1CmmLib = (base) => path.join(base, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
    const f1ResA = path.join(f1Root, 'legacy32');
    fs.mkdirSync(f1CmmLib(f1ResA), { recursive: true });
    fs.writeFileSync(path.join(f1CmmLib(f1ResA), 'load.wcfg'), 'mcudll=McuCompilerDll.dll\n', 'utf8');
    fs.writeFileSync(path.join(f1CmmLib(f1ResA), 'McuCompilerDll.dll'), f1Pe(0x14c));
    const f1DrvA = path.join(f1ResA, 'others', 'LinkDrv', 'WCHLink');
    fs.mkdirSync(f1DrvA, { recursive: true });
    fs.writeFileSync(path.join(f1DrvA, 'WCHLinkDll.dll'), f1Pe(0x14c));
    const f1InstA = { resourcesDir: f1ResA, openocdExe: path.join(f1ResA, 'OpenOCD', 'bin', 'openocd.exe') };
    const f1DllA = wlinkDevices.resolveWchLinkDll(f1InstA);
    const f1CommA = wlink.resolveCommLib(f1InstA, 'win32');
    const f1ScriptA =
      f1CommA && f1DllA
        ? wlink.buildPsFlashScript(f1CommA, {
            chipId: 6,
            clkSpeed: 1,
            dbgMode: 0,
            address: 0,
            firmwarePath: 'C:\\proj\\app.hex',
            erase: false,
            program: true,
            verify: true,
            reset: true,
            linkIndex: 1,
            expectedDeviceName: f1Dev,
            wchLinkDll: f1DllA,
          })
        : '';
    const f1ExpectedA =
      '[DllImport(@"' +
      path.join(f1DrvA, 'WCHLinkDll.dll') +
      '", CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName")]';
    const f1ResB = path.join(f1Root, 'modern64');
    fs.mkdirSync(f1CmmLib(f1ResB), { recursive: true });
    fs.writeFileSync(path.join(f1CmmLib(f1ResB), 'load.wcfg'), 'mcudll=McuCompilerDll.dll\n', 'utf8');
    fs.writeFileSync(path.join(f1CmmLib(f1ResB), 'McuCompilerDll.dll'), f1Pe(0x8664));
    fs.writeFileSync(path.join(f1CmmLib(f1ResB), 'WCHLinkDll64.dll'), f1Pe(0x8664));
    const f1InstB = { resourcesDir: f1ResB, openocdExe: path.join(f1ResB, 'OpenOCD', 'bin', 'openocd.exe') };
    const f1DllB = wlinkDevices.resolveWchLinkDll(f1InstB);
    const f1CommB = wlink.resolveCommLib(f1InstB, 'win32');
    const f1ScriptB =
      f1CommB && f1DllB
        ? wlink.buildPsPowerScript(f1CommB, {
            voltage: '3v3',
            state: 'off',
            linkIndex: 1,
            expectedDeviceName: f1Dev,
            wchLinkDll: f1DllB,
          })
        : '';
    const f1ExpectedB =
      '[DllImport(@"' +
      path.join(f1CmmLib(f1ResB), 'WCHLinkDll64.dll') +
      '", CallingConvention = CallingConvention.StdCall, EntryPoint = "CH375GetDeviceName")]';
    check(
      'review 12-22 F1: slot-verify DllImport loads the resolved WCHLinkDll by full path (LinkDrv legacy 32-bit layout + commLib 64-bit layout) and keeps the commLib fallback for invalid hints',
      psDrvLayout.includes(f1DrvImport) &&
        psPwrDrvLayout.includes(f1DrvImport) &&
        psFlashVerified.includes(f1FallbackImport) &&
        f1BadDllIgnored &&
        f1DllA?.dir === f1DrvA &&
        f1DllA?.dllName === 'WCHLinkDll.dll' &&
        f1ScriptA.includes(f1ExpectedA) &&
        !f1ScriptA.includes('DllImport("WCHLinkDll') &&
        f1DllB?.dir === f1CmmLib(f1ResB) &&
        f1DllB?.dllName === 'WCHLinkDll64.dll' &&
        f1ScriptB.includes(f1ExpectedB)
    );

    // P1-3: high address >= 0x80000000 must use uint32 without Int32 overflow
    const psHighAddr = wlink.buildPsFlashScript(fakeComm, {
      chipId: 6,
      clkSpeed: 1,
      dbgMode: 0,
      address: 0x80000000,
      firmwarePath: 'C:\\proj\\app.hex',
      erase: false,
      program: true,
      verify: true,
      reset: true,
      linkIndex: 1,
    });
    check(
      'wlink P1-3: >=0x80000000 address uses uint P/Invoke signature & [uint32]2147483648 (erase=false -> flags=7)',
      psHighAddr.includes('uint address, string path') && psHighAddr.includes('FlashOperationExB(6, 1, 7, [uint32]2147483648,')
    );

    // P1-3: Flash Type=External must be refused explicitly on native DLL channel
    let extRejected = false;
    try {
      wlink.buildPsFlashScript(fakeComm, {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        address: 0,
        firmwarePath: 'C:\\proj\\app.hex',
        erase: false,
        program: true,
        verify: true,
        reset: true,
        flashType: 'External',
        linkIndex: 1,
      });
    } catch (e) {
      extRejected = /External Flash/i.test(String(e));
    }
    check('wlink P1-3: Flash Type=External is explicitly refused on native DLL channel', extRejected);

    // P1-3: execFileCancellable terminates child immediately on AbortSignal
    const ac = new AbortController();
    const cancelRun = wlink.execFileCancellable(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      timeout: 30000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 80);
    const tCancel0 = Date.now();
    const cancelRes = await cancelRun;
    check(
      'wlink P1-3: execFileCancellable aborts running subprocess cleanly on AbortSignal',
      cancelRes.cancelled === true && Date.now() - tCancel0 < 4000,
      JSON.stringify({ cancelRes, elapsed: Date.now() - tCancel0 })
    );

    // review 12-22: the optional onStdoutLine hook streams complete lines across chunk boundaries
    const streamedLines = [];
    const streamRes = await wlink.execFileCancellable(
      process.execPath,
      ['-e', "const b=Buffer.from('one-\\u00e9\\r\\ntwo\\r\\nthree','utf8');process.stdout.write(b.subarray(0,b.indexOf(0xc3)+1));setTimeout(()=>process.stdout.write(b.subarray(b.indexOf(0xc3)+1)),30);"],
      { timeout: 10000, onStdoutLine: (l) => streamedLines.push(l) }
    );
    check(
      'review 12-22: onStdoutLine reassembles lines across a UTF-8/CRLF chunk split and flushes the trailing line',
      streamRes.exitCode === 0 &&
        JSON.stringify(streamedLines) === JSON.stringify(['one-\u00e9', 'two', 'three']) &&
        streamRes.stdout === 'one-\u00e9\r\ntwo\r\nthree',
      JSON.stringify({ streamedLines, stdout: streamRes.stdout })
    );
    const throwLines = [];
    const throwRes = await wlink.execFileCancellable(process.execPath, ['-e', "process.stdout.write('a\\nb\\n')"], {
      timeout: 10000,
      onStdoutLine: (l) => {
        throwLines.push(l);
        throw new Error('callback boom');
      },
    });
    check(
      'review 12-22: a throwing onStdoutLine callback does not break the result',
      throwRes.exitCode === 0 && throwLines.length === 2 && throwRes.stdout === 'a\nb\n',
      JSON.stringify({ exitCode: throwRes.exitCode, throwLines, stdout: throwRes.stdout })
    );

    const psPwr = wlink.buildPsPowerScript(fakeComm, { voltage: '5v', state: 'off', linkIndex: 1 });
    check('wlink: buildPsPowerScript emits SetLinkIndex(1) and Opt50VOut(0)', psPwr.includes('SetLinkIndex(1)') && psPwr.includes('Opt50VOut(0)'));
    const psSw = wlink.buildPsSwitchDapToRvScript(fakeComm);
    check(
      'review 12-22: every PowerShell bridge script suppresses the SetDllDirectory return value so streamed output starts with MRVC lines',
      [psQuery, psFw, psFlash, psPwr, psSw].every(
        (s) =>
          s.includes('[void][Win32.Native]::SetDllDirectory(') &&
          (s.match(/\[Win32\.Native\]::SetDllDirectory/g) || []).length === (s.match(/\[void\]\[Win32\.Native\]::SetDllDirectory\(/g) || []).length
      ),
      JSON.stringify([psQuery, psFw, psFlash, psPwr, psSw].map((s) => /.{0,8}\[Win32\.Native\]::SetDllDirectory/.exec(s)?.[0]))
    );

    let outOfRange = false;
    try {
      wlink.buildPsPowerScript(fakeComm, { voltage: '3v3', state: 'on', linkIndex: 16 });
    } catch {
      outOfRange = true;
    }
    check('wlink: linkIndex > 15 rejected', outOfRange);

    // POSIX fail-closed for linkIndex > 0
    const posixOp = await wlink.runWlinkOpPosix({ kind: 'ide', root: '/opt/mrs', resourcesDir: '/opt/mrs' }, 'queryMcuId', { linkIndex: 1 }, 'linux');
    check('wlink: POSIX runWlinkOpPosix fails closed for linkIndex > 0', !posixOp.ok && /libmcuupdate|index > 0/i.test(posixOp.error || ''), JSON.stringify(posixOp));

    const posixFw = await wlink.checkWCHLinkFirmware({ kind: 'ide', root: '/opt/mrs', resourcesDir: '/opt/mrs' }, undefined, 'linux', 1);
    check('wlink: POSIX checkWCHLinkFirmware fails closed for linkIndex > 0', posixFw.state === 'error' && /libmcuupdate|index > 0/i.test(posixFw.error || ''), JSON.stringify(posixFw));
  }

  // 10. Per-device cross-process linkLock isolation + global lock mutual exclusion
  {
    const lA = linkLock.tryAcquireLinkLock({ owner: 'test:A', deviceId: 'sn:188C8F069D76' });
    check('lock: acquire device A succeeds', lA.acquired === true);
    const lB = linkLock.tryAcquireLinkLock({ owner: 'test:B', deviceId: 'sn:8D248F061256' });
    check('lock: acquire device B concurrently with A succeeds', lB.acquired === true);
    const lA2 = linkLock.tryAcquireLinkLock({ owner: 'test:A2', deviceId: 'sn:188C8F069D76' });
    check('lock: second acquire on same device A is refused', !lA2.acquired && lA2.reason === 'held');
    const lGlobalWhileDev = linkLock.tryAcquireLinkLock({ owner: 'test:global' });
    check('lock: global lock refused while any per-device lock is held', !lGlobalWhileDev.acquired && lGlobalWhileDev.reason === 'held');
    const probeAny = linkLock.probeLinkLock();
    check('lock: probeLinkLock() detects held per-device lock', probeAny.held === true);
    const probeOther = linkLock.probeLinkLock({ deviceId: 'sn:OTHER_FREE' });
    check('lock: probeLinkLock(other free device) is not held', probeOther.held === false);
    lA.handle.release();
    lB.handle.release();

    const lGlobal = linkLock.tryAcquireLinkLock({ owner: linkLock.LINK_UTILITY_OWNER });
    check('lock: global lock succeeds after per-device locks released', lGlobal.acquired === true);
    const lDevWhileGlobal = linkLock.tryAcquireLinkLock({ owner: 'test:A3', deviceId: 'sn:188C8F069D76' });
    check('lock: per-device lock refused while global lock is held', !lDevWhileGlobal.acquired && lDevWhileGlobal.reason === 'held');
    lGlobal.handle.release();

    // P2-4: projectRoot-scoped probe only blocks the flashing project, not unrelated projects
    const projLockA = path.join(SCRATCH, 'proj-lock-a');
    const projLockB = path.join(SCRATCH, 'proj-lock-b');
    const lProjA = linkLock.tryAcquireLinkLock({ owner: 'test:flashA', deviceId: 'sn:188C8F069D76', projectRoot: projLockA });
    check('lock P2-4: acquire per-device lock with projectRoot A', lProjA.acquired === true);
    check('lock P2-4: probeLinkLock({ projectRoot: A }) reports held', linkLock.probeLinkLock({ projectRoot: projLockA }).held === true);
    check('lock P2-4: probeLinkLock({ projectRoot: B }) does NOT block unrelated project B', linkLock.probeLinkLock({ projectRoot: projLockB }).held === false);
    check('lock P2-4: unscoped probeLinkLock() still reports held', linkLock.probeLinkLock().held === true);
    lProjA.handle.release();

    // P2-6 & P3-1: commandPalette gates + dead i18n keys removed
    const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const cpMenus = (pkgJson.contributes && pkgJson.contributes.menus && pkgJson.contributes.menus.commandPalette) || [];
    check(
      'pkg P2-6: commandPalette gates mrvc.selectWchLink & mrvc.downloadAllWchLinks with mrvc.hasActiveProject',
      ['mrvc.selectWchLink', 'mrvc.downloadAllWchLinks'].every((cmd) =>
        cpMenus.some((m) => m.command === cmd && m.when === 'mrvc.hasActiveProject')
      )
    );
    const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'i18n.ts'), 'utf8');
    check(
      'i18n P3-1: removed 4 unused dead keys',
      ['wchLinkMultiDisabledHint:', 'wchLinkEnableMultiBtn:', 'wchLinkBoundMissingPrompt:', 'wchLinkPickAnother:'].every((k) => !i18nSrc.includes(k))
    );
  }

  // 11. Flash & Power receipt deviceId binding + legacy compatibility
  {
    const proj = path.join(SCRATCH, 'proj-ack');
    const buildDir = path.join(proj, 'obj');
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(path.join(proj, '.template'), 'Address=0x00000000\n', 'utf8');
    const cfg = path.join(SCRATCH, 'wch-riscv.cfg');
    const fw = path.join(buildDir, 'app.hex');
    const script = path.join(buildDir, 'mrvc_flash.cfg');
    fs.writeFileSync(fw, ':020000000102FB\n:00000001FF\n', 'utf8');
    fs.writeFileSync(script, 'init\nexit\n', 'utf8');

    const base = {
      scriptPath: script,
      firmware: fw,
      boardCfg: cfg,
      openocdExe: 'C:\\openocd.exe',
      address: '0x00000000',
      verify: true,
      reset: true,
      eraseAll: false,
      banks: 1,
      powerOn: null,
    };
    const fpLegacy = flashAck.fingerprintFlashPlan(base);
    check('ack: legacy fingerprint omits deviceId property', fpLegacy.deviceId === undefined);
    const fpDevA = flashAck.fingerprintFlashPlan({ ...base, deviceId: 'sn:188C8F069D76' });
    const fpDevA2 = flashAck.fingerprintFlashPlan({ ...base, deviceId: 'sn:188c8f069d76' });
    const fpDevB = flashAck.fingerprintFlashPlan({ ...base, deviceId: 'sn:8D248F061256' });
    check('ack: same deviceId matches case-insensitively', flashAck.samePlanFingerprint(fpDevA, fpDevA2));
    const diffAB = flashAck.diffPlanFingerprint(fpDevA, fpDevB);
    check('ack: different deviceId reports differing=["deviceId"]', diffAB.length === 1 && diffAB[0] === 'deviceId', JSON.stringify(diffAB));
    const diffLegA = flashAck.diffPlanFingerprint(fpLegacy, fpDevA);
    check('ack: legacy vs bound deviceId reports differing=["deviceId"]', diffLegA.length === 1 && diffLegA[0] === 'deviceId', JSON.stringify(diffLegA));
    check('ack: describePlanFingerprint includes deviceId when set', flashAck.describePlanFingerprint(fpDevA).includes('device=sn:188C8F069D76'));

    const written = flashAck.writeFlashAck(proj, fpDevA);
    check('ack: writeFlashAck persists deviceId', Boolean(written && written.plan && written.plan.deviceId === 'sn:188C8F069D76'));
    const checked = flashAck.checkFlashAck(proj);
    check('ack: checkFlashAck round-trips deviceId', checked.ok && checked.ack.plan.deviceId === 'sn:188C8F069D76');

    const pFpA = flashAck.fingerprintPowerPlan({ voltage: '3v3', delayMs: 100, boardCfg: cfg, openocdExe: 'C:\\openocd.exe', deviceId: 'sn:188C8F069D76' });
    const pFpB = flashAck.fingerprintPowerPlan({ voltage: '3v3', delayMs: 100, boardCfg: cfg, openocdExe: 'C:\\openocd.exe', deviceId: 'sn:8D248F061256' });
    check('ack: power receipt distinguishes deviceId', !flashAck.samePowerFingerprint(pFpA, pFpB));
    check('ack: describePowerFingerprint includes deviceId when set', flashAck.describePowerFingerprint(pFpA).includes('device=sn:188C8F069D76'));
  }

  // 9. Round-2 review regression tests (R2-P2-1, R2-P2-2, R2-P2-3, R2-P3-1)
  {
    // 9a. R2-P2-3: resolvePosixAdapterSerial — duplicate serials, unsafe chars, sole probe without serial
    const dupPair = wlinkDevices.assignDeviceIds([
      { index: 0, serial: 'DUP9999', location: '1-2.1' },
      { index: 1, serial: 'DUP9999', location: '1-2.2' },
    ]);
    check(
      'R2-P2-3: duplicate USB serials demoted to loc: are refused on POSIX when >=2 probes attached',
      dupPair[0].deviceId.startsWith('loc:') &&
        dupPair[0].serial === 'DUP9999' &&
        !wlinkDevices.resolvePosixAdapterSerial(dupPair[0], 2, 'linux').ok &&
        wlinkDevices.resolvePosixAdapterSerial(dupPair[0], 2, 'linux').reason === 'no-unique-serial',
      JSON.stringify(wlinkDevices.resolvePosixAdapterSerial(dupPair[0], 2, 'linux'))
    );
    check(
      'R2-P2-3: duplicate USB serials remain allowed on Windows (routed via index/DLL)',
      wlinkDevices.resolvePosixAdapterSerial(dupPair[0], 2, 'win32').ok &&
        wlinkDevices.resolvePosixAdapterSerial(dupPair[0], 2, 'win32').adapterSerial === undefined
    );
    const badSerialDev = { deviceId: 'sn:BAD;CMD', serial: 'BAD;CMD', label: '#0 WCH-Link [SN:BAD;CMD]' };
    const badRes = wlinkDevices.resolvePosixAdapterSerial(badSerialDev, 2, 'linux');
    check(
      'R2-P2-3: unsafe adapter serial characters are rejected on POSIX with >=2 probes',
      !badRes.ok && badRes.reason === 'invalid-serial',
      JSON.stringify(badRes)
    );
    const uniqueDev = { deviceId: 'sn:188C8F069D76', serial: '188C8F069D76', label: '#0 WCH-Link [SN:188C8F069D76]' };
    const okMultiPosix = wlinkDevices.resolvePosixAdapterSerial(uniqueDev, 2, 'darwin');
    check(
      'R2-P2-3: unique valid serial passes on POSIX with >=2 probes',
      okMultiPosix.ok && okMultiPosix.adapterSerial === '188C8F069D76',
      JSON.stringify(okMultiPosix)
    );
    const soleNoSerial = { deviceId: 'loc:1-2.1', label: '#0 WCH-Link [1-2.1]' };
    const okSolePosix = wlinkDevices.resolvePosixAdapterSerial(soleNoSerial, 1, 'linux');
    check(
      'R2-P2-3: sole POSIX probe without serial is allowed without adapter serial',
      okSolePosix.ok && okSolePosix.adapterSerial === undefined,
      JSON.stringify(okSolePosix)
    );
    const okSoleSerial = wlinkDevices.resolvePosixAdapterSerial(uniqueDev, 1, 'linux');
    check(
      'R2-P2-3: sole POSIX probe with valid unique serial forwards adapter serial',
      okSoleSerial.ok && okSoleSerial.adapterSerial === '188C8F069D76',
      JSON.stringify(okSoleSerial)
    );

    // 9b. R2-P2-2: buildFlashPlan is pure (zero disk write) and matches prepareFlash scriptSha
    const flashMod = require('../out/core/flash.js');
    const pureProj = path.join(SCRATCH, 'proj-pure-plan');
    const pureBuild = path.join(pureProj, 'obj');
    fs.mkdirSync(pureBuild, { recursive: true });
    const pureHex = path.join(pureBuild, 'pure.hex');
    const pureCfg = path.join(SCRATCH, 'pure-board.cfg');
    fs.writeFileSync(pureHex, ':020000000102FB\n:00000001FF\n', 'utf8');
    fs.writeFileSync(pureCfg, 'adapter driver wlinke\n', 'utf8');
    const flashOpts = {
      buildDir: pureBuild,
      address: '0x08000000',
      verify: true,
      reset: true,
      boardCfg: pureCfg,
      firmware: pureHex,
      eraseAll: false,
      banks: 1,
    };
    const built = flashMod.buildFlashPlan(flashOpts);
    check('R2-P2-2: buildFlashPlan does not write mrvc_flash.cfg to disk', !fs.existsSync(built.scriptPath));
    const fpFromMem = flashAck.fingerprintFlashPlan({
      scriptText: built.scriptText,
      firmware: pureHex,
      boardCfg: pureCfg,
      openocdExe: 'C:\\openocd.exe',
      address: '0x08000000',
      verify: true,
      reset: true,
      eraseAll: false,
      banks: 1,
      powerOn: null,
    });
    const writtenPlan = flashMod.prepareFlash(flashOpts);
    const fpFromDisk = flashAck.fingerprintFlashPlan({
      scriptPath: writtenPlan.scriptPath,
      firmware: pureHex,
      boardCfg: pureCfg,
      openocdExe: 'C:\\openocd.exe',
      address: '0x08000000',
      verify: true,
      reset: true,
      eraseAll: false,
      banks: 1,
      powerOn: null,
    });
    check(
      'R2-P2-2: fingerprintFlashPlan(scriptText) matches fingerprintFlashPlan(scriptPath) exactly',
      fpFromMem.scriptSha.length === 64 && fpFromMem.scriptSha === fpFromDisk.scriptSha,
      JSON.stringify({ mem: fpFromMem.scriptSha, disk: fpFromDisk.scriptSha })
    );

    // 9c & 9d. Behavioral tests for R2-P2-1 (unbound receipt + case-insensitive bound receipt)
    // and R2-P3-1 (OpenOCD index-0 chip mismatch guard in mrvc_flash_all_wchlinks)
    const mcpToolsPath = require.resolve('../out/mcp/tools.js');
    const wlinkDevicesPath = require.resolve('../out/core/wlinkDevices.js');
    const wlinkPath = require.resolve('../out/core/wlink.js');
    const origDevicesExport = require(wlinkDevicesPath);
    const origWlinkExport = require(wlinkPath);
    const origEnumFn = origDevicesExport.enumerateWchLinks;
    const origRunOpFn = origWlinkExport.runWlinkOp;
    const origRunFlashFn = origWlinkExport.runWlinkFlash;
    const origRunPowerFn = origWlinkExport.runWlinkPower;
    const origCheckFwFn = origWlinkExport.checkWCHLinkFirmware;

    const fakeIde = path.join(SCRATCH, 'r2-fake-ide');
    const platDir = path.join(fakeIde, 'resources', 'app', 'resources', process.platform);
    const ocdBin = path.join(platDir, 'components', 'WCH', 'OpenOCD', 'OpenOCD', 'bin');
    const sdkDir = path.join(platDir, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH32V307');
    const fwLinkDir = path.join(platDir, 'components', 'WCH', 'Others', 'Firmware_Link', 'default');
    const tcBin = path.join(platDir, 'components', 'WCH', 'Toolchain', 'RISC-V Embedded GCC12', 'bin');
    fs.mkdirSync(ocdBin, { recursive: true });
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.mkdirSync(fwLinkDir, { recursive: true });
    fs.mkdirSync(tcBin, { recursive: true });
    fs.writeFileSync(path.join(fakeIde, 'resources', 'app', 'product.json'), JSON.stringify({ mrsVersion: '2.0.0' }));
    fs.writeFileSync(path.join(platDir, 'components', 'WCH', 'manifest.json'), JSON.stringify({ name: 'WCH' }));
    fs.writeFileSync(
      path.join(platDir, 'components', 'WCH', 'Toolchain', 'sub_manifest.json'),
      JSON.stringify({
        details: [{ name: 'GCC12', type: 'RISC-V', path: './RISC-V Embedded GCC12', compiler_c_executable: { folder: './bin', name: 'riscv-wch-elf-gcc' } }],
      })
    );
    fs.writeFileSync(path.join(tcBin, process.platform === 'win32' ? 'riscv-wch-elf-gcc.exe' : 'riscv-wch-elf-gcc'), '');
    // Create a runnable openocd stub (node-driven .cmd on Windows, sh on POSIX) that always exits 0
    const stubOcd = path.join(ocdBin, process.platform === 'win32' ? 'openocd-ok.cmd' : 'openocd-ok.sh');
    fs.writeFileSync(stubOcd, process.platform === 'win32' ? '@echo off\r\necho ** Verified OK **\r\nexit /b 0\r\n' : '#!/bin/sh\necho "** Verified OK **"\nexit 0\n');
    if (process.platform !== 'win32') fs.chmodSync(stubOcd, 0o755);
    fs.writeFileSync(path.join(ocdBin, process.platform === 'win32' ? 'openocd.exe' : 'openocd'), '');
    fs.writeFileSync(path.join(ocdBin, 'wch-riscv.cfg'), 'adapter driver wlinke\n');
    fs.writeFileSync(path.join(fwLinkDir, 'wchlink.wcfg'), '[Default]\nCH32V307Ver=42\n');
    fs.mkdirSync(path.join(sdkDir, 'NoneOS'), { recursive: true });
    fs.writeFileSync(path.join(sdkDir, 'NoneOS', 'CH32V307VCT6.zip'), '');
    fs.writeFileSync(
      path.join(sdkDir, 'NoneOS', 'CH32V307-flash.json'),
      JSON.stringify({
        id: 6,
        type: 'CH32V30x',
        flash_address: '0x08000000',
      })
    );
    const sdkOther = path.join(platDir, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH32V203');
    fs.mkdirSync(path.join(sdkOther, 'NoneOS'), { recursive: true });
    fs.writeFileSync(path.join(sdkOther, 'NoneOS', 'CH32V203C8T6.zip'), '');
    fs.writeFileSync(
      path.join(sdkOther, 'NoneOS', 'CH32V203-flash.json'),
      JSON.stringify({
        id: 5,
        type: 'CH32V20x',
        flash_address: '0x08000000',
      })
    );
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(fakeIde, 'MounRiver Studio 2.exe'), '');
    } else if (process.platform === 'linux') {
      fs.writeFileSync(path.join(fakeIde, 'mounriver-studio 2'), '');
    } else {
      fs.mkdirSync(path.join(fakeIde, 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(fakeIde, 'Contents', 'MacOS', 'Electron'), '');
    }

    const makeR2Proj = (name) => {
      const dir = path.join(SCRATCH, name);
      const obj = path.join(dir, 'obj');
      fs.mkdirSync(obj, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.wvproj`), '');
      fs.writeFileSync(path.join(dir, '.project'), `<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>${name}</name></projectDescription>`);
      fs.writeFileSync(
        path.join(dir, '.cproject'),
        `<?xml version="1.0" encoding="UTF-8"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration artifactName="${name}" id="c1" name="obj"><folderInfo id="f1"><toolChain id="tc1"><option id="o1" superClass="ilg.gnuarmeclipse.managedbuild.cross.option.riscv.gcc.version" value="GCC12" valueType="string"/></toolChain></folderInfo></configuration></storageModule></cconfiguration></storageModule></cproject>`
      );
      fs.writeFileSync(path.join(dir, '.template'), `Address=0x08000000\nSeries=CH32V307\nMCU=CH32V307VCT6\nTarget Path=obj/${name}.hex\n`);
      fs.writeFileSync(path.join(obj, `${name}.hex`), ':020000000102FB\n:00000001FF\n');
      return dir;
    };

    let mockDevices = [];
    let mockMcuId = 6; // matches CH32V30x (id=6)
    let mockOpenOcdExitCode = 0;
    let mockOpenOcdKills = 0;
    const { EventEmitter } = require('events');
    const cpMod = require('child_process');
    const origSpawn = cpMod.spawn;
    try {
      cpMod.spawn = function mockedSpawn(cmd, args, opts) {
        if (String(cmd) === stubOcd) {
          const proc = new EventEmitter();
          // R11-P3-13: leave `proc.pid` undefined so POSIX `killProcessTree`
          // never sends a real `process.kill(-99999, 'SIGKILL')` on abort.
          proc.pid = undefined;
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.killedCalls = 0;
          proc.kill = () => {
            proc.killedCalls++;
            mockOpenOcdKills++;
            return true;
          };
          const exitCode = mockOpenOcdExitCode;
          process.nextTick(() => {
            if (exitCode === 0) {
              const logIdx = Array.isArray(args) ? args.indexOf('-l') : -1;
              if (logIdx >= 0 && args[logIdx + 1]) {
                const allArgs = args.join(' ');
                const marker = /MRVC_POWER_OFF_OK/.test(allArgs)
                  ? 'MRVC_POWER_OFF_OK\n'
                  : /MRVC_POWER_ON_OK/.test(allArgs)
                    ? 'MRVC_POWER_ON_OK\n'
                    : '';
                if (marker) fs.writeFileSync(args[logIdx + 1], marker, 'utf8');
              }
              proc.stdout.emit('data', Buffer.from('** Verified OK **\n'));
            } else {
              proc.stderr.emit('data', Buffer.from('Error: failed to open WCH-Link\n'));
            }
            proc.emit('close', exitCode);
          });
          return proc;
        }
        return origSpawn.call(this, cmd, args, opts);
      };
      origDevicesExport.enumerateWchLinks = async () => ({ devices: mockDevices });
      origWlinkExport.runWlinkOp = async () => ({ ok: true, result: mockMcuId, initState: 'ok' });
      origWlinkExport.runWlinkFlash = async () => ({ ok: true, code: 0 });
      origWlinkExport.runWlinkPower = async () => ({ ok: true, code: 0 });
      origWlinkExport.checkWCHLinkFirmware = async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' });
      delete require.cache[mcpToolsPath];
      const mcpTools = require(mcpToolsPath);

      // 9c. R2-P2-1: unbound project + 1 probe -> mrvc_flash_all_wchlinks(force:true) writes
      // deviceId-less receipt so subsequent plain mrvc_flash({ root }) succeeds silently!
      const projUnbound = makeR2Proj('r2-unbound');
      mockDevices = [{ index: 0, deviceId: 'sn:SOLO0001', serial: 'SOLO0001', label: '#0 WCH-Link [SN:SOLO0001]' }];
      mockMcuId = 6;
      const batchForceRes = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
        root: projUnbound,
        mrsInstallPath: fakeIde,
        openocdPath: stubOcd,
        force: true,
      });
      const batchForceJson = JSON.parse(batchForceRes.content[0].text);
      const ackAfterUnbound = flashAck.checkFlashAck(projUnbound);
      check(
        'R2-P2-1: unbound 1-probe mrvc_flash_all_wchlinks(force:true) succeeds and omits deviceId from receipt',
        batchForceRes.isError !== true &&
          batchForceJson.ok === true &&
          batchForceJson.receiptWritten === true &&
          ackAfterUnbound.ok &&
          ackAfterUnbound.ack.plan.deviceId === undefined,
        JSON.stringify({ batchForceJson, ackDeviceId: ackAfterUnbound.ok ? ackAfterUnbound.ack.plan.deviceId : null })
      );
      const plainFlashRes = await mcpTools.callTool('mrvc_flash', {
        root: projUnbound,
        mrsInstallPath: fakeIde,
        openocdPath: stubOcd,
      });
      const plainFlashJson = JSON.parse(plainFlashRes.content[0].text);
      check(
        'R2-P2-1: subsequent plain mrvc_flash({ root }) succeeds silently without differing:deviceId',
        plainFlashRes.isError !== true && plainFlashJson.ok === true && plainFlashJson.needsUserConfirmation !== true,
        JSON.stringify(plainFlashJson)
      );

      // 9d. R2-P3-1 + R2-P2-1 (normalized bound match):
      // Bound project (stored as lowercase sn:bound0001) with 2 probes:
      // Probe 0 (OpenOCD index 0) reports chipId=5 (CH32V20x != CH32V30x) -> rejected by guardLinkedChip!
      // Probe 1 (native DLL on Windows, or OpenOCD on POSIX) still runs and succeeds;
      // bound probe on index 1 (sn:BOUND0001) matched case-insensitively writes receipt with deviceId='sn:BOUND0001'.
      const projBound = makeR2Proj('r2-bound-r2p3');
      wlinkDevices.writeWchLinkBinding(projBound, { deviceId: 'sn:bound0001', label: '#1 WCH-Link [SN:BOUND0001]' });
      mockDevices = [
        { index: 0, deviceId: 'sn:WRONGCHIP0', serial: 'WRONGCHIP0', label: '#0 WCH-Link [SN:WRONGCHIP0]' },
        { index: 1, deviceId: 'sn:BOUND0001', serial: 'BOUND0001', label: '#1 WCH-Link [SN:BOUND0001]' },
      ];
      mockMcuId = 5; // CH32V20x (mismatch for CH32V307 project!)
      const batchChipGuard = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
        root: projBound,
        mrsInstallPath: fakeIde,
        openocdPath: stubOcd,
        force: true,
      });
      const batchChipJson = JSON.parse(batchChipGuard.content[0].text);
      const ackAfterBound = flashAck.checkFlashAck(projBound);
      if (process.platform === 'win32') {
        check(
          'R2-P3-1: Windows index-0 OpenOCD probe is refused on chip family mismatch while index-1 continues',
          batchChipJson.total === 2 &&
            batchChipJson.failed === 1 &&
            batchChipJson.succeeded === 1 &&
            batchChipJson.results[0].status === 'failed' &&
            /target chip mismatch/i.test(batchChipJson.results[0].error || '') &&
            batchChipJson.results[1].status === 'ok',
          JSON.stringify(batchChipJson)
        );
        check(
          'R2-P2-1: case-insensitive matchesDeviceId writes receipt for bound probe when it succeeds',
          batchChipJson.receiptWritten === true &&
            ackAfterBound.ok &&
            ackAfterBound.ack.plan.deviceId === 'sn:BOUND0001',
          JSON.stringify({ receiptWritten: batchChipJson.receiptWritten, ack: ackAfterBound })
        );
      } else {
        check(
          'R2-P2-1: POSIX 2-probe batch succeeds and writes normalized bound deviceId receipt',
          batchChipJson.succeeded === 2 &&
            batchChipJson.receiptWritten === true &&
            ackAfterBound.ok &&
            ackAfterBound.ack.plan.deviceId === 'sn:BOUND0001',
          JSON.stringify(batchChipJson)
        );
      }

      // 9e. R2-P2-2: per-project serialization vs cross-project concurrency in MCP
      const projOther = makeR2Proj('r2-other-concurrent');
      const events = [];
      let releaseFlashA;
      const gateFlashA = new Promise((r) => {
        releaseFlashA = r;
      });
      let enumCallCount = 0;
      origDevicesExport.enumerateWchLinks = async () => {
        const idx = ++enumCallCount;
        if (idx === 1) {
          events.push('flashA-start');
          await gateFlashA;
          events.push('flashA-end');
          return { devices: [] };
        }
        events.push('flashB-start');
        return { devices: [] };
      };
      const pFlashA = mcpTools.callTool('mrvc_flash_all_wchlinks', {
        root: projUnbound,
        mrsInstallPath: fakeIde,
        openocdPath: stubOcd,
        force: true,
      });
      // Give flashA a tick to enter enumerateWchLinks
      await new Promise((r) => setTimeout(r, 20));
      const pDelA = mcpTools
        .callTool('mrvc_delete_output', { root: projUnbound, scope: 'active', keepImages: true })
        .then((r) => {
          events.push('delA-done');
          return r;
        });
      const pFlashB = mcpTools
        .callTool('mrvc_flash_all_wchlinks', {
          root: projOther,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        })
        .then((r) => {
          events.push('flashB-done');
          return r;
        });
      await pFlashB;
      // Wait briefly so if delA were NOT serialized it would have finished before flashA-end
      await new Promise((r) => setTimeout(r, 30));
      const delRanEarly = events.includes('delA-done');
      releaseFlashA();
      await Promise.all([pFlashA, pDelA]);
      check(
        'R2-P2-2: different projects run concurrently while same-project delete waits for flash to finish',
        !delRanEarly &&
          events.indexOf('flashB-start') > events.indexOf('flashA-start') &&
          events.indexOf('flashB-done') < events.indexOf('flashA-end') &&
          events.indexOf('delA-done') > events.indexOf('flashA-end'),
        JSON.stringify(events)
      );

      // 10. Round-3 & Round-4 review regression tests (R3-P2-1, R3-P3-1, R4-P2-1, R4-P3-1..5, R4-nit-1..3)
      // 10a. resolveReceiptPolicy unit matrix
      {
        const devA = { deviceId: 'sn:PROBE_A', serial: 'PROBE_A' };
        const devB = { deviceId: 'sn:PROBE_B', serial: 'PROBE_B' };
        const pLegacyUnbound = wlinkDevices.resolveReceiptPolicy({ targetDeviceId: undefined, boundDeviceId: undefined });
        const pLegacyBoundSafe = wlinkDevices.resolveReceiptPolicy({ targetDeviceId: undefined, boundDeviceId: 'sn:PROBE_A' });
        const pLegacyBoundAllowed = wlinkDevices.resolveReceiptPolicy({
          targetDeviceId: undefined,
          boundDeviceId: 'sn:PROBE_A',
          allowLegacyOverwrite: true,
        });
        check(
          'R3-P2-1 / R6-P3-1 policy: legacy target writes on unbound or explicit allowLegacyOverwrite, preserves bound receipt by default',
          pLegacyUnbound.write === true &&
            pLegacyUnbound.deviceId === undefined &&
            pLegacyBoundSafe.write === false &&
            pLegacyBoundAllowed.write === true &&
            pLegacyBoundAllowed.deviceId === undefined
        );
        const pUnbound = wlinkDevices.resolveReceiptPolicy({ targetDevice: devA, boundDeviceId: undefined, multiEnabled: true });
        check('R3-P2-1 policy: unbound project writes deviceId-less receipt even when multiEnabled=true', pUnbound.write === true && pUnbound.deviceId === undefined);
        const pBoundMatch = wlinkDevices.resolveReceiptPolicy({ targetDevice: devA, boundDeviceId: 'sn:probe_a', multiEnabled: true });
        check('R3-P2-1 policy: bound matching probe writes canonical deviceId', pBoundMatch.write === true && pBoundMatch.deviceId === 'sn:PROBE_A');
        const pBoundMatchOff = wlinkDevices.resolveReceiptPolicy({ targetDevice: devA, boundDeviceId: 'sn:probe_a', multiEnabled: false });
        check('R3-P2-1 policy: bound matching probe with multiEnabled=false writes deviceId-less receipt', pBoundMatchOff.write === true && pBoundMatchOff.deviceId === undefined);
        const pBoundMismatchNoFallback = wlinkDevices.resolveReceiptPolicy({ targetDevice: devB, boundDeviceId: 'sn:PROBE_A', multiEnabled: true, allowUnboundFallback: false });
        check('R3-P2-1 policy: bound mismatch with allowUnboundFallback=false does NOT overwrite receipt', pBoundMismatchNoFallback.write === false);
        const pBoundMismatchFallback = wlinkDevices.resolveReceiptPolicy({ targetDevice: devB, boundDeviceId: 'sn:PROBE_A', multiEnabled: true, allowUnboundFallback: true });
        check('R4-P2-1 policy: bound mismatch with allowUnboundFallback=true writes deviceId-less receipt (never bakes B)', pBoundMismatchFallback.write === true && pBoundMismatchFallback.deviceId === undefined);
      }

      // 10b. R4-P2-1 + R4-P3-1: bound project with mismatched sole probe B writes deviceId-less receipt
      // (both MCP batch & MCP forced single flash), while bound project with >=2 non-matching probes writes nothing
      {
        const projBoundSoloMismatch = makeR2Proj('r3-bound-solo-mismatch');
        wlinkDevices.writeWchLinkBinding(projBoundSoloMismatch, { deviceId: 'sn:BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' });
        mockDevices = [{ index: 0, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' }];
        mockMcuId = 6;
        origDevicesExport.enumerateWchLinks = async () => ({ devices: mockDevices });
        const mismatchBatch = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
          root: projBoundSoloMismatch,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const mismatchJson = JSON.parse(mismatchBatch.content[0].text);
        const ackAfterSoleB = flashAck.checkFlashAck(projBoundSoloMismatch);
        check(
          'R4-P2-1: MCP batch on bound project with mismatched sole probe B writes deviceId-less receipt (never bakes B)',
          mismatchJson.ok === true &&
            mismatchJson.receiptWritten === true &&
            ackAfterSoleB.ok &&
            ackAfterSoleB.ack.plan.deviceId === undefined,
          JSON.stringify({ mismatchJson, ackAfterSoleB })
        );
        // Subsequent plain mrvc_flash passes both while sole B is attached AND after bound A reconnects
        // at index >= 1 (R5-P2-1: must NOT short-circuit to legacy index 0)!
        const plainOnB = await mcpTools.callTool('mrvc_flash', { root: projBoundSoloMismatch, mrsInstallPath: fakeIde, openocdPath: stubOcd });
        const plainOnBJson = JSON.parse(plainOnB.content[0].text);
        mockDevices = [
          { index: 0, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
          { index: 1, deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#1 WCH-Link [SN:BOUND_A]' },
        ];
        const plainAfterAReconnect = await mcpTools.callTool('mrvc_flash', { root: projBoundSoloMismatch, mrsInstallPath: fakeIde, openocdPath: stubOcd });
        const plainAfterAReconnectJson = JSON.parse(plainAfterAReconnect.content[0].text);
        check(
          'R5-P2-1: plain mrvc_flash routes to reconnected bound probe A at index 1 (not legacy index 0)',
          plainOnB.isError !== true &&
            plainOnBJson.deviceId === 'sn:OTHER_B' &&
            plainAfterAReconnect.isError !== true &&
            plainAfterAReconnectJson.ok === true &&
            plainAfterAReconnectJson.deviceId === 'sn:BOUND_A' &&
            plainAfterAReconnectJson.linkIndex === 1 &&
            (process.platform !== 'win32' || plainAfterAReconnectJson.transport === 'native-dll'),
          JSON.stringify({ plainOnBJson, plainAfterAReconnectJson })
        );
        // R5-P2-1 A2: bound probe A offline while >=2 OTHER probes are attached -> must refuse with not-found
        mockDevices = [
          { index: 0, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
          { index: 1, deviceId: 'sn:OTHER_C', serial: 'OTHER_C', label: '#1 WCH-Link [SN:OTHER_C]' },
        ];
        const plainAOfflineTwoOthers = await mcpTools.callTool('mrvc_flash', { root: projBoundSoloMismatch, mrsInstallPath: fakeIde, openocdPath: stubOcd });
        const plainAOfflineJson = JSON.parse(plainAOfflineTwoOthers.content[0].text);
        check(
          'R5-P2-1: bound probe offline with >=2 other probes refuses with not-found instead of legacy index 0',
          plainAOfflineTwoOthers.isError === true && plainAOfflineJson.reason === 'not-found',
          JSON.stringify(plainAOfflineJson)
        );
        // R5-P3-1: bound project with existing sn:BOUND_A receipt + >=2 probes -> forcing OTHER_B must NOT downgrade receipt
        mockDevices = [
          { index: 0, deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' },
          { index: 1, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#1 WCH-Link [SN:OTHER_B]' },
        ];
        fs.rmSync(flashAck.flashAckPath(projBoundSoloMismatch), { force: true });
        await mcpTools.callTool('mrvc_flash', { root: projBoundSoloMismatch, mrsInstallPath: fakeIde, openocdPath: stubOcd, force: true });
        const ackBoundBeforeForceB = flashAck.checkFlashAck(projBoundSoloMismatch);
        const forceOtherB = await mcpTools.callTool('mrvc_flash', {
          root: projBoundSoloMismatch,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:OTHER_B',
          force: true,
        });
        const forceOtherBJson = JSON.parse(forceOtherB.content[0].text);
        const ackBoundAfterForceB = flashAck.checkFlashAck(projBoundSoloMismatch);
        mockDevices = [
          { index: 0, deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' },
          { index: 1, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#1 WCH-Link [SN:OTHER_B]' },
          { index: 2, deviceId: 'sn:OTHER_C', serial: 'OTHER_C', label: '#2 WCH-Link [SN:OTHER_C]' },
        ];
        const unforcedOtherC = await mcpTools.callTool('mrvc_flash', {
          root: projBoundSoloMismatch,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:OTHER_C',
        });
        const unforcedOtherCJson = JSON.parse(unforcedOtherC.content[0].text);
        check(
          'R5-P3-1: forced flash on non-bound probe with >=2 probes does NOT downgrade bound receipt; unforced 3rd probe stays refused',
          ackBoundBeforeForceB.ok &&
            ackBoundBeforeForceB.ack.plan.deviceId === 'sn:BOUND_A' &&
            forceOtherBJson.ok === true &&
            forceOtherBJson.receiptWritten === false &&
            ackBoundAfterForceB.ok &&
            ackBoundAfterForceB.ack.plan.deviceId === 'sn:BOUND_A' &&
            unforcedOtherC.isError === true &&
            unforcedOtherCJson.unverified === 'mismatch' &&
            /deviceId/.test(unforcedOtherCJson.error || ''),
          JSON.stringify({ forceOtherBJson, ackAfter: ackBoundAfterForceB, unforcedOtherCJson })
        );
        // R4-P3-1: MCP single mrvc_flash(force:true) on bound-A + sole-B writes deviceId-less receipt (not sn:OTHER_B)
        fs.rmSync(flashAck.flashAckPath(projBoundSoloMismatch), { force: true });
        mockDevices = [{ index: 0, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' }];
        const forcedSingleB = await mcpTools.callTool('mrvc_flash', {
          root: projBoundSoloMismatch,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const forcedSingleBJson = JSON.parse(forcedSingleB.content[0].text);
        const ackAfterForcedSingleB = flashAck.checkFlashAck(projBoundSoloMismatch);
        check(
          'R4-P3-1: MCP mrvc_flash(force:true) on bound-A + sole-B writes deviceId-less receipt via resolveReceiptPolicy',
          forcedSingleBJson.ok === true &&
            forcedSingleBJson.receiptWritten === true &&
            ackAfterForcedSingleB.ok &&
            ackAfterForcedSingleB.ack.plan.deviceId === undefined,
          JSON.stringify({ forcedSingleBJson, ackAfterForcedSingleB })
        );
        // Multi-probe (>=2) batch where bound probe A is NOT among connected probes does NOT overwrite receipt
        fs.rmSync(flashAck.flashAckPath(projBoundSoloMismatch), { force: true });
        mockDevices = [
          { index: 0, deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
          { index: 1, deviceId: 'sn:OTHER_C', serial: 'OTHER_C', label: '#1 WCH-Link [SN:OTHER_C]' },
        ];
        const multiBatchNoBound = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
          root: projBoundSoloMismatch,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const multiBatchNoBoundJson = JSON.parse(multiBatchNoBound.content[0].text);
        check(
          'R4-P2-1: MCP >=2-probe batch with bound probe absent does NOT write a receipt',
          multiBatchNoBoundJson.ok === true &&
            multiBatchNoBoundJson.receiptWritten === false &&
            !fs.existsSync(flashAck.flashAckPath(projBoundSoloMismatch)),
          JSON.stringify(multiBatchNoBoundJson)
        );
      }

      // 10c. R3-P2-1 defense-in-depth: pre-existing receipt with deviceId on unbound project
      // still succeeds on plain mrvc_flash({ root }) without self-locking against the global lock
      {
        const projHist = makeR2Proj('r3-historical-receipt');
        const histObj = path.join(projHist, 'obj');
        const histHex = path.join(histObj, 'r3-historical-receipt.hex');
        const histCfg = path.join(ocdBin, 'wch-riscv.cfg');
        const histBuilt = flashMod.buildFlashPlan({
          buildDir: histObj,
          address: '0x08000000',
          verify: true,
          reset: true,
          boardCfg: histCfg,
          firmware: histHex,
          eraseAll: false,
          banks: 1,
        });
        flashAck.writeFlashAck(
          projHist,
          flashAck.fingerprintFlashPlan({
            scriptText: histBuilt.scriptText,
            firmware: histHex,
            boardCfg: histCfg,
            openocdExe: stubOcd,
            address: '0x08000000',
            verify: true,
            reset: true,
            eraseAll: false,
            banks: 1,
            powerOn: null,
            deviceId: 'sn:HIST0001',
          })
        );
        mockDevices = [{ index: 0, deviceId: 'sn:HIST0001', serial: 'HIST0001', label: '#0 WCH-Link [SN:HIST0001]' }];
        origDevicesExport.enumerateWchLinks = async () => ({ devices: mockDevices });
        const histRes = await mcpTools.callTool('mrvc_flash', {
          root: projHist,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const histJson = JSON.parse(histRes.content[0].text);
        check(
          'R3-P2-1 defense-in-depth: historical deviceId receipt on unbound project succeeds on plain mrvc_flash without self-lock',
          histRes.isError !== true && histJson.ok === true,
          JSON.stringify(histJson)
        );
      }

      // 10d. R3-P3-1 + R4-P3-4 + R4-P3-5 + R4-nit-1: scriptTag isolation, orphan delete, mrs2 cleanup, power logTag
      {
        const tagProj = path.join(SCRATCH, 'r3-script-tag-proj');
        const tagBuild = path.join(tagProj, 'obj');
        fs.mkdirSync(tagBuild, { recursive: true });
        const tagHex = path.join(tagBuild, 'app.hex');
        fs.writeFileSync(tagHex, ':020000000102FB\n:00000001FF\n');
        const tagCfg = path.join(ocdBin, 'wch-riscv.cfg');
        const defaultPath = path.join(tagBuild, 'mrvc_flash.cfg');
        const legacyMrs2Path = path.join(tagBuild, 'mrs2_flash.cfg');
        fs.writeFileSync(defaultPath, '# KEEP DEFAULT SCRIPT\n');
        fs.writeFileSync(legacyMrs2Path, '# LEGACY 0.1.6\n');
        const tag = flashMod.freshFlashScriptTag();
        const taggedPlan = flashMod.prepareFlash({
          buildDir: tagBuild,
          address: '0x08000000',
          verify: true,
          reset: true,
          boardCfg: tagCfg,
          firmware: tagHex,
          eraseAll: false,
          banks: 1,
          scriptTag: tag,
        });
        check(
          'R3-P3-1 + R4-nit-1: prepareFlash(scriptTag) writes mrvc_flash.<tag>.cfg, cleans legacy mrs2_flash.cfg, and leaves mrvc_flash.cfg untouched',
          taggedPlan.scriptPath.endsWith(`mrvc_flash.${tag}.cfg`) &&
            fs.existsSync(taggedPlan.scriptPath) &&
            !fs.existsSync(legacyMrs2Path) &&
            fs.readFileSync(defaultPath, 'utf8') === '# KEEP DEFAULT SCRIPT\n'
        );
        // R4-P3-4: orphan mrvc_flash.<tag>.cfg must NOT block removeOutputDir
        const outputMod = require('../out/core/output.js');
        const historyMod = require('../out/core/outputHistory.js');
        fs.writeFileSync(path.join(tagBuild, 'makefile'), '# Automatically-generated file. Do not edit!\nall: app.elf\napp.elf: main.o\n');
        historyMod.recordWrittenFiles(tagProj, tagBuild, ['makefile', 'app.hex']);
        const delOrphanRes = outputMod.removeOutputDir(tagProj, tagBuild, 'app', ['makefile', 'app.hex', 'mrvc_flash.cfg']);
        check(
          'R4-P3-4: orphan mrvc_flash.<tag>.cfg is recognized as MRVC auxiliary output and deleted by removeOutputDir',
          delOrphanRes.removed === true && !fs.existsSync(tagBuild),
          JSON.stringify(delOrphanRes)
        );
        fs.mkdirSync(tagBuild, { recursive: true });
        fs.writeFileSync(tagHex, ':020000000102FB\n:00000001FF\n');
        const taggedPlan2 = flashMod.prepareFlash({
          buildDir: tagBuild,
          address: '0x08000000',
          verify: true,
          reset: true,
          boardCfg: tagCfg,
          firmware: tagHex,
          scriptTag: tag,
        });
        flashMod.cleanupFlashScript(taggedPlan2.scriptPath);
        check('R3-P3-1: cleanupFlashScript removes tagged script file', !fs.existsSync(taggedPlan2.scriptPath));
        let badTagThrew = false;
        try {
          flashMod.buildFlashPlan({
            buildDir: tagBuild,
            address: '0x08000000',
            verify: true,
            reset: true,
            boardCfg: tagCfg,
            firmware: tagHex,
            scriptTag: '../escape',
          });
        } catch {
          badTagThrew = true;
        }
        check('R3-P3-1: buildFlashPlan rejects unsafe scriptTag', badTagThrew);
        // R4-P3-5: freshLogPath with logTag creates an isolated path without deleting the primary log
        const powerCycleCore = require('../out/core/powerCycle.js');
        const primaryLog = powerCycleCore.freshLogPath(tagProj, tagBuild, 'mrvc_power_off', 0);
        fs.writeFileSync(primaryLog, 'PRIMARY_RUNNING\n');
        const taggedLogA = powerCycleCore.freshLogPath(tagProj, tagBuild, 'mrvc_power_off', 0, 'tagA');
        const taggedLogB = powerCycleCore.freshLogPath(tagProj, tagBuild, 'mrvc_power_off', 0, 'tagB');
        check(
          'R4-P3-5: freshLogPath(logTag) isolates per-invocation logs without deleting shared primary log',
          taggedLogA !== taggedLogB &&
            taggedLogA.endsWith('mrvc_power_off.tagA-0.log') &&
            taggedLogB.endsWith('mrvc_power_off.tagB-0.log') &&
            fs.existsSync(primaryLog) &&
            fs.readFileSync(primaryLog, 'utf8') === 'PRIMARY_RUNNING\n',
          JSON.stringify({ primaryLog, taggedLogA, taggedLogB })
        );
        // Verify MCP batch flash cleans up its tagged script in obj/ after finishing
        const leftoverTagged = fs
          .readdirSync(path.join(projUnbound, 'obj'))
          .filter((f) => /^mrvc_flash\..+\.cfg$/i.test(f));
        check('R3-P3-1: MCP multi-device flash leaves zero orphan mrvc_flash.<tag>.cfg files', leftoverTagged.length === 0, JSON.stringify(leftoverTagged));
      }

      // 10e. R3-P2-1 extension paths: unbound 1-probe + multiDevice=true ->
      // downloadProject, flashAllWchLinksCmd (both switch ON & OFF), and powerOffReset
      // all write deviceId-less receipts; bound project + mismatched sole probe writes NO receipt.
      {
        const Module = require('module');
        const origLoadExt = Module._load;
        const projExtR3 = makeR2Proj('r3-ext-unbound');
        const extHex = path.join(projExtR3, 'obj', 'r3-ext-unbound.hex');
        const extCfg = path.join(ocdBin, 'wch-riscv.cfg');
        let extMulti = true;
        let extDevices = [{ index: 1, deviceId: 'sn:EXTSOLO1', serial: 'EXTSOLO1', label: '#1 WCH-Link [SN:EXTSOLO1]' }];
        const extInstall = {
          kind: 'ide',
          root: fakeIde,
          resourcesDir: platDir,
          openocdExe: stubOcd,
          openocdCfg: extCfg,
        };
        const extVscode = {
          ConfigurationTarget: { Global: 1 },
          ProgressLocation: { Notification: 15 },
          TaskRevealKind: { Always: 1, Never: 3 },
          TaskPanelKind: { Dedicated: 2 },
          Task: class Task {
            constructor(def, name, src, exec) {
              this.definition = def;
              this.name = name;
              this.source = src;
              this.execution = exec;
            }
          },
          ProcessExecution: class ProcessExecution {
            constructor(exe, args, opts) {
              this.exe = exe;
              this.args = args;
              this.options = opts;
            }
          },
          workspace: {
            getConfiguration: () => ({
              get: (k, d) => {
                if (k === 'wchlink.multiDevice') return extMulti;
                if (k === 'flash.resetMode') return 'nrst';
                if (k === 'flash.verify' || k === 'flash.reset') return true;
                if (k === 'openocd.path') return stubOcd;
                if (k === 'flash.powerOffDelayMs') return 0;
                return d;
              },
              update: async () => undefined,
            }),
          },
          window: {
            createOutputChannel: () => ({ clear: () => undefined, appendLine: () => undefined, show: () => undefined }),
            withProgress: async (_opts, fn) => fn({ report: () => undefined }, { isCancellationRequested: false }),
            showErrorMessage: () => Promise.resolve(undefined),
            showWarningMessage: () => Promise.resolve(undefined),
            showInformationMessage: () => Promise.resolve(undefined),
          },
        };
        const flashModPath3 = require.resolve('../out/vscode/flash.js');
        const pickerModPath3 = require.resolve('../out/vscode/wlinkPicker.js');
        const powerModPath3 = require.resolve('../out/vscode/powerCycle.js');
        for (const p of [flashModPath3, pickerModPath3, powerModPath3]) delete require.cache[p];
        Module._load = function (request, parent, isMain) {
          if (request === 'vscode') return extVscode;
          if (request === '../core/wlinkDevices') {
            return { ...wlinkDevices, enumerateWchLinks: async () => ({ devices: extDevices }) };
          }
          if (request === '../core/wlink') {
            return {
              ...wlink,
              checkWCHLinkFirmware: async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' }),
              runWlinkFlash: async () => ({ ok: true, code: 0 }),
              runWlinkPower: async () => ({ ok: true, code: 0 }),
              runWlinkOp: async () => ({ ok: true, result: 6, initState: 'ok' }),
            };
          }
          if (request === '../core/chipdb') {
            return {
              chipDbRoot: () => path.join(platDir, 'components', 'WCH', 'SDK', 'default'),
              scanChipDb: () => ({ available: true }),
              chipForTemplate: () => ({ id: 6, name: 'CH32V307' }),
              guardLinkedChip: async () => undefined,
            };
          }
          if (request === './projects') return { getInstall: () => extInstall, ProjectStore: class {} };
          if (request === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
          if (request === './taskRunner') {
            return {
              waitTaskProcess: async (task) => {
                const args = task && task.execution && Array.isArray(task.execution.args) ? task.execution.args : [];
                const logIdx = args.indexOf('-l');
                if (logIdx >= 0 && args[logIdx + 1]) {
                  const joined = args.join(' ');
                  const marker = /MRVC_POWER_OFF_OK/.test(joined)
                    ? 'MRVC_POWER_OFF_OK\n'
                    : /MRVC_POWER_ON_OK/.test(joined)
                      ? 'MRVC_POWER_ON_OK\n'
                      : '';
                  if (marker) fs.writeFileSync(args[logIdx + 1], marker, 'utf8');
                }
                return 0;
              },
            };
          }
          return origLoadExt.apply(this, arguments);
        };
        try {
          const { downloadProject, flashAllWchLinksCmd } = require(flashModPath3);
          const { powerOffResetCmd } = require(powerModPath3);
          const extProj = {
            projectName: 'r3-ext-unbound',
            root: projExtR3,
            buildDir: path.join(projExtR3, 'obj'),
            hexPath: extHex,
            kernel: undefined,
            cproject: { configName: 'obj', targetName: 'r3-ext-unbound', outputPrefix: '' },
            template: { values: { Address: '0x08000000', Series: 'CH32V307', MCU: 'CH32V307VCT6', 'Target Path': 'obj/r3-ext-unbound.hex' } },
            toolchain: () => null,
            reload: () => undefined,
          };
          const extStore = { active: extProj, setActive: () => undefined };

          // 1) Extension manual Download (unbound + 1 probe + multiDevice=true) -> deviceId-less receipt ->
          // BOTH plain AND explicit/multiDevice MCP mrvc_flash pass (R3-P2-1 + R4-P3-2)!
          const dlOk = await downloadProject(extStore, extProj);
          const dlAck = flashAck.checkFlashAck(projExtR3);
          check(
            'R3-P2-1 ext: manual Download on unbound 1-probe (multiDevice=true) writes deviceId-less receipt',
            dlOk === true && dlAck.ok && dlAck.ack.plan.deviceId === undefined,
            JSON.stringify({ dlOk, ack: dlAck })
          );
          mockDevices = extDevices;
          origDevicesExport.enumerateWchLinks = async () => ({ devices: mockDevices });
          const mcpAfterExtDl = await mcpTools.callTool('mrvc_flash', {
            root: projExtR3,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
          });
          const mcpAfterExtDlJson = JSON.parse(mcpAfterExtDl.content[0].text);
          check(
            'R3-P2-1 ext: plain mrvc_flash succeeds silently after extension manual Download',
            mcpAfterExtDl.isError !== true && mcpAfterExtDlJson.ok === true,
            JSON.stringify(mcpAfterExtDlJson)
          );
          const mcpExplicitAfterUnbound = await mcpTools.callTool('mrvc_flash', {
            root: projExtR3,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
            multiDevice: true,
            deviceId: 'sn:EXTSOLO1',
          });
          const mcpExplicitJson = JSON.parse(mcpExplicitAfterUnbound.content[0].text);
          check(
            'R4-P3-2: explicit deviceId / multiDevice:true mrvc_flash passes against deviceId-less receipt',
            mcpExplicitAfterUnbound.isError !== true && mcpExplicitJson.ok === true,
            JSON.stringify(mcpExplicitJson)
          );

          // 2) Extension batch Download (unbound + 1 probe ON/OFF, AND unbound >=2 probes all succeed -> R4-P3-3)
          fs.rmSync(flashAck.flashAckPath(projExtR3), { force: true });
          await flashAllWchLinksCmd(extStore, extProj);
          const batchAckOn = flashAck.checkFlashAck(projExtR3);
          check(
            'R3-P2-1 ext: batch Download on unbound 1-probe (multiDevice=true) writes deviceId-less receipt',
            batchAckOn.ok && batchAckOn.ack.plan.deviceId === undefined,
            JSON.stringify(batchAckOn)
          );
          extMulti = false;
          fs.rmSync(flashAck.flashAckPath(projExtR3), { force: true });
          await flashAllWchLinksCmd(extStore, extProj);
          const batchAckOff = flashAck.checkFlashAck(projExtR3);
          check(
            'R3-P2-1 ext: batch Download on unbound 1-probe (multiDevice=false) also writes deviceId-less receipt',
            batchAckOff.ok && batchAckOff.ack.plan.deviceId === undefined,
            JSON.stringify(batchAckOff)
          );
          // R4-P3-3: unbound >=2 probes ALL succeeding writes deviceId-less receipt
          extMulti = true;
          extDevices = [
            { index: 0, deviceId: 'sn:EXTALL01', serial: 'EXTALL01', label: '#0 WCH-Link [SN:EXTALL01]' },
            { index: 1, deviceId: 'sn:EXTALL02', serial: 'EXTALL02', label: '#1 WCH-Link [SN:EXTALL02]' },
          ];
          fs.rmSync(flashAck.flashAckPath(projExtR3), { force: true });
          const allOkSummary = await flashAllWchLinksCmd(extStore, extProj);
          const batchAckAll2 = flashAck.checkFlashAck(projExtR3);
          check(
            'R4-P3-3: extension Download-All on unbound >=2 probes writes deviceId-less receipt when all succeed',
            Boolean(allOkSummary && allOkSummary.succeeded === 2 && batchAckAll2.ok && batchAckAll2.ack.plan.deviceId === undefined),
            JSON.stringify({ allOkSummary, batchAckAll2 })
          );

          // 3) Extension Power-Off Reset (unbound + 1 probe + multiDevice=true) -> deviceId-less power receipt ->
          // BOTH plain AND explicit/multiDevice MCP power tools pass (R4-P3-2 + R5-nit-1 cross-platform)
          extDevices = [{ index: 1, deviceId: 'sn:EXTSOLO1', serial: 'EXTSOLO1', label: '#1 WCH-Link [SN:EXTSOLO1]' }];
          mockDevices = extDevices;
          await powerOffResetCmd(extStore, { project: extProj });
          const pAckExt = flashAck.checkPowerAck(projExtR3);
          check(
            'R3-P2-1 ext: Power-Off Reset on unbound 1-probe (multiDevice=true) writes deviceId-less power receipt',
            pAckExt.ok && pAckExt.ack.plan.deviceId === undefined,
            JSON.stringify(pAckExt)
          );
          const mcpPowPlain = await mcpTools.callTool('mrvc_power_off_reset', {
            root: projExtR3,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
            delayMs: 0,
          });
          const mcpPowMulti = await mcpTools.callTool('mrvc_power_off_reset', {
            root: projExtR3,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
            delayMs: 0,
            multiDevice: true,
            deviceId: 'sn:EXTSOLO1',
          });
          const mcpRailMulti = await mcpTools.callTool('mrvc_set_power_output', {
            root: projExtR3,
            rail: '3v3',
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
            delayMs: 0,
            deviceId: 'sn:EXTSOLO1',
          });
          check(
            'R4-P3-2: both plain and explicit/multiDevice MCP power tools pass against deviceId-less power receipt',
            mcpPowPlain.isError !== true && mcpPowMulti.isError !== true && mcpRailMulti.isError !== true,
            JSON.stringify({ plain: mcpPowPlain.content[0].text, multi: mcpPowMulti.content[0].text, rail: mcpRailMulti.content[0].text })
          );

          // 4) Bound matching probe (R4-nit-3 positive integration): writes bound deviceId ->
          // matching probe passes MCP gate, OTHER probe is strictly refused!
          fs.rmSync(flashAck.flashAckPath(projExtR3), { force: true });
          wlinkDevices.writeWchLinkBinding(projExtR3, { deviceId: 'sn:EXTSOLO1', label: '#1 WCH-Link [SN:EXTSOLO1]' });
          await downloadProject(extStore, extProj);
          const boundAck = flashAck.checkFlashAck(projExtR3);
          check(
            'R4-nit-3: bound matching probe Download writes canonical deviceId receipt',
            boundAck.ok && boundAck.ack.plan.deviceId === 'sn:EXTSOLO1',
            JSON.stringify(boundAck)
          );
          mockDevices = [
            { index: 0, deviceId: 'sn:OTHER_X', serial: 'OTHER_X', label: '#0 WCH-Link [SN:OTHER_X]' },
            { index: 1, deviceId: 'sn:EXTSOLO1', serial: 'EXTSOLO1', label: '#1 WCH-Link [SN:EXTSOLO1]' },
          ];
          const mcpBoundMatch = await mcpTools.callTool('mrvc_flash', { root: projExtR3, mrsInstallPath: fakeIde, openocdPath: stubOcd });
          const mcpBoundWrong = await mcpTools.callTool('mrvc_flash', {
            root: projExtR3,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
            deviceId: 'sn:OTHER_X',
          });
          const mcpBoundWrongJson = JSON.parse(mcpBoundWrong.content[0].text);
          check(
            'R4-nit-3: bound deviceId receipt accepts matching probe and strictly refuses another probe',
            mcpBoundMatch.isError !== true &&
              mcpBoundWrong.isError === true &&
              mcpBoundWrongJson.unverified === 'mismatch' &&
              /deviceId/.test(mcpBoundWrongJson.error || ''),
            JSON.stringify({ matchOk: !mcpBoundMatch.isError, wrong: mcpBoundWrongJson })
          );

          // 5) R4-P2-1: Bound project (sn:BOUND_A) + sole online probe (sn:EXTSOLO1) ->
          // extension manual Download, batch Download, and Power-Off Reset write deviceId-less receipts
          // (never baking sn:EXTSOLO1, and breaking the retry loop so plain MCP flash & power pass!)
          extDevices = [{ index: 1, deviceId: 'sn:EXTSOLO1', serial: 'EXTSOLO1', label: '#1 WCH-Link [SN:EXTSOLO1]' }];
          mockDevices = extDevices;
          fs.rmSync(flashAck.flashAckPath(projExtR3), { force: true });
          fs.rmSync(flashAck.powerAckPath(projExtR3), { force: true });
          wlinkDevices.writeWchLinkBinding(projExtR3, { deviceId: 'sn:BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' });
          await downloadProject(extStore, extProj);
          const fbDlAck = flashAck.checkFlashAck(projExtR3);
          const mcpFbFlash = await mcpTools.callTool('mrvc_flash', { root: projExtR3, mrsInstallPath: fakeIde, openocdPath: stubOcd });
          check(
            'R4-P2-1 ext: bound-A + sole-B Download writes deviceId-less receipt and plain mrvc_flash succeeds (no loop)',
            fbDlAck.ok && fbDlAck.ack.plan.deviceId === undefined && mcpFbFlash.isError !== true,
            JSON.stringify({ fbDlAck, mcpFbFlash: mcpFbFlash.content[0].text })
          );
          fs.rmSync(flashAck.flashAckPath(projExtR3), { force: true });
          await flashAllWchLinksCmd(extStore, extProj);
          const fbBatchAck = flashAck.checkFlashAck(projExtR3);
          check(
            'R4-P2-1 ext: bound-A + sole-B batch Download writes deviceId-less receipt',
            fbBatchAck.ok && fbBatchAck.ack.plan.deviceId === undefined,
            JSON.stringify(fbBatchAck)
          );
          await powerOffResetCmd(extStore, { project: extProj });
          const fbPowAck = flashAck.checkPowerAck(projExtR3);
          const mcpFbPow = await mcpTools.callTool('mrvc_power_off_reset', {
            root: projExtR3,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
            delayMs: 0,
          });
          check(
            'R4-P2-1 ext: bound-A + sole-B Power-Off Reset writes deviceId-less receipt and plain mrvc_power_off_reset succeeds (no loop)',
            fbPowAck.ok && fbPowAck.ack.plan.deviceId === undefined && mcpFbPow.isError !== true,
            JSON.stringify({ fbPowAck, mcpFbPow: mcpFbPow.content[0].text })
          );
        } finally {
          Module._load = origLoadExt;
          for (const p of [flashModPath3, pickerModPath3, powerModPath3]) delete require.cache[p];
        }
      }

      // 11. wlink-inspired enhancements: strict VID/PID filter, DAP mode (1a86:8012) detection & VID:PID:SERIAL selector
      {
        // 11a. VID:PID:SERIAL normalization & matching (wlink / probe-rs interop)
        check(
          'wlink-interop: normalizeDeviceId maps 1a86:8010:<SERIAL> to sn:<SERIAL>',
          wlinkDevices.normalizeDeviceId('1a86:8010:d7708f065c7f') === 'sn:D7708F065C7F' &&
            wlinkDevices.normalizeDeviceId('1A86:8012:D7708F065C7F') === 'sn:D7708F065C7F'
        );
        const interopDevs = wlinkDevices.assignDeviceIds([
          { index: 0, mode: 'rv', serial: 'D7708F065C7F', location: '1-1' },
          { index: 1, mode: 'rv', serial: '8D248F061256', location: '1-2' },
        ]);
        check(
          'wlink-interop: matchesDeviceId & resolveTargetWchLink accept VID:PID:SERIAL',
          wlinkDevices.matchesDeviceId(interopDevs[0], '1a86:8010:d7708f065c7f') &&
            wlinkDevices.resolveTargetWchLink(interopDevs, { explicitDeviceId: '1a86:8010:d7708f065c7f' }).ok &&
            wlinkDevices.resolveTargetWchLink(interopDevs, { explicitDeviceId: '1a86:8010:d7708f065c7f' }).device.deviceId === 'sn:D7708F065C7F'
        );

        // 11b. Windows strict VID/PID filter + DAP mode separation (preserving real CH375 slot index)
        const winMixed = JSON.stringify({
          devices: [
            {
              index: 0,
              deviceName: '\\\\?\\usb#vid_4348&pid_5537#7&0&0&0000#{guid}',
              parentId: 'USB\\VID_4348&PID_5537\\CH375BOARD',
            },
            {
              index: 1,
              deviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&1&0&0000#{guid}',
              parentId: 'USB\\VID_1A86&PID_8010\\RV000001',
              comPort: 'COM7',
            },
            {
              index: 2,
              deviceName: '\\\\?\\usb#vid_1a86&pid_8012&mi_00#7&2&0&0000#{guid}',
              parentId: 'USB\\VID_1A86&PID_8012\\DAP00001',
            },
          ],
          dapDevices: [
            { index: 0, parentId: 'USB\\VID_1A86&PID_8012\\DAP00001', locPath: 'PCIROOT(0)#USB(2)' },
            { index: 1, parentId: 'USB\\VID_1A86&PID_8012\\DAP00002', locPath: 'PCIROOT(0)#USB(3)' },
          ],
        });
        const winParsed = wlinkDevices.parseWindowsEnumWithDap(winMixed);
        check(
          'wlink-interop win: filters out non-WCH-Link CH375 device, preserves RV slot index=1, deduplicates DAP probes',
          winParsed.devices.length === 1 &&
            winParsed.devices[0].index === 1 &&
            winParsed.devices[0].deviceId === 'sn:RV000001' &&
            winParsed.devices[0].mode === 'rv' &&
            winParsed.dapDevices.length === 2 &&
            winParsed.dapDevices[0].deviceId === 'sn:DAP00001' &&
            winParsed.dapDevices[0].mode === 'dap' &&
            winParsed.dapDevices[0].label.includes('(DAP mode)') &&
            winParsed.dapDevices[1].deviceId === 'sn:DAP00002',
          JSON.stringify(winParsed)
        );
        const psScript = wlinkDevices.buildPsEnumWchLinksScript('C:\\MRS\\CommLib', 'WCHLinkDll.dll');
        check(
          'wlink-interop win: PowerShell enum script includes ListUsbDapParents and dapDevices',
          psScript.includes('ListUsbDapParents') && psScript.includes('dapDevices = $dapOut')
        );

        // 11c. Linux sysfs & macOS ioreg DAP mode detection
        const linuxParsed = wlinkDevices.parseLinuxSysfsWithDap([
          { dirName: '1-1', idVendor: '1a86', idProduct: '8010', serial: 'LINRV01', ttyName: 'ttyACM0' },
          { dirName: '1-2', idVendor: '1a86', idProduct: '8012', serial: 'LINDAP01' },
          { dirName: '1-3', idVendor: '4348', idProduct: '5537', serial: 'OTHER' },
        ]);
        check(
          'wlink-interop linux: splits RV (8010) and DAP (8012) and ignores unrelated VID/PID',
          linuxParsed.devices.length === 1 &&
            linuxParsed.devices[0].deviceId === 'sn:LINRV01' &&
            linuxParsed.dapDevices.length === 1 &&
            linuxParsed.dapDevices[0].deviceId === 'sn:LINDAP01' &&
            linuxParsed.dapDevices[0].mode === 'dap',
          JSON.stringify(linuxParsed)
        );
        const macIoregMixed = [
          '+-o Root  <class IORegistryEntry>',
          '  +-o WCH-LinkRV@01100000  <class IOUSBHostDevice>',
          '    {',
          '      "idVendor" = 6790',
          '      "idProduct" = 32784',
          '      "USB Serial Number" = "MACRV01"',
          '      "locationID" = 17825792',
          '    }',
          '  +-o WCH-LinkDAP@01200000  <class IOUSBHostDevice>',
          '    {',
          '      "idVendor" = 6790',
          '      "idProduct" = 32786',
          '      "USB Serial Number" = "MACDAP01"',
          '      "locationID" = 18874368',
          '    }',
        ].join('\n');
        const macParsed = wlinkDevices.parseMacIoregWithDap(macIoregMixed);
        check(
          'wlink-interop mac: splits RV (0x8010) and DAP (0x8012)',
          macParsed.devices.length === 1 &&
            macParsed.devices[0].deviceId === 'sn:MACRV01' &&
            macParsed.dapDevices.length === 1 &&
            macParsed.dapDevices[0].deviceId === 'sn:MACDAP01' &&
            macParsed.dapDevices[0].mode === 'dap',
          JSON.stringify(macParsed)
        );

        // 11d. MCP surfaces DAP-mode probes in mrvc_list_wchlinks & mrvc_flash_all_wchlinks,
        // and accepts VID:PID:SERIAL in mrvc_flash deviceId
        const mockDap = [{ index: 0, mode: 'dap', deviceId: 'sn:DAPONLY1', serial: 'DAPONLY1', label: '#0 WCH-Link (DAP mode) [SN:DAPONLY1]' }];
        origDevicesExport.enumerateWchLinks = async () => ({ devices: [], dapDevices: mockDap });
        const listDapRes = await mcpTools.callTool('mrvc_list_wchlinks', { mrsInstallPath: fakeIde });
        const listDapJson = JSON.parse(listDapRes.content[0].text);
        check(
          'wlink-interop mcp: mrvc_list_wchlinks reports dapCount, dapDevices and DAP hint',
          listDapJson.ok === true &&
            listDapJson.count === 0 &&
            listDapJson.dapCount === 1 &&
            listDapJson.dapDevices[0].deviceId === 'sn:DAPONLY1' &&
            /DAP mode/i.test(listDapJson.hint || ''),
          JSON.stringify(listDapJson)
        );
        const batchDapOnly = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
          root: projUnbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const batchDapJson = JSON.parse(batchDapOnly.content[0].text);
        check(
          'wlink-interop mcp: mrvc_flash_all_wchlinks mentions DAP-mode probes when 0 RV probes attached',
          batchDapOnly.isError === true &&
            batchDapJson.reason === 'no-link' &&
            Array.isArray(batchDapJson.dapDevices) &&
            batchDapJson.dapDevices.length === 1 &&
            /DAP mode/i.test(batchDapJson.error || ''),
          JSON.stringify(batchDapJson)
        );
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:OTHER001', serial: 'OTHER001', label: '#0 WCH-Link [SN:OTHER001]' },
            { index: 1, mode: 'rv', deviceId: 'sn:D7708F065C7F', serial: 'D7708F065C7F', label: '#1 WCH-Link [SN:D7708F065C7F]' },
          ],
        });
        const flashVidPid = await mcpTools.callTool('mrvc_flash', {
          root: projUnbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: '1a86:8010:d7708f065c7f',
        });
        const flashVidPidJson = JSON.parse(flashVidPid.content[0].text);
        check(
          'wlink-interop mcp: mrvc_flash accepts VID:PID:SERIAL deviceId and resolves canonical sn:<SERIAL>',
          flashVidPid.isError !== true &&
            flashVidPidJson.ok === true &&
            flashVidPidJson.deviceId === 'sn:D7708F065C7F' &&
            flashVidPidJson.linkIndex === 1,
          JSON.stringify(flashVidPidJson)
        );
      }

      // 12. Round 6 fixes + user DAP product rules (R6-P2-1, R6-P3-1..R6-P3-9, R6-nit-3, R6-nit-4)
      {
        // 12a. R6-P3-2: VID:PID:SERIAL strictly rejects non-WCH VID/PID
        check(
          'R6-P3-2: normalizeDeviceId & matchesDeviceId reject non-WCH VID:PID:SERIAL selectors',
          wlinkDevices.normalizeDeviceId('ffff:ffff:abc') === 'ffff:ffff:abc' &&
            wlinkDevices.normalizeDeviceId('1a86:9999:abc') === '1a86:9999:abc' &&
            !wlinkDevices.matchesDeviceId({ deviceId: 'sn:ABC', serial: 'ABC' }, 'ffff:ffff:abc') &&
            !wlinkDevices.matchesDeviceId({ deviceId: 'sn:ABC', serial: 'ABC' }, '1a86:9999:abc')
        );

        // 12b. R6-P3-3: Cross-mode duplicate USB serial demotes BOTH RV & DAP to loc:
        const crossWin = wlinkDevices.parseWindowsEnumWithDap(
          JSON.stringify({
            devices: [
              { index: 0, parentId: 'USB\\VID_1A86&PID_8010\\SAME001', locPath: 'PCIROOT(0)#USB(1)' },
            ],
            dapDevices: [
              { index: 0, parentId: 'USB\\VID_1A86&PID_8012\\SAME001', locPath: 'PCIROOT(0)#USB(2)' },
            ],
          })
        );
        const crossLinux = wlinkDevices.parseLinuxSysfsWithDap([
          { dirName: '1-1', idVendor: '1a86', idProduct: '8010', serial: 'SAME001', busnum: '1', devpath: '1.1', ttyName: 'ttyACM0' },
          { dirName: '1-2', idVendor: '1a86', idProduct: '8012', serial: 'SAME001', busnum: '1', devpath: '1.2', ttyName: 'ttyACM1' },
        ]);
        const crossMac = wlinkDevices.parseMacIoregWithDap(
          [
            '+-o Root  <class IORegistryEntry>',
            '  +-o USB3Hub@01000000  <class IOUSBHostDevice>',
            '    {',
            '      "idVendor" = 1111',
            '      "idProduct" = 2222',
            '    }',
            '    +-o WCH-LinkRV@01100000  <class IOUSBHostDevice>',
            '      {',
            '        "idVendor" = 6790',
            '        "idProduct" = 32784',
            '        "USB Serial Number" = "SAME001"',
            '        "locationID" = 17825792',
            '      }',
            '      +-o IOSerialBSDClient  <class IOSerialBSDClient>',
            '        {',
            '          "IOCalloutDevice" = "/dev/cu.usbmodemRV1"',
            '        }',
            '    +-o WCH-LinkDAP@01200000  <class IOUSBHostDevice>',
            '      {',
            '        "idVendor" = 6790',
            '        "idProduct" = 32786',
            '        "USB Serial Number" = "SAME001"',
            '        "locationID" = 18874368',
            '      }',
            '      +-o IOSerialBSDClient  <class IOSerialBSDClient>',
            '        {',
            '          "IOCalloutDevice" = "/dev/cu.usbmodemDAP1"',
            '        }',
          ].join('\n')
        );
        check(
          'R6-P3-3: cross-mode duplicate serial demotes BOTH RV & DAP to loc: on Win/Linux/macOS',
          crossWin.devices[0].deviceId === 'loc:pciroot(0)#usb(1)' &&
            crossWin.dapDevices[0].deviceId === 'loc:pciroot(0)#usb(2)' &&
            crossLinux.devices[0].deviceId === 'loc:1-1.1' &&
            crossLinux.devices[0].location === '1-1.1' &&
            crossLinux.devices[0].serialPort === '/dev/ttyACM0' &&
            crossLinux.dapDevices[0].deviceId === 'loc:1-1.2' &&
            crossLinux.dapDevices[0].serialPort === undefined &&
            crossMac.devices[0].deviceId === 'loc:0x1100000' &&
            crossMac.devices[0].serialPort === '/dev/cu.usbmodemRV1' &&
            crossMac.dapDevices[0].deviceId === 'loc:0x1200000' &&
            crossMac.dapDevices[0].serialPort === undefined,
          JSON.stringify({ crossWin, crossLinux, crossMac })
        );

        // 12c. R6-P3-4 + R6-nit-3: Windows DAP two-source merge, metadata merge, sequential 0..N-1 & strict vidPid
        const winOverlap = wlinkDevices.parseWindowsEnumWithDap(
          JSON.stringify({
            devices: [
              {
                index: 3,
                deviceName: '\\\\?\\usb#vid_1a86&pid_8012&mi_00#7&3&0&0000#{guid}',
                parentId: 'USB\\VID_1A86&PID_8012\\DAP00002',
              },
            ],
            dapDevices: [
              { index: 0, parentId: 'USB\\VID_1A86&PID_8012\\DAP00001', locPath: 'PCIROOT(0)#USB(1)', locInfo: 'Port_#0001' },
              { index: 1, parentId: 'USB\\VID_1A86&PID_8012\\DAP00002', locPath: 'PCIROOT(0)#USB(2)', locInfo: 'Port_#0002' },
              { index: 2, locPath: 'PCIROOT(0)#USB(9)' }, // missing VID/PID -> must be rejected (R6-nit-3)
            ],
          })
        );
        check(
          'R6-P3-4 + R6-nit-3: Windows DAP merge rejects missing VID/PID, merges locInfo/location, renumbers 0..1 cleanly',
          winOverlap.dapDevices.length === 2 &&
            winOverlap.dapDevices[0].index === 0 &&
            winOverlap.dapDevices[0].deviceId === 'sn:DAP00001' &&
            winOverlap.dapDevices[0].location === 'PCIROOT(0)#USB(1)' &&
            winOverlap.dapDevices[1].index === 1 &&
            winOverlap.dapDevices[1].deviceId === 'sn:DAP00002' &&
            winOverlap.dapDevices[1].location === 'PCIROOT(0)#USB(2)' &&
            winOverlap.dapDevices[1].locationInfo === 'Port_#0002' &&
            Boolean(winOverlap.dapDevices[1].deviceName),
          JSON.stringify(winOverlap)
        );

        // 12d. R6-P3-1: conflicting { deviceId, multiDevice: false } refused & legacy forced flash preserves bound receipt
        const projR6 = makeR2Proj('r6-legacy-guard');
        wlinkDevices.writeWchLinkBinding(projR6, { deviceId: 'sn:BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' });
        const conflictRes = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:OTHER_B',
          multiDevice: false,
          force: true,
        });
        const conflictJson = JSON.parse(conflictRes.content[0].text);
        check(
          'R6-P3-1: mrvc_flash rejects conflicting { deviceId, multiDevice: false } with conflicting-args',
          conflictRes.isError === true && conflictJson.reason === 'conflicting-args',
          JSON.stringify(conflictJson)
        );
        // Seed a bound sn:BOUND_A receipt via forced multi flash on BOUND_A, then run legacy force
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' },
            { index: 1, mode: 'rv', deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#1 WCH-Link [SN:OTHER_B]' },
          ],
        });
        const seedBound = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const legForce = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          multiDevice: false,
          force: true,
        });
        const legForceJson = JSON.parse(legForce.content[0].text);
        const ackAfterLegForce = flashAck.checkFlashAck(projR6);
        const unforcedOther = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:OTHER_B',
        });
        const unforcedOtherJson = JSON.parse(unforcedOther.content[0].text);
        check(
          'R6-P3-1: legacy multiDevice:false force:true does NOT downgrade bound sn:BOUND_A receipt',
          seedBound.isError !== true &&
            legForce.isError !== true &&
            legForceJson.ok === true &&
            legForceJson.receiptWritten === false &&
            ackAfterLegForce.ok &&
            ackAfterLegForce.ack.plan.deviceId === 'sn:BOUND_A' &&
            unforcedOther.isError === true &&
            unforcedOtherJson.unverified === 'mismatch',
          JSON.stringify({ legForceJson, ackAfterLegForce, unforcedOtherJson })
        );

        // 12e. R6-P2-1: extension legacy receipt (linkMode:'legacy') keeps plain MCP on legacy index 0
        // even when a stale wchlink-target.json exists and bound probe is at index 1 or offline!
        const r6Plan = flash.buildFlashPlan({
          buildDir: path.join(projR6, 'obj'),
          address: '0x08000000',
          verify: true,
          reset: true,
          boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
          firmware: path.join(projR6, 'obj', 'r6-legacy-guard.hex'),
          eraseAll: false,
          banks: 1,
        });
        const legacyFp = flashAck.fingerprintFlashPlan({
          scriptText: r6Plan.scriptText,
          firmware: path.join(projR6, 'obj', 'r6-legacy-guard.hex'),
          boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
          openocdExe: stubOcd,
          address: '0x08000000',
          verify: true,
          reset: true,
          eraseAll: false,
          banks: 1,
          powerOn: null,
          linkMode: 'legacy',
        });
        flashAck.writeFlashAck(projR6, legacyFp);
        // Bound A offline + B/C attached -> plain mrvc_flash follows linkMode:'legacy' (no not-found!)
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
            { index: 1, mode: 'rv', deviceId: 'sn:OTHER_C', serial: 'OTHER_C', label: '#1 WCH-Link [SN:OTHER_C]' },
          ],
        });
        const legParityOffline = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const legParityOfflineJson = JSON.parse(legParityOffline.content[0].text);
        // Bound A at index 1 + B at index 0 -> still legacy OpenOCD (deviceId undefined, matches extension multiDevice=false)
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
            { index: 1, mode: 'rv', deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#1 WCH-Link [SN:BOUND_A]' },
          ],
        });
        const legParityIdx1 = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const legParityIdx1Json = JSON.parse(legParityIdx1.content[0].text);
        check(
          'R6-P2-1: receipt linkMode:"legacy" keeps plain mrvc_flash on legacy index 0 (A offline & A at index 1)',
          legParityOffline.isError !== true &&
            legParityOfflineJson.ok === true &&
            legParityOfflineJson.deviceId === undefined &&
            legParityIdx1.isError !== true &&
            legParityIdx1Json.ok === true &&
            legParityIdx1Json.deviceId === undefined,
          JSON.stringify({ legParityOfflineJson, legParityIdx1Json })
        );
        // Contrast: linkMode:'multi' (single-probe fallback with multiDevice=true) STILL routes to BOUND_A at index 1!
        flashAck.writeFlashAck(projR6, { ...legacyFp, linkMode: 'multi' });
        const multiParityIdx1 = await mcpTools.callTool('mrvc_flash', {
          root: projR6,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const multiParityIdx1Json = JSON.parse(multiParityIdx1.content[0].text);
        check(
          'R6-P2-1 / R5-P2-1: receipt linkMode:"multi" (no deviceId) still routes bound project to BOUND_A at index 1',
          multiParityIdx1.isError !== true &&
            multiParityIdx1Json.ok === true &&
            multiParityIdx1Json.deviceId === 'sn:BOUND_A' &&
            multiParityIdx1Json.linkIndex === 1,
          JSON.stringify(multiParityIdx1Json)
        );

        // 12f. R6-P3-5 + User Rule #3: MCP mrvc_flash_all_wchlinks mixed RV+DAP skips DAP and reports dapSkipped/dapDevices
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [{ index: 0, mode: 'rv', deviceId: 'sn:RVMIX1', serial: 'RVMIX1', label: '#0 WCH-Link [SN:RVMIX1]' }],
          dapDevices: [
            { index: 0, mode: 'dap', deviceId: 'sn:DAPMIX1', serial: 'DAPMIX1', label: '#0 WCH-Link (DAP mode) [SN:DAPMIX1]' },
            { index: 1, mode: 'dap', deviceId: 'sn:DAPMIX2', serial: 'DAPMIX2', label: '#1 WCH-Link (DAP mode) [SN:DAPMIX2]' },
          ],
        });
        const mcpMixedBatch = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
          root: projUnbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const mcpMixedBatchJson = JSON.parse(mcpMixedBatch.content[0].text);
        check(
          'R6-P3-5 + Rule #3: mrvc_flash_all_wchlinks skips DAP probes and reports dapSkipped=2 + dapDevices + note',
          mcpMixedBatch.isError !== true &&
            mcpMixedBatchJson.ok === true &&
            mcpMixedBatchJson.total === 1 &&
            mcpMixedBatchJson.succeeded === 1 &&
            mcpMixedBatchJson.dapSkipped === 2 &&
            Array.isArray(mcpMixedBatchJson.dapDevices) &&
            mcpMixedBatchJson.dapDevices.length === 2 &&
            /Skipped 2 WCH-Link probes? in DAP mode/i.test(mcpMixedBatchJson.note || ''),
          JSON.stringify(mcpMixedBatchJson)
        );

        // 12g. R6-P3-8 + User Rules #1/#2: legacy MCP failure surfaces DAP hint ONLY when 0 RV probes exist
        const projLegFail = makeR2Proj('r6-leg-fail');
        mockOpenOcdExitCode = 1;
        // Unbound project (no multi receipt) + 0 RV + 1 DAP -> legacy mrvc_flash fail & check_firmware no-link both report DAP switch hint
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [],
          dapDevices: [{ index: 0, mode: 'dap', deviceId: 'sn:SOLEDAP1', serial: 'SOLEDAP1', label: '#0 WCH-Link (DAP mode) [SN:SOLEDAP1]' }],
        });
        origWlinkExport.checkWCHLinkFirmware = async () => ({ state: 'no-link' });
        const legFailDapOnly = await mcpTools.callTool('mrvc_flash', {
          root: projLegFail,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const legFailDapOnlyJson = JSON.parse(legFailDapOnly.content[0].text);
        const fwDapOnly = await mcpTools.callTool('mrvc_check_wchlink_firmware', { mrsInstallPath: fakeIde });
        const fwDapOnlyJson = JSON.parse(fwDapOnly.content[0].text);
        check(
          'R6-P3-8 + Rule #2: legacy MCP failure / no-link surfaces DAP switch hint when sole probe is in DAP mode',
          legFailDapOnlyJson.ok === false &&
            Array.isArray(legFailDapOnlyJson.dapDevices) &&
            legFailDapOnlyJson.dapDevices.length === 1 &&
            /DAP mode/i.test(legFailDapOnlyJson.hint || '') &&
            fwDapOnlyJson.state === 'no-link' &&
            Array.isArray(fwDapOnlyJson.dapDevices) &&
            fwDapOnlyJson.dapDevices.length === 1 &&
            /DAP mode/i.test(fwDapOnlyJson.note || ''),
          JSON.stringify({ legFailDapOnlyJson, fwDapOnlyJson })
        );
        // Active RV probe present + 1 DAP -> legacy failure does NOT emit DAP hint (Rule #1!)
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [{ index: 0, mode: 'rv', deviceId: 'sn:ACTIVER1', serial: 'ACTIVER1', label: '#0 WCH-Link [SN:ACTIVER1]' }],
          dapDevices: [{ index: 0, mode: 'dap', deviceId: 'sn:IGNOREDAP1', serial: 'IGNOREDAP1', label: '#0 WCH-Link (DAP mode) [SN:IGNOREDAP1]' }],
        });
        const legFailWithRv = await mcpTools.callTool('mrvc_flash', {
          root: projLegFail,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const legFailWithRvJson = JSON.parse(legFailWithRv.content[0].text);
        check(
          'Rule #1: legacy MCP failure does NOT trigger DAP hint when an active RV WCH-Link is connected',
          legFailWithRvJson.ok === false &&
            legFailWithRvJson.dapDevices === undefined &&
            !/DAP mode/i.test(legFailWithRvJson.hint || ''),
          JSON.stringify(legFailWithRvJson)
        );
        mockOpenOcdExitCode = 0;
        origWlinkExport.checkWCHLinkFirmware = async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' });

        // 12h. Extension UI rules: Rule #1 (DAP only in selectWchLinkCmd when RV exists),
        // Rule #2 (sole DAP prompts switch even with multiDevice=false),
        // Rule #3 (Download All skips DAP and reports count in final notification), R6-P3-6/7/9
        {
          const Module = require('module');
          const origLoadR6 = Module._load;
          const projExtDap = makeR2Proj('r6-ext-dap');
          const extDapHex = path.join(projExtDap, 'obj', 'r6-ext-dap.hex');
          const fakeUtilExe = path.join(SCRATCH, 'WCH-LinkUtility.exe');
          fs.writeFileSync(fakeUtilExe, 'stub');
          let extMultiFlag = false;
          let extRvList = [];
          let extDapList = [];
          const warnCalls = [];
          const infoCalls = [];
          const executedCmds = [];
          let lastQuickPickItems = [];
          let nextQuickPickFn = () => undefined;
          let nextWarnChoice = undefined;
          const extDapInstall = {
            kind: 'ide',
            root: fakeIde,
            resourcesDir: platDir,
            openocdExe: stubOcd,
            openocdCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            linkUtilityExe: fakeUtilExe,
          };
          const extDapVscode = {
            ConfigurationTarget: { Global: 1 },
            ProgressLocation: { Notification: 15 },
            TaskRevealKind: { Always: 1, Never: 3 },
            TaskPanelKind: { Dedicated: 2 },
            Task: class Task {
              constructor(def, name, src, exec) {
                this.definition = def;
                this.name = name;
                this.source = src;
                this.execution = exec;
              }
            },
            ProcessExecution: class ProcessExecution {
              constructor(exe, args, opts) {
                this.exe = exe;
                this.args = args;
                this.options = opts;
              }
            },
            commands: {
              executeCommand: async (cmd) => {
                executedCmds.push(cmd);
              },
            },
            workspace: {
              getConfiguration: () => ({
                get: (k, d) => {
                  if (k === 'wchlink.multiDevice') return extMultiFlag;
                  if (k === 'flash.resetMode') return 'nrst';
                  if (k === 'flash.verify' || k === 'flash.reset') return true;
                  if (k === 'openocd.path') return stubOcd;
                  return d;
                },
                update: async () => undefined,
              }),
            },
            window: {
              createOutputChannel: () => ({ clear: () => undefined, appendLine: () => undefined, show: () => undefined }),
              withProgress: async (_opts, fn) => fn({ report: () => undefined }, { isCancellationRequested: false }),
              showQuickPick: async (items) => {
                lastQuickPickItems = items;
                return nextQuickPickFn(items);
              },
              showErrorMessage: () => Promise.resolve(undefined),
              showWarningMessage: async (msg, ...btns) => {
                warnCalls.push({ msg, btns });
                return typeof nextWarnChoice === 'function' ? nextWarnChoice(msg, btns) : nextWarnChoice;
              },
              showInformationMessage: async (msg) => {
                infoCalls.push(msg);
                return undefined;
              },
            },
          };
          const flashModPath4 = require.resolve('../out/vscode/flash.js');
          const pickerModPath4 = require.resolve('../out/vscode/wlinkPicker.js');
          const powerModPath4 = require.resolve('../out/vscode/powerCycle.js');
          for (const p of [flashModPath4, pickerModPath4, powerModPath4]) delete require.cache[p];
          let switchDapCalls = 0;
          let switchDapResult = { ok: true, switched: true, linkId: 18, linkName: 'WCH-LinkE' };
          let onSwitchDapSideEffect = null;
          Module._load = function (request, parent, isMain) {
            if (request === 'vscode') return extDapVscode;
            if (request === '../core/wlinkDevices') {
              return { ...wlinkDevices, enumerateWchLinks: async () => ({ devices: extRvList, dapDevices: extDapList }) };
            }
            if (request === '../core/wlink') {
              return {
                ...wlink,
                resolveCommLib: () => ({ dir: platDir, mcuDll: path.join(platDir, 'McuCompilerDll.dll'), usbDll: '' }),
                switchWchLinkDapToRv: async () => {
                  switchDapCalls++;
                  if (onSwitchDapSideEffect) onSwitchDapSideEffect();
                  return switchDapResult;
                },
                checkWCHLinkFirmware: async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' }),
                runWlinkFlash: async () => ({ ok: true, code: 0 }),
                runWlinkOp: async () => ({ ok: true, result: 6, initState: 'ok' }),
              };
            }
            if (request === '../core/chipdb') {
              return {
                chipDbRoot: () => path.join(platDir, 'components', 'WCH', 'SDK', 'default'),
                scanChipDb: () => ({ available: true }),
                chipForTemplate: () => ({ id: 6, name: 'CH32V307' }),
                guardLinkedChip: async () => undefined,
              };
            }
            if (request === './projects') return { getInstall: () => extDapInstall, ProjectStore: class {} };
            if (request === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
            if (request === './taskRunner') return { waitTaskProcess: async () => 0 };
            return origLoadR6.apply(this, arguments);
          };
          try {
            const { promptDapSwitch, resolveLinkForOperation, selectWchLinkCmd } = require(pickerModPath4);
            const { linkOpActive, runLinkOperation } = require(powerModPath4);
            const { flashAllWchLinksCmd } = require(flashModPath4);
            const extDapProj = {
              projectName: 'r6-ext-dap',
              root: projExtDap,
              buildDir: path.join(projExtDap, 'obj'),
              hexPath: extDapHex,
              kernel: undefined,
              template: { values: { Address: '0x08000000', Series: 'CH32V307', MCU: 'CH32V307VCT6', 'Target Path': 'obj/r6-ext-dap.hex' } },
              cproject: { configName: 'obj', targetName: 'r6-ext-dap', outputPrefix: '' },
              toolchain: () => null,
              reload: () => undefined,
            };
            const extDapStore = { active: extDapProj, setActive: () => undefined };

            // (1) Rule #2 + R6-P3-9: 0 RV + 1 DAP with multiDevice=false -> prompts switch, calls native
            // McuCompiler_SetDeviceToRV_DAP, waits for RV re-enumeration, and continues cleanly!
            extMultiFlag = false;
            extRvList = [];
            extDapList = [{ index: 0, mode: 'dap', deviceId: 'sn:ONLYDAP1', serial: 'ONLYDAP1', label: '#0 WCH-Link (DAP mode) [SN:ONLYDAP1]' }];
            warnCalls.length = 0;
            switchDapCalls = 0;
            onSwitchDapSideEffect = () => {
              extRvList = [{ index: 0, mode: 'rv', deviceId: 'sn:ONLYDAP1', serial: 'ONLYDAP1', label: '#0 WCH-Link [SN:ONLYDAP1]' }];
              extDapList = [];
            };
            nextWarnChoice = (_msg, btns) => btns[0]; // click Switch to RV Mode
            const soleDapRes = await resolveLinkForOperation(extDapInstall, extDapProj, { interactive: true, pollDelayMs: 0 });
            onSwitchDapSideEffect = null;
            check(
              'Rule #2 + R6-P3-9: resolveLinkForOperation prompts & executes native DAP->RV switch on sole DAP probe even when multiDevice=false',
              soleDapRes.ok === true &&
                warnCalls.length === 1 &&
                /ONLYDAP1/.test(warnCalls[0].msg) &&
                warnCalls[0].btns.length === 1 &&
                switchDapCalls === 1,
              JSON.stringify({ soleDapRes, warnCalls, switchDapCalls })
            );

            // (2) Rule #1: active RV + DAP -> resolveLinkForOperation ignores DAP (no warning; QuickPick omits DAP)
            extRvList = [{ index: 0, mode: 'rv', deviceId: 'sn:RVOK1', serial: 'RVOK1', label: '#0 WCH-Link [SN:RVOK1]' }];
            extDapList = [{ index: 0, mode: 'dap', deviceId: 'sn:DAPIGN1', serial: 'DAPIGN1', label: '#0 WCH-Link (DAP mode) [SN:DAPIGN1]' }];
            warnCalls.length = 0;
            const rvPlusDapRes = await resolveLinkForOperation(extDapInstall, extDapProj, { interactive: true });
            extMultiFlag = true;
            extRvList = [
              { index: 0, mode: 'rv', deviceId: 'sn:RVOK1', serial: 'RVOK1', label: '#0 WCH-Link [SN:RVOK1]' },
              { index: 1, mode: 'rv', deviceId: 'sn:RVOK2', serial: 'RVOK2', label: '#1 WCH-Link [SN:RVOK2]' },
            ];
            lastQuickPickItems = [];
            nextQuickPickFn = () => undefined;
            await resolveLinkForOperation(extDapInstall, extDapProj, { interactive: true });
            check(
              'Rule #1: resolveLinkForOperation ignores DAP when RV probes exist (no prompt & no DAP QuickPick items)',
              rvPlusDapRes.ok === true &&
                warnCalls.length === 0 &&
                lastQuickPickItems.length === 2 &&
                lastQuickPickItems.every((it) => !it.dap),
              JSON.stringify({ rvPlusDapRes, warnCalls, qpCount: lastQuickPickItems.length })
            );

            // (3) Rule #1 + R6-P3-6: selectWchLinkCmd DOES show DAP items & clicking one prompts switch with accurate ID
            warnCalls.length = 0;
            nextWarnChoice = undefined;
            nextQuickPickFn = (items) => items.find((it) => Boolean(it.dap));
            await selectWchLinkCmd(extDapStore, { project: extDapProj });
            check(
              'Rule #1 + R6-P3-6: selectWchLinkCmd shows DAP items and clicking one shows accurate per-device switch prompt',
              lastQuickPickItems.some((it) => Boolean(it.dap)) &&
                warnCalls.length === 1 &&
                /DAPIGN1/.test(warnCalls[0].msg) &&
                !/no RV-mode|未检测到 RV 模式/i.test(warnCalls[0].msg),
              JSON.stringify({ qpItems: lastQuickPickItems.length, warnCalls })
            );

            // (4) Rule #3 + R6-P3-7: flashAllWchLinksCmd skips DAP and includes skipped count in final notification
            extRvList = [{ index: 0, mode: 'rv', deviceId: 'sn:RVBATCH1', serial: 'RVBATCH1', label: '#0 WCH-Link [SN:RVBATCH1]' }];
            extDapList = [
              { index: 0, mode: 'dap', deviceId: 'sn:DAPSKIP1', serial: 'DAPSKIP1', label: '#0 WCH-Link (DAP mode) [SN:DAPSKIP1]' },
              { index: 1, mode: 'dap', deviceId: 'sn:DAPSKIP2', serial: 'DAPSKIP2', label: '#1 WCH-Link (DAP mode) [SN:DAPSKIP2]' },
            ];
            infoCalls.length = 0;
            const batchSum = await flashAllWchLinksCmd(extDapStore, extDapProj);
            check(
              'Rule #3 + R6-P3-7: flashAllWchLinksCmd skips DAP probes and reports skipped count in final notification',
              Boolean(batchSum) &&
                batchSum.total === 1 &&
                batchSum.succeeded === 1 &&
                batchSum.dapSkipped === 2 &&
                infoCalls.length === 1 &&
                /2/.test(infoCalls[0]) &&
                /DAP/i.test(infoCalls[0]),
              JSON.stringify({ batchSum, infoCalls })
            );

            // (5) DAP-P2-1: executeSwitchDapToRv checks linkOpActive(), formats held lock via describeLinkLockFailure
            // (never literal 'linkLockHeld'), and runs inside runLinkOperation() latch
            const dapSolo = [{ index: 0, mode: 'dap', deviceId: 'sn:P2LOCK1', serial: 'P2LOCK1', label: '#0 WCH-Link (DAP mode) [SN:P2LOCK1]' }];
            warnCalls.length = 0;
            switchDapCalls = 0;
            nextWarnChoice = (_msg, btns) => btns[0];
            const heldLock = linkLock.tryAcquireLinkLock({ owner: 'vscode:download' });
            let heldPromptRes;
            try {
              heldPromptRes = await promptDapSwitch(extDapInstall, dapSolo, { currentRvCount: 0, pollDelayMs: 0 });
            } finally {
              if (heldLock.acquired) heldLock.handle.release();
            }
            const heldWarnMsg = warnCalls[1]?.msg ?? '';
            warnCalls.length = 0;
            let inProcBusyRes;
            await runLinkOperation(async () => {
              inProcBusyRes = await promptDapSwitch(extDapInstall, dapSolo, { currentRvCount: 0, pollDelayMs: 0 });
            });
            const inProcBusyMsg = warnCalls[1]?.msg ?? '';
            let activeDuringSwitch = false;
            extRvList = [];
            extDapList = dapSolo;
            onSwitchDapSideEffect = () => {
              activeDuringSwitch = linkOpActive();
              extRvList = [{ index: 0, mode: 'rv', deviceId: 'sn:P2LOCK1', serial: 'P2LOCK1', label: '#0 WCH-Link [SN:P2LOCK1]' }];
              extDapList = [];
            };
            const latchSwRes = await promptDapSwitch(extDapInstall, dapSolo, { currentRvCount: 0, pollDelayMs: 0 });
            onSwitchDapSideEffect = null;
            check(
              'DAP-P2-1: executeSwitchDapToRv formats held lock via linkOpBusyBy (not linkLockHeld), gates on linkOpActive(), and holds runLinkOperation latch',
              heldLock.acquired &&
                heldPromptRes.action === 'dismissed' &&
                !heldWarnMsg.includes('linkLockHeld') &&
                heldWarnMsg.includes('vscode:download') &&
                inProcBusyRes.action === 'dismissed' &&
                inProcBusyMsg.length > 0 &&
                !inProcBusyMsg.includes('linkOpBusy') &&
                switchDapCalls === 1 &&
                activeDuringSwitch === true &&
                linkOpActive() === false &&
                latchSwRes.action === 'switched',
              JSON.stringify({ heldWarnMsg, inProcBusyMsg, switchDapCalls, activeDuringSwitch, afterActive: linkOpActive(), latchSwRes })
            );

            // (6) DAP-P2-2: re-enumeration poll when prevRvCount >= 1 must wait for latestDevices.length > prevRvCount
            // (does NOT prematurely break when DAP_B disappears while only existing RV_A is still visible)
            let pollCount = 0;
            const origLoadPoll = Module._load;
            extRvList = [{ index: 0, mode: 'rv', deviceId: 'sn:RV_A', serial: 'RV_A', label: '#0 WCH-Link [SN:RV_A]' }];
            extDapList = [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_B', serial: 'DAP_B', label: '#0 WCH-Link (DAP mode) [SN:DAP_B]' }];
            // Simulate poll #1 = [RV_A] / [] (DAP_B disconnected mid-reenum), poll #2 = [RV_A, RV_B] / []
            const origEnumInBlock = wlinkDevices.enumerateWchLinks;
            // Drive through extRvList/extDapList via getter on switch + poll counter
            let enumCallsDuringPoll = 0;
            const prevModLoad = Module._load;
            // Re-require wlinkPicker with stateful enumerateWchLinks for this sub-test
            delete require.cache[pickerModPath4];
            Module._load = function (request, parent, isMain) {
              if (request === '../core/wlinkDevices') {
                return {
                  ...wlinkDevices,
                  enumerateWchLinks: async () => {
                    enumCallsDuringPoll++;
                    if (enumCallsDuringPoll === 1) {
                      return {
                        devices: [{ index: 0, mode: 'rv', deviceId: 'sn:RV_A', serial: 'RV_A', label: '#0 WCH-Link [SN:RV_A]' }],
                        dapDevices: [],
                      };
                    }
                    return {
                      devices: [
                        { index: 0, mode: 'rv', deviceId: 'sn:RV_A', serial: 'RV_A', label: '#0 WCH-Link [SN:RV_A]' },
                        { index: 1, mode: 'rv', deviceId: 'sn:DAP_B', serial: 'DAP_B', label: '#1 WCH-Link [SN:DAP_B]' },
                      ],
                      dapDevices: [],
                    };
                  },
                };
              }
              return prevModLoad.apply(this, arguments);
            };
            const { promptDapSwitch: promptDapSwitchPoll, selectWchLinkCmd: selectWchLinkCmdPoll } = require(pickerModPath4);
            Module._load = prevModLoad;
            nextWarnChoice = (_msg, btns) => btns[0];
            const pollRes = await promptDapSwitchPoll(
              extDapInstall,
              [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_B', serial: 'DAP_B', label: '#0 WCH-Link (DAP mode) [SN:DAP_B]' }],
              { clickedDevice: { index: 0, mode: 'dap', deviceId: 'sn:DAP_B', serial: 'DAP_B', label: '#0 WCH-Link (DAP mode) [SN:DAP_B]' }, currentRvCount: 1, pollDelayMs: 0 }
            );
            check(
              'DAP-P2-2: re-enumeration poll with prevRvCount=1 waits for RV count > 1 instead of breaking when DAP drops',
              pollRes.action === 'switched' &&
                pollRes.reenumerated === true &&
                enumCallsDuringPoll === 2 &&
                pollRes.devices.length === 2 &&
                pollRes.devices.some((d) => d.deviceId === 'sn:DAP_B'),
              JSON.stringify({ pollRes, enumCallsDuringPoll })
            );

            // (7) DAP-P2-3: clicking a DAP item in selectWchLinkCmd with >=2 DAP probes refuses blind switch (no switch button)
            extRvList = [{ index: 0, mode: 'rv', deviceId: 'sn:RV_ONLY', serial: 'RV_ONLY', label: '#0 WCH-Link [SN:RV_ONLY]' }];
            extDapList = [
              { index: 0, mode: 'dap', deviceId: 'sn:DAP_M1', serial: 'DAP_M1', label: '#0 WCH-Link (DAP mode) [SN:DAP_M1]' },
              { index: 1, mode: 'dap', deviceId: 'sn:DAP_M2', serial: 'DAP_M2', label: '#1 WCH-Link (DAP mode) [SN:DAP_M2]' },
            ];
            warnCalls.length = 0;
            switchDapCalls = 0;
            nextWarnChoice = (_msg, btns) => btns[0];
            nextQuickPickFn = (items) => items.find((it) => it.dap && it.dap.deviceId === 'sn:DAP_M2');
            await selectWchLinkCmd(extDapStore, { project: extDapProj });
            check(
              'DAP-P2-3: selectWchLinkCmd with >=2 DAP probes refuses blind switch (no button, 0 switch calls)',
              warnCalls.length === 1 &&
                /DAP_M2/.test(warnCalls[0].msg) &&
                /2/.test(warnCalls[0].msg) &&
                warnCalls[0].btns.length === 0 &&
                switchDapCalls === 0,
              JSON.stringify({ warnCalls, switchDapCalls })
            );
            void pollCount;
            void origLoadPoll;
            void origEnumInBlock;
            void selectWchLinkCmdPoll;
          } finally {
            Module._load = origLoadR6;
            for (const p of [flashModPath4, pickerModPath4, powerModPath4]) delete require.cache[p];
          }
        }
      }

      // 13. Round 7 fixes (R7-P2-1..R7-P2-4, R7-P3-1..R7-P3-3, R7-nit-4)
      {
        // 13a. R7-P3-3: duplicate USB serial demotes sn:S -> loc:, saved binding falls back via location + serial
        const dupRaw = wlinkDevices.parseLinuxSysfsWithDap([
          { dirName: '1-1', idVendor: '1a86', idProduct: '8010', serial: 'DUP_S', busnum: '1', devpath: '1.1', ttyName: 'ttyACM0' },
          { dirName: '1-2', idVendor: '1a86', idProduct: '8010', serial: 'DUP_S', busnum: '1', devpath: '1.2', ttyName: 'ttyACM1' },
        ]);
        const savedDupBinding = {
          deviceId: 'sn:DUP_S',
          serial: 'DUP_S',
          location: '1-1.1',
        };
        const dupResolved = wlinkDevices.resolveTargetWchLink(dupRaw.devices, { projectBinding: savedDupBinding });
        const wrongSerialAtSamePort = wlinkDevices.matchesWchLinkBinding(
          { deviceId: 'loc:1-1.1', serial: 'OTHER_S', location: '1-1.1' },
          savedDupBinding
        );
        check(
          'R7-P3-3: resolveTargetWchLink falls back to binding.location + serial when duplicate serial demotes sn: to loc:',
          dupRaw.devices[0].deviceId === 'loc:1-1.1' &&
            dupResolved.ok === true &&
            dupResolved.device.deviceId === 'loc:1-1.1' &&
            wrongSerialAtSamePort === false,
          JSON.stringify({ dupRaw: dupRaw.devices, dupResolved, wrongSerialAtSamePort })
        );

        // 13b. R7-P3-1: resolveMcpWchLink not-found with active RV probes omits DAP hint & dapDevices (Rule #1)
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:RVA001', serial: 'RVA001', label: '#0 WCH-Link [SN:RVA001]' },
            { index: 1, mode: 'rv', deviceId: 'sn:RVB002', serial: 'RVB002', label: '#1 WCH-Link [SN:RVB002]' },
          ],
          dapDevices: [
            { index: 0, mode: 'dap', deviceId: 'sn:DAPX001', serial: 'DAPX001', label: '#0 WCH-Link (DAP mode) [SN:DAPX001]' },
          ],
        });
        const nfWithRv = await mcpTools.callTool('mrvc_flash', {
          root: projUnbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:MISSING99',
          force: true,
        });
        const nfWithRvJson = JSON.parse(nfWithRv.content[0].text);
        check(
          'R7-P3-1 (Rule #1): MCP not-found with active RV probes emits NO dapDevices and NO DAP switch wording',
          nfWithRv.isError === true &&
            nfWithRvJson.reason === 'not-found' &&
            nfWithRvJson.dapDevices === undefined &&
            !/DAP mode|only connected WCH-Link/i.test(nfWithRvJson.error || ''),
          JSON.stringify(nfWithRvJson)
        );

        // 13c. R7-P2-2: unbound linkMode:'multi' receipt (no deviceId) does NOT short-circuit to 0-enum legacy
        const projR7Unbound = makeR2Proj('r7-unbound-multi');
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [{ index: 1, mode: 'rv', deviceId: 'sn:SOLO_IDX1', serial: 'SOLO_IDX1', label: '#1 WCH-Link [SN:SOLO_IDX1]' }],
        });
        const batchSeedIdx1 = await mcpTools.callTool('mrvc_flash_all_wchlinks', {
          root: projR7Unbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const ackIdx1 = flashAck.checkFlashAck(projR7Unbound);
        const plainAfterMulti = await mcpTools.callTool('mrvc_flash', {
          root: projR7Unbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const plainAfterMultiJson = JSON.parse(plainAfterMulti.content[0].text);
        // With 2 RV probes attached & unbound, linkMode:'multi' receipt must refuse as ambiguous (NOT legacy index 0)
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:MULTI_A', serial: 'MULTI_A', label: '#0 WCH-Link [SN:MULTI_A]' },
            { index: 1, mode: 'rv', deviceId: 'sn:MULTI_B', serial: 'MULTI_B', label: '#1 WCH-Link [SN:MULTI_B]' },
          ],
        });
        const plainAmbig = await mcpTools.callTool('mrvc_flash', {
          root: projR7Unbound,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
        });
        const plainAmbigJson = JSON.parse(plainAmbig.content[0].text);
        check(
          'R7-P2-2: unbound linkMode:"multi" receipt enumerates sole index 1 probe and refuses >=2 probes as ambiguous',
          batchSeedIdx1.isError !== true &&
            ackIdx1.ok &&
            ackIdx1.ack.plan.linkMode === 'multi' &&
            ackIdx1.ack.plan.deviceId === undefined &&
            plainAfterMulti.isError !== true &&
            plainAfterMultiJson.deviceId === 'sn:SOLO_IDX1' &&
            plainAfterMultiJson.linkIndex === 1 &&
            plainAmbig.isError === true &&
            plainAmbigJson.reason === 'ambiguous',
          JSON.stringify({ ackIdx1, plainAfterMultiJson, plainAmbigJson })
        );

        // 13d. R7-P2-3: stale .template after valid receipt preserves linkMode & deviceId routing on force:true
        const projR7StaleA = makeR2Proj('r7-stale-legacy');
        wlinkDevices.writeWchLinkBinding(projR7StaleA, { deviceId: 'sn:BOUND_A', label: '#1 WCH-Link [SN:BOUND_A]' });
        const staleAPlan = flash.buildFlashPlan({
          buildDir: path.join(projR7StaleA, 'obj'),
          address: '0x08000000',
          verify: true,
          reset: true,
          boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
          firmware: path.join(projR7StaleA, 'obj', 'r7-stale-legacy.hex'),
          eraseAll: false,
          banks: 1,
        });
        flashAck.writeFlashAck(
          projR7StaleA,
          flashAck.fingerprintFlashPlan({
            scriptText: staleAPlan.scriptText,
            firmware: path.join(projR7StaleA, 'obj', 'r7-stale-legacy.hex'),
            boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            openocdExe: stubOcd,
            address: '0x08000000',
            verify: true,
            reset: true,
            eraseAll: false,
            banks: 1,
            powerOn: null,
            linkMode: 'legacy',
          })
        );
        // Mutate .template so checkFlashAck returns stale
        fs.appendFileSync(path.join(projR7StaleA, '.template'), '# comment change\n');
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
            { index: 1, mode: 'rv', deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#1 WCH-Link [SN:BOUND_A]' },
          ],
        });
        const staleForceLeg = await mcpTools.callTool('mrvc_flash', {
          root: projR7StaleA,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const staleForceLegJson = JSON.parse(staleForceLeg.content[0].text);
        // Scenario B: unbound project with deviceId-bound receipt, .template changed -> force:true still targets BOUND_A!
        const projR7StaleB = makeR2Proj('r7-stale-devid');
        const staleBPlan = flash.buildFlashPlan({
          buildDir: path.join(projR7StaleB, 'obj'),
          address: '0x08000000',
          verify: true,
          reset: true,
          boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
          firmware: path.join(projR7StaleB, 'obj', 'r7-stale-devid.hex'),
          eraseAll: false,
          banks: 1,
        });
        flashAck.writeFlashAck(
          projR7StaleB,
          flashAck.fingerprintFlashPlan({
            scriptText: staleBPlan.scriptText,
            firmware: path.join(projR7StaleB, 'obj', 'r7-stale-devid.hex'),
            boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            openocdExe: stubOcd,
            address: '0x08000000',
            verify: true,
            reset: true,
            eraseAll: false,
            banks: 1,
            powerOn: null,
            deviceId: 'sn:BOUND_A',
            linkMode: 'multi',
          })
        );
        fs.appendFileSync(path.join(projR7StaleB, '.template'), '# comment change\n');
        const staleForceDev = await mcpTools.callTool('mrvc_flash', {
          root: projR7StaleB,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          force: true,
        });
        const staleForceDevJson = JSON.parse(staleForceDev.content[0].text);
        check(
          'R7-P2-3: stale .template + force:true preserves legacy linkMode (A) and receipt deviceId routing (B)',
          staleForceLeg.isError !== true &&
            staleForceLegJson.ok === true &&
            staleForceLegJson.deviceId === undefined &&
            staleForceDev.isError !== true &&
            staleForceDevJson.ok === true &&
            staleForceDevJson.deviceId === 'sn:BOUND_A' &&
            staleForceDevJson.linkIndex === 1,
          JSON.stringify({ staleForceLegJson, staleForceDevJson })
        );

        // 13e. R7-P3-2: bound project WITHOUT receipt + multiDevice:false force:true writes legacy receipt;
        // bound project WITH existing deviceId receipt preserves it AND returns explanatory note!
        const projR7NoAck = makeR2Proj('r7-bound-no-ack');
        wlinkDevices.writeWchLinkBinding(projR7NoAck, { deviceId: 'sn:BOUND_A', label: '#0 WCH-Link [SN:BOUND_A]' });
        const noAckLegForce = await mcpTools.callTool('mrvc_flash', {
          root: projR7NoAck,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          multiDevice: false,
          force: true,
        });
        const noAckLegForceJson = JSON.parse(noAckLegForce.content[0].text);
        const noAckFollowUp = await mcpTools.callTool('mrvc_flash', {
          root: projR7NoAck,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          multiDevice: false,
        });
        // Now write a deviceId-bound receipt and verify legacy force preserves it WITH note
        flashAck.writeFlashAck(
          projR7NoAck,
          flashAck.fingerprintFlashPlan({
            scriptText: flash.buildFlashPlan({
              buildDir: path.join(projR7NoAck, 'obj'),
              address: '0x08000000',
              verify: true,
              reset: true,
              boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
              firmware: path.join(projR7NoAck, 'obj', 'r7-bound-no-ack.hex'),
              eraseAll: false,
              banks: 1,
            }).scriptText,
            firmware: path.join(projR7NoAck, 'obj', 'r7-bound-no-ack.hex'),
            boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            openocdExe: stubOcd,
            address: '0x08000000',
            verify: true,
            reset: true,
            eraseAll: false,
            banks: 1,
            powerOn: null,
            deviceId: 'sn:BOUND_A',
            linkMode: 'multi',
          })
        );
        const boundAckLegForce = await mcpTools.callTool('mrvc_flash', {
          root: projR7NoAck,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          multiDevice: false,
          force: true,
        });
        const boundAckLegForceJson = JSON.parse(boundAckLegForce.content[0].text);
        const preservedAck = flashAck.checkFlashAck(projR7NoAck);
        check(
          'R7-P3-2: legacy force writes receipt when none bound (no loop), preserves existing deviceId receipt with note',
          noAckLegForce.isError !== true &&
            noAckLegForceJson.receiptWritten === true &&
            noAckFollowUp.isError !== true &&
            boundAckLegForce.isError !== true &&
            boundAckLegForceJson.receiptWritten === false &&
            /preserved/i.test(boundAckLegForceJson.note || '') &&
            preservedAck.ok &&
            preservedAck.ack.plan.deviceId === 'sn:BOUND_A',
          JSON.stringify({ noAckLegForceJson, noAckFollowUpOk: !noAckFollowUp.isError, boundAckLegForceJson, preservedAck })
        );

        // 13e-2. R7-P3-2 follow-up: an UNBOUND project (no wchlink-target.json) carrying a
        // deviceId-bound receipt must also keep it when a legacy forced flash runs.
        const projR7NoBind = makeR2Proj('r7-unbound-bound-ack');
        flashAck.writeFlashAck(
          projR7NoBind,
          flashAck.fingerprintFlashPlan({
            scriptText: flash.buildFlashPlan({
              buildDir: path.join(projR7NoBind, 'obj'),
              address: '0x08000000',
              verify: true,
              reset: true,
              boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
              firmware: path.join(projR7NoBind, 'obj', 'r7-unbound-bound-ack.hex'),
              eraseAll: false,
              banks: 1,
            }).scriptText,
            firmware: path.join(projR7NoBind, 'obj', 'r7-unbound-bound-ack.hex'),
            boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            openocdExe: stubOcd,
            address: '0x08000000',
            verify: true,
            reset: true,
            eraseAll: false,
            banks: 1,
            powerOn: null,
            deviceId: 'sn:OLD_BOUND',
            linkMode: 'multi',
          })
        );
        const unboundBoundLegForce = await mcpTools.callTool('mrvc_flash', {
          root: projR7NoBind,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          multiDevice: false,
          force: true,
        });
        const unboundBoundLegForceJson = JSON.parse(unboundBoundLegForce.content[0].text);
        const preservedUnboundAck = flashAck.checkFlashAck(projR7NoBind);
        check(
          'R7-P3-2 follow-up: legacy force on an unbound project preserves its deviceId-bound receipt with note',
          unboundBoundLegForce.isError !== true &&
            unboundBoundLegForceJson.receiptWritten === false &&
            /preserved/i.test(unboundBoundLegForceJson.note || '') &&
            preservedUnboundAck.ok &&
            preservedUnboundAck.ack.plan.deviceId === 'sn:OLD_BOUND',
          JSON.stringify({ unboundBoundLegForceJson, preservedUnboundAck })
        );

        // 14. review P2 (MCP power tools): a client cancellation that lands during
        // the OFF pass or the off→on delay must still run the ON restore and say
        // whether it succeeded — `runProcess` refuses to spawn under an aborted
        // signal, so the restore has to run outside the cancelled call context.
        {
          const cfgPath14 = path.join(ocdBin, 'wch-riscv.cfg');
          const harnessSpawn = cpMod.spawn;
          let blockOffPass = false;
          let failOnPass = false;
          let trace14 = [];
          let signalOffStarted = () => {};
          cpMod.spawn = function cancelAwareSpawn(cmd, args, opts) {
            if (String(cmd) !== stubOcd) return harnessSpawn.call(this, cmd, args, opts);
            const allArgs = Array.isArray(args) ? args.join(' ') : '';
            const isOffPass = /MRVC_POWER_OFF_OK/.test(allArgs);
            const isOnPass = /MRVC_POWER_ON_OK/.test(allArgs);
            if (!isOffPass && !isOnPass) return harnessSpawn.call(this, cmd, args, opts);
            const proc = new EventEmitter();
            // no pid: killProcessTree() then uses proc.kill() alone (no real taskkill)
            proc.pid = undefined;
            proc.stdout = new EventEmitter();
            proc.stderr = new EventEmitter();
            trace14.push(isOffPass ? 'off' : 'on');
            if (isOffPass && blockOffPass) {
              // the OFF pass hangs until the aborted caller kills it
              proc.kill = () => {
                proc.emit('close', null);
                return true;
              };
              process.nextTick(signalOffStarted);
              return proc;
            }
            process.nextTick(() => {
              if (isOffPass || !failOnPass) {
                const logIdx = Array.isArray(args) ? args.indexOf('-l') : -1;
                const logPath = logIdx >= 0 ? args[logIdx + 1] : undefined;
                if (logPath) fs.writeFileSync(logPath, isOffPass ? 'MRVC_POWER_OFF_OK\n' : 'MRVC_POWER_ON_OK\n', 'utf8');
                proc.stdout.emit('data', Buffer.from('** Verified OK **\n'));
                proc.emit('close', 0);
              } else {
                proc.stderr.emit('data', Buffer.from('Error: failed to open WCH-Link\n'));
                proc.emit('close', 1);
              }
            });
            return proc;
          };
          try {
            const runCancel = async (name, delayMs, blockOff, failOn, tool = 'mrvc_power_off_reset') => {
              const proj14 = makeR2Proj(name);
              flashAck.writePowerAck(
                proj14,
                flashAck.fingerprintPowerPlan({ voltage: '3v3', delayMs, boardCfg: cfgPath14, openocdExe: stubOcd })
              );
              blockOffPass = blockOff;
              failOnPass = failOn;
              trace14 = [];
              const offStarted = new Promise((resolveStarted) => {
                signalOffStarted = resolveStarted;
              });
              const ac = new AbortController();
              const pending = mcpTools.callTool(
                tool,
                { root: proj14, mrsInstallPath: fakeIde, openocdPath: stubOcd, delayMs, ...(tool === 'mrvc_set_power_output' ? { rail: '3v3' } : {}) },
                { signal: ac.signal }
              );
              if (blockOff) {
                await offStarted;
              } else {
                // let the OFF pass finish, then cancel inside the off→on delay
                await new Promise((r) => setTimeout(r, 60));
              }
              ac.abort();
              const res = await pending;
              return { res, body: JSON.parse(res.content[0].text), trace: [...trace14] };
            };

            const duringOff = await runCancel('r-cancel-off-restore', 0, true, false);
            check(
              'review-P2 MCP: cancel during the OFF pass still runs the ON restore and reports it',
              duringOff.res.isError === true &&
                /cancelled by the client/.test(duringOff.body.error || '') &&
                /ON restore was executed/.test(duringOff.body.error || '') &&
                duringOff.body.powerRestored === true &&
                duringOff.trace.join(',') === 'off,on',
              JSON.stringify(duringOff)
            );

            const duringOffFailed = await runCancel('r-cancel-off-restore-fail', 0, true, true);
            check(
              'review-P2 MCP: when the post-cancel ON restore fails the error says the target may remain unpowered',
              duringOffFailed.res.isError === true &&
                /may remain unpowered/.test(duringOffFailed.body.error || '') &&
                duringOffFailed.body.powerRestored === false &&
                duringOffFailed.trace[0] === 'off' &&
                duringOffFailed.trace.includes('on'),
              JSON.stringify(duringOffFailed)
            );

            const duringDelay = await runCancel('r-cancel-delay-restore', 600, false, false);
            check(
              'review-P2 MCP: cancel during the off→on delay still runs the ON restore',
              duringDelay.res.isError === true &&
                duringDelay.body.powerRestored === true &&
                duringDelay.trace.join(',') === 'off,on',
              JSON.stringify(duringDelay)
            );

            const duringRail = await runCancel('r-cancel-rail-restore', 0, true, false, 'mrvc_set_power_output');
            check(
              'review-P2 MCP: mrvc_set_power_output cancelled during the OFF pass also restores and reports',
              duringRail.res.isError === true && duringRail.body.powerRestored === true && duringRail.trace.join(',') === 'off,on',
              JSON.stringify(duringRail)
            );
          } finally {
            cpMod.spawn = harnessSpawn;
          }
        }

        // 15. review P3: wrong-typed multiDevice / deviceId are refused instead of
        // being read as "not set" and silently rerouted through binding / receipt.
        {
          const projTypes = makeR2Proj('r-arg-types');
          const badMulti = await mcpTools.callTool('mrvc_flash', { root: projTypes, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: 'true' });
          const badDev = await mcpTools.callTool('mrvc_flash', { root: projTypes, mrsInstallPath: fakeIde, openocdPath: stubOcd, deviceId: 12345 });
          const badMultiJson = JSON.parse(badMulti.content[0].text);
          const badDevJson = JSON.parse(badDev.content[0].text);
          check(
            'review-P3 MCP: non-boolean multiDevice and non-string deviceId are structured invalid-args refusals',
            badMulti.isError === true &&
              badMultiJson.reason === 'invalid-args' &&
              badMultiJson.parameter === 'multiDevice' &&
              badDev.isError === true &&
              badDevJson.reason === 'invalid-args' &&
              badDevJson.parameter === 'deviceId',
            JSON.stringify({ badMultiJson, badDevJson })
          );
        }

        // 16. review P2 (core): the Windows enumeration must not depend on CH375
        // handing out a composite `&MI_00` interface path.
        {
          const enumPs = wlinkDevices.buildPsEnumWchLinksScript('C:\\MounRiver\\comm', 'WCHLinkDll.dll');
          check(
            'review-P2 core: enumeration script reads the USB device itself when the instance path has no &MI_ segment',
              /\$inst -notmatch '&MI_'\) \{ \$parent = \$dn \}/.test(enumPs) &&
              /elseif \(\[WchEnum\]::CM_Get_Parent\(\[ref\]\$parent, \$dn, 0\) -ne 0\) \{ \$parent = \[uint32\]0 \}/.test(enumPs) &&
              /if \(\$parent -ne \[uint32\]0\) \{/.test(enumPs),
            enumPs.split('\n').filter((l) => l.includes('$parent')).join(' | ')
          );
          // device-level path (single-interface probe): the parser gets the device's
          // own instance id as parentId and its own location
          const selfNode = wlinkDevices.parseWindowsEnumJson(
            JSON.stringify({
              devices: [
                {
                  index: 0,
                  deviceName: '\\\\?\\usb#vid_1a86&pid_8010#188C8F069D76#{guid}',
                  parentId: 'USB\\VID_1A86&PID_8010\\188C8F069D76',
                  locPath: 'PCIROOT(0)#USBROOT(0)#USB(4)',
                },
              ],
            })
          );
          check(
            'review-P2 core: device-level CH375 path yields the probe with its own serial and location',
            selfNode.length === 1 && selfNode[0].deviceId === 'sn:188C8F069D76' && selfNode[0].location === 'PCIROOT(0)#USBROOT(0)#USB(4)',
            JSON.stringify(selfNode)
          );
          // a NON-WCH parent (hub) must not drop the probe nor lend it the hub's identity
          const hubParent = wlinkDevices.parseWindowsEnumJson(
            JSON.stringify({
              devices: [
                {
                  index: 2,
                  deviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&1&0&0000#{guid}',
                  parentId: 'USB\\VID_05E3&PID_0610\\8&2A1B3C4D&0&1',
                  locPath: 'PCIROOT(0)#USBROOT(0)#USB(7)',
                  locInfo: 'Port_#0007.Hub_#0001',
                  comPort: 'COM9',
                },
              ],
            })
          );
          check(
            'review-P2 core: a hub parent neither drops the probe nor lends it the hub serial/location',
            hubParent.length === 1 &&
              hubParent[0].deviceId === 'idx:2' &&
              hubParent[0].serial === undefined &&
              hubParent[0].location === undefined &&
              hubParent[0].serialPort === 'COM9',
            JSON.stringify(hubParent)
          );
          // unrelated CH375 devices behind a WCH-named parent are still filtered out
          const nonWch = wlinkDevices.parseWindowsEnumJson(
            JSON.stringify({
              devices: [{ index: 1, deviceName: '\\\\?\\usb#vid_1a86&pid_7523&mi_00#6&1&0&0000#{guid}', parentId: 'USB\\VID_1A86&PID_7523\\A1B2C3' }],
            })
          );
          check('review-P2 core: non-WCH-Link CH375 devices stay filtered out', nonWch.length === 0, JSON.stringify(nonWch));
        }

        // 17. review (core): identity collisions and descriptor-case serials
        {
          const dupLoc = wlinkDevices.assignDeviceIds([
            { index: 0, location: 'PCIROOT(0)#USBROOT(0)#USB(1)' },
            { index: 1, location: 'pciroot(0)#usbroot(0)#usb(1)' },
          ]);
          check(
            'review core: two entries sharing one USB location get distinct idx: ids and no loc: identity',
            dupLoc[0].deviceId === 'idx:0' &&
              dupLoc[1].deviceId === 'idx:1' &&
              dupLoc[0].location === undefined &&
              dupLoc[1].location === undefined &&
              dupLoc[0].deviceId !== dupLoc[1].deviceId,
            JSON.stringify(dupLoc)
          );
          const lowerSn = wlinkDevices.parseLinuxSysfsEntries([
            { dirName: '1-2', idVendor: '1a86', idProduct: '8010', serial: 'aa1122bb', busnum: '1', devpath: '2' },
            { dirName: '1-4', idVendor: '1a86', idProduct: '8010', serial: 'CCDDEEFF', busnum: '1', devpath: '4' },
          ]);
          const posixArg = wlinkDevices.resolvePosixAdapterSerial(lowerSn[0], 2, 'linux');
          check(
            'review core: deviceId folds the serial case while `serial` (OpenOCD adapter serial) keeps the descriptor case',
            lowerSn[0].deviceId === 'sn:AA1122BB' &&
              lowerSn[0].serial === 'aa1122bb' &&
              posixArg.ok === true &&
              posixArg.adapterSerial === 'aa1122bb' &&
              wlinkDevices.matchesDeviceId(lowerSn[0], 'sn:AA1122BB') &&
              wlinkDevices.matchesDeviceId(lowerSn[0], 'aa1122bb'),
            JSON.stringify({ dev: lowerSn[0], posixArg })
          );
          // `idx:` is never persisted as a project binding
          const projIdx = makeR2Proj('r-idx-no-bind');
          const idxSaved = wlinkDevices.writeWchLinkBinding(projIdx, { deviceId: 'idx:0', label: '#0 WCH-Link [idx:0]' });
          check(
            'review core: an idx: probe is never persisted as a project binding',
            idxSaved === null && !fs.existsSync(wlinkDevices.wchLinkBindingPath(projIdx)),
            JSON.stringify({ idxSaved })
          );
        }

        // 18. review P3 (MCP): server exit reaps bridge children spawned by core
        // (native flash / enumeration PowerShell), not only `runProcess` children.
        {
          const bridgeChild = wlink.execFileCancellable(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeout: 0 });
          await new Promise((r) => setTimeout(r, 400));
          let settled = false;
          bridgeChild.then(() => {
            settled = true;
          });
          await mcpTools.terminateChildren();
          await new Promise((r) => setTimeout(r, 300));
          const bridgeRes = settled ? await bridgeChild : null;
          check(
            'review-P3 MCP: terminateChildren() also kills a live core bridge child instead of leaving an orphan',
            settled === true && bridgeRes !== null && bridgeRes.timedOut === false,
            JSON.stringify({ settled, bridgeRes })
          );
        }

        // 19. review P3: the native flash bridge cap is 300 s (aligned with MCP OpenOCD)
        {
          check(
            'review-P3 core: native flash bridge cap is 300 seconds',
            wlink.NATIVE_FLASH_TIMEOUT_MS === 300000,
            String(wlink.NATIVE_FLASH_TIMEOUT_MS)
          );
        }

        // 13f. R7-P2-1 + R7-P2-4 + R7-nit-4: Extension Download-All (multiDevice=false, idx0 fail, idx1 bound OK),
        // sole RV at index 1 with multiDevice=false, defaultDevice receipt, power legacy linkMode & 0 RV + 2 DAP prompt
        {
          const Module = require('module');
          const origLoadR7 = Module._load;
          const projR7Ext = makeR2Proj('r7-ext-flow');
          const extR7Hex = path.join(projR7Ext, 'obj', 'r7-ext-flow.hex');
          const fakeUtilExe7 = path.join(SCRATCH, 'WCH-LinkUtility-r7.exe');
          fs.writeFileSync(fakeUtilExe7, 'stub');
          let ext7Multi = false;
          let ext7Default = '';
          let ext7Rv = [];
          let ext7Dap = [];
          let ext7TaskExit = 0;
          const ext7NativeCalls = [];
          const ext7Warn = [];
          const ext7Cmds = [];
          const ext7Install = {
            kind: 'ide',
            root: fakeIde,
            resourcesDir: platDir,
            openocdExe: stubOcd,
            openocdCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            linkUtilityExe: fakeUtilExe7,
          };
          const ext7Vscode = {
            ConfigurationTarget: { Global: 1 },
            ProgressLocation: { Notification: 15 },
            TaskRevealKind: { Always: 1, Never: 3 },
            TaskPanelKind: { Dedicated: 2 },
            Task: class Task {
              constructor(def, name, src, exec) {
                this.definition = def;
                this.name = name;
                this.source = src;
                this.execution = exec;
              }
            },
            ProcessExecution: class ProcessExecution {
              constructor(exe, args, opts) {
                this.exe = exe;
                this.args = args;
                this.options = opts;
              }
            },
            commands: {
              executeCommand: async (cmd) => {
                ext7Cmds.push(cmd);
              },
            },
            workspace: {
              getConfiguration: () => ({
                get: (k, d) => {
                  if (k === 'wchlink.multiDevice') return ext7Multi;
                  if (k === 'wchlink.defaultDevice') return ext7Default;
                  if (k === 'flash.resetMode') return 'nrst';
                  if (k === 'flash.verify' || k === 'flash.reset') return true;
                  if (k === 'openocd.path') return stubOcd;
                  if (k === 'flash.powerOffDelayMs') return 0;
                  return d;
                },
                update: async () => undefined,
              }),
            },
            window: {
              createOutputChannel: () => ({ clear: () => undefined, appendLine: () => undefined, show: () => undefined }),
              withProgress: async (_opts, fn) => fn({ report: () => undefined }, { isCancellationRequested: false }),
              showQuickPick: async () => undefined,
              showErrorMessage: () => Promise.resolve(undefined),
              showWarningMessage: async (msg, ...btns) => {
                ext7Warn.push({ msg, btns });
                return btns[0];
              },
              showInformationMessage: () => Promise.resolve(undefined),
            },
          };
          const flashModPath5 = require.resolve('../out/vscode/flash.js');
          const pickerModPath5 = require.resolve('../out/vscode/wlinkPicker.js');
          const powerModPath5 = require.resolve('../out/vscode/powerCycle.js');
          for (const p of [flashModPath5, pickerModPath5, powerModPath5]) delete require.cache[p];
          let ext7SwitchCalls = 0;
          let ext7SwitchRes = { ok: false, unsupportedCh549: true, linkId: 1, linkName: 'WCH-Link', error: 'CH549' };
          Module._load = function (request, parent, isMain) {
            if (request === 'vscode') return ext7Vscode;
            if (request === '../core/wlinkDevices') {
              return { ...wlinkDevices, enumerateWchLinks: async () => ({ devices: ext7Rv, dapDevices: ext7Dap }) };
            }
            if (request === '../core/wlink') {
              return {
                ...wlink,
                resolveCommLib: () => ({ dir: platDir, mcuDll: path.join(platDir, 'McuCompilerDll.dll'), usbDll: '' }),
                switchWchLinkDapToRv: async () => {
                  ext7SwitchCalls++;
                  return ext7SwitchRes;
                },
                checkWCHLinkFirmware: async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' }),
                runWlinkFlash: async (_inst, opts) => {
                  ext7NativeCalls.push(opts.linkIndex);
                  return { ok: true, code: 0 };
                },
                runWlinkPower: async () => ({ ok: true, code: 0 }),
                runWlinkOp: async () => ({ ok: true, result: 6, initState: 'ok' }),
              };
            }
            if (request === '../core/chipdb') {
              return {
                chipDbRoot: () => path.join(platDir, 'components', 'WCH', 'SDK', 'default'),
                scanChipDb: () => ({ available: true }),
                chipForTemplate: () => ({ id: 6, name: 'CH32V307' }),
                guardLinkedChip: async () => undefined,
              };
            }
            if (request === './projects') return { getInstall: () => ext7Install, ProjectStore: class {} };
            if (request === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
            if (request === './taskRunner') {
              return {
                waitTaskProcess: async (task) => {
                  const args = task && task.execution && Array.isArray(task.execution.args) ? task.execution.args : [];
                  const logIdx = args.indexOf('-l');
                  if (logIdx >= 0 && args[logIdx + 1]) {
                    const joined = args.join(' ');
                    const marker = /MRVC_POWER_OFF_OK/.test(joined)
                      ? 'MRVC_POWER_OFF_OK\n'
                      : /MRVC_POWER_ON_OK/.test(joined)
                        ? 'MRVC_POWER_ON_OK\n'
                        : '';
                    if (marker) fs.writeFileSync(args[logIdx + 1], marker, 'utf8');
                  }
                  // R8-P2-3: on POSIX (no native DLL), index 1 uses OpenOCD with `adapter serial BOUND_A`
                  if (process.platform !== 'win32' && args.join(' ').includes('adapter serial BOUND_A')) return 0;
                  return ext7TaskExit;
                },
              };
            }
            return origLoadR7.apply(this, arguments);
          };
          try {
            const { resolveLinkForOperation } = require(pickerModPath5);
            const { downloadProject, flashAllWchLinksCmd } = require(flashModPath5);
            const { powerOffResetCmd } = require(powerModPath5);
            const ext7Proj = {
              projectName: 'r7-ext-flow',
              root: projR7Ext,
              buildDir: path.join(projR7Ext, 'obj'),
              hexPath: extR7Hex,
              kernel: undefined,
              template: { values: { Address: '0x08000000', Series: 'CH32V307', MCU: 'CH32V307VCT6', 'Target Path': 'obj/r7-ext-flow.hex' } },
              cproject: { configName: 'obj', targetName: 'r7-ext-flow', outputPrefix: '' },
              toolchain: () => null,
              reload: () => undefined,
            };
            const ext7Store = { active: ext7Proj, setActive: () => undefined };

            // (1) R7-P2-1: multiDevice=false, bound BOUND_A at idx1 succeeds while idx0 fails ->
            // receipt is { linkMode:'multi', deviceId:'sn:BOUND_A' } -> plain MCP routes to BOUND_A idx1!
            ext7Multi = false;
            ext7TaskExit = 1; // index 0 OpenOCD fails
            ext7Rv = [
              { index: 0, mode: 'rv', deviceId: 'sn:OTHER_B', serial: 'OTHER_B', label: '#0 WCH-Link [SN:OTHER_B]' },
              { index: 1, mode: 'rv', deviceId: 'sn:BOUND_A', serial: 'BOUND_A', label: '#1 WCH-Link [SN:BOUND_A]' },
            ];
            ext7Dap = [];
            wlinkDevices.writeWchLinkBinding(projR7Ext, { deviceId: 'sn:BOUND_A', label: '#1 WCH-Link [SN:BOUND_A]' });
            const r7BatchSum = await flashAllWchLinksCmd(ext7Store, ext7Proj);
            const r7BatchAck = flashAck.checkFlashAck(projR7Ext);
            origDevicesExport.enumerateWchLinks = async () => ({ devices: ext7Rv });
            const r7McpAfterBatch = await mcpTools.callTool('mrvc_flash', {
              root: projR7Ext,
              mrsInstallPath: fakeIde,
              openocdPath: stubOcd,
            });
            const r7McpAfterBatchJson = JSON.parse(r7McpAfterBatch.content[0].text);
            check(
              'R7-P2-1: Download-All (multiDevice=false, idx0 fail, idx1 bound OK) writes multi+deviceId receipt and MCP routes to idx1',
              Boolean(r7BatchSum) &&
                r7BatchSum.succeeded === 1 &&
                r7BatchSum.failed === 1 &&
                r7BatchAck.ok &&
                r7BatchAck.ack.plan.linkMode === 'multi' &&
                r7BatchAck.ack.plan.deviceId === 'sn:BOUND_A' &&
                r7McpAfterBatch.isError !== true &&
                r7McpAfterBatchJson.deviceId === 'sn:BOUND_A' &&
                r7McpAfterBatchJson.linkIndex === 1,
              JSON.stringify({ r7BatchSum, r7BatchAck, r7McpAfterBatchJson })
            );

            // (2) R7-P2-4: Windows multiDevice=false + sole RV probe at CH375 index 1 -> routes to real index 1 / native DLL!
            ext7Multi = false;
            ext7TaskExit = 0;
            ext7Rv = [{ index: 1, mode: 'rv', deviceId: 'sn:RV_IDX1', serial: 'RV_IDX1', label: '#1 WCH-Link [SN:RV_IDX1]' }];
            ext7Dap = [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_IDX0', serial: 'DAP_IDX0', label: '#0 WCH-Link (DAP mode) [SN:DAP_IDX0]' }];
            const r7SoleIdx1 = await resolveLinkForOperation(ext7Install, ext7Proj, { interactive: true });
            const r7SoleIdx0 = await (async () => {
              ext7Rv = [{ index: 0, mode: 'rv', deviceId: 'sn:RV_IDX0', serial: 'RV_IDX0', label: '#0 WCH-Link [SN:RV_IDX0]' }];
              return resolveLinkForOperation(ext7Install, ext7Proj, { interactive: true });
            })();
            check(
              'R7-P2-4: multiDevice=false routes sole Windows RV index>=1 via real linkIndex/nativeDll while index 0 stays legacy',
              r7SoleIdx1.ok === true &&
                (process.platform === 'win32'
                  ? r7SoleIdx1.target.multiActive === true &&
                    r7SoleIdx1.target.linkIndex === 1 &&
                    r7SoleIdx1.target.useNativeDll === true
                  : r7SoleIdx1.target.multiActive === false) &&
                r7SoleIdx0.ok === true &&
                r7SoleIdx0.target.multiActive === false,
              JSON.stringify({ r7SoleIdx1, r7SoleIdx0 })
            );

            // (3) R7-P2-2 (defaultDevice): unbound 2-probe Download via mrvc.wchlink.defaultDevice binds that deviceId in receipt
            ext7Multi = true;
            ext7Default = 'sn:DEF_B';
            wlinkDevices.clearWchLinkBinding(projR7Ext);
            fs.rmSync(flashAck.flashAckPath(projR7Ext), { force: true });
            ext7Rv = [
              { index: 0, mode: 'rv', deviceId: 'sn:OTHER_A', serial: 'OTHER_A', label: '#0 WCH-Link [SN:OTHER_A]' },
              { index: 1, mode: 'rv', deviceId: 'sn:DEF_B', serial: 'DEF_B', label: '#1 WCH-Link [SN:DEF_B]' },
            ];
            ext7Dap = [];
            await downloadProject(ext7Store, ext7Proj);
            const defAck = flashAck.checkFlashAck(projR7Ext);
            check(
              'R7-P2-2: unbound Download via workspace defaultDevice records resolved deviceId + linkMode:"multi" in receipt',
              defAck.ok && defAck.ack.plan.linkMode === 'multi' && defAck.ack.plan.deviceId === 'sn:DEF_B',
              JSON.stringify(defAck)
            );
            ext7Default = '';

            // (4) R7-nit-4: extension legacy Power-Off Reset writes linkMode:'legacy' and MCP mrvc_power_off_reset stays legacy
            ext7Multi = false;
            ext7Rv = [{ index: 0, mode: 'rv', deviceId: 'sn:RV_IDX0', serial: 'RV_IDX0', label: '#0 WCH-Link [SN:RV_IDX0]' }];
            wlinkDevices.writeWchLinkBinding(projR7Ext, { deviceId: 'sn:OFFLINE_BOUND', label: '#0 WCH-Link [SN:OFFLINE_BOUND]' });
            await powerOffResetCmd(ext7Store, { project: ext7Proj });
            const legPowAck = flashAck.checkPowerAck(projR7Ext);
            origDevicesExport.enumerateWchLinks = async () => ({
              devices: [
                { index: 0, mode: 'rv', deviceId: 'sn:P0', serial: 'P0', label: '#0 WCH-Link [SN:P0]' },
                { index: 1, mode: 'rv', deviceId: 'sn:P1', serial: 'P1', label: '#1 WCH-Link [SN:P1]' },
              ],
            });
            const mcpLegPow = await mcpTools.callTool('mrvc_power_off_reset', {
              root: projR7Ext,
              mrsInstallPath: fakeIde,
              openocdPath: stubOcd,
              delayMs: 0,
            });
            const mcpLegPowJson = JSON.parse(mcpLegPow.content[0].text);
            check(
              'R7-nit-4: extension legacy Power-Off Reset writes linkMode:"legacy" and plain MCP power tool stays legacy',
              legPowAck.ok &&
                legPowAck.ack.plan.linkMode === 'legacy' &&
                mcpLegPow.isError !== true &&
                mcpLegPowJson.ok === true &&
                mcpLegPowJson.deviceId === undefined,
              JSON.stringify({ legPowAck, mcpLegPowJson })
            );

            // (5) DAP-P2-3 + R7-nit-4: 0 RV + 2 DAP probes refuses blind switch (no Switch button, 0 switch calls),
            // while 0 RV + 1 DAP probe invokes native switch and warns on CH549
            ext7Rv = [];
            ext7Dap = [
              { index: 0, mode: 'dap', deviceId: 'sn:DAP_A', serial: 'DAP_A', label: '#0 WCH-Link (DAP mode) [SN:DAP_A]' },
              { index: 1, mode: 'dap', deviceId: 'sn:DAP_B', serial: 'DAP_B', label: '#1 WCH-Link (DAP mode) [SN:DAP_B]' },
            ];
            ext7Warn.length = 0;
            ext7SwitchCalls = 0;
            const multiDapRes = await resolveLinkForOperation(ext7Install, ext7Proj, { interactive: true, pollDelayMs: 0 });
            const multiDapWarnCount = ext7Warn.length;
            const multiDapWarn0 = ext7Warn[0];
            const multiDapSwitchCalls = ext7SwitchCalls;
            // Now test 0 RV + 1 DAP (unambiguous) -> invokes native switch and warns on CH549
            ext7Dap = [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_SOLO', serial: 'DAP_SOLO', label: '#0 WCH-Link (DAP mode) [SN:DAP_SOLO]' }];
            ext7Warn.length = 0;
            ext7SwitchCalls = 0;
            const soloCh549Res = await resolveLinkForOperation(ext7Install, ext7Proj, { interactive: true, pollDelayMs: 0 });
            check(
              'DAP-P2-3 + R7-nit-4: 0 RV + 2 DAP refuses blind switch (0 buttons/0 switch calls); 0 RV + 1 DAP invokes native switch & warns on CH549',
              multiDapRes.ok === false &&
                multiDapWarnCount === 1 &&
                /2/.test(multiDapWarn0.msg) &&
                /DAP_A/.test(multiDapWarn0.msg) &&
                /DAP_B/.test(multiDapWarn0.msg) &&
                multiDapWarn0.btns.length === 0 &&
                multiDapSwitchCalls === 0 &&
                soloCh549Res.ok === false &&
                ext7Warn.length === 2 &&
                ext7Warn[0].btns.length === 1 &&
                ext7SwitchCalls === 1 &&
                /CH549/i.test(ext7Warn[1].msg),
              JSON.stringify({ multiDapRes, multiDapWarn0, multiDapSwitchCalls, soloCh549Res, ext7Warn, ext7SwitchCalls })
            );
          } finally {
            Module._load = origLoadR7;
            for (const p of [flashModPath5, pickerModPath5, powerModPath5]) delete require.cache[p];
          }
        }

        // 13g. R7-nit-4: compile & invoke ListUsbDapParents() C# code from buildPsEnumWchLinksScript on real Windows PS 5.1
        if (process.platform === 'win32' && fs.existsSync(wlink.POWERSHELL_X64)) {
          const fullPs = wlinkDevices.buildPsEnumWchLinksScript('C:\\Windows\\System32', 'WCHLinkDll64.dll');
          const mCs = /\$code = @'\n([\s\S]*?)\n'@;/.exec(fullPs);
          const csSnippet = mCs ? mCs[1] : '';
          const probePs1 = path.join(SCRATCH, 'ps-dap-compile-probe.ps1');
          // the complete enumeration script is only ever executed against the
          // real WCH DLL — the same probe also runs it through PowerShell's own
          // parser, so a syntax slip cannot ship untested
          const fullPsPath = path.join(SCRATCH, 'ps-enum-full.ps1');
          fs.writeFileSync(fullPsPath, `\uFEFF${fullPs}`, 'utf8');
          fs.writeFileSync(
            probePs1,
            `\uFEFF$code = @'\n${csSnippet}\n'@;\nAdd-Type -TypeDefinition $code;\n$arr = [WchEnum]::ListUsbDapParents();\nWrite-Output ("PS_DAP_OK=" + $arr.Length);\n` +
              `$tokens = $null; $errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${fullPsPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errs); Write-Output ("PS_ENUM_PARSE_ERRORS=" + $errs.Count); foreach ($e in $errs) { Write-Output $e.Message }\n`,
            'utf8'
          );
          const { execFileSync } = require('child_process');
          const psOut = execFileSync(
            wlink.POWERSHELL_X64,
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', probePs1],
            { encoding: 'utf8', timeout: 15000 }
          );
          check(
            'R7-nit-4 win: buildPsEnumWchLinksScript C# compiles under PowerShell 5.1 and invokes ListUsbDapParents()',
            /PS_DAP_OK=\d+/.test(psOut),
            psOut.trim()
          );
          check(
            'review-P2 core win: the complete enumeration PowerShell script parses without syntax errors',
            /PS_ENUM_PARSE_ERRORS=0\b/.test(psOut),
            psOut.trim()
          );
        }

        // 13h. R8 P3-2: duplicate USB serials demoted to loc: refuse bare-serial matching
        const dupBareMatch = wlinkDevices.matchesDeviceId(dupRaw.devices[0], 'DUP_S');
        const dupBareResolve = wlinkDevices.resolveTargetWchLink(dupRaw.devices, { explicitDeviceId: 'DUP_S' });
        const uniqueBareMatch = wlinkDevices.matchesDeviceId(
          { deviceId: 'sn:UNIQUE01', serial: 'UNIQUE01', location: '1-3' },
          'UNIQUE01'
        );
        check(
          'R8 P3-2: bare serial does NOT match duplicate-serial probes demoted to loc: (still matches unique sn:)',
          dupBareMatch === false &&
            dupBareResolve.ok === false &&
            dupBareResolve.reason === 'not-found' &&
            uniqueBareMatch === true,
          JSON.stringify({ dupBareMatch, dupBareResolve, uniqueBareMatch })
        );

        // 13i. R8 P3-3: { deviceId, multiDevice: false } rejected BEFORE unverified receipt gate
        const projNoReceiptConflict = makeR2Proj('r8-conflict-pregate');
        const preGateFlash = await mcpTools.callTool('mrvc_flash', {
          root: projNoReceiptConflict,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:ANY_A',
          multiDevice: false,
        });
        const preGateFlashJson = JSON.parse(preGateFlash.content[0].text);
        const preGatePow = await mcpTools.callTool('mrvc_power_off_reset', {
          root: projNoReceiptConflict,
          mrsInstallPath: fakeIde,
          openocdPath: stubOcd,
          deviceId: 'sn:ANY_A',
          multiDevice: false,
        });
        const preGatePowJson = JSON.parse(preGatePow.content[0].text);
        check(
          'R8 P3-3: conflicting { deviceId, multiDevice: false } fails with conflicting-args before receipt gates',
          preGateFlash.isError === true &&
            preGateFlashJson.reason === 'conflicting-args' &&
            preGateFlashJson.needsUserConfirmation === undefined &&
            preGatePow.isError === true &&
            preGatePowJson.reason === 'conflicting-args',
          JSON.stringify({ preGateFlashJson, preGatePowJson })
        );

        // 13j. R8 P3-1: wantsMultiLinkInArgs aligns lock granularity with receipt linkMode/deviceId
        // (1) Unbound project with linkMode:'multi' receipt uses per-device lock -> NOT blocked by another probe's lock!
        const otherDevLock = linkLock.tryAcquireLinkLock({ owner: 'other-proc', deviceId: 'sn:BUSY_OTHER' });
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [{ index: 1, mode: 'rv', deviceId: 'sn:SOLO_IDX1', serial: 'SOLO_IDX1', label: '#1 WCH-Link [SN:SOLO_IDX1]' }],
        });
        let concurrentMultiOk = false;
        try {
          const resWhileOtherLocked = await mcpTools.callTool('mrvc_flash', {
            root: projR7Unbound,
            mrsInstallPath: fakeIde,
            openocdPath: stubOcd,
          });
          const resWhileOtherLockedJson = JSON.parse(resWhileOtherLocked.content[0].text);
          concurrentMultiOk =
            otherDevLock.acquired === true &&
            resWhileOtherLocked.isError !== true &&
            resWhileOtherLockedJson.ok === true &&
            resWhileOtherLockedJson.deviceId === 'sn:SOLO_IDX1';
        } finally {
          if (otherDevLock.acquired) otherDevLock.handle.release();
        }
        // (2) Bound project with linkMode:'legacy' receipt queues on serializeHardware (two concurrent calls both succeed)
        const projR8LegQ1 = makeR2Proj('r8-leg-q1');
        const projR8LegQ2 = makeR2Proj('r8-leg-q2');
        for (const pr of [projR8LegQ1, projR8LegQ2]) {
          const nm = path.basename(pr);
          wlinkDevices.writeWchLinkBinding(pr, { deviceId: 'sn:STALE_BIND', label: '#0 WCH-Link [SN:STALE_BIND]' });
          const lp = flash.buildFlashPlan({
            buildDir: path.join(pr, 'obj'),
            address: '0x08000000',
            verify: true,
            reset: true,
            boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            firmware: path.join(pr, 'obj', `${nm}.hex`),
            eraseAll: false,
            banks: 1,
          });
          flashAck.writeFlashAck(
            pr,
            flashAck.fingerprintFlashPlan({
              scriptText: lp.scriptText,
              firmware: path.join(pr, 'obj', `${nm}.hex`),
              boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
              openocdExe: stubOcd,
              address: '0x08000000',
              verify: true,
              reset: true,
              eraseAll: false,
              banks: 1,
              powerOn: null,
              linkMode: 'legacy',
            })
          );
        }
        const [legQ1, legQ2] = await Promise.all([
          mcpTools.callTool('mrvc_flash', { root: projR8LegQ1, mrsInstallPath: fakeIde, openocdPath: stubOcd }),
          mcpTools.callTool('mrvc_flash', { root: projR8LegQ2, mrsInstallPath: fakeIde, openocdPath: stubOcd }),
        ]);
        check(
          'R8 P3-1: wantsMultiLinkInArgs uses per-device lock for unbound multi receipt and queues legacy receipt on serializeHardware',
          concurrentMultiOk && legQ1.isError !== true && legQ2.isError !== true,
          JSON.stringify({ concurrentMultiOk, legQ1Ok: !legQ1.isError, legQ2Ok: !legQ2.isError })
        );
      }

      // 14. Native DAP -> RV mode switch (MRS CommunicationLib McuCompiler_SetDeviceToRV_DAP)
      {
        const swScript = wlink.buildPsSwitchDapToRvScript({ dir: 'C:\\MRS\\CommLib', mcuDll: 'C:\\MRS\\CommLib\\McuCompilerDll.dll', usbDll: '' });
        check(
          'dap-switch win: buildPsSwitchDapToRvScript binds DAP APIs, guards ver<=10 before switch, and blocks CH549 linkId 0|1',
          swScript.includes('McuCompiler_OpenDevice_DAP') &&
            swScript.includes('McuCompiler_GetDeviceVersion_DAP') &&
            swScript.includes('McuCompiler_SetDeviceToRV_DAP') &&
            swScript.includes('McuCompiler_CloseDevice_DAP') &&
            swScript.includes('$ver -le 10') &&
            swScript.includes('$linkId -eq 0 -or $linkId -eq 1')
        );
        if (process.platform === 'win32' && fs.existsSync(wlink.POWERSHELL_X64)) {
          const mSw = /\$code = @'\n([\s\S]*?)\n'@;/.exec(swScript);
          const swCs = mSw ? mSw[1] : '';
          const swProbePs1 = path.join(SCRATCH, 'ps-dap-switch-compile.ps1');
          fs.writeFileSync(
            swProbePs1,
            `\uFEFF$code = @'\n${swCs}\n'@;\nAdd-Type -TypeDefinition $code;\nWrite-Output 'SW_CS_OK';\n`,
            'utf8'
          );
          const { execFileSync } = require('child_process');
          const swOut = execFileSync(
            wlink.POWERSHELL_X64,
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', swProbePs1],
            { encoding: 'utf8', timeout: 15000 }
          );
          check('dap-switch win: switchDapToRv C# P/Invoke compiles cleanly under PowerShell 5.1', /SW_CS_OK/.test(swOut), swOut.trim());
        }
        // POSIX koffi FFI path: LinkE switch OK, CH549 refused, already-RV no-op, open fail
        const fakePosixRoot = path.join(SCRATCH, 'fake-posix-mrs');
        const fakeCommDir = path.join(fakePosixRoot, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
        fs.mkdirSync(fakeCommDir, { recursive: true });
        fs.writeFileSync(path.join(fakeCommDir, 'libmcuupdate.so'), 'stub');
        const fakePosixInstall = { kind: 'ide', root: fakePosixRoot, resourcesDir: fakePosixRoot };
        const makeFakeKoffi = (cfg) => ({
          load: () => ({
            func: (name) => {
              if (name === 'McuCompiler_OpenDevice_DAP') return () => cfg.openRc;
              if (name === 'McuCompiler_CloseDevice_DAP') return () => { cfg.closedDap = (cfg.closedDap || 0) + 1; return 0; };
              if (name === 'McuCompiler_CloseDevice') return () => { cfg.closedRv = (cfg.closedRv || 0) + 1; return 0; };
              if (name === 'McuCompiler_GetDeviceVersion_DAP') {
                return (b1, b2) => {
                  b1.writeInt32LE(cfg.linkId, 0);
                  b2.writeInt32LE(cfg.mode, 0);
                  return cfg.ver;
                };
              }
              if (name === 'McuCompiler_SetDeviceToRV_DAP') return () => { cfg.switchedCalls = (cfg.switchedCalls || 0) + 1; return cfg.switchRc; };
              throw new Error('unexpected func ' + name);
            },
          }),
        });
        const cLinkE = { openRc: 0, linkId: 18, mode: 1, ver: 28, switchRc: 0 };
        const rLinkE = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cLinkE) });
        const cCh549 = { openRc: 0, linkId: 1, mode: 1, ver: 20, switchRc: 0 };
        const rCh549 = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cCh549) });
        const cCh549Zero = { openRc: 0, linkId: 0, mode: 1, ver: 20, switchRc: 0 };
        const rCh549Zero = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cCh549Zero) });
        const cVerFail = { openRc: 0, linkId: 0, mode: 0, ver: -1, switchRc: 0 };
        const rVerFail = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cVerFail) });
        const cVerBoundary = { openRc: 0, linkId: 0, mode: 0, ver: 10, switchRc: 0 };
        const rVerBoundary = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cVerBoundary) });
        const cAlreadyRv = { openRc: 0, linkId: 2, mode: 0, ver: 28, switchRc: 0 };
        const rAlreadyRv = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cAlreadyRv) });
        const cOpenFail = { openRc: -1, linkId: 0, mode: 0, ver: 0, switchRc: 0 };
        const rOpenFail = await wlink.switchWchLinkDapToRv(fakePosixInstall, { platform: 'linux', koffiModule: makeFakeKoffi(cOpenFail) });
        check(
          'dap-switch posix: LinkE switches, CH549 (0|1) refused, ver<=10 fails without SetDeviceToRV/linkId, already-RV skips, open fail reports error',
          rLinkE.ok === true &&
            rLinkE.switched === true &&
            rLinkE.linkName === 'WCH-LinkE' &&
            cLinkE.switchedCalls === 1 &&
            cLinkE.closedDap === 1 &&
            rCh549.ok === false &&
            rCh549.unsupportedCh549 === true &&
            !cCh549.switchedCalls &&
            cCh549.closedDap === 1 &&
            rCh549Zero.ok === false &&
            rCh549Zero.unsupportedCh549 === true &&
            rCh549Zero.linkId === 0 &&
            !cCh549Zero.switchedCalls &&
            cCh549Zero.closedDap === 1 &&
            rVerFail.ok === false &&
            rVerFail.code === -1 &&
            rVerFail.linkId === undefined &&
            rVerFail.linkName === undefined &&
            /GetDeviceVersion_DAP failed/.test(rVerFail.error || '') &&
            !cVerFail.switchedCalls &&
            cVerFail.closedDap === 1 &&
            rVerBoundary.ok === false &&
            rVerBoundary.code === 10 &&
            rVerBoundary.linkId === undefined &&
            !cVerBoundary.switchedCalls &&
            cVerBoundary.closedDap === 1 &&
            rAlreadyRv.ok === true &&
            rAlreadyRv.switched === false &&
            !cAlreadyRv.switchedCalls &&
            rOpenFail.ok === false &&
            rOpenFail.code === -1,
          JSON.stringify({ rLinkE, rCh549, rCh549Zero, rVerFail, rVerBoundary, rAlreadyRv, rOpenFail })
        );
      }

      // 15. Review follow-up batch: C-5, C-3, M-4, C-6, parentIsWchLink PID check, M-3 (MCP & ext batch cancel)
      {
        // 15a. C-5: buildPsFlashScript checks Opt33VOut(1) / Opt50VOut(1) return value and compiles cleanly in PS 5.1
        const ps33 = wlink.buildPsFlashScript(
          { dir: 'C:\\MRS\\CommLib', mcuDll: 'C:\\MRS\\CommLib\\McuCompilerDll.dll', usbDll: '' },
          {
            chipId: 6,
            clkSpeed: 1,
            dbgMode: 0,
            address: 0x08000000,
            firmwarePath: 'C:\\proj\\obj\\app.hex',
            erase: true,
            program: true,
            verify: true,
            reset: true,
            powerOn: '3v3',
            linkIndex: 1,
          }
        );
        const ps50 = wlink.buildPsFlashScript(
          { dir: 'C:\\MRS\\CommLib', mcuDll: 'C:\\MRS\\CommLib\\McuCompilerDll.dll', usbDll: '' },
          {
            chipId: 6,
            clkSpeed: 1,
            dbgMode: 0,
            address: 0x08000000,
            firmwarePath: 'C:\\proj\\obj\\app.hex',
            erase: true,
            program: true,
            verify: true,
            reset: true,
            powerOn: '5v',
            linkIndex: 1,
          }
        );
        let ps33ParseOk = true;
        if (process.platform === 'win32' && fs.existsSync(wlink.POWERSHELL_X64)) {
          const psFile = path.join(SCRATCH, 'c5-flash-syntax.ps1');
          fs.writeFileSync(psFile, '\uFEFF' + ps33, 'utf8');
          const { execFileSync } = require('child_process');
          const chk = execFileSync(
            wlink.POWERSHELL_X64,
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `$errs = $null; [void][System.Management.Automation.PSParser]::Tokenize((Get-Content -Raw -LiteralPath '${psFile.replace(/'/g, "''")}'), [ref]$errs); Write-Output ('ERR=' + $errs.Count)`,
            ],
            { encoding: 'utf8', timeout: 15000 }
          );
          ps33ParseOk = /ERR=0/.test(chk);
        }
        check(
          'C-5: buildPsFlashScript checks Opt33VOut(1)/Opt50VOut(1) return code and parses cleanly in PS 5.1',
          ps33.includes('$pwr = [McuLink]::Opt33VOut(1);') &&
            ps33.includes('if ($pwr -ne 0)') &&
            ps33.includes('McuCompiler_Opt33VOut(1) failed: ') &&
            ps50.includes('$pwr = [McuLink]::Opt50VOut(1);') &&
            ps50.includes('McuCompiler_Opt50VOut(1) failed: ') &&
            ps33ParseOk,
          JSON.stringify({ ps33ParseOk })
        );

        // 15b. C-6: POSIX sdiPrint binds MRSFunc_FlashOperationExB with uint address (4th param)
        let capturedFlashSig = null;
        const fakePosixRootC6 = path.join(SCRATCH, 'fake-posix-c6');
        const fakeCommDirC6 = path.join(fakePosixRootC6, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
        fs.mkdirSync(fakeCommDirC6, { recursive: true });
        fs.writeFileSync(path.join(fakeCommDirC6, 'libmcuupdate.so'), 'stub');
        const c6Res = await wlink.runWlinkOpPosix(
          { kind: 'ide', root: fakePosixRootC6, resourcesDir: fakePosixRootC6 },
          'sdiPrint',
          { chipId: 6, clkSpeed: 1, dbgMode: 0, flashAddress: 0x80000000, flashPath: '/tmp/a.hex' },
          {
            load: () => ({
              func: (name, _ret, argTypes) => {
                if (name === 'MRSFunc_FlashOperationExB') capturedFlashSig = argTypes;
                return () => 0;
              },
            }),
          },
          'linux'
        );
        check(
          'C-6: POSIX sdiPrint binds MRSFunc_FlashOperationExB address parameter as uint',
          c6Res.ok === true &&
            Array.isArray(capturedFlashSig) &&
            capturedFlashSig[3] === 'uint',
          JSON.stringify({ c6Res, capturedFlashSig })
        );

        // 15c. parentIsWchLink PID check: single-interface WCH-Link under a WCH USB Hub (1a86:8091) is kept (not dropped as hub PID)
        const wchHubParsed = wlinkDevices.parseWindowsEnumWithDap(
          JSON.stringify({
            devices: [
              {
                index: 0,
                deviceName: '\\\\?\\usb#vid_1a86&pid_8010#5&1234&0&1#{a5dcbf10-6530-11d2-901f-00c04fb951ed}',
                parentId: 'USB\\VID_1A86&PID_8091\\HUB00001',
                locPath: 'PCIROOT(0)#USB(1)',
                locInfo: 'Port_#0001.Hub_#0001',
              },
            ],
            dapDevices: [],
          })
        );
        check(
          'parentIsWchLink PID: WCH-Link under a WCH USB hub (1a86:8091) is kept and does NOT inherit hub serial/location',
          wchHubParsed.devices.length === 1 &&
            wchHubParsed.devices[0].index === 0 &&
            wchHubParsed.devices[0].deviceId === 'idx:0' &&
            wchHubParsed.devices[0].serial === undefined &&
            wchHubParsed.devices[0].location === undefined,
          JSON.stringify(wchHubParsed)
        );

        // 15d. C-3: linkLock projectRoot canonicalizes via realpathSync.native (junction/symlink alias matches real projectRoot)
        const c3TmpBase = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mrvc-c3-'));
        const realProjDir = path.join(c3TmpBase, 'real-proj');
        const linkProjDir = path.join(c3TmpBase, 'junction-proj');
        fs.mkdirSync(realProjDir, { recursive: true });
        try {
          fs.symlinkSync(realProjDir, linkProjDir, process.platform === 'win32' ? 'junction' : 'dir');
          const c3Lock = linkLock.tryAcquireLinkLock({ owner: 'test:c3', deviceId: 'sn:C3DEV', projectRoot: linkProjDir });
          try {
            const probeViaReal = linkLock.probeLinkLock({ projectRoot: realProjDir });
            const probeViaOther = linkLock.probeLinkLock({ projectRoot: path.join(c3TmpBase, 'unrelated') });
            check(
              'C-3: linkLock projectRoot matches across junction/symlink alias via realpathSync.native',
              c3Lock.acquired === true && probeViaReal.held === true && probeViaOther.held === false,
              JSON.stringify({ probeViaReal, probeViaOther })
            );
          } finally {
            if (c3Lock.acquired) c3Lock.handle.release();
          }
        } finally {
          fs.rmSync(c3TmpBase, { recursive: true, force: true });
        }

        // 15e. M-4: standalone toolchain with wchlink-target.json queues on serializeHardware instead of failing lock-busy
        const fakeStandalone = path.join(SCRATCH, 'fake-standalone-m4');
        const saBin = path.join(fakeStandalone, 'OpenOCD', 'OpenOCD', 'bin');
        const saTcBin = path.join(fakeStandalone, 'Toolchain', 'RISC-V Embedded GCC12', 'bin');
        fs.mkdirSync(saBin, { recursive: true });
        fs.mkdirSync(saTcBin, { recursive: true });
        fs.writeFileSync(
          path.join(fakeStandalone, 'Toolchain', 'sub_manifest.json'),
          JSON.stringify({
            details: [{ name: 'GCC12', type: 'RISC-V', path: './RISC-V Embedded GCC12', compiler_c_executable: { folder: './bin', name: 'riscv-wch-elf-gcc' } }],
          })
        );
        fs.writeFileSync(path.join(saTcBin, process.platform === 'win32' ? 'riscv-wch-elf-gcc.exe' : 'riscv-wch-elf-gcc'), '');
        fs.writeFileSync(path.join(saBin, 'wch-riscv.cfg'), '# stub');
        fs.writeFileSync(path.join(saBin, process.platform === 'win32' ? 'openocd.exe' : 'openocd'), 'stub');
        const projM4A = makeR2Proj('m4-sa-a');
        const projM4B = makeR2Proj('m4-sa-b');
        for (const pr of [projM4A, projM4B]) {
          const nm = path.basename(pr);
          wlinkDevices.writeWchLinkBinding(pr, { deviceId: 'sn:STALE_SA', label: '#0 WCH-Link [SN:STALE_SA]' });
          const lp = flash.buildFlashPlan({
            buildDir: path.join(pr, 'obj'),
            address: '0x08000000',
            verify: true,
            reset: true,
            boardCfg: path.join(saBin, 'wch-riscv.cfg'),
            firmware: path.join(pr, 'obj', `${nm}.hex`),
            eraseAll: false,
            banks: 1,
          });
          flashAck.writeFlashAck(
            pr,
            flashAck.fingerprintFlashPlan({
              scriptText: lp.scriptText,
              firmware: path.join(pr, 'obj', `${nm}.hex`),
              boardCfg: path.join(saBin, 'wch-riscv.cfg'),
              openocdExe: stubOcd,
              address: '0x08000000',
              verify: true,
              reset: true,
              eraseAll: false,
              banks: 1,
              powerOn: null,
            })
          );
        }
        const [m4A, m4B] = await Promise.all([
          mcpTools.callTool('mrvc_flash', { root: projM4A, mrsInstallPath: fakeStandalone, openocdPath: stubOcd }),
          mcpTools.callTool('mrvc_flash', { root: projM4B, mrsInstallPath: fakeStandalone, openocdPath: stubOcd }),
        ]);
        check(
          'M-4: standalone toolchain with wchlink-target.json queues via serializeHardware (both concurrent calls succeed)',
          m4A.isError !== true && m4B.isError !== true,
          JSON.stringify({ m4A: m4A.content[0].text, m4B: m4B.content[0].text })
        );

        // 15f. M-3 (MCP): mrvc_flash_all_wchlinks cancelled mid-flash marks active probe 'cancelled' (cancelledCount=1) and unstarted 'skipped' (skipped=1)
        const projM3 = makeR2Proj('m3-batch-cancel');
        origDevicesExport.enumerateWchLinks = async () => ({
          devices: [
            { index: 0, mode: 'rv', deviceId: 'sn:M3_OK', serial: 'M3_OK', label: '#0 WCH-Link [SN:M3_OK]' },
            { index: 1, mode: 'rv', deviceId: 'sn:M3_ACTIVE', serial: 'M3_ACTIVE', label: '#1 WCH-Link [SN:M3_ACTIVE]' },
            { index: 2, mode: 'rv', deviceId: 'sn:M3_WAITING', serial: 'M3_WAITING', label: '#2 WCH-Link [SN:M3_WAITING]' },
          ],
          dapDevices: [],
        });
        const m3Ac = new AbortController();
        const prevNativeFlashM3 = origWlinkExport.runWlinkFlash;
        const prevSpawnM3 = cpMod.spawn;
        origWlinkExport.runWlinkFlash = async (_ins, opts) => {
          if (opts.linkIndex === 1) {
            m3Ac.abort();
            return { ok: false, cancelled: true, error: 'operation cancelled' };
          }
          return { ok: true, code: 0 };
        };
        // R8-P2-3 / R10-P2-2: on POSIX, OpenOCD carries `adapter serial M3_ACTIVE` ->
        // abort synchronously inside spawn BEFORE fake OpenOCD's nextTick(close),
        // exercising runProcess's post-addEventListener `if (signal?.aborted) onAbort()`.
        cpMod.spawn = function (cmd, spawnArgs, opts) {
          if (process.platform !== 'win32' && Array.isArray(spawnArgs) && spawnArgs.join(' ').includes('adapter serial M3_ACTIVE')) {
            m3Ac.abort();
          }
          return prevSpawnM3.apply(this, arguments);
        };
        mockOpenOcdKills = 0;
        let m3McpJson;
        try {
          const m3McpRes = await mcpTools.callTool(
            'mrvc_flash_all_wchlinks',
            { root: projM3, mrsInstallPath: fakeIde, openocdPath: stubOcd, force: true },
            { signal: m3Ac.signal }
          );
          m3McpJson = JSON.parse(m3McpRes.content[0].text);
        } finally {
          origWlinkExport.runWlinkFlash = prevNativeFlashM3;
          cpMod.spawn = prevSpawnM3;
        }
        check(
          'M-3 MCP / R12-nit-3: mrvc_flash_all_wchlinks distinguishes mid-flash cancelled (cancelledCount=1) from unstarted skipped (skipped=1) and kills POSIX child',
          m3McpJson.ok === false &&
            m3McpJson.cancelled === true &&
            m3McpJson.succeeded === 1 &&
            m3McpJson.cancelledCount === 1 &&
            m3McpJson.skipped === 1 &&
            m3McpJson.results[0].status === 'ok' &&
            m3McpJson.results[1].status === 'cancelled' &&
            m3McpJson.results[2].status === 'skipped' &&
            (process.platform === 'win32' || mockOpenOcdKills >= 1),
          JSON.stringify({ m3McpJson, mockOpenOcdKills })
        );

        // 15g. M-3 (Extension): flashAllWchLinksCmd cancelled mid-flash marks active probe 'cancelled' and remaining 'skipped'
        {
          const Module = require('module');
          const origLoadM3 = Module._load;
          const projM3Ext = makeR2Proj('m3-ext-cancel');
          const m3ExtHex = path.join(projM3Ext, 'obj', 'm3-ext-cancel.hex');
          const m3Lines = [];
          const m3Warns = [];
          const cancelToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) };
          const m3Vscode = {
            ConfigurationTarget: { Global: 1 },
            ProgressLocation: { Notification: 15 },
            TaskRevealKind: { Always: 1, Never: 3 },
            TaskPanelKind: { Dedicated: 2 },
            Task: class Task {
              constructor(def, name, src, exec) {
                this.definition = def;
                this.name = name;
                this.source = src;
                this.execution = exec;
              }
            },
            ProcessExecution: class ProcessExecution {
              constructor(exe, args, opts) {
                this.exe = exe;
                this.args = args;
                this.options = opts;
              }
            },
            workspace: {
              getConfiguration: () => ({
                get: (k, d) => {
                  if (k === 'wchlink.multiDevice') return true;
                  if (k === 'flash.resetMode') return 'nrst';
                  if (k === 'flash.verify' || k === 'flash.reset') return true;
                  if (k === 'openocd.path') return stubOcd;
                  return d;
                },
                update: async () => undefined,
              }),
            },
            window: {
              createOutputChannel: () => ({ clear: () => undefined, appendLine: (l) => m3Lines.push(l), show: () => undefined }),
              withProgress: async (_opts, fn) => fn({ report: () => undefined }, cancelToken),
              showErrorMessage: () => Promise.resolve(undefined),
              showWarningMessage: async (msg) => {
                m3Warns.push(msg);
                return undefined;
              },
              showInformationMessage: async () => undefined,
            },
          };
          const fPathM3 = require.resolve('../out/vscode/flash.js');
          const pPathM3 = require.resolve('../out/vscode/wlinkPicker.js');
          const pcPathM3 = require.resolve('../out/vscode/powerCycle.js');
          for (const p of [fPathM3, pPathM3, pcPathM3]) delete require.cache[p];
          Module._load = function (request, parent, isMain) {
            if (request === 'vscode') return m3Vscode;
            if (request === '../core/wlinkDevices') {
              return {
                ...wlinkDevices,
                enumerateWchLinks: async () => ({
                  devices: [
                    { index: 0, mode: 'rv', deviceId: 'sn:EX_OK', serial: 'EX_OK', label: '#0 WCH-Link [SN:EX_OK]' },
                    { index: 1, mode: 'rv', deviceId: 'sn:EX_CANCEL', serial: 'EX_CANCEL', label: '#1 WCH-Link [SN:EX_CANCEL]' },
                    { index: 2, mode: 'rv', deviceId: 'sn:EX_SKIP', serial: 'EX_SKIP', label: '#2 WCH-Link [SN:EX_SKIP]' },
                  ],
                  dapDevices: [],
                }),
              };
            }
            if (request === '../core/wlink') {
              return {
                ...wlink,
                checkWCHLinkFirmware: async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' }),
                runWlinkFlash: async (_ins, opts) => {
                  if (opts.linkIndex === 1) {
                    cancelToken.isCancellationRequested = true;
                    return { ok: false, cancelled: true, error: 'operation cancelled' };
                  }
                  return { ok: true, code: 0 };
                },
                runWlinkOp: async () => ({ ok: true, result: 6, initState: 'ok' }),
              };
            }
            if (request === '../core/chipdb') {
              return {
                chipDbRoot: () => path.join(platDir, 'components', 'WCH', 'SDK', 'default'),
                scanChipDb: () => ({ available: true }),
                chipForTemplate: () => ({ id: 6, name: 'CH32V307' }),
                guardLinkedChip: async () => undefined,
              };
            }
            if (request === './projects') {
              return {
                getInstall: () => ({
                  kind: 'ide',
                  root: fakeIde,
                  resourcesDir: platDir,
                  openocdExe: stubOcd,
                  openocdCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  linkUtilityExe: path.join(SCRATCH, 'WCH-LinkUtility.exe'),
                }),
                ProjectStore: class {
                  static key(r) {
                    return path.resolve(r).toLowerCase();
                  }
                },
              };
            }
            if (request === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
            if (request === './taskRunner') {
              return {
                waitTaskProcess: async (task) => {
                  const args = task && task.execution && Array.isArray(task.execution.args) ? task.execution.args : [];
                  // R8-P2-3: POSIX OpenOCD path carries `adapter serial EX_CANCEL`
                  if (process.platform !== 'win32' && args.join(' ').includes('adapter serial EX_CANCEL')) {
                    cancelToken.isCancellationRequested = true;
                    return 1;
                  }
                  return 0;
                },
              };
            }
            return origLoadM3.apply(this, arguments);
          };
          try {
            const { flashAllWchLinksCmd } = require(fPathM3);
            const m3Proj = {
              projectName: 'm3-ext-cancel',
              root: projM3Ext,
              buildDir: path.join(projM3Ext, 'obj'),
              hexPath: m3ExtHex,
              kernel: undefined,
              template: { values: { Address: '0x08000000', Series: 'CH32V307', MCU: 'CH32V307VCT6', 'Target Path': 'obj/m3-ext-cancel.hex' } },
              cproject: { configName: 'obj', targetName: 'm3-ext-cancel', outputPrefix: '' },
              toolchain: () => null,
              reload: () => undefined,
            };
            const extSum = await flashAllWchLinksCmd({ active: m3Proj, setActive: () => undefined }, m3Proj);
            check(
              'M-3 Extension: flashAllWchLinksCmd distinguishes cancelled (cancelledCount=1) from skipped (skipped=1)',
              Boolean(extSum) &&
                extSum.cancelled === true &&
                extSum.succeeded === 1 &&
                extSum.cancelledCount === 1 &&
                extSum.skipped === 1 &&
                extSum.outcomes[0].status === 'ok' &&
                extSum.outcomes[1].status === 'cancelled' &&
                extSum.outcomes[2].status === 'skipped' &&
                m3Lines.some((l) => l.startsWith('[CANCEL]') && l.includes('EX_CANCEL')) &&
                m3Lines.some((l) => l.startsWith('[SKIP]') && l.includes('EX_SKIP')) &&
                m3Warns.length === 1,
              JSON.stringify({ extSum, m3Lines, m3Warns })
            );
          } finally {
            Module._load = origLoadM3;
            for (const p of [fPathM3, pPathM3, pcPathM3]) delete require.cache[p];
          }
        }
      }

      // 16. Round 8 review fixes (R8-P1-1, R8-P2-1/4/5/6/7, R8-P3-1/2/3/4/5/6/7/11/13)
      {
        const osMod = require('os');

        // 16a. R8-P1-1: linkLock transient EPERM followed by EEXIST must NOT infinite-loop
        {
          const p1LockPath = path.join(SCRATCH, 'r8-p1-1.lock');
          const holder = linkLock.tryAcquireLinkLock({ lockPath: p1LockPath, owner: 'r8-holder' });
          const origOpenSync = fs.openSync;
          let openCalls = 0;
          fs.openSync = function (p, flags, mode) {
            if (p === p1LockPath && flags === 'wx') {
              openCalls++;
              if (openCalls === 1) {
                const err = new Error('simulated transient EPERM');
                err.code = 'EPERM';
                throw err;
              }
              if (openCalls > 15) {
                const err = new Error('spin-guard triggered');
                err.code = 'EIO';
                throw err;
              }
            }
            return origOpenSync.apply(this, arguments);
          };
          let r8LockRes;
          try {
            r8LockRes = linkLock.tryAcquireLinkLock({ lockPath: p1LockPath, owner: 'r8-contender' });
          } finally {
            fs.openSync = origOpenSync;
            if (holder.acquired) holder.handle.release();
          }
          check(
            'R8-P1-1: linkLock transient EPERM followed by EEXIST settles cleanly as held without spinning',
            holder.acquired === true &&
              r8LockRes.acquired === false &&
              r8LockRes.reason === 'held' &&
              r8LockRes.owner === 'r8-holder' &&
              openCalls === 2,
            JSON.stringify({ r8LockRes, openCalls })
          );
        }

        // 16b. R8-P3-1: All 6 PS script builders set UTF-8 OutputEncoding + PS 5.1 encodes \u4E57 (GBK 0x5C trail byte) cleanly
        {
          const dummyComm = { dir: 'C:\\MRS\\CommLib', mcuDll: 'C:\\MRS\\CommLib\\McuCompilerDll.dll', usbDll: '' };
          const allPs = [
            wlinkDevices.buildPsEnumWchLinksScript('C:\\MRS\\CommLib', 'WCHLinkDll.dll'),
            wlink.buildPsScript(dummyComm, 'queryRpt', { chipId: 6, clkSpeed: 1, dbgMode: 0 }),
            wlink.buildPsFirmwareCheckScript(dummyComm, 'C:\\MRS\\wchlink.wcfg'),
            wlink.buildPsFlashScript(dummyComm, {
              chipId: 6, clkSpeed: 1, dbgMode: 0, address: 0x08000000, firmwarePath: 'C:\\a.hex',
              erase: true, program: true, verify: true, reset: true, linkIndex: 1,
            }),
            wlink.buildPsPowerScript(dummyComm, { voltage: '3v3', state: 'off', linkIndex: 1 }),
            wlink.buildPsSwitchDapToRvScript(dummyComm),
          ];
          const allHaveUtf8 = allPs.every((s) => s.includes('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)'));
          check('R8-P3-1: all 6 PS script builders enforce UTF-8 OutputEncoding', allHaveUtf8, JSON.stringify({ allHaveUtf8 }));
          if (process.platform === 'win32' && fs.existsSync(wlink.POWERSHELL_X64)) {
            const encPs = path.join(SCRATCH, 'r8-p3-1-utf8.ps1');
            fs.writeFileSync(
              encPs,
              '\uFEFF$ErrorActionPreference=\'Stop\'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);\n' +
                '[ordered]@{ friendlyName = ("USB " + [char]0x4E58 + [char]0x4E57 + " (COM5)") } | ConvertTo-Json -Compress | Write-Output;\n',
              'utf8'
            );
            const encRes = await wlink.execFileCancellable(
              wlink.POWERSHELL_X64,
              ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', encPs],
              { timeout: 15000 }
            );
            const parsedUtf8 = JSON.parse(encRes.stdout.trim());
            check(
              'R8-P3-1 (win32): PS 5.1 round-trips GBK 0x5C trail-byte chars in JSON',
              parsedUtf8.friendlyName === 'USB \u4E58\u4E57 (COM5)',
              JSON.stringify(parsedUtf8)
            );
          } else {
            console.log('SKIP: R8-P3-1 (win32) PS 5.1 UTF-8 JSON round-trip requires Windows PowerShell');
          }
        }

        // 16c. R8-P3-3: readWchLinkBinding refuses volatile idx:0 bindings on disk
        {
          const projIdxRead = makeR2Proj('r8-idx-read');
          const mrvcDir = path.join(projIdxRead, '.vscode', 'mrvc');
          fs.mkdirSync(mrvcDir, { recursive: true });
          fs.writeFileSync(
            path.join(mrvcDir, 'wchlink-target.json'),
            JSON.stringify({ version: 1, deviceId: 'idx:0', label: '#0 WCH-Link [idx:0]', machine: flashAck.machineId(), updatedAt: new Date().toISOString() }),
            'utf8'
          );
          check(
            'R8-P3-3: readWchLinkBinding returns null for volatile idx:0 bindings',
            wlinkDevices.readWchLinkBinding(projIdxRead) === null
          );
        }

        // 16d. R8-P3-2: enumerateWchLinks('darwin') treats non-zero exit with partial stdout as an error
        {
          const prevSpawnMac = cpMod.spawn;
          const EventEmitter = require('events');
          cpMod.spawn = function (cmd) {
            if (cmd === 'ioreg') {
              const fake = new EventEmitter();
              fake.stdout = new EventEmitter();
              fake.stderr = new EventEmitter();
              // R12-P3-11: keep fake.pid undefined so timeout killChildTree never signals a real PID
              fake.pid = undefined;
              fake.kill = () => {};
              setImmediate(() => {
                fake.stdout.emit(
                  'data',
                  Buffer.from('+-o WCH-Link@01100000 <class IOUSBHostDevice>\n  {\n    "idVendor" = 6790\n    "idProduct" = 32784\n    "USB Serial Number" = "MACPART1"\n  }\n')
                );
                fake.stderr.emit('data', Buffer.from('ioreg interrupted'));
                fake.emit('close', 1);
              });
              return fake;
            }
            return prevSpawnMac.apply(this, arguments);
          };
          let macErrRes;
          try {
            macErrRes = await origEnumFn({ kind: 'ide', root: fakeIde, resourcesDir: platDir }, 'darwin');
          } finally {
            cpMod.spawn = prevSpawnMac;
          }
          check(
            'R8-P3-2: macOS ioreg non-zero exit with partial stdout returns enumeration error (not truncated list)',
            macErrRes.devices.length === 0 && Boolean(macErrRes.error),
            JSON.stringify(macErrRes)
          );
        }

        // 16e. R8-P3-4: samePhysicalDeviceId + MCP flash/power tolerate sn:S <-> loc:L demotion on same bound probe
        {
          const projR8Demote = makeR2Proj('r8-demote-ack');
          wlinkDevices.writeWchLinkBinding(projR8Demote, {
            deviceId: 'sn:CLONE99',
            serial: 'CLONE99',
            location: '1-1.1',
            label: '#0 WCH-Link [SN:CLONE99]',
          });
          const demPlan = flash.buildFlashPlan({
            buildDir: path.join(projR8Demote, 'obj'),
            address: '0x08000000',
            verify: true,
            reset: true,
            boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
            firmware: path.join(projR8Demote, 'obj', 'r8-demote-ack.hex'),
            eraseAll: false,
            banks: 1,
          });
          flashAck.writeFlashAck(
            projR8Demote,
            flashAck.fingerprintFlashPlan({
              scriptText: demPlan.scriptText,
              firmware: path.join(projR8Demote, 'obj', 'r8-demote-ack.hex'),
              boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
              openocdExe: stubOcd,
              address: '0x08000000',
              verify: true,
              reset: true,
              eraseAll: false,
              banks: 1,
              powerOn: null,
              deviceId: 'sn:CLONE99',
              linkMode: 'multi',
            })
          );
          // Now two clone probes share serial CLONE99 -> both demoted to loc:1-1.1 (bound A) and loc:1-1.2 (other B)
          const cloneA = { index: 0, mode: 'rv', deviceId: 'loc:1-1.1', serial: 'CLONE99', location: '1-1.1', label: '#0 WCH-Link [1-1.1]' };
          const cloneB = { index: 1, mode: 'rv', deviceId: 'loc:1-1.2', serial: 'CLONE99', location: '1-1.2', label: '#1 WCH-Link [1-1.2]' };
          origDevicesExport.enumerateWchLinks = async () => ({ devices: [cloneA, cloneB], dapDevices: [] });
          const samePhysA = wlinkDevices.samePhysicalDeviceId('sn:CLONE99', cloneA, cloneA.deviceId, wlinkDevices.readWchLinkBinding(projR8Demote));
          const samePhysB = wlinkDevices.samePhysicalDeviceId('sn:CLONE99', cloneB, cloneB.deviceId, wlinkDevices.readWchLinkBinding(projR8Demote));
          check(
            'R8-P3-4: samePhysicalDeviceId accepts demoted bound probe (sn:CLONE99 <-> loc:1-1.1) and rejects other clone (loc:1-1.2)',
            samePhysA === true && samePhysB === false,
            JSON.stringify({ samePhysA, samePhysB })
          );
          if (process.platform === 'win32') {
            const flashDemotedA = await mcpTools.callTool('mrvc_flash', { root: projR8Demote, mrsInstallPath: fakeIde, openocdPath: stubOcd });
            const flashDemotedB = await mcpTools.callTool('mrvc_flash', { root: projR8Demote, mrsInstallPath: fakeIde, openocdPath: stubOcd, deviceId: 'loc:1-1.2' });
            check(
              'R8-P3-4 (win32): MCP mrvc_flash accepts demoted bound probe and rejects other clone',
              flashDemotedA.isError !== true && flashDemotedB.isError === true,
              JSON.stringify({ aErr: flashDemotedA.isError, bErr: flashDemotedB.isError })
            );
            // R9-P3-11: also verify MCP power receipt (`mrvc_power_off_reset` / `mrvc_set_power_output`) with samePhysicalDeviceId
            flashAck.writePowerAck(
              projR8Demote,
              flashAck.fingerprintPowerPlan({
                voltage: '3v3',
                delayMs: 100,
                boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                openocdExe: stubOcd,
                deviceId: 'sn:CLONE99',
                linkMode: 'multi',
              })
            );
            const prevFwDem = origWlinkExport.checkWCHLinkFirmware;
            const prevPwrDem = origWlinkExport.runWlinkPower;
            origWlinkExport.checkWCHLinkFirmware = async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' });
            origWlinkExport.runWlinkPower = async () => ({ ok: true, code: 0 });
            let pwrDemA, pwrDemB, railDemA, railDemB;
            try {
              // cloneA is at index 0 -> OpenOCD stub; cloneB is at index 1 -> native stub
              pwrDemA = await mcpTools.callTool('mrvc_power_off_reset', { root: projR8Demote, mrsInstallPath: fakeIde, openocdPath: stubOcd });
              pwrDemB = await mcpTools.callTool('mrvc_power_off_reset', { root: projR8Demote, mrsInstallPath: fakeIde, openocdPath: stubOcd, deviceId: 'loc:1-1.2' });
              railDemA = await mcpTools.callTool('mrvc_set_power_output', { root: projR8Demote, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: stubOcd });
              railDemB = await mcpTools.callTool('mrvc_set_power_output', { root: projR8Demote, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: stubOcd, deviceId: 'loc:1-1.2' });
            } finally {
              origWlinkExport.checkWCHLinkFirmware = prevFwDem;
              origWlinkExport.runWlinkPower = prevPwrDem;
            }
            const pwrAObj = JSON.parse(pwrDemA.content[0].text);
            const pwrBText = pwrDemB.content[0].text;
            const railAObj = JSON.parse(railDemA.content[0].text);
            const railBText = railDemB.content[0].text;
            check(
              'R9-P3-11 / R8-P3-4 (win32): MCP power/rail tools pass receipt gate for demoted bound probe and reject other clone on deviceId mismatch',
              pwrDemA.isError !== true &&
                pwrAObj.ok === true &&
                pwrAObj.deviceId === 'loc:1-1.1' &&
                pwrDemB.isError === true &&
                /differs from the verified/i.test(pwrBText) &&
                railDemA.isError !== true &&
                railAObj.ok === true &&
                railAObj.deviceId === 'loc:1-1.1' &&
                railDemB.isError === true &&
                /differs from the verified/i.test(railBText),
              JSON.stringify({ pwrAObj, pwrBText, railAObj, railBText })
            );
          } else {
            console.log('SKIP: R8-P3-4 (win32) MCP callTool demoted-clone flash/power test requires Windows multi-link loc: routing');
          }
        }

        // 16f. R8-P3-5: MCP mrvc_flash_all_wchlinks writes bound probe's receipt even if a later probe is cancelled
        {
          const projR8BatchCancel = makeR2Proj('r8-batch-bound-cancel');
          wlinkDevices.writeWchLinkBinding(projR8BatchCancel, {
            deviceId: 'sn:BOUND_FIRST',
            serial: 'BOUND_FIRST',
            label: '#0 WCH-Link [SN:BOUND_FIRST]',
          });
          origDevicesExport.enumerateWchLinks = async () => ({
            devices: [
              { index: 0, mode: 'rv', deviceId: 'sn:BOUND_FIRST', serial: 'BOUND_FIRST', label: '#0 WCH-Link [SN:BOUND_FIRST]' },
              { index: 1, mode: 'rv', deviceId: 'sn:SECOND_CANCEL', serial: 'SECOND_CANCEL', label: '#1 WCH-Link [SN:SECOND_CANCEL]' },
            ],
            dapDevices: [],
          });
          const ac5 = new AbortController();
          const prevNf5 = origWlinkExport.runWlinkFlash;
          const prevSp5 = cpMod.spawn;
          origWlinkExport.runWlinkFlash = async (_ins, opts) => {
            if (opts.linkIndex === 1) {
              ac5.abort();
              return { ok: false, cancelled: true, error: 'operation cancelled' };
            }
            return { ok: true, code: 0 };
          };
          // R10-P2-2: abort synchronously inside spawn before fake OpenOCD's nextTick(close)
          cpMod.spawn = function (cmd, spawnArgs) {
            if (process.platform !== 'win32' && Array.isArray(spawnArgs) && spawnArgs.join(' ').includes('adapter serial SECOND_CANCEL')) {
              ac5.abort();
            }
            return prevSp5.apply(this, arguments);
          };
          mockOpenOcdKills = 0;
          let r5Json;
          try {
            const r5 = await mcpTools.callTool(
              'mrvc_flash_all_wchlinks',
              { root: projR8BatchCancel, mrsInstallPath: fakeIde, openocdPath: stubOcd, force: true },
              { signal: ac5.signal }
            );
            r5Json = JSON.parse(r5.content[0].text);
          } finally {
            origWlinkExport.runWlinkFlash = prevNf5;
            cpMod.spawn = prevSp5;
          }
          const ack5 = flashAck.checkFlashAck(projR8BatchCancel);
          check(
            'R8-P3-5 / R12-nit-3: MCP batch force writes bound probe receipt even when a later probe is cancelled (and kills POSIX child)',
            r5Json.cancelled === true &&
              r5Json.succeeded === 1 &&
              r5Json.receiptWritten === true &&
              ack5.ok === true &&
              ack5.ack.plan.deviceId === 'sn:BOUND_FIRST' &&
              (process.platform === 'win32' || mockOpenOcdKills >= 1),
            JSON.stringify({ r5Json, ack5, mockOpenOcdKills })
          );
        }

        // 16g. R8-P2-1 / R9-P2-1: Windows MCP plain & multiDevice:false flash/firmware route to sole RV probe at index>=1
        if (process.platform === 'win32') {
          const projWinSole = makeR2Proj('r8-win-sole-idx1');
          origDevicesExport.enumerateWchLinks = async () => ({
            devices: [{ index: 2, mode: 'rv', deviceId: 'sn:WIN_SOLO_2', serial: 'WIN_SOLO_2', label: '#2 WCH-Link [SN:WIN_SOLO_2]' }],
            dapDevices: [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_ZERO', serial: 'DAP_ZERO', label: '#0 WCH-Link (DAP mode)' }],
          });
          let fwSeenIdx = -1;
          const prevFw2 = origWlinkExport.checkWCHLinkFirmware;
          origWlinkExport.checkWCHLinkFirmware = async (_ins, _k, _plat, idx) => {
            fwSeenIdx = idx;
            return { state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' };
          };
          let soleFlashJson, soleFwJson, explicitFalseFlashJson, explicitFalseFwJson;
          try {
            const sf = await mcpTools.callTool('mrvc_flash', {
              root: projWinSole,
              mrsInstallPath: fakeIde,
              openocdPath: stubOcd,
              force: true,
            });
            soleFlashJson = JSON.parse(sf.content[0].text);
            const sfw = await mcpTools.callTool('mrvc_check_wchlink_firmware', { mrsInstallPath: fakeIde });
            soleFwJson = JSON.parse(sfw.content[0].text);
            // R9-P2-1: explicit multiDevice: false must ALSO route sole Windows RV probe at index>=1
            fwSeenIdx = -1;
            const sfFalse = await mcpTools.callTool('mrvc_flash', {
              root: projWinSole,
              mrsInstallPath: fakeIde,
              openocdPath: stubOcd,
              multiDevice: false,
              force: true,
            });
            explicitFalseFlashJson = JSON.parse(sfFalse.content[0].text);
            const sfwFalse = await mcpTools.callTool('mrvc_check_wchlink_firmware', { mrsInstallPath: fakeIde, multiDevice: false });
            explicitFalseFwJson = JSON.parse(sfwFalse.content[0].text);
          } finally {
            origWlinkExport.checkWCHLinkFirmware = prevFw2;
          }
          check(
            'R8-P2-1 / R9-P2-1: Windows plain & multiDevice:false mrvc_flash / mrvc_check_wchlink_firmware route to sole RV probe at index>=1',
            soleFlashJson.ok === true &&
              soleFlashJson.linkIndex === 2 &&
              soleFlashJson.deviceId === 'sn:WIN_SOLO_2' &&
              soleFwJson.ok === true &&
              soleFwJson.linkIndex === 2 &&
              explicitFalseFlashJson.ok === true &&
              explicitFalseFlashJson.linkIndex === 2 &&
              explicitFalseFwJson.ok === true &&
              explicitFalseFwJson.linkIndex === 2 &&
              fwSeenIdx === 2,
            JSON.stringify({ soleFlashJson, soleFwJson, explicitFalseFlashJson, explicitFalseFwJson, fwSeenIdx })
          );
        } else {
          console.log('SKIP: R8-P2-1 / R9-P2-1 Windows sole RV index>=1 native routing test requires win32');
        }

        // 16h. R8-P2-4: setServerShuttingDown(true) blocks new bridge spawns & terminates cleanly
        {
          mcpTools.setServerShuttingDown(true);
          try {
            const blockedBridge = await wlink.execFileCancellable(process.execPath, ['-e', 'console.log(1)'], { timeout: 5000 });
            check(
              'R8-P2-4: shutdown latch blocks new bridge spawns immediately',
              blockedBridge.cancelled === true && blockedBridge.stdout === '',
              JSON.stringify(blockedBridge)
            );
          } finally {
            mcpTools.setServerShuttingDown(false);
          }
        }

        // 16i. R8-P3-13, R8-P2-5, R8-P2-6, R8-P2-7, R8-P3-7, R8-P3-6, R8-P3-11 + Round 9 extension/core fixes
        {
          // R8-P3-13: linkLock bindToChildPid + detach keeps lock held while child PID is alive
          const childLockPath = path.join(SCRATCH, 'r8-p3-13-util.lock');
          const childProc = origSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
          const uLock = linkLock.tryAcquireLinkLock({ lockPath: childLockPath, owner: linkLock.LINK_UTILITY_OWNER });
          let boundOk = false;
          let heldAfterDetach = false;
          let freeAfterExit = false;
          try {
            boundOk = uLock.acquired && Boolean(uLock.handle.bindToChildPid?.(childProc.pid));
            uLock.handle.detach?.();
            const probeAlive = linkLock.probeLinkLock({ lockPath: childLockPath });
            heldAfterDetach = probeAlive.held === true && probeAlive.pid === childProc.pid;
            childProc.kill();
            await new Promise((r) => childProc.once('close', r));
            const probeDead = linkLock.probeLinkLock({ lockPath: childLockPath });
            freeAfterExit = probeDead.held === false;
          } finally {
            try { childProc.kill(); } catch {}
            try { fs.unlinkSync(childLockPath); } catch {}
          }
          check(
            'R8-P3-13: bindToChildPid + detach keeps lock alive across host exit until GUI child exits',
            boundOk && heldAfterDetach && freeAfterExit,
            JSON.stringify({ boundOk, heldAfterDetach, freeAfterExit })
          );

          // R8-P2-5: tasks.ts beginExternalBuild / anyBuildActive match across junction alias
          const Module = require('module');
          const origLoad8 = Module._load;
          const r8Warns = [];
          const r8Infos = [];
          const r8Errs = [];
          let r8TerminalsCreated = [];
          let r8EnumError = undefined;
          let r8ResetMode = 'nrst';
          let r8FlashFail = false;
          let r8OffFail = false;
          let r8RestoreFail = false;
          let r8RestoreFailOnlyFirst = false;
          let r8RestoreCallCount = 0;
          let r8CancelInFlash = false;
          let r8CancelInRestore = false;
          let r8CancelOnSecondProbe = false;
          let r8FlashCallIdx = 0;
          let r8TaskWaitHandler = null;
          let r8CurrentToken = null;
          let r8ExecuteTaskReject = null;
          let r8ChannelShown = 0;
          const r8ChannelLines = [];
          const r8ExecCommands = [];
          let r8LastPanelHandlers = [];
          let r8ExecuteTaskCalls = 0;
          const r8TaskEndCbs = new Set();
          let r8LastNativeTask = null;
          let r8LastPtyChunks = [];
          let r8LastPtyExitCode = null;
          const r8Vscode = {
            ConfigurationTarget: { Global: 1 },
            ProgressLocation: { Notification: 15 },
            TaskRevealKind: { Always: 1, Never: 3, Silent: 3 },
            TaskPanelKind: { Dedicated: 2, Shared: 1 },
            TaskGroup: { Build: 1 },
            TaskScope: { Global: 1, Workspace: 2 },
            CustomExecution: class {
              constructor(cb) { this.cb = cb; }
            },
            Task: class {
              constructor(def, a, b, c, d) {
                this.definition = def;
                if (typeof a === 'string') {
                  this.name = a;
                  this.source = b;
                  this.execution = c;
                } else {
                  this.scope = a;
                  this.name = b;
                  this.source = c;
                  this.execution = d;
                }
              }
            },
            ProcessExecution: class {
              constructor(cmd, args, opts) { this.cmd = cmd; this.args = args; this.options = opts; }
            },
            EventEmitter: class {
              constructor() {
                this._ls = [];
                this.event = (cb) => {
                  this._ls.push(cb);
                  return { dispose: () => { const i = this._ls.indexOf(cb); if (i >= 0) this._ls.splice(i, 1); } };
                };
              }
              fire(v) { for (const cb of [...this._ls]) cb(v); }
              dispose() { this._ls = []; }
            },
            workspace: {
              getConfiguration: () => ({
                get: (k, d) => {
                  if (k === 'wchlink.multiDevice') return true;
                  if (k === 'sdiPrint.port') return '';
                  if (k === 'wchlink.defaultDevice') return '';
                  if (k === 'flash.resetMode') return r8ResetMode;
                  if (k === 'openocd.path') return stubOcd;
                  return d;
                },
              }),
            },
            window: {
              showWarningMessage: async (msg, ...btns) => { r8Warns.push({ msg, btns }); return undefined; },
              showInformationMessage: async (msg) => { r8Infos.push(msg); return undefined; },
              showErrorMessage: async (msg) => { r8Errs.push(msg); return undefined; },
              showQuickPick: async (items) => items[0],
              withProgress: async (_o, fn) => {
                const tok = {
                  isCancellationRequested: false,
                  _cbs: [],
                  onCancellationRequested(cb) {
                    this._cbs.push(cb);
                    return { dispose() {} };
                  },
                  cancel() {
                    this.isCancellationRequested = true;
                    for (const cb of this._cbs) cb();
                  },
                };
                r8CurrentToken = tok;
                try {
                  return await fn({ report() {} }, tok);
                } finally {
                  r8CurrentToken = null;
                }
              },
              createOutputChannel: () => ({ clear() {}, appendLine(l) { r8ChannelLines.push(l); }, show() { r8ChannelShown++; } }),
              createTerminal: (opts) => { r8TerminalsCreated.push(opts); return { show() {}, dispose() {} }; },
              createWebviewPanel: () => {
                r8LastPanelHandlers = [];
                return {
                  title: '',
                  reveal() {},
                  dispose() {},
                  onDidDispose: () => ({ dispose() {} }),
                  webview: {
                    html: '',
                    onDidReceiveMessage: (cb) => {
                      r8LastPanelHandlers.push(cb);
                      return { dispose() {} };
                    },
                    postMessage: () => Promise.resolve(true),
                  },
                };
              },
            },
            commands: {
              executeCommand: (cmd, ...args) => {
                r8ExecCommands.push({ cmd, args });
                return Promise.resolve(undefined);
              },
            },
            ViewColumn: { Active: 1, One: 1 },
            Uri: { file: (p) => ({ fsPath: p }) },
            tasks: {
              onDidEndTaskProcess: (cb) => {
                r8TaskEndCbs.add(cb);
                return { dispose: () => r8TaskEndCbs.delete(cb) };
              },
              onDidEndTask: () => ({ dispose() {} }),
              executeTask: async (task) => {
                r8ExecuteTaskCalls++;
                if (r8ExecuteTaskReject) throw r8ExecuteTaskReject;
                let ptyRef = null;
                const exec = { task, terminate() { ptyRef?.close?.(); } };
                if (task?.execution && typeof task.execution.cb === 'function') {
                  r8LastNativeTask = task;
                  Promise.resolve()
                    .then(() => task.execution.cb())
                    .then((pty) => {
                      ptyRef = pty;
                      pty.onDidWrite((chunk) => r8LastPtyChunks.push(chunk));
                      pty.onDidClose((code) => {
                        r8LastPtyExitCode = code;
                        for (const cb of [...r8TaskEndCbs]) cb({ execution: exec, exitCode: code });
                      });
                      pty.open();
                    });
                }
                return exec;
              },
            },
          };
          const taskRunnerPath8 = require.resolve('../out/vscode/taskRunner.js');
          const tasksPath8 = require.resolve('../out/vscode/tasks.js');
          const pickerPath8 = require.resolve('../out/vscode/wlinkPicker.js');
          const powerPath8 = require.resolve('../out/vscode/powerCycle.js');
          const flashPath8 = require.resolve('../out/vscode/flash.js');
          const sdiPath8 = require.resolve('../out/vscode/sdiMonitor.js');
          for (const p of [taskRunnerPath8, tasksPath8, pickerPath8, powerPath8, flashPath8, sdiPath8]) delete require.cache[p];
          let r8EnumList = [];
          let r8CommLibReturn = null;
          let r8BuildStartedDuringEnum = false;
          let r8ReleaseLateBuild = null;
          const r8FakeMakeBin = path.join(SCRATCH, 'r8-fake-make');
          fs.mkdirSync(r8FakeMakeBin, { recursive: true });
          fs.writeFileSync(path.join(r8FakeMakeBin, process.platform === 'win32' ? 'make.exe' : 'make'), '', 'utf8');
          Module._load = function (request, parent, isMain) {
            if (request === 'vscode') return r8Vscode;
            if (request === '../core/wlink') {
              return {
                ...wlink,
                resolveCommLib: () => r8CommLibReturn,
                checkWCHLinkFirmware: async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' }),
                runWlinkFlash: async (_ins, opts) => {
                  const callNum = ++r8FlashCallIdx;
                  opts?.onOutput?.(`MRVC: [WCH-Link #${opts?.linkIndex ?? 0}] MRSFunc_FlashOperationExB`);
                  if (r8CancelOnSecondProbe && callNum === 2) {
                    r8CurrentToken?.cancel();
                    return { ok: false, cancelled: true, error: 'operation cancelled' };
                  }
                  if (r8CancelInFlash) {
                    r8CurrentToken?.cancel();
                    return { ok: false, cancelled: true, error: 'operation cancelled' };
                  }
                  return r8FlashFail ? { ok: false, code: -9, error: 'FLASH_VERIFY_BOOM' } : { ok: true, code: 0 };
                },
                runWlinkPower: async (_ins, opts) => {
                  if (opts.state === 'off' && r8OffFail) return { ok: false, code: -4, error: 'POWER_OFF_BOOM' };
                  if (opts.state === 'on') {
                    r8RestoreCallCount++;
                    if (r8CancelInRestore) r8CurrentToken?.cancel();
                    if (r8RestoreFail && (!r8RestoreFailOnlyFirst || r8RestoreCallCount === 1)) {
                      return { ok: false, code: -5, error: 'POWER_RESTORE_BOOM' };
                    }
                  }
                  return { ok: true, code: 0 };
                },
              };
            }
            if (request === '../core/wlinkDevices') {
              return {
                ...wlinkDevices,
                enumerateWchLinks: async () => {
                  if (r8BuildStartedDuringEnum) {
                    const tMod = require(tasksPath8);
                    r8ReleaseLateBuild = tMod.beginExternalBuild(r8LateProjDir);
                  }
                  return { devices: r8EnumList, dapDevices: [], ...(r8EnumError ? { error: r8EnumError } : {}) };
                },
              };
            }
            if (request === '../core/serial') {
              return {
                resolveSerialPortModule: () => ({
                  SerialPort: {
                    list: async () => [{ path: 'COM99', vendorId: '1A86', productId: '8010', friendlyName: 'WCH-Link SERIAL (COM99)' }],
                  },
                }),
                listWchLinkSerialPorts: () => [{ path: 'COM99', label: 'WCH-Link SERIAL (COM99)' }],
              };
            }
            if (request === './taskRunner') {
              const realTr = origLoad8.apply(this, arguments);
              return {
                ...realTr,
                waitTaskProcess: (task, type, tok, opts) =>
                  r8TaskWaitHandler ? r8TaskWaitHandler(task, type, tok, opts) : realTr.waitTaskProcess(task, type, tok, opts),
              };
            }
            if (request === './projects') {
              return {
                getInstall: () => ({
                  kind: 'ide',
                  root: fakeIde,
                  resourcesDir: platDir,
                  makeBin: r8FakeMakeBin,
                  label: 'MRS3',
                  openocdExe: stubOcd,
                  openocdCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  linkUtilityExe: path.join(SCRATCH, 'WCH-LinkUtility.exe'),
                }),
                ProjectStore: class {
                  static key(r) {
                    return path.resolve(r).toLowerCase();
                  }
                },
                msg: (e) => String(e),
              };
            }
            return origLoad8.apply(this, arguments);
          };
          const r8TmpBase = fs.mkdtempSync(path.join(osMod.tmpdir(), 'mrvc-r8-junc-'));
          const r8RealDir = path.join(r8TmpBase, 'real');
          const r8JuncDir = path.join(r8TmpBase, 'junc');
          const r8LateProjDir = makeR2Proj('r8-late-build');
          fs.mkdirSync(r8RealDir, { recursive: true });
          try {
            fs.symlinkSync(r8RealDir, r8JuncDir, process.platform === 'win32' ? 'junction' : 'dir');
            const tasksMod8 = require(tasksPath8);
            const pickerMod8 = require(pickerPath8);
            const flashMod8 = require(flashPath8);
            const sdiMod8 = require(sdiPath8);

            // R8-P2-5: tasks.ts alias guard
            const endAlias = tasksMod8.beginExternalBuild(r8JuncDir);
            const activeViaReal = tasksMod8.anyBuildActive(r8RealDir);
            endAlias();
            check('R8-P2-5: tasks.ts beginExternalBuild/anyBuildActive unify junction alias with real path', activeViaReal === true && tasksMod8.anyBuildActive(r8RealDir) === false);

            // R8-P2-6: BuildManager ownership token prevents releasing another build's guard
            const bm = new tasksMod8.BuildManager({ active: undefined, suspendTreeRefresh() {}, resumeTreeRefresh() {}, setActive() {}, reloadProjectQuiet() {} });
            const keyA = linkLock.normalizeLockProjectRoot(r8RealDir);
            const tokA = bm.holdBuild(keyA);
            const tokB = bm.holdBuild(keyA);
            bm.releaseBuild(keyA, tokA); // stale owner A must NOT erase B!
            const stillHeldByB = bm.isBuilding(r8RealDir) === true;
            bm.releaseBuild(keyA, tokB);
            const clearedByB = bm.isBuilding(r8RealDir) === false;
            check('R8-P2-6: BuildManager releaseBuild ignores stale ownership token and preserves concurrent build guard', stillHeldByB && clearedByB);

            // R8-P2-7: Download-All refuses if a build starts during the enumeration await window
            r8Warns.length = 0;
            r8EnumList = [{ index: 0, mode: 'rv', deviceId: 'sn:LATE1', serial: 'LATE1', label: '#0 WCH-Link [SN:LATE1]' }];
            r8BuildStartedDuringEnum = true;
            const lateProj = {
              projectName: 'r8-late-build',
              root: r8LateProjDir,
              buildDir: path.join(r8LateProjDir, 'obj'),
              hexPath: path.join(r8LateProjDir, 'obj', 'r8-late-build.hex'),
              template: { values: { Address: '0x08000000', 'Target Path': 'obj/r8-late-build.hex' } },
              cproject: { configName: 'obj', targetName: 'r8-late-build', outputPrefix: '' },
              reload() {},
            };
            const lateBatchRes = await flashMod8.flashAllWchLinksCmd({ active: lateProj }, lateProj);
            r8BuildStartedDuringEnum = false;
            if (r8ReleaseLateBuild) { r8ReleaseLateBuild(); r8ReleaseLateBuild = null; }
            check(
              'R8-P2-7: flashAllWchLinksCmd re-checks anyBuildActive after enumeration and refuses concurrent build',
              lateBatchRes === undefined && r8Warns.some((w) => /building|正在编译/i.test(w.msg)),
              JSON.stringify({ lateBatchRes, r8Warns })
            );

            // R8-P3-7: 1 DAP probe with missing CommunicationLib shows declarative guidance (no '?' question, 0 buttons)
            r8Warns.length = 0;
            r8CommLibReturn = null;
            await pickerMod8.promptDapSwitch(
              { kind: 'ide', root: fakeIde, resourcesDir: platDir },
              [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_NOCOMM', serial: 'DAP_NOCOMM', label: '#0 WCH-Link (DAP mode)' }],
              { currentRvCount: 0 }
            );
            check(
              'R8-P3-7: promptDapSwitch with missing CommunicationLib shows declarative notice (no ? question, 0 buttons)',
              r8Warns.length === 1 &&
                r8Warns[0].btns.length === 0 &&
                /CommunicationLib/i.test(r8Warns[0].msg) &&
                !/[?？]$/.test(r8Warns[0].msg.trim()),
              JSON.stringify(r8Warns)
            );

            // R8-P3-6: auto QuickPick selecting idx: shows wchLinkBindNoStableId and returns resolvedSource:'explicit'
            r8Infos.length = 0;
            r8EnumList = [
              { index: 0, mode: 'rv', deviceId: 'idx:0', label: '#0 WCH-Link [idx:0]' },
              { index: 1, mode: 'rv', deviceId: 'idx:1', label: '#1 WCH-Link [idx:1]' },
            ];
            const idxPickRes = await pickerMod8.resolveLinkForOperation(
              { kind: 'ide', root: fakeIde, resourcesDir: platDir },
              lateProj,
              { interactive: true }
            );
            check(
              'R8-P3-6: auto QuickPick on idx: probe notifies session-only and marks resolvedSource:"explicit" (on win32) or refuses on POSIX',
              process.platform === 'win32'
                ? idxPickRes.ok === true && idxPickRes.target.resolvedSource === 'explicit' && r8Infos.length >= 1
                : idxPickRes.ok === false,
              JSON.stringify({ idxPickRes, r8Infos })
            );

            // R8-P3-11 / R9-P3-12: SDI monitor refuses silent fallback to ports[0] when bound probe has no serialPort
            r8Warns.length = 0;
            r8TerminalsCreated.length = 0;
            wlinkDevices.writeWchLinkBinding(r8LateProjDir, { deviceId: 'sn:NO_COM_PROBE', label: '#0 WCH-Link [SN:NO_COM_PROBE]' });
            r8EnumList = [
              { index: 0, mode: 'rv', deviceId: 'sn:NO_COM_PROBE', serial: 'NO_COM_PROBE', label: '#0 WCH-Link [SN:NO_COM_PROBE]' },
              { index: 1, mode: 'rv', deviceId: 'sn:OTHER_COM', serial: 'OTHER_COM', serialPort: 'COM99', label: '#1 WCH-Link [SN:OTHER_COM] (COM99)' },
            ];
            await sdiMod8.sdiPrintMonitorCmd({ active: lateProj });
            check(
              'R8-P3-11 / R9-P3-12: SDI monitor warns and creates ZERO terminals (COM99 never opened) when bound probe has no serialPort',
              r8Warns.length === 1 && /NO_COM_PROBE/.test(r8Warns[0].msg) && r8TerminalsCreated.length === 0,
              JSON.stringify({ r8Warns, terminals: r8TerminalsCreated.length })
            );

            // R9-P3-5: SDI monitor also fails closed on offline binding (not-found) AND enumeration error (never falls back to COM99)
            r8Warns.length = 0;
            r8TerminalsCreated.length = 0;
            r8EnumList = [
              { index: 0, mode: 'rv', deviceId: 'sn:OTHER_1', serial: 'OTHER_1', serialPort: 'COM98', label: '#0 WCH-Link [SN:OTHER_1]' },
              { index: 1, mode: 'rv', deviceId: 'sn:OTHER_2', serial: 'OTHER_2', serialPort: 'COM99', label: '#1 WCH-Link [SN:OTHER_2]' },
            ];
            await sdiMod8.sdiPrintMonitorCmd({ active: lateProj });
            const offlineFailClosed = r8Warns.length === 1 && /NO_COM_PROBE/.test(r8Warns[0].msg) && r8TerminalsCreated.length === 0;
            r8Warns.length = 0;
            r8TerminalsCreated.length = 0;
            r8EnumList = [];
            r8EnumError = 'simulated enum failure';
            await sdiMod8.sdiPrintMonitorCmd({ active: lateProj });
            r8EnumError = undefined;
            const enumErrFailClosed = r8Warns.length === 1 && /simulated enum failure/i.test(r8Warns[0].msg) && r8TerminalsCreated.length === 0;
            check(
              'R9-P3-5: SDI monitor fails closed (0 terminals, COM99 never opened) on offline binding and enumeration error',
              offlineFailClosed && enumErrFailClosed,
              JSON.stringify({ offlineFailClosed, enumErrFailClosed, r8Warns, terminals: r8TerminalsCreated.length })
            );

            // R9-P3-4 / R10-nit-2 / R10-P3-6: Download-All preserves primary error + restore failure across
            // main-flash fail, OFF pre-pass fail, and post-cancel restore fail (outer fixture provides CH32V307 chip-db)
            if (process.platform === 'win32') {
              r8Warns.length = 0;
              r8ResetMode = 'powerOff';
              r8FlashFail = true;
              r8OffFail = false;
              r8RestoreFail = true;
              r8CancelInFlash = false;
              r8EnumList = [
                { index: 1, mode: 'rv', deviceId: 'sn:R9_DUAL_FAIL', serial: 'R9_DUAL_FAIL', label: '#1 WCH-Link [SN:R9_DUAL_FAIL]' },
              ];
              const dualProj = {
                ...lateProj,
                toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                cproject: { ...lateProj.cproject, isDualCore: false },
                template: { values: { Address: '0x08000000', 'Target Path': 'obj/r8-late-build.hex', Series: 'CH32V307', MCU: 'CH32V307VCT6' } },
              };
              const dualSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
              const dualReason = dualSum?.outcomes?.[0]?.reason ?? '';
              check(
                'R9-P3-4 / R12-P3-8: Download-All preserves primary flash error, appends restore-power error, AND includes restore-failed suffix on partial warning',
                dualSum?.failed === 1 &&
                  /FLASH_VERIFY_BOOM/.test(dualReason) &&
                  /POWER_RESTORE_BOOM/.test(dualReason) &&
                  r8Warns.some((w) => /power restore failed/i.test(w.msg)),
                JSON.stringify({ dualSum, dualReason, r8Warns })
              );

              // R10-P3-6 (a): OFF pre-pass fail + internal restore ON fail preserves both
              r8FlashFail = false;
              r8OffFail = true;
              r8RestoreFail = true;
              const offDualSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
              const offDualReason = offDualSum?.outcomes?.[0]?.reason ?? '';
              // R10-P3-6 (b): cancel mid-flash + post-cancel restore ON fail surfaces in cancelled outcome & warning & shows channel
              r8OffFail = false;
              r8CancelInFlash = true;
              r8RestoreFail = true;
              r8Warns.length = 0;
              r8ChannelShown = 0;
              r8ChannelLines.length = 0;
              const cancelRestoreSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
              const cancelReason = cancelRestoreSum?.outcomes?.[0]?.reason ?? '';
              r8CancelInFlash = false;
              r8RestoreFail = false;
              check(
                'R10-P3-6: Download-All surfaces restore failure on OFF pre-pass fail AND post-cancel restore fail',
                offDualSum?.failed === 1 &&
                  /POWER_OFF_BOOM/.test(offDualReason) &&
                  /POWER_RESTORE_BOOM/.test(offDualReason) &&
                  cancelRestoreSum?.cancelled === true &&
                  /power restore failed/i.test(cancelReason) &&
                  /POWER_RESTORE_BOOM/.test(cancelReason) &&
                  r8ChannelShown >= 1 &&
                  r8ChannelLines.some((l) => /\[CANCEL\]/.test(l) && /POWER_RESTORE_BOOM/.test(l)) &&
                  r8Warns.some((w) => /power restore failed/i.test(w.msg)),
                JSON.stringify({ offDualReason, cancelReason, r8ChannelShown, r8Warns })
              );

              // R11-P3-7 / R11-P3-11 / R12-P3-8: mixed 2-probe batch where ONLY probe #1 (failed) fails restore ON,
              // while probe #2 (cancelled) has restore ON SUCCEED -> proves failure-branch `anyRestoreFailed` drives zh-cn suffix & channel.show
              const i18nMod8 = require('../out/core/i18n.js');
              r8EnumList = [
                { index: 1, mode: 'rv', deviceId: 'sn:MIX_P1', serial: 'MIX_P1', label: '#1 WCH-Link [SN:MIX_P1]' },
                { index: 2, mode: 'rv', deviceId: 'sn:MIX_P2', serial: 'MIX_P2', label: '#2 WCH-Link [SN:MIX_P2]' },
              ];
              r8FlashCallIdx = 0;
              r8RestoreCallCount = 0;
              r8FlashFail = true;
              r8RestoreFail = true;
              r8RestoreFailOnlyFirst = true;
              r8CancelOnSecondProbe = true;
              r8Warns.length = 0;
              r8ChannelShown = 0;
              r8ChannelLines.length = 0;
              i18nMod8.setLanguage('zh-cn');
              let mixedSum;
              try {
                mixedSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
              } finally {
                i18nMod8.setLanguage('en');
                r8CancelOnSecondProbe = false;
                r8FlashFail = false;
                r8RestoreFail = false;
                r8RestoreFailOnlyFirst = false;
              }
              check(
                'R11-P3-7 / R11-P3-11 / R12-P3-8: mixed fail(restore-fail)+cancel(restore-ok) batch surfaces zh-cn suffix from failed branch, reveals channel, and logs [FAIL] + [CANCEL]',
                mixedSum?.cancelled === true &&
                  mixedSum?.failed === 1 &&
                  mixedSum?.cancelledCount === 1 &&
                  mixedSum?.outcomes?.[1]?.status === 'cancelled' &&
                  mixedSum?.outcomes?.[1]?.reason === 'cancelled' &&
                  r8ChannelShown >= 1 &&
                  r8Warns.some((w) => /部分设备断电恢复失败/.test(w.msg)) &&
                  r8ChannelLines.some((l) => /\[FAIL\].*FLASH_VERIFY_BOOM.*POWER_RESTORE_BOOM/.test(l)) &&
                  r8ChannelLines.some((l) => /\[CANCEL\]/.test(l) && !/POWER_RESTORE_BOOM/.test(l)),
                JSON.stringify({ mixedSum, r8ChannelShown, r8Warns, r8ChannelLines })
              );

              // R12-P3-5 / R13-nit-9: single-device (non-batch) Download where OFF fails and user cancels DURING ON restore
              // must run ON restore (r8RestoreCallCount === 1), report restore success (no warns), and NOT pop "download cancelled"
              r8EnumList = [
                { index: 1, mode: 'rv', deviceId: 'sn:SINGLE_OFF_FAIL', serial: 'SINGLE_OFF_FAIL', label: '#1 WCH-Link [SN:SINGLE_OFF_FAIL]' },
              ];
              r8ResetMode = 'powerOff';
              r8OffFail = true;
              r8CancelInRestore = true;
              r8RestoreFail = false;
              r8RestoreCallCount = 0;
              r8Infos.length = 0;
              r8Warns.length = 0;
              r8Errs.length = 0;
              try {
                await flashMod8.flashProject({ active: dualProj, setActive() {} }, dualProj);
              } finally {
                r8OffFail = false;
                r8CancelInRestore = false;
                r8ResetMode = 'nrst';
              }
              check(
                'R12-P3-5 / R13-nit-9: single-device Download with OFF failure + cancel during ON restore runs ON restore once and does NOT show downloadCancelled',
                r8RestoreCallCount === 1 &&
                  r8Errs.some((e) => /POWER_OFF_BOOM/.test(e)) &&
                  r8Infos.some((i) => /operation failed after power-off.*restored/i.test(i)) &&
                  r8Warns.length === 0 &&
                  !r8Infos.some((i) => /cancelled|已取消/i.test(i)),
                JSON.stringify({ r8RestoreCallCount, r8Errs, r8Infos, r8Warns })
              );

              // Native DLL download (Windows index >= 1) opens a dedicated mrvc-flash Pseudoterminal task
              // and streams target/firmware/options/stage command output into the VS Code terminal.
              {
                r8LastNativeTask = null;
                r8LastPtyChunks = [];
                r8LastPtyExitCode = null;
                r8EnumList = [
                  { index: 1, mode: 'rv', deviceId: 'sn:NATIVE_TERM_1', serial: 'NATIVE_TERM_1', label: '#1 WCH-Link [SN:NATIVE_TERM_1]' },
                ];
                r8ResetMode = 'nrst';
                r8FlashFail = false;
                await flashMod8.flashProject({ active: dualProj, setActive() {} }, dualProj);
                const ptyText = r8LastPtyChunks.join('');
                check(
                  'native-term (win32): index >= 1 download opens dedicated mrvc-flash terminal task and streams command/stage output',
                  r8LastNativeTask?.definition?.type === 'mrvc-flash' &&
                    r8LastNativeTask?.presentationOptions?.reveal === r8Vscode.TaskRevealKind.Always &&
                    r8LastPtyExitCode === 0 &&
                    ptyText.includes('Target:') &&
                    ptyText.includes('NATIVE_TERM_1') &&
                    ptyText.includes('linkIndex=1') &&
                    ptyText.includes('Firmware:') &&
                    ptyText.includes('MRSFunc_FlashOperationExB') &&
                    /succeeded/i.test(ptyText),
                  JSON.stringify({ taskDef: r8LastNativeTask?.definition, reveal: r8LastNativeTask?.presentationOptions?.reveal, ptyExitCode: r8LastPtyExitCode, ptyText })
                );

                // Download to All WCH-Links (Windows index >= 1) ALSO opens dedicated mrvc-flash
                // Pseudoterminal tasks (clearing only on stepIndex === 0) AND forwards stage output
                // into the MRVC Download All output channel.
                // R15-nit-5: capture chunks and exit codes PER TASK so step/device cross-wiring fails.
                const batchTasksSeen = [];
                const origExecTask = r8Vscode.tasks.executeTask;
                r8LastNativeTask = null;
                r8LastPtyChunks = [];
                r8LastPtyExitCode = null;
                r8ChannelLines.length = 0;
                r8EnumList = [
                  { index: 1, mode: 'rv', deviceId: 'sn:BATCH_TERM_1', serial: 'BATCH_TERM_1', label: '#1 WCH-Link [SN:BATCH_TERM_1]' },
                  { index: 2, mode: 'rv', deviceId: 'sn:BATCH_TERM_2', serial: 'BATCH_TERM_2', label: '#2 WCH-Link [SN:BATCH_TERM_2]' },
                ];
                r8ResetMode = 'nrst';
                r8FlashFail = false;
                r8Vscode.tasks.executeTask = async (task) => {
                  const rec = {
                    type: task?.definition?.type,
                    reveal: task?.presentationOptions?.reveal,
                    clear: task?.presentationOptions?.clear,
                    chunks: [],
                    exitCode: null,
                  };
                  batchTasksSeen.push(rec);
                  if (task?.execution && typeof task.execution.cb === 'function') {
                    const origCb = task.execution.cb;
                    task.execution.cb = async () => {
                      const pty = await origCb();
                      pty.onDidWrite((c) => rec.chunks.push(c));
                      pty.onDidClose((code) => {
                        rec.exitCode = code;
                      });
                      return pty;
                    };
                  }
                  return origExecTask(task);
                };
                let batchTermSum;
                try {
                  batchTermSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
                } finally {
                  r8Vscode.tasks.executeTask = origExecTask;
                }
                const t1Text = (batchTasksSeen[0]?.chunks ?? []).join('');
                const t2Text = (batchTasksSeen[1]?.chunks ?? []).join('');
                check(
                  'native-term-batch / R15-nit-5 (win32): Download to All WCH-Links opens per-probe mrvc-flash terminal tasks with exact step/device pairing, exitCode 0, and Output channel logs',
                  batchTermSum?.succeeded === 2 &&
                    batchTasksSeen.length === 2 &&
                    batchTasksSeen[0].type === 'mrvc-flash' &&
                    batchTasksSeen[0].reveal === r8Vscode.TaskRevealKind.Always &&
                    batchTasksSeen[0].clear === true &&
                    batchTasksSeen[0].exitCode === 0 &&
                    t1Text.includes('[1/2]') &&
                    t1Text.includes('BATCH_TERM_1') &&
                    !t1Text.includes('[2/2]') &&
                    !t1Text.includes('BATCH_TERM_2') &&
                    t1Text.includes('MRSFunc_FlashOperationExB') &&
                    batchTasksSeen[1].type === 'mrvc-flash' &&
                    batchTasksSeen[1].reveal === r8Vscode.TaskRevealKind.Always &&
                    batchTasksSeen[1].clear === false &&
                    batchTasksSeen[1].exitCode === 0 &&
                    t2Text.includes('[2/2]') &&
                    t2Text.includes('BATCH_TERM_2') &&
                    !t2Text.includes('[1/2]') &&
                    !t2Text.includes('BATCH_TERM_1') &&
                    t2Text.includes('MRSFunc_FlashOperationExB') &&
                    r8ChannelLines.some((l) => /BATCH_TERM_1.*MRSFunc_FlashOperationExB/.test(l)) &&
                    r8ChannelLines.some((l) => /BATCH_TERM_2.*MRSFunc_FlashOperationExB/.test(l)),
                  JSON.stringify({ batchTermSum, batchTasksSeen, r8ChannelLines })
                );

                // R15-P3-13: closing a native mrvc-flash terminal (pty.close() + immediate task end before
                // bridge resolves) must classify as cancelled (NOT "task failed to start") and stop Download-All.
                const origExecTask13 = r8Vscode.tasks.executeTask;
                r8Errs.length = 0;
                r8Infos.length = 0;
                r8EnumList = [
                  { index: 1, mode: 'rv', deviceId: 'sn:PTY_CLOSE_1', serial: 'PTY_CLOSE_1', label: '#1 WCH-Link [SN:PTY_CLOSE_1]' },
                  { index: 2, mode: 'rv', deviceId: 'sn:PTY_CLOSE_2', serial: 'PTY_CLOSE_2', label: '#2 WCH-Link [SN:PTY_CLOSE_2]' },
                ];
                r8ResetMode = 'nrst';
                r8Vscode.tasks.executeTask = async (task) => {
                  let ptyRef = null;
                  const exec = { task, terminate() { ptyRef?.close?.(); } };
                  if (task?.execution && typeof task.execution.cb === 'function') {
                    Promise.resolve()
                      .then(() => task.execution.cb())
                      .then((pty) => {
                        ptyRef = pty;
                        // Simulate user closing the terminal tab before runWlinkFlash finishes
                        pty.close();
                        for (const cb of [...r8TaskEndCbs]) cb({ execution: exec, exitCode: undefined });
                      });
                  }
                  return exec;
                };
                let ptyCloseBatchSum;
                try {
                  await flashMod8.flashProject({ active: dualProj, setActive() {} }, dualProj);
                  ptyCloseBatchSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
                } finally {
                  r8Vscode.tasks.executeTask = origExecTask13;
                }
                check(
                  'R15-P3-13 (win32): closing native mrvc-flash terminal classifies as cancelled (not failed to start) and skips remaining probes in Download-All',
                  r8Errs.length === 0 &&
                    r8Infos.some((m) => /cancelled|已取消/i.test(m)) &&
                    ptyCloseBatchSum?.cancelled === true &&
                    ptyCloseBatchSum?.cancelledCount === 1 &&
                    ptyCloseBatchSum?.failed === 0 &&
                    ptyCloseBatchSum?.skipped === 1 &&
                    ptyCloseBatchSum?.outcomes?.[0]?.status === 'cancelled' &&
                    ptyCloseBatchSum?.outcomes?.[1]?.status === 'skipped',
                  JSON.stringify({ r8Errs, r8Infos, ptyCloseBatchSum })
                );

                // CustomExecution callback-reuse regression: VS Code caches CustomExecution callbacks
                // by (definition, name, source) when reusing a dedicated terminal across runs (e.g.
                // Download to All [2/2] followed by single Download, or repeated native Power-Off Reset).
                // Even when executeTask invokes Run #1's cached callback during Run #2, Run #2 must
                // execute its OWN parameters/banner, write its OWN result (no false "failed to start"),
                // and a stale manual re-run with no active slot must fail cleanly without flashing.
                {
                  const origExecReuse = r8Vscode.tasks.executeTask;
                  const cachedCbs = new Map();
                  let reusedCbHits = 0;
                  const reuseRunLogs = [];
                  r8Vscode.tasks.executeTask = async (task) => {
                    const cacheKey = JSON.stringify([task?.definition, task?.name, task?.source]);
                    let cb = task?.execution?.cb;
                    if (typeof cb === 'function') {
                      if (cachedCbs.has(cacheKey)) {
                        cb = cachedCbs.get(cacheKey);
                        reusedCbHits++;
                      } else {
                        cachedCbs.set(cacheKey, cb);
                      }
                    }
                    const rec = { key: cacheKey, chunks: [], exitCode: null };
                    reuseRunLogs.push(rec);
                    let ptyRef = null;
                    const exec = { task, terminate() { ptyRef?.close?.(); } };
                    if (typeof cb === 'function') {
                      Promise.resolve()
                        .then(() => cb())
                        .then((pty) => {
                          ptyRef = pty;
                          pty.onDidWrite((c) => rec.chunks.push(c));
                          pty.onDidClose((code) => {
                            rec.exitCode = code;
                            for (const fn of [...r8TaskEndCbs]) fn({ execution: exec, exitCode: code });
                          });
                          pty.open();
                        });
                    }
                    return exec;
                  };
                  r8Errs.length = 0;
                  r8Infos.length = 0;
                  r8ResetMode = 'nrst';
                  r8FlashFail = false;
                  let reuseBatchSum;
                  let orphanExit = null;
                  let orphanText = '';
                  const callsBeforeOrphan = { count: 0 };
                  try {
                    // Run 1: Download to All [1/2] + [2/2] -> caches the CustomExecution callback on [1/2]
                    r8EnumList = [
                      { index: 1, mode: 'rv', deviceId: 'sn:REUSE_B1', serial: 'REUSE_B1', label: '#1 WCH-Link [SN:REUSE_B1]' },
                      { index: 2, mode: 'rv', deviceId: 'sn:REUSE_B2', serial: 'REUSE_B2', label: '#2 WCH-Link [SN:REUSE_B2]' },
                    ];
                    reuseBatchSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
                    // Run 2: single Download on the same project with a different probe -> reuses Run 1's callback!
                    r8EnumList = [
                      { index: 1, mode: 'rv', deviceId: 'sn:REUSE_SINGLE', serial: 'REUSE_SINGLE', label: '#1 WCH-Link [SN:REUSE_SINGLE]' },
                    ];
                    await flashMod8.flashProject({ active: dualProj, setActive() {} }, dualProj);
                    // Run 3 & 4: repeated native Power-Off Reset (off + on twice) reusing cached power callbacks
                    r8ResetMode = 'powerOff';
                    await flashMod8.flashProject({ active: dualProj, setActive() {} }, dualProj);
                    r8EnumList = [
                      { index: 1, mode: 'rv', deviceId: 'sn:REUSE_PWR2', serial: 'REUSE_PWR2', label: '#1 WCH-Link [SN:REUSE_PWR2]' },
                    ];
                    await flashMod8.flashProject({ active: dualProj, setActive() {} }, dualProj);
                    // Orphan manual "Rerun Last Task" after slot disposal must NOT invoke runWlinkFlash
                    callsBeforeOrphan.count = r8FlashCallIdx;
                    const cachedFlashCb = [...cachedCbs.entries()].find(([k]) => k.includes('"task":"flash"'))?.[1];
                    if (cachedFlashCb) {
                      const orphanPty = await cachedFlashCb();
                      const oChunks = [];
                      orphanPty.onDidWrite((c) => oChunks.push(c));
                      await new Promise((resolve) => {
                        orphanPty.onDidClose((code) => {
                          orphanExit = code;
                          resolve();
                        });
                        orphanPty.open();
                      });
                      orphanText = oChunks.join('');
                    }
                  } finally {
                    r8Vscode.tasks.executeTask = origExecReuse;
                    r8ResetMode = 'nrst';
                  }
                  const singleRunText = (reuseRunLogs[2]?.chunks ?? []).join('');
                  const pwr2OffText = (reuseRunLogs[6]?.chunks ?? []).join('');
                  check(
                    'native-term callback reuse (win32): cached CustomExecution callbacks dispatch to active run for Download-All -> single Download and repeated native Power-Off Reset without false failed-to-start',
                    reuseBatchSum?.succeeded === 2 &&
                      reusedCbHits >= 4 &&
                      r8Errs.length === 0 &&
                      reuseRunLogs[2]?.exitCode === 0 &&
                      singleRunText.includes('REUSE_SINGLE') &&
                      !singleRunText.includes('[1/2]') &&
                      !singleRunText.includes('[2/2]') &&
                      /succeeded/i.test(singleRunText) &&
                      pwr2OffText.includes('REUSE_PWR2') &&
                      orphanExit === 1 &&
                      /cannot be re-run directly/i.test(orphanText) &&
                      r8FlashCallIdx === callsBeforeOrphan.count,
                    JSON.stringify({ reuseBatchSum, reusedCbHits, r8Errs, r8Infos, singleRunText, pwr2OffText, orphanExit, orphanText, callsDelta: r8FlashCallIdx - callsBeforeOrphan.count })
                  );
                }

                // R15-P3-14: DAP -> RV switch polling must NOT treat an unrelated RV probe arriving while
                // the target DAP probe is still in dapDevices as a successful re-enumeration.
                {
                  const origSwitchDap = wlink.switchWchLinkDapToRv;
                  const prevCommLib = r8CommLibReturn;
                  const prevWarnPick = r8Vscode.window.showWarningMessage;
                  r8CommLibReturn = { dir: fakeIde, mcuDll: path.join(fakeIde, 'McuCompilerDll.dll') };
                  wlink.switchWchLinkDapToRv = async () => ({ ok: true, switched: true, linkId: 18, linkName: 'WCH-LinkE' });
                  // Reload wlinkPicker with stubbed switchWchLinkDapToRv & enumerateWchLinks
                  const origEnumW = wlinkDevices.enumerateWchLinks;
                  let pollCalls = 0;
                  let pollMode = 'unrelated-rv';
                  const dapProbe = { index: 0, mode: 'dap', deviceId: 'sn:DAP_TARGET', serial: 'DAP_TARGET', location: 'LOC_DAP1', label: '#0 WCH-Link (DAP mode) [SN:DAP_TARGET]' };
                  const origLoadDap = Module._load;
                  Module._load = function (req, par, isMain) {
                    if (req === '../core/wlink') {
                      return {
                        ...origLoadDap.apply(this, arguments),
                        resolveCommLib: () => r8CommLibReturn,
                        switchWchLinkDapToRv: async () => ({ ok: true, switched: true, linkId: 18, linkName: 'WCH-LinkE' }),
                      };
                    }
                    if (req === '../core/wlinkDevices') {
                      return {
                        ...wlinkDevices,
                        enumerateWchLinks: async () => {
                          pollCalls++;
                          if (pollMode === 'unrelated-rv') {
                            return {
                              devices: [{ index: 0, mode: 'rv', deviceId: 'sn:OTHER_RV', serial: 'OTHER_RV', location: 'LOC_OTHER', label: '#0 WCH-Link [SN:OTHER_RV]' }],
                              dapDevices: [dapProbe],
                            };
                          }
                          return {
                            devices: [{ index: 0, mode: 'rv', deviceId: 'sn:DAP_TARGET', serial: 'DAP_TARGET', location: 'LOC_DAP1', label: '#0 WCH-Link [SN:DAP_TARGET]' }],
                            dapDevices: [],
                          };
                        },
                      };
                    }
                    return origLoadDap.apply(this, arguments);
                  };
                  delete require.cache[pickerPath8];
                  const pickerMod14 = require(pickerPath8);
                  r8Vscode.window.showWarningMessage = async (_msg, ...btns) => btns[0];
                  let resUnrelated, resReal;
                  try {
                    pollMode = 'unrelated-rv';
                    resUnrelated = await pickerMod14.promptDapSwitch(
                      { kind: 'ide', root: fakeIde, resourcesDir: platDir },
                      [dapProbe],
                      { currentRvCount: 0, pollDelayMs: 1 }
                    );
                    pollMode = 'real-switched';
                    resReal = await pickerMod14.promptDapSwitch(
                      { kind: 'ide', root: fakeIde, resourcesDir: platDir },
                      [dapProbe],
                      { currentRvCount: 0, pollDelayMs: 1 }
                    );
                  } finally {
                    Module._load = origLoadDap;
                    r8Vscode.window.showWarningMessage = prevWarnPick;
                    r8CommLibReturn = prevCommLib;
                    wlink.switchWchLinkDapToRv = origSwitchDap;
                    wlinkDevices.enumerateWchLinks = origEnumW;
                    delete require.cache[pickerPath8];
                  }
                  check(
                    'R15-P3-14: DAP->RV switch polling rejects unrelated RV arrival while DAP target remains in dapDevices, and succeeds once target itself re-enumerates as RV',
                    resUnrelated?.action === 'switched' &&
                      resUnrelated?.reenumerated === false &&
                      resReal?.action === 'switched' &&
                      resReal?.reenumerated === true &&
                      resReal?.devices?.[0]?.deviceId === 'sn:DAP_TARGET',
                    JSON.stringify({ pollCalls, resUnrelated, resReal })
                  );
                }

                // R15-P3-10 (extension Download-All): receipt-only deviceId binding (no wchlink-target.json)
                // must NOT be downgraded to a deviceId-less receipt when >=2 OTHER probes succeed.
                {
                  const projExtRcptOnly = makeR2Proj('r15-ext-rcpt-only');
                  const pExt = flash.buildFlashPlan({
                    buildDir: path.join(projExtRcptOnly, 'obj'),
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    firmware: path.join(projExtRcptOnly, 'obj', 'r15-ext-rcpt-only.hex'),
                    eraseAll: false,
                    banks: 1,
                  });
                  flashAck.writeFlashAck(
                    projExtRcptOnly,
                    flashAck.fingerprintFlashPlan({
                      scriptText: pExt.scriptText,
                      firmware: path.join(projExtRcptOnly, 'obj', 'r15-ext-rcpt-only.hex'),
                      boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                      openocdExe: stubOcd,
                      address: '0x08000000',
                      verify: true,
                      reset: true,
                      eraseAll: false,
                      banks: 1,
                      powerOn: null,
                      deviceId: 'sn:RCPT_ONLY_BOUND',
                      linkMode: 'multi',
                    })
                  );
                  const projExtObj = {
                    projectName: 'r15-ext-rcpt-only',
                    root: projExtRcptOnly,
                    buildDir: path.join(projExtRcptOnly, 'obj'),
                    hexPath: path.join(projExtRcptOnly, 'obj', 'r15-ext-rcpt-only.hex'),
                    toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                    template: { values: { Address: '0x08000000', 'Target Path': 'obj/r15-ext-rcpt-only.hex', Series: 'CH32V307', MCU: 'CH32V307VCT6' } },
                    cproject: { configName: 'obj', targetName: 'r15-ext-rcpt-only', outputPrefix: '', isDualCore: false },
                    reload() {},
                  };
                  r8EnumList = [
                    { index: 1, mode: 'rv', deviceId: 'sn:OTHER_P1', serial: 'OTHER_P1', label: '#1 WCH-Link [SN:OTHER_P1]' },
                    { index: 2, mode: 'rv', deviceId: 'sn:OTHER_P2', serial: 'OTHER_P2', label: '#2 WCH-Link [SN:OTHER_P2]' },
                  ];
                  r8ResetMode = 'nrst';
                  r8FlashFail = false;
                  const extBatchSum = await flashMod8.flashAllWchLinksCmd({ active: projExtObj, setActive() {} }, projExtObj);
                  const ackAfterExt = flashAck.readFlashAck(projExtRcptOnly);
                  check(
                    'R15-P3-10 (extension Download-All): receipt-only deviceId binding is preserved when >=2 other probes succeed',
                    extBatchSum?.succeeded === 2 && ackAfterExt?.plan?.deviceId === 'sn:RCPT_ONLY_BOUND',
                    JSON.stringify({ extBatchSum, ackAfterExt: ackAfterExt?.plan })
                  );
                }

                // review 12-22: a receipt from ANOTHER machine (machine mismatch) must not count
                // as a receipt-only binding for Download-All — once every probe succeeds the
                // stale foreign receipt is replaced by a fresh deviceId-less same-machine one
                // (matching the MCP routing-context machine check)
                {
                  const projForeignRcpt = makeR2Proj('r1522-foreign-rcpt');
                  const pFor = flash.buildFlashPlan({
                    buildDir: path.join(projForeignRcpt, 'obj'),
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    firmware: path.join(projForeignRcpt, 'obj', 'r1522-foreign-rcpt.hex'),
                    eraseAll: false,
                    banks: 1,
                  });
                  flashAck.writeFlashAck(
                    projForeignRcpt,
                    flashAck.fingerprintFlashPlan({
                      scriptText: pFor.scriptText,
                      firmware: path.join(projForeignRcpt, 'obj', 'r1522-foreign-rcpt.hex'),
                      boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                      openocdExe: stubOcd,
                      address: '0x08000000',
                      verify: true,
                      reset: true,
                      eraseAll: false,
                      banks: 1,
                      powerOn: null,
                      deviceId: 'sn:FOREIGN_BOUND',
                      linkMode: 'multi',
                    })
                  );
                  const foreignAckPath = path.join(projForeignRcpt, '.vscode', 'mrvc', 'flash-verified.json');
                  const foreignAck = JSON.parse(fs.readFileSync(foreignAckPath, 'utf8'));
                  foreignAck.machine = '00000000000000000000000000000000';
                  fs.writeFileSync(foreignAckPath, JSON.stringify(foreignAck, null, 1), 'utf8');
                  const projForeignObj = {
                    projectName: 'r1522-foreign-rcpt',
                    root: projForeignRcpt,
                    buildDir: path.join(projForeignRcpt, 'obj'),
                    hexPath: path.join(projForeignRcpt, 'obj', 'r1522-foreign-rcpt.hex'),
                    toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                    template: { values: { Address: '0x08000000', 'Target Path': 'obj/r1522-foreign-rcpt.hex', Series: 'CH32V307', MCU: 'CH32V307VCT6' } },
                    cproject: { configName: 'obj', targetName: 'r1522-foreign-rcpt', outputPrefix: '', isDualCore: false },
                    reload() {},
                  };
                  r8EnumList = [
                    { index: 1, mode: 'rv', deviceId: 'sn:OTHER_P1', serial: 'OTHER_P1', label: '#1 WCH-Link [SN:OTHER_P1]' },
                    { index: 2, mode: 'rv', deviceId: 'sn:OTHER_P2', serial: 'OTHER_P2', label: '#2 WCH-Link [SN:OTHER_P2]' },
                  ];
                  r8ResetMode = 'nrst';
                  r8FlashFail = false;
                  const foreignSum = await flashMod8.flashAllWchLinksCmd({ active: projForeignObj, setActive() {} }, projForeignObj);
                  const ackAfterForeign = flashAck.readFlashAck(projForeignRcpt);
                  check(
                    'review 12-22: foreign-machine receipt is not a Download-All binding — fresh deviceId-less receipt is written when all probes succeed',
                    foreignSum?.succeeded === 2 &&
                      ackAfterForeign !== null &&
                      ackAfterForeign.plan !== null &&
                      ackAfterForeign.plan.deviceId === undefined &&
                      ackAfterForeign.machine === flashAck.machineId(),
                    JSON.stringify({ foreignSum, ack: ackAfterForeign?.plan, machine: ackAfterForeign?.machine })
                  );
                }
              }
              r8ResetMode = 'powerOff';

              // R11-P3-8: user clicks Cancel DURING post-failure power restore -> probe #1 stays `failed` (keeps real flash error), probe #2 is `skipped`
              r8EnumList = [
                { index: 1, mode: 'rv', deviceId: 'sn:RESTORE_CAN1', serial: 'RESTORE_CAN1', label: '#1 WCH-Link [SN:RESTORE_CAN1]' },
                { index: 2, mode: 'rv', deviceId: 'sn:RESTORE_CAN2', serial: 'RESTORE_CAN2', label: '#2 WCH-Link [SN:RESTORE_CAN2]' },
              ];
              r8FlashCallIdx = 0;
              r8FlashFail = true;
              r8CancelInRestore = true;
              r8RestoreFail = false;
              r8ChannelLines.length = 0;
              const failCancelSum = await flashMod8.flashAllWchLinksCmd({ active: dualProj, setActive() {} }, dualProj);
              r8ResetMode = 'nrst';
              r8FlashFail = false;
              r8CancelInRestore = false;
              check(
                'R11-P3-8: cancel during post-failure power restore keeps probe #1 classified as failed (preserves FLASH_VERIFY_BOOM) and skips probe #2',
                failCancelSum?.failed === 1 &&
                  failCancelSum?.cancelledCount === 0 &&
                  failCancelSum?.skipped === 1 &&
                  failCancelSum?.cancelled === true &&
                  failCancelSum?.outcomes?.[0]?.status === 'failed' &&
                  /FLASH_VERIFY_BOOM/.test(failCancelSum?.outcomes?.[0]?.reason ?? '') &&
                  failCancelSum?.outcomes?.[1]?.status === 'skipped' &&
                  r8ChannelLines.some((l) => /\[FAIL\].*FLASH_VERIFY_BOOM/.test(l)),
                JSON.stringify({ failCancelSum, r8ChannelLines })
              );

              // R10-P3-9 (real R9-P3-3 execution): powerOffResetCmd with offline binding + explicit idx: pick writes deviceId-less power-verified.json
              const projPwrExp = makeR2Proj('r10-pwr-explicit');
              wlinkDevices.writeWchLinkBinding(projPwrExp, { deviceId: 'sn:OFFLINE_OLD_PWR', label: '#0 WCH-Link [SN:OFFLINE_OLD_PWR]' });
              r8EnumList = [
                { index: 1, mode: 'rv', deviceId: 'idx:1', label: '#1 WCH-Link [idx:1]' },
                { index: 2, mode: 'rv', deviceId: 'idx:2', label: '#2 WCH-Link [idx:2]' },
              ];
              const pwrExpProj = {
                projectName: 'r10-pwr-explicit',
                root: projPwrExp,
                buildDir: path.join(projPwrExp, 'obj'),
                hexPath: path.join(projPwrExp, 'obj', 'r10-pwr-explicit.hex'),
                toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                cproject: { configName: 'obj', targetName: 'r10-pwr-explicit', outputPrefix: '', isDualCore: false },
                template: { values: { Address: '0x08000000', 'Target Path': 'obj/r10-pwr-explicit.hex', Series: 'CH32V307', MCU: 'CH32V307VCT6' } },
                reload() {},
              };
              const powerMod8 = require(powerPath8);
              await powerMod8.powerOffResetCmd({ active: pwrExpProj, setActive() {} });
              const pwrExpAck = flashAck.readPowerAck(projPwrExp);
              check(
                'R10-P3-9 / R9-P3-3: powerOffResetCmd writes deviceId-less power-verified.json after explicit session-only QuickPick',
                pwrExpAck !== null &&
                  !pwrExpAck.corrupt &&
                  pwrExpAck.plan.deviceId === undefined &&
                  pwrExpAck.plan.linkMode === 'multi',
                JSON.stringify(pwrExpAck)
              );
            } else {
              console.log('SKIP: R9-P3-4 / R10-P3-6 / R10-P3-9 / R11-P3-7 / R11-P3-8 win32 native power tests require win32');
            }

            // R12-nit-7: platform-independent (non-native OpenOCD index 0) Download-All recovery test covering R11-P3-7 & R11-P3-8 on POSIX + win32
            {
              const xplatProj = {
                ...lateProj,
                toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                cproject: { ...lateProj.cproject, isDualCore: false },
                template: { values: { Address: '0x08000000', 'Target Path': 'obj/r8-late-build.hex', Series: 'CH32V307', MCU: 'CH32V307VCT6' } },
              };
              r8EnumList = [
                { index: 0, mode: 'rv', deviceId: 'sn:XPLAT_P0', serial: 'XPLAT_P0', label: '#0 WCH-Link [SN:XPLAT_P0]' },
                { index: 0, mode: 'rv', deviceId: 'sn:XPLAT_P1', serial: 'XPLAT_P1', label: '#0 WCH-Link [SN:XPLAT_P1]' },
              ];
              r8ResetMode = 'powerOff';
              r8Warns.length = 0;
              r8ChannelLines.length = 0;
              r8ChannelShown = 0;
              let xplatStep = 0;
              r8TaskWaitHandler = async (task) => {
                xplatStep++;
                const args = task?.execution?.args ?? [];
                const logIdx = args.indexOf('-l');
                const taskKind = task?.definition?.task;
                if (taskKind === 'power-off') {
                  if (logIdx >= 0 && args[logIdx + 1]) fs.writeFileSync(args[logIdx + 1], 'MRVC_POWER_OFF_OK\n', 'utf8');
                  return 0;
                }
                if (taskKind === 'power-on') {
                  // Cancel DURING post-failure ON restore AND fail ON restore!
                  r8CurrentToken?.cancel();
                  return 3;
                }
                return 2; // main flash fails!
              };
              let xplatSum;
              try {
                xplatSum = await flashMod8.flashAllWchLinksCmd({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }
              check(
                'R12-nit-7 (cross-platform): OpenOCD Download-All fail + cancel-during-failed-restore keeps probe #0 failed, skips #1, and warns restore failed',
                xplatSum?.failed === 1 &&
                  xplatSum?.cancelledCount === 0 &&
                  xplatSum?.skipped === 1 &&
                  xplatSum?.outcomes?.[0]?.status === 'failed' &&
                  /power restore failed/i.test(xplatSum?.outcomes?.[0]?.reason ?? '') &&
                  r8ChannelShown >= 1 &&
                  r8Warns.some((w) => /power restore failed/i.test(w.msg)),
                JSON.stringify({ xplatSum, r8Warns })
              );

              // R13-nit-8 (a): cross-platform OpenOCD cancel-branch restore failure (flash.ts:367 `anyRestoreFailed`)
              r8ResetMode = 'powerOff';
              r8Warns.length = 0;
              r8ChannelLines.length = 0;
              r8ChannelShown = 0;
              r8TaskWaitHandler = async (task) => {
                const args = task?.execution?.args ?? [];
                const logIdx = args.indexOf('-l');
                const taskKind = task?.definition?.task;
                if (taskKind === 'power-off') {
                  if (logIdx >= 0 && args[logIdx + 1]) fs.writeFileSync(args[logIdx + 1], 'MRVC_POWER_OFF_OK\n', 'utf8');
                  return 0;
                }
                if (taskKind === 'power-on') return 3; // ON restore fails (no marker)
                r8CurrentToken?.cancel(); // user cancels during main flash!
                return 1;
              };
              let xplatCanSum;
              try {
                xplatCanSum = await flashMod8.flashAllWchLinksCmd({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }
              const xplatCanWarns = [...r8Warns];
              const xplatCanLines = [...r8ChannelLines];
              const xplatCanShown = r8ChannelShown;

              // R13-nit-8 (b): cross-platform OpenOCD non-cancel partial batch warning suffix (flash.ts:448)
              r8ResetMode = 'powerOff';
              r8Warns.length = 0;
              r8ChannelLines.length = 0;
              r8ChannelShown = 0;
              let xplatFlashN = 0;
              r8TaskWaitHandler = async (task) => {
                const args = task?.execution?.args ?? [];
                const logIdx = args.indexOf('-l');
                const taskKind = task?.definition?.task;
                if (taskKind === 'power-off') {
                  if (logIdx >= 0 && args[logIdx + 1]) fs.writeFileSync(args[logIdx + 1], 'MRVC_POWER_OFF_OK\n', 'utf8');
                  return 0;
                }
                if (taskKind === 'power-on') return 3; // ON restore fails on failed probe #1
                xplatFlashN++;
                return xplatFlashN === 1 ? 0 : 2; // #0 succeeds, #1 fails!
              };
              let xplatPartialSum;
              try {
                xplatPartialSum = await flashMod8.flashAllWchLinksCmd({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }
              const xplatPartialWarns = [...r8Warns];

              // R13-nit-8 (c) & R13-nit-10: cross-platform single-device OFF fail + cancel-during-ON-restore vs genuine OFF cancel (+ Download-All genuine OFF cancel)
              r8EnumList = [
                { index: 0, mode: 'rv', deviceId: 'sn:XPLAT_SINGLE', serial: 'XPLAT_SINGLE', label: '#0 WCH-Link [SN:XPLAT_SINGLE]' },
              ];
              r8ResetMode = 'powerOff';
              r8Errs.length = 0;
              r8Infos.length = 0;
              r8Warns.length = 0;
              const xplatSingleFailTasks = [];
              r8TaskWaitHandler = async (task) => {
                const args = task?.execution?.args ?? [];
                const logIdx = args.indexOf('-l');
                const taskKind = task?.definition?.task;
                xplatSingleFailTasks.push(taskKind);
                if (taskKind === 'power-off') return 1; // OFF fails (not cancelled)
                if (taskKind === 'power-on') {
                  r8CurrentToken?.cancel();
                  if (logIdx >= 0 && args[logIdx + 1]) fs.writeFileSync(args[logIdx + 1], 'MRVC_POWER_ON_OK\n', 'utf8');
                  return 0;
                }
                return 0;
              };
              try {
                await flashMod8.flashProject({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }
              const xplatSingleOffFailOk =
                xplatSingleFailTasks.join(',') === 'power-off,power-on' &&
                r8Errs.length >= 1 &&
                r8Infos.some((i) => /operation failed after power-off.*restored/i.test(i)) &&
                r8Warns.length === 0 &&
                !r8Infos.some((i) => /cancelled|已取消/i.test(i));

              // R13-nit-10 (a): genuine OFF cancel on single-device Download -> NO error, shows downloadCancelled + powerCancelRestored
              r8ResetMode = 'powerOff';
              r8Errs.length = 0;
              r8Infos.length = 0;
              r8Warns.length = 0;
              const xplatSingleCanTasks = [];
              r8TaskWaitHandler = async (task) => {
                const args = task?.execution?.args ?? [];
                const logIdx = args.indexOf('-l');
                const taskKind = task?.definition?.task;
                xplatSingleCanTasks.push(taskKind);
                if (taskKind === 'power-off') {
                  r8CurrentToken?.cancel(); // genuine cancel DURING OFF pass!
                  return 1;
                }
                if (taskKind === 'power-on') {
                  if (logIdx >= 0 && args[logIdx + 1]) fs.writeFileSync(args[logIdx + 1], 'MRVC_POWER_ON_OK\n', 'utf8');
                  return 0;
                }
                return 0;
              };
              try {
                await flashMod8.flashProject({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }
              const xplatSingleGenuineCanOk =
                xplatSingleCanTasks.join(',') === 'power-off,power-on' &&
                r8Errs.length === 0 &&
                r8Infos.some((i) => /download of .*was cancelled|已取消下载/i.test(i)) &&
                r8Infos.some((i) => /download cancelled after power-off.*target power .*restored|下载在断电后已取消.*恢复目标供电/i.test(i)) &&
                !r8Infos.some((i) => /operation failed after power-off|断电后操作失败/i.test(i));

              // R14-nit-8: genuine OFF cancel + ON restore fails -> powerCancelStillOff warning
              r8ResetMode = 'powerOff';
              r8Errs.length = 0;
              r8Infos.length = 0;
              r8Warns.length = 0;
              r8TaskWaitHandler = async (task) => {
                const taskKind = task?.definition?.task;
                if (taskKind === 'power-off') {
                  r8CurrentToken?.cancel();
                  return 1;
                }
                if (taskKind === 'power-on') return 3; // ON restore fails!
                return 0;
              };
              try {
                await flashMod8.flashProject({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }
              const xplatSingleCanStillOffOk =
                r8Warns.some((w) => /download cancelled after power-off.*failed|下载在断电后已取消.*恢复目标供电失败/i.test(w.msg)) &&
                !r8Warns.some((w) => /operation failed after power-off|断电后操作失败/i.test(w.msg));

              // R13-nit-10 (b): genuine OFF cancel on Download-All -> outcomes[0] cancelled (not failed!), probe #1 skipped
              r8EnumList = [
                { index: 0, mode: 'rv', deviceId: 'sn:XPLAT_P0', serial: 'XPLAT_P0', label: '#0 WCH-Link [SN:XPLAT_P0]' },
                { index: 0, mode: 'rv', deviceId: 'sn:XPLAT_P1', serial: 'XPLAT_P1', label: '#0 WCH-Link [SN:XPLAT_P1]' },
              ];
              r8ResetMode = 'powerOff';
              r8TaskWaitHandler = async (task) => {
                const args = task?.execution?.args ?? [];
                const logIdx = args.indexOf('-l');
                const taskKind = task?.definition?.task;
                if (taskKind === 'power-off') {
                  r8CurrentToken?.cancel();
                  return 1;
                }
                if (taskKind === 'power-on') {
                  if (logIdx >= 0 && args[logIdx + 1]) fs.writeFileSync(args[logIdx + 1], 'MRVC_POWER_ON_OK\n', 'utf8');
                  return 0;
                }
                return 0;
              };
              let xplatBatchOffCanSum;
              try {
                xplatBatchOffCanSum = await flashMod8.flashAllWchLinksCmd({ active: xplatProj, setActive() {} }, xplatProj);
              } finally {
                r8TaskWaitHandler = null;
                r8ResetMode = 'nrst';
              }

              check(
                'R13-nit-8 / R13-nit-10 (cross-platform): cancel-branch restore fail, partial suffix, single OFF fail+cancel, and genuine OFF cancel (single+batch) all pass',
                xplatCanSum?.outcomes?.[0]?.status === 'cancelled' &&
                  /power restore failed/i.test(xplatCanSum?.outcomes?.[0]?.reason ?? '') &&
                  xplatCanLines.some((l) => /\[CANCEL\].*power restore failed/i.test(l)) &&
                  xplatCanShown >= 1 &&
                  xplatCanWarns.some((w) => /power restore failed/i.test(w.msg)) &&
                  xplatPartialSum?.succeeded === 1 &&
                  xplatPartialSum?.failed === 1 &&
                  xplatPartialSum?.cancelled === false &&
                  xplatPartialWarns.some((w) => /1\/2 succeeded, 1 failed.*power restore failed/i.test(w.msg)) &&
                  xplatSingleOffFailOk &&
                  xplatSingleGenuineCanOk &&
                  xplatSingleCanStillOffOk &&
                  xplatBatchOffCanSum?.outcomes?.[0]?.status === 'cancelled' &&
                  xplatBatchOffCanSum?.outcomes?.[0]?.reason === 'cancelled' &&
                  xplatBatchOffCanSum?.cancelledCount === 1 &&
                  xplatBatchOffCanSum?.cancelled === true &&
                  xplatBatchOffCanSum?.failed === 0 &&
                  xplatBatchOffCanSum?.skipped === 1,
                JSON.stringify({ xplatCanSum, xplatCanWarns, xplatCanShown, xplatPartialSum, xplatPartialWarns, xplatSingleOffFailOk, xplatSingleGenuineCanOk, xplatBatchOffCanSum })
              );
            }

            // R11-P3-14 / R12-nit-5: restorePowerAfterCancel preflight missing openocd AND missing boardCfg invoke batchUi.onFail
            // without launching a task (with r8ExecuteTaskReject armed so a regression fails fast instead of hanging)
            {
              const powerModPreflight = require(powerPath8);
              const preflightLogs = [];
              let preflightFailOcd = '';
              let preflightFailCfg = '';
              r8ExecuteTaskCalls = 0;
              r8ExecuteTaskReject = new Error('unexpected power task');
              const missingOcdInstall = {
                kind: 'ide',
                root: fakeIde,
                resourcesDir: platDir,
                openocdExe: path.join(SCRATCH, 'does-not-exist-openocd.exe'),
                openocdCfg: path.join(ocdBin, 'wch-riscv.cfg'),
              };
              const missingCfgInstall = {
                kind: 'ide',
                root: fakeIde,
                resourcesDir: platDir,
                openocdExe: stubOcd,
                openocdCfg: path.join(SCRATCH, 'does-not-exist-board.cfg'),
              };
              const preflightCfg = { get: (k, d) => (k === 'openocd.path' ? '' : d) };
              const missingBoardCfg = {
                get: (k, d) => (k === 'openocd.config' ? path.join(SCRATCH, 'does-not-exist-board.cfg') : k === 'openocd.path' ? '' : d),
              };
              const preflightProj = {
                ...lateProj,
                toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                cproject: { ...lateProj.cproject, isDualCore: false },
              };
              try {
                await powerModPreflight.restorePowerAfterCancel(
                  preflightProj,
                  missingOcdInstall,
                  preflightCfg,
                  '3v3',
                  'failed',
                  { multiActive: false },
                  { suppressUi: true, onLog: (l) => preflightLogs.push(l), onFail: (r) => { preflightFailOcd = r; } }
                );
                await powerModPreflight.restorePowerAfterCancel(
                  preflightProj,
                  missingCfgInstall,
                  missingBoardCfg,
                  '3v3',
                  'failed',
                  { multiActive: false },
                  { suppressUi: true, onLog: (l) => preflightLogs.push(l), onFail: (r) => { preflightFailCfg = r; } }
                );
              } finally {
                r8ExecuteTaskReject = null;
              }
              check(
                'R11-P3-14 / R12-nit-5: restorePowerAfterCancel preflight missing openocd AND missing boardCfg both invoke batchUi.onFail without launching a task',
                /does-not-exist-openocd/i.test(preflightFailOcd) &&
                  /does-not-exist-board\.cfg/i.test(preflightFailCfg) &&
                  r8ExecuteTaskCalls === 0 &&
                  preflightLogs.length >= 2,
                JSON.stringify({ preflightFailOcd, preflightFailCfg, r8ExecuteTaskCalls, preflightLogs })
              );
            }

            // R10-P2-1 / R11-nit-4 / R11-P3-12: drive REAL ConfigView webview message handler for inactive projB
            {
              const configViewPath8 = require.resolve('../out/vscode/configView.js');
              delete require.cache[configViewPath8];
              const { ConfigView } = require(configViewPath8);
              const projA10 = makeR2Proj('r10-p2-1-projA');
              const projB10 = makeR2Proj('r10-p2-1-projB');
              const { Cproject } = require('../out/core/cproject.js');
              const { readTemplate } = require('../out/core/templateFile.js');
              const mkFakeProj = (name, rootDir) => ({
                projectName: name,
                root: rootDir,
                buildDir: path.join(rootDir, 'obj'),
                hexPath: path.join(rootDir, 'obj', `${name}.hex`),
                cproject: Cproject.load(rootDir, { repairProject: false }),
                template: readTemplate(rootDir),
                toolchain: () => ({ prefix: 'riscv-none-embed-' }),
                reload() {},
              });
              const pObjA = mkFakeProj('r10-p2-1-projA', projA10);
              const pObjB = mkFakeProj('r10-p2-1-projB', projB10);
              const cvStore = { active: pObjA, all: [pObjA, pObjB], onDidChange: () => ({ dispose() {} }), get: (r) => (r === projB10 ? pObjB : pObjA) };
              const cv = new ConfigView(cvStore, { subscriptions: [], extensionUri: { fsPath: path.join(__dirname, '..') } });
              await cv.show(pObjB);
              r8ExecCommands.length = 0;
              for (const h of r8LastPanelHandlers) {
                await h({ command: 'selectWchLink' });
              }
              delete require.cache[configViewPath8];
              const dispatched = r8ExecCommands.find((x) => x.cmd === 'mrvc.selectWchLink');
              r8EnumList = [
                { index: 0, mode: 'rv', deviceId: 'sn:BIND_FOR_B', serial: 'BIND_FOR_B', label: '#0 WCH-Link [SN:BIND_FOR_B]' },
              ];
              await pickerMod8.selectWchLinkCmd(cvStore, dispatched?.args?.[0]);
              const bindA = wlinkDevices.readWchLinkBinding(projA10);
              const bindB = wlinkDevices.readWchLinkBinding(projB10);
              check(
                'R10-P2-1 / R11-nit-4: real ConfigView selectWchLink message dispatches { project: projB } and binds inactive projB without touching active projA',
                Boolean(dispatched) &&
                  dispatched.args.length === 1 &&
                  dispatched.args[0]?.project === pObjB &&
                  bindA === null &&
                  bindB?.deviceId === 'sn:BIND_FOR_B',
                JSON.stringify({ dispatchedCmd: dispatched?.cmd, sameProjB: dispatched?.args?.[0]?.project === pObjB, bindA, bindB })
              );
            }

            // R10-P3-7 / R11-P3-9 / R11-P3-10 / R11-P3-12: cleanAllConfigs & BuildManager start-failed messages use dedicated localized templates
            {
              const i18nModBm = require('../out/core/i18n.js');
              r8Errs.length = 0;
              r8ExecuteTaskReject = new Error('simulated task provider failure');
              const bm10 = new tasksMod8.BuildManager({
                active: undefined,
                suspendTreeRefresh() {},
                resumeTreeRefresh() {},
                setActive() {},
                reloadProjectQuiet() {},
                noteTreeDirs() {},
              });
              const fakeKey10 = linkLock.normalizeLockProjectRoot(r8RealDir);
              let startFailedSeen = false;
              let startErrSeen = null;
              const code10 = await bm10.executeBuildTask(
                fakeKey10,
                { definition: { type: 'mrvc-build' } },
                undefined,
                undefined,
                (err) => {
                  startFailedSeen = true;
                  startErrSeen = err;
                }
              );
              // Also drive cleanAllConfigs end-to-end under zh-cn so R11-P3-9 & R11-P3-10 are verified on a real caller
              const projCleanFail = makeR2Proj('r11-clean-start-fail');
              fs.writeFileSync(path.join(projCleanFail, 'obj', 'makefile'), 'clean:\n\t@true\n');
              const cleanFailProjObj = {
                projectName: 'r11-clean-start-fail',
                root: projCleanFail,
                buildDir: path.join(projCleanFail, 'obj'),
                cproject: { configurationNames: ['obj'] },
                reload() {},
              };
              i18nModBm.setLanguage('zh-cn');
              try {
                await bm10.cleanAllConfigs({ project: cleanFailProjObj });
              } finally {
                i18nModBm.setLanguage('en');
                r8ExecuteTaskReject = null;
              }
              check(
                'R10-P3-7 / R11-P3-9 / R11-P3-10: executeBuildTask & cleanAllConfigs report start failure via dedicated localized template (not exit code)',
                code10 === undefined &&
                  startFailedSeen === true &&
                  /simulated task provider failure/.test(String(startErrSeen)) &&
                  r8Errs.some((e) => /清理任务启动失败/.test(e) && /simulated task provider failure/.test(e) && !/退出码/.test(e)),
                JSON.stringify({ code10, startFailedSeen, r8Errs })
              );
            }
          } finally {
            Module._load = origLoad8;
            for (const p of [taskRunnerPath8, tasksPath8, pickerPath8, powerPath8, flashPath8, sdiPath8]) delete require.cache[p];
            fs.rmSync(r8TmpBase, { recursive: true, force: true });
          }

          // 17. Round 9 dedicated regression checks (R9-P2-2, R9-P3-1, R9-P3-3, R9-P3-6, R9-P3-7, R9-P3-13, R9-nit-2/3)
          {
            // R9-P2-2 (defensive): execFileCancellable handles an AbortSignal aborted synchronously inside spawn()
            const syncAc = new AbortController();
            const prevSpSync = cpMod.spawn;
            cpMod.spawn = function () {
              syncAc.abort();
              return prevSpSync.apply(this, arguments);
            };
            let syncCancelRes;
            try {
              syncCancelRes = await wlink.execFileCancellable(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], {
                timeout: 5000,
                signal: syncAc.signal,
              });
            } finally {
              cpMod.spawn = prevSpSync;
            }
            check(
              'R9-P2-2: execFileCancellable aborts cleanly even if signal aborts synchronously during spawn()',
              syncCancelRes.cancelled === true,
              JSON.stringify(syncCancelRes)
            );

            // R9-P3-1: childBound lock stays held past 7h age and when processStartMs fails
            const cbLockPath = path.join(SCRATCH, 'r9-p3-1-childbound.lock');
            const cbProc = origSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
            const cbLock = linkLock.tryAcquireLinkLock({ lockPath: cbLockPath, owner: linkLock.LINK_UTILITY_OWNER });
            let heldAt7h = false;
            let heldOnStartLookupFail = false;
            let lookupFailStubHit = 0;
            let reclaimedOnExit = false;
            try {
              cbLock.handle.bindToChildPid(cbProc.pid);
              cbLock.handle.detach();
              // Age the lock file mtime + createdAt back 7 hours (past HARD_MAX_AGE_MS = 6h)
              const oldMs = Date.now() - 7 * 60 * 60 * 1000;
              const rawPayload = JSON.parse(fs.readFileSync(cbLockPath, 'utf8'));
              rawPayload.createdAt = Date.now(); // keep createdAt >= child start time while file mtime is 7h old
              fs.writeFileSync(cbLockPath, JSON.stringify(rawPayload), 'utf8');
              fs.utimesSync(cbLockPath, new Date(oldMs), new Date(oldMs));
              heldAt7h = linkLock.probeLinkLock({ lockPath: cbLockPath }).held === true;
              // R10-P3-8: simulate processStartMs lookup failure on BOTH Linux (/proc/<pid>/stat)
              // and Windows/darwin (spawnSync), asserting the failure stub was actually invoked.
              if (process.platform === 'linux') {
                const prevReadFileSync = fs.readFileSync;
                fs.readFileSync = function (p) {
                  if (String(p) === `/proc/${cbProc.pid}/stat`) {
                    lookupFailStubHit++;
                    const e = new Error('simulated EACCES');
                    e.code = 'EACCES';
                    throw e;
                  }
                  return prevReadFileSync.apply(this, arguments);
                };
                try {
                  heldOnStartLookupFail = linkLock.probeLinkLock({ lockPath: cbLockPath }).held === true;
                } finally {
                  fs.readFileSync = prevReadFileSync;
                }
              } else {
                const prevSpawnSync = cpMod.spawnSync;
                cpMod.spawnSync = () => {
                  lookupFailStubHit++;
                  return { status: 1, stdout: '', stderr: 'simulated failure', error: new Error('simulated spawnSync failure') };
                };
                try {
                  heldOnStartLookupFail = linkLock.probeLinkLock({ lockPath: cbLockPath }).held === true;
                } finally {
                  cpMod.spawnSync = prevSpawnSync;
                }
              }
              cbProc.kill();
              await new Promise((r) => cbProc.once('close', r));
              reclaimedOnExit = linkLock.probeLinkLock({ lockPath: cbLockPath }).held === false;
            } finally {
              try { cbProc.kill(); } catch {}
              try { fs.unlinkSync(cbLockPath); } catch {}
            }
            check(
              'R9-P3-1 / R10-P3-8: childBound WCH-LinkUtility lock stays held past 7h and on start-time lookup failure (verified stub hit), reclaims on exit',
              heldAt7h && heldOnStartLookupFail && lookupFailStubHit >= 1 && reclaimedOnExit,
              JSON.stringify({ heldAt7h, heldOnStartLookupFail, lookupFailStubHit, reclaimedOnExit })
            );

            // R9-P3-6: idx: rejected in samePhysicalDeviceId, resolveReceiptPolicy, resolveTargetWchLink (project/default), and readFlashAck/readPowerAck
            const idxSame = wlinkDevices.samePhysicalDeviceId('idx:0', { deviceId: 'idx:0' }, 'idx:0', null);
            const idxPol = wlinkDevices.resolveReceiptPolicy({
              targetDevice: { deviceId: 'idx:0' },
              boundDeviceId: 'idx:0',
              multiEnabled: true,
            });
            const idxTargetDefault = wlinkDevices.resolveTargetWchLink(
              [
                { index: 0, deviceId: 'idx:0', label: '#0' },
                { index: 1, deviceId: 'idx:1', label: '#1' },
              ],
              { defaultDeviceId: 'idx:0' }
            );
            const idxTargetProj = wlinkDevices.resolveTargetWchLink(
              [
                { index: 0, deviceId: 'idx:0', label: '#0' },
                { index: 1, deviceId: 'idx:1', label: '#1' },
              ],
              { projectDeviceId: 'idx:0' }
            );
            const projIdxAck = makeR2Proj('r9-idx-ack');
            const idxMrvcDir = path.join(projIdxAck, '.vscode', 'mrvc');
            fs.mkdirSync(idxMrvcDir, { recursive: true });
            fs.writeFileSync(
              path.join(idxMrvcDir, 'flash-verified.json'),
              JSON.stringify({
                time: new Date().toISOString(),
                templateHash: null,
                machine: flashAck.machineId(),
                plan: {
                  address: '0x08000000', verify: true, reset: true, eraseAll: false, banks: 1,
                  scriptSha: 'abc', firmwarePath: 'a.hex', boardCfgPath: 'b.cfg', openocdExe: 'ocd',
                  powerOn: null, deviceId: 'idx:0', linkMode: 'multi',
                },
              }),
              'utf8'
            );
            fs.writeFileSync(
              path.join(idxMrvcDir, 'power-verified.json'),
              JSON.stringify({
                time: new Date().toISOString(),
                machine: flashAck.machineId(),
                plan: {
                  voltage: '3v3', delayMs: 100, boardCfgPath: 'b.cfg', openocdExe: 'ocd',
                  deviceId: 'idx:0', linkMode: 'multi',
                },
              }),
              'utf8'
            );
            const readIdxFlash = flashAck.readFlashAck(projIdxAck);
            const readIdxPower = flashAck.readPowerAck(projIdxAck);
            check(
              'R9-P3-6: idx: is rejected in samePhysicalDeviceId, resolveReceiptPolicy, default/project routing, and on-disk receipts',
              idxSame === false &&
                idxPol.write === true &&
                idxPol.deviceId === undefined &&
                idxTargetDefault.ok === false &&
                idxTargetDefault.reason === 'ambiguous' &&
                idxTargetProj.ok === false &&
                idxTargetProj.reason === 'ambiguous' &&
                readIdxFlash?.corrupt === true &&
                readIdxPower?.corrupt === true,
              JSON.stringify({ idxSame, idxPol, idxTargetDefault, idxTargetProj, readIdxFlash, readIdxPower })
            );

            // R9-P3-7: tail createLock after MAX_ROUNDS retries transient EPERM instead of returning ownerless held
            const tailLockPath = path.join(SCRATCH, 'r9-p3-7-tail.lock');
            const origOpenTail = fs.openSync;
            let tailOpenCalls = 0;
            fs.openSync = function (p, flags, mode) {
              if (p === tailLockPath && flags === 'wx') {
                tailOpenCalls++;
                // Exhaust MAX_ROUNDS (6) with EEXIST on a non-existent file (simulates contention vanishing)
                if (tailOpenCalls <= 6) {
                  const e = new Error('simulated contention EEXIST');
                  e.code = 'EEXIST';
                  throw e;
                }
                // On the tail attempt (#7), inject one transient EPERM — must retry and succeed on #8!
                if (tailOpenCalls === 7) {
                  const e = new Error('simulated tail transient EPERM');
                  e.code = 'EPERM';
                  throw e;
                }
              }
              return origOpenTail.apply(this, arguments);
            };
            let tailRes;
            try {
              tailRes = linkLock.tryAcquireLinkLock({ lockPath: tailLockPath, owner: 'r9-tail' });
            } finally {
              fs.openSync = origOpenTail;
              if (tailRes?.acquired) tailRes.handle.release();
            }
            check(
              'R9-P3-7: linkLock tail createLock retries transient EPERM and acquires instead of returning ownerless held',
              tailRes?.acquired === true && tailOpenCalls === 8,
              JSON.stringify({ tailRes: tailRes?.acquired ? { acquired: true } : tailRes, tailOpenCalls })
            );

            // R9-P3-13: MCP callTool validates conflicting/invalid multiDevice args BEFORE taking lock
            const heldForP313 = linkLock.tryAcquireLinkLock({ owner: 'r9-p3-13-blocker' });
            let p313Conflict, p313Invalid;
            try {
              const rConflict = await mcpTools.callTool('mrvc_flash', {
                root: makeR2Proj('r9-p3-13-proj'),
                deviceId: 'sn:ANY',
                multiDevice: false,
                mrsInstallPath: fakeIde,
              });
              p313Conflict = JSON.parse(rConflict.content[0].text);
              const rInvalid = await mcpTools.callTool('mrvc_power_off_reset', {
                root: makeR2Proj('r9-p3-13-proj2'),
                multiDevice: 'yes',
                mrsInstallPath: fakeIde,
              });
              p313Invalid = JSON.parse(rInvalid.content[0].text);
            } finally {
              if (heldForP313.acquired) heldForP313.handle.release();
            }
            check(
              'R9-P3-13: MCP conflicting-args & invalid-args are returned immediately even while global link lock is held',
              heldForP313.acquired === true &&
                p313Conflict.reason === 'conflicting-args' &&
                p313Invalid.reason === 'invalid-args',
              JSON.stringify({ p313Conflict, p313Invalid })
            );

            // R9-nit-2 & R9-nit-3: configView dead <select id="dl-tgtmode"> removed; mrvc_set_power_output rail schema consistent
            const cfgViewSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'vscode', 'configView.ts'), 'utf8');
            const toolList = mcpTools.listTools();
            const setPwrTool = toolList.find((x) => x.name === 'mrvc_set_power_output');
            const listWchTool = toolList.find((x) => x.name === 'mrvc_list_wchlinks');
            check(
              'R9-nit-2 / R9-nit-3 / R9-P3-10 / R10-nit-4: configView removes dead dl-tgtmode select; MCP schemas match runtime contracts',
              !cfgViewSrc.includes('id="dl-tgtmode"') &&
                cfgViewSrc.includes('id="dl-selectlinkbtn"') &&
                !/default 3v3/i.test(setPwrTool.inputSchema.properties.rail.description) &&
                listWchTool.description.includes('idx:<n>') &&
                listWchTool.description.includes('requires-ide') &&
                ['mrvc_flash', 'mrvc_power_off_reset', 'mrvc_set_power_output', 'mrvc_check_wchlink_firmware'].every((n) =>
                  /index >= 1/i.test(toolList.find((x) => x.name === n)?.inputSchema?.properties?.multiDevice?.description ?? '')
                ) &&
                /if flash-verified\.json is bound to a specific deviceId, multiDevice: false is refused unless the same physical probe is resolved/i.test(
                  toolList.find((x) => x.name === 'mrvc_flash')?.inputSchema?.properties?.multiDevice?.description ?? ''
                ),
              JSON.stringify({
                railDesc: setPwrTool?.inputSchema?.properties?.rail?.description,
                listDesc: listWchTool?.description,
              })
            );

            // R10-P3-2: Windows sole RV index>=1 + explicit multiDevice:false, force:true preserves existing
            // deviceId-bound receipt AND writes linkMode:'legacy' (deviceId:undefined) when no bound receipt exists
            if (process.platform === 'win32') {
              const projR10Bound = makeR2Proj('r10-p3-2-bound');
              wlinkDevices.writeWchLinkBinding(projR10Bound, { deviceId: 'sn:ANCHOR_A', serial: 'ANCHOR_A', label: '#0 WCH-Link [SN:ANCHOR_A]' });
              const r10Plan = flash.buildFlashPlan({
                buildDir: path.join(projR10Bound, 'obj'),
                address: '0x08000000',
                verify: true,
                reset: true,
                boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                firmware: path.join(projR10Bound, 'obj', 'r10-p3-2-bound.hex'),
                eraseAll: false,
                banks: 1,
              });
              flashAck.writeFlashAck(
                projR10Bound,
                flashAck.fingerprintFlashPlan({
                  scriptText: r10Plan.scriptText,
                  firmware: path.join(projR10Bound, 'obj', 'r10-p3-2-bound.hex'),
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  openocdExe: stubOcd,
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  eraseAll: false,
                  banks: 1,
                  powerOn: null,
                  deviceId: 'sn:ANCHOR_A',
                  linkMode: 'multi',
                })
              );
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [{ index: 2, mode: 'rv', deviceId: 'sn:OTHER_B_IDX2', serial: 'OTHER_B_IDX2', label: '#2 WCH-Link [SN:OTHER_B_IDX2]' }],
                dapDevices: [],
              });
              const r10ForceBound = await mcpTools.callTool('mrvc_flash', {
                root: projR10Bound,
                mrsInstallPath: fakeIde,
                openocdPath: stubOcd,
                multiDevice: false,
                force: true,
              });
              const r10ForceBoundJson = JSON.parse(r10ForceBound.content[0].text);
              const ackAfterBound = flashAck.readFlashAck(projR10Bound);

              const projR10Fresh = makeR2Proj('r10-p3-2-fresh');
              const r10ForceFresh = await mcpTools.callTool('mrvc_flash', {
                root: projR10Fresh,
                mrsInstallPath: fakeIde,
                openocdPath: stubOcd,
                multiDevice: false,
                force: true,
              });
              const r10ForceFreshJson = JSON.parse(r10ForceFresh.content[0].text);
              const ackAfterFresh = flashAck.readFlashAck(projR10Fresh);
              check(
                'R10-P3-2 (win32): multiDevice:false on sole index>=1 preserves existing bound receipt and tags fresh forced receipt linkMode:"legacy"',
                r10ForceBoundJson.ok === true &&
                  r10ForceBoundJson.linkIndex === 2 &&
                  r10ForceBoundJson.receiptWritten === false &&
                  /preserved/i.test(String(r10ForceBoundJson.note ?? '')) &&
                  ackAfterBound?.plan?.deviceId === 'sn:ANCHOR_A' &&
                  r10ForceFreshJson.ok === true &&
                  r10ForceFreshJson.receiptWritten === true &&
                  ackAfterFresh?.plan?.linkMode === 'legacy' &&
                  ackAfterFresh?.plan?.deviceId === undefined,
                JSON.stringify({ r10ForceBoundJson, ackAfterBound: ackAfterBound?.plan, r10ForceFreshJson, ackAfterFresh: ackAfterFresh?.plan })
              );
            } else {
              console.log('SKIP: R10-P3-2 win32 sole index>=1 legacy forced-receipt test requires win32');
            }

            // R10-P3-4 & R10-P3-5: mrvc_list_wchlinks & mrvc_flash_all_wchlinks DAP hints include CommunicationLib + non-CH549 preconditions
            {
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [],
                dapDevices: [
                  { index: 0, mode: 'dap', deviceId: 'sn:DAP_H1', serial: 'DAP_H1', label: '#0 WCH-Link (DAP mode)' },
                  { index: 1, mode: 'dap', deviceId: 'sn:DAP_H2', serial: 'DAP_H2', label: '#1 WCH-Link (DAP mode)' },
                ],
              });
              const listMultiDap = JSON.parse((await mcpTools.callTool('mrvc_list_wchlinks', { mrsInstallPath: fakeIde })).content[0].text);
              const batchNoRvDap = JSON.parse(
                (await mcpTools.callTool('mrvc_flash_all_wchlinks', { root: makeR2Proj('r10-dap-batch'), mrsInstallPath: fakeIde, force: true })).content[0].text
              );
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [{ index: 0, mode: 'rv', deviceId: 'sn:RV_OK', serial: 'RV_OK', label: '#0 WCH-Link [SN:RV_OK]' }],
                dapDevices: [{ index: 1, mode: 'dap', deviceId: 'sn:DAP_SKIP1', serial: 'DAP_SKIP1', label: '#1 WCH-Link (DAP mode)' }],
              });
              const batchSkipDap = JSON.parse(
                (
                  await mcpTools.callTool('mrvc_flash_all_wchlinks', {
                    root: makeR2Proj('r10-dap-skip'),
                    mrsInstallPath: fakeIde,
                    openocdPath: stubOcd,
                    force: true,
                  })
                ).content[0].text
              );
              check(
                'R10-P3-4 / R10-P3-5: mrvc_list_wchlinks & mrvc_flash_all_wchlinks DAP hints state non-CH549 + CommunicationLib + MounRiver Studio guidance',
                /CommunicationLib/.test(String(listMultiDap.hint ?? '')) &&
                  /non-CH549/.test(String(listMultiDap.hint ?? '')) &&
                  /MounRiver Studio/.test(String(listMultiDap.hint ?? '')) &&
                  /CommunicationLib/.test(String(batchNoRvDap.error ?? '')) &&
                  /non-CH549/.test(String(batchNoRvDap.error ?? '')) &&
                  /CommunicationLib/.test(String(batchSkipDap.note ?? '')) &&
                  /non-CH549/.test(String(batchSkipDap.note ?? '')),
                JSON.stringify({ listHint: listMultiDap.hint, batchErr: batchNoRvDap.error, batchNote: batchSkipDap.note })
              );

              // R11-P3-4 / R11-P3-6: mixed 1 RV + 1 DAP mrvc_list_wchlinks must NOT promise "Download prompt", whereas 0 RV + 1 DAP does
              const listMixedRvDap = JSON.parse((await mcpTools.callTool('mrvc_list_wchlinks', { mrsInstallPath: fakeIde })).content[0].text);
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [],
                dapDevices: [{ index: 0, mode: 'dap', deviceId: 'sn:DAP_SOLO_HINT', serial: 'DAP_SOLO_HINT', label: '#0 WCH-Link (DAP mode)' }],
              });
              const listSoloDap = JSON.parse((await mcpTools.callTool('mrvc_list_wchlinks', { mrsInstallPath: fakeIde })).content[0].text);
              check(
                'R11-P3-4 / R11-P3-6: mrvc_list_wchlinks single-DAP hint omits Download prompt when RV probes exist, includes it when 0 RV',
                /Select WCH-Link Debugger/.test(String(listMixedRvDap.hint ?? '')) &&
                  !/Download prompt/i.test(String(listMixedRvDap.hint ?? '')) &&
                  /Download prompt/i.test(String(listSoloDap.hint ?? '')),
                JSON.stringify({ mixedHint: listMixedRvDap.hint, soloHint: listSoloDap.hint })
              );
            }

            // R11-P3-3 / R11-P3-5 / R11-P3-6: power tools refuse multiDevice:false with device-bound-receipt;
            // mrvc_flash refusal plan hides routed deviceId on multiDevice:false; multiDevice:false honors global lock
            {
              const projR11Pwr = makeR2Proj('r11-p3-3-pwr');
              flashAck.writePowerAck(
                projR11Pwr,
                flashAck.fingerprintPowerPlan({
                  voltage: '3v3',
                  delayMs: 100,
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  openocdExe: stubOcd,
                  deviceId: 'sn:PWR_BOUND_A',
                  linkMode: 'multi',
                })
              );
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [{ index: 0, mode: 'rv', deviceId: 'sn:PWR_BOUND_A', serial: 'PWR_BOUND_A', label: '#0 WCH-Link [SN:PWR_BOUND_A]' }],
                dapDevices: [],
              });
              const pwrLegacyRefusal = JSON.parse(
                (
                  await mcpTools.callTool('mrvc_power_off_reset', {
                    root: projR11Pwr,
                    mrsInstallPath: fakeIde,
                    openocdPath: stubOcd,
                    multiDevice: false,
                  })
                ).content[0].text
              );
              const railLegacyRefusal = JSON.parse(
                (
                  await mcpTools.callTool('mrvc_set_power_output', {
                    root: projR11Pwr,
                    rail: '3v3',
                    mrsInstallPath: fakeIde,
                    openocdPath: stubOcd,
                    multiDevice: false,
                  })
                ).content[0].text
              );
              // R12-P3-10 / R13-P3-13: prove wantsMultiLinkInArgs returns false for multiDevice:false even on a BOUND project
              // on BOTH win32 AND POSIX: calling WITHOUT force:true on an unverified project must fail in callTool's pre-lock
              // (global lock conflicts with unrelated sn:OTHER_DEV) BEFORE ever entering the handler's missing-receipt gate!
              const projR12BoundGlobal = makeR2Proj('r12-p3-10-bound-global');
              wlinkDevices.writeWchLinkBinding(projR12BoundGlobal, { deviceId: 'sn:BOUND_G1', serial: 'BOUND_G1', label: '#1 WCH-Link [SN:BOUND_G1]' });
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [{ index: 1, mode: 'rv', deviceId: 'sn:BOUND_G1', serial: 'BOUND_G1', label: '#1 WCH-Link [SN:BOUND_G1]' }],
                dapDevices: [],
              });
              const otherDevLock = linkLock.tryAcquireLinkLock({ owner: 'r12-other-dev-holder', deviceId: 'sn:OTHER_DEV' });
              let falseBlockedByGlobal;
              try {
                falseBlockedByGlobal = JSON.parse(
                  (
                    await mcpTools.callTool('mrvc_flash', {
                      root: projR12BoundGlobal,
                      mrsInstallPath: fakeIde,
                      openocdPath: stubOcd,
                      multiDevice: false,
                    })
                  ).content[0].text
                );
              } finally {
                if (otherDevLock.acquired) otherDevLock.handle.release();
              }
              check(
                'R11-P3-3 / R12-P3-10 / R13-P3-8 / R13-P3-13: power tools emit unambiguous device-bound refusal; bound project + multiDevice:false takes global pre-lock (cross-platform)',
                pwrLegacyRefusal.reason === 'device-bound-receipt' &&
                  pwrLegacyRefusal.receiptDeviceId === 'sn:PWR_BOUND_A' &&
                  /deviceId cannot be passed together with multiDevice: false/i.test(String(pwrLegacyRefusal.error ?? '')) &&
                  !/\(or pass deviceId/i.test(String(pwrLegacyRefusal.error ?? '')) &&
                  railLegacyRefusal.reason === 'device-bound-receipt' &&
                  railLegacyRefusal.receiptDeviceId === 'sn:PWR_BOUND_A' &&
                  /deviceId cannot be passed together with multiDevice: false/i.test(String(railLegacyRefusal.error ?? '')) &&
                  !/\(or pass deviceId/i.test(String(railLegacyRefusal.error ?? '')) &&
                  otherDevLock.acquired === true &&
                  falseBlockedByGlobal.needsUserConfirmation === undefined &&
                  /already in progress/i.test(String(falseBlockedByGlobal.error ?? '')) &&
                  /r12-other-dev-holder/.test(String(falseBlockedByGlobal.error ?? '')),
                JSON.stringify({ pwrLegacyRefusal, railLegacyRefusal, otherDevLockAcquired: otherDevLock.acquired, falseBlockedByGlobal })
              );

              // R12-P3-14: mrvc_flash with multiDevice:false + deviceId-bound receipt (index 0 / legacy) returns dedicated guidance (no conflicting "pass recorded parameters" dead-end)
              const projR12FlashBound = makeR2Proj('r12-p3-14-flash-bound');
              const p12b = flash.buildFlashPlan({
                buildDir: path.join(projR12FlashBound, 'obj'),
                address: '0x08000000',
                verify: true,
                reset: true,
                boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                firmware: path.join(projR12FlashBound, 'obj', 'r12-p3-14-flash-bound.hex'),
                eraseAll: false,
                banks: 1,
              });
              flashAck.writeFlashAck(
                projR12FlashBound,
                flashAck.fingerprintFlashPlan({
                  scriptText: p12b.scriptText,
                  firmware: path.join(projR12FlashBound, 'obj', 'r12-p3-14-flash-bound.hex'),
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  openocdExe: stubOcd,
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  eraseAll: false,
                  banks: 1,
                  powerOn: null,
                  deviceId: 'sn:BOUND_X',
                  linkMode: 'multi',
                })
              );
              origDevicesExport.enumerateWchLinks = async () => ({
                devices: [{ index: 0, mode: 'rv', deviceId: 'sn:BOUND_X', serial: 'BOUND_X', label: '#0 WCH-Link [SN:BOUND_X]' }],
                dapDevices: [],
              });
              const r12BoundFlashRefusal = JSON.parse(
                (
                  await mcpTools.callTool('mrvc_flash', {
                    root: projR12FlashBound,
                    mrsInstallPath: fakeIde,
                    openocdPath: stubOcd,
                    multiDevice: false,
                  })
                ).content[0].text
              );
              const hasAllPlanPreviewFields = (p) =>
                typeof p === 'object' &&
                p !== null &&
                Boolean(p.firmware) &&
                Boolean(p.address) &&
                Boolean(p.boardCfg) &&
                Boolean(p.openocd) &&
                typeof p.verify === 'boolean' &&
                typeof p.reset === 'boolean' &&
                typeof p.eraseAll === 'boolean' &&
                typeof p.banks === 'number';
              const hasPlanAwaitingFields = (errStr) => {
                const idx = errStr.indexOf('Plan awaiting');
                if (idx < 0) return false;
                const awaiting = errStr.slice(idx);
                return (
                  awaiting.includes('firmware=') &&
                  awaiting.includes('address=') &&
                  awaiting.includes('boardCfg=') &&
                  awaiting.includes('openocd=') &&
                  awaiting.includes('verify=') &&
                  awaiting.includes('reset=') &&
                  awaiting.includes('eraseAll=') &&
                  awaiting.includes('banks=')
                );
              };
              check(
                'R12-P3-14 / R13-P3-8 / R14-P3-4 / R14-nit-9: mrvc_flash with multiDevice:false on deviceId-bound receipt emits non-contradictory guidance and full awaiting-plan fields',
                r12BoundFlashRefusal.needsUserConfirmation === true &&
                  r12BoundFlashRefusal.unverified === 'mismatch' &&
                  hasAllPlanPreviewFields(r12BoundFlashRefusal.plan) &&
                  r12BoundFlashRefusal.plan.deviceId === undefined &&
                  /deviceId cannot be passed together with multiDevice: false/i.test(String(r12BoundFlashRefusal.error ?? '')) &&
                  /drop multiDevice: false and pass deviceId: "sn:BOUND_X"/i.test(String(r12BoundFlashRefusal.error ?? '')) &&
                  /preserves the existing deviceId-bound receipt and does not overwrite it/i.test(String(r12BoundFlashRefusal.error ?? '')) &&
                  !/records the receipt for these parameters, so later silent flashes/i.test(String(r12BoundFlashRefusal.error ?? '')) &&
                  hasPlanAwaitingFields(String(r12BoundFlashRefusal.error ?? '')) &&
                  !/\(or pass deviceId/i.test(String(r12BoundFlashRefusal.error ?? '')) &&
                  !/pass exactly the recorded parameters/i.test(String(r12BoundFlashRefusal.error ?? '')),
                JSON.stringify(r12BoundFlashRefusal)
              );

              // review 12-21: the early refusal (!gate.ok, before any link resolution) must
              // already state that forcing a legacy call preserves the existing deviceId-bound
              // receipt — not promise that a receipt is recorded
              const projStaleBound = makeR2Proj('r1221-stale-bound');
              const pStaleB = flash.buildFlashPlan({
                buildDir: path.join(projStaleBound, 'obj'),
                address: '0x08000000',
                verify: true,
                reset: true,
                boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                firmware: path.join(projStaleBound, 'obj', 'r1221-stale-bound.hex'),
                eraseAll: false,
                banks: 1,
              });
              flashAck.writeFlashAck(
                projStaleBound,
                flashAck.fingerprintFlashPlan({
                  scriptText: pStaleB.scriptText,
                  firmware: path.join(projStaleBound, 'obj', 'r1221-stale-bound.hex'),
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  openocdExe: stubOcd,
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  eraseAll: false,
                  banks: 1,
                  powerOn: null,
                  deviceId: 'sn:STALE_BOUND',
                  linkMode: 'multi',
                })
              );
              // edit .template after the receipt was written -> template hash mismatch -> stale
              fs.appendFileSync(path.join(projStaleBound, '.template'), '\n');
              const staleBoundRefusal = JSON.parse(
                (
                  await mcpTools.callTool('mrvc_flash', {
                    root: projStaleBound,
                    mrsInstallPath: fakeIde,
                    openocdPath: stubOcd,
                    multiDevice: false,
                  })
                ).content[0].text
              );
              check(
                'review 12-21: stale-receipt early refusal with multiDevice:false on a deviceId-bound receipt says forcing preserves the receipt',
                staleBoundRefusal.needsUserConfirmation === true &&
                  staleBoundRefusal.unverified === 'stale' &&
                  /preserves the existing deviceId-bound receipt and does not overwrite it/i.test(String(staleBoundRefusal.error ?? '')) &&
                  !/records the receipt for these parameters, so later silent flashes/i.test(String(staleBoundRefusal.error ?? '')),
                JSON.stringify(staleBoundRefusal)
              );

              // R14-nit-7: mrvc_flash_all_wchlinks mismatch refusal omits exempted deviceId from recorded-plan summary
              const projR14BatchRec = makeR2Proj('r14-nit-7-batch-rec');
              const p14Batch = flash.buildFlashPlan({
                buildDir: path.join(projR14BatchRec, 'obj'),
                address: '0x08000000',
                verify: true,
                reset: true,
                boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                firmware: path.join(projR14BatchRec, 'obj', 'r14-nit-7-batch-rec.hex'),
                eraseAll: false,
                banks: 1,
              });
              flashAck.writeFlashAck(
                projR14BatchRec,
                flashAck.fingerprintFlashPlan({
                  scriptText: p14Batch.scriptText,
                  firmware: path.join(projR14BatchRec, 'obj', 'r14-nit-7-batch-rec.hex'),
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  openocdExe: path.join(SCRATCH, 'other-openocd.exe'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  eraseAll: false,
                  banks: 1,
                  powerOn: null,
                  deviceId: 'sn:BATCH_REC_DEV',
                  linkMode: 'multi',
                })
              );
              const r14BatchMisRefusal = JSON.parse(
                (await mcpTools.callTool('mrvc_flash_all_wchlinks', { root: projR14BatchRec, mrsInstallPath: fakeIde, openocdPath: stubOcd })).content[0].text
              );
              check(
                'R14-nit-7: mrvc_flash_all_wchlinks mismatch refusal omits exempted recorded deviceId from recorded-plan summary',
                r14BatchMisRefusal.needsUserConfirmation === true &&
                  r14BatchMisRefusal.unverified === 'mismatch' &&
                  /differing:\s*openocdExe/i.test(String(r14BatchMisRefusal.error ?? '')) &&
                  !/device=sn:BATCH_REC_DEV/.test(String(r14BatchMisRefusal.error ?? '')),
                JSON.stringify(r14BatchMisRefusal)
              );

              // R15-P3-7 / R15-P3-8 / R15-P3-9 / R15-P3-10: MCP receipt preservation parity across
              // standalone (!target.multi), non-legacy non-bound multi-probe, batch bound-offline,
              // and batch receipt-only binding.
              {
                // R15-P3-7: standalone toolchain install + deviceId-bound receipt -> refusal must NOT promise recording receipt
                const projR15Sa = makeR2Proj('r15-p3-7-sa');
                const fakeSaRoot = path.join(SCRATCH, 'r15-standalone-tc');
                const saOcdDir = path.join(fakeSaRoot, 'OpenOCD', 'OpenOCD', 'bin');
                const saGccDir = path.join(fakeSaRoot, 'Toolchain', 'RISC-V_Embedded_GCC12', 'bin');
                fs.mkdirSync(saOcdDir, { recursive: true });
                fs.mkdirSync(saGccDir, { recursive: true });
                const saOcd = path.join(saOcdDir, process.platform === 'win32' ? 'openocd.exe' : 'openocd');
                fs.writeFileSync(saOcd, '', 'utf8');
                fs.writeFileSync(path.join(saOcdDir, 'wch-riscv.cfg'), 'adapter driver wlinke\n', 'utf8');
                fs.writeFileSync(path.join(saGccDir, process.platform === 'win32' ? 'riscv-wch-elf-gcc.exe' : 'riscv-wch-elf-gcc'), '', 'utf8');
                fs.writeFileSync(
                  path.join(fakeSaRoot, 'Toolchain', 'sub_manifest.json'),
                  JSON.stringify({
                    details: [
                      {
                        name: 'RISC-V Embedded GCC12',
                        path: './RISC-V_Embedded_GCC12',
                        type: 'RISC-V',
                        other_tool_dir: 'bin',
                        other_tool_prefix: 'riscv-wch-elf-',
                      },
                    ],
                  }),
                  'utf8'
                );
                const p15Sa = flash.buildFlashPlan({
                  buildDir: path.join(projR15Sa, 'obj'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  boardCfg: path.join(saOcdDir, 'wch-riscv.cfg'),
                  firmware: path.join(projR15Sa, 'obj', 'r15-p3-7-sa.hex'),
                  eraseAll: false,
                  banks: 1,
                });
                flashAck.writeFlashAck(
                  projR15Sa,
                  flashAck.fingerprintFlashPlan({
                    scriptText: p15Sa.scriptText,
                    firmware: path.join(projR15Sa, 'obj', 'r15-p3-7-sa.hex'),
                    boardCfg: path.join(saOcdDir, 'wch-riscv.cfg'),
                    openocdExe: path.join(SCRATCH, 'other-sa-openocd.exe'),
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    eraseAll: false,
                    banks: 1,
                    powerOn: null,
                    deviceId: 'sn:SA_BOUND_X',
                    linkMode: 'multi',
                  })
                );
                const r15SaRefusal = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash', { root: projR15Sa, mrsInstallPath: fakeSaRoot, openocdPath: stubOcd })).content[0].text
                );
                // Stale early refusal on standalone toolchain
                const tplSa = path.join(projR15Sa, '.template');
                fs.writeFileSync(tplSa, fs.readFileSync(tplSa, 'utf8') + '\n# r15-stale\n', 'utf8');
                const r15SaStale = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash', { root: projR15Sa, mrsInstallPath: fakeSaRoot, openocdPath: stubOcd })).content[0].text
                );

                // R15-P3-8: non-legacy explicit non-bound deviceId with >=2 probes + receipt-only binding
                const projR15NonBound = makeR2Proj('r15-p3-8-nonbound');
                const p15Nb = flash.buildFlashPlan({
                  buildDir: path.join(projR15NonBound, 'obj'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  firmware: path.join(projR15NonBound, 'obj', 'r15-p3-8-nonbound.hex'),
                  eraseAll: false,
                  banks: 1,
                });
                flashAck.writeFlashAck(
                  projR15NonBound,
                  flashAck.fingerprintFlashPlan({
                    scriptText: p15Nb.scriptText,
                    firmware: path.join(projR15NonBound, 'obj', 'r15-p3-8-nonbound.hex'),
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: stubOcd,
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    eraseAll: false,
                    banks: 1,
                    powerOn: null,
                    deviceId: 'sn:NB_BOUND_A',
                    linkMode: 'multi',
                  })
                );
                origDevicesExport.enumerateWchLinks = async () => ({
                  devices: [
                    { index: 0, mode: 'rv', deviceId: 'sn:NB_BOUND_A', serial: 'NB_BOUND_A', label: '#0 WCH-Link [SN:NB_BOUND_A]' },
                    { index: 1, mode: 'rv', deviceId: 'sn:NB_OTHER_B', serial: 'NB_OTHER_B', label: '#1 WCH-Link [SN:NB_OTHER_B]' },
                  ],
                  dapDevices: [],
                });
                const r15NbRefusal = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash', { root: projR15NonBound, mrsInstallPath: fakeIde, openocdPath: stubOcd, deviceId: 'sn:NB_OTHER_B' })).content[0].text
                );
                const r15NbForce = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash', { root: projR15NonBound, mrsInstallPath: fakeIde, openocdPath: stubOcd, deviceId: 'sn:NB_OTHER_B', force: true })).content[0].text
                );

                // R15-P3-9 & R15-P3-10: mrvc_flash_all_wchlinks with receipt-only deviceId binding (NO wchlink-target.json)
                // when >=2 other probes are attached -> refusal states bound receipt preserved, force preserves receipt + note
                origDevicesExport.enumerateWchLinks = async () => ({
                  devices: [
                    { index: 0, mode: 'rv', deviceId: 'sn:BATCH_OTHER_1', serial: 'BATCH_OTHER_1', label: '#0 WCH-Link [SN:BATCH_OTHER_1]' },
                    { index: 1, mode: 'rv', deviceId: 'sn:BATCH_OTHER_2', serial: 'BATCH_OTHER_2', label: '#1 WCH-Link [SN:BATCH_OTHER_2]' },
                  ],
                  dapDevices: [],
                });
                const r15BatchForce = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash_all_wchlinks', { root: projR14BatchRec, mrsInstallPath: fakeIde, openocdPath: stubOcd, force: true })).content[0].text
                );
                const r15BatchAckAfter = flashAck.readFlashAck(projR14BatchRec);

                check(
                  'R15-P3-7 / R15-P3-8 / R15-P3-9 / R15-P3-10: standalone, non-bound multi-probe, and batch receipt-only bindings preserve receipts with non-contradictory refusal and force notes',
                  r15SaRefusal.needsUserConfirmation === true &&
                    /preserves the existing deviceId-bound receipt/i.test(String(r15SaRefusal.error ?? '')) &&
                    !/records the receipt for these parameters/i.test(String(r15SaRefusal.error ?? '')) &&
                    r15SaStale.needsUserConfirmation === true &&
                    /preserves the existing deviceId-bound receipt/i.test(String(r15SaStale.error ?? '')) &&
                    !/records the receipt for these parameters/i.test(String(r15SaStale.error ?? '')) &&
                    r15NbRefusal.needsUserConfirmation === true &&
                    /preserves the existing deviceId-bound receipt/i.test(String(r15NbRefusal.error ?? '')) &&
                    !/records the receipt for these parameters/i.test(String(r15NbRefusal.error ?? '')) &&
                    r15NbForce.ok === true &&
                    r15NbForce.receiptWritten === false &&
                    /existing deviceId-bound receipt was preserved/i.test(String(r15NbForce.note ?? '')) &&
                    !/existing project binding receipt/i.test(String(r15NbForce.note ?? '')) &&
                    /preserves the existing bound receipt/i.test(String(r14BatchMisRefusal.error ?? '')) &&
                    !/records the receipt for these parameters/i.test(String(r14BatchMisRefusal.error ?? '')) &&
                    r15BatchForce.ok === true &&
                    r15BatchForce.receiptWritten === false &&
                    /existing deviceId-bound receipt was preserved/i.test(String(r15BatchForce.note ?? '')) &&
                    r15BatchAckAfter?.plan?.deviceId === 'sn:BATCH_REC_DEV',
                  JSON.stringify({ r15SaRefusal, r15SaStale, r15NbRefusal, r15NbForce, r14BatchMisRefusal, r15BatchForce, r15BatchAckAfter: r15BatchAckAfter?.plan })
                );
              }

              if (process.platform === 'win32') {
                // R11-P3-5 / R12-P3-6 / R12-nit-6: Windows sole RV index>=1 + multiDevice:false unforced mismatch refusal omits routed deviceId from BOTH plan AND error text
                const projR11Plan = makeR2Proj('r11-p3-5-plan');
                const p11 = flash.buildFlashPlan({
                  buildDir: path.join(projR11Plan, 'obj'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  firmware: path.join(projR11Plan, 'obj', 'r11-p3-5-plan.hex'),
                  eraseAll: false,
                  banks: 1,
                });
                flashAck.writeFlashAck(
                  projR11Plan,
                  flashAck.fingerprintFlashPlan({
                    scriptText: p11.scriptText,
                    firmware: path.join(projR11Plan, 'obj', 'r11-p3-5-plan.hex'),
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: path.join(SCRATCH, 'other-openocd.exe'), // force mismatch
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    eraseAll: false,
                    banks: 1,
                    powerOn: null,
                    linkMode: 'legacy',
                  })
                );
                origDevicesExport.enumerateWchLinks = async () => ({
                  devices: [{ index: 2, mode: 'rv', deviceId: 'sn:WIN_SOLE_R11', serial: 'WIN_SOLE_R11', label: '#2 WCH-Link [SN:WIN_SOLE_R11]' }],
                  dapDevices: [],
                });
                const r11Refusal = JSON.parse(
                  (
                    await mcpTools.callTool('mrvc_flash', {
                      root: projR11Plan,
                      mrsInstallPath: fakeIde,
                      openocdPath: stubOcd,
                      multiDevice: false,
                    })
                  ).content[0].text
                );
                check(
                  'R11-P3-5 / R12-P3-6 / R12-nit-6 / R14-nit-9 (win32): mrvc_flash unforced mismatch refusal with multiDevice:false omits routed deviceId and populates full plan preview',
                  r11Refusal.needsUserConfirmation === true &&
                    r11Refusal.unverified === 'mismatch' &&
                    hasAllPlanPreviewFields(r11Refusal.plan) &&
                    r11Refusal.plan.deviceId === undefined &&
                    /differing:\s*openocdExe/i.test(String(r11Refusal.error ?? '')) &&
                    hasPlanAwaitingFields(String(r11Refusal.error ?? '')) &&
                    !/WIN_SOLE_R11/.test(String(r11Refusal.error ?? '')),
                  JSON.stringify(r11Refusal)
                );

                // R13-P3-7 & R13-nit-2 (win32):
                // (a) bound receipt sn:SAME_DEV + sole RV index=2 sn:SAME_DEV + openocdExe mismatch + multiDevice:false -> omits recorded device=sn:SAME_DEV and warns not to combine deviceId with multiDevice:false
                // (b) bound receipt sn:OTHER_BOUND + sole RV index=2 sn:WIN_SOLE + multiDevice:false -> dedicated refusal, omits WIN_SOLE, says probe does not match
                // (c) bound receipt sn:SAME_OK + sole RV index=2 sn:SAME_OK + matching fields + multiDevice:false -> succeeds!
                const projR13SameMis = makeR2Proj('r13-p3-7-same-mismatch');
                const p13a = flash.buildFlashPlan({
                  buildDir: path.join(projR13SameMis, 'obj'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  firmware: path.join(projR13SameMis, 'obj', 'r13-p3-7-same-mismatch.hex'),
                  eraseAll: false,
                  banks: 1,
                });
                flashAck.writeFlashAck(
                  projR13SameMis,
                  flashAck.fingerprintFlashPlan({
                    scriptText: p13a.scriptText,
                    firmware: path.join(projR13SameMis, 'obj', 'r13-p3-7-same-mismatch.hex'),
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: path.join(SCRATCH, 'other-openocd.exe'),
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    eraseAll: false,
                    banks: 1,
                    powerOn: null,
                    deviceId: 'sn:SAME_DEV',
                    linkMode: 'multi',
                  })
                );
                origDevicesExport.enumerateWchLinks = async () => ({
                  devices: [{ index: 2, mode: 'rv', deviceId: 'sn:SAME_DEV', serial: 'SAME_DEV', label: '#2 WCH-Link [SN:SAME_DEV]' }],
                  dapDevices: [],
                });
                const r13SameMisRefusal = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash', { root: projR13SameMis, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                );

                const projR13Other = makeR2Proj('r13-nit-2-other-bound');
                const p13b = flash.buildFlashPlan({
                  buildDir: path.join(projR13Other, 'obj'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  firmware: path.join(projR13Other, 'obj', 'r13-nit-2-other-bound.hex'),
                  eraseAll: false,
                  banks: 1,
                });
                flashAck.writeFlashAck(
                  projR13Other,
                  flashAck.fingerprintFlashPlan({
                    scriptText: p13b.scriptText,
                    firmware: path.join(projR13Other, 'obj', 'r13-nit-2-other-bound.hex'),
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: path.join(SCRATCH, 'other-openocd.exe'), // R14-nit-5: also differ on openocdExe to test otherDiffs filtering
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    eraseAll: false,
                    banks: 1,
                    powerOn: null,
                    deviceId: 'sn:OTHER_BOUND',
                    linkMode: 'multi',
                  })
                );
                origDevicesExport.enumerateWchLinks = async () => ({
                  devices: [{ index: 2, mode: 'rv', deviceId: 'sn:WIN_SOLE', serial: 'WIN_SOLE', label: '#2 WCH-Link [SN:WIN_SOLE]' }],
                  dapDevices: [],
                });
                const r13OtherRefusal = JSON.parse(
                  (await mcpTools.callTool('mrvc_flash', { root: projR13Other, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                );

                const projR13SameOk = makeR2Proj('r13-nit-2-same-ok');
                const p13c = flash.buildFlashPlan({
                  buildDir: path.join(projR13SameOk, 'obj'),
                  address: '0x08000000',
                  verify: true,
                  reset: true,
                  boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                  firmware: path.join(projR13SameOk, 'obj', 'r13-nit-2-same-ok.hex'),
                  eraseAll: false,
                  banks: 1,
                });
                flashAck.writeFlashAck(
                  projR13SameOk,
                  flashAck.fingerprintFlashPlan({
                    scriptText: p13c.scriptText,
                    firmware: path.join(projR13SameOk, 'obj', 'r13-nit-2-same-ok.hex'),
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: stubOcd,
                    address: '0x08000000',
                    verify: true,
                    reset: true,
                    eraseAll: false,
                    banks: 1,
                    powerOn: null,
                    deviceId: 'sn:SAME_OK',
                    linkMode: 'multi',
                  })
                );
                origDevicesExport.enumerateWchLinks = async () => ({
                  devices: [{ index: 2, mode: 'rv', deviceId: 'sn:SAME_OK', serial: 'SAME_OK', label: '#2 WCH-Link [SN:SAME_OK]' }],
                  dapDevices: [],
                });
                const prevFl13 = origWlinkExport.runWlinkFlash;
                origWlinkExport.runWlinkFlash = async () => ({ ok: true, code: 0 });
                let r13SameOkJson, r14OtherForcedJson, r14OtherRetryRefusal;
                try {
                  r13SameOkJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_flash', { root: projR13SameOk, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  // R14-P3-4: forced legacy flash on bound-other preserves receipt & subsequent unforced call still refuses
                  origDevicesExport.enumerateWchLinks = async () => ({
                    devices: [{ index: 2, mode: 'rv', deviceId: 'sn:WIN_SOLE', serial: 'WIN_SOLE', label: '#2 WCH-Link [SN:WIN_SOLE]' }],
                    dapDevices: [],
                  });
                  r14OtherForcedJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_flash', { root: projR13Other, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false, force: true })).content[0].text
                  );
                  r14OtherRetryRefusal = JSON.parse(
                    (await mcpTools.callTool('mrvc_flash', { root: projR13Other, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                } finally {
                  origWlinkExport.runWlinkFlash = prevFl13;
                }
                check(
                  'R13-P3-7 / R13-P3-8 / R14-P3-4 / R14-P3-5 / R14-nit-5 (win32): same-probe generic branch, bound-other dedicated branch + otherDiffs filter, non-contradictory force note, and same-probe match all pass',
                  r13SameMisRefusal.unverified === 'mismatch' &&
                    hasAllPlanPreviewFields(r13SameMisRefusal.plan) &&
                    r13SameMisRefusal.plan.deviceId === undefined &&
                    /the requested flash plan differs from the verified one \(differing: openocdExe\)/i.test(String(r13SameMisRefusal.error ?? '')) &&
                    !/cannot be satisfied in legacy single-link mode|currently attached probe does not match|also differing/i.test(String(r13SameMisRefusal.error ?? '')) &&
                    !/device=sn:SAME_DEV/.test(String(r13SameMisRefusal.error ?? '')) &&
                    /deviceId cannot be passed together with multiDevice: false/i.test(String(r13SameMisRefusal.error ?? '')) &&
                    /preserves the existing deviceId-bound receipt and does not overwrite it/i.test(String(r13SameMisRefusal.error ?? '')) &&
                    !/records the receipt for these parameters, so later silent flashes/i.test(String(r13SameMisRefusal.error ?? '')) &&
                    r13OtherRefusal.needsUserConfirmation === true &&
                    r13OtherRefusal.unverified === 'mismatch' &&
                    hasAllPlanPreviewFields(r13OtherRefusal.plan) &&
                    r13OtherRefusal.plan.deviceId === undefined &&
                    /sn:OTHER_BOUND/.test(String(r13OtherRefusal.error ?? '')) &&
                    /does not match the bound receipt/i.test(String(r13OtherRefusal.error ?? '')) &&
                    /also differing:\s*openocdExe\)/i.test(String(r13OtherRefusal.error ?? '')) &&
                    !/also differing:[^)]*deviceId/i.test(String(r13OtherRefusal.error ?? '')) &&
                    /preserves the existing deviceId-bound receipt and does not overwrite it/i.test(String(r13OtherRefusal.error ?? '')) &&
                    !/records the receipt for these parameters, so later silent flashes/i.test(String(r13OtherRefusal.error ?? '')) &&
                    !/WIN_SOLE/.test(String(r13OtherRefusal.error ?? '')) &&
                    !/pass exactly the recorded parameters/i.test(String(r13OtherRefusal.error ?? '')) &&
                    r14OtherForcedJson.ok === true &&
                    /preserved/i.test(String(r14OtherForcedJson.note ?? '')) &&
                    r14OtherRetryRefusal.needsUserConfirmation === true &&
                    r13SameOkJson.ok === true,
                  JSON.stringify({ r13SameMisRefusal, r13OtherRefusal, r14OtherForcedJson, r14OtherRetryRefusal, r13SameOkJson })
                );

                // R12-nit-2 & R13-nit-3: win32 power/rail legacy branch: exact match, duplicate-serial demotion (sn: <-> loc:), AND different-probe refusal
                const projR12PwrPos = makeR2Proj('r12-nit-2-pwr-pos');
                flashAck.writePowerAck(
                  projR12PwrPos,
                  flashAck.fingerprintPowerPlan({
                    voltage: '3v3',
                    delayMs: 100,
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: stubOcd,
                    deviceId: 'sn:PWR_SOLE',
                    linkMode: 'multi',
                  })
                );
                const projR13Demote = makeR2Proj('r13-nit-3-demote');
                wlinkDevices.writeWchLinkBinding(projR13Demote, {
                  deviceId: 'sn:CLONE99',
                  serial: 'CLONE99',
                  location: '1-1.1',
                  label: '#2 WCH-Link [SN:CLONE99]',
                });
                flashAck.writePowerAck(
                  projR13Demote,
                  flashAck.fingerprintPowerPlan({
                    voltage: '3v3',
                    delayMs: 100,
                    boardCfg: path.join(ocdBin, 'wch-riscv.cfg'),
                    openocdExe: stubOcd,
                    deviceId: 'sn:CLONE99',
                    linkMode: 'multi',
                  })
                );
                const prevFw12 = origWlinkExport.checkWCHLinkFirmware;
                const prevPwr12 = origWlinkExport.runWlinkPower;
                origWlinkExport.checkWCHLinkFirmware = async () => ({ state: 'up-to-date', linkId: 18, linkName: 'WCH-LinkE' });
                origWlinkExport.runWlinkPower = async () => ({ ok: true, code: 0 });
                let posPwrJson, posRailJson, demotePwrJson, demoteRailJson, otherPwrJson, otherRailJson;
                let sameMisPwrJson, sameMisRailJson, otherOcdRailJson;
                const altStubOcd = path.join(SCRATCH, 'alt-openocd.exe');
                fs.writeFileSync(altStubOcd, '', 'utf8');
                try {
                  origDevicesExport.enumerateWchLinks = async () => ({
                    devices: [{ index: 2, mode: 'rv', deviceId: 'sn:PWR_SOLE', serial: 'PWR_SOLE', label: '#2 WCH-Link [SN:PWR_SOLE]' }],
                    dapDevices: [],
                  });
                  posPwrJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_power_off_reset', { root: projR12PwrPos, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  posRailJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_set_power_output', { root: projR12PwrPos, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  // R14-nit-6 (a): same physical probe + mismatched openocdPath + multiDevice:false omits device=sn:PWR_SOLE & warns
                  sameMisPwrJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_power_off_reset', { root: projR12PwrPos, mrsInstallPath: fakeIde, openocdPath: altStubOcd, multiDevice: false })).content[0].text
                  );
                  sameMisRailJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_set_power_output', { root: projR12PwrPos, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: altStubOcd, multiDevice: false })).content[0].text
                  );
                  // R13-nit-3 (a): duplicate-serial demotion sn:CLONE99 -> loc:1-1.1 (same physical probe) SUCCEEDS
                  origDevicesExport.enumerateWchLinks = async () => ({
                    devices: [{ index: 2, mode: 'rv', deviceId: 'loc:1-1.1', serial: 'CLONE99', location: '1-1.1', label: '#2 WCH-Link [LOC:1-1.1]' }],
                    dapDevices: [],
                  });
                  demotePwrJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_power_off_reset', { root: projR13Demote, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  demoteRailJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_set_power_output', { root: projR13Demote, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  // R13-nit-3 (b) & R14-nit-6 (b): different resolved index>=1 probe sn:OTHER_PWR REFUSES with device-bound-receipt even when openocdPath also differs!
                  origDevicesExport.enumerateWchLinks = async () => ({
                    devices: [{ index: 2, mode: 'rv', deviceId: 'sn:OTHER_PWR', serial: 'OTHER_PWR', label: '#2 WCH-Link [SN:OTHER_PWR]' }],
                    dapDevices: [],
                  });
                  otherPwrJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_power_off_reset', { root: projR12PwrPos, mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  otherRailJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_set_power_output', { root: projR12PwrPos, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: stubOcd, multiDevice: false })).content[0].text
                  );
                  otherOcdRailJson = JSON.parse(
                    (await mcpTools.callTool('mrvc_set_power_output', { root: projR12PwrPos, rail: '3v3', mrsInstallPath: fakeIde, openocdPath: altStubOcd, multiDevice: false })).content[0].text
                  );
                } finally {
                  origWlinkExport.checkWCHLinkFirmware = prevFw12;
                  origWlinkExport.runWlinkPower = prevPwr12;
                }
                check(
                  'R12-nit-2 / R13-nit-3 / R14-nit-6 (win32): power/rail legacy mode handles exact/demoted match, omits device= on same-probe mismatch, and runs bound guard before openocd check',
                  posPwrJson.ok === true &&
                    posPwrJson.deviceId === 'sn:PWR_SOLE' &&
                    posPwrJson.linkIndex === 2 &&
                    posRailJson.ok === true &&
                    posRailJson.deviceId === 'sn:PWR_SOLE' &&
                    posRailJson.linkIndex === 2 &&
                    !/device=sn:PWR_SOLE/.test(String(sameMisPwrJson.error ?? '')) &&
                    /deviceId cannot be passed together with multiDevice: false/i.test(String(sameMisPwrJson.error ?? '')) &&
                    !/device=sn:PWR_SOLE/.test(String(sameMisRailJson.error ?? '')) &&
                    /deviceId cannot be passed together with multiDevice: false/i.test(String(sameMisRailJson.error ?? '')) &&
                    demotePwrJson.ok === true &&
                    demoteRailJson.ok === true &&
                    otherPwrJson.reason === 'device-bound-receipt' &&
                    otherPwrJson.receiptDeviceId === 'sn:PWR_SOLE' &&
                    /does not match the bound receipt/i.test(String(otherPwrJson.error ?? '')) &&
                    otherRailJson.reason === 'device-bound-receipt' &&
                    otherRailJson.receiptDeviceId === 'sn:PWR_SOLE' &&
                    otherOcdRailJson.reason === 'device-bound-receipt' &&
                    otherOcdRailJson.receiptDeviceId === 'sn:PWR_SOLE',
                  JSON.stringify({ posPwrJson, posRailJson, sameMisPwrJson, sameMisRailJson, demotePwrJson, demoteRailJson, otherPwrJson, otherRailJson, otherOcdRailJson })
                );
              } else {
                console.log('SKIP: R11-P3-5 / R12-P3-6 / R12-nit-2 win32 sole index>=1 tests require win32');
              }
            }

            // R10-nit-5 / R11-P3-1 / R11-P3-2 / R11-nit-1: linkLock tail retry, bounded exhaustion (io_error, never ownerless held),
            // lstat EBUSY -> io_error, and un-reclaimable stale lock rename refusal -> io_error
            {
              const nit5Path = path.join(SCRATCH, 'r10-nit-5-tail-vanish.lock');
              const origOpenNit5 = fs.openSync;
              let nit5Calls = 0;
              fs.openSync = function (p, flags) {
                if (p === nit5Path && flags === 'wx') {
                  nit5Calls++;
                  if (nit5Calls <= 7) {
                    const e = new Error('simulated vanished contention EEXIST');
                    e.code = 'EEXIST';
                    throw e;
                  }
                }
                return origOpenNit5.apply(this, arguments);
              };
              let nit5Res;
              try {
                nit5Res = linkLock.tryAcquireLinkLock({ lockPath: nit5Path, owner: 'r10-nit5' });
              } finally {
                fs.openSync = origOpenNit5;
                if (nit5Res?.acquired) nit5Res.handle.release();
              }
              check(
                'R10-nit-5: linkLock tail retries after EEXIST when holder vanished before io.read instead of returning ownerless held',
                nit5Res?.acquired === true && nit5Calls === 8,
                JSON.stringify({ acquired: nit5Res?.acquired, nit5Calls })
              );

              // Bounded exhaustion: perpetual EEXIST on empty path -> bounded calls & io_error (never ownerless held)
              const exhPath = path.join(SCRATCH, 'r11-tail-exhaust.lock');
              let exhCalls = 0;
              fs.openSync = function (p, flags) {
                if (p === exhPath && flags === 'wx') {
                  exhCalls++;
                  const e = new Error('perpetual EEXIST');
                  e.code = 'EEXIST';
                  throw e;
                }
                return origOpenNit5.apply(this, arguments);
              };
              let exhRes;
              try {
                exhRes = linkLock.tryAcquireLinkLock({ lockPath: exhPath, owner: 'r11-exh' });
              } finally {
                fs.openSync = origOpenNit5;
              }
              // R12-P3-12: lstat EBUSY must surface the ORIGINAL EBUSY error (proving readLockInfo rethrew instead of swallowing to tail exhaustion)
              const lstatPath = path.join(SCRATCH, 'r11-lstat-ebusy.lock');
              const origLstat = fs.lstatSync;
              let lstatOpenCalls = 0;
              fs.openSync = function (p, flags) {
                if (p === lstatPath && flags === 'wx') {
                  lstatOpenCalls++;
                  const e = new Error('exists');
                  e.code = 'EEXIST';
                  throw e;
                }
                return origOpenNit5.apply(this, arguments);
              };
              fs.lstatSync = function (p) {
                if (p === lstatPath) {
                  const e = new Error('simulated lstat EBUSY');
                  e.code = 'EBUSY';
                  throw e;
                }
                return origLstat.apply(this, arguments);
              };
              let lstatRes;
              try {
                lstatRes = linkLock.tryAcquireLinkLock({ lockPath: lstatPath, owner: 'r11-lstat' });
              } finally {
                fs.openSync = origOpenNit5;
                fs.lstatSync = origLstat;
              }
              // R12-P3-12 / R13-nit-11: stale rename EPERM wait loop — inject 13 EPERMs (> 12 no-wait cap, immune to slow SMB) then succeed
              const staleRenamePath = path.join(SCRATCH, 'r11-stale-rename.lock');
              fs.writeFileSync(
                staleRenamePath,
                JSON.stringify({ pid: 9999999, nonce: 'deadnonce', owner: 'dead-holder', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              const origRename = fs.renameSync;
              let renameTries = 0;
              fs.renameSync = function (from, to) {
                if (from === staleRenamePath) {
                  renameTries++;
                  if (renameTries <= 13) {
                    const e = new Error('simulated scanner EPERM on rename');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                return origRename.apply(this, arguments);
              };
              let staleRenameRes;
              try {
                staleRenameRes = linkLock.tryAcquireLinkLock({ lockPath: staleRenamePath, owner: 'r11-rename' });
              } finally {
                fs.renameSync = origRename;
                if (staleRenameRes?.acquired) staleRenameRes.handle.release();
                try { fs.unlinkSync(staleRenamePath); } catch {}
              }
              check(
                'R11-P3-1 / R11-P3-2 / R12-P3-12 / R13-nit-11: tail exhaustion is bounded io_error, lstat EBUSY preserves original error on round 1, and stale rename waits >12 EPERMs to succeed',
                exhRes.acquired === false &&
                  exhRes.reason === 'io_error' &&
                  exhCalls >= 7 &&
                  exhCalls <= 15 &&
                  lstatRes.acquired === false &&
                  lstatRes.reason === 'io_error' &&
                  /simulated lstat EBUSY/.test(String(lstatRes.error ?? '')) &&
                  lstatOpenCalls === 1 &&
                  staleRenameRes.acquired === true &&
                  renameTries >= 14,
                JSON.stringify({ exhRes, exhCalls, lstatRes, lstatOpenCalls, staleRenameAcquired: staleRenameRes?.acquired, renameTries })
              );

              // R12-P3-1 / R12-nit-4: exhaust main `io` budget (>55ms of rename EPERM), remove stale lock before tail,
              // then inject 1 tail openSync('wx') EPERM -> fresh tailIo passed into createLock retries and acquires!
              const freshTailPath = path.join(SCRATCH, 'r12-p3-1-fresh-tail.lock');
              fs.writeFileSync(
                freshTailPath,
                JSON.stringify({ pid: 9999999, nonce: 'exhaustmain', owner: 'dead-main', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              const tStartMain = Date.now();
              let tailOpenEpermInjected = false;
              let mainOpenEexists = 0;
              fs.renameSync = function (from, to) {
                if (from === freshTailPath) {
                  if (Date.now() - tStartMain < 65 || mainOpenEexists < 6) {
                    const e = new Error('exhaust main io budget');
                    e.code = 'EPERM';
                    throw e;
                  }
                  try { fs.unlinkSync(freshTailPath); } catch {}
                  const e = new Error('vanished before tail');
                  e.code = 'ENOENT';
                  throw e;
                }
                return origRename.apply(this, arguments);
              };
              fs.openSync = function (p, flags) {
                if (p === freshTailPath && flags === 'wx') {
                  if (fs.existsSync(freshTailPath)) {
                    mainOpenEexists++;
                    return origOpenNit5.apply(this, arguments);
                  }
                  if (!tailOpenEpermInjected) {
                    tailOpenEpermInjected = true;
                    const e = new Error('tail transient EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                return origOpenNit5.apply(this, arguments);
              };
              let freshTailRes;
              try {
                freshTailRes = linkLock.tryAcquireLinkLock({ lockPath: freshTailPath, owner: 'r12-fresh-tail' });
              } finally {
                fs.renameSync = origRename;
                fs.openSync = origOpenNit5;
                if (freshTailRes?.acquired) freshTailRes.handle.release();
                try { fs.unlinkSync(freshTailPath); } catch {}
              }

              // R12-P3-2: parked-barrier non-regular directory returns reason:'symlink' (not ownerless held)
              const parkedDirLock = path.join(SCRATCH, 'r12-p3-2-parked-dir.lock');
              const fakeParkedDir = `${parkedDirLock}.stale.12345.1000.0`;
              fs.mkdirSync(fakeParkedDir, { recursive: true });
              let parkedDirRes;
              try {
                parkedDirRes = linkLock.tryAcquireLinkLock({ lockPath: parkedDirLock, owner: 'r12-parked-dir' });
              } finally {
                if (parkedDirRes?.acquired) parkedDirRes.handle.release();
                fs.rmSync(fakeParkedDir, { recursive: true, force: true });
              }

              // R12-P3-3: own placeholder whose unlinkSync fails 12 times and succeeds on 13th acquires cleanly
              const ownMkPath = path.join(SCRATCH, 'r12-p3-3-own-marker.lock');
              fs.writeFileSync(ownMkPath, `MRVC-LOCK-PLACEHOLDER ${process.pid} 12345\n`, 'utf8');
              const origUnlink = fs.unlinkSync;
              let ownUnlinkCalls = 0;
              fs.unlinkSync = function (p) {
                if (p === ownMkPath) {
                  ownUnlinkCalls++;
                  if (ownUnlinkCalls <= 12) {
                    const e = new Error('transient own-marker EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                return origUnlink.apply(this, arguments);
              };
              let ownMkRes;
              try {
                ownMkRes = linkLock.tryAcquireLinkLock({ lockPath: ownMkPath, owner: 'r12-own-mk' });
              } finally {
                fs.unlinkSync = origUnlink;
                if (ownMkRes?.acquired) ownMkRes.handle.release();
                try { fs.unlinkSync(ownMkPath); } catch {}
              }

              // R12-P3-4 / R13-P3-12: takeStaleLock rename retry re-verifies sameLockFile — live replacement during pause is NOT captured
              // Fail putBack rename/link too so removing the recheck leaves lockPath empty & live lock stranded in parked (not a false positive!)
              const liveSwapPath = path.join(SCRATCH, 'r12-p3-4-live-swap.lock');
              const liveChild = origSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
              fs.writeFileSync(
                liveSwapPath,
                JSON.stringify({ pid: 9999999, nonce: 'stalebefore', owner: 'dead-before', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              const origLinkSync = fs.linkSync;
              let fromLiveRenames = 0;
              fs.renameSync = function (from, to) {
                if (from === liveSwapPath) {
                  fromLiveRenames++;
                  if (fromLiveRenames === 1) {
                    fs.writeFileSync(
                      liveSwapPath,
                      JSON.stringify({ pid: liveChild.pid, nonce: 'livenonce', owner: 'live-replacement', createdAt: Date.now(), renews: true, lease: 60000 }),
                      'utf8'
                    );
                    const e = new Error('transient EPERM during live swap');
                    e.code = 'EPERM';
                    throw e;
                  }
                }
                if (to === liveSwapPath || String(from).startsWith(`${liveSwapPath}.stale.`)) {
                  const e = new Error('putBack blocked');
                  e.code = 'EPERM';
                  throw e;
                }
                return origRename.apply(this, arguments);
              };
              fs.linkSync = function (src, dst) {
                if (dst === liveSwapPath) {
                  const e = new Error('putBack link blocked');
                  e.code = 'EEXIST';
                  throw e;
                }
                return origLinkSync.apply(this, arguments);
              };
              let liveSwapRes;
              let liveStillAtPath = false;
              let liveProbeAfter;
              let liveParkedLeft = 0;
              try {
                liveSwapRes = linkLock.tryAcquireLinkLock({ lockPath: liveSwapPath, owner: 'r12-swapper' });
                liveStillAtPath = fs.existsSync(liveSwapPath) && JSON.parse(fs.readFileSync(liveSwapPath, 'utf8')).owner === 'live-replacement';
                liveProbeAfter = linkLock.probeLinkLock({ lockPath: liveSwapPath });
                liveParkedLeft = fs.readdirSync(SCRATCH).filter((n) => n.startsWith(`${path.basename(liveSwapPath)}.stale.`)).length;
              } finally {
                fs.renameSync = origRename;
                fs.linkSync = origLinkSync;
                try { liveChild.kill(); } catch {}
                try { fs.unlinkSync(liveSwapPath); } catch {}
                for (const n of fs.readdirSync(SCRATCH).filter((x) => x.startsWith(`${path.basename(liveSwapPath)}.stale.`))) {
                  try { fs.unlinkSync(path.join(SCRATCH, n)); } catch {}
                }
              }

              // R12-P3-13: probeSingleLinkLock retries one-shot lstat EBUSY on stale global lock instead of failing immediately
              const probeRetryPath = path.join(SCRATCH, 'r12-p3-13-probe-retry.lock');
              fs.writeFileSync(
                probeRetryPath,
                JSON.stringify({ pid: 9999999, nonce: 'deadprobe', owner: 'dead-probe', createdAt: Date.now() - 60000, renews: true }),
                'utf8'
              );
              let probeEbusyHits = 0;
              fs.lstatSync = function (p) {
                if (p === probeRetryPath && probeEbusyHits === 0) {
                  probeEbusyHits++;
                  const e = new Error('one-shot probe lstat EBUSY');
                  e.code = 'EBUSY';
                  throw e;
                }
                return origLstat.apply(this, arguments);
              };
              let probeRetryRes;
              try {
                probeRetryRes = linkLock.probeLinkLock({ lockPath: probeRetryPath });
              } finally {
                fs.lstatSync = origLstat;
                try { fs.unlinkSync(probeRetryPath); } catch {}
              }

              check(
                'R12-P3-1/2/3/4/13 / R12-nit-4 / R13-P3-12: fresh tailIo in createLock, parked dir symlink, own-marker 13th unlink, mutation-proof takeStaleLock live-swap guard, and probe transient lstat retry all pass',
                freshTailRes?.acquired === true &&
                  tailOpenEpermInjected === true &&
                  parkedDirRes?.acquired === false &&
                  parkedDirRes?.reason === 'symlink' &&
                  ownMkRes?.acquired === true &&
                  ownUnlinkCalls === 13 &&
                  liveSwapRes?.acquired === false &&
                  liveSwapRes?.reason === 'held' &&
                  liveSwapRes?.owner === 'live-replacement' &&
                  fromLiveRenames === 1 &&
                  liveStillAtPath === true &&
                  liveProbeAfter?.held === true &&
                  liveParkedLeft === 0 &&
                  probeEbusyHits === 1 &&
                  probeRetryRes?.held === false,
                JSON.stringify({
                  freshTailRes: freshTailRes?.acquired,
                  tailOpenEpermInjected,
                  parkedDirRes,
                  ownMkRes: ownMkRes?.acquired,
                  ownUnlinkCalls,
                  liveSwapRes,
                  fromLiveRenames,
                  liveStillAtPath,
                  liveProbeAfter,
                  liveParkedLeft,
                  probeEbusyHits,
                  probeRetryRes,
                })
              );

              // R13-nit-1 + R13-P3-1..6: parked io_error, cross-lock parked live detection, readdir fail-closed,
              // ino-less read-back/unlink cleanup, fstat/write placeholder cleanup, postCross fresh IoWait, and shared sibling IoWait
              const r13LockDir = path.join(SCRATCH, 'r13-locks');
              fs.mkdirSync(r13LockDir, { recursive: true });
              const prevLockEnv13 = process.env.MRVC_LINK_LOCK_PATH;
              process.env.MRVC_LINK_LOCK_PATH = path.join(r13LockDir, 'link-op.lock');
              const origReadFileSync = fs.readFileSync;
              const origReaddirSync = fs.readdirSync;
              const origFstatSync = fs.fstatSync;
              const origWriteFileSync = fs.writeFileSync;
              const liveChild13 = origSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
              try {
                // (1) R13-nit-1 & R14-nit-3: parked unreadable regular file -> createLock barrier io_error + probeParkedLockFile io_error & symlink
                const parkedErrLock = path.join(r13LockDir, 'r13-nit-1-parked-io.lock');
                const parkedErrFile = `${parkedErrLock}.stale.9999999.1000.0`;
                origWriteFileSync(parkedErrFile, '{}', 'utf8');
                fs.readFileSync = function (p) {
                  if (p === parkedErrFile) {
                    const e = new Error('parked-read-EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origReadFileSync.apply(this, arguments);
                };
                let parkedIoRes, parkedProbeIoRes, parkedProbeDirRes;
                let parkedSelfRemoved = false;
                const parkedDirProbeLock = path.join(r13LockDir, 'r14-nit-3-parked-dir.lock');
                const parkedDirProbeEntry = `${parkedDirProbeLock}.stale.9999999.1000.0`;
                fs.mkdirSync(parkedDirProbeEntry, { recursive: true });
                try {
                  parkedProbeIoRes = linkLock.probeLinkLock({ lockPath: parkedErrLock });
                  parkedProbeDirRes = linkLock.probeLinkLock({ lockPath: parkedDirProbeLock });
                  parkedIoRes = linkLock.tryAcquireLinkLock({ lockPath: parkedErrLock, owner: 'r13-parked-io' });
                  parkedSelfRemoved = !fs.existsSync(parkedErrLock);
                } finally {
                  fs.readFileSync = origReadFileSync;
                  try { fs.unlinkSync(parkedErrFile); } catch {}
                  try { fs.unlinkSync(parkedErrLock); } catch {}
                  fs.rmSync(parkedDirProbeEntry, { recursive: true, force: true });
                }

                // (2) R13-P3-1: parked live global blocks device probe/acquire; parked live device blocks global probe/acquire
                const globalPath13 = path.join(r13LockDir, 'link-op.lock');
                const parkedLiveGlobal = `${globalPath13}.stale.9999999.${Date.now()}.1`;
                origWriteFileSync(
                  parkedLiveGlobal,
                  JSON.stringify({ pid: liveChild13.pid, nonce: 'pg1', owner: 'parked-live-global', createdAt: Date.now(), renews: true, lease: 60000 }),
                  'utf8'
                );
                const probeDevVsParkedGlobal = linkLock.probeLinkLock({ deviceId: 'sn:R13_DEV1' });
                const acqDevVsParkedGlobal = linkLock.tryAcquireLinkLock({ deviceId: 'sn:R13_DEV1', owner: 'r13-dev1' });
                if (acqDevVsParkedGlobal.acquired) acqDevVsParkedGlobal.handle.release();
                try { fs.unlinkSync(parkedLiveGlobal); } catch {}

                const devPath13 = linkLock.deviceLinkLockPath('sn:R13_DEV2');
                const parkedLiveDev = `${devPath13}.stale.9999999.${Date.now()}.2`;
                origWriteFileSync(
                  parkedLiveDev,
                  JSON.stringify({ pid: liveChild13.pid, nonce: 'pd2', owner: 'parked-live-dev', createdAt: Date.now(), renews: true, lease: 60000 }),
                  'utf8'
                );
                const probeGlobVsParkedDev = linkLock.probeLinkLock({});
                const acqGlobVsParkedDev = linkLock.tryAcquireLinkLock({ owner: 'r13-glob' });
                if (acqGlobVsParkedDev.acquired) acqGlobVsParkedDev.handle.release();
                try { fs.unlinkSync(parkedLiveDev); } catch {}

                // (3) R13-P3-2 & R14-nit-2: readdirSync EPERM fails closed on probe, global acquire, AND explicit-lockPath createLock parked-barrier!
                const liveDevLock13 = linkLock.tryAcquireLinkLock({ deviceId: 'sn:R13_LIVE_DIR', owner: 'r13-dir-holder' });
                const barrierDirLock = path.join(r13LockDir, 'r14-nit-2-barrier.lock');
                const barrierParkedLive = `${barrierDirLock}.stale.9999999.${Date.now()}.3`;
                origWriteFileSync(
                  barrierParkedLive,
                  JSON.stringify({ pid: liveChild13.pid, nonce: 'bar3', owner: 'barrier-live', createdAt: Date.now(), renews: true, lease: 60000 }),
                  'utf8'
                );
                fs.readdirSync = function (d) {
                  if (path.resolve(String(d)) === path.resolve(r13LockDir)) {
                    const e = new Error('simulated dir EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origReaddirSync.apply(this, arguments);
                };
                let dirProbeRes, dirAcqRes, barrierDirRes;
                let barrierSelfRemoved = false;
                try {
                  dirProbeRes = linkLock.probeLinkLock({});
                  dirAcqRes = linkLock.tryAcquireLinkLock({ owner: 'r13-glob-dir-err' });
                  if (dirAcqRes.acquired) dirAcqRes.handle.release();
                  barrierDirRes = linkLock.tryAcquireLinkLock({ lockPath: barrierDirLock, owner: 'r14-barrier-err' });
                  if (barrierDirRes.acquired) barrierDirRes.handle.release();
                  barrierSelfRemoved = !fs.existsSync(barrierDirLock);
                } finally {
                  fs.readdirSync = origReaddirSync;
                  if (liveDevLock13.acquired) liveDevLock13.handle.release();
                  try { fs.unlinkSync(barrierParkedLive); } catch {}
                  try { fs.unlinkSync(barrierDirLock); } catch {}
                }

                // (4) R13-P3-3 & R14-P3-1 & R14-P3-2:
                // (4a) ino-less read-back EBUSY cleans up lock file
                // (4b) R14-P3-1: lstatSync + readFileSync BOTH EBUSY on stillAtName (NTFS id + ino=0) cleans/backdates via fd (no live renews:true lock!)
                // (4c) R14-P3-2: ino-less release() with readFileSync EBUSY AND with rename EPERM + unlink EBUSY both clean/backdate!
                const idlessPath = path.join(r13LockDir, 'r13-idless.lock');
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.readFileSync = function (p) {
                  if (p === idlessPath) {
                    const e = new Error('idless read-back EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origReadFileSync.apply(this, arguments);
                };
                let idlessRes;
                let idlessCleanAfter = false;
                try {
                  idlessRes = linkLock.tryAcquireLinkLock({ lockPath: idlessPath, owner: 'r13-idless' });
                  idlessCleanAfter =
                    !fs.existsSync(idlessPath) ||
                    (fs.statSync(idlessPath).size === 0 && Date.now() - fs.statSync(idlessPath).mtimeMs > 3600_000);
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.readFileSync = origReadFileSync;
                  if (idlessCleanAfter) {
                    const pAfter = linkLock.probeLinkLock({ lockPath: idlessPath });
                    if (pAfter.held) idlessCleanAfter = false;
                  }
                  try { fs.unlinkSync(idlessPath); } catch {}
                }

                // (4b) R14-P3-1 & R15-P3-16: lstatSync+readFileSync both EBUSY on stillAtName for BOTH NTFS-id AND ino=0
                const stillDenyPath = path.join(r13LockDir, 'r14-p3-1-still-deny.lock');
                const stillDenyIno0Path = path.join(r13LockDir, 'r15-p3-16-still-deny-ino0.lock');
                fs.lstatSync = function (p) {
                  if (p === stillDenyPath || p === stillDenyIno0Path) {
                    const e = new Error('stillAtName lstat EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origLstat.apply(this, arguments);
                };
                fs.readFileSync = function (p) {
                  if (p === stillDenyPath || p === stillDenyIno0Path) {
                    const e = new Error('stillAtName read EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origReadFileSync.apply(this, arguments);
                };
                let stillDenyRes, stillDenyIno0Res;
                let stillDenyNoLiveLeft = false;
                let stillDenyIno0NoLiveLeft = false;
                try {
                  stillDenyRes = linkLock.tryAcquireLinkLock({ lockPath: stillDenyPath, owner: 'r14-still-deny' });
                  fs.fstatSync = function (fd, opts) {
                    const st = origFstatSync.apply(this, arguments);
                    if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                    return st;
                  };
                  stillDenyIno0Res = linkLock.tryAcquireLinkLock({ lockPath: stillDenyIno0Path, owner: 'r15-still-deny-ino0' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.lstatSync = origLstat;
                  fs.readFileSync = origReadFileSync;
                }
                try {
                  stillDenyNoLiveLeft =
                    (!fs.existsSync(stillDenyPath) || Date.now() - fs.statSync(stillDenyPath).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: stillDenyPath }).held === false;
                  stillDenyIno0NoLiveLeft =
                    (!fs.existsSync(stillDenyIno0Path) || Date.now() - fs.statSync(stillDenyIno0Path).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: stillDenyIno0Path }).held === false;
                } finally {
                  try { fs.unlinkSync(stillDenyPath); } catch {}
                  try { fs.unlinkSync(stillDenyIno0Path); } catch {}
                }

                // (4c) R14-P3-2 / R15-nit-2 / R15-P3-1..6: release() ownership & fault-injection matrix
                const relReadPath = path.join(r13LockDir, 'r14-p3-2-rel-read.lock');
                const relUnlinkPath = path.join(r13LockDir, 'r14-p3-2-rel-unlink.lock');
                let relReadCleaned = false;
                let relUnlinkExpired = false;
                let relIno0Acquired = false;
                let r15P31PeerPreserved = false;
                let r15P32CloseRacePreserved = false;
                let r15P33RoFallbackExpired = false;
                let r15P34ResurrectCleaned = false;
                let r15P35NtfsReleaseCleaned = false;
                let r15P36ParkedTransientCleaned = false;
                let r15F2aCloseRacePreserved = false;
                let r15F2bRoRacePreserved = false;
                const origOpenSync = fs.openSync;
                const origCloseSync = fs.closeSync;
                const origFtruncateSync = fs.ftruncateSync;
                const origFutimesSync = fs.futimesSync;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                try {
                  const hRelA = linkLock.tryAcquireLinkLock({ lockPath: relReadPath, owner: 'r14-rel-read', staleMs: 60000 });
                  fs.readFileSync = function (p) {
                    if (p === relReadPath || String(p).startsWith(`${relReadPath}.stale.`)) {
                      const e = new Error('release read EBUSY');
                      e.code = 'EBUSY';
                      throw e;
                    }
                    return origReadFileSync.apply(this, arguments);
                  };
                  if (hRelA.acquired) hRelA.handle.release();
                  fs.readFileSync = origReadFileSync;
                  relReadCleaned =
                    (!fs.existsSync(relReadPath) || Date.now() - fs.statSync(relReadPath).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: relReadPath }).held === false;

                  const hRelB = linkLock.tryAcquireLinkLock({ lockPath: relUnlinkPath, owner: 'r14-rel-unlink', staleMs: 60000 });
                  relIno0Acquired = hRelA.acquired === true && hRelB.acquired === true;
                  fs.renameSync = function (from, to) {
                    if (from === relUnlinkPath) {
                      const e = new Error('release rename EPERM');
                      e.code = 'EPERM';
                      throw e;
                    }
                    return origRename.apply(this, arguments);
                  };
                  fs.unlinkSync = function (p) {
                    if (p === relUnlinkPath) {
                      const e = new Error('release unlink EBUSY');
                      e.code = 'EBUSY';
                      throw e;
                    }
                    return origUnlink.apply(this, arguments);
                  };
                  if (hRelB.acquired) hRelB.handle.release();
                  fs.renameSync = origRename;
                  fs.unlinkSync = origUnlink;
                  relUnlinkExpired =
                    (!fs.existsSync(relUnlinkPath) || Date.now() - fs.statSync(relUnlinkPath).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: relUnlinkPath }).held === false;

                  // R15-P3-1: ino=0 release() must NOT delete a same-size different-owner lock within 2s (no bare size+mtime ownership)
                  const p31Path = path.join(r13LockDir, 'r15-p3-1-peer.lock');
                  const hP31 = linkLock.tryAcquireLinkLock({ lockPath: p31Path, owner: 'p31-ownerA', staleMs: 60000 });
                  if (hP31.acquired) {
                    const origText = origReadFileSync(p31Path, 'utf8');
                    const parsedA = JSON.parse(origText);
                    const peerText = JSON.stringify({ ...parsedA, pid: liveChild13.pid, nonce: 'peer'.padEnd(parsedA.nonce.length, '9'), owner: 'p31-ownerB' });
                    origWriteFileSync(p31Path, peerText, 'utf8');
                    hP31.handle.release();
                    const afterPeer = fs.existsSync(p31Path) ? JSON.parse(origReadFileSync(p31Path, 'utf8')) : null;
                    r15P31PeerPreserved = afterPeer?.owner === 'p31-ownerB' && afterPeer?.pid === liveChild13.pid;
                  }
                  try { fs.unlinkSync(p31Path); } catch {}

                  // R15-P3-2: replacing lockPath inside closeSync after expireOwnedViaFd must NOT unlink the new owner's lock
                  const p32Path = path.join(r13LockDir, 'r15-p3-2-close-race.lock');
                  const hP32 = linkLock.tryAcquireLinkLock({ lockPath: p32Path, owner: 'p32-ownerA', staleMs: 60000 });
                  if (hP32.acquired) {
                    let trackedFd = -1;
                    fs.lstatSync = function (p) {
                      if (p === p32Path) { const e = new Error('p32 lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origLstat.apply(this, arguments);
                    };
                    fs.readFileSync = function (p) {
                      if (p === p32Path) { const e = new Error('p32 read EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origReadFileSync.apply(this, arguments);
                    };
                    fs.openSync = function (p, flags) {
                      const fd = origOpenSync.apply(this, arguments);
                      if (p === p32Path && flags === 'r+') trackedFd = fd;
                      return fd;
                    };
                    fs.closeSync = function (fd) {
                      const out = origCloseSync.apply(this, arguments);
                      if (fd === trackedFd) {
                        trackedFd = -1;
                        origWriteFileSync(p32Path, JSON.stringify({ pid: liveChild13.pid, nonce: 'newowner32', owner: 'p32-new-owner', createdAt: Date.now(), renews: true, lease: 60000 }), 'utf8');
                      }
                      return out;
                    };
                    try { hP32.handle.release(); } finally {
                      fs.lstatSync = origLstat;
                      fs.readFileSync = origReadFileSync;
                      fs.openSync = origOpenSync;
                      fs.closeSync = origCloseSync;
                    }
                    const after32 = fs.existsSync(p32Path) ? JSON.parse(origReadFileSync(p32Path, 'utf8')) : null;
                    r15P32CloseRacePreserved = after32?.owner === 'p32-new-owner';
                  }
                  try { fs.unlinkSync(p32Path); } catch {}

                  // R15-P3-3: lstat + readFileSync + open('r+') ALL EBUSY (while open('r') + utimesSync work) still expires lock
                  const p33Path = path.join(r13LockDir, 'r15-p3-3-ro-fallback.lock');
                  fs.lstatSync = function (p) {
                    if (p === p33Path) { const e = new Error('p33 lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origLstat.apply(this, arguments);
                  };
                  fs.readFileSync = function (p) {
                    if (p === p33Path) { const e = new Error('p33 read EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origReadFileSync.apply(this, arguments);
                  };
                  fs.openSync = function (p, flags) {
                    if (p === p33Path && flags === 'r+') { const e = new Error('p33 r+ EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origOpenSync.apply(this, arguments);
                  };
                  try {
                    const r33 = linkLock.tryAcquireLinkLock({ lockPath: p33Path, owner: 'p33-ro' });
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                    fs.openSync = origOpenSync;
                    r15P33RoFallbackExpired =
                      r33.acquired === false &&
                      r33.reason === 'io_error' &&
                      (!fs.existsSync(p33Path) || Date.now() - fs.statSync(p33Path).mtimeMs > 3600_000) &&
                      linkLock.probeLinkLock({ lockPath: p33Path }).held === false;
                  } finally {
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                    fs.openSync = origOpenSync;
                    try { fs.unlinkSync(p33Path); } catch {}
                  }
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.lstatSync = origLstat;
                  fs.readFileSync = origReadFileSync;
                  fs.renameSync = origRename;
                  fs.unlinkSync = origUnlink;
                  fs.openSync = origOpenSync;
                  fs.closeSync = origCloseSync;
                  try { fs.unlinkSync(relReadPath); } catch {}
                  try { fs.unlinkSync(relUnlinkPath); } catch {}
                }

                // R15-P3-4 / R15-P3-5 / R15-P3-6 (real NTFS id):
                // - P3-5: NTFS release() with lstat+read refused cleans via fd (not only id===undefined)
                // - P3-6: NTFS release() with transient lstat+read refusal on parked does NOT putBack our own lock
                // - P3-4: concurrent barrier restoring our parked lock back to lockPath during release() is cleaned before return
                {
                  const p35Path = path.join(r13LockDir, 'r15-p3-5-ntfs-rel.lock');
                  const hP35 = linkLock.tryAcquireLinkLock({ lockPath: p35Path, owner: 'p35-ntfs', staleMs: 60000 });
                  fs.lstatSync = function (p) {
                    if (p === p35Path) { const e = new Error('p35 lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origLstat.apply(this, arguments);
                  };
                  fs.readFileSync = function (p) {
                    if (p === p35Path) { const e = new Error('p35 read EBUSY'); e.code = 'EBUSY'; throw e; }
                    return origReadFileSync.apply(this, arguments);
                  };
                  try { if (hP35.acquired) hP35.handle.release(); } finally {
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                  }
                  r15P35NtfsReleaseCleaned =
                    hP35.acquired === true &&
                    (!fs.existsSync(p35Path) || Date.now() - fs.statSync(p35Path).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: p35Path }).held === false;
                  try { fs.unlinkSync(p35Path); } catch {}

                  const p36Path = path.join(r13LockDir, 'r15-p3-6-parked-refuse.lock');
                  const hP36 = linkLock.tryAcquireLinkLock({ lockPath: p36Path, owner: 'p36-parked', staleMs: 60000 });
                  let p36LstatHits = 0;
                  let p36ReadHits = 0;
                  fs.lstatSync = function (p) {
                    if (String(p).startsWith(`${p36Path}.stale.`) && p36LstatHits === 0) {
                      p36LstatHits++;
                      const e = new Error('p36 parked lstat EBUSY'); e.code = 'EBUSY'; throw e;
                    }
                    return origLstat.apply(this, arguments);
                  };
                  fs.readFileSync = function (p) {
                    if (String(p).startsWith(`${p36Path}.stale.`) && p36ReadHits === 0) {
                      p36ReadHits++;
                      const e = new Error('p36 parked read EBUSY'); e.code = 'EBUSY'; throw e;
                    }
                    return origReadFileSync.apply(this, arguments);
                  };
                  try { if (hP36.acquired) hP36.handle.release(); } finally {
                    fs.lstatSync = origLstat;
                    fs.readFileSync = origReadFileSync;
                  }
                  r15P36ParkedTransientCleaned =
                    hP36.acquired === true &&
                    !fs.existsSync(p36Path) &&
                    linkLock.probeLinkLock({ lockPath: p36Path }).held === false;
                  try { fs.unlinkSync(p36Path); } catch {}

                  const p34Path = path.join(r13LockDir, 'r15-p3-4-resurrect.lock');
                  const hP34 = linkLock.tryAcquireLinkLock({ lockPath: p34Path, owner: 'p34-resurrect', staleMs: 60000 });
                  fs.renameSync = function (from, to) {
                    const out = origRename.apply(this, arguments);
                    if (from === p34Path && String(to).startsWith(`${p34Path}.stale.`)) {
                      // Simulate concurrent createLock parked-barrier linking parked back to lockPath & removing parked
                      fs.linkSync(to, p34Path);
                      origUnlink(to);
                    }
                    return out;
                  };
                  try { if (hP34.acquired) hP34.handle.release(); } finally {
                    fs.renameSync = origRename;
                  }
                  r15P34ResurrectCleaned =
                    hP34.acquired === true &&
                    (!fs.existsSync(p34Path) || Date.now() - fs.statSync(p34Path).mtimeMs > 3600_000) &&
                    linkLock.probeLinkLock({ lockPath: p34Path }).held === false;
                  try { fs.unlinkSync(p34Path); } catch {}

                  // review 12-22 F2a: NTFS-id close-race — a peer replaced the lock with a NEW inode
                  // inside closeSync (after expireOwnedViaFd's fd closed). removeOrExpire must verify
                  // the path identity before unlinking and leave the new owner's lock alone.
                  const f2aPath = path.join(r13LockDir, 'r15-f2a-close-race-newid.lock');
                  const hF2a = linkLock.tryAcquireLinkLock({ lockPath: f2aPath, owner: 'f2a-ownerA', staleMs: 60000 });
                  if (hF2a.acquired) {
                    let f2aFd = -1;
                    fs.lstatSync = function (p) {
                      if (p === f2aPath) { const e = new Error('f2a lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origLstat.apply(this, arguments);
                    };
                    fs.readFileSync = function (p) {
                      if (p === f2aPath) { const e = new Error('f2a read EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origReadFileSync.apply(this, arguments);
                    };
                    fs.openSync = function (p, flags) {
                      const fd = origOpenSync.apply(this, arguments);
                      if (p === f2aPath && flags === 'r+') f2aFd = fd;
                      return fd;
                    };
                    fs.closeSync = function (fd) {
                      const out = origCloseSync.apply(this, arguments);
                      if (fd === f2aFd) {
                        f2aFd = -1;
                        fs.lstatSync = origLstat;
                        fs.readFileSync = origReadFileSync;
                        try { origUnlink(f2aPath); } catch {}
                        origWriteFileSync(
                          f2aPath,
                          JSON.stringify({ pid: liveChild13.pid, nonce: 'newownerf2a', owner: 'f2a-new-owner', createdAt: Date.now(), renews: true, lease: 60000 }),
                          'utf8'
                        );
                      }
                      return out;
                    };
                    try { hF2a.handle.release(); } finally {
                      fs.lstatSync = origLstat;
                      fs.readFileSync = origReadFileSync;
                      fs.openSync = origOpenSync;
                      fs.closeSync = origCloseSync;
                    }
                    const afterA = fs.existsSync(f2aPath) ? JSON.parse(origReadFileSync(f2aPath, 'utf8')) : null;
                    r15F2aCloseRacePreserved =
                      afterA?.owner === 'f2a-new-owner' && Date.now() - fs.statSync(f2aPath).mtimeMs < 3600_000;
                  }
                  try { fs.unlinkSync(f2aPath); } catch {}

                  // review 12-22 F2b: read-only fallback race — after the first open('r') fd closed, a
                  // peer replaced the lock with a NEW inode; the path utimes backdate must re-verify
                  // ownership (fresh open('r') + fstat) and not backdate the new owner's lock.
                  const f2bPath = path.join(r13LockDir, 'r15-f2b-ro-utimes-race.lock');
                  const hF2b = linkLock.tryAcquireLinkLock({ lockPath: f2bPath, owner: 'f2b-ownerA', staleMs: 60000 });
                  if (hF2b.acquired) {
                    let f2bRoFd = -1;
                    fs.lstatSync = function (p) {
                      if (p === f2bPath) { const e = new Error('f2b lstat EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origLstat.apply(this, arguments);
                    };
                    fs.readFileSync = function (p) {
                      if (p === f2bPath) { const e = new Error('f2b read EBUSY'); e.code = 'EBUSY'; throw e; }
                      return origReadFileSync.apply(this, arguments);
                    };
                    fs.openSync = function (p, flags) {
                      if (p === f2bPath && flags === 'r+') { const e = new Error('f2b r+ EBUSY'); e.code = 'EBUSY'; throw e; }
                      const fd = origOpenSync.apply(this, arguments);
                      if (p === f2bPath && flags === 'r' && f2bRoFd === -1) f2bRoFd = fd;
                      return fd;
                    };
                    fs.closeSync = function (fd) {
                      const out = origCloseSync.apply(this, arguments);
                      if (fd === f2bRoFd) {
                        f2bRoFd = -1;
                        try { origUnlink(f2bPath); } catch {}
                        origWriteFileSync(
                          f2bPath,
                          JSON.stringify({ pid: liveChild13.pid, nonce: 'newownerf2b', owner: 'f2b-new-owner', createdAt: Date.now(), renews: true, lease: 60000 }),
                          'utf8'
                        );
                      }
                      return out;
                    };
                    try { hF2b.handle.release(); } finally {
                      fs.lstatSync = origLstat;
                      fs.readFileSync = origReadFileSync;
                      fs.openSync = origOpenSync;
                      fs.closeSync = origCloseSync;
                    }
                    const afterB = fs.existsSync(f2bPath) ? JSON.parse(origReadFileSync(f2bPath, 'utf8')) : null;
                    r15F2bRoRacePreserved =
                      afterB?.owner === 'f2b-new-owner' && Date.now() - fs.statSync(f2bPath).mtimeMs < 3600_000;
                  }
                  try { fs.unlinkSync(f2bPath); } catch {}
                }

                // (5) R13-P3-4 & R14-P3-9: placeholder cleanup on (a) fstatSync EBUSY once, (b) ino=0 + partial writeFileSync ENOSPC (tests removeAbandonedPlaceholder),
                //     AND (c) ino=0 + writeFileSync ENOSPC + unlinkSync EPERM (tests ftruncate+futimes independently!)
                const phPath = path.join(r13LockDir, 'r13-ph-fstat.lock');
                origWriteFileSync(
                  phPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph', owner: 'dead-ph', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let phFstatHits = 0;
                fs.fstatSync = function (fd, opts) {
                  if (phFstatHits === 0) {
                    phFstatHits++;
                    const e = new Error('placeholder fstat EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origFstatSync.apply(this, arguments);
                };
                let phRes;
                try {
                  phRes = linkLock.tryAcquireLinkLock({ lockPath: phPath, owner: 'r13-ph-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  if (phRes?.acquired) phRes.handle.release();
                  try { fs.unlinkSync(phPath); } catch {}
                }

                const phPartialPath = path.join(r13LockDir, 'r14-p3-9-ph-partial.lock');
                origWriteFileSync(
                  phPartialPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph2', owner: 'dead-ph2', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let phPartialHits = 0;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.writeFileSync = function (target, data) {
                  if (typeof target === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER') && phPartialHits === 0) {
                    phPartialHits++;
                    origWriteFileSync(target, data.slice(0, 20), 'utf8'); // write partial prefix then fail ENOSPC!
                    const e = new Error('partial ENOSPC');
                    e.code = 'ENOSPC';
                    throw e;
                  }
                  return origWriteFileSync.apply(this, arguments);
                };
                let phPartialRes;
                try {
                  phPartialRes = linkLock.tryAcquireLinkLock({ lockPath: phPartialPath, owner: 'r14-ph-partial-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.writeFileSync = origWriteFileSync;
                  if (phPartialRes?.acquired) phPartialRes.handle.release();
                  try { fs.unlinkSync(phPartialPath); } catch {}
                }

                const phNoUnlinkPath = path.join(r13LockDir, 'r14-p3-9-ph-nounlink.lock');
                origWriteFileSync(
                  phNoUnlinkPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph3', owner: 'dead-ph3', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                const origUtimesSync = fs.utimesSync;
                let phNoUnlinkHits = 0;
                let phUnlinkBlocked = 0;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.writeFileSync = function (target, data) {
                  if (typeof target === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER') && phNoUnlinkHits === 0) {
                    phNoUnlinkHits++;
                    const e = new Error('nounlink ENOSPC');
                    e.code = 'ENOSPC';
                    throw e;
                  }
                  return origWriteFileSync.apply(this, arguments);
                };
                fs.unlinkSync = function (p) {
                  if (p === phNoUnlinkPath && phUnlinkBlocked === 0) {
                    phUnlinkBlocked++;
                    const e = new Error('placeholder unlink EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origUnlink.apply(this, arguments);
                };
                fs.utimesSync = function (p) {
                  if (p === phNoUnlinkPath) {
                    const e = new Error('placeholder path utimes EPERM');
                    e.code = 'EPERM';
                    throw e;
                  }
                  return origUtimesSync.apply(this, arguments);
                };
                let phNoUnlinkRes;
                try {
                  phNoUnlinkRes = linkLock.tryAcquireLinkLock({ lockPath: phNoUnlinkPath, owner: 'r14-ph-nounlink-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.writeFileSync = origWriteFileSync;
                  fs.unlinkSync = origUnlink;
                  fs.utimesSync = origUtimesSync;
                  if (phNoUnlinkRes?.acquired) phNoUnlinkRes.handle.release();
                  try { fs.unlinkSync(phNoUnlinkPath); } catch {}
                }

                // (5d) R15-P3-17: ino=0 + partial placeholder write ENOSPC + ftruncateSync/futimesSync throwing
                //      independently proves removeAbandonedPlaceholder removes the half-written placeholder!
                const phRemoveOnlyPath = path.join(r13LockDir, 'r15-p3-17-ph-remove-only.lock');
                origWriteFileSync(
                  phRemoveOnlyPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deadph17', owner: 'dead-ph-17', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let phRemoveOnlyHits = 0;
                fs.fstatSync = function (fd, opts) {
                  const st = origFstatSync.apply(this, arguments);
                  if (opts && opts.bigint) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
                  return st;
                };
                fs.writeFileSync = function (target, data) {
                  if (typeof target === 'number' && typeof data === 'string' && data.startsWith('MRVC-LOCK-PLACEHOLDER') && phRemoveOnlyHits === 0) {
                    phRemoveOnlyHits++;
                    origWriteFileSync(target, data.slice(0, 12), 'utf8');
                    const e = new Error('removeOnly ENOSPC');
                    e.code = 'ENOSPC';
                    throw e;
                  }
                  return origWriteFileSync.apply(this, arguments);
                };
                fs.ftruncateSync = function () {
                  const e = new Error('ftruncate disabled'); e.code = 'EPERM'; throw e;
                };
                fs.futimesSync = function () {
                  const e = new Error('futimes disabled'); e.code = 'EPERM'; throw e;
                };
                let phRemoveOnlyRes;
                try {
                  phRemoveOnlyRes = linkLock.tryAcquireLinkLock({ lockPath: phRemoveOnlyPath, owner: 'r15-ph-remove-only-ok' });
                } finally {
                  fs.fstatSync = origFstatSync;
                  fs.writeFileSync = origWriteFileSync;
                  fs.ftruncateSync = origFtruncateSync;
                  fs.futimesSync = origFutimesSync;
                  if (phRemoveOnlyRes?.acquired) phRemoveOnlyRes.handle.release();
                  try { fs.unlinkSync(phRemoveOnlyPath); } catch {}
                }

                // (6) R13-P3-5 & R14-nit-1: deterministically exhaust main io budget (>=60ms AND >=3 EPERMs from FIRST renameSync)
                //     then inject one-shot EBUSY on stale global during postCross -> fresh postCrossIo retries and acquires!
                const devPostPath = linkLock.deviceLinkLockPath('sn:R13_POSTCROSS');
                origWriteFileSync(
                  devPostPath,
                  JSON.stringify({ pid: 9999999, nonce: 'deaddev5', owner: 'dead-dev5', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                origWriteFileSync(
                  globalPath13,
                  JSON.stringify({ pid: 9999999, nonce: 'deadglob5', owner: 'dead-glob5', createdAt: Date.now() - 60000, renews: true }),
                  'utf8'
                );
                let tFirstDevRename = 0;
                let devRenameEperms = 0;
                let postGlobEbusyHits = 0;
                let devRenamedDone = false;
                let postCrossAfterFirstRenameMs = 0;
                fs.renameSync = function (from, to) {
                  if (from === devPostPath) {
                    if (tFirstDevRename === 0) tFirstDevRename = Date.now();
                    if (devRenameEperms < 3 || Date.now() - tFirstDevRename < 60) {
                      devRenameEperms++;
                      const e = new Error('exhaust main io on dev rename');
                      e.code = 'EPERM';
                      throw e;
                    }
                    devRenamedDone = true;
                  }
                  return origRename.apply(this, arguments);
                };
                fs.lstatSync = function (p) {
                  if (p === globalPath13 && devRenamedDone && postGlobEbusyHits === 0) {
                    postGlobEbusyHits++;
                    postCrossAfterFirstRenameMs = Date.now() - tFirstDevRename;
                    const e = new Error('postCross one-shot global EBUSY');
                    e.code = 'EBUSY';
                    throw e;
                  }
                  return origLstat.apply(this, arguments);
                };
                let postCrossRes;
                try {
                  postCrossRes = linkLock.tryAcquireLinkLock({ deviceId: 'sn:R13_POSTCROSS', owner: 'r13-postcross' });
                } finally {
                  fs.renameSync = origRename;
                  fs.lstatSync = origLstat;
                  if (postCrossRes?.acquired) postCrossRes.handle.release();
                  try { fs.unlinkSync(devPostPath); } catch {}
                  try { fs.unlinkSync(globalPath13); } catch {}
                }

                // (7) R13-P3-6 & R14-P3-8: clock-independent shared sibling IoWait verification + full traversal check (live sibling at tail)
                const sibPaths = [];
                const sibFirstSeen = new Map();
                for (let k = 0; k < 5; k++) {
                  const sp = linkLock.deviceLinkLockPath(`sn:R13_SIB_${k}`);
                  origWriteFileSync(
                    sp,
                    JSON.stringify({ pid: 9999999, nonce: `sib${k}`, owner: `dead-sib-${k}`, createdAt: Date.now() - 60000, renews: true }),
                    'utf8'
                  );
                  sibPaths.push(sp);
                }
                fs.lstatSync = function (p) {
                  if (sibPaths.includes(p)) {
                    if (!sibFirstSeen.has(p)) sibFirstSeen.set(p, Date.now());
                    if (Date.now() - sibFirstSeen.get(p) < 30) {
                      const e = new Error('sibling transient EBUSY');
                      e.code = 'EBUSY';
                      throw e;
                    }
                  }
                  return origLstat.apply(this, arguments);
                };
                let sibSharedRes, sibTailLiveRes;
                try {
                  sibSharedRes = linkLock.probeLinkLock({});
                } finally {
                  fs.lstatSync = origLstat;
                }
                try {
                  // Replace the LAST sibling with a live child lock (no EBUSY) -> proves probeSiblingDeviceLocks traverses ALL siblings
                  origWriteFileSync(
                    sibPaths[sibPaths.length - 1],
                    JSON.stringify({ pid: liveChild13.pid, nonce: 'livesiblast', owner: 'live-last-sib', createdAt: Date.now(), renews: true, lease: 60000 }),
                    'utf8'
                  );
                  sibTailLiveRes = linkLock.probeLinkLock({});
                } finally {
                  for (const sp of sibPaths) {
                    try { fs.unlinkSync(sp); } catch {}
                  }
                }

                check(
                  'R13-P3-1..6 / R14-P3-1,2,8,9 / R15-P3-1..6,16,17 / R15-nit-2 / review-12-22-F2: parked barrier+probe, cross-lock parked, readdir barrier, stillAtName+release cleanup (NTFS+ino0+RO+peer+closeRace+resurrect+parkedRefuse+newidCloseRace+roRace), placeholder remove+ftruncate, deterministic postCross, and shared sibling budget all pass',
                  parkedIoRes?.acquired === false &&
                    parkedIoRes?.reason === 'io_error' &&
                    /parked-read-EPERM/.test(String(parkedIoRes?.error ?? '')) &&
                    parkedSelfRemoved === true &&
                    parkedProbeIoRes?.held === true &&
                    parkedProbeIoRes?.reason === 'io_error' &&
                    /parked-read-EPERM/.test(String(parkedProbeIoRes?.error ?? '')) &&
                    parkedProbeDirRes?.held === true &&
                    parkedProbeDirRes?.reason === 'symlink' &&
                    probeDevVsParkedGlobal?.held === true &&
                    probeDevVsParkedGlobal?.owner === 'parked-live-global' &&
                    acqDevVsParkedGlobal?.acquired === false &&
                    acqDevVsParkedGlobal?.reason === 'held' &&
                    probeGlobVsParkedDev?.held === true &&
                    probeGlobVsParkedDev?.owner === 'parked-live-dev' &&
                    acqGlobVsParkedDev?.acquired === false &&
                    acqGlobVsParkedDev?.reason === 'held' &&
                    dirProbeRes?.held === true &&
                    dirProbeRes?.reason === 'io_error' &&
                    dirAcqRes?.acquired === false &&
                    dirAcqRes?.reason === 'io_error' &&
                    barrierDirRes?.acquired === false &&
                    barrierDirRes?.reason === 'io_error' &&
                    barrierSelfRemoved === true &&
                    idlessRes?.acquired === false &&
                    idlessRes?.reason === 'io_error' &&
                    idlessCleanAfter === true &&
                    stillDenyRes?.acquired === false &&
                    stillDenyRes?.reason === 'io_error' &&
                    stillDenyNoLiveLeft === true &&
                    stillDenyIno0Res?.acquired === false &&
                    stillDenyIno0Res?.reason === 'io_error' &&
                    stillDenyIno0NoLiveLeft === true &&
                    relIno0Acquired === true &&
                    relReadCleaned === true &&
                    relUnlinkExpired === true &&
                    r15P31PeerPreserved === true &&
                    r15P32CloseRacePreserved === true &&
                    r15P33RoFallbackExpired === true &&
                    r15P34ResurrectCleaned === true &&
                    r15P35NtfsReleaseCleaned === true &&
                    r15P36ParkedTransientCleaned === true &&
                    r15F2aCloseRacePreserved === true &&
                    r15F2bRoRacePreserved === true &&
                    phFstatHits === 1 &&
                    phRes?.acquired === true &&
                    phPartialHits === 1 &&
                    phPartialRes?.acquired === true &&
                    phNoUnlinkHits === 1 &&
                    phNoUnlinkRes?.acquired === true &&
                    phRemoveOnlyHits === 1 &&
                    phRemoveOnlyRes?.acquired === true &&
                    postGlobEbusyHits === 1 &&
                    postCrossAfterFirstRenameMs >= 50 &&
                    postCrossRes?.acquired === true &&
                    sibSharedRes?.held === true &&
                    sibSharedRes?.reason === 'io_error' &&
                    sibFirstSeen.size >= 1 &&
                    sibFirstSeen.size < 5 &&
                    sibTailLiveRes?.held === true &&
                    sibTailLiveRes?.owner === 'live-last-sib',
                  JSON.stringify({
                    parkedIoRes,
                    parkedSelfRemoved,
                    parkedProbeIoRes,
                    parkedProbeDirRes,
                    probeDevVsParkedGlobal,
                    acqDevVsParkedGlobal,
                    probeGlobVsParkedDev,
                    acqGlobVsParkedDev,
                    dirProbeRes,
                    dirAcqRes,
                    stillDenyIno0Res,
                    stillDenyIno0NoLiveLeft,
                    relIno0Acquired,
                    r15P31PeerPreserved,
                    r15P32CloseRacePreserved,
                    r15P33RoFallbackExpired,
                    r15P34ResurrectCleaned,
                    r15P35NtfsReleaseCleaned,
                    r15P36ParkedTransientCleaned,
                    r15F2aCloseRacePreserved,
                    r15F2bRoRacePreserved,
                    phRemoveOnlyHits,
                    phRemoveOnlyAcquired: phRemoveOnlyRes?.acquired,
                    barrierDirRes,
                    barrierSelfRemoved,
                    idlessRes,
                    idlessCleanAfter,
                    stillDenyRes,
                    stillDenyNoLiveLeft,
                    relReadCleaned,
                    relUnlinkExpired,
                    phFstatHits,
                    phAcquired: phRes?.acquired,
                    phPartialHits,
                    phPartialAcquired: phPartialRes?.acquired,
                    phNoUnlinkHits,
                    phNoUnlinkAcquired: phNoUnlinkRes?.acquired,
                    postGlobEbusyHits,
                    postCrossAfterFirstRenameMs,
                    postCrossAcquired: postCrossRes?.acquired,
                    sibSharedRes,
                    sibVisitedCount: sibFirstSeen.size,
                    sibTailLiveRes,
                  })
                );
              } finally {
                fs.readFileSync = origReadFileSync;
                fs.readdirSync = origReaddirSync;
                fs.fstatSync = origFstatSync;
                fs.writeFileSync = origWriteFileSync;
                fs.lstatSync = origLstat;
                fs.renameSync = origRename;
                if (prevLockEnv13 === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
                else process.env.MRVC_LINK_LOCK_PATH = prevLockEnv13;
                try { liveChild13.kill(); } catch {}
                fs.rmSync(r13LockDir, { recursive: true, force: true });
              }
            }
          }
        }
      }
    } finally {
      cpMod.spawn = origSpawn;
      origDevicesExport.enumerateWchLinks = origEnumFn;
      origWlinkExport.runWlinkOp = origRunOpFn;
      origWlinkExport.runWlinkFlash = origRunFlashFn;
      origWlinkExport.runWlinkPower = origRunPowerFn;
      origWlinkExport.checkWCHLinkFirmware = origCheckFwFn;
      delete require.cache[mcpToolsPath];
    }
  }
}

main()
  .then(() => {
    if (savedLockEnv === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
    else process.env.MRVC_LINK_LOCK_PATH = savedLockEnv;
    fs.rmSync(SCRATCH, { recursive: true, force: true });
    console.log(`\nSummary: ${pass} PASS / ${fail} FAIL`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => {
    if (savedLockEnv === undefined) delete process.env.MRVC_LINK_LOCK_PATH;
    else process.env.MRVC_LINK_LOCK_PATH = savedLockEnv;
    console.error(e);
    process.exit(1);
  });
