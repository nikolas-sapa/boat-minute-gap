import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { redactValue } from './events.ts';

function csvCell(value: unknown): string {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const escaped = text.replace(/"/g, '""');
  const guarded = /^[=+\-@]/.test(text) ? `'${escaped}` : escaped;
  return `"${guarded}"`;
}

function csvRow(values: unknown[]): string {
  return `${values.map(csvCell).join(',')}\n`;
}

export type ArtifactPaths = {
  eventsCsv: string;
  verificationCsv: string;
  verdictJson: string;
};

export function writeRunArtifacts(rawDir: string, processedDir: string, verdictDir: string, runId: string, verdict: Record<string, unknown>): ArtifactPaths {
  mkdirSync(processedDir, { recursive: true });
  mkdirSync(verdictDir, { recursive: true });
  const rawPath = resolve(rawDir, `${runId}.jsonl`);
  const rows = readFileSync(rawPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const eventsCsv = resolve(processedDir, `${runId}-events.csv`);
  let events = csvRow(['seq', 'ts', 'event', 'arm', 'sandboxId', 'latencyMs', 'exitCode', 'startsUsed', 'costSeconds', 'command', 'detailsJson']);
  for (const row of rows) {
    events += csvRow([row.seq, row.ts, row.event, row.arm, row.sandboxId, row.latencyMs, row.exitCode, row.startsUsed, row.costSeconds, row.command, row.details]);
  }
  writeFileSync(eventsCsv, events);

  const verificationCsv = resolve(processedDir, `${runId}-verification.csv`);
  let verification = csvRow(['seq', 'ts', 'event', 'arm', 'sandboxId', 'effectiveOk', 'reportedOk', 'failureCodes', 'unexpectedPresent', 'sqliteOk', 'hardlinkOk', 'latencyMs']);
  for (const row of rows) {
    if (row.event !== 'verification_pass' && row.event !== 'verification_fail') continue;
    const details = row.details && typeof row.details === 'object' ? row.details as Record<string, unknown> : {};
    const assessment = details.assessment && typeof details.assessment === 'object' ? details.assessment as Record<string, unknown> : {};
    verification += csvRow([
      row.seq,
      row.ts,
      row.event,
      row.arm,
      row.sandboxId,
      assessment.effectiveOk,
      assessment.reportedOk,
      Array.isArray(assessment.failureCodes) ? assessment.failureCodes.join('|') : null,
      Array.isArray(assessment.unexpectedPresent) ? assessment.unexpectedPresent.join('|') : null,
      assessment.sqliteOk,
      assessment.hardlinkOk,
      row.latencyMs,
    ]);
  }
  writeFileSync(verificationCsv, verification);

  const verdictJson = resolve(verdictDir, `${runId}.json`);
  writeFileSync(verdictJson, `${JSON.stringify(redactValue(verdict), null, 2)}\n`);
  return { eventsCsv, verificationCsv, verdictJson };
}
