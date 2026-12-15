import { readFileSync, writeFileSync, mkdirSync, existsSync, globSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';

type AnyObject = Record<string, unknown>;

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function ms(value: unknown): string {
  const n = num(value);
  if (n == null) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
}

function msExact(value: unknown): string {
  const n = num(value);
  if (n == null) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(0)} ms`;
}

function esc(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function shortSha(value: unknown): string {
  return typeof value === 'string' && value.length >= 8 ? value.slice(0, 8) : '—';
}

function isoMs(iso: unknown): number | null {
  if (typeof iso !== 'string') return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

// ---------------------------------------------------------------------------
// Normalization. Verdict schemas differ across runs (memory-proof schema was
// revised mid-campaign), so every read goes through a tolerant normalizer.
// ---------------------------------------------------------------------------

type MemoryProof = {
  alive: boolean | null;
  detail: string;
  bootCount: number | null;
};

function normalizeMemoryProof(proof: AnyObject | null | undefined): MemoryProof {
  if (!proof) return { alive: null, detail: 'not measured', bootCount: null };
  // new schema: processAliveAfterResume / firstSampleLastSeq / secondSampleLastSeq / seqDeltaWhileRunning / bootIds
  // old schema: advanced / beforeLastSeq / afterLastSeq / beforeBootIds / afterBootIds
  let alive: boolean | null = null;
  if (typeof proof.processAliveAfterResume === 'boolean') alive = proof.processAliveAfterResume;
  // old-schema `advanced` is deliberately NOT trusted: pre-fix single-sample
  // readings are confounded (the writer keeps writing into the final stop
  // snapshot), so advancement across the boundary cannot distinguish a live
  // process from disk persistence. Render as inconclusive (null).
  const bootIds = Array.isArray(proof.bootIds) ? proof.bootIds : Array.isArray(proof.afterBootIds) ? proof.afterBootIds : [];
  const bootCount = bootIds.length > 0 ? bootIds.length : null;
  let detail = '';
  if (typeof proof.processAliveAfterResume === 'boolean') {
    detail = `seq ${proof.firstSampleLastSeq ?? '?'}→${proof.secondSampleLastSeq ?? '?'} across post-boundary samples`;
  } else if (typeof proof.advanced === 'boolean') {
    detail = `seq ${proof.beforeLastSeq ?? '?'}→${proof.afterLastSeq ?? '?'} across boundary (inconclusive: confounded single-sample method)`;
  }
  return { alive, detail, bootCount };
}

type StreamInfo = {
  present: boolean;
  exists: boolean;
  firstSeq: number | null;
  lastSeq: number | null;
  records: number | null;
  contiguous: boolean | null;
  mismatches: number | null;
  malformed: number | null;
  sha: string | null;
  bootCount: number | null;
  ok: boolean | null;
};

function normalizeStream(summary: AnyObject | null | undefined): StreamInfo {
  if (!summary) {
    return { present: false, exists: false, firstSeq: null, lastSeq: null, records: null, contiguous: null, mismatches: null, malformed: null, sha: null, bootCount: null, ok: null };
  }
  const exists = summary.exists === true;
  const contiguous = typeof summary.contiguous === 'boolean' ? summary.contiguous : null;
  const mismatches = num(summary.payload_mismatch_count);
  const malformed = num(summary.malformed);
  let ok: boolean | null = null;
  if (exists) ok = contiguous === true && (mismatches ?? 0) === 0 && (malformed ?? 0) === 0;
  return {
    present: true,
    exists,
    firstSeq: num(summary.first_seq),
    lastSeq: num(summary.last_seq),
    records: num(summary.records),
    contiguous,
    mismatches,
    malformed,
    sha: typeof summary.sha256 === 'string' ? summary.sha256 : null,
    bootCount: Array.isArray(summary.boot_ids) ? summary.boot_ids.length : null,
    ok,
  };
}

type ArmKey = 'warm-resume' | 'cold-resume' | 'running-fork' | 'stopped-fork-plain' | 'exact-stopped-fork';

type MatrixCell = {
  state: 'pass' | 'fail' | 'neutral' | 'na';
  text: string;
  sub: string;
  title: string;
};

function cell(state: MatrixCell['state'], text: string, title: string, sub = ''): MatrixCell {
  return { state, text, sub, title };
}

function fixtureCell(verification: AnyObject | null | undefined): MatrixCell {
  if (!verification) return cell('na', 'n/a', 'verification not recorded for this arm');
  if (verification.error) return cell('na', 'n/a', `verification did not parse: ${String(verification.error)}`);
  const ok = verification.effectiveOk === true;
  const codes = Array.isArray(verification.failureCodes) ? (verification.failureCodes as unknown[]).map(String) : [];
  const title = `effectiveOk=${String(verification.effectiveOk)} reportedOk=${String(verification.reportedOk)} failureCodes=[${codes.join(', ')}]`;
  return ok ? cell('pass', 'pass', title) : cell('fail', 'fail', title);
}

function exclusionsCell(verification: AnyObject | null | undefined, sameMachineEvidence: boolean): MatrixCell {
  if (!verification) return cell('na', 'n/a', 'verification not recorded for this arm');
  const codes = Array.isArray(verification.failureCodes) ? (verification.failureCodes as unknown[]).map(String) : [];
  const explicit = Array.isArray(verification.unexpectedPresent) ? verification.unexpectedPresent.length : null;
  const unexpectedCount = explicit ?? codes.filter((c) => c === 'unexpected_present').length;
  if (unexpectedCount === 0) return cell('pass', 'absent', `no unexpected exclusion-control files present (unexpectedPresent=${unexpectedCount})`);
  if (sameMachineEvidence) {
    return cell('neutral', 'present‡', `${unexpectedCount} exclusion-control file(s) present; expected on a hydrated same-machine restore — evidence of machine identity, not snapshot content (failureCodes=[${codes.join(', ')}])`);
  }
  return cell('fail', 'present', `${unexpectedCount} exclusion-control file(s) present with no same-machine evidence (failureCodes=[${codes.join(', ')}])`);
}

function streamCell(stream: StreamInfo, expected: boolean): MatrixCell {
  if (!stream.present) return cell('na', 'n/a', 'stream summary not recorded for this arm');
  if (!stream.exists) {
    if (!expected) return cell('na', 'n/a', 'no stream writer ran on the exact-stop source sandbox by arm design; nothing to summarize');
    return cell('fail', 'missing', 'stream file absent where the workload wrote one');
  }
  const title = `records=${stream.records ?? '?'} first_seq=${stream.firstSeq ?? '?'} last_seq=${stream.lastSeq ?? '?'} contiguous=${String(stream.contiguous)} payload_mismatch_count=${stream.mismatches ?? '?'} malformed=${stream.malformed ?? '?'} sha256=${stream.sha ?? '?'}`;
  const sub = stream.records != null ? `${stream.records} rec` : '';
  if (stream.ok === true) return cell('pass', 'pass', title, sub);
  return cell('fail', 'fail', title, sub);
}

function memoryCell(proof: MemoryProof, measured: boolean): MatrixCell {
  if (!measured) return cell('na', 'n/a', 'process/memory survival is not probed for this arm (nothing restarts the writer inside a stopped-fork copy)');
  if (proof.alive == null) return cell('na', 'n/a', 'memory proof not recorded for this arm');
  const title = `${proof.alive ? 'memory-proof process kept writing across the boundary' : 'memory-proof process did not keep writing (disk-only restore or process loss)'}; ${proof.detail}; boot ids: ${proof.bootCount ?? '?'}`;
  return proof.alive ? cell('pass', 'alive', title, proof.detail) : cell('fail', 'lost', title, proof.detail);
}

function markerCell(runningFork: AnyObject | null): MatrixCell {
  if (!runningFork) return cell('na', 'n/a', 'post-snapshot marker control only applies to the running-fork arm');
  const exists = runningFork.markerExistsInFork;
  const title = `marker written to source after the observed snapshot completed; markerExistsInFork=${String(exists)} — absence proves the fork cutoff is real`;
  if (exists === false) return cell('pass', 'absent', title);
  if (exists === true) return cell('fail', 'present', title);
  return cell('na', 'n/a', title);
}

type ArmRow = {
  arm: ArmKey;
  label: string;
  cells: MatrixCell[];
};

function sameMachineWarm(m: AnyObject): boolean {
  const ev = (m.warmResumeIdentityEvidence ?? {}) as AnyObject;
  return ev.warmHydrated === true || ev.sameIp === true;
}

function sameMachineCold(m: AnyObject): boolean {
  const ev = (m.coldResumeIdentityEvidence ?? {}) as AnyObject;
  return ev.coldHydrated === true || ev.sameAsPreColdStopIp === true;
}

function buildMatrixRows(m: AnyObject): ArmRow[] {
  const runningFork = (m.runningFork ?? null) as AnyObject | null;
  const warmProof = normalizeMemoryProof((m.warmMemoryProof ?? null) as AnyObject | null);
  const coldProof = normalizeMemoryProof((m.coldMemoryProof ?? null) as AnyObject | null);
  const forkProof = normalizeMemoryProof((runningFork?.memoryProof ?? null) as AnyObject | null);
  const na = (why: string) => cell('na', 'n/a', why);
  const noMarker = na('post-snapshot marker control only applies to the running-fork arm');
  const noMemory = memoryCell({ alive: null, detail: '', bootCount: null }, false);

  const rows: ArmRow[] = [];
  rows.push({
    arm: 'warm-resume',
    label: 'warm resume',
    cells: [
      fixtureCell(m.warmResumeVerification as AnyObject),
      streamCell(normalizeStream(m.warmStreamSummary as AnyObject), true),
      memoryCell(warmProof, true),
      exclusionsCell(m.warmResumeVerification as AnyObject, sameMachineWarm(m)),
      noMarker,
    ],
  });
  rows.push({
    arm: 'cold-resume',
    label: 'cold resume',
    cells: [
      fixtureCell(m.coldResumeVerification as AnyObject),
      streamCell(normalizeStream(m.coldStreamSummary as AnyObject), true),
      memoryCell(coldProof, true),
      exclusionsCell(m.coldResumeVerification as AnyObject, sameMachineCold(m)),
      noMarker,
    ],
  });
  rows.push({
    arm: 'running-fork',
    label: 'running fork',
    cells: runningFork
      ? [
          fixtureCell(runningFork.verification as AnyObject),
          streamCell(normalizeStream(m['running-fork-streamSummary'] as AnyObject), true),
          memoryCell(forkProof, true),
          exclusionsCell(runningFork.verification as AnyObject, false),
          markerCell(runningFork),
        ]
      : [na('running fork not measured in this run'), na('running fork not measured in this run'), na('running fork not measured in this run'), na('running fork not measured in this run'), na('running fork not measured in this run')],
  });
  rows.push({
    arm: 'stopped-fork-plain',
    label: 'stopped fork (plain)',
    cells: [
      fixtureCell(m.stoppedForkPlainVerification as AnyObject),
      streamCell(normalizeStream(m['stopped-fork-plain-streamSummary'] as AnyObject), true),
      noMemory,
      exclusionsCell(m.stoppedForkPlainVerification as AnyObject, false),
      noMarker,
    ],
  });
  rows.push({
    arm: 'exact-stopped-fork',
    label: 'stopped fork (exact)',
    cells: [
      fixtureCell(m.exactStoppedForkVerification as AnyObject),
      streamCell(normalizeStream(m['exact-stopped-fork-streamSummary'] as AnyObject), false),
      noMemory,
      exclusionsCell(m.exactStoppedForkVerification as AnyObject, false),
      noMarker,
    ],
  });
  return rows;
}

// ---------------------------------------------------------------------------
// Lifecycle ladder data
// ---------------------------------------------------------------------------

type LadderPhase = {
  key: string;
  label: string;
  values: Array<number | null>;
};

const LADDER_DEFS: Array<{ key: string; label: string; read: (m: AnyObject) => number | null }> = [
  { key: 'create', label: 'create → ready', read: (m) => num(m.createReadyMs) },
  { key: 'first-command', label: 'first command after create', read: (m) => num(m.createFirstCommandMs) },
  { key: 'plain-stop', label: 'plain stop → stopped', read: (m) => num(m.plainStopMs) },
  { key: 'warm-resume', label: 'warm resume → ready', read: (m) => num(m.warmResumeReadyMs) },
  { key: 'cold-resume', label: 'cold resume → ready', read: (m) => num(m.coldResumeReadyMs) },
  { key: 'forkable', label: 'running fork possible after', read: (m) => num((m.runningFork as AnyObject | null)?.forkableAfterMs) },
];

// ---------------------------------------------------------------------------
// Snapshot timing: raw JSONL enrichment (client clock) + control-plane overlay
// ---------------------------------------------------------------------------

type SnapshotPoint = {
  key: string;
  label: string;
  offsetMs: number;
  controlPlane: boolean;
  failed?: boolean;
};

type SnapshotTimeline = {
  mode: 'raw' | 'verdict' | 'none';
  points: SnapshotPoint[];
  endMs: number;
  forkSucceeded: boolean | null;
  attemptToCompletedMs: number | null;
  writeCutoffToCompletedMs: number | null;
  observedToReadyMs: number | null;
  cutoffToReadyMs: number | null;
  markerAfterCompletedMs: number | null;
  waitedMs: number | null;
  note: string;
};

function readRawEvents(path: string | null): AnyObject[] {
  if (!path || !existsSync(path)) return [];
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as AnyObject;
        } catch {
          return {} as AnyObject;
        }
      })
      .filter((row) => typeof row.event === 'string');
  } catch {
    return [];
  }
}

function firstTs(events: AnyObject[], event: string, arm: string | null): number | null {
  const row = events.find((e) => e.event === event && (arm == null || e.arm === arm));
  return row ? isoMs(row.ts) : null;
}

function buildSnapshotTimeline(verdict: AnyObject, events: AnyObject[]): SnapshotTimeline {
  const m = (verdict.measurements ?? {}) as AnyObject;
  const wait = (m.runningForkSnapshotWait ?? {}) as AnyObject;
  const runningFork = (m.runningFork ?? null) as AnyObject | null;
  const attemptAt = isoMs(wait.attemptAt);
  const completedAt = isoMs(wait.completedAt);
  const waitedMs = num(wait.waitedMs);
  const attemptToCompletedMs = attemptAt != null && completedAt != null ? completedAt - attemptAt : null;
  const forkSucceeded = runningFork ? true : waitedMs != null ? false : null;

  const base: SnapshotTimeline = {
    mode: 'none',
    points: [],
    endMs: 0,
    forkSucceeded,
    attemptToCompletedMs,
    writeCutoffToCompletedMs: null,
    observedToReadyMs: null,
    cutoffToReadyMs: null,
    markerAfterCompletedMs: null,
    waitedMs,
    note: '',
  };

  if (events.length === 0) {
    // verdict-only fallback: axis origin is the start of the snapshot wait
    if (waitedMs == null) return base;
    const points: SnapshotPoint[] = [{ key: 'wait-start', label: 'snapshot wait begins', offsetMs: 0, controlPlane: false }];
    if (wait.found === true) {
      points.push({ key: 'observed', label: 'snapshot observed by harness', offsetMs: waitedMs, controlPlane: false });
    }
    const forkable = num(runningFork?.forkableAfterMs);
    if (forkable != null) points.push({ key: 'fork-ready', label: 'fork ready', offsetMs: forkable, controlPlane: false });
    base.mode = 'verdict';
    base.points = points;
    base.endMs = Math.max(waitedMs, forkable ?? 0) * 1.04;
    base.note = 'raw event log unavailable; offsets are relative to the start of the snapshot wait, not the write cutoff';
    return base;
  }

  const cutoffTs = firstTs(events, 'fixture_written', 'main-source');
  if (cutoffTs == null) return base;
  const observedTs = firstTs(events, 'background_snapshot_observed', 'running-fork');
  const markerTs = firstTs(events, 'post_snapshot_marker_written', 'running-fork');
  const forkReqTs = firstTs(events, 'fork_requested', 'running-fork');
  const forkReadyTs = firstTs(events, 'fork_ready', 'running-fork');
  const forkErrorTs = firstTs(events, 'error', 'running-fork');

  const points: SnapshotPoint[] = [{ key: 'cutoff', label: 'write cutoff', offsetMs: 0, controlPlane: false }];
  if (attemptAt != null) points.push({ key: 'attempt', label: 'snapshot attempt†', offsetMs: attemptAt - cutoffTs, controlPlane: true });
  if (completedAt != null) points.push({ key: 'completed', label: 'snapshot completed†', offsetMs: completedAt - cutoffTs, controlPlane: true });
  if (observedTs != null) points.push({ key: 'observed', label: 'snapshot observed', offsetMs: observedTs - cutoffTs, controlPlane: false });
  if (markerTs != null) points.push({ key: 'marker', label: 'marker written', offsetMs: markerTs - cutoffTs, controlPlane: false });
  if (forkReqTs != null) points.push({ key: 'fork-req', label: 'fork requested', offsetMs: forkReqTs - cutoffTs, controlPlane: false });
  if (forkReadyTs != null) points.push({ key: 'fork-ready', label: 'fork ready', offsetMs: forkReadyTs - cutoffTs, controlPlane: false });
  else if (forkErrorTs != null) points.push({ key: 'fork-fail', label: 'fork failed', offsetMs: forkErrorTs - cutoffTs, controlPlane: false, failed: true });

  const endMs = Math.max(...points.map((p) => p.offsetMs), 1000) * 1.04;
  base.mode = 'raw';
  base.points = points.filter((p) => p.offsetMs >= -2000);
  base.endMs = endMs;
  base.writeCutoffToCompletedMs = completedAt != null ? completedAt - cutoffTs : null;
  base.observedToReadyMs = observedTs != null && forkReadyTs != null ? forkReadyTs - observedTs : null;
  base.cutoffToReadyMs = forkReadyTs != null ? forkReadyTs - cutoffTs : null;
  base.markerAfterCompletedMs = markerTs != null && completedAt != null ? markerTs - completedAt : null;
  return base;
}

// ---------------------------------------------------------------------------
// Run model
// ---------------------------------------------------------------------------

type RunModel = {
  index: number;
  tag: string;
  runId: string;
  shortId: string;
  verdict: AnyObject;
  m: AnyObject;
  ok: boolean | null;
  skips: string[];
  matrixRows: ArmRow[];
  timeline: SnapshotTimeline;
};

function loadRun(verdict: AnyObject, index: number, events: AnyObject[]): RunModel {
  const m = (verdict.measurements ?? {}) as AnyObject;
  const runId = String(verdict.runId ?? `run-${index + 1}`);
  return {
    index,
    tag: `R${index + 1}`,
    runId,
    shortId: runId.length > 12 ? runId.slice(-8) : runId,
    verdict,
    m,
    ok: typeof verdict.ok === 'boolean' ? verdict.ok : null,
    skips: Array.isArray(verdict.skips) ? verdict.skips.map(String) : [],
    matrixRows: buildMatrixRows(m),
    timeline: buildSnapshotTimeline(verdict, events),
  };
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function niceStep(maxMs: number, targetTicks: number): number {
  const rough = maxMs / targetTicks;
  const pow = 10 ** Math.floor(Math.log10(rough));
  for (const mult of [1, 2, 5, 10]) {
    if (mult * pow >= rough) return mult * pow;
  }
  return 10 * pow;
}

function tickLabel(valueMs: number): string {
  if (valueMs === 0) return '0';
  return valueMs >= 1000 ? `${(valueMs / 1000).toFixed(valueMs % 1000 === 0 ? 0 : 1)}s` : `${Math.round(valueMs)}ms`;
}

function renderCell(c: MatrixCell): string {
  const sub = c.sub ? `<div class="cell-sub">${esc(c.sub)}</div>` : '';
  return `<td class="cell-${c.state}" title="${esc(c.title)}"><div class="cell-main">${esc(c.text)}</div>${sub}</td>`;
}

// ---------------------------------------------------------------------------
// Section 1: lifecycle latency ladder
// ---------------------------------------------------------------------------

function renderLadder(runs: RunModel[]): string {
  const phases: LadderPhase[] = LADDER_DEFS.map((def) => ({
    key: def.key,
    label: def.label,
    values: runs.map((run) => def.read(run.m)),
  }));
  const all = phases.flatMap((p) => p.values).filter((v): v is number => v != null);
  if (all.length === 0) return '<div class="caveat">No lifecycle timing measurements present in the selected verdicts.</div>';
  const maxMs = Math.max(...all) * 1.06;
  const step = niceStep(maxMs, 5);
  const ticks: number[] = [];
  for (let t = 0; t <= maxMs; t += step) ticks.push(t);
  const gridlines = ticks
    .map((t) => `<div class="gridline" style="left:${(t / maxMs) * 100}%"><span class="gridline-label">${tickLabel(t)}</span></div>`)
    .join('');

  const blocks = phases
    .map((phase) => {
      const lanes = runs
        .map((run, i) => {
          const v = phase.values[i];
          const width = v != null ? Math.max(0.8, (v / maxMs) * 100) : 0;
          const fill = v != null ? `<div class="lane-fill" style="width:${width}%"></div>` : '<div class="lane-missing">no data</div>';
          const value = v != null ? msExact(v) : '—';
          return `<div class="lane"><div class="lane-tag">${esc(run.tag)}</div><div class="lane-track">${gridlines}${fill}</div><div class="lane-value">${value}</div></div>`;
        })
        .join('\n');
      return `<div class="phase"><div class="phase-label">${esc(phase.label)}</div>${lanes}</div>`;
    })
    .join('\n');

  const axisTicks = ticks
    .map((t) => `<span class="axis-tick" style="left:${(t / maxMs) * 100}%">${tickLabel(t)}</span>`)
    .join('');
  const axis = `<div class="lane axis-row"><div class="lane-tag"></div><div class="axis-track">${axisTicks}</div><div class="lane-value"></div></div>`;

  return `<div class="ladder">${blocks}${axis}</div>
<div class="small">Global linear scale; every lane is one run, one invocation (n=1 per run). Fork availability is measured under continuous fsynced write pressure. CLI-observed latencies include process spawn and control-plane round trips.</div>`;
}

// ---------------------------------------------------------------------------
// Section 2: survival matrix
// ---------------------------------------------------------------------------

function renderMatrix(runs: RunModel[]): string {
  if (runs.length === 0) return '<div class="caveat">No verification measurements present in the selected verdicts.</div>';
  const columns = ['disk fixture intact', 'stream contiguous', 'process / memory alive', 'exclusion controls absent', 'post-snapshot marker absent'];
  const head = `<tr><th>arm</th><th>run</th>${columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
  const armOrder: ArmKey[] = ['warm-resume', 'cold-resume', 'running-fork', 'stopped-fork-plain', 'exact-stopped-fork'];
  const rowsHtml: string[] = [];
  for (const arm of armOrder) {
    if (!runs.some((run) => run.matrixRows.some((row) => row.arm === arm))) continue;
    runs.forEach((run, runIdx) => {
      const row = run.matrixRows.find((r) => r.arm === arm);
      if (!row) return;
      const cls = runIdx === 0 ? ' class="arm-group-start"' : '';
      rowsHtml.push(`<tr${cls}><td class="arm-name">${runIdx === 0 ? esc(row.label) : ''}</td><td class="run-tag">${esc(run.tag)}</td>${row.cells.map(renderCell).join('')}</tr>`);
    });
  }
  return `<div class="matrix-wrap"><table class="matrix"><thead>${head}</thead><tbody>${rowsHtml.join('\n')}</tbody></table></div>
<div class="small">Exact values in each cell's title attribute. ‡ On a genuine same-machine warm restore, /tmp and .boatignore exclusion controls surviving is evidence of machine identity, not snapshot content — expected, not a failure. "post-snapshot marker absent" is a negative control: the marker was written after the observed snapshot completed, so a correct fork must not contain it. A red cell means the property did not hold in that run; for process/memory inside forks and after cold resume, loss is the expected disk-only-restore outcome, not a platform defect. n=1 per run.</div>`;
}

// ---------------------------------------------------------------------------
// Section 3: stream continuity strip
// ---------------------------------------------------------------------------

type StripRow = {
  label: string;
  stream: StreamInfo;
  note: string;
  baseline: boolean;
};

function stripRowsForRun(run: RunModel): StripRow[] {
  const m = run.m;
  const rows: StripRow[] = [];
  const baseline = normalizeStream(m.prePlainStopStream as AnyObject);
  if (baseline.present && baseline.exists) {
    rows.push({ label: 'source before plain stop (baseline)', stream: baseline, note: '', baseline: true });
  }
  const defs: Array<{ key: string; label: string; expected: boolean }> = [
    { key: 'warmStreamSummary', label: 'warm resume', expected: true },
    { key: 'coldStreamSummary', label: 'cold resume', expected: true },
    { key: 'running-fork-streamSummary', label: 'running fork', expected: true },
    { key: 'stopped-fork-plain-streamSummary', label: 'stopped fork (plain)', expected: true },
    { key: 'exact-stopped-fork-streamSummary', label: 'stopped fork (exact)', expected: false },
  ];
  for (const def of defs) {
    const stream = normalizeStream(m[def.key] as AnyObject);
    if (!stream.present) continue;
    let note = '';
    if (!stream.exists) {
      note = def.expected ? 'stream file missing' : 'no stream written on the exact-stop source by arm design';
    } else if (baseline.present && baseline.exists && baseline.lastSeq != null && stream.lastSeq != null) {
      const delta = baseline.lastSeq - stream.lastSeq;
      if (delta > 0) note = `${delta} fewer records than source-at-stop`;
      else if (delta < 0) note = `${-delta} more records than source-at-stop`;
      else note = 'matches source-at-stop';
    }
    rows.push({ label: def.label, stream, note, baseline: false });
  }
  return rows;
}

function renderStreamStrips(runs: RunModel[]): string {
  const perRun = runs.map((run) => ({ run, rows: stripRowsForRun(run) }));
  const maxSeq = Math.max(
    1,
    ...perRun.flatMap(({ rows }) => rows.filter((r) => r.stream.exists && r.stream.lastSeq != null).map((r) => (r.stream.lastSeq ?? 0) + 1)),
  );
  if (!perRun.some(({ rows }) => rows.length > 0)) return '<div class="caveat">No stream summaries present in the selected verdicts.</div>';

  const blocks = perRun
    .map(({ run, rows }) => {
      const body = rows
        .map((row) => {
          const s = row.stream;
          if (!s.exists) {
            return `<div class="strip-row"><div class="strip-label">${esc(row.label)}</div><div class="strip-track"><div class="strip-na">${esc(row.note || 'no data')}</div></div><div class="strip-meta">n/a</div></div>`;
          }
          const start = s.firstSeq != null ? (s.firstSeq / maxSeq) * 100 : 0;
          const end = s.lastSeq != null ? ((s.lastSeq + 1) / maxSeq) * 100 : 0;
          const width = Math.max(0.8, end - start);
          const good = s.ok === true;
          const cls = good ? 'strip-fill' : 'strip-fill-bad';
          const status = good ? 'contiguous' : s.contiguous === false ? 'GAP — not contiguous' : 'mismatch';
          const mismatches = (s.mismatches ?? 0) > 0 ? ` · ${s.mismatches} payload mismatch(es)` : '';
          const malformed = (s.malformed ?? 0) > 0 ? ` · ${s.malformed} malformed` : '';
          const title = `records=${s.records ?? '?'} seq ${s.firstSeq ?? '?'}–${s.lastSeq ?? '?'} contiguous=${String(s.contiguous)}${mismatches}${malformed} sha256=${s.sha ?? '?'}`;
          const meta = `seq ${s.firstSeq ?? '?'}–${s.lastSeq ?? '?'} · ${s.records ?? '?'} rec · ${status} · sha ${shortSha(s.sha)}${row.note ? ` · ${row.note}` : ''}`;
          return `<div class="strip-row" title="${esc(title)}"><div class="strip-label">${esc(row.label)}</div><div class="strip-track"><div class="${cls}" style="left:${start}%;width:${width}%"></div></div><div class="strip-meta">${esc(meta)}</div></div>`;
        })
        .join('\n');
      return `<div class="strip-block"><div class="strip-run">${esc(run.tag)} · <code>${esc(run.runId)}</code></div>${body}</div>`;
    })
    .join('\n');

  return `${blocks}
<div class="small">One fsynced, readback-verified record every 100 ms on the source. Scale is sequence count, shared across all rows. A strip ending early means every record after that point is missing — for the running fork, that cutoff is the snapshot the fork was built from. Records beyond the source-at-stop baseline were captured either during the multi-second stop window or while running after resume; the summary alone cannot distinguish those. Contiguity is boolean in the summary: a contiguous strip certifies no missing sequence numbers; it does not map where a gap would have been. n=1 per run.</div>`;
}

// ---------------------------------------------------------------------------
// Section 4: snapshot timing diagram
// ---------------------------------------------------------------------------

export function spreadLabels(xs: number[], minSep: number, lo: number, hi: number): number[] {
  // iterative pairwise spreading, preserving order; guaranteed to fit when
  // (n-1)*minSep <= hi-lo, which holds for the small event counts here
  const out = [...xs];
  for (let iter = 0; iter < 60; iter += 1) {
    let moved = false;
    for (let i = 1; i < out.length; i += 1) {
      const gap = out[i] - out[i - 1];
      if (gap < minSep) {
        const push = (minSep - gap) / 2;
        out[i - 1] -= push;
        out[i] += push;
        moved = true;
      }
    }
    if (out[0] < lo) {
      const shift = lo - out[0];
      for (let i = 0; i < out.length; i += 1) out[i] = Math.min(hi, out[i] + shift);
      moved = true;
    }
    if (out[out.length - 1] > hi) {
      const shift = out[out.length - 1] - hi;
      for (let i = 0; i < out.length; i += 1) out[i] = Math.max(lo, out[i] - shift);
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

function renderTimelineSvg(timeline: SnapshotTimeline, run: RunModel): string {
  const width = 1120;
  const height = 196;
  const padL = 30;
  const padR = 30;
  const axisY = 152;
  const usable = width - padL - padR;
  const x = (offsetMs: number) => padL + (offsetMs / timeline.endMs) * usable;

  const step = niceStep(timeline.endMs, 8);
  const ticks: string[] = [];
  for (let t = 0; t <= timeline.endMs; t += step) {
    const tx = x(t);
    ticks.push(`<line x1="${tx.toFixed(1)}" y1="${axisY}" x2="${tx.toFixed(1)}" y2="${axisY + 5}" stroke="#9ca3af" stroke-width="1"/>`);
    ticks.push(`<text x="${tx.toFixed(1)}" y="${axisY + 19}" font-size="11" fill="#6b7280" text-anchor="middle">${tickLabel(t)}</text>`);
    ticks.push(`<line x1="${tx.toFixed(1)}" y1="34" x2="${tx.toFixed(1)}" y2="${axisY}" stroke="#f3f4f6" stroke-width="1"/>`);
  }

  // waiting span: cutoff → observed (or final event when never observed)
  const cutoff = timeline.points.find((p) => p.key === 'cutoff');
  const observed = timeline.points.find((p) => p.key === 'observed');
  const lastPoint = timeline.points[timeline.points.length - 1];
  let span = '';
  if (cutoff) {
    const spanEnd = observed ?? lastPoint;
    if (spanEnd && spanEnd.offsetMs > 0) {
      const sx = x(cutoff.offsetMs);
      const ex = x(spanEnd.offsetMs);
      const label = observed ? 'waiting for background snapshot' : 'no snapshot observed';
      span = `<rect x="${sx.toFixed(1)}" y="18" width="${Math.max(1, ex - sx).toFixed(1)}" height="12" fill="#006bff" opacity="0.08" rx="3"/>
<text x="${((sx + ex) / 2).toFixed(1)}" y="13" font-size="10.5" fill="#6b7280" text-anchor="middle" font-style="italic">${esc(label)}</text>`;
    }
  }

  // labels are callouts: order-preserving spread with leader lines, so dense
  // clusters never overlap; markers carry the true x position
  const sorted = [...timeline.points].sort((a, b) => a.offsetMs - b.offsetMs);
  const markerXs = sorted.map((p) => x(p.offsetMs));
  const labelXs = spreadLabels(markerXs, 132, padL + 40, width - padR - 40);
  const labelY = 76;
  const timeY = 61;

  const markers = sorted
    .map((p, i) => {
      const px = markerXs[i];
      const lx = labelXs[i];
      const color = p.failed ? '#b91c1c' : p.controlPlane ? '#6b7280' : '#006bff';
      const dash = p.controlPlane ? 'stroke-dasharray="3 3"' : '';
      const shape = p.failed
        ? `<path d="M ${(px - 4).toFixed(1)} ${axisY - 13} L ${(px + 4).toFixed(1)} ${axisY - 5} M ${(px - 4).toFixed(1)} ${axisY - 5} L ${(px + 4).toFixed(1)} ${axisY - 13}" stroke="#b91c1c" stroke-width="2.5" fill="none"/>`
        : `<circle cx="${px.toFixed(1)}" cy="${axisY - 9}" r="4.5" fill="${p.controlPlane ? '#ffffff' : color}" stroke="${color}" stroke-width="2"/>`;
      // leader line: vertical drop from label, then slant to marker if displaced
      const leader = Math.abs(lx - px) < 2
        ? `<line x1="${px.toFixed(1)}" y1="${labelY + 6}" x2="${px.toFixed(1)}" y2="${axisY - 16}" stroke="${color}" stroke-width="1" ${dash} opacity="0.45"/>`
        : `<path d="M ${lx.toFixed(1)} ${labelY + 6} L ${lx.toFixed(1)} ${labelY + 14} L ${px.toFixed(1)} ${axisY - 16}" stroke="${color}" stroke-width="1" ${dash} opacity="0.45" fill="none"/>`;
      return `${leader}
${shape}
<text x="${lx.toFixed(1)}" y="${timeY}" font-size="10.5" fill="#6b7280" text-anchor="middle" font-variant-numeric="tabular-nums">+${(p.offsetMs / 1000).toFixed(1)}s</text>
<text x="${lx.toFixed(1)}" y="${labelY}" font-size="11.5" fill="${p.failed ? '#b91c1c' : '#111827'}" text-anchor="middle">${esc(p.label)}</text>`;
    })
    .join('\n');

  const svg = `<svg class="timeline-svg" viewBox="0 0 ${width} ${height}" width="${width}" role="img" aria-label="running-fork snapshot timing">
<line x1="${padL}" y1="${axisY}" x2="${width - padR}" y2="${axisY}" stroke="#d1d5db" stroke-width="1.5"/>
${ticks.join('\n')}
${span}
${markers}
</svg>`;

  const stats: string[] = [];
  if (timeline.writeCutoffToCompletedMs != null) stats.push(`write cutoff → snapshot completed: <strong>${ms(timeline.writeCutoffToCompletedMs)}</strong>†`);
  if (timeline.attemptToCompletedMs != null) stats.push(`attempt → completed (control-plane clock): <strong>${ms(timeline.attemptToCompletedMs)}</strong>`);
  if (timeline.observedToReadyMs != null) stats.push(`snapshot observed → fork ready: <strong>${ms(timeline.observedToReadyMs)}</strong>`);
  if (timeline.cutoffToReadyMs != null) stats.push(`write cutoff → fork ready: <strong>${ms(timeline.cutoffToReadyMs)}</strong>`);
  if (timeline.forkSucceeded === false && timeline.waitedMs != null) stats.push(`no snapshot within <strong>${ms(timeline.waitedMs)}</strong>; fork failed`);

  // staleness evidence, cross-referenced with the stream strip
  const forkStream = normalizeStream(run.m['running-fork-streamSummary'] as AnyObject);
  const baseline = normalizeStream(run.m.prePlainStopStream as AnyObject);
  const runningFork = (run.m.runningFork ?? null) as AnyObject | null;
  const stale: string[] = [];
  if (forkStream.exists && baseline.exists && forkStream.lastSeq != null && baseline.lastSeq != null && baseline.lastSeq > forkStream.lastSeq) {
    stale.push(`the fork's write stream ends at seq ${forkStream.lastSeq}; the source reached seq ${baseline.lastSeq} before stopping — ${baseline.lastSeq - forkStream.lastSeq} records (≥ ${(((baseline.lastSeq - forkStream.lastSeq) * 100) / 1000).toFixed(1)} s of writes at 100 ms intervals) never entered the fork`);
  }
  if (runningFork && runningFork.markerExistsInFork === false && timeline.markerAfterCompletedMs != null) {
    stale.push(`the post-snapshot marker (written ${ms(timeline.markerAfterCompletedMs)} after snapshot-completion†) is absent from the fork — cutoff confirmed by negative control`);
  }
  if (runningFork && runningFork.memoryProof && (runningFork.memoryProof as AnyObject).processAliveAfterResume === false) {
    stale.push('memory-proof process does not continue inside the fork — forks restore disk, not memory');
  }

  return `<div class="timeline-block"><div class="strip-run">${esc(run.tag)} · <code>${esc(run.runId)}</code>${timeline.mode === 'verdict' ? ' <span class="small">(verdict-only fallback)</span>' : ''}</div>
<div class="svg-wrap">${svg}</div>
${stats.length ? `<div class="timeline-stats">${stats.map((s) => `<span class="stat">${s}</span>`).join('')}</div>` : ''}
${stale.length ? `<div class="timeline-stale"><strong>How stale is this fork:</strong><ul>${stale.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>` : ''}
${timeline.note ? `<div class="small">${esc(timeline.note)}</div>` : ''}
</div>`;
}

function renderTimelines(runs: RunModel[]): string {
  const blocks = runs
    .filter((run) => run.timeline.points.length > 0)
    .map((run) => renderTimelineSvg(run.timeline, run))
    .join('\n');
  if (!blocks) return '<div class="caveat">No running-fork snapshot data present in the selected verdicts.</div>';
  return `${blocks}
<div class="small">Client-clock axis, zeroed at fixture-write completion. † marks control-plane timestamps: a different clock, so their placement on this axis is an operational heuristic, not a cross-machine ordering claim. The harness itself uses the same heuristic to decide when a snapshot exists. n=1 per run.</div>`;
}

// ---------------------------------------------------------------------------
// Page assembly
// ---------------------------------------------------------------------------

function runLegendRows(runs: RunModel[]): string {
  return runs
    .map((run) => {
      const created = run.runId.match(/spike-(\d{10,})/) ? new Date(Number(run.runId.match(/spike-(\d{10,})/)![1])).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '';
      const verdict = run.ok === true ? '<span class="pass-text">ok</span>' : run.ok === false ? '<span class="fail-text">not clean</span>' : '—';
      const skips = run.skips.length > 0 ? `skips: ${esc(run.skips.join('; '))}` : '';
      return `<tr><td class="run-tag">${esc(run.tag)}</td><td><code>${esc(run.runId)}</code></td><td class="small">${esc(created)}</td><td>${verdict}</td><td class="small">${skips || '—'}</td></tr>`;
    })
    .join('\n');
}

export function renderVisuals(verdicts: AnyObject[], options: { rawEventsByRunId?: Map<string, AnyObject[]>; generatedAt?: string; excluded?: Array<{ runId: string; reason: string }> } = {}): string {
  const usable = verdicts.filter((v) => v && typeof v === 'object' && Object.keys((v.measurements ?? {}) as AnyObject).length > 0);
  const excluded = [...(options.excluded ?? [])];
  for (const v of verdicts) {
    if (!v || typeof v !== 'object') continue;
    if (Object.keys((v.measurements ?? {}) as AnyObject).length === 0) {
      const errors = Array.isArray(v.errors) && v.errors.length ? String(v.errors[0]) : 'no measurements recorded';
      excluded.push({ runId: String(v.runId ?? 'unknown'), reason: errors.length > 140 ? `${errors.slice(0, 140)}…` : errors });
    }
  }
  const sorted = [...usable].sort((a, b) => String(a.runId ?? '').localeCompare(String(b.runId ?? '')));
  const runs = sorted.map((verdict, index) => loadRun(verdict, index, options.rawEventsByRunId?.get(String(verdict.runId ?? '')) ?? []));
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const evidenceLine = `evidence: ${runs.length} run${runs.length === 1 ? '' : 's'}`;
  const excludedNote = excluded.length
    ? `<div class="caveat"><strong>Excluded inputs:</strong> ${excluded.map((e) => `<code>${esc(e.runId)}</code> (${esc(e.reason)})`).join('; ')} — no measurements, contributes nothing to the charts.</div>`
    : '';

  const sections = [
    { id: 'ladder', title: 'Lifecycle latency ladder', question: 'Where do the seconds go?', body: renderLadder(runs) },
    { id: 'matrix', title: 'Survival matrix', question: 'What actually survives?', body: renderMatrix(runs) },
    { id: 'streams', title: 'Stream continuity strip', question: 'Is anything missing in the middle?', body: renderStreamStrips(runs) },
    { id: 'snapshot', title: 'Snapshot timing diagram', question: 'How stale is a fork?', body: renderTimelines(runs) },
  ];

  const sectionHtml = sections
    .map(
      (s) => `<h2 id="${s.id}">${esc(s.title)}</h2>
<div class="question">${esc(s.question)}</div>
${s.body}`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>The Minute Gap — signature visuals</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--accent:#006bff;--ink:#111827;--muted:#6b7280;--line:#e5e7eb;--pass:#047857;--fail:#b91c1c;--bg:#ffffff;--track:#f3f4f6}
*{box-sizing:border-box}
body{font-family:"Geist Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg);margin:0;padding:48px 20px;line-height:1.5;-webkit-print-color-adjust:exact;print-color-adjust:exact}
main{max-width:1060px;margin:0 auto}
h1{font-size:27px;letter-spacing:-0.02em;margin:0 0 6px}
h2{font-size:15px;text-transform:uppercase;letter-spacing:0.08em;color:var(--ink);margin:48px 0 4px;border-bottom:1px solid var(--line);padding-bottom:8px}
.question{color:var(--muted);font-size:14px;font-style:italic;margin:0 0 18px}
.meta{color:var(--muted);font-size:13.5px;margin-bottom:6px}
.evidence{display:inline-block;border:1px solid var(--accent);color:var(--accent);border-radius:999px;padding:2px 12px;font-size:12.5px;font-weight:600;margin-left:8px;vertical-align:middle}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:#f3f4f6;padding:1px 5px;border-radius:4px}
.small{font-size:12.5px;color:var(--muted);margin-top:10px;line-height:1.55}
.caveat{border-left:3px solid var(--accent);background:#f8fafc;padding:10px 14px;font-size:13px;color:#374151;margin:14px 0;border-radius:0 6px 6px 0}
.pass-text{color:var(--pass);font-weight:600}.fail-text{color:var(--fail);font-weight:600}

/* run legend */
table.legend{border-collapse:collapse;width:100%;font-size:13px;margin:18px 0 4px}
table.legend th,table.legend td{border:1px solid var(--line);padding:7px 10px;text-align:left}
table.legend th{background:#f9fafb;font-weight:600}
.run-tag{font-weight:700;color:var(--accent);white-space:nowrap}

/* ladder */
.ladder{margin:6px 0 4px}
.phase{margin:14px 0}
.phase-label{font-size:13px;font-weight:600;margin-bottom:4px}
.lane{display:grid;grid-template-columns:34px 1fr 86px;gap:10px;align-items:center;margin:3px 0}
.lane-tag{font-size:11.5px;font-weight:700;color:var(--muted);text-align:right}
.lane-track{position:relative;background:var(--track);border-radius:4px;height:17px}
.lane-fill{position:absolute;left:0;top:0;bottom:0;background:var(--accent);border-radius:4px}
.lane-missing{color:var(--muted);font-size:11px;padding:1px 8px;position:relative}
.lane-value{font-size:12.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
.gridline{position:absolute;top:0;bottom:0;width:1px;background:#e5e7eb;pointer-events:none}
.gridline:first-child{background:transparent}
.gridline-label{display:none}
.axis-row{margin-top:6px}
.axis-track{position:relative;height:16px}
.axis-tick{position:absolute;transform:translateX(-50%);font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.axis-tick:first-child{transform:none}
.axis-tick:last-child{transform:translateX(-100%)}

/* matrix */
.matrix-wrap{overflow-x:auto;margin-top:6px}
table.matrix{border-collapse:collapse;font-size:12.5px;min-width:760px;width:100%}
table.matrix th,table.matrix td{border:1px solid var(--line);padding:7px 9px;text-align:center;vertical-align:middle}
table.matrix th{background:#f9fafb;font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:0.04em;color:#374151}
table.matrix th:first-child,table.matrix th:nth-child(2){text-align:left}
td.arm-name{text-align:left;font-weight:600;white-space:nowrap}
tr.arm-group-start td{border-top-width:2px;border-top-color:#d1d5db}
.cell-main{font-weight:600}
.cell-sub{font-size:10.5px;color:var(--muted);font-weight:400;margin-top:1px}
td.cell-pass{color:var(--pass);background:#f0fdf7}
td.cell-fail{color:var(--fail);background:#fef5f5}
td.cell-na{color:var(--muted)}
td.cell-neutral{color:var(--ink);background:#f3f4f6}

/* stream strips */
.strip-block{margin:18px 0 8px}
.strip-run{font-size:13px;font-weight:600;margin-bottom:8px}
.strip-row{display:grid;grid-template-columns:210px 1fr;gap:2px 12px;align-items:center;margin:9px 0}
.strip-label{font-size:12.5px;text-align:right;color:var(--ink);grid-row:1}
.strip-track{position:relative;background:var(--track);border-radius:4px;height:16px;grid-row:1}
.strip-fill{position:absolute;top:0;bottom:0;background:var(--accent);border-radius:4px}
.strip-fill-bad{position:absolute;top:0;bottom:0;background:var(--fail);border-radius:4px}
.strip-na{color:var(--muted);font-size:11px;padding:0 8px}
.strip-meta{grid-column:2;font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums}

/* snapshot timeline */
.svg-wrap{overflow-x:auto;margin:8px 0}
.timeline-svg{min-width:900px;max-width:100%;height:auto;display:block}
.timeline-stats{display:flex;flex-wrap:wrap;gap:8px 22px;font-size:13px;margin:8px 0}
.timeline-stats .stat{white-space:nowrap}
.timeline-stale{font-size:13px;margin:10px 0}
.timeline-stale ul{margin:4px 0 0;padding-left:20px}
.timeline-stale li{margin:3px 0;color:#374151}
.timeline-block{margin:20px 0 10px}

/* footer */
.footer{margin-top:56px;border-top:1px solid var(--line);padding-top:20px}
.footer h3{font-size:13px;text-transform:uppercase;letter-spacing:0.08em;color:var(--muted);margin:0 0 10px}
.footer ul{margin:0;padding-left:20px;font-size:12.5px;color:#374151}
.footer li{margin:5px 0}

@media (max-width:720px){
  body{padding:28px 12px}
  .strip-row{grid-template-columns:1fr}
  .strip-label{text-align:left}
  .strip-meta{grid-column:1;margin-top:0}
  .lane{grid-template-columns:30px 1fr 76px;gap:6px}
}
@media print{
  body{padding:0}
  h2{page-break-after:avoid}
  .phase,.strip-row,.strip-block,.timeline-block,table.matrix tr{page-break-inside:avoid}
  .svg-wrap,.matrix-wrap{overflow-x:visible}
  .timeline-svg{min-width:0;width:100%}
}
</style></head><body><main>
<h1>The Minute Gap — signature visuals<span class="evidence">${esc(evidenceLine)}</span></h1>
<div class="meta">what survives Boat sandbox stop / resume / fork · generated ${esc(generatedAt)} · every measurement n=1 per run</div>
<table class="legend"><thead><tr><th>tag</th><th>run id</th><th>started (UTC)</th><th>verdict</th><th>notes</th></tr></thead><tbody>${runLegendRows(runs)}</tbody></table>
${excludedNote}
${sectionHtml}

<div class="footer"><h3>Method and caveats</h3>
<ul>
<li><strong>n=1 per run.</strong> Every bar, cell, and offset is a single observation from one run. These are not distributions; variance across runs is shown by overlaying runs, not by statistics.</li>
<li><strong>Correlational machine-identity evidence.</strong> Same-IP and hydration signals suggest (never prove) same-machine warm restore. Boat does not guarantee same-machine warm resume; treat identity claims as correlational.</li>
<li><strong>Clock-skew heuristic.</strong> Control-plane snapshot timestamps (marked †) and client/sandbox clocks are different clocks. Offsets computed across them are operational heuristics, not cross-machine ordering claims. The harness itself relies on the same comparison to detect snapshots.</li>
<li><strong>Page-cache / mmap caveat.</strong> The mmap dirty-write probe can be hydrated by earlier reads: the first file read after a restore may populate the page cache that later probes measure. mmap-vs-control generation comparisons are lower bounds on what the snapshot captured, not exact memory of write ordering.</li>
<li><strong>Probe contamination.</strong> Readiness probes run in a fixed order and earlier reads can hydrate later measurements; lifecycle latencies are CLI-observed and include client process overhead.</li>
<li><strong>Scoped claims.</strong> Everything here is scoped to the exact image, workload shape (continuous fsynced writer, adversarial for a snapshot system), small machine type, and trial account state measured. No claim generalizes beyond that.</li>
<li><strong>Negative controls gate trust.</strong> Each run's tamper, false-hash, and mmap-skew controls must fail verification for the run to count as evidence; the post-snapshot marker control must be absent from correct forks.</li>
</ul>
<div class="small" style="margin-top:14px">Inputs: <code>data/verdicts/spike-*.json</code> with raw event enrichment from <code>data/raw/&lt;runId&gt;.jsonl</code> when available. Generated by <code>node src/cli.ts visuals</code>.</div>
</div>
</main></body></html>`;
}

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

function loadVerdictFile(path: string): AnyObject | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as AnyObject;
  } catch {
    return null;
  }
}

function resolveRawEventsPath(verdict: AnyObject, verdictPath: string): string | null {
  const runId = String(verdict.runId ?? '');
  const candidates: string[] = [];
  if (typeof verdict.rawJsonl === 'string') candidates.push(verdict.rawJsonl);
  if (/^[A-Za-z0-9_-]+$/.test(runId)) {
    const verdictParent = dirname(dirname(verdictPath));
    candidates.push(join(verdictParent, 'raw', `${runId}.jsonl`));
    candidates.push(join(dirname(verdictParent), 'evidence', `${runId}.jsonl`));
    candidates.push(join(verdictParent, 'evidence', `${runId}.jsonl`));
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function expandVerdictArgs(args: string[], defaultGlobDir: string): string[] {
  const paths: string[] = [];
  for (const arg of args) {
    if (/[*?{}[\]]/.test(arg)) {
      paths.push(...globSync(arg).map((p) => resolve(p)));
    } else {
      paths.push(resolve(arg));
    }
  }
  if (paths.length === 0) {
    paths.push(...globSync(join(defaultGlobDir, 'spike-*.json')).map((p) => resolve(p)));
  }
  return [...new Set(paths)].sort();
}

export function writeVisuals(verdictPaths: string[], outDir: string): { out: string; runs: number; excluded: number } {
  const verdicts: AnyObject[] = [];
  const rawEventsByRunId = new Map<string, AnyObject[]>();
  const parseFailures: Array<{ runId: string; reason: string }> = [];
  for (const path of verdictPaths) {
    const verdict = loadVerdictFile(path);
    if (!verdict) {
      parseFailures.push({ runId: path.split('/').pop() ?? path, reason: 'file unreadable or invalid JSON' });
      continue;
    }
    verdicts.push(verdict);
    const rawPath = resolveRawEventsPath(verdict, path);
    const events = readRawEvents(rawPath);
    if (events.length > 0) rawEventsByRunId.set(String(verdict.runId ?? ''), events);
  }
  const html = renderVisuals(verdicts, { rawEventsByRunId, excluded: parseFailures });
  mkdirSync(outDir, { recursive: true });
  const out = resolve(outDir, 'minute-gap-visuals.html');
  writeFileSync(out, html);
  const usableCount = verdicts.filter((v) => Object.keys((v.measurements ?? {}) as AnyObject).length > 0).length;
  return { out, runs: usableCount, excluded: verdicts.length - usableCount + parseFailures.length };
}
