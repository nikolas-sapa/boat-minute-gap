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
const run2 = runs[1];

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
  if (!events.snapshot || !events.preMemory || !events.stream || !events.memory1) return { available: false, events };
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

const rf = runningForkAnalysis(run2);
const run1SnapshotMiss = findEvent(run1.rows, 'background_snapshot_not_observed', 'running-fork');
const run1ForkError = run1.rows.find((row) => row.event === 'error' && row.arm === 'running-fork' && row.details?.phase === 'fork_stream');

function timingStatsRow(key, run1Value, run2Value) {
  const values = [run1Value, run2Value].filter((value) => typeof value === 'number');
  const mean = values.reduce((acc, value) => acc + value, 0) / values.length;
  const range = values.length > 1 ? Math.max(...values) - Math.min(...values) : null;
  const sampleVariance = values.length > 1 ? values.reduce((acc, value) => acc + (value - mean) ** 2, 0) / (values.length - 1) : null;
  const sampleStd = sampleVariance == null ? null : Math.sqrt(sampleVariance);
  return {
    key,
    run1: run1Value,
    run2: run2Value,
    n: values.length,
    mean,
    range,
    sampleVariance,
    sampleStd,
    cv: sampleStd == null ? null : sampleStd / mean * 100,
  };
}

function lifecycleTable() {
  const rowsOut = [];
  const keys = ['createReadyMs', 'plainStopMs', 'warmResumeReadyMs', 'coldResumeReadyMs'];
  for (const key of keys) rowsOut.push(timingStatsRow(key, run1.measurements[key], run2.measurements[key]));
  rowsOut.push(timingStatsRow('secondPlainStopMs (raw)', run1.events.coldPlainStopped?.latencyMs, run2.events.coldPlainStopped?.latencyMs));
  rowsOut.push({
    key: 'forkableAfterMs',
    run1: null,
    run2: run2.measurements.runningFork?.forkableAfterMs ?? null,
    n: 1,
    mean: run2.measurements.runningFork?.forkableAfterMs ?? null,
    range: null,
    sampleVariance: null,
    sampleStd: null,
    cv: null,
  });
  return rowsOut;
}

const lifecycleRows = lifecycleTable();
const plainStopLifecycle = lifecycleRows.find((row) => row.key === 'plainStopMs');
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
if (rf.available) {
  const created = rf.boundaries.find((row) => row.label === 'fork created/accepted');
  add(`| running-fork memory staleness, directly measured anchor | ${rf.directMemorySeqGap} records = ${fmtS(rf.directMemoryWallGapS)} of embedded-write time; ${(rf.directMemorySeqGap * run2.memoryNominalMs / 1000).toFixed(1)} s nominal | exact for pre-fork source seq ${rf.preMemory.last_seq} vs fork seq ${rf.forkMemory.last_seq}; not exactly fork creation |`);
  add(`| running-fork staleness at fork created/accepted | memory seq gap ${created.memoryGap} (${created.memoryNominal} nominal); stream seq gap ${created.streamGap} (${created.streamNominal} nominal) | cadence-bound inference, because no source stream summary or per-record timestamps exist at creation |`);
  add(`| newest running-fork writes age at fork creation | stream ${fmtS(created.streamBoundaryAge)}; memory ${fmtS(created.memoryBoundaryAge)} | embedded sandbox write timestamp vs control-plane/harness creation timestamp; clock-skew heuristic |`);
  add(`| running-fork snapshot-cut placement | newest surviving writes are ${fmtS((rf.forkStream.last_wall_ns / 1e6 - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} stream / ${fmtS((rf.forkMemory.last_wall_ns / 1e6 - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} memory after attempt, and ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkStream.last_wall_ns))} stream / ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkMemory.last_wall_ns))} memory before completion | effective cut inside snapshot window; cross-clock heuristic |`);
} else {
  add('| running-fork staleness | unavailable | no successful running fork in run2 artifact |');
}
const firstStopRows = runs.map((run) => streamRow(run, 'first plain stop → stopped fork', run.events.prePlainStream, run.events.stoppedForkStream, run.events.plainStopped, run.streamNominalMs, run.events.plainStopAccepted));
const secondStopRows = runs.map((run) => streamRow(run, 'second plain stop → cold resume', run.events.warmStream, run.events.coldStream, run.events.coldPlainStopped, run.streamNominalMs, run.events.coldPlainStopAccepted));
const memorySecondStopRows = runs.map((run) => memoryStopRow(run, run.events.preColdMemory, run.events.coldMemory1, run.events.coldPlainStopped, run.memoryNominalMs, run.events.coldPlainStopAccepted));
const firstAges = firstStopRows.map((row) => row.writeToAttempt);
const secondAges = secondStopRows.map((row) => row.writeToAttempt);
add(`| first-stop newest surviving stream write vs snapshot attempt | ${firstAges.map((value) => fmtS(value)).join(' / ')} (run1/run2) | contiguous prefixes; tail-loss cannot be proved or excluded |`);
add(`| second-stop newest surviving stream write vs snapshot attempt | ${secondAges.map((value) => fmtS(value)).join(' / ')} (run1/run2) | same prefix/clock caveats |`);
add(`| second-stop newest surviving memory write vs snapshot attempt | ${memorySecondStopRows.map((row) => fmtS(row.writeToAttempt)).join(' / ')} (run1/run2) | cadence-floor/cross-clock heuristic: run1 no further memory write fits before attempt; run2 at most 1 |`);
add(`| writer cadence in artifacts | stream nominal ${run2.streamNominalMs} ms (~${(1000 / run2.streamNominalMs).toFixed(1)} Hz); memory nominal ${run2.memoryNominalMs} ms (~${(1000 / run2.memoryNominalMs).toFixed(1)} Hz) | raw start commands contradict the stale “~4 Hz / 250 ms stream” context |`);
add(`| stop timing spread | plainStopMs run1 ${fmtMs(run1.measurements.plainStopMs)} vs run2 ${fmtMs(run2.measurements.plainStopMs)}; range ${fmtMs(Math.abs(run1.measurements.plainStopMs - run2.measurements.plainStopMs))} | n=2 only |`);
add(`| boot identity in both runs | warm current boot ID/IP unchanged; cold current boot ID/IP changed | verifier independently reads current boot ID; memory-file \`boot_ids\` alone are not sufficient on cold resume |`);
add('');
add(`The only minute-scale observation is availability, not successful-fork data staleness: run1 never observed a completed background snapshot after ${fmtS(run1SnapshotMiss.latencyMs / 1000)} and its fork failed with HTTP ${run1ForkError.details.line.status} (${cite(run1, run1SnapshotMiss)} and ${cite(run1, run1ForkError)}). In successful run2, measured/inferred data staleness was seconds-scale, not minute-scale.`);
add('');

add('## 1. Running-fork staleness (run2)');
add('');
if (!rf.available) {
  add('Run2 does not contain a successful running-fork arm, so this question cannot be answered from the artifacts.');
} else {
  add('### Timeline anchors');
  add('');
  add('| anchor | time/value | citation |');
  add('|---|---:|---|');
  add(`| stream writer start command | startedAt ${run2.streamStarted?.details?.result?.jsonLines?.[0]?.startedAt ?? 'n/a'}; nominal interval ${run2.streamNominalMs} ms | ${cite(run2, run2.streamStarted)} |`);
  add(`| background snapshot attempt | ${rf.events.snapshot.details.attemptAt} | ${cite(run2, rf.events.snapshot)} |`);
  add(`| background snapshot completed | ${rf.events.snapshot.details.completedAt} | ${cite(run2, rf.events.snapshot)} |`);
  add(`| snapshot attempt→completion duration | ${fmtS((Date.parse(rf.events.snapshot.details.completedAt) - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} | same event |`);
  add(`| post-snapshot marker write | ${isoNs(rf.markerWallNs)} embedded wall; exists in fork = ${rf.markerExistsInFork} (therefore absent) | ${cite(run2, rf.events.marker)}; ${cite(run2, rf.events.markerProbe)} |`);
  add(`| pre-fork source memory summary | last_seq ${rf.preMemory.last_seq}, last write ${isoNs(rf.preMemory.last_wall_ns)} | ${cite(run2, rf.events.preMemory)} |`);
  add(`| fork requested / created / ready | ${rf.events.request.ts} / ${rf.events.accepted.ts} / ${rf.events.ready.ts} | ${cite(run2, rf.events.request)}; ${cite(run2, rf.events.accepted)}; ${cite(run2, rf.events.ready)} |`);
  add(`| fork stream summary | records ${rf.forkStream.records}, seq ${rf.forkStream.first_seq}..${rf.forkStream.last_seq}, contiguous=${rf.forkStream.contiguous}, last write ${isoNs(rf.forkStream.last_wall_ns)} | ${cite(run2, rf.events.stream)} |`);
  add(`| fork memory samples | last_seq ${rf.forkMemory.last_seq} then ${summary(rf.events.memory2).last_seq}; frozen delta ${rf.memoryFrozenDelta}; last write ${isoNs(rf.forkMemory.last_wall_ns)} | ${cite(run2, rf.events.memory1)}; ${cite(run2, rf.events.memory2)} |`);
  add('');
  add(`Snapshot-window placement: the newest surviving stream write is ${fmtS((rf.forkStream.last_wall_ns / 1e6 - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} **after** the reported snapshot attempt and ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkStream.last_wall_ns))} **before** reported completion. For memory the same placement is ${fmtS((rf.forkMemory.last_wall_ns / 1e6 - Date.parse(rf.events.snapshot.details.attemptAt)) / 1000)} after attempt and ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkMemory.last_wall_ns))} before completion. Thus the effective background-snapshot data cut falls inside the ${fmtS(secondsIsoDiff(rf.events.snapshot.details.completedAt, rf.events.snapshot.details.attemptAt))} attempt→completion window, much closer to completion than attempt in this sample. The newest memory write is ${fmtS(secondsNsDelta(rf.forkMemory.last_wall_ns, rf.forkStream.last_wall_ns))} newer than the newest stream write, but the different 100 ms/500 ms cadence phases mean this small offset is not evidence for or against a file-atomic cut. This uses mixed sandbox/control-plane clocks and is therefore an operational heuristic, not a proof of internal snapshot ordering.`);
  add('');
  add('### Directly measured memory alignment');
  add('');
  add(`At the pre-fork source memory summary, source memory was at seq ${rf.preMemory.last_seq} while the fork contained through seq ${rf.forkMemory.last_seq}: **${rf.directMemorySeqGap} records**. The embedded write timestamps differ by **${fmtS(rf.directMemoryWallGapS, 6)}** (${isoNs(rf.forkMemory.last_wall_ns)} vs ${isoNs(rf.preMemory.last_wall_ns)}). At the memory writer's nominal ${run2.memoryNominalMs} ms cadence, 3 records is **${(rf.directMemorySeqGap * run2.memoryNominalMs / 1000).toFixed(1)} s**. This is the cleanest exact staleness measurement because both timestamps were written by the same memory-proof process on the source clock.`);
  add('');
  add('There was **no pre-fork source stream summary**. The first stream summary in the running-fork arm is from the fork itself, so exact stream sequence alignment at fork creation is not present as a direct measurement.');
  add('');
  add('### Cadence-bound alignment at lifecycle boundaries');
  add('');
  add(`Method: stream seq ${rf.streamAnchor.aSeq} at ${isoNs(rf.streamAnchor.aNs)} and seq ${rf.streamAnchor.bSeq} at ${isoNs(rf.streamAnchor.bNs)} bracket the fork-creation interval with no stop in between; memory seq ${rf.memoryAnchor.aSeq} at ${isoNs(rf.memoryAnchor.aNs)} and seq ${rf.memoryAnchor.bSeq} at ${isoNs(rf.memoryAnchor.bNs)} do the same. The fixture stamps \`wall_ns\` before write+fsync+readback and then sleeps for the nominal interval, so the next record timestamp is normally nominal-sleep plus positive post-write work later, assuming no wall-clock adjustment. That yields narrow earliest/latest write windows for intermediate records. Average observed periods across these brackets were ${fmtMs(rf.avgStreamPeriodMs, 4)} per stream record and ${fmtMs(rf.avgMemoryPeriodMs, 4)} per memory record, including fsync/readback overhead. This is an inference method, not per-record measurement.`);
  add('');
  add('| boundary | source memory seq | memory seq missing from fork | memory write-time span missing | source stream seq | stream seq missing from fork | stream write-time span missing | newest surviving write age at boundary (stream / memory) |');
  add('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of rf.boundaries) {
    add(`| ${row.label} (${row.iso}) | ${seqRangeText(row.memoryWindow)} | ${row.memoryGap} (${row.memoryNominal} nominal) | ${rangeText(row.memoryWallRange)} | ${seqRangeText(row.streamWindow)} | ${row.streamGap} (${row.streamNominal} nominal) | ${rangeText(row.streamWallRange)} | ${fmtS(row.streamBoundaryAge)} / ${fmtS(row.memoryBoundaryAge)} |`);
  }
  add('');
  const created = rf.boundaries.find((row) => row.label === 'fork created/accepted');
  const completed = rf.boundaries.find((row) => row.label === 'snapshot completed (control plane)');
  add('The `fork_accepted` output line does not carry a remote creation timestamp; the creation time used below is the harness event timestamp when that `created` line was observed. The request and ready rows are included as sensitivity bounds.');
  add('');
  add(`Interpretation at **fork created/accepted** (${created.iso}, ${created.citation}): memory staleness is cadence-bound at **seq gap ${created.memoryGap}** (**${created.memoryNominal} nominal**, write-time span ${rangeText(created.memoryWallRange)}); stream staleness is **seq gap ${created.streamGap}** (**${created.streamNominal} nominal**, write-time span ${rangeText(created.streamWallRange)}). The newest surviving stream write was already ${fmtS(created.streamBoundaryAge)} old at the creation boundary and the newest surviving memory write ${fmtS(created.memoryBoundaryAge)} old, but those boundary ages include the partial cadence interval after the source's newest write and use cross-clock timestamps.`);
  add('');
  add(`At control-plane snapshot completion (${completed.iso}), the same bounds imply source memory seq ${seqRangeText(completed.memoryWindow)} and stream seq ${seqRangeText(completed.streamWindow)}, while the fork contains memory seq ${rf.forkMemory.last_seq} and stream seq ${rf.forkStream.last_seq}. Thus records written **before the reported completion timestamp** were absent from the fork: about ${completed.memoryGap} memory records and ${completed.streamGap} stream records. Equivalently, the newest surviving stream/memory writes were ${fmtS(completed.streamBoundaryAge)} / ${fmtS(completed.memoryBoundaryAge)} older than completion. This is evidence that the snapshot's data cut is not the completion timestamp; it is not evidence of a minute-scale cut in this successful sample.`);
  add('');
  add(`Control validation: the post-snapshot marker was written at ${isoNs(rf.markerWallNs)}, after the harness observed completion, and was absent from the fork (${cite(run2, rf.events.markerProbe)}). The memory-proof process did not resume in the fork: two samples ${fmtS(secondsIsoDiff(rf.events.memory2.ts, rf.events.memory1.ts))} apart both ended at seq ${rf.forkMemory.last_seq} (${cite(run2, rf.events.memory1)}; ${cite(run2, rf.events.memory2)}).`);
  add('');
  add('### Run1 contrast: minute-scale snapshot availability, not minute-scale fork staleness');
  add('');
  add(`The harness waited for a background snapshot whose control-plane completion timestamp was newer than fixture-write completion (\`afterMs\`). In run1 that cutoff was ${new Date(run1SnapshotMiss.details.afterMs).toISOString()}; after ${run1SnapshotMiss.details.polls} polls and ${fmtS(run1SnapshotMiss.latencyMs / 1000)}, no qualifying completed snapshot was observed (timeout setting ${(run1SnapshotMiss.details.timeoutMs / 1000).toFixed(0)} s). The subsequent fork failed with HTTP ${run1ForkError.details.line.status}: “${run1ForkError.details.line.error}” (${cite(run1, run1SnapshotMiss)}; ${cite(run1, run1ForkError)}).`);
  add('');
  add(`In run2 the cutoff was ${new Date(rf.events.snapshot.details.afterMs).toISOString()}; the observed completion timestamp ${rf.events.snapshot.details.completedAt} was ${fmtS((Date.parse(rf.events.snapshot.details.completedAt) - rf.events.snapshot.details.afterMs) / 1000)} later, and the polling loop first observed it ${fmtS(rf.events.snapshot.latencyMs / 1000)} after polling began. Thus the minute-scale effect in this pair is run1's failure to become forkable, not minute-scale data staleness in the successful run2 fork.`);
}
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
add('- First plain stop: the stopped fork is fresher than the pre-stop sample by 20 records/2.095 s in run1 and 12 records/1.217 s in run2. Writes after the pre-stop measurement therefore did enter the stop snapshot.');
add(`- Control-plane stop \`requestedAt\` preceded the newest surviving stream writes: run1 first stop ${firstStopRows[0].controlRequestedAt} → ${firstStopRows[0].afterLastWrite} (+${firstStopRows[0].writeAfterControlRequest.toFixed(3)} s); run2 first stop ${firstStopRows[1].controlRequestedAt} → ${firstStopRows[1].afterLastWrite} (+${firstStopRows[1].writeAfterControlRequest.toFixed(3)} s); run1 second stop +${secondStopRows[0].writeAfterControlRequest.toFixed(3)} s; run2 second stop +${secondStopRows[1].writeAfterControlRequest.toFixed(3)} s. Capture therefore continued after the stop request in these artifacts (${firstStopRows[0].stopAcceptedCitation}; ${firstStopRows[1].stopAcceptedCitation}; ${secondStopRows[0].stopAcceptedCitation}; ${secondStopRows[1].stopAcceptedCitation}), subject to the same cross-clock caveat.`);
add('- In both first stops, the newest surviving stream write is close to, but before, `lastSnapshotAttemptAt` (0.223 s run1; 0.142 s run2). In both second stops the same pattern repeats (0.161 s run1; 0.179 s run2). Completion is much later, especially run1 first stop (13.722 s after the newest surviving write).');
add(`- Under a zero-overhead nominal-spacing lower bound, at most ${firstStopRows[0].maxPotentialWritesBeforeAttempt} additional stream records could fit before the run1 first-stop attempt, ${firstStopRows[1].maxPotentialWritesBeforeAttempt} before the run2 first-stop attempt, and ${secondStopRows[0].maxPotentialWritesBeforeAttempt}/${secondStopRows[1].maxPotentialWritesBeforeAttempt} before the run1/run2 second-stop attempts. These are maxima under the cadence floor, not observed missing writes.`);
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
add(`Interpretation: run1's final memory write is ${fmtSignedS(memorySecondStopRows[0].writeAfterControlRequest)} relative to control-plane stop request and there is negative next-write margin (${fmtSignedS(memorySecondStopRows[0].nextWriteMargin)}) before the attempt, so no additional memory write could have been timestamped before the attempt under the monotonic-wall/cadence-floor assumptions. Run2's final memory write is ${fmtSignedS(memorySecondStopRows[1].writeAfterControlRequest)} relative to stop request, while the positive ${fmtSignedS(memorySecondStopRows[1].nextWriteMargin)} next-write margin means at most ${memorySecondStopRows[1].maxPotentialWritesBeforeAttempt} memory record could fit before the attempt under the cadence floor. As with stream, that is a bound on possible tail loss, not an observed missing record.`);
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
add(`**Distribution unavailable.** The raw events retain summary objects only (\`first_seq\`, \`last_seq\`, \`last_wall_ns\`, hashes, counts), not the underlying per-record stream/memory rows. A recursive scan found ${totalNested} nested objects carrying both \`seq\` and \`wall_ns\`, and a raw-string scan found ${totalEscaped} escaped record-like \`\\"seq\\":\` payloads across both JSONL files. Consequently there is no artifact basis for an age distribution, histogram, percentile, or per-record survival curve.`);
add('');
add('The newest surviving write is available as a single point per surface. Ages below are record-timestamp ages: the fixture assigns `wall_ns` before write+fsync+readback, so they are not proof of the later durable-write completion time.');
add('');
add('| run | surface | newest surviving seq/write | relevant boundary | age at boundary | caveat |');
add('|---|---|---:|---|---:|---|');
if (rf.available) {
  add(`| run2 | running-fork stream | seq ${rf.forkStream.last_seq}, ${isoNs(rf.forkStream.last_wall_ns)} | snapshot completed ${rf.events.snapshot.details.completedAt} | ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkStream.last_wall_ns))} | cross-clock heuristic |`);
  add(`| run2 | running-fork stream | seq ${rf.forkStream.last_seq}, ${isoNs(rf.forkStream.last_wall_ns)} | fork created ${rf.events.accepted.ts} | ${fmtS(secondsIsoMinusNs(rf.events.accepted.ts, rf.forkStream.last_wall_ns))} | cross-clock heuristic |`);
  add(`| run2 | running-fork memory | seq ${rf.forkMemory.last_seq}, ${isoNs(rf.forkMemory.last_wall_ns)} | snapshot completed ${rf.events.snapshot.details.completedAt} | ${fmtS(secondsIsoMinusNs(rf.events.snapshot.details.completedAt, rf.forkMemory.last_wall_ns))} | cross-clock heuristic |`);
  add(`| run2 | running-fork memory | seq ${rf.forkMemory.last_seq}, ${isoNs(rf.forkMemory.last_wall_ns)} | fork created ${rf.events.accepted.ts} | ${fmtS(secondsIsoMinusNs(rf.events.accepted.ts, rf.forkMemory.last_wall_ns))} | cross-clock heuristic |`);
}
for (const [index, row] of [...firstStopRows, ...secondStopRows].entries()) {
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

add('## 4. Lifecycle timing cadence/variance (n=2 where available)');
add('');
add('| metric | run1 | run2 | n | mean | range | sample variance | sample stddev | CV |');
add('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const row of lifecycleRows) {
  add(`| \`${row.key}\` | ${fmtMs(row.run1)} | ${fmtMs(row.run2)} | ${row.n} | ${fmtMs(row.mean)} | ${fmtMs(row.range)} | ${fmtVarianceMs(row.sampleVariance)} | ${fmtMs(row.sampleStd)} | ${row.cv == null ? 'n/a' : `${row.cv.toFixed(2)}%`} |`);
}
add('');
add('`secondPlainStopMs (raw)` is derived from the raw second-stop `stopped` event latency; unlike first `plainStopMs`, it is not separately promoted into the verdict measurements.');
add('');
add(`Instrument note: first-stop \`plainStopMs\` values are polling-observation upper bounds because the harness measures until a later info poll observes \`stopped\`/\`archived\`. The corresponding control-plane \`requestedAt→stoppedAt\` intervals were ${fmtS(controlPlaneFirstStopIntervals[0])} in run1 and ${fmtS(controlPlaneFirstStopIntervals[1])} in run2. These are instrumentation context, not replacement CLI-observed measurements.`);
add('');
add(`\`coldResumeReadyMs\` excludes the intentional cold wait before resume: ${fmtS(run1.events.coldWaitCompleted?.latencyMs / 1000)} in run1 and ${fmtS(run2.events.coldWaitCompleted?.latencyMs / 1000)} in run2 (${cite(run1, run1.events.coldWaitCompleted)}; ${cite(run2, run2.events.coldWaitCompleted)}).`);
add('');
add(`\`forkableAfterMs\` has only one successful sample. Run2 reports ${fmtMs(run2.measurements.runningFork?.forkableAfterMs)} (${measurementCite(run2, 'runningFork')}), but that artifact-defined value is arm-completion timing: it starts before snapshot waiting and includes the subsequent fork creation/readiness and verification sequence. It is not raw fork-request-to-ready API latency. Raw lifecycle events instead show fork request→created ${fmtS(secondsIsoDiff(rf.events.accepted.ts, rf.events.request.ts))}, created→ready ${fmtS(secondsIsoDiff(rf.events.ready.ts, rf.events.accepted.ts))}, and request→ready ${fmtS(secondsIsoDiff(rf.events.ready.ts, rf.events.request.ts))} in run2. Run1 has no successful value: background snapshot wait timed out at ${fmtMs(run1.measurements.runningForkSnapshotWait?.waitedMs)} with no snapshot and fork failed HTTP 409 (${cite(run1, findEvent(run1.rows, 'background_snapshot_not_observed', 'running-fork'))}; ${cite(run1, findEvent(run1.rows, 'error', 'running-fork'))}).`);
add('');
add(`The dominant spread is plain stop: ${fmtMs(run1.measurements.plainStopMs)} vs ${fmtMs(run2.measurements.plainStopMs)}, a ${fmtMs(Math.abs(run1.measurements.plainStopMs - run2.measurements.plainStopMs))} range and ${plainStopLifecycle.cv.toFixed(2)}% CV. This co-occurs with first-stop snapshot attempt→completion durations of ${fmtS(secondsIsoDiff(stopBoundary(run1.events.plainStopped).completedAt, stopBoundary(run1.events.plainStopped).attemptAt))} in run1 versus ${fmtS(secondsIsoDiff(stopBoundary(run2.events.plainStopped).completedAt, stopBoundary(run2.events.plainStopped).attemptAt))} in run2. With n=2 this is associational, not causal.`);
add('');

add('## 5. Boot identity and memory/process survival');
add('');
add('Both runs agree on the central warm/cold identity result: warm resume keeps the verifier-observed current boot ID and IP, while cold resume changes both.');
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
add('IP references below use the per-run pseudonyms assigned in the sanitized evidence bundle (see `evidence/README.md`). The same pseudonym always means the same original address within one run, and different pseudonyms mean different addresses within one run. Pseudonyms are assigned per run, so `ip_a` in run1 is not the same address as `ip_a` in run2.');
add('');
add(`The cross-run IP comparison is backed by the verdict identity measurements: run1 source/warm IP \`${run1.pseudonymizeIp(run1.measurements.warmResumeIdentityEvidence?.warmIp)}\` vs cold IP \`${run1.pseudonymizeIp(run1.measurements.coldResumeIdentityEvidence?.coldIp)}\`; run2 source/warm IP \`${run2.pseudonymizeIp(run2.measurements.warmResumeIdentityEvidence?.warmIp)}\` vs cold IP \`${run2.pseudonymizeIp(run2.measurements.coldResumeIdentityEvidence?.coldIp)}\` (${measurementCite(run1, 'warmResumeIdentityEvidence')}; ${measurementCite(run1, 'coldResumeIdentityEvidence')}; ${measurementCite(run2, 'warmResumeIdentityEvidence')}; ${measurementCite(run2, 'coldResumeIdentityEvidence')}).`);
add('');
add('Memory/process behavior in run2, because it explains why the historical file boot arrays are insufficient:');
add('');
add('| surface | memory-proof sequence behavior | citations |');
add('|---|---:|---|');
if (rf.available) add(`| running fork | ${rf.forkMemory.last_seq}→${summary(rf.events.memory2).last_seq} (delta ${rf.memoryFrozenDelta}); process not alive | ${cite(run2, rf.events.memory1)}; ${cite(run2, rf.events.memory2)} |`);
add(`| warm resume | ${summary(run2.events.warmMemory1).last_seq}→${summary(run2.events.warmMemory2).last_seq} (delta ${summary(run2.events.warmMemory2).last_seq - summary(run2.events.warmMemory1).last_seq}); process alive | ${cite(run2, run2.events.warmMemory1)}; ${cite(run2, run2.events.warmMemory2)} |`);
add(`| cold resume | ${summary(run2.events.coldMemory1).last_seq}→${summary(run2.events.coldMemory2).last_seq} (delta ${summary(run2.events.coldMemory2).last_seq - summary(run2.events.coldMemory1).last_seq}); process not alive | ${cite(run2, run2.events.coldMemory1)}; ${cite(run2, run2.events.coldMemory2)} |`);
add('');
add(`Related run1 methodology check: its pre-cold baseline ended at seq ${summary(run1.events.preColdMemory).last_seq} and its single cold-resume sample at seq ${summary(run1.events.coldMemory1).last_seq}, but that apparent +${summary(run1.events.coldMemory1).last_seq - summary(run1.events.preColdMemory).last_seq} advancement is not post-resume process evidence. The cold sample's newest write timestamp is ${isoNs(summary(run1.events.coldMemory1).last_wall_ns)}, before the second-stop snapshot attempt ${stopBoundary(run1.events.coldPlainStopped).attemptAt}; those extra writes were simply captured in the final stop snapshot (${cite(run1, run1.events.preColdMemory)}; ${cite(run1, run1.events.coldMemory1)}). Run2's double-sample design avoids that misread.`);
add('');
const run1WarmMemorySummary = summary(run1.events.warmMemory1);
const run1ColdMemorySummary = summary(run1.events.coldMemory1);
const run1WarmWriteAfterReady = (run1WarmMemorySummary.last_wall_ns / 1e6 - Date.parse(run1.events.warmResumeReady.ts)) / 1000;
const run1WarmWriteAfterFirstStopCompletion = (run1WarmMemorySummary.last_wall_ns / 1e6 - Date.parse(stopBoundary(run1.events.plainStopped).completedAt)) / 1000;
const run1ColdReadyAfterWrite = (Date.parse(run1.events.coldResumeReady.ts) - run1ColdMemorySummary.last_wall_ns / 1e6) / 1000;
const run1ColdSampleAfterWrite = (Date.parse(run1.events.coldMemory1.ts) - run1ColdMemorySummary.last_wall_ns / 1e6) / 1000;
add(`Run1's timestamps still point the same way after that correction: the warm sample's newest write (${isoNs(run1WarmMemorySummary.last_wall_ns)}) is ${fmtSignedS(run1WarmWriteAfterReady)} relative to harness-observed warm-ready time and ${fmtSignedS(run1WarmWriteAfterFirstStopCompletion)} relative to first-stop snapshot completion, positive evidence that the writer continued after warm resume. The cold sample's newest write is ${fmtS(run1ColdReadyAfterWrite)} before cold-ready and ${fmtS(run1ColdSampleAfterWrite)} before the cold sample command, so there is no post-cold writer continuation in that run either. These run1 inferences use single samples and cross-clock timestamp comparison, so run2's double-sample design remains the cleaner evidence.`);
add('');
add('| surface | current boot ID read by verifier | boot relation | ready IP | IP relation | citations |');
add('|---|---|---|---|---|---|');
const boots = bootRowsByRun.find(({ run }) => run === run2)?.rows ?? [];
const sourceBoot = boots.find((row) => row.label === 'source before stop/fork')?.bootId;
const sourceIp = boots.find((row) => row.label === 'source before stop/fork')?.ip;
for (const row of boots) {
  const relation = row.bootId === sourceBoot ? 'same as source' : 'different from source';
  const ipRelation = row.ip && row.ip === sourceIp ? 'same as source' : 'different from source';
  const displayIp = row.ip == null ? 'n/a' : run2.pseudonymizeIp(row.ip);
  add(`| ${row.label} | \`${row.bootId}\` | ${relation} | \`${displayIp}\` | ${ipRelation} | ${cite(run2, row.event)}; ${cite(run2, row.readyEvent)} |`);
}
add('');
add(`Run2 warm resume kept the source boot ID \`${sourceBoot}\` and source IP \`${run2.pseudonymizeIp(sourceIp)}\`; cold resume changed both. The running and stopped forks also ran under different boot IDs and different IPs, as expected for fresh machines. Verdict hydration evidence agrees with the warm/cold interpretation: warmHydrated=${run2.measurements.warmResumeIdentityEvidence?.warmHydrated}, coldHydrated=${run2.measurements.coldResumeIdentityEvidence?.coldHydrated} (${measurementCite(run2, 'warmResumeIdentityEvidence')}; ${measurementCite(run2, 'coldResumeIdentityEvidence')}). IP and hydration evidence is correlational, unlike the verifier-read boot ID and memory-process advancement.`);
add('');
const warmAssessment = boots.find((row) => row.label === 'warm resume')?.event?.details?.assessment;
const coldAssessment = boots.find((row) => row.label === 'cold resume')?.event?.details?.assessment;
add(`Exclusion-control evidence points the same way: warm resume unexpectedly preserved ${warmAssessment?.unexpectedPresent?.map((item) => `\`${item}\``).join(' and ')}, while cold resume had ${coldAssessment?.unexpectedPresent?.length ?? 'n/a'} unexpected exclusion-control files present. This supports the same-machine-warm versus fresh-machine-cold interpretation but is not independent proof of boot identity.`);
add('');
add('Methodological point: the memory-proof file\'s `boot_ids` array is historical file content, not a current-boot probe. In warm resume it contains only the source boot ID because the original process survived and kept appending. In cold resume it also contains only the source boot ID because the original process never wrote again. Therefore the cold array cannot be read as evidence that the boot ID stayed the same. The decisive evidence is the verifier\'s `current_boot_id` above, supported secondarily by memory advancement and the correlational IP/hydration evidence.');
add('');

add('## Cross-run cadence contradiction');
add('');
add(`Both raw start commands used \`--interval-ms ${run1.streamNominalMs}\` for stream and \`--interval-ms ${run1.memoryNominalMs}\` for memory-proof (${cite(run1, run1.streamStarted)}; ${cite(run1, run1.memoryStarted)}; ${cite(run2, run2.streamStarted)}; ${cite(run2, run2.memoryStarted)}). Thus the nominal artifact cadence is ${(1000 / run1.streamNominalMs).toFixed(1)} Hz stream and ${(1000 / run1.memoryNominalMs).toFixed(1)} Hz memory-proof, not the ~4 Hz/250 ms stream cadence stated in the task context. Empirical endpoint averages are slightly slower than nominal because each iteration also performs write+fsync+readback; for the run2 fork bracket they were ${fmtMs(rf.avgStreamPeriodMs, 4)} stream and ${fmtMs(rf.avgMemoryPeriodMs, 4)} memory.`);
add('');

add('## What can and cannot be claimed');
add('');
add('### Supported claims, scoped to these exact artifacts');
add('');
add(`1. In run2, the successful running fork did not resume the fixture process/memory state: memory-proof remained frozen at seq ${rf.forkMemory.last_seq} across two post-fork samples, while the pre-fork source sample was seq ${rf.preMemory.last_seq}; the exact embedded-write gap between the fork's seq ${rf.forkMemory.last_seq} write and the source's seq ${rf.preMemory.last_seq} write is ${fmtS(rf.directMemoryWallGapS, 6)}.`);
add('2. The post-snapshot marker control was absent from the running fork, so the harness did distinguish snapshot contents from later source writes in that sample.');
add(`3. Stop snapshots captured contiguous stream prefixes extending beyond the pre-stop samples: +${firstStopRows[0].deltaSeq} records in run1 first stop, +${firstStopRows[1].deltaSeq} in run2 first stop, and +${secondStopRows[0].deltaSeq}/+${secondStopRows[1].deltaSeq} in the run1/run2 second-stop comparisons. No payload hash mismatches were reported.`);
add(`4. Second-stop memory-proof files also extended beyond their pre-cold baselines (+${memorySecondStopRows[0].deltaSeq} seq in run1, +${memorySecondStopRows[1].deltaSeq} in run2). Under the monotonic-wall/cadence-floor assumptions, run1 had no room for another nominal memory write before the snapshot attempt and run2 had at most one possible missing write.`);
add(`5. Warm resume preserved process/memory state in run2 (memory-proof samples advanced ${summary(run2.events.warmMemory1).last_seq}→${summary(run2.events.warmMemory2).last_seq}). Cold resume did not advance memory-proof (${summary(run2.events.coldMemory1).last_seq}→${summary(run2.events.coldMemory2).last_seq}). Across both runs, verifier-observed current boot ID stayed unchanged on warm resume and changed on cold resume, with IP evidence pointing the same way.`);
add(`6. Plain-stop latency was highly variable across n=2 (${fmtS(run1.measurements.plainStopMs / 1000)} vs ${fmtS(run2.measurements.plainStopMs / 1000)}); warm/cold resume-ready latencies were comparatively tight in these two samples.`);
add('');
add('### Not supported by the artifacts');
add('');
add('1. No exact stream sequence at fork creation: no pre-fork source stream summary was captured, and per-record stream rows are absent. Stream seq gaps at creation are cadence-bound intervals, not direct measurements.');
add('2. No write-age survival distribution: only newest-record summary timestamps survive in the events.');
add('3. No proof that plain-stop snapshots are lossless. Contiguity excludes interior holes but not tail loss; the positive next-write margins only show possible missing writes under a cadence lower bound.');
add('4. No cross-machine clock ordering proof. Sandbox `wall_ns` timestamps and control-plane/harness ISO timestamps appear close, but the artifacts do not quantify clock skew. The verdict itself labels snapshot timestamp comparison an operational heuristic.');
add('5. No general Boat platform claim. Successful running-fork evidence is n=1; lifecycle timing is n=2; run1 and run2 differ in snapshot availability. Same-IP evidence is correlational even though current boot ID and memory advancement are much stronger identity evidence.');
add('');

fs.writeFileSync(outputPath, `${lines.join('\n')}\n`);
console.log(JSON.stringify({ outputPath, bytes: fs.statSync(outputPath).size, lines: lines.length }, null, 2));
