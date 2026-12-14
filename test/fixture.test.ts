import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';

const fixture = new URL('../fixtures/minute_gap_fixture.py', import.meta.url).pathname;
function py(args: string[]) { return spawnSync('python3.14', [fixture, ...args], { encoding: 'utf8' }); }
function root(name: string) { return `/tmp/mg-test-${name}-${process.pid}-${Date.now()}`; }

test('clean fixture passes source verification', () => {
  const r = root('clean');
  assert.equal(py(['write', r]).status, 0);
  const v = py(['verify', r, '--source']);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  const out = JSON.parse(v.stdout);
  assert.equal(out.ok, true);
  assert.ok(Object.hasOwn(out, 'current_boot_id'));
});

test('one-byte tamper must fail verification', () => {
  const r = root('tamper');
  assert.equal(py(['write', r]).status, 0);
  assert.equal(py(['tamper', r]).status, 0);
  const v = py(['verify', r, '--source']);
  assert.notEqual(v.status, 0);
  const out = JSON.parse(v.stdout);
  assert.equal(out.ok, false);
  assert.ok(out.results.some((x: any) => x.code === 'hash_mismatch'));
});

test('false manifest hash must fail verification', () => {
  const r = root('falsehash');
  assert.equal(py(['write', r]).status, 0);
  const mp = `${r}/manifest.json`;
  const m = JSON.parse(readFileSync(mp, 'utf8'));
  m.entries[0].sha256 = '0'.repeat(64);
  writeFileSync(mp, JSON.stringify(m, null, 2));
  const v = py(['verify', r, '--source']);
  assert.notEqual(v.status, 0);
  assert.ok(JSON.parse(v.stdout).results.some((x: any) => x.code === 'hash_mismatch'));
});

test('restored-mode exclusion controls fail locally when excluded files still exist', () => {
  const r = root('exclusions');
  assert.equal(py(['write', r]).status, 0);
  const v = py(['verify', r]);
  assert.notEqual(v.status, 0);
  const out = JSON.parse(v.stdout);
  assert.ok(out.results.filter((x: any) => x.code === 'unexpected_present').length >= 2);
});

test('writer stream emits ordered parseable records', () => {
  const p = `/tmp/mg-stream-${process.pid}-${Date.now()}.log`;
  assert.equal(py(['stream', p, '--count', '3', '--interval-ms', '1']).status, 0);
  const lines = readFileSync(p, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert.deepEqual(lines.map((x) => x.seq), [0, 1, 2]);
  assert.ok(lines.every((x) => x.flush_mode === 'fsync' && x.wall_ns > 0 && x.mono_ns > 0 && typeof x.payload_sha256 === 'string' && Object.hasOwn(x, 'boot_id')));
});

test('memory proof writes readback-verified records and summary separates tokens', () => {
  const p = `/tmp/mg-memory-${process.pid}-${Date.now()}.jsonl`;
  assert.equal(py(['memory-proof', p, 'token-a', '--count', '2', '--interval-ms', '1']).status, 0);
  assert.equal(py(['memory-proof', p, 'token-b', '--count', '1', '--interval-ms', '1']).status, 0);
  const summary = py(['memory-summary', p, 'token-a']);
  assert.equal(summary.status, 0, summary.stdout + summary.stderr);
  const out = JSON.parse(summary.stdout);
  assert.equal(out.exists, true);
  assert.equal(out.records, 3);
  assert.equal(out.matching_records, 2);
  assert.equal(out.first_seq, 0);
  assert.equal(out.last_seq, 1);
  assert.ok(Array.isArray(out.boot_ids));
});

test('stream summary reports contiguous payload chain', () => {
  const p = `/tmp/mg-stream-summary-${process.pid}-${Date.now()}.log`;
  assert.equal(py(['stream', p, '--count', '4', '--interval-ms', '1']).status, 0);
  const summary = py(['stream-summary', p]);
  assert.equal(summary.status, 0, summary.stdout + summary.stderr);
  const out = JSON.parse(summary.stdout);
  assert.equal(out.exists, true);
  assert.equal(out.records, 4);
  assert.equal(out.first_seq, 0);
  assert.equal(out.last_seq, 3);
  assert.equal(out.contiguous, true);
  assert.equal(typeof out.payload_chain_sha256, 'string');
  assert.equal(out.payload_mismatch_count, 0);
  assert.ok(Array.isArray(out.boot_ids));
});

test('mmap rewrite keeps aligned generation verification clean', () => {
  const r = root('remmap');
  assert.equal(py(['write', r]).status, 0);
  const remap = py(['remmap', r]);
  assert.equal(remap.status, 0, remap.stdout + remap.stderr);
  const verify = py(['verify', r, '--source']);
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
});

test('mmap control generation skew must fail verification', () => {
  const r = root('remmap-skew');
  assert.equal(py(['write', r]).status, 0);
  assert.equal(py(['remmap', r]).status, 0);
  const script = `import importlib.util,sys\nfrom pathlib import Path\nspec=importlib.util.spec_from_file_location('mg',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\np=Path(sys.argv[2]).resolve()/'mmap/pwrite-control.bin'\np.write_bytes(m.generation_bytes(p,p.stat().st_size,0))`;
  const reset = spawnSync('python3.14', ['-c', script, fixture, r], { encoding: 'utf8' });
  assert.equal(reset.status, 0, reset.stdout + reset.stderr);
  const verify = py(['verify', r, '--source']);
  assert.notEqual(verify.status, 0);
  assert.ok(JSON.parse(verify.stdout).results.some((x: any) => x.code === 'mmap_control_skew'));
});
