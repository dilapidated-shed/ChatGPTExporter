import test from 'node:test';
import assert from 'node:assert/strict';
import {readDirectory, readFileList, readCopiedText, makeArchive} from '../source.mjs';

function file(name, contents = '', relativePath = '') {
  const selected = new File([contents], name);
  Object.defineProperty(selected, 'webkitRelativePath', {value: relativePath});
  return selected;
}

function handle(selected) {
  return {kind: 'file', name: selected.name, getFile: async () => selected};
}

function folder(name, children) {
  return {name, kind: 'directory', async *entries() {
    for (const child of children) yield [child.name, child];
  }};
}

async function decode(selection) {
  const entries = makeArchive(selection);
  const text = await entries.find(entry => entry.path === 'layout.tsv').blob.text();
  const lines = text.trimEnd().split('\n');
  const header = lines.findIndex(l => l.startsWith('type\t'));
  const rows = lines.slice(header + 1).map(line => {
    const [type, evidence, source, path, bytes] = line.split('\t');
    return {type, evidence, source: JSON.parse(source), path: JSON.parse(path), bytes};
  });
  return {entries, text, rows};
}

test('handle walk includes the observed root, empty directories, empty files and verbatim bytes', async () => {
  const source = new Uint8Array([0, 13, 10, 255]);
  const root = folder('My folder', [folder('empty', []), handle(file('zero')), folder('Box-Ω', [
    handle(file('text.bin', source)),
  ])]);
  const {entries, text, rows} = await decode(await readDirectory(root));
  assert.match(text, /root-json\t"My folder"/);
  assert.deepEqual(rows.map(r => [r.path, r.type, r.evidence, r.bytes]), [
    ['payload/', 'directory', 'observed', '-'],
    ['payload/Box-Ω/', 'directory', 'observed', '-'],
    ['payload/Box-Ω/text.bin', 'file', 'observed', '4'],
    ['payload/empty/', 'directory', 'observed', '-'],
    ['payload/zero', 'file', 'observed', '0'],
  ]);
  const payload = entries.find(e => e.path.endsWith('text.bin'));
  assert.deepEqual(new Uint8Array(await payload.blob.arrayBuffer()), source);
});

test('file list fallback infers ancestors and never claims absent empty siblings', async () => {
  const f = file('note', 'hi', 'Root/Books/2026/note');
  const {rows, text} = await decode(readFileList([f], true));
  assert.match(text, /coverage\tdirectory-file-list/);
  assert.deepEqual(rows.map(r => [r.source, r.evidence]), [
    [[], 'inferred'], [['Books'], 'inferred'], [['Books', '2026'], 'inferred'],
    [['Books', '2026', 'note'], 'observed'],
  ]);
  assert.throws(() => readFileList([], true), /empty folder/);
  assert.throws(() => readFileList([f, file('x', '', 'Other/x')], true), /one folder/);
});

test('loose selection tracks only basenames and rejects duplicate or conflicting paths', async () => {
  const a = file('a', '', 'ignored/dir/a');
  const {rows, text} = await decode(readFileList([a], false));
  assert.match(text, /root-json\tnull/);
  assert.deepEqual(rows.map(r => r.source), [['a']]);
  assert.throws(() => readFileList([a, a]), /Duplicate/);
  const directory = file('a', '', 'Root/a');
  const descendant = file('b', '', 'Root/a/b');
  for (const ordered of [[directory, descendant], [descendant, directory]]) {
    assert.throws(() => readFileList(ordered, true), /conflicting/);
  }
});

test('refuses inaccessible or unsupported directory entries without returning a partial tree', async () => {
  const failure = {name: 'blocked', kind: 'directory', async *entries() {throw new Error('permission denied');}};
  await assert.rejects(readDirectory(folder('Root', [handle(file('readable')), failure])), /permission denied/);
  await assert.rejects(readDirectory(folder('Root', [{name:'link', kind:'symlink'}])), /Unsupported/);
  const unreadable = {name:'file', kind:'file', getFile: async () => {throw new Error('moved');}};
  await assert.rejects(readDirectory(folder('Root', [unreadable])), /moved/);
});

test('encodes reserved, conflicting, and TSV-hostile names with reversible mappings', async () => {
  const names = ['Case', 'case', 'empty.', 'A\tB\nC', 'A\\B', 'CON.txt', '🧑', '~export-1',
    'line\u2028break', 'next\u0085line', '／x', '．．'];
  const forward = await decode(readFileList(names.map(n => file(n))));
  const reverse = await decode(readFileList([...names].reverse().map(n => file(n))));
  assert.equal(forward.text, reverse.text);
  assert.doesNotMatch(forward.text, /[\u0085\u2028\u2029]/);
  assert.deepEqual(forward.rows.map(r => r.source[0]).sort(), [...names].sort());
  const paths = forward.rows.map(r => r.path.toLowerCase());
  assert.equal(new Set(paths).size, names.length);
  assert(forward.entries.some(e => e.path === 'payload/🧑'));
  assert(forward.entries.some(e => e.path === 'payload/Case'));
  assert(forward.rows.find(r => r.source[0] === 'CON.txt').path.startsWith('payload/~export-'));
});

test('rejects invalid segments, disagreement, depth, and count overflow', async () => {
  for (const relative of ['Root/../x', 'Root/./x', 'Root//x', '/Root/x']) {
    assert.throws(() => readFileList([file('x', '', relative)], true), /Invalid/);
  }
  assert.throws(() => readFileList([file('x', '', 'Root/y')], true), /disagree/);
  assert.throws(() => readFileList([file('x', '', 'Root/' + 'a/'.repeat(64) + 'x')], true), /depth/);
  assert.throws(() => readFileList((function*() {
    for (let i = 0; i <= 10000; ++i) yield file(String(i));
  })()), /10,000/);
});

test('pasted text records an assigned filename and keeps the pasted line endings and links', async () => {
  const source = '  hello\r\nhttps://example.invalid/\nBox-Ω\t';
  const {entries, rows, text} = await decode(readCopiedText(source));
  assert.deepEqual(rows, [{type:'file', evidence:'assigned', source:null,
    path:'payload/copied-text.txt', bytes:String(new TextEncoder().encode(source).length)}]);
  assert.match(text, /UTF-8 of pasted text/);
  assert.match(text, /Original file path and speaker role unknown/);
  assert.equal(await entries.find(e => e.path === 'payload/copied-text.txt').blob.text(), source);
});

test('rejects an empty paste and preserves a whitespace-only paste', async () => {
  assert.throws(() => readCopiedText(''), /Paste/);
  const {rows} = await decode(readCopiedText(' '));
  assert.equal(rows[0].bytes, '1');
});
