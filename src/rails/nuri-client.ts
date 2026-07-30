/**
 * Thin MCP client for connect.nuri.com.
 *
 * The Nuri Wallet Connector is itself an MCP server (public, no transport auth),
 * so the arena talks to it as a client. Two things it gives us:
 *
 *   1. Wallet onboarding — `wallet_create_start` / `wallet_link_start` return a
 *      connect.nuri.com approval URL the player opens and signs with a passkey.
 *      The passkey PRF and the private key stay in that browser; we only ever
 *      learn the public tuple (credential id + 33-byte client pubkey + EOA).
 *   2. Lightning receive — `lightning_receive_invoice` mints a real BOLT11 for a
 *      wallet tuple, and `lightning_receive_sync` reports what has settled.
 *
 * Note the asymmetry that shapes the whole design: Nuri exposes *receive* as one
 * tool call, but *send* is a three-step passkey-cosigned flow
 * (`wallet_send_prepare` → `wallet_send_cosign` → `wallet_send_complete`) that
 * needs a human tap in a browser. So the arena mints invoices and players pay them
 * from their own wallet; the arena never tries to move a player's money itself.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const NURI_MCP_URL = 'https://connect.nuri.com/mcp';

export interface NuriClientOptions {
  url?: string;
  /** Fail a call rather than hang the whole show on a slow upstream. */
  timeoutMs?: number;
}

export class NuriClient {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(opts: NuriClientOptions = {}) {
    this.url = opts.url ?? NURI_MCP_URL;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const client = new Client(
        { name: 'lightning-trivia-arena', version: '0.1.0' },
        { capabilities: {} },
      );
      const transport = new StreamableHTTPClientTransport(new URL(this.url));
      await client.connect(transport);
      this.client = client;
      return client;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  /** Call a Nuri tool and return its parsed JSON payload. */
  async call<T = Record<string, unknown>>(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const client = await this.connect();
    const res = await client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: this.timeoutMs,
    });
    if (res.isError) {
      throw new Error(`nuri:${tool} returned an error: ${textOf(res)}`);
    }
    const structured = (res as { structuredContent?: unknown }).structuredContent;
    if (structured && typeof structured === 'object') return structured as T;
    const text = textOf(res);
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { raw: text } as unknown as T;
    }
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (c) await c.close().catch(() => {});
  }

  // ---- Typed wrappers for the tools the arena actually uses -----------------

  async providerInfo(): Promise<Record<string, unknown>> {
    return this.call('wallet_provider_info', {});
  }

  /** Start creating a brand-new Nuri passkey wallet. Returns an approval URL. */
  async walletCreateStart(args: {
    identifier?: string;
    identifier_type?: 'phone' | 'email';
    return_url?: string;
  }): Promise<NuriSessionStart> {
    return this.call<NuriSessionStart>('wallet_create_start', args);
  }

  async walletCreateResult(sessionId: string): Promise<NuriSessionResult> {
    return this.call<NuriSessionResult>('wallet_create_result', { session_id: sessionId });
  }

  /** Link an existing Nuri wallet. Use only when the EOA is not already known. */
  async walletLinkStart(args: {
    cred_id_b64u?: string;
    credential_pubkey_b64u?: string;
    return_url?: string;
  }): Promise<NuriSessionStart> {
    return this.call<NuriSessionStart>('wallet_link_start', args);
  }

  async walletLinkResult(sessionId: string): Promise<NuriSessionResult> {
    return this.call<NuriSessionResult>('wallet_link_result', { session_id: sessionId });
  }

  async arkadeInfo(clientPublicKey33Hex: string, credIdB64u?: string): Promise<Record<string, unknown>> {
    return this.call('arkade_info', {
      client_public_key_33_hex: clientPublicKey33Hex,
      ...(credIdB64u ? { cred_id_b64u: credIdB64u } : {}),
    });
  }

  async receiveInvoice(args: {
    credIdB64u: string;
    clientPublicKey33Hex: string;
    amountSats: number;
    memo?: string;
  }): Promise<NuriInvoice> {
    return this.call<NuriInvoice>('lightning_receive_invoice', {
      cred_id_b64u: args.credIdB64u,
      client_public_key_33_hex: args.clientPublicKey33Hex,
      amount_sats: args.amountSats,
      ...(args.memo ? { memo: args.memo } : {}),
    });
  }

  async receiveSync(args: {
    credIdB64u: string;
    clientPublicKey33Hex: string;
  }): Promise<NuriReceiveSync> {
    return this.call<NuriReceiveSync>('lightning_receive_sync', {
      cred_id_b64u: args.credIdB64u,
      client_public_key_33_hex: args.clientPublicKey33Hex,
    });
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

// ---- Loose shapes for Nuri responses ---------------------------------------
// Deliberately permissive: this is a live third-party server and the arena should
// degrade to a clear error rather than crash a show if a field is renamed.

export interface NuriSessionStart {
  session_id?: string;
  approval_url?: string;
  expires_at?: string;
  [k: string]: unknown;
}

export interface NuriSessionResult {
  status?: string;
  session_id?: string;
  cred_id_b64u?: string;
  client_public_key_33_hex?: string;
  user_eoa?: string;
  eoa?: string;
  wallet?: string;
  lightning_address?: string;
  expires_at?: string;
  [k: string]: unknown;
}

export interface NuriInvoice {
  invoice?: string;
  bolt11?: string;
  payment_request?: string;
  payment_hash?: string;
  amount_sats?: number;
  expires_at?: string;
  [k: string]: unknown;
}

export interface NuriReceiveSync {
  /** Nuri has used a few shapes here; the rail probes all of them. */
  payments?: NuriPaymentRow[];
  settled?: NuriPaymentRow[];
  invoices?: NuriPaymentRow[];
  balance_sats?: number;
  [k: string]: unknown;
}

export interface NuriPaymentRow {
  payment_hash?: string;
  hash?: string;
  invoice?: string;
  bolt11?: string;
  status?: string;
  state?: string;
  settled?: boolean;
  amount_sats?: number;
  amount?: number;
  settled_at?: string;
  created_at?: string;
  [k: string]: unknown;
}

/** Normalise the several shapes `*_receive_sync` has been observed to return. */
export function extractSettledRows(sync: NuriReceiveSync): NuriPaymentRow[] {
  const buckets = [sync.payments, sync.settled, sync.invoices].filter(Array.isArray) as NuriPaymentRow[][];
  const rows = buckets.flat();
  return rows.filter((r) => {
    if (r.settled === true) return true;
    const s = (r.status ?? r.state ?? '').toLowerCase();
    return s === 'settled' || s === 'paid' || s === 'complete' || s === 'completed' || s === 'success';
  });
}

export function rowHash(r: NuriPaymentRow): string | undefined {
  return r.payment_hash ?? r.hash;
}

export function invoiceOf(i: NuriInvoice): string | undefined {
  return i.invoice ?? i.bolt11 ?? i.payment_request;
}
