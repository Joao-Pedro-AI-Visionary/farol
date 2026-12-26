// One morning run: observe -> diagnose (decision table) -> repair when the
// state is in the allowlist -> finalize. The run record is saved after every
// step so the control room can show a run in progress, and every check and
// step is appended to the decision log with its evidence.

import type { Thresholds } from './config.ts';
import { diagnose, expectedSlot } from './diagnose.ts';
import type { DataSource, Diagnosis, Escalation, MorningRun, Observation, RepairRecord, RunCost, RunOutcome, RunTrigger } from './domain.ts';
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
  readonly note?: string;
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
    selfGrade: null,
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

    const finished = clock.now();
    const deadlineMet = deadline === null ? null : finished.getTime() <= Date.parse(deadline) && (outcome === 'healthy' || outcome === 'repaired');
    save({
      repair,
      outcome,
      escalation,
      finishedAt: finished.toISOString(),
      deadlineMet,
      cost: costOf(deps.http.count - httpStart, llm, finished.getTime() - started.getTime()),
    });
    appendLog({ at: finished.toISOString(), kind: 'outcome', name: 'run', outcome, summary: escalation?.reason ?? 'No action needed.', evidence: { deadline_met: deadlineMet } });
    log.info('run finished', { outcome, deadline_met: deadlineMet });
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
      cost: costOf(deps.http.count - httpStart, llm, finished.getTime() - started.getTime()),
    });
    appendLog({ at: finished.toISOString(), kind: 'outcome', name: 'run', outcome: 'error', summary: message, evidence: {} });
  }
  return run;
}

function costOf(httpRequests: number, llm: { calls: number; promptTokens: number; completionTokens: number }, durationMs: number): RunCost {
  return { httpRequests, llmCalls: llm.calls, promptTokens: llm.promptTokens, completionTokens: llm.completionTokens, durationMs };
}
