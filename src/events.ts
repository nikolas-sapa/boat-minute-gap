import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export type EventFields = {
  arm?: string | null;
  sandboxId?: string | null;
  latencyMs?: number | null;
  command?: string | null;
  exitCode?: number | null;
  costSeconds?: number | null;
  startsUsed?: number | null;
  details?: Record<string, unknown>;
};

const sensitiveKey = /token|secret|password|authorization|cookie|session|credential|api[-_]?key|private[-_]?key/i;
const maxStoredString = 128 * 1024;

export function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function shortHash(value: string): string {
  return hashText(value).slice(0, 16);
}

function redactString(value: string): string {
  let out = value;
  out = out.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]');
  out = out.replace(/\b((?:set-cookie|cookie):\s*)[^\r\n"']+/gi, '$1[REDACTED]');
  out = out.replace(/\bboat_[A-Za-z0-9_-]{8,}\b/g, 'boat_[REDACTED]');
  out = out.replace(/\bbsh_[A-Za-z0-9_-]{8,}\b/g, 'bsh_[REDACTED]');
  out = out.replace(/\bmg-spike-[A-Za-z0-9-]{12,}\b/g, 'mg-spike-[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[REDACTED JWT]');
  out = out.replace(/([?&](?:token|key|access_token|api_key)=)[^&\s]+/gi, '$1[REDACTED]');
  out = out.replace(/\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|session|cookie|credential|secret|password|passwd|token|key)=)[A-Za-z0-9+/_.-]+={0,2}(?![A-Za-z0-9+/_=.-])/gi, '$1[REDACTED]');
  out = out.replace(/\b([A-Za-z][A-Za-z0-9_.-]{1,32}=)[A-Za-z0-9+/]{20,}={0,2}(?![A-Za-z0-9+/=])/gi, '$1[REDACTED]');
  if (out.length > maxStoredString) return `${out.slice(0, maxStoredString)}\n[TRUNCATED ${out.length - maxStoredString} CHARS]`;
  return out;
}

export function redactValue(value: unknown, key = ''): unknown {
  if (value == null) return value;
  if (sensitiveKey.test(key)) return '[REDACTED]';
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      out[childKey] = redactValue(childValue, childKey);
    }
    return out;
  }
  return String(value);
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

export function commandText(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(' ');
}

export class EventLogger {
  readonly runId: string;
  readonly path: string;
  private sequence = 0;

  constructor(rawDir: string, runId: string) {
    this.runId = runId;
    this.path = resolve(rawDir, `${runId}.jsonl`);
    mkdirSync(rawDir, { recursive: true });
  }

  write(event: string, fields: EventFields = {}) {
    this.sequence += 1;
    const row = {
      ts: new Date().toISOString(),
      monoNs: process.hrtime.bigint().toString(),
      seq: this.sequence,
      runId: this.runId,
      event,
      arm: fields.arm ?? null,
      sandboxId: fields.sandboxId ?? null,
      latencyMs: fields.latencyMs ?? null,
      command: fields.command == null ? null : redactString(fields.command),
      exitCode: fields.exitCode ?? null,
      costSeconds: fields.costSeconds ?? null,
      startsUsed: fields.startsUsed ?? null,
      details: redactValue(fields.details ?? {}) as Record<string, unknown>,
    };
    appendFileSync(this.path, `${JSON.stringify(row)}\n`);
    return row;
  }
}
