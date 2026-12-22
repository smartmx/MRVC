/**
 * SDI PRINT monitor — reads the WCH-Link's CDC serial port into a terminal
 * (requirement 0.3.0-A). The link decodes the chip's SDI printf stream and
 * spits it out of its serial interface once the one-time enable is written
 * (MRVC replicates MRS's native path AFTER the download: core/wlink's
 * `sdiPrint` op calls MRSFunc_FlashOperationExB with RESET|SDIPrintf, which
 * resets the target and flips the switch in one DLL session; OpenOCD's
 * `sdi_printf` re-enumerates the link and kills the session it rides in).
 * Read side is one-way only.
 *
 * Port selection never guesses: only VID_1A86/PID_8010 CDC ports (the
 * link's own serial interface — "WCH-Link SERIAL (COM5)") qualify; the
 * board-level CH343 (PID_55D3) and any other USB-serial chip are excluded,
 * and multiple links raise a quick pick. `mrvc.sdiPrint.port` overrides the
 * automatic detection outright.
 */
import * as vscode from 'vscode';
import { listWchLinkSerialPorts, resolveSerialPortModule, SerialPortLike, SerialportModule } from '../core/serial';
import { resetSdiPrintfStatus } from '../core/sdiState';
import { enumerateWchLinks, isMultiLinkEffective, isTransientIndexDeviceId, readWchLinkBinding, resolveTargetWchLink } from '../core/wlinkDevices';
import { t } from '../core/i18n';
import { getInstall, ProjectStore } from './projects';

/** the one live monitor terminal (a second start replaces it) */
let terminal: vscode.Terminal | undefined;
let pty: SdiPrintPty | undefined;
/** a start is between the entry guard and the terminal hand-off — a second
 *  start in that window must be a no-op, never a second pty (round16 P3 #63) */
let starting = false;
/** bumps on every stop so a start suspended in an await can see it was
 *  cancelled and must not create a terminal */
let startGeneration = 0;

/** pty wrapper: bridges serialport's events into terminal writes */
class SdiPrintPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number | undefined>();
  readonly onDidClose = this.closeEmitter.event;
  private port: SerialPortLike | undefined;
  private _dead = false;

  get dead(): boolean {
    return this._dead;
  }

  constructor(
    private readonly mod: SerialportModule,
    readonly portPath: string,
    private readonly baud: number
  ) {}

  open(): void {
    let port: SerialPortLike;
    try {
      port = new this.mod.SerialPort({ path: this.portPath, baudRate: this.baud, autoOpen: true });
    } catch (e) {
      this.fail(t('sdiOpenError', e instanceof Error ? e.message : String(e)));
      return;
    }
    this.port = port;
    port.on('open', () => {
      this.writeEmitter.fire(`[MRVC] ${this.portPath} @ ${this.baud} — ${t('sdiConnected')}\r\n\r\n`);
    });
    port.on('data', (chunk: Buffer) => {
      // SDI printf payload is text; CR-terminate for the terminal surface.
      // latin1 keeps every byte visible if the firmware sends binary noise.
      this.writeEmitter.fire(chunk.toString('latin1').replace(/\r?\n/g, '\r\n'));
    });
    port.on('error', (err: Error) => {
      this.fail(t('sdiOpenError', err.message));
    });
    port.on('close', () => {
      this._dead = true;
      this.writeEmitter.fire(`\r\n[MRVC] ${t('sdiClosed')}\r\n`);
    });
  }

  /** report a failure WITHOUT closing the terminal: firing close here would
   *  dispose the terminal and hide the reason (held port / unplugged link)
   *  before the user could read it — mark `_dead` so a subsequent launch
   *  replaces this terminal instead of refocusing a dead session (round13 P3 #8) */
  private fail(message: string): void {
    this._dead = true;
    this.writeEmitter.fire(`\r\n[MRVC] ${message}\r\n`);
    if (/denied|busy|占用/i.test(message)) this.writeEmitter.fire(`[MRVC] ${t('sdiPortBusyHint')}\r\n`);
  }

  /** user "kill" / Stop command / window close — release the port */
  close(): void {
    try {
      if (this.port?.isOpen) this.port.close();
    } catch {
      // the OS reclaims the handle even if close() races the driver
    }
  }

  dispose(): void {
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }
}

function settleTerminal(): void {
  pty = undefined;
  terminal = undefined;
}

export function initSdiMonitor(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((t) => {
      if (t === terminal) settleTerminal();
    })
  );
}

/** start (or focus) the SDI PRINT monitor terminal */
export async function sdiPrintMonitorCmd(store?: ProjectStore): Promise<void> {
  // ONE start at a time (round16 P3 #63): the terminal guard below is
  // separated from the terminal creation by awaits (port enumeration, the
  // multi-link quick pick). A second invocation in that window used to pass
  // the guard too, build a second pty + terminal, and leave the first one —
  // and its COM handle — untracked, so Stop disposed only the second.
  if (starting) return;
  if (terminal) {
    if (pty && !pty.dead) {
      terminal.show(true);
      return;
    }
    // Clear references BEFORE dispose so async onDidCloseTerminal cannot clear a newly opened session
    const stale = terminal;
    settleTerminal();
    stale.dispose();
  }
  starting = true;
  const gen = ++startGeneration;
  // re-checked after EVERY await: a Stop (or a superseding start) retires
  // this attempt, so a cancelled start never creates a terminal
  const current = (): boolean => starting && gen === startGeneration;
  try {
    const mod = resolveSerialPortModule();
    if (!mod) {
      vscode.window.showErrorMessage(t('sdiSerialMissing'));
      return;
    }
    const cfg = vscode.workspace.getConfiguration('mrvc');
    let portPath = cfg.get<string>('sdiPrint.port', '').trim();
    let label = portPath;
    // Multi-WCH-Link auto-pairing (0.4.1): when mrvc.sdiPrint.port is empty and
    // multi-device mode is active (requires full MRS IDE), auto-select the
    // paired MI_01 serial port of the active project's bound WCH-Link.
    if (!portPath && store?.active) {
      const install = getInstall();
      const gate = isMultiLinkEffective(cfg.get<boolean>('wchlink.multiDevice', false), install);
      if (gate.enabled && install) {
        const binding = readWchLinkBinding(store.active.root);
        const rawDefault = cfg.get<string>('wchlink.defaultDevice', '').trim();
        const defaultDevice = rawDefault && !isTransientIndexDeviceId(rawDefault) ? rawDefault : '';
        if (binding?.deviceId || defaultDevice) {
          const enumRes = await enumerateWchLinks(install);
          if (!current()) return;
          if (enumRes.error) {
            // R9-P3-5: never fall back to generic `listWchLinkSerialPorts` when
            // enumeration failed for a configured probe (would silently pick `ports[0]`).
            vscode.window.showWarningMessage(t('sdiBoundProbeEnumError', enumRes.error));
            return;
          }
          const res = resolveTargetWchLink(enumRes.devices, {
            projectBinding: binding,
            defaultDeviceId: defaultDevice || undefined,
          });
          if (res.ok) {
            if (res.device.serialPort) {
              portPath = res.device.serialPort;
              label = res.device.serialLabel || res.device.label;
            } else {
              // R8-P3-11: an explicitly bound / default probe resolved online
              // but exposes no paired MI_01 serial port — never fall back to
              // `ports[0]`, which could silently open a different probe's port.
              vscode.window.showWarningMessage(t('sdiBoundProbeNoPort', res.device.label));
              return;
            }
          } else {
            // R9-P3-5: fail closed when a configured bound/default probe cannot
            // be resolved (offline binding with >=2 probes, 0 probes, etc.)
            // instead of falling back to generic `ports[0]`.
            if (res.reason === 'none') resetSdiPrintfStatus();
            const msg =
              res.reason === 'none'
                ? t('wchLinkNoneFoundWithBinding', binding?.deviceId ?? defaultDevice)
                : res.reason === 'not-found'
                  ? t('wchLinkBoundMissing', store.active.projectName, res.requestedId ?? binding?.deviceId ?? defaultDevice)
                  : t('wchLinkAmbiguous', String(res.devices.length));
            vscode.window.showWarningMessage(msg);
            return;
          }
        }
      }
    }
    if (!portPath) {
      let ports;
      try {
        ports = listWchLinkSerialPorts(await mod.SerialPort.list());
      } catch (e) {
        vscode.window.showErrorMessage(t('sdiListError', e instanceof Error ? e.message : String(e)));
        return;
      }
      if (!current()) return;
      if (!ports.length) {
        // no link present: any remembered "enabled" state is no longer current
        // (an unplug clears the link's SDI switch), so the Info row degrades
        // to unknown instead of lying
        resetSdiPrintfStatus();
        vscode.window.showErrorMessage(t('sdiNoPort'));
        return;
      }
      let chosen = ports[0];
      if (ports.length > 1) {
        const pick = await vscode.window.showQuickPick(
          ports.map((p) => ({ label: p.label, description: p.path, port: p })),
          { title: t('sdiPickTitle') }
        );
        if (!current()) return;
        if (!pick) return;
        chosen = pick.port;
      }
      portPath = chosen.path;
      label = chosen.label;
    }
    const baud = cfg.get<number>('sdiPrint.baud', 115200);
    pty = new SdiPrintPty(mod, portPath, baud);
    pty.onDidClose(() => {
      // port closed by the OS/driver/unplug — retire the terminal entry
      terminal?.dispose();
      settleTerminal();
    });
    terminal = vscode.window.createTerminal({
      name: `SDI PRINT - ${label}`,
      pty,
    });
    terminal.show(true);
  } finally {
    // only the attempt that OWNS the flag may clear it — a start cancelled by
    // Stop followed by a fresh start must not clear the new one's flag
    if (gen === startGeneration) starting = false;
  }
}

/** stop the running monitor (the terminal entry disappears with it) */
export function sdiPrintStopCmd(): void {
  // a start suspended in the port-list/dialog await sees this as cancelled
  startGeneration++;
  starting = false;
  if (!terminal) {
    vscode.window.showInformationMessage(t('sdiStopNone'));
    return;
  }
  terminal.dispose();
  settleTerminal();
}
