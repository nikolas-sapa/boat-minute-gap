export type VerificationResultRow = {
  path?: string;
  status?: string;
  code?: string;
  message?: string;
  sha256?: string;
  mmap_generation?: number;
  control_generation?: number;
};

export type VerificationAssessment = {
  parseOk: boolean;
  reportedOk: boolean;
  effectiveOk: boolean;
  mode: string | null;
  passed: number | null;
  failed: number | null;
  failureCodes: string[];
  failurePaths: string[];
  unexpectedPresent: string[];
  expectedAbsentConfirmed: string[];
  exclusionFailures: string[];
  corruptionFailures: Array<{ path: string; code: string; message?: string }>;
  sqliteOk: boolean | null;
  hardlinkOk: boolean | null;
  manifestSha256: string | null;
  currentBootId: string | null;
  mmapGeneration: number | null;
  controlGeneration: number | null;
  error: string | null;
};

const exclusionPaths = new Set(['/tmp/minute-gap-control.bin', 'boatignored/ignored-output.bin']);

export function parseJsonDocument(stdout: string): unknown | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {
      return null;
    }
  }
}

export function assessVerification(stdout: string, allowPresentExclusions = false): VerificationAssessment {
  const parsed = parseJsonDocument(stdout);
  const object = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  const rows = Array.isArray(object?.results) ? object.results as VerificationResultRow[] : [];
  const failures = rows.filter((row) => row.status === 'fail');
  const unexpectedPresent = failures.filter((row) => row.code === 'unexpected_present').map((row) => String(row.path ?? ''));
  const exclusionFailures = failures
    .filter((row) => row.code === 'unexpected_present' && exclusionPaths.has(String(row.path ?? '')))
    .map((row) => String(row.path ?? ''));
  const corruptionFailures = failures
    .filter((row) => !(allowPresentExclusions && row.code === 'unexpected_present' && exclusionPaths.has(String(row.path ?? ''))))
    .map((row) => ({ path: String(row.path ?? ''), code: String(row.code ?? 'unknown'), ...(row.message ? { message: String(row.message) } : {}) }));
  const sqliteRows = rows.filter((row) => row.code === 'sqlite_ok' || row.code === 'sqlite_mismatch' || row.code === 'sqlite_corrupt');
  const hardlinkRows = rows.filter((row) => row.path === 'hardlink:g1');
  const manifest = rows.find((row) => row.path === 'manifest.json');
  const generationRow = rows.find((row) => row.path === 'mmap:generation');
  const fixtureReport = object != null && Array.isArray(object.results) && object.results.length > 0 && typeof object.mode === 'string';
  const reportShapeError = fixtureReport ? null : 'verification output is not a fixture report with a mode and non-empty results array';
  const reportedOk = fixtureReport && object?.ok === true;
  const reportedFailed = typeof object?.failed === 'number' ? object.failed : null;
  const failedCountConsistent = reportedFailed == null || reportedFailed === failures.length;
  const okConsistentWithRows = object?.ok === true ? failures.length === 0 : object?.ok === false ? failures.length > 0 : false;
  const consistencyErrors: string[] = [];
  if (fixtureReport && !failedCountConsistent) consistencyErrors.push(`failed count ${reportedFailed} contradicts ${failures.length} failing result row(s)`);
  if (fixtureReport && !okConsistentWithRows) consistencyErrors.push(`top-level ok=${String(object?.ok)} contradicts ${failures.length} failing result row(s)`);
  const internallyConsistent = consistencyErrors.length === 0;
  const strictReportedPass = object?.ok === true && failures.length === 0;
  const exclusionOnlyPass = allowPresentExclusions === true && object?.ok === false && failures.length > 0 && corruptionFailures.length === 0;
  const consistencyError = consistencyErrors.length > 0 ? consistencyErrors.join('; ') : null;
  return {
    parseOk: object != null,
    reportedOk,
    effectiveOk: fixtureReport && object?.error == null && internallyConsistent && corruptionFailures.length === 0 && (strictReportedPass || exclusionOnlyPass),
    mode: typeof object?.mode === 'string' ? object.mode : null,
    passed: typeof object?.passed === 'number' ? object.passed : null,
    failed: typeof object?.failed === 'number' ? object.failed : null,
    failureCodes: failures.map((row) => String(row.code ?? 'unknown')),
    failurePaths: failures.map((row) => String(row.path ?? '')),
    unexpectedPresent,
    expectedAbsentConfirmed: rows.filter((row) => row.code === 'expected_absent_confirmed').map((row) => String(row.path ?? '')),
    exclusionFailures,
    corruptionFailures,
    sqliteOk: sqliteRows.length === 0 ? null : sqliteRows.every((row) => row.code === 'sqlite_ok' && row.status === 'pass'),
    hardlinkOk: hardlinkRows.length === 0 ? null : hardlinkRows.every((row) => row.status === 'pass'),
    manifestSha256: typeof manifest?.sha256 === 'string' ? manifest.sha256 : null,
    currentBootId: typeof object?.current_boot_id === 'string' ? object.current_boot_id : null,
    mmapGeneration: typeof generationRow?.mmap_generation === 'number' ? generationRow.mmap_generation : null,
    controlGeneration: typeof generationRow?.control_generation === 'number' ? generationRow.control_generation : null,
    error: typeof object?.error === 'string' ? object.error : consistencyError ?? reportShapeError,
  };
}
