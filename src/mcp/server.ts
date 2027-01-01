/**
 * MRVC MCP server — a minimal Model Context Protocol server over stdio
 * (newline-delimited JSON-RPC 2.0, the MCP stdio transport).
 *
 * Why hand-rolled: the protocol surface a TOOL server needs is small
 * (initialize / ping / tools/list / tools/call plus notifications), and a
 * dependency-free ~150-line implementation keeps the vsix free of a second
 * node_modules subtree — the same policy as the vendored koffi/serialport.
 *
 * Everything the tools do lives in tools.ts (zero vscode imports): this
 * server runs inside VSCode, in a terminal, or headless on a CI machine —
 * the client (ZCode / Claude / OpenCode / Cursor / ...) spawns it directly:
 *
 *   node <extension-dir>/mcp/mcp-server.js
 *
 * Configuration (all optional):
 *   MRVC_MRS_INSTALL_PATH   explicit MRS install root
 *   MRVC_MCP_DEFAULT_ROOT   default scan root for mrvc_discover_projects
 *                           (otherwise the server's working directory)
 *
 * stdout carries ONLY protocol messages; diagnostics go to stderr.
 */
import * as fs from 'fs';
import * as path from 'path';
import { MCP_EXPORT_PACKAGE_NAME } from '../core/mcpExport';
import { setMemorySnapshotWarnHandler } from '../core/memoryUsage';
import { callTool, listTools, setServerShuttingDown, terminateChildren, SUPPORTED_PROTOCOL_VERSION } from './tools';

/** version string of a package.json (undefined when absent/unreadable/wrong package) */
function packageVersion(file: string, expectName?: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (expectName && (!pkg || pkg.name !== expectName)) return undefined;
    return typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

// Two layouts carry the version:
//  - in the extension (repo and installed): the bundle lives in <root>/mcp/
//    and package.json sits ONE level up (same depth as the old out/ spot) —
//    name-checked too, so a bundle copied into somebody else's npm package
//    never reports THAT package's version (0.3.7 round3 P3.2). The allowlist
//    carries BOTH of our own package names: the extension's "mrvc" and the
//    mrvc-ai ZCode plugin wrapper (its package.json is the wrapper bundle's
//    version source — the strict equality added in round3 had silently
//    knocked the wrapper down to 0.0.0)
//  - exported ("Export AI MCP Server", 0.3.7): the bundle sits BESIDE the
    //    package.json the export wrote — recognized by its package name, so an
    //    export dropped inside somebody else's package never reports THAT
    //    version
const MRVC_FAMILY_PACKAGE_NAMES = ['mrvc', 'mrvc-ai'];
const parentPkg = path.join(__dirname, '..', 'package.json');
const serverVersion =
  packageVersion(path.join(__dirname, 'package.json'), MCP_EXPORT_PACKAGE_NAME) ??
  MRVC_FAMILY_PACKAGE_NAMES.map((n) => packageVersion(parentPkg, n)).find((v) => v !== undefined) ??
  '0.0.0'; // unnamed server is acceptable — never crash over branding

interface JsonRpcRequest {
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

function send(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function sendResult(id: number | string | null, result: Record<string, unknown>): void {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id: number | string | null, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

const PARSE_ERROR = -32700;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** tools/call requests currently running, keyed by String(msg.id) — a
 *  notifications/cancelled carrying that requestId aborts the controller,
 *  which tools.ts turns into a process-tree kill (round16 P3 #98). */
const inFlight = new Map<string, AbortController>();

async function dispatch(msg: JsonRpcRequest): Promise<void> {
  // JSON-RPC: a message WITHOUT an id is a notification and never gets a
  // response. `id: null` is treated the same way — it cannot correlate a
  // response back to anything, and replying turns every notification into an
  // orphan id:null message on strict clients (round16 P3 #96).
  const id = msg.id;
  const hasId = id !== undefined && id !== null;
  const method = typeof msg.method === 'string' ? msg.method : '';
  if (!method) {
    if (hasId) sendError(id, INVALID_PARAMS, 'missing method');
    return;
  }
  if (method === 'initialize') {
    // Answer with the version THIS server implements — never an arbitrary
    // echo of the client's request (round16 P3 #97). MCP negotiation: the
    // server picks a version it supports; a client asking for an unsupported
    // revision must be answered with the supported one.
    if (hasId) {
      sendResult(id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'mrvc-mcp', version: serverVersion },
      });
    }
    return;
  }
  if (method === 'notifications/cancelled') {
    // params: { requestId, reason? } — abort the matching tools/call
    const params = (msg.params ?? {}) as { requestId?: unknown };
    const requestId = params.requestId;
    if (typeof requestId === 'string' || typeof requestId === 'number') {
      inFlight.get(String(requestId))?.abort();
    }
    return;
  }
  // every other notifications/* carries no id and expects no reply
  if (method.startsWith('notifications/')) {
    return;
  }
  if (method === 'ping') {
    if (hasId) sendResult(id, {});
    return;
  }
  if (method === 'tools/list') {
    if (hasId) sendResult(id, { tools: listTools() });
    return;
  }
  if (method === 'tools/call') {
    // DECISION (round16 P3 #96): a tools/call WITHOUT an id is never
    // executed. It would be a fire-and-forget side effect (build, write,
    // flash) whose outcome cannot be reported, and answering it would emit
    // an orphan id:null response. Dropped with a diagnostic on stderr.
    if (!hasId) {
      process.stderr.write('[mrvc-mcp] ignored a tools/call without an id (tool calls are requests, never notifications)\n');
      return;
    }
    const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
    if (typeof params.name !== 'string' || !params.name) {
      sendError(id, INVALID_PARAMS, 'tools/call requires a tool name');
      return;
    }
    const controller = new AbortController();
    const key = String(id);
    inFlight.set(key, controller);
    try {
      const result = await callTool(params.name, (params.arguments ?? {}) as Record<string, unknown>, { signal: controller.signal });
      sendResult(id, result);
    } catch (e) {
      // the only throw callTool itself makes is the unknown-tool case
      sendError(id, INVALID_PARAMS, e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.delete(key);
    }
    return;
  }
  if (hasId) {
    sendError(id, METHOD_NOT_FOUND, `method not found: ${method}`);
  }
}

function main(): void {
  // R20-P3-12 / R4-P3-1: route throttled memory-snapshot persistence warnings
  // to stderr (stdout carries MCP JSON-RPC frames exclusively).
  setMemorySnapshotWarnHandler((m) => {
    process.stderr.write(`[mrvc-mcp] ${m}\n`);
  });
  process.stderr.write(`[mrvc-mcp] server ready (v${serverVersion}) — protocol ${SUPPORTED_PROTOCOL_VERSION}\n`);
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(line) as JsonRpcRequest;
      } catch (e) {
        process.stderr.write(`[mrvc-mcp] unparseable line ignored: ${e instanceof Error ? e.message : String(e)}\n`);
        send({ jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'parse error' } });
        continue;
      }
      void dispatch(msg).then(
        () => undefined,
        (e) => {
          // a dispatch-layer crash must not kill the server — report and carry on
          process.stderr.write(`[mrvc-mcp] dispatch failed: ${e instanceof Error ? e.message : String(e)}\n`);
          if (msg && msg.id !== undefined && msg.id !== null) {
            sendError(msg.id as number | string, -32603, 'internal error');
          }
        }
      );
    }
  });
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): void => {
    if (shutdownPromise) return;
    // R8-P2-4: latch shutdown and abort every in-flight tools/call BEFORE
    // draining active/bridge children so continuations cannot spawn orphans
    // right before process.exit releases cross-process locks.
    setServerShuttingDown(true);
    for (const ac of inFlight.values()) {
      try {
        ac.abort();
      } catch {
        // best-effort abort
      }
    }
    shutdownPromise = terminateChildren({ shutdown: true }).then(
      () => process.exit(0),
      () => process.exit(0)
    );
  };
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
