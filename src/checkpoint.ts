// Checkpoints taken before a repair writes anything.
//
//   local-state – snapshot of Farol's state/ directory. Restored automatically
//                 by the rollback. The audit trail lives outside state/, so the
//                 evidence of a failed repair survives its own rollback.
//   sprite      – `sprite-env checkpoints create` inside the Sprite: a recovery
//                 point for the whole environment. Per the Sprites docs a restore
//                 "replaces the Sprite's filesystem and services and restarts it"
//                 and is run from outside (flyctl / API), so Farol never restores
//                 it on its own: the escalation hands the id to the human.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckpointRef } from './domain.ts';
import type { Clock } from './time.ts';

export interface RestoreResult {
  readonly restored: boolean;
  readonly detail: string;
}

export interface Checkpointer {
  readonly kind: CheckpointRef['kind'];
  /** When true, a failure to create this checkpoint aborts the repair before any write. */
  readonly required: boolean;
  create(label: string): Promise<CheckpointRef>;
  restore(ref: CheckpointRef): Promise<RestoreResult>;
}

export function createLocalStateCheckpointer(opts: { stateDir: string; checkpointsDir: string; clock: Clock; keep?: number }): Checkpointer {
  const keep = opts.keep ?? 20;
  return {
    kind: 'local-state',
    required: true,
    async create() {
      const at = opts.clock.now();
      const id = `cp-${at.toISOString().replace(/[-:.]/g, '')}-${randomBytes(2).toString('hex')}`;
      const dest = join(opts.checkpointsDir, id);
      mkdirSync(opts.checkpointsDir, { recursive: true });
      mkdirSync(opts.stateDir, { recursive: true });
      cpSync(opts.stateDir, dest, { recursive: true });
      const all = readdirSync(opts.checkpointsDir).filter((d) => d.startsWith('cp-')).sort();
      for (const old of all.slice(0, Math.max(0, all.length - keep))) rmSync(join(opts.checkpointsDir, old), { recursive: true, force: true });
      return { kind: 'local-state', id, createdAt: at.toISOString() };
    },
    async restore(ref) {
      const src = join(opts.checkpointsDir, ref.id);
      if (!/^cp-[0-9TZ]+-[0-9a-f]{4}$/.test(ref.id) || !existsSync(src)) return { restored: false, detail: `local checkpoint ${ref.id} not found` };
      rmSync(opts.stateDir, { recursive: true, force: true });
      cpSync(src, opts.stateDir, { recursive: true });
      return { restored: true, detail: `state/ restored from ${ref.id}` };
    },
  };
}

/**
 * The version id (`v7`) from `sprite-env checkpoints create` output. Verified on the real
 * Sprite 2026-12-26: it prints JSON like {"id":"cp:<volume>:v1","drives":[{"local_id":"v1",...}],...}
 * from an interactive exec session. `fly sprites restore <version>` takes the short id.
 */
export function parseSpriteCheckpointId(stdout: string): string | null {
  const out = stdout.trim();
  try {
    const j = JSON.parse(out) as { id?: unknown; drives?: { local_id?: unknown }[] };
    const local = j.drives?.[0]?.local_id;
    if (typeof local === 'string' && /^v\d+$/.test(local)) return local;
    if (typeof j.id === 'string') {
      const tail = j.id.split(':').pop() ?? '';
      if (/^v\d+$/.test(tail)) return tail;
    }
    return null;
  } catch {
    return /(?:^|[\s:"])(v\d+)\b/.exec(out)?.[1] ?? null;
  }
}

/** Runs inside a Sprite only (an exec session or a service; the docs say the HTTP POST exec API returns 409). */
export function createSpriteCheckpointer(opts: { spriteName: string; clock: Clock; required: boolean; bin?: string }): Checkpointer {
  const bin = opts.bin ?? 'sprite-env';
  return {
    kind: 'sprite',
    required: opts.required,
    create(label) {
      return new Promise((resolve, reject) => {
        execFile(bin, ['checkpoints', 'create', '--comment', label.slice(0, 200)], { timeout: 60_000 }, (err, stdout, stderr) => {
          if (err) {
            reject(new Error(`sprite-env checkpoints create failed: ${(stderr || err.message).trim().slice(0, 300)}`));
            return;
          }
          const id = parseSpriteCheckpointId(stdout);
          if (id === null) {
            reject(new Error(`sprite-env checkpoints create printed no checkpoint version: ${stdout.trim().slice(0, 200)}`));
            return;
          }
          resolve({ kind: 'sprite', id, createdAt: opts.clock.now().toISOString() });
        });
      });
    },
    async restore(ref) {
      return {
        restored: false,
        detail: `Operator action, not automatic: fly sprites restore -s ${opts.spriteName} ${ref.id} (restarts the Sprite and erases everything written since, including this incident's log; archive it first).`,
      };
    },
  };
}
