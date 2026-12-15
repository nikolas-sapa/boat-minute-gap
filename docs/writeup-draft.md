# The Minute Gap Is Fork Availability, Not Data Staleness

*Evidence status at writing: 2 real measurement runs plus 2 preflight-refused non-runs. Citations like `[run2 seq 46]` refer to the preserved `seq` field in the sanitized event logs under `evidence/`.*

## The question

When you fork a running Boat sandbox, which writes are inside the copy?

Boat's fork primitive is attractive because it is simple: fork a sandbox and get another machine initialized from a snapshot. The documented background-snapshot cadence is roughly minute-scale. That raises the operational question behind this artifact: if a sandbox is writing continuously, is a fork a copy of the machine as it looked a few seconds ago, a copy of the machine as it looked a minute ago, or a machine whose processes somehow continue from the fork point?

The same question appears at stop and resume boundaries. Does a stopped snapshot include the final fsynced writes? Does resume restore only disk, or the process table and memory too? Does the answer change inside the warm-resume window?

If you are building agent infrastructure on sandbox primitives, these are not trivia questions. They decide whether a fork can be used for speculative fan-out, whether stop/resume can be treated as a durable checkpoint, whether a worker needs its own write-ahead log, and whether a control plane has to quiesce application state before calling the platform primitive.

I am writing this as a student builder using Boat as a black box, not as someone with access to its internals. That constraint is useful: everything below is evidence an application team can reproduce from outside the platform. I built a small correctness harness to measure those boundaries directly. It writes deterministic files, SQLite rows, link metadata, an mmap probe paired with a pwrite control, and two continuous write streams. Then it crosses each lifecycle boundary and verifies what came through. The harness treats negative controls as part of the measurement, not as test decoration.

## Headline answers

The evidence inverted the question I started with. In these two runs, the minute-scale effect appeared in **fork availability under write load**, not in the data staleness of a successful fork.

1. **A running sandbox was not always forkable.** In run1, after 34 polls over 105.6 s, the harness never observed a qualifying completed background snapshot. The fork then failed with HTTP 409: "Fork needs a completed snapshot." `[run1 seq 28, 33]` In run2, under the same continuous-writer workload, a snapshot was observed and the fork succeeded on the first attempt. The artifact-defined `forkableAfterMs` was 38.8 s. `[run2 seq 28, 32, 33, 37]` This is one failure and one success, not a distribution.

2. **When the running fork succeeded, its data staleness was seconds-scale.** The clean direct memory anchor is source memory seq 63 versus fork memory seq 60: 3 records, or 1.504 s of embedded write time. `[run2 seq 30, 47, 48]` At the fork-created boundary, cadence-bound inference puts memory staleness at 4 records or 2.0 s nominal, and stream staleness at 24-25 records or 2.4-2.5 s nominal. The newest surviving stream and memory writes were 2.581 s and 2.489 s old at that boundary. `[run2 seq 33, 46, 47]`

3. **Stop snapshots were much fresher than the background snapshot in these artifacts.** Across both first-stop comparisons, the newest surviving stream write was 0.223 s and 0.142 s before the control-plane snapshot attempt. Across both second-stop comparisons, the same gap was 0.161 s and 0.179 s. The surviving streams were contiguous prefixes with zero payload mismatches. Tail loss is still not proved or excluded, because a contiguous prefix cannot distinguish a lossless snapshot from a truncated tail.

4. **Warm resume preserved running processes. Cold resume and forks did not.** In corrected run2, the memory-proof process advanced from seq 95 to 98 across two post-warm-resume samples, while the verifier observed the same boot ID as the source. `[run2 seq 23, 106, 107, 108]` After cold resume it stayed frozen at seq 101 across two samples and the verifier observed a different boot ID. `[run2 seq 23, 183, 184, 186]` Inside the running fork it stayed frozen at seq 60. `[run2 seq 47, 48]` Across both runs, the verifier-observed current boot ID stayed unchanged on warm resume and changed on cold resume. `[run1 seq 23, 84, 161; run2 seq 23, 108, 186]` Operationally, warm resume crossed with memory and processes; cold resume and forks were disk-only.

5. **Lifecycle timings were uneven where the platform had work to do.** Create-to-ready was 1009 ms in run1 and 952 ms in run2. Warm resume was 597 ms and 531 ms. Cold resume was 3325 ms and 3330 ms. Plain stop was the outlier: 16.3 s in run1 versus 3.45 s in run2. With n=2, that is a variance warning, not a causal explanation.

Those are the narrow results. Everything else in this post exists to show how they were measured and where they can break.

## Method

### Fixture and write workload

The fixture is a Python standard-library program that writes a deterministic tree and then verifies it against a manifest. The positive fixture covers:

- fixed-seed binary and text files, including a file written with `fsync`
- SQLite row continuity plus `PRAGMA integrity_check`
- executable mode bits
- a symlink and a hardlink pair, with inode identity required for the hardlink check
- a deleted path that must remain absent
- `/tmp` and `.boatignore` exclusion controls
- an mmap-written generation image paired against a pwrite-plus-fsync control image
- readback-verified append-only streams with sequence numbers, wall timestamps, monotonic timestamps, boot IDs, and payload hashes

The continuous writers are the important part for staleness. The stream writer appends a record every 100 ms nominal, about 10 Hz. The memory-proof writer appends every 500 ms nominal, about 2 Hz. Both write, fsync, and read back the exact bytes before sleeping. The timestamp is assigned before the write/fsync/readback sequence, so it is a record-write timestamp, not proof of the later durable-completion instant.

The memory-proof process has one useful property: nothing in the image restarts it. If it keeps writing after a boundary, something preserved the running process. If it does not, the restored machine is operationally disk-only for that process.

The measured arms were:

- fresh create and first command
- running-source fork under continuous writers
- fork of the plain-stopped source
- warm resume, followed by verification before the cold window
- cold resume after a 10.2 minute stop window
- exact-stop comparison arm, using a separate source and no continuous stream writer

Every lifecycle command, verification, summary, negative-control result, cost observation, and cleanup action went into an append-only JSONL event stream.

### Negative controls

A measurement that cannot fail is not a measurement. The harness carries controls at several levels:

- a one-byte tamper in a deterministic file must exit nonzero with `hash_mismatch`
- a false manifest hash must exit nonzero with `hash_mismatch`
- restored-mode verification on an un-restored source must fail only because the `/tmp` and `.boatignore` exclusion controls are still present
- stream records must be ordered and carry expected payload hashes
- a deliberately slow readiness probe must measure slower than the fast command probe
- in the running-fork arm, a marker file written after the observed background snapshot must be absent from the fork

In run2 those controls behaved as required. The local negative controls pass at `[run2 seq 3-7]`; the deliberately slow readiness probe measured 964 ms versus 191 ms for the fast command at `[run2 seq 19, 20]`; the post-snapshot marker was written at `[run2 seq 29]` and was absent from the fork at `[run2 seq 49]`. That absence is important: it shows the harness could distinguish snapshot contents from later source writes in this sample.

### The confounded discriminator, honestly

The first memory-survival method was wrong.

It compared a pre-stop memory-proof sequence number with a post-resume sequence number. That sounds reasonable until you notice the missing interval: the writer keeps appending after the pre-stop baseline, and those later writes can enter the final stop snapshot. Sequence advancement across the boundary can therefore measure snapshot freshness rather than process survival.

Run1 exposed the trap. Its cold memory-proof baseline was seq 222 and the cold-resume sample was seq 224. Under the old method that looked like memory surviving cold resume. The timestamps contradicted the interpretation: the newest write in the cold sample was before the second-stop snapshot attempt, so those two additional records were captured in disk state before the stop completed. They were not written by a process running after resume. `[run1 seq 86, 159]`

After the correction, run1's timestamps still point in the same direction as run2, but more weakly: the warm sample's newest write was 1.131 s after harness-observed warm-ready, while the cold sample's newest write was 618.783 s before cold-ready. `[run1 seq 74, 83, 150, 159]` Those are single-sample cross-clock inferences, so run2's double-sample design is the cleaner evidence.

The corrected method double-samples after the boundary. Take one memory summary, wait, take another. If the sequence advances while the machine is running after the boundary, the process survived. If it does not, there is no evidence that process state survived. Run2 used that method: warm resume advanced 95 to 98, cold resume stayed 101 to 101, and the running fork stayed 60 to 60. `[run2 seq 106, 107, 183, 184, 47, 48]`

This is the measurement lesson I would keep even if every platform number changes on repetition: compare like with like, and sample moving systems while they are moving.

### Harness hardening after audit

The audit found a false-pass hole in verification parsing. The original assessment trusted a parsed object with `ok: true` too broadly. A bare command envelope containing only `{"ok":true}` could be treated as a verification pass even though it had no fixture mode and no result rows. That is exactly the kind of failure a correctness harness cannot afford.

The verifier now fails closed unless the output is a fixture report with a mode and a non-empty `results` array. The regression test asserts that a real fixture report passes after exec-envelope unwrapping and that a bare `ok` envelope never verifies. The same hardening pass also tightened command redaction, final-line CLI JSON parsing, fork-ID disambiguation, signal-triggered cleanup, path traversal handling, and CSV formula escaping.

I am including this because the artifact's claims depend on harness integrity. The corrected run happened before the audit hardening, but the verification outputs relied on full fixture reports with row-level results, and the current parser is stricter than the one that produced them.

## Results

### Survival matrix

This matrix uses corrected run2 unless noted. "Positive fixture" means the deterministic files, hashes, modes, links, SQLite checks, deletion expectations, and mmap/control generation comparison passed under the arm's verification policy.

| boundary | positive disk fixture | stream state | memory/process state | `/tmp` + ignored controls | snapshot-cut control |
|---|---|---|---|---|---|
| warm resume | pass, effective | contiguous, includes post-resume writes | preserved: seq 95 to 98, same verifier-observed boot ID | present, consistent with same-machine warm restore | n/a |
| cold resume | pass | contiguous prefix through seq 504 | not preserved: frozen at seq 101, different verifier-observed boot ID | absent | n/a |
| running fork | pass | contiguous prefix through seq 299 | not preserved: frozen at seq 60 | absent | post-snapshot marker absent |
| fork of plain-stopped source | pass | contiguous prefix through seq 455 | not probed | absent | n/a |
| fork of exact-stopped comparison | pass | no continuous writer by arm design | not probed | absent | n/a |

Evidence anchors: warm `[run2 seq 106-109]`, cold `[run2 seq 183, 184, 186, 187]`, running fork `[run2 seq 45-49]`, plain stopped fork `[run2 seq 82, 83]`, exact stopped fork `[run2 seq 151, 152]`.

The warm row needs careful reading. Its raw verifier report had two `unexpected_present` failures because `/tmp/minute-gap-control.bin` and `boatignored/ignored-output.bin` survived. That is not counted as corruption in the effective result because the same arm had independent same-machine evidence: the memory-proof process continued, the current boot ID stayed the same, the control plane reported hydration, and the egress IP was unchanged. `[run2 seq 23, 61, 99, 106, 107, 108]` Warm retention of those paths is documented warm-window behavior, not a snapshot-semantics bug.

The stream rows also need care. A warm-resume stream summary is contiguous, but it includes appends written after the process resumed. It proves sequence continuation, not lossless stop-snapshot capture. Cold-resume and stopped-fork summaries are cleaner disk-artifact evidence because the writer does not continue there.

### Running-fork staleness

Run2 timeline anchors:

| anchor | value | citation |
|---|---:|---|
| stream writer nominal cadence | 100 ms, about 10 Hz | `[run2 seq 25]` |
| memory-proof nominal cadence | 500 ms, about 2 Hz | `[run2 seq 26]` |
| background snapshot attempt | 2026-12-13T21:48:41.275Z | `[run2 seq 28]` |
| background snapshot completed | 2026-12-13T21:48:49.537Z, 8.262 s after attempt | `[run2 seq 28]` |
| pre-fork source memory summary | seq 63, last write 2026-12-13T21:48:49.959Z | `[run2 seq 30]` |
| fork requested / accepted / ready | 21:48:50.686Z / 21:48:50.944Z / 21:48:53.235Z | `[run2 seq 32, 33, 37]` |
| fork stream summary | seq 0 through 299, contiguous, newest write 21:48:48.362Z | `[run2 seq 46]` |
| fork memory samples | seq 60 then seq 60, newest write 21:48:48.455Z | `[run2 seq 47, 48]` |

The direct memory measurement is precise about what it compares. At the pre-fork source memory summary, source memory had reached seq 63 while the fork later contained through seq 60. That is 3 records. Their embedded write timestamps differ by 1.504 s. Both timestamps came from the same memory-proof process on the source clock. This is exact for that pair of records, but it is not exactly the fork-creation instant.

At fork creation, the source had advanced further. Since the artifacts do not include a pre-fork source stream summary or per-record rows, the creation-boundary numbers are cadence bounds rather than direct sequence observations. The bounds use the surviving fork summaries and later source summaries as brackets `[run2 seq 46, 47, 59, 60]`, then align them with lifecycle timestamps `[run2 seq 28, 30, 32, 33, 37]`:

| boundary | memory records missing from fork | stream records missing from fork | newest surviving write age, memory / stream |
|---|---:|---:|---:|
| snapshot completed, control-plane timestamp | 2 records, 1.0 s nominal | 10-11 records, 1.0-1.1 s nominal | 1.082 s / 1.174 s |
| pre-fork memory-summary command | 3 records, 1.5 s nominal | 19-20 records, 1.9-2.0 s nominal | 1.973 s / 2.065 s |
| fork requested | 4 records, 2.0 s nominal | 21-23 records, 2.1-2.3 s nominal | 2.231 s / 2.323 s |
| fork created/accepted | 4 records, 2.0 s nominal | 24-25 records, 2.4-2.5 s nominal | 2.489 s / 2.581 s |
| fork ready | 9 records, 4.5 s nominal | 47-48 records, 4.7-4.8 s nominal | 4.780 s / 4.872 s |

The newest surviving stream write was 7.088 s after the reported snapshot attempt and 1.174 s before reported completion. For memory the same placement was 7.180 s after attempt and 1.082 s before completion. In this sample, the effective data cut fell inside the 8.262 s snapshot window, closer to completion than to attempt. The newest memory write was 0.093 s newer than the newest stream write, but the different 100 ms and 500 ms cadence phases mean that small offset is not evidence for or against a file-atomic cut. All of these placements use sandbox write timestamps and control-plane timestamps on different machines, so they are clock-skew heuristics rather than proof of internal snapshot ordering.

The control behaved correctly: the post-snapshot marker written after observed completion did not exist in the fork. `[run2 seq 29, 49]` The memory-proof process did not resume inside the fork: two samples 1.869 s apart both ended at seq 60. `[run2 seq 47, 48]`

Run1 is the contrast. It never reached this measurement because no qualifying completed background snapshot appeared after 105.597 s of polling, and the fork failed with HTTP 409. `[run1 seq 28, 33]` The minute-scale observation in this pair is therefore availability of a forkable snapshot under the write workload, not minute-scale staleness in the successful fork.

### Stop snapshots and write survival

The stream file is append-only, so `first_seq=0` is not evidence of freshness. The useful comparison is pre-stop last sequence versus post-stop last sequence, plus the timestamp of the newest surviving write.

| run and boundary | pre-stop last seq | post-stop last seq | delta | newest surviving write before snapshot attempt | citations |
|---|---:|---:|---:|---:|---|
| run1, first plain stop to stopped fork | 1058 | 1078 | +20 records / 2.095 s | 0.223 s | `[run1 seq 36, 60]` |
| run2, first plain stop to stopped fork | 443 | 455 | +12 records / 1.217 s | 0.142 s | `[run2 seq 59, 83]` |
| run1, second plain stop to cold resume | 1099 | 1110 | +11 records / 1.119 s | 0.161 s | `[run1 seq 85, 162]` |
| run2, second plain stop to cold resume | 493 | 504 | +11 records / 1.117 s | 0.179 s | `[run2 seq 109, 187]` |

Every post-stop stream summary in these comparisons was contiguous and had zero payload mismatches. Writes after the pre-stop measurement entered the stop snapshot. The control-plane stop request also preceded the newest surviving stream writes in all four comparisons, which means capture continued after the stop request in these artifacts. That ordering has the same cross-clock caveat.

For the second stop there is no separate `pre-cold-stop` stream-summary event. The pre-stop baseline in the table is the warm-resume stream summary captured immediately before that stop. The memory-proof arm does have a separate pre-cold memory summary.

The memory-proof file gives a second view of the second stop:

| run | pre-cold memory seq | cold final memory seq | delta | newest write before snapshot attempt | citations |
|---|---:|---:|---:|---:|---|
| run1 | 222 | 224 | +2 records / 1.004 s | 0.289 s | `[run1 seq 86, 159]` |
| run2 | 100 | 101 | +1 record / 0.501 s | 0.535 s | `[run2 seq 110, 183]` |

None of this proves losslessness at the freeze point. The artifacts contain contiguous prefixes, not independent knowledge of every write that should have existed at the instant of freeze. Under a zero-overhead cadence lower bound, at most 2 additional stream records could fit before the run1 first-stop attempt and at most 1 before each of the other three stop attempts. For memory, run1 had no room for another nominal write before the second-stop attempt under the same assumptions, while run2 had room for at most 1. These are bounds on possible tail loss, not observed missing records. Conversely, the artifacts cannot prove that any particular tail record was lost.

### Lifecycle timings

CLI-observed lifecycle timings, one sample per run:

| metric | run1 | run2 | reading |
|---|---:|---:|---|
| create to ready | 1009 ms | 952 ms | 57 ms spread across n=2 |
| plain stop to stopped | 16.289 s | 3.450 s | high variance: 12.839 s spread |
| warm resume to ready | 597 ms | 531 ms | 65 ms spread across n=2 |
| cold resume to ready | 3325 ms | 3330 ms | 5 ms spread across n=2 |
| running fork availability/timer | no successful value; snapshot wait timed out at 105.597 s | 38.830 s artifact timer | one failure, one success |

Lifecycle anchors are create `[run1 seq 16; run2 seq 16]`, first plain stop `[run1 seq 44; run2 seq 67]`, warm resume `[run1 seq 74; run2 seq 97]`, and cold resume `[run1 seq 150; run2 seq 174]`. Cold-resume-ready latency excludes the intentional cold wait before resume: 612.005 s in run1 and 612.004 s in run2. `[run1 seq 144; run2 seq 168]` The raw second-stop `stopped` events, not promoted as separate verdict measurements, were 3.454 s in run1 and 1.872 s in run2. `[run1 seq 93; run2 seq 117]`

The 38.830 s `forkableAfterMs` is not pure fork API latency. It is arm-completion timing: it starts before snapshot waiting and includes the subsequent fork creation/readiness and verification sequence. Raw lifecycle events in run2 show fork request to accepted in 0.258 s, accepted to ready in 2.291 s, and request to ready in 2.549 s. `[run2 seq 32, 33, 37]`

Instrument note: the published first-stop `plainStopMs` values are polling-observation upper bounds because the harness measures until a later info poll observes `stopped`/`archived`. The corresponding control-plane `requestedAt→stoppedAt` intervals were 15.071 s in run1 and 2.690 s in run2. These are instrumentation context, not replacement CLI-observed measurements.

Plain stop is the number to plan around cautiously. The 16.3 s versus 3.45 s spread co-occurs with first-stop snapshot attempt-to-completion durations of 13.499 s versus 2.078 s. With only two runs, that is associational. It is still enough that I would not put a plain stop on a latency-critical synchronous path without a platform-independent timeout and retry design.

## Caveats

These caveats are part of the result:

1. **n is very small.** Successful running-fork evidence is n=1. Running-fork failure evidence is n=1. Lifecycle timing is n=2 where both runs completed the arm. Nothing here is a distribution, percentile, or SLA measurement.

2. **The repetition campaign is pending, not completed.** As of writing there are 2 real measurement runs and 2 preflight-refused non-runs. The refused runs consumed zero starts and zero compute because the compute-headroom guardrail stopped before mutation. They are evidence that the budget gate works, not measurement data.

3. **Scope is narrow.** Trial-account `small` machines, one image configuration per run (the CLI default; the artifact does not record an image digest), no multi-region sampling, one workload shape, and continuous writers. No claim generalizes to other machine sizes, images, regions, or write patterns.

4. **The workload is deliberately write-heavy.** Continuous fsyncing writers at 10 Hz and 2 Hz are a stress case for snapshot semantics. Whether that is representative depends on the application; the point here is to make staleness measurable, not to imitate a median workload.

5. **Cross-machine time comparisons are heuristic.** Sandbox `wall_ns` timestamps and control-plane or harness ISO timestamps appear close, but the artifacts do not quantify clock skew. Any statement comparing them, including the exact placement of the snapshot cut, is operational evidence rather than clock-ordering proof.

6. **The direct memory anchor is not exactly fork creation.** The 3-record, 1.504 s measurement compares source seq 63 at the pre-fork memory summary with fork seq 60. At the later fork-created boundary, cadence-bound memory staleness is 4 records or 2.0 s nominal.

7. **Exact stream staleness at fork creation is not measured.** There is no pre-fork source stream summary, and the raw events retain summaries rather than per-record stream rows. The stream gaps at creation are cadence-bound intervals inferred from bracketing summaries.

8. **No write-age distribution exists.** The artifacts retain only newest-record summary timestamps, not enough per-record data for a histogram, percentile, survival curve, or full write-age distribution.

9. **Contiguous does not mean lossless.** Contiguity rules out holes inside the surviving prefix. It does not tell whether writes at the tail were omitted. Positive next-write margins show possible missing writes only under a cadence lower bound.

10. **Record timestamps precede durability completion.** The fixture assigns `wall_ns` before write, fsync, and readback. A record timestamp is therefore earlier than the earliest moment at which that record was known durable.

11. **Warm-resume exclusion retention is expected behavior.** `/tmp` and `.boatignore` contents surviving warm resume are consistent with same-machine restoration in the documented warm window. They are evidence about machine identity, not proof that exclusions made it into a snapshot.

12. **Same-IP evidence is correlational.** A matching egress IP can happen for reasons other than machine identity. Across both runs the stronger identity evidence is the verifier-observed current boot ID; in run2 process continuation adds direct memory evidence. The inverse is also limited: a different IP does not by itself prove a different machine.

13. **Boot IDs inside file history are insufficient.** The memory-proof file's `boot_ids` array records which boots wrote to that file. In cold resume it can contain only the source boot ID precisely because no process wrote again. The decisive boot evidence is the verifier reading the current boot ID after the boundary.

14. **The direct fork memory measurement is the running fork.** Stopped forks are separate machines by construction, and the harness does not probe memory continuation inside them because nothing restarts the writer there. The strong process-survival claim is therefore about the successful running fork, warm resume, and cold resume, not an independent memory measurement inside every stopped fork.

15. **The mmap probe has a page-cache caveat.** It compares an mmap-written generation image with a pwrite-plus-fsync control. Passing means the snapshot preserved the page-cache-coherent state of that pair in this workload. It is not a full proof of disk durability semantics for every mmap and msync pattern.

16. **Readiness probes contaminate the thing they measure.** The fixed-order suite reads a file byte before checksum, Docker, and systemd probes. Earlier reads can hydrate data or warm caches used by later probes. There is no no-probe baseline here.

17. **The exact-stop comparison does not measure stream staleness.** That arm uses a separate source and does not start the continuous writers. It verifies positive fixture survival across an exact-stop fork, nothing more.

18. **Probe and measurement actions can affect availability.** Polling snapshots, writing markers, reading summaries, and forking all interact with the system under test. The event log preserves ordering so these effects can be audited, but they are not zero-cost.

19. **Run1 and run2 disagree where reality may be variable.** The largest disagreements are fork availability, plain-stop latency, and snapshot completion duration. I present both rather than averaging away the variance.

## Reproducibility

### Companion artifacts

- `evidence/spike-1797196689634-7389fcdf0275dae9.jsonl` and `.manifest.json`: sanitized run1 event log, 178 events
- `evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl` and `.manifest.json`: sanitized run2 event log, 204 events
- Sanitized verdict companions (`evidence/*.verdict.json`) are documented in `evidence/README.md`; they are the publication-safe counterparts of the run verdict JSON files
- `reports/minute-gap-visuals.html`: companion visual artifact with lifecycle ladder, survival matrix, stream continuity strip, and snapshot timing diagram
- `reports/spike-1797196689634-7389fcdf0275dae9.html` and `reports/spike-1797198491873-9abf8b2eb6e229d7.html`: per-run HTML reports
- `docs/staleness-analysis.md`: quantitative analysis used for this post
- `docs/spike-report.md`: run chronology and harness corrections

The sanitized evidence manifests publish SHA-256 digests:

| run | events | evidence SHA-256 |
|---|---:|---|
| `spike-1797196689634-7389fcdf0275dae9` | 178 | `4850553d605a8e310853ebec6410dafbe66c8fa8f19ccbc5f79a6b3384f151d9` |
| `spike-1797198491873-9abf8b2eb6e229d7` | 204 | `8f41fdb282971f09f42f4d0b1687874f80a843bc8054cde50c2b9a280a8d2f34` |

Verify one locally with:

```bash
shasum -a 256 evidence/spike-1797198491873-9abf8b2eb6e229d7.jsonl
```

Then compare the printed digest with the `sha256` field in `evidence/spike-1797198491873-9abf8b2eb6e229d7.manifest.json`. The evidence README documents the redaction and pseudonym scheme. IP pseudonyms preserve equality within a run without preserving network ownership or location.

### Commands

Requirements: Node 24 or newer, npm, and `python3.14` on PATH for the local fixture controls. The sandbox fixture itself uses only the Python standard library.

```bash
git clone <repo-url> boat-minute-gap
cd boat-minute-gap
npm install
npm test
npm run typecheck
npm run selftest
```

Dry-run the orchestrator without mutating Boat resources:

```bash
node src/cli.ts spike
```

Run the live measurement only after `boat login`, and only if you accept the starts/compute budget:

```bash
MINUTE_GAP_ALLOW_LIVE=1 node src/cli.ts spike --live
```

The live harness refuses to mutate anything unless preflight passes: authenticated limits readable, zero active sandboxes, starts headroom, compute headroom, no more than two concurrent sandboxes, and TTL caps. Live mode requires both `--live` and `MINUTE_GAP_ALLOW_LIVE=1`.

Generate the per-run report and combined visuals from verdict JSON:

```bash
node src/cli.ts report data/verdicts/spike-1797198491873-9abf8b2eb6e229d7.json
node src/cli.ts visuals \
  data/verdicts/spike-1797196689634-7389fcdf0275dae9.json \
  data/verdicts/spike-1797198491873-9abf8b2eb6e229d7.json
```

### Cost accounting

The usage API reports billable small-machine seconds with the small-type multiplier already applied.

| run | harness starts | account starts.day delta | billable seconds | usage cost |
|---|---:|---:|---:|---:|
| run1, `spike-1797196689634-7389fcdf0275dae9` | 6 | 6 | 65 | $0.00065 |
| run2, `spike-1797198491873-9abf8b2eb6e229d7` | 7 | 6 | 38 | $0.00038 |
| 2 preflight-refused non-runs | 0 | 0 | 0 | $0 |

The corrected full measurement cost about $0.0004. Run1 cost more because the source stayed active through the failed 105.6 s running-fork wait. Cost depends on runtime duration, which in this design includes snapshot waits; it is not a fixed property of the harness. Both measurement runs finished with `cleanupOk=true` and zero owned active sandboxes afterward. `[run1 seq 172, 178; run2 seq 197, 204]`

The harness-start and account-start columns are both shown because they are different measurements. The artifact preserves the run2 7 versus 6 difference rather than reconciling it after the fact.

## What this means for builders

1. **Do not treat a running fork as a running-state capture primitive.** In the successful sample it was a disk-only copy with seconds-scale staleness. If your agent state lives in process memory, sockets, or local task queues, checkpoint it explicitly before forking.

2. **Do not assume a running sandbox is forkable on demand.** One run waited 105.6 s without observing a qualifying completed snapshot, then received HTTP 409. Treat fork as an availability-dependent operation: retry, bound the wait, and design a fallback such as stop-plus-fork or application-level restore.

3. **Use application-level commit markers.** The platform snapshot does not know which write represents a consistent application state. Even if bytes are present, they may not form the transactional boundary your agent expects. Write a commit record after quiescing the application, then treat everything after it as recovery input.

4. **Plan for stop-time variance.** Plain stop took 16.3 s in run1 and 3.45 s in run2. Until a repetition campaign produces a distribution, do not plan around a single point estimate. Keep stop off latency-critical synchronous paths where possible, and surface it as an asynchronous operation with its own timeout behavior.

5. **Treat warm resume as machine resumption, not clean restoration.** Warm resume preserved the process, boot identity, `/tmp`, and ignored files in this evidence. That is useful if you want fast continuation. It is wrong if your mental model is "fresh machine from disk snapshot." Cold resume after the warm window was the disk-only behavior in these runs.

6. **Verify readiness after `ready`.** `ready` is a lifecycle signal, not proof that your files, Docker, systemd, or application are usable in the way your control plane needs. Probe in a fixed order if you want comparable measurements, and remember that probes can hydrate the state they measure.

## Limitations and future work

The next measurement is repetition, not prose. The useful campaign is many runs across calendar time, with the same fixture, so fork availability, snapshot delay, stop duration, and staleness can be reported as distributions rather than paired anecdotes. That campaign is currently pending: two attempted runs were refused by compute preflight before any mutation (`spike-1797196627486-a02185bbea180eab` and `spike-1797236158512-0b32349742d84d05`), and I am not going to route around the budget gate that makes the experiment safe.

Specific missing measurements:

- per-record write-age survival distributions, requiring retained per-record rows or an independent oracle
- exact stream alignment at fork creation, requiring a pre-fork source stream summary
- tail-loss discrimination at stop boundaries, requiring writes that can prove whether a freeze-time record existed and survived
- clock-skew estimation between sandbox timestamps and control-plane timestamps
- no-probe and single-probe readiness baselines to separate hydration from initial readiness
- image digest/version capture, then multiple images, machine sizes, regions, and write intensities
- repeated exact-stop comparisons with continuous writers
- enough samples to separate ordinary background-snapshot cadence from write-load-dependent unavailability

The narrow claim I would publish today is this: in two small-machine trial runs under continuous fsynced writes, the minute-scale problem showed up as fork availability, while the one successful running fork was stale by seconds, not minutes. Warm resume preserved running processes; cold resume and forks did not. The evidence is strong enough to change how I design against the primitives, and not strong enough to generalize as a platform-wide performance claim.
