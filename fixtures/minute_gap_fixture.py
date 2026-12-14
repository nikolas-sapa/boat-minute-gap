#!/usr/bin/env python3
import argparse, hashlib, json, mmap, os, sqlite3, stat, sys, time
from pathlib import Path

SEED = b"minute-gap-v1"

def boot_id():
    try:
        return Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    except Exception:
        return None

def sha256_file(p, chunk=65536):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for b in iter(lambda: f.read(chunk), b''):
            h.update(b)
    return h.hexdigest()

def deterministic(path, size):
    out = bytearray(); i = 0
    while len(out) < size:
        out.extend(hashlib.sha256(SEED + str(path).encode() + str(i).encode()).digest()); i += 1
    return bytes(out[:size])

def generation_bytes(path, size, generation):
    header = b'MGGEN1' + int(generation).to_bytes(8, 'big')
    out = bytearray(header); i = 0
    while len(out) < size:
        out.extend(hashlib.sha256(SEED + b':generation:' + str(path).encode() + str(generation).encode() + str(i).encode()).digest()); i += 1
    return bytes(out[:size])

def generation_state(path, size):
    try: data = Path(path).read_bytes()
    except Exception: return {'valid': False, 'generation': None, 'error': 'unreadable'}
    for generation in range(2):
        if data == generation_bytes(path, size, generation):
            return {'valid': True, 'generation': generation, 'error': None}
    if data.startswith(b'MGGEN1') and len(data) == size:
        generation = int.from_bytes(data[6:14], 'big')
        if data == generation_bytes(path, size, generation):
            return {'valid': True, 'generation': generation, 'error': None}
    return {'valid': False, 'generation': None, 'error': 'content is not a valid generation image'}

def write_file(p, data, mode=0o644, fsync=False):
    p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        if fsync: os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(p, mode)
    if fsync:
        dfd = os.open(p.parent, os.O_RDONLY)
        try: os.fsync(dfd)
        finally: os.close(dfd)

def entry(root, p, kind='file', expect='present', semantics='buffered'):
    st = os.lstat(p)
    rel = str(p) if str(p).startswith('/') and not str(p).startswith(str(root)) else str(Path(p).relative_to(root))
    e = {'path': rel, 'kind': kind, 'expect': expect, 'write_semantics': semantics}
    if kind == 'file':
        e.update(size=st.st_size, sha256=sha256_file(p), mode=oct(stat.S_IMODE(st.st_mode)), mtime_ns=st.st_mtime_ns)
    return e

def write_fixture(root):
    root = Path(root).resolve()
    if root.exists() and any(root.iterdir()):
        raise SystemExit('fixture root must be empty or absent; use a unique path')
    root.mkdir(parents=True, exist_ok=True)
    entries = []
    for i in range(3):
        p = root/'files/small'/f'det-{i:03d}.bin'; write_file(p, deterministic(p, 1024)); entries.append(entry(root, p))
    p = root/'files/medium/det-medium.bin'; write_file(p, deterministic(p, 262144)); entries.append(entry(root, p))
    p = root/'files/fsync/fsync-full.bin'; write_file(p, deterministic(p, 4096), fsync=True); entries.append(entry(root, p, semantics='fsync'))
    p = root/'mmap/mmap-dirty.bin'; write_file(p, generation_bytes(p, 8192, 0))
    mmap_entry = entry(root, p, semantics='mmap_dirty'); mmap_entry['dynamic_generation_probe'] = 'mmap'; entries.append(mmap_entry)
    p = root/'mmap/pwrite-control.bin'; write_file(p, generation_bytes(p, 8192, 0), fsync=True)
    control_entry = entry(root, p, semantics='pwrite_fsync'); control_entry['dynamic_generation_probe'] = 'control'; entries.append(control_entry)
    db = root/'sqlite/fixture.db'; db.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(db); con.execute('create table records(seq integer primary key, payload text)')
    con.executemany('insert into records values(?,?)', [(i, hashlib.sha256(SEED + str(i).encode()).hexdigest()) for i in range(64)])
    con.commit(); rows = con.execute('select seq,payload from records order by seq').fetchall(); con.close()
    entries.append(entry(root, db, semantics='sqlite'))
    sqlite_info = {'path': 'sqlite/fixture.db', 'row_count': 64, 'max_seq': 63, 'checksum_sha256': hashlib.sha256(repr(rows).encode()).hexdigest()}
    p = root/'meta/mode-0755.sh'; write_file(p, b'#!/bin/sh\nexit 0\n', 0o755); entries.append(entry(root, p))
    target = '../files/small/det-000.bin'; lp = root/'links/symlink-ok'; lp.parent.mkdir(parents=True, exist_ok=True); lp.symlink_to(target)
    entries.append({'path': 'links/symlink-ok', 'kind': 'symlink', 'expect': 'present', 'target': target})
    a = root/'links/hardlink-a.bin'; write_file(a, deterministic(a, 1024)); b = root/'links/hardlink-b.bin'; os.link(a, b)
    ea = entry(root, a); eb = entry(root, b); ea['hardlink_group'] = 'g1'; eb['hardlink_group'] = 'g1'; entries += [ea, eb]
    ghost = root/'deleted/deleted-target.bin'; write_file(ghost, deterministic(ghost, 1024))
    entries.append({'path': 'deleted/deleted-target.bin', 'kind': 'file', 'expect': 'absent', 'sha256_of_predelete_content': sha256_file(ghost)}); ghost.unlink()
    (root/'.boatignore').write_text('boatignored/\n')
    ignored = root/'boatignored/ignored-output.bin'; write_file(ignored, deterministic(ignored, 1024)); entries.append({'path': 'boatignored/ignored-output.bin', 'kind': 'file', 'expect': 'absent_post_restore', 'reason': '.boatignore'})
    tmp = Path('/tmp/minute-gap-control.bin'); write_file(tmp, deterministic(tmp, 1024)); entries.append({'path': str(tmp), 'kind': 'file', 'expect': 'absent_post_restore', 'outside_root': True, 'reason': '/tmp excluded'})
    manifest = {'schema_version': 1, 'fixture_id': 'minute-gap-v1', 'created_wall_ns': time.time_ns(), 'created_mono_ns': time.monotonic_ns(), 'root': str(root), 'entries': entries, 'sqlite': sqlite_info}
    mp = root/'manifest.json'; write_file(mp, json.dumps(manifest, indent=2, sort_keys=True).encode(), fsync=True)
    print(json.dumps({'ok': True, 'root': str(root), 'manifest': str(mp), 'entries': len(entries)}))

def fail(results, path, code, message): results.append({'path': path, 'status': 'fail', 'code': code, 'message': message})
def ok(results, path, code='ok'): results.append({'path': path, 'status': 'pass', 'code': code})

def verify(root, source=False):
    root = Path(root).resolve(); mp = root/'manifest.json'; results = []
    try: manifest = json.loads(mp.read_bytes())
    except Exception as e:
        print(json.dumps({'ok': False, 'error': 'manifest_unreadable', 'detail': str(e)})); return 2
    results.append({'path': 'manifest.json', 'status': 'pass', 'sha256': sha256_file(mp)})
    for e in manifest['entries']:
        raw = e['path']; p = Path(raw) if raw.startswith('/') else root/raw
        expect = e['expect']; exists = p.exists() or p.is_symlink()
        if expect == 'absent' or (expect == 'absent_post_restore' and not source):
            (ok(results, raw, 'expected_absent_confirmed') if not exists else fail(results, raw, 'unexpected_present', 'path survives restoration boundary'))
            continue
        if expect == 'absent_post_restore' and source:
            (ok(results, raw, 'exclusion_source_present') if exists else fail(results, raw, 'missing_in_source', 'exclusion control missing before snapshot'))
            continue
        if not exists: fail(results, raw, 'missing', 'expected path missing'); continue
        if e.get('kind') == 'symlink':
            (ok(results, raw) if os.readlink(p) == e['target'] else fail(results, raw, 'symlink_target_mismatch', os.readlink(p))); continue
        if not p.is_file(): fail(results, raw, 'not_regular_file', 'not a regular file'); continue
        st = p.stat()
        if st.st_size != e['size']: fail(results, raw, 'size_mismatch', f'{st.st_size}!={e["size"]}'); continue
        if not e.get('dynamic_generation_probe') and sha256_file(p) != e['sha256']: fail(results, raw, 'hash_mismatch', 'sha256 mismatch'); continue
        if 'mode' in e and oct(stat.S_IMODE(st.st_mode)) != e['mode']: fail(results, raw, 'mode_mismatch', oct(stat.S_IMODE(st.st_mode))); continue
        ok(results, raw)
    generation_entries = [e for e in manifest['entries'] if e.get('dynamic_generation_probe')]
    if generation_entries:
        states = {}
        for e in generation_entries:
            p = root/e['path']
            states[e['dynamic_generation_probe']] = generation_state(p, e['size'])
        mmap_state = states.get('mmap', {'valid': False, 'generation': None, 'error': 'missing probe entry'})
        control_state = states.get('control', {'valid': False, 'generation': None, 'error': 'missing probe entry'})
        if not mmap_state['valid'] or not control_state['valid']:
            fail(results, 'mmap:generation', 'generation_image_invalid', json.dumps(states, sort_keys=True))
        elif mmap_state['generation'] != control_state['generation']:
            fail(results, 'mmap:generation', 'mmap_control_skew', f"mmap_generation={mmap_state['generation']} control_generation={control_state['generation']}")
        else:
            results.append({'path': 'mmap:generation', 'status': 'pass', 'code': 'mmap_control_aligned', 'mmap_generation': mmap_state['generation'], 'control_generation': control_state['generation']})
    groups = {}
    for e in manifest['entries']:
        if e.get('hardlink_group'): groups.setdefault(e['hardlink_group'], []).append(root/e['path'])
    for paths in groups.values():
        try: inos = {p.stat().st_ino for p in paths}; nlinks = {p.stat().st_nlink for p in paths}
        except FileNotFoundError: fail(results, 'hardlink:g1', 'hardlink_missing', 'hardlink peer missing'); continue
        (ok(results, 'hardlink:g1') if len(inos) == 1 and min(nlinks) >= 2 else fail(results, 'hardlink:g1', 'hardlink_split', f'inos={sorted(inos)} nlinks={sorted(nlinks)}'))
    si = manifest.get('sqlite')
    if si:
        db = root/si['path']
        try:
            con = sqlite3.connect(db); integrity = con.execute('pragma integrity_check').fetchone()[0]
            rows = con.execute('select seq,payload from records order by seq').fetchall(); con.close()
            seqs = [r[0] for r in rows]
            good = integrity == 'ok' and len(rows) == si['row_count'] and max(seqs) == si['max_seq'] and seqs == list(range(si['row_count'])) and hashlib.sha256(repr(rows).encode()).hexdigest() == si['checksum_sha256']
            (ok(results, si['path'], 'sqlite_ok') if good else fail(results, si['path'], 'sqlite_mismatch', f'integrity={integrity} rows={len(rows)}'))
        except Exception as ex: fail(results, si['path'], 'sqlite_corrupt', str(ex))
    bad = [r for r in results if r['status'] == 'fail']
    print(json.dumps({'ok': not bad, 'root': str(root), 'mode': 'source' if source else 'restored', 'current_boot_id': boot_id(), 'passed': len(results)-len(bad), 'failed': len(bad), 'results': results}, indent=2))
    return 1 if bad else 0

def tamper(root):
    p = Path(root)/'files/small/det-000.bin'
    b = bytearray(p.read_bytes()); b[0] ^= 1; p.write_bytes(b)
    print(json.dumps({'ok': True, 'tampered': str(p)}))

def stream(path, count, interval_ms, flush):
    p = Path(path); p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_APPEND | os.O_CREAT | os.O_RDWR, 0o644)
    try:
        for i in range(count):
            payload_hash = hashlib.sha256(SEED + b':stream:' + str(i).encode()).hexdigest()
            rec = {'seq': i, 'wall_ns': time.time_ns(), 'mono_ns': time.monotonic_ns(), 'boot_id': boot_id(), 'flush_mode': flush, 'payload_sha256': payload_hash}
            line = (json.dumps(rec, separators=(',', ':'))+'\n').encode()
            offset = os.lseek(fd, 0, os.SEEK_END)
            os.write(fd, line)
            if flush == 'fsync': os.fsync(fd)
            if os.pread(fd, len(line), offset) != line:
                raise RuntimeError(f'stream readback verification failed at seq {i}')
            time.sleep(interval_ms/1000)
    finally:
        os.close(fd)

def stream_summary(path):
    p = Path(path)
    if not p.exists():
        print(json.dumps({'exists': False, 'path': str(p)})); return
    rows = []; malformed = 0
    for line in p.read_text().splitlines():
        try: rows.append(json.loads(line))
        except Exception: malformed += 1
    seqs = [r.get('seq') for r in rows if isinstance(r.get('seq'), int)]
    payload_chain = ''.join(r.get('payload_sha256', '') for r in rows)
    payload_mismatches = []
    for r in rows:
        seq = r.get('seq')
        if isinstance(seq, int):
            expected = hashlib.sha256(SEED + b':stream:' + str(seq).encode()).hexdigest()
            if r.get('payload_sha256') != expected: payload_mismatches.append(seq)
    print(json.dumps({
        'exists': True, 'path': str(p), 'bytes': p.stat().st_size, 'sha256': sha256_file(p),
        'records': len(rows), 'malformed': malformed,
        'first_seq': min(seqs) if seqs else None, 'last_seq': max(seqs) if seqs else None,
        'contiguous': seqs == list(range(min(seqs), max(seqs)+1)) if seqs else False,
        'payload_chain_sha256': hashlib.sha256(payload_chain.encode()).hexdigest(),
        'payload_mismatch_count': len(payload_mismatches), 'payload_mismatch_seqs': payload_mismatches[:50],
        'boot_ids': sorted({r.get('boot_id') for r in rows if r.get('boot_id')}),
        'last_wall_ns': rows[-1].get('wall_ns') if rows else None,
        'last_mono_ns': rows[-1].get('mono_ns') if rows else None,
    }))

def remmap_fixture(root):
    root = Path(root).resolve(); p = root/'mmap/mmap-dirty.bin'; control = root/'mmap/pwrite-control.bin'
    if not p.exists() or not control.exists(): raise SystemExit('mmap generation fixture file is missing')
    size = p.stat().st_size
    generation = time.time_ns()
    data = generation_bytes(p, size, generation)
    before_mtime_ns = p.stat().st_mtime_ns
    with open(p, 'r+b') as f:
        mm = mmap.mmap(f.fileno(), size); mm[:] = data; mm.close()
    if p.read_bytes() != data: raise SystemExit('mmap readback verification failed')
    control_data = generation_bytes(control, control.stat().st_size, generation)
    write_file(control, control_data, fsync=True)
    if control.read_bytes() != control_data: raise SystemExit('control readback verification failed')
    after = p.stat()
    print(json.dumps({'ok': True, 'path': str(p), 'control': str(control), 'generation': generation, 'bytes': size, 'mtime_ns_before': before_mtime_ns, 'mtime_ns_after': after.st_mtime_ns, 'write_semantics': 'mmap_dirty_no_msync_plus_pwrite_fsync_control'}))

def memory_proof(path, token, count, interval_ms):
    p = Path(path); p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_APPEND | os.O_CREAT | os.O_RDWR, 0o644)
    try:
        for seq in range(count):
            rec = {'seq': seq, 'token': token, 'wall_ns': time.time_ns(), 'mono_ns': time.monotonic_ns(), 'boot_id': boot_id()}
            line = (json.dumps(rec, separators=(',', ':'))+'\n').encode()
            offset = os.lseek(fd, 0, os.SEEK_END)
            os.write(fd, line); os.fsync(fd)
            if os.pread(fd, len(line), offset) != line:
                raise RuntimeError(f'memory proof readback verification failed at seq {seq}')
            time.sleep(interval_ms/1000)
    finally:
        os.close(fd)

def memory_summary(path, token):
    p = Path(path)
    if not p.exists():
        print(json.dumps({'exists': False, 'path': str(p), 'token': token})); return
    rows = []; malformed = 0
    for line in p.read_text().splitlines():
        try: rows.append(json.loads(line))
        except Exception: malformed += 1
    matching = [r for r in rows if r.get('token') == token]
    seqs = [r.get('seq') for r in matching if isinstance(r.get('seq'), int)]
    print(json.dumps({
        'exists': True, 'path': str(p), 'token': token, 'bytes': p.stat().st_size,
        'records': len(rows), 'matching_records': len(matching), 'malformed': malformed,
        'first_seq': min(seqs) if seqs else None, 'last_seq': max(seqs) if seqs else None,
        'boot_ids': sorted({r.get('boot_id') for r in matching if r.get('boot_id')}),
        'last_wall_ns': matching[-1].get('wall_ns') if matching else None,
        'last_mono_ns': matching[-1].get('mono_ns') if matching else None,
    }))

def main():
    ap = argparse.ArgumentParser(); sub = ap.add_subparsers(dest='cmd', required=True)
    w = sub.add_parser('write'); w.add_argument('root')
    v = sub.add_parser('verify'); v.add_argument('root'); v.add_argument('--source', action='store_true')
    t = sub.add_parser('tamper'); t.add_argument('root')
    s = sub.add_parser('stream'); s.add_argument('path'); s.add_argument('--count', type=int, default=100); s.add_argument('--interval-ms', type=int, default=200); s.add_argument('--flush', choices=['buffered', 'fsync'], default='fsync')
    ss = sub.add_parser('stream-summary'); ss.add_argument('path')
    rm = sub.add_parser('remmap'); rm.add_argument('root')
    mp = sub.add_parser('memory-proof'); mp.add_argument('path'); mp.add_argument('token'); mp.add_argument('--count', type=int, default=1000000); mp.add_argument('--interval-ms', type=int, default=500)
    ms = sub.add_parser('memory-summary'); ms.add_argument('path'); ms.add_argument('token')
    a = ap.parse_args()
    if a.cmd == 'write': write_fixture(a.root); return 0
    if a.cmd == 'verify': return verify(a.root, a.source)
    if a.cmd == 'tamper': tamper(a.root); return 0
    if a.cmd == 'stream': stream(a.path, a.count, a.interval_ms, a.flush); return 0
    if a.cmd == 'stream-summary': stream_summary(a.path); return 0
    if a.cmd == 'remmap': remmap_fixture(a.root); return 0
    if a.cmd == 'memory-proof': memory_proof(a.path, a.token, a.count, a.interval_ms); return 0
    if a.cmd == 'memory-summary': memory_summary(a.path, a.token); return 0
if __name__ == '__main__': sys.exit(main())
