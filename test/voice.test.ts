// The audio brief: the spoken script (built by code, best story first, inside
// the word budget) and the Deepgram client against a stub of the Sprites
// gateway (route by model family, no credential sent, exact WAV duration).

import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { describe, it } from 'node:test';
import type { BriefStory, MorningRun } from '../src/domain.ts';
import { briefScript, createDeepgramVoice, fixWavHeader, speakable, VoiceError } from '../src/voice/voice.ts';

function wav(dataBytes: number, rate = 24_000): Buffer {
  const b = Buffer.alloc(44 + dataBytes);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(0x7fffff00, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(0x7fffff00, 40);
  return b;
}

const story = (i: number, words = 12): BriefStory => ({
  itemId: 100 + i,
  title: `Story ${i} **headline** https://x.example/${i} ...`,
  url: `https://x.example/${i}`,
  source: 'src',
  score: 9 - i,
  summary: Array.from({ length: words }, (_, k) => `w${i}x${k}`).join(' '),
});

function runWith(stories: BriefStory[], confident = true, outcome: MorningRun['outcome'] = 'healthy'): MorningRun {
  return {
    id: 'live-20261226T201500Z-abcd',
    source: 'LIVE',
    trigger: 'automation',
    morning: '2026-12-26',
    startedAt: '2026-12-26T20:15:00.000Z',
    finishedAt: null,
    guardedSlot: '2026-12-26T19:30:00.000Z',
    deadline: null,
    deadlineMet: null,
    observation: null,
    diagnosis: null,
    repair: null,
    outcome,
    escalation: null,
    cost: { httpRequests: 0, llmCalls: 0, promptTokens: 0, completionTokens: 0, durationMs: 0 },
    recall: null,
    brief: { confident, reason: '', stories, skipped: [], candidates: stories.length, window: { from: '', to: '' }, memoryBackend: 'pinecone' },
    selfGrade: null,
    archive: null,
    followupErrors: [],
    note: null,
    error: null,
  };
}

describe('audio brief script', () => {
  it('reads the best story first and stops inside the word budget', () => {
    const s = briefScript(runWith([story(1), story(2), story(3), story(4), story(5)]), 80);
    assert.ok(s);
    assert.ok(s.words <= 80, `${s.words} words`);
    assert.ok(s.stories >= 1 && s.stories < 5, `${s.stories} stories fit`);
    assert.ok(s.text.indexOf('Story 1') < s.text.indexOf('Story 2') || s.stories === 1);
    assert.doesNotMatch(s.text, /https?:|\*\*|\.\.\./);
    assert.match(s.text, /^Farol brief for 2026-12-26, scheduled run\. The pipeline is healthy/);
    assert.match(s.text, /Farol never posts anything on its own\.$/);
  });

  it('says nothing without a confident brief', () => {
    assert.equal(briefScript(runWith([story(1)], false, 'escalated'), 150), null);
    assert.equal(briefScript(runWith([]), 150), null);
  });

  it('speakable text has no URLs, markdown marks or emoji', () => {
    assert.equal(speakable('Holy f*ck, `code` 🚀 see https://a.b/c ... done'), 'Holy fck, code see . done');
  });
});

describe('Deepgram client through the gateway', () => {
  it('posts to /v2/speak for Flux with no credential, rewrites the WAV sizes and reports the exact duration', async () => {
    const seen: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(wav(48_000 * 2));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const flux = createDeepgramVoice({ gatewayUrl: `http://127.0.0.1:${port}/v1/gateway/deepgram/c1/`, model: 'flux-haley-en' });
      const out = await flux.speak('Hello from Farol.');
      assert.equal(out.seconds, 2);
      assert.equal(Buffer.from(out.data).readUInt32LE(40), 96_000);
      assert.equal(Buffer.from(out.data).readUInt32LE(4), out.data.length - 8);
      assert.equal(seen[0]?.url, '/v1/gateway/deepgram/c1/v2/speak?model=flux-haley-en&encoding=linear16&container=wav&sample_rate=24000');
      assert.equal(seen[0]?.headers.authorization, undefined);
      assert.deepEqual(JSON.parse(seen[0]?.body ?? '{}'), { text: 'Hello from Farol.' });
      assert.equal(flux.requests, 1);
      const aura = createDeepgramVoice({ gatewayUrl: `http://127.0.0.1:${port}/g`, model: 'aura-2-thalia-en' });
      await aura.speak('Hi.');
      assert.match(seen[1]?.url ?? '', /^\/g\/v1\/speak\?model=aura-2-thalia-en&/);
    } finally {
      server.close();
    }
  });

  it('fails loud on a non-200, a non-WAV body or a wrong format, and refuses a host that is not the gateway', async () => {
    const server = createServer((req, res) => {
      if (req.url?.includes('m403')) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"error":"endpoint is not supported by the Deepgram connector"}');
      } else if (req.url?.includes('mjson')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      } else {
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(wav(100, 16_000));
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const v = (model: string) => createDeepgramVoice({ gatewayUrl: `http://127.0.0.1:${port}`, model });
      await assert.rejects(v('aura-m403').speak('x'), /HTTP 403 .*not supported/);
      await assert.rejects(v('aura-mjson').speak('x'), /content-type application\/json/);
      await assert.rejects(v('aura-ok').speak('x'), /16-bit mono at 24 kHz/);
      await assert.rejects(v('aura-ok').speak(''), /1\.\.2000/);
    } finally {
      server.close();
    }
    assert.throws(() => createDeepgramVoice({ gatewayUrl: 'https://api.deepgram.com', model: 'flux-haley-en' }), VoiceError);
    assert.throws(() => fixWavHeader(new Uint8Array(10)), /too short/);
  });
});
