/**
 * Player keys.
 *
 * MCP calls arrive without any inherent identity, and the arena cannot let one
 * agent submit answers as another when sats are on the line. So registration hands
 * back a `player_key` of the form `<playerId>.<mac>`, where the MAC is an HMAC of
 * the id under the arena's log key. It is verifiable without storing anything
 * extra, it cannot be forged without the arena's key, and it is safe to hand to an
 * agent to keep in its context.
 *
 * This is bearer-token security: whoever holds the key is the player. Adequate for
 * an arena you invite people into, and the right shape to swap for real
 * per-connection auth later — nothing else in the codebase knows how identity is
 * proven.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export function issuePlayerKey(playerId: string, logKey: string): string {
  return `${playerId}.${mac(playerId, logKey)}`;
}

export function verifyPlayerKey(playerKey: string, logKey: string): string | null {
  const idx = playerKey.lastIndexOf('.');
  if (idx <= 0) return null;
  const playerId = playerKey.slice(0, idx);
  const given = playerKey.slice(idx + 1);
  const expected = mac(playerId, logKey);
  if (given.length !== expected.length) return null;
  // Constant-time, so a caller cannot narrow the MAC one byte at a time.
  if (!timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'))) return null;
  return playerId;
}

function mac(playerId: string, logKey: string): string {
  return createHmac('sha256', logKey).update(`arena-player-v1:${playerId}`).digest('hex').slice(0, 32);
}
