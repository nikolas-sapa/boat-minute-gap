import { selftest } from './selftest.ts';
import { spike } from './spike.ts';
import { writeReport } from './report.ts';
import { expandVerdictArgs, writeVisuals } from './visuals.ts';
import { resolve } from 'node:path';

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const root = resolve(new URL('..', import.meta.url).pathname);
  if (cmd === 'selftest') process.exitCode = await selftest();
  else if (cmd === 'spike') process.exitCode = await spike(args.includes('--live'));
  else if (cmd === 'report') {
    const verdictPath = args[0];
    if (!verdictPath) {
      console.error('usage: node src/cli.ts report <verdict.json>');
      process.exitCode = 2;
      return;
    }
    const out = writeReport(resolve(verdictPath), resolve(root, 'reports'));
    console.log(JSON.stringify({ ok: true, report: out }));
  } else if (cmd === 'visuals') {
    const paths = expandVerdictArgs(args, resolve(root, 'data', 'verdicts'));
    if (paths.length === 0) {
      console.error('no verdict files matched');
      process.exitCode = 2;
      return;
    }
    const result = writeVisuals(paths, resolve(root, 'reports'));
    console.log(JSON.stringify({ ok: true, report: result.out, runs: result.runs, excluded: result.excluded, inputs: paths.length }));
  } else {
    console.error('usage: node src/cli.ts selftest|spike [--live]|report <verdict.json>|visuals [verdict.json|glob ...]');
    process.exitCode = 2;
  }
}

await main();
