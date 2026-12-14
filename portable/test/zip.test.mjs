import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { writeStoreZip } from '../zip.mjs';

async function archive(entries) {
  const chunks = [];
  await writeStoreZip(entries, { write: chunk => chunks.push(chunk) });
  return Buffer.concat(chunks);
}

test('an empty archive has a complete classic ZIP end record', async () => {
  assert.equal((await archive([])).toString('hex'), '504b0506' + '00'.repeat(18));
});

test('UTF-8 paths, directory markers, and file bytes read back in an independent ZIP reader', async t => {
  const payload = Buffer.from([0, 0xff, 13, 10, 0xc3, 0xa7]);
  const entries = [
    { path: 'ölçü/çocuk.txt', blob: new Blob([payload]) },
    { path: 'ölçü/', directory: true },
    { path: 'empty folder', directory: true },
    { path: 'empty', blob: new Blob([]) },
  ];
  const bytes = await archive(entries);
  assert.deepEqual(await archive(entries), bytes);
  const script = [
    'import io, json, sys, zipfile',
    'archive = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
    'assert archive.testzip() is None',
    'assert all(r.date_time == (1980, 1, 1, 0, 0, 0) for r in archive.infolist())',
    'print(json.dumps([[r.filename, r.is_dir(), archive.read(r).hex(), r.compress_type] for r in archive.infolist()]))',
  ].join('\n');
  const result = spawnSync('python3', ['-c', script], { input: bytes });
  if (result.error?.code === 'ENOENT') return t.skip('Independent ZIP reader needs Python 3');
  assert.equal(result.status, 0, result.stderr?.toString());
  assert.deepEqual(JSON.parse(result.stdout), [
    ['ölçü/çocuk.txt', false, payload.toString('hex'), 0],
    ['ölçü/', true, '', 0],
    ['empty folder/', true, '', 0],
    ['empty', false, '', 0],
  ]);
});

test('bad paths, collisions, and classic ZIP limits fail before the first write', async () => {
  const file = path => ({ path, blob: new Blob([]) });
  const cases = [
    ...['', '/abs', '../escape', 'a/../b', 'a//b', './a', 'a/', 'C:relative', 'a\\b', 'nul\0', 'bad\ud800', 'bad\udc01', 'å'.repeat(32768)]
      .map(path => [file('good'), file(path)]),
    [file('x'), file('x')],
    [file('x'), { path: 'x', directory: true }],
    [file('x/y'), file('x-'), file('x')],
    [file('x'), file('x/y')],
    [file('x'), file('x/y/z')],
    [{ path: 'x/', directory: true }, { path: 'x', directory: true }],
    [{ path: 'dir', directory: true, blob: new Blob([]) }],
    [{ path: 'x' }],
    [{ path: 'x', blob: { size: 0xffffffff, slice() {} } }],
    [{ path: 'x', blob: { size: 0xfffffffe, slice() {} } }],
    (function* () { for (let i = 0; i < 65535; i++) yield { path: String(i), directory: true }; })(),
  ];
  for (const entries of cases) {
    let writes = 0;
    await assert.rejects(writeStoreZip(entries, { write() { writes++; } }));
    assert.equal(writes, 0);
  }
});

test('file bytes are sliced with backpressure and a standard CRC32', async () => {
  const payload = new Blob(['123456789'.repeat(40000)]);
  const slices = [];
  let writing = false;
  const source = {
    size: payload.size,
    slice(start, end) {
      assert.equal(writing, false);
      slices.push([start, end]);
      return payload.slice(start, end);
    },
  };
  const chunks = [];
  await writeStoreZip([{ path: 'digits', blob: source }], {
    async write(bytes) {
      assert.equal(writing, false);
      writing = true;
      await Promise.resolve();
      chunks.push(bytes);
      writing = false;
    },
  });
  assert.ok(slices.length > 1);
  let cursor = 0;
  for (const [start, end] of slices) {
    assert.equal(start, cursor);
    assert.ok(end > start && end - start <= 65536);
    cursor = end;
  }
  assert.equal(cursor, payload.size);
  const buffer = Buffer.concat(chunks);
  const bodyOffset = 30 + Buffer.byteLength('digits');
  assert.deepEqual(buffer.subarray(bodyOffset, bodyOffset + payload.size), Buffer.from(await payload.arrayBuffer()));
  // Independent zlib.crc32(b'123456789' * 40000), stored in descriptor and directory.
  assert.equal(buffer.readUInt32LE(bodyOffset + payload.size + 4), 0x392a4d18);
  assert.equal(buffer.readUInt32LE(bodyOffset + payload.size + 16 + 16), 0x392a4d18);
});

test('short reads and sink failures propagate without closing the caller’s sink', async () => {
  const source = { size: 2, slice() { return new Blob(['a']); } };
  const sink = { write() {}, close() { assert.fail(); }, abort() { assert.fail(); } };
  await assert.rejects(writeStoreZip([{ path: 'short', blob: source }], sink), /byte count/);
  const error = new Error('out of space');
  await assert.rejects(writeStoreZip([], { write() { throw error; } }), err => err === error);
});

test('large central directories are refused before fflate allocates its final buffer', async () => {
  const suffix = 'a'.repeat(65520);
  function* longNames() {
    for (let i = 0; i < 300; i++) yield { path: String(i) + suffix, directory: true };
  }
  let writes = 0;
  await assert.rejects(writeStoreZip(longNames(), { write() { writes++; } }), /metadata exceeds 16 MiB/);
  assert.equal(writes, 0);
});

test('a failed destination stops reads before the next chunk', async () => {
  const blob = new Blob([new Uint8Array(100000)]);
  const reads = [];
  const source = { size: blob.size, slice(start, end) { reads.push([start, end]); return blob.slice(start, end); } };
  const sink = { async write(bytes) { if (bytes.length === 65536) throw new Error('destination failed'); } };
  await assert.rejects(writeStoreZip([{ path: 'bin', blob: source }], sink), /destination failed/);
  assert.deepEqual(reads, [[0, 65536]]);
});
