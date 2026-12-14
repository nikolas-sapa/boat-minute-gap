import { resolve } from 'node:path';
import { EventLogger, shortHash } from './events.ts';
import { runFixtureNegativeControls } from './local-controls.ts';

const rawDir = resolve(new URL('../data/raw', import.meta.url).pathname);

export async function selftest(): Promise<number> {
  const runId = `selftest-${Date.now()}-${shortHash(String(process.pid))}`;
  const logger = new EventLogger(rawDir, runId);
  logger.write('run_start', { details: { mode: 'selftest' } });
  const controls = await runFixtureNegativeControls(logger);
  const summary = { ok: controls.ok, failures: controls.controls.filter((control) => !control.pass).length, controls: controls.controls, runId, rawJsonl: logger.path };
  logger.write('run_end', { details: summary });
  console.log(JSON.stringify(summary, null, 2));
  return controls.ok ? 0 : 1;
}
