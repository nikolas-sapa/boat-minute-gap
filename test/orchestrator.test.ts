import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLogger, redactValue } from '../src/events.ts';
import { extractSandboxId, parseInfo, parseSandboxes } from '../src/boat.ts';
import { buildArmPlan, evaluatePreflight, normalizeLimits } from '../src/guardrails.ts';
import { assessVerification } from '../src/verify.ts';
import { writeRunArtifacts } from '../src/artifacts.ts';
import { renderReport, writeReport } from '../src/report.ts';
import { cleanupOwnershipProblem, execPayloadStdout, memoryProofMeasurementUsable, streamSummaryMeasurementUsable } from '../src/spike.ts';

function limitsJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    activeSandboxes: 0,
    canStart: true,
    machineTypes: [{ type: 'small', available: true, reason: null }],
    starts: {
      day: { limit: 75, remaining: 75, used: 0 },
      hour: { limit: 25, remaining: 25, used: 0 },
      minute: { limit: 5, remaining: 5, used: 0 },
      unlimited: false,
    },
    trialComputeUsedSeconds: 0,
    creditUsedSeconds: 0,
    trialComputeCapSeconds: 90000,
    ...overrides,
  });
}

test('secret-like keys and bearer tokens are redacted from events', () => {
  const fakeBoatKey = ['boat', '123456789', 'abcdef'].join('_');
  const redacted = redactValue({
    apiKey: fakeBoatKey,
    nested: { authorization: 'Bearer abcdef123456', safe: 'sha256 hash 0123456789abcdef' },
  }) as any;
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.nested.authorization, '[REDACTED]');
  assert.equal(redacted.nested.safe, 'sha256 hash 0123456789abcdef');
  assert.equal(JSON.stringify(redacted).includes(fakeBoatKey), false);
});

test('event commands redact auth headers, cookies, memory tokens, and key-value secrets', () => {
  const logger = new EventLogger(mkdtempSync(join(tmpdir(), 'mg-events-')), 'redaction-test');
  const memoryToken = 'mg-spike-' + '1234567890123-' + 'abcdef1234567890';
  const basicToken = 'dXNlcjpw' + 'YXNzd29yZA==';
  const cookieValue = 'sessionid=abcdefghijklmnopqrstuvwxyz; HttpOnly';
  const sessionValue = 'abcdefghijklmnopqrstuvwxyz123456';
  const genericValue = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
  const row = logger.write('redaction_probe', {
    command: `curl -H "cookie: ${cookieValue}" -H "Authorization: Basic ${basicToken}" "https://example.test/?api_key=urlsecret" session=${sessionValue} foo=${genericValue} python3 memory-summary ${memoryToken} "sha256 hash 0123456789abcdef"`,
  });
  for (const secret of [memoryToken, basicToken, cookieValue, sessionValue, genericValue, 'urlsecret']) {
    assert.equal(row.command?.includes(secret), false);
  }
  assert.match(row.command ?? '', /mg-spike-\[REDACTED\]/);
  assert.match(row.command ?? '', /Authorization: Basic \[REDACTED\]/);
  assert.match(row.command ?? '', /cookie: \[REDACTED\]/i);
  assert.match(row.command ?? '', /session=\[REDACTED\]/);
  assert.match(row.command ?? '', /foo=\[REDACTED\]/);
  assert.ok(row.command?.includes('sha256 hash 0123456789abcdef'));
});

test('sandbox parsers prefer final state lines over earlier heartbeats', () => {
  const heartbeat = JSON.stringify({ sandboxes: [] });
  const finalList = JSON.stringify({ sandboxes: [{ id: 'bx_final123', state: 'ready' }] });
  assert.deepEqual(parseSandboxes(`${heartbeat}\n${finalList}\n`).map((sandbox) => sandbox.id), ['bx_final123']);
  assert.deepEqual(parseSandboxes(finalList).map((sandbox) => sandbox.id), ['bx_final123']);

  const firstInfo = JSON.stringify({ id: 'bx_old123', state: 'stopping' });
  const finalInfo = JSON.stringify({ sandbox: { id: 'bx_new123', state: 'ready' } });
  assert.equal(parseInfo(`${firstInfo}\n${finalInfo}\n`)?.id, 'bx_new123');
  assert.equal(parseInfo(firstInfo)?.id, 'bx_old123');
});

test('sandbox id extraction prefers fork result ids over source ids', () => {
  const sourceId = 'bx_source123';
  const forkId = 'bx_fork123';
  const payload = JSON.stringify({
    id: sourceId,
    source: { id: sourceId },
    result: { source: { id: sourceId }, fork: { id: forkId } },
  });
  assert.equal(extractSandboxId(payload), forkId);
  assert.equal(extractSandboxId(payload, sourceId), forkId);
  assert.equal(extractSandboxId(`${JSON.stringify({ id: sourceId })}\n${JSON.stringify({ fork: { id: forkId } })}\n`), forkId);
  assert.equal(extractSandboxId(JSON.stringify({ event: 'created', id: forkId }), sourceId), forkId);
  assert.equal(extractSandboxId(JSON.stringify({ event: 'created', id: sourceId }), sourceId), null);
});

test('csv artifacts prefix formula-leading cells', () => {
  const base = mkdtempSync(join(tmpdir(), 'mg-artifacts-'));
  const raw = join(base, 'raw');
  mkdirSync(raw, { recursive: true });
  writeFileSync(join(raw, 'csvrun.jsonl'), `${JSON.stringify({ seq: 1, ts: 'now', event: '=EVIL', arm: '@EVIL', sandboxId: 'bx_csv123', latencyMs: -1, exitCode: 0, startsUsed: 0, costSeconds: 0, command: '+EVIL', details: {} })}\n`);
  const paths = writeRunArtifacts(raw, join(base, 'processed'), join(base, 'verdicts'), 'csvrun', { ok: true, runId: 'csvrun' });
  const csv = readFileSync(paths.eventsCsv, 'utf8');
  assert.ok(csv.includes('"\'=EVIL"'));
  assert.ok(csv.includes('"\'+EVIL"'));
  assert.ok(csv.includes('"\'@EVIL"'));
  assert.ok(csv.includes('"\'-1"'));
});

test('report output sanitizes invalid run ids without changing normal names', () => {
  const base = mkdtempSync(join(tmpdir(), 'mg-report-'));
  const outDir = join(base, 'reports');
  const maliciousPath = join(base, 'malicious.json');
  writeFileSync(maliciousPath, JSON.stringify({ runId: 'subdir/../../evil' }));
  assert.equal(writeReport(maliciousPath, outDir), join(outDir, 'report.html'));

  const normalPath = join(base, 'normal.json');
  writeFileSync(normalPath, JSON.stringify({ runId: 'normal_run-1' }));
  assert.equal(writeReport(normalPath, outDir), join(outDir, 'normal_run-1.html'));
});

test('guardrail preflight accepts small-only capped plan when windows are clean', () => {
  const limits = normalizeLimits(limitsJson());
  assert.ok(limits);
  const plan = buildArmPlan(limits);
  assert.equal(plan.runningFork, true);
  assert.equal(plan.exactComparison, true);
  assert.equal(plan.plannedStarts, 9);
  assert.equal(plan.worstCaseComputeSeconds, 3000);
  assert.ok(plan.plannedStarts <= 10);
  assert.deepEqual(evaluatePreflight(limits, plan), []);
});

test('guardrail preflight refuses active sandboxes and insufficient compute headroom', () => {
  const active = normalizeLimits(limitsJson({ activeSandboxes: 1 }));
  assert.ok(active);
  assert.ok(evaluatePreflight(active, buildArmPlan(active)).some((issue) => issue.includes('zero active')));
  const costly = normalizeLimits(limitsJson({ trialComputeUsedSeconds: 8000, creditUsedSeconds: 8000 }));
  assert.ok(costly);
  assert.ok(evaluatePreflight(costly, buildArmPlan(costly)).some((issue) => issue.includes('compute preflight')));
});

test('verification assessment can allow same-machine exclusion survival only', () => {
  const stdout = JSON.stringify({
    ok: false,
    mode: 'restored',
    passed: 20,
    failed: 2,
    results: [
      { path: '/tmp/minute-gap-control.bin', status: 'fail', code: 'unexpected_present' },
      { path: 'boatignored/ignored-output.bin', status: 'fail', code: 'unexpected_present' },
    ],
  });
  const strict = assessVerification(stdout, false);
  const warm = assessVerification(stdout, true);
  assert.equal(strict.effectiveOk, false);
  assert.equal(warm.effectiveOk, true);
  const corruption = JSON.stringify({
    ok: false,
    mode: 'restored',
    results: [
      { path: '/tmp/minute-gap-control.bin', status: 'fail', code: 'unexpected_present' },
      { path: 'mmap/mmap-dirty.bin', status: 'fail', code: 'hash_mismatch' },
    ],
  });
  assert.equal(assessVerification(corruption, true).effectiveOk, false);
});

test('exec envelope stdout unwraps and bare ok envelopes never verify', () => {
  const report = JSON.stringify({
    ok: true,
    mode: 'restored',
    passed: 1,
    failed: 0,
    results: [{ path: 'manifest.json', status: 'pass', sha256: 'abc' }],
  });
  const wrapped = {
    code: 0,
    stdout: JSON.stringify({ ok: true, stdout: report }),
    stderr: '',
    durationMs: 1,
    timedOut: false,
    signal: null,
  };
  assert.equal(execPayloadStdout(wrapped), report);
  const unwrapped = assessVerification(execPayloadStdout(wrapped));
  assert.equal(unwrapped.reportedOk, true);
  assert.equal(unwrapped.effectiveOk, true);

  const bare = assessVerification(JSON.stringify({ ok: true }));
  assert.equal(bare.reportedOk, false);
  assert.equal(bare.effectiveOk, false);
  assert.match(bare.error ?? '', /fixture report/);
});

test('sandbox id extraction does not trust error prose by default', () => {
  const prose = 'fork failed: source bx_source123 has no completed snapshot';
  assert.equal(extractSandboxId(prose), null);
  assert.equal(extractSandboxId(prose, undefined, { allowTextFallback: true }), 'bx_source123');
});

test('cleanup ownership check requires the current run label', () => {
  assert.equal(cleanupOwnershipProblem('run-a', { labels: { run: 'run-a' } }, 0), null);
  assert.match(cleanupOwnershipProblem('run-a', { labels: { run: 'run-b' } }, 0) ?? '', /ownership mismatch/);
  assert.match(cleanupOwnershipProblem('run-a', { labels: {} }, 0) ?? '', /ownership unknown/);
  assert.match(cleanupOwnershipProblem('run-a', null, 1) ?? '', /ownership check failed/);
});

test('event redaction covers short sensitive key values and JWTs', () => {
  const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(8)}`;
  const redacted = redactValue({
    token: 'x',
    api_key: 'a',
    session: 's',
    cookie: 'c',
    credential: 'z',
    freeform: `token=x api_key=a session=s cookie=c credential=z jwt=${jwt}`,
  }) as any;
  for (const key of ['token', 'api_key', 'session', 'cookie', 'credential']) {
    assert.equal(redacted[key], '[REDACTED]');
  }
  for (const secret of ['token=x', 'api_key=a', 'session=s', 'cookie=c', 'credential=z', jwt]) {
    assert.equal(redacted.freeform.includes(secret), false, `secret survived: ${secret}`);
  }
  assert.ok(redacted.freeform.includes('[REDACTED JWT]'));
});

test('verification fails closed when ok true contradicts failing rows', () => {
  const report = JSON.stringify({
    ok: true,
    mode: 'restored',
    passed: 2,
    failed: 1,
    results: [
      { path: 'manifest.json', status: 'pass' },
      { path: 'files/a.bin', status: 'fail', code: 'hash_mismatch' },
    ],
  });
  const assessment = assessVerification(report);
  assert.equal(assessment.reportedOk, true);
  assert.equal(assessment.effectiveOk, false);
  assert.match(assessment.error ?? '', /contradicts/);
});

test('verification fails closed when failed count contradicts failing rows', () => {
  const report = JSON.stringify({
    ok: true,
    mode: 'restored',
    passed: 1,
    failed: 1,
    results: [{ path: 'manifest.json', status: 'pass' }],
  });
  const assessment = assessVerification(report);
  assert.equal(assessment.effectiveOk, false);
  assert.match(assessment.error ?? '', /failed count 1 contradicts 0/);
});

test('verification consistency checks survive noisy stdout wrappers', () => {
  const clean = JSON.stringify({
    ok: true,
    mode: 'restored',
    passed: 1,
    failed: 0,
    results: [{ path: 'manifest.json', status: 'pass' }],
  });
  const contradictory = JSON.stringify({
    ok: true,
    mode: 'restored',
    passed: 1,
    failed: 0,
    results: [{ path: 'files/a.bin', status: 'fail', code: 'hash_mismatch' }],
  });
  assert.equal(assessVerification(`noise before\n${clean}\nnoise after`).effectiveOk, true);
  assert.equal(assessVerification(`noise before\n${contradictory}\nnoise after`).effectiveOk, false);
});

test('conflicting sqlite_ok and sqlite_corrupt rows never verify', () => {
  const report = JSON.stringify({
    ok: true,
    mode: 'restored',
    passed: 1,
    failed: 0,
    results: [
      { path: 'db/state.sqlite', status: 'pass', code: 'sqlite_ok' },
      { path: 'db/state.sqlite', status: 'fail', code: 'sqlite_corrupt' },
    ],
  });
  const assessment = assessVerification(report);
  assert.equal(assessment.reportedOk, true);
  assert.equal(assessment.sqliteOk, false);
  assert.equal(assessment.effectiveOk, false);
});

test('measurement evidence validators reject missing or unparseable summaries', () => {
  const stream = {
    exists: true,
    records: 2,
    malformed: 0,
    contiguous: true,
    payload_mismatch_count: 0,
  };
  assert.equal(streamSummaryMeasurementUsable(stream), true);
  assert.equal(streamSummaryMeasurementUsable(null), false);
  assert.equal(streamSummaryMeasurementUsable({ ...stream, exists: false }), false);
  assert.equal(streamSummaryMeasurementUsable({ ...stream, records: 0 }), false);

  const memory = {
    processAliveAfterResume: false,
    firstSampleLastSeq: 10,
    secondSampleLastSeq: 10,
    seqDeltaWhileRunning: 0,
  };
  assert.equal(memoryProofMeasurementUsable(memory), true);
  assert.equal(memoryProofMeasurementUsable({ ...memory, processAliveAfterResume: null }), false);
  assert.equal(memoryProofMeasurementUsable(null), false);
});

test('running-fork retries are charged as worst-case starts and compute', () => {
  const atSeven = JSON.parse(limitsJson());
  atSeven.starts.day.remaining = 7;
  atSeven.starts.hour.remaining = 7;
  const sevenLimits = normalizeLimits(JSON.stringify(atSeven));
  assert.ok(sevenLimits);
  const sevenPlan = buildArmPlan(sevenLimits);
  assert.equal(sevenPlan.runningFork, true);
  assert.equal(sevenPlan.exactComparison, false);
  assert.equal(sevenPlan.plannedStarts, 7);
  assert.equal(sevenPlan.worstCaseComputeSeconds, 900 + 240 + 3 * 240);

  const atSix = JSON.parse(limitsJson());
  atSix.starts.day.remaining = 6;
  atSix.starts.hour.remaining = 6;
  const sixLimits = normalizeLimits(JSON.stringify(atSix));
  assert.ok(sixLimits);
  const sixPlan = buildArmPlan(sixLimits);
  assert.equal(sixPlan.runningFork, false);
  assert.equal(sixPlan.plannedStarts, 4);
});

test('report stream pass requires zero malformed records', () => {
  const stream = (malformed: number) => ({ contiguous: true, payload_mismatch_count: 0, malformed });
  const verdict = (malformed: number) => ({
    runId: 'stream-malformed-test',
    ok: true,
    cleanupOk: true,
    starts: {},
    costSeconds: {},
    skips: [],
    errors: [],
    measurements: {
      'stopped-fork-plain-streamSummary': stream(malformed),
      'exact-stopped-fork-streamSummary': stream(0),
      warmStreamSummary: stream(0),
      coldStreamSummary: stream(0),
      stoppedForkPlainVerification: { effectiveOk: true, unexpectedPresent: [] },
      exactStoppedForkVerification: { effectiveOk: true, unexpectedPresent: [] },
      warmResumeVerification: { effectiveOk: true, unexpectedPresent: [] },
      coldResumeVerification: { effectiveOk: true, unexpectedPresent: [] },
    },
  });
  assert.equal(renderReport(verdict(0)).includes('<td class="fail">fail</td>'), false);
  assert.equal(renderReport(verdict(1)).includes('<td class="fail">fail</td>'), true);
});
