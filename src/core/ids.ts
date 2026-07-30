import { createHash, randomBytes, randomUUID } from 'node:crypto';

export function uid(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function uuid(): string {
  return randomUUID();
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Random salt used to commit to a question before revealing it. */
export function salt(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Canonical JSON: keys sorted at every level, no incidental whitespace. Needed so
 * a commitment hash computed by the arena and one recomputed by a suspicious
 * player agree byte for byte.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(',')}}`;
}

/** The answer commitment a player sends before paying, for free-form questions. */
export function answerCommitment(answer: string, nonce: string): string {
  return sha256Hex(`arena-answer-v1:${nonce}:${answer.trim()}`);
}
