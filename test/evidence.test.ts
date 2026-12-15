import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageEvidence, packageVerdict } from '../src/package-evidence.ts';

test('evidence packaging pseudonymizes ips, strips token shapes, and preserves event order', () => {
  const base = mkdtempSync(join(tmpdir(), 'mg-evidence-'));
  const runId = 'evidence-test';
  const ipv4 = '192.0.2.10';
  const otherIpv4 = '198.51.100.20';
  const ipv6 = '2001:db8::10';
  const expandedIpv6 = '2001:0db8:0000:0000:0000:0000:0000:0010';
  const memoryToken = 'mg-spike-' + '1234567890123-' + 'abcdef1234567890';
  const boatToken = ['boat', '123456789', 'abcdef'].join('_');
  const bearerToken = 'abcdef12' + '34567890abcdef';
  const assignedSecret = ['A1b2C3','d4E5f6','G7h8I9','j0K1l2','M3n4'].join('');
  const sandboxHost = 'box-node-test-123456789';
  const hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const rows = [
    {
      ts: '2026-01-01T00:00:00.000Z',
      monoNs: '1',
      seq: 1,
      runId,
      event: 'run_start',
      arm: null,
      sandboxId: null,
      latencyMs: null,
      command: `node /Users/evidence-user/project/src/cli.ts spike`,
      exitCode: null,
      costSeconds: null,
      startsUsed: null,
      details: {
        rawJsonl: '/Users/evidence-user/project/data/raw/evidence-test.jsonl',
        nested: {
          firstIp: ipv4,
          secondIp: ipv4,
          otherIp: otherIpv4,
          ipv6,
          endpoint: `${ipv4}:2201`,
          subdomain: sandboxHost,
          url: `https://${sandboxHost}.on.boat.dev`,
          freeformHost: 'https://freeform-node-xyz.on.boat.dev/health',
          freeformHostAgain: 'freeform-node-xyz.on.boat.dev',
          authorization: `Bearer ${bearerToken}`,
          Cookie: 'sessionid=abcdefghijklmnopqrstuvwxyz',
          session: { id: 'abcdef' + '123456' },
        },
        apiKey: 'not-token-shaped-but-still-secret',
        token: 'x',
        shortApiKey: 'a',
        shortCookie: 'c',
        shortSession: 's',
        credential: 'z',
        stdout: `ipv6=${ipv6} memory=${memoryToken} ${'x'.repeat(700)}`,
        stdoutSha256: hash,
        stderrPreview: 'e'.repeat(600),
      },
    },
    {
      ts: '2026-01-01T00:00:01.000Z',
      monoNs: '2',
      seq: 2,
      runId,
      event: 'probe',
      arm: 'warm-resume',
      sandboxId: 'bx_test123',
      latencyMs: 12.5,
      command: `curl -H "Bearer ${bearerToken}" "https://example.test/?api_key=urlsecret" boat=${boatToken} sha256=${hash} foo=${assignedSecret} saw ${ipv4}.`,
      exitCode: 0,
      costSeconds: 0,
      startsUsed: 0,
      details: {
        again: {
          firstIp: ipv4,
          ipv6,
          expandedIpv6,
        },
      },
    },
    {
      ts: '2026-01-01T00:00:02.000Z',
      monoNs: '3',
      seq: 3,
      runId,
      event: 'run_end',
      arm: null,
      sandboxId: null,
      latencyMs: null,
      command: null,
      exitCode: null,
      costSeconds: null,
      startsUsed: null,
      details: {
        measurements: {
          warmResumeIdentityEvidence: {
            preStopIp: ipv6,
            warmIp: ipv6,
            sameIp: true,
          },
        },
      },
    },
  ];
  const rawPath = join(base, `${runId}.jsonl`);
  writeFileSync(rawPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  const result = packageEvidence(rawPath, join(base, 'evidence'), base);
  const sanitizedText = readFileSync(result.evidencePath, 'utf8');
  const sanitizedRows = sanitizedText.trim().split('\n').map((line) => JSON.parse(line));

  assert.equal(sanitizedRows.length, 3);
  assert.deepEqual(sanitizedRows.map((row) => row.seq), [1, 2, 3]);
  assert.deepEqual(sanitizedRows.map((row) => row.event), ['run_start', 'probe', 'run_end']);

  const nested = sanitizedRows[0].details.nested;
  assert.match(nested.firstIp, /^ip_[a-z]+$/);
  assert.equal(nested.secondIp, nested.firstIp);
  assert.equal(sanitizedRows[1].details.again.firstIp, nested.firstIp);
  assert.notEqual(nested.otherIp, nested.firstIp);
  assert.ok(nested.endpoint.startsWith(`${nested.firstIp}:`));
  assert.equal(nested.subdomain.startsWith('host_'), true);
  assert.equal(nested.url, `https://${nested.subdomain}.on.boat.dev`);
  assert.match(nested.freeformHost, /^https:\/\/host_[a-z]+\.on\.boat\.dev\/health$/);
  assert.equal(nested.freeformHostAgain, nested.freeformHost.match(/host_[a-z]+/)?.[0] + '.on.boat.dev');
  assert.equal(nested.ipv6, sanitizedRows[1].details.again.ipv6);
  assert.equal(sanitizedRows[1].details.again.expandedIpv6, nested.ipv6);
  assert.equal(sanitizedRows[2].details.measurements.warmResumeIdentityEvidence.preStopIp, nested.ipv6);
  assert.equal(sanitizedRows[2].details.measurements.warmResumeIdentityEvidence.warmIp, nested.ipv6);
  assert.equal(sanitizedRows[2].details.measurements.warmResumeIdentityEvidence.sameIp, true);

  for (const secret of [ipv4, otherIpv4, ipv6, expandedIpv6, memoryToken, boatToken, bearerToken, assignedSecret, sandboxHost, 'freeform-node-xyz', 'urlsecret']) {
    assert.equal(sanitizedText.includes(secret), false, `secret or ip survived: ${secret}`);
  }
  assert.ok(sanitizedText.includes(`sha256=${hash}`));
  assert.ok(sanitizedText.includes(hash));
  assert.equal('authorization' in nested, false);
  assert.equal('Cookie' in nested, false);
  assert.equal('session' in nested, false);
  assert.equal(sanitizedRows[0].details.apiKey, '[REDACTED]');
  assert.equal(sanitizedRows[0].details.token, '[REDACTED]');
  assert.equal(sanitizedRows[0].details.shortApiKey, '[REDACTED]');
  assert.equal('shortCookie' in sanitizedRows[0].details, false);
  assert.equal('shortSession' in sanitizedRows[0].details, false);
  assert.equal('credential' in sanitizedRows[0].details, false);
  assert.equal(sanitizedText.includes('/Users/evidence-user'), false);
  assert.ok(sanitizedText.includes('[HOME]/project/data/raw/evidence-test.jsonl'));

  assert.ok(sanitizedRows[0].details.stdout.includes('[TRUNCATED '));
  assert.equal(sanitizedRows[0].details.stdout.length <= 500, true);
  assert.ok(sanitizedRows[0].details.stderrPreview.includes('[TRUNCATED 122 CHARS]'));
  assert.equal(sanitizedRows[0].details.stderrPreview.length, 500);
  assert.equal((sanitizedRows[0].details.stderrPreview.match(/e/g) ?? []).length, 478);

  assert.equal(result.manifest.eventCount, 3);
  assert.deepEqual(result.manifest.eventTypes, ['probe', 'run_end', 'run_start']);
  assert.equal(result.manifest.redactions.ipv4Pseudonymized > 0, true);
  assert.equal(result.manifest.redactions.ipv6Pseudonymized > 0, true);
  assert.equal(result.manifest.redactions.tokenShapedStringsRedacted > 0, true);
  assert.equal(result.manifest.redactions.sensitiveFieldsDropped, 6);
  assert.equal(result.manifest.redactions.stdoutStderrTruncated, 2);
  assert.equal(readFileSync(result.readmePath, 'utf8').includes('Commit `evidence/README.md`'), true);
});

test('verdict packaging reuses evidence pseudonyms and applies the same redaction rules', () => {
  const base = mkdtempSync(join(tmpdir(), 'mg-verdict-evidence-'));
  const rawDir = join(base, 'data', 'raw');
  const verdictDir = join(base, 'data', 'verdicts');
  const outputDir = join(base, 'evidence');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(verdictDir, { recursive: true });

  const runId = 'verdict-evidence-test';
  const ipv4 = '192.0.2.10';
  const ipv6 = '2001:db8::10';
  const accountName = 'Evidence User';
  const accountId = ['acct', '12345', 'abcde'].join('-');
  const evidenceHost = 'box-node-evidence-host';
  const verdictOnlyAccount = 'Verdict Only User';
  const verdictOnlyAccountId = ['acct', 'verdict', '67890'].join('-');
  const verdictOnlyHost = 'box-node-verdict-only';
  const bearerToken = 'abcdef12' + '34567890abcdef';
  const rows = [
    {
      ts: '2026-01-01T00:00:00.000Z',
      seq: 1,
      runId,
      event: 'run_start',
      details: {
        firstIp: ipv4,
        secondIp: ipv6,
        createdBy: accountName,
        createdById: accountId,
        subdomain: evidenceHost,
      },
    },
    {
      ts: '2026-01-01T00:00:01.000Z',
      seq: 2,
      runId,
      event: 'run_end',
      details: { againIp: ipv4 },
    },
  ];
  writeFileSync(join(rawDir, `${runId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');

  const verdict = {
    ok: true,
    runId,
    rawJsonl: `/Users/verdict-user/project/data/raw/${runId}.jsonl`,
    measurements: {
      coldFirst: ipv6,
      createAgain: ipv4,
      nestedEndpoint: `[${ipv6}]:2201`,
    },
    accountEcho: {
      createdBy: accountName,
      createdById: accountId,
      subdomain: evidenceHost,
    },
    verdictOnlyIdentity: {
      createdBy: verdictOnlyAccount,
      createdById: verdictOnlyAccountId,
      subdomain: verdictOnlyHost,
    },
    command: `curl -H "Bearer ${bearerToken}"`,
    authorization: `Bearer ${bearerToken}`,
    session: { id: 'abcdef' + '123456' },
    apiKey: 'not-token-shaped-but-still-secret',
  };
  writeFileSync(join(verdictDir, `${runId}.json`), `${JSON.stringify(verdict, null, 2)}\n`, 'utf8');

  const evidenceResult = packageEvidence(runId, outputDir, base);
  const verdictResult = packageVerdict(runId, outputDir, base);
  assert.equal(verdictResult.verdictPath, join(outputDir, `${runId}.verdict.json`));

  const evidenceRows = readFileSync(evidenceResult.evidencePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const sanitizedText = readFileSync(verdictResult.verdictPath, 'utf8');
  const sanitizedVerdict = JSON.parse(sanitizedText);
  const evidenceDetails = evidenceRows[0].details;
  const firstIp = evidenceDetails.firstIp;
  const secondIp = evidenceDetails.secondIp;

  assert.match(firstIp, /^ip_[a-z]+$/);
  assert.match(secondIp, /^ip_[a-z]+$/);
  assert.notEqual(firstIp, secondIp);
  assert.equal(sanitizedVerdict.measurements.createAgain, firstIp);
  assert.equal(sanitizedVerdict.measurements.coldFirst, secondIp);
  assert.equal(sanitizedVerdict.measurements.nestedEndpoint, `[${secondIp}]:2201`);

  assert.equal(sanitizedVerdict.accountEcho.createdBy, evidenceDetails.createdBy);
  assert.equal(sanitizedVerdict.accountEcho.createdById, evidenceDetails.createdById);
  assert.equal(sanitizedVerdict.accountEcho.subdomain, evidenceDetails.subdomain);
  assert.match(sanitizedVerdict.verdictOnlyIdentity.createdBy, /^account_[a-z]+$/);
  assert.match(sanitizedVerdict.verdictOnlyIdentity.createdById, /^account_id_[a-z]+$/);
  assert.match(sanitizedVerdict.verdictOnlyIdentity.subdomain, /^host_[a-z]+$/);
  assert.notEqual(sanitizedVerdict.verdictOnlyIdentity.createdBy, evidenceDetails.createdBy);
  assert.notEqual(sanitizedVerdict.verdictOnlyIdentity.createdById, evidenceDetails.createdById);
  assert.notEqual(sanitizedVerdict.verdictOnlyIdentity.subdomain, evidenceDetails.subdomain);

  assert.equal(sanitizedVerdict.rawJsonl, `[HOME]/project/data/raw/${runId}.jsonl`);
  assert.equal('authorization' in sanitizedVerdict, false);
  assert.equal('session' in sanitizedVerdict, false);
  assert.equal(sanitizedVerdict.apiKey, '[REDACTED]');
  assert.ok(sanitizedVerdict.command.includes('Bearer [REDACTED]'));

  for (const secret of [ipv4, ipv6, accountName, accountId, evidenceHost, verdictOnlyAccount, verdictOnlyAccountId, verdictOnlyHost, bearerToken, '/Users/verdict-user']) {
    assert.equal(sanitizedText.includes(secret), false, `sensitive verdict value survived: ${secret}`);
  }

  assert.equal(verdictResult.redactions.ipv4Pseudonymized > 0, true);
  assert.equal(verdictResult.redactions.ipv6Pseudonymized > 0, true);
  assert.equal(verdictResult.redactions.tokenShapedStringsRedacted > 0, true);
  assert.equal(verdictResult.redactions.sensitiveFieldsDropped, 2);
  assert.equal(verdictResult.redactions.sensitiveKeyValuesRedacted, 1);
  assert.equal(verdictResult.redactions.accountIdentityPseudonymized > 0, true);
  assert.equal(verdictResult.redactions.hostnamePseudonymized > 0, true);
  assert.equal(verdictResult.redactions.localHomePathsRedacted, 1);
});

test('verdict packaging refuses to invent pseudonyms without the matching raw evidence', () => {
  const base = mkdtempSync(join(tmpdir(), 'mg-verdict-no-evidence-'));
  const verdictDir = join(base, 'data', 'verdicts');
  mkdirSync(verdictDir, { recursive: true });
  const runId = 'verdict-without-evidence';
  writeFileSync(join(verdictDir, `${runId}.json`), `${JSON.stringify({ ok: false, runId })}\n`, 'utf8');
  assert.throws(
    () => packageVerdict(runId, join(base, 'evidence'), base),
    /raw evidence file not found for run/,
  );
});
