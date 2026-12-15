import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEvidenceIpPseudonymizer } from '../src/package-evidence.ts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.MINUTE_GAP_ROOT
  ? path.resolve(process.env.MINUTE_GAP_ROOT)
  : path.resolve(scriptDir, '..');
const outputPath = path.join(root, 'docs', 'staleness-analysis.md');

const measurementRuns = [
  ['run1', 'spike-1797196689634-7389fcdf0275dae9'],
  ['run2', 'spike-1797198491873-9abf8b2eb6e229d7'],
  ['run3', 'spike-1797320547113-172e581a4bead0ed'],
  ['run4', 'spike-1797321278040-035b0c47660527f7'],
];

const runDefs = measurementRuns.map(([label, runId]) => ({
  label,
  runId,
  raw: `data/raw/${runId}.jsonl`,
  verdict: `data/verdicts/${runId}.json`,
  evidence: `evidence/${runId}.jsonl`,
  evidenceVerdict: `evidence/${runId}.verdict.json`,
}));

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\n/).map((line) => JSON.parse(line));
}

function findEvent(rows, event, arm = undefined) {
  return rows.find((row) => row.event === event && (arm === undefined || row.arm === arm));
}

function summary(event) {
  return event?.details?.summary ?? null;
}

function isoNs(ns) {
  return typeof ns === 'number' ? new Date(ns / 1e6).toISOString() : 'n/a';
}

function secondsIsoMinusNs(iso, ns) {
  return (Date.parse(iso) - ns / 1e6) / 1000;
}

function secondsIsoDiff(laterIso, earlierIso) {
  return (Date.parse(laterIso) - Date.parse(earlierIso)) / 1000;
}

function secondsNsDelta(laterNs, earlierNs) {
  return (laterNs - earlierNs) / 1e9;
}

function fmtS(value, digits = 3) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(digits)} s` : 'n/a';
}

function fmtSignedS(value, digits = 3) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value.toFixed(digits)} s` : 'n/a';
}

function fmtMs(value, digits = 3) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(digits)} ms` : 'n/a';
}

function fmtNum(value, digits = 3) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

function fmtVarianceMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(3)} ms²` : 'n/a';
}

function cite(run, event) {
  if (!event) return `${run.label} missing-event`;
  return `${run.label} event seq ${event.seq} (\`${event.event}\`, arm \`${event.arm}\`)`;
}

function measurementCite(run, key) {
  return `${run.label} verdict \`measurements.${key}\``;
}

function parseNominalIntervalMs(startedEvent) {
  const command = startedEvent?.details?.result?.jsonLines?.[0]?.command ?? '';
  const match = command.match(/--interval-ms\s+(\d+)/);
  return match ? Number(match[1]) : null;
}

function scanNestedStreamRecords(value, pathParts = [], hits = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanNestedStreamRecords(item, [...pathParts, String(index)], hits));
    return hits;
  }
  if (!value || typeof value !== 'object') return hits;
  if (typeof value.seq === 'number' && typeof value.wall_ns === 'number') {
    hits.push({ path: pathParts.join('.'), seq: value.seq });
  }
  for (const [key, child] of Object.entries(value)) scanNestedStreamRecords(child, [...pathParts, key], hits);
  return hits;
}

function seqWindowAtTime(iso, anchor) {
  const targetNs = Date.parse(iso) * 1e6;
  let certain = null;
  let possible = null;
  for (let seq = anchor.aSeq; seq <= anchor.bSeq; seq += 1) {
    const earliestNs = anchor.aNs + (seq - anchor.aSeq) * anchor.periodNs;
    const latestNs = anchor.bNs - (anchor.bSeq - seq) * anchor.periodNs;
    if (latestNs <= targetNs) certain = seq;
    if (earliestNs <= targetNs) possible = seq;
  }
  return { certain, possible };
}

function seqTimeWindow(seq, anchor) {
  return {
    earliestNs: anchor.aNs + (seq - anchor.aSeq) * anchor.periodNs,
    latestNs: anchor.bNs - (anchor.bSeq - seq) * anchor.periodNs,
  };
}

function writeGapRangeSeconds(anchor, lowSeq, highSeq, baseNs) {
  if (lowSeq == null || highSeq == null) return null;
  let min = Infinity;
  let max = -Infinity;
  for (let seq = lowSeq; seq <= highSeq; seq += 1) {
    const window = seqTimeWindow(seq, anchor);
    min = Math.min(min, (window.earliestNs - baseNs) / 1e9);
    max = Math.max(max, (window.latestNs - baseNs) / 1e9);
  }
  return { min, max };
}

function seqRangeText(window) {
  if (!window || window.certain == null || window.possible == null) return 'outside anchored range';
  return window.certain === window.possible ? String(window.certain) : `${window.certain}–${window.possible}`;
}

function seqGapText(window, forkLastSeq) {
  if (!window || window.certain == null || window.possible == null) return 'n/a';
  const low = window.certain - forkLastSeq;
  const high = window.possible - forkLastSeq;
  return low === high ? String(low) : `${low}–${high}`;
}

function nominalGapSecondsText(window, forkLastSeq, periodMs) {
  if (!window || window.certain == null || window.possible == null) return 'n/a';
  const low = (window.certain - forkLastSeq) * periodMs / 1000;
  const high = (window.possible - forkLastSeq) * periodMs / 1000;
  return low === high ? fmtS(low, 1) : `${low.toFixed(1)}–${high.toFixed(1)} s`;
}

function rangeText(range, digits = 3) {
  if (!range) return 'n/a';
  return Math.abs(range.min - range.max) < 0.0005 ? fmtS(range.min, digits) : `${range.min.toFixed(digits)}–${range.max.toFixed(digits)} s`;
}

function nextWriteMarginSeconds(sum, nominalPeriodMs, boundaryIso) {
  if (!sum || !boundaryIso || nominalPeriodMs == null) return null;
  const earliestNextMs = sum.last_wall_ns / 1e6 + nominalPeriodMs;
  return (Date.parse(boundaryIso) - earliestNextMs) / 1000;
}

function maxNominalWritesBeforeBoundary(sum, nominalPeriodMs, boundaryIso) {
  if (!sum || !boundaryIso || nominalPeriodMs == null) return null;
  const gapMs = Date.parse(boundaryIso) - sum.last_wall_ns / 1e6;
  return Math.max(0, Math.floor(gapMs / nominalPeriodMs));
}

function stopBoundary(stopEvent) {
  return {
    attemptAt: stopEvent?.details?.info?.lastSnapshotAttemptAt ?? null,
    completedAt: stopEvent?.details?.info?.snapshotCompletedAt ?? null,
    stoppedAt: stopEvent?.details?.info?.stoppedAt ?? null,
  };
}

function controlStopRequestedAt(stopAcceptedEvent) {
  const line = stopAcceptedEvent?.details?.result?.jsonLines?.[0];
  return line?.operation?.requestedAt ?? line?.sandbox?.stop?.requestedAt ?? null;
}

function controlPlaneStopIntervalSeconds(stopEvent, stopAcceptedEvent) {
  const requestedAt = controlStopRequestedAt(stopAcceptedEvent);
  const stoppedAt = stopBoundary(stopEvent).stoppedAt;
  if (!requestedAt || !stoppedAt) return null;
  return secondsIsoDiff(stoppedAt, requestedAt);
}

function streamRow(run, label, beforeEvent, afterEvent, stopEvent, nominalPeriodMs, stopAcceptedEvent) {
  const before = summary(beforeEvent);
  const after = summary(afterEvent);
  const boundary = stopBoundary(stopEvent);
  const controlRequestedAt = controlStopRequestedAt(stopAcceptedEvent);
  if (!before || !after) return null;
  const writeToAttempt = boundary.attemptAt ? secondsIsoMinusNs(boundary.attemptAt, after.last_wall_ns) : null;
  const writeToCompletion = boundary.completedAt ? secondsIsoMinusNs(boundary.completedAt, after.last_wall_ns) : null;
  const writeAfterControlRequest = controlRequestedAt ? (after.last_wall_ns / 1e6 - Date.parse(controlRequestedAt)) / 1000 : null;
  return {
    run: run.label,
    label,
    beforeCitation: cite(run, beforeEvent),
    afterCitation: cite(run, afterEvent),
    stopAcceptedCitation: cite(run, stopAcceptedEvent),
    beforeSeq: before.last_seq,
    afterFirstSeq: after.first_seq,
    afterLastSeq: after.last_seq,
    records: after.records,
    contiguous: after.contiguous,
    mismatches: after.payload_mismatch_count,
    deltaSeq: after.last_seq - before.last_seq,
    deltaWallS: secondsNsDelta(after.last_wall_ns, before.last_wall_ns),
    afterLastWrite: isoNs(after.last_wall_ns),
    writeToAttempt,
    writeToCompletion,
    controlRequestedAt,
    writeAfterControlRequest,
    nextWriteMargin: nextWriteMarginSeconds(after, nominalPeriodMs, boundary.attemptAt),
    maxPotentialWritesBeforeAttempt: maxNominalWritesBeforeBoundary(after, nominalPeriodMs, boundary.attemptAt),
    boundary,
  };
}

function memoryStopRow(run, beforeEvent, afterEvent, stopEvent, nominalPeriodMs, stopAcceptedEvent) {
  const before = summary(beforeEvent);
  const after = summary(afterEvent);
  const boundary = stopBoundary(stopEvent);
  const controlRequestedAt = controlStopRequestedAt(stopAcceptedEvent);
  if (!before || !after) return null;
  return {
    run: run.label,
    beforeCitation: cite(run, beforeEvent),
    afterCitation: cite(run, afterEvent),
    stopAcceptedCitation: cite(run, stopAcceptedEvent),
    beforeSeq: before.last_seq,
    afterLastSeq: after.last_seq,
    deltaSeq: after.last_seq - before.last_seq,
    deltaWallS: secondsNsDelta(after.last_wall_ns, before.last_wall_ns),
    afterLastWrite: isoNs(after.last_wall_ns),
    writeToAttempt: boundary.attemptAt ? secondsIsoMinusNs(boundary.attemptAt, after.last_wall_ns) : null,
    writeToCompletion: boundary.completedAt ? secondsIsoMinusNs(boundary.completedAt, after.last_wall_ns) : null,
    writeAfterControlRequest: controlRequestedAt ? (after.last_wall_ns / 1e6 - Date.parse(controlRequestedAt)) / 1000 : null,
    nextWriteMargin: nextWriteMarginSeconds(after, nominalPeriodMs, boundary.attemptAt),
    maxPotentialWritesBeforeAttempt: maxNominalWritesBeforeBoundary(after, nominalPeriodMs, boundary.attemptAt),
  };
}

function existingInputPath(relativePath) {
  const absolutePath = path.join(root, relativePath);
  return fs.existsSync(absolutePath) ? absolutePath : null;
}

function requireInputPath(relativePath, kind) {
  const absolutePath = existingInputPath(relativePath);
  if (!absolutePath) throw new Error(`missing ${kind}: ${relativePath}`);
  return absolutePath;
}

function passThroughEvidenceIpPseudonym(value) {
  if (typeof value === 'string' && /^ip_[a-z]+$/.test(value)) return value;
  throw new Error(`public evidence analysis expected an existing ip_x pseudonym, got: ${String(value)}`);
}

function loadRun(def) {
  const privateRawPath = existingInputPath(def.raw);
  const inputMode = privateRawPath ? 'private' : 'public';
  const rawPath = privateRawPath ?? requireInputPath(def.evidence, 'sanitized evidence JSONL');
  const verdictPath = privateRawPath
    ? requireInputPath(def.verdict, 'private verdict JSON')
    : requireInputPath(def.evidenceVerdict, 'sanitized verdict JSON');
  const rawText = fs.readFileSync(rawPath, 'utf8');
  const rows = readJsonl(rawPath);
  const verdictJson = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
  const streamStarted = findEvent(rows, 'stream_started', 'main-source');
  const memoryStarted = findEvent(rows, 'memory_proof_started', 'main-source');
  return {
    ...def,
    inputMode,
    rawPath,
    verdictPath,
    inputRawRelative: path.relative(root, rawPath),
    inputVerdictRelative: path.relative(root, verdictPath),
    rawText,
    rows,
    pseudonymizeIp: inputMode === 'public' ? passThroughEvidenceIpPseudonym : createEvidenceIpPseudonymizer(rows),
    verdictJson,
    measurements: verdictJson.measurements ?? {},
    streamStarted,
    memoryStarted,
    streamNominalMs: parseNominalIntervalMs(streamStarted),
    memoryNominalMs: parseNominalIntervalMs(memoryStarted),
    nestedRecordHits: scanNestedStreamRecords(rows),
    escapedRecordLikeCount: (rawText.match(/\\"seq\\":/g) ?? []).length,
    events: {
      prePlainStream: findEvent(rows, 'stream_summary', 'pre-plain-stop'),
      stoppedForkStream: findEvent(rows, 'stream_summary', 'stopped-fork-plain'),
      warmStream: findEvent(rows, 'stream_summary', 'warm-resume'),
      coldStream: findEvent(rows, 'stream_summary', 'cold-resume'),
      plainStopped: findEvent(rows, 'stopped', 'plain-stop'),
      coldPlainStopped: findEvent(rows, 'stopped', 'cold-plain-stop'),
      plainStopAccepted: findEvent(rows, 'stop_accepted', 'plain-stop'),
      coldPlainStopAccepted: findEvent(rows, 'stop_accepted', 'cold-plain-stop'),
      coldWaitCompleted: findEvent(rows, 'cold_wait_completed', 'cold-resume'),
      warmResumeReady: findEvent(rows, 'resume_ready', 'warm-resume'),
      coldResumeReady: findEvent(rows, 'resume_ready', 'cold-resume'),
      prePlainMemory: findEvent(rows, 'memory_proof_summary', 'pre-plain-stop'),
      preColdMemory: findEvent(rows, 'memory_proof_summary', 'pre-cold-plain-stop'),
      coldMemory1: findEvent(rows, 'memory_proof_summary', 'cold-resume-alive-sample-1') ?? findEvent(rows, 'memory_proof_summary', 'cold-resume'),
      coldMemory2: findEvent(rows, 'memory_proof_summary', 'cold-resume-alive-sample-2'),
      warmMemory1: findEvent(rows, 'memory_proof_summary', 'warm-resume-alive-sample-1') ?? findEvent(rows, 'memory_proof_summary', 'warm-resume'),
      warmMemory2: findEvent(rows, 'memory_proof_summary', 'warm-resume-alive-sample-2'),
    },
  };
}

const runs = runDefs.map(loadRun);
const run1 = runs[0];

function runningForkAnalysis(run) {
  const rows = run.rows;
  const events = {
    snapshot: findEvent(rows, 'background_snapshot_observed', 'running-fork'),
    marker: findEvent(rows, 'post_snapshot_marker_written', 'running-fork'),
    preMemory: rows.find((row) => row.event === 'memory_proof_summary' && typeof row.arm === 'string' && row.arm.startsWith('pre-running-fork')),
    request: findEvent(rows, 'fork_requested', 'running-fork'),
    accepted: findEvent(rows, 'fork_accepted', 'running-fork'),
    ready: findEvent(rows, 'fork_ready', 'running-fork'),
    stream: findEvent(rows, 'stream_summary', 'running-fork'),
    memory1: findEvent(rows, 'memory_proof_summary', 'running-fork-alive-sample-1'),
    memory2: findEvent(rows, 'memory_proof_summary', 'running-fork-alive-sample-2'),
    markerProbe: findEvent(rows, 'path_probe', 'running-fork'),
  };
  if (!events.snapshot || !events.preMemory || !events.stream || !events.memory1 || !events.memory2 || !events.request || !events.accepted || !events.ready) return { available: false, events };
  const forkStream = summary(events.stream);
  const forkMemory = summary(events.memory1);
  const preMemory = summary(events.preMemory);
  const prePlainStream = summary(run.events.prePlainStream);
  const prePlainMemory = summary(run.events.prePlainMemory);
  const streamAnchor = {
    aSeq: forkStream.last_seq,
    aNs: forkStream.last_wall_ns,
    bSeq: prePlainStream.last_seq,
    bNs: prePlainStream.last_wall_ns,
    periodNs: run.streamNominalMs * 1e6,
  };
  const memoryAnchor = {
    aSeq: forkMemory.last_seq,
    aNs: forkMemory.last_wall_ns,
    bSeq: prePlainMemory.last_seq,
    bNs: prePlainMemory.last_wall_ns,
    periodNs: run.memoryNominalMs * 1e6,
  };
  const boundaries = [
    ['snapshot completed (control plane)', events.snapshot.details.completedAt, cite(run, events.snapshot)],
    ['pre-fork memory-summary command', events.preMemory.ts, cite(run, events.preMemory)],
    ['fork requested', events.request.ts, cite(run, events.request)],
    ['fork created/accepted', events.accepted.ts, cite(run, events.accepted)],
    ['fork ready', events.ready.ts, cite(run, events.ready)],
  ].map(([label, iso, citation]) => {
    const memoryWindow = seqWindowAtTime(iso, memoryAnchor);
    const streamWindow = seqWindowAtTime(iso, streamAnchor);
    return {
      label,
      iso,
      citation,
      memoryWindow,
      streamWindow,
      memoryGap: seqGapText(memoryWindow, forkMemory.last_seq),
      streamGap: seqGapText(streamWindow, forkStream.last_seq),
      memoryNominal: nominalGapSecondsText(memoryWindow, forkMemory.last_seq, run.memoryNominalMs),
      streamNominal: nominalGapSecondsText(streamWindow, forkStream.last_seq, run.streamNominalMs),
      memoryWallRange: writeGapRangeSeconds(memoryAnchor, memoryWindow.certain, memoryWindow.possible, forkMemory.last_wall_ns),
      streamWallRange: writeGapRangeSeconds(streamAnchor, streamWindow.certain, streamWindow.possible, forkStream.last_wall_ns),
      streamBoundaryAge: secondsIsoMinusNs(iso, forkStream.last_wall_ns),
      memoryBoundaryAge: secondsIsoMinusNs(iso, forkMemory.last_wall_ns),
    };
  });
  return {
    available: true,
    events,
    forkStream,
    forkMemory,
    preMemory,
    streamAnchor,
    memoryAnchor,
    boundaries,
    avgStreamPeriodMs: (streamAnchor.bNs - streamAnchor.aNs) / (streamAnchor.bSeq - streamAnchor.aSeq) / 1e6,
    avgMemoryPeriodMs: (memoryAnchor.bNs - memoryAnchor.aNs) / (memoryAnchor.bSeq - memoryAnchor.aSeq) / 1e6,
    directMemorySeqGap: preMemory.last_seq - forkMemory.last_seq,
    directMemoryWallGapS: secondsNsDelta(preMemory.last_wall_ns, forkMemory.last_wall_ns),
    memoryFrozenDelta: summary(events.memory2).last_seq - forkMemory.last_seq,
    markerWallNs: events.marker?.details?.parsed?.wall_ns ?? null,
    markerExistsInFork: events.markerProbe?.details?.exists ?? null,
  };
}

const forkAnalyses = new Map(runs.map((run) => [run.label, runningForkAnalysis(run)]));
const successfulForks = runs.map((run) => ({ run, rf: forkAnalyses.get(run.label) })).filter(({ rf }) => rf?.available);
const run1SnapshotMiss = findEvent(run1.rows, 'background_snapshot_not_observed', 'running-fork');
const run1ForkError = run1.rows.find((row) => row.event === 'error' && row.arm === 'running-fork' && row.details?.phase === 'fork_stream');

function numericValues(values) {
  return values.filter((value) => typeof value === 'number' && Number.isFinite(value));
}

function statsFor(values) {
  const xs = numericValues(values);
  const mean = xs.reduce((acc, value) => acc + value, 0) / xs.length;
  const range = xs.length > 1 ? Math.max(...xs) - Math.min(...xs) : null;
  const sampleVariance = xs.length > 1 ? xs.reduce((acc, value) => acc + (value - mean) ** 2, 0) / (xs.length - 1) : null;
  const sampleStd = sampleVariance == null ? null : Math.sqrt(sampleVariance);
  return {
    n: xs.length,
    mean,
    min: xs.length ? Math.min(...xs) : null,
    max: xs.length ? Math.max(...xs) : null,
    range,
    sampleVariance,
    sampleStd,
    cv: sampleStd == null ? null : sampleStd / mean * 100,
  };
}

function timingStatsRow(key, values) {
  return { key, values, ...statsFor(values) };
}

function valueList(values, formatter = fmtMs) {
  return values.map((value, index) => `${runs[index].label} ${formatter(value)}`).join('; ');
}

function statRangeText(values, formatter = fmtMs) {
  const stats = statsFor(values);
  if (!stats.n) return 'n/a';
  if (stats.n === 1) return formatter(stats.min);
  return `${formatter(stats.min)}–${formatter(stats.max)}`;
}

function createdBoundary(rf) {
  return rf.boundaries.find((row) => row.label === 'fork created/accepted');
}

function completedBoundary(rf) {
  return rf.boundaries.find((row) => row.label === 'snapshot completed (control plane)');
}

function forkComparisonRow(run, rf) {
  const created = createdBoundary(rf);
  return {
    run,
    outcome: 'success on first attempt',
    snapshotWaitMs: run.measurements.runningForkSnapshotWait?.waitedMs ?? rf.events.snapshot.latencyMs,
    forkableAfterMs: run.measurements.runningFork?.forkableAfterMs ?? null,
    requestToReadyS: secondsIsoDiff(rf.events.ready.ts, rf.events.request.ts),
    directMemory: `${rf.directMemorySeqGap} records / ${fmtS(rf.directMemoryWallGapS)}`,
    createdMemory: `${created.memoryGap} records / ${created.memoryNominal} nominal`,
    createdStream: `${created.streamGap} records / ${created.streamNominal} nominal`,
    creationAges: `${fmtS(created.memoryBoundaryAge)} memory / ${fmtS(created.streamBoundaryAge)} stream`,
    memoryFrozen: `${rf.forkMemory.last_seq}→${summary(rf.events.memory2).last_seq}`,
    markerAbsent: rf.markerExistsInFork === false,
  };
}

const forkComparison = successfulForks.map(({ run, rf }) => forkComparisonRow(run, rf));

function lifecycleTable() {
  const definitions = [
    ['createReadyMs', (m) => m.createReadyMs],
    ['createFirstCommandMs', (m) => m.createFirstCommandMs],
    ['freshCreateSlowCommandMs', (m) => m['fresh-create-readiness']?.slowCommandLatencyMs],
    ['plainStopMs', (m) => m.plainStopMs],
    ['warmResumeReadyMs', (m) => m.warmResumeReadyMs],
    ['warmFirstCommandMs', (m) => m.warmFirstCommandMs],
    ['warmReadinessSuiteMs', (m) => m['warm-resume-readinessSuite']?.totalMs],
    ['coldResumeReadyMs', (m) => m.coldResumeReadyMs],
    ['coldFirstCommandMs', (m) => m.coldFirstCommandMs],
    ['coldReadinessSuiteMs', (m) => m['cold-resume-readinessSuite']?.totalMs],
    ['secondPlainStopMs (raw)', null],
    ['forkableAfterMs', (m) => m.runningFork?.forkableAfterMs],
    ['runningForkFirstCommandMs', (m) => m['running-fork-firstCommandMs']],
    ['runningForkReadinessSuiteMs', (m) => m['running-fork-readinessSuite']?.totalMs],
  ];
  return definitions.map(([key, read]) => timingStatsRow(key, runs.map((run) => read ? read(run.measurements) : run.events.coldPlainStopped?.latencyMs)));
}

const lifecycleRows = lifecycleTable();
const plainStopLifecycle = lifecycleRows.find((row) => row.key === 'plainStopMs');
const warmReadyLifecycle = lifecycleRows.find((row) => row.key === 'warmResumeReadyMs');
const coldReadyLifecycle = lifecycleRows.find((row) => row.key === 'coldResumeReadyMs');
const controlPlaneFirstStopIntervals = runs.map((run) => controlPlaneStopIntervalSeconds(run.events.plainStopped, run.events.plainStopAccepted));

function verificationRows(run) {
  const wanted = [
    ['main-source-source', 'source before stop/fork'],
    ['running-fork', 'running fork'],
    ['stopped-fork-plain', 'plain-stopped fork'],
    ['warm-resume', 'warm resume'],
    ['cold-resume', 'cold resume'],
  ];
  const readySelectors = {
    'main-source-source': ['create_ready', 'fresh-create'],
    'running-fork': ['fork_ready', 'running-fork'],
    'stopped-fork-plain': ['fork_ready', 'stopped-fork-plain'],
    'warm-resume': ['resume_ready', 'warm-resume'],
    'cold-resume': ['resume_ready', 'cold-resume'],
  };
  return wanted.map(([arm, label]) => {
    const event = run.rows.find((row) => row.event === 'verification_pass' && row.arm === arm);
    const [readyEventName, readyArm] = readySelectors[arm] ?? [];
    const readyEvent = readyEventName ? findEvent(run.rows, readyEventName, readyArm) : null;
    return {
      label,
      event,
      readyEvent,
      bootId: event?.details?.assessment?.currentBootId ?? null,
      ip: readyEvent?.details?.line?.ip ?? null,
      run,
    };
  }).filter((row) => row.event);
}

function memorySamplePair(run, prefix, fallbackArm) {
  const first = findEvent(run.rows, 'memory_proof_summary', `${prefix}-alive-sample-1`) ?? (fallbackArm ? findEvent(run.rows, 'memory_proof_summary', fallbackArm) : null);
  const second = findEvent(run.rows, 'memory_proof_summary', `${prefix}-alive-sample-2`);
  return { first, second, firstSummary: summary(first), secondSummary: summary(second) };
}

function memoryPairText(run, prefix, fallbackArm) {
  const pair = memorySamplePair(run, prefix, fallbackArm);
  if (!pair.firstSummary) return { text: 'not measured', citations: 'n/a', delta: null };
  if (!pair.secondSummary) return { text: `single sample seq ${pair.firstSummary.last_seq} (confounded legacy design)`, citations: cite(run, pair.first), delta: null };
  const delta = pair.secondSummary.last_seq - pair.firstSummary.last_seq;
  return {
    text: `${pair.firstSummary.last_seq}→${pair.secondSummary.last_seq} (delta ${delta}); process ${delta > 0 ? 'alive' : 'not alive'}`,
    citations: `${cite(run, pair.first)}; ${cite(run, pair.second)}`,
    delta,
  };
}

function addRunningForkDetail(run, rf, includeLegacyAnchors) {
  if (includeLegacyAnchors) {
    add('<a id="timeline-anchors"></a>');
    add('<a id="directly-measured-memory-alignment"></a>');
    add('<a id="cadence-bound-alignment-at-lifecycle-boundaries"></a>');
    add('');
  }
  add(`### Successful running-fork staleness: ${run.label}`);
  add('');
  add('#### Timeline anchors');
  add('');
  add('| anchor | time/value | citation |');
  add('|---|---:|---|');
  add(`| stream writer start command | startedAt ${run.streamStarted?.details?.result?.jsonLines?.[0]?.startedAt ?? 'n/a'}; nominal interval ${run.streamNominalMs} ms | ${cite(run, run.streamStarted)} |`);
  add(`| background snapshot attempt | ${rf.events.snapshot.details.attemptAt} | ${cite(run, rf.events.snapshot)} |`);
  add(`| background snapshot completed | ${rf.events.snapshot.details.completedAt} | ${cite(run, rf.events.snapshot)} |`);
  add(`| snapshot attempt→completion duration | ${fmtS(secondsIsoDiff(rf.events.snapshot.details.completedAt, rf.events.snapshot.details.attemptAt))} | same event |`);
  add(`| post-snapshot marker write | ${isoNs(rf.markerWallNs)} embedded wall; exists in fork = ${rf.markerExistsInFork} (therefore absent) | ${cite(run, rf.events.marker)}; ${cite(run, rf.events.markerProbe)} |`);
  add(`| pre-fork source memory summary | last_seq ${rf.preMemory.last_seq}, last write ${isoNs(rf.preMemory.last_wall_ns)} | ${cite(run, rf.events.preMemory)} |`);
  add(`| fork requested / created / ready | ${rf.events.request.ts} / ${rf.events.accepted.ts} / ${rf.events.ready.ts} | ${cite(run, rf.events.request)}; ${cite(run, rf.events.accepted)}; ${cite(run, rf.events.ready)} |`);
  add(`| fork stream summary | records ${rf.forkStream.records}, seq ${rf.forkStream.first_seq}..${rf.forkStream.last_seq}, contiguous=${rf.forkStream.contiguous}, last write ${isoNs(rf.forkStream.last_wall_ns)} | ${cite(run, rf.events.stream)} |`);
  add(`| fork memory samples | last_seq ${rf.forkMemory.last_seq} then ${summary(rf.events.memory2).last_seq}; frozen delta ${rf.memoryFrozenDelta}; last write ${isoNs(rf.forkMemory.last_wall_ns)} | ${cite(run, rf.events.memory1)}; ${cite(run, rf.events.memory2)} |`);
  add('');
  add(`Snapshot-window placement: the newest surviving stream write is ${fmtS((rf.forkStream.last_wall_ns / 1e6 - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} **after** the reported snapshot attempt and ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkStream.last_wall_ns))} **before** reported completion. For memory the same placement is ${fmtS((rf.forkMemory.last_wall_ns / 1e6 - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} after attempt and ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkMemory.last_wall_ns))} before completion. Thus the effective background-snapshot data cut falls inside the ${fmtS(secondsIsoDiff(rf.events.snapshot.details.completedAt, rf.events.snapshot.details.attemptAt))} attempt→completion window. The newest memory write is ${fmtS(secondsNsDelta(rf.forkMemory.last_wall_ns, rf.forkStream.last_wall_ns))} newer than the newest stream write, but the different 100 ms/500 ms cadence phases mean this small offset is not evidence for or against a file-atomic cut. This uses mixed sandbox/control-plane clocks and is therefore an operational heuristic, not a proof of internal snapshot ordering.`);
  add('');
  add('#### Directly measured memory alignment');
  add('');
  add(`At the pre-fork source memory summary, source memory was at seq ${rf.preMemory.last_seq} while the fork contained through seq ${rf.forkMemory.last_seq}: **${rf.directMemorySeqGap} records**. The embedded write timestamps differ by **${fmtS(rf.directMemoryWallGapS, 6)}** (${isoNs(rf.forkMemory.last_wall_ns)} vs ${isoNs(rf.preMemory.last_wall_ns)}). At the memory writer's nominal ${run.memoryNominalMs} ms cadence, ${rf.directMemorySeqGap} records is **${(rf.directMemorySeqGap * run.memoryNominalMs / 1000).toFixed(1)} s**. This is the cleanest exact staleness measurement because both timestamps were written by the same memory-proof process on the source clock.`);
  add('');
  add('There was **no pre-fork source stream summary**. The first stream summary in the running-fork arm is from the fork itself, so exact stream sequence alignment at fork creation is not present as a direct measurement.');
  add('');
  add('#### Cadence-bound alignment at lifecycle boundaries');
  add('');
  add(`Method: stream seq ${rf.streamAnchor.aSeq} at ${isoNs(rf.streamAnchor.aNs)} and seq ${rf.streamAnchor.bSeq} at ${isoNs(rf.streamAnchor.bNs)} bracket the fork-creation interval with no stop in between; memory seq ${rf.memoryAnchor.aSeq} at ${isoNs(rf.memoryAnchor.aNs)} and seq ${rf.memoryAnchor.bSeq} at ${isoNs(rf.memoryAnchor.bNs)} do the same. The fixture stamps \`wall_ns\` before write+fsync+readback and then sleeps for the nominal interval, so the next record timestamp is normally nominal-sleep plus positive post-write work later, assuming no wall-clock adjustment. That yields narrow earliest/latest write windows for intermediate records. Average observed periods across these brackets were ${fmtMs(rf.avgStreamPeriodMs, 4)} per stream record and ${fmtMs(rf.avgMemoryPeriodMs, 4)} per memory record, including fsync/readback overhead. This is an inference method, not per-record measurement.`);
  add('');
  add('| boundary | source memory seq | memory seq missing from fork | memory write-time span missing | source stream seq | stream seq missing from fork | stream write-time span missing | newest surviving write age at boundary (stream / memory) |');
  add('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of rf.boundaries) {
    add(`| ${row.label} (${row.iso}) | ${seqRangeText(row.memoryWindow)} | ${row.memoryGap} (${row.memoryNominal} nominal) | ${rangeText(row.memoryWallRange)} | ${seqRangeText(row.streamWindow)} | ${row.streamGap} (${row.streamNominal} nominal) | ${rangeText(row.streamWallRange)} | ${fmtS(row.streamBoundaryAge)} / ${fmtS(row.memoryBoundaryAge)} |`);
  }
  add('');
  const created = createdBoundary(rf);
  const completed = completedBoundary(rf);
  add('The `fork_accepted` output line does not carry a remote creation timestamp; the creation time used below is the harness event timestamp when that `created` line was observed. The request and ready rows are included as sensitivity bounds.');
  add('');
  add(`Interpretation at **fork created/accepted** (${created.iso}, ${created.citation}): memory staleness is cadence-bound at **seq gap ${created.memoryGap}** (**${created.memoryNominal} nominal**, write-time span ${rangeText(created.memoryWallRange)}); stream staleness is **seq gap ${created.streamGap}** (**${created.streamNominal} nominal**, write-time span ${rangeText(created.streamWallRange)}). The newest surviving stream write was already ${fmtS(created.streamBoundaryAge)} old at the creation boundary and the newest surviving memory write ${fmtS(created.memoryBoundaryAge)} old, but those boundary ages include the partial cadence interval after the source's newest write and use cross-clock timestamps.`);
  add('');
  add(`At control-plane snapshot completion (${completed.iso}), the same bounds imply source memory seq ${seqRangeText(completed.memoryWindow)} and stream seq ${seqRangeText(completed.streamWindow)}, while the fork contains memory seq ${rf.forkMemory.last_seq} and stream seq ${rf.forkStream.last_seq}. Thus records written **before the reported completion timestamp** were absent from the fork: about ${completed.memoryGap} memory records and ${completed.streamGap} stream records. Equivalently, the newest surviving stream/memory writes were ${fmtS(completed.streamBoundaryAge)} / ${fmtS(completed.memoryBoundaryAge)} older than completion. This is evidence that the snapshot's data cut is not the completion timestamp; it is not evidence of a minute-scale cut in this successful sample.`);
  add('');
  add(`Control validation: the post-snapshot marker was written at ${isoNs(rf.markerWallNs)}, after the harness observed completion, and was absent from the fork (${cite(run, rf.events.markerProbe)}). The memory-proof process did not resume in the fork: two samples ${fmtS(secondsIsoDiff(rf.events.memory2.ts, rf.events.memory1.ts))} apart both ended at seq ${rf.forkMemory.last_seq} (${cite(run, rf.events.memory1)}; ${cite(run, rf.events.memory2)}).`);
  add('');
}

const lines = [];
function add(line = '') {
  lines.push(line);
}

add('# Stream/memory staleness analysis');
add('');
add(`Generated by \`analysis/staleness-analysis.mjs\` at ${new Date().toISOString()} from immutable local artifacts. Analysis was read-only except for writing this file; no live Boat commands were run.`);
add('');
add('## Artifacts and event citation convention');
add('');
add('| label | publication evidence JSONL | publication verdict JSON | analysis input used |');
add('|---|---|---|---|');
for (const run of runs) {
  const provenance = run.inputMode === 'private'
    ? `\`${run.inputRawRelative}\` + \`${run.inputVerdictRelative}\` (private unpublished provenance)`
    : `\`${run.inputRawRelative}\` + \`${run.inputVerdictRelative}\` (sanitized public evidence)`;
  add(`| ${run.label} | \`${run.evidence}\` | \`${run.evidenceVerdict}\` | ${provenance} |`);
}
add('');
add('Citations below use the preserved event `seq` and arm, for example `run2 event seq 46`. In a public clone the inputs are the sanitized `evidence/*.jsonl` and `evidence/*.verdict.json` files. Private `data/raw/` and `data/verdicts/` paths are unpublished provenance, not publication inputs.');
add('');
add('## Summary table');
add('');
add('| question | quantitative answer | confidence boundary |');
add('|---|---:|---|');
const directMemoryAnswers = successfulForks.map(({ run, rf }) => `${run.label} ${rf.directMemorySeqGap} records / ${fmtS(rf.directMemoryWallGapS)}`).join('; ');
const createdMemoryAnswers = successfulForks.map(({ run, rf }) => {
  const created = createdBoundary(rf);
  return `${run.label} memory ${created.memoryGap} (${created.memoryNominal}), stream ${created.streamGap} (${created.streamNominal})`;
}).join('; ');
const forkableValues = successfulForks.map(({ run }) => run.measurements.runningFork?.forkableAfterMs);
const snapshotWaitValues = successfulForks.map(({ run }) => run.measurements.runningForkSnapshotWait?.waitedMs);
add(`| running-fork availability | 1 failure / 4 runs: run1 no qualifying completed snapshot after ${fmtS(run1SnapshotMiss.latencyMs / 1000)} and HTTP ${run1ForkError.details.line.status}; 3 first-attempt successes with artifact timers ${statRangeText(forkableValues)} and successful snapshot waits ${statRangeText(snapshotWaitValues)} | outcome count only; not a failure-rate distribution |`);
add(`| running-fork memory staleness, directly measured anchor | ${directMemoryAnswers} | exact for pre-fork source sample vs fork memory sample; not exactly fork creation |`);
add(`| running-fork staleness at fork created/accepted | ${createdMemoryAnswers} | cadence-bound inference, because no source stream summary or per-record timestamps exist at creation |`);
const firstStopRows = runs.map((run) => streamRow(run, 'first plain stop → stopped fork', run.events.prePlainStream, run.events.stoppedForkStream, run.events.plainStopped, run.streamNominalMs, run.events.plainStopAccepted));
const secondStopRows = runs.map((run) => streamRow(run, 'second plain stop → cold resume', run.events.warmStream, run.events.coldStream, run.events.coldPlainStopped, run.streamNominalMs, run.events.coldPlainStopAccepted));
const memorySecondStopRows = runs.map((run) => memoryStopRow(run, run.events.preColdMemory, run.events.coldMemory1, run.events.coldPlainStopped, run.memoryNominalMs, run.events.coldPlainStopAccepted));
add(`| first-stop newest surviving stream write vs snapshot attempt | ${statRangeText(firstStopRows.map((row) => row.writeToAttempt), fmtS)} | contiguous prefixes; tail-loss cannot be proved or excluded |`);
add(`| second-stop newest surviving stream write vs snapshot attempt | ${statRangeText(secondStopRows.map((row) => row.writeToAttempt), fmtS)} | same prefix/clock caveats |`);
add(`| second-stop newest surviving memory write vs snapshot attempt | ${statRangeText(memorySecondStopRows.map((row) => row.writeToAttempt), fmtS)} | cadence-floor/cross-clock heuristic; margins are enumerated per run below |`);
add(`| writer cadence in artifacts | stream nominal ${run1.streamNominalMs} ms (~${(1000 / run1.streamNominalMs).toFixed(1)} Hz); memory nominal ${run1.memoryNominalMs} ms (~${(1000 / run1.memoryNominalMs).toFixed(1)} Hz) in every run | raw start commands contradict the stale “~4 Hz / 250 ms stream” context |`);
add(`| stop timing spread | plainStopMs n=4 range ${fmtMs(plainStopLifecycle.range)}, mean ${fmtMs(plainStopLifecycle.mean)}, sample stddev ${fmtMs(plainStopLifecycle.sampleStd)} | run1 is the lone slow outlier; still only four samples |`);
add(`| warm/cold readiness | warm ready n=4 range ${fmtMs(warmReadyLifecycle.range)}, mean ${fmtMs(warmReadyLifecycle.mean)}; cold ready n=4 range ${fmtMs(coldReadyLifecycle.range)}, mean ${fmtMs(coldReadyLifecycle.mean)} | cold distribution is no longer tight: run3 is a 6.042 s outlier |`);
add(`| boot identity in all four runs | warm current boot ID/IP unchanged; cold current boot ID/IP changed | verifier independently reads current boot ID; memory-file \`boot_ids\` alone are not sufficient on cold resume |`);
add('');
add(`The only minute-scale observation remains availability, not successful-fork data staleness: run1 never observed a completed background snapshot after ${fmtS(run1SnapshotMiss.latencyMs / 1000)} and its fork failed with HTTP ${run1ForkError.details.line.status} (${cite(run1, run1SnapshotMiss)} and ${cite(run1, run1ForkError)}). Runs 2-4 all forked on the first attempt after shorter snapshot waits, and their measured/inferred data staleness was seconds-scale, not minute-scale. The repetition therefore weakens any “usually unavailable” reading while strengthening the narrower claim that availability is variable and must be treated as conditional.`);
add('');
add('## 1. Running-fork availability and staleness');
add('');
add('### Repetition comparison');
add('');
add('| run | outcome | snapshot wait | artifact `forkableAfterMs` | raw fork request→ready | direct memory anchor | creation-bound memory gap | creation-bound stream gap | newest write age at creation | post-fork memory | marker control |');
add('|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|');
add(`| run1 | failure | no qualifying completed snapshot after ${fmtS(run1SnapshotMiss.latencyMs / 1000)} / ${run1SnapshotMiss.details.polls} polls | n/a; fork failed HTTP ${run1ForkError.details.line.status} | n/a | n/a | n/a | n/a | n/a | n/a | n/a |`);
for (const row of forkComparison) {
  add(`| ${row.run.label} | ${row.outcome} | ${fmtMs(row.snapshotWaitMs)} | ${fmtMs(row.forkableAfterMs)} | ${fmtS(row.requestToReadyS)} | ${row.directMemory} | ${row.createdMemory} | ${row.createdStream} | ${row.creationAges} | ${row.memoryFrozen} | ${row.markerAbsent ? 'absent as required' : 'control failed/missing'} |`);
}
add('');
add('Citation key for the successful rows: run2 snapshot seq 28, pre-fork memory seq 30, fork request/accept/ready seq 32/33/37, stream/memory/marker seq 46/47/48/49; run3 seq 28/30/32/33/36 and 45/46/47/48; run4 seq 28/30/32/33/37 and 46/47/48/49. The exact event objects are in the per-run JSONL files; sequence numbers are stable because the logs are append-only.');
add('');
add('The artifact-defined timer starts before snapshot waiting and includes subsequent fork creation/readiness and verification work. It is useful as a run-level “time until the arm could complete” measurement, not as raw fork API latency. Raw request→ready latency is much smaller because the snapshot wait has already completed by request time.');
add('');
for (const [index, { run, rf }] of successfulForks.entries()) {
  addRunningForkDetail(run, rf, index === 0);
}
add('### Run1 contrast: minute-scale snapshot availability, not minute-scale fork staleness');
add('');
add(`The harness waited for a background snapshot whose control-plane completion timestamp was newer than fixture-write completion (\`afterMs\`). In run1 that cutoff was ${new Date(run1SnapshotMiss.details.afterMs).toISOString()}; after ${run1SnapshotMiss.details.polls} polls and ${fmtS(run1SnapshotMiss.latencyMs / 1000)}, no qualifying completed snapshot was observed (timeout setting ${(run1SnapshotMiss.details.timeoutMs / 1000).toFixed(0)} s). The subsequent fork failed with HTTP ${run1ForkError.details.line.status}: “${run1ForkError.details.line.error}” (${cite(run1, run1SnapshotMiss)}; ${cite(run1, run1ForkError)}).`);
add('');
add(`In the three successful repetitions, qualifying snapshots were first observed ${successfulForks.map(({ run, rf }) => `${run.label} after ${fmtS(rf.events.snapshot.latencyMs / 1000)}`).join('; ')}. Thus the minute-scale effect in these four runs is the single run1 failure to become forkable, not minute-scale data staleness in any successful fork. That is evidence of availability variance, not enough evidence to estimate an availability probability.`);
add('');

add('## 2. Stop snapshot timing and contiguity');
add('');
add('`first_seq` is 0 in every stream summary because the file is append-only. Therefore “first seq in the fork/resume” does not measure freshness; the useful comparison is the pre-stop last seq versus the post-stop last seq and the write timestamp of that newest surviving record. Contiguity means no holes inside the surviving prefix; it cannot distinguish a lossless snapshot from a truncated tail.');
add('');
add('For the second stop there is no separate `pre-cold-stop` stream-summary event; the warm-resume stream summary captured immediately before that stop is used as its pre-stop baseline. The memory-proof arm does have a separate pre-cold memory summary. In the tables below, positive `write→snapshot attempt/completion` means the boundary timestamp is later than the newest surviving write.');
add('');
add('| run | boundary | pre-stop last seq | post-stop stream range | Δ seq / wall | contiguous / payload mismatches | newest surviving write | write→snapshot attempt | write→snapshot completion | earliest next-write margin at attempt | citations |');
add('|---|---|---:|---:|---:|---|---|---:|---:|---:|---|');
for (const row of [...firstStopRows, ...secondStopRows]) {
  add(`| ${row.run} | ${row.label} | ${row.beforeSeq} | ${row.afterFirstSeq}..${row.afterLastSeq} (${row.records} records) | +${row.deltaSeq} / ${fmtS(row.deltaWallS)} | ${row.contiguous} / ${row.mismatches} | ${row.afterLastWrite} | ${fmtS(row.writeToAttempt)} | ${fmtS(row.writeToCompletion)} | ${fmtS(row.nextWriteMargin)} | ${row.beforeCitation}; ${row.afterCitation} |`);
}
add('');
add('Findings:');
add('');
add(`- First plain stop: the stopped fork is fresher than the pre-stop sample in every run (${firstStopRows.map((row) => `${row.run} +${row.deltaSeq} records/${fmtS(row.deltaWallS)}`).join('; ')}). Writes after the pre-stop measurement therefore did enter the stop snapshot.`);
add(`- Control-plane stop \`requestedAt\` preceded the newest surviving stream writes in every first and second stop (${[...firstStopRows, ...secondStopRows].map((row) => `${row.run} ${row.label} +${row.writeAfterControlRequest.toFixed(3)} s`).join('; ')}). Capture therefore continued after the stop request in these artifacts, subject to the same cross-clock caveat.`);
add(`- First-stop newest surviving writes were close to, but before, \`lastSnapshotAttemptAt\` (${firstStopRows.map((row) => `${row.run} ${fmtS(row.writeToAttempt)}`).join('; ')}). The same pattern held on second stops (${secondStopRows.map((row) => `${row.run} ${fmtS(row.writeToAttempt)}`).join('; ')}). Completion was later in every case, especially run1 first stop (${fmtS(firstStopRows[0].writeToCompletion)} after the newest surviving write).`);
add(`- Under a zero-overhead nominal-spacing lower bound, the maximum number of additional stream records that could fit before each attempt is: first stop ${firstStopRows.map((row) => `${row.run} ${row.maxPotentialWritesBeforeAttempt}`).join('; ')}; second stop ${secondStopRows.map((row) => `${row.run} ${row.maxPotentialWritesBeforeAttempt}`).join('; ')}. These are maxima under the cadence floor, not observed missing writes.`);
add('- The positive “earliest next-write margin” means that even with zero fsync/readback overhead another stream record could have been timestamped before the attempt timestamp. It does **not** prove one was written; additionally, `wall_ns` is assigned before write+fsync+readback, so even a timestamped record would not necessarily have reached durable storage before a freeze. Conversely, because per-record timing is absent, the artifacts also cannot prove the snapshot was lossless at the freeze point.');
add('- Verdict: **contiguous prefix in every case; tail loss undetermined**. Calling these snapshots lossless would overclaim; calling them observably lossy would also overclaim without an independent source-of-truth write at the boundary.');
add('');
add('### Second-stop memory-proof survival');
add('');
add('Cold-resume memory summaries are cleaner stop-artifact evidence than warm-resume stream summaries because the memory writer does not restart after cold resume. First-stop memory survival remains unavailable because no memory-proof summary was captured inside the plain stopped forks.');
add('');
add('| run | pre-cold last seq | cold-final last seq | Δ seq / wall | newest surviving write | newest write minus stop requestedAt | write→snapshot attempt | earliest next-write margin at attempt | citations |');
add('|---|---:|---:|---:|---|---:|---:|---:|---|');
for (const row of memorySecondStopRows) {
  add(`| ${row.run} | ${row.beforeSeq} | ${row.afterLastSeq} | +${row.deltaSeq} / ${fmtS(row.deltaWallS)} | ${row.afterLastWrite} | ${fmtSignedS(row.writeAfterControlRequest)} | ${fmtS(row.writeToAttempt)} | ${fmtSignedS(row.nextWriteMargin)} | ${row.beforeCitation}; ${row.afterCitation} |`);
}
add('');
for (const row of memorySecondStopRows) {
  if (row.nextWriteMargin < 0) {
    add(`- ${row.run}: final memory write is ${fmtSignedS(row.writeAfterControlRequest)} relative to control-plane stop request and next-write margin is negative (${fmtSignedS(row.nextWriteMargin)}), so no additional memory write could have been timestamped before the attempt under the monotonic-wall/cadence-floor assumptions.`);
  } else {
    add(`- ${row.run}: final memory write is ${fmtSignedS(row.writeAfterControlRequest)} relative to stop request and the positive ${fmtSignedS(row.nextWriteMargin)} next-write margin means at most ${row.maxPotentialWritesBeforeAttempt} memory record(s) could fit before the attempt under the cadence floor.`);
  }
}
add('As with stream, positive margins are bounds on possible tail loss, not observed missing records.');
add('');
add('### Warm resume stream continuation');
add('');
add('| run | pre-first-stop last seq | warm final range / last seq | Δ seq | contiguous | interpretation | citations |');
add('|---|---:|---:|---:|---|---|---|');
for (const run of runs) {
  const pre = summary(run.events.prePlainStream);
  const warm = summary(run.events.warmStream);
  add(`| ${run.label} | ${pre.last_seq} | ${warm.first_seq}..${warm.last_seq} / ${warm.last_seq} | +${warm.last_seq - pre.last_seq} | ${warm.contiguous} | includes post-resume writes; not a clean stop-SNAPSHOT validation | ${cite(run, run.events.prePlainStream)}; ${cite(run, run.events.warmStream)} |`);
}
add('');
add('Warm summaries are contiguous, but the writer was alive again after warm resume and had appended post-resume records before the summary. They demonstrate continuation of the append-only sequence, not whether the stopped snapshot captured every final write. Cold summaries are the better disk-only stop artifact because the writer does not restart there.');
add('');

add('## 3. Write-age survival');
add('');
const totalNested = runs.reduce((acc, run) => acc + run.nestedRecordHits.length, 0);
const totalEscaped = runs.reduce((acc, run) => acc + run.escapedRecordLikeCount, 0);
add(`**Distribution unavailable.** The raw events retain summary objects only (\`first_seq\`, \`last_seq\`, \`last_wall_ns\`, hashes, counts), not the underlying per-record stream/memory rows. A recursive scan found ${totalNested} nested objects carrying both \`seq\` and \`wall_ns\`, and a raw-string scan found ${totalEscaped} escaped record-like \`\\"seq\\":\` payloads across the four JSONL files. Consequently there is no artifact basis for an age distribution, histogram, percentile, or per-record survival curve.`);
add('');
add('The newest surviving write is available as a single point per surface. Ages below are record-timestamp ages: the fixture assigns `wall_ns` before write+fsync+readback, so they are not proof of the later durable-write completion time.');
add('');
add('| run | surface | newest surviving seq/write | relevant boundary | age at boundary | caveat |');
add('|---|---|---:|---|---:|---|');
for (const { run, rf } of successfulForks) {
  add(`| ${run.label} | running-fork stream | seq ${rf.forkStream.last_seq}, ${isoNs(rf.forkStream.last_wall_ns)} | snapshot completed ${rf.events.snapshot.details.completedAt} | ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkStream.last_wall_ns))} | cross-clock heuristic |`);
  add(`| ${run.label} | running-fork stream | seq ${rf.forkStream.last_seq}, ${isoNs(rf.forkStream.last_wall_ns)} | fork created ${rf.events.accepted.ts} | ${fmtS(secondsIsoMinusNs(rf.events.accepted.ts, rf.forkStream.last_wall_ns))} | cross-clock heuristic |`);
  add(`| ${run.label} | running-fork memory | seq ${rf.forkMemory.last_seq}, ${isoNs(rf.forkMemory.last_wall_ns)} | snapshot completed ${rf.events.snapshot.details.completedAt} | ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkMemory.last_wall_ns))} | cross-clock heuristic |`);
  add(`| ${run.label} | running-fork memory | seq ${rf.forkMemory.last_seq}, ${isoNs(rf.forkMemory.last_wall_ns)} | fork created ${rf.events.accepted.ts} | ${fmtS(secondsIsoMinusNs(rf.events.accepted.ts, rf.forkMemory.last_wall_ns))} | cross-clock heuristic |`);
}
for (const row of [...firstStopRows, ...secondStopRows]) {
  add(`| ${row.run} | ${row.label} stream | seq ${row.afterLastSeq}, ${row.afterLastWrite} | snapshot attempt ${row.boundary.attemptAt} | ${fmtS(row.writeToAttempt)} | newest point only; cross-clock heuristic |`);
  add(`| ${row.run} | ${row.label} stream | seq ${row.afterLastSeq}, ${row.afterLastWrite} | snapshot completed ${row.boundary.completedAt} | ${fmtS(row.writeToCompletion)} | newest point only; cross-clock heuristic |`);
}
for (const run of runs) {
  const mem = summary(run.events.coldMemory1);
  const boundary = stopBoundary(run.events.coldPlainStopped);
  if (mem && boundary.attemptAt) {
    add(`| ${run.label} | cold-resume memory-proof file | seq ${mem.last_seq}, ${isoNs(mem.last_wall_ns)} | second-stop snapshot attempt ${boundary.attemptAt} | ${fmtS(secondsIsoMinusNs(boundary.attemptAt, mem.last_wall_ns))} | newest point only; no stopped-fork memory sample exists |`);
    add(`| ${run.label} | cold-resume memory-proof file | seq ${mem.last_seq}, ${isoNs(mem.last_wall_ns)} | second-stop snapshot completed ${boundary.completedAt} | ${fmtS(secondsIsoMinusNs(boundary.completedAt, mem.last_wall_ns))} | newest point only; no stopped-fork memory sample exists |`);
  }
}
add('');
add('No memory-proof summary was captured inside the plain stopped forks, so first-stop memory survival cannot be quantified even as a newest-write point.');
add('');

add('## 4. Lifecycle timing cadence/variance (n=4 where available)');
add('');
add(`| metric | ${runs.map((run) => run.label).join(' | ')} | n | mean | range | sample variance | sample stddev | CV |`);
add(`|---|${runs.map(() => '---:').join('|')}|---:|---:|---:|---:|---:|---:|`);
for (const row of lifecycleRows) {
  add(`| \`${row.key}\` | ${row.values.map((value) => fmtMs(value)).join(' | ')} | ${row.n} | ${fmtMs(row.mean)} | ${fmtMs(row.range)} | ${fmtVarianceMs(row.sampleVariance)} | ${fmtMs(row.sampleStd)} | ${row.cv == null ? 'n/a' : `${row.cv.toFixed(2)}%`} |`);
}
add('');
add('`secondPlainStopMs (raw)` is derived from the raw second-stop `stopped` event latency; unlike first `plainStopMs`, it is not separately promoted into the verdict measurements. Missing running-fork cells are censored by the run1 availability failure, not zero-duration measurements.');
add('');
add(`Instrument note: first-stop \`plainStopMs\` values are polling-observation upper bounds because the harness measures until a later info poll observes \`stopped\`/\`archived\`. The corresponding control-plane \`requestedAt→stoppedAt\` intervals were ${valueList(controlPlaneFirstStopIntervals, fmtS)}. These are instrumentation context, not replacement CLI-observed measurements.`);
add('');
add(`\`coldResumeReadyMs\` excludes the intentional cold wait before resume: ${valueList(runs.map((run) => run.events.coldWaitCompleted?.latencyMs / 1000), fmtS)} (${runs.map((run) => cite(run, run.events.coldWaitCompleted)).join('; ')}).`);
add('');
const rawRequestToReady = successfulForks.map(({ rf }) => secondsIsoDiff(rf.events.ready.ts, rf.events.request.ts));
const rawRequestToAccepted = successfulForks.map(({ rf }) => secondsIsoDiff(rf.events.accepted.ts, rf.events.request.ts));
const rawAcceptedToReady = successfulForks.map(({ rf }) => secondsIsoDiff(rf.events.ready.ts, rf.events.accepted.ts));
add(`\`forkableAfterMs\` has three successful samples: ${successfulForks.map(({ run }) => `${run.label} ${fmtMs(run.measurements.runningFork?.forkableAfterMs)}`).join('; ')}. That artifact-defined value is arm-completion timing: it starts before snapshot waiting and includes the subsequent fork creation/readiness and verification sequence. It is not raw fork-request-to-ready API latency. Across the successful runs, raw lifecycle events show fork request→created ${statRangeText(rawRequestToAccepted, fmtS)}, created→ready ${statRangeText(rawAcceptedToReady, fmtS)}, and request→ready ${statRangeText(rawRequestToReady, fmtS)}. Run1 has no successful value: background snapshot wait timed out at ${fmtMs(run1.measurements.runningForkSnapshotWait?.waitedMs)} with no snapshot and fork failed HTTP 409 (${cite(run1, findEvent(run1.rows, 'background_snapshot_not_observed', 'running-fork'))}; ${cite(run1, findEvent(run1.rows, 'error', 'running-fork'))}).`);
add('');
add(`The dominant spread remains plain stop: ${valueList(runs.map((run) => run.measurements.plainStopMs))}, a ${fmtMs(plainStopLifecycle.range)} range and ${plainStopLifecycle.cv.toFixed(2)}% CV. The distribution is not a smooth four-point spread: runs 2-4 cluster at ${statRangeText(runs.slice(1).map((run) => run.measurements.plainStopMs))}, while run1 is ${fmtMs(run1.measurements.plainStopMs)}. This co-occurs with first-stop snapshot attempt→completion durations of ${runs.map((run) => `${run.label} ${fmtS(secondsIsoDiff(stopBoundary(run.events.plainStopped).completedAt, stopBoundary(run.events.plainStopped).attemptAt))}`).join('; ')}. With n=4 this is stronger variance evidence, but still associational rather than causal.`);
add('');
add(`Warm readiness remained sub-second in all four runs (${statRangeText(runs.map((run) => run.measurements.warmResumeReadyMs))}), although the spread widened to ${fmtMs(warmReadyLifecycle.range)}. Cold readiness did not remain tight: three runs cluster around 3.325-3.330 s, while run3 took ${fmtMs(runs[2].measurements.coldResumeReadyMs)}, producing a ${fmtMs(coldReadyLifecycle.range)} range. The cold readiness suite shows the same complication (${statRangeText(runs.map((run) => run.measurements['cold-resume-readinessSuite']?.totalMs))}).`);
add('');

add('## 5. Boot identity and memory/process survival');
add('');
add('All four runs agree on the central warm/cold identity result: warm resume keeps the verifier-observed current boot ID and IP, while cold resume changes both.');
add('');
add('| run | source boot ID | warm boot ID | cold boot ID | boot result | warm/cold IP result | citations |');
add('|---|---|---|---|---|---|---|');
const bootRowsByRun = runs.map((run) => ({ run, rows: verificationRows(run) }));
for (const { run, rows: bootRows } of bootRowsByRun) {
  const source = bootRows.find((row) => row.label === 'source before stop/fork');
  const warm = bootRows.find((row) => row.label === 'warm resume');
  const cold = bootRows.find((row) => row.label === 'cold resume');
  const bootResult = `warm ${warm.bootId === source.bootId ? 'same' : 'different'} / cold ${cold.bootId === source.bootId ? 'same' : 'different'}`;
  const ipResult = `warm ${warm.ip === source.ip ? 'same' : 'different'} / cold ${cold.ip === source.ip ? 'same' : 'different'}`;
  add(`| ${run.label} | \`${source.bootId}\` | \`${warm.bootId}\` | \`${cold.bootId}\` | ${bootResult} | ${ipResult} | ${cite(run, source.event)}; ${cite(run, warm.event)}; ${cite(run, cold.event)} |`);
}
add('');
add('IP references below use the per-run pseudonyms assigned in the sanitized evidence bundle (see `evidence/README.md`). The same pseudonym always means the same original address within one run, and different pseudonyms mean different addresses within one run. Pseudonyms are assigned per run, so `ip_a` in run1 is not the same address as `ip_a` in another run.');
add('');
add(`The cross-run IP comparison is backed by the verdict identity measurements: ${runs.map((run) => `${run.label} source/warm IP \`${run.pseudonymizeIp(run.measurements.warmResumeIdentityEvidence?.warmIp)}\` vs cold IP \`${run.pseudonymizeIp(run.measurements.coldResumeIdentityEvidence?.coldIp)}\``).join('; ')} (${runs.map((run) => `${measurementCite(run, 'warmResumeIdentityEvidence')}; ${measurementCite(run, 'coldResumeIdentityEvidence')}`).join('; ')}).`);
add('');
add('Memory/process behavior across the corrected double-sample runs:');
add('');
add('| run | running fork | warm resume | cold resume | citations |');
add('|---|---|---|---|---|');
for (const run of runs) {
  const running = memoryPairText(run, 'running-fork', null);
  const warm = memoryPairText(run, 'warm-resume', 'warm-resume');
  const cold = memoryPairText(run, 'cold-resume', 'cold-resume');
  add(`| ${run.label} | ${running.text} | ${warm.text} | ${cold.text} | running: ${running.citations}; warm: ${warm.citations}; cold: ${cold.citations} |`);
}
add('');
add(`Related run1 methodology check: its pre-cold baseline ended at seq ${summary(run1.events.preColdMemory).last_seq} and its single cold-resume sample at seq ${summary(run1.events.coldMemory1).last_seq}, but that apparent +${summary(run1.events.coldMemory1).last_seq - summary(run1.events.preColdMemory).last_seq} advancement is not post-resume process evidence. The cold sample's newest write timestamp is ${isoNs(summary(run1.events.coldMemory1).last_wall_ns)}, before the second-stop snapshot attempt ${stopBoundary(run1.events.coldPlainStopped).attemptAt}; those extra writes were simply captured in the final stop snapshot (${cite(run1, run1.events.preColdMemory)}; ${cite(run1, run1.events.coldMemory1)}). The double-sample design in runs 2-4 avoids that misread.`);
add('');
const run1WarmMemorySummary = summary(run1.events.warmMemory1);
const run1ColdMemorySummary = summary(run1.events.coldMemory1);
const run1WarmWriteAfterReady = (run1WarmMemorySummary.last_wall_ns / 1e6 - Date.parse(run1.events.warmResumeReady.ts)) / 1000;
const run1WarmWriteAfterFirstStopCompletion = (run1WarmMemorySummary.last_wall_ns / 1e6 - Date.parse(stopBoundary(run1.events.plainStopped).completedAt)) / 1000;
const run1ColdReadyAfterWrite = (Date.parse(run1.events.coldResumeReady.ts) - run1ColdMemorySummary.last_wall_ns / 1e6) / 1000;
const run1ColdSampleAfterWrite = (Date.parse(run1.events.coldMemory1.ts) - run1ColdMemorySummary.last_wall_ns / 1e6) / 1000;
add(`Run1's timestamps still point the same way after that correction: the warm sample's newest write (${isoNs(run1WarmMemorySummary.last_wall_ns)}) is ${fmtSignedS(run1WarmWriteAfterReady)} relative to harness-observed warm-ready time and ${fmtSignedS(run1WarmWriteAfterFirstStopCompletion)} relative to first-stop snapshot completion, positive evidence that the writer continued after warm resume. The cold sample's newest write is ${fmtS(run1ColdReadyAfterWrite)} before cold-ready and ${fmtS(run1ColdSampleAfterWrite)} before the cold sample command, so there is no post-cold writer continuation in that run either. These run1 inferences use single samples and cross-clock timestamp comparison, so the double-sample design in runs 2-4 remains the cleaner evidence.`);
add('');
add('| run | surface | current boot ID read by verifier | boot relation | ready IP | IP relation | citations |');
add('|---|---|---|---|---|---|---|');
for (const { run, rows: bootRows } of bootRowsByRun) {
  const sourceBoot = bootRows.find((row) => row.label === 'source before stop/fork')?.bootId;
  const sourceIp = bootRows.find((row) => row.label === 'source before stop/fork')?.ip;
  for (const row of bootRows) {
    const relation = row.bootId === sourceBoot ? 'same as source' : 'different from source';
    const ipRelation = row.ip && row.ip === sourceIp ? 'same as source' : 'different from source';
    const displayIp = row.ip == null ? 'n/a' : run.pseudonymizeIp(row.ip);
    add(`| ${run.label} | ${row.label} | \`${row.bootId}\` | ${relation} | \`${displayIp}\` | ${ipRelation} | ${cite(run, row.event)}; ${cite(run, row.readyEvent)} |`);
  }
}
add('');
add(`Warm resume kept the source boot ID and source IP in every run; cold resume changed both in every run. The running and stopped forks also ran under different boot IDs and different IPs, as expected for fresh machines. Verdict hydration evidence agrees with the warm/cold interpretation: ${runs.map((run) => `${run.label} warmHydrated=${run.measurements.warmResumeIdentityEvidence?.warmHydrated}, coldHydrated=${run.measurements.coldResumeIdentityEvidence?.coldHydrated}`).join('; ')}. IP and hydration evidence is correlational, unlike the verifier-read boot ID and memory-process advancement.`);
add('');
const exclusionSummary = bootRowsByRun.map(({ run, rows: bootRows }) => {
  const warmAssessment = bootRows.find((row) => row.label === 'warm resume')?.event?.details?.assessment;
  const coldAssessment = bootRows.find((row) => row.label === 'cold resume')?.event?.details?.assessment;
  return `${run.label} warm unexpected=${warmAssessment?.unexpectedPresent?.length ?? 'n/a'}, cold unexpected=${coldAssessment?.unexpectedPresent?.length ?? 'n/a'}`;
}).join('; ');
add(`Exclusion-control evidence points the same way: ${exclusionSummary}. Warm preservation of exclusion-control files supports the same-machine-warm interpretation, while their absence after cold resume is consistent with a fresh machine. It is supportive evidence, not independent proof of boot identity.`);
add('');
add('Methodological point: the memory-proof file\'s `boot_ids` array is historical file content, not a current-boot probe. In warm resume it contains only the source boot ID because the original process survived and kept appending. In cold resume it also contains only the source boot ID because the original process never wrote again. Therefore the cold array cannot be read as evidence that the boot ID stayed the same. The decisive evidence is the verifier\'s `current_boot_id` above, supported secondarily by memory advancement and the correlational IP/hydration evidence.');
add('');

add('## Cross-run cadence contradiction');
add('');
add(`All four raw start commands used \`--interval-ms ${run1.streamNominalMs}\` for stream and \`--interval-ms ${run1.memoryNominalMs}\` for memory-proof (${runs.map((run) => `${cite(run, run.streamStarted)}; ${cite(run, run.memoryStarted)}`).join('; ')}). Thus the nominal artifact cadence is ${(1000 / run1.streamNominalMs).toFixed(1)} Hz stream and ${(1000 / run1.memoryNominalMs).toFixed(1)} Hz memory-proof, not the ~4 Hz/250 ms stream cadence stated in the task context. Empirical endpoint averages are slightly slower than nominal because each iteration also performs write+fsync+readback; across successful fork brackets they were ${statRangeText(successfulForks.map(({ rf }) => rf.avgStreamPeriodMs), (value) => fmtMs(value, 4))} stream and ${statRangeText(successfulForks.map(({ rf }) => rf.avgMemoryPeriodMs), (value) => fmtMs(value, 4))} memory.`);
add('');

add('## What can and cannot be claimed');
add('');
add('### Supported claims, scoped to these exact artifacts');
add('');
add(`1. In the three successful running forks, the fixture process/memory state did not resume: memory-proof remained frozen across two post-fork samples (${successfulForks.map(({ run, rf }) => `${run.label} seq ${rf.forkMemory.last_seq}→${summary(rf.events.memory2).last_seq}`).join('; ')}). The direct pre-fork-source versus fork embedded-write gaps were ${successfulForks.map(({ run, rf }) => `${run.label} ${rf.directMemorySeqGap} records/${fmtS(rf.directMemoryWallGapS, 6)}`).join('; ')}.`);
add(`2. The post-snapshot marker control was absent from every successful running fork (${successfulForks.map(({ run, rf }) => cite(run, rf.events.markerProbe)).join('; ')}), so the harness distinguished snapshot contents from later source writes in those samples.`);
add(`3. Stop snapshots captured contiguous stream prefixes extending beyond the pre-stop samples: first-stop deltas ${firstStopRows.map((row) => `${row.run} +${row.deltaSeq}`).join('; ')}; second-stop deltas ${secondStopRows.map((row) => `${row.run} +${row.deltaSeq}`).join('; ')}. No payload hash mismatches were reported.`);
add(`4. Second-stop memory-proof files also extended beyond their pre-cold baselines (${memorySecondStopRows.map((row) => `${row.run} +${row.deltaSeq}`).join('; ')}). Under the monotonic-wall/cadence-floor assumptions, the per-run possible-tail bounds are enumerated in the memory table above; positive margins remain possible tail loss, not observed loss.`);
add(`5. Warm resume preserved process/memory state in the three corrected double-sample measurements (${successfulForks.map(({ run }) => `${run.label} ${memoryPairText(run, 'warm-resume', 'warm-resume').text}`).join('; ')}). Cold resume did not advance memory-proof in those runs. Across all four runs, verifier-observed current boot ID stayed unchanged on warm resume and changed on cold resume, with IP evidence pointing the same way.`);
add(`6. Plain-stop latency was highly variable across n=4 (${valueList(runs.map((run) => run.measurements.plainStopMs), (value) => fmtS(value / 1000))}). Warm resume stayed sub-second in all four runs, while cold resume had three ~3.3 s samples and one ${fmtS(runs[2].measurements.coldResumeReadyMs / 1000)} outlier.`);
add('');
add('### Not supported by the artifacts');
add('');
add('1. No exact stream sequence at fork creation: no pre-fork source stream summary was captured, and per-record stream rows are absent. Stream seq gaps at creation are cadence-bound intervals, not direct measurements.');
add('2. No write-age survival distribution: only newest-record summary timestamps survive in the events.');
add('3. No proof that plain-stop snapshots are lossless. Contiguity excludes interior holes but not tail loss; the positive next-write margins only show possible missing writes under a cadence lower bound.');
add('4. No cross-machine clock ordering proof. Sandbox `wall_ns` timestamps and control-plane/harness ISO timestamps appear close, but the artifacts do not quantify clock skew. The verdict itself labels snapshot timestamp comparison an operational heuristic.');
add('5. No general Boat platform claim. Successful running-fork evidence is n=3 and failed running-fork evidence is n=1; lifecycle timing is n=4 where all runs completed the arm. The outcome split supports a variance warning, not an availability probability, percentile, or SLA claim. Same-IP evidence is correlational even though current boot ID and memory advancement are much stronger identity evidence.');
add('');

fs.writeFileSync(outputPath, `${lines.join('\n')}\n`);
console.log(JSON.stringify({ outputPath, bytes: fs.statSync(outputPath).size, lines: lines.length }, null, 2));
