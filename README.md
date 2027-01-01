# ChatGPTExporter

ChatGPTExporter is a local, resumable browser extension for archiving the ChatGPT web history available to your signed-in account. It inventories main, archived, project, shared, and explicitly selected workspace scopes before downloading conversation graphs, account artifacts, and referenced files.

Authentication stays inside the normal `chatgpt.com` page. The extension never asks for a token or cookie, has no backend or telemetry, and writes only to a directory you choose.

This is an independent community project and is not affiliated with or endorsed by OpenAI. ChatGPT's private web endpoints can change; retain raw evidence and review the compatibility notes before relying on a new release.

## What it preserves

- Every conversation found by normally terminating main, archived, project, and shared inventory chains.
- Separate histories for every explicitly selected accessible workspace.
- Nodes and branches returned by legacy graph responses, or the returned current branch from plural paginated responses. Plural termination does not prove all sibling versions were returned.
- Citations, browsing/tool/code records, Canvas content, completed deep research, unknown future content blocks, and raw provider extensions.
- Uploaded files, generated images, audio, video, inline binaries, research files, and project-level files when ChatGPT permits retrieval.
- Memories, custom instructions, settings, beta-feature settings, and sanitized workspace/session metadata as auxiliary account artifacts.
- Previous local conversations that disappear from a later remote inventory, marked absent rather than deleted.

## Inspect and copy files already on your phone

Open the built **ChatGPT-local-export.html** in a browser. Choose a folder, individual
files, or text you copied from a chat. You can search the selected paths, preview a
file, and save a local ZIP. This page runs offline and needs no account, app install,
or emailed export. The desktop extension below handles signed-in history capture.

The ZIP has a `layout.tsv` and a `payload/` directory. Each inventory row records
the source path components, the corresponding ZIP member and its size in bytes.
Original files are copied byte for byte. The manifest preserves the source spelling
when case collisions or unsafe names need a substitute in the ZIP.

| Source | What the picker establishes |
| --- | --- |
| Directory handle | Selected root name, returned subdirectories (including empty ones) and files |
| Folder as file list | Selected file paths and their parent names. Empty directories are unknown |
| Individual files | Selected filenames and bytes. Parent directories are unknown |
| Copied chat text | UTF-8 rendition of the pasted text with an assigned filename. Source path and speaker are unknown |

An unreadable entry stops the folder capture. Browser visibility is limited to the
selection; it does not establish the layout of ChatGPT's private Android storage.
A saved link stays text. The page never follows it. ZIPs are bounded to 10,000 source
entries and classic ZIP size limits. The download-only fallback holds up to 64 MiB;
a supported save-file picker streams larger selections directly to disk.

On a build host, `npm ci` and `npm run build` produce
`dist/portable/ChatGPT-local-export.html`. Copy that single file to the phone.
The browser acceptance workflow also attaches it with the desktop extension ZIP.

## Install from source

Requirements are Node.js 20+ and a Chromium browser that supports Manifest V3 and the File System Access API.

```sh
git clone https://github.com/dilapidated-shed/ChatGPTExporter.git
cd ChatGPTExporter
npm ci
npm run check
npm run test:e2e
npm run build
```

Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `dist/extension`. Click the extension icon to open its dashboard.

## Native Android candidate

Choose a workspace after signing in, then use **Capture / resume**. The native
worker saves main and archived conversation graphs privately. You can pause,
cancel, resume, validate saved files, or read saved conversations offline.
**Save last captured workspace as JSON** revalidates the archive and asks the
Android document picker for a destination. The saved `conversations.json`
contains the original graphs. Use **Copy archive to folder** to retain the
listings, receipts and derived views as well. Keep both forms private.

The app uses direct DEX callbacks and C11. Only the first-party ChatGPT page
handles session credentials. Project, shared and attachment capture remain
outside the Android scope. Device sign-in, cloud synchronization and update
compatibility require separate checks. See the
[Android integration notes](android/CAPTURE_INTEGRATION.md).

## Export your history

1. Open a normal signed-in `https://chatgpt.com/` tab.
2. In the extension dashboard, find the tab and explicitly select the workspaces to archive.
3. Run preflight, then choose a parent directory. Each workspace receives an isolated `ChatGPTExport-<fingerprint>` directory.
4. Select inventory scopes, build the inventory, review its aggregate counts and termination evidence, and confirm it.
5. Start or resume capture. You can pause before the next request, resume, cancel safely, or rerun to retry incomplete records.
6. Review the reported terminal state and findings. The repaired audit independently validates retained raw evidence, but a local `complete` result covers only captured provider-returned conversations or current branches—not the entire provider account or all sibling versions. `conversations complete / assets partial` identifies explicit file exceptions; `incomplete` means the archive is not accepted.
7. Read `reports/validation.md` inside each workspace archive. Use **Revalidate only** to prove local files without contacting ChatGPT.

Do not run multiple exporters against the same account simultaneously. The default 250 ms delay, concurrency 1, and batch size 10 are deliberately conservative.

## Archive and import contract

Raw listing/detail/batch revisions are append-preserving under `source/`. Normalized JSON, Markdown, indexes, and reports are derived and rebuildable. Completion markers are written last and contain hashes of every required conversation artifact.

The browser archive's advertised Agent Session Archive interface is shown below.
Consumer compatibility remains **unqualified** in this integration: the maintained
adapter source/runtime could not be located for an actual run. Native disk layout
also requires consumer integration; it does not yet use the browser directory layout.

```sh
asm web-import /private/ChatGPTExport-WORKSPACE-FINGERPRINT \
  --provider chatgpt-web --account-label personal --dry-run --json
```

See [archive contract](docs/ARCHIVE_CONTRACT.md), [Architecture](docs/ARCHITECTURE.md), [web contract](docs/WEB_CONTRACT.md), [privacy model](docs/PRIVACY.md), and [troubleshooting](docs/TROUBLESHOOTING.md) for the operational details.

## Import an existing conversation export

On a Node.js 22 host, run the offline importer on a ChatGPT conversation JSON
file or a ZIP containing `conversations.json` or numbered conversation JSON
members. From a prepared source checkout, use a fresh output directory under
an existing private parent outside the checkout.

```sh
npm run import:offline -- --file /private/export.zip --output /private/verified-export
npm run verify:offline -- /private/verified-export --source-sha256 SOURCE_SHA256
```

Supply the original file's SHA-256 from your acquisition receipt. When an
authorized Drive client has already verified a resumed download, give the
importer that local file. Direct reads also support `--drive-id FILE_ID` via
`google-drive-files`, or `--github-repo OWNER/REPO --github-path PATH` via
`gh`. Use `--github-ref` to pin the GitHub input. These adapters reuse the
local client authorization. The import itself requires no ChatGPT session.

The verifier replays the retained original file and checks raw records,
derived views, and index membership from disk. The receipt covers records
in the supplied file. Provider-wide completeness stays unknown and
attachments stay outside this import. Conversation records have a 64 MiB
default limit. Use `--max-bytes` and `--max-record-bytes` to bound work
for the target machine.

`npm run package` builds a separate `ChatGPTExporter-*-offline.zip`. Extract
it to a trusted code directory and run the corresponding `scripts/*.mjs`
entry points with Node.js 22. No npm packages are needed alongside the
private archive.

## Verify a captured browser archive on a host

Use an existing browser capture directory with owner-only access. On a Node.js
22 host, run the following from a prepared checkout.

```text
npm run verify:browser -- /private/capture --index /private/new-index.jsonl --source-sha256 SOURCE_SHA256
```

The packaged equivalent is `node /trusted/exporter/scripts/verify-browser.mjs`
with the same arguments. The command replays the browser audit locally against
the retained inventory and raw graph evidence. It leaves all original archive
files intact, including the browser's saved reports. An incomplete inventory
or conversation fails verification. If the conversations verify and assets
are partial, the receipt preserves that terminal state. The graph and version
coverage remain unknown at provider scope. A replayed current-branch stream
uses the `current_branch` coverage label.

The success receipt goes to stdout. It identifies the browser source as
`chatgpt-web` and includes the inventory coverage, workspace fingerprint, raw
directory SHA-256 and regenerated index SHA-256. The optional JSONL index
records each audited conversation's exact raw file path, digest, size,
retrieval source, graph coverage and whether it was absent from the current
inventory. Resolve relative paths against the original capture directory.
The index needs a new filename under an owner-only directory outside the
capture and code checkout.

The directory digest hashes one compact JSON array
`[relativePath, byteLength, fileSha256]` followed by LF per regular file,
in JavaScript's default string sort order by relative path. Relative
paths use `/` separators. The digest covers the exact saved directory
files, including the original derived files. Record the digest at
acquisition before transport. Supply it after restore to pin the input,
or omit it for independent audit and an observed digest. Stop capture
before verifying the directory and keep the receipt and index private.

### Transfer a stopped browser capture through Drive

On a Linux host with Python 3.9+ and Node 22, the offline package can turn a
verified browser directory into a reproducible, uncompressed ZIP. ZIP64 supports
large individual files. Put the new ZIP in the private inbox used by the Drive
archive writer. Keep the emitted ZIP and directory SHA-256 values in a private
acquisition receipt, separate from the remote bytes.

```text
python3 /trusted/exporter/scripts/browser-transfer.py pack /private/capture /private/inbox/capture.zip
```

After the Drive client restores that ZIP into a new local file, verify both
identities and reconstruct the browser directory. Supply a new output name
under an owner-only parent. The verified directory is `/private/recovered/capture`;
use it as the browser source in Takeout-SVM. This command accepts ZIPs written
by the pack operation. Official provider export ZIPs go to the offline importer.

```text
python3 /trusted/exporter/scripts/browser-transfer.py unpack /private/restored.zip /private/recovered --zip-sha256 ZIP_SHA256 --source-sha256 DIRECTORY_SHA256
```

## Development

```sh
npm test
npm run typecheck
npm run privacy:check
npm run test:e2e
npm run package
```

The project has no runtime dependencies. Playwright, Vitest, TypeScript, and esbuild are development-only. Contributions must use synthetic fixtures and pass the staged privacy scanner; see [CONTRIBUTING.md](CONTRIBUTING.md).

## License and provenance

ChatGPTExporter is MIT licensed. Narrow storage, dashboard, and build primitives were adapted from GrokExporter, and current endpoint/content-shape research was informed by pinned MIT upstream projects. Exact revisions and accepted/rejected ideas are recorded in [UPSTREAM_RESEARCH.md](docs/UPSTREAM_RESEARCH.md).

## Private web API research reference

[The pinned ChatGPT web API reference](docs/chatgpt-web-api/README.md) records source snapshots, observed endpoint contracts, cohort-dependent behavior, and provenance. It is historical research material, **not** the maintained exporter implementation; the runnable extension remains under `src/`.
