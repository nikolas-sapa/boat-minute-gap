# Boat Minute Gap

Correctness-first measurement harness for Boat sandbox stop/resume/fork durability and readiness semantics.

Status: capped live spike complete. Verdict: GO for MVP with measurement corrections. See `docs/spike-report.md` and `data/processed/spike-summary.json`. No public posting or outreach.

## Quick start

```bash
npm install
npm test
npm run selftest
```

Live spike is intentionally gated. It requires prior `boat login`, explicit `--live`, and `MINUTE_GAP_ALLOW_LIVE=1`.

## Layout

- `fixtures/minute_gap_fixture.py` — deterministic fixture writer/verifier
- `src/` — orchestration, event logging, verification, CLI
- `test/` — node:test negative/positive controls
- `SPEC.md` — measurement and safety contract
- `data/raw/` — append-only JSONL output, gitignored
