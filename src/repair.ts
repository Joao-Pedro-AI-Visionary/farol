// The repair loop for a stalled scoring queue:
//
//   fence -> checkpoint -> list_pending -> stage -> pre_commit_verify
//         -> commit -> post_commit_verify -> done
//                        \-> on any failed verification: rollback + escalate
//
// The only write is POST /api/items/{id}/score (HorizonAdmin has no other
// write). Horizon has no way to unscore an item, so the loop verifies the
// staged scores BEFORE writing, and if the post-commit check still fails it
// restores Farol's state and hands the human the exact list of ids written.

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RepairContext, RepairFn, RepairResult } from './agent.ts';
import type { Checkpointer } from './checkpoint.ts';
import type { RepairConfig } from './config.ts';
import type { Analysis, CheckpointRef, DataSource, EvidenceValue, PendingScore, RepairRecord, RepairStep, RepairStepName, StepStatus, Verification } from './domain.ts';
import type { HorizonAdmin } from './horizon/admin.ts';
import type { HorizonReader } from './horizon/reader.ts';
import type { Logger } from './log.ts';
import { scrub } from './log.ts';
import type { Scorer } from './scorer.ts';
import { writeJsonAtomic } from './store.ts';
import type { Clock } from './time.ts';
import { verifyDistribution, verifyPostCommit } from './verify.ts';

export interface RepairDeps {
  readonly source: DataSource;
  readonly admin: HorizonAdmin | null;
  readonly reader: HorizonReader;
  readonly scorer: Scorer | null;
  readonly checkpointers: readonly Checkpointer[];
  readonly stateDir: string;
  readonly config: RepairConfig;
  readonly clock: Clock;
  readonly log: Logger;
}

const msg = (err: unknown): string => scrub(err instanceof Error ? err.message : String(err));

export function createRepair(deps: RepairDeps): RepairFn {
  return async (ctx: RepairContext): Promise<RepairResult> => {
    const { clock, config } = deps;
    const log = deps.log.child({ run: ctx.runId, phase: 'repair' });
    const steps: RepairStep[] = [];
    const checkpoints: CheckpointRef[] = [];
    const verifications: Verification[] = [];
    const staged = new Map<number, Analysis>();
    const written: number[] = [];
    const alreadyScored: number[] = [];
    const failedItems: number[] = [];
    let attempted = false;
    let rolledBack = false;
    let compensation: number[] = [];
    const llm = { calls: 0, promptTokens: 0, completionTokens: 0 };
    const scorerKind = deps.scorer?.kind ?? 'none';

    const record = (): RepairRecord => ({
      attempted,
      steps: [...steps],
      checkpoints: [...checkpoints],
      scorerKind,
      staged: staged.size,
      written: [...written],
      alreadyScored: [...alreadyScored],
      failedItems: [...failedItems],
      verifications: [...verifications],
      rolledBack,
      compensation: [...compensation],
    });
    const step = (name: RepairStepName, status: StepStatus, detail: string, evidence: Record<string, EvidenceValue> = {}): void => {
      const at = clock.now().toISOString();
      steps.push({ step: name, status, at, detail, evidence });
      ctx.appendLog({ at, kind: 'repair_step', name, outcome: status, summary: detail, evidence });
      log.info('repair step', { step: name, status, detail });
      ctx.progress(record());
    };
    const logVerification = (v: Verification): void => {
      verifications.push(v);
      for (const c of v.checks) {
        ctx.appendLog({ at: clock.now().toISOString(), kind: 'verification', name: `${v.phase}.${c.id}`, outcome: c.passed ? 'pass' : 'fail', summary: c.summary, evidence: c.evidence });
      }
      ctx.progress(record());
    };
    const done = (outcome: RepairResult['outcome'], escalation: RepairResult['escalation']): RepairResult => {
      if (escalation) step('escalate', 'ok', escalation.reason, { actions: escalation.actions.join(' | ') });
      return { record: record(), outcome, escalation, llm };
    };
    const rollback = async (why: string): Promise<string[]> => {
      const notes: string[] = [];
      for (const cp of [...checkpoints].reverse()) {
        const cper = deps.checkpointers.find((c) => c.kind === cp.kind);
        if (!cper) continue;
        try {
          const r = await cper.restore(cp);
          if (r.restored) rolledBack = true;
          notes.push(r.detail);
        } catch (err) {
          notes.push(`restore of ${cp.kind} ${cp.id} failed: ${msg(err)}`);
        }
      }
      step('rollback', rolledBack ? 'ok' : 'failed', `${why} ${notes.join(' ')}`.trim(), { restored: rolledBack });
      return notes.filter((n) => n.startsWith('Operator action'));
    };

    // 0. Fence.
    const dryRun = deps.source === 'LIVE' && !config.liveWritesEnabled;
    if (config.killSwitch) {
      step('fence', 'failed', 'Kill switch engaged: diagnose only.');
      return done('escalated', { reason: 'The scoring queue is stalled, but the kill switch is engaged, so Farol did not repair.', actions: ['Score the pending items by hand, or release FAROL_KILL_SWITCH.'] });
    }
    if (!deps.admin) {
      step('fence', 'failed', 'No admin access configured (no connector gateway and no HORIZON_ADMIN_TOKEN).');
      return done('escalated', { reason: 'The scoring queue is stalled and Farol has no admin access to repair it.', actions: ['Configure the Custom API connector (or HORIZON_ADMIN_TOKEN off-Sprite).', 'Meanwhile score the pending items by hand.'] });
    }
    if (!deps.scorer) {
      step('fence', 'failed', 'No scorer configured (FAROL_LLM_BASE_URL and FAROL_LLM_MODEL).');
      return done('escalated', { reason: 'The scoring queue is stalled and no scoring model is configured.', actions: ['Configure the OpenRouter connector and FAROL_LLM_MODEL.'] });
    }
    attempted = true;
    step('fence', 'ok', dryRun ? 'Inside the allowlist. LIVE writes are disabled: dry run (stage and verify, no write).' : 'Inside the allowlist: scoring only.', {
      state: ctx.diagnosis.state,
      rule: ctx.diagnosis.ruleId,
      max_items: config.maxItemsPerRepair,
      admin_mode: deps.admin.mode,
      scorer: scorerKind,
      dry_run: dryRun,
    });

    // 1. Checkpoint before anything is written.
    for (const cper of deps.checkpointers) {
      try {
        const ref = await cper.create(`farol ${ctx.runId} before scoring repair`);
        checkpoints.push(ref);
        step('checkpoint', 'ok', `${cper.kind} checkpoint ${ref.id} created.`, { kind: ref.kind, id: ref.id });
      } catch (err) {
        step('checkpoint', 'failed', `${cper.kind} checkpoint failed: ${msg(err)}`, { kind: cper.kind, required: cper.required });
        if (cper.required) {
          await rollback('Aborted before any write.');
          return done('escalated', { reason: 'No recovery point could be created, so Farol refused to repair.', actions: ['Check the checkpoint error in the decision log.'] });
        }
      }
    }

    // 2. What exactly is waiting (authoritative list, capped).
    let items: PendingScore[];
    try {
      items = await deps.admin.listPending(config.maxItemsPerRepair);
    } catch (err) {
      step('list_pending', 'failed', msg(err));
      await rollback('Aborted before any write.');
      return done('escalated', { reason: 'The admin API refused to list the pending items.', actions: ['Check the admin credentials and the decision log.'] });
    }
    const capped = items.length >= config.maxItemsPerRepair;
    step('list_pending', 'ok', `${items.length} items to score${capped ? ` (batch cap ${config.maxItemsPerRepair} reached; the rest waits for the next run)` : ''}.`, { listed: items.length, capped });
    if (items.length === 0) {
      await rollback('Nothing to repair.');
      return done('escalated', { reason: 'The queue drained between the diagnosis and the repair; nothing was written.', actions: ['None. The next run re-checks.'] });
    }

    // 3. Baseline first, so no model call is spent when the batch cannot be verified.
    let baseline: number[];
    try {
      baseline = await deps.reader.feedScores(7, 5);
    } catch (err) {
      step('stage', 'failed', `Could not read the 7-day baseline: ${msg(err)}`);
      await rollback('Aborted before any write.');
      return done('escalated', { reason: 'The 7-day score baseline was unreadable, so the repair could not be verified.', actions: ['Retry later; nothing was written.'] });
    }
    if (baseline.length < config.distribution.minBaseline) {
      step('stage', 'skipped', `Only ${baseline.length} scores in the last 7 days (need ${config.distribution.minBaseline}); a batch could not be verified, so no model call was made.`, { baseline_n: baseline.length });
      await rollback('Aborted before any write.');
      return done('escalated', { reason: 'Too little 7-day history to verify a repair, so Farol did not score anything.', actions: ['Score the pending items by hand.'] });
    }

    // 4. Stage: score every item with the pipeline's exact prompt.
    const isModel = scorerKind.startsWith('llm:');
    for (const it of items) {
      // A failed model call still costs, so calls are counted per attempt.
      if (isModel) llm.calls++;
      try {
        const r = await deps.scorer.score(it);
        llm.promptTokens += r.usage.promptTokens;
        llm.completionTokens += r.usage.completionTokens;
        staged.set(it.id, r.analysis);
      } catch (err) {
        failedItems.push(it.id);
        log.warn('scoring failed', { item: it.id, error: msg(err) });
      }
    }
    writeJsonAtomic(join(deps.stateDir, 'staging.json'), { runId: ctx.runId, at: clock.now().toISOString(), items: [...staged.entries()].map(([id, a]) => ({ id, analysis: a })) });
    const failureRate = failedItems.length / items.length;
    step('stage', failureRate > config.maxStageFailureRate ? 'failed' : 'ok', `${staged.size} of ${items.length} items scored by ${scorerKind}.`, {
      staged: staged.size,
      failed: failedItems.length,
      failure_rate: Math.round(failureRate * 100) / 100,
      max_failure_rate: config.maxStageFailureRate,
      baseline_n: baseline.length,
    });
    if (failureRate > config.maxStageFailureRate || staged.size === 0) {
      await rollback('Too many scoring failures; nothing was written.');
      return done('rolled_back', { reason: `The scorer failed on ${failedItems.length} of ${items.length} items, so nothing was written.`, actions: ['Check the scoring model and its connector.', 'Score the pending items by hand if the deadline is close.'] });
    }

    // 5. Pre-commit verification: does this batch look like the pipeline's own scores?
    const pre = verifyDistribution([...staged.values()].map((a) => a.score), baseline, config.distribution);
    logVerification(pre);
    step('pre_commit_verify', pre.passed ? 'ok' : 'failed', pre.passed ? 'Staged scores are consistent with the last 7 days.' : 'Staged scores do not look like the pipeline; refusing to write them.');
    if (!pre.passed) {
      await rollback('Nothing was written.');
      return done('rolled_back', {
        reason: 'The staged scores failed verification against the last 7 days, so nothing was written.',
        actions: [...pre.checks.filter((c) => !c.passed).map((c) => c.summary), 'Check the scoring model before the deadline; no brief from unscored items.'],
      });
    }

    if (dryRun) {
      step('commit', 'skipped', `Dry run: ${staged.size} verified scores not written (FAROL_LIVE_WRITES is off).`);
      rmSync(join(deps.stateDir, 'staging.json'), { force: true });
      return done('escalated', { reason: `Dry run: ${staged.size} items staged and verified, nothing written because LIVE writes are disabled.`, actions: ['Review the staged scores in the decision log, then enable FAROL_LIVE_WRITES for the next run.'] });
    }

    // 6. Commit, one item at a time; stop after three consecutive errors (e.g. credentials revoked).
    let consecutiveErrors = 0;
    for (const [id, a] of staged) {
      if (consecutiveErrors >= 3) {
        failedItems.push(id);
        continue;
      }
      try {
        const r = await deps.admin.saveScore(id, a);
        (r.saved ? written : alreadyScored).push(id);
        consecutiveErrors = 0;
      } catch (err) {
        failedItems.push(id);
        consecutiveErrors++;
        log.warn('save failed', { item: id, error: msg(err) });
      }
    }
    step('commit', written.length > 0 ? 'ok' : 'failed', `${written.length} scores written, ${alreadyScored.length} already scored by the pipeline (race, harmless), ${failedItems.length} failed.`, {
      written: written.length,
      already_scored: alreadyScored.length,
      failed: failedItems.length,
    });
    if (written.length === 0) {
      await rollback('No write succeeded.');
      return done(alreadyScored.length > 0 ? 'escalated' : 'rolled_back', {
        reason: alreadyScored.length > 0 ? 'The pipeline scored the items itself during the repair; nothing was needed.' : 'Every score write failed.',
        actions: alreadyScored.length > 0 ? ['None.'] : ['Check the admin API and the decision log.'],
      });
    }

    // 7. Post-commit verification, with a few waits for dedup/projection to catch up.
    const stagedScores = new Map([...staged.entries()].map(([id, a]) => [id, a.score]));
    let post: Verification | null = null;
    for (let attempt = 1; attempt <= config.postCommitAttempts; attempt++) {
      await clock.sleep(config.postCommitDelaySec * 1000);
      try {
        const pendingAfter = (await deps.admin.listPending(100)).map((p) => p.id);
        const stored = new Map<number, { score: number | null; status: string; publishedAt: string | null } | null>();
        for (const id of written) {
          const d = await deps.reader.item(id);
          stored.set(id, d ? { score: d.score, status: d.status, publishedAt: d.published_at } : null);
        }
        const feedIds = new Set(await deps.reader.feedIds(7, 3));
        post = verifyPostCommit({ written, staged: stagedScores, pendingAfter, stored, feedIds, now: clock.now() });
      } catch (err) {
        post = { phase: 'post_commit', passed: false, checks: [{ id: 'readback', passed: false, summary: `Could not read the pipeline back: ${msg(err)}`, evidence: {} }] };
      }
      ctx.appendLog({ at: clock.now().toISOString(), kind: 'verification', name: 'post_commit.attempt', outcome: post.passed ? 'pass' : 'fail', summary: `Attempt ${attempt} of ${config.postCommitAttempts}.`, evidence: { attempt } });
      if (post.passed) break;
    }
    if (!post) throw new Error('post-commit verification did not run');
    logVerification(post);
    step('post_commit_verify', post.passed ? 'ok' : 'failed', post.passed ? 'Scores stored as staged and the feed is fresh again.' : 'The repair did not restore the feed.');

    if (!post.passed) {
      compensation = [...written];
      const operatorNotes = await rollback('Agent state restored.');
      return done('rolled_back', {
        reason: `The repair wrote ${written.length} scores but did not restore the feed, so Farol rolled back its state and escalates. No confident brief today.`,
        actions: [
          ...post.checks.filter((c) => !c.passed).map((c) => c.summary),
          `Review the items written before the failed verification (the API cannot unscore them): ${written.join(', ')}.`,
          ...operatorNotes,
        ],
      });
    }

    rmSync(join(deps.stateDir, 'staging.json'), { force: true });
    writeFileSync(join(deps.stateDir, 'last-repair.json'), JSON.stringify({ runId: ctx.runId, at: clock.now().toISOString(), written }, null, 2));
    if (capped) {
      return done('repaired', { reason: `Repaired and verified ${written.length} items; the batch cap left more in the queue.`, actions: ['The next run continues from the remaining items.'] });
    }
    return { record: record(), outcome: 'repaired', escalation: null, llm };
  };
}
