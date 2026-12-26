// Vector memory behind one interface, two implementations:
//
//   pinecone       – Pinecone through the Sprites connector gateway: hosted
//                    inference for embeddings, an index for incidents and
//                    briefed stories (src/memory/pinecone.ts);
//   local-standin  – a local stand-in, used while the Pinecone connection is
//                    not set up and in tests: hashed word features as vectors
//                    and a JSON file per namespace. Labeled as a stand-in
//                    everywhere it shows up; never presented as Pinecone.
//
// Farol's own code does the deciding on top of either one (recall, recurrence,
// dedupe, grading); the backend only embeds, stores and finds neighbours.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '../store.ts';

export type MetadataValue = string | number | boolean;
export type Metadata = Readonly<Record<string, MetadataValue>>;

export interface VectorRecord {
  readonly id: string;
  readonly values: readonly number[];
  readonly metadata: Metadata;
}

export interface VectorMatch {
  readonly id: string;
  /** Cosine similarity, -1..1. */
  readonly score: number;
  readonly metadata: Metadata;
}

export type EmbedKind = 'passage' | 'query';

export interface VectorMemory {
  readonly backend: 'pinecone' | 'local-standin';
  /** One line for the control room, e.g. which index and model, or that this is the stand-in. */
  readonly description: string;
  /** Similarity at or above which two stories count as the same story (calibrated per embedding model). */
  readonly duplicateSimilarity: number;
  /** Similarity at or above which a past incident counts as similar. */
  readonly recallSimilarity: number;
  embed(texts: readonly string[], kind: EmbedKind): Promise<number[][]>;
  upsert(namespace: string, records: readonly VectorRecord[]): Promise<void>;
  /** Nearest neighbours; `filter` is exact-match on metadata fields. */
  query(namespace: string, values: readonly number[], topK: number, filter?: Metadata): Promise<VectorMatch[]>;
  /** Merges fields into a stored record's metadata. Returns false when the id is not stored. */
  updateMetadata(namespace: string, id: string, metadata: Metadata): Promise<boolean>;
  /** Connector requests made so far (0 for the stand-in). */
  readonly requests: number;
  /** One cheap call that proves the backend answers (no-op for the stand-in); throws when it does not. */
  probe(): Promise<void>;
}

export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new MemoryError(`vector dimensions differ (${a.length} vs ${b.length})`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

const STOPWORDS = new Set(
  'a an and are as at be by for from has have in into is it its of on or that the this to was were will with new how why what says said de da do das dos e em no na o os um uma para por com'.split(' '),
);

/** Lowercased, accent-free word tokens without stopwords. */
export function tokens(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * The stand-in embedding: signed feature hashing of word unigrams (weight 1)
 * and bigrams (weight 0.5), L2-normalised. Lexical, not semantic: it finds
 * reworded titles that share words, not paraphrases. Deterministic.
 */
export function hashedEmbedding(text: string, dim = 512): number[] {
  const v = new Array<number>(dim).fill(0);
  const ts = tokens(text);
  const add = (feature: string, w: number): void => {
    const h = fnv1a(feature);
    v[h % dim] = (v[h % dim] ?? 0) + ((h >>> 31) & 1 ? -w : w);
  };
  ts.forEach((t, i) => {
    add(t, 1);
    const next = ts[i + 1];
    if (next !== undefined) add(`${t} ${next}`, 0.5);
  });
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}

const NAMESPACE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function assertNamespace(ns: string): void {
  if (!NAMESPACE.test(ns)) throw new MemoryError(`invalid namespace ${JSON.stringify(ns)}`);
}

interface StoredNamespace {
  version: 1;
  records: { id: string; values: number[]; metadata: Record<string, MetadataValue> }[];
}

/** The local stand-in. One JSON file per namespace under `dir`. */
export function createLocalMemory(opts: { dir: string; dim?: number }): VectorMemory {
  const dim = opts.dim ?? 512;
  mkdirSync(opts.dir, { recursive: true });
  const path = (ns: string): string => {
    assertNamespace(ns);
    return join(opts.dir, `${ns}.json`);
  };
  const load = (ns: string): StoredNamespace => {
    const p = path(ns);
    if (!existsSync(p)) return { version: 1, records: [] };
    return JSON.parse(readFileSync(p, 'utf8')) as StoredNamespace;
  };
  const matches = (m: Metadata, filter: Metadata | undefined): boolean => !filter || Object.entries(filter).every(([k, v]) => m[k] === v);
  return {
    backend: 'local-standin',
    async probe() {},
    description: `local stand-in for Pinecone (hashed word features, ${dim} dimensions, JSON files on the Sprite disk); the Pinecone connection is not set up`,
    duplicateSimilarity: 0.7,
    recallSimilarity: 0.5,
    requests: 0,
    async embed(texts) {
      return texts.map((t) => hashedEmbedding(t, dim));
    },
    async upsert(ns, records) {
      const data = load(ns);
      for (const r of records) {
        if (r.values.length !== dim) throw new MemoryError(`record ${r.id}: dimension ${r.values.length}, expected ${dim}`);
        const i = data.records.findIndex((x) => x.id === r.id);
        const rec = { id: r.id, values: [...r.values], metadata: { ...r.metadata } };
        if (i >= 0) data.records[i] = rec;
        else data.records.push(rec);
      }
      writeJsonAtomic(path(ns), data);
    },
    async query(ns, values, topK, filter) {
      return load(ns)
        .records.filter((r) => matches(r.metadata, filter))
        .map((r) => ({ id: r.id, score: cosine(values, r.values), metadata: r.metadata }))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .slice(0, topK);
    },
    async updateMetadata(ns, id, metadata) {
      const data = load(ns);
      const rec = data.records.find((r) => r.id === id);
      if (!rec) return false;
      rec.metadata = { ...rec.metadata, ...metadata };
      writeJsonAtomic(path(ns), data);
      return true;
    },
  };
}

/** Drops null/undefined and non-finite numbers: Pinecone metadata has no null. */
export function cleanMetadata(m: Readonly<Record<string, MetadataValue | null | undefined>>): Record<string, MetadataValue> {
  const out: Record<string, MetadataValue> = {};
  for (const [k, v] of Object.entries(m)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 1000) : v;
  }
  return out;
}
