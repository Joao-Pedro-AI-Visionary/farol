// Build step 4: what Farol does with memory, after the diagnosis and the repair.
//
//   recall    – right after the diagnosis: embed the incident's symptoms, find
//               similar past incidents of the same source; two or more similar
//               incidents of the same state within 7 days = recurring, and a
//               recurring stall is escalated even after a verified repair;
//   brief     – the feed's best stories of the last 24 h, ranked by the
//               pipeline's own score (code chooses, never a model), duplicates
//               dropped against this brief and against every story briefed
//               before; no confident brief unless the run vouches for the feed;
//   selfGrade – the next day, re-read the pipeline and grade an earlier call
//               of the same source: was the diagnosis right in hindsight, and
//               did the best story hold up once the whole collection was scored;
//   remember  – store the incident, the briefed stories and the grade;
//   archive   – brief + incident report + decision log + run record, one folder
//               per run.
//
// Nothing here can change a diagnosis or a repair outcome; failures are
// recorded as follow-up errors on the run.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchiveFile, DocumentArchive } from './archive/archive.ts';
import type { Thresholds } from './config.ts';
import type {
  ArchiveRecord,
  AudioBrief,
  Brief,
  BriefStory,
  ConnectorLeg,
  DataSource,
  Diagnosis,
  EvidenceValue,
  GradeValue,
  MorningRun,
  PipelineState,
  Recall,
  RecalledIncident,
  RunOutcome,
  SelfGrade,
  SkippedStory,
} from './domain.ts';
import { STATE_LABELS } from './domain.ts';
import type { FeedItem, ItemDetail } from './horizon/wire.ts';
import type { HorizonReader } from './horizon/reader.ts';
import { cleanMetadata, cosine, type VectorMemory } from './memory/memory.ts';
import { briefMarkdown, incidentReportMarkdown } from './report.ts';
import type { DecisionLogEntry, RunStore } from './store.ts';
import { HOUR_MS, MINUTE_MS } from './time.ts';
import { briefScript, type VoiceBackend } from './voice/voice.ts';

export interface FollowupConfig {
  /** Stories in a brief. */
  readonly briefSize: number;
  /** The brief reads stories projected in the last this many hours. */
  readonly briefWindowH: number;
  readonly recallTopK: number;
  readonly recurrenceWindowDays: number;
  /** This many earlier similar incidents of the same state inside the window make the stall recurring. */
  readonly recurrenceThreshold: number;
  /** A call is graded once it is at least this old ("next day"), and at most `gradeMaxAgeH`. */
  readonly gradeMinAgeH: number;
  readonly gradeMaxAgeH: number;
  /** Item reads allowed for one hindsight grade. */
  readonly gradeMaxReads: number;
}

export interface FollowupDeps {
  readonly source: DataSource;
  readonly memory: VectorMemory;
  readonly archive: DocumentArchive;
  /**
   * The labeled stand-ins used for one run when the connector's gateway does not answer the
   * run's probe. Explicit: the run records which path it took and why (MorningRun.connectors).
   */
  readonly memoryFallback?: VectorMemory;
  readonly archiveFallback?: DocumentArchive;
  /** Deepgram through the gateway; null = no audio brief. */
  readonly voice?: VoiceBackend | null;
  readonly voiceMaxWords?: number;
  /** Why a leg runs on its stand-in or is off when no connector is configured. */
  readonly notConfigured?: Partial<Record<ConnectorLeg['leg'], string>>;
  readonly reader: HorizonReader;
  readonly store: RunStore;
  readonly thresholds: Thresholds;
  readonly config: FollowupConfig;
  /** Consecutive missing ids that end the forward probe (the id sequence has gaps). */
  readonly scanMissLimit: number;
}

export const namespaces = (source: DataSource): { incidents: string; stories: string } => ({
  incidents: `farol-${source.toLowerCase()}-incidents`,
  stories: `farol-${source.toLowerCase()}-stories`,
});

const ms = (iso: string): number => Date.parse(iso);

/** The symptoms of an incident, as text: what gets embedded for recall. */
export function incidentText(dx: Diagnosis): string {
  const checks = dx.checks.map((c) => `${c.id} ${c.outcome}: ${c.summary}`).join(' ');
  return `${STATE_LABELS[dx.state]} (${dx.state}), decision row ${dx.ruleId}. ${checks}`;
}

const storyText = (it: { title: string; summary: string; source_name?: string }): string => `${it.title}. ${it.summary}`.slice(0, 2000);

export interface Followups {
  readonly memoryBackend: VectorMemory['backend'];
  readonly archiveBackend: DocumentArchive['backend'];
  /** Probes each configured connector once and picks this run's path per leg (connector, or the stand-in with the reason). */
  prepare(): Promise<ConnectorLeg[]>;
  /** Reads the confident brief aloud and keeps the audio for the archive; null when there is nothing to read or no voice. */
  speak(run: MorningRun): Promise<AudioBrief | null>;
  /** Local path of a run's audio brief (served by the control room); throws on a malformed run id. */
  audioPath(runId: string): string;
  recall(runId: string, dx: Diagnosis, now: Date): Promise<Recall | null>;
  brief(run: MorningRun, outcome: RunOutcome, now: Date): Promise<Brief>;
  selfGrade(run: MorningRun, now: Date): Promise<SelfGrade | null>;
  remember(run: MorningRun): Promise<{ incident: boolean; stories: number; gradeStored: boolean }>;
  archive(run: MorningRun, log: readonly DecisionLogEntry[]): Promise<ArchiveRecord>;
  /** Connector requests so far (memory + archive). */
  requests(): number;
}

export function createFollowups(d: FollowupDeps): Followups {
  const ns = namespaces(d.source);
  const { config: cfg, thresholds: th } = d;
  let memory: VectorMemory = d.memory;
  let archiveTo: DocumentArchive = d.archive;
  const audioDir = join(d.store.root, 'audio');
  /** The audio of the current run, attached to its archive folder. */
  let pendingAudio: { runId: string; file: ArchiveFile } | null = null;

  async function prepare(): Promise<ConnectorLeg[]> {
    memory = d.memory;
    archiveTo = d.archive;
    const legs: ConnectorLeg[] = [];
    const probe = async <T extends { backend: string; description: string; probe(): Promise<void> }>(
      leg: ConnectorLeg['leg'],
      service: ConnectorLeg['service'],
      primary: T,
      fallback: T | undefined,
    ): Promise<T> => {
      if (primary.backend === 'local-standin') {
        legs.push({ leg, service, path: 'standin', backend: primary.description, reason: d.notConfigured?.[leg] ?? `${service} connection not configured`, probeMs: null });
        return primary;
      }
      const t0 = Date.now();
      try {
        await primary.probe();
        legs.push({ leg, service, path: 'connector', backend: primary.description, reason: null, probeMs: Date.now() - t0 });
        return primary;
      } catch (err) {
        const why = `${service} gateway did not answer the probe: ${err instanceof Error ? err.message : String(err)}`;
        if (!fallback) throw new Error(why);
        legs.push({ leg, service, path: 'standin', backend: fallback.description, reason: `fallback, ${why}`, probeMs: Date.now() - t0 });
        return fallback;
      }
    };
    memory = await probe('memory', 'Pinecone', d.memory, d.memoryFallback);
    archiveTo = await probe('archive', 'Box', d.archive, d.archiveFallback);
    legs.push(
      d.voice
        ? { leg: 'voice', service: 'Deepgram', path: 'connector', backend: d.voice.description, reason: null, probeMs: null }
        : { leg: 'voice', service: 'Deepgram', path: 'off', backend: 'no audio brief', reason: d.notConfigured?.voice ?? 'Deepgram connection not configured', probeMs: null },
    );
    return legs;
  }

  async function speak(run: MorningRun): Promise<AudioBrief | null> {
    pendingAudio = null;
    if (!d.voice) return null;
    const script = briefScript(run, d.voiceMaxWords ?? 100);
    if (!script) return null;
    const audio = await d.voice.speak(script.text);
    const file = 'brief-audio.wav';
    mkdirSync(audioDir, { recursive: true });
    writeFileSync(join(audioDir, `${run.id}.wav`), audio.data);
    pendingAudio = { runId: run.id, file: { name: file, contentType: audio.contentType, data: audio.data } };
    return { service: 'deepgram', model: d.voice.model, file, bytes: audio.data.length, seconds: audio.seconds, words: script.words, stories: script.stories, script: script.text };
  }

  const audioPath = (runId: string): string => {
    if (!/^(live|sample)-\d{8}T\d{6}Z-[0-9a-f]{4}$/.test(runId)) throw new Error('invalid run id');
    return join(audioDir, `${runId}.wav`);
  };
  /** Story vectors computed by brief(), reused by remember() so each story is embedded once. */
  const storyVectors = new Map<number, number[]>();

  async function recall(runId: string, dx: Diagnosis, now: Date): Promise<Recall | null> {
    if (dx.state === 'saudavel') return null;
    const query = incidentText(dx);
    const [v] = await memory.embed([query], 'passage');
    if (!v) throw new Error('memory returned no embedding');
    const raw = await memory.query(ns.incidents, v, Math.min(100, Math.max(cfg.recallTopK, 20)), { kind: 'incident' });
    const since = now.getTime() - cfg.recurrenceWindowDays * 24 * HOUR_MS;
    const similar = raw
      .filter((m) => m.metadata['run_id'] !== runId && m.score >= memory.recallSimilarity)
      .map((m): RecalledIncident => {
        const md = m.metadata;
        const grade = md['grade'];
        return {
          runId: String(md['run_id'] ?? m.id),
          at: String(md['at'] ?? ''),
          state: String(md['state'] ?? 'indeterminado') as PipelineState,
          outcome: String(md['outcome'] ?? 'error') as RunOutcome,
          similarity: Math.round(m.score * 1000) / 1000,
          summary: String(md['summary'] ?? ''),
          grade: grade === 'correct' || grade === 'wrong' || grade === 'unverifiable' ? grade : null,
        };
      });
    const recurrences = similar.filter((m) => m.state === dx.state && ms(m.at) >= since && ms(m.at) <= now.getTime()).length;
    return {
      backend: memory.backend,
      namespace: ns.incidents,
      query,
      matches: similar.slice(0, cfg.recallTopK),
      recurrences,
      recurring: recurrences >= cfg.recurrenceThreshold,
      thresholds: { min_similarity: memory.recallSimilarity, window_days: cfg.recurrenceWindowDays, recurring_at: cfg.recurrenceThreshold },
    };
  }

  async function brief(run: MorningRun, outcome: RunOutcome, now: Date): Promise<Brief> {
    const window = { from: new Date(now.getTime() - cfg.briefWindowH * HOUR_MS).toISOString(), to: now.toISOString() };
    const base = { window, memoryBackend: memory.backend, skipped: [] as SkippedStory[], stories: [] as BriefStory[] };
    if (outcome !== 'healthy' && outcome !== 'repaired') {
      const why: Record<string, string> = {
        rolled_back: 'The repair failed verification and was rolled back, so Farol cannot vouch for the feed.',
        escalated: 'The pipeline is stalled and escalated, so the feed is not trustworthy this morning.',
        inconclusive: 'The diagnosis was inconclusive, so Farol does not vouch for the feed.',
        error: 'Farol itself failed during the run.',
      };
      return { ...base, confident: false, reason: `No confident brief. ${why[outcome] ?? ''}`.trim(), candidates: 0 };
    }
    const items = (await d.reader.feedItems(7, 3)).filter((it) => ms(it.projected_at) >= ms(window.from) && ms(it.projected_at) <= now.getTime());
    const ranked = [...items].sort((a, b) => b.score - a.score || ms(b.projected_at) - ms(a.projected_at) || b.item_id - a.item_id);
    const pool = ranked.slice(0, 40);
    const vectors = pool.length ? await memory.embed(pool.map((it) => storyText(it)), 'passage') : [];
    const kept: { it: FeedItem; v: number[] }[] = [];
    const skipped: SkippedStory[] = [];
    for (let i = 0; i < pool.length && kept.length < cfg.briefSize; i++) {
      const it = pool[i];
      const v = vectors[i];
      if (!it || !v) continue;
      let dup: SkippedStory['duplicateOf'] | null = null;
      for (const k of kept) {
        const s = cosine(v, k.v);
        if (s >= memory.duplicateSimilarity) {
          dup = { itemId: k.it.item_id, title: k.it.title, similarity: Math.round(s * 1000) / 1000, where: 'this-brief' };
          break;
        }
      }
      if (!dup) {
        const m = (await memory.query(ns.stories, v, 3, { kind: 'story' })).find((x) => x.metadata['item_id'] === it.item_id || x.score >= memory.duplicateSimilarity);
        if (m) {
          const sameItem = m.metadata['item_id'] === it.item_id;
          dup = { itemId: Number(m.metadata['item_id'] ?? 0), title: String(m.metadata['title'] ?? ''), similarity: sameItem ? 1 : Math.round(m.score * 1000) / 1000, where: 'memory' };
        }
      }
      if (dup) skipped.push({ itemId: it.item_id, title: it.title, duplicateOf: dup });
      else kept.push({ it, v });
    }
    for (const k of kept) storyVectors.set(k.it.item_id, k.v);
    const stories = kept.map(({ it }): BriefStory => ({ itemId: it.item_id, title: it.title, url: it.url, source: it.source_name, score: it.score, summary: it.summary }));
    const why = run.outcome === 'repaired' || outcome === 'repaired' ? 'after a verified repair' : 'on a healthy pipeline';
    return {
      ...base,
      confident: stories.length > 0,
      reason:
        stories.length > 0
          ? `Best ${stories.length} of ${items.length} stories projected in the last ${cfg.briefWindowH} h, ${why}, ranked by the pipeline's own score; ${skipped.length} skipped as duplicates.`
          : `No story left to brief: ${items.length} projected in the last ${cfg.briefWindowH} h, ${skipped.length} of them already briefed or duplicated.`,
      stories,
      skipped,
      candidates: items.length,
    };
  }

  /** Reads the items around the graded call: its pending ids, the ids just below its newest feed item, and every id after it up to the call. */
  async function itemsAround(target: MorningRun): Promise<{ facts: ItemDetail[]; reads: number }> {
    const obs = target.observation;
    if (!obs || obs.newestFeedItemId === null) return { facts: [], reads: 0 };
    const T = ms(obs.observedAt);
    const ids = new Set<number>([...(obs.pending?.itemIds ?? []), ...[0, 1, 2, 3, 4].map((k) => obs.newestFeedItemId! - k).filter((x) => x > 0)]);
    const facts: ItemDetail[] = [];
    let reads = 0;
    for (const id of ids) {
      if (reads >= cfg.gradeMaxReads) break;
      reads++;
      const it = await d.reader.item(id);
      if (it) facts.push(it);
    }
    let misses = 0;
    for (let id = obs.newestFeedItemId + 1; reads < cfg.gradeMaxReads && misses < d.scanMissLimit; id++) {
      if (ids.has(id)) continue;
      reads++;
      const it = await d.reader.item(id);
      if (!it) {
        misses++;
        continue;
      }
      misses = 0;
      facts.push(it);
      if (ms(it.fetched_at) > T) break; // ids grow with fetch time; past the call now
    }
    return { facts, reads };
  }

  async function gradeCall(target: MorningRun, now: Date): Promise<{ call: SelfGrade['call']; maxIdAtCall: number | null }> {
    const dx = target.diagnosis!;
    const obs = target.observation;
    const unverifiable = (why: string, evidence: Record<string, EvidenceValue> = {}): { call: SelfGrade['call']; maxIdAtCall: null } => ({
      call: { state: dx.state, grade: 'unverifiable', why, evidence },
      maxIdAtCall: null,
    });
    if (!obs || !obs.api.reachable || obs.newestFeedItemId === null) return unverifiable('The graded run could not read the pipeline, so there is no anchor to check it against.');
    const T = ms(obs.observedAt);
    const slot = ms(obs.expectedSlot);
    const { facts, reads } = await itemsAround(target);
    const known = facts.filter((f) => ms(f.fetched_at) <= T && f.status !== 'failed');
    if (known.length === 0) return unverifiable(`None of the ${reads} items read now was fetched before the call.`, { items_read: reads });
    const written = new Set(target.repair?.written ?? []);
    const maxAge = th.maxUnscoredAgeMin * MINUTE_MS;
    const collected = known.some((f) => ms(f.fetched_at) >= slot - th.collectionToleranceMin * MINUTE_MS);
    // Farol only writes items it listed as pending after its call, so a written item was waiting at the call.
    const waitingAtCall = known.filter((f) => written.has(f.id) || f.scored_at === null || ms(f.scored_at) > T);
    const late = waitingAtCall.filter((f) => {
      if (written.has(f.id)) return T - ms(f.fetched_at) > maxAge; // rescued by Farol: judged by its age at the call
      return (f.scored_at === null ? now.getTime() : ms(f.scored_at)) - ms(f.fetched_at) > maxAge;
    });
    const hindsight: PipelineState = !collected ? 'coleta_parada' : late.length > 0 ? 'fila_pontuacao_travada' : 'saudavel';
    const evidence: Record<string, EvidenceValue> = {
      items_read: reads,
      fetched_before_call: known.length,
      collected_after_slot: collected,
      waiting_at_call: waitingAtCall.length,
      waited_too_long: late.length,
      still_unscored_now: known.filter((f) => f.scored_at === null).length,
      rescued_by_farol: known.filter((f) => written.has(f.id)).length,
      hindsight_state: hindsight,
      called_state: dx.state,
      'threshold.max_unscored_age_min': th.maxUnscoredAgeMin,
    };
    const maxIdAtCall = Math.max(...known.map((f) => f.id));
    if (dx.state === 'indeterminado') {
      return { call: { state: dx.state, grade: 'unverifiable', why: `Farol made no call (inconclusive); in hindsight the pipeline was ${STATE_LABELS[hindsight].toLowerCase()}.`, evidence }, maxIdAtCall };
    }
    const grade: GradeValue = hindsight === dx.state ? 'correct' : 'wrong';
    const facts1 = `${known.length} items fetched before the call, ${waitingAtCall.length} of them still waiting at the call, ${late.length} waited longer than ${th.maxUnscoredAgeMin} min`;
    const why =
      grade === 'correct'
        ? `Hindsight agrees: ${STATE_LABELS[hindsight].toLowerCase()} (${facts1}${collected ? '' : '; no fetch after the due slot'}).`
        : `Hindsight disagrees: the call was ${STATE_LABELS[dx.state].toLowerCase()}, the facts read now say ${STATE_LABELS[hindsight].toLowerCase()} (${facts1}${collected ? '' : '; no fetch after the due slot'}).`;
    return { call: { state: dx.state, grade, why, evidence }, maxIdAtCall };
  }

  async function gradePick(target: MorningRun, maxIdAtCall: number | null): Promise<SelfGrade['pick']> {
    const b = target.brief;
    const pick = b?.stories[0];
    if (!b || !b.confident || !pick) return null;
    const alreadyBriefed = new Set(b.skipped.filter((s) => s.duplicateOf.where === 'memory').map((s) => s.itemId));
    const feed = await d.reader.feedItems(7, 3);
    const pool = feed.filter((it) => ms(it.projected_at) >= ms(b.window.from) && (maxIdAtCall === null || it.item_id <= maxIdAtCall) && !alreadyBriefed.has(it.item_id));
    const now = pool.find((it) => it.item_id === pick.itemId);
    if (!now) return { grade: 'unverifiable', why: `The pick (item ${pick.itemId}) is no longer in the feed.`, evidence: { pick_item: pick.itemId, pool: pool.length } };
    const best = [...pool].sort((a, c) => c.score - a.score || a.item_id - c.item_id)[0] ?? now;
    const rank = 1 + pool.filter((it) => it.score > now.score).length;
    const lateArrivals = pool.filter((it) => ms(it.projected_at) > ms(b.window.to)).length;
    const grade = rank === 1 ? 'held' : rank <= 3 || best.score - now.score <= 1 ? 'close' : 'missed';
    const why =
      grade === 'held'
        ? `The pick still has the top score (${now.score}) among ${pool.length} stories of that collection, ${lateArrivals} of them scored after the brief.`
        : `Once the collection was scored, item ${best.item_id} ("${best.title.slice(0, 80)}") scored ${best.score} against the pick's ${now.score}; the pick ranks ${rank} of ${pool.length} (${lateArrivals} scored after the brief).`;
    return {
      grade,
      why,
      evidence: { pick_item: pick.itemId, pick_score_then: pick.score, pick_score_now: now.score, best_item_now: best.item_id, best_score_now: best.score, pick_rank: rank, pool: pool.length, scored_after_brief: lateArrivals },
    };
  }

  async function selfGrade(run: MorningRun, now: Date): Promise<SelfGrade | null> {
    const runs = d.store.listRuns(200);
    const graded = new Set(runs.map((r) => (r.selfGrade && typeof r.selfGrade === 'object' ? r.selfGrade.gradedRunId : null)).filter((x): x is string => x !== null));
    const target = runs
      .filter((r) => r.id !== run.id && r.finishedAt !== null && r.diagnosis !== null && r.observation !== null && !graded.has(r.id))
      .filter((r) => {
        const age = now.getTime() - ms(r.startedAt);
        return age >= cfg.gradeMinAgeH * HOUR_MS && age <= cfg.gradeMaxAgeH * HOUR_MS;
      })[0];
    if (!target) return null;
    const { call, maxIdAtCall } = await gradeCall(target, now);
    const pick = await gradePick(target, maxIdAtCall);
    return { gradedRunId: target.id, gradedRunAt: target.startedAt, gradedAt: now.toISOString(), call, pick };
  }

  async function remember(run: MorningRun): Promise<{ incident: boolean; stories: number; gradeStored: boolean }> {
    let incident = false;
    const dx = run.diagnosis;
    if (dx && dx.state !== 'saudavel') {
      const text = incidentText(dx);
      const [v] = await memory.embed([text], 'passage');
      if (!v) throw new Error('memory returned no embedding');
      const repair = run.repair;
      const summary = `${STATE_LABELS[dx.state]} by ${dx.ruleId}; outcome ${run.outcome}${repair?.attempted ? `, ${repair.written.length} items written${repair.rolledBack ? ', rolled back' : ''}` : ''}${run.recall?.recurring ? ', recurring' : ''}.`;
      await memory.upsert(ns.incidents, [
        { id: `incident-${run.id}`, values: v, metadata: cleanMetadata({ kind: 'incident', run_id: run.id, at: run.startedAt, state: dx.state, rule: dx.ruleId, outcome: run.outcome, trigger: run.trigger, summary, text }) },
      ]);
      incident = true;
    }
    let stories = 0;
    if (run.brief?.confident && run.brief.stories.length) {
      const missing = run.brief.stories.filter((s) => !storyVectors.has(s.itemId));
      if (missing.length) {
        const vs = await memory.embed(missing.map((s) => storyText(s)), 'passage');
        missing.forEach((s, i) => vs[i] && storyVectors.set(s.itemId, vs[i]));
      }
      const records = run.brief.stories.flatMap((s) => {
        const v = storyVectors.get(s.itemId);
        return v ? [{ id: `story-${s.itemId}`, values: v, metadata: cleanMetadata({ kind: 'story', item_id: s.itemId, title: s.title, score: s.score, url: s.url, run_id: run.id, at: run.startedAt }) }] : [];
      });
      await memory.upsert(ns.stories, records);
      stories = records.length;
    }
    let gradeStored = false;
    if (run.selfGrade) {
      gradeStored = await memory.updateMetadata(ns.incidents, `incident-${run.selfGrade.gradedRunId}`, cleanMetadata({ grade: run.selfGrade.call.grade, graded_at: run.selfGrade.gradedAt, graded_by: run.id, pick_grade: run.selfGrade.pick?.grade }));
    }
    return { incident, stories, gradeStored };
  }

  async function archive(run: MorningRun, log: readonly DecisionLogEntry[]): Promise<ArchiveRecord> {
    const path = ['Farol', run.source, run.morning, run.id];
    const audio = pendingAudio && pendingAudio.runId === run.id ? [pendingAudio.file] : [];
    const res = await archiveTo.store(path, [
      { name: 'brief.md', contentType: 'text/markdown', data: briefMarkdown(run, th.timezone) },
      { name: 'incident-report.md', contentType: 'text/markdown', data: incidentReportMarkdown(run, th.timezone) },
      { name: 'decision-log.jsonl', contentType: 'application/x-ndjson', data: log.map((e) => JSON.stringify(e)).join('\n') + (log.length ? '\n' : '') },
      { name: 'run.json', contentType: 'application/json', data: JSON.stringify(run, null, 2) },
      ...audio,
    ]);
    return { backend: archiveTo.backend, folder: res.folder, path: res.path, files: res.files };
  }

  return {
    get memoryBackend() {
      return memory.backend;
    },
    get archiveBackend() {
      return archiveTo.backend;
    },
    prepare,
    speak,
    audioPath,
    recall,
    brief,
    selfGrade,
    remember,
    archive,
    requests: () =>
      d.memory.requests + d.archive.requests + (d.memoryFallback?.requests ?? 0) + (d.archiveFallback?.requests ?? 0) + (d.voice?.requests ?? 0),
  };
}
