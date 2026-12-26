// One morning run: observe -> diagnose (decision table) -> repair when the
// state is in the allowlist -> finalize. The run record is saved after every
// step so the control room can show a run in progress, and every check and
// step is appended to the decision log with its evidence.

import type { Thresholds } from './config.ts';
import { diagnose, expectedSlot } from './diagnose.ts';
import type { DataSource, Diagnosis, Escalation, MorningRun, Observation, Recall, RepairRecord, RunCost, RunOutcome, RunTrigger } from './domain.ts';
import type { Followups } from './followup.ts';
import type { HttpClient } from './http.ts';
import { scrub, type Logger } from './log.ts';
import { observe, type ObserveDeps } from './observe.ts';
import { newRunId, type DecisionLogEntry, type RunStore } from './store.ts';
import { localDayKey, MINUTE_MS, type Clock } from './time.ts';

export interface RepairContext {
  readonly runId: string;
  readonly observation: Observation;
  readonly diagnosis: Diagnosis;
  readonly appendLog: (entry: Omit<DecisionLogEntry, 'runId'>) => void;
  /** Called after each repair step so the run file shows live progress. */
  readonly progress: (record: RepairRecord) => void;
}

export interface RepairResult {
  readonly record: RepairRecord;
  readonly outcome: Extract<RunOutcome, 'repaired' | 'rolled_back' | 'escalated'>;
  readonly escalation: Escalation | null;
  readonly llm: { readonly calls: number; readonly promptTokens: number; readonly completionTokens: number };
}

export type RepairFn = (ctx: RepairContext) => Promise<RepairResult>;

export interface AgentDeps {
  readonly source: DataSource;
  readonly trigger: RunTrigger;
  readonly store: RunStore;
  readonly observe: Omit<ObserveDeps, 'source' | 'log' | 'clock' | 'http' | 'thresholds'>;
  readonly http: HttpClient;
  readonly thresholds: Thresholds;
  /** Deadline = guarded slot + this many minutes (scheduled runs only). */
  readonly deadlineAfterSlotMin: number;
  readonly clock: Clock;
  readonly log: Logger;
  readonly repair: RepairFn | null;
  /** Memory, brief, self-grade and archive (build step 4); null = diagnose and repair only. */
  readonly followups?: Followups | null;
  readonly note?: string;
}

/** A stall that keeps coming back is escalated even when this morning's repair verified: the root cause needs a human. */
export function recurringEscalation(recall: Recall, outcome: RunOutcome, current: Escalation | null): Escalation | null {
  if (!recall.recurring) return current;
  const line = `Memory: ${recall.recurrences} similar incidents of this state in the last ${String(recall.thresholds['window_days'] ?? 7)} days (${recall.matches
    .slice(0, 3)
    .map((m) => m.runId)
    .join(', ')}).`;
  if (outcome === 'repaired') {
    return {
      reason: 'Repaired and verified, but this stall keeps coming back. Farol fixes the symptom each time; the cause needs a human.',
      actions: [line, 'Look at why the pipeline scorer keeps stopping (model quota, credentials, the scorer worker).'],
    };
  }
  return current ? { reason: current.reason, actions: [...current.actions, line] } : current;
}

function escalationFor(dx: Diagnosis): Escalation | null {
  switch (dx.state) {
    case 'saudavel':
      return null;
    case 'coleta_parada':
      return {
        reason: 'The collector missed its due slot. Triggering a collection is outside the repair allowlist.',
        actions: [
          'Check the Horizon collector (the internal scheduler of the API service on Render).',
          'Today\'s feed is stale: do not record from it until a collection lands.',
        ],
      };
    case 'fila_pontuacao_travada':
      return {
        reason: 'The scoring queue is stalled and no repair loop is configured for this run.',
        actions: ['Score the pending items, or enable the repair loop with admin access.'],
      };
    case 'indeterminado':
      return {
        reason: 'The evidence is incomplete or contradictory, so Farol did not act.',
        actions: ['Check that the Horizon API answers.', 'Read the check evidence below before recording.'],
      };
  }
}

export async function runMorning(deps: AgentDeps): Promise<MorningRun> {
  const { clock, store, thresholds: th } = deps;
  const started = clock.now();
  const id = newRunId(deps.source, started);
  const log = deps.log.child({ run: id, source: deps.source });
  const httpStart = deps.http.count;
  // A scheduled run guards the latest due collection slot (the 08:15 wake guards 07:30, the 17:15 wake guards 16:30).
  const guardedSlot = deps.trigger === 'automation' ? expectedSlot(started, th) : null;
  const deadline = guardedSlot === null ? null : new Date(guardedSlot.getTime() + deps.deadlineAfterSlotMin * MINUTE_MS).toISOString();

  let run: MorningRun = {
    id,
    source: deps.source,
    trigger: deps.trigger,
    morning: localDayKey(started, th.timezone),
    startedAt: started.toISOString(),
    finishedAt: null,
    guardedSlot: guardedSlot === null ? null : guardedSlot.toISOString(),
    deadline,
    deadlineMet: null,
    observation: null,
    diagnosis: null,
    repair: null,
    outcome: 'in_progress',
    escalation: null,
    cost: { httpRequests: 0, llmCalls: 0, promptTokens: 0, completionTokens: 0, durationMs: 0 },
    recall: null,
    brief: null,
    selfGrade: null,
    archive: null,
    followupErrors: [],
    note: deps.note ?? null,
    error: null,
  };
  const save = (patch: Partial<MorningRun>): void => {
    run = { ...run, ...patch };
    store.saveRun(run);
  };
  const appendLog = (e: Omit<DecisionLogEntry, 'runId'>): void => store.appendLog({ runId: id, ...e });
  save({});
  log.info('run started', { trigger: deps.trigger });

  let llm = { calls: 0, promptTokens: 0, completionTokens: 0 };
  const fu = deps.followups ?? null;
  const connectorStart = fu ? fu.requests() : 0;
  const errors: string[] = [];
  /** A follow-up never changes the diagnosis or the repair: its failure is recorded and the run goes on. */
  const follow = async <T>(kind: 'memory' | 'brief' | 'grade' | 'archive', what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      const message = scrub(err instanceof Error ? err.message : String(err));
      errors.push(`${what}: ${message}`);
      log.warn('follow-up failed', { what, error: message });
      appendLog({ at: clock.now().toISOString(), kind, name: what, outcome: 'error', summary: message, evidence: {} });
      save({ followupErrors: [...errors] });
      return null;
    }
  };
  if (fu) {
    const legs = await follow('memory', 'connectors', () => fu.prepare());
    if (legs) {
      save({ connectors: legs });
      appendLog({
        at: clock.now().toISOString(),
        kind: 'memory',
        name: 'connectors',
        outcome: legs.every((l) => l.path === 'connector') ? 'ok' : 'partial',
        summary: legs.map((l) => `${l.service}: ${l.path === 'connector' ? 'connector' : l.path === 'standin' ? `local stand-in (${l.reason ?? ''})` : `off (${l.reason ?? ''})`}`).join('; '),
        evidence: Object.fromEntries(legs.flatMap((l) => [[`${l.leg}.path`, l.path], [`${l.leg}.probe_ms`, l.probeMs]])),
      });
    }
  }
  try {
    const observation = await observe({ ...deps.observe, source: deps.source, log, clock, http: deps.http, thresholds: th });
    save({ observation });
    appendLog({
      at: observation.observedAt,
      kind: 'observation',
      name: 'observe',
      outcome: observation.api.reachable ? 'ok' : 'unreachable',
      summary: `Read ${observation.baseUrl} with ${observation.httpRequests} requests; queue method ${observation.pending?.method ?? 'none'}.`,
      evidence: {
        base_url: observation.baseUrl,
        first_response_ms: observation.api.firstResponseMs,
        cold_start: observation.api.coldStart,
        api_error: observation.api.error,
        admin_error: observation.api.adminError,
        newest_feed_item_id: observation.newestFeedItemId,
        awaiting_projection: observation.awaitingProjection,
      },
    });

    const diagnosis = diagnose(observation, th);
    for (const c of diagnosis.checks) {
      appendLog({ at: diagnosis.decidedAt, kind: 'check', name: c.id, outcome: c.outcome, summary: c.summary, evidence: { ...c.evidence, ...Object.fromEntries(Object.entries(c.thresholds).map(([k, v]) => [`threshold.${k}`, v])) } });
    }
    appendLog({ at: diagnosis.decidedAt, kind: 'decision', name: diagnosis.ruleId, outcome: diagnosis.state, summary: diagnosis.rule, evidence: { repairable: diagnosis.repairable } });
    save({ diagnosis });
    log.info('diagnosis', { state: diagnosis.state, rule: diagnosis.ruleId });

    let recall: Recall | null = null;
    if (fu && diagnosis.state !== 'saudavel') {
      recall = await follow('memory', 'recall', () => fu.recall(id, diagnosis, clock.now()));
      if (recall) {
        save({ recall });
        appendLog({
          at: clock.now().toISOString(),
          kind: 'memory',
          name: 'recall',
          outcome: recall.recurring ? 'recurring' : recall.matches.length ? 'similar_found' : 'first_of_its_kind',
          summary: `${recall.matches.length} similar past incidents, ${recall.recurrences} of the same state inside ${String(recall.thresholds['window_days'])} days (${recall.backend}).`,
          evidence: { backend: recall.backend, namespace: recall.namespace, matches: recall.matches.length, recurrences: recall.recurrences, recurring: recall.recurring, top_match: recall.matches[0]?.runId ?? null, top_similarity: recall.matches[0]?.similarity ?? null },
        });
      }
    }

    let outcome: RunOutcome;
    let escalation = escalationFor(diagnosis);
    let repair: RepairRecord | null = null;
    if (diagnosis.state === 'saudavel') {
      outcome = 'healthy';
    } else if (diagnosis.state === 'indeterminado') {
      outcome = 'inconclusive';
    } else if (diagnosis.repairable && deps.repair) {
      const result = await deps.repair({ runId: id, observation, diagnosis, appendLog, progress: (r) => save({ repair: r }) });
      repair = result.record;
      outcome = result.outcome;
      escalation = result.escalation;
      llm = result.llm;
    } else {
      outcome = 'escalated';
    }
    if (recall) escalation = recurringEscalation(recall, outcome, escalation);

    // The deadline is about the pipeline: judged when the diagnosis and repair are done, before the follow-ups.
    const settled = clock.now();
    const deadlineMet = deadline === null ? null : settled.getTime() <= Date.parse(deadline) && (outcome === 'healthy' || outcome === 'repaired');
    save({ repair, outcome, escalation, deadlineMet });
    appendLog({ at: settled.toISOString(), kind: 'outcome', name: 'run', outcome, summary: escalation?.reason ?? 'No action needed.', evidence: { deadline_met: deadlineMet, recurring: recall?.recurring ?? null } });

    if (fu) {
      const brief = await follow('brief', 'brief', () => fu.brief(run, outcome, clock.now()));
      if (brief) {
        save({ brief });
        appendLog({
          at: clock.now().toISOString(),
          kind: 'brief',
          name: 'brief',
          outcome: brief.confident ? 'confident' : 'not_confident',
          summary: brief.reason,
          evidence: { stories: brief.stories.length, skipped: brief.skipped.length, candidates: brief.candidates, best_item: brief.stories[0]?.itemId ?? null, best_score: brief.stories[0]?.score ?? null, memory: brief.memoryBackend },
        });
      }
      const grade = await follow('grade', 'self-grade', () => fu.selfGrade(run, clock.now()));
      if (grade) {
        save({ selfGrade: grade });
        appendLog({
          at: grade.gradedAt,
          kind: 'grade',
          name: 'self_grade',
          outcome: grade.call.grade,
          summary: `Graded ${grade.gradedRunId}: ${grade.call.why}${grade.pick ? ` Pick: ${grade.pick.grade}.` : ''}`,
          evidence: { graded_run: grade.gradedRunId, call_state: grade.call.state, call_grade: grade.call.grade, pick_grade: grade.pick?.grade ?? null, ...grade.call.evidence },
        });
      }
      const stored = await follow('memory', 'remember', () => fu.remember(run));
      if (stored) {
        appendLog({
          at: clock.now().toISOString(),
          kind: 'memory',
          name: 'remember',
          outcome: 'ok',
          summary: `Stored ${stored.incident ? 'the incident' : 'no incident'}, ${stored.stories} briefed stories${run.selfGrade ? `, grade ${stored.gradeStored ? 'attached to the graded incident' : 'kept on this run (the graded call was not an incident)'}` : ''}.`,
          evidence: { backend: fu.memoryBackend, incident: stored.incident, stories: stored.stories, grade_stored: stored.gradeStored },
        });
      }
    }

    if (fu) {
      const audio = await follow('brief', 'audio brief', () => fu.speak(run));
      save({ audio: audio ?? null });
      if (audio) {
        appendLog({
          at: clock.now().toISOString(),
          kind: 'brief',
          name: 'audio brief',
          outcome: 'ok',
          summary: `Read the brief aloud: ${audio.seconds} s, ${audio.words} words, ${audio.stories} stories (${audio.service} ${audio.model}).`,
          evidence: { model: audio.model, seconds: audio.seconds, bytes: audio.bytes, words: audio.words, stories: audio.stories },
        });
      }
    }

    const finished = clock.now();
    save({ finishedAt: finished.toISOString(), cost: costOf(deps.http.count - httpStart, llm, finished.getTime() - started.getTime(), fu ? fu.requests() - connectorStart : 0) });
    log.info('run finished', { outcome, deadline_met: deadlineMet });

    if (fu) {
      const archive = await follow('archive', 'archive', () => fu.archive(run, store.readLog(id)));
      if (archive) {
        const done = clock.now();
        save({ archive, cost: costOf(deps.http.count - httpStart, llm, done.getTime() - started.getTime(), fu.requests() - connectorStart) });
        appendLog({ at: done.toISOString(), kind: 'archive', name: 'archive', outcome: 'ok', summary: `Archived ${archive.files.length} files to ${archive.path} (${archive.backend}).`, evidence: { backend: archive.backend, folder: archive.folder, files: archive.files.map((f) => f.name).join(', ') } });
      }
    }
  } catch (err) {
    const message = scrub(err instanceof Error ? err.message : String(err));
    const finished = clock.now();
    log.error('run failed', { error: message });
    save({
      outcome: 'error',
      error: message,
      escalation: { reason: 'Farol itself failed during the run.', actions: ['Read the error and the decision log.'] },
      finishedAt: finished.toISOString(),
      deadlineMet: deadline === null ? null : false,
      cost: costOf(deps.http.count - httpStart, llm, finished.getTime() - started.getTime(), fu ? fu.requests() - connectorStart : 0),
    });
    appendLog({ at: finished.toISOString(), kind: 'outcome', name: 'run', outcome: 'error', summary: message, evidence: {} });
    if (fu) {
      const archive = await follow('archive', 'archive', () => fu.archive(run, store.readLog(id)));
      if (archive) save({ archive });
    }
  }
  return run;
}

function costOf(httpRequests: number, llm: { calls: number; promptTokens: number; completionTokens: number }, durationMs: number, connectorRequests: number): RunCost {
  return { httpRequests, llmCalls: llm.calls, promptTokens: llm.promptTokens, completionTokens: llm.completionTokens, durationMs, connectorRequests };
}
