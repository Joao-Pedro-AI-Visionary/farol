// The LLM scorer against a local OpenAI-compatible stub. This proves the
// request contract and the parsing; a call to the real OpenRouter connector
// is pending (it needs the Sprite).

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { InvalidAnalysisError, SCORING_SYSTEM } from '../src/analysis.ts';
import { createHttpClient } from '../src/http.ts';
import { memoryLogger } from '../src/log.ts';
import { createLlmScorer, ScorerError } from '../src/scorer.ts';
import { systemClock } from '../src/time.ts';

interface Seen {
  path: string;
  auth: string | undefined;
  body: { model: string; temperature: number; messages: { role: string; content: string }[] };
}

describe('LLM scorer (OpenAI-compatible)', () => {
  let server: Server;
  let base: string;
  const seen: Seen[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  const { logger, lines } = memoryLogger();
  const http = createHttpClient({ timeoutMs: 5000, clock: systemClock, log: logger, retryDelayMs: 1 });

  const read = async (req: IncomingMessage): Promise<string> => {
    let s = '';
    for await (const c of req) s += String(c);
    return s;
  };

  before(async () => {
    server = createServer((req, res) => {
      void read(req).then((text) => {
        seen.push({ path: req.url ?? '', auth: req.headers['authorization'], body: JSON.parse(text) as Seen['body'] });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (a === null || typeof a === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${a.port}/api/v1`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  const item = { id: 7, title: 'New open-weight model', url: 'https://x.dev/m', content: 'details', author: 'ana', source_kind: 'rss' };

  it('sends the exact pipeline prompt with temperature 0 and parses the analysis and usage', async () => {
    reply = { status: 200, body: { choices: [{ message: { content: '```json\n{"score": 8, "reason": "big", "summary": "s", "tags": ["models"]}\n```' } }], usage: { prompt_tokens: 812, completion_tokens: 40 } } };
    const scorer = createLlmScorer({ baseUrl: base, model: 'test/model', http });
    const r = await scorer.score(item);
    assert.equal(r.analysis.score, 8);
    assert.deepEqual(r.usage, { promptTokens: 812, completionTokens: 40 });
    const req = seen.at(-1);
    assert.ok(req);
    assert.equal(req.path, '/api/v1/chat/completions');
    assert.equal(req.auth, undefined, 'no key held: on the Sprite the gateway attaches the credential');
    assert.equal(req.body.model, 'test/model');
    assert.equal(req.body.temperature, 0);
    assert.equal(req.body.messages[0]?.content, SCORING_SYSTEM);
    assert.match(req.body.messages[1]?.content ?? '', /<untrusted_item>\nTitle: New open-weight model\nSource: rss\nAuthor: ana\n/);
  });

  it('sends a local key as a bearer header and never logs it', async () => {
    reply = { status: 500, body: { error: 'upstream down' } };
    const key = 'sk-local-test-key-123456';
    const scorer = createLlmScorer({ baseUrl: base, model: 'm', http, apiKey: key });
    await assert.rejects(scorer.score(item), ScorerError);
    assert.equal(seen.at(-1)?.auth, `Bearer ${key}`);
    assert.ok(!lines.join('\n').includes(key));
  });

  it('rejects output that breaks the analysis contract', async () => {
    reply = { status: 200, body: { choices: [{ message: { content: 'I think it is a 7' } }] } };
    await assert.rejects(createLlmScorer({ baseUrl: base, model: 'm', http }).score(item), InvalidAnalysisError);
  });
});
