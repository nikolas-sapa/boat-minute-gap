import { resolve } from 'node:path';
import {
  ACTIVE_STATES,
  asObject,
  boat,
  boatInfo,
  boatLimits,
  boatList,
  boatListAll,
  deleteSandbox,
  execRemote,
  execRemoteDetached,
  extractOperationId,
  extractProcessId,
  extractSandboxId,
  parseInfo,
  parseJsonLines,
  parseSandboxes,
  type JsonObject,
  type RunResult,
  scpToSandbox,
  sleep,
  stopSandbox,
  waitForState,
} from './boat.ts';
import { commandText, EventLogger, hashText, shortHash, type EventFields } from './events.ts';
import {
  buildArmPlan,
  COMPUTE_BUDGET_SECONDS,
  evaluatePreflight,
  FORK_TTL_SECONDS,
  MAX_CONCURRENT,
  MAX_SPIKE_STARTS,
  normalizeLimits,
  SOURCE_TTL_SECONDS,
  type ArmPlan,
  type LimitsSnapshot,
} from './guardrails.ts';
import { runFixtureNegativeControls } from './local-controls.ts';
import { assessVerification, parseJsonDocument, type VerificationAssessment } from './verify.ts';
import { writeRunArtifacts } from './artifacts.ts';

const repoRoot = resolve(new URL('..', import.meta.url).pathname);
const fixturePath = resolve(repoRoot, 'fixtures/minute_gap_fixture.py');
const rawDir = resolve(repoRoot, 'data/raw');
const processedDir = resolve(repoRoot, 'data/processed');
const verdictDir = resolve(repoRoot, 'data/verdicts');
const remoteFixture = '/home/user/minute_gap_fixture.py';
const fixtureRoot = '/home/user/mg-fixture';
const streamPath = '/home/user/mg-stream.jsonl';
const memoryProofPath = '/home/user/mg-memory-proof.jsonl';
const runningMarkerPath = '/home/user/post-snapshot-marker.txt';
const coldResumeDelayMs = 612_000;

type Cmd = { cmd: string; args: string[]; why: string; mutates: boolean };

type TrackedResource = {
  id: string;
  role: string;
  createdAtMs: number;
  deleted: boolean;
  cleanupError?: string;
};

type VerificationRecord = {
  arm: string;
  sandboxId: string;
  effectiveOk: boolean;
  reportedOk: boolean;
  failureCodes: string[];
  latencyMs: number;
};

type SpikeContext = {
  runId: string;
  logger: EventLogger;
  resources: TrackedResource[];
  startsExecuted: number;
  verificationRecords: VerificationRecord[];
  skips: string[];
  errors: string[];
  measurements: Record<string, unknown>;
  unknownActiveSeen: string[];
  rateLimitWaitMs: number;
};

function commandResultDetails(result: RunResult): Record<string, unknown> {
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutSha256: hashText(result.stdout),
    stderrSha256: hashText(result.stderr),
    jsonLines: parseJsonLines(result.stdout),
    timedOut: result.timedOut,
    signal: result.signal,
  };
}

function boatCommand(args: string[]): string {
  return commandText('boat', args);
}

function remoteExecArgs(id: string, command: string[], timeoutSeconds: number): string[] {
  return ['exec', '--timeout', String(timeoutSeconds), '--json', '--no-update', id, ...command];
}

export function execPayloadStdout(result: RunResult): string {
  const outer = parseJsonDocument(result.stdout);
  const object = asObject(outer);
  if (object && typeof object.stdout === 'string') return object.stdout;
  return result.stdout;
}

function parseRemoteObject(stdout: string): JsonObject | null {
  const parsed = parseJsonDocument(stdout);
  const direct = asObject(parsed);
  if (direct && typeof direct.stdout === 'string') return asObject(parseJsonDocument(direct.stdout));
  return direct;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function track(ctx: SpikeContext, id: string, role: string) {
  if (!ctx.resources.some((resource) => resource.id === id)) {
    ctx.resources.push({ id, role, createdAtMs: Date.now(), deleted: false });
  }
}

export function cleanupOwnershipProblem(runId: string, info: JsonObject | null, infoExitCode: number): string | null {
  if (infoExitCode !== 0) return `ownership check failed: boat info exit ${infoExitCode}`;
  if (!info) return 'ownership check failed: boat info output was not parseable';
  const labels = asObject(info.labels);
  const runLabel = typeof labels?.run === 'string' ? labels.run : null;
  if (runLabel == null) return 'ownership unknown: sandbox info has no run label';
  if (runLabel !== runId) return `ownership mismatch: sandbox run label is ${runLabel}, not ${runId}`;
  return null;
}

function installSignalCleanup(ctx: SpikeContext) {
  let started = false;
  const log = (event: string, fields: EventFields = {}) => {
    try {
      ctx.logger.write(event, fields);
    } catch {
      // Signal cleanup must continue even when event persistence fails.
    }
  };
  const handler = (signal: NodeJS.Signals) => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    if (started) process.exit(exitCode);
    started = true;
    const pending = ctx.resources.filter((resource) => !resource.deleted);
    log('signal_cleanup_started', {
      details: { signal, resourceIds: pending.map((resource) => resource.id) },
    });
    void Promise.allSettled(pending.map(async (resource) => {
      const infoResult = await boatInfo(resource.id);
      const ownershipProblem = cleanupOwnershipProblem(ctx.runId, parseInfo(infoResult.stdout), infoResult.code);
      if (ownershipProblem) {
        log('signal_cleanup_delete_refused', {
          sandboxId: resource.id,
          exitCode: infoResult.code,
          details: { error: ownershipProblem },
        });
        return;
      }
      const args = ['delete', resource.id, '--yes', '--json'];
      const result = await boat(args, 8000);
      log('signal_cleanup_delete_result', {
        sandboxId: resource.id,
        latencyMs: result.durationMs,
        command: boatCommand(args),
        exitCode: result.code,
        details: commandResultDetails(result),
      });
    })).then(() => {
      log('signal_cleanup_finished', { details: { signal } });
      process.exit(exitCode);
    }, () => {
      process.exit(exitCode);
    });
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
}

function activeIdsFromList(result: RunResult): Array<{ id: string; state: string; name: string | null; labels: Record<string, unknown> | null }> {
  return parseSandboxes(result.stdout)
    .filter((sandbox) => typeof sandbox.id === 'string' && typeof sandbox.state === 'string' && ACTIVE_STATES.has(String(sandbox.state)))
    .map((sandbox) => ({
      id: String(sandbox.id),
      state: String(sandbox.state),
      name: typeof sandbox.name === 'string' ? sandbox.name : null,
      labels: asObject(sandbox.labels),
    }));
}

async function enforceStartGuard(ctx: SpikeContext, phase: string): Promise<LimitsSnapshot> {
  const started = performance.now();
  let lastLimits: LimitsSnapshot | null = null;
  let lastActive: Array<{ id: string; state: string; name: string | null; labels: Record<string, unknown> | null }> = [];
  let lastUnknown: string[] = [];
  let lastReason = 'unknown';
  for (let attempt = 0; attempt < 24; attempt++) {
    const limitsResult = await boatLimits();
    const listResult = await boatList();
    if (limitsResult.code !== 0) throw new Error(`limits check failed before ${phase}: exit ${limitsResult.code}`);
    if (listResult.code !== 0) throw new Error(`sandbox list check failed before ${phase}: exit ${listResult.code}`);
    const limits = normalizeLimits(limitsResult.stdout);
    if (!limits) throw new Error(`limits output was not parseable before ${phase}`);
    lastLimits = limits;
    const active = activeIdsFromList(listResult);
    const owned = new Set(ctx.resources.map((resource) => resource.id));
    const unknown = active.filter((sandbox) => !owned.has(sandbox.id)).map((sandbox) => sandbox.id);
    lastActive = active;
    lastUnknown = unknown;
    for (const id of unknown) {
      if (!ctx.unknownActiveSeen.includes(id)) ctx.unknownActiveSeen.push(id);
    }
    const minuteRemaining = limits.starts.minute.remaining;
    const dayRemaining = limits.starts.day.remaining;
    const hourRemaining = limits.starts.hour.remaining;
    const minuteOk = limits.starts.unlimited || minuteRemaining == null || minuteRemaining >= 1;
    const windowOk = limits.starts.unlimited || ((dayRemaining == null || dayRemaining >= 1) && (hourRemaining == null || hourRemaining >= 1));
    const concurrencyOk = unknown.length === 0 && active.length + 1 <= MAX_CONCURRENT;
    const spikeCapOk = ctx.startsExecuted < MAX_SPIKE_STARTS;
    if (minuteOk && windowOk && concurrencyOk && spikeCapOk) {
      const waitMs = performance.now() - started;
      if (waitMs > 500) {
        ctx.rateLimitWaitMs += waitMs;
        ctx.logger.write('rate_limit_wait', {
          latencyMs: waitMs,
          startsUsed: ctx.startsExecuted,
          details: { phase, waitMs, attempt, reason: 'start window or concurrency guard waited' },
        });
      }
      ctx.logger.write('start_guard_pass', {
        startsUsed: ctx.startsExecuted,
        details: {
          phase,
          attempt,
          activeSandboxIds: active.map((sandbox) => sandbox.id),
          unknownActiveIds: unknown,
          starts: limits.starts,
          spikeStartsExecuted: ctx.startsExecuted,
          maxSpikeStarts: MAX_SPIKE_STARTS,
        },
      });
      return limits;
    }
    lastReason = !minuteOk || !windowOk
      ? 'account start window exhausted temporarily'
      : !concurrencyOk
        ? `concurrency guard active=${active.length} unknown=${unknown.join(',')}`
        : `spike start cap reached ${ctx.startsExecuted}/${MAX_SPIKE_STARTS}`;
    if (!spikeCapOk) break;
    await sleep(5000);
  }
  ctx.logger.write('error', {
    startsUsed: ctx.startsExecuted,
    details: {
      phase,
      error: `start guard failed: ${lastReason}`,
      active: lastActive,
      unknownActiveIds: lastUnknown,
      starts: lastLimits?.starts ?? null,
    },
  });
  throw new Error(`start guard failed before ${phase}: ${lastReason}`);
}

async function runLifecycle(
  ctx: SpikeContext,
  kind: 'create' | 'resume' | 'fork',
  args: string[],
  arm: string,
  role: string,
  excludeId?: string,
): Promise<{ id: string; result: RunResult; readyLatencyMs: number }> {
  ctx.logger.write(`${kind}_requested`, {
    arm,
    command: boatCommand(args),
    startsUsed: ctx.startsExecuted,
  });
  const started = performance.now();
  let seenId: string | null = null;
  let sawStart = false;
  let readyLatencyMs: number | null = null;
  const result = await boat(args, 180000, (line, elapsedMs) => {
    const parsedLine = parseJsonLines(line)[0];
    const object = asObject(parsedLine);
    const id = object && object.event !== 'error' ? extractSandboxId(JSON.stringify(object), excludeId) : null;
    if (id && kind !== 'resume') track(ctx, id, role);
    if (id && !seenId) seenId = id;
    const eventName = typeof object?.event === 'string' ? object.event : null;
    if ((eventName === 'created' || eventName === 'accepted' || id) && !sawStart) {
      sawStart = true;
      ctx.logger.write(`${kind}_accepted`, {
        arm,
        sandboxId: id,
        latencyMs: elapsedMs,
        startsUsed: ctx.startsExecuted,
        details: { line: parsedLine ?? line },
      });
    }
    if (eventName === 'state') {
      ctx.logger.write(`${kind}_state`, {
        arm,
        sandboxId: id ?? seenId,
        latencyMs: elapsedMs,
        details: { line: parsedLine ?? line },
      });
    }
    if (eventName === 'ready' && readyLatencyMs == null) {
      readyLatencyMs = elapsedMs;
      ctx.logger.write(`${kind}_ready`, {
        arm,
        sandboxId: id ?? seenId,
        latencyMs: elapsedMs,
        startsUsed: ctx.startsExecuted,
        details: { line: parsedLine ?? line },
      });
    }
    if (eventName === 'error') {
      ctx.logger.write('error', {
        arm,
        sandboxId: id ?? seenId,
        latencyMs: elapsedMs,
        details: { phase: `${kind}_stream`, line: parsedLine ?? line },
      });
    }
  });
  const completedOutputId = result.code === 0 ? extractSandboxId(result.stdout, excludeId, { allowTextFallback: true }) : null;
  const id = completedOutputId ?? seenId;
  if (id && kind !== 'resume' && result.code === 0) track(ctx, id, role);
  if (sawStart || result.code === 0) ctx.startsExecuted += 1;
  if (readyLatencyMs == null && result.code === 0) {
    readyLatencyMs = performance.now() - started;
    ctx.logger.write(`${kind}_ready`, {
      arm,
      sandboxId: id,
      latencyMs: readyLatencyMs,
      startsUsed: ctx.startsExecuted,
      details: { inferredFrom: 'cli_exit_after_wait' },
    });
  }
  ctx.logger.write(`${kind}_result`, {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    startsUsed: ctx.startsExecuted,
    details: commandResultDetails(result),
  });
  if (result.code !== 0 || !id) {
    throw new Error(`${kind} failed for ${arm}: exit=${result.code} id=${id ?? 'none'}`);
  }
  return { id, result, readyLatencyMs: readyLatencyMs ?? result.durationMs };
}

async function firstCommand(ctx: SpikeContext, id: string, arm: string): Promise<RunResult> {
  const command = ['python3', '--version'];
  const args = remoteExecArgs(id, command, 10);
  const result = await execRemote(id, command, 10);
  ctx.logger.write('first_command', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: commandResultDetails(result),
  });
  return result;
}

async function slowReadinessProbe(ctx: SpikeContext, id: string, arm: string, fastLatencyMs: number) {
  const command = ['python3', '-c', 'import time; time.sleep(0.75); print("slow-readiness-ok")'];
  const args = remoteExecArgs(id, command, 10);
  const result = await execRemote(id, command, 10);
  ctx.logger.write('readiness_probe', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: {
      fastCommandLatencyMs: fastLatencyMs,
      deliberateSleepMs: 750,
      slowCommandLatencyMs: result.durationMs,
      slowLargerThanFast: result.durationMs > fastLatencyMs,
      result: commandResultDetails(result),
    },
  });
  ctx.measurements[`${arm}-readiness`] = {
    fastCommandLatencyMs: fastLatencyMs,
    slowCommandLatencyMs: result.durationMs,
    slowLargerThanFast: result.durationMs > fastLatencyMs,
  };
}

async function probeReadinessSuite(ctx: SpikeContext, id: string, arm: string) {
  const mediumPath = `${fixtureRoot}/files/medium/det-medium.bin`;
  const probes: Array<{ name: string; command: string[]; parseJson: boolean }> = [
    {
      name: 'first_file_byte',
      command: ['python3', '-c', `import time,json\np=${JSON.stringify(mediumPath)}\nt=time.monotonic_ns()\nwith open(p,'rb') as f: b=f.read(1)\nprint(json.dumps({'bytes':len(b),'probe_latency_ns':time.monotonic_ns()-t}))`],
      parseJson: true,
    },
    {
      name: 'full_file_checksum',
      command: ['python3', '-c', `import time,json,hashlib\np=${JSON.stringify(mediumPath)}\nt=time.monotonic_ns()\nh=hashlib.sha256()\nwith open(p,'rb') as f:\n for chunk in iter(lambda:f.read(65536),b''): h.update(chunk)\nprint(json.dumps({'sha256':h.hexdigest(),'probe_latency_ns':time.monotonic_ns()-t}))`],
      parseJson: true,
    },
    { name: 'docker_version', command: ['docker', 'version'], parseJson: false },
    { name: 'systemd_state', command: ['systemctl', 'is-system-running'], parseJson: false },
  ];
  const started = performance.now();
  const measurements: Record<string, unknown> = {};
  for (const [index, probe] of probes.entries()) {
    const result = await execRemote(id, probe.command, 30);
    const parsed = probe.parseJson ? parseRemoteObject(result.stdout) : null;
    const payload = parseRemoteObject(result.stdout);
    measurements[probe.name] = {
      order: index + 1,
      exitCode: result.code,
      cliLatencyMs: result.durationMs,
      probeLatencyNs: parsed?.probe_latency_ns ?? null,
      parsed,
      stdoutPreview: typeof payload?.stdout === 'string' ? payload.stdout.slice(0, 500) : result.stdout.slice(0, 500),
    };
    ctx.logger.write('readiness_probe_step', {
      arm,
      sandboxId: id,
      latencyMs: result.durationMs,
      exitCode: result.code,
      details: {
        probe: probe.name,
        order: index + 1,
        command: probe.command.join(' '),
        parsed,
        result: commandResultDetails(result),
        contaminationNote: 'fixed-order full-probe arm; earlier reads can hydrate later file measurements',
      },
    });
  }
  const totalMs = performance.now() - started;
  ctx.logger.write('readiness_probe_suite', {
    arm,
    sandboxId: id,
    latencyMs: totalMs,
    details: { measurements, ordering: probes.map((probe) => probe.name), contaminationNote: 'full-probe arm only; not a no-probe baseline' },
  });
  ctx.measurements[`${arm}-readinessSuite`] = { totalMs, probes: measurements, ordering: probes.map((probe) => probe.name), probeArmType: 'full-probe-fixed-order' };
}

async function verifyRemote(
  ctx: SpikeContext,
  id: string,
  root: string,
  arm: string,
  sourceMode: boolean,
  allowPresentExclusions = false,
): Promise<VerificationAssessment> {
  const command = ['python3', remoteFixture, 'verify', root, ...(sourceMode ? ['--source'] : [])];
  const args = remoteExecArgs(id, command, 60);
  const result = await execRemote(id, command, 60);
  const assessment = assessVerification(execPayloadStdout(result), allowPresentExclusions);
  const event = assessment.effectiveOk ? 'verification_pass' : 'verification_fail';
  ctx.logger.write(event, {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: {
      root,
      sourceMode,
      allowPresentExclusions,
      assessment,
      result: commandResultDetails(result),
    },
  });
  ctx.verificationRecords.push({
    arm,
    sandboxId: id,
    effectiveOk: assessment.effectiveOk,
    reportedOk: assessment.reportedOk,
    failureCodes: assessment.failureCodes,
    latencyMs: result.durationMs,
  });
  if (sourceMode) {
    ctx.logger.write('fixture_source_verification', {
      arm,
      sandboxId: id,
      latencyMs: result.durationMs,
      exitCode: result.code,
      details: { effectiveOk: assessment.effectiveOk, reportedOk: assessment.reportedOk },
    });
  }
  return assessment;
}

async function uploadWriteVerifyFixture(ctx: SpikeContext, id: string, root: string, arm: string) {
  const scpArgs = ['scp', fixturePath, `${id}:${remoteFixture}`, '--json'];
  const scp = await scpToSandbox(id, fixturePath, remoteFixture);
  ctx.logger.write('fixture_uploaded', {
    arm,
    sandboxId: id,
    latencyMs: scp.durationMs,
    command: boatCommand(scpArgs),
    exitCode: scp.code,
    details: commandResultDetails(scp),
  });
  if (scp.code !== 0) throw new Error(`fixture upload failed for ${arm}`);

  const writeCommand = ['python3', remoteFixture, 'write', root];
  const writeArgs = remoteExecArgs(id, writeCommand, 60);
  const write = await execRemote(id, writeCommand, 60);
  const parsed = parseRemoteObject(write.stdout);
  ctx.logger.write('fixture_written', {
    arm,
    sandboxId: id,
    latencyMs: write.durationMs,
    command: boatCommand(writeArgs),
    exitCode: write.code,
    details: { root, parsed, result: commandResultDetails(write) },
  });
  if (write.code !== 0) throw new Error(`fixture write failed for ${arm}`);
  const sourceAssessment = await verifyRemote(ctx, id, root, `${arm}-source`, true);
  if (!sourceAssessment.effectiveOk) throw new Error(`source fixture verification failed for ${arm}`);
}

async function remmapFixture(ctx: SpikeContext, id: string, root: string, arm: string) {
  const command = ['python3', remoteFixture, 'remmap', root];
  const args = remoteExecArgs(id, command, 30);
  const result = await execRemote(id, command, 30);
  ctx.logger.write('mmap_rewrite_pre_stop', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: { parsed: parseRemoteObject(result.stdout), result: commandResultDetails(result) },
  });
  if (result.code !== 0) throw new Error(`mmap rewrite failed for ${arm}`);
  const generation = numericField(parseRemoteObject(result.stdout), 'generation');
  ctx.measurements[`${arm}-remmapGeneration`] = generation;
  return generation;
}

async function streamSummary(ctx: SpikeContext, id: string, arm: string): Promise<JsonObject | null> {
  const command = ['python3', remoteFixture, 'stream-summary', streamPath];
  const args = remoteExecArgs(id, command, 30);
  const result = await execRemote(id, command, 30);
  const parsed = parseRemoteObject(result.stdout);
  ctx.logger.write('stream_summary', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: { summary: parsed, result: commandResultDetails(result) },
  });
  return result.code === 0 ? parsed : null;
}

async function startMemoryProof(ctx: SpikeContext, id: string, arm: string, token: string) {
  const command = ['python3', remoteFixture, 'memory-proof', memoryProofPath, token, '--count', '1000000', '--interval-ms', '500'];
  const result = await execRemoteDetached(id, command);
  const processId = extractProcessId(result.stdout);
  ctx.logger.write('memory_proof_started', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    exitCode: result.code,
    details: { processId, tokenPresentInEvents: false, result: commandResultDetails(result) },
  });
  if (result.code !== 0) throw new Error(`memory proof start failed for ${arm}`);
  return processId;
}

async function memorySummary(ctx: SpikeContext, id: string, arm: string, token: string): Promise<JsonObject | null> {
  const command = ['python3', remoteFixture, 'memory-summary', memoryProofPath, token];
  const args = remoteExecArgs(id, command, 30);
  const result = await execRemote(id, command, 30);
  const parsed = parseRemoteObject(result.stdout);
  ctx.logger.write('memory_proof_summary', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: { summary: parsed, result: commandResultDetails(result) },
  });
  return result.code === 0 ? parsed : null;
}

function numericField(object: JsonObject | null, key: string): number | null {
  const value = object?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function streamSummaryMeasurementUsable(value: unknown): boolean {
  const object = asObject(value);
  return object != null
    && object.exists === true
    && typeof object.records === 'number' && object.records > 0
    && typeof object.malformed === 'number'
    && typeof object.contiguous === 'boolean'
    && typeof object.payload_mismatch_count === 'number';
}

export function memoryProofMeasurementUsable(value: unknown): boolean {
  const object = asObject(value);
  return object != null
    && typeof object.processAliveAfterResume === 'boolean'
    && typeof object.firstSampleLastSeq === 'number'
    && typeof object.secondSampleLastSeq === 'number'
    && typeof object.seqDeltaWhileRunning === 'number';
}

async function memoryProcessAliveAfterResume(ctx: SpikeContext, id: string, arm: string, token: string) {
  const first = await memorySummary(ctx, id, `${arm}-alive-sample-1`, token);
  await sleep(1600);
  const second = await memorySummary(ctx, id, `${arm}-alive-sample-2`, token);
  const firstSeq = numericField(first, 'last_seq');
  const secondSeq = numericField(second, 'last_seq');
  const alive = firstSeq != null && secondSeq != null ? secondSeq > firstSeq : null;
  return {
    processAliveAfterResume: alive,
    firstSampleLastSeq: firstSeq,
    secondSampleLastSeq: secondSeq,
    seqDeltaWhileRunning: firstSeq != null && secondSeq != null ? secondSeq - firstSeq : null,
    bootIds: second?.boot_ids ?? first?.boot_ids ?? [],
    interpretation: 'processAliveAfterResume=true means the memory-proof process kept writing after resume. Nothing restarts it on a fresh machine, so this is direct evidence memory/process state survived. false means disk-only restore or process loss. The pre-stop baseline is not used because writes can enter the final stop snapshot after that baseline.',
  };
}

async function captureInfo(ctx: SpikeContext, id: string, arm: string): Promise<JsonObject | null> {
  const result = await boatInfo(id);
  const info = parseInfo(result.stdout);
  ctx.logger.write('sandbox_info', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    exitCode: result.code,
    details: {
      state: info?.state ?? null,
      ip: info?.ip ?? null,
      hydrated: info?.hydrated ?? null,
      hydratedAt: info?.hydratedAt ?? null,
      hydration: info?.hydration ?? null,
      snapshotAvailable: info?.snapshotAvailable ?? null,
      snapshotCompletedAt: info?.snapshotCompletedAt ?? null,
      lastSnapshotAttemptAt: info?.lastSnapshotAttemptAt ?? null,
      archiveAfter: info?.archiveAfter ?? null,
      ttlSeconds: info?.ttlSeconds ?? null,
      result: commandResultDetails(result),
    },
  });
  return info;
}

async function writeRunningMarker(ctx: SpikeContext, id: string): Promise<JsonObject | null> {
  const content = `minute-gap running-fork marker\nrunId=${ctx.runId}\n`;
  const code = `import os,json,time\np=${JSON.stringify(runningMarkerPath)}\ndata=${JSON.stringify(content)}\nwith open(p,'w') as f:\n f.write(data); f.flush(); os.fsync(f.fileno())\nprint(json.dumps({'written':True,'path':p,'bytes':len(data),'wall_ns':time.time_ns()}))`;
  const command = ['python3', '-c', code];
  const result = await execRemote(id, command, 30);
  const parsed = parseRemoteObject(result.stdout);
  ctx.logger.write('post_snapshot_marker_written', {
    arm: 'running-fork',
    sandboxId: id,
    latencyMs: result.durationMs,
    exitCode: result.code,
    details: { markerPath: runningMarkerPath, parsed, result: commandResultDetails(result) },
  });
  if (result.code !== 0) throw new Error('post-snapshot marker write failed');
  return parsed;
}

async function probePath(ctx: SpikeContext, id: string, path: string, arm: string): Promise<boolean | null> {
  const code = `import json,os\nprint(json.dumps({'exists':os.path.exists(${JSON.stringify(path)})}))`;
  const result = await execRemote(id, ['python3', '-c', code], 30);
  const parsed = parseRemoteObject(result.stdout);
  const exists = typeof parsed?.exists === 'boolean' ? parsed.exists : null;
  ctx.logger.write('path_probe', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    exitCode: result.code,
    details: { path, exists, parsed, result: commandResultDetails(result) },
  });
  return exists;
}

async function waitForSnapshotAfter(ctx: SpikeContext, id: string, afterMs: number, timeoutMs: number): Promise<{ found: boolean; completedAt: string | null; attemptAt: string | null; attemptAfterWrite: boolean | null; waitedMs: number }> {
  const started = performance.now();
  let completedAt: string | null = null;
  let attemptAt: string | null = null;
  let snapshotAvailable = false;
  let polls = 0;
  while (performance.now() - started < timeoutMs) {
    polls += 1;
    const infoResult = await boatInfo(id);
    const info = parseInfo(infoResult.stdout);
    completedAt = typeof info?.snapshotCompletedAt === 'string' ? info.snapshotCompletedAt : null;
    attemptAt = typeof info?.lastSnapshotAttemptAt === 'string' ? info.lastSnapshotAttemptAt : null;
    snapshotAvailable = info?.snapshotAvailable === true;
    if (snapshotAvailable && completedAt && Date.parse(completedAt) > afterMs) {
      const waitedMs = performance.now() - started;
      const attemptAfterWrite = attemptAt ? Date.parse(attemptAt) > afterMs : null;
      ctx.logger.write('background_snapshot_observed', {
        arm: 'running-fork',
        sandboxId: id,
        latencyMs: waitedMs,
        details: { completedAt, attemptAt, attemptAfterWrite, afterMs, polls, snapshotAvailable },
      });
      return { found: true, completedAt, attemptAt, attemptAfterWrite, waitedMs };
    }
    await sleep(3000);
  }
  const waitedMs = performance.now() - started;
  const attemptAfterWrite = attemptAt ? Date.parse(attemptAt) > afterMs : null;
  ctx.logger.write('background_snapshot_not_observed', {
    arm: 'running-fork',
    sandboxId: id,
    latencyMs: waitedMs,
    details: { completedAt, attemptAt, attemptAfterWrite, afterMs, polls, snapshotAvailable, timeoutMs },
  });
  return { found: false, completedAt, attemptAt, attemptAfterWrite, waitedMs };
}

async function stopAndWait(ctx: SpikeContext, id: string, exact: boolean, arm: string): Promise<{ latencyMs: number; info: JsonObject | null }> {
  const args = ['stop', id, ...(exact ? ['--exact'] : []), '--json'];
  const started = performance.now();
  ctx.logger.write('stop_requested', {
    arm,
    sandboxId: id,
    command: boatCommand(args),
    details: { exact },
  });
  const result = await stopSandbox(id, exact);
  const operationId = extractOperationId(result.stdout);
  ctx.logger.write(result.code === 0 ? 'stop_accepted' : 'error', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: { exact, operationId, result: commandResultDetails(result) },
  });
  if (result.code !== 0) throw new Error(`stop failed for ${id}`);
  let lastState: string | null = null;
  const wait = await waitForState(id, ['stopped', 'archived'], 180000, 1500, (state, info, exitCode, elapsedMs) => {
    if (state !== lastState) {
      lastState = state;
      ctx.logger.write('stop_state', {
        arm,
        sandboxId: id,
        latencyMs: performance.now() - started,
        exitCode,
        details: { state, exact, info },
      });
    }
  });
  if (!wait.ok) throw new Error(`timed out waiting for ${id} to stop`);
  const latencyMs = performance.now() - started;
  ctx.logger.write('stopped', {
    arm,
    sandboxId: id,
    latencyMs,
    details: { exact, operationId, state: wait.state, info: wait.info, polls: wait.polls },
  });
  return { latencyMs, info: wait.info };
}

async function deleteAndVerify(ctx: SpikeContext, resource: TrackedResource, arm: string): Promise<boolean> {
  const id = resource.id;
  const args = ['delete', id, '--yes', '--json'];
  ctx.logger.write('delete_requested', {
    arm,
    sandboxId: id,
    command: boatCommand(args),
  });
  const result = await deleteSandbox(id);
  ctx.logger.write('delete_result', {
    arm,
    sandboxId: id,
    latencyMs: result.durationMs,
    command: boatCommand(args),
    exitCode: result.code,
    details: commandResultDetails(result),
  });
  let verified = false;
  const started = performance.now();
  while (performance.now() - started < 30000) {
    const list = await boatListAll();
    const visible = list.code === 0 && parseSandboxes(list.stdout).some((sandbox) => sandbox.id === id);
    if (list.code === 0 && !visible) {
      verified = true;
      break;
    }
    await sleep(1000);
  }
  ctx.logger.write(verified ? 'delete_verified' : 'error', {
    arm,
    sandboxId: id,
    latencyMs: performance.now() - started,
    details: verified ? { deleted: true } : { error: 'sandbox still visible after delete', deleteExitCode: result.code },
  });
  if (verified && result.code === 0) {
    resource.deleted = true;
    return true;
  }
  return false;
}

async function cleanupResource(ctx: SpikeContext, resource: TrackedResource, arm: string): Promise<boolean> {
  if (resource.deleted) return true;
  try {
    const infoResult = await boatInfo(resource.id);
    const info = parseInfo(infoResult.stdout);
    const state = typeof info?.state === 'string' ? info.state : null;
    ctx.logger.write('cleanup_resource_state', {
      arm,
      sandboxId: resource.id,
      exitCode: infoResult.code,
      details: { role: resource.role, state, info },
    });
    const ownershipProblem = cleanupOwnershipProblem(ctx.runId, info, infoResult.code);
    if (ownershipProblem) {
      const message = `refusing cleanup mutation: ${ownershipProblem}`;
      resource.cleanupError = message;
      ctx.errors.push(`cleanup ${resource.id}: ${message}`);
      ctx.logger.write('error', {
        arm,
        sandboxId: resource.id,
        exitCode: infoResult.code,
        details: { phase: 'cleanup_ownership_check', error: message, role: resource.role },
      });
      return false;
    }
    if (!['stopped', 'archived'].includes(state ?? '') && infoResult.code === 0) {
      try {
        await stopAndWait(ctx, resource.id, false, `${arm}-cleanup`);
      } catch (stopError) {
        ctx.logger.write('error', {
          arm,
          sandboxId: resource.id,
          details: { phase: 'cleanup_stop_attempt', error: errorMessage(stopError), note: 'delete will still be attempted because the resource is disposable' },
        });
      }
    }
    return await deleteAndVerify(ctx, resource, arm);
  } catch (error) {
    const message = errorMessage(error);
    resource.cleanupError = message;
    ctx.errors.push(`cleanup ${resource.id}: ${message}`);
    ctx.logger.write('error', {
      arm,
      sandboxId: resource.id,
      details: { phase: 'cleanup_resource', error: message },
    });
    return false;
  }
}

async function collectUsageAccounting(ctx: SpikeContext): Promise<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  let totalSeconds = 0;
  let totalDollars = 0;
  let complete = true;
  for (const resource of ctx.resources) {
    const result = await boat(['usage', resource.id, '--json'], 30000);
    const parsed = asObject(parseJsonDocument(result.stdout));
    const seconds = typeof parsed?.seconds === 'number' ? parsed.seconds : null;
    const dollars = typeof parsed?.dollars === 'number' ? parsed.dollars : null;
    if (seconds != null) totalSeconds += seconds;
    if (dollars != null) totalDollars += dollars;
    if (result.code !== 0 || !parsed) complete = false;
    rows.push({
      sandboxId: resource.id,
      role: resource.role,
      seconds,
      dollars,
      billingMultiplier: parsed?.billingMultiplier ?? null,
      running: parsed?.running ?? null,
      exitCode: result.code,
    });
    ctx.logger.write('usage_accounting', {
      sandboxId: resource.id,
      latencyMs: result.durationMs,
      command: boatCommand(['usage', resource.id, '--json']),
      exitCode: result.code,
      costSeconds: seconds,
      details: { role: resource.role, usage: parsed, result: commandResultDetails(result) },
    });
  }
  return { complete, rows, totalBillableSeconds: totalSeconds, totalDollars, note: 'boat usage seconds are billable machine-seconds with the small-type multiplier already applied' };
}

async function cleanupAll(ctx: SpikeContext): Promise<boolean> {
  let ok = true;
  for (const resource of [...ctx.resources].reverse()) {
    const resourceOk = await cleanupResource(ctx, resource, 'cleanup');
    ok = ok && resourceOk;
  }
  const hasRunLabel = (sandbox: JsonObject) => asObject(sandbox.labels)?.run === ctx.runId;
  const sweepList = await boatListAll();
  if (sweepList.code === 0) {
    const leaked = parseSandboxes(sweepList.stdout).filter((sandbox) => hasRunLabel(sandbox) && !ctx.resources.some((resource) => resource.id === sandbox.id));
    for (const sandbox of leaked) {
      const resource: TrackedResource = { id: String(sandbox.id), role: 'leaked-untracked-label-sweep', createdAtMs: Date.now(), deleted: false };
      ctx.resources.push(resource);
      ctx.logger.write('leaked_untracked_sandbox_found', {
        sandboxId: resource.id,
        details: { state: sandbox.state ?? null, name: sandbox.name ?? null, note: 'sandbox carried this run label but was never tracked; deleting defensively' },
      });
      const resourceOk = await cleanupResource(ctx, resource, 'label-sweep-cleanup');
      ok = ok && resourceOk;
    }
  } else {
    ok = false;
    ctx.logger.write('error', { details: { phase: 'cleanup_label_sweep', error: `boat list --all failed: exit ${sweepList.code}` } });
  }
  const finalList = await boatListAll();
  const remainingLabeled = finalList.code === 0 ? parseSandboxes(finalList.stdout).filter(hasRunLabel).map((sandbox) => String(sandbox.id)) : ['unverifiable'];
  const list = await boatList();
  const active = list.code === 0 ? activeIdsFromList(list) : [];
  const activeOwned = active.filter((sandbox) => ctx.resources.some((resource) => resource.id === sandbox.id)).map((sandbox) => sandbox.id);
  const activeUnknown = active.filter((sandbox) => !ctx.resources.some((resource) => resource.id === sandbox.id)).map((sandbox) => sandbox.id);
  for (const id of activeUnknown) {
    if (!ctx.unknownActiveSeen.includes(id)) ctx.unknownActiveSeen.push(id);
  }
  const verifiedClean = ok && activeOwned.length === 0 && remainingLabeled.length === 0;
  ctx.logger.write('cleanup', {
    exitCode: verifiedClean ? 0 : 1,
    details: {
      ok: verifiedClean,
      resources: ctx.resources,
      activeOwned,
      activeUnknown,
      remainingLabeled,
      listExitCode: list.code,
      finalListExitCode: finalList.code,
    },
  });
  return verifiedClean;
}

async function forkAndVerify(ctx: SpikeContext, sourceId: string, arm: string, root: string): Promise<{ forkId: string; assessment: VerificationAssessment }> {
  await enforceStartGuard(ctx, arm);
  const args = [
    'fork', sourceId,
    '--type', 'small',
    '--ttl', String(FORK_TTL_SECONDS),
    '--wait',
    '--json',
    '--no-env',
    '--label', 'minute-gap=1',
    '--label', `run=${ctx.runId}`,
    '--label', `role=${arm}`,
  ];
  const fork = await runLifecycle(ctx, 'fork', args, arm, arm, sourceId);
  const first = await firstCommand(ctx, fork.id, arm);
  ctx.measurements[`${arm}-firstCommandMs`] = first.durationMs;
  await probeReadinessSuite(ctx, fork.id, arm);
  const assessment = await verifyRemote(ctx, fork.id, root, arm, false);
  const summary = await streamSummary(ctx, fork.id, arm);
  ctx.measurements[`${arm}-streamSummary`] = summary;
  return { forkId: fork.id, assessment };
}

async function cleanupForkById(ctx: SpikeContext, forkId: string, arm: string) {
  const resource = ctx.resources.find((item) => item.id === forkId);
  if (resource) await cleanupResource(ctx, resource, `${arm}-cleanup`);
}

async function runExactComparison(ctx: SpikeContext) {
  const arm = 'exact-stop-comparison';
  let exactSourceId: string | null = null;
  let exactForkId: string | null = null;
  try {
    ctx.logger.write('arm_start', { arm });
    await enforceStartGuard(ctx, 'exact-source-create');
    const createArgs = [
      'new',
      '--type', 'small',
      '--ttl', String(SOURCE_TTL_SECONDS),
      '--json',
      '--no-env',
      '--name', `mg-exact-src-${ctx.runId.slice(-8)}`,
      '--label', 'minute-gap=1',
      '--label', `run=${ctx.runId}`,
      '--label', 'role=exact-source',
    ];
    const created = await runLifecycle(ctx, 'create', createArgs, arm, 'exact-source');
    exactSourceId = created.id;
    await uploadWriteVerifyFixture(ctx, exactSourceId, fixtureRoot, arm);
    await remmapFixture(ctx, exactSourceId, fixtureRoot, arm);
    await stopAndWait(ctx, exactSourceId, true, arm);
    const forked = await forkAndVerify(ctx, exactSourceId, 'exact-stopped-fork', fixtureRoot);
    exactForkId = forked.forkId;
    ctx.measurements.exactStoppedForkVerification = {
      effectiveOk: forked.assessment.effectiveOk,
      reportedOk: forked.assessment.reportedOk,
      failureCodes: forked.assessment.failureCodes,
    };
    await cleanupForkById(ctx, exactForkId, 'exact-stopped-fork');
    exactForkId = null;
    const exactSource = ctx.resources.find((resource) => resource.id === exactSourceId);
    if (exactSource) await cleanupResource(ctx, exactSource, 'exact-source-cleanup');
    exactSourceId = null;
    ctx.logger.write('arm_end', { arm, details: { ok: true } });
  } catch (error) {
    const message = errorMessage(error);
    ctx.errors.push(`${arm}: ${message}`);
    ctx.logger.write('arm_end', { arm, details: { ok: false, error: message } });
    if (exactForkId) await cleanupForkById(ctx, exactForkId, 'exact-stopped-fork-error');
    if (exactSourceId) {
      const exactSource = ctx.resources.find((resource) => resource.id === exactSourceId);
      if (exactSource) await cleanupResource(ctx, exactSource, 'exact-source-error-cleanup');
    }
  }
}

export function spikePlan(): Cmd[] {
  return [
    { cmd: 'boat', args: ['limits', '--all', '--json'], why: 'auth, account cap, compute budget, and active-count preflight', mutates: false },
    { cmd: 'boat', args: ['list', '--json'], why: 'refuse measurement when unknown active sandboxes would break the concurrency cap', mutates: false },
    { cmd: 'boat', args: ['new', '--type', 'small', '--ttl', String(SOURCE_TTL_SECONDS), '--json', '--no-env'], why: 'create main measurement sandbox', mutates: true },
    { cmd: 'boat', args: ['exec', '<id>', '--timeout', '10', '--', 'python3', '--version'], why: 'first-command readiness measurement', mutates: false },
    { cmd: 'boat', args: ['scp', 'fixtures/minute_gap_fixture.py', '<id>:/home/user/minute_gap_fixture.py', '--json'], why: 'upload fixture writer/verifier', mutates: true },
    { cmd: 'boat', args: ['exec', '<id>', '--timeout', '60', '--', 'python3', '/home/user/minute_gap_fixture.py', 'write', fixtureRoot], why: 'write deterministic correctness fixture', mutates: true },
    { cmd: 'boat', args: ['exec', '<id>', '--timeout', '60', '--', 'python3', '/home/user/minute_gap_fixture.py', 'verify', fixtureRoot, '--source'], why: 'source verification gate', mutates: false },
    { cmd: 'boat', args: ['fork', '<id>', '--type', 'small', '--ttl', String(FORK_TTL_SECONDS), '--wait', '--json', '--no-env'], why: 'running-source fork uses newest background snapshot', mutates: true },
    { cmd: 'boat', args: ['stop', '<id>', '--json'], why: 'plain stop snapshot measurement', mutates: true },
    { cmd: 'boat', args: ['fork', '<id>', '--type', 'small', '--ttl', String(FORK_TTL_SECONDS), '--wait', '--json', '--no-env'], why: 'stopped-source fork verifies plain-stop snapshot', mutates: true },
    { cmd: 'boat', args: ['resume', '<id>', '--ttl', String(SOURCE_TTL_SECONDS), '--json'], why: 'warm resume measurement', mutates: true },
    { cmd: 'boat', args: ['stop', '<id>', '--exact', '--json'], why: 'exact-stop comparison arm', mutates: true },
    { cmd: 'boat', args: ['delete', '<id>', '--yes', '--json'], why: 'required cleanup of created resources', mutates: true },
    { cmd: 'boat', args: ['limits', '--all', '--json'], why: 'post-run starts and compute accounting', mutates: false },
  ];
}

function dryRun(runId: string, logger: EventLogger): number {
  const plan = spikePlan();
  logger.write('command_plan', { details: { commands: plan } });
  const out = { ok: true, mode: 'dry-run', runId, plan, note: 'No Boat command executed. Re-run with --live and MINUTE_GAP_ALLOW_LIVE=1.' };
  logger.write('run_end', { details: { ok: true, mode: 'dry-run' } });
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

export async function spike(live: boolean): Promise<number> {
  const runId = `spike-${Date.now()}-${shortHash(String(process.pid))}`;
  const logger = new EventLogger(rawDir, runId);
  logger.write('run_start', { details: { mode: live ? 'live' : 'dry-run', spec: 'SPEC.md' } });
  if (!live) return dryRun(runId, logger);
  if (process.env.MINUTE_GAP_ALLOW_LIVE !== '1') {
    logger.write('live_refused', { details: { reason: 'MINUTE_GAP_ALLOW_LIVE is not 1' } });
    logger.write('run_end', { details: { ok: false, reason: 'live_not_explicitly_enabled' } });
    console.error('live mode refused: set MINUTE_GAP_ALLOW_LIVE=1');
    return 2;
  }

  const ctx: SpikeContext = {
    runId,
    logger,
    resources: [],
    startsExecuted: 0,
    verificationRecords: [],
    skips: [],
    errors: [],
    measurements: {},
    unknownActiveSeen: [],
    rateLimitWaitMs: 0,
  };
  installSignalCleanup(ctx);
  let harnessCompleted = false;
  let cleanupOk = false;
  let plan: ArmPlan | null = null;
  let limitsBefore: LimitsSnapshot | null = null;
  let beforeComputeSeconds: number | null = null;
  let beforeStartsUsed: number | null = null;
  let verdict: Record<string, unknown> = { ok: false, runId };

  try {
    const controls = await runFixtureNegativeControls(logger);
    if (!controls.ok) throw new Error('local fixture negative controls failed before live mutation');

    const limitsResult = await boatLimits();
    limitsBefore = normalizeLimits(limitsResult.stdout);
    beforeComputeSeconds = limitsBefore ? Math.max(limitsBefore.trialComputeUsedSeconds ?? 0, limitsBefore.creditUsedSeconds ?? 0) : null;
    beforeStartsUsed = limitsBefore?.starts.day.used ?? null;
    logger.write('auth_check', {
      latencyMs: limitsResult.durationMs,
      command: boatCommand(['limits', '--all', '--json']),
      exitCode: limitsResult.code,
      details: { result: commandResultDetails(limitsResult) },
    });
    if (limitsResult.code !== 0 || !limitsBefore) {
      logger.write('run_end', { details: { ok: false, reason: 'auth_or_limits_preflight_failed_before_mutation' } });
      console.error(JSON.stringify({ ok: false, reason: 'boat limits failed before any sandbox mutation', runId }));
      return 3;
    }
    plan = buildArmPlan(limitsBefore);
    logger.write('limits_before', {
      costSeconds: beforeComputeSeconds,
      startsUsed: beforeStartsUsed,
      details: { limits: limitsBefore.raw, normalized: { ...limitsBefore, raw: undefined }, plan },
    });
    const initialList = await boatList();
    const initialActive = initialList.code === 0 ? activeIdsFromList(initialList) : [];
    const preflightIssues = evaluatePreflight(limitsBefore, plan);
    if (initialActive.length > 0) preflightIssues.push(`active sandboxes present before run: ${initialActive.map((sandbox) => sandbox.id).join(', ')}`);
    logger.write('preflight_guardrails', {
      costSeconds: beforeComputeSeconds,
      startsUsed: beforeStartsUsed,
      details: {
        ok: preflightIssues.length === 0,
        issues: preflightIssues,
        initialActive,
        maxStarts: MAX_SPIKE_STARTS,
        maxConcurrent: MAX_CONCURRENT,
        computeBudgetSeconds: COMPUTE_BUDGET_SECONDS,
        sourceTtlSeconds: SOURCE_TTL_SECONDS,
        forkTtlSeconds: FORK_TTL_SECONDS,
      },
    });
    if (preflightIssues.length > 0) {
      logger.write('live_refused', { details: { reason: 'preflight_guardrails_failed', issues: preflightIssues } });
      throw new Error(`preflight guardrails failed: ${preflightIssues.join('; ')}`);
    }

    await enforceStartGuard(ctx, 'main-source-create');
    const createArgs = [
      'new',
      '--type', 'small',
      '--ttl', String(SOURCE_TTL_SECONDS),
      '--json',
      '--no-env',
      '--name', `mg-src-${runId.slice(-8)}`,
      '--label', 'minute-gap=1',
      '--label', `run=${runId}`,
      '--label', 'role=main-source',
    ];
    const source = await runLifecycle(ctx, 'create', createArgs, 'fresh-create', 'main-source');
    const sourceId = source.id;
    ctx.measurements.createReadyMs = source.readyLatencyMs;
    const createInfo = await captureInfo(ctx, sourceId, 'fresh-create');
    ctx.measurements.createInfo = {
      state: createInfo?.state ?? null,
      ip: createInfo?.ip ?? null,
      hydrated: createInfo?.hydrated ?? null,
    };

    const first = await firstCommand(ctx, sourceId, 'fresh-create');
    ctx.measurements.createFirstCommandMs = first.durationMs;
    await slowReadinessProbe(ctx, sourceId, 'fresh-create', first.durationMs);
    await uploadWriteVerifyFixture(ctx, sourceId, fixtureRoot, 'main-source');
    const fixtureWriteCompletedMs = Date.now();

    const streamCommand = ['python3', remoteFixture, 'stream', streamPath, '--count', '5000', '--interval-ms', '100', '--flush', 'fsync'];
    const streamStart = await execRemoteDetached(sourceId, streamCommand);
    const streamPid = extractProcessId(streamStart.stdout);
    logger.write('stream_started', {
      arm: 'main-source',
      sandboxId: sourceId,
      latencyMs: streamStart.durationMs,
      command: boatCommand(['exec', '--detach', '--json', '--no-update', sourceId, ...streamCommand]),
      exitCode: streamStart.code,
      details: { processId: streamPid, result: commandResultDetails(streamStart) },
    });
    if (streamStart.code !== 0) throw new Error('stream start failed for main-source');
    const memoryToken = `mg-${runId}`;
    await startMemoryProof(ctx, sourceId, 'main-source', memoryToken);

    if (plan.runningFork) {
      try {
        const maxAttempts = 3;
        const armStarted = performance.now();
        const attemptRecords: Array<Record<string, unknown>> = [];
        let succeeded = false;
        for (let attempt = 1; attempt <= maxAttempts && !succeeded; attempt++) {
          await enforceStartGuard(ctx, `running-fork-attempt-${attempt}`);
          const snapshot = await waitForSnapshotAfter(ctx, sourceId, fixtureWriteCompletedMs, attempt === 1 ? 105000 : 60000);
          if (attempt === 1) ctx.measurements.runningForkSnapshotWait = snapshot;
          await writeRunningMarker(ctx, sourceId);
          const preRunningForkMemory = await memorySummary(ctx, sourceId, `pre-running-fork-attempt-${attempt}`, memoryToken);
          try {
            const runningFork = await forkAndVerify(ctx, sourceId, 'running-fork', fixtureRoot);
            const runningForkAlive = await memoryProcessAliveAfterResume(ctx, runningFork.forkId, 'running-fork', memoryToken);
            const markerExists = await probePath(ctx, runningFork.forkId, runningMarkerPath, 'running-fork');
            attemptRecords.push({ attempt, outcome: 'success', snapshotFound: snapshot.found, snapshotWaitMs: snapshot.waitedMs, timeToForkableMs: performance.now() - armStarted });
            ctx.measurements.runningFork = {
              forkableAfterMs: performance.now() - armStarted,
              successfulAttempt: attempt,
              snapshotObservedBeforeFork: snapshot.found,
              snapshotObservationCaveat: 'control-plane snapshot timestamps compared with local write completion; operational heuristic only, not a cross-machine clock ordering claim',
              markerWrittenAfterObservedSnapshot: snapshot.found,
              markerExistsInFork: markerExists,
              memoryProof: { ...runningForkAlive, preForkSourceLastSeq: numericField(preRunningForkMemory, 'last_seq') },
              verification: {
                effectiveOk: runningFork.assessment.effectiveOk,
                reportedOk: runningFork.assessment.reportedOk,
                failureCodes: runningFork.assessment.failureCodes,
                parseOk: runningFork.assessment.parseOk,
                error: runningFork.assessment.error,
              },
            };
            await cleanupForkById(ctx, runningFork.forkId, 'running-fork');
            succeeded = true;
          } catch (forkError) {
            const forkMessage = errorMessage(forkError);
            attemptRecords.push({ attempt, outcome: 'failed', error: forkMessage, snapshotFound: snapshot.found, snapshotWaitMs: snapshot.waitedMs, elapsedMs: performance.now() - armStarted });
            logger.write('running_fork_attempt_failed', {
              arm: 'running-fork',
              details: { attempt, maxAttempts, error: forkMessage, snapshotFound: snapshot.found },
            });
            for (const resource of ctx.resources.filter((item) => item.role === 'running-fork' && !item.deleted)) {
              await cleanupResource(ctx, resource, `running-fork-attempt-${attempt}-cleanup`);
            }
          }
        }
        ctx.measurements.runningForkAttempts = attemptRecords;
        if (!succeeded) throw new Error(`running fork unavailable after ${maxAttempts} attempts under continuous-writer workload`);
      } catch (error) {
        const message = errorMessage(error);
        ctx.skips.push(`running fork incomplete: ${message}`);
        logger.write('error', { arm: 'running-fork', details: { error: message, optionalArm: true } });
        for (const resource of ctx.resources.filter((item) => item.role === 'running-fork' && !item.deleted)) {
          await cleanupResource(ctx, resource, 'running-fork-error-cleanup');
        }
      }
    } else {
      ctx.skips.push('running fork skipped by start budget');
      logger.write('arm_skipped', { arm: 'running-fork', details: { reason: 'start budget' } });
    }

    const preStopStream = await streamSummary(ctx, sourceId, 'pre-plain-stop');
    ctx.measurements.prePlainStopStream = preStopStream;
    const prePlainStopMemory = await memorySummary(ctx, sourceId, 'pre-plain-stop', memoryToken);
    const prePlainStopInfo = await captureInfo(ctx, sourceId, 'pre-plain-stop');
    await remmapFixture(ctx, sourceId, fixtureRoot, 'plain-stop');
    const plainStop = await stopAndWait(ctx, sourceId, false, 'plain-stop');
    ctx.measurements.plainStopMs = plainStop.latencyMs;

    const stoppedFork = await forkAndVerify(ctx, sourceId, 'stopped-fork-plain', fixtureRoot);
    ctx.measurements.stoppedForkPlainVerification = {
      effectiveOk: stoppedFork.assessment.effectiveOk,
      reportedOk: stoppedFork.assessment.reportedOk,
      failureCodes: stoppedFork.assessment.failureCodes,
    };
    await cleanupForkById(ctx, stoppedFork.forkId, 'stopped-fork-plain');

    await enforceStartGuard(ctx, 'warm-resume');
    const warmResume = await runLifecycle(ctx, 'resume', ['resume', sourceId, '--ttl', String(SOURCE_TTL_SECONDS), '--json'], 'warm-resume', 'main-source');
    ctx.measurements.warmResumeReadyMs = warmResume.readyLatencyMs;
    const warmInfo = await captureInfo(ctx, sourceId, 'warm-resume-ready');
    ctx.measurements.warmResumeIdentityEvidence = {
      preStopIp: prePlainStopInfo?.ip ?? null,
      warmIp: warmInfo?.ip ?? null,
      sameIp: prePlainStopInfo?.ip != null && prePlainStopInfo?.ip === warmInfo?.ip,
      warmHydrated: warmInfo?.hydrated ?? null,
      note: 'correlational evidence only; Boat does not guarantee same-machine warm resume',
    };
    const warmFirst = await firstCommand(ctx, sourceId, 'warm-resume');
    ctx.measurements.warmFirstCommandMs = warmFirst.durationMs;
    await probeReadinessSuite(ctx, sourceId, 'warm-resume');
    const warmMemoryAlive = await memoryProcessAliveAfterResume(ctx, sourceId, 'warm-resume', memoryToken);
    ctx.measurements.warmMemoryProof = { ...warmMemoryAlive, preStopBaselineLastSeq: numericField(prePlainStopMemory, 'last_seq') };
    const warmAssessment = await verifyRemote(ctx, sourceId, fixtureRoot, 'warm-resume', false, true);
    ctx.measurements.warmResumeVerification = {
      effectiveOk: warmAssessment.effectiveOk,
      reportedOk: warmAssessment.reportedOk,
      failureCodes: warmAssessment.failureCodes,
      note: 'same-machine warm resume may legitimately retain /tmp and .boatignore exclusion controls',
    };
    ctx.measurements.warmStreamSummary = await streamSummary(ctx, sourceId, 'warm-resume');

    const preColdStopMemory = await memorySummary(ctx, sourceId, 'pre-cold-plain-stop', memoryToken);
    const preColdStopInfo = await captureInfo(ctx, sourceId, 'pre-cold-plain-stop');
    await remmapFixture(ctx, sourceId, fixtureRoot, 'cold-plain-stop');
    await stopAndWait(ctx, sourceId, false, 'cold-plain-stop');
    const coldWaitStarted = Date.now();
    logger.write('cold_wait_started', {
      arm: 'cold-resume',
      sandboxId: sourceId,
      details: { requiredMs: coldResumeDelayMs, reason: 'after ten minutes a resume always starts a new machine' },
    });

    if (plan.exactComparison) {
      await runExactComparison(ctx);
    } else {
      ctx.skips.push('exact-stop comparison skipped by start budget');
      logger.write('arm_skipped', { arm: 'exact-stop-comparison', details: { reason: 'start budget' } });
    }

    const remainingColdWait = coldResumeDelayMs - (Date.now() - coldWaitStarted);
    if (remainingColdWait > 0) {
      logger.write('cold_wait_remaining', {
        arm: 'cold-resume',
        sandboxId: sourceId,
        details: { remainingMs: remainingColdWait },
      });
      await sleep(remainingColdWait);
    }
    logger.write('cold_wait_completed', {
      arm: 'cold-resume',
      sandboxId: sourceId,
      latencyMs: Date.now() - coldWaitStarted,
    });

    await enforceStartGuard(ctx, 'cold-resume');
    const coldResume = await runLifecycle(ctx, 'resume', ['resume', sourceId, '--ttl', String(SOURCE_TTL_SECONDS), '--json'], 'cold-resume', 'main-source');
    ctx.measurements.coldResumeReadyMs = coldResume.readyLatencyMs;
    const coldInfo = await captureInfo(ctx, sourceId, 'cold-resume-ready');
    ctx.measurements.coldResumeIdentityEvidence = {
      preStopIp: preColdStopInfo?.ip ?? null,
      coldIp: coldInfo?.ip ?? null,
      sameAsPreColdStopIp: preColdStopInfo?.ip != null && preColdStopInfo?.ip === coldInfo?.ip,
      coldHydrated: coldInfo?.hydrated ?? null,
    };
    const coldFirst = await firstCommand(ctx, sourceId, 'cold-resume');
    ctx.measurements.coldFirstCommandMs = coldFirst.durationMs;
    await probeReadinessSuite(ctx, sourceId, 'cold-resume');
    const coldMemoryAlive = await memoryProcessAliveAfterResume(ctx, sourceId, 'cold-resume', memoryToken);
    ctx.measurements.coldMemoryProof = { ...coldMemoryAlive, preStopBaselineLastSeq: numericField(preColdStopMemory, 'last_seq') };
    await slowReadinessProbe(ctx, sourceId, 'cold-resume', coldFirst.durationMs);
    const coldAssessment = await verifyRemote(ctx, sourceId, fixtureRoot, 'cold-resume', false);
    ctx.measurements.coldResumeVerification = {
      effectiveOk: coldAssessment.effectiveOk,
      reportedOk: coldAssessment.reportedOk,
      failureCodes: coldAssessment.failureCodes,
      unexpectedPresent: coldAssessment.unexpectedPresent,
    };
    ctx.measurements.coldStreamSummary = await streamSummary(ctx, sourceId, 'cold-resume');

    harnessCompleted = true;
  } catch (error) {
    const message = errorMessage(error);
    ctx.errors.push(message);
    logger.write('error', { details: { phase: 'spike', error: message } });
  } finally {
    cleanupOk = await cleanupAll(ctx);
    const usageAccounting = await collectUsageAccounting(ctx);
    const afterResult = await boatLimits();
    const limitsAfter = normalizeLimits(afterResult.stdout);
    const afterComputeSeconds = limitsAfter ? Math.max(limitsAfter.trialComputeUsedSeconds ?? 0, limitsAfter.creditUsedSeconds ?? 0) : null;
    const afterStartsUsed = limitsAfter?.starts.day.used ?? null;
    const costDelta = beforeComputeSeconds != null && afterComputeSeconds != null ? afterComputeSeconds - beforeComputeSeconds : null;
    const accountStartsDelta = beforeStartsUsed != null && afterStartsUsed != null ? afterStartsUsed - beforeStartsUsed : null;
    logger.write('limits_after', {
      latencyMs: afterResult.durationMs,
      exitCode: afterResult.code,
      costSeconds: afterComputeSeconds,
      startsUsed: afterStartsUsed,
      details: {
        result: commandResultDetails(afterResult),
        limits: limitsAfter?.raw ?? null,
        computeDeltaSeconds: costDelta,
        accountStartsDelta,
        spikeStartsExecuted: ctx.startsExecuted,
        attributionCaveat: ctx.unknownActiveSeen.length === 0 ? 'no unknown active sandbox observed during run' : `unknown active sandboxes observed: ${ctx.unknownActiveSeen.join(',')}`,
      },
    });

    const requiredArmsPresent = {
      create: ctx.measurements.createReadyMs != null,
      firstCommand: ctx.measurements.createFirstCommandMs != null,
      stoppedForkVerification: ctx.measurements.stoppedForkPlainVerification != null,
      warmResumeVerification: ctx.measurements.warmResumeVerification != null,
      coldResumeVerification: ctx.measurements.coldResumeVerification != null,
      prePlainStopStream: streamSummaryMeasurementUsable(ctx.measurements.prePlainStopStream),
      stoppedForkStream: streamSummaryMeasurementUsable(ctx.measurements['stopped-fork-plain-streamSummary']),
      warmStream: streamSummaryMeasurementUsable(ctx.measurements.warmStreamSummary),
      coldStream: streamSummaryMeasurementUsable(ctx.measurements.coldStreamSummary),
      warmMemoryProof: memoryProofMeasurementUsable(ctx.measurements.warmMemoryProof),
      coldMemoryProof: memoryProofMeasurementUsable(ctx.measurements.coldMemoryProof),
    };
    const ok = harnessCompleted && cleanupOk && ctx.errors.length === 0 && Object.values(requiredArmsPresent).every(Boolean);
    verdict = {
      ok,
      runId,
      rawJsonl: logger.path,
      harnessCompleted,
      cleanupOk,
      starts: {
        spikeStartsExecuted: ctx.startsExecuted,
        maxSpikeStarts: MAX_SPIKE_STARTS,
        accountDayBefore: beforeStartsUsed,
        accountDayAfter: afterStartsUsed,
        accountDayDelta: accountStartsDelta,
      },
      costSeconds: {
        before: beforeComputeSeconds,
        after: afterComputeSeconds,
        delta: costDelta,
        budgetSeconds: COMPUTE_BUDGET_SECONDS,
        perSandboxUsage: usageAccounting,
        attributionCaveat: ctx.unknownActiveSeen.length === 0 ? null : `unknown active sandboxes observed: ${ctx.unknownActiveSeen.join(',')}`,
      },
      plan,
      requiredArmsPresent,
      measurements: ctx.measurements,
      verificationRecords: ctx.verificationRecords,
      skips: ctx.skips,
      errors: ctx.errors,
      resources: ctx.resources,
      rateLimitWaitMs: ctx.rateLimitWaitMs,
    };
    logger.write('run_end', {
      costSeconds: costDelta,
      startsUsed: ctx.startsExecuted,
      details: verdict,
    });
    const artifacts = writeRunArtifacts(rawDir, processedDir, verdictDir, runId, verdict);
    console.log(JSON.stringify({ ...verdict, artifacts }, null, 2));
    return ok ? 0 : 1;
  }
}
