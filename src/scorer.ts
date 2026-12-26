// Scorers for the repair. The model is labour, not judge: it scores items
// with the pipeline's own prompt; code decides whether those scores are
// written (see verify.ts).

import { parseAnalysis, scoringPrompt } from './analysis.ts';
import type { Analysis, PendingScore } from './domain.ts';
import { describeStatus, type HttpClient } from './http.ts';
import { registerSecret } from './log.ts';
import { sampleScore } from './sim/world.ts';

export interface ScoreUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export interface ScoreResult {
  readonly analysis: Analysis;
  readonly usage: ScoreUsage;
  /** True when a model was called (counts toward the run's cost line). */
  readonly modelCall: boolean;
}

export interface Scorer {
  /** Shown in the control room, e.g. "llm:openrouter/<model>". */
  readonly kind: string;
  score(item: PendingScore): Promise<ScoreResult>;
}

export class ScorerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScorerError';
  }
}

/**
 * OpenAI-compatible chat completions (OpenRouter and most gateways). On the
 * Sprite, baseUrl is the OpenRouter connector gateway URL and no key is held;
 * locally a key may come from FAROL_LLM_API_KEY.
 */
export function createLlmScorer(opts: { baseUrl: string; model: string; http: HttpClient; apiKey?: string | null; timeoutMs?: number }): Scorer {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const key = opts.apiKey ?? null;
  registerSecret(key);
  return {
    kind: `llm:${opts.model}`,
    async score(item) {
      const { system, user } = scoringPrompt({ title: item.title, url: item.url, source: item.source_kind, author: item.author, content: item.content });
      const res = await opts.http.request('POST', `${base}/chat/completions`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        body: {
          model: opts.model,
          temperature: 0,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        },
        retries: 1,
        timeoutMs: opts.timeoutMs ?? 60_000,
      });
      if (res.status !== 200) throw new ScorerError(`model call for item ${item.id}: ${describeStatus(res)}`);
      const body = res.json as { choices?: { message?: { content?: unknown } }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null;
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new ScorerError(`model call for item ${item.id}: no message content`);
      const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      return {
        analysis: parseAnalysis(content),
        usage: { promptTokens: n(body?.usage?.prompt_tokens), completionTokens: n(body?.usage?.completion_tokens) },
        modelCall: true,
      };
    },
  };
}

/**
 * SAMPLE-only scorer with no model call: a deterministic score with the shape
 * of the feed's distribution. Labeled in every run that uses it. The app
 * never wires it to the LIVE source.
 */
export function createSampleHeuristicScorer(seed = 424242): Scorer {
  return {
    kind: 'sample-heuristic (no model call, SAMPLE only)',
    async score(item) {
      const score = sampleScore(seed, item.id);
      return {
        analysis: { score, reason: 'SAMPLE heuristic score, no model call.', summary: `Synthetic summary of ${item.title}`, tags: ['sample'] },
        usage: { promptTokens: 0, completionTokens: 0 },
        modelCall: false,
      };
    },
  };
}
