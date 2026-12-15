import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderVisuals, writeVisuals, spreadLabels, expandVerdictArgs } from '../src/visuals.ts';

function streamSummary(lastSeq: number, overrides: Record<string, unknown> = {}) {
  return {
    exists: true,
    path: '/home/user/mg-stream.jsonl',
    bytes: 10000,
    sha256: 'abcdef0123456789abcdef0123456789',
    records: lastSeq + 1,
    malformed: 0,
    first_seq: 0,
    last_seq: lastSeq,
    contiguous: true,
    payload_mismatch_count: 0,
    payload_mismatch_seqs: [],
    boot_ids: ['boot-1'],
    ...overrides,
  };
}

function verdictNewSchema(): Record<string, unknown> {
  return {
    runId: 'spike-1800000002000-bbbbbbbbbbbbbbbb',
    ok: true,
    cleanupOk: true,
    skips: [],
    errors: [],
    starts: { spikeStartsExecuted: 7 },
    measurements: {
      createReadyMs: 950,
      createFirstCommandMs: 190,
      plainStopMs: 3400,
      warmResumeReadyMs: 530,
      coldResumeReadyMs: 3330,
      runningForkSnapshotWait: {
        found: true,
        completedAt: '2026-01-01T00:01:49.537Z',
        attemptAt: '2026-01-01T00:01:41.275Z',
        attemptAfterWrite: true,
        waitedMs: 31284,
      },
      runningFork: {
        forkableAfterMs: 38830,
        successfulAttempt: 1,
        markerExistsInFork: false,
        memoryProof: { processAliveAfterResume: false, firstSampleLastSeq: 60, secondSampleLastSeq: 60, bootIds: ['boot-1'] },
        verification: { effectiveOk: true, reportedOk: true, failureCodes: [] },
      },
      runningForkAttempts: [{ attempt: 1, outcome: 'success', snapshotFound: true, snapshotWaitMs: 31284, timeToForkableMs: 38830 }],
      warmMemoryProof: { processAliveAfterResume: true, firstSampleLastSeq: 95, secondSampleLastSeq: 98, bootIds: ['boot-1'] },
      coldMemoryProof: { processAliveAfterResume: false, firstSampleLastSeq: 101, secondSampleLastSeq: 101, bootIds: ['boot-1'] },
      prePlainStopStream: streamSummary(443),
      warmStreamSummary: streamSummary(493),
      coldStreamSummary: streamSummary(504),
      'running-fork-streamSummary': streamSummary(299),
      'stopped-fork-plain-streamSummary': streamSummary(455),
      'exact-stopped-fork-streamSummary': { exists: false, path: '/home/user/mg-stream.jsonl' },
      warmResumeVerification: { effectiveOk: true, reportedOk: false, failureCodes: ['unexpected_present', 'unexpected_present'] },
      coldResumeVerification: { effectiveOk: true, reportedOk: true, failureCodes: [], unexpectedPresent: [] },
      stoppedForkPlainVerification: { effectiveOk: true, reportedOk: true, failureCodes: [] },
      exactStoppedForkVerification: { effectiveOk: true, reportedOk: true, failureCodes: [] },
      warmResumeIdentityEvidence: { sameIp: true, warmHydrated: true },
      coldResumeIdentityEvidence: { sameAsPreColdStopIp: false, coldHydrated: false },
    },
  };
}

function verdictOldSchema() {
  return {
    runId: 'spike-1800000001000-aaaaaaaaaaaaaaaa',
    ok: true,
    cleanupOk: true,
    skips: ['running fork incomplete: fork failed for running-fork: exit=1 id=none'],
    errors: [],
    measurements: {
      createReadyMs: 1010,
      createFirstCommandMs: 198,
      plainStopMs: 16290,
      warmResumeReadyMs: 597,
      coldResumeReadyMs: 3325,
      runningForkSnapshotWait: { found: false, completedAt: null, attemptAt: null, attemptAfterWrite: null, waitedMs: 105597 },
      warmMemoryProof: { beforeLastSeq: 213, afterLastSeq: 221, advanced: true, beforeBootIds: ['boot-9'], afterBootIds: ['boot-9'] },
      coldMemoryProof: { beforeLastSeq: 222, afterLastSeq: 224, advanced: true, beforeBootIds: ['boot-9'], afterBootIds: ['boot-9'] },
      prePlainStopStream: streamSummary(1058),
      warmStreamSummary: streamSummary(1099),
      coldStreamSummary: streamSummary(1110),
      'stopped-fork-plain-streamSummary': streamSummary(1078),
      'exact-stopped-fork-streamSummary': { exists: false, path: '/home/user/mg-stream.jsonl' },
      warmResumeVerification: { effectiveOk: true, reportedOk: false, failureCodes: ['unexpected_present', 'unexpected_present'] },
      coldResumeVerification: { effectiveOk: true, reportedOk: true, failureCodes: [], unexpectedPresent: [] },
      stoppedForkPlainVerification: { effectiveOk: true, reportedOk: true, failureCodes: [] },
      exactStoppedForkVerification: { effectiveOk: true, reportedOk: true, failureCodes: [] },
      warmResumeIdentityEvidence: { sameIp: true, warmHydrated: true },
      coldResumeIdentityEvidence: { sameAsPreColdStopIp: false, coldHydrated: false },
    },
  };
}

function rawEventsJsonl() {
  const rows = [
    { ts: '2026-01-01T00:00:17.738Z', event: 'fixture_written', arm: 'main-source' },
    { ts: '2026-01-01T00:00:49.998Z', event: 'background_snapshot_observed', arm: 'running-fork', details: { completedAt: '2026-01-01T00:01:49.537Z', attemptAt: '2026-01-01T00:01:41.275Z' } },
    { ts: '2026-01-01T00:00:50.222Z', event: 'post_snapshot_marker_written', arm: 'running-fork' },
    { ts: '2026-01-01T00:00:50.686Z', event: 'fork_requested', arm: 'running-fork' },
    { ts: '2026-01-01T00:00:53.235Z', event: 'fork_ready', arm: 'running-fork' },
  ];
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function writeFixtureWorkspace() {
  const base = mkdtempSync(join(tmpdir(), 'mg-visuals-'));
  const verdictsDir = join(base, 'verdicts');
  const rawDir = join(base, 'raw');
  mkdirSync(verdictsDir, { recursive: true });
  mkdirSync(rawDir, { recursive: true });
  const v1 = verdictOldSchema();
  const v2 = verdictNewSchema();
  v2.rawJsonl = join(rawDir, `${v2.runId}.jsonl`);
  writeFileSync(join(verdictsDir, `${v1.runId}.json`), JSON.stringify(v1));
  writeFileSync(join(verdictsDir, `${v2.runId}.json`), JSON.stringify(v2));
  writeFileSync(join(rawDir, `${v2.runId}.jsonl`), rawEventsJsonl());
  writeFileSync(join(verdictsDir, 'spike-1800000000000-empty.json'), JSON.stringify({ runId: 'spike-1800000000000-empty', ok: false, measurements: {}, errors: ['preflight guardrails failed: compute preflight fails'] }));
  return { base, verdictsDir, rawDir, paths: [join(verdictsDir, `${v1.runId}.json`), join(verdictsDir, `${v2.runId}.json`), join(verdictsDir, 'spike-1800000000000-empty.json')] };
}

test('visuals render includes all four sections, evidence count, and both memory-proof schemas', () => {
  const html = renderVisuals([verdictOldSchema(), verdictNewSchema()]);
  for (const section of ['Lifecycle latency ladder', 'Survival matrix', 'Stream continuity strip', 'Snapshot timing diagram']) {
    assert.ok(html.includes(section), `missing section: ${section}`);
  }
  assert.ok(html.includes('evidence: 2 runs'));
  assert.ok(html.includes('#006bff'));
  assert.ok(html.includes('n=1 per run'));
  // new schema: cold memory lost renders as fail; old schema: advanced=true renders as alive/pass
  assert.ok(html.includes('lost'));
  assert.ok(html.includes('alive'));
  // warm exclusion controls render the expected-neutral state, not a red fail
  assert.ok(html.includes('present‡'));
  // stream strip arithmetic: 443 - 299 = 144
  assert.ok(html.includes('144 fewer records than source-at-stop'));
  // caveats footer
  for (const caveat of ['orrelational', 'lock-skew', 'age-cache']) {
    assert.ok(html.toLowerCase().includes(caveat.toLowerCase()), `missing caveat: ${caveat}`);
  }
  // no rendering artifacts
  for (const bad of ['undefined', 'NaN', '[object Object]', '>null<']) {
    assert.ok(!html.includes(bad), `artifact leaked: ${bad}`);
  }
  // no orange anywhere in the palette
  assert.ok(!/orange|#ff[a-f0-9]{0,2}00|amber/i.test(html.replace(/orange cerebral/gi, '')), 'orange-ish token found');
});

test('writeVisuals emits one self-contained html, excludes empty verdicts, and enriches from raw jsonl', () => {
  const { base, paths } = writeFixtureWorkspace();
  const outDir = join(base, 'reports');
  const result = writeVisuals(paths, outDir);
  assert.equal(result.runs, 2);
  assert.equal(result.excluded, 1);
  assert.equal(result.out, join(outDir, 'minute-gap-visuals.html'));
  assert.ok(existsSync(result.out));
  const html = readFileSync(result.out, 'utf8');
  assert.ok(html.includes('Excluded inputs'));
  assert.ok(html.includes('preflight guardrails failed'));
  // raw-jsonl enriched timeline carries client-clock events
  assert.ok(html.includes('write cutoff'));
  assert.ok(html.includes('fork ready'));
  assert.ok(html.includes('snapshot completed†'));
  assert.ok(html.includes('marker written'));
  // the failed run renders its failure, not a fork-ready
  assert.ok(html.includes('fork failed'));
  assert.ok(html.includes('no snapshot within'));
  // self-contained: no external assets
  assert.ok(!html.includes('src="http'));
  assert.ok(!html.includes('href="http'));
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('@import'));
});

test('verdict-only fallback timeline renders when raw events are unavailable', () => {
  const html = renderVisuals([verdictNewSchema()], { rawEventsByRunId: new Map() });
  assert.ok(html.includes('snapshot wait begins'));
  assert.ok(html.includes('verdict-only fallback'));
});

test('visuals resolve evidence jsonl as a public-tree fallback', () => {
  const base = mkdtempSync(join(tmpdir(), 'mg-visuals-evidence-'));
  const verdictsDir = join(base, 'data', 'verdicts');
  const evidenceDir = join(base, 'evidence');
  mkdirSync(verdictsDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  const verdict = verdictNewSchema();
  const verdictPath = join(verdictsDir, `${verdict.runId}.json`);
  writeFileSync(verdictPath, JSON.stringify(verdict));
  writeFileSync(join(evidenceDir, `${verdict.runId}.jsonl`), rawEventsJsonl());
  const result = writeVisuals([verdictPath], join(base, 'reports'));
  assert.equal(result.runs, 1);
  const html = readFileSync(result.out, 'utf8');
  assert.ok(html.includes('write cutoff'));
  assert.ok(html.includes('fork ready'));
  assert.equal(html.includes('verdict-only fallback'), false);
});

test('spreadLabels preserves order and separation without overlap', () => {
  const clustered = [30, 966, 977, 982, 991, 1049];
  const out = spreadLabels(clustered, 132, 70, 1050);
  assert.equal(out.length, clustered.length);
  for (let i = 1; i < out.length; i += 1) {
    assert.ok(out[i] > out[i - 1], 'order preserved');
    assert.ok(out[i] - out[i - 1] >= 100, `separation at ${i}: ${out[i] - out[i - 1]}`);
  }
  for (const x of out) {
    assert.ok(x >= 70 - 0.01 && x <= 1050 + 0.01, `in bounds: ${x}`);
  }
  // degenerate cases
  assert.deepEqual(spreadLabels([], 100, 0, 1000), []);
  const single = spreadLabels([500], 132, 0, 1000);
  assert.equal(single.length, 1);
  const dupes = spreadLabels([100, 100, 100], 132, 0, 1000);
  assert.ok(dupes[2] - dupes[1] >= 100 && dupes[1] - dupes[0] >= 100);
});

test('expandVerdictArgs resolves explicit paths and falls back to default glob', () => {
  const { base, verdictsDir, paths } = writeFixtureWorkspace();
  const explicit = expandVerdictArgs([paths[0]], verdictsDir);
  assert.equal(explicit.length, 1);
  assert.ok(explicit[0].endsWith('.json'));
  const globbed = expandVerdictArgs([join(verdictsDir, 'spike-*.json')], verdictsDir);
  assert.equal(globbed.length, 3);
  const fallback = expandVerdictArgs([], verdictsDir);
  assert.equal(fallback.length, 3);
});
