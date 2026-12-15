# Sanitized evidence bundle

This directory contains publication-safe copies of append-only minute-gap event logs and run verdict JSON. The unsanitized inputs remain in `data/raw/` and `data/verdicts/` and must not be published.

## What was redacted

- IPv4 and IPv6 literals are replaced with per-run pseudonyms: `ip_a`, `ip_b`, and so on. SSH endpoint ports are left intact.
- Token-shaped strings are redacted: bearer and basic authorization material, cookie header values, Boat tokens, minute-gap memory tokens, JWTs, common API-token formats, URL credentials, secret query parameters, and secret-looking `key=value` assignments.
- Fields whose names contain `cookie`, `authorization`, `session`, or `credential` are dropped case-insensitively. Fields whose names indicate tokens, secrets, passwords, API keys, private keys, cookies, sessions, or credentials are replaced with `[REDACTED]` regardless of value length when they are not dropped.
- `stdout`, `stderr`, `stdoutPreview`, and `stderrPreview` values are at most 500 post-redaction characters including the truncation marker. The marker records how many post-redaction characters were omitted.
- Boat account display names, account IDs, and public sandbox subdomains are replaced with per-run pseudonyms, including subdomains embedded in `*.on.boat.dev` hostnames in free-form strings. Email addresses and local macOS home-directory paths are redacted.

The first four bullet points are required for publication safety. The account, hostname, email, and home-path redactions are additional hygiene because those values are irrelevant to the measured claims.

## What the pseudonym scheme preserves

IP pseudonyms are stable within one run: the same original IP always becomes the same `ip_x` value, and different original IPs receive different values. This preserves equality and inequality checks such as the warm-resume `sameIp` evidence. Pseudonyms are assigned per run, so `ip_a` in one bundle is not necessarily the same address as `ip_a` in another bundle. They do not preserve network ownership, location, or routing information. Sandbox subdomain pseudonyms use the same equality-preserving model with `host_x` values.

## Verdict companions

`<runId>.verdict.json` is the sanitized copy of `data/verdicts/<runId>.json`. Before sanitizing a verdict, the packager replays that run's raw events through the same sanitizer state used for `<runId>.jsonl`. A value present in both files therefore keeps the same pseudonym, which preserves cross-references between the event evidence and the verdict. Account or hostname values that appear only in the verdict can receive later pseudonyms in the same per-run namespace.

## How to verify claims against the events

1. Verify file integrity with `shasum -a 256 evidence/<runId>.jsonl` and compare the digest with `sha256` in `evidence/<runId>.manifest.json`.
2. Parse one JSON object per line. Event order is the original append-only order; `seq`, `ts`, `monoNs`, `event`, `arm`, `sandboxId`, `latencyMs`, `exitCode`, `costSeconds`, and `startsUsed` are preserved.
3. For lifecycle claims, filter by `event` and `arm` (for example `create_ready`, `resume_ready`, `fork_ready`, or `stopped`) and use the preserved timestamps, sequence numbers, and latency fields.
4. For same-IP claims, inspect `details.measurements.warmResumeIdentityEvidence` or `details.measurements.coldResumeIdentityEvidence` in `run_end`. Independently compare the pseudonymous `preStopIp` and resume IP values; equality means the original values were equal within that run. Compare that result with the preserved boolean claim field.
5. For correctness claims, inspect `verification_pass` / `verification_fail` events and their `details.assessment` values. Manifest hashes, stream checksums, pass/fail booleans, failure codes, boot IDs, and stream sequence numbers are intentionally preserved because they are evidence inputs.
6. Prefer structured `jsonLines`, `assessment`, `summary`, and `measurements` fields over truncated raw `stdout`. The preserved `stdoutSha256` and `stderrSha256` values are hashes of the original untruncated process output captured by the harness; they are provenance metadata and cannot be recomputed from the truncated published previews.

Redaction counts in each manifest count replacement actions, not unique values. Values are often duplicated in raw stdout and parsed JSON structures, so one IP or token can account for several actions.

## Commit recommendation

Commit `evidence/README.md`, `evidence/*.jsonl`, `evidence/*.manifest.json`, and `evidence/*.verdict.json` after reviewing the manifests and sanitized verdicts. `.gitignore` currently ignores `data/raw/*.jsonl` but does not ignore `evidence/`, so no ignore-rule change is required for these sanitized bundles. Keeping the sanitized evidence committed is recommended because the artifact's claims are not credibly reproducible without event-level evidence. Do not commit the unsanitized `data/raw/` files or the unsanitized `data/verdicts/` files.
