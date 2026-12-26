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

/** Runs inside a Sprite only. NOT YET VERIFIED on a real Sprite (no Sprite exists yet). */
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
          // The docs show flyctl naming checkpoints v1, v2...; take that id when printed, else the first output line.
          const out = stdout.trim();
          const id = /\bv\d+\b/.exec(out)?.[0] ?? out.split('\n')[0]?.trim() ?? '';
          if (id === '') {
            reject(new Error('sprite-env checkpoints create printed no checkpoint id'));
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
