import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const maxPreviewChars = 500;
const dropFieldPattern = /cookie|authorization|session|credential/i;
const sensitiveValueKeyPattern = /token|secret|password|cookie|session|credential|api[-_]?key|private[-_]?key/i;
const outputPreviewKeyPattern = /^(?:stdout|stderr)(?:[-_]?preview)?$/i;
const ipv4CandidatePattern = /(?<![A-Za-z0-9_.])(?:\d{1,3}\.){3}\d{1,3}(?![A-Za-z0-9_])(?!\.\d)/g;
const boatHostnamePattern = /(?<![A-Za-z0-9_-])([a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)\.on\.boat\.dev\b/gi;
const localHomePathPattern = /\/Users\/[^/\s"'`\\]+/g;
const emailPattern = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export type RedactionCounts = {
  ipv4Pseudonymized: number;
  ipv6Pseudonymized: number;
  tokenShapedStringsRedacted: number;
  stdoutStderrTruncated: number;
  sensitiveFieldsDropped: number;
  sensitiveKeyValuesRedacted: number;
  accountIdentityPseudonymized: number;
  hostnamePseudonymized: number;
  localHomePathsRedacted: number;
  emailsRedacted: number;
};

export type EvidenceManifest = {
  schemaVersion: 1;
  runId: string;
  eventCount: number;
  sha256: string;
  eventTypes: string[];
  redactions: RedactionCounts;
  sanitizedAt: string;
};

export type EvidencePackageResult = {
  runId: string;
  evidencePath: string;
  manifestPath: string;
  readmePath: string;
  manifest: EvidenceManifest;
};

export type VerdictPackageResult = {
  runId: string;
  verdictPath: string;
  readmePath: string;
  redactions: RedactionCounts;
};

type AccountValue = {
  kind: 'account' | 'accountId';
  value: string;
};

type SanitizerState = {
  counts: RedactionCounts;
  ipPseudonyms: Map<string, string>;
  accountPseudonyms: Map<string, string>;
  accountIdPseudonyms: Map<string, string>;
  hostPseudonyms: Map<string, string>;
  accountValues: AccountValue[];
  hostValues: string[];
};

const dropValue = Symbol('dropValue');

function emptyCounts(): RedactionCounts {
  return {
    ipv4Pseudonymized: 0,
    ipv6Pseudonymized: 0,
    tokenShapedStringsRedacted: 0,
    stdoutStderrTruncated: 0,
    sensitiveFieldsDropped: 0,
    sensitiveKeyValuesRedacted: 0,
    accountIdentityPseudonymized: 0,
    hostnamePseudonymized: 0,
    localHomePathsRedacted: 0,
    emailsRedacted: 0,
  };
}

function pseudonymSuffix(index: number): string {
  let remaining = index + 1;
  let out = '';
  while (remaining > 0) {
    const digit = (remaining - 1) % 26;
    out = `${String.fromCharCode(97 + digit)}${out}`;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return out;
}

function canonicalizeIpv4(value: string): string | null {
  if (isIP(value) !== 4) return null;
  return value.split('.').map((part) => String(Number(part))).join('.');
}

function canonicalizeIpv6(value: string): string | null {
  if (isIP(value) !== 6) return null;
  let input = value.toLowerCase();
  const embeddedIpv4 = input.match(/\d{1,3}(?:\.\d{1,3}){3}$/);
  if (embeddedIpv4) {
    const canonicalIpv4 = canonicalizeIpv4(embeddedIpv4[0]);
    if (!canonicalIpv4) return null;
    const octets = canonicalIpv4.split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    input = `${input.slice(0, input.length - embeddedIpv4[0].length)}${high}:${low}`;
  }
  const sides = input.split('::');
  if (sides.length > 2) return null;
  const head = sides[0] ? sides[0].split(':') : [];
  const tail = sides.length === 2 && sides[1] ? sides[1].split(':') : [];
  if (head.some((part) => part.length === 0) || tail.some((part) => part.length === 0)) return null;
  const missing = 8 - (head.length + tail.length);
  if (sides.length === 1 && missing !== 0) return null;
  if (sides.length === 2 && missing < 1) return null;
  const groups = [...head, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...tail];
  if (groups.length !== 8 || groups.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return groups.map((part) => Number.parseInt(part, 16).toString(16)).join(':');
}

function ipPseudonym(canonicalIp: string, state: SanitizerState): string {
  const existing = state.ipPseudonyms.get(canonicalIp);
  if (existing) return existing;
  const pseudonym = `ip_${pseudonymSuffix(state.ipPseudonyms.size)}`;
  state.ipPseudonyms.set(canonicalIp, pseudonym);
  return pseudonym;
}

function isHexadecimalCharacter(value: string | undefined): boolean {
  return value != null && /[0-9A-Fa-f]/.test(value);
}

function isIdentifierCharacter(value: string | undefined): boolean {
  return value != null && /[A-Za-z0-9_]/.test(value);
}

function pseudonymizeIpv6(input: string, state: SanitizerState): string {
  let output = '';
  let copiedThrough = 0;
  let index = 0;
  while (index < input.length) {
    const startsCompressed = input[index] === ':' && input[index + 1] === ':';
    if (!isHexadecimalCharacter(input[index]) && !startsCompressed) {
      index += 1;
      continue;
    }
    if (index > 0 && isIdentifierCharacter(input[index - 1])) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < input.length && /[0-9A-Fa-f:.]/.test(input[end])) end += 1;
    let effectiveEnd = end;
    while (effectiveEnd > index && input[effectiveEnd - 1] === '.') effectiveEnd -= 1;
    while (effectiveEnd > index && input[effectiveEnd - 1] === ':' && input[effectiveEnd - 2] !== ':') effectiveEnd -= 1;
    const candidate = input.slice(index, effectiveEnd);
    const next = input[effectiveEnd];
    const canonical = candidate.includes(':') && !isIdentifierCharacter(next) ? canonicalizeIpv6(candidate) : null;
    if (canonical) {
      output += input.slice(copiedThrough, index);
      output += ipPseudonym(canonical, state);
      state.counts.ipv6Pseudonymized += 1;
      copiedThrough = effectiveEnd;
      index = effectiveEnd;
    } else {
      index += 1;
    }
  }
  return `${output}${input.slice(copiedThrough)}`;
}

function pseudonymizeIpv4(input: string, state: SanitizerState): string {
  return input.replace(ipv4CandidatePattern, (match) => {
    const canonical = canonicalizeIpv4(match);
    if (!canonical) return match;
    state.counts.ipv4Pseudonymized += 1;
    return ipPseudonym(canonical, state);
  });
}

function replaceTokenPattern(input: string, pattern: RegExp, replacement: (match: string) => string, state: SanitizerState): string {
  return input.replace(pattern, (match) => {
    state.counts.tokenShapedStringsRedacted += 1;
    return replacement(match);
  });
}

function isHashAssignment(key: string, value: string): boolean {
  return /(?:sha256|sha512|sha1|md5|hash|checksum|digest)$/i.test(key) && /^[0-9a-f]+$/i.test(value.replace(/=+$/, ''));
}

function redactTokenLikeStrings(input: string, state: SanitizerState): string {
  let out = input;
  out = replaceTokenPattern(out, /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, () => '[REDACTED PRIVATE KEY]', state);
  out = replaceTokenPattern(out, /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, () => 'Bearer [REDACTED]', state);
  out = replaceTokenPattern(out, /(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, (match) => {
    const prefix = match.match(/^Authorization:\s*Basic\s+/i)?.[0] ?? '';
    return `${prefix}[REDACTED]`;
  }, state);
  out = replaceTokenPattern(out, /\b(?:set-cookie|cookie):\s*[^\r\n"']+/gi, (match) => {
    const prefix = match.match(/^[^:]*:\s*/)?.[0] ?? '';
    return `${prefix}[REDACTED]`;
  }, state);
  out = replaceTokenPattern(out, /\bboat_[A-Za-z0-9_-]{8,}\b/g, () => 'boat_[REDACTED]', state);
  out = replaceTokenPattern(out, /\bbsh_[A-Za-z0-9_-]{8,}\b/g, () => 'bsh_[REDACTED]', state);
  out = replaceTokenPattern(out, /\bmg-spike-[A-Za-z0-9_-]{12,}\b/g, () => 'mg-spike-[REDACTED]', state);
  out = replaceTokenPattern(out, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, () => '[REDACTED JWT]', state);
  out = replaceTokenPattern(out, /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/g, () => '[REDACTED TOKEN]', state);
  out = replaceTokenPattern(out, /\bhttps?:\/\/[^/\s:@]+:[^@/\s]+@/gi, (match) => {
    const scheme = match.match(/^https?:\/\//i)?.[0] ?? '';
    return `${scheme}[REDACTED_CREDENTIALS]@`;
  }, state);
  out = replaceTokenPattern(out, /[?&](?:token|key|access_token|refresh_token|id_token|auth_token|session_token|session|cookie|credential|api_key|apikey|client_secret|secret|password|passwd)=[^&\s]+/gi, (match) => `${match.slice(0, match.indexOf('=') + 1)}[REDACTED]`, state);
  out = replaceTokenPattern(out, /\b(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|session|cookie|credential|secret|password|passwd|token|key)=[A-Za-z0-9+/_.-]+={0,2}(?![A-Za-z0-9+/_=.-])/gi, (match) => `${match.slice(0, match.indexOf('=') + 1)}[REDACTED]`, state);
  out = out.replace(/\b[A-Za-z][A-Za-z0-9_.-]{1,32}=[A-Za-z0-9+/]{20,}={0,2}(?![A-Za-z0-9+/=])/g, (match) => {
    const equalsAt = match.indexOf('=');
    const key = match.slice(0, equalsAt);
    const value = match.slice(equalsAt + 1);
    if (isHashAssignment(key, value)) return match;
    state.counts.tokenShapedStringsRedacted += 1;
    return `${key}=[REDACTED]`;
  });
  return out;
}

function replaceExactOccurrences(input: string, search: string, replacement: string): { text: string; count: number } {
  let text = '';
  let copiedThrough = 0;
  let count = 0;
  let foundAt = input.indexOf(search, copiedThrough);
  while (foundAt >= 0) {
    text += input.slice(copiedThrough, foundAt);
    text += replacement;
    count += 1;
    copiedThrough = foundAt + search.length;
    foundAt = input.indexOf(search, copiedThrough);
  }
  if (count === 0) return { text: input, count: 0 };
  return { text: `${text}${input.slice(copiedThrough)}`, count };
}

function accountPseudonym(account: AccountValue, state: SanitizerState): string {
  const map = account.kind === 'accountId' ? state.accountIdPseudonyms : state.accountPseudonyms;
  const existing = map.get(account.value);
  if (existing) return existing;
  const prefix = account.kind === 'accountId' ? 'account_id' : 'account';
  const pseudonym = `${prefix}_${pseudonymSuffix(map.size)}`;
  map.set(account.value, pseudonym);
  return pseudonym;
}

function canonicalBoatSubdomain(host: string): string {
  return host.toLowerCase().replace(/\.on\.boat\.dev$/i, '');
}

function hostPseudonym(host: string, state: SanitizerState): string {
  const key = canonicalBoatSubdomain(host);
  const existing = state.hostPseudonyms.get(key);
  if (existing) return existing;
  const pseudonym = `host_${pseudonymSuffix(state.hostPseudonyms.size)}`;
  state.hostPseudonyms.set(key, pseudonym);
  return pseudonym;
}

function sanitizeString(input: string, state: SanitizerState): string {
  let out = redactTokenLikeStrings(input, state);
  out = out.replace(localHomePathPattern, () => {
    state.counts.localHomePathsRedacted += 1;
    return '[HOME]';
  });
  out = out.replace(emailPattern, () => {
    state.counts.emailsRedacted += 1;
    return '[REDACTED_EMAIL]';
  });
  for (const account of state.accountValues) {
    const replaced = replaceExactOccurrences(out, account.value, accountPseudonym(account, state));
    if (replaced.count > 0) {
      state.counts.accountIdentityPseudonymized += replaced.count;
      out = replaced.text;
    }
  }
  for (const host of state.hostValues) {
    const replaced = replaceExactOccurrences(out, host, hostPseudonym(host, state));
    if (replaced.count > 0) {
      state.counts.hostnamePseudonymized += replaced.count;
      out = replaced.text;
    }
  }
  out = out.replace(boatHostnamePattern, (match, subdomain: string) => {
    if (/^host_[a-z]+$/i.test(subdomain)) return match;
    state.counts.hostnamePseudonymized += 1;
    return `${hostPseudonym(subdomain, state)}.on.boat.dev`;
  });
  out = pseudonymizeIpv6(out, state);
  out = pseudonymizeIpv4(out, state);
  return out;
}

function truncateOutputPreview(value: string): string {
  let keep = maxPreviewChars;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const omitted = value.length - keep;
    const suffix = `\n[TRUNCATED ${omitted} CHARS]`;
    const nextKeep = Math.max(0, maxPreviewChars - suffix.length);
    if (nextKeep === keep) return `${value.slice(0, keep)}${suffix}`;
    keep = nextKeep;
  }
  const suffix = '\n[TRUNCATED]';
  return `${value.slice(0, maxPreviewChars - suffix.length)}${suffix}`;
}

function sanitizeValue(value: unknown, key: string, state: SanitizerState): unknown {
  if (key && dropFieldPattern.test(key)) {
    state.counts.sensitiveFieldsDropped += 1;
    return dropValue;
  }
  if (value == null) return value;
  if (key && sensitiveValueKeyPattern.test(key)) {
    if (value !== '[REDACTED]') state.counts.sensitiveKeyValuesRedacted += 1;
    return '[REDACTED]';
  }
  if (typeof value === 'string') {
    const sanitized = sanitizeString(value, state);
    if (outputPreviewKeyPattern.test(key) && sanitized.length > maxPreviewChars) {
      state.counts.stdoutStderrTruncated += 1;
      return truncateOutputPreview(sanitized);
    }
    return sanitized;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const sanitized = sanitizeValue(item, '', state);
      if (sanitized !== dropValue) out.push(sanitized);
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      const sanitized = sanitizeValue(childValue, childKey, state);
      if (sanitized !== dropValue) out[childKey] = sanitized;
    }
    return out;
  }
  return String(value);
}

function collectAccountValues(value: unknown, key: string, found: Map<string, AccountValue>): void {
  if (typeof value === 'string' && value.length > 0) {
    const normalizedKey = key.toLowerCase().replace(/[-_]/g, '');
    if (normalizedKey === 'createdby') found.set(`account:${value}`, { kind: 'account', value });
    if (normalizedKey === 'createdbyid') found.set(`accountId:${value}`, { kind: 'accountId', value });
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAccountValues(item, '', found);
    return;
  }
  if (value != null && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      collectAccountValues(childValue, childKey, found);
    }
  }
}

function collectHostValues(value: unknown, key: string, found: Set<string>): void {
  if (typeof value === 'string' && value.length > 0) {
    if (key.toLowerCase().replace(/[-_]/g, '') === 'subdomain') found.add(value);
    for (const match of value.matchAll(boatHostnamePattern)) {
      const subdomain = match[1];
      if (!/^host_[a-z]+$/i.test(subdomain)) found.add(subdomain);
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) collectHostValues(item, '', found);
    return;
  }
  if (value != null && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      collectHostValues(childValue, childKey, found);
    }
  }
}

function resolveInput(input: string, cwd: string): { inputPath: string; runId: string } {
  const directPath = resolve(cwd, input);
  if (existsSync(directPath)) {
    return { inputPath: directPath, runId: basename(directPath).replace(/\.jsonl$/i, '') };
  }
  if (input.includes('/') || input.includes('\\') || input.toLowerCase().endsWith('.jsonl')) {
    throw new Error(`raw evidence file not found: ${input}`);
  }
  const rawPath = resolve(cwd, 'data', 'raw', `${input}.jsonl`);
  if (!existsSync(rawPath)) throw new Error(`raw evidence file not found for run: ${input}`);
  return { inputPath: rawPath, runId: input };
}

function resolveVerdictInput(input: string, cwd: string): { inputPath: string; runId: string } {
  const directPath = resolve(cwd, input);
  if (existsSync(directPath)) {
    return { inputPath: directPath, runId: basename(directPath).replace(/(?:\.verdict)?\.json$/i, '') };
  }
  if (input.includes('/') || input.includes('\\') || input.toLowerCase().endsWith('.json')) {
    throw new Error(`verdict file not found: ${input}`);
  }
  const verdictPath = resolve(cwd, 'data', 'verdicts', `${input}.json`);
  if (!existsSync(verdictPath)) throw new Error(`verdict file not found for run: ${input}`);
  return { inputPath: verdictPath, runId: input };
}

function validateRunId(runId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId) || runId.includes('..')) {
    throw new Error(`unsafe or missing run id: ${runId}`);
  }
}

function parseEventLines(rawText: string, inputPath: string): Record<string, unknown>[] {
  const lines = rawText.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((line, index) => {
    if (line.trim().length === 0) throw new Error(`blank JSONL line ${index + 1} in ${inputPath}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`invalid JSONL line ${index + 1} in ${inputPath}: ${message}`);
    }
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`JSONL line ${index + 1} in ${inputPath} is not an event object`);
    }
    return parsed as Record<string, unknown>;
  });
}

function parseVerdict(rawText: string, inputPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid verdict JSON in ${inputPath}: ${message}`);
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`verdict in ${inputPath} is not an object`);
  }
  return parsed as Record<string, unknown>;
}

function validateRowsRunId(rows: Record<string, unknown>[], inputPath: string, inputRunId: string): string {
  const rowRunIds = new Set(rows.map((row) => row.runId).filter((value): value is string => typeof value === 'string'));
  if (rowRunIds.size > 1) throw new Error(`mixed run ids in ${inputPath}`);
  const [rowRunId] = [...rowRunIds];
  if (rowRunId && rowRunId !== inputRunId) throw new Error(`run id mismatch: file is ${inputRunId}, events are ${rowRunId}`);
  return rowRunId ?? inputRunId;
}

function createEvidenceSanitizerState(rows: Record<string, unknown>[]): SanitizerState {
  const accountValues = new Map<string, AccountValue>();
  const hostValues = new Set<string>();
  for (const row of rows) {
    collectAccountValues(row, '', accountValues);
    collectHostValues(row, '', hostValues);
  }
  return {
    counts: emptyCounts(),
    ipPseudonyms: new Map(),
    accountPseudonyms: new Map(),
    accountIdPseudonyms: new Map(),
    hostPseudonyms: new Map(),
    accountValues: [...accountValues.values()].sort((left, right) => right.value.length - left.value.length),
    hostValues: [...hostValues].sort((left, right) => right.length - left.length),
  };
}

function sanitizeEvidenceRows(rows: Record<string, unknown>[], state: SanitizerState): Record<string, unknown>[] {
  return rows.map((row) => sanitizeValue(row, '', state) as Record<string, unknown>);
}

function augmentSanitizerStateFromVerdict(state: SanitizerState, verdict: Record<string, unknown>): void {
  const accountValues = new Map<string, AccountValue>(state.accountValues.map((account): [string, AccountValue] => [`${account.kind}:${account.value}`, account]));
  const hostValues = new Set(state.hostValues);
  collectAccountValues(verdict, '', accountValues);
  collectHostValues(verdict, '', hostValues);
  state.accountValues = [...accountValues.values()].sort((left, right) => right.value.length - left.value.length);
  state.hostValues = [...hostValues].sort((left, right) => right.length - left.length);
}

export function createEvidenceIpPseudonymizer(rows: Record<string, unknown>[]): (ipLiteral: string) => string {
  const state = createEvidenceSanitizerState(rows);
  sanitizeEvidenceRows(rows, state);
  const pseudonyms = new Map(state.ipPseudonyms);
  return (ipLiteral: string): string => {
    const canonical = canonicalizeIpv6(ipLiteral) ?? canonicalizeIpv4(ipLiteral);
    const pseudonym = canonical == null ? undefined : pseudonyms.get(canonical);
    if (pseudonym == null) throw new Error(`no evidence IP pseudonym for literal: ${ipLiteral}`);
    return pseudonym;
  };
}

function subtractRedactionCounts(after: RedactionCounts, before: RedactionCounts): RedactionCounts {
  return {
    ipv4Pseudonymized: after.ipv4Pseudonymized - before.ipv4Pseudonymized,
    ipv6Pseudonymized: after.ipv6Pseudonymized - before.ipv6Pseudonymized,
    tokenShapedStringsRedacted: after.tokenShapedStringsRedacted - before.tokenShapedStringsRedacted,
    stdoutStderrTruncated: after.stdoutStderrTruncated - before.stdoutStderrTruncated,
    sensitiveFieldsDropped: after.sensitiveFieldsDropped - before.sensitiveFieldsDropped,
    sensitiveKeyValuesRedacted: after.sensitiveKeyValuesRedacted - before.sensitiveKeyValuesRedacted,
    accountIdentityPseudonymized: after.accountIdentityPseudonymized - before.accountIdentityPseudonymized,
    hostnamePseudonymized: after.hostnamePseudonymized - before.hostnamePseudonymized,
    localHomePathsRedacted: after.localHomePathsRedacted - before.localHomePathsRedacted,
    emailsRedacted: after.emailsRedacted - before.emailsRedacted,
  };
}

function evidenceReadme(): string {
  return `# Sanitized evidence bundle

This directory contains publication-safe copies of append-only minute-gap event logs and run verdict JSON. The unsanitized inputs remain in \`data/raw/\` and \`data/verdicts/\` and must not be published.

## What was redacted

- IPv4 and IPv6 literals are replaced with per-run pseudonyms: \`ip_a\`, \`ip_b\`, and so on. SSH endpoint ports are left intact.
- Token-shaped strings are redacted: bearer and basic authorization material, cookie header values, Boat tokens, minute-gap memory tokens, JWTs, common API-token formats, URL credentials, secret query parameters, and secret-looking \`key=value\` assignments.
- Fields whose names contain \`cookie\`, \`authorization\`, \`session\`, or \`credential\` are dropped case-insensitively. Fields whose names indicate tokens, secrets, passwords, API keys, private keys, cookies, sessions, or credentials are replaced with \`[REDACTED]\` regardless of value length when they are not dropped.
- \`stdout\`, \`stderr\`, \`stdoutPreview\`, and \`stderrPreview\` values are at most 500 post-redaction characters including the truncation marker. The marker records how many post-redaction characters were omitted.
- Boat account display names, account IDs, and public sandbox subdomains are replaced with per-run pseudonyms, including subdomains embedded in \`*.on.boat.dev\` hostnames in free-form strings. Email addresses and local macOS home-directory paths are redacted.

The first four bullet points are required for publication safety. The account, hostname, email, and home-path redactions are additional hygiene because those values are irrelevant to the measured claims.

## What the pseudonym scheme preserves

IP pseudonyms are stable within one run: the same original IP always becomes the same \`ip_x\` value, and different original IPs receive different values. This preserves equality and inequality checks such as the warm-resume \`sameIp\` evidence. Pseudonyms are assigned per run, so \`ip_a\` in one bundle is not necessarily the same address as \`ip_a\` in another bundle. They do not preserve network ownership, location, or routing information. Sandbox subdomain pseudonyms use the same equality-preserving model with \`host_x\` values.

## Verdict companions

\`<runId>.verdict.json\` is the sanitized copy of \`data/verdicts/<runId>.json\`. Before sanitizing a verdict, the packager replays that run's raw events through the same sanitizer state used for \`<runId>.jsonl\`. A value present in both files therefore keeps the same pseudonym, which preserves cross-references between the event evidence and the verdict. Account or hostname values that appear only in the verdict can receive later pseudonyms in the same per-run namespace.

## How to verify claims against the events

1. Verify file integrity with \`shasum -a 256 evidence/<runId>.jsonl\` and compare the digest with \`sha256\` in \`evidence/<runId>.manifest.json\`.
2. Parse one JSON object per line. Event order is the original append-only order; \`seq\`, \`ts\`, \`monoNs\`, \`event\`, \`arm\`, \`sandboxId\`, \`latencyMs\`, \`exitCode\`, \`costSeconds\`, and \`startsUsed\` are preserved.
3. For lifecycle claims, filter by \`event\` and \`arm\` (for example \`create_ready\`, \`resume_ready\`, \`fork_ready\`, or \`stopped\`) and use the preserved timestamps, sequence numbers, and latency fields.
4. For same-IP claims, inspect \`details.measurements.warmResumeIdentityEvidence\` or \`details.measurements.coldResumeIdentityEvidence\` in \`run_end\`. Independently compare the pseudonymous \`preStopIp\` and resume IP values; equality means the original values were equal within that run. Compare that result with the preserved boolean claim field.
5. For correctness claims, inspect \`verification_pass\` / \`verification_fail\` events and their \`details.assessment\` values. Manifest hashes, stream checksums, pass/fail booleans, failure codes, boot IDs, and stream sequence numbers are intentionally preserved because they are evidence inputs.
6. Prefer structured \`jsonLines\`, \`assessment\`, \`summary\`, and \`measurements\` fields over truncated raw \`stdout\`. The preserved \`stdoutSha256\` and \`stderrSha256\` values are hashes of the original untruncated process output captured by the harness; they are provenance metadata and cannot be recomputed from the truncated published previews.

Redaction counts in each manifest count replacement actions, not unique values. Values are often duplicated in raw stdout and parsed JSON structures, so one IP or token can account for several actions.

## Commit recommendation

Commit \`evidence/README.md\`, \`evidence/*.jsonl\`, \`evidence/*.manifest.json\`, and \`evidence/*.verdict.json\` after reviewing the manifests and sanitized verdicts. \`.gitignore\` currently ignores \`data/raw/*.jsonl\` but does not ignore \`evidence/\`, so no ignore-rule change is required for these sanitized bundles. Keeping the sanitized evidence committed is recommended because the artifact's claims are not credibly reproducible without event-level evidence. Do not commit the unsanitized \`data/raw/\` files or the unsanitized \`data/verdicts/\` files.
`;
}

export function packageEvidence(runIdOrPath: string, outputDir = resolve(process.cwd(), 'evidence'), cwd = process.cwd()): EvidencePackageResult {
  const { inputPath, runId: inputRunId } = resolveInput(runIdOrPath, cwd);
  validateRunId(inputRunId);
  const rawText = readFileSync(inputPath, 'utf8');
  const rows = parseEventLines(rawText, inputPath);
  const runId = validateRowsRunId(rows, inputPath, inputRunId);
  const state = createEvidenceSanitizerState(rows);
  const sanitizedRows = sanitizeEvidenceRows(rows, state);
  const sanitizedText = `${sanitizedRows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  mkdirSync(outputDir, { recursive: true });
  const evidencePath = resolve(outputDir, `${runId}.jsonl`);
  const manifestPath = resolve(outputDir, `${runId}.manifest.json`);
  const readmePath = resolve(outputDir, 'README.md');
  writeFileSync(evidencePath, sanitizedText, 'utf8');

  const eventTypes = [...new Set(rows.map((row) => row.event).filter((value): value is string => typeof value === 'string'))].sort();
  const manifest: EvidenceManifest = {
    schemaVersion: 1,
    runId,
    eventCount: rows.length,
    sha256: createHash('sha256').update(sanitizedText, 'utf8').digest('hex'),
    eventTypes,
    redactions: { ...state.counts },
    sanitizedAt: new Date().toISOString(),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  writeFileSync(readmePath, evidenceReadme(), 'utf8');
  return { runId, evidencePath, manifestPath, readmePath, manifest };
}

export function packageVerdict(runIdOrPath: string, outputDir = resolve(process.cwd(), 'evidence'), cwd = process.cwd()): VerdictPackageResult {
  const { inputPath, runId: inputRunId } = resolveVerdictInput(runIdOrPath, cwd);
  validateRunId(inputRunId);
  const verdict = parseVerdict(readFileSync(inputPath, 'utf8'), inputPath);
  if (typeof verdict.runId !== 'string' || verdict.runId.length === 0) {
    throw new Error(`verdict in ${inputPath} has no runId string`);
  }
  validateRunId(verdict.runId);
  if (verdict.runId !== inputRunId) throw new Error(`run id mismatch: file is ${inputRunId}, verdict is ${verdict.runId}`);
  const runId = verdict.runId;

  const { inputPath: rawInputPath, runId: rawInputRunId } = resolveInput(runId, cwd);
  const rows = parseEventLines(readFileSync(rawInputPath, 'utf8'), rawInputPath);
  validateRowsRunId(rows, rawInputPath, rawInputRunId);

  const state = createEvidenceSanitizerState(rows);
  sanitizeEvidenceRows(rows, state);
  const countsBeforeVerdict = { ...state.counts };
  augmentSanitizerStateFromVerdict(state, verdict);
  const sanitizedVerdict = sanitizeValue(verdict, '', state);

  mkdirSync(outputDir, { recursive: true });
  const verdictPath = resolve(outputDir, `${runId}.verdict.json`);
  const readmePath = resolve(outputDir, 'README.md');
  writeFileSync(verdictPath, `${JSON.stringify(sanitizedVerdict, null, 2)}\n`, 'utf8');
  writeFileSync(readmePath, evidenceReadme(), 'utf8');
  return {
    runId,
    verdictPath,
    readmePath,
    redactions: subtractRedactionCounts(state.counts, countsBeforeVerdict),
  };
}

function isMainModule(): boolean {
  return process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const verdictMode = process.argv[2] === '--verdict';
  const input = process.argv[verdictMode ? 3 : 2];
  if (!input || input === '--help' || input === '-h') {
    console.error('usage: node src/package-evidence.ts [--verdict] <runId-or-path>');
    process.exitCode = input ? 0 : 2;
  } else {
    try {
      if (verdictMode) {
        const result = packageVerdict(input);
        console.log(JSON.stringify({
          ok: true,
          runId: result.runId,
          verdictPath: result.verdictPath,
          redactions: result.redactions,
        }, null, 2));
      } else {
        const result = packageEvidence(input);
        console.log(JSON.stringify({
          ok: true,
          runId: result.runId,
          evidencePath: result.evidencePath,
          manifestPath: result.manifestPath,
          eventCount: result.manifest.eventCount,
          sha256: result.manifest.sha256,
          redactions: result.manifest.redactions,
        }, null, 2));
      }
    } catch (error) {
      console.error(`package-evidence: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
