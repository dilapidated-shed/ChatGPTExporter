// Only traverse handles supplied by a picker. Never interpret source names as
// filesystem paths, open a URL found in the input, or request additional roots.
const MAX_ENTRIES = 10000;
const MAX_DEPTH = 64;
const MAX_PATH_LENGTH = 4096;
const PAYLOAD = 'payload/';
const GENERATED_PREFIX = '~export-';
const utf8 = new TextEncoder();

function checkName(name) {
  if (typeof name !== 'string' || !name.length || name === '.' || name === '..' ||
      name.includes('/') || name.includes('\0') || name.length > MAX_PATH_LENGTH) {
    throw new Error('Invalid source name in selected files.');
  }
}

function checkPath(segments) {
  if (segments.length > MAX_DEPTH || segments.join('/').length > MAX_PATH_LENGTH) {
    throw new Error('Selected path exceeds the depth or length limit.');
  }
}

function checkBlob(blob) {
  if (!blob || !Number.isSafeInteger(blob.size) || blob.size < 0 ||
      typeof blob.stream !== 'function' || typeof blob.slice !== 'function') {
    throw new Error('Selected file could not be read.');
  }
}

function selectionBuilder(root, coverage) {
  const byPath = new Map();
  function add(segments, type, observed, blob) {
    checkPath(segments);
    const key = JSON.stringify(segments);
    const existing = byPath.get(key);
    if (existing) {
      if (!observed && type === 'directory' && existing.type === 'directory') return;
      throw new Error('Duplicate or conflicting selected path: ' + key);
    }
    if (byPath.size >= MAX_ENTRIES) throw new Error('Selection exceeds 10,000 entries.');
    if (type === 'file') checkBlob(blob);
    const item = {segments, type, observed};
    if (type === 'file') item.blob = blob;
    byPath.set(key, item);
  }
  return {add, finish: () => ({root, coverage, items: [...byPath.values()]})};
}

export async function readDirectory(handle) {
  if (!handle || handle.kind !== 'directory') throw new Error('Select a folder.');
  checkName(handle.name);
  const selected = selectionBuilder(handle.name, 'directory-handle');
  const ancestors = new Set();
  async function visit(directory, segments) {
    if (ancestors.has(directory)) throw new Error('Cycle in selected directory.');
    ancestors.add(directory);
    selected.add(segments, 'directory', true);
    for await (const [name, child] of directory.entries()) {
      checkName(name);
      if (child.name !== name) throw new Error('Directory entry name changed while reading.');
      const path = [...segments, name];
      checkPath(path);
      if (child.kind === 'directory') {
        await visit(child, path);
      } else if (child.kind === 'file') {
        const file = await child.getFile();
        if (file.name !== name) throw new Error('File name changed while reading.');
        selected.add(path, 'file', true, file);
      } else {
        throw new Error('Unsupported entry in selected directory.');
      }
    }
    ancestors.delete(directory);
  }
  await visit(handle, []);
  return selected.finish();
}

export function readFileList(files, folderMode = false) {
  let selected;
  let root = null;
  for (const file of files) {
    checkName(file.name);
    if (!folderMode) {
      selected ??= selectionBuilder(null, 'loose-files');
      selected.add([file.name], 'file', true, file);
      continue;
    }
    const relativePath = file.webkitRelativePath;
    if (typeof relativePath !== 'string' || relativePath.length > MAX_PATH_LENGTH) {
      throw new Error('Browser did not supply a usable relative path.');
    }
    const [folder, ...segments] = relativePath.split('/');
    checkName(folder);
    segments.forEach(checkName);
    checkPath(segments);
    if (segments.at(-1) !== file.name) throw new Error('Selected file and relative path disagree.');
    if (!selected) {
      root = folder;
      selected = selectionBuilder(root, 'directory-file-list');
      selected.add([], 'directory', false);
    }
    if (folder !== root) throw new Error('Select one folder at a time.');
    for (let i = 1; i < segments.length; ++i) {
      selected.add(segments.slice(0, i), 'directory', false);
    }
    selected.add(segments, 'file', true, file);
  }
  if (!selected) throw new Error(folderMode
    ? 'No files were exposed. This picker cannot identify an empty folder.'
    : 'Select one or more files.');
  return selected.finish();
}

export function readCopiedText(text) {
  if (typeof text !== 'string' || !text.length) throw new Error('Paste some text first.');
  const selected = selectionBuilder(null, 'copied-text');
  selected.add(['copied-text.txt'], 'file', true, new Blob([text], {type: 'text/plain;charset=utf-8'}));
  return selected.finish();
}

// Sort by UTF-16 code units. A parent always precedes its children, and
// archive paths are independent of enumeration order and host locale.
function comparePaths(a, b) {
  const length = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < length; ++i) {
    if (a.segments[i] < b.segments[i]) return -1;
    if (a.segments[i] > b.segments[i]) return 1;
  }
  return a.segments.length - b.segments.length;
}

function portableKey(name) {
  return name.normalize('NFKC').toUpperCase().toLowerCase();
}

function portableName(name, key) {
  return !/[\u0000-\u001f\u007f-\u009f\u2028\u2029<>:"/\\|?*]/u.test(key) &&
    !/[\uD800-\uDFFF]/u.test(name) && !/[. ]$/.test(key) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/.test(key) &&
    !key.startsWith(GENERATED_PREFIX) && utf8.encode(name).length <= 255;
}

// A JSON string/array occupies one TSV field; JSON escapes literal tabs and
// newlines and preserves exact segment boundaries, including unpaired surrogates.
function jsonField(value) {
  return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function makeArchive({root, coverage, items}) {
  const paths = new Map();
  const entries = [{path: PAYLOAD, directory: true}];
  const rows = [
    'layout-version\t1',
    'coverage\t' + coverage,
    'root-json\t' + jsonField(root),
  ];
  if (coverage === 'copied-text') {
    rows.push('rendition\tUTF-8 of pasted text. Filename assigned by this exporter. Original file path and speaker role unknown.');
  }
  rows.push('type\tevidence\tsource-segments-json\tarchive-path-json\tbytes');
  const rootDirectory = {prefix: PAYLOAD, used: new Set()};
  paths.set('[]', rootDirectory);
  let counter = 0;
  for (const item of [...items].sort(comparePaths)) {
    let archivePath = PAYLOAD;
    const directory = item.type === 'directory';
    if (item.segments.length) {
      const parent = paths.get(JSON.stringify(item.segments.slice(0, -1)));
      if (!parent) throw new Error('Missing selected parent directory.');
      let name = item.segments.at(-1);
      let key = portableKey(name);
      if (!portableName(name, key) || parent.used.has(key)) {
        name = GENERATED_PREFIX + (++counter);
        key = name;
      }
      parent.used.add(key);
      archivePath = parent.prefix + name + (directory ? '/' : '');
      if (directory) {
        paths.set(JSON.stringify(item.segments), {prefix: archivePath, used: new Set()});
        entries.push({path: archivePath, directory: true});
      } else {
        entries.push({path: archivePath, blob: item.blob});
      }
    }
    const pasted = coverage === 'copied-text';
    const evidence = pasted ? 'assigned' : item.observed ? 'observed' : 'inferred';
    const source = pasted ? null : item.segments;
    rows.push([item.type, evidence, jsonField(source), jsonField(archivePath),
      directory ? '-' : String(item.blob.size)].join('\t'));
  }
  const manifest = new Blob([rows.join('\n') + '\n'], {type: 'text/tab-separated-values;charset=utf-8'});
  entries.unshift({path: 'layout.tsv', blob: manifest});
  return entries;
}
