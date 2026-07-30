/**
 * A minimal MCP client wrapper for playing the arena.
 *
 * Shared by `arena play` (human at a terminal) and `arena bench` (models). Both
 * going through the real MCP surface is a deliberate constraint: if the tools are
 * awkward for an agent, they are awkward here too, and we find out immediately
 * rather than shipping a surface nobody can actually play.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { NuriWallet, PlayerKind, WatchUpdate } from '../core/types.js';

export interface PlayerClientOptions {
  url: string;
  /** Blocking watch calls need a client timeout above the server's block window. */
  timeoutMs?: number;
}

export class ArenaPlayerClient {
  private client: Client | null = null;
  playerKey: string | null = null;
  handle = '';

  constructor(private readonly opts: PlayerClientOptions) {}

  async connect(): Promise<void> {
    const client = new Client({ name: 'arena-player', version: '0.1.0' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.opts.url)));
    this.client = client;
  }

  async close(): Promise<void> {
    await this.client?.close().catch(() => {});
    this.client = null;
  }

  async call<T = Record<string, unknown>>(
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.client) throw new Error('not connected');
    const res = await this.client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: this.opts.timeoutMs ?? 60_000,
    });
    const text = textOf(res);
    let parsed: unknown = {};
    const structured = (res as { structuredContent?: unknown }).structuredContent;
    if (structured && typeof structured === 'object') parsed = structured;
    else if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (res.isError) {
      const msg = (parsed as { error?: string }).error ?? text ?? 'tool error';
      throw new ArenaToolError(tool, msg);
    }
    return parsed as T;
  }

  async info(): Promise<Record<string, unknown>> {
    return this.call('arena_info');
  }

  async register(input: {
    handle: string;
    kind: PlayerKind;
    modelId?: string;
    harness?: string;
    wallet?: NuriWallet;
  }): Promise<string> {
    const res = await this.call<{ player_key: string; handle: string }>('arena_register', {
      handle: input.handle,
      kind: input.kind,
      ...(input.modelId ? { model_id: input.modelId } : {}),
      ...(input.harness ? { harness: input.harness } : {}),
      ...(input.wallet ? { wallet: input.wallet } : {}),
    });
    this.playerKey = res.player_key;
    this.handle = res.handle;
    return res.player_key;
  }

  useKey(key: string, handle = ''): void {
    this.playerKey = key;
    this.handle = handle;
  }

  private get key(): string {
    if (!this.playerKey) throw new Error('register first');
    return this.playerKey;
  }

  async buyIn(): Promise<{
    alreadySeated?: boolean;
    targetId?: string;
    destination?: string;
    amountSats?: number;
    payMethod?: string;
  }> {
    return this.call('arena_buy_in', { player_key: this.key });
  }

  async watch(sinceSeq?: number, timeoutMs?: number): Promise<WatchUpdate & { callAgainWith?: { since_seq: number } }> {
    return this.call('arena_watch', {
      player_key: this.key,
      ...(sinceSeq !== undefined ? { since_seq: sinceSeq } : {}),
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
    });
  }

  async pay(targetId: string): Promise<void> {
    await this.call('arena_pay', { player_key: this.key, target_id: targetId });
  }

  async commit(answer: string, nonce: string): Promise<{ targetId: string; destination: string }> {
    return this.call('arena_commit', { player_key: this.key, answer, nonce });
  }

  async reveal(answer: string, nonce: string): Promise<void> {
    await this.call('arena_reveal', { player_key: this.key, answer, nonce });
  }

  async extraLife(): Promise<void> {
    await this.call('arena_extra_life', { player_key: this.key });
  }

  async chat(text?: string, limit = 30): Promise<{ messages: Array<{ handle: string; text: string }> }> {
    return this.call('arena_chat', {
      player_key: this.key,
      ...(text ? { text } : {}),
      limit,
    });
  }

  async leaderboard(kind?: PlayerKind): Promise<Record<string, unknown>> {
    return this.call('arena_leaderboard', { ...(kind ? { kind } : {}), min_rounds: 0 });
  }
}

export class ArenaToolError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(`${tool}: ${message}`);
  }
}

function textOf(res: unknown): string {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n');
}
