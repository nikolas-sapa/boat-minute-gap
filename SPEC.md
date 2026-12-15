# The Minute Gap — Implementation Specification

## Purpose

Measure what survives Boat stop, resume, and fork operations, and when restored state becomes actually usable after `ready`.

Primary artifact: reproducible correctness/readiness atlas with raw JSONL, CSV summaries, analysis scripts, negative controls, cost accounting, and narrow claims.

## Non-goals

- No rendering benchmark.
- No broad claims about all workloads, images, sizes, or Boat internals.
- No public posting or outreach.
- No paid APIs.
- No saved snapshots.
- No evasion of trial limits.

## Hard budget gates

Live mode must refuse to run unless all pass:

1. `boat limits --all --json` or equivalent succeeds.
2. Starts used plus planned starts remain within documented/account caps.
3. Compute used plus planned worst-case compute remains below the harness self-imposed 9000-second budget. This is a worst-case guardrail, not an expected cost: completed measurement runs used about 40-65 billable small-machine seconds.
4. Concurrent count never exceeds 2.
5. Every sandbox TTL is <=15 minutes.
6. Live mode requires explicit `--live` plus `MINUTE_GAP_ALLOW_LIVE=1`.

## Measurement boundaries

- External lifecycle latency: local client wall clock.
- In-sandbox write timing: Python `time.monotonic_ns()` plus UTC wall timestamps.
- No cross-machine absolute latency claims.
- Rate-limit waits and CLI overhead are separate event fields, never silently included as platform boot time.
- Raw CLI stdout/stderr and parsed JSON are stored with secrets redacted by construction.

## Core correctness fixture

Python fixture creates deterministic state:

- fixed-seed binary and text files
- write+fsync files
- mmap-style file mutation without explicit msync
- SQLite database with `PRAGMA integrity_check`
- executable mode metadata
- symlink and hardlink
- deleted-path negative expectation
- `/tmp` ephemeral negative expectation
- timestamped write stream with sequence number, monotonic ns, UTC ns, payload hash

Manifest: JSON object with schema version, creation timestamps, entries, expected hashes, modes, link targets, deletion paths, ephemeral paths, sqlite expectations, stream checksums.

Verifier returns nonzero if any expectation fails. Tamper and false-hash negative controls must fail.

## Experiment arms

A fresh-create baseline; B warm resume; C cold resume; D exact-stop comparison if CLI supports it; E fork stopped source; F fork running source. Optional default-size spot check only after small-size results.

## Events

Append-only JSONL, one event per line:

`ts`, `event`, `runId`, `arm`, `sandboxId`, `latencyMs`, `command`, `exitCode`, `costSeconds`, `startsUsed`, `details`.

Required events: run start/end, auth check, limits before/after, create requested/ready/first-command, fixture written/verified, stop requested/stopped, resume requested/ready, fork requested/ready, verification pass/fail, negative-control result, cleanup, error.

## Spike acceptance

- local selftest passes clean fixture
- tampered fixture fails
- false manifest hash fails
- `/tmp` missing is reported as expected absence, not corruption
- deliberate slow-readiness probe records larger latency
- live auth failure exits before any sandbox is created
- limits before/after are captured when authenticated

## Implementation phases

1. Local harness and fixture, no Boat mutation.
2. CLI integration with dry-run command plan.
3. Live capped spike after user runs `boat login` and explicitly enables live mode.
4. Analysis and visualization only after raw data exists.

## Red-team measurement addendum

1. Fork-time zero point is not assumed. Record client request, API-accepted events, state transitions, and any exposed snapshot timestamps. If snapshot time is hidden, report a calibrated cutoff interval rather than false precision.
2. Probe ordering contaminates hydration. Separate no-probe, single-probe, and full-probe arms; report probe-induced delta as its own measurement.
3. Writer records count as committed only after append, fsync, reopen, and read-back verification. Uncommitted loss is writer artifact, not platform loss.
4. Randomize arm order with a fixed seed and rotate arms across calendar days.
5. Campaign planning requires an explicit VM-second budget table, 30% rerun reserve, and halt at 80% compute.
6. Fork-of-stopped-source final fsync'd write is the positive-survival floor. Exclusion checks count only when positive controls survive.
7. Pre-register each write-path expectation as docs violation, POSIX violation, or unspecified behavior.
8. SQLite verification requires row continuity and checksum, not only `integrity_check`.
9. Warm-resume arms require memory-only markers and boot-id segmentation; warm survival of `/tmp` or ignored files is not automatically a snapshot-semantics violation.
10. Hardlink verification requires inode identity, not only equal content.
