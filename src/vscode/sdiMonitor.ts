/**
 * SDI PRINT monitor — reads WCH-Link CDC serial ports into VS Code terminals
 * (0.3.0; upgraded in 0.4.2 for multi-probe concurrent sessions, automatic
 * reconnect on replug/reset, and optional line timestamps).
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
import { readBoolSetting, readNumberSetting, readStringSetting, resolveEffectiveWchLinkConfig } from './wlinkPicker';
import { t } from '../core/i18n';
import { getInstall, ProjectStore } from './projects';

interface SdiSession {
  key: string;
  portPath: string;
  label: string;
  terminal: vscode.Terminal;
  pty: SdiPrintPty;
}

/** Active SDI monitor sessions keyed by normalized port path (supports concurrent multi-WCH-Link monitoring). */
const sessions = new Map<string, SdiSession>();

/** Guard concurrent starts while awaiting port enumeration / QuickPick (round16 P3 #63). */
let starting = false;
/** Bumps on Stop so an in-flight start suspended in an await cancels cleanly. */
let startGeneration = 0;

function portKey(portPath: string): string {
  const trimmed = portPath.trim();
  if (process.platform === 'win32') return trimmed.toUpperCase();
  // R16-P3-19: macOS ioreg IOCalloutDevice returns `/dev/cu.*` while serialport's
  // darwin_list.cpp returns IODialinDevice `/dev/tty.*` for the same physical CDC
  // interface. Canonicalize both prefixes to one key for reconnect & dedupe.
  if (process.platform === 'darwin') return trimmed.replace(/^\/dev\/(?:cu|tty)\./, '/dev/tty.');
  return trimmed;
}

function formatTimestamp(now = new Date()): string {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return `[${hh}:${mm}:${ss}.${ms}] `;
}

export interface SdiPtyOptions {
  autoReconnect?: boolean;
  timestamps?: boolean;
  reconnectIntervalMs?: number;
}

/** PTY wrapper: bridges serialport events into terminal writes with optional
 *  line timestamps and automatic reconnect after USB replug / flash reset. */
export class SdiPrintPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number | undefined>();
  readonly onDidClose = this.closeEmitter.event;
  private port: SerialPortLike | undefined;
  private opening = false;
  private reconnectTimer: ReturnType<typeof setInterval> | undefined;
  private reconnecting = false;
  private userClosed = false;
  private atLineStart = true;
  private pendingCR = false;
  private flushedCrJustNow = false;
  private pendingCrTimer: ReturnType<typeof setTimeout> | undefined;
  private _dead = false;

  get dead(): boolean {
    return this._dead;
  }

  constructor(
    private readonly mod: SerialportModule,
    readonly portPath: string,
    private readonly baud: number,
    private readonly opts: SdiPtyOptions = {}
  ) {}

  open(): void {
    this.connect(false);
  }

  private connect(isReconnect: boolean): void {
    if (this.userClosed || this.opening || this.port?.isOpen) return;
    this.opening = true;
    let port: SerialPortLike;
    try {
      port = new this.mod.SerialPort({ path: this.portPath, baudRate: this.baud, autoOpen: true });
    } catch (e) {
      this.opening = false;
      if (isReconnect) return; // keep polling on transient reopen failure
      this.fail(t('sdiOpenError', e instanceof Error ? e.message : String(e)));
      return;
    }
    this.port = port;
    port.on('open', () => {
      // Guard against async open completing after user close() or a newer
      // handle replacing this one: close immediately so COMx never leaks.
      if (this.userClosed || this.port !== port) {
        try {
          port.close();
        } catch {
          // ignore cleanup errors on stale handle
        }
        return;
      }
      this.opening = false;
      this.stopReconnectTimer();
      this._dead = false;
      this.atLineStart = true;
      this.clearPendingCrTimer();
      this.pendingCR = false;
      this.flushedCrJustNow = false;
      if (isReconnect) {
        this.writeEmitter.fire(`\r\n[MRVC] ${this.portPath} @ ${this.baud} — ${t('sdiReconnected')}\r\n`);
      } else {
        this.writeEmitter.fire(`[MRVC] ${this.portPath} @ ${this.baud} — ${t('sdiConnected')}\r\n\r\n`);
      }
    });
    port.on('data', (chunk: Buffer) => {
      if (this.userClosed || this.port !== port) return;
      this.clearPendingCrTimer();
      // R16-nit-4 / R17-nit-2 / R18-nit-2: handle CRLF split across chunk boundaries
      // (both fast <10 ms via `pendingCR` AND slow >10 ms after timer flush via
      // `flushedCrJustNow`) without ever emitting duplicate `\r\r\n`.
      let raw = chunk.toString('latin1');
      if (this.flushedCrJustNow) {
        this.flushedCrJustNow = false;
        if (raw.startsWith('\n')) {
          // completing the CRLF pair of a just-flushed lone CR: same line break, no extra timestamp
          this.atLineStart = false;
          this.emitText('\n');
          raw = raw.slice(1);
          if (!raw) return;
        }
      }
      if (this.pendingCR) {
        if (raw.startsWith('\n')) {
          raw = raw.slice(1);
          this.pendingCR = false;
          // Emit the completed CRLF pair before the remainder of this chunk
          raw = '\r\n' + raw;
        } else {
          raw = '\r' + raw;
          this.pendingCR = false;
        }
      }
      if (raw.endsWith('\r')) {
        this.pendingCR = true;
        raw = raw.slice(0, -1);
        this.pendingCrTimer = setTimeout(() => {
          this.pendingCrTimer = undefined;
          if (!this.userClosed && this.pendingCR) {
            this.pendingCR = false;
            this.flushedCrJustNow = true;
            this.emitText('\r');
          }
        }, 10);
        this.pendingCrTimer.unref?.();
      }
      const normalized = raw.replace(/\r?\n/g, '\r\n');
      this.emitText(normalized);
    });
    port.on('error', (err: Error) => {
      if (this.port !== port) return;
      const duringOpen = this.opening;
      this.opening = false;
      if (!duringOpen && this.opts.autoReconnect) {
        // A stream/device error on an established session (some drivers emit
        // `error` before `close`): treat it like a disconnect so auto-reconnect
        // still kicks in instead of leaving a dead pty after the ignored close.
        this.port = undefined;
        try {
          if (port.isOpen) port.close();
        } catch {
          // ignore cleanup errors on the failed handle
        }
        if (this.userClosed) return;
        this.startReconnectLoop();
        return;
      }
      if (!port.isOpen) this.port = undefined;
      if (this.userClosed) return;
      if (isReconnect && this.reconnecting) return;
      this.fail(t('sdiOpenError', err.message));
    });
    port.on('close', () => {
      if (this.port !== port) return;
      this.opening = false;
      this.port = undefined;
      if (this.userClosed) return;
      if (this.opts.autoReconnect) {
        this.startReconnectLoop();
      } else {
        this._dead = true;
        this.writeEmitter.fire(`${this.bannerPrefix()}[MRVC] ${t('sdiClosed')}\r\n`);
      }
    });
  }

  private clearPendingCrTimer(): void {
    if (this.pendingCrTimer) {
      clearTimeout(this.pendingCrTimer);
      this.pendingCrTimer = undefined;
    }
  }

  private emitText(normalized: string): void {
    if (!normalized) return;
    if (!this.opts.timestamps) {
      this.writeEmitter.fire(normalized);
      return;
    }
    let out = '';
    for (let i = 0; i < normalized.length; i++) {
      if (this.atLineStart) {
        out += formatTimestamp();
        this.atLineStart = false;
      }
      const ch = normalized[i];
      out += ch;
      if (ch === '\n') this.atLineStart = true;
      else if (ch === '\r' && normalized[i + 1] !== '\n') this.atLineStart = true;
    }
    this.writeEmitter.fire(out);
  }

  private flushPendingCr(): void {
    this.clearPendingCrTimer();
    if (!this.pendingCR) return;
    this.pendingCR = false;
    this.flushedCrJustNow = true;
    this.emitText('\r');
  }

  /** Line break before `[MRVC]` status banners: if a trailing `\r` was just
   *  flushed, emit only `\n` so the banner never produces `\r\r\n` (R18-nit-2). */
  private bannerPrefix(): string {
    this.flushPendingCr();
    if (this.flushedCrJustNow) {
      this.flushedCrJustNow = false;
      return '\n';
    }
    return '\r\n';
  }

  private startReconnectLoop(): void {
    if (this.userClosed || this.reconnectTimer) return;
    this.reconnecting = true;
    this._dead = false;
    this.writeEmitter.fire(`${this.bannerPrefix()}[MRVC] ${t('sdiReconnecting')}\r\n`);
    const targetKey = portKey(this.portPath);
    const interval = Math.max(300, this.opts.reconnectIntervalMs ?? 1500);
    let probing = false;
    this.reconnectTimer = setInterval(() => {
      if (this.userClosed || probing || this.opening || this.port?.isOpen) return;
      probing = true;
      void this.mod.SerialPort.list()
        .then((ports) => {
          if (this.userClosed || this.opening || this.port?.isOpen) return;
          const hit = ports.some((p) => portKey(p.path) === targetKey);
          if (hit) this.connect(true);
        })
        .catch(() => {
          // ignore transient enumeration errors while waiting for USB re-enumeration
        })
        .finally(() => {
          probing = false;
        });
    }, interval);
    this.reconnectTimer.unref?.();
  }

  private stopReconnectTimer(): void {
    this.reconnecting = false;
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  /** report a failure WITHOUT closing the terminal: firing close here would
   *  dispose the terminal and hide the reason (held port / unplugged link)
   *  before the user could read it — mark `_dead` so a subsequent launch
   *  replaces this terminal instead of refocusing a dead session (round13 P3 #8) */
  private fail(message: string): void {
    const prefix = this.bannerPrefix();
    this.stopReconnectTimer();
    this._dead = true;
    this.writeEmitter.fire(`${prefix}[MRVC] ${message}\r\n`);
    if (/denied|busy|占用/i.test(message)) this.writeEmitter.fire(`[MRVC] ${t('sdiPortBusyHint')}\r\n`);
  }

  /** user "kill" / Stop command / window close — release the port and stop reconnecting */
  close(): void {
    if (!this.userClosed) this.flushPendingCr();
    this.flushedCrJustNow = false;
    this.userClosed = true;
    this.opening = false;
    this.clearPendingCrTimer();
    this.stopReconnectTimer();
    const cur = this.port;
    this.port = undefined;
    try {
      if (cur?.isOpen) cur.close();
    } catch {
      // the OS reclaims the handle even if close() races the driver
    }
  }

  dispose(): void {
    this.close();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }
}

function removeSessionByTerminal(term: vscode.Terminal): void {
  for (const [k, s] of sessions) {
    if (s.terminal === term) {
      s.pty.close();
      sessions.delete(k);
    }
  }
}

export function initSdiMonitor(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((term) => {
      removeSessionByTerminal(term);
    }),
    {
      dispose: () => {
        for (const s of sessions.values()) {
          s.pty.close();
        }
        sessions.clear();
      },
    }
  );
}

/** start (or focus) an SDI PRINT monitor terminal (supports concurrent multi-WCH-Link sessions) */
export async function sdiPrintMonitorCmd(store?: ProjectStore): Promise<void> {
  if (starting) return;
  starting = true;
  const gen = ++startGeneration;
  const current = (): boolean => starting && gen === startGeneration;
  try {
    const mod = resolveSerialPortModule();
    if (!mod) {
      vscode.window.showErrorMessage(t('sdiSerialMissing'));
      return;
    }
    const { cfg, multiEnabled, defaultDeviceId: rawDefault } = resolveEffectiveWchLinkConfig(store?.active?.root, { vscodeApi: vscode });
    let portPath = readStringSetting(cfg, 'sdiPrint.port', '');
    let label = portPath;
    // Multi-WCH-Link auto-pairing (0.4.1 / 0.4.2): when mrvc.sdiPrint.port is
    // empty and either multi-device mode is active or the active project carries
    // an explicit saved binding (requires full MRS IDE), auto-select the paired
    // MI_01 serial port of the resolved WCH-Link.
    if (!portPath && store?.active) {
      const install = getInstall();
      const binding = readWchLinkBinding(store.active.root);
      const hasSavedBinding = Boolean(binding?.deviceId?.trim() && !isTransientIndexDeviceId(binding.deviceId));
      const gate = isMultiLinkEffective(multiEnabled || hasSavedBinding, install);
      if (gate.enabled && install) {
        const defaultDevice = multiEnabled && rawDefault && !isTransientIndexDeviceId(rawDefault) ? rawDefault : '';
        if (hasSavedBinding || defaultDevice) {
          const enumRes = await enumerateWchLinks(install);
          if (!current()) return;
          if (enumRes.error) {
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
              vscode.window.showWarningMessage(t('sdiBoundProbeNoPort', res.device.label));
              return;
            }
          } else {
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
        resetSdiPrintfStatus();
        vscode.window.showErrorMessage(t('sdiNoPort'));
        return;
      }
      let chosen = ports[0];
      if (ports.length > 1) {
        const pick = await vscode.window.showQuickPick(
          ports.map((p) => {
            const active = sessions.get(portKey(p.path));
            return {
              label: p.label,
              description: active && !active.pty.dead ? `${p.path} (${t('sdiPortActive')})` : p.path,
              port: p,
            };
          }),
          { title: t('sdiPickTitle') }
        );
        if (!current()) return;
        if (!pick) return;
        chosen = pick.port;
      }
      portPath = chosen.path;
      label = chosen.label;
    }

    const key = portKey(portPath);
    const existing = sessions.get(key);
    if (existing) {
      if (!existing.pty.dead) {
        existing.terminal.show(true);
        return;
      }
      sessions.delete(key);
      existing.pty.close();
      existing.terminal.dispose();
    }

    const baud = readNumberSetting(cfg, 'sdiPrint.baud', 115200);
    const autoReconnect = readBoolSetting(cfg, 'sdiPrint.autoReconnect', true);
    const timestamps = readBoolSetting(cfg, 'sdiPrint.timestamps', false);
    const pty = new SdiPrintPty(mod, portPath, baud, { autoReconnect, timestamps });
    const term = vscode.window.createTerminal({
      name: `SDI PRINT - ${label}`,
      pty,
    });
    const session: SdiSession = { key, portPath, label, terminal: term, pty };
    sessions.set(key, session);
    pty.onDidClose(() => {
      if (sessions.get(key) === session) sessions.delete(key);
      term.dispose();
    });
    term.show(true);
  } finally {
    if (gen === startGeneration) starting = false;
  }
}

/** stop running SDI monitor(s): stops immediately if 1 active, or prompts when >=2 probes are monitored */
export async function sdiPrintStopCmd(): Promise<void> {
  startGeneration++;
  starting = false;
  if (sessions.size === 0) {
    vscode.window.showInformationMessage(t('sdiStopNone'));
    return;
  }
  if (sessions.size === 1) {
    const [only] = [...sessions.values()];
    sessions.delete(only.key);
    only.pty.close();
    only.terminal.dispose();
    return;
  }
  const list = [...sessions.values()];
  const pick = await vscode.window.showQuickPick(
    [
      { label: `$(close-all) ${t('sdiStopAll', String(list.length))}`, key: '__ALL__' },
      ...list.map((s) => ({ label: `$(terminal) ${s.label}`, description: s.portPath, key: s.key })),
    ],
    { placeHolder: t('sdiStopPickPlaceholder') }
  );
  if (!pick) return;
  if (pick.key === '__ALL__') {
    for (const s of [...sessions.values()]) {
      sessions.delete(s.key);
      s.pty.close();
      s.terminal.dispose();
    }
    return;
  }
  const target = sessions.get(pick.key);
  if (target) {
    sessions.delete(target.key);
    target.pty.close();
    target.terminal.dispose();
  }
}
