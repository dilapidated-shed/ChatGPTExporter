import { constants, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { auditArchive, type ArchiveAuditReport } from "../src/chatgpt/audit";
import type { ConversationCoverage } from "../src/chatgpt/evidence";
import type { RawCompletionMarker } from "../src/core/capture-store";
import type { ArchiveFileSystem } from "../src/core/filesystem";
import { assertSafeRelativePath, conversationBasePath } from "../src/core/paths";

const INDEX_PATH = "indexes/conversations.jsonl";
const DIGEST = /^[a-f0-9]{64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

interface AuditedRow {
  conversationId: string;
  logicalKey: string;
  rawPath: string;
  coverage?: ConversationCoverage;
  absentFromCurrentInventory?: boolean;
}

function privateDirectory(state: BigIntStats): boolean {
  return state.isDirectory() && !(state.mode & 0o077n)
    && (typeof process.getuid !== "function" || state.uid === BigInt(process.getuid()));
}

function checkedPath(relative: string): string {
  assertSafeRelativePath(relative);
  if (relative.includes("\\") || /[\u0000-\u001f\u007f]/.test(relative)) throw new Error("Unsafe browser archive path.");
  return relative;
}

function signature(state: BigIntStats): string {
  return [state.dev, state.ino, state.mode, state.uid, state.size, state.mtimeNs, state.ctimeNs].join(":");
}

async function inspectTree(root: string): Promise<Map<string, BigIntStats>> {
  const states = new Map<string, BigIntStats>();
  async function scan(relative: string): Promise<void> {
    const absolute = path.join(root, relative);
    const state = await lstat(absolute, { bigint: true });
    states.set(relative, state);
    if (state.isFile()) return;
    if (!state.isDirectory()) throw new Error("Browser archive contains a symlink or special entry.");
    for (const name of (await readdir(absolute)).sort()) {
      await scan(checkedPath(relative ? `${relative}/${name}` : name));
    }
  }
  await scan("");
  if (!privateDirectory(states.get("")!)) throw new Error("Archive root is not a private directory.");
  return states;
}

/** Browser audit's regenerated files live in an overlay. Source handles are read-only. */
class BrowserSnapshot implements ArchiveFileSystem {
  private readonly derived = new Map<string, Uint8Array>();

  constructor(private readonly root: string, private readonly states: Map<string, BigIntStats>) {}

  async writeTextAtomic(relative: string, content: string): Promise<void> {
    this.derived.set(checkedPath(relative), encoder.encode(content));
  }

  async writeBytesAtomic(): Promise<void> { throw new Error("Unexpected byte write from browser audit."); }
  async writeByteChunksAtomic(): Promise<void> { throw new Error("Unexpected streamed write from browser audit."); }
  async remove(): Promise<void> { throw new Error("Unexpected deletion from browser audit."); }

  async readText(relative: string): Promise<string | undefined> {
    const bytes = await this.readBytes(relative);
    return bytes === undefined ? undefined : decoder.decode(bytes);
  }

  async readBytes(relative: string): Promise<Uint8Array | undefined> {
    if (!await this.exists(relative)) return undefined;
    const chunks: Uint8Array[] = [];
    for await (const chunk of this.readByteChunks(relative)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async *readByteChunks(relative: string, chunkSize = 1_048_576): AsyncIterable<Uint8Array> {
    const generated = this.derived.get(checkedPath(relative));
    if (generated !== undefined) {
      for (let start = 0; start < generated.byteLength; start += chunkSize) yield generated.subarray(start, start + chunkSize);
      return;
    }
    yield* this.readSource(relative, chunkSize);
  }

  async exists(relative: string): Promise<boolean> {
    return this.derived.has(checkedPath(relative)) || this.states.get(relative)?.isFile() === true;
  }

  async listPaths(prefix = ""): Promise<string[]> {
    if (prefix) checkedPath(prefix);
    return [...new Set([...this.sourcePaths(), ...this.derived.keys()])].sort()
      .filter((relative) => !prefix || relative === prefix || relative.startsWith(`${prefix}/`));
  }

  sourcePaths(): string[] {
    return [...this.states].filter(([, state]) => state.isFile()).map(([relative]) => relative).sort();
  }

  async assertStable(): Promise<void> {
    const final = await inspectTree(this.root);
    if (final.size !== this.states.size) throw new Error("Browser archive changed during verification.");
    for (const [relative, before] of this.states) {
      const after = final.get(relative);
      if (!after || signature(before) !== signature(after)) throw new Error("Browser archive changed during verification.");
    }
  }

  async *readSource(relative: string, chunkSize = 1_048_576): AsyncIterable<Uint8Array> {
    const absolute = path.join(this.root, checkedPath(relative));
    const expected = this.states.get(relative);
    if (!expected?.isFile() || await realpath(absolute) !== absolute) throw new Error("Unsafe or missing browser archive file.");
    const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (signature(expected) !== signature(await file.stat({ bigint: true }))) throw new Error("Browser archive file changed.");
      for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: chunkSize })) yield chunk;
      if (signature(expected) !== signature(await file.stat({ bigint: true }))) throw new Error("Browser archive file changed.");
    } finally {
      await file.close();
    }
  }
}

async function sourceFingerprint(snapshot: BrowserSnapshot): Promise<{ sha256: string; files: Map<string, { sha256: string; bytes: number }> }> {
  const identity = createHash("sha256");
  const files = new Map<string, { sha256: string; bytes: number }>();
  for (const relative of snapshot.sourcePaths()) {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of snapshot.readSource(relative)) {
      hash.update(chunk);
      bytes += chunk.byteLength;
    }
    const sha256 = hash.digest("hex");
    files.set(relative, { sha256, bytes });
    identity.update(JSON.stringify([relative, bytes, sha256]) + "\n");
  }
  return { sha256: identity.digest("hex"), files };
}

async function browserIndex(
  snapshot: BrowserSnapshot,
  report: ArchiveAuditReport,
  files: Map<string, { sha256: string; bytes: number }>,
): Promise<{ content: string; conversations: number }> {
  const generated = await snapshot.readText(INDEX_PATH);
  if (generated === undefined || !DIGEST.test(report.workspaceFingerprint) && !/^[a-f0-9]{32}$/.test(report.workspaceFingerprint)) {
    throw new Error("Browser audit did not produce the expected workspace index.");
  }
  const coverageById = new Map(report.conversationCoverage.map((entry) => [entry.conversationId, entry.coverage]));
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const line of generated.split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as AuditedRow;
    const base = conversationBasePath(row.conversationId);
    const markerText = await snapshot.readText(`${base}/raw-complete.json`);
    const marker = markerText === undefined ? undefined : JSON.parse(markerText) as RawCompletionMarker;
    const source = files.get(row.rawPath);
    const coverage = coverageById.get(row.conversationId);
    if (seen.has(row.conversationId) || !source || !coverage || !marker
      || row.logicalKey !== `${report.workspaceFingerprint}/${row.conversationId}`
      || row.rawPath !== `${base}/source/detail-${source.sha256}.json`
      || marker.detailPath !== row.rawPath || marker.detailHash !== source.sha256
      || !["batch", "single", "shared", "current"].includes(marker.retrievalSource)) {
      throw new Error("Browser handoff could not bind audited graph to its source file.");
    }
    seen.add(row.conversationId);
    rows.push(JSON.stringify({
      conversationId: row.conversationId,
      logicalKey: row.logicalKey,
      rawPath: row.rawPath,
      rawSha256: source.sha256,
      rawBytes: source.bytes,
      retrievalSource: marker.retrievalSource,
      coverage,
      absentFromCurrentInventory: row.absentFromCurrentInventory === true,
    }));
  }
  if (rows.length !== report.completeConversationCount + report.extraRetainedConversationCount || rows.length !== coverageById.size) {
    throw new Error("Browser handoff record count does not match independent audit.");
  }
  return { content: rows.length ? rows.join("\n") + "\n" : "", conversations: rows.length };
}

function within(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

async function publishIndex(filename: string, content: string, archive: string, checkout: string): Promise<void> {
  const resolved = path.resolve(filename);
  const parent = await realpath(path.dirname(resolved));
  if (within(parent, archive) || within(parent, checkout) || !privateDirectory(await lstat(parent, { bigint: true }))) {
    throw new Error("Index output requires a private directory outside the archive and source checkout.");
  }
  const pending = await mkdtemp(path.join(parent, ".browser-handoff-"));
  try {
    const temporary = path.join(pending, "index.jsonl");
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await link(temporary, path.join(parent, path.basename(resolved)));
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

export async function verifyBrowserArchive(directory: string, options: {
  index?: string;
  sourceSha256?: string;
  checkout: string;
}) {
  const input = path.resolve(directory);
  if (!privateDirectory(await lstat(input, { bigint: true }))) throw new Error("Archive root is not a private directory.");
  const archive = await realpath(input);
  const snapshot = new BrowserSnapshot(archive, await inspectTree(archive));
  const report = await auditArchive({ filesystem: snapshot, extensionVersion: "host-browser-replay/1" });
  if (report.terminalState === "incomplete") throw new Error("Browser audit rejected conversation or inventory evidence.");
  const source = await sourceFingerprint(snapshot);
  if (options.sourceSha256 !== undefined && source.sha256 !== options.sourceSha256) throw new Error("Browser source SHA-256 does not match.");
  const index = await browserIndex(snapshot, report, source.files);
  await snapshot.assertStable();
  if (options.index !== undefined) await publishIndex(options.index, index.content, archive, await realpath(options.checkout));
  return {
    schemaVersion: 1,
    provider: "chatgpt-web",
    completionState: "browser_archive_verified",
    sourceSha256: source.sha256,
    indexSha256: createHash("sha256").update(index.content).digest("hex"),
    conversations: index.conversations,
    workspaceFingerprint: report.workspaceFingerprint,
    terminalState: report.terminalState,
    inventoryCoverage: report.inventoryCoverage,
    inventoryDiscovery: {
      traversalComplete: report.inventoryDiscovery.traversalComplete === true,
      providerSnapshot: "unverified",
      offsetInstability: report.inventoryDiscovery.offsetInstability === true,
    },
    providerGraphCoverage: report.providerGraphCoverage,
    versionCoverage: report.versionCoverage,
  };
}
