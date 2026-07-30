/**
 * Hash-chained receipt log.
 *
 * A money game whose outcome is "whose transaction arrived first" is only as
 * trustworthy as the ordering record. A plain database row can be rewritten
 * after the fact; a hash chain cannot be edited without invalidating every
 * receipt after it. Each receipt commits to its predecessor, the arena signs the
 * head, and the head hash goes into the round summary.
 *
 * This does not make the operator trustless — it makes the operator *accountable*.
 * A player who kept their receipt can prove the log they were shown is not the
 * log that was later published.
 */

import { createHmac } from 'node:crypto';
import { canonicalJson, sha256Hex } from './ids.js';

export type ReceiptKind =
  | 'round.open'
  | 'player.seated'
  | 'question.commit'
  | 'question.open'
  | 'target.mint'
  | 'payment.observed'
  | 'answer.reveal'
  | 'question.close'
  | 'player.eliminated'
  | 'extralife.used'
  | 'payout'
  | 'round.final';

export interface Receipt {
  seq: number;
  kind: ReceiptKind;
  /** Monotonic nanoseconds, as a decimal string so JSON round-trips exactly. */
  atNanos: string;
  atIso: string;
  body: Record<string, unknown>;
  prevHash: string;
  hash: string;
  /** HMAC over `hash` with the arena's log key. Proves the arena issued it. */
  sig: string;
}

export const GENESIS_HASH = '0'.repeat(64);

export class ReceiptLog {
  private receipts: Receipt[] = [];
  private head = GENESIS_HASH;

  constructor(private readonly logKey: string) {}

  append(
    kind: ReceiptKind,
    body: Record<string, unknown>,
    atNanos: bigint,
    atIso: string,
  ): Receipt {
    const seq = this.receipts.length;
    const prevHash = this.head;
    const preimage = canonicalJson({
      seq,
      kind,
      atNanos: atNanos.toString(),
      atIso,
      body,
      prevHash,
    });
    const hash = sha256Hex(preimage);
    const sig = createHmac('sha256', this.logKey).update(hash).digest('hex');
    const receipt: Receipt = {
      seq,
      kind,
      atNanos: atNanos.toString(),
      atIso,
      body,
      prevHash,
      hash,
      sig,
    };
    this.receipts.push(receipt);
    this.head = hash;
    return receipt;
  }

  get transcriptHash(): string {
    return this.head;
  }

  get length(): number {
    return this.receipts.length;
  }

  all(): readonly Receipt[] {
    return this.receipts;
  }

  filter(kind: ReceiptKind): Receipt[] {
    return this.receipts.filter((r) => r.kind === kind);
  }
}

/**
 * Recompute the chain from a published transcript. Returns the first index that
 * fails, or null if the whole log is intact.
 */
export function verifyChain(
  receipts: readonly Receipt[],
  logKey?: string,
): { ok: true } | { ok: false; brokenAt: number; reason: string } {
  let prev = GENESIS_HASH;
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i]!;
    if (r.seq !== i) return { ok: false, brokenAt: i, reason: `seq ${r.seq} out of order` };
    if (r.prevHash !== prev) return { ok: false, brokenAt: i, reason: 'prevHash mismatch' };
    const expected = sha256Hex(
      canonicalJson({
        seq: r.seq,
        kind: r.kind,
        atNanos: r.atNanos,
        atIso: r.atIso,
        body: r.body,
        prevHash: r.prevHash,
      }),
    );
    if (expected !== r.hash) return { ok: false, brokenAt: i, reason: 'hash mismatch' };
    if (logKey) {
      const sig = createHmac('sha256', logKey).update(r.hash).digest('hex');
      if (sig !== r.sig) return { ok: false, brokenAt: i, reason: 'signature mismatch' };
    }
    prev = r.hash;
  }
  return { ok: true };
}

/**
 * Payment arrival times must be non-decreasing within a question, otherwise the
 * arena reordered submissions after the fact. Cheap, mechanical check a player
 * can run on a published transcript.
 */
export function verifyArrivalMonotonic(
  receipts: readonly Receipt[],
): { ok: true } | { ok: false; brokenAt: number; reason: string } {
  let last = -1n;
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i]!;
    if (r.kind !== 'payment.observed') continue;
    const at = BigInt(r.atNanos);
    if (at < last) {
      return { ok: false, brokenAt: i, reason: 'payment arrival went backwards' };
    }
    last = at;
  }
  return { ok: true };
}
