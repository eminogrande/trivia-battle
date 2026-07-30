/**
 * MCP entrypoint. Two transports:
 *
 *   stdio            — for Claude Code / Claude Desktop / any local MCP client
 *   streamable HTTP  — for ChatGPT connectors and remote agents
 *
 * Both wrap the same Arena instance, so a human on stdio and a fleet of models
 * over HTTP are in the same round competing for the same pot. That is the point:
 * the mixed field is the product.
 */

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Store, defaultStoreDir } from '../core/store.js';
import { systemClock } from '../core/clock.js';
import { buildRail } from '../rails/index.js';
import { Arena } from '../server/arena.js';
import { buildMcpServer } from './server.js';
import type { RailName } from '../core/types.js';

export interface RunMcpOptions {
  transport: 'stdio' | 'http';
  port?: number;
  host?: string;
  rail?: RailName;
  storeDir?: string;
  packDir?: string;
  operatorToken?: string;
  /** Reuse an existing arena (the CLI does this so `arena host` serves MCP too). */
  arena?: Arena;
}

export function buildArena(opts: Pick<RunMcpOptions, 'rail' | 'storeDir' | 'packDir' | 'operatorToken'>): Arena {
  const storeDir = opts.storeDir ?? defaultStoreDir();
  const store = new Store({ dir: storeDir });
  const rail = buildRail({
    rail: opts.rail ?? (process.env.ARENA_RAIL as RailName) ?? 'mock',
    clock: systemClock,
    storeDir,
  });
  return new Arena({
    store,
    rail,
    clock: systemClock,
    ...(opts.packDir ? { packDir: opts.packDir } : {}),
    // A stable log key matters: player_keys and receipt signatures are both derived
    // from it, so a restart with a fresh key would invalidate every player's key.
    logKey: process.env.ARENA_LOG_KEY ?? loadOrCreateLogKey(storeDir),
    ...(opts.operatorToken ?? process.env.ARENA_OPERATOR_TOKEN
      ? { operatorToken: opts.operatorToken ?? process.env.ARENA_OPERATOR_TOKEN! }
      : {}),
  });
}

export async function runMcp(opts: RunMcpOptions): Promise<void> {
  const arena = opts.arena ?? buildArena(opts);

  if (opts.transport === 'stdio') {
    const server = buildMcpServer({ arena });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // Nothing may be written to stdout: it is the MCP framing channel.
    process.stderr.write('[arena-mcp] listening on stdio\n');
    return;
  }

  const port = opts.port ?? Number(process.env.PORT ?? 8787);
  const host = opts.host ?? '127.0.0.1';

  // One MCP server per session. Sessions are how a remote client keeps its
  // notification stream; sharing one across clients would cross their wires.
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport }>();

  const http = createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          rail: arena.rail.name,
          resolutionMs: arena.rail.resolutionMs,
          round: arena.currentRound?.id ?? null,
          phase: arena.currentRound?.currentPhase ?? null,
          sessions: sessions.size,
        }),
      );
      return;
    }
    if (!req.url?.startsWith('/mcp')) {
      res.writeHead(404).end('not found');
      return;
    }

    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let entry = sessionId ? sessions.get(sessionId) : undefined;

    if (!entry) {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport });
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      const server = buildMcpServer({ arena });
      await server.connect(transport);
      entry = { transport };
    }

    await entry.transport.handleRequest(req, res);
  });

  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  process.stderr.write(
    `[arena-mcp] streamable HTTP on http://${host}:${port}/mcp (rail: ${arena.rail.name})\n`,
  );
}

/**
 * The log key signs receipts and mints player keys, so it has to survive a restart:
 * a fresh key would invalidate every player_key already handed out and break
 * verification of every past transcript.
 */
function loadOrCreateLogKey(storeDir: string): string {
  const path = join(storeDir, 'log-key');
  if (existsSync(path)) return readFileSync(path, 'utf8').trim();
  mkdirSync(storeDir, { recursive: true });
  const key = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  return key;
}

// Direct execution: `node src/mcp/main.ts` / `arena-mcp`
if (process.argv[1] && /mcp[\\/]main\.(ts|js|mjs)$/.test(process.argv[1])) {
  const transport = process.argv.includes('--http') ? 'http' : 'stdio';
  runMcp({ transport }).catch((err) => {
    process.stderr.write(`[arena-mcp] fatal: ${String(err)}\n`);
    process.exit(1);
  });
}
