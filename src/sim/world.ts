// SAMPLE world: a simulated Horizon pipeline for stall and repair testing.
// Every item it makes is synthetic and says so (title prefix "Sample", host
// sample.farol.invalid). It models the three stages Farol reasons about:
//   collector  – runs at the configured slots, inserts `raw` items;
//   scorer     – scores a raw item ~8 s after its fetch (status `scored`);
//   projection – dedups and projects a scored item ~5 s later (status `deduped`, visible in the feed).
// Each stage can be down over one interval [since, until); a stalled stage
// resumes at `until` and works through its backlog, like the real worker.

import { parseAnalysis } from '../analysis.ts';
import type { Analysis, PendingScore } from '../domain.ts';
import type { ItemStatus } from '../horizon/wire.ts';
import { latestSlotAtOrBefore, MINUTE_MS, slotsBetween, type LocalTime } from '../time.ts';

export type Stage = 'collector' | 'scorer' | 'projection';

export interface FaultInterval {
  readonly since: string;
  readonly until: string | null;
}

export interface SimItem {
  id: number;
  sourceKind: string;
  sourceName: string;
  title: string;
  url: string;
  author: string;
  content: string;
  publishedAt: string;
  fetchedAt: string;
  status: ItemStatus;
  score: number | null;
  scoreReason: string;
  summary: string;
  tags: string[];
  scoredAt: string | null;
  projectedAt: string | null;
  scoredBy: 'builtin' | 'fallback' | null;
}

export interface SimEvent {
  readonly at: string;
  readonly kind: string;
  readonly detail: string;
}

export interface SimState {
  version: 1;
  seed: number;
  nextId: number;
  advancedTo: string;
  items: SimItem[];
  faults: Record<Stage, FaultInterval | null>;
  events: SimEvent[];
}

export interface SimOptions {
  readonly slots: readonly LocalTime[];
  readonly timezone: string;
  readonly historyDays: number;
  readonly retainDays: number;
}

export type BreakMode = 'scoring' | 'scoring+projection' | 'collection';

export const BREAK_MODES: Readonly<Record<BreakMode, string>> = {
  scoring: 'Scoring queue stall: the built-in scorer stops. Repairable; the repair should verify.',
  'scoring+projection': 'Scoring stall plus a dead dedup stage: the repair scores items but they never reach the feed, so verification fails and Farol rolls back.',
  collection: 'Collector stall: the last due collection never ran. Outside the repair allowlist; Farol escalates.',
};

const SCORER_DELAY_MS = 8_000;
const PROJECTION_DELAY_MS = 5_000;

/** Deterministic PRNG (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer score in 0..10, roughly normal around 5 (sd ~1.7), the shape of the real feed. */
export function sampleScore(seed: number, id: number): number {
  const r = prng((seed ^ Math.imul(id, 2654435761)) >>> 0);
  const z = (r() + r() + r() + r() - 2) * Math.sqrt(3); // ~N(0,1)
  return Math.min(10, Math.max(0, Math.round(5.2 + 1.7 * z)));
}

const TOPICS = [
  'open-weight model release notes',
  'coding agent harness changelog',
  'local inference runtime benchmark',
  'MCP server for a developer tool',
  'prompt caching cost write-up',
  'quantization guide for consumer GPUs',
  'AI IDE plugin update',
  'agent evaluation framework repository',
  'context engineering practice thread',
  'model API pricing change',
];
/** Second half of a synthetic headline, picked from the item id so the main random stream is untouched. */
const ANGLES = [
  'for a Rust codebase',
  'from a two-person lab',
  'after a security incident',
  'with a 1M-token context',
  'on a single laptop',
  'in a Portuguese-language community',
  'with a public eval set',
  'behind an enterprise paywall',
  'for offline phones',
  'in a 30-line example',
  'after a licence change',
  'with a reproducible benchmark',
];
/** Every 6th id or so re-reports the previous item's story from another source: a genuine duplicate for the brief's dedupe. */
const angleOf = (id: number): { angle: string; duplicate: boolean } => {
  const h = Math.imul(id ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  return { angle: ANGLES[h % ANGLES.length] ?? 'in brief', duplicate: (h >>> 8) % 6 === 0 };
};

const SOURCES: ReadonlyArray<readonly [string, string]> = [
  ['rss', 'Sample source A (rss)'],
  ['hackernews', 'Sample source B (hackernews)'],
  ['reddit', 'Sample source C (reddit)'],
];

const ms = (iso: string): number => Date.parse(iso);
const isoOf = (t: number): string => new Date(t).toISOString();

function downAt(f: FaultInterval | null, t: number): boolean {
  if (!f) return false;
  return t >= ms(f.since) && (f.until === null || t < ms(f.until));
}

/** First instant >= t at which the stage is up, or null if it is still down at `now`. */
function firstUpAt(f: FaultInterval | null, t: number, now: number): number | null {
  if (!downAt(f, t)) return t;
  if (f?.until === null || f === null) return null;
  const until = ms(f.until);
  return until <= now ? until : null;
}

export class SimWorld {
  readonly state: SimState;
  readonly opts: SimOptions;

  constructor(state: SimState, opts: SimOptions) {
    this.state = state;
    this.opts = opts;
  }

  static create(now: Date, opts: SimOptions, seed = 20261226): SimWorld {
    const start = new Date(now.getTime() - opts.historyDays * 24 * 60 * MINUTE_MS);
    const world = new SimWorld(
      { version: 1, seed, nextId: 1001, advancedTo: start.toISOString(), items: [], faults: { collector: null, scorer: null, projection: null }, events: [] },
      opts,
    );
    world.event(now, 'seed', `SAMPLE world created with ${opts.historyDays} days of synthetic history`);
    world.advance(now);
    return world;
  }

  private event(at: Date, kind: string, detail: string): void {
    this.state.events.push({ at: at.toISOString(), kind, detail });
    if (this.state.events.length > 200) this.state.events.splice(0, this.state.events.length - 200);
  }

  private collect(at: number, label: string): number {
    const r = prng((this.state.seed ^ at) >>> 0);
    const n = 10 + Math.floor(r() * 7);
    let previous: string | null = null;
    for (let i = 0; i < n; i++) {
      const id = this.state.nextId;
      this.state.nextId += 1 + (r() < 0.15 ? 1 : 0); // the real id sequence has gaps
      const [kind, name] = SOURCES[Math.floor(r() * SOURCES.length)] ?? SOURCES[0] ?? ['rss', 'Sample source'];
      const topic = TOPICS[Math.floor(r() * TOPICS.length)] ?? 'item';
      const a = angleOf(id);
      const story: string = a.duplicate && previous !== null ? previous : `${topic} ${a.angle}`;
      previous = story;
      this.state.items.push({
        id,
        sourceKind: kind,
        sourceName: name,
        title: `Sample: ${story} (#${id})`,
        url: `https://sample.farol.invalid/items/${id}`,
        author: 'sample',
        content: `Synthetic SAMPLE item generated by the Farol simulator (${label}). Not real news.`,
        publishedAt: isoOf(at - Math.floor(r() * 20 * 60) * MINUTE_MS),
        fetchedAt: isoOf(at + 1000 + i * 100),
        status: 'raw',
        score: null,
        scoreReason: '',
        summary: '',
        tags: [],
        scoredAt: null,
        projectedAt: null,
        scoredBy: null,
      });
    }
    return n;
  }

  /** Materializes collections, built-in scoring and projection up to `now`. Idempotent. */
  advance(now: Date): void {
    const nowMs = now.getTime();
    const from = new Date(ms(this.state.advancedTo));
    if (nowMs > from.getTime()) {
      for (const slot of slotsBetween(from, now, this.opts.slots, this.opts.timezone)) {
        if (!downAt(this.state.faults.collector, slot.getTime())) this.collect(slot.getTime(), 'scheduled collection');
      }
      this.state.advancedTo = now.toISOString();
    }
    for (const it of this.state.items) {
      if (it.status === 'raw') {
        const at = firstUpAt(this.state.faults.scorer, ms(it.fetchedAt) + SCORER_DELAY_MS, nowMs);
        if (at !== null && at <= nowMs) {
          const score = sampleScore(this.state.seed, it.id);
          Object.assign(it, { status: 'scored', score, scoreReason: 'SAMPLE built-in scorer', summary: `Synthetic summary of ${it.title}`, tags: ['sample'], scoredAt: isoOf(at), scoredBy: 'builtin' });
        }
      }
      if (it.status === 'scored' && it.scoredAt !== null) {
        const at = firstUpAt(this.state.faults.projection, ms(it.scoredAt) + PROJECTION_DELAY_MS, nowMs);
        if (at !== null && at <= nowMs) {
          it.status = it.id % 11 === 0 ? 'duplicate' : 'deduped';
          it.projectedAt = it.status === 'deduped' ? isoOf(at) : null;
        }
      }
    }
    const cutoff = nowMs - this.opts.retainDays * 24 * 60 * MINUTE_MS;
    this.state.items = this.state.items.filter((it) => ms(it.fetchedAt) >= cutoff);
    for (const stage of ['collector', 'scorer', 'projection'] as const) {
      const f = this.state.faults[stage];
      if (f?.until && ms(f.until) <= nowMs) {
        this.state.faults[stage] = null;
        this.event(new Date(ms(f.until)), 'heal', `SAMPLE ${stage} recovered`);
      }
    }
  }

  /** Simulated incident on demand (the control room's break-it-now). Rewrites SAMPLE history and says so. */
  breakPipeline(now: Date, mode: BreakMode, opts: { stallAgeMin: number; healAfterMin: number }): string {
    this.advance(now);
    const nowMs = now.getTime();
    const until = isoOf(nowMs + opts.healAfterMin * MINUTE_MS);
    if (mode === 'collection') {
      const slot = latestSlotAtOrBefore(new Date(nowMs - 45 * MINUTE_MS), this.opts.slots, this.opts.timezone).getTime();
      const since = slot - MINUTE_MS;
      this.state.faults.collector = { since: isoOf(since), until };
      const before = this.state.items.length;
      this.state.items = this.state.items.filter((it) => ms(it.fetchedAt) < since);
      const detail = `SAMPLE collector stalled since ${isoOf(since)}: the ${isoOf(slot)} collection never ran (${before - this.state.items.length} sample items removed). Auto-heals at ${until}.`;
      this.event(now, 'break', detail);
      return detail;
    }
    const since = nowMs - opts.stallAgeMin * MINUTE_MS;
    this.state.faults.scorer = { since: isoOf(since), until };
    if (mode === 'scoring+projection') this.state.faults.projection = { since: isoOf(since), until };
    let reset = 0;
    for (const it of this.state.items) {
      if (it.scoredAt !== null && ms(it.scoredAt) >= since && it.scoredBy === 'builtin') {
        Object.assign(it, { status: 'raw', score: null, scoreReason: '', summary: '', tags: [], scoredAt: null, projectedAt: null, scoredBy: null });
        reset++;
      }
    }
    const added = this.collect(since + 2 * MINUTE_MS, 'manual collection after the scorer died');
    const what = mode === 'scoring' ? 'scorer' : 'scorer and dedup/projection';
    const detail = `SAMPLE ${what} stalled since ${isoOf(since)}; a collection at ${isoOf(since + 2 * MINUTE_MS)} left ${added + reset} items unscored. Auto-heals at ${until}.`;
    this.event(now, 'break', detail);
    return detail;
  }

  healAll(now: Date): void {
    this.advance(now);
    for (const stage of ['collector', 'scorer', 'projection'] as const) {
      if (this.state.faults[stage]) this.state.faults[stage] = { since: this.state.faults[stage].since, until: now.toISOString() };
    }
    this.advance(now);
  }

  // ---- read model, same shapes as the Horizon API ----

  feed(now: Date, q: { periodDays: number | null; page: number; pageSize: number }): { items: Record<string, unknown>[]; total: number; page: number; page_size: number } {
    this.advance(now);
    const from = q.periodDays === null ? 0 : now.getTime() - q.periodDays * 24 * 60 * MINUTE_MS;
    const visible = this.state.items
      .filter((it) => it.status === 'deduped' && it.projectedAt !== null && ms(it.publishedAt) >= from)
      .sort((a, b) => ms(b.publishedAt) - ms(a.publishedAt) || b.id - a.id);
    const page = visible.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    return {
      items: page.map((it) => ({
        item_id: it.id,
        source_id: 1,
        source_kind: it.sourceKind,
        source_name: it.sourceName,
        title: it.title,
        url: it.url,
        summary: it.summary,
        title_pt: '',
        summary_pt: '',
        score_reason: it.scoreReason,
        score: it.score,
        tags: it.tags,
        published_at: it.publishedAt,
        cluster_id: null,
        duplicate_count: 0,
        projected_at: it.projectedAt,
        likes: 0,
        user_vote: 0,
      })),
      total: visible.length,
      page: q.page,
      page_size: q.pageSize,
    };
  }

  item(now: Date, id: number): Record<string, unknown> | null {
    this.advance(now);
    const it = this.state.items.find((x) => x.id === id);
    if (!it) return null;
    return {
      id: it.id,
      source_id: 1,
      source_kind: it.sourceKind,
      source_name: it.sourceName,
      title: it.title,
      url: it.url,
      author: it.author,
      content: it.content,
      status: it.status,
      score: it.score,
      score_reason: it.scoreReason,
      summary: it.summary,
      tags: it.tags,
      published_at: it.publishedAt,
      fetched_at: it.fetchedAt,
      scored_at: it.scoredAt,
      last_error: '',
      is_primary: it.status === 'deduped',
    };
  }

  timeline(now: Date, days: number, dayKey: (d: Date) => string): { day: string; count: number }[] {
    this.advance(now);
    const counts = new Map<string, number>();
    for (let i = days - 1; i >= 0; i--) counts.set(dayKey(new Date(now.getTime() - i * 24 * 60 * MINUTE_MS)), 0);
    for (const it of this.state.items) {
      if (it.status !== 'deduped') continue;
      const k = dayKey(new Date(it.publishedAt));
      if (counts.has(k)) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return [...counts.entries()].map(([day, count]) => ({ day, count }));
  }

  pending(now: Date, limit: number): PendingScore[] {
    this.advance(now);
    return this.state.items
      .filter((it) => it.status === 'raw' && it.score === null)
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((it) => ({ id: it.id, title: it.title, url: it.url, content: it.content, author: it.author, source_kind: it.sourceKind }));
  }

  /** Same contract as POST /api/items/{id}/score: validated by the ported parser, guarded by "score IS NULL". */
  saveScore(now: Date, id: number, body: string): { status: number; json: Record<string, unknown> } {
    this.advance(now);
    let a: Analysis;
    try {
      a = parseAnalysis(body);
    } catch (err) {
      return { status: 400, json: { error: `invalid analysis: ${err instanceof Error ? err.message : String(err)}` } };
    }
    const it = this.state.items.find((x) => x.id === id);
    if (!it || it.score !== null) return { status: 200, json: { saved: false } };
    Object.assign(it, { status: 'scored', score: a.score, scoreReason: a.reason, summary: a.summary, tags: [...a.tags], scoredAt: now.toISOString(), scoredBy: 'fallback' });
    return { status: 200, json: { saved: true } };
  }
}
