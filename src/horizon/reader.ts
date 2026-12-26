// Public reads of a Horizon API (LIVE or the SAMPLE simulator, same code).
// No credentials: these are the routes horizon-go lists in isPublicReadPath.

import { describeStatus, type HttpClient } from '../http.ts';
import { parseFeedPage, parseItemDetail, parseTimeline, type FeedItem, type ItemDetail, type TimelineBucket } from './wire.ts';

export class HorizonReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HorizonReadError';
  }
}

export interface HorizonReader {
  readonly baseUrl: string;
  /** Newest projected items of the last 7 days (sort=recent). */
  feedRecent(pageSize: number): Promise<{ items: FeedItem[]; ms: number }>;
  /** Scores of every projected item of the last `days` days, up to `maxPages` pages of 100. */
  feedScores(days: 7, maxPages: number): Promise<number[]>;
  /** Ids of every projected item of the last `days` days, up to `maxPages` pages of 100. */
  feedIds(days: 7, maxPages: number): Promise<number[]>;
  /** Every projected item of the last `days` days, newest first, up to `maxPages` pages of 100. */
  feedItems(days: 7, maxPages: number): Promise<FeedItem[]>;
  /** Item detail, or null when the id does not exist (404). */
  item(id: number): Promise<ItemDetail | null>;
  timeline(days: number): Promise<TimelineBucket[]>;
}

export function createHorizonReader(baseUrl: string, http: HttpClient): HorizonReader {
  const base = baseUrl.replace(/\/+$/, '');
  const get = async (path: string): Promise<{ json: unknown; ms: number }> => {
    const res = await http.request('GET', base + path);
    if (res.status !== 200) throw new HorizonReadError(`GET ${path}: ${describeStatus(res)}`);
    return { json: res.json, ms: res.ms };
  };
  const pages = async (days: number, maxPages: number): Promise<FeedItem[]> => {
    const out: FeedItem[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const { json } = await get(`/api/feed?sort=recent&period=${days}d&page_size=100&page=${page}`);
      const items = parseFeedPage(json);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  };
  return {
    baseUrl: base,
    async feedRecent(pageSize) {
      const { json, ms } = await get(`/api/feed?sort=recent&period=7d&page_size=${pageSize}`);
      return { items: parseFeedPage(json), ms };
    },
    async feedScores(days, maxPages) {
      return (await pages(days, maxPages)).map((it) => it.score);
    },
    async feedIds(days, maxPages) {
      return (await pages(days, maxPages)).map((it) => it.item_id);
    },
    async feedItems(days, maxPages) {
      return pages(days, maxPages);
    },
    async item(id) {
      if (!Number.isInteger(id) || id <= 0) throw new HorizonReadError(`invalid item id ${id}`);
      const res = await http.request('GET', `${base}/api/items/${id}`);
      if (res.status === 404) return null;
      if (res.status !== 200) throw new HorizonReadError(`GET /api/items/${id}: ${describeStatus(res)}`);
      return parseItemDetail(res.json);
    },
    async timeline(days) {
      const { json } = await get(`/api/feed/timeline?days=${days}`);
      return parseTimeline(json);
    },
  };
}
