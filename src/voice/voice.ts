// The audio brief (build step 5): the confident brief read aloud in about 60
// seconds, best story first, by Deepgram text-to-speech through the Sprites
// connector gateway (http://sprite.internal/v1/gateway/deepgram/<id>). Farol
// holds no Deepgram key and sends no Authorization header.
//
// The script is built by code from the brief (no model writes or picks it):
// a fixed opening with the run's outcome, then stories in brief order until the
// word budget is spent (default 100 words: flux-haley-en measured about 1.65
// words/s on 2026-12-26, 87 words = 53.5 s, so 100 words is about 60 s).
//
// Voice choice (checked 2026-12-26): the brief's stories are English, and
// Deepgram's Aura-2 has no Portuguese voice (seven languages: en, es, de, fr,
// nl, it, ja; https://developers.deepgram.com/docs/tts-models-languages-overview).
// Default: Flux TTS, flux-haley-en on POST /v2/speak, Deepgram's recommended
// model, verified through the gateway from the Sprite. Aura models use /v1/speak.
//
// Output: 16-bit mono WAV at 24 kHz, so the duration is exact from the byte
// count; the streamed header's placeholder sizes are rewritten to the real ones.

import type { MorningRun } from '../domain.ts';

export const SAMPLE_RATE = 24_000;
const BYTES_PER_SEC = SAMPLE_RATE * 2;
const WAV_HEADER = 44;
/** Deepgram's per-request text limit is 2000 characters. */
const MAX_CHARS = 1900;

export class VoiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceError';
  }
}

export interface SpokenAudio {
  readonly data: Uint8Array;
  readonly contentType: 'audio/wav';
  readonly seconds: number;
}

export interface VoiceBackend {
  readonly service: 'deepgram';
  readonly model: string;
  readonly description: string;
  readonly requests: number;
  speak(text: string): Promise<SpokenAudio>;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Plain speakable text: no URLs, markdown marks, emoji or runs of punctuation. */
export function speakable(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_`#>|[\]{}~^]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\.{2,}|…/g, '.')
    .replace(/\s*\.\s*\.+/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
}

const words = (s: string): number => (s.trim() === '' ? 0 : s.trim().split(/\s+/).length);
const sentence = (s: string): string => {
  const t = speakable(s);
  return t === '' ? '' : /[.!?]$/.test(t) ? t : `${t}.`;
};

const OPENING: Record<string, string> = {
  healthy: 'The pipeline is healthy: the collection landed on time and every item was scored.',
  repaired: 'The scoring queue had stalled. Farol repaired it behind a checkpoint and verified the repair.',
};

/** The spoken script of a confident brief, or null when there is nothing to say with confidence. */
export function briefScript(run: MorningRun, maxWords: number): { text: string; stories: number; words: number } | null {
  const b = run.brief;
  if (!b || !b.confident || b.stories.length === 0) return null;
  const sample = run.source === 'SAMPLE' ? ' This is sample data from the simulator, not real news.' : '';
  const slot = run.guardedSlot ? 'scheduled' : 'on demand';
  const parts: string[] = [`Farol brief for ${run.morning}, ${slot} run.${sample} ${OPENING[run.outcome] ?? ''} ${b.stories.length === 1 ? 'One story' : `${b.stories.length} stories`}, best first.`.replace(/\s+/g, ' ').trim()];
  const close = 'That is the brief. Farol never posts anything on its own.';
  let budget = maxWords - words(parts[0]!) - words(close);
  let told = 0;
  const ordinals = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth'];
  for (const [i, s] of b.stories.entries()) {
    const head = `${ordinals[i] ?? 'Next'}, scored ${s.score}: ${sentence(s.title)}`;
    const full = s.summary ? `${head} ${sentence(s.summary)}` : head;
    const pick = words(full) <= budget ? full : words(head) <= budget ? head : null;
    if (pick === null) break;
    parts.push(pick);
    budget -= words(pick);
    told++;
  }
  if (told === 0) return null;
  parts.push(close);
  let text = parts.join(' ');
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS).replace(/\s+\S*$/, '')}.`;
  return { text, stories: told, words: words(text) };
}

/** Rewrites the RIFF and data chunk sizes of a streamed 44-byte-header WAV to the real sizes. */
export function fixWavHeader(buf: Uint8Array): Uint8Array {
  if (buf.length < WAV_HEADER) throw new VoiceError(`audio too short (${buf.length} B)`);
  const b = Buffer.from(buf);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE' || b.toString('ascii', 36, 40) !== 'data') {
    throw new VoiceError('audio is not a 44-byte-header WAV');
  }
  if (b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== SAMPLE_RATE || b.readUInt16LE(34) !== 16) throw new VoiceError('audio is not 16-bit mono at 24 kHz');
  b.writeUInt32LE(b.length - 8, 4);
  b.writeUInt32LE(b.length - WAV_HEADER, 40);
  return new Uint8Array(b);
}

export function createDeepgramVoice(o: { gatewayUrl: string; model: string; timeoutMs?: number; fetchImpl?: typeof fetch }): VoiceBackend {
  let u: URL;
  try {
    u = new URL(o.gatewayUrl);
  } catch {
    throw new VoiceError('Deepgram gateway URL is not a valid URL');
  }
  if (u.hostname !== 'sprite.internal' && !LOCAL_HOSTS.has(u.hostname)) {
    throw new VoiceError('Deepgram URL must be the Sprites gateway (http://sprite.internal/v1/gateway/...): Farol holds no keys');
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,80}$/.test(o.model)) throw new VoiceError('invalid Deepgram model name');
  const base = o.gatewayUrl.replace(/\/+$/, '');
  const route = o.model.startsWith('flux-') ? 'v2/speak' : 'v1/speak';
  const doFetch = o.fetchImpl ?? fetch;
  let requests = 0;
  return {
    service: 'deepgram',
    model: o.model,
    description: `Deepgram ${o.model} (POST /${route}) through the Sprites gateway`,
    get requests() {
      return requests;
    },
    async speak(text) {
      if (text.trim() === '' || text.length > 2000) throw new VoiceError('text must be 1..2000 characters');
      requests++;
      const url = `${base}/${route}?model=${encodeURIComponent(o.model)}&encoding=linear16&container=wav&sample_rate=${SAMPLE_RATE}`;
      let res: Response;
      try {
        res = await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(o.timeoutMs ?? 120_000) });
      } catch (err) {
        throw new VoiceError(`Deepgram ${route}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const body = new Uint8Array(await res.arrayBuffer());
      if (res.status !== 200) throw new VoiceError(`Deepgram ${route}: HTTP ${res.status} ${Buffer.from(body.slice(0, 200)).toString('utf8').replace(/\s+/g, ' ')}`);
      if (!(res.headers.get('content-type') ?? '').startsWith('audio/wav')) throw new VoiceError(`Deepgram ${route}: content-type ${res.headers.get('content-type') ?? 'none'}`);
      const data = fixWavHeader(body);
      return { data, contentType: 'audio/wav', seconds: Math.round(((data.length - WAV_HEADER) / BYTES_PER_SEC) * 10) / 10 };
    },
  };
}
