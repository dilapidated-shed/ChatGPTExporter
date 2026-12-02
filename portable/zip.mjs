import { Zip, ZipPassThrough } from 'fflate';

const encoder = new TextEncoder();
const chunkBytes = 64 * 1024;
const zip64Marker = 0xffffffff;
// fflate emits the central directory as one chunk when the archive ends.
const maxCentralBytes = 16 * 1024 * 1024;
const zipDate = new Date(1980, 0, 1); // DOS timestamps are in local time.

function archiveName(path, directory) {
  if (typeof path !== 'string') throw new TypeError('ZIP path must be a string');
  if (path.length > 0xffff) throw new Error('ZIP path exceeds 65535 UTF-8 bytes');
  const bare = directory && path.endsWith('/') ? path.slice(0, -1) : path;
  if (/^[a-z]:/i.test(bare) || bare.includes('\\') || bare.includes('\0') ||
      bare.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Unsafe ZIP path');
  }
  if (/[\uD800-\uDFFF]/u.test(bare)) throw new Error('Malformed Unicode in ZIP path');
  return directory ? bare + '/' : bare;
}

function planArchive(entries) {
  const records = [];
  let dataLength = 0;
  let centralLength = 22;
  for (const entry of entries) {
    if (records.length >= 0xfffe) throw new Error('ZIP64 required for entry count');
    const directory = entry.directory === true;
    const name = archiveName(entry.path, directory);
    const nameLength = encoder.encode(name).length;
    if (nameLength > 0xffff) throw new Error('ZIP path exceeds 65535 UTF-8 bytes');
    const blob = entry.blob;
    if (directory && blob !== undefined) throw new Error('ZIP directory cannot contain file data');
    if (!directory && (!blob || !Number.isSafeInteger(blob.size) || blob.size < 0 || typeof blob.slice !== 'function')) {
      throw new TypeError('ZIP file entry needs a Blob');
    }
    const size = directory ? 0 : blob.size;
    if (size >= zip64Marker) throw new Error('ZIP64 required for file size');
    // ZipPassThrough emits a local header and a 16-byte descriptor for every
    // entry, including directories. No extra, archive comment, or member comment.
    dataLength += 30 + nameLength + size + 16;
    centralLength += 46 + nameLength;
    if (dataLength + centralLength >= zip64Marker) throw new Error('ZIP64 required for archive size');
    if (centralLength > maxCentralBytes) throw new Error('ZIP directory metadata exceeds 16 MiB');
    records.push({ name, directory, blob, size, key: directory ? name : name + '/' });
  }

  // With a trailing slash on every comparison key, descendants follow their
  // parent immediately, even if there are siblings such as "a-" beside "a".
  const sorted = [...records].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (let i = 1; i < sorted.length; i++) {
    const parent = sorted[i - 1];
    if (parent.key === sorted[i].key) throw new Error('Conflicting ZIP path');
    if (!parent.directory && sorted[i].key.startsWith(parent.key)) throw new Error('ZIP path has a file as its parent');
  }
  return records;
}

// The caller owns close/abort. ZipPassThrough and Zip invoke ondata
// synchronously; drain a single push's output before reading another slice.
export async function writeStoreZip(entries, sink) {
  if (typeof sink?.write !== 'function') throw new TypeError('ZIP sink needs a write method');
  const records = planArchive(entries);
  const chunks = [];
  const zip = new Zip((error, bytes) => {
    if (error) throw error;
    if (bytes.length) chunks.push(bytes);
  });
  async function drain() {
    for (const bytes of chunks) await sink.write(bytes);
    chunks.length = 0;
  }

  try {
    for (const { name, directory, blob, size } of records) {
      const file = new ZipPassThrough(name);
      file.mtime = zipDate;
      if (directory) file.attrs = 0x10;
      zip.add(file);
      if (size === 0) {
        file.push(new Uint8Array(), true);
        await drain();
        continue;
      }
      for (let start = 0; start < size; start += chunkBytes) {
        const end = Math.min(start + chunkBytes, size);
        const bytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
        if (bytes.length !== end - start) throw new Error('ZIP file read returned a different byte count');
        file.push(bytes, end === size);
        await drain();
      }
    }
    zip.end();
    await drain();
  } catch (error) {
    zip.terminate();
    throw error;
  }
}
