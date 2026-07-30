/**
 * Terminal rendering.
 *
 * The host's terminal is the broadcast. HQ had a live host on video; a CLI arena
 * has this, so it is worth making it feel like a show rather than a log tail:
 * the question with its options, the countdown, then the field's answer
 * distribution and who was fastest.
 */

import type { LeaderboardRow } from '../server/arena.js';
import type { QuestionResult, RoundSummary, Submission } from '../core/types.js';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const C = {
  reset: useColor ? '[0m' : '',
  dim: useColor ? '[2m' : '',
  bold: useColor ? '[1m' : '',
  red: useColor ? '[31m' : '',
  green: useColor ? '[32m' : '',
  yellow: useColor ? '[33m' : '',
  blue: useColor ? '[34m' : '',
  magenta: useColor ? '[35m' : '',
  cyan: useColor ? '[36m' : '',
};

export function bold(s: string): string {
  return `${C.bold}${s}${C.reset}`;
}
export function dim(s: string): string {
  return `${C.dim}${s}${C.reset}`;
}
export function green(s: string): string {
  return `${C.green}${s}${C.reset}`;
}
export function red(s: string): string {
  return `${C.red}${s}${C.reset}`;
}
export function yellow(s: string): string {
  return `${C.yellow}${s}${C.reset}`;
}
export function cyan(s: string): string {
  return `${C.cyan}${s}${C.reset}`;
}
export function magenta(s: string): string {
  return `${C.magenta}${s}${C.reset}`;
}

export function banner(title: string, subtitle?: string): string {
  const width = Math.min(process.stdout.columns || 78, 78);
  const line = '━'.repeat(width);
  const out = [cyan(line), bold(center(title, width))];
  if (subtitle) out.push(dim(center(subtitle, width)));
  out.push(cyan(line));
  return out.join('\n');
}

function center(s: string, width: number): string {
  const pad = Math.max(0, Math.floor((width - visibleLength(s)) / 2));
  return ' '.repeat(pad) + s;
}

function visibleLength(s: string): number {
  return s.replace(/\[[0-9;]*m/g, '').length;
}

export function renderQuestion(input: {
  index: number;
  of: number;
  prompt: string;
  options?: string[] | undefined;
  timeLimitSec: number;
  difficulty: number;
}): string {
  const lines = [
    '',
    bold(`Question ${input.index}/${input.of}`) +
      dim(`  ·  difficulty ${'★'.repeat(Math.min(5, input.difficulty))}  ·  ${input.timeLimitSec}s`),
    '',
    `  ${input.prompt}`,
    '',
  ];
  if (input.options) {
    input.options.forEach((o, i) => {
      lines.push(`    ${bold(String.fromCharCode(65 + i))})  ${o}`);
    });
  } else {
    lines.push(dim('    (free-form — commit a hash, pay, then reveal)'));
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * The post-question reveal, which in HQ was the emotional payload of the whole
 * format: the correct answer, how the field split, and who is out.
 */
export function renderQuestionResult(
  result: QuestionResult,
  handleOf: (playerId: string) => string,
  options: string[] | null,
): string {
  const lines = ['', `  ${green('✓')} ${bold(result.correctAnswer)}`, ''];

  if (result.distribution && options) {
    const total = result.distribution.reduce((a, b) => a + b, 0);
    lines.push(dim('  How the field answered:'));
    result.distribution.forEach((count, i) => {
      const pct = total > 0 ? (count / total) * 100 : 0;
      const barWidth = Math.round(pct / 4);
      const isCorrect = options[i] === result.correctAnswer;
      const bar = (isCorrect ? green : red)('█'.repeat(barWidth) || '·');
      lines.push(
        `    ${String.fromCharCode(65 + i)}  ${bar} ${dim(`${pct.toFixed(0)}% (${count})`)}`,
      );
    });
    lines.push('');
  } else if (!result.distribution) {
    lines.push(dim('  Savage Mode: distribution withheld.'), '');
  }

  const correct = result.submissions.filter((s) => s.correct).sort((a, b) => a.arrivalRank - b.arrivalRank);
  if (correct.length > 0) {
    lines.push(dim('  Fastest correct:'));
    for (const s of correct.slice(0, 5)) {
      const tie = correct.filter((x) => x.arrivalRank === s.arrivalRank).length > 1;
      lines.push(
        `    ${rankLabel(s.arrivalRank)} ${cell(handleOf(s.playerId), 18)} ${cyan(
          `${s.latencyMs.toFixed(0)}ms`,
        )}${tie ? dim('  (tie — inside the rail\'s resolution)') : ''}`,
      );
    }
    lines.push('');
  }

  if (result.wipeout) {
    lines.push(`  ${yellow('WIPEOUT')} — nobody got it. The pot rolls over.`, '');
  }
  if (result.eliminated.length > 0) {
    lines.push(
      `  ${red('Eliminated:')} ${result.eliminated.map(handleOf).join(', ')}`,
      dim(`  ${result.survivors.length} still standing.`),
      '',
    );
  }
  return lines.join('\n');
}

function rankLabel(rank: number): string {
  if (rank === 1) return yellow('①');
  if (rank === 2) return dim('②');
  if (rank === 3) return dim('③');
  return dim(`${rank}.`);
}

export function renderSummary(summary: RoundSummary, handleOf: (id: string) => string): string {
  const lines = [
    '',
    banner('ROUND OVER', `${summary.roundId} · pot ${summary.potSats} sats`),
    '',
  ];

  if (summary.payouts.length === 0) {
    lines.push(`  ${yellow('No winners.')}`);
  } else {
    lines.push(bold('  Payouts'));
    for (const p of summary.payouts) {
      const note = p.ref ? dim(p.ref) : dim(p.reason);
      lines.push(
        `    ${cell(p.handle, 18)} ${green(`${p.amountSats} sats`.padStart(12))} ${dim(
          `${(p.share * 100).toFixed(1)}%`,
        )}  ${note}`,
      );
    }
  }

  if (summary.rolledOverSats > 0) {
    lines.push('', `  ${yellow('Rolled over')}: ${summary.rolledOverSats} sats into the next show.`);
  }
  if (summary.rakeSats > 0) {
    lines.push(`  ${dim(`House rake: ${summary.rakeSats} sats`)}`);
  }

  lines.push('', bold('  Elo movement'));
  const deltas = Object.entries(summary.eloDeltas).sort((a, b) => b[1] - a[1]);
  for (const [playerId, delta] of deltas) {
    const sign = delta >= 0 ? green(`+${delta.toFixed(1)}`) : red(delta.toFixed(1));
    lines.push(`    ${cell(handleOf(playerId), 18)} ${sign}`);
  }

  lines.push(
    '',
    dim(`  transcript ${summary.transcriptHash}`),
    dim(`  verify with: arena verify ${summary.roundId}`),
    '',
  );
  return lines.join('\n');
}

/** Pad to width, truncating with an ellipsis rather than blowing out the column. */
function cell(s: string, width: number): string {
  return s.length > width ? `${s.slice(0, width - 1)}…` : s.padEnd(width);
}

export function renderLeaderboard(rows: LeaderboardRow[]): string {
  if (rows.length === 0) return dim('\n  No players have finished a round yet.\n');
  const head =
    '  ' +
    'handle'.padEnd(18) +
    'kind'.padEnd(8) +
    'elo'.padStart(6) +
    'rnds'.padStart(6) +
    'acc%'.padStart(7) +
    'lat(ms)'.padStart(9) +
    'net sats'.padStart(11) +
    '  model';
  const lines = ['', bold(head), dim('  ' + '─'.repeat(head.length - 2))];
  for (const r of rows) {
    const net = r.netSats >= 0 ? green(String(r.netSats).padStart(11)) : red(String(r.netSats).padStart(11));
    lines.push(
      '  ' +
        cell(r.handle, 18) +
        cell(r.kind, 8) +
        String(r.elo).padStart(6) +
        String(r.rounds).padStart(6) +
        r.accuracy.toFixed(1).padStart(7) +
        (r.meanLatencyMs === null ? '—' : String(r.meanLatencyMs)).padStart(9) +
        net +
        '  ' +
        dim(r.modelId ?? ''),
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function renderSubmissionTable(subs: Submission[], handleOf: (id: string) => string): string {
  const lines = [
    dim('    rank  handle             latency   answer                    ok'),
  ];
  for (const s of [...subs].sort((a, b) => a.arrivalRank - b.arrivalRank)) {
    lines.push(
      `    ${String(s.arrivalRank).padStart(4)}  ${cell(handleOf(s.playerId), 18)} ${String(
        s.latencyMs.toFixed(0) + 'ms',
      ).padStart(8)}  ${(s.answer ?? '(no reveal)').slice(0, 24).padEnd(24)}  ${
        s.correct ? green('✓') : red('✗')
      }`,
    );
  }
  return lines.join('\n');
}
