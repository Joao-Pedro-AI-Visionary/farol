// The control room wired to an App: break-it-now stalls the SAMPLE simulator
// and wakes Farol on it in the background. It can never touch LIVE: it only
// calls the simulator and runSource('SAMPLE').

import { existsSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { App } from './app.ts';
import { BREAK_MODES, type BreakMode } from './sim/world.ts';
import { createControlRoom, type BreakOutcome } from './web/server.ts';

export interface ServeHandle {
  readonly server: Server;
  /** Resolves when the background SAMPLE run started by the last break finishes (tests and shutdown). */
  idle(): Promise<void>;
}

type SimEvent = { readonly at: string; readonly kind: string; readonly detail: string };

/** The read-only view shows the private room's simulator events from its state file, read per request, never written. */
function readSimEvents(path: string): readonly SimEvent[] {
  if (!existsSync(path)) return [];
  try {
    const state = JSON.parse(readFileSync(path, 'utf8')) as { events?: unknown };
    if (!Array.isArray(state.events)) return [];
    return state.events
      .filter((e): e is SimEvent => typeof e === 'object' && e !== null && typeof (e as SimEvent).at === 'string' && typeof (e as SimEvent).kind === 'string' && typeof (e as SimEvent).detail === 'string')
      .slice(-6)
      .reverse();
  } catch {
    return []; // a write in progress on the private side; the next request reads it
  }
}

export function createAppServer(app: App): ServeHandle {
  let lastBreakAt = 0;
  let running: Promise<void> = Promise.resolve();
  let busy = false;
  const cooldownMs = app.config.breakCooldownSec * 1000;
  const cooldownLeftSec = (): number => Math.max(0, Math.ceil((lastBreakAt + cooldownMs - app.clock.now().getTime()) / 1000));

  const breakIt = async (mode: BreakMode): Promise<BreakOutcome> => {
    if (app.config.repair.killSwitch) return { accepted: false, message: 'Refused: the kill switch is engaged.', runId: null };
    if (busy) return { accepted: false, message: 'Refused: a sample run is already in progress.', runId: null };
    const left = cooldownLeftSec();
    if (lastBreakAt > 0 && left > 0) return { accepted: false, message: `Refused: break-it-now is available again in ${left} s.`, runId: null };
    lastBreakAt = app.clock.now().getTime();
    const detail = app.sim.breakPipeline(mode, { stallAgeMin: app.config.thresholds.maxUnscoredAgeMin + 30, healAfterMin: 20 });
    app.log.info('break-it-now', { mode, detail });
    busy = true;
    running = app
      .runSource('SAMPLE', 'break-it-now', `Break it now (${mode}): ${detail}`)
      .then(
        () => undefined,
        (err: unknown) => app.log.error('break-it-now run failed', { error: err instanceof Error ? err.message : String(err) }),
      )
      .finally(() => {
        busy = false;
      });
    return { accepted: true, message: `${BREAK_MODES[mode]} ${detail} Farol is awake and working on it below.`, runId: null };
  };

  const server = createControlRoom({
    config: app.config,
    stores: app.stores,
    log: app.log,
    now: () => app.clock.now(),
    fence: app.fence(),
    pending: app.pending(),
    breakIt: app.config.readOnly ? null : breakIt,
    breakCooldownLeftSec: cooldownLeftSec,
    readOnly: app.config.readOnly,
    simEvents: app.config.readOnly ? () => readSimEvents(join(app.stores.SAMPLE.root, 'sim-state.json')) : () => app.sim.world.state.events.slice(-6).reverse(),
  });
  return { server, idle: () => running };
}
