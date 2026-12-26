// Farol command line.
//   node src/cli.ts run --source live|sample [--trigger automation|manual]
//   node src/cli.ts serve
// The Sprite automation runs `run --source live --trigger automation`.

import { parseArgs } from 'node:util';
import { createApp, type AppOptions } from './app.ts';
import type { DataSource, RunTrigger } from './domain.ts';
import { createControlRoom } from './web/server.ts';

export async function main(argv: string[], appOptions: AppOptions = {}): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { source: { type: 'string', default: 'live' }, trigger: { type: 'string', default: 'manual' } },
  });
  const command = positionals[0];
  if (command !== 'run' && command !== 'serve') {
    process.stderr.write('usage: farol run --source live|sample [--trigger automation|manual] | farol serve\n');
    return 2;
  }
  const liveOnly = command === 'run' && values.source.toUpperCase() === 'LIVE';
  const app = await createApp({ ...appOptions, persistSim: !liveOnly });

  if (command === 'run') {
    const source = values.source.toUpperCase();
    const trigger = values.trigger;
    if ((source !== 'LIVE' && source !== 'SAMPLE') || (trigger !== 'automation' && trigger !== 'manual')) {
      process.stderr.write('--source must be live or sample; --trigger must be automation or manual\n');
      await app.close();
      return 2;
    }
    const run = await app.runSource(source as DataSource, trigger as RunTrigger);
    await app.close();
    if (!run) return 3;
    process.stdout.write(
      JSON.stringify({ id: run.id, source: run.source, state: run.diagnosis?.state ?? null, rule: run.diagnosis?.ruleId ?? null, outcome: run.outcome, deadline_met: run.deadlineMet, cost: run.cost }) + '\n',
    );
    return run.outcome === 'error' ? 1 : 0;
  }

  const room = createControlRoom({
    config: app.config,
    stores: app.stores,
    log: app.log,
    now: () => app.clock.now(),
    fence: app.fence(),
    pending: app.pending(),
    breakIt: null,
    breakCooldownLeftSec: () => 0,
  });
  await new Promise<void>((resolve) => room.listen(app.config.port, app.config.host, resolve));
  app.log.info('control room listening', { host: app.config.host, port: app.config.port });
  const stop = (): void => {
    room.close();
    void app.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return new Promise<number>(() => undefined);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`farol: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
