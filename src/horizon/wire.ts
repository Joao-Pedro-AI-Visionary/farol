// Wire types of the Horizon API (horizon-go backend/internal/domain), with
// runtime guards: the observer never trusts a response shape it has not
// checked. Only the fields Farol uses are declared.

import type { PendingScore } from '../domain.ts';

/** GET /api/feed item (domain.FeedItem). Feed items are projected (scored and deduped). */
export interface FeedItem {
  readonly item_id: number;
  readonly score: number;
  readonly published_at: string | null;
  readonly projected_at: string;
  readonly title: string;
  readonly url: string;
  readonly source_name: string;
  readonly summary: string;
}

/** Status values of items.status (migrations/00002_core_tables.sql). `raw` is the scoring queue. */
export type ItemStatus = 'raw' | 'scored' | 'deduped' | 'duplicate' | 'failed';

/** GET /api/items/{id} (domain.ItemDetail). Public for any item, scored or not. */
export interface ItemDetail {
  readonly id: number;
  readonly status: ItemStatus;
  readonly score: number | null;
  readonly fetched_at: string;
  readonly scored_at: string | null;
  readonly published_at: string | null;
  readonly title: string;
}

export interface TimelineBucket {
  readonly day: string;
  readonly count: number;
}

export class ShapeError extends Error {
  constructor(what: string) {
    super(`unexpected response shape: ${what}`);
    this.name = 'ShapeError';
  }
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isIso = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v));
const strOr = (v: unknown, d = ''): string => (isStr(v) ? v : d);

const STATUSES: ReadonlySet<string> = new Set(['raw', 'scored', 'deduped', 'duplicate', 'failed']);

export function parseFeedPage(v: unknown): FeedItem[] {
  if (!isObj(v) || !Array.isArray(v['items'])) throw new ShapeError('feed page without items[]');
  return v['items'].map((raw, i): FeedItem => {
    if (!isObj(raw) || !isNum(raw['item_id']) || !isNum(raw['score']) || !isIso(raw['projected_at'])) {
      throw new ShapeError(`feed item #${i}`);
    }
    return {
      item_id: raw['item_id'],
      score: raw['score'],
      published_at: isIso(raw['published_at']) ? raw['published_at'] : null,
      projected_at: raw['projected_at'],
      title: strOr(raw['title']),
      url: strOr(raw['url']),
      source_name: strOr(raw['source_name']),
      summary: strOr(raw['summary']),
    };
  });
}

export function parseItemDetail(v: unknown): ItemDetail {
  if (!isObj(v) || !isNum(v['id']) || !isStr(v['status']) || !STATUSES.has(v['status']) || !isIso(v['fetched_at'])) {
    throw new ShapeError('item detail');
  }
  const score = v['score'];
  const scoredAt = v['scored_at'];
  const publishedAt = v['published_at'];
  return {
    id: v['id'],
    status: v['status'] as ItemStatus,
    score: isNum(score) ? score : null,
    fetched_at: v['fetched_at'],
    scored_at: isIso(scoredAt) ? scoredAt : null,
    published_at: isIso(publishedAt) ? publishedAt : null,
    title: strOr(v['title']),
  };
}

export function parsePendingScores(v: unknown): PendingScore[] {
  if (!isObj(v) || !Array.isArray(v['items'])) throw new ShapeError('pending-scores without items[]');
  return v['items'].map((raw, i): PendingScore => {
    if (!isObj(raw) || !isNum(raw['id']) || !Number.isInteger(raw['id']) || raw['id'] <= 0) {
      throw new ShapeError(`pending item #${i}`);
    }
    return {
      id: raw['id'],
      title: strOr(raw['title']),
      url: strOr(raw['url']),
      content: strOr(raw['content']),
      author: strOr(raw['author']),
      source_kind: strOr(raw['source_kind']),
    };
  });
}

export function parseSaveResult(v: unknown): { saved: boolean } {
  if (!isObj(v) || typeof v['saved'] !== 'boolean') throw new ShapeError('score save result without saved:boolean');
  return { saved: v['saved'] };
}

export function parseTimeline(v: unknown): TimelineBucket[] {
  if (!isObj(v) || !Array.isArray(v['buckets'])) throw new ShapeError('timeline without buckets[]');
  return v['buckets'].map((b, i): TimelineBucket => {
    if (!isObj(b) || !isStr(b['day']) || !isNum(b['count'])) throw new ShapeError(`timeline bucket #${i}`);
    return { day: b['day'], count: b['count'] };
  });
}
