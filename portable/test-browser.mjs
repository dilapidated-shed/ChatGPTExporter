import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const html = path.resolve(process.argv[2] ?? 'dist/portable/ChatGPT-local-export.html');
const working = await mkdtemp(path.join(tmpdir(), 'portable-export-browser-'));
const remoteRequests = [];
const pageErrors = [];
let browser;

// An independent reader checks the ZIP directory, CRCs, exact bytes, and the
// source-path/provenance mapping in the manifest actually delivered by Chromium.
const verifyZip = String.raw`
import base64, json, sys, zipfile

expected = json.load(sys.stdin)
with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.testzip() is None
    assert len(archive.namelist()) == len(set(archive.namelist()))
    layout = archive.read('layout.tsv').decode('utf-8').splitlines()
    assert 'coverage\t' + expected['coverage'] in layout
    root = next(line.split('\t', 1)[1] for line in layout if line.startswith('root-json\t'))
    assert json.loads(root) == expected['root']
    header = layout.index('type\tevidence\tsource-segments-json\tarchive-path-json\tbytes')
    files = {}
    directories = {}
    for row in layout[header + 1:]:
        kind, evidence, source, member, size = row.split('\t')
        member = json.loads(member)
        if kind == 'directory':
            assert archive.getinfo(member).is_dir()
            directories[member] = [json.loads(source), evidence]
            if expected['coverage'] == 'directory-file-list':
                assert evidence == 'inferred'
            continue
        assert kind == 'file'
        data = archive.read(member)
        assert len(data) == int(size)
        files[member] = [json.loads(source), evidence, base64.b64encode(data).decode('ascii')]
    assert files == expected['files'], (files, expected['files'])
    if expected['directories'] is not None:
        assert directories == expected['directories'], directories
    assert {n for n in archive.namelist() if not n.endswith('/')} == {'layout.tsv', *files.keys()}
`;

function file(source, evidence, bytes) {
  return [source, evidence, Buffer.from(bytes).toString('base64')];
}

function verifyLocalZip(out, coverage, root, files, directories = null) {
  execFileSync('python3', ['-c', verifyZip, out], {
    input: JSON.stringify({coverage, root, files, directories}),
  });
}

async function verifyDownload(page, coverage, root, files) {
  const downloaded = page.waitForEvent('download');
  await page.locator('#save').click();
  const download = await downloaded;
  const out = path.join(working, coverage + '.zip');
  await download.saveAs(out);
  assert.equal(await download.failure(), null);
  verifyLocalZip(out, coverage, root, files);
}

async function verifyDirectoryPickerAndStreamingSave(page) {
  // Stand in for the native dialogs. The browser's origin-private filesystem
  // supplies real directory handles, files, and writable streams for this test.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle('Selected directory', {create: true});
    await directory.getDirectoryHandle('Empty folder', {create: true});
    const file = await directory.getFileHandle('notes.txt', {create: true});
    const writer = await file.createWritable();
    await writer.write('directory capture\n');
    await writer.close();
    window.outputZip = await root.getFileHandle('saved.zip', {create: true});
    window.showDirectoryPicker = async () => directory;
    window.showSaveFilePicker = async () => window.outputZip;
  });
  await page.locator('#open-folder').click();
  await page.locator('#items option').filter({hasText: 'Empty folder/'}).waitFor({state: 'attached'});
  await page.locator('#save').click();
  await page.locator('#status').filter({hasText: 'Saved saved.zip'}).waitFor();
  async function savedBytes() {
    return Buffer.from(await page.evaluate(async () => {
      const file = await window.outputZip.getFile();
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    }));
  }
  const bytes = await savedBytes();
  const out = path.join(working, 'streamed.zip');
  await writeFile(out, bytes);
  verifyLocalZip(out, 'directory-handle', 'Selected directory', {
    'payload/notes.txt': file(['notes.txt'], 'observed', 'directory capture\n'),
  }, {
    'payload/': [[], 'observed'],
    'payload/Empty folder/': [['Empty folder'], 'observed'],
  });

  // Fail after writing the first chunk to a native writable. Aborting the
  // replacement must leave the previously saved ZIP byte-for-byte intact.
  await page.evaluate(() => {
    window.abortCalls = 0;
    window.showSaveFilePicker = async () => ({
      name: 'saved.zip',
      async createWritable() {
        const stream = await window.outputZip.createWritable();
        return {
          async write(bytes) {
            await stream.write(bytes);
            throw new Error('Simulated storage failure');
          },
          async abort() { await stream.abort(); window.abortCalls++; },
        };
      },
    });
  });
  await page.locator('#save').click();
  await page.locator('#status').filter({hasText: /not saved.*simulated storage failure/i}).waitFor();
  assert.equal(await page.evaluate(() => window.abortCalls), 1);
  assert.deepEqual(await savedBytes(), bytes);
}

try {
  const folder = path.join(working, 'My selected folder');
  const nested = path.join(folder, 'Industry plans');
  await mkdir(nested, {recursive: true});
  const note = '<img src="https://example.invalid/read" onerror="window.injected=true">\r\nMerhaba ğ\n';
  const binary = Buffer.from([0, 255, 13, 10]);
  await writeFile(path.join(nested, 'notes.txt'), note);
  await writeFile(path.join(folder, 'record.bin'), binary);

  browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  const context = await browser.newContext({offline: true, acceptDownloads: true});
  context.on('request', request => {
    if (/^(https?|wss?):/i.test(request.url())) remoteRequests.push(request.url());
  });
  await context.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', {configurable: true, writable: true, value: undefined});
    Object.defineProperty(window, 'showDirectoryPicker', {configurable: true, writable: true, value: async () => {
      throw new DOMException('Folder handles unavailable in this browser.', 'NotSupportedError');
    }});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(pathToFileURL(html).href);
  assert.equal(await page.locator('#save').isDisabled(), true);

  await page.locator('#open-folder').click();
  await page.locator('#folder-label').waitFor({state: 'visible'});
  await page.locator('#folder-input').setInputFiles(folder);
  const notesOption = page.locator('#items option').filter({hasText: 'notes.txt'});
  await notesOption.waitFor({state: 'attached'});
  await page.locator('#items').selectOption(await notesOption.evaluate(option => option.value));
  await page.waitForFunction(() => document.querySelector('#preview').textContent.includes('Merhaba ğ'));
  assert.match(await page.locator('#preview').textContent(), /<img src=/);
  assert.equal(await page.locator('#preview img').count(), 0);
  assert.match(await page.locator('#summary').textContent(), /empty folders are unknown/i);
  await verifyDownload(page, 'directory-file-list', 'My selected folder', {
    'payload/Industry plans/notes.txt': file(['Industry plans', 'notes.txt'], 'observed', note),
    'payload/record.bin': file(['record.bin'], 'observed', binary),
  });

  // Loose files arrive without parent paths, even when previously selected via a tree.
  await page.locator('#files-input').setInputFiles([path.join(nested, 'notes.txt'), path.join(folder, 'record.bin')]);
  await page.evaluate(() => {
    window.showSaveFilePicker = async () => { throw new DOMException('Unavailable', 'NotSupportedError'); };
  });
  await verifyDownload(page, 'loose-files', null, {
    'payload/notes.txt': file(['notes.txt'], 'observed', note),
    'payload/record.bin': file(['record.bin'], 'observed', binary),
  });

  const paste = '第一行\n\n  Literal <script>window.injected=true</script>\n';
  await page.locator('details summary').click();
  await page.locator('#paste').fill(paste);
  await page.locator('#use-paste').click();
  // Canceling a real picker must not silently fall back to downloading the data.
  await page.evaluate(() => {
    window.showSaveFilePicker = async () => { throw new DOMException('Canceled by user', 'AbortError'); };
  });
  const unexpectedDownloads = [];
  const onDownload = download => unexpectedDownloads.push(download.suggestedFilename());
  page.on('download', onDownload);
  await page.locator('#save').click();
  await page.locator('#status').filter({hasText: /save cancel/i}).waitFor();
  page.off('download', onDownload);
  assert.deepEqual(unexpectedDownloads, []);
  await page.evaluate(() => { window.showSaveFilePicker = undefined; });
  await verifyDownload(page, 'copied-text', null, {
    'payload/copied-text.txt': file(null, 'assigned', paste),
  });
  assert.equal(await page.evaluate(() => window.injected), undefined);
  // Chromium disables OPFS at file:// origins. Give the same self-contained
  // HTML a test origin fulfilled entirely from disk, with networking disabled.
  const handleContext = await browser.newContext({offline: true});
  const handlePage = await handleContext.newPage();
  handlePage.setDefaultTimeout(10000);
  handlePage.on('pageerror', error => pageErrors.push(error.message));
  const testOrigin = 'https://fixture.invalid/local-export.html';
  handlePage.on('request', request => {
    if (request.url() !== testOrigin || !request.isNavigationRequest()) remoteRequests.push(request.url());
  });
  await handlePage.route(testOrigin, route => route.fulfill({path: html, contentType: 'text/html'}));
  await handlePage.goto(testOrigin);
  await verifyDirectoryPickerAndStreamingSave(handlePage);
  assert.deepEqual(remoteRequests, []);
  assert.deepEqual(pageErrors, []);
  console.log('Offline Chromium verified folder, loose-file, and pasted-text downloads, streamed ZIP output, and write rollback.');
} finally {
  await browser?.close();
  await rm(working, {recursive: true, force: true});
}
