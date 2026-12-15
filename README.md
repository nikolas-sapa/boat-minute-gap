# Boat Minute Gap

[![Interactive atlas](https://img.shields.io/badge/interactive-atlas-006BFF?style=flat-square)](https://nikolas-sapa.github.io/boat-minute-gap/)
[![Evidence](https://img.shields.io/badge/evidence-sha256%20verified-006BFF?style=flat-square)](evidence/)
[![Tests](https://img.shields.io/badge/tests-38%2F38%20passing-006BFF?style=flat-square)](#reproduce)

![Visual abstract: a live source stream crosses a snapshot data cut into a disk-only fork, with headline measurements 38.8 s, 1.504 s, 531 ms, and 3330 ms.](docs/assets/hero.svg)

**Finding:** in four trial small-machine runs, the only minute-scale effect was **variable fork availability, not data staleness**. All three successful running forks were seconds-stale disk state, not memory or process checkpoints.

## TL;DR

| measurement | exact result | evidence scope |
|---|---:|---|
| fork unavailable | no qualifying completed snapshot after **105.597 s**; fork failed HTTP 409 | run1, one failure |
| fork available | **`forkableAfterMs` 30.850-38.830 s** | runs 2-4, three first-attempt successes, artifact-defined timer |
| direct fork-memory staleness | **3 records = 1.504 s** in run2; **5 records = 2.506-2.507 s** in runs 3-4 | pre-fork source sample vs fork memory sample |
| warm resume | **531-769 ms**, memory advanced **95→98 / 89→93 / 84→87** | corrected runs 2-4; same boot ID and egress IP direction in all four runs |
| cold resume | **3325-6042 ms** after **612 s** stopped | disk verification passed; memory frozen at seq 101 / 97 / 91 in corrected runs 2-4, new boot ID and egress IP direction |

At successful fork-created boundaries, cadence-bound staleness was 24-25 stream records / 2.4-2.5 s in run2 and 29-32 stream records / 2.9-3.2 s in runs 3-4. Newest surviving writes at creation were 2.581-3.255 s old in the stream and 2.489-3.405 s old in memory-proof state.

## The finding, explained

Run1 never observed a qualifying completed background snapshot after 105.597 s of polling, then the running fork failed with HTTP 409. Runs 2-4 executed the same workload, observed completed snapshots, and forked successfully on the first attempt. Their artifact-defined `forkableAfterMs` values were 38.830 s, 33.822 s, and 30.850 s; successful snapshot waits were 31.285 s, 24.978 s, and 21.984 s. That timer includes snapshot waiting plus later fork and verification work; it is not pure fork API latency. These are one failure and three successes, not a distribution, availability probability, or SLA measurement.

When the forks succeeded, they were seconds-stale rather than minute-stale. The clean direct anchors are source memory seq 63 versus fork seq 60 in run2 (3 records spanning 1.504 s) and 5-record gaps spanning 2.506-2.507 s in runs 3-4. At fork creation, cadence-bound inference puts stream staleness at 24-25 records / 2.4-2.5 s in run2 and 29-32 records / 2.9-3.2 s in runs 3-4. The post-snapshot marker control was absent from every successful fork, so the harness could distinguish snapshot contents from later source writes.

The lifecycle arms split sharply. In corrected runs 2-4, warm resume preserved the memory-proof writer (seq 95→98, 89→93, and 84→87) and retained the same verifier-observed boot ID and egress IP direction. Cold resume restored the deterministic disk fixture after a 612 s stop but came back on a new boot ID and egress IP with memory-proof frozen (101→101, 97→97, and 91→91). Running forks were likewise disk-only (60→60, 46→46, and 40→40). Stop snapshots were close to final writes, within 0.122-0.223 s of first-stop snapshot attempts and 0.127-0.179 s of second-stop attempts, while plain-stop latency was 16.289 s in run1 versus 3.450-3.556 s in runs 2-4.

## Survival matrix

![Matrix comparing stream file, memory-proof, process, boot identity, and egress IP survival across warm resume, cold resume, and running fork boundaries.](docs/assets/survival-matrix.svg)

*Corrected run2 sequences in the static diagram; runs 3-4 repeated the same survival direction. A stream pass means contiguous disk state, not proof of a lossless tail or a live writer. Boot/IP direction agreed across all four runs; IP evidence is correlational.*

## Fork anatomy

![True-time-axis anatomy of the successful run2 fork: snapshot attempt, stream data cut at +7.088 s, completion of the 8.262 s snapshot window, marker control, and fork creation.](docs/assets/fork-timeline.svg)

The run2 fork's effective stream data cut fell inside the 8.262 s snapshot window: 7.088 s after the reported attempt and 1.174 s before reported completion. Run1 never reached this anatomy because no qualifying completed snapshot appeared after 105.597 s; runs 3-4 repeated the fast-success pattern with slightly larger seconds-scale staleness. Together with plain-stop variance of 3.450-16.289 s, the availability result warns against treating lifecycle timing as stable platform behavior.

## Why this matters

Agent infrastructure built on sandbox primitives inherits these semantics.

- A running fork cannot be treated as a memory or process checkpoint.
- Forking can be availability-dependent rather than an on-demand primitive.
- Stop/resume can preserve disk state, but only warm resume preserved the running process in this evidence.
- Control planes need application-level commit markers, explicit checkpoints, bounded retries, and post-ready verification. Platform lifecycle labels are not application consistency guarantees.

## Reproduce

Requirements:

- Node 26+ and npm
- `python3.14` on PATH for local fixture controls
- Boat CLI installed and authenticated with `boat login`
- a Boat trial account with small-machine availability, starts headroom, and zero active sandboxes

Local controls:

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

Cost warning: corrected successful runs cost $0.00038-$0.00043 each, approximately $0.0004 per run. Budget more because snapshot waits keep machines active, and live runs consume trial starts budget.

## Artifact map

| path | role |
|---|---|
| [evidence/](evidence/) | sanitized JSONL event logs, verdict companions, SHA-256 manifests, redaction notes |
| [docs/writeup-draft.md](docs/writeup-draft.md) | full measurement writeup with event citations |
| [docs/staleness-analysis.md](docs/staleness-analysis.md) | quantitative stream/memory staleness analysis |
| [docs/spike-report.md](docs/spike-report.md) | run chronology and harness corrections |
| [src/](src/) and [fixtures/](fixtures/) | orchestration, guardrails, verification, deterministic fixture |
| [test/](test/) | node:test positive and negative controls |
| [reports/](reports/) | per-run and combined HTML reports |
| [SPEC.md](SPEC.md) | measurement and safety contract |

## Claims to evidence

| claim | exact evidence |
|---|---|
| run1 never observed a qualifying completed snapshot after 105.597 s | [run1 JSONL seq 28](evidence/spike-1797196689634-7389fcdf0275dae9.jsonl#L28); [run1 verdict `runningForkSnapshotWait`](evidence/spike-1797196689634-7389fcdf0275dae9.verdict.json#L93) |
| run1 running fork failed with HTTP 409 | [run1 JSONL seq 33](evidence/spike-1797196689634-7389fcdf0275dae9.jsonl#L33) |
| run2 fork succeeded with artifact-defined `forkableAfterMs` 38.8 s | [run2 verdict `runningFork`](evidence/spike-1797198491873-9abf8b2eb6e229d7.verdict.json#L179); [run2 JSONL seq 28](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L28), [seq 32](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L32), [seq 33](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L33), [seq 37](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L37) |
| runs 3-4 forked successfully with artifact timers 33.822 s and 30.850 s | [run3 verdict `runningFork`](evidence/spike-1797320547113-172e581a4bead0ed.verdict.json); [run4 verdict `runningFork`](evidence/spike-1797321278040-035b0c47660527f7.verdict.json); [run3 JSONL seq 28](evidence/spike-1797320547113-172e581a4bead0ed.jsonl#L28), [seq 36](evidence/spike-1797320547113-172e581a4bead0ed.jsonl#L36); [run4 JSONL seq 28](evidence/spike-1797321278040-035b0c47660527f7.jsonl#L28), [seq 37](evidence/spike-1797321278040-035b0c47660527f7.jsonl#L37) |
| pre-fork memory anchor was 3 records / 1.504 s | [run2 JSONL seq 30](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L30), [seq 47](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L47), [seq 48](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L48); [staleness derivation](docs/staleness-analysis.md#directly-measured-memory-alignment) |
| fork-created staleness was 24-25 stream records / 2.4-2.5 s, with newest surviving writes 2.581 s stream / 2.489 s memory old | [run2 JSONL seq 33](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L33), [seq 46](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L46), [seq 47](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L47); [cadence-bound derivation](docs/staleness-analysis.md#cadence-bound-alignment-at-lifecycle-boundaries) |
| effective stream cut was +7.088 s after snapshot attempt and 1.174 s before completion; post-snapshot marker was absent | [run2 JSONL seq 28](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L28), [seq 29](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L29), [seq 49](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L49); [timeline derivation](docs/staleness-analysis.md#timeline-anchors) |
| warm resume preserved memory/process state, seq 95→98, with same boot/IP evidence | [run2 JSONL seq 97](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L97), [seq 106](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L106), [seq 107](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L107), [seq 108](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L108); [run2 verdict `warmMemoryProof`](evidence/spike-1797198491873-9abf8b2eb6e229d7.verdict.json#L369) |
| cold resume restored disk but memory stayed frozen at seq 101 with new boot/IP evidence | [run2 JSONL seq 168](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L168), [seq 174](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L174), [seq 183](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L183), [seq 184](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L184), [seq 186](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L186); [run2 verdict `coldMemoryProof`](evidence/spike-1797198491873-9abf8b2eb6e229d7.verdict.json#L528) |
| stop snapshots were within 0.122-0.223 s of newest surviving stream writes | [stop timing analysis](docs/staleness-analysis.md#2-stop-snapshot-timing-and-contiguity); [run2 JSONL seq 59](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L59), [seq 83](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L83), [seq 109](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L109), [seq 187](evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl#L187) |
| plain-stop latency varied from 3.450 s to 16.289 s | [run1 verdict `plainStopMs`](evidence/spike-1797196689634-7389fcdf0275dae9.verdict.json#L119); [run2 verdict `plainStopMs`](evidence/spike-1797198491873-9abf8b2eb6e229d7.verdict.json#L234); [variance analysis](docs/staleness-analysis.md#4-lifecycle-timing-cadencevariance-n4-where-available) |
| event-log integrity is SHA-256 verifiable | [run1 manifest](evidence/spike-1797196689634-7389fcdf0275dae9.manifest.json); [run2 manifest](evidence/spike-1797198491873-9abf8b2eb6e229d7.manifest.json); [verification instructions](evidence/README.md#how-to-verify-claims-against-the-events) |

## Verify evidence integrity

Each published event log has a manifest containing its SHA-256 digest:

```bash
shasum -a 256 evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl
```

Compare the output with `sha256` in the matching manifest. Expected digests:

| run | events | evidence SHA-256 |
|---|---:|---|
| `spike-1797196689634-7389fcdf0275dae9` | 178 | `4850553d605a8e310853ebec6410dafbe66c8fa8f19ccbc5f79a6b3384f151d9` |
| `spike-1797198491873-9abf8b2eb6e229d7` | 204 | `8f41fdb282971f09f42f4d0b1687874f80a843bc8054cde50c2b9a280a8d2f34` |
| `spike-1797320547113-172e581a4bead0ed` | 203 | `de01cd51997108ba1e693d34e79333f6cc7e9d6c53d7781a73ae7b28392da6bd` |
| `spike-1797321278040-035b0c47660527f7` | 204 | `74a155ed44372ddf039f6abad8bd9e0d81e456dbefe30038f17cdae258d22387` |

The event logs are sanitized. IPs, account identifiers, hostnames, tokens, cookies, session material, local paths, and secret-shaped values are redacted or pseudonymized. IP and host pseudonyms preserve equality within a run, not across runs. Read [evidence/README.md](evidence/README.md) before interpreting identity evidence.

## Caveats

- The decisive fork outcomes are three successes and one failure. Lifecycle timing is generally n=4. These are descriptive four-point distributions only, not population distributions, percentiles, availability probabilities, or SLA measurements.
- Measurements used a trial account, small machines, one image/machine-size/workload combination, and one write intensity. The image digest/version was not captured.
- The platform was measured as a black box. Claims cover externally observable behavior in these runs, not internal implementation.
- Some timing comparisons mix sandbox-write timestamps with control-plane timestamps. Clock skew is not fully estimated.
- Fork-created stream staleness is cadence-bound inference, not exact per-record measurement. The direct memory anchor is exact for the compared records but not exactly the creation instant.
- Contiguous stream prefixes cannot distinguish a lossless stop snapshot from a truncated tail. Readiness probes and polling can also affect the measured system.

## Citation

```bibtex
@misc{sapalidis2026boatminutegap,
  author = {Sapalidis, Nikolas},
  title = {The Minute Gap Is Fork Availability, Not Data Staleness},
  year = {2026},
  url = {https://github.com/nikolas-sapa/boat-minute-gap},
  note = {Black-box measurement artifact for Boat sandbox fork, stop, and resume semantics}
}
```

## Independence and license

Independent measurement artifact; not affiliated with, sponsored by, or endorsed by Boat.dev.

No license file is currently distributed with this repository.
