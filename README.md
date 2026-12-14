# Boat Minute Gap

Black-box measurement of Boat.dev sandbox fork, stop, and resume durability under continuous fsynced writes. In two small-machine trial runs, the minute-scale effect was **fork availability, not data staleness**. One run never observed a qualifying completed snapshot after 105.597 s of polling and the fork failed with HTTP 409; in the other, the fork succeeded after an artifact-defined `forkableAfterMs` of 38.8 s. The successful fork was seconds-stale, not minute-stale: 3 memory records / 1.504 s at the pre-fork boundary, and 24-25 stream records / 2.4-2.5 s at fork creation. Warm resume preserved memory and process execution; cold resume and forks were disk-only.

**Interactive writeup:** [open the visual artifact](https://id-preview--931194cd-8348-48b8-8ef9-051705cf9b8f.lovable.app)

Full writeup: [docs/writeup-draft.md](docs/writeup-draft.md). Evidence: [evidence/](evidence/). Combined visual report: [reports/minute-gap-visuals.html](reports/minute-gap-visuals.html).

## Results

Corrected run2 unless noted. "Disk" means the deterministic fixture, hashes, modes, links, SQLite checks, deletion expectations, and mmap/control comparison passed under that arm's verification policy.

| boundary | disk/stream result | memory/process result | measurement notes |
|---|---|---|---|
| warm resume | effective pass; stream contiguous, including post-resume writes | preserved: seq 95→98; same boot ID and IP | 531 ms to ready |
| cold resume | pass; contiguous stream prefix through seq 504 | not preserved: frozen at seq 101; new boot ID and IP | 3330 ms to ready after a 612 s stop |
| running fork | pass; contiguous stream prefix through seq 299 | not preserved: frozen at seq 60 | run2 `forkableAfterMs` 38.8 s; run1 failed after 105.597 s with HTTP 409 |
| fork of plain-stopped source | pass; contiguous stream prefix through seq 455 | not probed | separate machine by construction |
| fork of exact-stopped comparison | pass | no continuous writer by arm design | comparison arm only |

Warm "effective pass" accounts for expected warm-window retention of `/tmp` and ignored control files. The 38.8 s forkability value is artifact-defined and includes snapshot waiting plus later fork/verification work; it is not pure fork API latency.

Other measured points:

- Direct fork-memory anchor: source seq 63 vs fork seq 60, 3 records spanning 1.504 s of embedded write time.
- Stop snapshots were close to final writes: newest surviving stream writes were 0.14-0.22 s before snapshot attempts across the measured stop boundaries.
- Plain-stop latency varied from 3.45 s to 16.3 s across the two runs.
- Corrected full measurement cost was about $0.0004. Cost depends on snapshot-wait duration.
- Evidence base: n=2 live measurement runs on a trial account, small machines, plus preflight-refused non-runs that performed no mutation.

## Why this matters

Agent infrastructure built on sandbox primitives inherits these semantics. A running fork cannot be treated as a memory or process checkpoint. Forking is availability-dependent, not necessarily an on-demand primitive. Stop/resume can preserve disk state, but only warm resume preserved the running process in this evidence. Control planes need application-level commit markers, explicit checkpoints, bounded retries, and post-ready verification instead of assuming platform lifecycle labels match application consistency.

## Repository map

- [docs/writeup-draft.md](docs/writeup-draft.md): full measurement writeup and citations into event sequences
- [docs/staleness-analysis.md](docs/staleness-analysis.md): quantitative stream/memory staleness analysis
- [docs/spike-report.md](docs/spike-report.md): run chronology and harness corrections
- [evidence/](evidence/): sanitized JSONL event logs, SHA-256 manifests, verdict companions, redaction notes
- [reports/](reports/): per-run HTML reports and the combined visual HTML report
- [src/](src/): orchestration, Boat CLI wrapper, guardrails, evidence packaging, reporting
- [test/](test/): node:test positive and negative controls; 27/27 tests passing
- [fixtures/minute_gap_fixture.py](fixtures/minute_gap_fixture.py): deterministic Python stdlib fixture writer/verifier
- [analysis/staleness-analysis.mjs](analysis/staleness-analysis.mjs): read-only analysis generator
- [data/processed/spike-summary.json](data/processed/spike-summary.json): earlier smoke-spike summary, not the source of the headline results
- [SPEC.md](SPEC.md): measurement and safety contract

## Reproduce

Requirements:

- Node 26+ and npm
- `python3.14` on PATH for local fixture controls
- Boat CLI installed and authenticated (`boat login`)
- a Boat trial account with small-machine availability, starts headroom, and zero active sandboxes

Install and run local controls:

```bash
npm ci
npm test
npm run typecheck
npm run selftest
```

Dry-run the orchestrator without mutating Boat resources:

```bash
node src/cli.ts spike
```

Run the live measurement:

```bash
MINUTE_GAP_ALLOW_LIVE=1 node src/cli.ts spike --live
```

Live mode requires both `--live` and `MINUTE_GAP_ALLOW_LIVE=1`. Preflight refuses mutation unless authentication and limits are readable, the account has zero active sandboxes, starts and compute headroom fit the plan, small machines are available, concurrency is capped at 2, planned starts are capped at 10, and TTLs remain within 900 seconds. Source TTL is 900 seconds; fork TTL is 240 seconds. The harness issues deletes for created resources and records cleanup verification.

Cost warning: budget roughly $0.0005 per run, but runtime is variable because snapshot waits keep machines active. The run also consumes trial starts budget. Do not run it against an account where that budget matters.

## Verify evidence integrity

Each published event log has a manifest containing its SHA-256 digest. Verify a bundle with:

```bash
shasum -a 256 evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl
```

Compare the output with `sha256` in `evidence/spike-1797198491873-9abf8b2eb6e229d7.manifest.json`. Expected digests:

| run | events | evidence SHA-256 |
|---|---:|---|
| `spike-1797196689634-7389fcdf0275dae9` | 178 | `4850553d605a8e310853ebec6410dafbe66c8fa8f19ccbc5f79a6b3384f151d9` |
| `spike-1797198491873-9abf8b2eb6e229d7` | 204 | `8f41fdb282971f09f42f4d0b1687874f80a843bc8054cde50c2b9a280a8d2f34` |

The event logs are sanitized. IPs, account identifiers, hostnames, tokens, cookies, session material, local paths, and secret-shaped values are redacted or pseudonymized. IP and host pseudonyms preserve equality within a run, not across runs. See [evidence/README.md](evidence/README.md) before interpreting identity evidence.

## Caveats

- The decisive fork outcomes are n=1 each: one success, one failure. Lifecycle timing is generally n=2. This is not a distribution, percentile, or SLA measurement.
- Measurements used a trial account, small machines, one image/machine-size/workload combination, and one write intensity. The image digest/version was not captured.
- The platform was measured as a black box. No claim is made about internal implementation, only externally observable behavior in these runs.
- Some timing comparisons mix sandbox-write timestamps with control-plane timestamps. Clock skew is not fully estimated.
- Fork-created stream staleness is cadence-bound inference, not exact per-record measurement. The direct memory anchor is exact for the compared records but not exactly the creation instant.
- Contiguous stream prefixes cannot distinguish a lossless stop snapshot from a truncated tail. Tail loss is neither proved nor excluded.
- Readiness probes and polling can affect the system being measured.

## License and standing

No license file is currently distributed with this repository. Independent measurement artifact; not affiliated with, sponsored by, or endorsed by Boat.dev.
