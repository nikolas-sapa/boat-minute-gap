# Boat Minute Gap — Codex Standards

## Stack
- Runtime: Node 26+, TypeScript erasable syntax, npm only
- Sandbox fixture: Python 3 stdlib only
- Tests: node:test
- Data: append-only JSONL raw events + CSV summaries

## Project rules
- Never print or commit Boat tokens, session files, cookies, or secrets.
- Never mutate/delete sandbox state outside the explicit experiment lifecycle.
- Local file deletions use macOS Trash only.
- Live Boat commands are disabled unless `--live` is passed and auth/budget checks pass.
- Every run must emit raw JSONL events and a machine-readable verdict.
- Negative controls must fail before any live measurement is trusted.
- Claims stay scoped to exact image, workload, and trial account state.
