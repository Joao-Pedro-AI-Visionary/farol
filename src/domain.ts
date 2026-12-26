// Core domain types shared by the observer, the decision table, the repair
// loop and the control room. Everything here is plain data so that a run can
// be written to disk, shown in the control room and archived as-is.

/** Where the data came from. LIVE is the real Horizon API; SAMPLE is the simulator. Never mixed. */
export type DataSource = 'LIVE' | 'SAMPLE';

export const DATA_SOURCES: readonly DataSource[] = ['LIVE', 'SAMPLE'];

export type CheckId = 'collection_freshness' | 'unscored_age' | 'queue_trend' | 'scorer_heartbeat';

export type CheckOutcome = 'pass' | 'fail' | 'unknown';

export type EvidenceValue = string | number | boolean | null;

/** One typed verification of the decision table, with the evidence it used. */
export interface CheckResult {
  readonly id: CheckId;
  readonly outcome: CheckOutcome;
  /** One plain sentence a judge can read. */
  readonly summary: string;
  /** The raw values the check compared. */
  readonly evidence: Readonly<Record<string, EvidenceValue>>;
  /** The fixed thresholds the check applied. */
  readonly thresholds: Readonly<Record<string, EvidenceValue>>;
}

/** Diagnosis states. `indeterminado` is the fail-safe: evidence missing, so Farol refuses to guess. */
export type PipelineState = 'saudavel' | 'coleta_parada' | 'fila_pontuacao_travada' | 'indeterminado';

export const STATE_LABELS: Readonly<Record<PipelineState, string>> = {
  saudavel: 'Healthy',
  coleta_parada: 'Collection stalled',
  fila_pontuacao_travada: 'Scoring queue stalled',
  indeterminado: 'Inconclusive',
};

export interface Diagnosis {
  readonly state: PipelineState;
  /** Id of the decision-table row that matched, e.g. "R5". */
  readonly ruleId: string;
  /** The matched row, in words. */
  readonly rule: string;
  readonly checks: readonly CheckResult[];
  /** Only `fila_pontuacao_travada` is inside the repair allowlist. */
  readonly repairable: boolean;
  readonly decidedAt: string;
}

export interface QueueSample {
  readonly at: string;
  readonly depth: number;
}

export type PendingMethod = 'admin' | 'public-scan';

export interface PendingView {
  /** `admin` = GET /api/pipeline/pending-scores; `public-scan` = probing public item ids above the newest feed item. */
  readonly method: PendingMethod;
  readonly count: number;
  /** fetched_at of the oldest unscored item, when it could be read. */
  readonly oldestFetchedAt: string | null;
  readonly itemIds: readonly number[];
  /** True when the listing hit its limit, so `count` is a lower bound. */
  readonly truncated: boolean;
}

/** A snapshot of the pipeline, taken from one data source. Input of the decision table. */
export interface Observation {
  readonly source: DataSource;
  readonly baseUrl: string;
  readonly observedAt: string;
  readonly api: {
    readonly reachable: boolean;
    readonly error: string | null;
    /** Latency of the first request; a free Render instance takes ~1 min to cold start. */
    readonly firstResponseMs: number | null;
    readonly coldStart: boolean;
    /** Admin listing failure, when admin access was configured but refused; the observer then fell back to the public scan. */
    readonly adminError: string | null;
  };
  /** The latest collection slot whose data should exist by now (slot + grace <= observedAt). */
  readonly expectedSlot: string;
  /** Newest fetched_at seen on any item. */
  readonly lastCollectionAt: string | null;
  /** Newest scored_at seen on any item. */
  readonly newestScoredAt: string | null;
  /** Newest item id visible in the public feed. */
  readonly newestFeedItemId: number | null;
  /** Items scored but not yet projected into the feed (dedup stage), seen by the scan. */
  readonly awaitingProjection: number | null;
  readonly pending: PendingView | null;
  readonly queueSamples: readonly QueueSample[];
  readonly httpRequests: number;
}

/** The analysis contract of the Horizon scorer: {"score","reason","summary","tags"}. */
export interface Analysis {
  readonly score: number;
  readonly reason: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

/** An item waiting for a score, as returned by GET /api/pipeline/pending-scores. */
export interface PendingScore {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly content: string;
  readonly author: string;
  readonly source_kind: string;
}

export type RunTrigger = 'automation' | 'manual' | 'break-it-now';

export type RunOutcome =
  | 'in_progress'
  | 'healthy'
  | 'repaired'
  | 'rolled_back'
  | 'escalated'
  | 'inconclusive'
  | 'error';

export type RepairStepName =
  | 'fence'
  | 'checkpoint'
  | 'list_pending'
  | 'stage'
  | 'pre_commit_verify'
  | 'commit'
  | 'post_commit_verify'
  | 'rollback'
  | 'escalate';

export type StepStatus = 'ok' | 'failed' | 'skipped';

export interface RepairStep {
  readonly step: RepairStepName;
  readonly status: StepStatus;
  readonly at: string;
  readonly detail: string;
  readonly evidence: Readonly<Record<string, EvidenceValue>>;
}

export interface VerificationCheck {
  readonly id: string;
  readonly passed: boolean;
  readonly summary: string;
  readonly evidence: Readonly<Record<string, EvidenceValue>>;
}

export interface Verification {
  readonly phase: 'pre_commit' | 'post_commit';
  readonly passed: boolean;
  readonly checks: readonly VerificationCheck[];
}

export interface CheckpointRef {
  /** `local-state` = Farol's own state snapshot (restored automatically); `sprite` = Sprite filesystem checkpoint (restore is an operator action). */
  readonly kind: 'local-state' | 'sprite';
  readonly id: string;
  readonly createdAt: string;
}

export interface RepairRecord {
  readonly attempted: boolean;
  readonly steps: readonly RepairStep[];
  readonly checkpoints: readonly CheckpointRef[];
  readonly scorerKind: string;
  readonly staged: number;
  readonly written: readonly number[];
  readonly alreadyScored: readonly number[];
  readonly failedItems: readonly number[];
  readonly verifications: readonly Verification[];
  readonly rolledBack: boolean;
  /** Items written to Horizon before a failed verification: the API cannot unscore them, so a human reviews this list. */
  readonly compensation: readonly number[];
}

export interface RunCost {
  readonly httpRequests: number;
  readonly llmCalls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly durationMs: number;
}

export interface Escalation {
  readonly reason: string;
  readonly actions: readonly string[];
}

export interface MorningRun {
  readonly id: string;
  readonly source: DataSource;
  readonly trigger: RunTrigger;
  /** Local calendar day (pipeline timezone) the run belongs to. */
  readonly morning: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  /** The collection slot a scheduled run guards (07:30 or 16:30 local); null for demo or manual runs. */
  readonly guardedSlot: string | null;
  /** guardedSlot + deadlineAfterSlotMin: the feed must be healthy or repaired by then; null for demo or manual runs. */
  readonly deadline: string | null;
  readonly deadlineMet: boolean | null;
  readonly observation: Observation | null;
  readonly diagnosis: Diagnosis | null;
  readonly repair: RepairRecord | null;
  readonly outcome: RunOutcome;
  readonly escalation: Escalation | null;
  readonly cost: RunCost;
  /** Self-grade of yesterday's call (build step 4, Pinecone). Null until then. */
  readonly selfGrade: string | null;
  /** Free-form note, e.g. which simulated fault a break-it-now run started from. */
  readonly note: string | null;
  readonly error: string | null;
}
