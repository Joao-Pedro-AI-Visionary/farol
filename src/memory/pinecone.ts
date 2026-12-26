// Pinecone memory through the Sprites connector gateway. Farol holds no
// Pinecone key: the gateway (http://sprite.internal/v1/gateway/pinecone/<id>)
// attaches the credential outside the Sprite, so no Authorization or Api-Key
// header is ever sent from here.
//
// Two bases, because Pinecone has two kinds of host:
//   inferenceUrl – api.pinecone.io (the connector's upstream host): POST /embed
//   indexUrl     – the index data plane: POST /vectors/upsert, /query,
//                  /vectors/update, GET /vectors/fetch
// API contract: Pinecone REST API version 2025-04 (X-Pinecone-API-Version).
// The Sprites gateway routes the data plane by index name, <gateway>/indexes/<name>/...
// (verified from the Sprite on 2026-12-26, STATUS.md); config derives indexUrl from it.

import { describeStatus, type HttpClient } from '../http.ts';
import { assertNamespace, MemoryError, type EmbedKind, type Metadata, type VectorMatch, type VectorMemory, type VectorRecord } from './memory.ts';

export const PINECONE_API_VERSION = '2025-04';
/** llama-text-embed-v2 accepts up to 96 inputs per /embed call. */
const EMBED_BATCH = 96;
const UPSERT_BATCH = 100;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function assertGatewayUrl(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new MemoryError(`${what} is not a valid URL`);
  }
  if (u.hostname !== 'sprite.internal' && !LOCAL_HOSTS.has(u.hostname)) {
    throw new MemoryError(`${what} must be the Sprites gateway (http://sprite.internal/v1/gateway/...): Farol holds no keys`);
  }
  return raw.replace(/\/+$/, '');
}

export interface PineconeOptions {
  readonly inferenceUrl: string;
  readonly indexUrl: string;
  readonly indexName: string;
  readonly model: string;
  readonly dimension: number;
  readonly http: HttpClient;
  /** Calibrated on the model; llama-text-embed-v2 near-duplicates score high. Checked when connected (STATUS.md). */
  readonly duplicateSimilarity?: number;
  readonly recallSimilarity?: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function metadataOf(v: unknown): Metadata {
  if (!isObj(v)) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) out[k] = x;
  }
  return out;
}

export function createPineconeMemory(o: PineconeOptions): VectorMemory {
  const inference = assertGatewayUrl(o.inferenceUrl, 'Pinecone inference URL');
  const index = assertGatewayUrl(o.indexUrl, 'Pinecone index URL');
  const headers = { 'x-pinecone-api-version': PINECONE_API_VERSION };
  let requests = 0;
  const post = async (url: string, body: unknown, what: string): Promise<unknown> => {
    requests++;
    const res = await o.http.request('POST', url, { headers, body, retries: 1, timeoutMs: 30_000 });
    if (res.status < 200 || res.status >= 300) throw new MemoryError(`Pinecone ${what}: ${describeStatus(res)}`);
    return res.json;
  };
  const filterOf = (f: Metadata): Obj => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, { $eq: v }]));

  return {
    backend: 'pinecone',
    description: `Pinecone index ${o.indexName} through the Sprites gateway, embeddings by Pinecone hosted inference (${o.model}, ${o.dimension} dimensions)`,
    duplicateSimilarity: o.duplicateSimilarity ?? 0.85,
    recallSimilarity: o.recallSimilarity ?? 0.75,
    async probe() {
      // describe_index_stats: proves the gateway answers and the index exists with the expected dimension.
      const json = await post(`${index}/describe_index_stats`, {}, 'describe_index_stats');
      const dim = isObj(json) ? json['dimension'] : null;
      if (dim !== o.dimension) throw new MemoryError(`Pinecone index ${o.indexName}: dimension ${String(dim)}, expected ${o.dimension}`);
    },
    get requests() {
      return requests;
    },
    async embed(texts: readonly string[], kind: EmbedKind) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const batch = texts.slice(i, i + EMBED_BATCH);
        const json = await post(`${inference}/embed`, { model: o.model, parameters: { input_type: kind, truncate: 'END', dimension: o.dimension }, inputs: batch.map((text) => ({ text })) }, 'embed');
        const data = isObj(json) ? json['data'] : null;
        if (!Array.isArray(data) || data.length !== batch.length) throw new MemoryError(`Pinecone embed: expected ${batch.length} embeddings`);
        for (const d of data) {
          const values = isObj(d) ? d['values'] : null;
          if (!Array.isArray(values) || values.length !== o.dimension || !values.every((x) => typeof x === 'number' && Number.isFinite(x))) {
            throw new MemoryError(`Pinecone embed: embedding without ${o.dimension} numeric values`);
          }
          out.push(values as number[]);
        }
      }
      return out;
    },
    async upsert(namespace: string, records: readonly VectorRecord[]) {
      assertNamespace(namespace);
      for (let i = 0; i < records.length; i += UPSERT_BATCH) {
        const vectors = records.slice(i, i + UPSERT_BATCH).map((r) => ({ id: r.id, values: r.values, metadata: r.metadata }));
        const json = await post(`${index}/vectors/upsert`, { namespace, vectors }, 'upsert');
        const n = isObj(json) ? json['upsertedCount'] : null;
        if (typeof n !== 'number' || n !== vectors.length) throw new MemoryError(`Pinecone upsert: upsertedCount ${String(n)}, sent ${vectors.length}`);
      }
    },
    async query(namespace: string, values: readonly number[], topK: number, filter?: Metadata): Promise<VectorMatch[]> {
      assertNamespace(namespace);
      if (!Number.isInteger(topK) || topK < 1 || topK > 100) throw new MemoryError('topK must be 1..100');
      const body: Obj = { namespace, vector: values, topK, includeMetadata: true, includeValues: false };
      if (filter && Object.keys(filter).length) body['filter'] = filterOf(filter);
      const json = await post(`${index}/query`, body, 'query');
      const matches = isObj(json) ? json['matches'] : null;
      if (!Array.isArray(matches)) throw new MemoryError('Pinecone query: response without matches[]');
      return matches.map((m, i): VectorMatch => {
        if (!isObj(m) || typeof m['id'] !== 'string' || typeof m['score'] !== 'number') throw new MemoryError(`Pinecone query: match #${i}`);
        return { id: m['id'], score: m['score'], metadata: metadataOf(m['metadata']) };
      });
    },
    async updateMetadata(namespace: string, id: string, metadata: Metadata) {
      assertNamespace(namespace);
      requests++;
      const res = await o.http.request('GET', `${index}/vectors/fetch?namespace=${encodeURIComponent(namespace)}&ids=${encodeURIComponent(id)}`, { headers, timeoutMs: 30_000 });
      if (res.status !== 200) throw new MemoryError(`Pinecone fetch: ${describeStatus(res)}`);
      const vectors = isObj(res.json) ? res.json['vectors'] : null;
      if (!isObj(vectors) || !(id in vectors)) return false;
      await post(`${index}/vectors/update`, { id, namespace, setMetadata: metadata }, 'update');
      return true;
    },
  };
}
