import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { commandText, EventLogger, shortHash } from './events.ts';
import { runProcess } from './boat.ts';
import { assessVerification } from './verify.ts';

const fixture = resolve(new URL('../fixtures/minute_gap_fixture.py', import.meta.url).pathname);

async function pythonFixture(args: string[], timeoutMs = 30000) {
  return runProcess('python3.14', [fixture, ...args], timeoutMs);
}

function processDetails(result: { code: number; stdout: string; stderr: string; durationMs: number }) {
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutSha256: shortHash(result.stdout),
    stderrSha256: shortHash(result.stderr),
  };
}

export type LocalControlsResult = {
  ok: boolean;
  controls: Array<{ name: string; pass: boolean; exitCode: number | null }>;
};

export async function runFixtureNegativeControls(logger: EventLogger): Promise<LocalControlsResult> {
  const controls: Array<{ name: string; pass: boolean; exitCode: number | null }> = [];
  const unique = `${process.pid}-${Date.now()}`;

  const record = (name: string, pass: boolean, exitCode: number | null, details: Record<string, unknown> = {}) => {
    controls.push({ name, pass, exitCode });
    logger.write('negative_control_result', {
      exitCode,
      details: { control: name, expected: details.expected ?? null, actual: pass ? 'expected_result' : 'wrong_result', pass, ...details },
    });
  };

  const cleanRoot = `/tmp/mg-control-clean-${unique}`;
  const write = await pythonFixture(['write', cleanRoot]);
  logger.write('fixture_write', {
    arm: 'local-negative-control',
    latencyMs: write.durationMs,
    command: commandText('python3.14', [fixture, 'write', cleanRoot]),
    exitCode: write.code,
    details: processDetails(write),
  });
  const clean = await pythonFixture(['verify', cleanRoot, '--source']);
  record('clean_fixture_source_gate', write.code === 0 && clean.code === 0, clean.code, {
    expected: 'clean source verification exits zero',
    writeExitCode: write.code,
    assessment: assessVerification(clean.stdout),
    stdout: clean.stdout,
    stderr: clean.stderr,
  });

  const tamper = await pythonFixture(['tamper', cleanRoot]);
  const tampered = await pythonFixture(['verify', cleanRoot, '--source']);
  const tamperAssessment = assessVerification(tampered.stdout);
  record('one_byte_hash_tamper', tamper.code === 0 && tampered.code !== 0 && tamperAssessment.failureCodes.includes('hash_mismatch'), tampered.code, {
    expected: 'tampered fixture verification exits nonzero with hash_mismatch',
    tamperExitCode: tamper.code,
    assessment: tamperAssessment,
    stdout: tampered.stdout,
    stderr: tampered.stderr,
  });

  const falseRoot = `/tmp/mg-control-falsehash-${unique}`;
  const falseWrite = await pythonFixture(['write', falseRoot]);
  let manifestEditError: string | null = null;
  if (falseWrite.code === 0) {
    try {
      const manifestPath = `${falseRoot}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.entries[0].sha256 = '0'.repeat(64);
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    } catch (error) {
      manifestEditError = error instanceof Error ? error.message : String(error);
    }
  }
  const falseVerify = await pythonFixture(['verify', falseRoot, '--source']);
  const falseAssessment = assessVerification(falseVerify.stdout);
  record('false_manifest_hash', falseWrite.code === 0 && manifestEditError == null && falseVerify.code !== 0 && falseAssessment.failureCodes.includes('hash_mismatch'), falseVerify.code, {
    expected: 'false manifest hash verification exits nonzero with hash_mismatch',
    writeExitCode: falseWrite.code,
    manifestEditError,
    assessment: falseAssessment,
    stdout: falseVerify.stdout,
    stderr: falseVerify.stderr,
  });

  const exclusionRoot = `/tmp/mg-control-exclusions-${unique}`;
  const exclusionWrite = await pythonFixture(['write', exclusionRoot]);
  const restoredOnSource = await pythonFixture(['verify', exclusionRoot]);
  const restoredAssessment = assessVerification(restoredOnSource.stdout);
  record('restored_mode_exclusion_boundary', exclusionWrite.code === 0 && restoredOnSource.code !== 0 && restoredAssessment.unexpectedPresent.length >= 2, restoredOnSource.code, {
    expected: 'restored-mode verification on un-restored source fails only because exclusion controls are still present',
    writeExitCode: exclusionWrite.code,
    assessment: restoredAssessment,
    stdout: restoredOnSource.stdout,
    stderr: restoredOnSource.stderr,
  });

  const streamPath = `/tmp/mg-control-stream-${unique}.jsonl`;
  const stream = await pythonFixture(['stream', streamPath, '--count', '3', '--interval-ms', '1']);
  const streamSummary = await pythonFixture(['stream-summary', streamPath]);
  let ordered = false;
  try {
    const rows = readFileSync(streamPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    ordered = rows.map((row: { seq: number }) => row.seq).join(',') === '0,1,2' && rows.every((row: { payload_sha256?: string }) => typeof row.payload_sha256 === 'string');
  } catch {
    ordered = false;
  }
  record('stream_records_ordered_and_hashed', stream.code === 0 && streamSummary.code === 0 && ordered, stream.code, {
    expected: 'stream emits ordered records with payload hashes and summary exits zero',
    streamSummary: streamSummary.stdout,
    stderr: stream.stderr,
  });

  return { ok: controls.every((control) => control.pass), controls };
}
