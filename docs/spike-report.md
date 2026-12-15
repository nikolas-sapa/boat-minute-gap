# Minute Gap spike report — 2026-12-13

## Verdict

**GO for MVP implementation.** The fixture, remote execution path, fork verification path, cleanup path, and negative controls work. The first live runs also exposed exactly the kind of measurement trap the artifact is designed to surface: warm resume survival cannot yet be interpreted as snapshot semantics.

## Resources and cleanup

- Planned mutation starts initiated during debugging/spike: approximately 9 create/resume/fork starts.
- Account-level `starts.day.used` after runs: 18. This includes pre-existing account activity, so it is not clean attribution.
- `trialComputeUsedSeconds`: 319 of 90000 seconds (0.354%).
- Spike-attributable delta from first authenticated reading: 277 seconds (0.308% of trial cap).
- Final `activeSandboxes`: 0.
- All sandboxes created by the spike were stopped and deleted.

## Successful measurements

Run provenance: private unpublished raw log `data/raw/live-1797167039562.jsonl`. This debugging log is not part of the public evidence bundle; readers should use the published sanitized measurement logs under `evidence/*.jsonl` instead.

| Measurement | Result |
|---|---:|
| sandbox create | 987 ms CLI-observed |
| fixture upload | 2377 ms |
| source fixture verification | pass |
| running-source fork | 297 ms CLI-observed |
| running-source fork verification | pass |
| resume accepted/ready path | 698 ms CLI-observed |
| stopped-source fork | 464 ms CLI-observed |
| stopped-source fork verification | pass |
| tamper negative control | correct failure, exit 1, `hash_mismatch` |

Interpretation boundary: these are single-run CLI-observed timings, not distributions.

## Important anomaly, not yet a claim

In the focused exact-stop/warm-resume probe (private unpublished raw provenance: `data/raw/focus-1797167249.jsonl`), the resumed sandbox failed only these two restored-mode exclusion checks:

- `boatignored/ignored-output.bin` was present
- `/tmp/minute-gap-control.bin` was present

All positive fixture files passed.

This **cannot yet be called a docs violation** because the resume happened within the warm-resume window. Boat documents that resume within about 10 minutes may return the same machine with memory/process state. Warm survival of `/tmp` or ignored files may reflect same-machine restoration rather than snapshot content. This is now a core hypothesis for the MVP, not a published finding.

## Negative results and harness defects found

1. Initial CLI invocation ordering was wrong: `boat exec` treats trailing flags as part of the remote command. Fixed by placing CLI options before the sandbox id/command.
2. Immediate running-source fork failed when no background snapshot was old enough/available. Fixed by waiting 75 seconds before forking.
3. The first stopped-state poll matched the word `stopped` too broadly. Fixed by matching explicit JSON state fields.
4. The manual emergency script logged truncated stdout. The robust TypeScript orchestrator now stores fuller structured output.
5. The first fixture verifier did not yet analyze timestamped stream survival. The fixture now has hashed stream records and a stream-summary mode.

## Current implementation state

The TypeScript orchestrator in `src/spike.ts` now implements the real spike architecture:

- explicit live gate
- preflight limits/budget checks
- active sandbox reconciliation
- labeled resource cleanup
- running and stopped fork arms
- warm/cold resume structure
- readiness probes
- stream survival parsing
- negative controls
- redacted raw JSONL events
- processed artifacts and verdicts

The manual `spec/spikes/reference/live-spike-manual.mjs` was the emergency reference implementation used to prove the live path. It should not be treated as the canonical harness.

## Go/no-go for next phase

GO, with required corrections before campaign data is trusted:

1. Use `src/spike.ts`, not the manual script.
2. Add or verify memory-only markers for warm-vs-cold discrimination.
3. Classify `/tmp`/`.boatignore` survival by warm, cold, fork-running, and fork-stopped arms before interpreting.
4. Treat current latency numbers as smoke-test timings only.
5. Do not publish or contact Boat.


## Orchestrated MVP run — spike-1797196689634-7389fcdf0275dae9

First full `src/spike.ts` live run completed with `ok=true`, zero harness errors, all resources deleted, and account `activeSandboxes=0` afterward. It used 6 starts and 65 billable small-machine seconds (about $0.00065 before plan accounting). Private unpublished provenance: raw evidence `data/raw/spike-1797196689634-7389fcdf0275dae9.jsonl`; verdict `data/verdicts/spike-1797196689634-7389fcdf0275dae9.json`. Public evidence: `evidence/spike-1797196689634-7389fcdf0275dae9.jsonl` and `evidence/spike-1797196689634-7389fcdf0275dae9.verdict.json`.

Key single-run observations, not distributions:

- create -> CLI ready: 1009 ms; first command: 198 ms.
- plain stop: 16.3 s.
- plain-stopped-source fork: positive fixture verification passed; stream was contiguous with 1079/1079 valid records.
- exact-stopped-source comparison fork: positive fixture verification passed.
- warm resume ready: 597 ms; first command 185 ms. `/tmp` and `.boatignore` controls survived, and IP evidence stayed identical. This supports same-machine warm restore, not snapshot-content semantics.
- cold resume after the 10.2 minute arm: ready 3325 ms; first command 444 ms. `/tmp` and `.boatignore` controls were absent and the restored fixture passed.
- Docker responded and systemd reported `running` in fixed-order readiness probes. These probes are contamination-prone and not a no-probe baseline.
- running-source fork could not be measured: after 105.6 s with continuous fsynced stream/memory writers, Boat still reported no completed snapshot and fork failed with `fork_failed` / HTTP 409. This is workload-dependent single-run observation, not a general platform claim.

Important measurement correction: memory-proof sequence advancement alone is not valid warm/cold memory evidence because the memory writer can continue writing after the pre-stop baseline and before the final stop snapshot. Future runs must compare final-stopped-snapshot state and post-resume record wall timestamps before claiming process survival. The current run memory-proof result is inconclusive.

Fixture correction implemented after this run: mmap probing now uses aligned generation images in an mmap-written file and a pwrite+fsync control file. A forced generation-skew negative control fails locally with `mmap_control_skew`; aligned rewrites pass.

## Corrected run 2 — spike-1797198491873-9abf8b2eb6e229d7 (complete)

ok=true, 0 harness errors, cleanupOk=true. Starts 7 (account day delta 6), 38 billable small-machine seconds, ~$0.00038. All five sandboxes deleted.

### Memory/process survival — direct evidence, corrected discriminator

- **Warm resume (531 ms): memory-proof process alive.** Post-resume double-sample advanced seq 95→98. Same boot ID, same egress IP, warmHydrated=true. Disk + running processes both survive warm stop/resume.
- **Cold resume after 612 s (3330 ms): memory-proof process dead.** Double-sample frozen at seq 101. Egress IP changed, coldHydrated=false. Disk state fully intact: verification reportedOk=true with zero failures, stream contiguous 505/505 records, exclusion controls absent as documented.

### Running fork under continuous writers

- Background snapshot observed ~31 s after write cutoff; fork succeeded on attempt 1, forkableAfterMs 38.8 s. Run-1 failure (no snapshot after 105 s) was timing/cadence, not systematic starvation. n=1 each way; distribution needed.
- **Post-snapshot marker control: absent from fork (markerExistsInFork=false).** Validates the harness: fork contents reflect the snapshot point, post-snapshot writes correctly excluded.
- Fork memory-proof file frozen at seq 60 vs source seq 63 at fork time; process does not continue in fork. Forks are disk-only. Quantified staleness ~1.5-2 s of writer cadence in this single sample; exact alignment pending per-record timestamp analysis.

### Lifecycle timings (single-run)

- create → ready 952 ms; plain stop 3.45 s (vs 16.3 s in run 1 — high variance); warm resume 531 ms; cold resume 3330 ms.

### Caveats unchanged

n=1 throughout. Same-IP evidence correlational. Snapshot timestamp comparison is an operational heuristic, not cross-machine ordering proof. mmap probe tests page-cache-coherent snapshot behavior, not disk durability.

HTML report: reports/spike-1797198491873-9abf8b2eb6e229d7.html
