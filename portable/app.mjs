import { readDirectory, readFileList, readCopiedText, makeArchive } from './source.mjs';
import { writeStoreZip } from './zip.mjs';

const byId = id => document.getElementById(id);
const status = byId('status');
const save = byId('save');
const list = byId('items');
const pageSize = 100;
const previewLimit = 8192;
const downloadLimit = 64 * 1024 * 1024;
const coverageNotes = {
  'directory-handle': 'Folders include empty directories returned by the picker.',
  'directory-file-list': 'Folder names come from file paths. Empty folders are unknown.',
  'loose-files': 'The picker supplied filenames only. Their original folders are unknown.',
  'copied-text': 'This is a UTF-8 copy of the pasted selection. The source path and speaker are unknown.',
};
let selection;
let rows = [];
let filtered = [];
let start = 0;
let busy = false;
let previewRevision = 0;
let previousDownload;

function controls(disabled) {
  busy = disabled;
  for (const id of ['open-folder', 'folder-input', 'files-input', 'use-paste']) byId(id).disabled = disabled;
  save.disabled = disabled || !selection;
}

function displayPath(item) {
  return item.segments.length ? item.segments.join('/') + (item.type === 'directory' ? '/' : '') : './';
}

async function showPreview() {
  const revision = ++previewRevision;
  const output = byId('preview');
  const row = filtered[Number(list.value)];
  output.textContent = '';
  if (!row || list.selectedIndex < 0) return;
  if (row.type === 'directory') {
    output.textContent = row.observed ? 'Directory returned by the picker.' : 'Directory inferred from the paths of selected files.';
    return;
  }
  try {
    const bytes = new Uint8Array(await row.blob.slice(0, previewLimit).arrayBuffer());
    if (revision !== previewRevision) return;
    if (bytes.length === 0) { output.textContent = 'Empty file.'; return; }
    const partial = row.blob.size > bytes.length;
    let rendered;
    try {
      if (bytes.some(value => value < 32 && ![9,10,13].includes(value))) throw new Error();
      const decoder = new TextDecoder('utf-8', {fatal:true});
      rendered = decoder.decode(bytes, {stream:partial}) + (partial ? '\n… (first 8 KiB)' : '');
    } catch {
      const prefix = bytes.subarray(0, 64);
      rendered = 'Binary preview · ' + prefix.length + ' bytes\n' + Array.from(prefix, value => value.toString(16).padStart(2,'0')).join(' ');
    }
    output.textContent = rendered;
  } catch (error) {
    if (revision === previewRevision) output.textContent = 'Preview unavailable. ' + error.message;
  }
}

function renderPage() {
  list.replaceChildren();
  const end = Math.min(start + pageSize, filtered.length);
  for (let index = start; index < end; index++) {
    const item = filtered[index];
    list.add(new Option(displayPath(item), String(index)));
  }
  list.selectedIndex = list.length ? 0 : -1;
  byId('pages').hidden = filtered.length <= pageSize;
  byId('range').textContent = (start + 1) + '–' + end + ' of ' + filtered.length;
  byId('prev').disabled = !start;
  byId('next').disabled = end >= filtered.length;
  if (list.length) void showPreview();
  else { ++previewRevision; byId('preview').textContent = 'No matching paths.'; }
}

function filterRows() {
  const query = byId('filter').value.toLowerCase();
  filtered = rows.filter(item => displayPath(item).toLowerCase().includes(query));
  start = 0;
  renderPage();
}

async function selectSource(acquire) {
  if (busy) return;
  controls(true);
  status.textContent = 'Reading selection…';
  try {
    const next = await acquire();
    const newRows = [...next.items].sort((a,b) => {
      const x = displayPath(a), y = displayPath(b);
      return x < y ? -1 : x > y ? 1 : 0;
    });
    selection = next;
    rows = newRows;
    const files = rows.filter(item => item.type === 'file');
    const bytes = files.reduce((sum,item) => sum + item.blob.size, 0);
    byId('summary').textContent = (next.root ? next.root + ' · ' : '') +
      files.length.toLocaleString() + (files.length === 1 ? ' file · ' : ' files · ') +
      bytes.toLocaleString() + ' bytes. ' + coverageNotes[next.coverage];
    byId('selection').hidden = false;
    byId('filter').value = '';
    filterRows();
    status.textContent = '';
  } catch (error) {
    status.textContent = error.name === 'AbortError' ? 'Selection canceled.' : 'Could not open selection. ' + error.message;
    if (selection) status.textContent += ' The previous selection is still open.';
  } finally { controls(false); }
}

function openInput(id, folderMode) {
  const input = byId(id);
  input.addEventListener('change', () => {
    const files = Array.from(input.files);
    input.value = '';
    void selectSource(() => readFileList(files, folderMode));
  });
}

openInput('files-input', false);
openInput('folder-input', true);
if (typeof window.showDirectoryPicker === 'function') {
  byId('open-folder').hidden = false;
  byId('folder-label').hidden = true;
  byId('open-folder').onclick = () => selectSource(async () => {
    try { return await readDirectory(await window.showDirectoryPicker({mode:'read'})); }
    catch (error) {
      if (error.name !== 'AbortError') {
        byId('folder-caption').textContent = 'Choose folder as file list';
        byId('folder-label').hidden = false;
      }
      throw error;
    }
  });
}
byId('use-paste').onclick = () => selectSource(() => readCopiedText(byId('paste').value));
byId('filter').oninput = filterRows;
byId('prev').onclick = () => { start -= pageSize; renderPage(); };
byId('next').onclick = () => { start += pageSize; renderPage(); };
list.onchange = showPreview;

async function downloadZip(entries, filename) {
  const message = 'The download method holds up to 64 MiB. Choose a smaller folder or use a browser with a save-file picker.';
  if (entries.reduce((sum, item) => sum + (item.blob?.size || 0), 0) > downloadLimit) throw new Error(message);
  let length = 0;
  const chunks = [];
  await writeStoreZip(entries, {write(bytes) {
    length += bytes.length;
    if (length > downloadLimit) throw new Error(message);
    chunks.push(bytes);
  }});
  if (previousDownload) URL.revokeObjectURL(previousDownload);
  previousDownload = URL.createObjectURL(new Blob(chunks, {type:'application/zip'}));
  const link = document.createElement('a');
  link.href = previousDownload;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  status.textContent = 'ZIP prepared. Check your browser downloads.';
}

save.onclick = async () => {
  if (busy || !selection) return;
  controls(true);
  let sink;
  try {
    const filename = 'ChatGPT-local-export.zip';
    let handle;
    if (typeof window.showSaveFilePicker === 'function') {
      try { handle = await window.showSaveFilePicker({suggestedName:filename, types:[{description:'ZIP archive',accept:{'application/zip':['.zip']}}]}); }
      catch (error) {
        if (!['SecurityError','NotSupportedError','TypeError'].includes(error.name)) throw error;
      }
    }
    status.textContent = 'Writing ZIP…';
    const entries = makeArchive(selection);
    if (handle) {
      sink = await handle.createWritable();
      await writeStoreZip(entries, sink);
      await sink.close();
      sink = null;
      status.textContent = 'Saved ' + handle.name + '.';
    } else {
      await downloadZip(entries, filename);
    }
  } catch (error) {
    if (sink) { try { await sink.abort(); } catch { /* The browser may have already aborted the write. */ } }
    status.textContent = error.name === 'AbortError' ? 'Save canceled.' : 'ZIP was not saved. ' + error.message;
  } finally { controls(false); }
};
