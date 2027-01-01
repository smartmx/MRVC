/**
 * V0.4.2 feature regression test suite (Stages A + B + C):
 *  1. scanChipDb in-memory caching & directory mtime invalidation
 *  2. Windows PowerShell C# assembly cache prelude & merged runWlinkPreflight (Windows script + POSIX koffi)
 *  3. Post-build FLASH/RAM memory usage parser, .ld MEMORY regions, and build-to-build delta formatting
 *  4. One-click debug configuration generator (cortex-debug + cppdbg, SVD lookup, POSIX adapter serial, JSONC merge, symlink refusal)
 *  5. SDI PRINT Monitor multi-probe concurrent sessions, auto-reconnect, timestamps, and Stop All
 *  6. Status bar visibility toggle, active project/config/WCH-Link/memory display
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');

const chipdb = require('../out/core/chipdb.js');
const wlink = require('../out/core/wlink.js');
const memoryUsage = require('../out/core/memoryUsage.js');
const debugConfig = require('../out/core/debugConfig.js');
const wlinkDevices = require('../out/core/wlinkDevices.js');
const { stripJsonc } = require('../out/core/jsonc.js');
const { Cproject } = require('../out/core/cproject.js');

const SCRATCH = path.join(os.tmpdir(), `mrvc-v042-features-test-${process.pid}`);
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });
process.env.MRVC_MEMORY_SNAPSHOT_PATH = path.join(SCRATCH, 'memory-snapshots.json');

let pass = 0;
let fail = 0;
let skip = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.error(`FAIL  ${name}${detail ? '  ' + detail : ''}`);
  }
}

async function main() {
  // 1. scanChipDb caching & invalidation
  {
    chipdb.clearChipDbCache();
    const sdk = path.join(SCRATCH, 'sdk');
    const noneOs = path.join(sdk, 'RISC-V', 'CH32V307', 'NoneOS');
    fs.mkdirSync(noneOs, { recursive: true });
    fs.writeFileSync(path.join(noneOs, 'CH32V307VCT6.zip'), '', 'utf-8');
    fs.writeFileSync(path.join(noneOs, 'CH32V307-flash.json'), JSON.stringify({ type: 'CH32V30x', id: 6, flash_address: '0x08000000' }), 'utf-8');

    const db1 = chipdb.scanChipDb(sdk);
    const db2 = chipdb.scanChipDb(sdk);
    check('chipdb cache: repeated scanChipDb returns same cached instance', db1.available === true && db1 === db2, String(db1 === db2));

    // Mutate arch dir (add a second series) -> mtime changes -> cache invalidates automatically
    const noneOs2 = path.join(sdk, 'RISC-V', 'CH32V203', 'NoneOS');
    fs.mkdirSync(noneOs2, { recursive: true });
    fs.writeFileSync(path.join(noneOs2, 'CH32V203C8T6.zip'), '', 'utf-8');
    fs.writeFileSync(path.join(noneOs2, 'CH32V203-flash.json'), JSON.stringify({ type: 'CH32V20x', id: 10 }), 'utf-8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(sdk, 'RISC-V'), future, future);
    const db3 = chipdb.scanChipDb(sdk);
    check(
      'chipdb cache: adding a series invalidates cached ChipDb on directory mtime change',
      db3 !== db1 && db3.series.length === 2,
      JSON.stringify({ same: db3 === db1, count: db3.series.length })
    );
  }

  // 2. PowerShell C# assembly cache prelude & merged preflight (Windows script + POSIX koffi)
  {
    const comm = { dir: 'C:\\MRS\\lib', mcuDll: 'C:\\MRS\\lib\\McuCompilerDll.dll', usbDll: '' };
    const p86 = wlink.buildPsCachedTypePrelude(comm.dir, 'public static class X { }', 'test', 'x86');
    const p64 = wlink.buildPsCachedTypePrelude(comm.dir, 'public static class X { }', 'test', 'x64');
    check(
      'ps-cache: emits Assembly::LoadFrom + atomic -OutputAssembly + fallback Add-Type and isolates x86 vs x64 hashes',
      p86.includes('Assembly]::LoadFrom') &&
        p86.includes('-OutputAssembly') &&
        p86.includes('[void][Win32.Native]::SetDllDirectory(') &&
        p86 !== p64,
      JSON.stringify({ diff: p86 !== p64 })
    );

    const preScript = wlink.buildPsPreflightScript(comm, 'C:\\MRS\\wchlink.wcfg', {
      linkIndex: 2,
      queryChipId: true,
      expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&1234&0&0000#{guid}',
    });
    const preBodyIdx = preScript.indexOf("$r = @{op='preflight'");
    const preInitVarsIdx = preScript.indexOf('$a = 0; $b = 0;', preBodyIdx);
    const preCompareCallIdx = preScript.indexOf('[McuLink]::CompareVersion(', preBodyIdx);
    check(
      'preflight (win script, R16-P2-1 / R16-P3-3 / R16-P3-23): no NaN, initializes $a/$b before CompareVersion, emits slotStatus/touchedBus, and merges slot verify + GetLinkedMCUID',
      !/\bNaN\b/.test(preScript) &&
        preBodyIdx > 0 &&
        preInitVarsIdx > preBodyIdx &&
        preCompareCallIdx > preInitVarsIdx &&
        preScript.includes('$r.touchedBus = $true;') &&
        preScript.includes("$r.slotStatus = 'missing';") &&
        preScript.includes("$r.slotStatus = 'matched';") &&
        preScript.includes('[McuLink]::GetLinkedMCUID()'),
      JSON.stringify({ hasNaN: /\bNaN\b/.test(preScript), preBodyIdx, preInitVarsIdx, preCompareCallIdx })
    );

    // POSIX single-session preflight via fake koffi
    const posixRes = path.join(SCRATCH, 'posix-mrs');
    const commDir = path.join(posixRes, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
    const fwDir = path.join(posixRes, 'components', 'WCH', 'Others', 'Firmware_Link', 'default');
    fs.mkdirSync(commDir, { recursive: true });
    fs.mkdirSync(fwDir, { recursive: true });
    fs.writeFileSync(path.join(commDir, 'libmcuupdate.so'), '', 'utf-8');
    fs.writeFileSync(path.join(fwDir, 'wchlink.wcfg'), 'CH32V307Ver=28\n', 'utf-8');
    const fakeInstall = { resourcesDir: posixRes };
    const calls = [];
    const makeFakeKoffi = (cmpRet, devVer, mcuId) => ({
      load: () => ({
        func: (name) => (...args) => {
          calls.push(name);
          if (name === 'McuCompiler_OpenDevice') return 0;
          if (name === 'McuCompiler_CompareVersion') {
            args[1].writeInt32LE(18, 0); // WCH-LinkE
            return cmpRet;
          }
          if (name === 'McuCompiler_GetDeviceVersion') return devVer;
          if (name === 'McuCompiler_CloseDevice') return 0;
          if (name === 'MRSFunc_GetLinkedMCUID') return mcuId;
          return 0;
        },
      }),
    });

    calls.length = 0;
    const okPre = await wlink.runWlinkPreflight(fakeInstall, {
      platform: 'linux',
      queryChipId: true,
      koffiModule: makeFakeKoffi(0, 28, 6),
    });
    const okCalls = [...calls];
    calls.length = 0;
    const upgPre = await wlink.runWlinkPreflight(fakeInstall, {
      platform: 'linux',
      queryChipId: true,
      koffiModule: makeFakeKoffi(1, 21, 6),
    });
    const upgCalls = [...calls];
    calls.length = 0;
    const idxFail = await wlink.runWlinkPreflight(fakeInstall, {
      platform: 'linux',
      linkIndex: 1,
      queryChipId: true,
      koffiModule: makeFakeKoffi(0, 28, 6),
    });
    const idxCalls = [...calls];
    const fwAllowedKeys = new Set(['state', 'linkId', 'linkName', 'currentVersion', 'expectedVersion', 'error']);
    const fwShapeClean =
      Object.keys(okPre.firmware).every((k) => fwAllowedKeys.has(k)) &&
      Object.keys(upgPre.firmware).every((k) => fwAllowedKeys.has(k));
    check(
      'preflight (posix koffi, R16-P3-23 / R16-nit-5): exact single-session call sequence, clean WlinkFirmwareCheck shape, upgrade-needed skips mcuId, index>0 fails closed with zero calls',
      okPre.firmware.state === 'up-to-date' &&
        okPre.firmware.linkId === 18 &&
        okPre.initState === 'ok' &&
        okPre.mcuId === 6 &&
        okPre.touchedBus === true &&
        JSON.stringify(okCalls) === JSON.stringify(['McuCompiler_OpenDevice', 'McuCompiler_CompareVersion', 'McuCompiler_CloseDevice', 'MRSFunc_GetLinkedMCUID']) &&
        upgPre.firmware.state === 'upgrade-needed' &&
        upgPre.firmware.currentVersion === 21 &&
        upgPre.firmware.expectedVersion === 28 &&
        upgPre.mcuId === undefined &&
        JSON.stringify(upgCalls) === JSON.stringify(['McuCompiler_OpenDevice', 'McuCompiler_CompareVersion', 'McuCompiler_GetDeviceVersion', 'McuCompiler_CloseDevice']) &&
        idxFail.firmware.state === 'error' &&
        /index > 0/.test(idxFail.firmware.error ?? '') &&
        idxCalls.length === 0 &&
        fwShapeClean,
      JSON.stringify({ okPre, upgPre, idxFail, okCalls, upgCalls, idxCalls, fwShapeClean })
    );
  }

  // 3. Post-build FLASH/RAM usage & delta comparison
  {
    check(
      'memoryUsage: parseLinkerNumber evaluates K/M/hex/arithmetic expressions',
      memoryUsage.parseLinkerNumber('256K') === 262144 &&
        memoryUsage.parseLinkerNumber('0x10000') === 65536 &&
        memoryUsage.parseLinkerNumber('64 * 1024') === 65536 &&
        memoryUsage.parseLinkerNumber('256K - 4K') === 258048
    );

    const ldSample = `
      /* comment MEMORY { FAKE : ORIGIN = 0, LENGTH = 1M } */
      MEMORY
      {
        FLASH (rx) : ORIGIN = 0x00000000, LENGTH = 256K
        RAM (xrw)  : ORIGIN = 0x20000000, LENGTH = 64K // main SRAM
      }
    `;
    const totals = memoryUsage.parseLinkerMemoryRegions(ldSample);
    check(
      'memoryUsage: parseLinkerMemoryRegions extracts FLASH/RAM totals while ignoring comments',
      totals.flashTotal === 262144 && totals.ramTotal === 65536 && totals.regions.length === 2,
      JSON.stringify(totals)
    );

    const sizeOut1 = `
   text    data     bss     dec     hex filename
  18432     128    1920   20480    5000 DemoApp.elf
`;
    const sizeOut2 = `
   text    data     bss     dec     hex filename
  18560     128    1904   20592    5070 DemoApp.elf
`;
    const parsed1 = memoryUsage.parseSizeOutput(sizeOut1);
    check(
      'memoryUsage: parseSizeOutput computes flashUsed=text+data and ramUsed=data+bss',
      parsed1?.text === 18432 && parsed1?.data === 128 && parsed1?.bss === 1920 && parsed1?.flashUsed === 18560 && parsed1?.ramUsed === 2048,
      JSON.stringify(parsed1)
    );

    // End-to-end measureBuildMemoryUsage with fake Cproject & .ld
    memoryUsage.clearMemorySnapshots();
    const memProj = path.join(SCRATCH, 'mem-proj');
    fs.mkdirSync(path.join(memProj, 'Ld'), { recursive: true });
    fs.mkdirSync(path.join(memProj, 'obj'), { recursive: true });
    fs.writeFileSync(path.join(memProj, 'Ld', 'Link.ld'), ldSample, 'utf-8');
    const fakeCp = {
      projectRoot: memProj,
      projectName: 'DemoApp',
      configName: 'obj',
      buildDir: path.join(memProj, 'obj'),
      artifactType: 'exe',
      outputPrefix: '',
      targetName: 'DemoApp',
      linkedFolders: new Map(),
      listOption: (k) => ({ values: k === 'c.linker.scriptfile' ? ['"${workspace_loc:/${ProjName}/Ld/Link.ld}"'] : [] }),
    };
    const r1 = memoryUsage.measureBuildMemoryUsage({ cp: fakeCp, buildOutputText: sizeOut1 });
    const r2 = memoryUsage.measureBuildMemoryUsage({ cp: fakeCp, buildOutputText: sizeOut2 });
    const bar2 = memoryUsage.formatMemoryStatusBar(r2);
    const sum2 = memoryUsage.formatMemorySummary(r2);
    check(
      'memoryUsage: consecutive builds compute exact FLASH/RAM percentage and byte deltas',
      r1 &&
        r1.flashTotal === 262144 &&
        r1.ramTotal === 65536 &&
        r1.flashDelta === undefined &&
        r2 &&
        r2.flashDelta === 128 &&
        r2.ramDelta === -16 &&
        bar2.includes('+128B') &&
        bar2.includes('-16B') &&
        sum2.includes('+128 B') &&
        sum2.includes('-16 B'),
      JSON.stringify({ r1, r2, bar2, sum2 })
    );
  }

  // 4. One-click debug configuration generator (cortex-debug + cppdbg + SVD + POSIX serial + JSONC merge)
  {
    const dbgWs = path.join(SCRATCH, 'dbg-ws');
    const dbgProj = path.join(dbgWs, 'Blink');
    const fakeMrs = path.join(SCRATCH, 'dbg-mrs');
    const svdDir = path.join(fakeMrs, 'components', 'WCH', 'Others', 'SVD');
    fs.mkdirSync(path.join(dbgProj, 'obj'), { recursive: true });
    fs.mkdirSync(svdDir, { recursive: true });
    const svdFile = path.join(svdDir, 'CH32V307.svd');
    fs.writeFileSync(svdFile, '<device/>', 'utf-8');

    // Bind a unique serial probe for POSIX adapter serial injection test
    wlinkDevices.writeWchLinkBinding(dbgProj, {
      deviceId: 'sn:DBG123456',
      serial: 'DBG123456',
      label: 'WCH-Link [SN:DBG123456]',
    });
    const fakeCp = {
      projectRoot: dbgProj,
      projectName: 'Blink',
      configName: 'obj',
      buildDir: path.join(dbgProj, 'obj'),
      outputPrefix: '',
      targetName: 'Blink',
    };
    const fakeInstall = { resourcesDir: fakeMrs };
    const fakeTc = { debugger: '/opt/mrs/gcc/bin/riscv-wch-elf-gdb' };

    const cortexPosix = debugConfig.buildDebugLaunchEntry({
      projectRoot: dbgProj,
      workspaceRoot: dbgWs,
      projectName: 'Blink',
      cp: fakeCp,
      install: fakeInstall,
      toolchain: fakeTc,
      openocdExe: '/opt/mrs/openocd/bin/openocd',
      boardCfg: '/opt/mrs/openocd/bin/wch-riscv.cfg',
      kind: 'cortex-debug',
      series: 'CH32V307',
      mcu: 'CH32V307VCT6',
      platform: 'linux',
    });
    const cppdbgWin = debugConfig.buildDebugLaunchEntry({
      projectRoot: dbgProj,
      workspaceRoot: dbgWs,
      projectName: 'Blink',
      cp: fakeCp,
      install: fakeInstall,
      toolchain: { debugger: 'C:\\MRS\\gcc\\bin\\riscv-wch-elf-gdb' },
      openocdExe: 'C:\\MRS\\openocd\\bin\\openocd',
      boardCfg: 'C:\\MRS\\openocd\\bin\\wch-riscv.cfg',
      kind: 'cppdbg',
      series: 'CH32V307',
      mcu: 'CH32V307VCT6',
      platform: 'win32',
    });

    // Existing JSONC launch.json with comments and another user config
    fs.mkdirSync(path.join(dbgWs, '.vscode'), { recursive: true });
    fs.writeFileSync(
      path.join(dbgWs, '.vscode', 'launch.json'),
      `{\n  // user comment\n  "version": "0.2.0",\n  "configurations": [\n    { "name": "Existing User Debug", "type": "node", "request": "launch" },\n  ]\n}\n`,
      'utf-8'
    );
    const w1 = debugConfig.writeLaunchJsonEntry(dbgWs, cortexPosix);
    const w2 = debugConfig.writeLaunchJsonEntry(dbgWs, cortexPosix); // idempotent replace
    const w3 = debugConfig.writeLaunchJsonEntry(dbgWs, cppdbgWin);
    const finalRaw = fs.readFileSync(w3.launchPath, 'utf-8');
    const finalJson = JSON.parse(stripJsonc(finalRaw));

    check(
      'debugConfig: builds cortex-debug (with SVD + POSIX adapter serial) and cppdbg (Windows omits adapter serial), merges JSONC idempotently preserving user configs',
      cortexPosix.config.type === 'cortex-debug' &&
        cortexPosix.config.executable === '${workspaceFolder}/Blink/obj/Blink.elf' &&
        cortexPosix.config.svdFile === svdFile &&
        Array.isArray(cortexPosix.config.openOCDLaunchCommands) &&
        cortexPosix.config.openOCDLaunchCommands[0] === 'adapter serial DBG123456' &&
        cppdbgWin.config.type === 'cppdbg' &&
        cppdbgWin.config.miDebuggerPath === 'C:\\MRS\\gcc\\bin\\riscv-wch-elf-gdb.exe' &&
        !String(cppdbgWin.config.debugServerArgs).includes('adapter serial') &&
        w1.replaced === false &&
        w2.replaced === true &&
        finalJson.configurations.length === 3 &&
        finalJson.configurations[0].name === 'Existing User Debug',
      JSON.stringify({ cortexPosix, cppdbgWin, w1, w2, count: finalJson.configurations.length })
    );
  }

  // 5. SDI PRINT Monitor: multi-probe concurrent sessions, auto-reconnect, timestamps, Stop All
  {
    const createdTerminals = [];
    const closeHandlers = [];
    const infos = [];
    let quickPickChoice = null;
    let fakePortsList = [
      { path: 'COM3', vendorId: '1A86', productId: '8010', friendlyName: 'WCH-Link SERIAL (COM3)' },
      { path: 'COM4', vendorId: '1A86', productId: '8010', friendlyName: 'WCH-Link SERIAL (COM4)' },
    ];
    const openedPorts = [];
    class FakeSerialPort extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.isOpen = true;
        openedPorts.push(this);
        queueMicrotask(() => this.emit('open'));
      }
      close() {
        this.isOpen = false;
      }
      static async list() {
        return fakePortsList;
      }
    }
    class MockEmitter {
      constructor() {
        this._ls = [];
        this.event = (fn) => {
          this._ls.push(fn);
          return { dispose: () => {} };
        };
      }
      fire(v) {
        for (const fn of [...this._ls]) fn(v);
      }
      dispose() {
        this._ls = [];
      }
    }
    const mockVscode = {
      EventEmitter: MockEmitter,
      workspace: {
        getConfiguration: () => ({
          get: (k, d) => {
            if (k === 'sdiPrint.autoReconnect') return true;
            if (k === 'sdiPrint.timestamps') return true;
            if (k === 'sdiPrint.baud') return 115200;
            if (k === 'sdiPrint.port') return '';
            if (k === 'wchlink.multiDevice') return false;
            return d;
          },
        }),
      },
      window: {
        showInformationMessage: (m) => infos.push(m),
        showWarningMessage: () => {},
        showErrorMessage: () => {},
        showQuickPick: async (items) => {
          if (typeof quickPickChoice === 'function') return quickPickChoice(items);
          return items[quickPickChoice ?? 0];
        },
        onDidCloseTerminal: (cb) => {
          closeHandlers.push(cb);
          return { dispose: () => {} };
        },
        createTerminal: (opts) => {
          const chunks = [];
          opts.pty.onDidWrite((c) => chunks.push(c));
          opts.pty.open();
          const term = {
            name: opts.name,
            pty: opts.pty,
            chunks,
            disposed: false,
            shown: 0,
            show() {
              this.shown++;
            },
            dispose() {
              this.disposed = true;
              for (const cb of closeHandlers) cb(this);
            },
          };
          createdTerminals.push(term);
          return term;
        },
      },
    };
    const origLoad = Module._load;
    const sdiModPath = require.resolve('../out/vscode/sdiMonitor.js');
    delete require.cache[sdiModPath];
    Module._load = function (req, parent, isMain) {
      if (req === 'vscode') return mockVscode;
      if (req === '../core/serial') {
        const real = origLoad.call(this, req, parent, isMain);
        return { ...real, resolveSerialPortModule: () => ({ SerialPort: FakeSerialPort }) };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    try {
      const sdiMod = require(sdiModPath);
      const subs = [];
      sdiMod.initSdiMonitor({ subscriptions: subs });

      // Open COM3 and COM4 concurrently
      quickPickChoice = 0;
      await sdiMod.sdiPrintMonitorCmd();
      quickPickChoice = 1;
      await sdiMod.sdiPrintMonitorCmd();
      // Focusing COM3 again reuses existing terminal (still 2 terminals total)
      quickPickChoice = 0;
      await sdiMod.sdiPrintMonitorCmd();

      // Emit chunked data -> timestamps applied cleanly per line
      await new Promise((r) => setTimeout(r, 20));
      openedPorts[0].emit('data', Buffer.from('hello '));
      openedPorts[0].emit('data', Buffer.from('world\nline2\n'));

      // Simulate COM3 unexpected disconnect & auto-reconnect
      const pty3 = new sdiMod.SdiPrintPty({ SerialPort: FakeSerialPort }, 'COM3', 115200, {
        autoReconnect: true,
        timestamps: false,
        reconnectIntervalMs: 300,
      });
      const recChunks = [];
      pty3.onDidWrite((c) => recChunks.push(c));
      pty3.open();
      await new Promise((r) => setTimeout(r, 20));
      const initialPort = openedPorts[openedPorts.length - 1];
      initialPort.isOpen = false;
      initialPort.emit('close');
      await new Promise((r) => setTimeout(r, 450));
      pty3.close();

      // Stop All via QuickPick when >= 2 active
      quickPickChoice = (items) => items.find((x) => x.key === '__ALL__');
      await sdiMod.sdiPrintStopCmd();

      const com3Text = createdTerminals[0].chunks.join('');
      const recText = recChunks.join('');
      check(
        'sdiMonitor: supports concurrent multi-probe terminals, line timestamps across chunks, auto-reconnect, and Stop All',
        createdTerminals.length === 2 &&
          createdTerminals[0].shown === 2 &&
          /\[\d{2}:\d{2}:\d{2}\.\d{3}\] hello world\r\n\[\d{2}:\d{2}:\d{2}\.\d{3}\] line2\r\n/.test(com3Text) &&
          /auto-reconnect/i.test(recText) &&
          /reconnected/i.test(recText) &&
          createdTerminals[0].disposed === true &&
          createdTerminals[1].disposed === true,
        JSON.stringify({ termCount: createdTerminals.length, shown0: createdTerminals[0]?.shown, com3Text, recText, disposed: createdTerminals.map((t) => t.disposed) })
      );
      for (const s of subs) s.dispose?.();
    } finally {
      Module._load = origLoad;
      delete require.cache[sdiModPath];
    }
  }

  // 6. Status bar shortcuts & visibility toggle
  {
    let sbEnabled = true;
    const items = [];
    const mockVscode = {
      StatusBarAlignment: { Left: 1, Right: 2 },
      workspace: {
        getConfiguration: () => ({
          get: (k, d) => {
            if (k === 'statusBar.enabled') return sbEnabled;
            if (k === 'wchlink.multiDevice') return false;
            return d;
          },
        }),
      },
      window: {
        createStatusBarItem: (_align, prio) => {
          const item = { prio, text: '', tooltip: '', command: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
          items.push(item);
          return item;
        },
      },
    };
    const origLoad = Module._load;
    const sbPath = require.resolve('../out/vscode/statusBar.js');
    delete require.cache[sbPath];
    Module._load = function (req, parent, isMain) {
      if (req === 'vscode') return mockVscode;
      if (req === './projects') return { getInstall: () => null, ProjectStore: { key: (r) => path.resolve(r).toLowerCase() } };
      if (req === './tasks') return { anyBuildActive: () => false };
      if (req === './powerCycle') return { linkOpActiveForProject: () => false };
      return origLoad.call(this, req, parent, isMain);
    };
    try {
      const { MrvcStatusBar } = require(sbPath);
      const fakeProj = { projectName: 'MyMcu', root: path.join(SCRATCH, 'sb-proj'), cproject: { configName: 'Release' } };
      const sb = new MrvcStatusBar({ active: fakeProj, all: [fakeProj] });
      const shownInitially = items[0].visible && items[0].text.includes('MyMcu [Release]') && items[1].visible && items[2].visible && !items[4].visible;
      sb.recordMemoryReport(
        { text: 1000, data: 24, bss: 100, flashUsed: 1024, ramUsed: 124, flashTotal: 10240, ramTotal: 2048, flashPct: 10.0, ramPct: 6.1, flashDelta: 32, projectName: 'MyMcu', configName: 'Release', elfPath: 'a.elf' },
        fakeProj.root
      );
      const shownWithMem = items[4].visible && items[4].text.includes('Flash 10.0% (+32B)');
      sbEnabled = false;
      sb.refresh();
      const hiddenWhenDisabled = items.every((i) => !i.visible);
      sb.dispose();
      check(
        'statusBar: shows project/config/build/flash, updates FLASH/RAM memory delta, and hides cleanly when disabled',
        shownInitially && shownWithMem && hiddenWhenDisabled,
        JSON.stringify({ shownInitially, shownWithMem, hiddenWhenDisabled, memText: items[4]?.text })
      );
    } finally {
      Module._load = origLoad;
      delete require.cache[sbPath];
    }
  }

  // 7. Review fixes regression checks (2026-12-26 P2-1..P2-4 & P3-1..P3-4)
  {
    // P3-1: in-place series NoneOS / flash.json update invalidates chipdb cache without touching arch dir mtime
    chipdb.clearChipDbCache();
    const sdk2 = path.join(SCRATCH, 'sdk-p31');
    const noneOs = path.join(sdk2, 'RISC-V', 'CH32V307', 'NoneOS');
    fs.mkdirSync(noneOs, { recursive: true });
    fs.writeFileSync(path.join(noneOs, 'CH32V307VCT6.zip'), '', 'utf-8');
    const flashJson = path.join(noneOs, 'CH32V307-flash.json');
    fs.writeFileSync(flashJson, JSON.stringify({ type: 'CH32V30x', id: 6, flash_address: '0x08000000' }), 'utf-8');
    const a1 = chipdb.scanChipDb(sdk2);
    fs.writeFileSync(flashJson, JSON.stringify({ type: 'CH32V30x', id: 99, flash_address: '0x08000000' }), 'utf-8');
    const bump = new Date(Date.now() + 8000);
    fs.utimesSync(flashJson, bump, bump);
    const a2 = chipdb.scanChipDb(sdk2);
    check(
      'review P3-1: updating existing series flash.json invalidates scanChipDb cache without arch dir mtime change',
      a1.series[0].id === 6 && a2 !== a1 && a2.series[0].id === 99,
      JSON.stringify({ id1: a1.series[0]?.id, id2: a2.series[0]?.id })
    );

    // P3-2: corrupt ps-cache DLL is deleted in LoadFrom catch block for single-hit self-healing
    const prelude = wlink.buildPsCachedTypePrelude('C:\\MRS\\lib', 'public static class P32 { }', 'p32', 'x86');
    check(
      'review P3-2: ps-cache LoadFrom catch deletes corrupt cached DLL so next move self-heals',
      /LoadFrom\(\$__mrvcDll\);\s*\$__mrvcLoaded\s*=\s*\$true;\s*\}\s*catch\s*\{[^}]*File\]::Delete\(\$__mrvcDll\)/.test(prelude)
    );

    // P2-3: CH32H417 RAM_CODE classified as RAM (not FLASH), C++ prioritizes cpp.linker.scriptfile, custom artifactExtension honored
    const h417Ld = `
      MEMORY {
        FLASH (rx)    : ORIGIN = 0x08000000, LENGTH = 480K
        RAM_CODE (xrw): ORIGIN = 0x20100000, LENGTH = 64K
        RAM_LOAD (xrw): ORIGIN = 0x20110000, LENGTH = 256
      }
    `;
    const h417Totals = memoryUsage.parseLinkerMemoryRegions(h417Ld);
    const cppDir = path.join(SCRATCH, 'cpp-mem');
    fs.mkdirSync(path.join(cppDir, 'Ld'), { recursive: true });
    fs.writeFileSync(path.join(cppDir, 'Ld', 'C_Old.ld'), 'MEMORY { FLASH (rx) : ORIGIN = 0, LENGTH = 64K }', 'utf-8');
    fs.writeFileSync(path.join(cppDir, 'Ld', 'Cpp_New.ld'), 'MEMORY { FLASH (rx) : ORIGIN = 0, LENGTH = 512K }', 'utf-8');
    const cppCp = {
      projectRoot: cppDir,
      projectName: 'CppApp',
      configName: 'obj',
      isCpp: true,
      artifactType: 'exe',
      artifactExtension: 'axf',
      outputPrefix: 'fw_',
      targetName: 'CppApp',
      linkedFolders: new Map(),
      listOption: (k) =>
        k === 'c.linker.scriptfile'
          ? { values: ['"${workspace_loc:/${ProjName}/Ld/C_Old.ld}"'] }
          : k === 'cpp.linker.scriptfile'
            ? { values: ['"${workspace_loc:/${ProjName}/Ld/Cpp_New.ld}"'] }
            : { values: [] },
    };
    const resolvedLd = memoryUsage.resolveLinkerScriptPath(cppCp);
    const artPath = memoryUsage.primaryArtifactPath(cppCp);
    check(
      'review P2-3: RAM_CODE is RAM (not FLASH), C++ prefers cpp.linker.scriptfile, and primaryArtifactPath honors custom artifactExtension',
      h417Totals.flashTotal === 480 * 1024 &&
        h417Totals.ramTotal === 64 * 1024 + 256 &&
        path.basename(resolvedLd || '') === 'Cpp_New.ld' &&
        artPath.endsWith(path.join('obj', 'fw_CppApp.axf')),
      JSON.stringify({ h417Totals, resolvedLd, artPath })
    );

    // P2-3 + P2-4: staticLib refusal, single-project workspace cwd="${workspaceFolder}", chipdb SVD lookup (CH32V006 -> CH32V00Xxx.svd & blank Series -> CH32V307xx.svd), lossless JSONC comments
    const svdMrs = path.join(SCRATCH, 'svd-mrs');
    const v006Dir = path.join(svdMrs, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH32V006', 'NoneOS');
    const v307Dir = path.join(svdMrs, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH32V307', 'NoneOS');
    fs.mkdirSync(v006Dir, { recursive: true });
    fs.mkdirSync(v307Dir, { recursive: true });
    fs.writeFileSync(path.join(v006Dir, 'CH32V006D8U6.zip'), '', 'utf-8');
    fs.writeFileSync(path.join(v006Dir, 'CH32V00Xxx.svd'), '<device/>', 'utf-8');
    fs.writeFileSync(path.join(v006Dir, 'CH32V006-flash.json'), JSON.stringify({ type: 'CH32V00X', id: 78 }), 'utf-8');
    fs.writeFileSync(path.join(v307Dir, 'CH32V307RCT6.zip'), '', 'utf-8');
    fs.writeFileSync(path.join(v307Dir, 'CH32V307xx.svd'), '<device/>', 'utf-8');
    fs.writeFileSync(path.join(v307Dir, 'CH32V307-flash.json'), JSON.stringify({ type: 'CH32V30x', id: 6 }), 'utf-8');
    chipdb.clearChipDbCache();
    const svdV006 = debugConfig.findSvdFile({ resourcesDir: svdMrs }, 'CH32V006', 'CH32V006D8U6');
    const svdEvt = debugConfig.findSvdFile({ resourcesDir: svdMrs }, '', 'CH32V307RCT6', 'CH32V30x');

    const singleProj = path.join(SCRATCH, 'single-proj');
    fs.mkdirSync(path.join(singleProj, '.vscode'), { recursive: true });
    let staticThrew = false;
    try {
      debugConfig.buildDebugLaunchEntry({
        projectRoot: singleProj,
        workspaceRoot: singleProj,
        projectName: 'LibA',
        cp: { projectRoot: singleProj, configName: 'obj', artifactType: 'staticLib', outputPrefix: 'lib', targetName: 'LibA', artifactExtension: 'a' },
        install: { resourcesDir: svdMrs },
        toolchain: { debugger: 'gdb' },
        openocdExe: 'openocd',
        boardCfg: 'wch-riscv.cfg',
        kind: 'cppdbg',
      });
    } catch {
      staticThrew = true;
    }
    const singleCppdbg = debugConfig.buildDebugLaunchEntry({
      projectRoot: singleProj,
      workspaceRoot: singleProj,
      projectName: 'SingleApp',
      cp: { projectRoot: singleProj, configName: 'obj', artifactType: 'exe', outputPrefix: '', targetName: 'SingleApp', artifactExtension: 'axf' },
      install: { resourcesDir: svdMrs },
      toolchain: { debugger: '/bin/gdb' },
      openocdExe: '/bin/openocd',
      boardCfg: '/cfg/wch-riscv.cfg',
      kind: 'cppdbg',
      platform: 'linux',
    });
    const launchFile = path.join(singleProj, '.vscode', 'launch.json');
    fs.writeFileSync(
      launchFile,
      `{\n  // top header comment\n  "version": "0.2.0",\n  "configurations": [\n    /* keep user block comment */\n    { "name": "KeepMe", "type": "node", "request": "launch" }, // inline trailing comment\n  ]\n}\n`,
      'utf-8'
    );
    const lw1 = debugConfig.writeLaunchJsonEntry(singleProj, singleCppdbg);
    const afterAdd = fs.readFileSync(launchFile, 'utf-8');
    const lw2 = debugConfig.writeLaunchJsonEntry(singleProj, singleCppdbg);
    const afterReplace = fs.readFileSync(launchFile, 'utf-8');
    check(
      'review P2-4: staticLib refused, single-root cwd uses ${workspaceFolder}, custom ext honored, chipdb SVD hits CH32V00Xxx & blank-Series EVT, JSONC comments preserved across add & replace',
      staticThrew &&
        singleCppdbg.config.cwd === '${workspaceFolder}' &&
        singleCppdbg.config.program === '${workspaceFolder}/obj/SingleApp.axf' &&
        path.basename(svdV006 || '') === 'CH32V00Xxx.svd' &&
        path.basename(svdEvt || '') === 'CH32V307xx.svd' &&
        lw1.replaced === false &&
        lw2.replaced === true &&
        afterAdd.includes('// top header comment') &&
        afterAdd.includes('/* keep user block comment */') &&
        afterAdd.includes('// inline trailing comment') &&
        afterReplace.includes('// top header comment') &&
        afterReplace.includes('/* keep user block comment */') &&
        afterReplace.includes('// inline trailing comment'),
      JSON.stringify({ staticThrew, cwd: singleCppdbg.config.cwd, program: singleCppdbg.config.program, svdV006, svdEvt, lw1, lw2 })
    );

    // P2-2: SdiPrintPty async-open close race & reconnect non-reentrancy
    const sdiPorts = [];
    let closedCount = 0;
    class SlowSerialPort extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.isOpen = false;
        sdiPorts.push(this);
        this._openTimer = setTimeout(() => {
          this.isOpen = true;
          this.emit('open');
        }, opts.openDelayMs ?? 120);
      }
      close() {
        clearTimeout(this._openTimer);
        if (this.isOpen) closedCount++;
        this.isOpen = false;
      }
      static async list() {
        return [{ path: 'COM9', vendorId: '1A86', productId: '8010' }];
      }
    }
    class SimpleEmitter {
      constructor() { this._l = []; this.event = (fn) => { this._l.push(fn); return { dispose: () => {} }; }; }
      fire(v) { for (const f of [...this._l]) f(v); }
      dispose() { this._l = []; }
    }
    const origLoad2 = Module._load;
    const sdiModPath2 = require.resolve('../out/vscode/sdiMonitor.js');
    delete require.cache[sdiModPath2];
    Module._load = function (req, parent, isMain) {
      if (req === 'vscode') return { EventEmitter: SimpleEmitter };
      return origLoad2.call(this, req, parent, isMain);
    };
    try {
      const { SdiPrintPty } = require(sdiModPath2);
      // Case A: close() called while async open is in flight -> late 'open' closes handle immediately
      const ptyA = new SdiPrintPty({ SerialPort: SlowSerialPort }, 'COM9', 115200, { autoReconnect: false });
      ptyA.open();
      ptyA.close();
      await new Promise((r) => setTimeout(r, 180));
      const leakedAfterClose = sdiPorts[0].isOpen === false && closedCount === 1;

      // Case B: slow reconnect open (> poll interval 300ms) never spawns a duplicate overlapping SerialPort
      let slowMode = false;
      class SlowReconnectPort extends SlowSerialPort {
        constructor(opts) {
          super({ ...opts, openDelayMs: slowMode ? 450 : 10 });
        }
      }
      const beforeB = sdiPorts.length;
      const ptyB = new SdiPrintPty({ SerialPort: SlowReconnectPort }, 'COM9', 115200, {
        autoReconnect: true,
        reconnectIntervalMs: 300,
      });
      ptyB.open();
      await new Promise((r) => setTimeout(r, 40));
      slowMode = true;
      const firstB = sdiPorts[beforeB];
      firstB.isOpen = false;
      firstB.emit('close');
      // Wait 750ms (spans two 300ms poll intervals while the single reconnect open takes 450ms)
      await new Promise((r) => setTimeout(r, 750));
      const spawnedDuringReconnect = sdiPorts.length - beforeB - 1;
      ptyB.close();
      check(
        'review P2-2: SdiPrintPty closes handle opened after close() and never overlaps SerialPort opens during slow reconnect',
        leakedAfterClose && spawnedDuringReconnect === 1,
        JSON.stringify({ leakedAfterClose, closedCount, spawnedDuringReconnect })
      );
    } finally {
      Module._load = origLoad2;
      delete require.cache[sdiModPath2];
    }

    // P2-1 + P3-3 + P3-4 behavioral checks (R16-P3-22: real pure-function behavior, not fragile source substrings)
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    const cpMenus = pkg.contributes.menus.commandPalette || [];
    const gated = ['mrvc.quickSwitchConfig', 'mrvc.showMemoryUsage', 'mrvc.generateDebugConfig'].every((cmd) =>
      cpMenus.some((m) => m.command === cmd && m.when === 'mrvc.hasActiveProject')
    );
    const toolProc = require('../out/mcp/toolProcess.js');
    const memClassifyOk =
      memoryUsage.classifyBuildTaskForMemory({ type: 'mrvc-build', task: 'MRVC: clean', root: '/p' }) === 'clear' &&
      memoryUsage.classifyBuildTaskForMemory({ type: 'mrvc-clean', root: '/p' }) === 'clear' &&
      memoryUsage.classifyBuildTaskForMemory({ type: 'mrvc-clean-all', root: '/p' }) === 'clear' &&
      memoryUsage.classifyBuildTaskForMemory({ type: 'mrvc-build', task: 'MRVC: build', root: '/p' }) === 'measure' &&
      memoryUsage.classifyBuildTaskForMemory({ type: 'mrvc-build-all', root: '/p' }) === 'measure' &&
      memoryUsage.classifyBuildTaskForMemory({ type: 'mrvc-compile-file', root: '/p' }) === 'skip';
    const writeLockTools = [
      'mrvc_manage_configurations',
      'mrvc_repair_project',
      'mrvc_set_config_option',
      'mrvc_set_build_exclusion',
      'mrvc_add_linked_folder',
      'mrvc_change_linked_folder_target',
      'mrvc_remove_linked_folder',
    ];
    const allWriteToolsGuarded = writeLockTools.every(
      (n) => toolProc.SERIALIZED_TOOLS.has(n) && toolProc.LINK_LOCK_PROBE_TOOLS.has(n)
    );
    check(
      'review P2-1 / P3-3 / P3-4 / R16-P3-8 / R16-P3-22: behavioral task classifier, all project-write tools in lock probe set, and 3 commands gated in commandPalette',
      memClassifyOk && allWriteToolsGuarded && gated,
      JSON.stringify({ memClassifyOk, allWriteToolsGuarded, gated })
    );

    // Multi-WCH-Link reliability & config-scope regression checks
    const cfgProps = pkg.contributes.configuration.properties;
    check(
      'multilink scope: mrvc.wchlink.multiDevice and mrvc.wchlink.defaultDevice declare resource scope',
      cfgProps['mrvc.wchlink.multiDevice']?.scope === 'resource' &&
        cfgProps['mrvc.wchlink.defaultDevice']?.scope === 'resource',
      JSON.stringify({
        multiScope: cfgProps['mrvc.wchlink.multiDevice']?.scope,
        defaultScope: cfgProps['mrvc.wchlink.defaultDevice']?.scope,
      })
    );

    // Sub-project .vscode/settings.json JSONC override when workspace getConfiguration returns false
    {
      const subProj = path.join(SCRATCH, 'ws-parent', 'CH32V307VCT6');
      fs.mkdirSync(path.join(subProj, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(subProj, '.vscode', 'settings.json'),
        '{\n  // project-local multi-link override\n  "mrvc.wchlink.multiDevice": true,\n  "mrvc.wchlink.defaultDevice": "sn:LOCAL_DEF",\n}\n',
        'utf-8'
      );
      let passedScopeUri = null;
      const stubVs = {
        Uri: { file: (f) => ({ fsPath: f }) },
        workspace: {
          getConfiguration: (_sec, scope) => {
            passedScopeUri = scope;
            return { get: (_k, d) => d };
          },
        },
      };
      const origL = Module._load;
      const pickerPath = require.resolve('../out/vscode/wlinkPicker.js');
      delete require.cache[pickerPath];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') return stubVs;
        if (req === './projects') return { getInstall: () => null };
        return origL.call(this, req, parent, isMain);
      };
      try {
        const { resolveEffectiveWchLinkConfig } = require(pickerPath);
        const eff = resolveEffectiveWchLinkConfig(subProj);
        check(
          'multilink scope: resolveEffectiveWchLinkConfig passes project Uri and honors sub-project .vscode/settings.json JSONC',
          Boolean(passedScopeUri && passedScopeUri.fsPath === subProj) &&
            eff.multiEnabled === true &&
            eff.defaultDeviceId === 'sn:LOCAL_DEF',
          JSON.stringify({ passedScopeUri, eff })
        );
      } finally {
        Module._load = origL;
        delete require.cache[pickerPath];
      }
    }

    // Native DLL script ordering (R16-P3-24: inspect body AFTER `$r = @{`, never C# declarations)
    {
      const fakeComm = { dir: 'C:\\MRS\\Comm', mcuDll: 'C:\\MRS\\Comm\\McuCompilerDll.dll', usbDll: '' };
      const pwr3v3 = wlink.buildPsPowerScript(fakeComm, { voltage: '3v3', state: 'off', linkIndex: 1 });
      const pwr5v = wlink.buildPsPowerScript(fakeComm, { voltage: '5v', state: 'on', linkIndex: 1 });
      const pwr3Body = pwr3v3.indexOf('$r = @{');
      const pwr3GetVer = pwr3v3.indexOf('[McuLink]::GetDeviceVersion(', pwr3Body);
      const pwr3Opt = pwr3v3.indexOf('[McuLink]::Opt33VOut(0)', pwr3Body);
      const pwr5Body = pwr5v.indexOf('$r = @{');
      const pwr5GetVer = pwr5v.indexOf('[McuLink]::GetDeviceVersion(', pwr5Body);
      const pwr5Opt = pwr5v.indexOf('[McuLink]::Opt50VOut(1)', pwr5Body);
      const flashScript = wlink.buildPsFlashScript(fakeComm, {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        address: 0x08000000,
        firmwarePath: 'C:\\proj\\app.hex',
        erase: false,
        program: true,
        verify: true,
        reset: true,
        powerOn: '3v3',
        linkIndex: 1,
      });
      const flBody = flashScript.indexOf('$r = @{');
      const flGetVerIdx = flashScript.indexOf('[McuLink]::GetDeviceVersion(', flBody);
      const flOptIdx = flashScript.indexOf('[McuLink]::Opt33VOut(1)', flBody);
      const flCloseIdx = flashScript.indexOf('[McuLink]::CloseDevice()', flOptIdx);
      const flOpIdx = flashScript.indexOf('[McuLink]::FlashOperationExB(', flBody);
      const preVerified = wlink.buildPsPreflightScript(fakeComm, 'C:\\MRS\\wchlink.wcfg', {
        linkIndex: 0,
        queryChipId: true,
        expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010&mi_00#7&abcd&0&0000#{guid}',
      });
      check(
        'native DLL scripts (R16-P3-24): body GetDeviceVersion precedes Opt33VOut/Opt50VOut, outer CloseDevice precedes FlashOperationExB, CH375SetTimeoutEx and preflight matchedIndex emitted',
        pwr3Body > 0 &&
          pwr3GetVer > pwr3Body &&
          pwr3GetVer < pwr3Opt &&
          pwr5Body > 0 &&
          pwr5GetVer > pwr5Body &&
          pwr5GetVer < pwr5Opt &&
          pwr3v3.includes('CH375SetTimeoutEx') &&
          flBody > 0 &&
          flGetVerIdx > flBody &&
          flGetVerIdx < flOptIdx &&
          flOptIdx < flCloseIdx &&
          flCloseIdx < flOpIdx &&
          flashScript.includes('CH375SetTimeoutEx') &&
          !/\bNaN\b/.test(preVerified) &&
          preVerified.includes('$r.matchedIndex = [int]$idx;') &&
          /WCH-LinkE/.test(wlink.describeMrsFuncError(102)) &&
          /power/.test(wlink.describeMrsFuncError(116)),
        JSON.stringify({ pwr3GetVer, pwr3Opt, pwr5GetVer, pwr5Opt, flGetVerIdx, flOptIdx, flCloseIdx, flOpIdx })
      );
    }

    // chipdb ARM vs RISC-V duplicate Series (CH56X / CH57X) disambiguation & source-prefix chipId fallback
    {
      const chipdb = require('../out/core/chipdb.js');
      const dupDb = {
        available: true,
        series: [
          { name: 'CH56X', arch: 'ARM', mcuType: 'CH56X', flashAddress: '0x00000000', chips: ['CH563'], id: 0, support: {} },
          { name: 'CH57X', arch: 'ARM', mcuType: 'CH57X', flashAddress: '0x00000000', chips: ['CH579'], id: 0, support: {} },
          { name: 'CH32V307', arch: 'RISC-V', mcuType: 'CH32V30x', flashAddress: '0x08000000', chips: ['CH32V307VCT6'], id: 6, support: {} },
          { name: 'CH56X', arch: 'RISC-V', mcuType: 'CH565/9', flashAddress: '0x00000000', chips: ['CH569W'], id: 3, support: {} },
          { name: 'CH57X', arch: 'RISC-V', mcuType: 'CH57x', flashAddress: '0x00000000', chips: ['CH573F'], id: 2, support: {} },
          { name: 'CH58X', arch: 'RISC-V', mcuType: 'CH58x', flashAddress: '0x00000000', chips: ['CH582M'], id: 7, support: {} },
        ],
      };
      const ch573Ctrl = chipdb.chipForTemplate(dupDb, { Series: 'CH57X', MCU: 'CH573F' });
      const ch57xOnlyCtrl = chipdb.chipForTemplate(dupDb, { Series: 'CH57X' });
      const ch579ArmCtrl = chipdb.chipForTemplate(dupDb, { Series: 'CH57X', MCU: 'CH579' });
      const ch569Ctrl = chipdb.chipForTemplate(dupDb, { Series: 'CH56X', MCU: 'CH569W' });
      const inferredV30x = chipdb.inferChipIdFromSources(dupDb, ['F:/evt/SRC/Startup/startup_ch32v30x_D8C.S']);
      const inferred58x = chipdb.inferChipIdFromSources(dupDb, ['F:/evt/StdPeriphDriver/CH58x_sys.c']);
      check(
        'chipdb: disambiguates ARM vs RISC-V CH56X/CH57X (never returning id=0 for RISC-V CH573F/CH569W) and infers chipId from EVT source prefixes',
        ch573Ctrl?.id === 2 &&
          ch57xOnlyCtrl?.id === 2 &&
          ch579ArmCtrl?.id === 0 &&
          ch569Ctrl?.id === 3 &&
          inferredV30x === 6 &&
          inferred58x === 7,
        JSON.stringify({ ch573Ctrl, ch57xOnlyCtrl, ch579ArmCtrl, ch569Ctrl, inferredV30x, inferred58x })
      );
    }

    // 8. Round 16 regression suite (R16-P2-2, R16-P2-3, R16-P3-4, R16-P3-5, R16-P3-9..25, R16-nit-4/6/9)
    {
      // R16-P2-2: CH32H417 official parenthesized ORIGIN/LENGTH expressions
      const v3fLd = `
        MEMORY {
          FLASH (rx)     : ORIGIN = 0x08000000, LENGTH = 64K
          RAM_CODE (xrw) : ORIGIN = 0x20100000, LENGTH = 64K
          RAM_LOAD (xrw) : ORIGIN = 0x20110000, LENGTH = 256
          RAM (xrw)      : ORIGIN = (0x20110000+256), LENGTH = (448K-256)
        }
      `;
      const v5fLd = `
        MEMORY {
          FLASH (rx)     : ORIGIN = 0x08010000, LENGTH = 128K
          RAM_CODE (xrw) : ORIGIN = 0x200A0000, LENGTH = 128K
          RAM_LOAD (xrw) : ORIGIN = (0x200C0000+512), LENGTH = 256
          RAM (xrw)      : ORIGIN = (0x200C0000+512+256), LENGTH = (256K-512-256)
        }
      `;
      const v3f = memoryUsage.parseLinkerMemoryRegions(v3fLd);
      const v5f = memoryUsage.parseLinkerMemoryRegions(v5fLd);
      const v5fLoad = v5f.regions.find((r) => r.name === 'RAM_LOAD');
      check(
        'R16-P2-2: parseLinkerNumber & parseLinkerMemoryRegions handle CH32H417 parenthesized ORIGIN/LENGTH accurately',
        v3f.flashTotal === 65536 &&
          v3f.ramTotal === 524288 &&
          v5f.flashTotal === 131072 &&
          v5f.ramTotal === 392704 &&
          v5fLoad?.origin === 0x200c0000 + 512,
        JSON.stringify({ v3f, v5f, v5fLoad })
      );

      // R16-P3-13 / R17-nit-5: parseSizeOutput selects the LAST matching Berkeley table (never pre-build or trailing unrelated ELF)
      const multiTableLog = [
        'pre-build:',
        '   text    data     bss     dec     hex filename',
        '  10000     100     200   10300    283c DemoApp.elf',
        'main-build:',
        '   text    data     bss     dec     hex filename',
        '  20000     128     512   20640    50a0 DemoApp.elf',
        'post-build other:',
        '   text    data     bss     dec     hex filename',
        '  30000     256     100   30356    7694 Other.elf',
      ].join('\n');
      const parsedLast = memoryUsage.parseSizeOutput(multiTableLog, path.join('p', 'obj', 'DemoApp.elf'));
      check(
        'R16-P3-13 / R17-nit-5: parseSizeOutput ignores pre-build and trailing unrelated tables and matches DemoApp.elf',
        parsedLast?.text === 20000 && parsedLast?.data === 128 && parsedLast?.bss === 512,
        JSON.stringify(parsedLast)
      );

      // R16-P3-16: disk-persisted snapshots survive in-memory cache reset / cross-process boundary
      const snapProj = path.join(SCRATCH, 'snap-proj');
      fs.mkdirSync(path.join(snapProj, 'obj'), { recursive: true });
      const snapCp = {
        projectRoot: snapProj,
        projectName: 'SnapApp',
        configName: 'obj',
        artifactType: 'exe',
        artifactExtension: 'elf',
        outputPrefix: '',
        targetName: 'SnapApp',
        linkedFolders: new Map(),
        listOption: () => ({ values: [] }),
      };
      memoryUsage.measureBuildMemoryUsage({
        cp: snapCp,
        buildOutputText: '   text    data     bss     dec     hex filename\n  10000     100     200   10300    283c SnapApp.elf\n',
      });
      // Simulate process restart by clearing only in-memory cache via fresh require (disk file stays intact)
      const memModPath = require.resolve('../out/core/memoryUsage.js');
      delete require.cache[memModPath];
      const freshMem = require(memModPath);
      const afterRestart = freshMem.measureBuildMemoryUsage({
        cp: snapCp,
        buildOutputText: '   text    data     bss     dec     hex filename\n  10256     100     184   10540    292c SnapApp.elf\n',
      });
      check(
        'R16-P3-16: memoryUsage snapshots persist across restarts and compute exact delta',
        afterRestart?.flashDelta === 256 && afterRestart?.ramDelta === -16,
        JSON.stringify(afterRestart)
      );

      // R16-P2-3 / R17-P2-1 / R17-P3-24 / R18-P2-1 / R19-nit-9: dual-core CH32H417
      // (cortex-debug refused on dual-core; standalone Launch owns OpenOCD for both 3333 & 3334
      // on either core, while explicit dualCoreAttach attaches cleanly without a second OpenOCD).
      const dualProj = path.join(SCRATCH, 'dual-proj');
      fs.mkdirSync(path.join(dualProj, 'obj'), { recursive: true });
      const dualCp = {
        projectRoot: dualProj,
        projectName: 'DualV5F',
        configName: 'obj',
        artifactType: 'exe',
        artifactExtension: 'elf',
        outputPrefix: '',
        targetName: 'DualV5F',
      };
      const slaveCppdbg = debugConfig.buildDebugLaunchEntry({
        projectRoot: dualProj,
        workspaceRoot: dualProj,
        projectName: 'DualV5F',
        cp: dualCp,
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V5F', isMaster: false },
        platform: 'linux',
      });
      const slaveAttachCppdbg = debugConfig.buildDebugLaunchEntry({
        projectRoot: dualProj,
        workspaceRoot: dualProj,
        projectName: 'DualV5F',
        cp: dualCp,
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V5F', isMaster: false },
        dualCoreAttach: true,
        platform: 'linux',
      });
      let cortexDualThrew = false;
      try {
        debugConfig.buildDebugLaunchEntry({
          projectRoot: dualProj,
          workspaceRoot: dualProj,
          projectName: 'DualV5F',
          cp: dualCp,
          install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
          toolchain: { debugger: '/bin/gdb' },
          openocdExe: '/bin/openocd',
          boardCfg: '/cfg/wch-dual-core.cfg',
          kind: 'cortex-debug',
          kernel: { kernelName: 'V5F', isMaster: false },
          platform: 'linux',
        });
      } catch (e) {
        cortexDualThrew = /dual-core/i.test(String(e)) && /cppdbg/i.test(String(e));
      }
      let samePortThrew = false;
      try {
        debugConfig.buildDebugLaunchEntry({
          projectRoot: dualProj,
          workspaceRoot: dualProj,
          projectName: 'DualV3F',
          cp: dualCp,
          install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
          toolchain: { debugger: '/bin/gdb' },
          openocdExe: '/bin/openocd',
          boardCfg: '/cfg/wch-dual-core.cfg',
          kind: 'cppdbg',
          kernel: { kernelName: 'V3F', isMaster: true, masterGdbPort: 3340, slaveGdbPort: 3340 },
          platform: 'linux',
        });
      } catch (e) {
        samePortThrew = /distinct|identical/i.test(String(e));
      }
      // Mate-core POSIX binding fallback (only V5F has wchlink-target.json)
      const mateParent = path.join(SCRATCH, 'dual-mate-ws');
      const v3fDir = path.join(mateParent, 'V3F');
      const v5fDir = path.join(mateParent, 'V5F');
      fs.mkdirSync(path.join(v3fDir, 'obj'), { recursive: true });
      fs.mkdirSync(path.join(v5fDir, 'obj'), { recursive: true });
      wlinkDevices.writeWchLinkBinding(v5fDir, { deviceId: 'sn:MATE777', serial: 'MATE777', label: 'WCH-Link [SN:MATE777]' });
      const masterWithMateBinding = debugConfig.buildDebugLaunchEntry({
        projectRoot: v3fDir,
        workspaceRoot: mateParent,
        projectName: 'DualV3F',
        cp: { ...dualCp, projectRoot: v3fDir },
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V3F', isMaster: true, mate: 'V5F' },
        platform: 'linux',
      });
      const masterCppdbg = debugConfig.buildDebugLaunchEntry({
        projectRoot: dualProj,
        workspaceRoot: dualProj,
        projectName: 'DualV3F',
        cp: dualCp,
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V3F', isMaster: true },
        platform: 'linux',
      });
      const customDualMaster = debugConfig.buildDebugLaunchEntry({
        projectRoot: dualProj,
        workspaceRoot: dualProj,
        projectName: 'DualV3F',
        cp: dualCp,
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V3F', isMaster: true, masterGdbPort: 3340, slaveGdbPort: 3341 },
        platform: 'linux',
      });
      check(
        'R16-P2-3 / R17-P2-1 / R18-P2-1 / R18-nit-10: dual-core refuses cortex-debug & equal ports, slave standalone launches OpenOCD (3334), explicit dualCoreAttach omits server, and mate POSIX binding inherits adapter serial',
        cortexDualThrew &&
          samePortThrew &&
          slaveCppdbg.config.miDebuggerServerAddress === 'localhost:3334' &&
          slaveCppdbg.config.debugServerPath === '/bin/openocd' &&
          slaveCppdbg.config.serverStarted === 'Listening on port 3334 for gdb connections' &&
          Array.isArray(slaveCppdbg.config.setupCommands) &&
          slaveCppdbg.config.setupCommands.some((c) => c.text === 'set breakpoint always-inserted on') &&
          slaveAttachCppdbg.name.startsWith('MRVC Attach:') &&
          slaveAttachCppdbg.config.miDebuggerServerAddress === 'localhost:3334' &&
          slaveAttachCppdbg.config.debugServerPath === undefined &&
          slaveAttachCppdbg.config.debugServerArgs === undefined &&
          slaveAttachCppdbg.config.serverStarted === undefined &&
          masterCppdbg.config.miDebuggerServerAddress === 'localhost:3333' &&
          masterCppdbg.config.debugServerPath === '/bin/openocd' &&
          masterCppdbg.config.serverStarted === 'Listening on port 3333 for gdb connections' &&
          String(customDualMaster.config.debugServerArgs || '').includes('$_TARGETNAME.0 configure -gdb-port 3340') &&
          String(customDualMaster.config.debugServerArgs || '').includes('$_TARGETNAME.1 configure -gdb-port 3341') &&
          String(masterWithMateBinding.config.debugServerArgs || '').includes('adapter serial MATE777'),
        JSON.stringify({
          cortexDualThrew,
          samePortThrew,
          slaveCppdbg: slaveCppdbg.config,
          slaveAttach: slaveAttachCppdbg.config,
          mateArgs: masterWithMateBinding.config.debugServerArgs,
        })
      );

      // R16-P3-11: ARM CH563/CH579 never cross-match RISC-V SVDs
      const armSvdMrs = path.join(SCRATCH, 'arm-svd-mrs');
      const arm56 = path.join(armSvdMrs, 'components', 'WCH', 'SDK', 'default', 'ARM', 'CH56X', 'NoneOS');
      const rv56 = path.join(armSvdMrs, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH56X', 'NoneOS');
      const arm57 = path.join(armSvdMrs, 'components', 'WCH', 'SDK', 'default', 'ARM', 'CH57X', 'NoneOS');
      const rv57 = path.join(armSvdMrs, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH57X', 'NoneOS');
      for (const d of [arm56, rv56, arm57, rv57]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(arm56, 'CH563.zip'), '');
      fs.writeFileSync(path.join(arm57, 'CH579.zip'), '');
      fs.writeFileSync(path.join(rv56, 'CH569W.zip'), '');
      fs.writeFileSync(path.join(rv56, 'CH56Xxx.svd'), '<device/>');
      fs.writeFileSync(path.join(rv56, 'CH56X-flash.json'), JSON.stringify({ type: 'CH565/9', id: 3 }));
      fs.writeFileSync(path.join(rv57, 'CH573F.zip'), '');
      fs.writeFileSync(path.join(rv57, 'CH57Xxx.svd'), '<device/>');
      fs.writeFileSync(path.join(rv57, 'CH57X-flash.json'), JSON.stringify({ type: 'CH57x', id: 2 }));
      chipdb.clearChipDbCache();
      const arm56Svd = debugConfig.findSvdFile({ resourcesDir: armSvdMrs }, 'CH56X', 'CH563', 'CH56x');
      const arm57McuOnly = debugConfig.findSvdFile({ resourcesDir: armSvdMrs }, '', 'CH579', '');
      const rv57Svd = debugConfig.findSvdFile({ resourcesDir: armSvdMrs }, 'CH57X', 'CH573F', 'CH57x');
      check(
        'R16-P3-11: ARM CH563/CH579 without SVD never cross-match RISC-V CH56Xxx/CH57Xxx.svd',
        arm56Svd === undefined && arm57McuOnly === undefined && path.basename(rv57Svd || '') === 'CH57Xxx.svd',
        JSON.stringify({ arm56Svd, arm57McuOnly, rv57Svd })
      );

      // R16-nit-6 + R16-P3-25 + R17-P3-19: comment-only launch.json succeeds & symlink/junction guards (guarded on EPERM/ENOTSUP)
      const commentWs = path.join(SCRATCH, 'comment-launch-ws');
      fs.mkdirSync(path.join(commentWs, '.vscode'), { recursive: true });
      fs.writeFileSync(path.join(commentWs, '.vscode', 'launch.json'), '\uFEFF// comment-only launch.json\n/* empty */\n', 'utf-8');
      const cw = debugConfig.writeLaunchJsonEntry(commentWs, masterCppdbg);
      const cwParsed = JSON.parse(stripJsonc(fs.readFileSync(cw.launchPath, 'utf-8')));
      check(
        'R16-nit-6: comment-only launch.json writes cleanly',
        cw.replaced === false && cwParsed.configurations?.length === 1,
        JSON.stringify({ cw, count: cwParsed.configurations?.length })
      );

      {
        const juncWs = path.join(SCRATCH, 'junc-ws');
        const juncTarget = path.join(SCRATCH, 'junc-target');
        const danglingWs = path.join(SCRATCH, 'dangling-ws');
        const settingsLinkWs = path.join(SCRATCH, 'settings-link-ws');
        fs.mkdirSync(juncWs, { recursive: true });
        fs.mkdirSync(juncTarget, { recursive: true });
        fs.mkdirSync(path.join(danglingWs, '.vscode'), { recursive: true });
        fs.mkdirSync(path.join(settingsLinkWs, '.vscode'), { recursive: true });
        let symlinkSupported = true;
        let dirSymlinkSupported = true;
        let juncRefused = false;
        let danglingRefused = false;
        let settingsSymlinkIgnored = false;
        try {
          fs.symlinkSync(juncTarget, path.join(juncWs, '.vscode'), process.platform === 'win32' ? 'junction' : 'dir');
          try {
            debugConfig.writeLaunchJsonEntry(juncWs, masterCppdbg);
          } catch (e) {
            juncRefused = /not a regular directory/i.test(String(e));
          }
          // Dangling junction/symlink at .vscode/launch.json (missing target)
          fs.symlinkSync(
            path.join(SCRATCH, 'nonexistent-launch-target'),
            path.join(danglingWs, '.vscode', 'launch.json'),
            process.platform === 'win32' ? 'junction' : 'file'
          );
          try {
            debugConfig.writeLaunchJsonEntry(danglingWs, masterCppdbg);
          } catch (e) {
            danglingRefused = /symlink|not a regular|non-regular/i.test(String(e));
          }
        } catch (e) {
          if (e && (e.code === 'EPERM' || e.code === 'ENOTSUP')) dirSymlinkSupported = false;
          else throw e;
        }
        // Symlinked .vscode/settings.json refused by resolveEffectiveWchLinkConfig
        const outsideSettings = path.join(SCRATCH, 'outside-settings.json');
        fs.writeFileSync(outsideSettings, JSON.stringify({ 'mrvc.wchlink.multiDevice': true, 'mrvc.wchlink.defaultDevice': 'sn:EVIL' }), 'utf-8');
        try {
          fs.symlinkSync(outsideSettings, path.join(settingsLinkWs, '.vscode', 'settings.json'), 'file');
          const origLS = Module._load;
          const pkP = require.resolve('../out/vscode/wlinkPicker.js');
          delete require.cache[pkP];
          Module._load = function (req, parent, isMain) {
            if (req === 'vscode') return { Uri: { file: (f) => ({ fsPath: f }) }, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) } };
            return origLS.call(this, req, parent, isMain);
          };
          try {
            const pk = require(pkP);
            const eff = pk.resolveEffectiveWchLinkConfig(settingsLinkWs, {
              vscodeApi: { Uri: { file: (f) => ({ fsPath: f }) }, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) } },
            });
            settingsSymlinkIgnored = eff.multiEnabled === false && eff.defaultDeviceId === '';
          } finally {
            Module._load = origLS;
            delete require.cache[pkP];
          }
        } catch (e) {
          if (e && (e.code === 'EPERM' || e.code === 'ENOTSUP')) symlinkSupported = false;
          else throw e;
        }
        if (dirSymlinkSupported) {
          // R18-nit-8: .vscode directory junction/symlink must also be ignored by resolveEffectiveWchLinkConfig
          let juncSettingsIgnored = false;
          const juncSettingsTarget = path.join(SCRATCH, 'junc-settings-target');
          fs.mkdirSync(juncSettingsTarget, { recursive: true });
          fs.writeFileSync(
            path.join(juncSettingsTarget, 'settings.json'),
            JSON.stringify({ 'mrvc.wchlink.multiDevice': true, 'mrvc.wchlink.defaultDevice': 'sn:JUNC_EVIL' }),
            'utf-8'
          );
          const juncSettingsWs = path.join(SCRATCH, 'junc-settings-ws');
          fs.mkdirSync(juncSettingsWs, { recursive: true });
          fs.symlinkSync(juncSettingsTarget, path.join(juncSettingsWs, '.vscode'), process.platform === 'win32' ? 'junction' : 'dir');
          const origLSJ = Module._load;
          const pkPJ = require.resolve('../out/vscode/wlinkPicker.js');
          delete require.cache[pkPJ];
          Module._load = function (req, parent, isMain) {
            if (req === 'vscode') return { Uri: { file: (f) => ({ fsPath: f }) }, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) } };
            return origLSJ.call(this, req, parent, isMain);
          };
          try {
            const pkJ = require(pkPJ);
            const effJ = pkJ.resolveEffectiveWchLinkConfig(juncSettingsWs, {
              vscodeApi: { Uri: { file: (f) => ({ fsPath: f }) }, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) } },
            });
            juncSettingsIgnored = effJ.multiEnabled === false && effJ.defaultDeviceId === '';
          } finally {
            Module._load = origLSJ;
            delete require.cache[pkPJ];
          }
          check(
            'R16-P3-25 / R17-P3-19 / R18-nit-8: .vscode junction (launch.json & settings.json) and dangling launch.json symlink/junction are refused',
            juncRefused && danglingRefused && juncSettingsIgnored,
            JSON.stringify({ juncRefused, danglingRefused, juncSettingsIgnored })
          );
        } else {
          console.log('  [SKIP] R16-P3-25: directory symlink/junction creation not permitted (EPERM/ENOTSUP)');
        }
        if (symlinkSupported) {
          check(
            'R17-P3-19: symlinked .vscode/settings.json is ignored by resolveEffectiveWchLinkConfig',
            settingsSymlinkIgnored,
            JSON.stringify({ settingsSymlinkIgnored })
          );
        } else {
          console.log('  [SKIP] R17-P3-19: file symlink creation not permitted without Developer Mode (EPERM/ENOTSUP)');
        }
      }

      // R16-P3-4 / R17-P3-2 / R18-P3-1..4 / R18-nit-11: real MRS3 SDK IDs & spellings (no fake IDs!)
      const richDb = {
        available: true,
        series: [
          { name: 'CH32V003', arch: 'RISC-V', mcuType: 'CH32V003', flashAddress: '0x08000000', chips: ['CH32V003F4P6'], id: 9, support: {} },
          { name: 'CH32V006', arch: 'RISC-V', mcuType: 'CH32V002/4/5/6/7', flashAddress: '0x08000000', chips: ['CH32V006F8P', 'CH32V006D8U'], id: 78, support: {} },
          { name: 'CH32F103', arch: 'ARM', mcuType: 'CH32F103', flashAddress: '0x08000000', chips: ['CH32F103C8T6'], id: 4, support: {} },
          { name: 'CH32F203', arch: 'ARM', mcuType: 'CH32F20x', flashAddress: '0x08000000', chips: ['CH32F203C8T6'], id: 8, support: {} },
          { name: 'CH32F208', arch: 'ARM', mcuType: 'CH32F20x', flashAddress: '0x08000000', chips: ['CH32F208WBU'], id: 8, support: {} },
          { name: 'CH32V203', arch: 'RISC-V', mcuType: 'CH32V20x', flashAddress: '0x08000000', chips: ['CH32V203C8T', 'CH32V203CCT'], id: 5, special: { mcu: 'CH32V203CCT', id: 206, mcuType: 'CH32V205', support: {} }, support: {} },
          { name: 'CH32X035', arch: 'RISC-V', mcuType: 'CH32X035', flashAddress: '0x08000000', chips: ['CH32X035F7P6'], id: 13, support: {} },
          { name: 'CH32X315', arch: 'RISC-V', mcuType: 'CH32X315', flashAddress: '0x08000000', chips: ['CH32X315F8U'], id: 230, support: {} },
          { name: 'CH32M007', arch: 'RISC-V', mcuType: 'CH32M007', flashAddress: '0x08000000', chips: ['CH32M007E8R'], id: 78, support: {} },
          { name: 'CH32M103', arch: 'RISC-V', mcuType: 'CH32M103', flashAddress: '0x08000000', chips: ['CH32M103C8T'], id: 14, support: {} },
          { name: 'CH32V317', arch: 'RISC-V', mcuType: 'CH32V317', flashAddress: '0x08000000', chips: ['CH32V317VCT'], id: 134, support: {} },
          { name: 'CH56X', arch: 'ARM', mcuType: 'CH56X', flashAddress: '0x00000000', chips: ['CH563'], id: 0, support: {} },
          { name: 'CH56X', arch: 'RISC-V', mcuType: 'CH565/9', flashAddress: '0x00000000', chips: ['CH569W'], id: 3, support: {} },
          { name: 'CH58X', arch: 'RISC-V', mcuType: 'CH58x', flashAddress: '0x00000000', chips: ['CH582M'], id: 7, support: {} },
          // R20-nit-21: ARM id=0 CH585 placed BEFORE RISC-V id=75 to guard resolveCh581 pickBest priority
          { name: 'CH585', arch: 'ARM', mcuType: 'CH585', flashAddress: '0x00000000', chips: ['CH585M'], id: 0, support: {} },
          { name: 'CH585', arch: 'RISC-V', mcuType: 'CH585', flashAddress: '0x00000000', chips: ['CH584M', 'CH585M'], id: 75, support: {} },
          { name: 'CH57X', arch: 'ARM', mcuType: 'CH57X', flashAddress: '0x00000000', chips: ['CH579'], id: 0, support: {} },
          { name: 'CH57X', arch: 'RISC-V', mcuType: 'CH57x', flashAddress: '0x00000000', chips: ['CH573F'], id: 2, support: {} },
        ],
      };
      check(
        'R16-P3-4 / R17-P3-2 / R18-P3-1..4 / R18-nit-11: real MRS3 IDs resolve CH581->CH585(75), CH32V317(134), CH32V203CCT6 special(206), CH32X315(230), concrete MCU over wildcard Mcu Type, and refuse ARM CH579(0)',
        chipdb.inferChipIdFromSources(richDb, ['Startup/startup_ch32v00X.S']) === 78 &&
          chipdb.inferChipIdFromSources(richDb, ['Startup/startup_ch32v00x.S']) === 9 &&
          chipdb.inferChipIdFromSources(richDb, ['Startup/startup_ch32f10x.S']) === 4 &&
          chipdb.inferChipIdFromSources(richDb, ['Startup/startup_ch32f20x_D8.S']) === 8 &&
          chipdb.inferChipIdFromSources(richDb, ['Startup/startup_ch32x3x5.S']) === 230 &&
          chipdb.inferChipIdFromSources(richDb, ['StdPeriphDriver/CH58x_sys.c', 'Startup/startup_CH581.S']) === 75 &&
          chipdb.inferChipIdFromSources(richDb, ['StdPeriphDriver/CH57x_sys.c', 'Startup/startup_ch579.S']) === 0 &&
          chipdb.inferChipIdFromSources(richDb, [], { MCU: 'CH32V317VCT6' }) === 134 &&
          chipdb.inferChipIdFromSources(richDb, [], { 'Target Path': 'obj/CH32V203CCT6.hex' }) === 206 &&
          chipdb.chipForTemplate(richDb, { MCU: 'CH581M' })?.id === 75 &&
          chipdb.seriesForTemplate(richDb, { 'Mcu Type': 'CH32F20x', MCU: 'CH32F208WBU6' })?.name === 'CH32F208' &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32F20x', MCU: 'CH32F208WBU6' })?.id === 8 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32V00x', MCU: 'CH32V006F8P6' })?.id === 78 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32V00X', MCU: 'CH32V003F4P6' })?.id === 9 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32M10x', MCU: 'CH32M007E8R6' })?.id === 78 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32F10x' })?.id === 4 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32V00x' })?.id === 9 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32V00X' })?.id === 78 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32X033' })?.id === 13 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH56x' })?.id === 3 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH579' })?.id === 0 &&
          chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH563' })?.id === 0,
        JSON.stringify({
          ch581Tpl: chipdb.chipForTemplate(richDb, { MCU: 'CH581M' })?.id,
          v317: chipdb.inferChipIdFromSources(richDb, [], { MCU: 'CH32V317VCT6' }),
          v203Spec: chipdb.inferChipIdFromSources(richDb, [], { 'Target Path': 'obj/CH32V203CCT6.hex' }),
          x315: chipdb.inferChipIdFromSources(richDb, ['Startup/startup_ch32x3x5.S']),
          f208: chipdb.chipForTemplate(richDb, { 'Mcu Type': 'CH32F20x', MCU: 'CH32F208WBU6' })?.id,
        })
      );

      // R16-P3-5: scanChipDb transient EBUSY on flash.json does NOT poison the cache
      const ebusySdk = path.join(SCRATCH, 'ebusy-sdk');
      const ebusyNoneOs = path.join(ebusySdk, 'RISC-V', 'CH32V307', 'NoneOS');
      fs.mkdirSync(ebusyNoneOs, { recursive: true });
      fs.writeFileSync(path.join(ebusyNoneOs, 'CH32V307RCT.zip'), '');
      const ebusyJson = path.join(ebusyNoneOs, 'CH32V307-flash.json');
      fs.writeFileSync(ebusyJson, JSON.stringify({ type: 'CH32V30x', id: 6, flash_address: '0x08000000' }));
      chipdb.clearChipDbCache();
      const origReadFile = fs.readFileSync;
      let failOnce = true;
      fs.readFileSync = function (p, ...rest) {
        if (failOnce && String(p) === ebusyJson) {
          failOnce = false;
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
        return origReadFile.call(this, p, ...rest);
      };
      let ebusy1, ebusy2;
      try {
        ebusy1 = chipdb.scanChipDb(ebusySdk);
        ebusy2 = chipdb.scanChipDb(ebusySdk);
      } finally {
        fs.readFileSync = origReadFile;
      }
      check(
        'R16-P3-5: transient EBUSY on flash.json is not cached; subsequent scan recovers id=6',
        ebusy1.series[0]?.id === 0 && ebusy2.series[0]?.id === 6,
        JSON.stringify({ id1: ebusy1.series[0]?.id, id2: ebusy2.series[0]?.id })
      );

      // R16-P3-10 + R16-P3-17: validateBuildIdentityField rejects leading dot, Cproject normalizes .axf & C++ outputPrefix
      const { validateBuildIdentityField } = require('../out/core/cproject.js');
      const cppProj = path.join(SCRATCH, 'cpp-prefix-proj');
      fs.mkdirSync(cppProj, { recursive: true });
      fs.writeFileSync(
        path.join(cppProj, '.project'),
        '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>CppPre</name><natures><nature>org.eclipse.cdt.core.ccnature</nature></natures></projectDescription>',
        'utf-8'
      );
      fs.writeFileSync(
        path.join(cppProj, '.cproject'),
        `<?xml version="1.0" encoding="UTF-8"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="\${ProjName}" artifactExtension=".axf"><folderInfo><toolChain><tool superClass="ilg.gnuarmeclipse.managedbuild.cross.riscv.tool.c.linker" outputPrefix=""/><tool superClass="ilg.gnuarmeclipse.managedbuild.cross.riscv.tool.cpp.linker" outputPrefix="pre_"/></toolChain></folderInfo></configuration></storageModule></cconfiguration></storageModule></cproject>`,
        'utf-8'
      );
      const loadedCpp = Cproject.load(cppProj, { repairProject: false });
      check(
        'R16-P3-10 / R16-P3-17: leading-dot artifactExtension rejected by validator & stripped by Cproject; C++ prefers cpp.linker outputPrefix',
        Boolean(validateBuildIdentityField('artifactExtension', '.axf')) &&
          loadedCpp.artifactExtension === 'axf' &&
          loadedCpp.outputPrefix === 'pre_' &&
          memoryUsage.primaryArtifactPath(loadedCpp).endsWith(path.join('obj', 'pre_CppPre.axf')),
        JSON.stringify({ ext: loadedCpp.artifactExtension, pre: loadedCpp.outputPrefix, art: memoryUsage.primaryArtifactPath(loadedCpp) })
      );

      // R16-P3-9 + R16-P3-20 + R16-P3-22 + R16-nit-9: typed settings safety, clearMemoryReport, quickSwitchConfigGuard, and multiDevice=false bound statusBar
      {
        const sbItems = [];
        const boundDir = path.join(SCRATCH, 'sb-bound-proj');
        fs.mkdirSync(boundDir, { recursive: true });
        wlinkDevices.writeWchLinkBinding(boundDir, { deviceId: 'sn:BOUND777', serial: 'BOUND777', label: 'WCH-Link [SN:BOUND777]' });
        const fakeElf = path.join(boundDir, 'obj', 'BoundApp.elf');
        fs.mkdirSync(path.dirname(fakeElf), { recursive: true });
        fs.writeFileSync(fakeElf, 'ELF');
        let cfgOverrides = { 'wchlink.multiDevice': 'false', 'wchlink.defaultDevice': 123, 'statusBar.enabled': 'true' };
        const stubVs = {
          StatusBarAlignment: { Left: 1, Right: 2 },
          Uri: { file: (f) => ({ fsPath: f }) },
          workspace: {
            getConfiguration: () => ({ get: (k, d) => (k in cfgOverrides ? cfgOverrides[k] : d) }),
          },
          window: {
            createStatusBarItem: (_a, p) => {
              const it = { p, text: '', tooltip: '', command: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
              sbItems.push(it);
              return it;
            },
          },
        };
        const origL2 = Module._load;
        const sbModPath = require.resolve('../out/vscode/statusBar.js');
        const pkModPath = require.resolve('../out/vscode/wlinkPicker.js');
        delete require.cache[sbModPath];
        delete require.cache[pkModPath];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') return stubVs;
          if (req === './projects') return { getInstall: () => ({ kind: 'ide' }), ProjectStore: { key: (r) => path.resolve(r).toLowerCase() } };
          if (req === './tasks') return { anyBuildActive: () => false };
          if (req === './powerCycle') return { linkOpActiveForProject: () => false };
          return origL2.call(this, req, parent, isMain);
        };
        try {
          const { MrvcStatusBar, quickSwitchConfigGuard } = require(sbModPath);
          const projObj = { projectName: 'BoundApp', root: boundDir, cproject: { configName: 'obj', artifactType: 'exe' } };
          const sb = new MrvcStatusBar({ active: projObj, all: [projObj] });
          // multiDevice="false" + defaultDevice=123 did NOT crash; savedBinding still shows linkItem (items[3])
          const linkShownWithMultiOff = sbItems[3].visible && sbItems[3].text.includes('SN:BOUND777');
          sb.recordMemoryReport(
            { text: 1000, data: 24, bss: 100, flashUsed: 1024, ramUsed: 124, projectName: 'BoundApp', configName: 'obj', elfPath: fakeElf },
            boundDir
          );
          const memShown = sbItems[4].visible;
          // Deleting the artifact hides stale report on refresh (R16-P3-9)
          fs.unlinkSync(fakeElf);
          sb.refresh();
          const memClearedOnDelete = !sbItems[4].visible && sb.getActiveMemoryReport() === undefined;
          // statusBar.enabled="false" string hides bar (R16-P3-20)
          cfgOverrides['statusBar.enabled'] = 'false';
          sb.refresh();
          const hiddenOnStringFalse = sbItems.every((i) => !i.visible);
          // quickSwitchConfigGuard behavioral checks (R16-P3-22)
          const gBuild = quickSwitchConfigGuard(projObj, { anyBuildActive: () => true, linkOpActiveForProject: () => false, probeLinkLock: () => ({ held: false }) });
          const gHeld = quickSwitchConfigGuard(projObj, { anyBuildActive: () => false, linkOpActiveForProject: () => false, probeLinkLock: () => ({ held: true, owner: 'mcp:flash', pid: 42 }) });
          const gUtil = quickSwitchConfigGuard(projObj, { anyBuildActive: () => false, linkOpActiveForProject: () => false, probeLinkLock: () => ({ held: true, owner: 'vscode:WCH-LinkUtility', pid: 99 }) });
          sb.dispose();
          check(
            'R16-P3-9 / R16-P3-20 / R16-P3-22 / R16-nit-9: typed settings safety, bound linkItem under multiDevice=false, deleted-artifact hides memItem, and quickSwitchConfigGuard blocks held locks while exempting Utility',
            linkShownWithMultiOff &&
              memShown &&
              memClearedOnDelete &&
              hiddenOnStringFalse &&
              Boolean(gBuild) &&
              Boolean(gHeld) &&
              gUtil === undefined,
            JSON.stringify({ linkShownWithMultiOff, memShown, memClearedOnDelete, hiddenOnStringFalse, gBuild, gHeld, gUtil })
          );
        } finally {
          Module._load = origL2;
          delete require.cache[sbModPath];
          delete require.cache[pkModPath];
        }
      }

      // R16-nit-4: SdiPrintPty merges CRLF split across chunks without emitting \r\r\n
      {
        const crPorts = [];
        class ChunkPort extends EventEmitter {
          constructor() {
            super();
            this.isOpen = true;
            crPorts.push(this);
            queueMicrotask(() => this.emit('open'));
          }
          close() { this.isOpen = false; }
          static async list() { return []; }
        }
        class SimpleEm {
          constructor() { this._l = []; this.event = (fn) => { this._l.push(fn); return { dispose: () => {} }; }; }
          fire(v) { for (const f of [...this._l]) f(v); }
          dispose() { this._l = []; }
        }
        const origL3 = Module._load;
        const sdiP = require.resolve('../out/vscode/sdiMonitor.js');
        delete require.cache[sdiP];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') return { EventEmitter: SimpleEm };
          return origL3.call(this, req, parent, isMain);
        };
        try {
          const { SdiPrintPty } = require(sdiP);
          const pty = new SdiPrintPty({ SerialPort: ChunkPort }, 'COM7', 115200, { timestamps: false, autoReconnect: false });
          const out = [];
          pty.onDidWrite((c) => out.push(c));
          pty.open();
          await new Promise((r) => setTimeout(r, 20));
          crPorts[0].emit('data', Buffer.from('abc\r'));
          crPorts[0].emit('data', Buffer.from('\ndef\r\n'));
          pty.close();
          const joined = out.join('');
          check(
            'R16-nit-4 / R17-nit-2: SdiPrintPty handles CRLF split across chunks without duplicate \\r\\r\\n and flushes orphan trailing \\r on close()',
            joined.includes('abc\r\ndef\r\n') && !joined.includes('\r\r\n'),
            JSON.stringify({ joined })
          );
          // R17-nit-2 / R18-nit-2 / R18-nit-4: orphan trailing \r flushed by 10ms timer AND on close(),
          // while slow >10ms CRLF and error/close banners never emit \r\r\n.
          const pty2 = new SdiPrintPty({ SerialPort: ChunkPort }, 'COM8', 115200, { timestamps: false, autoReconnect: false });
          const out2 = [];
          pty2.onDidWrite((c) => out2.push(c));
          pty2.open();
          await new Promise((r) => setTimeout(r, 20));
          crPorts[1].emit('data', Buffer.from('progress 50%\r'));
          await new Promise((r) => setTimeout(r, 25)); // timer flushes \r without close()
          const afterTimer = out2.join('');
          crPorts[1].emit('data', Buffer.from('\nnext\r\n'));
          crPorts[1].emit('data', Buffer.from('ending\r'));
          crPorts[1].emit('error', new Error('boom'));
          pty2.close();
          const joined2 = out2.join('');
          check(
            'R17-nit-2 / R18-nit-2 / R18-nit-4: SdiPrintPty timer flushes orphan \\r AND slow >10ms CRLF + error banner emit zero \\r\\r\\n',
            afterTimer.includes('progress 50%\r') &&
              joined2.includes('progress 50%\r\nnext\r\n') &&
              joined2.includes('ending\r\n[MRVC]') &&
              !joined2.includes('\r\r\n'),
            JSON.stringify({ afterTimer, joined2 })
          );
        } finally {
          Module._load = origL3;
          delete require.cache[sdiP];
        }
      }
    }

    // 9. Round 17 regression suite (R17-P2-2, R17-P3-1/3/4/10/13/14/16/17/18/20/21, R17-nit-4)
    {
      // R17-P2-2: malicious .kernel top-level port strings stripped by MrsProject.kernel & sanitized by buildDebugLaunchEntry
      {
        const malProj = path.join(SCRATCH, 'mal-kernel-proj');
        fs.mkdirSync(path.join(malProj, 'obj'), { recursive: true });
        fs.writeFileSync(path.join(malProj, '.project'), '<?xml version="1.0"?><projectDescription><name>MalK</name></projectDescription>');
        fs.writeFileSync(
          path.join(malProj, '.cproject'),
          '<?xml version="1.0"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain/></folderInfo></cconfiguration></cproject>'
        );
        fs.writeFileSync(
          path.join(malProj, '.kernel'),
          JSON.stringify({ kernelName: 'V3F', isMaster: true, masterGdbPort: '3333"; shutdown; #', slaveGdbPort: '3334; evil', evilKey: 'x' })
        );
        const origLP = Module._load;
        const projModPath = require.resolve('../out/vscode/projects.js');
        delete require.cache[projModPath];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') return { EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} }, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) } };
          return origLP.call(this, req, parent, isMain);
        };
        let parsedKernel;
        try {
          const { MrsProject } = require(projModPath);
          const p = new MrsProject(malProj);
          parsedKernel = p.kernel;
        } finally {
          Module._load = origLP;
          delete require.cache[projModPath];
        }
        const sanitizedLaunch = debugConfig.buildDebugLaunchEntry({
          projectRoot: malProj,
          workspaceRoot: malProj,
          projectName: 'MalK',
          cp: { projectRoot: malProj, projectName: 'MalK', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'MalK' },
          install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
          toolchain: { debugger: '/bin/gdb' },
          openocdExe: '/bin/openocd',
          boardCfg: '/cfg/wch-dual-core.cfg',
          kind: 'cppdbg',
          kernel: { kernelName: 'V3F', isMaster: true, masterGdbPort: '3333"; shutdown; #', slaveGdbPort: 99999 },
          platform: 'linux',
        });
        check(
          'R17-P2-2: MrsProject.kernel whitelists fields & buildDebugLaunchEntry sanitizes malicious GDB port strings',
          parsedKernel?.kernelName === 'V3F' &&
            parsedKernel?.isMaster === true &&
            parsedKernel?.masterGdbPort === undefined &&
            parsedKernel?.slaveGdbPort === undefined &&
            !('evilKey' in (parsedKernel || {})) &&
            sanitizedLaunch.config.miDebuggerServerAddress === 'localhost:3333' &&
            !String(sanitizedLaunch.config.debugServerArgs || '').includes('shutdown'),
          JSON.stringify({ parsedKernel, launch: sanitizedLaunch.config })
        );
      }

      // R17-P3-1 / R18-P3-8: evaluatePreflightSlotGuard fails closed on missing / lookup-error / timeout / invalid matchedIndex,
      // while allowing legacy index-0 OpenOCD passthrough when preflight prerequisites are unavailable (`preflightUnavailable && !useNativeDll`).
      {
        const origLF = Module._load;
        const flashModPath = require.resolve('../out/vscode/flash.js');
        delete require.cache[flashModPath];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') return { EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} } };
          if (req === './projects' || req === './powerCycle' || req === './wlinkPicker' || req === './taskRunner' || req === './tasks') return {};
          return origLF.call(this, req, parent, isMain);
        };
        try {
          const { evaluatePreflightSlotGuard } = require(flashModPath);
          const gMatch = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', slotStatus: 'matched', matchedIndex: 2 });
          const gMissing = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', slotStatus: 'missing' });
          const gLookup = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', slotStatus: 'lookup-error' });
          const gTimeout = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', firmwareError: 'timed out' });
          const gUnavailLegacy = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', firmwareError: 'wchlink.wcfg not found', preflightUnavailable: true, useNativeDll: false });
          const gUnavailNative = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', firmwareError: 'wchlink.wcfg not found', preflightUnavailable: true, useNativeDll: true });
          const gNoIdx = evaluatePreflightSlotGuard({ platform: 'win32', expectedDeviceName: '\\\\?\\usb#1', slotStatus: 'matched' });
          const gLinux = evaluatePreflightSlotGuard({ platform: 'linux', expectedDeviceName: 'dev1' });
          check(
            'R17-P3-1 / R18-P3-8: evaluatePreflightSlotGuard fails closed on missing/lookup-error/timeout/native-unavail while passing through legacy index-0 when preflightUnavailable',
            gMatch.ok === true &&
              gMatch.matchedIndex === 2 &&
              gMissing.ok === false &&
              gLookup.ok === false &&
              gTimeout.ok === false &&
              gUnavailLegacy.ok === true &&
              gUnavailNative.ok === false &&
              gNoIdx.ok === false &&
              gLinux.ok === true,
            JSON.stringify({ gMatch, gMissing, gLookup, gTimeout, gUnavailLegacy, gUnavailNative, gNoIdx, gLinux })
          );
        } finally {
          Module._load = origLF;
          delete require.cache[flashModPath];
        }
      }

      // R17-P3-3 / R18-nit-11: self-contained fixture for { Series: 'CH57X', 'Mcu Type': 'CH579' } -> ARM (id=0, no RISC-V SVD)
      {
        const armSvdMrs2 = path.join(SCRATCH, 'r17-p3-3-arm-svd');
        const a57 = path.join(armSvdMrs2, 'components', 'WCH', 'SDK', 'default', 'ARM', 'CH57X', 'NoneOS');
        const r57 = path.join(armSvdMrs2, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH57X', 'NoneOS');
        fs.mkdirSync(a57, { recursive: true });
        fs.mkdirSync(r57, { recursive: true });
        fs.writeFileSync(path.join(a57, 'CH579.zip'), '');
        fs.writeFileSync(path.join(r57, 'CH573F.zip'), '');
        fs.writeFileSync(path.join(r57, 'CH57Xxx.svd'), '<device/>');
        fs.writeFileSync(path.join(r57, 'CH57X-flash.json'), JSON.stringify({ type: 'CH57x', id: 2 }));
        chipdb.clearChipDbCache();
        const db = chipdb.scanChipDb(chipdb.chipDbRoot(armSvdMrs2));
        const arm579 = chipdb.chipForTemplate(db, { Series: 'CH57X', 'Mcu Type': 'CH579' });
        const rv57x = chipdb.chipForTemplate(db, { Series: 'CH57X', 'Mcu Type': 'CH57x' });
        const arm579Svd = debugConfig.findSvdFile({ resourcesDir: armSvdMrs2 }, 'CH57X', '', 'CH579');
        const rv57xSvd = debugConfig.findSvdFile({ resourcesDir: armSvdMrs2 }, 'CH57X', '', 'CH57x');
        check(
          'R17-P3-3: Series=CH57X + Mcu Type=CH579 selects ARM (id=0, no RISC-V SVD) while Mcu Type=CH57x selects RISC-V (id=2, CH57Xxx.svd)',
          arm579?.id === 0 && rv57x?.id === 2 && arm579Svd === undefined && path.basename(rv57xSvd || '') === 'CH57Xxx.svd',
          JSON.stringify({ arm579, rv57x, arm579Svd, rv57xSvd })
        );
      }

      // R17-P3-4: POSIX runWlinkPreflight marks touchedBus=true even if CompareVersion throws after OpenDevice()===0
      {
        const fakePosixMrs = path.join(SCRATCH, 'posix-pre-mrs');
        const commDir = path.join(fakePosixMrs, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
        const fwDir = path.join(fakePosixMrs, 'components', 'WCH', 'Others', 'Firmware_Link', 'default');
        fs.mkdirSync(commDir, { recursive: true });
        fs.mkdirSync(fwDir, { recursive: true });
        fs.writeFileSync(path.join(commDir, 'libmcuupdate.so'), '');
        fs.writeFileSync(path.join(fwDir, 'wchlink.wcfg'), 'WCH-LinkE=2.12\n');
        let closeCalled = false;
        const fakeKoffi = {
          load: () => ({
            func: (name) => {
              if (name === 'McuCompiler_OpenDevice') return () => 0;
              if (name === 'McuCompiler_CloseDevice') return () => { closeCalled = true; return 0; };
              if (name === 'McuCompiler_CompareVersion') return () => { throw new Error('boom-compare'); };
              return () => 0;
            },
          }),
        };
        const res = await wlink.runWlinkPreflight(
          { resourcesDir: fakePosixMrs, openocdCfg: path.join(fwDir, 'wch-riscv.cfg') },
          { platform: 'linux', koffiModule: fakeKoffi }
        );
        check(
          'R17-P3-4: POSIX runWlinkPreflight preserves touchedBus=true when CompareVersion throws after OpenDevice()===0',
          res.touchedBus === true && closeCalled === true && res.firmware.state === 'error' && /boom-compare/.test(res.firmware.error || ''),
          JSON.stringify({ res, closeCalled })
        );
      }

      // R17-P3-10: resolveConfigIndexForMemory handles reordered & deleted configurations
      check(
        'R17-P3-10: resolveConfigIndexForMemory matches pinned configName after reorder and returns -1 when deleted',
        memoryUsage.resolveConfigIndexForMemory(['Release', 'obj'], { configName: 'obj', configIndex: 0 }) === 1 &&
          memoryUsage.resolveConfigIndexForMemory(['obj', 'dbg'], { configName: 'dbg', configIndex: 1 }) === 1 &&
          memoryUsage.resolveConfigIndexForMemory(['obj'], { configName: 'deleted_cfg', configIndex: 0 }) === -1 &&
          memoryUsage.resolveConfigIndexForMemory(['obj', 'dbg'], { task: 'MRVC: build [dbg]' }) === 1,
        ''
      );

      // R17-P3-13 + R17-P3-18: quickSwitchConfigCmd multi-root same-basename detail fallback AND real lock block
      {
        const mrBase = path.join(SCRATCH, 'multi-root-sb');
        const projA = path.join(mrBase, 'a', 'ws', 'App');
        const projB = path.join(mrBase, 'b', 'ws', 'App');
        for (const p of [projA, projB]) {
          fs.mkdirSync(p, { recursive: true });
          fs.writeFileSync(path.join(p, '.project'), '<?xml version="1.0"?><projectDescription><name>App</name></projectDescription>');
          fs.writeFileSync(
            path.join(p, '.cproject'),
            '<?xml version="1.0"?><cproject><cconfiguration id="c1" name="obj"/><cconfiguration id="c2" name="dbg"/></cproject>'
          );
        }
        const origXmlA = fs.readFileSync(path.join(projA, '.cproject'), 'utf-8');
        let capturedItems = [];
        let warnings = [];
        const stubVsMR = {
          StatusBarAlignment: { Left: 1, Right: 2 },
          QuickPickItemKind: { Separator: -1 },
          Uri: { file: (f) => ({ fsPath: f }) },
          workspace: {
            workspaceFolders: [
              { name: 'ws', uri: { fsPath: path.join(mrBase, 'a', 'ws') } },
              { name: 'ws', uri: { fsPath: path.join(mrBase, 'b', 'ws') } },
            ],
            getWorkspaceFolder: (uri) =>
              uri.fsPath.startsWith(path.join(mrBase, 'a', 'ws'))
                ? { name: 'ws', uri: { fsPath: path.join(mrBase, 'a', 'ws') } }
                : { name: 'ws', uri: { fsPath: path.join(mrBase, 'b', 'ws') } },
            getConfiguration: () => ({ get: (_k, d) => d }),
          },
          window: {
            showQuickPick: async (items) => {
              capturedItems = items;
              return items.find((i) => i.action === 'config' && i.configIndex === 1);
            },
            showWarningMessage: (m) => { warnings.push(m); },
            showErrorMessage: () => {},
            showInformationMessage: () => {},
          },
        };
        const origLMR = Module._load;
        const sbP = require.resolve('../out/vscode/statusBar.js');
        const pkP = require.resolve('../out/vscode/wlinkPicker.js');
        delete require.cache[sbP];
        delete require.cache[pkP];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') return stubVsMR;
          if (req === './projects') return { getInstall: () => ({ kind: 'ide' }), ProjectStore: { key: (r) => path.resolve(r).toLowerCase() } };
          if (req === './tasks') return { anyBuildActive: () => false };
          if (req === './powerCycle') return { linkOpActiveForProject: () => false };
          if (req === '../core/linkLock') return { LINK_UTILITY_OWNER: 'vscode:WCH-LinkUtility', probeLinkLock: () => ({ held: true, owner: 'mcp:mrvc_flash', pid: 4321, reason: 'held' }) };
          return origLMR.call(this, req, parent, isMain);
        };
        try {
          const { quickSwitchConfigCmd } = require(sbP);
          const pA = { projectName: 'App', root: projA, cproject: { configName: 'obj', configurationNames: ['obj', 'dbg'] } };
          const pB = { projectName: 'App', root: projB, cproject: { configName: 'obj', configurationNames: ['obj', 'dbg'] } };
          await quickSwitchConfigCmd({ active: pA, all: [pA, pB], setActive() {}, reloadProject() {} });
          const otherItem = capturedItems.find((i) => i.action === 'project');
          check(
            'R17-P3-13: multi-root same-basename duplicate projects fall back to full path detail',
            otherItem?.detail === projB,
            JSON.stringify({ detail: otherItem?.detail, expected: projB })
          );
          check(
            'R17-P3-18 / R18-P3-16: quickSwitchConfigCmd refuses config switch when link lock is held without modifying .cproject',
            warnings.length === 1 &&
              warnings[0].includes('mcp:mrvc_flash') &&
              fs.readFileSync(path.join(projA, '.cproject'), 'utf-8') === origXmlA,
            JSON.stringify({ warnings })
          );
        } finally {
          Module._load = origLMR;
          delete require.cache[sbP];
          delete require.cache[pkP];
        }
      }

      // R17-P3-14: malformed non-string settings & non-array customToolchains never throw
      {
        const tcMod = require('../out/core/toolchain.js');
        const dummyInst = { kind: 'ide', toolchains: [] };
        const mNull = tcMod.mergeCustomToolchains(dummyInst, null);
        const mStr = tcMod.mergeCustomToolchains(dummyInst, 'not-an-array');
        const origLP2 = Module._load;
        const projModPath2 = require.resolve('../out/vscode/projects.js');
        delete require.cache[projModPath2];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') {
            return {
              EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
              workspace: {
                getConfiguration: () => ({
                  inspect: () => undefined,
                  get: (k, d) =>
                    k === 'mrs2InstallPath'
                      ? 123
                      : k === 'mrs3InstallPath'
                        ? { bad: true }
                        : k === 'toolchainOnlyPath'
                          ? ['arr']
                          : k === 'mrsVersion'
                            ? 999
                            : d,
                }),
              },
            };
          }
          return origLP2.call(this, req, parent, isMain);
        };
        let selOk = false;
        try {
          const { selectMrsInstall } = require(projModPath2);
          const sel = selectMrsInstall();
          selOk = sel && typeof sel === 'object';
        } finally {
          Module._load = origLP2;
          delete require.cache[projModPath2];
        }
        check(
          'R17-P3-14: mergeCustomToolchains(non-array) and selectMrsInstall(malformed types) do not throw',
          mNull === dummyInst && mStr === dummyInst && selOk,
          JSON.stringify({ selOk })
        );
      }

      // R17-P3-16: setProjectCpp(root, false) mirrors cpp.linker outputPrefix back into c.linker
      {
        const { setProjectCpp } = require('../out/core/projectType.js');
        const cppBackProj = path.join(SCRATCH, 'cpp-back-c-proj');
        fs.mkdirSync(cppBackProj, { recursive: true });
        fs.writeFileSync(
          path.join(cppBackProj, '.project'),
          '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>CppBack</name><natures><nature>org.eclipse.cdt.core.ccnature</nature></natures></projectDescription>',
          'utf-8'
        );
        fs.writeFileSync(
          path.join(cppBackProj, '.cproject'),
          `<?xml version="1.0" encoding="UTF-8"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="\${ProjName}" artifactExtension="elf"><folderInfo><toolChain><tool superClass="ilg.gnuarmeclipse.managedbuild.cross.riscv.tool.c.linker" outputPrefix=""/><tool superClass="ilg.gnuarmeclipse.managedbuild.cross.riscv.tool.cpp.linker" outputPrefix="pre_"/></toolChain></folderInfo></configuration></storageModule></cconfiguration></storageModule></cproject>`,
          'utf-8'
        );
        setProjectCpp(cppBackProj, false);
        const reloadedC = Cproject.load(cppBackProj, { repairProject: false });
        check(
          'R17-P3-16: setProjectCpp(root, false) mirrors cpp.linker outputPrefix into c.linker',
          reloadedC.isCpp === false && reloadedC.outputPrefix === 'pre_',
          JSON.stringify({ isCpp: reloadedC.isCpp, outputPrefix: reloadedC.outputPrefix })
        );

        // R3-P3-2: C -> C++ increments mirrored/rev and saves even with no option.c.* and existing
        // cpp inputType; C <-> C++ round-trip overwrites stale prefix and clears emptied prefix.
        const rtPfxProj = path.join(SCRATCH, 'r3-p3-2-prefix-rt');
        fs.mkdirSync(rtPfxProj, { recursive: true });
        fs.writeFileSync(
          path.join(rtPfxProj, '.project'),
          '<?xml version="1.0" encoding="UTF-8"?><projectDescription><name>RtPfx</name><natures></natures></projectDescription>',
          'utf-8'
        );
        fs.writeFileSync(
          path.join(rtPfxProj, '.cproject'),
          `<?xml version="1.0" encoding="UTF-8"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="\${ProjName}" artifactExtension="elf"><folderInfo><toolChain>` +
            `<tool name="GNU RISC-V Cross C++ Compiler" superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.cpp.compiler"><inputType superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.cpp.compiler.input"/></tool>` +
            `<tool superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.c.linker" outputPrefix="fw_"/>` +
            `<tool superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.tool.cpp.linker"/>` +
            `</toolChain></folderInfo></configuration></storageModule></cconfiguration></storageModule></cproject>`,
          'utf-8'
        );
        const res1 = setProjectCpp(rtPfxProj, true);
        const cpp1 = Cproject.load(rtPfxProj, { repairProject: false });
        // Simulate switching back to C, then MRS IDE changing only c.linker outputPrefix -> "v2_", then C -> C++ again
        setProjectCpp(rtPfxProj, false);
        const rawC = fs.readFileSync(path.join(rtPfxProj, '.cproject'), 'utf-8').replace('tool.c.linker" outputPrefix="fw_"', 'tool.c.linker" outputPrefix="v2_"');
        fs.writeFileSync(path.join(rtPfxProj, '.cproject'), rawC, 'utf-8');
        setProjectCpp(rtPfxProj, true);
        const cpp2 = Cproject.load(rtPfxProj, { repairProject: false });
        // Clearing c.linker outputPrefix -> "" and switching C -> C++ clears stale cpp.linker prefix
        setProjectCpp(rtPfxProj, false);
        const rawEmpty = fs.readFileSync(path.join(rtPfxProj, '.cproject'), 'utf-8').replace('tool.c.linker" outputPrefix="v2_"', 'tool.c.linker"');
        fs.writeFileSync(path.join(rtPfxProj, '.cproject'), rawEmpty, 'utf-8');
        setProjectCpp(rtPfxProj, true);
        const cpp3 = Cproject.load(rtPfxProj, { repairProject: false });
        check(
          'R3-P3-2: outputPrefix mirroring increments mirrored/rev on minimal C->C++ and overwrites/clears stale prefix on round-trip',
          res1.mirrored >= 1 && cpp1.outputPrefix === 'fw_' && cpp2.outputPrefix === 'v2_' && cpp3.outputPrefix === '',
          JSON.stringify({ mirrored1: res1.mirrored, p1: cpp1.outputPrefix, p2: cpp2.outputPrefix, p3: cpp3.outputPrefix })
        );
      }

      // R17-P3-17: read-only/failing disk snapshot does not override newer in-memory baseline; corrupt snapshot file is not wiped
      {
        const roProj = path.join(SCRATCH, 'ro-snap-proj');
        fs.mkdirSync(path.join(roProj, 'obj'), { recursive: true });
        const roCp = {
          projectRoot: roProj,
          projectName: 'RoApp',
          configName: 'obj',
          artifactType: 'exe',
          artifactExtension: 'elf',
          outputPrefix: '',
          targetName: 'RoApp',
          linkedFolders: new Map(),
          listOption: () => ({ values: [] }),
        };
        const memModP = require.resolve('../out/core/memoryUsage.js');
        delete require.cache[memModP];
        const mMod = require(memModP);
        // Build #1 persists to disk (text=10000)
        mMod.measureBuildMemoryUsage({
          cp: roCp,
          buildOutputText: '   text    data     bss     dec     hex filename\n  10000     100     200   10300    283c RoApp.elf\n',
        });
        // Build #2 fails to persist to disk (simulated EACCES on renameSync), updates in-memory to text=12000
        const origRename = fs.renameSync;
        fs.renameSync = function (src, dst) {
          if (String(dst) === process.env.MRVC_MEMORY_SNAPSHOT_PATH) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return origRename.call(this, src, dst);
        };
        let b2, b3;
        try {
          b2 = mMod.measureBuildMemoryUsage({
            cp: roCp,
            buildOutputText: '   text    data     bss     dec     hex filename\n  12000     100     200   12300    300c RoApp.elf\n',
          });
          // Build #3 must compare against in-memory Build #2 (12000 -> +500), NOT stale disk Build #1 (10000 -> +2500)
          b3 = mMod.measureBuildMemoryUsage({
            cp: roCp,
            buildOutputText: '   text    data     bss     dec     hex filename\n  12500     100     200   12800    3200 RoApp.elf\n',
          });
        } finally {
          fs.renameSync = origRename;
        }
        // R18-P3-12: corrupted snapshot file is backed up to `.corrupt` and self-heals instead of permanently disabling persistence
        const snapPath = process.env.MRVC_MEMORY_SNAPSHOT_PATH;
        fs.writeFileSync(snapPath, '{corrupted json', 'utf-8');
        mMod.measureBuildMemoryUsage({
          cp: roCp,
          buildOutputText: '   text    data     bss     dec     hex filename\n  12600     100     200   12900    3264 RoApp.elf\n',
        });
        const corruptBackupOk = fs.existsSync(`${snapPath}.corrupt`) && fs.readFileSync(`${snapPath}.corrupt`, 'utf-8') === '{corrupted json';
        const healedJson = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
        const healedEntries = Object.values(healedJson);
        const healedOk = healedEntries.length === 1 && healedEntries[0]?.text === 12600;
        try { fs.unlinkSync(snapPath); } catch {}
        try { fs.unlinkSync(`${snapPath}.corrupt`); } catch {}
        check(
          'R17-P3-17 / R18-P3-12: failed disk write preserves newer in-memory delta, and corrupt snapshot backs up to .corrupt and self-heals',
          b2?.flashDelta === 2000 && b3?.flashDelta === 500 && corruptBackupOk && healedOk,
          JSON.stringify({ b2Delta: b2?.flashDelta, b3Delta: b3?.flashDelta, corruptBackupOk, healedOk })
        );
      }

      // R17-P3-20 / R18-nit-6: Windows PowerShell 5.1 AST syntax verification on preflight, power (3v3/5v), and sdiPrint scripts
      if (process.platform === 'win32') {
        const wScripts = require('../out/core/wlinkScripts.js');
        const dummyComm = { dir: 'C:\\MRS\\CommunicationLib', mcuDll: 'C:\\MRS\\CommunicationLib\\McuCompilerDll.dll' };
        const dummyWchDll = { dir: 'C:\\MRS\\LinkDrv', dllName: 'WCHLinkDll64.dll' };
        const scriptsToCheck = [
          { name: 'preflight', code: wScripts.buildPsPreflightScript(dummyComm, 'C:\\MRS\\wchlink.wcfg', { linkIndex: 1, queryChipId: true, expectedDeviceName: '\\\\?\\usb#1', wchLinkDll: dummyWchDll }) },
          { name: 'power3v3', code: wScripts.buildPsPowerScript(dummyComm, { voltage: '3v3', state: 'on', linkIndex: 1, expectedDeviceName: '\\\\?\\usb#1', wchLinkDll: dummyWchDll }) },
          { name: 'power5v', code: wScripts.buildPsPowerScript(dummyComm, { voltage: '5v', state: 'off', linkIndex: 1, expectedDeviceName: '\\\\?\\usb#1', wchLinkDll: dummyWchDll }) },
          { name: 'sdiPrint', code: wScripts.buildPsScript(dummyComm, 'sdiPrint', { chipId: 6, clkSpeed: 1, dbgMode: 0, flashAddress: 0x08000000, flashPath: 'C:\\proj\\obj\\app.hex', linkIndex: 1 }) },
        ];
        const astDir = path.join(SCRATCH, 'ps-ast');
        fs.mkdirSync(astDir, { recursive: true });
        for (const s of scriptsToCheck) fs.writeFileSync(path.join(astDir, `${s.name}.ps1`), s.code, 'utf-8');
        const ps51 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        if (fs.existsSync(ps51)) {
          const astOut = require('child_process').execFileSync(
            ps51,
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $cnt=0; $errs = @(); Get-ChildItem -LiteralPath '${astDir.replace(/'/g, "''")}' -Filter '*.ps1' | ForEach-Object { $cnt++; $t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e); if ($e.Count -gt 0) { $errs += "$($_.Name):$($e[0].Message)" } }; Write-Output ("$cnt|" + ($errs -join '; '))`,
            ],
            { encoding: 'utf-8', timeout: 15000 }
          ).trim();
          check('R17-P3-20 / R18-nit-6: Windows PowerShell 5.1 AST parses all 4 scripts (preflight/power3v3/power5v/sdiPrint) with 0 errors', astOut === '4|', astOut);
        } else {
          console.log('  [SKIP] R17-P3-20: Windows PowerShell 5.1 executable not found');
        }
      } else {
        console.log('  [SKIP] R17-P3-20: Windows PowerShell 5.1 AST check skipped on non-win32');
      }

      // R17-P3-21 / R18-P3-17: writeLaunchJsonEntry W_OK refusal (unchanged bytes, no .tmp), 2x EPERM retry, 5x EPERM (5 attempts, code EPERM, no .tmp), and pre-rename TOCTOU swap refusal
      {
        const permWs = path.join(SCRATCH, 'perm-launch-ws');
        fs.mkdirSync(path.join(permWs, '.vscode'), { recursive: true });
        const permLaunch = path.join(permWs, '.vscode', 'launch.json');
        const origLaunchContent = '{"version":"0.2.0","configurations":[]}\n';
        fs.writeFileSync(permLaunch, origLaunchContent, 'utf-8');
        const sampleLaunch = {
          config: { name: 'MRVC: Perm', type: 'cppdbg', request: 'launch' },
        };
        const origAccess = fs.accessSync;
        fs.accessSync = function (p, mode) {
          if (String(p) === permLaunch) {
            const err = new Error('EACCES: permission denied');
            err.code = 'EACCES';
            throw err;
          }
          return origAccess.call(this, p, mode);
        };
        let wokRefused = false;
        try {
          debugConfig.writeLaunchJsonEntry(permWs, sampleLaunch);
        } catch (e) {
          wokRefused = e?.code === 'EACCES';
        } finally {
          fs.accessSync = origAccess;
        }
        const wokUnchanged = fs.readFileSync(permLaunch, 'utf-8') === origLaunchContent;
        const noTmpOnWok = fs.readdirSync(path.join(permWs, '.vscode')).filter((f) => f.includes('.tmp')).length === 0;

        // 2x EPERM retry succeeds (caught inside try/catch so regressions FAIL cleanly)
        const origRen2 = fs.renameSync;
        let epermLeft = 2;
        fs.renameSync = function (src, dst) {
          if (String(dst) === permLaunch && epermLeft > 0) {
            epermLeft--;
            const err = new Error('EPERM');
            err.code = 'EPERM';
            throw err;
          }
          return origRen2.call(this, src, dst);
        };
        let retry2Ok = false;
        try {
          const w = debugConfig.writeLaunchJsonEntry(permWs, sampleLaunch);
          retry2Ok = fs.existsSync(w.launchPath) && epermLeft === 0;
        } catch {
          retry2Ok = false;
        } finally {
          fs.renameSync = origRen2;
        }

        // 5x EPERM throws after 5 attempts with code EPERM and cleans .tmp
        const origRen5 = fs.renameSync;
        let ren5Attempts = 0;
        fs.renameSync = function (src, dst) {
          if (String(dst) === permLaunch) {
            ren5Attempts++;
            const err = new Error('EPERM');
            err.code = 'EPERM';
            throw err;
          }
          return origRen5.call(this, src, dst);
        };
        let retry5Code = '';
        try {
          debugConfig.writeLaunchJsonEntry(permWs, sampleLaunch);
        } catch (e) {
          retry5Code = e?.code || '';
        } finally {
          fs.renameSync = origRen5;
        }
        const noTmpOnFail = fs.readdirSync(path.join(permWs, '.vscode')).filter((f) => f.includes('.tmp')).length === 0;

        // Pre-rename TOCTOU swap: target becomes a directory right before retry 2 -> assertRegularOrMissing refuses!
        const swapWs = path.join(SCRATCH, 'swap-launch-ws');
        fs.mkdirSync(path.join(swapWs, '.vscode'), { recursive: true });
        const swapLaunch = path.join(swapWs, '.vscode', 'launch.json');
        const origRenSwap = fs.renameSync;
        let swappedOnce = false;
        fs.renameSync = function (src, dst) {
          if (String(dst) === swapLaunch && !swappedOnce) {
            swappedOnce = true;
            fs.mkdirSync(swapLaunch);
            const err = new Error('EPERM');
            err.code = 'EPERM';
            throw err;
          }
          return origRenSwap.call(this, src, dst);
        };
        let swapRefused = false;
        try {
          debugConfig.writeLaunchJsonEntry(swapWs, sampleLaunch);
        } catch (e) {
          swapRefused = /non-regular|symlink/i.test(String(e));
        } finally {
          fs.renameSync = origRenSwap;
        }
        check(
          'R17-P3-21 / R18-P3-17: writeLaunchJsonEntry preserves bytes on W_OK refusal, retries 2x EPERM, exhausts 5x EPERM cleaning .tmp, and blocks TOCTOU pre-rename swap',
          wokRefused && wokUnchanged && noTmpOnWok && retry2Ok && retry5Code === 'EPERM' && ren5Attempts === 5 && noTmpOnFail && swapRefused,
          JSON.stringify({ wokRefused, wokUnchanged, noTmpOnWok, retry2Ok, retry5Code, ren5Attempts, noTmpOnFail, swapRefused })
        );
      }

      // R17-nit-4 / R18-nit-5: sdiPrintMonitorCmd auto-selects bound probe's serial port even when multiDevice=false (sync listWchLinkSerialPorts mock)
      {
        const sdiBoundProj = path.join(SCRATCH, 'sdi-bound-proj');
        fs.mkdirSync(sdiBoundProj, { recursive: true });
        wlinkDevices.writeWchLinkBinding(sdiBoundProj, { deviceId: 'sn:BND01', serial: 'BND01', label: 'WCH-Link [SN:BND01]' });
        let quickPickCalled = false;
        let createdTermOpts;
        class FakePort extends EventEmitter {
          constructor(opts) { super(); this.opts = opts; this.isOpen = true; queueMicrotask(() => this.emit('open')); }
          close() { this.isOpen = false; }
          static async list() {
            return [
              { path: 'COM3', vendorId: '1A86', productId: '8010' },
              { path: 'COM9', vendorId: '1A86', productId: '8010' },
            ];
          }
        }
        class SimpleEm2 {
          constructor() { this._l = []; this.event = (fn) => { this._l.push(fn); return { dispose: () => {} }; }; }
          fire(v) { for (const f of [...this._l]) f(v); }
          dispose() { this._l = []; }
        }
        const origLSdi = Module._load;
        const sdiModP = require.resolve('../out/vscode/sdiMonitor.js');
        const pkModP2 = require.resolve('../out/vscode/wlinkPicker.js');
        delete require.cache[sdiModP];
        delete require.cache[pkModP2];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') {
            return {
              EventEmitter: SimpleEm2,
              Uri: { file: (f) => ({ fsPath: f }) },
              workspace: { getConfiguration: () => ({ get: (k, d) => (k === 'wchlink.multiDevice' ? false : d) }) },
              window: {
                showQuickPick: async () => { quickPickCalled = true; return undefined; },
                showWarningMessage: () => {},
                showErrorMessage: () => {},
                showInformationMessage: () => {},
                createTerminal: (opts) => { createdTermOpts = opts; return { show() {}, dispose() {} }; },
                onDidCloseTerminal: () => ({ dispose() {} }),
              },
            };
          }
          if (req === './projects') return { getInstall: () => ({ kind: 'ide' }) };
          if (req === '../core/serial') {
            return {
              resolveSerialPortModule: () => ({ SerialPort: FakePort }),
              listWchLinkSerialPorts: () => [
                { path: 'COM3', friendlyName: 'WCH-Link SERIAL (COM3)' },
                { path: 'COM9', friendlyName: 'WCH-Link SERIAL (COM9)' },
              ],
            };
          }
          if (req === '../core/wlinkDevices') {
            return {
              ...wlinkDevices,
              enumerateWchLinks: async () => ({
                devices: [
                  { deviceId: 'sn:OTHER', serial: 'OTHER', index: 0, label: '#0', serialPort: 'COM3' },
                  { deviceId: 'sn:BND01', serial: 'BND01', index: 1, label: '#1', serialPort: 'COM9' },
                ],
                dapDevices: [],
              }),
            };
          }
          return origLSdi.call(this, req, parent, isMain);
        };
        try {
          const sdiMod = require(sdiModP);
          await sdiMod.sdiPrintMonitorCmd({ active: { root: sdiBoundProj, projectName: 'SdiBound' } });
          sdiMod.sdiPrintStopCmd();
          check(
            'R17-nit-4 / R18-nit-5: sdiPrintMonitorCmd auto-selects bound probe COM9 without QuickPick even when multiDevice=false',
            !quickPickCalled && createdTermOpts?.pty?.portPath === 'COM9',
            JSON.stringify({ quickPickCalled, portPath: createdTermOpts?.pty?.portPath })
          );
        } finally {
          Module._load = origLSdi;
          delete require.cache[sdiModP];
          delete require.cache[pkModP2];
        }
      }

      // 10. Round 18 behavioral checks (R18-P3-5/6/7/15, R18-nit-8/12/14)
      {
        // R18-P3-6 & R18-P3-7: customToolchains bad name skipped & selectToolchain non-string request safe
        const tcMod = require('../out/core/toolchain.js');
        const badTcDir = path.join(SCRATCH, 'bad-tc');
        fs.mkdirSync(path.join(badTcDir, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(badTcDir, 'bin', process.platform === 'win32' ? 'riscv-wch-elf-gcc.exe' : 'riscv-wch-elf-gcc'), '');
        const baseInst = { kind: 'ide', toolchains: [{ name: 'GCC12', dir: badTcDir, gcc: path.join(badTcDir, 'bin', 'riscv-wch-elf-gcc') }] };
        const merged = tcMod.mergeCustomToolchains(baseInst, [{ name: 123, path: badTcDir }, { path: badTcDir }]);
        const picked = tcMod.selectToolchain(merged, 123);
        check(
          'R18-P3-6 / R18-P3-7: mergeCustomToolchains skips non-string name and selectToolchain handles non-string request safely',
          merged.toolchains.length === 1 && picked?.name === 'GCC12',
          JSON.stringify({ count: merged.toolchains.length, picked: picked?.name })
        );

        // R18-P3-15: autoFillInstalls tolerates non-string mrs2InstallPath / mrs3InstallPath / mrsVersion
        const origLAf = Module._load;
        const afPath = require.resolve('../out/vscode/installAutoFill.js');
        delete require.cache[afPath];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') {
            return {
              ConfigurationTarget: { Global: 1 },
              workspace: {
                getConfiguration: () => ({
                  get: (k, d) => (k === 'mrs2InstallPath' ? 123 : k === 'mrs3InstallPath' ? { bad: true } : k === 'mrsVersion' ? 456 : d),
                  update: async () => {},
                }),
              },
              window: { showInformationMessage: async () => undefined },
            };
          }
          return origLAf.call(this, req, parent, isMain);
        };
        let afOk = false;
        try {
          const { autoFillInstalls } = require(afPath);
          await autoFillInstalls({ globalState: { get: () => true, update: () => {} } });
          afOk = true;
        } finally {
          Module._load = origLAf;
          delete require.cache[afPath];
        }
        check('R18-P3-15: autoFillInstalls tolerates malformed non-string settings without throwing', afOk, '');

        // R18-P3-5: watchProject onDidDelete(.kernel) reloads project and clears cached kernelInfo
        const watchProj = path.join(SCRATCH, 'watch-kernel-proj');
        fs.mkdirSync(watchProj, { recursive: true });
        fs.writeFileSync(path.join(watchProj, 'WatchP.wvproj'), '<project/>');
        fs.writeFileSync(path.join(watchProj, '.project'), '<?xml version="1.0"?><projectDescription><name>WatchP</name></projectDescription>');
        fs.writeFileSync(path.join(watchProj, '.cproject'), '<?xml version="1.0"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain/></folderInfo></cconfiguration></cproject>');
        const kernFile = path.join(watchProj, '.kernel');
        fs.writeFileSync(kernFile, JSON.stringify({ kernelName: 'V3F', isMaster: true, masterGdbPort: 3340, slaveGdbPort: 3341 }));
        let cfgDeleteCb;
        const origLW = Module._load;
        const projP3 = require.resolve('../out/vscode/projects.js');
        delete require.cache[projP3];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') {
            return {
              EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
              RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
              Uri: { file: (f) => ({ fsPath: f }) },
              workspace: {
                workspaceFolders: [],
                getConfiguration: () => ({ inspect: () => undefined, get: (_k, d) => d }),
                createFileSystemWatcher: (pat) => ({
                  onDidChange: () => ({ dispose() {} }),
                  onDidCreate: () => ({ dispose() {} }),
                  onDidDelete: (fn) => {
                    if (String(pat.pattern || '').includes('.kernel')) cfgDeleteCb = fn;
                    return { dispose() {} };
                  },
                  dispose() {},
                }),
              },
              window: { showWarningMessage: () => {} },
            };
          }
          return origLW.call(this, req, parent, isMain);
        };
        try {
          const { ProjectStore } = require(projP3);
          const st = new ProjectStore({ workspaceState: { get: () => undefined, update: () => {} } });
          const p = st.add(watchProj);
          const beforeDel = p?.kernel?.kernelName;
          fs.unlinkSync(kernFile);
          cfgDeleteCb?.({ fsPath: kernFile });
          const afterDel = p?.kernel;
          const stillLoaded = Boolean(st.get(watchProj));
          st.dispose();
          check(
            'R18-P3-5: watchProject onDidDelete(.kernel) reloads project and clears cached kernelInfo',
            beforeDel === 'V3F' && afterDel === undefined && stillLoaded,
            JSON.stringify({ beforeDel, afterDel, stillLoaded })
          );
        } finally {
          Module._load = origLW;
          delete require.cache[projP3];
        }

        // R18-nit-12: generateDebugConfigCmd reports build errors directly without claiming launch.json write failure
        {
          let errMsgs = [];
          const origLD = Module._load;
          const dbgCmdP = require.resolve('../out/vscode/debugConfig.js');
          delete require.cache[dbgCmdP];
          Module._load = function (req, parent, isMain) {
            if (req === 'vscode') {
              return {
                Uri: { file: (f) => ({ fsPath: f }) },
                workspace: {
                  workspaceFolders: [{ uri: { fsPath: SCRATCH } }],
                  getWorkspaceFolder: () => ({ uri: { fsPath: SCRATCH } }),
                  getConfiguration: () => ({ get: (k, d) => (k === 'toolchain' ? 123 : d) }),
                },
                window: {
                  showQuickPick: async (items) => items[0],
                  showErrorMessage: (m) => { errMsgs.push(m); },
                  showInformationMessage: () => {},
                },
              };
            }
            if (req === './projects') return { getInstall: () => ({ kind: 'ide', resourcesDir: SCRATCH }), ProjectStore: { key: (r) => r.toLowerCase() } };
            if (req === './powerCycle') return { resolveOpenocd: () => '/bin/openocd', selectBoardCfg: () => '/cfg/wch-dual-core.cfg' };
            return origLD.call(this, req, parent, isMain);
          };
          try {
            const { generateDebugConfigCmd } = require(dbgCmdP);
            let seenTcReq;
            const fakeDualP = {
              root: path.join(SCRATCH, 'dc-err'),
              projectName: 'DualBad',
              kernel: { kernelName: 'V3F', isMaster: true, masterGdbPort: 3340, slaveGdbPort: 3340 },
              cproject: { projectRoot: path.join(SCRATCH, 'dc-err'), projectName: 'DualBad', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'DualBad' },
              template: { values: {} },
              toolchain: (_inst, req) => { seenTcReq = req; return { debugger: '/bin/gdb' }; },
            };
            await generateDebugConfigCmd({ active: fakeDualP, all: [fakeDualP] });
            check(
              'R18-P3-7 / R18-nit-12 / R19-nit-10: generateDebugConfigCmd passes fallback "auto" for non-string mrvc.toolchain AND reports build-stage errors directly (not writeFailed)',
              seenTcReq === 'auto' && errMsgs.length === 1 && /identical|distinct/i.test(errMsgs[0]) && !/write.*launch\.json/i.test(errMsgs[0]),
              JSON.stringify({ seenTcReq, errMsgs })
            );
          } finally {
            Module._load = origLD;
            delete require.cache[dbgCmdP];
          }
        }

        // R18-nit-14: Windows runWlinkPreflight preserves touchedBus=true on truncated JSON timeout
        {
          const truncMrs = path.join(SCRATCH, 'trunc-mrs');
          const fwDir = path.join(truncMrs, 'components', 'WCH', 'Others', 'Firmware_Link', 'default');
          const commDir = path.join(truncMrs, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
          fs.mkdirSync(fwDir, { recursive: true });
          fs.mkdirSync(commDir, { recursive: true });
          fs.writeFileSync(path.join(fwDir, 'wchlink.wcfg'), 'WCH-LinkE=2.12\n');
          fs.writeFileSync(path.join(commDir, 'McuCompilerDll.dll'), '');
          const origLWl = Module._load;
          const wlPath = require.resolve('../out/core/wlink.js');
          const wbPath = require.resolve('../out/core/wlinkBridge.js');
          const realWb = require(wbPath);
          delete require.cache[wlPath];
          Module._load = function (req, parent, isMain) {
            if (req === './wlinkBridge') {
              return {
                ...realWb,
                resolveCommLib: () => ({ dir: commDir, mcuDll: path.join(commDir, 'McuCompilerDll.dll'), usbDll: '' }),
                bridgePowerShell: () => process.execPath,
                execFileCancellable: async () => ({
                  stdout: '{"state":"up-to-da',
                  stderr: '',
                  exitCode: null,
                  cancelled: false,
                  timedOut: true,
                  error: 'bridge timeout',
                }),
              };
            }
            return origLWl.call(this, req, parent, isMain);
          };
          try {
            const wlMod = require(wlPath);
            const r = await wlMod.runWlinkPreflight({ resourcesDir: truncMrs }, { platform: 'win32' });
            check(
              'R18-nit-14: Windows runWlinkPreflight preserves touchedBus=true when timeout leaves truncated JSON',
              r.touchedBus === true && /unparsable/i.test(r.firmware.error || ''),
              JSON.stringify(r)
            );
          } finally {
            Module._load = origLWl;
            delete require.cache[wlPath];
          }
        }

        // 11. Round 19 regression suite (R19-P3-1..3, R19-P3-5..9, R19-nit-1/2/3/4/6)
        {
          // R19-P3-1: real MRS3 relative `.kernel` mate path (`../V5F`) resolves mate binding on POSIX
          const dcTree = path.join(SCRATCH, 'r19-dual-rel');
          const v3fDir = path.join(dcTree, 'V3F');
          const v5fDir = path.join(dcTree, 'V5F');
          fs.mkdirSync(path.join(v3fDir, 'obj'), { recursive: true });
          fs.mkdirSync(path.join(v5fDir, 'obj'), { recursive: true });
          wlinkDevices.writeWchLinkBinding(v5fDir, { deviceId: 'sn:REL_MATE_01', serial: 'REL_MATE_01', label: 'WCH-Link [SN:REL_MATE_01]' });
          const v3fEntry = debugConfig.buildDebugLaunchEntry({
            projectRoot: v3fDir,
            workspaceRoot: dcTree,
            projectName: 'V3F',
            cp: { projectRoot: v3fDir, projectName: 'V3F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V3F' },
            install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
            toolchain: { debugger: '/bin/gdb' },
            openocdExe: '/bin/openocd',
            boardCfg: '/cfg/wch-dual-core.cfg',
            kind: 'cppdbg',
            kernel: { kernelName: 'V3F', isMaster: true, mate: '../V5F', masterGdbPort: 3333, slaveGdbPort: 3334 },
            platform: 'linux',
          });
          check(
            'R19-P3-1: dual-core `.kernel` relative mate path (`../V5F`) inherits POSIX adapter serial from mate',
            debugConfig.resolveMateProjectRoot(v3fDir, '../V5F') === v5fDir &&
              String(v3fEntry.config.debugServerArgs || '').includes('adapter serial REL_MATE_01'),
            JSON.stringify({ resolved: debugConfig.resolveMateProjectRoot(v3fDir, '../V5F'), args: v3fEntry.config.debugServerArgs })
          );

          // R19-P3-3: boardCfg quote/newline injection refused & powerCycle non-string openocd.config/openocd.path guarded
          let quoteRefused = false;
          try {
            debugConfig.buildDebugLaunchEntry({
              projectRoot: v3fDir,
              workspaceRoot: dcTree,
              projectName: 'V3F',
              cp: { projectRoot: v3fDir, projectName: 'V3F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V3F' },
              install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
              toolchain: { debugger: '/bin/gdb' },
              openocdExe: '/bin/openocd',
              boardCfg: 'foo.cfg" -c "shutdown',
              kind: 'cppdbg',
              platform: 'linux',
            });
          } catch (e) {
            quoteRefused = /quote|newline|invalid/i.test(String(e));
          }
          const origLPc = Module._load;
          const pcModP = require.resolve('../out/vscode/powerCycle.js');
          delete require.cache[pcModP];
          Module._load = function (req, parent, isMain) {
            if (req === 'vscode') return {};
            if (req === './projects') return { getInstall: () => ({ openocdExe: '/inst/openocd', openocdCfg: '/inst/bin/wch-riscv.cfg' }) };
            if (req === './taskRunner') return {};
            return origLPc.call(this, req, parent, isMain);
          };
          let pcSafe = false;
          let seenTcReq;
          try {
            const pcMod = require(pcModP);
            const badCfg = { get: (k, d) => (k === 'openocd.config' || k === 'openocd.path' || k === 'toolchain' ? 12345 : d) };
            const exe = pcMod.resolveOpenocd(badCfg, { openocdExe: '/inst/openocd' });
            // R20-nit-16: record `seenTcReq` and return an ARM prefix if `req !== 'auto'` so
            // mutating away the `typeof rawTc` guard in powerCycle.ts:74 fails discriminatively.
            const cfgPath = pcMod.selectBoardCfg(
              {
                kernel: null,
                toolchain: (_i, req) => {
                  seenTcReq = req;
                  return req === 'auto' ? { prefix: 'riscv' } : { prefix: 'arm-none-eabi-' };
                },
              },
              badCfg
            );
            pcSafe = exe === '/inst/openocd' && cfgPath === '/inst/bin/wch-riscv.cfg' && seenTcReq === 'auto';
          } finally {
            Module._load = origLPc;
            delete require.cache[pcModP];
          }
          check(
            'R19-P3-3 / R20-nit-16: boardCfg quote injection refused and non-string openocd.config/openocd.path/toolchain fall back cleanly (seenTcReq==="auto")',
            quoteRefused && pcSafe,
            JSON.stringify({ quoteRefused, pcSafe, seenTcReq })
          );

          // R19-P3-2 & R19-nit-1: existing dual-core Launch promotes Attach to first place; editor-open failure does not report writeFailed
          {
            const dcWs = path.join(SCRATCH, 'r19-dual-promote');
            fs.mkdirSync(path.join(dcWs, 'V5F', 'obj'), { recursive: true });
            debugConfig.writeLaunchJsonEntry(dcWs, v3fEntry);
            let pickedItems = [];
            let errMsgs2 = [];
            let infoMsgs2 = [];
            const origLD2 = Module._load;
            const dbgCmdP2 = require.resolve('../out/vscode/debugConfig.js');
            delete require.cache[dbgCmdP2];
            Module._load = function (req, parent, isMain) {
              if (req === 'vscode') {
                return {
                  Uri: { file: (f) => ({ fsPath: f }) },
                  workspace: {
                    workspaceFolders: [{ uri: { fsPath: dcWs } }],
                    getWorkspaceFolder: () => ({ uri: { fsPath: dcWs } }),
                    getConfiguration: () => ({ get: (_k, d) => d }),
                    openTextDocument: async () => { throw new Error('editor-busy'); },
                  },
                  window: {
                    showQuickPick: async (items) => { pickedItems = items; return items[0]; },
                    showErrorMessage: (m) => { errMsgs2.push(m); },
                    showInformationMessage: (m) => { infoMsgs2.push(m); },
                    showTextDocument: async () => {},
                  },
                };
              }
              if (req === './projects') return { getInstall: () => ({ kind: 'ide', resourcesDir: SCRATCH }), ProjectStore: { key: (r) => r.toLowerCase() } };
              if (req === './powerCycle') return { resolveOpenocd: () => '/bin/openocd', selectBoardCfg: () => '/cfg/wch-dual-core.cfg' };
              return origLD2.call(this, req, parent, isMain);
            };
            try {
              const { generateDebugConfigCmd } = require(dbgCmdP2);
              const fakeSlaveP = {
                root: path.join(dcWs, 'V5F'),
                projectName: 'V5F',
                kernel: { kernelName: 'V5F', isMaster: false, mate: '../V3F', masterGdbPort: 3333, slaveGdbPort: 3334 },
                cproject: { projectRoot: path.join(dcWs, 'V5F'), projectName: 'V5F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V5F' },
                template: { values: {} },
                toolchain: () => ({ debugger: '/bin/gdb' }),
              };
              await generateDebugConfigCmd({ active: fakeSlaveP, all: [fakeSlaveP] });
              const writtenLaunch = JSON.parse(fs.readFileSync(path.join(dcWs, '.vscode', 'launch.json'), 'utf-8'));
              check(
                'R19-P3-2 / R19-nit-1: Attach promoted first when dual-core Launch exists, and openTextDocument throw still reports success (not writeFailed)',
                pickedItems[0]?.dualCoreAttach === true &&
                  errMsgs2.length === 0 &&
                  infoMsgs2.length === 1 &&
                  writtenLaunch.configurations.some((c) => c.name.startsWith('MRVC Attach: V5F')),
                JSON.stringify({ firstAttach: pickedItems[0]?.dualCoreAttach, errMsgs2, infoMsgs2 })
              );
            } finally {
              Module._load = origLD2;
              delete require.cache[dbgCmdP2];
            }
          }

          // R19-P3-5 / R19-P3-6 / R19-P3-7 / R19-P3-8 / R19-nit-4: memoryUsage transient EBUSY preserves other keys,
          // directory lock fails fast (<100ms), future-mtime lock reclaimed, write failure cleans orphan lock, future disk ts clamped
          {
            const snapFile = path.join(SCRATCH, 'r19-mem-snaps.json');
            const prevEnv = process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
            process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = snapFile;
            const memModP2 = require.resolve('../out/core/memoryUsage.js');
            delete require.cache[memModP2];
            const m2 = require(memModP2);
            const mkCp = (name) => {
              const r = path.join(SCRATCH, name);
              fs.mkdirSync(path.join(r, 'obj'), { recursive: true });
              return { projectRoot: r, projectName: name, configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: name, linkedFolders: new Map(), listOption: () => ({ values: [] }) };
            };
            const cpA = mkCp('R19MemA');
            const cpB = mkCp('R19MemB');
            try {
              // Seed A on disk
              m2.measureBuildMemoryUsage({ cp: cpA, buildOutputText: '   text    data     bss     dec     hex filename\n   5000     100     200    5300    14b4 R19MemA.elf\n' });
              // 1. Transient EBUSY on readFileSync during B write -> MUST NOT wipe A or create .corrupt
              const origRead2 = fs.readFileSync;
              fs.readFileSync = function (p, ...rest) {
                if (String(p) === snapFile) {
                  const err = new Error('EBUSY');
                  err.code = 'EBUSY';
                  throw err;
                }
                return origRead2.call(this, p, ...rest);
              };
              try {
                m2.measureBuildMemoryUsage({ cp: cpB, buildOutputText: '   text    data     bss     dec     hex filename\n   6000     100     200    6300    189c R19MemB.elf\n' });
              } finally {
                fs.readFileSync = origRead2;
              }
              const afterEbusy = JSON.parse(fs.readFileSync(snapFile, 'utf-8'));
              const aPreserved = Object.keys(afterEbusy).length === 1 && Object.values(afterEbusy)[0].text === 5000 && !fs.existsSync(`${snapFile}.corrupt`);

              // 2. Directory at lock path fails fast (<100ms, never 800ms stall)
              const lockP = `${snapFile}.lock`;
              fs.mkdirSync(lockP);
              const t0 = Date.now();
              m2.measureBuildMemoryUsage({ cp: cpB, buildOutputText: '   text    data     bss     dec     hex filename\n   6100     100     200    6400    1900 R19MemB.elf\n' });
              const dirElapsed = Date.now() - t0;
              fs.rmdirSync(lockP);

              // 3. Future-mtime lock is reclaimed atomically + future disk timestamp is clamped (R19-P3-8 / R19-nit-4)
              fs.writeFileSync(lockP, JSON.stringify({ pid: process.pid, nonce: 'future-lock', createdAt: Date.now() + 3600000 }));
              const futureSec = new Date(Date.now() + 3600000);
              fs.utimesSync(lockP, futureSec, futureSec);
              const rawBeforeFuture = JSON.parse(fs.readFileSync(snapFile, 'utf-8'));
              const aKey = Object.keys(rawBeforeFuture)[0];
              rawBeforeFuture[aKey].updatedAt = Date.now() + 3600000;
              fs.writeFileSync(snapFile, JSON.stringify(rawBeforeFuture));
              m2.measureBuildMemoryUsage({ cp: cpA, buildOutputText: '   text    data     bss     dec     hex filename\n   5555     100     200    5855    16df R19MemA.elf\n' });
              const afterFuture = JSON.parse(fs.readFileSync(snapFile, 'utf-8'));
              const futureReclaimedAndClamped = !fs.existsSync(lockP) && afterFuture[aKey]?.text === 5555;

              // 4. Write error inside acquireSnapshotLock cleans up its own orphan lockfile
              const origWrite2 = fs.writeFileSync;
              fs.writeFileSync = function (target, data, ...rest) {
                if (typeof target === 'number' && typeof data === 'string' && data.includes('"nonce"')) {
                  const err = new Error('ENOSPC');
                  err.code = 'ENOSPC';
                  throw err;
                }
                return origWrite2.call(this, target, data, ...rest);
              };
              try {
                m2.measureBuildMemoryUsage({ cp: cpB, buildOutputText: '   text    data     bss     dec     hex filename\n   6200     100     200    6500    1964 R19MemB.elf\n' });
              } finally {
                fs.writeFileSync = origWrite2;
              }
              const noOrphanLock = !fs.existsSync(lockP);

              check(
                'R19-P3-5..8 / R19-nit-4: EBUSY preserves other keys, dir lock fails fast (<100ms), future-mtime reclaimed & future ts clamped, write error cleans orphan lock',
                aPreserved && dirElapsed < 100 && futureReclaimedAndClamped && noOrphanLock,
                JSON.stringify({ aPreserved, dirElapsed, futureReclaimedAndClamped, noOrphanLock })
              );
            } finally {
              if (prevEnv === undefined) delete process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
              else process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = prevEnv;
              delete require.cache[memModP2];
            }
          }

          // R19-P3-9: .wvproj delete followed by cross `.cproject` change still removes illegal project, AND >150ms late `.wvproj` recreation revives it
          {
            const wvProj = path.join(SCRATCH, 'r19-wvproj-watch');
            fs.mkdirSync(wvProj, { recursive: true });
            const wvFile = path.join(wvProj, 'WvP.wvproj');
            const cprojFile = path.join(wvProj, '.cproject');
            fs.writeFileSync(wvFile, '<project/>');
            fs.writeFileSync(path.join(wvProj, '.project'), '<?xml version="1.0"?><projectDescription><name>WvP</name></projectDescription>');
            fs.writeFileSync(cprojFile, '<?xml version="1.0"?><cproject><cconfiguration id="c1" name="obj"><folderInfo><toolChain/></folderInfo></cconfiguration></cproject>');
            let cfgChangeCb;
            let cfgDeleteCb2;
            let revivalCreateCb;
            const origLW2 = Module._load;
            const projP4 = require.resolve('../out/vscode/projects.js');
            delete require.cache[projP4];
            Module._load = function (req, parent, isMain) {
              if (req === 'vscode') {
                return {
                  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
                  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
                  Uri: { file: (f) => ({ fsPath: f }) },
                  workspace: {
                    workspaceFolders: [],
                    getConfiguration: () => ({ inspect: () => undefined, get: (_k, d) => d }),
                    createFileSystemWatcher: (pat) => {
                      const patStr = String(pat.pattern || '');
                      return {
                        onDidChange: (fn) => { if (patStr.includes('.kernel')) cfgChangeCb = fn; return { dispose() {} }; },
                        onDidCreate: (fn) => { if (patStr === '{*.wvproj,.project,.cproject}') revivalCreateCb = fn; return { dispose() {} }; },
                        onDidDelete: (fn) => { if (patStr.includes('.kernel')) cfgDeleteCb2 = fn; return { dispose() {} }; },
                        dispose() {},
                      };
                    },
                  },
                  window: { showWarningMessage: () => {}, showErrorMessage: () => {} },
                };
              }
              return origLW2.call(this, req, parent, isMain);
            };
            try {
              const { ProjectStore } = require(projP4);
              const st2 = new ProjectStore({ workspaceState: { get: () => undefined, update: () => {} } });
              st2.add(wvProj);
              fs.unlinkSync(wvFile);
              cfgDeleteCb2?.({ fsPath: wvFile });
              // Cross `.cproject` change while `.wvproj` is still absent must NOT cancel delete timer
              cfgChangeCb?.({ fsPath: cprojFile });
              await new Promise((r) => setTimeout(r, 220));
              const removedAfterDebounce = st2.get(wvProj) === undefined;
              // Recreate `.wvproj` after >150ms -> revival watcher restores project automatically
              fs.writeFileSync(wvFile, '<project/>');
              revivalCreateCb?.({ fsPath: wvFile });
              const revivedLater = st2.get(wvProj) !== undefined;
              st2.dispose();
              check(
                'R19-P3-9: cross .cproject change does not cancel .wvproj delete debounce, and late .wvproj recreation revives the project',
                removedAfterDebounce && revivedLater,
                JSON.stringify({ removedAfterDebounce, revivedLater })
              );
            } finally {
              Module._load = origLW2;
              delete require.cache[projP4];
            }
          }

          // R19-nit-2 & R19-nit-6: zh-cn native diag localization + Windows runWlinkPreflight script write error sets preflightUnavailable
          {
            const i18nMod = require('../out/core/i18n.js');
            const prevLang = i18nMod.getLanguage();
            i18nMod.setLanguage('zh-cn');
            const zhDiag = i18nMod.t('wchLinkNativeFlashNoChipIdDiag', 'Demo', '1', 'target not connected');
            i18nMod.setLanguage('en');
            const enDiag = i18nMod.t('wchLinkNativeFlashNoChipIdDiag', 'Demo', '1', 'target not connected');
            i18nMod.setLanguage(prevLang);
            const tmpMrs = path.join(SCRATCH, 'r19-tmp-fail-mrs');
            const fwDir2 = path.join(tmpMrs, 'components', 'WCH', 'Others', 'Firmware_Link', 'default');
            const commDir2 = path.join(tmpMrs, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
            fs.mkdirSync(fwDir2, { recursive: true });
            fs.mkdirSync(commDir2, { recursive: true });
            fs.writeFileSync(path.join(fwDir2, 'wchlink.wcfg'), 'WCH-LinkE=2.12\n');
            fs.writeFileSync(path.join(commDir2, 'McuCompilerDll.dll'), '');
            const origLWl2 = Module._load;
            const wlPath2 = require.resolve('../out/core/wlink.js');
            const wbPath2 = require.resolve('../out/core/wlinkBridge.js');
            const realWb2 = require(wbPath2);
            delete require.cache[wlPath2];
            Module._load = function (req, parent, isMain) {
              if (req === './wlinkBridge') {
                return {
                  ...realWb2,
                  resolveCommLib: () => ({ dir: commDir2, mcuDll: path.join(commDir2, 'McuCompilerDll.dll'), usbDll: '' }),
                  bridgePowerShell: () => process.execPath,
                };
              }
              return origLWl2.call(this, req, parent, isMain);
            };
            const origWritePre = fs.writeFileSync;
            let preUnavailRes;
            try {
              const wlMod2 = require(wlPath2);
              fs.writeFileSync = function (p, ...rest) {
                if (String(p).endsWith('preflight.ps1')) throw new Error('disk full');
                return origWritePre.call(this, p, ...rest);
              };
              preUnavailRes = await wlMod2.runWlinkPreflight({ resourcesDir: tmpMrs }, { platform: 'win32' });
            } finally {
              fs.writeFileSync = origWritePre;
              Module._load = origLWl2;
              delete require.cache[wlPath2];
            }
            check(
              'R19-nit-2 / R19-nit-6: wchLinkNativeFlashNoChipIdDiag localized (zh-cn/en) & preflight.ps1 write failure sets preflightUnavailable',
              zhDiag.includes('已中止') && zhDiag.includes('target not connected') && enDiag.includes('aborted') && preUnavailRes?.preflightUnavailable === true,
              JSON.stringify({ zhDiag, enDiag, preUnavailRes })
            );
          }
        }
      }
    }
  }

  // ---- review 12-29 additions ----
  {
    // (1) parseSizeOutput multi-row table + MEMORY parser edge formats
    const multiRowTbl = [
      '   text    data     bss     dec     hex filename',
      '   1000     100     200    1300     514 Other.elf',
      '   2000     100     200    2300     8fc DemoApp.elf',
    ].join('\n');
    const multiRowParsed = memoryUsage.parseSizeOutput(multiRowTbl, path.join('p', 'obj', 'DemoApp.elf'));
    const oneLineMem = memoryUsage.parseLinkerMemoryRegions(
      'MEMORY {\n  FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 64K  RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 32K\n}'
    );
    const multiLineMem = memoryUsage.parseLinkerMemoryRegions(
      'MEMORY\n{\n  FLASH (rx) : ORIGIN = (0x08000000 +\n  0x1000), LENGTH = 0x10000\n  RAM (rwx) : ORIGIN = 0x20000000,\n    LENGTH = 8192\n}'
    );
    check(
      'review 12-29: parseSizeOutput picks the expected file row inside a multi-row table, and MEMORY parser accepts one-line multi-region / multi-line ORIGIN-LENGTH declarations',
      multiRowParsed?.text === 2000 &&
        multiRowParsed?.data === 100 &&
        multiRowParsed?.bss === 200 &&
        oneLineMem.flashTotal === 65536 &&
        oneLineMem.ramTotal === 32768 &&
        oneLineMem.regions.length === 2 &&
        multiLineMem.flashTotal === 0x10000 &&
        multiLineMem.ramTotal === 8192 &&
        multiLineMem.regions.length === 2 &&
        (multiLineMem.regions.find((r) => r.name === 'FLASH')?.origin ?? -1) === 0x08001000,
      JSON.stringify({ multiRowParsed, oneLineMem, multiLineMem })
    );

    // (2) debugConfig: duplicate project names must not overwrite each other; POSIX backslash mate paths
    const dupWs = path.join(SCRATCH, 'dbg-dup-ws');
    fs.mkdirSync(dupWs, { recursive: true });
    const dupName = 'MRVC Debug: DupApp [obj] (OpenOCD + GDB)';
    const dupA = { name: dupName, config: { name: dupName, type: 'cppdbg', request: 'launch', program: '${workspaceFolder}/A/obj/DupApp.elf', cwd: 'A' } };
    const dupB = { name: dupName, config: { name: dupName, type: 'cppdbg', request: 'launch', program: '${workspaceFolder}/B/obj/DupApp.elf', cwd: 'B' } };
    const da1 = debugConfig.writeLaunchJsonEntry(dupWs, dupA);
    const db1 = debugConfig.writeLaunchJsonEntry(dupWs, dupB);
    const da2 = debugConfig.writeLaunchJsonEntry(dupWs, dupA);
    const db2 = debugConfig.writeLaunchJsonEntry(dupWs, dupB);
    const dupJson = JSON.parse(stripJsonc(fs.readFileSync(path.join(dupWs, '.vscode', 'launch.json'), 'utf-8')));
    const dupNames = dupJson.configurations.map((c) => c.name);
    const mateRoot2 = debugConfig.resolveMateProjectRoot(path.join(dupWs, 'V3F'), '..\\V5F', 'linux');
    check(
      'review 12-29: duplicate project names get distinct launch entries (no silent overwrite; idempotent re-generate) and POSIX backslash mate paths resolve',
      dupJson.configurations.length === 2 &&
        dupNames[0] !== dupNames[1] &&
        dupJson.configurations.some((c) => c.program === '${workspaceFolder}/A/obj/DupApp.elf') &&
        dupJson.configurations.some((c) => c.program === '${workspaceFolder}/B/obj/DupApp.elf') &&
        da1.replaced === false &&
        db1.replaced === false &&
        da2.replaced === true &&
        db2.replaced === true &&
        da2.name === dupName &&
        typeof db2.name === 'string' &&
        db2.name !== dupName &&
        Boolean(mateRoot2) &&
        path.resolve(mateRoot2) === path.resolve(dupWs, 'V5F'),
      JSON.stringify({ dupNames, da1, db1, da2, db2, mateRoot2 })
    );

    // (3) nested-form project-local .vscode/settings.json (mrvc.wchlink.*)
    {
      const nestedProj = path.join(SCRATCH, 'ws-parent', 'NestedProj');
      fs.mkdirSync(path.join(nestedProj, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(nestedProj, '.vscode', 'settings.json'),
        JSON.stringify({ mrvc: { wchlink: { multiDevice: true, defaultDevice: 'sn:NESTED_DEF' } } }),
        'utf-8'
      );
      const stubVs = {
        Uri: { file: (f) => ({ fsPath: f }) },
        workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
      };
      const origL = Module._load;
      const pickerPath = require.resolve('../out/vscode/wlinkPicker.js');
      delete require.cache[pickerPath];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') return stubVs;
        if (req === './projects') return { getInstall: () => null };
        return origL.call(this, req, parent, isMain);
      };
      let nestedEff;
      try {
        const { resolveEffectiveWchLinkConfig } = require(pickerPath);
        nestedEff = resolveEffectiveWchLinkConfig(nestedProj);
      } finally {
        Module._load = origL;
        delete require.cache[pickerPath];
      }
      check(
        'review 12-29: nested mrvc.wchlink.* form in a sub-project .vscode/settings.json is honored',
        nestedEff?.multiEnabled === true && nestedEff?.defaultDeviceId === 'sn:NESTED_DEF',
        JSON.stringify(nestedEff)
      );
    }

    // (4) MRVC_PS_CACHE_DIR must be absolute
    {
      const bridgeMod = require('../out/core/wlinkBridge.js');
      const prevCacheEnv = process.env.MRVC_PS_CACHE_DIR;
      let relDir;
      let absDir;
      try {
        process.env.MRVC_PS_CACHE_DIR = 'relative-cache-dir';
        relDir = bridgeMod.psAssemblyCacheDir();
        process.env.MRVC_PS_CACHE_DIR = path.join(SCRATCH, 'ps-cache');
        absDir = bridgeMod.psAssemblyCacheDir();
      } finally {
        if (prevCacheEnv === undefined) delete process.env.MRVC_PS_CACHE_DIR;
        else process.env.MRVC_PS_CACHE_DIR = prevCacheEnv;
      }
      check(
        'review 12-29: MRVC_PS_CACHE_DIR relative override falls back to the default ~/.mrvc/ps-cache dir',
        relDir === path.join(os.homedir(), '.mrvc', 'ps-cache') && absDir === path.join(SCRATCH, 'ps-cache'),
        JSON.stringify({ relDir, absDir })
      );
    }

    // (5) failed temp .ps1 write must not leak the mkdtemp dir
    if (process.platform === 'win32') {
      const wlPath = require.resolve('../out/core/wlink.js');
      const wlMod = require(wlPath);
      const fakeRes = path.join(SCRATCH, 'wlink-tmpfail');
      const commDir = path.join(fakeRes, 'components', 'WCH', 'Others', 'CommunicationLib', 'default');
      fs.mkdirSync(commDir, { recursive: true });
      fs.writeFileSync(path.join(commDir, 'load.wcfg'), 'mcudll=McuCompilerDll.dll\n', 'utf-8');
      const pe = Buffer.alloc(0x60);
      pe.write('MZ', 0, 'ascii');
      pe.writeUInt32LE(0x40, 0x3c);
      pe.write('PE\0\0', 0x40, 'ascii');
      pe.writeUInt16LE(0x8664, 0x44);
      fs.writeFileSync(path.join(commDir, 'McuCompilerDll.dll'), pe);
      const beforeDirs = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('mrvc-wlink-'));
      const origWriteTmp = fs.writeFileSync;
      let opRes;
      try {
        fs.writeFileSync = function (p, ...rest) {
          if (typeof p === 'string' && p.endsWith('.ps1')) {
            const e = new Error('simulated ENOSPC');
            e.code = 'ENOSPC';
            throw e;
          }
          return origWriteTmp.call(this, p, ...rest);
        };
        opRes = await wlMod.runWlinkOp({ resourcesDir: fakeRes }, 'queryRpt', { chipId: 6, clkSpeed: 1, dbgMode: 0 });
      } finally {
        fs.writeFileSync = origWriteTmp;
      }
      const leaked = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('mrvc-wlink-') && !beforeDirs.includes(n));
      check(
        'review 12-29: a failed temp .ps1 write leaves no mrvc-wlink-* directory behind',
        opRes?.ok === false && /ENOSPC/.test(String(opRes?.error)) && leaked.length === 0,
        JSON.stringify({ ok: opRes?.ok, error: opRes?.error, leaked })
      );
    }

    // (6) SDI: error-before-close auto-reconnect + bare-CR line timestamps
    {
      const opened2 = [];
      class FakePort2 extends EventEmitter {
        constructor(opts) {
          super();
          this.opts = opts;
          this.isOpen = true;
          opened2.push(this);
          queueMicrotask(() => this.emit('open'));
        }
        close() {
          this.isOpen = false;
        }
        static async list() {
          return [{ path: 'COM11', vendorId: '1A86', productId: '8010', friendlyName: 'WCH-Link SERIAL (COM11)' }];
        }
      }
      class MockEmitter2 {
        constructor() {
          this._ls = [];
          this.event = (fn) => {
            this._ls.push(fn);
            return { dispose: () => {} };
          };
        }
        fire(v) {
          for (const fn of [...this._ls]) fn(v);
        }
        dispose() {
          this._ls = [];
        }
      }
      const stubVs = { EventEmitter: MockEmitter2, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) }, window: {} };
      const origL2 = Module._load;
      const sdiPath = require.resolve('../out/vscode/sdiMonitor.js');
      delete require.cache[sdiPath];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') return stubVs;
        if (req === '../core/serial') {
          const real = origL2.call(this, req, parent, isMain);
          return { ...real, resolveSerialPortModule: () => ({ SerialPort: FakePort2 }) };
        }
        return origL2.call(this, req, parent, isMain);
      };
      let errRace;
      let crLines = '';
      try {
        const sdiMod2 = require(sdiPath);
        const ptyErr = new sdiMod2.SdiPrintPty({ SerialPort: FakePort2 }, 'COM11', 115200, {
          autoReconnect: true,
          timestamps: false,
          reconnectIntervalMs: 300,
        });
        const errChunks = [];
        ptyErr.onDidWrite((c) => errChunks.push(c));
        ptyErr.open();
        await new Promise((r) => setTimeout(r, 30));
        const badPort = opened2[opened2.length - 1];
        badPort.isOpen = false;
        badPort.emit('error', new Error('device removed'));
        await new Promise((r) => setTimeout(r, 520));
        errRace = { dead: ptyErr.dead, opened: opened2.length, text: errChunks.join('') };
        ptyErr.close();

        const ptyCr = new sdiMod2.SdiPrintPty({ SerialPort: FakePort2 }, 'COM11', 115200, { autoReconnect: false, timestamps: true });
        const crChunks = [];
        ptyCr.onDidWrite((c) => crChunks.push(c));
        ptyCr.open();
        await new Promise((r) => setTimeout(r, 30));
        opened2[opened2.length - 1].emit('data', Buffer.from('A\rB\r'));
        await new Promise((r) => setTimeout(r, 40));
        crLines = crChunks.join('');
        ptyCr.close();
      } finally {
        Module._load = origL2;
        delete require.cache[sdiPath];
      }
      check(
        'review 12-29: SDI auto-reconnect survives an error-before-close disconnect and bare-CR lines each receive timestamps',
        errRace?.dead === false &&
          errRace?.opened >= 2 &&
          /\[\d{2}:\d{2}:\d{2}\.\d{3}\] A\r\[\d{2}:\d{2}:\d{2}\.\d{3}\] B/.test(String(crLines)),
        JSON.stringify({ errRace, crLines })
      );

      // R20-nit-12: cross-chunk CR flushed by 10ms timer followed by late `\n` must NOT emit a duplicate timestamp
      {
        const origL3 = Module._load;
        delete require.cache[sdiPath];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') return stubVs;
          if (req === '../core/serial') {
            const real = origL3.call(this, req, parent, isMain);
            return { ...real, resolveSerialPortModule: () => ({ SerialPort: FakePort2 }) };
          }
          return origL3.call(this, req, parent, isMain);
        };
        let splitCrOut = '';
        try {
          const sdiMod3 = require(sdiPath);
          const ptySplit = new sdiMod3.SdiPrintPty({ SerialPort: FakePort2 }, 'COM12', 115200, {
            autoReconnect: false,
            timestamps: true,
          });
          const chunks = [];
          ptySplit.onDidWrite((c) => chunks.push(c));
          ptySplit.open();
          await new Promise((r) => setTimeout(r, 30));
          const pInst = opened2[opened2.length - 1];
          // Emit `hello\r`, wait >15ms so the orphan-CR timer flushes it, then send `\nworld\n`
          pInst.emit('data', Buffer.from('hello\r'));
          await new Promise((r) => setTimeout(r, 35));
          pInst.emit('data', Buffer.from('\nworld\n'));
          await new Promise((r) => setTimeout(r, 35));
          splitCrOut = chunks.join('');
          ptySplit.close();
        } finally {
          Module._load = origL3;
          delete require.cache[sdiPath];
        }
        const tsMatches = splitCrOut.match(/\[\d{2}:\d{2}:\d{2}\.\d{3}\]/g) || [];
        // Exactly 2 timestamps: one for "hello", one for "world" (NOT an extra timestamp on the late "\n")
        check(
          'R20-nit-12: SdiPrintPty cross-chunk CR timer flush followed by late \\n emits no duplicate timestamp',
          tsMatches.length === 2 &&
            splitCrOut.includes('hello') &&
            splitCrOut.includes('world') &&
            !/\r\r\n/.test(splitCrOut),
          JSON.stringify({ tsCount: tsMatches.length, splitCrOut })
        );
      }
    }

    // ---- Round 20 regression suite ----
    // (1) R20-P3-1 / R20-P3-2 / R20-nit-2 / R20-nit-3: multi-root dual-core Attach promotion,
    //     same-core re-gen & unrelated pair & non-dual openocd.config override keep Launch first,
    //     untrusted outside-workspace mate is not read, and POSIX backslash mateHint strips prefix.
    {
      const mrRoot = path.join(SCRATCH, 'r20-multiroot');
      const fA = path.join(mrRoot, 'V3F');
      const fB = path.join(mrRoot, 'V5F');
      const otherRoot = path.join(SCRATCH, 'r20-other-pair', 'V3F');
      fs.mkdirSync(path.join(fA, 'obj'), { recursive: true });
      fs.mkdirSync(path.join(fB, 'obj'), { recursive: true });
      fs.mkdirSync(path.join(otherRoot, 'obj'), { recursive: true });
      // Write V3F dual-core Launch inside folder A's `.vscode/launch.json`
      const aLaunch = debugConfig.buildDebugLaunchEntry({
        projectRoot: fA,
        workspaceRoot: fA,
        projectName: 'V3F',
        cp: { projectRoot: fA, projectName: 'V3F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V3F' },
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V3F', isMaster: true, mate: '../V5F', masterGdbPort: 3333, slaveGdbPort: 3334 },
        platform: 'linux',
      });
      debugConfig.writeLaunchJsonEntry(fA, aLaunch);

      // Multi-root check: generating for folder B sees folder A's Launch -> Attach promoted first!
      const bSeesA = debugConfig.hasDualCoreLaunchConfig(fB, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: fB,
        mateProjectRoot: fA,
        thisCorePort: 3334,
        mateCorePort: 3333,
        extraWorkspaceRoots: [fA, fB],
      });
      // Same-core re-generation for folder A must NOT promote Attach!
      const aSelfNoAttach = !debugConfig.hasDualCoreLaunchConfig(fA, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: fA,
        mateProjectRoot: fB,
        thisCorePort: 3333,
        mateCorePort: 3334,
        extraWorkspaceRoots: [fA, fB],
      });
      // Unrelated project in a shared workspace must NOT promote Attach!
      const sharedWs = path.join(SCRATCH, 'r20-shared-ws');
      const p1A = path.join(sharedWs, 'Board1', 'V3F');
      const p2A = path.join(sharedWs, 'Board2', 'V3F');
      const p2B = path.join(sharedWs, 'Board2', 'V5F');
      fs.mkdirSync(path.join(p1A, 'obj'), { recursive: true });
      fs.mkdirSync(path.join(p2B, 'obj'), { recursive: true });
      const b1Launch = debugConfig.buildDebugLaunchEntry({
        projectRoot: p1A,
        workspaceRoot: sharedWs,
        projectName: 'V3F',
        cp: { projectRoot: p1A, projectName: 'V3F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V3F' },
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V3F', isMaster: true, mate: '../V5F', masterGdbPort: 3333, slaveGdbPort: 3334 },
        platform: 'linux',
      });
      debugConfig.writeLaunchJsonEntry(sharedWs, b1Launch);
      const unrelatedNoAttach = !debugConfig.hasDualCoreLaunchConfig(sharedWs, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: p2B,
        mateProjectRoot: p2A,
        thisCorePort: 3334,
        mateCorePort: 3333,
      });
      // Non-dual override (`wch-riscv.cfg`) in launch.json must NOT promote Attach!
      const ovWs = path.join(SCRATCH, 'r20-override-ws');
      fs.mkdirSync(path.join(ovWs, 'Single', 'obj'), { recursive: true });
      const singleOv = debugConfig.buildDebugLaunchEntry({
        projectRoot: path.join(ovWs, 'Single'),
        workspaceRoot: ovWs,
        projectName: 'Single',
        cp: { projectRoot: path.join(ovWs, 'Single'), projectName: 'Single', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'Single' },
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-riscv.cfg',
        kind: 'cppdbg',
        platform: 'linux',
      });
      debugConfig.writeLaunchJsonEntry(ovWs, singleOv);
      const nonDualOverrideNoAttach = !debugConfig.hasDualCoreLaunchConfig(ovWs, {
        boardCfgBase: 'wch-riscv.cfg',
        projectRoot: path.join(ovWs, 'DualV5F'),
        mateProjectRoot: path.join(ovWs, 'DualV3F'),
      });
      // R20-nit-2: `mateProjectRoot: null` suppresses untrusted fallback read in buildDebugLaunchEntry
      const untrustedMate = path.join(SCRATCH, 'r20-untrusted-mate');
      fs.mkdirSync(untrustedMate, { recursive: true });
      wlinkDevices.writeWchLinkBinding(untrustedMate, { deviceId: 'sn:UNTRUSTED_99', serial: 'UNTRUSTED_99', label: 'Untrusted' });
      const nullMateEntry = debugConfig.buildDebugLaunchEntry({
        projectRoot: fB,
        workspaceRoot: fB,
        projectName: 'V5F',
        cp: { projectRoot: fB, projectName: 'V5F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V5F' },
        install: { resourcesDir: path.join(SCRATCH, 'empty-mrs') },
        toolchain: { debugger: '/bin/gdb' },
        openocdExe: '/bin/openocd',
        boardCfg: '/cfg/wch-dual-core.cfg',
        kind: 'cppdbg',
        kernel: { kernelName: 'V5F', isMaster: false, mate: untrustedMate, masterGdbPort: 3333, slaveGdbPort: 3334 },
        mateProjectRoot: null,
        platform: 'linux',
      });
      const untrustedBlocked = !String(nullMateEntry.config.debugServerArgs || '').includes('UNTRUSTED_99');

      // R20-nit-3: drive vscode/debugConfig.ts with `..\\V5F` mate and verify Attach description uses `V5F` (not `..\\V5F`)
      let r20Picked = [];
      const origLD20 = Module._load;
      const dbgCmd20 = require.resolve('../out/vscode/debugConfig.js');
      delete require.cache[dbgCmd20];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') {
          return {
            Uri: { file: (f) => ({ fsPath: f }) },
            workspace: {
              workspaceFolders: [{ uri: { fsPath: fA } }, { uri: { fsPath: fB } }],
              getWorkspaceFolder: (u) => ({ uri: { fsPath: u.fsPath.startsWith(fB) ? fB : fA } }),
              getConfiguration: () => ({ get: (_k, d) => d }),
              openTextDocument: async () => ({}),
            },
            window: {
              showQuickPick: async (items) => { r20Picked = items; return undefined; },
              showErrorMessage: () => {},
              showInformationMessage: () => {},
              showTextDocument: async () => {},
            },
          };
        }
        if (req === './projects') return { getInstall: () => ({ kind: 'ide', resourcesDir: SCRATCH }), ProjectStore: { key: (r) => r.toLowerCase() } };
        if (req === './powerCycle') return { resolveOpenocd: () => '/bin/openocd', selectBoardCfg: () => '/cfg/wch-dual-core.cfg' };
        return origLD20.call(this, req, parent, isMain);
      };
      try {
        const { generateDebugConfigCmd } = require(dbgCmd20);
        const fakeB = {
          root: fB,
          projectName: 'V5F',
          kernel: { kernelName: 'V5F', isMaster: false, mate: '..\\V3F', masterGdbPort: 3333, slaveGdbPort: 3334 },
          cproject: { projectRoot: fB, projectName: 'V5F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V5F' },
          template: { values: {} },
          toolchain: () => ({ debugger: '/bin/gdb' }),
        };
        await generateDebugConfigCmd({ active: fakeB, all: [fakeB] });
      } finally {
        Module._load = origLD20;
        delete require.cache[dbgCmd20];
      }
      const multiRootCmdPromoted = r20Picked[0]?.dualCoreAttach === true;
      const mateHintClean = Boolean(r20Picked[0]?.description) && r20Picked[0].description.includes('V3F') && !r20Picked[0].description.includes('..\\');
      check(
        'R20-P3-1 / R20-P3-2 / R20-nit-2 / R20-nit-3: multi-root Attach promotion, scoped dual-core check, untrusted mate guard, and POSIX backslash mateHint',
        bSeesA && aSelfNoAttach && unrelatedNoAttach && nonDualOverrideNoAttach && untrustedBlocked && multiRootCmdPromoted && mateHintClean,
        JSON.stringify({ bSeesA, aSelfNoAttach, unrelatedNoAttach, nonDualOverrideNoAttach, untrustedBlocked, multiRootCmdPromoted, mateHintClean, desc: r20Picked[0]?.description })
      );
    }

    // (2) R20-P3-3 / R20-P3-4 / R20-nit-1 / R20-P3-5: idempotent launch.json updates across targetName/prefix/ext edits,
    //     clean tag without `${workspaceFolder}/`, UTF-8 BOM + minified launch.json splice, and flash.ts resolveOpenocd wiring.
    {
      const idWs = path.join(SCRATCH, 'r20-launch-idemp');
      fs.mkdirSync(path.join(idWs, '.vscode'), { recursive: true });
      const baseN = 'MRVC Debug: App [obj] (OpenOCD + GDB)';
      const eA1 = { name: baseN, config: { name: baseN, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/App.elf' } };
      const eB1 = { name: baseN, config: { name: baseN, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppB', program: '${workspaceFolder}/AppB/obj/App.elf' } };
      const eA2 = { name: baseN, config: { name: baseN, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/fw_NewApp.axf' } };
      const eB2 = { name: baseN, config: { name: baseN, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppB', program: '${workspaceFolder}/AppB/obj/fw_AppB2.axf' } };
      debugConfig.writeLaunchJsonEntry(idWs, eA1);
      const wb1 = debugConfig.writeLaunchJsonEntry(idWs, eB1);
      const wa2 = debugConfig.writeLaunchJsonEntry(idWs, eA2);
      const wb2 = debugConfig.writeLaunchJsonEntry(idWs, eB2);
      const docAfter = JSON.parse(stripJsonc(fs.readFileSync(path.join(idWs, '.vscode', 'launch.json'), 'utf-8')));
      // Now manually delete AppA's untagged entry and regenerate AppB -> must update `[AppB]` in-place (still 1 entry, no duplicate!)
      fs.writeFileSync(
        path.join(idWs, '.vscode', 'launch.json'),
        JSON.stringify({ version: '0.2.0', configurations: docAfter.configurations.filter((c) => c.name !== baseN) }, null, 2)
      );
      const wb3 = debugConfig.writeLaunchJsonEntry(idWs, eB2);
      const docAfterDel = JSON.parse(stripJsonc(fs.readFileSync(path.join(idWs, '.vscode', 'launch.json'), 'utf-8')));

      // R20-P3-4: UTF-8 BOM + single-line minified launch.json splices cleanly
      const bomWs = path.join(SCRATCH, 'r20-launch-bom');
      fs.mkdirSync(path.join(bomWs, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(bomWs, '.vscode', 'launch.json'),
        '\uFEFF{"version":"0.2.0","configurations":[{"name":"Existing","type":"cppdbg"}]}',
        'utf-8'
      );
      const wBom = debugConfig.writeLaunchJsonEntry(bomWs, eA1);
      const bomRaw = fs.readFileSync(wBom.launchPath, 'utf-8');
      const bomParsed = JSON.parse(stripJsonc(bomRaw));
      const noMidBom = !bomRaw.slice(1).includes('\uFEFF');
      // R20-P3-5: flash.ts uses resolveOpenocd (no raw `cfg.get<string>('openocd.path')`)
      const flashSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'vscode', 'flash.ts'), 'utf-8');
      const flashUsesResolve = flashSrc.includes('resolveOpenocd(cfg, install)') && !flashSrc.includes("cfg.get<string>('openocd.path')");
      check(
        'R20-P3-3 / R20-P3-4 / R20-P3-5 / R20-nit-1: launch.json stays idempotent across artifact renames, strips ${workspaceFolder}/ from tag, splices BOM+minified cleanly, and flash.ts uses resolveOpenocd',
        wb1.name === `${baseN} [AppB]` &&
          wa2.replaced === true &&
          wb2.replaced === true &&
          docAfter.configurations.length === 2 &&
          wb3.replaced === true &&
          wb3.name === `${baseN} [AppB]` &&
          docAfterDel.configurations.length === 1 &&
          bomParsed.configurations.length === 2 &&
          noMidBom &&
          flashUsesResolve,
        JSON.stringify({ wb1: wb1.name, wa2, wb2, len: docAfter.configurations.length, wb3, delLen: docAfterDel.configurations.length, bomLen: bomParsed.configurations.length, noMidBom, flashUsesResolve })
      );
    }

    // (3) R20-P3-6..12 / R20-nit-4..5 / R20-nit-18: memoryUsage GNU ld region names, live foreign PID future-mtime protection,
    //     own-PID immediate reclaim, nonce-verified release, bounded churn, EACCES/EPERM & unsafe warnings, non-clobbering corrupt backup, 0..5s future ts clamp
    {
      // R20-P3-11: GNU ld legal region names + cross-line non-bleed
      const ldLegal = memoryUsage.parseLinkerMemoryRegions(`
        MEMORY {
          FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 64K
          123UNRECOGNIZED (rwx) : ORIGIN = 0x30000000, LENGTH = 4K
          RAM.1 (rwx) : ORIGIN = 0x20000000, LENGTH = 8K
          .ram (rwx) : ORIGIN = 0x20002000, LENGTH = 4K
          RAM-1 (rwx) : ORIGIN = 0x20003000, LENGTH = 4K
          RAM$1 (rwx) : ORIGIN = 0x20004000, LENGTH = 4K
          RAM+1 (rwx) : ORIGIN = 0x20005000, LENGTH = 4K
          "RAM.2" (rwx) : ORIGIN = 0x20006000, LENGTH = 8K
        }
      `);
      const ldNamesOk =
        ldLegal.flashTotal === 65536 &&
        ldLegal.ramTotal === 32768 &&
        ['FLASH', 'RAM.1', '.ram', 'RAM-1', 'RAM$1', 'RAM+1', 'RAM.2'].every((n) =>
          ldLegal.regions.some((r) => r.name === n)
        );

      const snap20 = path.join(SCRATCH, 'r20-mem-snaps.json');
      const lock20 = `${snap20}.lock`;
      const prevEnv20 = process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
      process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = snap20;
      const memP20 = require.resolve('../out/core/memoryUsage.js');
      delete require.cache[memP20];
      const m20 = require(memP20);
      const warns20 = [];
      m20.setMemorySnapshotWarnHandler((msg) => warns20.push(msg));
      const mkCp20 = (name) => {
        const r = path.join(SCRATCH, name);
        fs.mkdirSync(path.join(r, 'obj'), { recursive: true });
        return { projectRoot: r, projectName: name, configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: name, linkedFolders: new Map(), listOption: () => ({ values: [] }) };
      };
      const cp20A = mkCp20('R20MemA');
      const cp20B = mkCp20('R20MemB');
      try {
        m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4000     100     200    4300    10cc R20MemA.elf\n' });
        const aKey20 = Object.keys(JSON.parse(fs.readFileSync(snap20, 'utf-8')))[0];

        // R20-P3-7 / R20-P3-9 / R20-nit-18: live foreign PID lock with future mtime (+1h) MUST NOT be stolen!
        const sleeper = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 3000)'], { stdio: 'ignore' });
        let foreignProtected = false;
        try {
          fs.writeFileSync(lock20, JSON.stringify({ pid: sleeper.pid, nonce: 'live-foreign', createdAt: Date.now() - 60000 }));
          const fut = new Date(Date.now() + 3600000);
          fs.utimesSync(lock20, fut, fut);
          m20.measureBuildMemoryUsage({ cp: cp20B, buildOutputText: '   text    data     bss     dec     hex filename\n   4100     100     200    4400    1130 R20MemB.elf\n' });
          const lockStillForeign = fs.existsSync(lock20) && fs.readFileSync(lock20, 'utf-8').includes('live-foreign');
          foreignProtected = lockStillForeign;
        } finally {
          try { sleeper.kill(); } catch {}
          try { fs.unlinkSync(lock20); } catch {}
        }

        // R20-P3-9: own-PID orphan lock (fresh mtime) is reclaimed immediately (<900ms;
        // well under the 1000 ms contention budget — Windows disk/AV latency spikes of
        // 227–415 ms for the whole sync measure call were observed under load)
        fs.writeFileSync(lock20, JSON.stringify({ pid: process.pid, nonce: 'own-orphan', createdAt: Date.now() }));
        const tOwn = Date.now();
        m20.measureBuildMemoryUsage({ cp: cp20B, buildOutputText: '   text    data     bss     dec     hex filename\n   4200     100     200    4500    1194 R20MemB.elf\n' });
        const ownElapsed = Date.now() - tOwn;
        const ownReclaimed = ownElapsed < 900 && !fs.existsSync(lock20) && Object.keys(JSON.parse(fs.readFileSync(snap20, 'utf-8'))).length === 2;

        // R20-nit-5: 0 < skew <= 5s (now + 2000ms) future disk timestamp does NOT block fresh measurement
        const rawSkew = JSON.parse(fs.readFileSync(snap20, 'utf-8'));
        rawSkew[aKey20].updatedAt = Date.now() + 2000;
        fs.writeFileSync(snap20, JSON.stringify(rawSkew));
        m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4444     100     200    4744    1288 R20MemA.elf\n' });
        const smallSkewClamped = JSON.parse(fs.readFileSync(snap20, 'utf-8'))[aKey20]?.text === 4444;

        // R20-nit-18: EACCES and EPERM on readFileSync preserve existing keys and warn once
        for (const errCode of ['EACCES', 'EPERM']) {
          const origR = fs.readFileSync;
          fs.readFileSync = function (p, ...rest) {
            if (String(p) === snap20) {
              const err = new Error(errCode);
              err.code = errCode;
              throw err;
            }
            return origR.call(this, p, ...rest);
          };
          try {
            m20.measureBuildMemoryUsage({ cp: cp20B, buildOutputText: '   text    data     bss     dec     hex filename\n   4500     100     200    4800    12c0 R20MemB.elf\n' });
          } finally {
            fs.readFileSync = origR;
          }
        }
        const eaccesPreserved = JSON.parse(fs.readFileSync(snap20, 'utf-8'))[aKey20]?.text === 4444;

        // R20-nit-4: non-clobbering corrupt backups + fail-closed when backup fails
        fs.writeFileSync(snap20, '{corrupt-1');
        m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4600     100     200    4900    1324 R20MemA.elf\n' });
        const firstBackupContent = fs.existsSync(`${snap20}.corrupt`) ? fs.readFileSync(`${snap20}.corrupt`, 'utf-8') : '';
        fs.writeFileSync(snap20, '{corrupt-2');
        m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4700     100     200    5000    1388 R20MemA.elf\n' });
        const firstPreserved = fs.readFileSync(`${snap20}.corrupt`, 'utf-8') === '{corrupt-1';
        const secondBackupExists = fs.readdirSync(SCRATCH).some((n) => n.startsWith('r20-mem-snaps.json.corrupt.'));
        // Backup failure (ENOSPC on copyFileSync) must NOT overwrite corrupt source!
        fs.writeFileSync(snap20, '{corrupt-3');
        const origCopy = fs.copyFileSync;
        fs.copyFileSync = function (src, ...rest) {
          if (String(src) === snap20) {
            const err = new Error('ENOSPC');
            err.code = 'ENOSPC';
            throw err;
          }
          return origCopy.call(this, src, ...rest);
        };
        try {
          m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4800     100     200    5100    13ec R20MemA.elf\n' });
        } finally {
          fs.copyFileSync = origCopy;
        }
        const failClosedOnBackupErr = fs.readFileSync(snap20, 'utf-8') === '{corrupt-3';

        // R20-P3-10: churn retry cap prevents unbounded spin on continuous EEXIST+ENOENT
        const origOpen = fs.openSync;
        const origLstat = fs.lstatSync;
        let openCalls = 0;
        fs.openSync = function (p, ...rest) {
          if (String(p) === lock20) {
            openCalls++;
            const err = new Error('EEXIST');
            err.code = 'EEXIST';
            throw err;
          }
          return origOpen.call(this, p, ...rest);
        };
        fs.lstatSync = function (p, ...rest) {
          if (String(p) === lock20) {
            const err = new Error('ENOENT');
            err.code = 'ENOENT';
            throw err;
          }
          return origLstat.call(this, p, ...rest);
        };
        try {
          m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4900     100     200    5200    1450 R20MemA.elf\n' });
        } finally {
          fs.openSync = origOpen;
          fs.lstatSync = origLstat;
        }
        const churnBounded = openCalls > 0 && openCalls <= 70;

        // R20-P3-12: unsafe directory path emits throttled warning once
        const unsafeSnapDir = path.join(SCRATCH, 'r20-unsafe-snap-dir');
        fs.mkdirSync(unsafeSnapDir, { recursive: true });
        process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = unsafeSnapDir;
        const warnCountBefore = warns20.length;
        m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4950     100     200    5250    1482 R20MemA.elf\n' });
        m20.measureBuildMemoryUsage({ cp: cp20A, buildOutputText: '   text    data     bss     dec     hex filename\n   4960     100     200    5260    148c R20MemA.elf\n' });
        const unsafeWarnedOnce = warns20.length === warnCountBefore + 1 && warns20[warns20.length - 1].includes('non-regular');

        check(
          'R20-P3-6..12 / R20-nit-4..5 / R20-nit-18: legal ld region names, live foreign PID future-mtime protected, own-PID immediate reclaim, 0..5s future ts clamped, EACCES/EPERM safe, non-clobbering fail-closed corrupt backup, bounded churn, unsafe warning',
          ldNamesOk &&
            foreignProtected &&
            ownReclaimed &&
            smallSkewClamped &&
            eaccesPreserved &&
            firstBackupContent === '{corrupt-1' &&
            firstPreserved &&
            secondBackupExists &&
            failClosedOnBackupErr &&
            churnBounded &&
            unsafeWarnedOnce,
          JSON.stringify({
            ldNamesOk,
            foreignProtected,
            ownReclaimed,
            ownElapsed,
            smallSkewClamped,
            eaccesPreserved,
            firstPreserved,
            secondBackupExists,
            failClosedOnBackupErr,
            churnBounded,
            openCalls,
            unsafeWarnedOnce,
          })
        );

        // R20-P3-11 follow-up: GNU ld makes the comma between origin/length optional
        const commaLess = memoryUsage.parseLinkerMemoryRegions(
          'MEMORY {\n  FLASH (rx) : ORIGIN = 0x08000000 LENGTH = 64K\n  RAM (rwx) : ORIGIN = 0x20000000 LENGTH = 32K\n}'
        );
        check(
          'R20-P3-11 follow-up: GNU ld comma-less same-line ORIGIN/LENGTH keeps both origins and totals',
          commaLess.regions.length === 2 &&
            commaLess.regions[0].origin === 0x08000000 &&
            commaLess.regions[1].origin === 0x20000000 &&
            commaLess.flashTotal === 65536 &&
            commaLess.ramTotal === 32768,
          JSON.stringify(commaLess)
        );
      } finally {
        m20.setMemorySnapshotWarnHandler(undefined);
        if (prevEnv20 === undefined) delete process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
        else process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = prevEnv20;
        delete require.cache[memP20];
      }
    }

    // (4) R20-P3-21 / R20-P3-22: illegal-root ordinary onChange debounces & revives on late `.wvproj`;
    //     tryRevive keeps revival watcher alive when `.cproject` is momentarily broken/empty and revives once fixed
    {
      const rvProj = path.join(SCRATCH, 'r20-revival-edge');
      fs.mkdirSync(rvProj, { recursive: true });
      const validCproj =
        '<?xml version="1.0"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>';
      fs.writeFileSync(path.join(rvProj, 'RevEdge.wvproj'), '');
      fs.writeFileSync(path.join(rvProj, '.project'), '<?xml version="1.0"?><projectDescription><name>RevEdge</name></projectDescription>');
      fs.writeFileSync(path.join(rvProj, '.cproject'), validCproj);
      const createdW = [];
      class Em20 {
        constructor() { this._l = []; this.event = (fn) => { this._l.push(fn); return { dispose: () => {} }; }; }
        fire(v) { for (const f of [...this._l]) f(v); }
        dispose() { this._l = []; }
      }
      const origLP20 = Module._load;
      const projP20 = require.resolve('../out/vscode/projects.js');
      delete require.cache[projP20];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') {
          return {
            EventEmitter: Em20,
            RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
            Uri: { file: (f) => ({ fsPath: f }) },
            workspace: {
              workspaceFolders: [{ uri: { fsPath: SCRATCH } }],
              getConfiguration: () => ({ get: (_k, d) => d }),
              createFileSystemWatcher: (pat) => {
                const w = { pat, ch: [], cr: [], del: [], disposed: false, onDidChange: (f) => { w.ch.push(f); return { dispose: () => {} }; }, onDidCreate: (f) => { w.cr.push(f); return { dispose: () => {} }; }, onDidDelete: (f) => { w.del.push(f); return { dispose: () => {} }; }, dispose: () => { w.disposed = true; } };
                createdW.push(w);
                return w;
              },
            },
            window: { showWarningMessage: () => {}, showErrorMessage: () => {}, showInformationMessage: () => {} },
          };
        }
        return origLP20.call(this, req, parent, isMain);
      };
      try {
        const { ProjectStore } = require(projP20);
        const st = new ProjectStore({ workspaceState: { get: () => undefined, update: () => {} } });
        st.add(rvProj);
        const metaW = createdW.find((w) => String(w.pat?.pattern || '').includes('.wvproj'));
        // Delete `.wvproj` and fire ONLY ordinary `onChange` (no `onDelete`!) -> must debounce, remove after 150ms, AND arm revival watcher
        fs.unlinkSync(path.join(rvProj, 'RevEdge.wvproj'));
        for (const f of metaW.ch) f({ fsPath: path.join(rvProj, '.cproject') });
        const keptDuringDebounce = st.all.length === 1;
        await new Promise((r) => setTimeout(r, 200));
        const removedAfterDebounce = st.all.length === 0;
        const revW = createdW[createdW.length - 1];
        // R20-P3-22: recreate `.wvproj` while `.cproject` is momentarily empty/broken -> add() fails, revival watcher MUST stay alive!
        fs.writeFileSync(path.join(rvProj, '.cproject'), '');
        fs.writeFileSync(path.join(rvProj, 'RevEdge.wvproj'), '');
        for (const f of revW.cr) f({ fsPath: path.join(rvProj, 'RevEdge.wvproj') });
        const watcherSurvivedPartial = st.all.length === 0 && revW.disposed === false;
        // Now restore valid `.cproject` and fire `onDidChange` on revival watcher -> revives cleanly!
        fs.writeFileSync(path.join(rvProj, '.cproject'), validCproj);
        for (const f of revW.ch) f({ fsPath: path.join(rvProj, '.cproject') });
        const revivedAfterFix = st.all.length === 1 && revW.disposed === true;
        st.dispose();
        check(
          'R20-P3-21 / R20-P3-22: illegal-root ordinary onChange debounces and arms revival watcher; tryRevive survives partial .cproject and revives once fixed',
          keptDuringDebounce && removedAfterDebounce && watcherSurvivedPartial && revivedAfterFix,
          JSON.stringify({ keptDuringDebounce, removedAfterDebounce, watcherSurvivedPartial, revivedAfterFix })
        );
      } finally {
        Module._load = origLP20;
        delete require.cache[projP20];
      }
    }

    // (5) R20-nit-17 / R20-nit-6 / R20-nit-21: drive out/vscode/flash.js native no-chipId path in zh-cn
    //     (verifying localized wchLinkNativeFlashNoChipIdDiag + preDiagMcuNotIdentified) AND upgrade-needed -> inferChipIdFromSources!
    {
      const flDir20 = path.join(SCRATCH, 'r20-flash-drv');
      const flSdk = path.join(SCRATCH, 'r20-flash-sdk');
      const v307None = path.join(flSdk, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH32V307', 'NoneOS');
      fs.mkdirSync(path.join(flDir20, 'obj'), { recursive: true });
      fs.mkdirSync(v307None, { recursive: true });
      fs.writeFileSync(path.join(v307None, 'CH32V307VCT6.zip'), '');
      fs.writeFileSync(path.join(v307None, 'CH32V307-flash.json'), JSON.stringify({ type: 'CH32V30x', id: 6, flash_address: '0x08000000' }));
      const hex20 = path.join(flDir20, 'obj', 'CH32V307VCT6.hex');
      fs.writeFileSync(hex20, ':0400000001020304F2\n:00000001FF\n');
      fs.writeFileSync(path.join(flDir20, '.template'), 'Address=0x08000000\nTarget Path=obj/CH32V307VCT6.hex\nErase All=true\nVerify=true\nReset=true\n');
      const fakeOcd = path.join(flSdk, 'openocd.exe');
      const fakeCfg = path.join(flSdk, 'wch-riscv.cfg');
      fs.writeFileSync(fakeOcd, '');
      fs.writeFileSync(fakeCfg, '');

      const errMsgs20 = [];
      let flashPreMode = 'zero';
      let nativeFlashChip = 0;
      let pendingCustomRun;
      const origLF20 = Module._load;
      const flMod20 = require.resolve('../out/vscode/flash.js');
      const realWl20 = require('../out/core/wlink.js');
      const realWd20 = require('../out/core/wlinkDevices.js');
      const realLk20 = require('../out/core/linkLock.js');
      delete require.cache[flMod20];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') {
          return {
            Uri: { file: (f) => ({ fsPath: f }) },
            Task: class { constructor(d, sc, n, s, e) { this.definition = d; this.scope = sc; this.name = n; this.source = s; this.execution = e; } },
            TaskScope: { Workspace: 2 },
            CustomExecution: class { constructor(cb) { this.cb = cb; } },
            EventEmitter: class { constructor() { this.event = () => ({ dispose: () => {} }); } fire() {} dispose() {} },
            TaskRevealKind: { Always: 1, Silent: 2 },
            TaskPanelKind: { Shared: 1 },
            ProgressLocation: { Notification: 15 },
            workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
            window: {
              showErrorMessage: (m) => { errMsgs20.push(String(m)); return Promise.resolve(undefined); },
              showWarningMessage: (_m, _o, _b1, b2) => Promise.resolve(b2), // choose "Continue" on upgrade-needed
              showInformationMessage: () => Promise.resolve(undefined),
              withProgress: async (_o, fn) => fn({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }),
            },
            tasks: { executeTask: async () => ({ terminate: () => {} }) },
          };
        }
        if (req === './projects') return { getInstall: () => ({ kind: 'ide', root: flSdk, resourcesDir: flSdk, components: path.join(flSdk, 'components', 'WCH'), openocdExe: fakeOcd, openocdCfg: fakeCfg }) };
        if (req === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
        if (req === './taskRunner') return {
          registerCustomTaskRun: (_k, opts) => {
            pendingCustomRun = opts.run;
            return { id: 't', promise: Promise.resolve(0), dispose: () => {} };
          },
        };
        if (req === './powerCycle') return {
          describeLinkLockFailure: () => ({ isBusy: false, message: '' }),
          executeFlashTask: async () => {
            if (pendingCustomRun) {
              const runFn = pendingCustomRun;
              pendingCustomRun = undefined;
              return await runFn(() => {}, new AbortController().signal);
            }
            return 0;
          },
          linkOpActive: () => false,
          powerLinkUnsupportedNotice: () => undefined,
          powerOffBeforeDownload: async () => true,
          resolveOpenocd: () => fakeOcd,
          restorePowerAfterCancel: async () => {},
          runLinkOperation: async (fn) => fn(),
          selectBoardCfg: () => fakeCfg,
          tokenToAbortSignal: () => ({ signal: undefined, dispose: () => {} }),
        };
        if (req === './wlinkPicker') return {
          promptDapSwitch: async () => false,
          resolveLinkForOperation: async () => ({
            ok: true,
            target: {
              linkIndex: 1,
              useNativeDll: true,
              multiActive: true,
              deviceId: 'sn:FL20',
              device: { deviceId: 'sn:FL20', index: 1, label: '#1' },
              connectedCount: 2,
            },
          }),
          toResolvedLinkTarget: (x) => x,
        };
        if (req === '../core/linkLock') return { ...realLk20, tryAcquireLinkLock: () => ({ acquired: true, handle: { release: () => {} } }) };
        if (req === '../core/wlinkDevices') return { ...realWd20, resolveWchLinkDll: () => undefined };
        if (req === '../core/wlink') {
          return {
            ...realWl20,
            runWlinkPreflight: async () =>
              flashPreMode === 'zero'
                ? { firmware: { state: 'up-to-date' }, initState: 'ok', mcuId: 0, slotStatus: 'matched', matchedIndex: 1, touchedBus: false }
                : { firmware: { state: 'upgrade-needed', linkName: 'WCH-LinkE', currentVersion: 20, expectedVersion: 42 }, initState: 'failed', slotStatus: 'matched', matchedIndex: 1, touchedBus: false },
            runWlinkFlash: async (_inst, opts) => {
              nativeFlashChip = opts.chipId;
              return { ok: true, code: 0, stdout: 'OK' };
            },
          };
        }
        return origLF20.call(this, req, parent, isMain);
      };
      const i18nMod20 = require('../out/core/i18n.js');
      const prevLang20 = i18nMod20.getLanguage();
      i18nMod20.setLanguage('zh-cn');
      let zhDiagFired = false;
      let upgradeFallbackOk = false;
      try {
        const { downloadProject } = require(flMod20);
        const fakeFlProj = {
          root: flDir20,
          projectName: 'DemoZh',
          hexPath: hex20,
          buildDir: path.join(flDir20, 'obj'),
          template: { values: { Address: '0x08000000', 'Target Path': 'obj/CH32V307VCT6.hex', 'Erase All': 'true', Verify: 'true', Reset: 'true' } },
          cproject: { projectRoot: flDir20, projectName: 'DemoZh', configName: 'obj', listOption: () => ({ values: [] }), linkedFolders: new Map() },
          reload() {},
        };
        const fakeStore = { active: fakeFlProj, setActive() {} };
        await downloadProject(fakeStore, fakeFlProj);
        const zhMsg = errMsgs20[0] || '';
        zhDiagFired = zhMsg.includes('已中止') && zhMsg.includes('WCH-Link 未能识别目标芯片系列') && !/could not be identified/i.test(zhMsg);
        // R20-nit-21: upgrade-needed + user clicks Continue -> falls back to Target Path infer (id=6)
        flashPreMode = 'upgrade';
        errMsgs20.length = 0;
        const ok2 = await downloadProject(fakeStore, fakeFlProj);
        upgradeFallbackOk = ok2 === true && errMsgs20.length === 0 && nativeFlashChip === 6;
      } finally {
        i18nMod20.setLanguage(prevLang20);
        Module._load = origLF20;
        delete require.cache[flMod20];
      }
      check(
        'R20-nit-6 / R20-nit-17 / R20-nit-21: flash.ts native no-chipId emits fully localized zh-cn diag and upgrade-needed Continue falls back to Target Path chipId infer',
        zhDiagFired && upgradeFallbackOk,
        JSON.stringify({ zhDiagFired, upgradeFallbackOk, errMsgs20, nativeFlashChip })
      );
    }

    // (6) R4-P3-1 / R4-P3-2: setMemorySnapshotWarnHandler is wired in extension.ts & mcp/server.ts,
    //     and restoreDisplacedLock preserves parked lock + emits warning on EEXIST (3-process contention)
    {
      const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf-8');
      const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'server.ts'), 'utf-8');
      const extWired = extSrc.includes('setMemorySnapshotWarnHandler(') && extSrc.includes('vscode.window.showWarningMessage');
      const srvWired = srvSrc.includes('setMemorySnapshotWarnHandler(') && srvSrc.includes('process.stderr.write');

      // Simulate 3-process contention during stale-lock reclaim:
      // 1) Process A reads stale dead-PID lock;
      // 2) Before A's renameSync, B replaces lockPath with B's live lock;
      // 3) After A's renameSync moves B's lock to parked, C creates a new lock at lockPath -> linkSync hits EEXIST;
      // 4) restoreDisplacedLock must PRESERVE parked (not unlink) and emit a diagnostic warning!
      const snapR4 = path.join(SCRATCH, 'r4-displaced-snaps.json');
      const lockR4 = `${snapR4}.lock`;
      const prevEnvR4 = process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
      process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = snapR4;
      const memPR4 = require.resolve('../out/core/memoryUsage.js');
      delete require.cache[memPR4];
      const mR4 = require(memPR4);
      const warnsR4 = [];
      mR4.setMemorySnapshotWarnHandler((msg) => warnsR4.push(msg));
      const sleeperR4 = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 3000)'], { stdio: 'ignore' });
      const origRenameR4 = fs.renameSync;
      let displacedParkedPath = '';
      let injectedContention = false;
      try {
        // Seed dead-PID stale lock
        fs.writeFileSync(lockR4, JSON.stringify({ pid: 999999, nonce: 'dead-stale', createdAt: Date.now() - 60000 }));
        fs.renameSync = function (oldP, newP) {
          if (!injectedContention && String(oldP) === lockR4 && String(newP).includes('.reclaim.')) {
            injectedContention = true;
            displacedParkedPath = String(newP);
            // B replaces stale lock with live lock right before A renames it
            fs.writeFileSync(lockR4, JSON.stringify({ pid: sleeperR4.pid, nonce: 'live-B', createdAt: Date.now() }));
            origRenameR4.call(this, oldP, newP);
            // C immediately claims lockPath right after A moved B to parked
            fs.writeFileSync(lockR4, JSON.stringify({ pid: sleeperR4.pid, nonce: 'live-C', createdAt: Date.now() }));
            return;
          }
          return origRenameR4.call(this, oldP, newP);
        };
        const cpR4 = {
          projectRoot: path.join(SCRATCH, 'R4MemP'),
          projectName: 'R4MemP',
          configName: 'obj',
          artifactType: 'exe',
          artifactExtension: 'elf',
          outputPrefix: '',
          targetName: 'R4MemP',
          linkedFolders: new Map(),
          listOption: () => ({ values: [] }),
        };
        fs.mkdirSync(path.join(cpR4.projectRoot, 'obj'), { recursive: true });
        mR4.measureBuildMemoryUsage({ cp: cpR4, buildOutputText: '   text    data     bss     dec     hex filename\n   1200     100     200    1500     5dc R4MemP.elf\n' });
      } finally {
        fs.renameSync = origRenameR4;
        mR4.setMemorySnapshotWarnHandler(undefined);
        try { sleeperR4.kill(); } catch {}
        if (prevEnvR4 === undefined) delete process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
        else process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = prevEnvR4;
        delete require.cache[memPR4];
      }
      const parkedPreserved =
        Boolean(displacedParkedPath) &&
        fs.existsSync(displacedParkedPath) &&
        fs.readFileSync(displacedParkedPath, 'utf-8').includes('live-B');
      const displacedWarned = warnsR4.some((w) => w.includes('displaced live snapshot lock') && w.includes(displacedParkedPath));
      const lockCIntact = fs.existsSync(lockR4) && fs.readFileSync(lockR4, 'utf-8').includes('live-C');
      try { fs.unlinkSync(lockR4); } catch {}
      try { if (displacedParkedPath) fs.unlinkSync(displacedParkedPath); } catch {}
      check(
        'R4-P3-1 / R4-P3-2: setMemorySnapshotWarnHandler wired in extension & MCP server; restoreDisplacedLock preserves parked lock & warns on EEXIST',
        extWired && srvWired && injectedContention && parkedPreserved && displacedWarned && lockCIntact,
        JSON.stringify({ extWired, srvWired, injectedContention, parkedPreserved, displacedWarned, lockCIntact, warnsR4 })
      );
    }

    // ---- Round 21 regression suite (R21-P3-1..7, P3-12, P3-13, nit-1..7, nit-9, nit-15, nit-16, nit-18) ----
    // (7) R21-P3-1 / R21-P3-2 / R21-P3-3 / R21-P3-4 / R21-P3-12 / R21-nit-2:
    //     outside-workspace legal mate POSIX serial, unresolved-mate unrelated rejection,
    //     ${workspaceFolder:<Name>}/${workspaceRoot}, `$`-sequence wsRoot paths, custom non-dual-core cfg,
    //     and launch.json in-place migration on project directory rename.
    {
      // R21-P3-1: legal MRS mate outside workspace (both absolute AND 3-level `../../../` relative)
      // must be trusted for POSIX adapter serial, while non-project `ws/evil` remains blocked.
      const mkLegalMate = (dir, name, sn) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${name}.wvproj`), '<project/>');
        fs.writeFileSync(path.join(dir, '.project'), `<?xml version="1.0"?><projectDescription><name>${name}</name></projectDescription>`);
        fs.writeFileSync(path.join(dir, '.cproject'), '<cproject/>');
        wlinkDevices.writeWchLinkBinding(dir, { deviceId: `sn:${sn}`, serial: sn, label: name });
      };
      const r21Ws = path.join(SCRATCH, 'r21-dbg-ws', 'a', 'b', 'c');
      const r21Cur = path.join(r21Ws, 'V5F');
      const r21AbsMate = path.join(SCRATCH, 'r21-outside-abs', 'V3F');
      const r21FarRelMate = path.join(SCRATCH, 'r21-dbg-ws', 'shared', 'V3F');
      const r21EvilDir = path.join(r21Ws, 'evil');
      fs.mkdirSync(path.join(r21Cur, 'obj'), { recursive: true });
      fs.mkdirSync(r21EvilDir, { recursive: true });
      mkLegalMate(r21AbsMate, 'AbsMate', 'ABS_OUTSIDE_11');
      mkLegalMate(r21FarRelMate, 'FarMate', 'FAR_REL_22');
      wlinkDevices.writeWchLinkBinding(r21EvilDir, { deviceId: 'sn:EVIL_BLOCKED_99', serial: 'EVIL_BLOCKED_99', label: 'Evil' });

      const runCmdPosixSerial = async (mateSpec) => {
        let builtArgs = '';
        const origL = Module._load;
        const dbgMod = require.resolve('../out/vscode/debugConfig.js');
        const realCoreDbg = require('../out/core/debugConfig.js');
        delete require.cache[dbgMod];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') {
            return {
              Uri: { file: (f) => ({ fsPath: f }) },
              workspace: {
                workspaceFolders: [{ name: 'c', uri: { fsPath: r21Ws } }],
                getWorkspaceFolder: () => ({ name: 'c', uri: { fsPath: r21Ws } }),
                getConfiguration: () => ({ get: (_k, d) => d }),
                openTextDocument: async () => ({}),
              },
              window: {
                showQuickPick: async (items) => items.find((i) => !i.dualCoreAttach) ?? items[0],
                showErrorMessage: () => {},
                showInformationMessage: () => {},
                showTextDocument: async () => {},
              },
            };
          }
          if (req === './projects') return { getInstall: () => ({ kind: 'ide', resourcesDir: SCRATCH }), ProjectStore: { key: (r) => r.toLowerCase() } };
          if (req === './powerCycle') return { resolveOpenocd: () => '/bin/openocd', selectBoardCfg: () => '/cfg/wch-dual-core.cfg' };
          if (req === '../core/debugConfig') {
            return {
              ...realCoreDbg,
              buildDebugLaunchEntry: (inp) => {
                const res = realCoreDbg.buildDebugLaunchEntry({ ...inp, platform: 'linux' });
                builtArgs = String(res.config.debugServerArgs || '');
                return res;
              },
              writeLaunchJsonEntry: () => ({ path: path.join(r21Ws, '.vscode', 'launch.json'), replaced: false, name: 'x' }),
            };
          }
          return origL.call(this, req, parent, isMain);
        };
        try {
          const { generateDebugConfigCmd } = require(dbgMod);
          const fakeP = {
            root: r21Cur,
            projectName: 'V5F',
            kernel: { kernelName: 'V5F', isMaster: false, mate: mateSpec, masterGdbPort: 3333, slaveGdbPort: 3334 },
            cproject: { projectRoot: r21Cur, projectName: 'V5F', configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: 'V5F' },
            template: { values: {} },
            toolchain: () => ({ debugger: '/bin/gdb' }),
          };
          await generateDebugConfigCmd({ active: fakeP, all: [fakeP] });
        } finally {
          Module._load = origL;
          delete require.cache[dbgMod];
        }
        return builtArgs;
      };
      const absMateArgs = await runCmdPosixSerial(r21AbsMate);
      const farRelMateArgs = await runCmdPosixSerial('../../../../shared/V3F');
      const evilMateArgs = await runCmdPosixSerial('../evil');
      const r21P31Ok =
        absMateArgs.includes('ABS_OUTSIDE_11') &&
        farRelMateArgs.includes('FAR_REL_22') &&
        !evilMateArgs.includes('EVIL_BLOCKED_99');

      // R21-P3-2: unresolved mateProjectRoot rejects unrelated Board1/V3F Launch (with port 3333 OR without port)
      const p32Ws = path.join(SCRATCH, 'r21-p32-nomate');
      fs.mkdirSync(path.join(p32Ws, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(p32Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'Board1 V3F',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/Board1/V3F',
              program: '${workspaceFolder}/Board1/V3F/obj/V3F.elf',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f wch-dual-core.cfg',
              miDebuggerServerAddress: 'localhost:3333',
            },
          ],
        })
      );
      const p32RejectWithPort = !debugConfig.hasDualCoreLaunchConfig(p32Ws, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(p32Ws, 'Board2', 'V5F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });
      fs.writeFileSync(
        path.join(p32Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'Board1 V3F NoPort',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/Board1/V3F',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f wch-dual-core.cfg',
            },
          ],
        })
      );
      const p32RejectNoPort = !debugConfig.hasDualCoreLaunchConfig(p32Ws, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(p32Ws, 'Board2', 'V5F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });

      // R21-P3-3: ${workspaceFolder:<Name>} and ${workspaceRoot} expand in hasDualCoreLaunchConfig & writeLaunchJsonEntry
      const namedWs = path.join(SCRATCH, 'r21-Board');
      fs.mkdirSync(path.join(namedWs, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(namedWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'MRVC Debug: V3F [obj] (OpenOCD + GDB)',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder:r21-Board}/V3F',
              program: '${workspaceFolder:r21-Board}/V3F/obj/V3F.elf',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f wch-dual-core.cfg',
              miDebuggerServerAddress: 'localhost:3333',
            },
          ],
        })
      );
      const namedSingleOk = debugConfig.hasDualCoreLaunchConfig(namedWs, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(namedWs, 'V5F'),
        mateProjectRoot: path.join(namedWs, 'V3F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });
      // Multi-root custom folder name alias
      const namedMultiOk = debugConfig.hasDualCoreLaunchConfig(namedWs, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(namedWs, 'V5F'),
        mateProjectRoot: path.join(SCRATCH, 'custom-v3f-real'),
        thisCorePort: 3334,
        mateCorePort: 3333,
        workspaceFolders: [{ name: 'r21-Board', path: path.join(SCRATCH, 'custom-v3f-real-parent') }],
      });
      const namedExplicitMapOk = debugConfig.hasDualCoreLaunchConfig(namedWs, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(namedWs, 'V5F'),
        mateProjectRoot: path.join(SCRATCH, 'custom-v3f-parent', 'V3F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
        workspaceFolders: [{ name: 'r21-Board', path: path.join(SCRATCH, 'custom-v3f-parent') }],
      });
      // writeLaunchJsonEntry updates existing `${workspaceFolder:r21-Board}/V3F` entry in-place (replaced=true, 1 entry)
      const namedReplaceRes = debugConfig.writeLaunchJsonEntry(namedWs, {
        name: 'MRVC Debug: V3F [obj] (OpenOCD + GDB)',
        config: {
          name: 'MRVC Debug: V3F [obj] (OpenOCD + GDB)',
          type: 'cppdbg',
          request: 'launch',
          cwd: '${workspaceFolder}/V3F',
          program: '${workspaceFolder}/V3F/obj/V3F.elf',
        },
      });
      const namedReplaceCount = JSON.parse(stripJsonc(fs.readFileSync(path.join(namedWs, '.vscode', 'launch.json'), 'utf-8'))).configurations.length;
      // Legacy ${workspaceRoot}
      fs.writeFileSync(
        path.join(namedWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'LegacyRoot',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceRoot}/V3F',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f wch-dual-core.cfg',
            },
          ],
        })
      );
      const wsRootVarOk = debugConfig.hasDualCoreLaunchConfig(namedWs, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(namedWs, 'V5F'),
        mateProjectRoot: path.join(namedWs, 'V3F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });

      // R21-P3-4: workspace paths with `$&`, `$$`, `$'`, `` $` `` must expand verbatim
      let dollarPathsOk = true;
      for (const seg of ['ws$&x', 'ws$$x', "ws$'x", 'ws$`x']) {
        const dWs = path.join(SCRATCH, seg);
        fs.mkdirSync(path.join(dWs, '.vscode'), { recursive: true });
        fs.writeFileSync(
          path.join(dWs, '.vscode', 'launch.json'),
          JSON.stringify({
            version: '0.2.0',
            configurations: [
              {
                name: 'V3F',
                type: 'cppdbg',
                request: 'launch',
                cwd: '${workspaceFolder}/V3F',
                debugServerPath: '/bin/openocd',
                debugServerArgs: '-f wch-dual-core.cfg',
              },
            ],
          })
        );
        const okD = debugConfig.hasDualCoreLaunchConfig(dWs, {
          boardCfgBase: 'wch-dual-core.cfg',
          projectRoot: path.join(dWs, 'V5F'),
          mateProjectRoot: path.join(dWs, 'V3F'),
          thisCorePort: 3334,
          mateCorePort: 3333,
        });
        if (!okD) dollarPathsOk = false;
      }

      // R21-nit-2: custom non-dual-core cfg basename accepted when owned by mateProjectRoot
      const custCfgWs = path.join(SCRATCH, 'r21-cust-cfg');
      fs.mkdirSync(path.join(custCfgWs, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(custCfgWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'V3F Custom',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/V3F',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f /custom/wch-ch32h417.cfg',
              miDebuggerServerAddress: 'localhost:3333',
            },
          ],
        })
      );
      const customMateCfgOk = debugConfig.hasDualCoreLaunchConfig(custCfgWs, {
        boardCfgBase: 'wch-ch32h417.cfg',
        projectRoot: path.join(custCfgWs, 'V5F'),
        mateProjectRoot: path.join(custCfgWs, 'V3F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });

      // R21-P3-12: renaming a real project directory migrates existing same-name launch.json entry in-place
      const renWs = path.join(SCRATCH, 'r21-dir-rename');
      const oldAppDir = path.join(renWs, 'AppOld');
      const newAppDir = path.join(renWs, 'AppNew');
      fs.mkdirSync(oldAppDir, { recursive: true });
      const renBase = 'MRVC Debug: App [obj] (OpenOCD + GDB)';
      debugConfig.writeLaunchJsonEntry(renWs, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppOld', program: '${workspaceFolder}/AppOld/obj/App.elf' },
      });
      fs.renameSync(oldAppDir, newAppDir);
      const renRes = debugConfig.writeLaunchJsonEntry(renWs, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppNew', program: '${workspaceFolder}/AppNew/obj/App.elf' },
      });
      const renDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(renWs, '.vscode', 'launch.json'), 'utf-8')));
      const dirRenameMigrated =
        renRes.replaced === true &&
        renRes.name === renBase &&
        renDoc.configurations.length === 1 &&
        renDoc.configurations[0].cwd === '${workspaceFolder}/AppNew';

      // R21-P3-12 follow-up: dir rename WITH artifact rename, and move across parent dirs (old dir gone)
      const renArtWs = path.join(SCRATCH, 'r21-dir-rename-art');
      const oldArtDir = path.join(renArtWs, 'AppOld');
      const newArtDir = path.join(renArtWs, 'AppRenamed');
      fs.mkdirSync(oldArtDir, { recursive: true });
      debugConfig.writeLaunchJsonEntry(renArtWs, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppOld', program: '${workspaceFolder}/AppOld/obj/App.elf' },
      });
      fs.renameSync(oldArtDir, newArtDir);
      const renArtRes = debugConfig.writeLaunchJsonEntry(renArtWs, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppRenamed', program: '${workspaceFolder}/AppRenamed/obj/AppRenamed.elf' },
      });
      const renArtDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(renArtWs, '.vscode', 'launch.json'), 'utf-8')));
      const dirRenameArtMigrated =
        renArtRes.replaced === true &&
        renArtRes.name === renBase &&
        renArtDoc.configurations.length === 1 &&
        renArtDoc.configurations[0].program === '${workspaceFolder}/AppRenamed/obj/AppRenamed.elf';

      const moveWs = path.join(SCRATCH, 'r21-dir-move');
      const moveOldDir = path.join(moveWs, 'Board1', 'App');
      const moveNewDir = path.join(moveWs, 'Board2', 'App');
      fs.mkdirSync(moveOldDir, { recursive: true });
      debugConfig.writeLaunchJsonEntry(moveWs, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/Board1/App', program: '${workspaceFolder}/Board1/App/obj/App.elf' },
      });
      fs.mkdirSync(path.dirname(moveNewDir), { recursive: true });
      fs.renameSync(moveOldDir, moveNewDir);
      const moveRes = debugConfig.writeLaunchJsonEntry(moveWs, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/Board2/App', program: '${workspaceFolder}/Board2/App/obj/App.elf' },
      });
      const moveDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(moveWs, '.vscode', 'launch.json'), 'utf-8')));
      const dirMoveMigrated =
        moveRes.replaced === true &&
        moveRes.name === renBase &&
        moveDoc.configurations.length === 1 &&
        moveDoc.configurations[0].cwd === '${workspaceFolder}/Board2/App';

      // R22-nit follow-up: isUnderFoldedDir must treat a filesystem-root workspace as a parent
      const fsRoot = path.parse(path.resolve(process.cwd())).root;
      const underFsRoot =
        typeof debugConfig.isUnderFoldedDir === 'function' &&
        debugConfig.isUnderFoldedDir(path.join(fsRoot, 'mrvc-test-child'), fsRoot) === true &&
        debugConfig.isUnderFoldedDir(path.join(fsRoot, 'mrvc-test-other'), path.join(fsRoot, 'mrvc-test-child')) === false;
      check(
        'R21-P3-12 follow-up / R22-nit: launch migration survives artifact rename and cross-parent move; filesystem-root workspace containment works',
        dirRenameArtMigrated && dirMoveMigrated && underFsRoot,
        JSON.stringify({ dirRenameArtMigrated, dirMoveMigrated, underFsRoot, renArtRes, moveRes })
      );

      // R22-nit-1: exact `-f` basename matching rejects substring-similar cfgs (`notmy.cfg`, `*.cfg.bak`, `wch-arm.cfg`)
      fs.writeFileSync(
        path.join(custCfgWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'V3F BadSubstr',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/V3F',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f /custom/notmy.cfg',
              miDebuggerServerAddress: 'localhost:3333',
            },
          ],
        })
      );
      const nit1RejectSubstr = !debugConfig.hasDualCoreLaunchConfig(custCfgWs, {
        boardCfgBase: 'my.cfg',
        projectRoot: path.join(custCfgWs, 'V5F'),
        mateProjectRoot: path.join(custCfgWs, 'V3F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });
      fs.writeFileSync(
        path.join(custCfgWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'V3F Bak',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/V3F',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f /custom/wch-ch32h417.cfg.bak',
              miDebuggerServerAddress: 'localhost:3333',
            },
          ],
        })
      );
      const nit1RejectBak = !debugConfig.hasDualCoreLaunchConfig(custCfgWs, {
        boardCfgBase: 'wch-ch32h417.cfg',
        projectRoot: path.join(custCfgWs, 'V5F'),
        mateProjectRoot: path.join(custCfgWs, 'V3F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });
      // R22-nit-2: flat workspace direct sibling (`ws/V3F` + `ws/V5F`) without port still promotes Attach
      const flatSibWs = path.join(SCRATCH, 'r22-flat-sib');
      fs.mkdirSync(path.join(flatSibWs, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(flatSibWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: 'V3F Flat NoPort',
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/V3F',
              debugServerPath: '/bin/openocd',
              debugServerArgs: '-f wch-dual-core.cfg',
            },
          ],
        })
      );
      const nit2FlatSiblingOk = debugConfig.hasDualCoreLaunchConfig(flatSibWs, {
        boardCfgBase: 'wch-dual-core.cfg',
        projectRoot: path.join(flatSibWs, 'V5F'),
        thisCorePort: 3334,
        mateCorePort: 3333,
      });

      // R22-P3-3: multi-root alias entry (`${workspaceFolder:OtherAlias}/V3F`) and hand-written
      // entry with custom `setupCommands` (`AppGhost`) MUST be preserved (never overwritten in place).
      const p33Ws = path.join(SCRATCH, 'r22-p33-protect');
      fs.mkdirSync(path.join(p33Ws, '.vscode'), { recursive: true });
      fs.mkdirSync(path.join(p33Ws, 'V3F'), { recursive: true });
      fs.mkdirSync(path.join(p33Ws, 'AppNew'), { recursive: true });
      fs.writeFileSync(
        path.join(p33Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: renBase,
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder:OtherAlias}/V3F',
              program: '${workspaceFolder:OtherAlias}/V3F/obj/App.elf',
              setupCommands: [{ text: 'keep-other' }],
            },
          ],
        })
      );
      const p33AliasRes = debugConfig.writeLaunchJsonEntry(
        p33Ws,
        { name: renBase, config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/V3F', program: '${workspaceFolder}/V3F/obj/App.elf' } },
        { workspaceFolders: [{ name: 'OtherAlias', path: path.join(SCRATCH, 'nonexistent-other-ws') }] }
      );
      const p33AliasDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(p33Ws, '.vscode', 'launch.json'), 'utf-8')));
      const p33AliasPreserved = p33AliasRes.replaced === false && p33AliasDoc.configurations.length === 2 && p33AliasDoc.configurations[0].setupCommands?.[0]?.text === 'keep-other';

      fs.writeFileSync(
        path.join(p33Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            {
              name: renBase,
              type: 'cppdbg',
              request: 'launch',
              cwd: '${workspaceFolder}/AppGhost',
              program: '${workspaceFolder}/AppGhost/obj/App.elf',
              setupCommands: [{ text: 'keep' }],
            },
          ],
        })
      );
      const p33GhostRes = debugConfig.writeLaunchJsonEntry(p33Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppNew', program: '${workspaceFolder}/AppNew/obj/App.elf' },
      });
      const p33GhostDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(p33Ws, '.vscode', 'launch.json'), 'utf-8')));
      const p33GhostPreserved = p33GhostRes.replaced === false && p33GhostDoc.configurations.length === 2 && p33GhostDoc.configurations[0].setupCommands?.[0]?.text === 'keep';

      // R22-P3-4: duplicate tagged names `[base(AppA live), '[AppB]'(live), '[AppB]'(stale)]`
      // must replace ONLY index 2 (stale), preserving live index 1!
      const p34Ws = path.join(SCRATCH, 'r22-p34-dup');
      fs.mkdirSync(path.join(p34Ws, '.vscode'), { recursive: true });
      fs.mkdirSync(path.join(p34Ws, 'AppA'), { recursive: true });
      fs.mkdirSync(path.join(p34Ws, 'AppB'), { recursive: true });
      fs.mkdirSync(path.join(p34Ws, 'AppC'), { recursive: true });
      fs.writeFileSync(
        path.join(p34Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/App.elf' },
            { name: `${renBase} [AppB]`, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppB', program: '${workspaceFolder}/AppB/obj/App.elf', miDebuggerPath: '/live' },
            { name: `${renBase} [AppB]`, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppGone', program: '${workspaceFolder}/AppGone/obj/App.elf', miDebuggerPath: '/stale' },
          ],
        })
      );
      const p34Res = debugConfig.writeLaunchJsonEntry(p34Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppC', program: '${workspaceFolder}/AppC/obj/App.elf' },
      });
      const p34Doc = JSON.parse(stripJsonc(fs.readFileSync(path.join(p34Ws, '.vscode', 'launch.json'), 'utf-8')));
      const p34ExactIdxOk =
        p34Res.replaced === true &&
        p34Doc.configurations.length === 3 &&
        p34Doc.configurations[1].miDebuggerPath === '/live' &&
        p34Doc.configurations[1].cwd === '${workspaceFolder}/AppB' &&
        p34Doc.configurations[2].name === `${renBase} [AppC]` &&
        p34Doc.configurations[2].cwd === '${workspaceFolder}/AppC';

      // R22-P3-5: stale base (AppA deleted) + stale `[AppB]` -> migrate `[AppB]` to `[AppC]` (keep tag identity!)
      const p35Ws = path.join(SCRATCH, 'r22-p35-both-stale');
      fs.mkdirSync(path.join(p35Ws, '.vscode'), { recursive: true });
      fs.mkdirSync(path.join(p35Ws, 'AppC'), { recursive: true });
      fs.writeFileSync(
        path.join(p35Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/App.elf' },
            { name: `${renBase} [AppB]`, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppB', program: '${workspaceFolder}/AppB/obj/App.elf' },
          ],
        })
      );
      const p35Res = debugConfig.writeLaunchJsonEntry(p35Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppC', program: '${workspaceFolder}/AppC/obj/App.elf' },
      });
      const p35Doc = JSON.parse(stripJsonc(fs.readFileSync(path.join(p35Ws, '.vscode', 'launch.json'), 'utf-8')));
      const p35Ok =
        p35Res.replaced === true &&
        p35Res.name === `${renBase} [AppC]` &&
        p35Doc.configurations.length === 2 &&
        p35Doc.configurations[1].name === `${renBase} [AppC]` &&
        p35Doc.configurations[1].cwd === '${workspaceFolder}/AppC';

      // R22-P3-6: workspace root project (`cwd: ${workspaceFolder}`, `program: .../obj/App.elf`) vs
      // literal `<ws>/obj` sub-project must NOT collide in `ownerKey`!
      const p36Ws = path.join(SCRATCH, 'r22-p36-obj-sub');
      fs.mkdirSync(path.join(p36Ws, 'obj'), { recursive: true });
      debugConfig.writeLaunchJsonEntry(p36Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}', program: '${workspaceFolder}/obj/App.elf' },
      });
      const p36SubRes = debugConfig.writeLaunchJsonEntry(p36Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/obj', program: '${workspaceFolder}/obj/obj/App.elf' },
      });
      const p36Doc = JSON.parse(stripJsonc(fs.readFileSync(path.join(p36Ws, '.vscode', 'launch.json'), 'utf-8')));
      const p36NoCollideOk =
        p36SubRes.replaced === false &&
        p36Doc.configurations.length === 2 &&
        p36Doc.configurations[0].cwd === '${workspaceFolder}' &&
        p36Doc.configurations[1].cwd === '${workspaceFolder}/obj';

      // R22-nit-3 & R22-nit-4: stale untagged duplicate when live base exists migrates index 1;
      // >=2 stale tagged entries migrate one in place instead of growing unboundedly.
      const n3Ws = path.join(SCRATCH, 'r22-nit34');
      fs.mkdirSync(path.join(n3Ws, '.vscode'), { recursive: true });
      fs.mkdirSync(path.join(n3Ws, 'AppA'), { recursive: true });
      fs.mkdirSync(path.join(n3Ws, 'AppC'), { recursive: true });
      fs.mkdirSync(path.join(n3Ws, 'AppD'), { recursive: true });
      fs.writeFileSync(
        path.join(n3Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/App.elf' },
            { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppGone', program: '${workspaceFolder}/AppGone/obj/App.elf' },
          ],
        })
      );
      const n3Res = debugConfig.writeLaunchJsonEntry(n3Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppC', program: '${workspaceFolder}/AppC/obj/App.elf' },
      });
      const n3Doc = JSON.parse(stripJsonc(fs.readFileSync(path.join(n3Ws, '.vscode', 'launch.json'), 'utf-8')));
      const nit3Ok = n3Res.replaced === true && n3Doc.configurations.length === 2 && n3Doc.configurations[0].cwd === '${workspaceFolder}/AppA' && n3Doc.configurations[1].name === `${renBase} [AppC]`;

      fs.writeFileSync(
        path.join(n3Ws, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/App.elf' },
            { name: `${renBase} [AppB]`, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppB', program: '${workspaceFolder}/AppB/obj/App.elf' },
            { name: `${renBase} [AppX]`, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppX', program: '${workspaceFolder}/AppX/obj/App.elf' },
          ],
        })
      );
      const n4Res = debugConfig.writeLaunchJsonEntry(n3Ws, {
        name: renBase,
        config: { name: renBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppD', program: '${workspaceFolder}/AppD/obj/App.elf' },
      });
      const n4Doc = JSON.parse(stripJsonc(fs.readFileSync(path.join(n3Ws, '.vscode', 'launch.json'), 'utf-8')));
      const nit4Ok = n4Res.replaced === true && n4Doc.configurations.length === 3 && n4Doc.configurations.some((c) => c.name === `${renBase} [AppD]`);

      check(
        'R21-P3-1..4 / R21-P3-12 / R21-nit-2 / R22-P3-3..6 / R22-nit-1..4: dual-core launch scoping, exact -f basename, root-vs-obj ownerKey, alias/custom protection, exact-index & multi-stale migration',
        r21P31Ok &&
          p32RejectWithPort &&
          p32RejectNoPort &&
          namedSingleOk &&
          !namedMultiOk &&
          namedExplicitMapOk &&
          namedReplaceRes.replaced === true &&
          namedReplaceCount === 1 &&
          wsRootVarOk &&
          dollarPathsOk &&
          customMateCfgOk &&
          dirRenameMigrated &&
          nit1RejectSubstr &&
          nit1RejectBak &&
          nit2FlatSiblingOk &&
          p33AliasPreserved &&
          p33GhostPreserved &&
          p34ExactIdxOk &&
          p35Ok &&
          p36NoCollideOk &&
          nit3Ok &&
          nit4Ok,
        JSON.stringify({
          r21P31Ok,
          p32RejectWithPort,
          p32RejectNoPort,
          namedSingleOk,
          namedMultiOk,
          namedExplicitMapOk,
          namedReplaceRes,
          namedReplaceCount,
          wsRootVarOk,
          dollarPathsOk,
          customMateCfgOk,
          dirRenameMigrated,
          nit1RejectSubstr,
          nit1RejectBak,
          nit2FlatSiblingOk,
          p33AliasPreserved,
          p33GhostPreserved,
          p34ExactIdxOk,
          p35Ok,
          p36NoCollideOk,
          nit3Ok,
          nit4Ok,
        })
      );
    }

    // (8) R21-P3-5 / R21-P3-6 / R21-P3-7 / R21-nit-3..7: linker expressions & GNU ld region names,
    //     1000 ms contention budget (catches 300 ms regression), non-blocking async persistence,
    //     live foreign PID -60s protection vs >5m reclaim, release rename guard, COPYFILE_EXCL fallback,
    //     old residual sweep, and write-side warnings.
    {
      // R21-nit-3 & R21-nit-4 & R22-P3-1 & R22-nit-19: shift/bitwise/ternary/octal expressions +
      // GNU ld special region name chars + comma-adjacent & leading-comma multi-region lines
      const shiftOk = memoryUsage.parseLinkerNumber('(1 << 20)') === 1048576;
      const ternT = memoryUsage.parseLinkerNumber('1 ? 256K : 128K') === 262144;
      const ternF = memoryUsage.parseLinkerNumber('0 ? 256K : 128K') === 131072;
      const bitOk =
        memoryUsage.parseLinkerNumber('(0x08000000 | 0x1000)') === 0x08001000 &&
        memoryUsage.parseLinkerNumber('(0x20001234 & ~0xFF)') === 0x20001200;
      const octalOk =
        memoryUsage.parseLinkerNumber('010') === 8 &&
        memoryUsage.parseLinkerNumber('064K') === 53248 &&
        memoryUsage.parseLinkerNumber('01024') === 532 &&
        memoryUsage.parseLinkerNumber('0') === 0 &&
        memoryUsage.parseLinkerNumber('08') === undefined;
      const ldCommaInline = memoryUsage.parseLinkerMemoryRegions(`
        MEMORY {
          FLASH (rx) : ORIGIN = 0x0, LENGTH = 1M,RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 64K
          ,SRAM2 (rwx) : ORIGIN = 0x20010000, LENGTH = 16K
        }
      `);
      const ldCommaOk =
        ldCommaInline.flashTotal === 1048576 &&
        ldCommaInline.ramTotal === (64 + 16) * 1024 &&
        ldCommaInline.regions.map((r) => r.name).join(',') === 'FLASH,RAM,SRAM2';
      const ldAdv = memoryUsage.parseLinkerMemoryRegions(`
        MEMORY {
          FLASH/0 (rx) : ORIGIN = (1 << 20), LENGTH = 1 ? 256K : 128K RAM:1 (rwx) : ORIGIN = 0x20000000, LENGTH = 64K
          SRAM=2 (rwx) : ORIGIN = 0x20010000, LENGTH = 16K
          RAM,3 (rwx) : ORIGIN = 0x20014000, LENGTH = 8K
          RAM~4[0]\\a (rwx) : ORIGIN = 0x20016000, LENGTH = 4K
          123BAD (rx) : ORIGIN = 0x0, LENGTH = 32K
        }
      `);
      const ldAdvNames = ldAdv.regions.map((r) => r.name);
      const ldAdvOk =
        shiftOk &&
        ternT &&
        ternF &&
        bitOk &&
        octalOk &&
        ldCommaOk &&
        ldAdv.flashTotal === 262144 &&
        ldAdv.regions.find((r) => r.name === 'FLASH/0')?.origin === 1048576 &&
        ldAdv.ramTotal === (64 + 16 + 8 + 4) * 1024 &&
        ['FLASH/0', 'RAM:1', 'SRAM=2', 'RAM,3', 'RAM~4[0]\\a'].every((n) => ldAdvNames.includes(n)) &&
        !ldAdvNames.includes('123BAD');

      const snap21 = path.join(SCRATCH, 'r21-mem-snaps.json');
      const lock21 = `${snap21}.lock`;
      const prevEnv21 = process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
      process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = snap21;
      const memP21 = require.resolve('../out/core/memoryUsage.js');
      delete require.cache[memP21];
      const m21 = require(memP21);
      const warns21 = [];
      m21.setMemorySnapshotWarnHandler((msg) => warns21.push(msg));
      const mkCp21 = (name) => {
        const d = path.join(SCRATCH, name);
        fs.mkdirSync(path.join(d, 'obj'), { recursive: true });
        return { projectRoot: d, projectName: name, configName: 'obj', artifactType: 'exe', artifactExtension: 'elf', outputPrefix: '', targetName: name, linkedFolders: new Map(), listOption: () => ({ values: [] }) };
      };
      const cp21A = mkCp21('R21MemA');
      const cp21B = mkCp21('R21MemB');
      const cp21C = mkCp21('R21MemC');

      try {
        // R22-P3-2: attach exit listener IMMEDIATELY after spawn (never after await)
        // and release mock locks via atomic rename->unlink to prevent Windows
        // delete-pending EPERM flakes and silent missed-exit hangs.
        const watchChildExit = (child) =>
          new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            const t = setTimeout(resolve, 5000);
            child.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          });
        // (a) R21-nit-7 (1000ms budget): child holds lock 550ms -> sync writer waits & merges BOTH keys (catches 300ms regression!)
        const holdScript = `
          const fs = require('fs');
          const snap = process.argv[1], lock = process.argv[2];
          fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: require('os').hostname(), nonce: 'child550', createdAt: Date.now() }));
          setTimeout(() => {
            fs.writeFileSync(snap, JSON.stringify({ 'child\\0obj': { text: 100, data: 10, bss: 20, flashUsed: 110, ramUsed: 30, updatedAt: Date.now() } }));
            const rel = lock + '.rel.' + process.pid + '.c550';
            try { fs.renameSync(lock, rel); try { fs.unlinkSync(rel); } catch {} } catch {}
          }, 550);
        `;
        const child550 = require('child_process').spawn(process.execPath, ['-e', holdScript, snap21, lock21], { stdio: 'ignore' });
        const child550Done = watchChildExit(child550);
        const waitLockStart = Date.now();
        while (!fs.existsSync(lock21) && Date.now() - waitLockStart < 2000) {}
        m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1000     100     200    1300     514 R21MemA.elf\n' });
        await child550Done;
        const budget1000Merged = Object.keys(JSON.parse(fs.readFileSync(snap21, 'utf-8'))).length === 2;

        // (b) R21-P3-6: measureBuildMemoryUsageAsync does NOT block the event loop during 450ms contention
        const holdAsyncScript = `
          const fs = require('fs');
          const lock = process.argv[1];
          fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: require('os').hostname(), nonce: 'child450', createdAt: Date.now() }));
          setTimeout(() => {
            const rel = lock + '.rel.' + process.pid + '.c450';
            try { fs.renameSync(lock, rel); try { fs.unlinkSync(rel); } catch {} } catch {}
          }, 450);
        `;
        const child450 = require('child_process').spawn(process.execPath, ['-e', holdAsyncScript, lock21], { stdio: 'ignore' });
        const child450Done = watchChildExit(child450);
        const waitLock2 = Date.now();
        while (!fs.existsSync(lock21) && Date.now() - waitLock2 < 2000) {}
        let asyncTicks = 0;
        const tickIv = setInterval(() => { asyncTicks++; }, 20);
        await m21.measureBuildMemoryUsageAsync({ cp: cp21B, buildOutputText: '   text    data     bss     dec     hex filename\n   2000     100     200    2300     8fc R21MemB.elf\n' });
        clearInterval(tickIv);
        await child450Done;
        const asyncNonBlockingOk = asyncTicks >= 5 && Object.keys(JSON.parse(fs.readFileSync(snap21, 'utf-8'))).length === 3;

        // (c) R21-nit-7 (-60s live foreign PID NOT stolen) + R21-P3-7 (timeout warns) + R21-P3-5 (>5m live PID reclaimed)
        //     + R22-nit-14 (existsSync guard before utimesSync)
        const sleeper21 = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { stdio: 'ignore' });
        let live60sProtected = false;
        let timeoutWarned = false;
        let live6mReclaimed = false;
        try {
          fs.writeFileSync(lock21, JSON.stringify({ pid: sleeper21.pid, host: os.hostname(), nonce: 'live-60s', createdAt: Date.now() - 60000 }));
          const t60 = new Date(Date.now() - 60000);
          fs.utimesSync(lock21, t60, t60);
          warns21.length = 0;
          await m21.measureBuildMemoryUsageAsync({ cp: cp21C, buildOutputText: '   text    data     bss     dec     hex filename\n   3000     100     200    3300     ce4 R21MemC.elf\n' });
          live60sProtected = fs.existsSync(lock21) && fs.readFileSync(lock21, 'utf-8').includes('live-60s');
          timeoutWarned = warns21.some((w) => w.includes('lock') && w.includes('timeout'));

          // Now age the SAME live PID lock to 6 minutes -> R21-P3-5 reclaims it!
          if (fs.existsSync(lock21)) {
            const t6m = new Date(Date.now() - 6 * 60 * 1000);
            fs.utimesSync(lock21, t6m, t6m);
            m21.clearMemorySnapshots();
            warns21.length = 0;
            const tStartReclaim = Date.now();
            await m21.measureBuildMemoryUsageAsync({ cp: cp21C, buildOutputText: '   text    data     bss     dec     hex filename\n   3100     100     200    3400     d48 R21MemC.elf\n' });
            // <900ms (not 400): full-measure async write + sweep measured 463 ms under
            // concurrent full-suite load; a non-reclaim timeout stays at the 1000 ms budget
            live6mReclaimed =
              Date.now() - tStartReclaim < 900 &&
              !fs.existsSync(lock21) &&
              warns21.some((w) => w.includes('reclaimed expired snapshot lock'));
          }
        } finally {
          try { sleeper21.kill(); } catch {}
          try { fs.unlinkSync(lock21); } catch {}
        }

        // (c2) R22-nit-12: verify lock payload records `host === os.hostname()`,
        //      and remote-host lock is protected at 10s but reclaimed at 40s!
        let payloadHasHost = false;
        const origWriteHost = fs.writeFileSync;
        fs.writeFileSync = function (f, data, enc) {
          if (typeof f === 'number' && typeof data === 'string' && data.includes('"nonce"') && data.includes('"host"')) {
            try {
              const p = JSON.parse(data);
              if (p.host === os.hostname()) payloadHasHost = true;
            } catch {}
          }
          return origWriteHost.call(this, f, data, enc);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1010     100     200    1310     51e R21MemA.elf\n' });
        } finally {
          fs.writeFileSync = origWriteHost;
        }
        fs.writeFileSync(lock21, JSON.stringify({ pid: process.pid, host: 'other-remote-host', nonce: 'rem-10s', createdAt: Date.now() - 10000 }));
        const t10 = new Date(Date.now() - 10000);
        fs.utimesSync(lock21, t10, t10);
        await m21.measureBuildMemoryUsageAsync({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1020     100     200    1320     528 R21MemA.elf\n' });
        const remote10sProtected = fs.existsSync(lock21) && fs.readFileSync(lock21, 'utf-8').includes('rem-10s');
        let remote40sReclaimed = false;
        if (fs.existsSync(lock21)) {
          fs.writeFileSync(lock21, JSON.stringify({ pid: process.pid, host: 'other-remote-host', nonce: 'rem-40s', createdAt: Date.now() - 40000 }));
          const t40 = new Date(Date.now() - 40000);
          fs.utimesSync(lock21, t40, t40);
          const tRemStart = Date.now();
          await m21.measureBuildMemoryUsageAsync({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1030     100     200    1330     532 R21MemA.elf\n' });
          remote40sReclaimed = Date.now() - tRemStart < 400 && !fs.existsSync(lock21);
        }
        try { fs.unlinkSync(lock21); } catch {}

        // (d) R21-nit-7 + R22-nit-12: release path nonce+inode+rename guard restores foreign lock
        //     AND outer inode mismatch (same nonce, different inode) skips rename!
        const origRenameRel = fs.renameSync;
        let relHookFired = false;
        fs.renameSync = function (oldP, newP) {
          if (!relHookFired && String(oldP) === lock21 && String(newP).includes('.rel.')) {
            relHookFired = true;
            fs.writeFileSync(lock21, JSON.stringify({ pid: process.pid + 12345, nonce: 'successor-lock', createdAt: Date.now() }));
          }
          return origRenameRel.call(this, oldP, newP);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1050     100     200    1350     546 R21MemA.elf\n' });
        } finally {
          fs.renameSync = origRenameRel;
        }
        const releasePreservedSuccessor =
          relHookFired &&
          fs.existsSync(lock21) &&
          fs.readFileSync(lock21, 'utf-8').includes('successor-lock');
        try { fs.unlinkSync(lock21); } catch {}

        // R22-nit-12: outer inode mismatch (same nonce, spoofed different `ino`) skips release rename!
        const origLstatIno = fs.lstatSync;
        const origRenIno = fs.renameSync;
        let inoSpoofed = false;
        let inoRenamed = false;
        fs.lstatSync = function (p) {
          const st = origLstatIno.call(this, p);
          if (!inoSpoofed && String(p) === lock21 && st.isFile()) {
            inoSpoofed = true;
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: (st.ino || 1) + 7777 });
          }
          return st;
        };
        fs.renameSync = function (oldP, newP) {
          if (String(oldP) === lock21 && String(newP).includes('.rel.')) inoRenamed = true;
          return origRenIno.call(this, oldP, newP);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1055     100     200    1355     54b R21MemA.elf\n' });
        } finally {
          fs.lstatSync = origLstatIno;
          fs.renameSync = origRenIno;
        }
        const releaseInodeChecked = inoSpoofed && !inoRenamed && fs.existsSync(lock21);
        try { fs.unlinkSync(lock21); } catch {}

        // (e) R21-nit-6 + R22-nit-12: restoreDisplacedLock non-hardlink fallback (linkSync EPERM):
        //     (e1) when lockPath is absent, COPYFILE_EXCL genuinely restores displaced live lock & removes parked;
        //     (e2) when lockPath is contested (even if lstatSync is tricked into returning ENOENT), COPYFILE_EXCL refuses overwrite!
        const sleeperFb = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 3000)'], { stdio: 'ignore' });
        const origLinkFb = fs.linkSync;
        const origRenFb = fs.renameSync;
        const origLstatFb = fs.lstatSync;
        let fbParked1 = '';
        let fbRestoredOk = false;
        let fbParked = '';
        let fbContended = false;
        try {
          // (e1) Uncontested recovery via COPYFILE_EXCL (lockPath absent after parking live-fb-B)
          fs.writeFileSync(lock21, JSON.stringify({ pid: 999998, nonce: 'dead-fb1', createdAt: Date.now() - 60000 }));
          fs.linkSync = function (src, dst) {
            if (String(dst) === lock21) {
              const e = new Error('EPERM');
              e.code = 'EPERM';
              throw e;
            }
            return origLinkFb.call(this, src, dst);
          };
          fs.renameSync = function (oldP, newP) {
            if (!fbParked1 && String(oldP) === lock21 && String(newP).includes('.reclaim.')) {
              fbParked1 = String(newP);
              fs.writeFileSync(lock21, JSON.stringify({ pid: sleeperFb.pid, nonce: 'live-fb-restore', createdAt: Date.now() }));
              return origRenFb.call(this, oldP, newP);
            }
            return origRenFb.call(this, oldP, newP);
          };
          await m21.measureBuildMemoryUsageAsync({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1058     100     200    1358     54e R21MemA.elf\n' });
          fbRestoredOk =
            Boolean(fbParked1) &&
            !fs.existsSync(fbParked1) &&
            fs.existsSync(lock21) &&
            fs.readFileSync(lock21, 'utf-8').includes('live-fb-restore');
          try { fs.unlinkSync(lock21); } catch {}
          try { if (fbParked1) fs.unlinkSync(fbParked1); } catch {}

          // (e2) Contended recovery with lstat race: even if lstatSync returns ENOENT while
          //      contender `live-fb-C` occupies `lockPath`, atomic COPYFILE_EXCL preserves `live-fb-C`!
          fs.writeFileSync(lock21, JSON.stringify({ pid: 999998, nonce: 'dead-fb', createdAt: Date.now() - 60000 }));
          let linkFailedForRace = false;
          fs.linkSync = function (src, dst) {
            if (String(dst) === lock21) {
              linkFailedForRace = true;
              const e = new Error('EPERM');
              e.code = 'EPERM';
              throw e;
            }
            return origLinkFb.call(this, src, dst);
          };
          fs.lstatSync = function (p) {
            if (linkFailedForRace && String(p) === lock21) {
              const e = new Error('ENOENT');
              e.code = 'ENOENT';
              throw e;
            }
            return origLstatFb.call(this, p);
          };
          fs.renameSync = function (oldP, newP) {
            if (!fbContended && String(oldP) === lock21 && String(newP).includes('.reclaim.')) {
              fbContended = true;
              fbParked = String(newP);
              fs.writeFileSync(lock21, JSON.stringify({ pid: sleeperFb.pid, nonce: 'live-fb-B', createdAt: Date.now() }));
              origRenFb.call(this, oldP, newP);
              fs.writeFileSync(lock21, JSON.stringify({ pid: sleeperFb.pid, nonce: 'live-fb-C', createdAt: Date.now() }));
              return;
            }
            return origRenFb.call(this, oldP, newP);
          };
          await m21.measureBuildMemoryUsageAsync({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1060     100     200    1360     550 R21MemA.elf\n' });
        } finally {
          fs.linkSync = origLinkFb;
          fs.renameSync = origRenFb;
          fs.lstatSync = origLstatFb;
          try { sleeperFb.kill(); } catch {}
        }
        const copyExclFallbackOk =
          fbRestoredOk &&
          fbContended &&
          fs.existsSync(lock21) &&
          fs.readFileSync(lock21, 'utf-8').includes('live-fb-C') &&
          Boolean(fbParked) &&
          fs.existsSync(fbParked) &&
          fs.readFileSync(fbParked, 'utf-8').includes('live-fb-B');
        try { fs.unlinkSync(lock21); } catch {}
        try { if (fbParked) fs.unlinkSync(fbParked); } catch {}

        // (e3) R22-nit-17 (release rename/unlink failure warnings) + R22-nit-18 (transient openSync EPERM retry)
        const origRenWarn = fs.renameSync;
        const origUnlinkWarn = fs.unlinkSync;
        const origOpenRetry = fs.openSync;
        warns21.length = 0;
        m21.clearMemorySnapshots();
        let relRenThrew = false;
        fs.renameSync = function (oldP, newP) {
          if (!relRenThrew && String(oldP) === lock21 && String(newP).includes('.rel.')) {
            relRenThrew = true;
            const e = new Error('EPERM');
            e.code = 'EPERM';
            throw e;
          }
          return origRenWarn.call(this, oldP, newP);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1062     100     200    1362     552 R21MemA.elf\n' });
        } finally {
          fs.renameSync = origRenWarn;
        }
        const relRenameWarned = relRenThrew && warns21.some((w) => w.includes('failed to release snapshot lock'));
        try { fs.unlinkSync(lock21); } catch {}

        warns21.length = 0;
        m21.clearMemorySnapshots();
        let relUnlinkThrew = false;
        let relParkedLeak = '';
        fs.unlinkSync = function (p) {
          if (!relUnlinkThrew && String(p).startsWith(lock21 + '.rel.')) {
            relUnlinkThrew = true;
            relParkedLeak = String(p);
            const e = new Error('EBUSY');
            e.code = 'EBUSY';
            throw e;
          }
          return origUnlinkWarn.call(this, p);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1064     100     200    1364     554 R21MemA.elf\n' });
        } finally {
          fs.unlinkSync = origUnlinkWarn;
        }
        const relUnlinkWarned = relUnlinkThrew && warns21.some((w) => w.includes('failed to clean up parked snapshot lock'));
        try { if (relParkedLeak) fs.unlinkSync(relParkedLeak); } catch {}

        warns21.length = 0;
        m21.clearMemorySnapshots();
        let openEpermCount = 0;
        fs.openSync = function (p, flags, mode) {
          if (String(p) === lock21 && flags === 'wx' && openEpermCount === 0) {
            openEpermCount++;
            const e = new Error('EPERM');
            e.code = 'EPERM';
            throw e;
          }
          return origOpenRetry.call(this, p, flags, mode);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1066     100     200    1366     556 R21MemA.elf\n' });
        } finally {
          fs.openSync = origOpenRetry;
        }
        const transientEpermRecovered = openEpermCount === 1 && warns21.length === 0;

        // (f) R21-nit-5: old (>24h) `.reclaim.*` residuals swept after successful write, fresh ones preserved
        const oldResFile = `${lock21}.reclaim.123.deadbeef`;
        const freshResFile = `${lock21}.rel.123.cafebabe`;
        fs.writeFileSync(oldResFile, 'old');
        fs.writeFileSync(freshResFile, 'fresh');
        const tOld25h = new Date(Date.now() - 25 * 60 * 60 * 1000);
        fs.utimesSync(oldResFile, tOld25h, tOld25h);
        m21.clearMemorySnapshots();
        m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1070     100     200    1370     55a R21MemA.elf\n' });
        const sweepOk = !fs.existsSync(oldResFile) && fs.existsSync(freshResFile);
        try { fs.unlinkSync(freshResFile); } catch {}

        // (g) R21-P3-7: write-side warnings on lock-dir abort, mkdir ENOTDIR, and tmp rename EPERM
        warns21.length = 0;
        m21.clearMemorySnapshots();
        fs.mkdirSync(lock21, { recursive: true });
        m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1080     100     200    1380     564 R21MemA.elf\n' });
        const lockDirWarned = warns21.some((w) => w.includes('abort'));
        fs.rmSync(lock21, { recursive: true, force: true });

        const origRenPerm = fs.renameSync;
        warns21.length = 0;
        m21.clearMemorySnapshots();
        fs.renameSync = function (oldP, newP) {
          if (String(newP) === snap21) {
            const e = new Error('EPERM');
            e.code = 'EPERM';
            throw e;
          }
          return origRenPerm.call(this, oldP, newP);
        };
        try {
          m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1090     100     200    1390     56e R21MemA.elf\n' });
        } finally {
          fs.renameSync = origRenPerm;
        }
        const renameErrWarned = warns21.some((w) => w.includes('failed to write'));

        const fileParent = path.join(SCRATCH, 'r21-file-parent');
        fs.writeFileSync(fileParent, 'not-a-dir');
        process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = path.join(fileParent, 'sub', 'snaps.json');
        warns21.length = 0;
        m21.clearMemorySnapshots();
        m21.measureBuildMemoryUsage({ cp: cp21A, buildOutputText: '   text    data     bss     dec     hex filename\n   1100     100     200    1400     578 R21MemA.elf\n' });
        const mkdirErrWarned = warns21.some((w) => w.includes('failed to create directory') || w.includes('non-regular'));

        check(
          'R21-P3-5..7 / R21-nit-3..7 / R22-P3-1..2 / R22-nit-12,14,17..19: linker comma/octal/ld-names, 1000ms budget, async persist, host/inode/COPYFILE_EXCL guards, release & transient-EPERM resilience',
          ldAdvOk &&
            budget1000Merged &&
            asyncNonBlockingOk &&
            live60sProtected &&
            timeoutWarned &&
            live6mReclaimed &&
            payloadHasHost &&
            remote10sProtected &&
            remote40sReclaimed &&
            releasePreservedSuccessor &&
            releaseInodeChecked &&
            copyExclFallbackOk &&
            relRenameWarned &&
            relUnlinkWarned &&
            transientEpermRecovered &&
            sweepOk &&
            lockDirWarned &&
            renameErrWarned &&
            mkdirErrWarned,
          JSON.stringify({
            ldAdvOk,
            octalOk,
            ldCommaOk,
            budget1000Merged,
            asyncTicks,
            asyncNonBlockingOk,
            live60sProtected,
            timeoutWarned,
            live6mReclaimed,
            payloadHasHost,
            remote10sProtected,
            remote40sReclaimed,
            releasePreservedSuccessor,
            releaseInodeChecked,
            fbRestoredOk,
            copyExclFallbackOk,
            relRenameWarned,
            relUnlinkWarned,
            transientEpermRecovered,
            sweepOk,
            lockDirWarned,
            renameErrWarned,
            mkdirErrWarned,
          })
        );
      } finally {
        m21.setMemorySnapshotWarnHandler(undefined);
        if (prevEnv21 === undefined) delete process.env['MRVC_MEMORY_SNAPSHOT_PATH'];
        else process.env['MRVC_MEMORY_SNAPSHOT_PATH'] = prevEnv21;
        delete require.cache[memP21];
      }
    }

    // (9) R21-nit-1 / R21-P3-13 / R21-nit-9 / R21-nit-16: zh-cn flash.ts mcuId=10001 localized,
    //     AND extension powerOffResetInner slot-0 CH375 guard driven directly on legacy single-probe
    //     `guardDeviceName` (zh-cn messages with no "before download", matched0, drift 0->1 promotion, missing fail-closed).
    {
      const flDir21 = path.join(SCRATCH, 'r21-fl-pow');
      const sdk21 = path.join(SCRATCH, 'r21-sdk');
      const v307D = path.join(sdk21, 'components', 'WCH', 'SDK', 'default', 'RISC-V', 'CH32V307', 'NoneOS');
      fs.mkdirSync(path.join(flDir21, 'obj'), { recursive: true });
      fs.mkdirSync(v307D, { recursive: true });
      fs.writeFileSync(path.join(v307D, 'CH32V307VCT6.zip'), '');
      fs.writeFileSync(path.join(v307D, 'CH32V307-flash.json'), JSON.stringify({ type: 'CH32V30x', id: 6, flash_address: '0x08000000' }));
      fs.writeFileSync(path.join(flDir21, 'obj', 'CH32V307VCT6.hex'), ':0400000001020304F2\n:00000001FF\n');
      fs.writeFileSync(path.join(flDir21, '.template'), 'Address=0x08000000\nTarget Path=obj/CH32V307VCT6.hex\n');
      const fakeOcd21 = path.join(sdk21, 'openocd.exe');
      const fakeCfg21 = path.join(sdk21, 'wch-riscv.cfg');
      fs.writeFileSync(fakeOcd21, '');
      fs.writeFileSync(fakeCfg21, '');

      const i18n21 = require('../out/core/i18n.js');
      const prevLang21 = i18n21.getLanguage();
      i18n21.setLanguage('zh-cn');
      const flErr21 = [];
      const powErr21 = [];
      const nativePowCalls21 = [];
      const nativeFlCalls21 = [];
      const sdiOpCalls21 = [];
      let ocdFlTasks21 = 0;
      let ocdPowTasks21 = 0;
      let powPreMode = 'missing';
      let flTargetMode = 'native-err10001';
      let flPreMode = 'err10001';
      const origL21 = Module._load;
      const flM21 = require.resolve('../out/vscode/flash.js');
      const pcM21 = require.resolve('../out/vscode/powerCycle.js');
      const realWl21 = require('../out/core/wlink.js');
      const realWd21 = require('../out/core/wlinkDevices.js');
      const realLk21 = require('../out/core/linkLock.js');
      delete require.cache[flM21];
      delete require.cache[pcM21];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') {
          return {
            Uri: { file: (f) => ({ fsPath: f }) },
            Task: class { constructor(d, sc, n, s, e) { this.definition = d; this.scope = sc; this.name = n; this.source = s; this.execution = e; } },
            TaskScope: { Workspace: 2 },
            ShellExecution: class { constructor(c, a) { this.c = c; this.a = a; } },
            ProcessExecution: class { constructor(c, a, o) { this.c = c; this.a = a; this.o = o; } },
            CustomExecution: undefined,
            EventEmitter: undefined,
            TaskRevealKind: { Always: 1, Silent: 2 },
            TaskPanelKind: { Shared: 1 },
            ProgressLocation: { Notification: 15 },
            workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
            window: {
              showErrorMessage: (m) => {
                const s = String(m);
                flErr21.push(s);
                powErr21.push(s);
                return Promise.resolve(undefined);
              },
              showWarningMessage: () => Promise.resolve(undefined),
              showInformationMessage: () => Promise.resolve(undefined),
              withProgress: async (_o, fn) => fn({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }),
            },
            tasks: { executeTask: async () => ({ terminate: () => {} }) },
          };
        }
        if (req === './projects') return { getInstall: () => ({ kind: 'ide', root: sdk21, resourcesDir: sdk21, components: path.join(sdk21, 'components', 'WCH'), openocdExe: fakeOcd21, openocdCfg: fakeCfg21 }), msg: (e) => String(e) };
        if (req === './tasks') return { anyBuildActive: () => false, beginExternalBuild: () => () => {} };
        if (req === './taskRunner') return {
          waitTaskProcess: async () => { ocdPowTasks21++; return 0; },
          registerCustomTaskRun: () => ({ id: 't', promise: Promise.resolve(0), dispose: () => {} }),
        };
        if (req === './powerCycle' && parent && parent.filename && parent.filename.endsWith('flash.js')) {
          return {
            describeLinkLockFailure: () => ({ isBusy: false, message: '' }),
            executeFlashTask: async () => { ocdFlTasks21++; return 0; },
            linkOpActive: () => false,
            powerLinkUnsupportedNotice: () => undefined,
            powerOffBeforeDownload: async () => true,
            resolveOpenocd: () => fakeOcd21,
            restorePowerAfterCancel: async () => {},
            runLinkOperation: async (fn) => fn(),
            selectBoardCfg: () => fakeCfg21,
            tokenToAbortSignal: () => ({ signal: undefined, dispose: () => {} }),
          };
        }
        if (req === './wlinkPicker') return {
          promptDapSwitch: async () => false,
          resolveLinkForOperation: async (_inst, _proj) => ({
            ok: true,
            target: parent && parent.filename && parent.filename.endsWith('flash.js')
              ? flTargetMode === 'legacy-guard'
                ? { multiActive: false, guardDeviceName: '\\\\?\\usb#leg0' }
                : { linkIndex: 1, useNativeDll: true, multiActive: true, deviceId: 'sn:FL21', device: { deviceId: 'sn:FL21', index: 1, label: '#1' }, connectedCount: 2 }
              : { multiActive: false, guardDeviceName: '\\\\?\\usb#leg0' },
          }),
          toResolvedLinkTarget: (x) => x,
        };
        if (req === '../core/linkLock') return { ...realLk21, tryAcquireLinkLock: () => ({ acquired: true, handle: { release: () => {} } }) };
        if (req === '../core/wlinkDevices') return { ...realWd21, resolveWchLinkDll: () => ({ dir: sdk21, dllName: 'WCHLinkDll64.dll' }) };
        if (req === '../core/flash') {
          const rf = origL21.call(this, req, parent, isMain);
          return {
            ...rf,
            parsePowerLog: () => ({ ok: true }),
          };
        }
        if (req === '../core/wlink') {
          return {
            ...realWl21,
            runWlinkPreflight: async () => {
              if (parent && parent.filename && parent.filename.endsWith('flash.js')) {
                if (flPreMode === 'matched0') return { firmware: { state: 'up-to-date', linkId: 2 }, initState: 'ok', mcuId: 6, slotStatus: 'matched', matchedIndex: 0, touchedBus: false };
                if (flPreMode === 'missing') return { firmware: { state: 'error', error: 'probe gone' }, initState: 'failed', slotStatus: 'missing' };
                if (flPreMode === 'lookup-error') return { firmware: { state: 'error', error: 'ch375 err' }, initState: 'failed', slotStatus: 'lookup-error' };
                if (flPreMode === 'drift1') return { firmware: { state: 'up-to-date', linkId: 2 }, initState: 'ok', mcuId: 6, slotStatus: 'matched', matchedIndex: 1, touchedBus: false };
                if (flPreMode === 'unavail') return { firmware: { state: 'error', error: 'missing wcfg' }, initState: 'missing-wcfg', preflightUnavailable: true };
                return { firmware: { state: 'up-to-date' }, initState: 'ok', mcuId: 10001, slotStatus: 'matched', matchedIndex: 1, touchedBus: false };
              }
              if (powPreMode === 'missing') return { firmware: { state: 'error' }, initState: 'failed', slotStatus: 'missing' };
              if (powPreMode === 'timeout') return { firmware: { state: 'error', error: 'bridge timeout' }, initState: 'failed' };
              if (powPreMode === 'matched0') return { firmware: { state: 'up-to-date', linkId: 2, linkName: 'WCH-LinkE' }, initState: 'ok', slotStatus: 'matched', matchedIndex: 0 };
              return { firmware: { state: 'up-to-date', linkId: 2, linkName: 'WCH-LinkE' }, initState: 'ok', slotStatus: 'matched', matchedIndex: 1 };
            },
            runWlinkFlash: async (_inst, opts) => {
              nativeFlCalls21.push({ linkIndex: opts.linkIndex, expectedDeviceName: opts.expectedDeviceName, chipId: opts.chipId });
              return { ok: true, code: 0 };
            },
            runWlinkOp: async (_inst, op, opts) => {
              if (op === 'sdiPrint') sdiOpCalls21.push({ expectedDeviceName: opts.expectedDeviceName, wchLinkDll: opts.wchLinkDll, linkIndex: opts.linkIndex });
              return { ok: true, result: 0 };
            },
            runWlinkPower: async (_inst, opts) => {
              nativePowCalls21.push({ state: opts.state, linkIndex: opts.linkIndex, expectedDeviceName: opts.expectedDeviceName });
              return { ok: true, code: 0 };
            },
          };
        }
        return origL21.call(this, req, parent, isMain);
      };
      try {
        const fakeP21 = {
          root: flDir21,
          projectName: 'P21',
          hexPath: path.join(flDir21, 'obj', 'CH32V307VCT6.hex'),
          buildDir: path.join(flDir21, 'obj'),
          cproject: { configName: 'obj', artifactType: 'exe', artifactExtension: 'hex', outputPrefix: '', targetName: 'CH32V307VCT6', linkedFolders: new Map() },
          template: { values: { Address: '0x08000000', 'Target Path': 'obj/CH32V307VCT6.hex' } },
          toolchain: () => undefined,
          reload() {},
        };
        const fakeStore21 = { active: fakeP21, all: [fakeP21], setActive() {} };
        const { downloadProject } = require(flM21);
        await downloadProject(fakeStore21, fakeP21);
        const flash10001ZhOk =
          flErr21.some((m) => m.includes('目标芯片未连接')) &&
          !flErr21.some((m) => /target MCU not connected/i.test(m));

        const { powerOffResetCmd } = require(pcM21);
        // 1. missing -> localized Chinese, 0 power calls
        powErr21.length = 0;
        nativePowCalls21.length = 0;
        ocdPowTasks21 = 0;
        powPreMode = 'missing';
        await powerOffResetCmd(fakeStore21, { project: fakeP21 });
        const powMissZhOk =
          powErr21.some((m) => m.includes('目标 WCH-Link 已不在预期设备路径')) &&
          !powErr21.some((m) => /before download/i.test(m)) &&
          nativePowCalls21.length === 0 &&
          ocdPowTasks21 === 0;

        // 2. verify-failed (timeout) -> localized Chinese "掉电复位前", NO "before download"
        powErr21.length = 0;
        powPreMode = 'timeout';
        await powerOffResetCmd(fakeStore21, { project: fakeP21 });
        const powTimeoutZhOk =
          powErr21.some((m) => m.includes('掉电复位前无法校验') && m.includes('bridge timeout')) &&
          !powErr21.some((m) => /before download/i.test(m));

        // 3. matched0 -> stays OpenOCD (0 native calls, 2 OpenOCD passes)
        powErr21.length = 0;
        nativePowCalls21.length = 0;
        ocdPowTasks21 = 0;
        powPreMode = 'matched0';
        await powerOffResetCmd(fakeStore21, { project: fakeP21 });
        const powMatched0Ok = nativePowCalls21.length === 0 && ocdPowTasks21 === 2;

        // 4. drift 0->1 -> promotes to native DLL with linkIndex=1 and expectedDeviceName='\\\\?\\usb#leg0'
        powErr21.length = 0;
        nativePowCalls21.length = 0;
        ocdPowTasks21 = 0;
        powPreMode = 'drift1';
        await powerOffResetCmd(fakeStore21, { project: fakeP21 });
        const powDrift1Ok =
          ocdPowTasks21 === 0 &&
          nativePowCalls21.length === 2 &&
          nativePowCalls21.every((c) => c.linkIndex === 1 && c.expectedDeviceName === '\\\\?\\usb#leg0');

        // R22-nit-11: end-to-end downloadProject legacy guardDeviceName matrix (matched0+sdiPrint,
        // missing, lookup-error, drift 0->1 native promotion, preflightUnavailable passthrough)
        flTargetMode = 'legacy-guard';
        let flLegMatchedSdiOk = true;
        let flLegMissingOk = true;
        let flLegLookupOk = true;
        let flLegDrift1Ok = true;
        let flLegUnavailOk = true;
        if (process.platform === 'win32') {
          fakeP21.template.values['SDIPrintf'] = 'true';
          flErr21.length = 0; ocdFlTasks21 = 0; nativeFlCalls21.length = 0; sdiOpCalls21.length = 0;
          flPreMode = 'matched0';
          await downloadProject(fakeStore21, fakeP21);
          flLegMatchedSdiOk =
            ocdFlTasks21 === 1 &&
            nativeFlCalls21.length === 0 &&
            sdiOpCalls21.length === 1 &&
            sdiOpCalls21[0].expectedDeviceName === '\\\\?\\usb#leg0' &&
            sdiOpCalls21[0].wchLinkDll?.dllName === 'WCHLinkDll64.dll';

          delete fakeP21.template.values['SDIPrintf'];
          flErr21.length = 0; ocdFlTasks21 = 0; nativeFlCalls21.length = 0;
          flPreMode = 'missing';
          await downloadProject(fakeStore21, fakeP21);
          flLegMissingOk = ocdFlTasks21 === 0 && nativeFlCalls21.length === 0 && flErr21.some((m) => m.includes('目标 WCH-Link 已不在预期设备路径'));

          flErr21.length = 0; ocdFlTasks21 = 0; nativeFlCalls21.length = 0;
          flPreMode = 'lookup-error';
          await downloadProject(fakeStore21, fakeP21);
          flLegLookupOk = ocdFlTasks21 === 0 && nativeFlCalls21.length === 0 && flErr21.some((m) => m.includes('ch375 err'));

          flErr21.length = 0; ocdFlTasks21 = 0; nativeFlCalls21.length = 0;
          flPreMode = 'drift1';
          await downloadProject(fakeStore21, fakeP21);
          flLegDrift1Ok =
            ocdFlTasks21 === 0 &&
            nativeFlCalls21.length === 1 &&
            nativeFlCalls21[0].linkIndex === 1 &&
            nativeFlCalls21[0].expectedDeviceName === '\\\\?\\usb#leg0';

          flErr21.length = 0; ocdFlTasks21 = 0; nativeFlCalls21.length = 0;
          flPreMode = 'unavail';
          await downloadProject(fakeStore21, fakeP21);
          flLegUnavailOk = ocdFlTasks21 === 1 && nativeFlCalls21.length === 0;
        }

        check(
          'R21-nit-1 / R21-P3-13 / R21-nit-9 / R21-nit-16 / R22-nit-11: zh-cn mcuId=10001 localized; powerOffResetInner & downloadProject enforce legacy guardDeviceName + sdiPrint forwarding',
          flash10001ZhOk &&
            powMissZhOk &&
            powTimeoutZhOk &&
            powMatched0Ok &&
            powDrift1Ok &&
            flLegMatchedSdiOk &&
            flLegMissingOk &&
            flLegLookupOk &&
            flLegDrift1Ok &&
            flLegUnavailOk,
          JSON.stringify({
            flash10001ZhOk,
            powMissZhOk,
            powTimeoutZhOk,
            powMatched0Ok,
            powDrift1Ok,
            flLegMatchedSdiOk,
            flLegMissingOk,
            flLegLookupOk,
            flLegDrift1Ok,
            flLegUnavailOk,
            sdiOpCalls21,
            nativeFlCalls21,
          })
        );
      } finally {
        Module._load = origL21;
        i18n21.setLanguage(prevLang21);
        delete require.cache[flM21];
        delete require.cache[pcM21];
      }
    }

    // (10) R21-nit-15 / R21-nit-18: revival watcher deduplicates openProjectFailed error toast on
    //      repeated broken `.cproject` events AND auto-cleans after bounded orphan TTL when only `.project` is deleted.
    {
      const revDir21 = path.join(SCRATCH, 'r21-revival');
      fs.mkdirSync(revDir21, { recursive: true });
      fs.writeFileSync(path.join(revDir21, 'Rev21.wvproj'), '<project/>');
      fs.writeFileSync(path.join(revDir21, '.project'), '<?xml version="1.0"?><projectDescription><name>Rev21</name></projectDescription>');
      const validCp21 =
        '<?xml version="1.0"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="${ProjName}"><folderInfo><toolChain/></folderInfo><sourceEntries><entry flags="VALUE_WORKSPACE_PATH" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cconfiguration></storageModule></cproject>';
      fs.writeFileSync(path.join(revDir21, '.cproject'), validCp21);

      const createdWatchers21 = [];
      const revErrors21 = [];
      const origLR21 = Module._load;
      const projM21 = require.resolve('../out/vscode/projects.js');
      delete require.cache[projM21];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') {
          return {
            Uri: { file: (f) => ({ fsPath: f }) },
            EventEmitter: class { constructor() { this.event = () => ({ dispose: () => {} }); } fire() {} dispose() {} },
            RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
            workspace: {
              workspaceFolders: [{ uri: { fsPath: revDir21 } }],
              getConfiguration: () => ({ get: (_k, d) => d }),
              createFileSystemWatcher: (pat) => {
                const w = { pat, disposed: false, _c: [], _h: [], _d: [], onDidCreate: (f) => { w._c.push(f); return { dispose: () => {} }; }, onDidChange: (f) => { w._h.push(f); return { dispose: () => {} }; }, onDidDelete: (f) => { w._d.push(f); return { dispose: () => {} }; }, dispose: () => { w.disposed = true; } };
                createdWatchers21.push(w);
                return w;
              },
            },
            window: {
              showErrorMessage: (m) => { revErrors21.push(String(m)); return Promise.resolve(undefined); },
              showWarningMessage: () => Promise.resolve(undefined),
              showInformationMessage: () => Promise.resolve(undefined),
            },
          };
        }
        return origLR21.call(this, req, parent, isMain);
      };
      try {
        const { ProjectStore } = require(projM21);
        const prevTtl = ProjectStore.revivalOrphanTtlMs;
        ProjectStore.revivalOrphanTtlMs = 80;
        const st21 = new ProjectStore({ workspaceState: { get: () => undefined, update: async () => {} } });
        try {
          st21.add(revDir21);
          // Remove .wvproj to arm revival watcher
          fs.unlinkSync(path.join(revDir21, 'Rev21.wvproj'));
          const projWatcher = createdWatchers21.find((w) => String(w.pat?.pattern || '').includes('.wvproj'));
          for (const cb of projWatcher._d) cb({ fsPath: path.join(revDir21, 'Rev21.wvproj') });
          await new Promise((r) => setTimeout(r, 220));
          const revWatcher = createdWatchers21.find((w) => String(w.pat?.pattern || '') === '{*.wvproj,.project,.cproject}');
          // Restore .wvproj but write broken .cproject -> fire 3 events -> toast ONLY ONCE (R21-nit-18)
          fs.writeFileSync(path.join(revDir21, 'Rev21.wvproj'), '<project/>');
          fs.writeFileSync(path.join(revDir21, '.cproject'), '<cproject/>');
          revErrors21.length = 0;
          for (let i = 0; i < 3; i++) {
            for (const cb of revWatcher._h) cb({ fsPath: path.join(revDir21, '.cproject') });
          }
          const dedupedToastOnce = revErrors21.length === 1 && !revWatcher.disposed;
          // Now delete ONLY .project (leaving .cproject + root) AND fire onDidChange during
          // both the 500ms debounce AND the 80ms TTL window (R22-nit-5: events on illegal root
          // must NOT cancel dropTimer/abandonTimer!)
          fs.unlinkSync(path.join(revDir21, '.project'));
          for (const cb of revWatcher._d) cb({ fsPath: path.join(revDir21, '.project') });
          await new Promise((r) => setTimeout(r, 120));
          for (const cb of revWatcher._h) cb({ fsPath: path.join(revDir21, '.cproject') });
          await new Promise((r) => setTimeout(r, 405));
          const aliveAfterDebounce = !revWatcher.disposed;
          // Fire another change while abandonTimer is armed -> must STILL clean up!
          for (const cb of revWatcher._h) cb({ fsPath: path.join(revDir21, '.cproject') });
          await new Promise((r) => setTimeout(r, 150));
          const cleanedAfterTtl = revWatcher.disposed === true;

          // R22-nit-5: direct single-companion deletion from an active loaded project (no further
          // delete events on the newly created revival watcher) must ALSO arm TTL and dispose!
          fs.writeFileSync(path.join(revDir21, '.project'), '<?xml version="1.0"?><projectDescription><name>Rev21</name></projectDescription>');
          fs.writeFileSync(path.join(revDir21, '.cproject'), validCp21);
          createdWatchers21.length = 0;
          st21.add(revDir21);
          const activeProjW = createdWatchers21.find((w) => String(w.pat?.pattern || '').includes('.wvproj'));
          fs.unlinkSync(path.join(revDir21, '.project'));
          for (const cb of activeProjW._d) cb({ fsPath: path.join(revDir21, '.project') });
          const directRevW = createdWatchers21.find((w) => String(w.pat?.pattern || '') === '{*.wvproj,.project,.cproject}');
          await new Promise((r) => setTimeout(r, 700));
          const directDeleteCleaned = Boolean(directRevW && directRevW.disposed === true);

          check(
            'R21-nit-15 / R21-nit-18 / R22-nit-5: revival watcher deduplicates toasts, preserves TTL across change events, and cleans up direct single-companion orphan',
            dedupedToastOnce && aliveAfterDebounce && cleanedAfterTtl && directDeleteCleaned,
            JSON.stringify({ revErrorsCount: revErrors21.length, dedupedToastOnce, aliveAfterDebounce, cleanedAfterTtl, directDeleteCleaned })
          );
        } finally {
          ProjectStore.revivalOrphanTtlMs = prevTtl;
          st21.dispose();
        }
      } finally {
        Module._load = origLR21;
        delete require.cache[projM21];
      }
    }

    // ---- 2027-01-01 review regression suite (P2-1, P3-2, P3-3, P3-4) ----
    // (11) P2-1: buildPsScript & buildPsFirmwareCheckScript emit CH375GetDeviceName &
    //      CH375SetTimeoutEx with valid PS 5.1 AST; powerOffResetCmd on linkIndex=1 runs
    //      runWlinkPreflight (0 checkWCHLinkFirmware), waits >=90ms on touchedBus, and re-targets 1->0!
    {
      const fakeComm27 = {
        dir: path.join(SCRATCH, 'p21-comm'),
        mcuDll: path.join(SCRATCH, 'p21-comm', 'McuCompilerDll.dll'),
        usbDll: path.join(SCRATCH, 'p21-comm', 'WCHLinkDll64.dll'),
      };
      fs.mkdirSync(fakeComm27.dir, { recursive: true });
      fs.writeFileSync(fakeComm27.mcuDll, '');
      const fakeWcfg27 = path.join(SCRATCH, 'p21-comm', 'wchlink.wcfg');
      fs.writeFileSync(fakeWcfg27, '');

      const opClearPs = wlink.buildPsScript(fakeComm27, 'clearCodeFlash', {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        eraseMode: 0,
        linkIndex: 1,
        expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010#1',
      });
      const opSdiPs = wlink.buildPsScript(fakeComm27, 'sdiPrint', {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        flashAddress: 0x08000000,
        flashPath: path.join(SCRATCH, 'p21-comm', 'a.hex'),
        linkIndex: 1,
        expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010#1',
      });
      const opMcuPs = wlink.buildPsScript(fakeComm27, 'queryMcuId', {
        chipId: 6,
        clkSpeed: 1,
        dbgMode: 0,
        wcfgPath: fakeWcfg27,
        linkIndex: 1,
        expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010#1',
      });
      const custom32Dir = path.join(SCRATCH, 'p21-wch32');
      fs.mkdirSync(custom32Dir, { recursive: true });
      const fwPs = wlink.buildPsFirmwareCheckScript(fakeComm27, fakeWcfg27, 1, { dir: custom32Dir, dllName: 'WCHLinkDll.dll' });
      const preNoWcfgPs = wlink.buildPsPreflightScript(fakeComm27, undefined, {
        linkIndex: 1,
        expectedDeviceName: '\\\\?\\usb#vid_1a86&pid_8010#1',
        wchLinkDll: { dir: custom32Dir, dllName: 'WCHLinkDll.dll' },
      });
      // R22-nit-13: strip the C# `public static class McuLink { ... }` declaration block
      // (`$code = @' ... '@;`) so assertions verify actual runtime `[McuLink]::CH375SetTimeoutEx`
      // CALLS inside the PowerShell execution body rather than matching the DllImport declaration alone!
      const stripCsDecl = (ps) => {
        const endMark = ps.indexOf("'@;");
        return endMark >= 0 ? ps.slice(endMark + 3) : ps;
      };
      const hasRuntimeTimeoutCall = (ps) => {
        const body = stripCsDecl(ps);
        return body.includes('[McuLink]::CH375SetTimeoutEx(');
      };
      // A1 follow-up: slot verification must FAIL CLOSED — both the lookup-error
      // catch branch and the missing branch must throw before SetLinkIndex/OpenDevice
      const slotFailClosed = (ps) => {
        const body = stripCsDecl(ps);
        const miss = body.indexOf("$r.slotStatus = 'missing';");
        const look = body.indexOf("$r.slotStatus = 'lookup-error';");
        const firstSet = body.indexOf('SetLinkIndex($idx)');
        const missThrow = body.indexOf('throw $r.error', miss);
        const lookThrow = body.indexOf('throw $r.error', look);
        return (
          miss >= 0 &&
          look >= 0 &&
          firstSet > 0 &&
          missThrow > miss &&
          lookThrow > look &&
          missThrow < firstSet &&
          lookThrow < firstSet
        );
      };
      const scriptsHaveGuards =
        stripCsDecl(opClearPs).includes('CH375GetDeviceName') &&
        hasRuntimeTimeoutCall(opClearPs) &&
        stripCsDecl(opClearPs).includes('OpenDevice() -eq 0') &&
        stripCsDecl(opClearPs).includes('Start-Sleep -Milliseconds 50') &&
        stripCsDecl(opClearPs).includes('SetLinkIndex($idx)') &&
        slotFailClosed(opClearPs) &&
        stripCsDecl(opSdiPs).includes('CH375GetDeviceName') &&
        hasRuntimeTimeoutCall(opSdiPs) &&
        slotFailClosed(opSdiPs) &&
        stripCsDecl(opMcuPs).includes('CH375GetDeviceName') &&
        hasRuntimeTimeoutCall(opMcuPs) &&
        slotFailClosed(opMcuPs) &&
        fwPs.includes('WCHLinkDll.dll') &&
        fwPs.includes('p21-wch32') &&
        hasRuntimeTimeoutCall(fwPs) &&
        stripCsDecl(preNoWcfgPs).includes('CH375GetDeviceName') &&
        hasRuntimeTimeoutCall(preNoWcfgPs) &&
        slotFailClosed(preNoWcfgPs) &&
        stripCsDecl(preNoWcfgPs).includes("missing-wcfg") &&
        stripCsDecl(preNoWcfgPs).includes('GetDeviceVersion') &&
        !stripCsDecl(preNoWcfgPs).includes('CompareVersion(');

      let psAstOk = true;
      if (process.platform === 'win32') {
        for (const [tag, body] of [['clear', opClearPs], ['sdi', opSdiPs], ['mcu', opMcuPs], ['fw', fwPs], ['pre-nowcfg', preNoWcfgPs]]) {
          const psFile = path.join(SCRATCH, `p21-ast-${tag}.ps1`);
          fs.writeFileSync(psFile, '\uFEFF' + body, 'utf-8');
          const res = require('child_process').spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${psFile.replace(/'/g, "''")}',[ref]$t,[ref]$e);if($e.Count -gt 0){$e|ForEach-Object{Write-Error $_.Message};exit 1}`,
            ],
            { encoding: 'utf-8' }
          );
          if (res.status !== 0) psAstOk = false;
        }
      }

      // Drive powerOffResetCmd on Windows with linkIndex=1 (useNativeDll=true)
      const p21Sdk = path.join(SCRATCH, 'p21-pow-sdk');
      const p21ProjDir = path.join(SCRATCH, 'p21-pow-proj');
      fs.mkdirSync(path.join(p21ProjDir, 'obj'), { recursive: true });
      fs.mkdirSync(p21Sdk, { recursive: true });
      const p21Ocd = path.join(p21Sdk, 'openocd.exe');
      const p21Cfg = path.join(p21Sdk, 'wch-riscv.cfg');
      fs.writeFileSync(p21Ocd, '');
      fs.writeFileSync(p21Cfg, '');

      let p21PreCalls = 0;
      let p21FwCalls = 0;
      let p21PreDoneAt = 0;
      let p21FirstPowGapMs = -1;
      let p21OcdCount = 0;
      const p21NativeCalls = [];
      let p21PreRetIdx = 1;
      const origLP21 = Module._load;
      const pcMP21 = require.resolve('../out/vscode/powerCycle.js');
      const realWlP21 = require('../out/core/wlink.js');
      const realWdP21 = require('../out/core/wlinkDevices.js');
      const realLkP21 = require('../out/core/linkLock.js');
      delete require.cache[pcMP21];
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') {
          return {
            Uri: { file: (f) => ({ fsPath: f }) },
            Task: class { constructor(d, sc, n, s, e) { this.definition = d; this.scope = sc; this.name = n; this.source = s; this.execution = e; } },
            TaskScope: { Workspace: 2 },
            ProcessExecution: class { constructor(c, a, o) { this.c = c; this.a = a; this.o = o; } },
            CustomExecution: undefined,
            EventEmitter: undefined,
            TaskRevealKind: { Always: 1, Silent: 2 },
            TaskPanelKind: { Shared: 1 },
            workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
            window: {
              showErrorMessage: () => Promise.resolve(undefined),
              showWarningMessage: () => Promise.resolve(undefined),
              showInformationMessage: () => Promise.resolve(undefined),
            },
            tasks: { executeTask: async () => ({ terminate: () => {} }) },
          };
        }
        if (req === './projects') return { getInstall: () => ({ kind: 'ide', root: p21Sdk, resourcesDir: p21Sdk, openocdExe: p21Ocd, openocdCfg: p21Cfg }), msg: (e) => String(e) };
        if (req === './taskRunner') return { waitTaskProcess: async () => { p21OcdCount++; return 0; }, registerCustomTaskRun: () => ({ id: 't', promise: Promise.resolve(0), dispose: () => {} }) };
        if (req === './wlinkPicker') return {
          resolveLinkForOperation: async () => ({
            ok: true,
            target: {
              multiActive: true,
              linkIndex: 1,
              useNativeDll: true,
              deviceId: 'sn:IDX1',
              device: { deviceId: 'sn:IDX1', index: 1, label: '#1', deviceName: '\\\\?\\usb#idx1' },
              connectedCount: 2,
            },
          }),
        };
        if (req === '../core/linkLock') return { ...realLkP21, tryAcquireLinkLock: () => ({ acquired: true, handle: { release: () => {} } }) };
        if (req === '../core/wlinkDevices') return { ...realWdP21, resolveWchLinkDll: () => undefined };
        if (req === '../core/flash') {
          const rf = origLP21.call(this, req, parent, isMain);
          return { ...rf, parsePowerLog: () => ({ ok: true }) };
        }
        if (req === '../core/wlink') {
          return {
            ...realWlP21,
            checkWCHLinkFirmware: async () => { p21FwCalls++; return { state: 'up-to-date', linkId: 2, linkName: 'WCH-LinkE' }; },
            runWlinkPreflight: async () => {
              p21PreCalls++;
              p21PreDoneAt = Date.now();
              return { firmware: { state: 'up-to-date', linkId: 2, linkName: 'WCH-LinkE' }, initState: 'ok', slotStatus: 'matched', matchedIndex: p21PreRetIdx, touchedBus: true };
            },
            runWlinkPower: async (_inst, opts) => {
              if (p21FirstPowGapMs < 0) p21FirstPowGapMs = Date.now() - p21PreDoneAt;
              p21NativeCalls.push({ state: opts.state, linkIndex: opts.linkIndex, expectedDeviceName: opts.expectedDeviceName });
              return { ok: true, code: 0 };
            },
          };
        }
        return origLP21.call(this, req, parent, isMain);
      };
      try {
        const fakeP = {
          root: p21ProjDir,
          projectName: 'P21Pow',
          buildDir: path.join(p21ProjDir, 'obj'),
          cproject: { configName: 'obj', artifactType: 'exe', artifactExtension: 'hex', outputPrefix: '', targetName: 'P21Pow', linkedFolders: new Map() },
          template: { values: {} },
          toolchain: () => undefined,
          reload() {},
        };
        const fakeSt = { active: fakeP, all: [fakeP], setActive() {} };
        const { powerOffResetCmd } = require(pcMP21);
        // Case 1: stays at slot 1 -> runs preflight (0 fwCheck), waits >=90ms, calls runWlinkPower(idx=1)
        p21PreRetIdx = 1;
        await powerOffResetCmd(fakeSt, { project: fakeP });
        const stayedSlot1Ok =
          p21PreCalls === 1 &&
          p21FwCalls === 0 &&
          p21FirstPowGapMs >= 90 &&
          p21NativeCalls.length === 2 &&
          p21NativeCalls.every((c) => c.linkIndex === 1 && c.expectedDeviceName === '\\\\?\\usb#idx1');

        // Case 2: drifted 1 -> 0 -> re-targets to OpenOCD slot 0!
        p21NativeCalls.length = 0;
        p21OcdCount = 0;
        p21PreRetIdx = 0;
        await powerOffResetCmd(fakeSt, { project: fakeP });
        const shiftedTo0Ok = p21PreCalls === 2 && p21FwCalls === 0 && p21NativeCalls.length === 0 && p21OcdCount === 2;

        check(
          '2027-01-01 P2-1: buildPsScript/buildPsFirmwareCheckScript emit slot verify & CH375SetTimeoutEx (PS 5.1 AST clean); powerOffResetCmd on linkIndex=1 runs preflight + >=90ms settle + 1->0 re-target',
          scriptsHaveGuards && psAstOk && stayedSlot1Ok && shiftedTo0Ok,
          JSON.stringify({ scriptsHaveGuards, psAstOk, stayedSlot1Ok, shiftedTo0Ok, p21PreCalls, p21FwCalls, p21FirstPowGapMs, p21OcdCount })
        );
      } finally {
        Module._load = origLP21;
        delete require.cache[pcMP21];
      }
    }

    // (11b) A1 follow-up: native result guard is fail-closed for unverified slots
    {
      const wlGuard = require('../out/core/wlink.js');
      const guardOk =
        typeof wlGuard.isSlotStatusBlocked === 'function' &&
        wlGuard.isSlotStatusBlocked({ slotStatus: 'missing' }) === true &&
        wlGuard.isSlotStatusBlocked({ slotStatus: 'lookup-error' }) === true &&
        wlGuard.isSlotStatusBlocked({ slotStatus: 'matched' }) === false &&
        wlGuard.isSlotStatusBlocked({}) === false &&
        wlGuard.isSlotStatusBlocked(null) === false;
      check(
        'A1 follow-up: slot verification result guard treats missing/lookup-error as blocked and matched/absent as allowed',
        guardOk,
        String(typeof wlGuard.isSlotStatusBlocked)
      );
    }

    // (12) 2027-01-01 P3-2 / P3-3 / P3-4:
    //      - P3-2: writeLaunchJsonEntry migrates Cortex-Debug dir rename, tagged multi-project dir rename,
    //        and `.code-workspace` custom folder alias in-place;
    //      - P3-3: resolveLinkForOperation keeps slot-0 `guardDeviceName` when multiDevice=false & >=2 RV probes;
    //      - P3-4: mrvc-skills/scripts/mrs2.py honors target.rvGcc.15 and prefers RISC-V over ARM for CH56X.
    {
      // P3-2 (a): Cortex-Debug directory rename (cwd stays `${workspaceFolder}`, executable moves AppOld -> AppNew)
      const cxWs = path.join(SCRATCH, 'p32-cortex-rename');
      const cxOld = path.join(cxWs, 'AppOld');
      const cxNew = path.join(cxWs, 'AppNew');
      fs.mkdirSync(cxOld, { recursive: true });
      const cxName = 'MRVC Debug: App [obj] (Cortex-Debug)';
      debugConfig.writeLaunchJsonEntry(cxWs, {
        name: cxName,
        config: { name: cxName, type: 'cortex-debug', request: 'launch', cwd: '${workspaceFolder}', executable: '${workspaceFolder}/AppOld/obj/App.elf' },
      });
      fs.renameSync(cxOld, cxNew);
      const cxRes = debugConfig.writeLaunchJsonEntry(cxWs, {
        name: cxName,
        config: { name: cxName, type: 'cortex-debug', request: 'launch', cwd: '${workspaceFolder}', executable: '${workspaceFolder}/AppNew/obj/App.elf' },
      });
      const cxDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(cxWs, '.vscode', 'launch.json'), 'utf-8')));
      const cortexRenameOk =
        cxRes.replaced === true &&
        cxDoc.configurations.length === 1 &&
        cxDoc.configurations[0].name === cxName &&
        cxDoc.configurations[0].executable === '${workspaceFolder}/AppNew/obj/App.elf';

      // P3-2 (b): Multi-project tagged entry rename (AppA stays live, AppB renamed -> AppC migrates `[AppB]` -> `[AppC]` in place)
      const tgWs = path.join(SCRATCH, 'p32-tagged-rename');
      fs.mkdirSync(path.join(tgWs, 'AppA'), { recursive: true });
      fs.mkdirSync(path.join(tgWs, 'AppB'), { recursive: true });
      const tgBase = 'MRVC Debug: App [obj] (OpenOCD + GDB)';
      debugConfig.writeLaunchJsonEntry(tgWs, {
        name: tgBase,
        config: { name: tgBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppA', program: '${workspaceFolder}/AppA/obj/App.elf' },
      });
      debugConfig.writeLaunchJsonEntry(tgWs, {
        name: tgBase,
        config: { name: tgBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppB', program: '${workspaceFolder}/AppB/obj/App.elf' },
      });
      fs.renameSync(path.join(tgWs, 'AppB'), path.join(tgWs, 'AppC'));
      const tgRes = debugConfig.writeLaunchJsonEntry(tgWs, {
        name: tgBase,
        config: { name: tgBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/AppC', program: '${workspaceFolder}/AppC/obj/App.elf' },
      });
      const tgDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(tgWs, '.vscode', 'launch.json'), 'utf-8')));
      const tgNames = tgDoc.configurations.map((c) => c.name);
      const taggedRenameOk =
        tgRes.replaced === true &&
        tgDoc.configurations.length === 2 &&
        tgNames.includes(tgBase) &&
        tgNames.includes(`${tgBase} [AppC]`) &&
        !tgNames.includes(`${tgBase} [AppB]`);

      // P3-2 (c): `.code-workspace` custom folder display alias (`${workspaceFolder:CustomFw}/V3F`)
      const alWs = path.join(SCRATCH, 'p32-actual-dir');
      fs.mkdirSync(path.join(alWs, '.vscode'), { recursive: true });
      const alBase = 'MRVC Debug: V3F [obj] (OpenOCD + GDB)';
      fs.writeFileSync(
        path.join(alWs, '.vscode', 'launch.json'),
        JSON.stringify({
          version: '0.2.0',
          configurations: [
            { name: alBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder:CustomFw}/V3F', program: '${workspaceFolder:CustomFw}/V3F/obj/V3F.elf' },
          ],
        })
      );
      const alRes = debugConfig.writeLaunchJsonEntry(
        alWs,
        { name: alBase, config: { name: alBase, type: 'cppdbg', request: 'launch', cwd: '${workspaceFolder}/V3F', program: '${workspaceFolder}/V3F/obj/V3F.elf' } },
        { workspaceFolders: [{ name: 'CustomFw', path: alWs }] }
      );
      const alDoc = JSON.parse(stripJsonc(fs.readFileSync(path.join(alWs, '.vscode', 'launch.json'), 'utf-8')));
      const customAliasOk = alRes.replaced === true && alDoc.configurations.length === 1;

      // 2027-01-01 Round 2 P3-R2: unbuilt root project (no `<ws>/obj` on disk) + same-named
      // sub-project Cortex-Debug MUST preserve the root entry and append `[AppSub/obj]` (never overwrite!).
      const r2Ws = path.join(SCRATCH, 'p3r2-root-unbuilt');
      const r2Sub = path.join(r2Ws, 'AppSub');
      fs.mkdirSync(r2Sub, { recursive: true }); // note: `r2Ws/obj` intentionally does NOT exist!
      const r2Name = 'MRVC Debug: App [obj] (Cortex-Debug)';
      debugConfig.writeLaunchJsonEntry(r2Ws, {
        name: r2Name,
        config: { name: r2Name, type: 'cortex-debug', request: 'launch', cwd: '${workspaceFolder}', executable: '${workspaceFolder}/obj/App.elf' },
      });
      const r2SubRes = debugConfig.writeLaunchJsonEntry(r2Ws, {
        name: r2Name,
        config: { name: r2Name, type: 'cortex-debug', request: 'launch', cwd: '${workspaceFolder}', executable: '${workspaceFolder}/AppSub/obj/App.elf' },
      });
      const r2Doc = JSON.parse(stripJsonc(fs.readFileSync(path.join(r2Ws, '.vscode', 'launch.json'), 'utf-8')));
      const r2RootProtectedOk =
        r2SubRes.replaced === false &&
        r2Doc.configurations.length === 2 &&
        r2Doc.configurations[0].name === r2Name &&
        r2Doc.configurations[0].executable === '${workspaceFolder}/obj/App.elf' &&
        r2Doc.configurations[1].name === `${r2Name} [AppSub/obj]`;

      // P3-3: resolveLinkForOperation on Windows with multiDevice=false & >=2 RV probes keeps slot-0 guardDeviceName
      let p33GuardOk = process.platform !== 'win32';
      if (process.platform === 'win32') {
        const origLP33 = Module._load;
        const pickM33 = require.resolve('../out/vscode/wlinkPicker.js');
        const realWd33 = require('../out/core/wlinkDevices.js');
        delete require.cache[pickM33];
        Module._load = function (req, parent, isMain) {
          if (req === 'vscode') {
            return {
              Uri: { file: (f) => ({ fsPath: f }) },
              EventEmitter: class { constructor() { this.event = () => ({ dispose: () => {} }); } fire() {} dispose() {} },
              workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
              window: { showErrorMessage: () => {}, showWarningMessage: () => {}, showInformationMessage: () => {} },
            };
          }
          if (req === './projects') return { getInstall: () => null };
          if (req === './powerCycle') return { describeLinkLockFailure: () => ({ isBusy: false, message: '' }), linkOpActive: () => false, runLinkOperation: async (fn) => fn() };
          if (req === '../core/wlinkDevices') {
            return {
              ...realWd33,
              enumerateWchLinks: async () => ({
                devices: [
                  { deviceId: 'sn:P0', serial: 'P0', index: 0, label: '#0', deviceName: '\\\\?\\usb#slot0' },
                  { deviceId: 'sn:P1', serial: 'P1', index: 1, label: '#1', deviceName: '\\\\?\\usb#slot1' },
                ],
                dapDevices: [],
              }),
            };
          }
          return origLP33.call(this, req, parent, isMain);
        };
        try {
          const { resolveLinkForOperation } = require(pickM33);
          const p33Dir = path.join(SCRATCH, 'p33-unbound');
          fs.mkdirSync(p33Dir, { recursive: true });
          const out33 = await resolveLinkForOperation(
            { kind: 'ide', root: SCRATCH, resourcesDir: SCRATCH },
            { root: p33Dir, projectName: 'Unbound' },
            { interactive: false }
          );
          p33GuardOk = out33.ok === true && out33.target.multiActive === false && out33.target.guardDeviceName === '\\\\?\\usb#slot0';
        } finally {
          Module._load = origLP33;
          delete require.cache[pickM33];
        }
      }

      // P3-4 / R22-P3-10 / R22-P3-11 / R22-nit-15,21,22: mrvc-skills/scripts/mrs2.py
      // - honors target.rvGcc.15 & bare rvGcc='12';
      // - falls back to GCC8 (riscv-none-embed-) when both GCC8 & GCC15 are installed and project lacks rvGcc/prefix;
      // - skips manifest-listed compiler missing on disk when installed pool is non-empty;
      // - picks RISC-V CH56X (id=3) over ARM CH56X, ARM CH579 (id=0) over RISC-V CH57X (id=2), and RISC-V CH573F (id=2);
      // - emits `-mabi=ilp32d` (NOT `ilp32fd`) for abi.fp=double and `fdq` for isa.fp=quad;
      // - emits explicit [SKIP] when python/python3 is unavailable instead of silently passing (R22-nit-15).
      const pyExe = ['python', 'python3'].find(
        (exe) => require('child_process').spawnSync(exe, ['--version'], { stdio: 'ignore' }).status === 0
      );
      if (!pyExe) {
        skip++;
        console.log('SKIP  mrs2.py P3-4 / R22-P3-10..11 / R22-nit-21..22 checks (python/python3 not available)');
      } else {
        const pyMrs = path.join(SCRATCH, 'p34-mrs');
        const pyRes = path.join(pyMrs, 'resources', 'app', 'resources', process.platform === 'win32' ? 'win32' : process.platform);
        const pyTc = path.join(pyRes, 'components', 'WCH', 'Toolchain');
        const pySdk = path.join(pyRes, 'components', 'WCH', 'SDK', 'default');
        const exeExt = process.platform === 'win32' ? '.exe' : '';
        fs.mkdirSync(path.join(pyTc, 'RISC-V Embedded GCC', 'bin'), { recursive: true });
        fs.mkdirSync(path.join(pyTc, 'RISC-V Embedded GCC12', 'bin'), { recursive: true });
        fs.mkdirSync(path.join(pyTc, 'RISC-V Embedded GCC15', 'bin'), { recursive: true });
        fs.mkdirSync(path.join(pyTc, 'ARM Embedded GCC', 'bin'), { recursive: true });
        fs.mkdirSync(path.join(pyRes, 'components', 'WCH', 'OpenOCD', 'OpenOCD', 'bin'), { recursive: true });
        fs.mkdirSync(path.join(pyRes, 'others', 'Build_Tools', 'Make', 'bin'), { recursive: true });
        fs.mkdirSync(path.join(pySdk, 'ARM', 'CH56X', 'NoneOS'), { recursive: true });
        fs.mkdirSync(path.join(pySdk, 'RISC-V', 'CH56X', 'NoneOS'), { recursive: true });
        fs.mkdirSync(path.join(pySdk, 'ARM', 'CH57X', 'NoneOS'), { recursive: true });
        fs.mkdirSync(path.join(pySdk, 'RISC-V', 'CH57X', 'NoneOS'), { recursive: true });
        fs.writeFileSync(path.join(pyMrs, 'resources', 'app', 'product.json'), JSON.stringify({ mrsVersion: '3.0.0' }));
        fs.writeFileSync(path.join(pyRes, 'components', 'WCH', 'manifest.json'), JSON.stringify({ components: [] }));
        fs.writeFileSync(path.join(pyRes, 'components', 'WCH', 'OpenOCD', 'OpenOCD', 'bin', `openocd${exeExt}`), '');
        fs.writeFileSync(path.join(pyRes, 'others', 'Build_Tools', 'Make', 'bin', `make${exeExt}`), '');
        fs.writeFileSync(path.join(pyTc, 'RISC-V Embedded GCC', 'bin', `riscv-none-embed-gcc${exeExt}`), '');
        fs.writeFileSync(path.join(pyTc, 'RISC-V Embedded GCC12', 'bin', `riscv-wch-elf-gcc${exeExt}`), '');
        fs.writeFileSync(path.join(pyTc, 'RISC-V Embedded GCC15', 'bin', `riscv32-wch-elf-gcc${exeExt}`), '');
        fs.writeFileSync(path.join(pyTc, 'ARM Embedded GCC', 'bin', `arm-none-eabi-gcc${exeExt}`), '');
        fs.writeFileSync(
          path.join(pyTc, 'sub_manifest.json'),
          JSON.stringify({
            details: [
              { name: 'GCC15', type: 'RISC-V', path: './RISC-V Embedded GCC15', other_tool_prefix: 'riscv32-wch-elf-', compiler_c_executable: { folder: './bin', name: 'riscv32-wch-elf-gcc' }, status: 2 },
              { name: 'GCC12', type: 'RISC-V', path: './RISC-V Embedded GCC12', other_tool_prefix: 'riscv-wch-elf-', compiler_c_executable: { folder: './bin', name: 'riscv-wch-elf-gcc' }, status: 2 },
              { name: 'GCC8', type: 'RISC-V', path: './RISC-V Embedded GCC', other_tool_prefix: 'riscv-none-embed-', compiler_c_executable: { folder: './bin', name: 'riscv-none-embed-gcc' }, status: 2 },
              { name: 'ARM', type: 'ARM', path: './ARM Embedded GCC', other_tool_prefix: 'arm-none-eabi-', compiler_c_executable: { folder: './bin', name: 'arm-none-eabi-gcc' }, status: 2 },
            ],
          })
        );
        fs.writeFileSync(path.join(pySdk, 'ARM', 'CH56X', 'NoneOS', 'CH56X-flash.json'), JSON.stringify({ type: 'CH563', id: 0, flash_address: '0x00000000' }));
        fs.writeFileSync(path.join(pySdk, 'RISC-V', 'CH56X', 'NoneOS', 'CH56X-flash.json'), JSON.stringify({ type: 'CH56x', id: 3, flash_address: '0x00000000' }));
        fs.writeFileSync(path.join(pySdk, 'ARM', 'CH57X', 'NoneOS', 'CH57X-flash.json'), JSON.stringify({ type: 'CH579', id: 0, flash_address: '0x00000000' }));
        fs.writeFileSync(path.join(pySdk, 'ARM', 'CH57X', 'NoneOS', 'CH579.zip'), '');
        fs.writeFileSync(path.join(pySdk, 'RISC-V', 'CH57X', 'NoneOS', 'CH57X-flash.json'), JSON.stringify({ type: 'CH57x', id: 2, flash_address: '0x00000000' }));
        fs.writeFileSync(path.join(pySdk, 'RISC-V', 'CH57X', 'NoneOS', 'CH573F.zip'), '');
        const pyScript = path.join(__dirname, '..', 'mrvc-skills', 'scripts', 'mrs2.py');
        const runPyShow = (dir) => {
          const r = require('child_process').spawnSync(pyExe, [pyScript, '--mrs2', pyMrs, 'show', dir, '--json'], { encoding: 'utf-8' });
          return r.status === 0 ? JSON.parse(r.stdout) : { _err: r.stderr || r.stdout || `exit=${r.status}` };
        };
        const mkPyProj = (sub, cpOpts, tplTxt, tcSuper = 'ilg.gnumcueclipse.managedbuild.cross.riscv.toolchain.base') => {
          const d = path.join(SCRATCH, sub);
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(path.join(d, 'P.wvproj'), '<project/>');
          fs.writeFileSync(path.join(d, '.project'), '<?xml version="1.0"?><projectDescription><name>P</name></projectDescription>');
          fs.writeFileSync(
            path.join(d, '.cproject'),
            `<?xml version="1.0"?><cproject><storageModule moduleId="org.eclipse.cdt.core.settings"><cconfiguration id="c1"><storageModule moduleId="cdtBuildSystem"><configuration name="obj" artifactName="\${ProjName}"><folderInfo><toolChain superClass="${tcSuper}">${cpOpts}</toolChain></folderInfo></configuration></storageModule></cconfiguration></storageModule></cproject>`
          );
          fs.writeFileSync(path.join(d, '.template'), tplTxt);
          return d;
        };

        const pRv15 = mkPyProj(
          'p34-proj',
          '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc" value="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.rvGcc.15" valueType="enumerated"/>' +
            '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.isa.base" value="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.isa.base.rv32i" valueType="enumerated"/>' +
            '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.isa.xw" value="true" valueType="boolean"/>' +
            '<option superClass="ilg.gnumcueclipse.managedbuild.cross.riscv.option.target.isa.b" value="true" valueType="boolean"/>',
          'Series=CH56X\nMCU=CH569W\n'
        );
        const rRv15 = runPyShow(pRv15);

        // R22-P3-10: ARM CH579 -> chip_id=0 (ARM), RISC-V CH573F -> chip_id=2 (RISC-V)
        const pArm579 = mkPyProj(
          'r22-arm579',
          '<option superClass="ilg.gnumcueclipse.managedbuild.cross.arm.option.command.prefix" value="arm-none-eabi-" valueType="string"/>',
          'Series=CH57X\nMCU=CH579\n',
          'ilg.gnumcueclipse.managedbuild.cross.arm.toolchain.base'
        );
        const rArm579 = runPyShow(pArm579);
        const pRv573 = mkPyProj('r22-rv573', '', 'Series=CH57X\nMCU=CH573F\n');
        const rRv573 = runPyShow(pRv573);

        // R22-P3-11: isa.fp=double & abi.fp=double -> -mabi=ilp32d (NOT ilp32fd); isa.fp=quad -> -march=rv32imfdqc
        const pFpDbl = mkPyProj(
          'r22-fpdbl',
          '<option superClass="x.target.isa.base" value="x.rv32i" valueType="enumerated"/>' +
            '<option superClass="x.target.isa.multiply" value="true" valueType="boolean"/>' +
            '<option superClass="x.target.isa.compressed" value="true" valueType="boolean"/>' +
            '<option superClass="x.target.isa.fp" value="x.double" valueType="enumerated"/>' +
            '<option superClass="x.target.abi.integer" value="x.ilp32" valueType="enumerated"/>' +
            '<option superClass="x.target.abi.fp" value="x.double" valueType="enumerated"/>',
          ''
        );
        const rFpDbl = runPyShow(pFpDbl);
        const pFpQuad = mkPyProj(
          'r22-fpquad',
          '<option superClass="x.target.isa.base" value="x.rv32i" valueType="enumerated"/>' +
            '<option superClass="x.target.isa.multiply" value="true" valueType="boolean"/>' +
            '<option superClass="x.target.isa.compressed" value="true" valueType="boolean"/>' +
            '<option superClass="x.target.isa.fp" value="x.quad" valueType="enumerated"/>',
          ''
        );
        const rFpQuad = runPyShow(pFpQuad);

        // R22-nit-21: bare rvGcc='12' -> GCC12; no rvGcc & no prefix -> GCC8 (even when GCC15 is listed first)
        const pBare12 = mkPyProj('r22-bare12', '<option superClass="x.target.rvGcc" value="12" valueType="enumerated"/>', '');
        const rBare12 = runPyShow(pBare12);
        const pNoHint = mkPyProj('r22-nohint', '', '');
        const rNoHint = runPyShow(pNoHint);

        // R22-nit-22: GCC8 listed with status=2 but compiler missing on disk -> rvGcc=8 skips uninstalled GCC8 and picks installed GCC15/12!
        fs.unlinkSync(path.join(pyTc, 'RISC-V Embedded GCC', 'bin', `riscv-none-embed-gcc${exeExt}`));
        const pReqMissing = mkPyProj('r22-reqmissing', '<option superClass="x.target.rvGcc" value="x.rvGcc.8" valueType="enumerated"/>', '');
        const rReqMissing = runPyShow(pReqMissing);

        const pyAllOk =
          rRv15.toolchain_selected === 'GCC15' &&
          String(rRv15.march_mabi?.[0] || '').includes('_zba_zbb_zbc_zbs') &&
          String(rRv15.march_mabi?.[0] || '').includes('_xw') &&
          rRv15.chipdb?.chip_id === 3 &&
          rArm579.chipdb?.chip_id === 0 &&
          rArm579.chipdb?.mcu_type === 'CH579' &&
          rRv573.chipdb?.chip_id === 2 &&
          rRv573.chipdb?.mcu_type === 'CH57x' &&
          rFpDbl.march_mabi?.[0] === '-march=rv32imfdc' &&
          rFpDbl.march_mabi?.[1] === '-mabi=ilp32d' &&
          rFpQuad.march_mabi?.[0] === '-march=rv32imfdqc' &&
          rBare12.toolchain_selected === 'GCC12' &&
          rNoHint.toolchain_selected === 'GCC8' &&
          rReqMissing.toolchain_selected !== 'GCC8' &&
          (rReqMissing.toolchain_selected === 'GCC15' || rReqMissing.toolchain_selected === 'GCC12');
        check(
          'P3-4 / R22-P3-10..11 / R22-nit-21..22: mrs2.py honors rvGcc.15/bare-12, GCC8 fallback, on-disk pool priority, ARM CH579 vs RISC-V CH573F/CH56X, and ilp32d/fdq',
          pyAllOk,
          JSON.stringify({ rRv15: rRv15.chipdb, rArm579: rArm579.chipdb, rRv573: rRv573.chipdb, rFpDbl: rFpDbl.march_mabi, rFpQuad: rFpQuad.march_mabi, bare12: rBare12.toolchain_selected, noHint: rNoHint.toolchain_selected, reqMissing: rReqMissing.toolchain_selected })
        );
      }

      check(
        '2027-01-01 P3-2 / P3-3 / P3-R2: Cortex-Debug & tagged dir rename, unbuilt root project protection, custom ws alias, and >=2-probe legacy guardDeviceName',
        cortexRenameOk && taggedRenameOk && customAliasOk && r2RootProtectedOk && p33GuardOk,
        JSON.stringify({ cortexRenameOk, taggedRenameOk, customAliasOk, r2RootProtectedOk, p33GuardOk })
      );
    }
  }
}

main()
  .then(() => {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
    console.log(`\nSummary: ${pass} PASS / ${fail} FAIL${skip ? ` / ${skip} SKIP` : ''}`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => {
    console.error(e);
    fs.rmSync(SCRATCH, { recursive: true, force: true });
    process.exit(1);
  });
