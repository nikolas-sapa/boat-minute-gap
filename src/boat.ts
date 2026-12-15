import { spawn } from 'node:child_process';

export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  signal: string | null;
};

export type JsonObject = Record<string, unknown>;

export const ACTIVE_STATES = new Set(['provisioning', 'provisioned', 'starting', 'cloning', 'ready', 'idle', 'running', 'stopping']);

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runProcess(
  command: string,
  args: string[],
  timeoutMs = 30000,
  onStdoutLine?: (line: string, elapsedMs: number) => void,
): Promise<RunResult> {
  const started = performance.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutLineBuffer = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BOAT_NO_UPDATE: '1' },
    });
    const finish = (code: number, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (stdoutLineBuffer.length > 0 && onStdoutLine) {
        try {
          onStdoutLine(stdoutLineBuffer, performance.now() - started);
        } catch {
          // Output parsing must never change the measured process lifecycle.
        }
      }
      resolve({ code, stdout, stderr, durationMs: performance.now() - started, timedOut, signal });
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 2000).unref();
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      stdoutLineBuffer += chunk;
      let index = stdoutLineBuffer.indexOf('\n');
      while (index >= 0) {
        const line = stdoutLineBuffer.slice(0, index).replace(/\r$/, '');
        stdoutLineBuffer = stdoutLineBuffer.slice(index + 1);
        if (line.length > 0 && onStdoutLine) {
          try {
            onStdoutLine(line, performance.now() - started);
          } catch {
            // Output parsing must never change the measured process lifecycle.
          }
        }
        index = stdoutLineBuffer.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      stderr += `${stderr ? '\n' : ''}${error.message}`;
      finish(1, null);
    });
    child.on('close', (code, signal) => {
      finish(code ?? 1, signal);
    });
  });
}

export async function boat(args: string[], timeoutMs = 30000, onStdoutLine?: (line: string, elapsedMs: number) => void): Promise<RunResult> {
  return runProcess('boat', args, timeoutMs, onStdoutLine);
}

export function parseJsonLines(stdout: string): unknown[] {
  const out: unknown[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Non-JSON output is retained in the raw stdout field by the caller.
    }
  }
  return out;
}

export function asObject(value: unknown): JsonObject | null {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

const sandboxIdPattern = /^(?:bx|sb|sandbox)_[A-Za-z0-9_-]+$/;
const preferredSandboxKeys = ['sandbox', 'created', 'fork', 'result'];
const directSandboxKeys = ['id', 'sandboxId', 'sandbox_id'];

type SandboxIdCandidate = {
  id: string;
  preferred: boolean;
};

function collectSandboxIds(value: unknown, depth: number, preferred: boolean, out: SandboxIdCandidate[]): void {
  if (depth > 6 || value == null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectSandboxIds(item, depth + 1, preferred, out);
    return;
  }
  const object = value as JsonObject;
  for (const key of preferredSandboxKeys) {
    const child = object[key];
    if (typeof child === 'string' && sandboxIdPattern.test(child)) out.push({ id: child, preferred: true });
    else collectSandboxIds(child, depth + 1, true, out);
  }
  for (const key of directSandboxKeys) {
    const candidate = object[key];
    if (typeof candidate === 'string' && sandboxIdPattern.test(candidate)) out.push({ id: candidate, preferred });
  }
  for (const [key, child] of Object.entries(object)) {
    if (preferredSandboxKeys.includes(key) || directSandboxKeys.includes(key)) continue;
    collectSandboxIds(child, depth + 1, preferred, out);
  }
}

function chooseSandboxId(candidates: SandboxIdCandidate[], excludeId?: string): string | null {
  const usable = excludeId ? candidates.filter((candidate) => candidate.id !== excludeId) : candidates;
  const preferred = usable.find((candidate) => candidate.preferred);
  return (preferred ?? usable[0])?.id ?? null;
}

function findSandboxIdCandidatesIn(value: unknown): SandboxIdCandidate[] {
  const candidates: SandboxIdCandidate[] = [];
  collectSandboxIds(value, 0, false, candidates);
  return candidates;
}

type ExtractSandboxIdOptions = {
  allowTextFallback?: boolean;
};

export function extractSandboxId(stdout: string, excludeId?: string, options: ExtractSandboxIdOptions = {}): string | null {
  const candidates: SandboxIdCandidate[] = [];
  for (const parsed of parseJsonLines(stdout)) candidates.push(...findSandboxIdCandidatesIn(parsed));
  const found = chooseSandboxId(candidates, excludeId);
  if (found) return found;
  if (options.allowTextFallback === true) {
    for (const match of stdout.matchAll(/\b(?:bx|sb|sandbox)_[A-Za-z0-9_-]+\b/g)) {
      if (match[0] !== excludeId) return match[0];
    }
  }
  return null;
}

export function extractOperationId(stdout: string): string | null {
  for (const parsed of parseJsonLines(stdout)) {
    const object = asObject(parsed);
    if (!object) continue;
    const operation = asObject(object.operation);
    for (const container of [object, operation]) {
      const id = container?.id;
      if (typeof id === 'string' && /^stop_[A-Za-z0-9]+$/.test(id)) return id;
    }
  }
  const match = stdout.match(/\bstop_[A-Za-z0-9]+\b/);
  return match?.[0] ?? null;
}

export function extractProcessId(stdout: string): string | null {
  for (const parsed of parseJsonLines(stdout)) {
    const object = asObject(parsed);
    const value = object?.processId ?? object?.process_id ?? object?.pid;
    if (typeof value === 'string' || typeof value === 'number') return String(value);
  }
  const match = stdout.match(/\b(?:processId|pid)\D+(\d+)\b/);
  return match?.[1] ?? null;
}

export function parseInfo(stdout: string): JsonObject | null {
  let info: JsonObject | null = null;
  for (const parsed of parseJsonLines(stdout)) {
    const object = asObject(parsed);
    const sandbox = asObject(object?.sandbox);
    if (sandbox?.id) info = sandbox;
    else if (object?.id) info = object;
  }
  return info;
}

export function parseSandboxes(stdout: string): JsonObject[] {
  let out: JsonObject[] = [];
  for (const parsed of parseJsonLines(stdout)) {
    if (Array.isArray(parsed)) {
      out = parsed.map(asObject).filter((x): x is JsonObject => x != null);
      continue;
    }
    const object = asObject(parsed);
    const sandboxes = object?.sandboxes;
    if (Array.isArray(sandboxes)) out = sandboxes.map(asObject).filter((x): x is JsonObject => x != null);
  }
  return out;
}

export async function boatLimits(): Promise<RunResult> {
  return boat(['limits', '--all', '--json'], 30000);
}

export async function boatInfo(id: string): Promise<RunResult> {
  return boat(['info', id, '--json'], 30000);
}

export async function boatList(): Promise<RunResult> {
  return boat(['list', '--json'], 30000);
}

export async function boatListAll(): Promise<RunResult> {
  return boat(['list', '--all', '--json'], 30000);
}

export async function execRemote(id: string, command: string[], timeoutSeconds = 30): Promise<RunResult> {
  return boat(['exec', '--timeout', String(timeoutSeconds), '--json', '--no-update', id, ...command], (timeoutSeconds + 25) * 1000);
}

export async function execRemoteDetached(id: string, command: string[]): Promise<RunResult> {
  return boat(['exec', '--detach', '--json', '--no-update', id, ...command], 30000);
}

export async function scpToSandbox(id: string, localPath: string, remotePath: string): Promise<RunResult> {
  return boat(['scp', localPath, `${id}:${remotePath}`, '--json'], 60000);
}

export async function stopSandbox(id: string, exact: boolean): Promise<RunResult> {
  return boat(['stop', id, ...(exact ? ['--exact'] : []), '--json'], 60000);
}

export async function deleteSandbox(id: string): Promise<RunResult> {
  return boat(['delete', id, '--yes', '--json'], 60000);
}

export type WaitForStateResult = {
  ok: boolean;
  state: string | null;
  info: JsonObject | null;
  elapsedMs: number;
  polls: number;
  lastExitCode: number | null;
};

export async function waitForState(
  id: string,
  wantedStates: string[],
  timeoutMs: number,
  intervalMs: number,
  onPoll?: (state: string | null, info: JsonObject | null, exitCode: number, elapsedMs: number) => void,
): Promise<WaitForStateResult> {
  const started = performance.now();
  let polls = 0;
  let lastExitCode: number | null = null;
  let lastState: string | null = null;
  let lastInfo: JsonObject | null = null;
  while (performance.now() - started <= timeoutMs) {
    polls += 1;
    const result = await boatInfo(id);
    lastExitCode = result.code;
    const info = parseInfo(result.stdout);
    const state = typeof info?.state === 'string' ? info.state : null;
    if (state != null) lastState = state;
    if (info != null) lastInfo = info;
    const elapsedMs = performance.now() - started;
    onPoll?.(state, info, result.code, elapsedMs);
    if (state != null && wantedStates.includes(state)) {
      return { ok: true, state, info, elapsedMs, polls, lastExitCode };
    }
    await sleep(intervalMs);
  }
  return { ok: false, state: lastState, info: lastInfo, elapsedMs: performance.now() - started, polls, lastExitCode };
}
