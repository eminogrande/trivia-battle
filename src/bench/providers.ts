/**
 * Model providers for the benchmark harness.
 *
 * Deliberately tiny and dependency-free: raw fetch against the Messages API and
 * against any OpenAI-compatible endpoint. A benchmark that measures latency should
 * not have an SDK's retry logic and connection pooling silently editing the numbers
 * it reports.
 *
 * The `echo` provider answers instantly with a fixed choice. It is there so you can
 * shake out the arena's plumbing at full speed without spending a token.
 */

export interface AnswerRequest {
  prompt: string;
  options?: string[] | undefined;
  /** Milliseconds left before the question closes. Passed to the model as pressure. */
  msRemaining: number;
  category: string;
  /** Free-form questions want the raw answer; choice questions want a letter. */
  freeForm: boolean;
}

export interface AnswerResponse {
  /** For choice questions: "A"/"B"/"C". For free-form: the answer itself. */
  answer: string;
  /** Wall time spent inside the provider call. The number the benchmark is about. */
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  raw?: string;
}

export interface Provider {
  readonly name: string;
  answer(modelId: string, req: AnswerRequest): Promise<AnswerResponse>;
}

const CHOICE_SYSTEM =
  'You are competing in a live speed trivia battle against other AI models and against humans. ' +
  'Real bitcoin is on the line and the FIRST correct answer to arrive wins. ' +
  'Reply with the single letter of your answer and nothing else. No explanation, no punctuation.';

const FREEFORM_SYSTEM =
  'You are competing in a live speed contest against other AI models and against humans. ' +
  'Real bitcoin is on the line and the FIRST correct answer to arrive wins. ' +
  'Reply with ONLY the final answer — no working, no explanation, no units, no markdown. ' +
  'If the answer is a number, give just the number. If it is code, give just the code.';

export function buildProvider(opts: {
  provider: string;
  baseUrl?: string;
  maxTokens: number;
  thinking: boolean;
}): Provider {
  switch (opts.provider) {
    case 'anthropic':
      return new AnthropicProvider(opts.maxTokens, opts.thinking);
    case 'openai-compatible':
      return new OpenAICompatibleProvider(
        opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
        opts.maxTokens,
      );
    case 'echo':
      return new EchoProvider();
    default:
      throw new Error(`unknown provider "${opts.provider}" (anthropic | openai-compatible | echo)`);
  }
}

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';

  constructor(
    private readonly maxTokens: number,
    private readonly thinking: boolean,
  ) {}

  async answer(modelId: string, req: AnswerRequest): Promise<AnswerResponse> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');

    const body: Record<string, unknown> = {
      model: modelId,
      max_tokens: this.maxTokens,
      system: req.freeForm ? FREEFORM_SYSTEM : CHOICE_SYSTEM,
      messages: [{ role: 'user', content: renderPrompt(req) }],
    };
    // Thinking needs headroom above the budget or the API rejects it.
    if (this.thinking) {
      const budget = Math.max(1024, Math.floor(this.maxTokens / 2));
      body.thinking = { type: 'enabled', budget_tokens: budget };
      body.max_tokens = budget + this.maxTokens;
    }

    const t0 = process.hrtime.bigint();
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });
    const latencyMs = Number(process.hrtime.bigint() - t0) / 1e6;
    if (!res.ok) {
      throw new Error(`anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const text = (json.content ?? [])
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text!)
      .join('')
      .trim();
    return {
      answer: text,
      latencyMs,
      ...(json.usage?.input_tokens !== undefined ? { inputTokens: json.usage.input_tokens } : {}),
      ...(json.usage?.output_tokens !== undefined ? { outputTokens: json.usage.output_tokens } : {}),
      raw: text,
    };
  }
}

export class OpenAICompatibleProvider implements Provider {
  readonly name = 'openai-compatible';

  constructor(
    private readonly baseUrl: string,
    private readonly maxTokens: number,
  ) {}

  async answer(modelId: string, req: AnswerRequest): Promise<AnswerResponse> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
    const t0 = process.hrtime.bigint();
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: modelId,
        max_completion_tokens: this.maxTokens,
        messages: [
          { role: 'system', content: req.freeForm ? FREEFORM_SYSTEM : CHOICE_SYSTEM },
          { role: 'user', content: renderPrompt(req) },
        ],
      }),
    });
    const latencyMs = Number(process.hrtime.bigint() - t0) / 1e6;
    if (!res.ok) {
      throw new Error(`openai-compatible ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = (json.choices?.[0]?.message?.content ?? '').trim();
    return {
      answer: text,
      latencyMs,
      ...(json.usage?.prompt_tokens !== undefined ? { inputTokens: json.usage.prompt_tokens } : {}),
      ...(json.usage?.completion_tokens !== undefined
        ? { outputTokens: json.usage.completion_tokens }
        : {}),
      raw: text,
    };
  }
}

/** Answers instantly. For exercising the arena, not for measuring anything. */
export class EchoProvider implements Provider {
  readonly name = 'echo';

  async answer(_modelId: string, req: AnswerRequest): Promise<AnswerResponse> {
    const t0 = process.hrtime.bigint();
    // A little jitter so ties and rank-sharing actually get exercised.
    await new Promise((r) => setTimeout(r, 20 + Math.random() * 120));
    const answer = req.freeForm
      ? '0'
      : String.fromCharCode(65 + Math.floor(Math.random() * (req.options?.length ?? 3)));
    return { answer, latencyMs: Number(process.hrtime.bigint() - t0) / 1e6 };
  }
}

function renderPrompt(req: AnswerRequest): string {
  const lines = [req.prompt];
  if (req.options && req.options.length > 0) {
    lines.push('');
    req.options.forEach((o, i) => lines.push(`${String.fromCharCode(65 + i)}) ${o}`));
    lines.push('', 'Answer with one letter only.');
  } else {
    lines.push('', 'Answer with only the final answer.');
  }
  lines.push('', `You have ${(req.msRemaining / 1000).toFixed(1)} seconds. Be fast.`);
  return lines.join('\n');
}
