# Publication checklist

**Historical pre-release document.** The blockers and gates below were used before the initial public release and are preserved for provenance. The original blockers are resolved in the public repository; this file is not the current post-release update procedure.

Pre-publication gate for this repository. Run commands from the repository root unless a command says otherwise. A green test suite is not sufficient: every gate in this file must pass before the repository or a release snapshot is made public.

## Known blockers as of 2026-12-14

- [ ] `data/verdicts/*.json` are unsanitized in the current tree and in git history. They contain non-documentation IPv6 literals and local home-directory paths. The sanitized replacements are `evidence/*.verdict.json`.
- [ ] `reports/` is gitignored while `docs/writeup-draft.md` references `reports/minute-gap-visuals.html` and two per-run HTML reports as companion artifacts.
- [ ] Commits `bc2dba1`, `f54d49b`, and `df521fe` contain unsanitized verdict blobs. Replacing the files at HEAD does not remove those blobs from history.
- [ ] Ignored local files under `data/raw/` and `data/processed/` are unsanitized. They must never be force-added or copied into the release tree.

## 1. Verdict artifact decision

Decision required: whether sanitized verdicts replace or accompany raw verdicts.

**Recommended decision: replace in the public tree, and also ship the sanitized companions.** Specifically:

- `evidence/<runId>.verdict.json` is the canonical publication artifact.
- In the release tree only, `data/verdicts/<runId>.json` must be byte-identical to `evidence/<runId>.verdict.json`. This preserves the existing report and visuals commands without exposing the raw verdicts.
- Do not publish the unsanitized `data/verdicts/*.json` contents. Accompanying the raw verdicts is not a safe publication option.
- Do not delete the local private copies as part of this gate. They remain available in the private working tree and private git history for audit.

Gates:

- [ ] All expected sanitized verdicts exist and parse:

```bash
node -e 'for (const f of process.argv.slice(1)) JSON.parse(require("node:fs").readFileSync(f, "utf8")); console.log("sanitized verdict JSON parse ok")' evidence/*.verdict.json
```

- [ ] Every IP pseudonym used in a verdict also appears in the matching sanitized event log when that event log is published:

```bash
node <<'NODE'
const fs = require('node:fs');
let failed = false;
for (const file of fs.readdirSync('evidence').filter((name) => name.endsWith('.verdict.json')).sort()) {
  const runId = file.replace(/\.verdict\.json$/, '');
  const eventPath = `evidence/${runId}.jsonl`;
  if (!fs.existsSync(eventPath)) continue;
  const verdictText = fs.readFileSync(`evidence/${file}`, 'utf8');
  const eventText = fs.readFileSync(eventPath, 'utf8');
  const missing = [...new Set([...verdictText.matchAll(/\bip_[a-z]+\b/g)].map((match) => match[0]))].filter((pseudonym) => !eventText.includes(pseudonym));
  if (missing.length > 0) {
    console.error(`${runId}: ${missing.length} verdict IP pseudonym(s) missing from evidence`);
    failed = true;
  }
}
if (failed) process.exit(1);
console.log('verdict/evidence IP pseudonym cross-reference check passed');
NODE
```

- [ ] `docs/writeup-draft.md` companion artifact list enumerates the current sanitized verdict companions, or explicitly points readers to `evidence/README.md` for them. Add the future run3/run4 companions during the repetition merge.

## 2. Reports inclusion decision

Decision required: because `reports/` is gitignored, the HTML companions are absent from a normal archive or clone even though the writeup references them.

**Recommended decision: keep the existing `reports/` paths and force-add exact reviewed HTML files in the release commit.** This preserves the writeup links and avoids a `.gitignore` change. Do not force-add the whole directory.

Before copying or adding reports, regenerate them from the final verdict set and review the output:

```bash
node src/cli.ts report data/verdicts/spike-1797196689634-7389fcdf0275dae9.json
node src/cli.ts report data/verdicts/spike-1797198491873-9abf8b2eb6e229d7.json
node src/cli.ts visuals \
  data/verdicts/spike-1797196689634-7389fcdf0275dae9.json \
  data/verdicts/spike-1797198491873-9abf8b2eb6e229d7.json
```

Current exact files to include:

- `reports/minute-gap-visuals.html`
- `reports/spike-1797196689634-7389fcdf0275dae9.html`
- `reports/spike-1797198491873-9abf8b2eb6e229d7.html`

If repetition runs add more per-run reports, add each new exact filename deliberately after scanning it. Never use a broad `git add -f reports/` command.

Alternative, not currently recommended: copy the reports into a new published artifacts bundle such as `artifacts/reports/`. If that option is chosen, update every writeup reference before publication. Since the writeup already uses `reports/`, force-adding exact files is the smaller and less error-prone change.

## 3. Repetition data merge gate

The two short verdict files for preflight-refused starts are non-runs. They do not count as repetition measurements. Once real measurement runs 3 and 4 exist, merge them before publication:

- [ ] Set the four measurement run IDs explicitly. Replace the placeholder values before running:

```bash
export RUN1='spike-1797196689634-7389fcdf0275dae9'
export RUN2='spike-1797198491873-9abf8b2eb6e229d7'
export RUN3='spike-REPLACE-WITH-RUN3'
export RUN4='spike-REPLACE-WITH-RUN4'
```

- [ ] Package sanitized event logs and verdict companions for the two new runs, and generate their per-run reports:

```bash
set -e
for run in "$RUN3" "$RUN4"; do
  node src/package-evidence.ts "$run"
  node src/package-evidence.ts --verdict "$run"
  node src/cli.ts report "data/verdicts/$run.json"
done
```

- [ ] Update `analysis/staleness-analysis.mjs` so `runDefs` includes all measurement runs, then regenerate:

```bash
node analysis/staleness-analysis.mjs
```

- [ ] Regenerate the combined visual artifact with all measurement verdicts:

```bash
node src/cli.ts visuals \
  "data/verdicts/$RUN1.json" \
  "data/verdicts/$RUN2.json" \
  "data/verdicts/$RUN3.json" \
  "data/verdicts/$RUN4.json"
```

- [ ] Update `docs/writeup-draft.md` manually:
  - companion artifact list: add the new evidence JSONL files, manifests, sanitized verdicts, and HTML reports
  - SHA-256 table: add rows for the new evidence digests
  - summary and lifecycle table: replace `n=2` spread language with the actual number of completed measurements and recompute spreads
  - limitations: count successful and failed running-fork outcomes separately; do not turn `successful running-fork evidence is n=1` into a larger n unless that many successful outcomes exist
  - cost table: add the new runs and preserve harness-start versus account-start distinctions
  - do not mechanically replace correct `n=1 per run` visual disclaimers; those mean one observation per lane, not the total repetition count

- [ ] Refresh evidence digests used in the writeup:

```bash
shasum -a 256 evidence/*.jsonl
```

- [ ] Rerun the test and typecheck gates after the merge:

```bash
npm test
npm run typecheck
```

## 4. Build a clean release tree

This procedure creates a release snapshot without copying ignored raw evidence, processed CSVs, `node_modules`, or the private `.git` directory. It also leaves the private working tree untouched.

- [ ] First review `git status --short`. The copy command includes every untracked, non-ignored file, so unexpected local files must be resolved before copying.

```bash
set -euo pipefail
PRIVATE_REPO=$PWD
mkdir -p "$HOME/scratch"
PUBLIC_EXPORT=$(mktemp -d "$HOME/scratch/boat-minute-gap-public.XXXXXX")

git ls-files -z --cached --others --exclude-standard \
  | tar --null -T - -cf - \
  | tar -xf - -C "$PUBLIC_EXPORT"

cd "$PUBLIC_EXPORT"

for f in evidence/*.verdict.json; do
  name=${f##*/}
  run=${name%.verdict.json}
  cp "$f" "data/verdicts/$run.json"
  cmp -s "$f" "data/verdicts/$run.json"
done

REPORT_FILES=(
  reports/minute-gap-visuals.html
  reports/spike-1797196689634-7389fcdf0275dae9.html
  reports/spike-1797198491873-9abf8b2eb6e229d7.html
)
mkdir -p reports
for report in "${REPORT_FILES[@]}"; do
  cp "$PRIVATE_REPO/$report" "$PUBLIC_EXPORT/$report"
done

printf 'release tree: %s\n' "$PUBLIC_EXPORT"
```

Gates before continuing:

- [ ] `data/verdicts/*.json` in the release tree are byte-identical to the sanitized companions. The `cmp -s` command above must have succeeded for every verdict.
- [ ] The report copies are the exact reviewed files only.
- [ ] No file under `data/raw/` is present in the release tree. `data/processed/` may contain only the reviewed, non-sensitive tracked summary `spike-summary.json`; the ignored per-run CSVs must be absent:

```bash
test ! -d data/raw && echo 'raw evidence absent from release tree'
test -z "$(find data/processed -type f ! -name spike-summary.json -print 2>/dev/null)" && echo 'no unreviewed processed files in release tree'
```

## 5. Final secret and identity scan

Run these scans in the release tree after verdict replacement and report copying, before `git init` or commit.

- [ ] Token and high-entropy secret scan passes:

```bash
gitleaks detect --source . --no-git --redact
```

- [ ] Exact identity scan passes. This compares the release tree against sensitive values collected from the private raw evidence and verdicts. It prints file, line, and finding type only, not the sensitive value. Documentation-range IPs used in tests are allowed; real non-documentation IPs are not.

```bash
PRIVATE_REPO="$PRIVATE_REPO" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');

const privateRoot = process.env.PRIVATE_REPO;
if (!privateRoot) throw new Error('PRIVATE_REPO must point at the private repository root');
const publicRoot = process.cwd();
const sensitive = new Map();

function mark(kind, value) {
  if (!value) return;
  const kinds = sensitive.get(value) ?? new Set();
  kinds.add(kind);
  sensitive.set(value, kinds);
}

function ipLiterals(text) {
  const candidates = new Set();
  for (const match of text.matchAll(/(?<![A-Za-z0-9_.])(?:\d{1,3}\.){3}\d{1,3}(?![A-Za-z0-9_])(?!\.\d)/g)) candidates.add(match[0]);
  for (const match of text.matchAll(/[0-9A-Fa-f:.]{2,}/g)) candidates.add(match[0]);
  return [...candidates].filter((candidate) => (candidate.includes(':') || candidate.includes('.')) && isIP(candidate) !== 0);
}

function collect(value, key) {
  if (typeof value === 'string') {
    const normalizedKey = key.toLowerCase().replace(/[-_]/g, '');
    if (normalizedKey === 'createdby') mark('account display name', value);
    if (normalizedKey === 'createdbyid') mark('account id', value);
    if (normalizedKey === 'subdomain') mark('sandbox subdomain', value);
    for (const match of value.matchAll(/\/Users\/[^/\s]+/g)) mark('local home path', match[0]);
    for (const match of value.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)) mark('email address', match[0]);
    for (const candidate of ipLiterals(value)) mark('IP address', candidate);
  }
  if (Array.isArray(value)) {
    for (const item of value) collect(item, '');
    return;
  }
  if (value != null && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) collect(childValue, childKey);
  }
}

const verdictDir = path.join(privateRoot, 'data', 'verdicts');
for (const file of fs.readdirSync(verdictDir).filter((name) => name.endsWith('.json'))) {
  collect(JSON.parse(fs.readFileSync(path.join(verdictDir, file), 'utf8')), '');
  const rawPath = path.join(privateRoot, 'data', 'raw', file.replace(/\.json$/i, '.jsonl'));
  if (!fs.existsSync(rawPath)) continue;
  for (const line of fs.readFileSync(rawPath, 'utf8').trim().split('\n')) {
    if (line.trim()) collect(JSON.parse(line), '');
  }
}

function allowedDocumentationIp(ip) {
  const value = ip.toLowerCase();
  return value === '::' || value === '::1' || value === '0.0.0.0' || value.startsWith('127.') || value.startsWith('fe80:') || value.startsWith('192.0.2.') || value.startsWith('198.51.100.') || value.startsWith('203.0.113.') || value.startsWith('2001:db8:') || value.startsWith('2001:0db8:');
}

const failures = [];
function scanFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const relative = path.relative(publicRoot, file);
  text.split(/\r?\n/).forEach((line, index) => {
    for (const [value, kinds] of sensitive) {
      if (line.includes(value)) failures.push(`${relative}:${index + 1}: exact ${[...kinds].join('/')} survivor`);
    }
    for (const token of ipLiterals(line)) {
      if (!allowedDocumentationIp(token)) failures.push(`${relative}:${index + 1}: non-documentation IP literal`);
    }
  });
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.isFile()) scanFile(file);
  }
}
walk(publicRoot);

const uniqueFailures = [...new Set(failures)];
if (uniqueFailures.length > 0) {
  console.error(uniqueFailures.slice(0, 100).join('\n'));
  if (uniqueFailures.length > 100) console.error(`... ${uniqueFailures.length - 100} more finding(s) not shown`);
  console.error(`publication scan failed: ${uniqueFailures.length} finding(s)`);
  process.exit(1);
}
console.log(`publication scan passed: ${sensitive.size} exact sensitive values absent`);
NODE
```

- [ ] Manually review any finding before changing the scanner or allowlist. A scan failure is a publication blocker by default.

## 6. Git history decision and publication

Choose exactly one option.

### Option A, recommended: publish a fresh one-commit history

Use this option because the existing private history contains unsanitized verdict blobs. Continue inside the clean release tree after both scans pass:

```bash
set -euo pipefail
git init -b main
git add -A
git add -f \
  reports/minute-gap-visuals.html \
  reports/spike-1797196689634-7389fcdf0275dae9.html \
  reports/spike-1797198491873-9abf8b2eb6e229d7.html
git status --short
git commit -m "Publish minute-gap evidence artifact"
git remote add origin <empty-public-repository-url>
git push -u origin main
```

Gates:

- [ ] Inspect `git status --short` before committing. Confirm no `data/raw/` file, no unreviewed `data/processed/` file, and no unexpected report file is staged.
- [ ] Use a new empty public repository. If the push is rejected as non-fast-forward, stop and resolve the repository choice or merge question manually. Do not force-push as a shortcut.
- [ ] After pushing, clone the public repository into a separate scratch directory and rerun the section 5 scans there. This verifies what was actually published, not just what was staged.

### Option B, not recommended: accept the existing history

This means pushing the existing private history or a descendant of it. Even if the tip is sanitized, commits `bc2dba1`, `f54d49b`, and `df521fe` remain publicly retrievable and expose the unredacted verdict contents. Choose this only after explicit owner acceptance of public disclosure of those IP addresses, local paths, and any account-identifying values recoverable from the blobs. There is no selective redaction retroactive fix within this option.

## Final release gate

- [ ] Fresh-history option selected, or written owner acceptance recorded for the existing-history option.
- [ ] Sanitized verdict replacement verified byte-for-byte.
- [ ] Exact report files included and scanned.
- [ ] Gitleaks and exact identity scans pass in the release tree.
- [ ] Post-push clone scan passes.
- [ ] `npm test` and `npm run typecheck` pass on the final source tree.
