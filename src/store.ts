// Run storage, one tree per data source so LIVE and SAMPLE never mix:
//
//   <dataDir>/<live|sample>/runs/<run-id>.json   one file per morning run (audit trail)
//   <dataDir>/<live|sample>/decision-log.jsonl   every check, decision and repair step
//   <dataDir>/<live|sample>/state/               agent state; this is what checkpoints cover
//   <dataDir>/<live|sample>/run.lock             one run at a time per source
//
// The audit trail (runs/ and decision-log.jsonl) is append-only and sits
// outside state/, so a rollback restores the agent's state without erasing
// the evidence of the failed repair.

import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataSource, EvidenceValue, MorningRun } from './domain.ts';

export interface DecisionLogEntry {
  readonly runId: string;
  readonly at: string;
  readonly kind: 'observation' | 'check' | 'decision' | 'repair_step' | 'verification' | 'outcome' | 'memory' | 'brief' | 'grade' | 'archive';
  readonly name: string;
  readonly outcome: string;
  readonly summary: string;
  readonly evidence: Readonly<Record<string, EvidenceValue>>;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

export function newRunId(source: DataSource, at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${source.toLowerCase()}-${stamp}-${randomBytes(2).toString('hex')}`;
}

const RUN_ID = /^(live|sample)-\d{8}T\d{6}Z-[0-9a-f]{4}$/;

export class RunStore {
  readonly source: DataSource;
  readonly root: string;
  readonly runsDir: string;
  readonly stateDir: string;
  readonly logPath: string;

  constructor(dataDir: string, source: DataSource) {
    this.source = source;
    this.root = join(dataDir, source.toLowerCase());
    this.runsDir = join(this.root, 'runs');
    this.stateDir = join(this.root, 'state');
    this.logPath = join(this.root, 'decision-log.jsonl');
    mkdirSync(this.runsDir, { recursive: true });
    mkdirSync(this.stateDir, { recursive: true });
  }

  saveRun(run: MorningRun): void {
    if (run.source !== this.source) throw new Error(`refusing to store a ${run.source} run in the ${this.source} store`);
    if (!RUN_ID.test(run.id)) throw new Error(`invalid run id ${run.id}`);
    writeJsonAtomic(join(this.runsDir, `${run.id}.json`), run);
  }

  getRun(id: string): MorningRun | null {
    if (!RUN_ID.test(id)) return null;
    const p = join(this.runsDir, `${id}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as MorningRun) : null;
  }

  /** Newest first. */
  listRuns(limit: number): MorningRun[] {
    const files = readdirSync(this.runsDir).filter((f) => f.endsWith('.json'));
    const runs: MorningRun[] = [];
    for (const f of files) {
      try {
        runs.push(JSON.parse(readFileSync(join(this.runsDir, f), 'utf8')) as MorningRun);
      } catch {
        // a half-written file from a crash; the atomic rename makes this rare
      }
    }
    return runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, limit);
  }

  appendLog(entry: DecisionLogEntry): void {
    appendFileSync(this.logPath, JSON.stringify(entry) + '\n');
  }

  readLog(runId: string): DecisionLogEntry[] {
    if (!existsSync(this.logPath)) return [];
    return readFileSync(this.logPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as DecisionLogEntry)
      .filter((e) => e.runId === runId);
  }

  /** Exclusive lock for one run. Returns a release function, or null if another live run holds it. Stale locks (> maxAgeMs) are broken. */
  tryLock(maxAgeMs = 30 * 60_000): (() => void) | null {
    const p = join(this.root, 'run.lock');
    try {
      writeFileSync(p, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
    } catch {
      try {
        if (Date.now() - statSync(p).mtimeMs > maxAgeMs) {
          rmSync(p, { force: true });
          return this.tryLock(maxAgeMs);
        }
      } catch {
        return this.tryLock(maxAgeMs);
      }
      return null;
    }
    return () => rmSync(p, { force: true });
  }
}
