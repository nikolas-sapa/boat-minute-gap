import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

type AnyObject = Record<string, unknown>;

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function ms(value: unknown): string {
  const n = num(value);
  if (n == null) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
}

function esc(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function boolCell(value: boolean | null | undefined): string {
  if (value === true) return '<td class="pass">pass</td>';
  if (value === false) return '<td class="fail">fail</td>';
  return '<td class="na">n/a</td>';
}

function bar(label: string, valueMs: number | null, maxMs: number, note = ''): string {
  if (valueMs == null) return `<div class="bar-row"><div class="bar-label">${esc(label)}</div><div class="bar-track"><div class="bar-missing">no data</div></div><div class="bar-value">—</div></div>`;
  const width = Math.max(1.5, (valueMs / maxMs) * 100);
  return `<div class="bar-row"><div class="bar-label">${esc(label)}</div><div class="bar-track"><div class="bar-fill" style="width:${width}%"></div></div><div class="bar-value">${ms(valueMs)}${note ? ` <span class="note">${esc(note)}</span>` : ''}</div></div>`;
}

export function renderReport(verdict: AnyObject): string {
  const m = (verdict.measurements ?? {}) as AnyObject;
  const starts = (verdict.starts ?? {}) as AnyObject;
  const cost = (verdict.costSeconds ?? {}) as AnyObject;
  const usage = (cost.perSandboxUsage ?? {}) as AnyObject;
  const runningFork = (m.runningFork ?? null) as AnyObject | null;
  const attempts = Array.isArray(m.runningForkAttempts) ? m.runningForkAttempts as AnyObject[] : [];
  const warmProof = (m.warmMemoryProof ?? {}) as AnyObject;
  const coldProof = (m.coldMemoryProof ?? {}) as AnyObject;

  const timingRows: Array<[string, number | null, string]> = [
    ['create → ready', num(m.createReadyMs), ''],
    ['first command after create', num(m.createFirstCommandMs), ''],
    ['plain stop → stopped', num(m.plainStopMs), ''],
    ['warm resume → ready', num(m.warmResumeReadyMs), ''],
    ['first command after warm resume', num(m.warmFirstCommandMs), ''],
    ['cold resume → ready', num(m.coldResumeReadyMs), '10.2 min stopped'],
    ['first command after cold resume', num(m.coldFirstCommandMs), ''],
    ['stopped-fork first command', num(m['stopped-fork-plain-firstCommandMs']), ''],
    ['exact-fork first command', num(m['exact-stopped-fork-firstCommandMs']), ''],
  ];
  if (runningFork) timingRows.push(['running fork possible after', num(runningFork.forkableAfterMs), `attempt ${runningFork.successfulAttempt ?? '?'}`]);
  const maxMs = Math.max(1000, ...timingRows.map(([, v]) => v ?? 0));

  const verifyCells = (prefix: string, verification: AnyObject | null | undefined, streamKey?: string) => {
    const v = verification ?? {};
    const stream = streamKey ? (m[streamKey] ?? {}) as AnyObject : {};
    const streamOk = streamKey ? (stream.contiguous === true && stream.payload_mismatch_count === 0 && (stream.malformed ?? 0) === 0) : null;
    return { fixtureOk: v.effectiveOk as boolean | undefined, exclusionsClean: Array.isArray(v.unexpectedPresent) ? v.unexpectedPresent.length === 0 : (Array.isArray(v.failureCodes) ? !(v.failureCodes as unknown[]).includes('unexpected_present') : null), streamOk };
  };

  const arms = [
    { name: 'stopped fork (plain stop)', ...verifyCells('stopped-fork-plain', m.stoppedForkPlainVerification as AnyObject, 'stopped-fork-plain-streamSummary') },
    { name: 'stopped fork (exact stop)', ...verifyCells('exact-stopped-fork', m.exactStoppedForkVerification as AnyObject, 'exact-stopped-fork-streamSummary') },
    { name: 'warm resume', ...verifyCells('warm-resume', m.warmResumeVerification as AnyObject, 'warmStreamSummary') },
    { name: 'cold resume', ...verifyCells('cold-resume', m.coldResumeVerification as AnyObject, 'coldStreamSummary') },
    runningFork ? { name: 'running fork', ...verifyCells('running-fork', runningFork.verification as AnyObject, 'running-fork-streamSummary') } : null,
  ].filter((x): x is NonNullable<typeof x> => x != null);

  const readinessArms = ['stopped-fork-plain', 'exact-stopped-fork', 'warm-resume', 'cold-resume'].filter((arm) => m[`${arm}-readinessSuite`]);

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Minute Gap — ${esc(verdict.runId)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--accent:#006bff;--ink:#111827;--muted:#6b7280;--line:#e5e7eb;--pass:#047857;--fail:#b91c1c;--bg:#ffffff}
*{box-sizing:border-box}body{font-family:"Geist Sans",ui-sans-serif,system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg);margin:0;padding:40px 20px;line-height:1.5}
main{max-width:960px;margin:0 auto}
h1{font-size:26px;letter-spacing:-0.02em;margin:0 0 4px}h2{font-size:15px;text-transform:uppercase;letter-spacing:0.08em;color:var(--muted);margin:36px 0 12px;border-bottom:1px solid var(--line);padding-bottom:6px}
.meta{color:var(--muted);font-size:13px;margin-bottom:8px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:20px 0}
.kpi{border:1px solid var(--line);border-radius:8px;padding:12px 14px}
.kpi .k{font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:var(--muted)}
.kpi .v{font-size:20px;font-weight:600;margin-top:2px}
.bar-row{display:grid;grid-template-columns:210px 1fr 110px;gap:10px;align-items:center;margin:5px 0;font-size:13px}
.bar-label{color:var(--ink);text-align:right}
.bar-track{background:#f3f4f6;border-radius:4px;height:16px;overflow:hidden}
.bar-fill{background:var(--accent);height:100%;border-radius:4px}
.bar-missing{color:var(--muted);font-size:11px;padding:1px 8px}
.bar-value{font-variant-numeric:tabular-nums;white-space:nowrap}
.note{color:var(--muted);font-size:11px}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{border:1px solid var(--line);padding:7px 10px;text-align:center}
th{background:#f9fafb;font-weight:600;text-align:left}td:first-child{text-align:left}
td.pass{color:var(--pass);font-weight:600}td.fail{color:var(--fail);font-weight:600}td.na{color:var(--muted)}
.caveat{border-left:3px solid var(--accent);background:#f8fafc;padding:10px 14px;font-size:13px;color:#374151;margin:10px 0;border-radius:0 6px 6px 0}
code{font-family:ui-monospace,monospace;font-size:12px;background:#f3f4f6;padding:1px 5px;border-radius:4px}
.small{font-size:12px;color:var(--muted)}
</style></head><body><main>
<h1>The Minute Gap — run report</h1>
<div class="meta">run <code>${esc(verdict.runId)}</code> · verdict ${verdict.ok === true ? '<strong style="color:var(--pass)">ok</strong>' : '<strong style="color:var(--fail)">not clean</strong>'} · cleanup ${verdict.cleanupOk === true ? 'verified' : 'NOT clean'}</div>
<div class="kpis">
<div class="kpi"><div class="k">starts used</div><div class="v">${esc(starts.spikeStartsExecuted ?? '—')}</div></div>
<div class="kpi"><div class="k">billable seconds</div><div class="v">${esc(usage.totalBillableSeconds ?? cost.delta ?? '—')}</div></div>
<div class="kpi"><div class="k">cost (usage API)</div><div class="v">$${num(usage.totalDollars) != null ? num(usage.totalDollars)!.toFixed(5) : '—'}</div></div>
<div class="kpi"><div class="k">skips</div><div class="v">${Array.isArray(verdict.skips) ? verdict.skips.length : 0}</div></div>
<div class="kpi"><div class="k">errors</div><div class="v">${Array.isArray(verdict.errors) ? verdict.errors.length : 0}</div></div>
</div>
${Array.isArray(verdict.skips) && verdict.skips.length ? `<div class="caveat"><strong>Skipped/incomplete arms:</strong> ${verdict.skips.map(esc).join('; ')}</div>` : ''}

<h2>Lifecycle timing</h2>
${timingRows.map(([label, v, note]) => bar(label, v, maxMs, note)).join('\n')}
<div class="small">CLI-observed latencies, single process invocation each. Not distributions.</div>

<h2>What survived</h2>
<table><tr><th>arm</th><th>positive fixture</th><th>exclusions absent</th><th>stream contiguous + valid</th></tr>
${arms.map((arm) => `<tr><td>${esc(arm.name)}</td>${boolCell(arm.fixtureOk)}${boolCell(arm.exclusionsClean)}${boolCell(arm.streamOk)}</tr>`).join('\n')}
</table>
<div class="small">"exclusions absent" is expected to <em>fail</em> on a genuine same-machine warm restore: /tmp and .boatignore contents surviving there is evidence of machine identity, not snapshot content.</div>

<h2>Memory and process survival</h2>
<table><tr><th>arm</th><th>process writing after resume</th><th>seq delta in 1.6 s window</th><th>boot ids</th></tr>
<tr><td>warm resume</td>${boolCell(warmProof.processAliveAfterResume as boolean | null | undefined)}<td>${esc(warmProof.seqDeltaWhileRunning ?? '—')}</td><td class="small">${esc(Array.isArray(warmProof.bootIds) ? warmProof.bootIds.length : '—')} boot id(s)</td></tr>
<tr><td>cold resume</td>${boolCell(coldProof.processAliveAfterResume as boolean | null | undefined)}<td>${esc(coldProof.seqDeltaWhileRunning ?? '—')}</td><td class="small">${esc(Array.isArray(coldProof.bootIds) ? coldProof.bootIds.length : '—')} boot id(s)</td></tr>
${runningFork?.memoryProof ? `<tr><td>running fork</td>${boolCell((runningFork.memoryProof as AnyObject).processAliveAfterResume as boolean | null | undefined)}<td>${esc((runningFork.memoryProof as AnyObject).seqDeltaWhileRunning ?? '—')}</td><td class="small">${esc(Array.isArray((runningFork.memoryProof as AnyObject).bootIds) ? ((runningFork.memoryProof as AnyObject).bootIds as unknown[]).length : '—')} boot id(s)</td></tr>` : ''}
</table>
<div class="small">A memory-proof process writes a readback-verified record every 500 ms. Nothing restarts it on a fresh machine: if it keeps writing after resume or inside a fork, memory/process state crossed the boundary.</div>

<h2>Running-fork availability</h2>
${attempts.length ? `<table><tr><th>attempt</th><th>outcome</th><th>snapshot observed</th><th>elapsed</th></tr>${attempts.map((a) => `<tr><td>${esc(a.attempt)}</td><td class="${a.outcome === 'success' ? 'pass' : 'fail'}">${esc(a.outcome)}</td><td>${esc(String(a.snapshotFound))}</td><td>${ms(a.elapsedMs ?? a.timeToForkableMs)}</td></tr>`).join('\n')}</table>` : '<div class="caveat">No running-fork attempts recorded in this run.</div>'}
<div class="small">Workload: continuous fsynced stream writer (100 ms interval) plus memory-proof writer (500 ms interval). Fork availability under write pressure is the measurement, not a platform SLA claim.</div>

<h2>Readiness probes</h2>
${readinessArms.length ? `<table><tr><th>arm</th><th>first file byte</th><th>full file checksum</th><th>docker</th><th>systemd</th><th>suite total</th></tr>${readinessArms.map((arm) => {
    const suite = m[`${arm}-readinessSuite`] as AnyObject;
    const probes = (suite.probes ?? {}) as AnyObject;
    const probeMs = (name: string) => { const p = probes[name] as AnyObject | undefined; const ns = num(p?.probeLatencyNs); const cli = num(p?.cliLatencyMs); return ns != null ? `${(ns / 1e6).toFixed(1)} ms` : cli != null ? `${Math.round(cli)} ms (cli)` : '—'; };
    return `<tr><td>${esc(arm)}</td><td>${probeMs('first_file_byte')}</td><td>${probeMs('full_file_checksum')}</td><td>${probeMs('docker_version')}</td><td>${probeMs('systemd_state')}</td><td>${ms(suite.totalMs)}</td></tr>`;
  }).join('\n')}</table>` : '<div class="caveat">No readiness suites recorded.</div>'}
<div class="small">Fixed-order full-probe arm. Earlier reads can hydrate later measurements; these are not no-probe baselines.</div>

<h2>Reproduction</h2>
<div class="caveat">Raw events: <code>data/raw/${esc(verdict.runId)}.jsonl</code><br>Verdict: <code>data/verdicts/${esc(verdict.runId)}.json</code><br>Harness: <code>node --experimental-strip-types src/cli.ts spike --live</code> with <code>MINUTE_GAP_ALLOW_LIVE=1</code></div>
<div class="small">Single-run observations. No distributions. Claims are scoped to the exact image, workload, and trial account state measured.</div>
</main></body></html>`;
  return html;
}

export function writeReport(verdictPath: string, outDir: string): string {
  const verdict = JSON.parse(readFileSync(verdictPath, 'utf8')) as AnyObject;
  mkdirSync(outDir, { recursive: true });
  const runId = String(verdict.runId ?? 'report');
  const out = resolve(outDir, `${/^[A-Za-z0-9_-]+$/.test(runId) ? runId : 'report'}.html`);
  writeFileSync(out, renderReport(verdict));
  return out;
}
