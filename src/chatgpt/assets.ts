import type { ArchiveFileSystem } from "../core/filesystem";
import { extensionFromMediaType, safePathSegment } from "../core/paths";
import { IncrementalSha256 } from "../core/sha256-stream";
import { sha256Hex } from "../core/hash";
import { prettyJson } from "../core/serialization";
import type { AssetRecord, ConversationAssetIndex, InventoryConversation, InventoryProject, JsonValue, ProjectAssetIndex, SafeFailure } from "../core/types";
import { decodeBase64, MAX_ASSET_CHUNK_BYTES } from "./asset-session";
import type { ChatGptTransport, DiscoveredWorkspace } from "./client";
import type { ChatGptConversationDetail } from "./envelopes";

interface DiscoveredAsset {
  logicalId: string;
  providerId: string | null;
  sourceMessageId: string | null;
  kind: AssetRecord["kind"];
  originalName: string | null;
  mediaType: string | null;
  rawDescriptor: JsonValue;
  inlineBytes?: Uint8Array;
}

export interface AssetCaptureSettings {
  maxFileBytes: number;
  maxConversationBytes: number;
  chunkBytes: number;
}

export const DEFAULT_ASSET_SETTINGS: AssetCaptureSettings = {
  maxFileBytes: 2_000_000_000,
  maxConversationBytes: 5_000_000_000,
  chunkBytes: MAX_ASSET_CHUNK_BYTES,
};

export class ChatGptAssetManager {
  private readonly downloaded = new Map<string, { sha256: string; path: string; byteSize: number; mediaType: string | null }>();

  constructor(private readonly options: {
    transport: ChatGptTransport;
    filesystem: ArchiveFileSystem;
    workspace: DiscoveredWorkspace;
    settings?: AssetCaptureSettings;
  }) {
    const settings = options.settings ?? DEFAULT_ASSET_SETTINGS;
    if (!Number.isInteger(settings.chunkBytes) || settings.chunkBytes < 1 || settings.chunkBytes > MAX_ASSET_CHUNK_BYTES) throw new Error("Asset chunk size is invalid.");
  }

  async capture(
    detail: ChatGptConversationDetail,
    inventory: InventoryConversation,
    previous?: ConversationAssetIndex,
  ): Promise<ConversationAssetIndex> {
    const descriptors = discoverAssets(detail);
    const reusable = previous?.schemaVersion === 1 && previous.conversationId === inventory.conversationId
      ? previous.assets : undefined;
    const assets = await this.captureDescriptors(descriptors, { conversationId: inventory.conversationId, projectId: null }, reusable);
    return {
      schemaVersion: 1,
      conversationId: inventory.conversationId,
      status: assets.some((asset) => asset.status === "failed") ? "partial" : "complete",
      assets,
    };
  }

  async captureProject(project: InventoryProject, previous?: ProjectAssetIndex): Promise<ProjectAssetIndex> {
    const descriptors = this.projectDescriptors(project);
    const reusable = previous?.schemaVersion === 1 && previous.projectId === project.projectId
      ? previous.assets : undefined;
    const assets = await this.captureDescriptors(descriptors, { conversationId: null, projectId: project.projectId }, reusable);
    return {
      schemaVersion: 1,
      projectId: project.projectId,
      status: assets.some((asset) => asset.status === "failed") ? "partial" : "complete",
      assets,
    };
  }

  /**
   * A project completion marker is reusable only when its descriptors AND actual
   * content-addressed bytes agree. No provider request is needed to verify it.
   */
  async validProjectCapture(project: InventoryProject, index: ProjectAssetIndex, expectedStatus: "complete" | "not_requested"): Promise<boolean> {
    if (index.schemaVersion !== 1 || index.projectId !== project.projectId || index.status !== expectedStatus
      || !Array.isArray(index.assets)) return false;
    if (expectedStatus === "not_requested") return index.assets.length === 0;
    const descriptors = this.projectDescriptors(project);
    if (descriptors.length !== index.assets.length) return false;
    const byId = new Map(index.assets.map(asset => [asset.logicalId, asset]));
    if (byId.size !== index.assets.length) return false;
    for (const descriptor of descriptors) {
      if (!await this.reusableRecord(descriptor, byId.get(descriptor.logicalId))) return false;
    }
    return true;
  }

  private projectDescriptors(project: InventoryProject): DiscoveredAsset[] {
    return project.files.map(file => ({
      logicalId: file.logicalId,
      providerId: file.providerId,
      sourceMessageId: null,
      kind: "upload",
      originalName: file.originalName,
      mediaType: file.mediaType,
      rawDescriptor: redactValue(file.rawDescriptor),
    }));
  }

  private matchesDescriptor(descriptor: DiscoveredAsset, asset: AssetRecord): boolean {
    return asset.logicalId === descriptor.logicalId && asset.providerId === descriptor.providerId
      && asset.sourceMessageId === descriptor.sourceMessageId && asset.kind === descriptor.kind
      && asset.originalName === descriptor.originalName
      && asset.adapter === (descriptor.inlineBytes ? "inline" : "chatgpt-file-download")
      && prettyJson(asset.rawDescriptor) === prettyJson(descriptor.rawDescriptor);
  }

  private async reusableRecord(descriptor: DiscoveredAsset, asset: AssetRecord | undefined): Promise<boolean> {
    if (!asset || !this.matchesDescriptor(descriptor, asset)) return false;
    if (descriptor.inlineBytes && asset.sha256 !== await sha256Hex(descriptor.inlineBytes)) return false;
    return verifyPhysicalAsset(this.options.filesystem, asset);
  }

  private async captureDescriptors(
    descriptors: DiscoveredAsset[],
    context: { conversationId: string | null; projectId: string | null },
    previouslyCaptured?: AssetRecord[],
  ): Promise<AssetRecord[]> {
    const assets: AssetRecord[] = [];
    let aggregateBytes = 0;
    const previous = new Map<string, AssetRecord>();
    const duplicates = new Set<string>();
    // One scan; a duplicated logical identity is never eligible for reuse.
    for (const asset of previouslyCaptured ?? []) {
      if (previous.has(asset.logicalId)) duplicates.add(asset.logicalId);
      else previous.set(asset.logicalId, asset);
    }
    for (const descriptor of descriptors) {
      let target: AssetRecord["repairTarget"];
      try {
        const stored = duplicates.has(descriptor.logicalId) ? undefined : previous.get(descriptor.logicalId);
        // A different owner may already have repaired these exact bytes. Rehash
        // them before reuse. Never infer shared identity from a filename or ID.
        if (stored && !descriptor.inlineBytes && this.matchesDescriptor(descriptor, stored)) {
          target = stored.status === "complete" ? objectIdentity(stored)
            : stored.status === "failed" && stored.repairTarget ? objectIdentity(stored.repairTarget) : undefined;
        }
        let candidate = stored;
        if (stored?.status === "failed" && target) {
          const { failure, repairTarget, ...record } = stored;
          candidate = { ...record, ...target, status: "complete" };
        }
        if (candidate && await this.reusableRecord(descriptor, candidate)) {
          aggregateBytes += candidate.byteSize!;
          if (aggregateBytes > this.settings().maxConversationBytes) {
            throw new AssetCaptureError("ASSET_SCOPE_LIMIT", "Conversation or project assets exceeded the configured byte limit.");
          }
          assets.push(candidate);
          continue;
        }
        const cacheKey = descriptor.inlineBytes
          ? null
          : `${descriptor.providerId ?? ""}\0${context.conversationId ?? ""}\0${context.projectId ?? ""}`;
        let physical = cacheKey ? this.downloaded.get(cacheKey) : undefined;
        if (physical && target && (physical.sha256 !== target.sha256 || physical.byteSize !== target.byteSize)) physical = undefined;
        if (!physical) {
          physical = descriptor.inlineBytes
            ? await this.persistChunks(descriptor, oneChunk(descriptor.inlineBytes))
            : await this.downloadRemote(descriptor, context, target);
          if (cacheKey) this.downloaded.set(cacheKey, physical);
        }
        aggregateBytes += physical.byteSize;
        if (aggregateBytes > this.settings().maxConversationBytes) throw new AssetCaptureError("ASSET_SCOPE_LIMIT", "Conversation or project assets exceeded the configured byte limit.");
        assets.push({
          logicalId: descriptor.logicalId,
          providerId: descriptor.providerId,
          sourceMessageId: descriptor.sourceMessageId,
          kind: descriptor.kind,
          originalName: descriptor.originalName,
          safeName: descriptor.originalName === null ? null : safePathSegment(descriptor.originalName),
          mediaType: physical.mediaType,
          byteSize: physical.byteSize,
          sha256: physical.sha256,
          relativePath: `../../${physical.path}`,
          adapter: descriptor.inlineBytes ? "inline" : "chatgpt-file-download",
          status: "complete",
          rawDescriptor: descriptor.rawDescriptor,
        });
      } catch (error) {
        assets.push({
          logicalId: descriptor.logicalId,
          providerId: descriptor.providerId,
          sourceMessageId: descriptor.sourceMessageId,
          kind: descriptor.kind,
          originalName: descriptor.originalName,
          safeName: descriptor.originalName === null ? null : safePathSegment(descriptor.originalName),
          mediaType: descriptor.mediaType,
          byteSize: null,
          sha256: null,
          relativePath: null,
          adapter: descriptor.inlineBytes ? "inline" : "chatgpt-file-download",
          status: "failed",
          ...(target ? { repairTarget: target } : {}),
          failure: safeFailure(error),
          rawDescriptor: descriptor.rawDescriptor,
        });
      }
    }
    return assets;
  }

  private async downloadRemote(descriptor: DiscoveredAsset, context: { conversationId: string | null; projectId: string | null }, target?: AssetRecord["repairTarget"]) {
    if (!descriptor.providerId) throw new AssetCaptureError("ASSET_PROVIDER_ID_MISSING", "Asset has no provider file identifier.");
    const response = await this.options.transport.request({
      operation: "asset_open",
      parameters: {
        fileId: descriptor.providerId,
        conversationId: context.conversationId,
        projectId: context.projectId,
      },
    }, this.options.workspace.accountId, 120_000);
    const opened = requireObject(response.body, "asset open response");
    const handleId = requiredString(opened.handleId, "asset handleId");
    const expectedBytes = optionalNonNegativeInteger(opened.expectedBytes);
    if (expectedBytes !== null && expectedBytes > this.settings().maxFileBytes) {
      await this.close(handleId);
      throw new AssetCaptureError("ASSET_FILE_LIMIT", "Asset exceeds the configured file byte limit.");
    }
    const mediaType = optionalString(opened.mediaType) ?? descriptor.mediaType;
    try {
      return await this.persistChunks({ ...descriptor, mediaType }, this.remoteChunks(handleId), expectedBytes, target);
    } finally {
      await this.close(handleId);
    }
  }

  private async *remoteChunks(handleId: string): AsyncIterable<Uint8Array> {
    let offset = 0;
    let total = 0;
    while (true) {
      const response = await this.options.transport.request({
        operation: "asset_chunk",
        parameters: { handleId, offset, length: this.settings().chunkBytes },
      }, this.options.workspace.accountId, 120_000);
      const body = requireObject(response.body, "asset chunk response");
      if (requiredString(body.handleId, "asset chunk handleId") !== handleId) throw new AssetCaptureError("ASSET_HANDLE_MISMATCH", "Asset chunk returned a different handle.");
      if (optionalNonNegativeInteger(body.offset) !== offset) throw new AssetCaptureError("ASSET_OFFSET_MISMATCH", "Asset chunk returned a different offset.");
      const bytes = decodeBase64(requiredString(body.dataBase64, "asset chunk data"));
      if (bytes.byteLength !== optionalNonNegativeInteger(body.byteLength)) throw new AssetCaptureError("ASSET_LENGTH_MISMATCH", "Asset chunk byte count did not match its payload.");
      if (bytes.byteLength === 0 && body.eof !== true) throw new AssetCaptureError("ASSET_OFFSET_STALL", "Asset download returned an empty non-terminal chunk.");
      total += bytes.byteLength;
      if (total > this.settings().maxFileBytes) throw new AssetCaptureError("ASSET_FILE_LIMIT", "Asset exceeded the configured file byte limit.");
      yield bytes;
      offset += bytes.byteLength;
      if (body.eof === true) return;
      if (optionalNonNegativeInteger(body.nextOffset) !== offset) throw new AssetCaptureError("ASSET_OFFSET_MISMATCH", "Asset next offset did not advance correctly.");
    }
  }

  private async persistChunks(descriptor: DiscoveredAsset, chunks: AsyncIterable<Uint8Array>,
    expectedBytes: number | null = null, target?: AssetRecord["repairTarget"]) {
    const stagingPath = `staging/assets/${crypto.randomUUID()}.part`;
    const hash = new IncrementalSha256();
    let byteSize = 0;
    let prefix = new Uint8Array();
    async function* hashing(): AsyncIterable<Uint8Array> {
      for await (const chunk of chunks) {
        hash.update(chunk);
        byteSize += chunk.byteLength;
        if (prefix.byteLength < 32) {
          const next = new Uint8Array(Math.min(32, prefix.byteLength + chunk.byteLength));
          next.set(prefix);
          next.set(chunk.subarray(0, next.byteLength - prefix.byteLength), prefix.byteLength);
          prefix = next;
        }
        yield chunk;
      }
    }
    try {
      await this.options.filesystem.writeByteChunksAtomic(stagingPath, hashing());
      const sha256 = hash.digestHex();
      const extension = extensionFromMediaType(descriptor.mediaType, prefix);
      const finalPath = target ? target.relativePath.slice(6) : `assets/${sha256}.${extension}`;
      if (byteSize === 0) throw new AssetCaptureError("ASSET_EMPTY", "A downloaded asset has no bytes.");
      if (expectedBytes !== null && byteSize !== expectedBytes) {
        throw new AssetCaptureError("ASSET_TOTAL_MISMATCH", "Asset byte count did not match the signed download descriptor.");
      }
      if (target && (sha256 !== target.sha256 || byteSize !== target.byteSize)) {
        throw new AssetCaptureError("ASSET_REPAIR_MISMATCH", "Replacement does not match the previously captured attachment.");
      }
      const present = await hashFile(this.options.filesystem, finalPath).catch(() => null);
      if (!present || present.sha256 !== sha256 || present.byteSize !== byteSize) {
        // The name is content-addressed, but an older physical file may be
        // corrupt. Copy only already-hashed staged bytes, then re-read and
        // verify the repaired destination. No trusted raw evidence is changed.
        await this.options.filesystem.writeByteChunksAtomic(finalPath, this.options.filesystem.readByteChunks(stagingPath));
      }
      const verified = await hashFile(this.options.filesystem, finalPath);
      if (verified.sha256 !== sha256 || verified.byteSize !== byteSize) throw new AssetCaptureError("ASSET_FINAL_HASH_MISMATCH", "Content-addressed asset verification failed.");
      return { sha256, path: finalPath, byteSize, mediaType: descriptor.mediaType };
    } finally {
      if (await this.options.filesystem.exists(stagingPath)) await this.options.filesystem.remove(stagingPath);
    }
  }

  private async close(handleId: string): Promise<void> {
    await this.options.transport.request({ operation: "asset_close", parameters: { handleId } }, this.options.workspace.accountId).catch(() => undefined);
  }

  private settings(): AssetCaptureSettings {
    return this.options.settings ?? DEFAULT_ASSET_SETTINGS;
  }
}

export function discoverAssets(detail: ChatGptConversationDetail): DiscoveredAsset[] {
  const output: DiscoveredAsset[] = [];
  for (const node of Object.values(detail.mapping)) {
    if (!node.message) continue;
    visit(node.message.content as unknown as JsonValue, `message-${node.message.id}-content`, node.message.id, output);
    visit((node.message.metadata ?? {}) as unknown as JsonValue, `message-${node.message.id}-metadata`, node.message.id, output);
  }
  return output.filter((asset, index) => output.findIndex((candidate) => candidate.logicalId === asset.logicalId) === index);
}

/** Re-derive logical references from provider content; no transport or file effects. */
export async function assetReferenceFindings(detail: ChatGptConversationDetail, index: ConversationAssetIndex, conversationId: string, allowNotRequested = false): Promise<Array<{ code: string; message: string }>> {
  const findings: Array<{ code: string; message: string }> = [];
  const add = (code: string, message: string) => findings.push({ code, message });
  if (index.schemaVersion !== 1 || index.conversationId !== conversationId) add("ASSET_INDEX_IDENTITY", "Conversation asset index identity is invalid.");
  const descriptors = discoverAssets(detail);
  if (index.status === "not_requested") {
    if (index.assets.length) add("ASSET_INDEX_STATUS", "Unrequested asset index contains downloaded references.");
    if (descriptors.length && !allowNotRequested) add("ASSET_NOT_CAPTURED", "Raw asset references exist but asset capture was not requested.");
    return findings;
  }
  const actualStatus = index.assets.some(asset => asset.status === "failed") ? "partial" : "complete";
  if (index.status !== actualStatus || index.assets.some(asset => asset.status !== "complete" && asset.status !== "failed")) add("ASSET_INDEX_STATUS", "Asset status disagrees with logical reference records.");
  if (prettyJson(descriptors.map(asset => asset.logicalId).sort()) !== prettyJson(index.assets.map(asset => asset.logicalId).sort())) add("ASSET_REFERENCE_SET_MISMATCH", "Raw messages and logical asset references differ.");
  for (const descriptor of descriptors) {
    const asset = index.assets.find(asset => asset.logicalId === descriptor.logicalId);
    if (!asset) continue;
    if (asset.providerId !== descriptor.providerId || asset.sourceMessageId !== descriptor.sourceMessageId || asset.kind !== descriptor.kind
      || prettyJson(asset.rawDescriptor) !== prettyJson(descriptor.rawDescriptor)) add("ASSET_REFERENCE_CONTENT_MISMATCH", "Logical asset reference disagrees with raw descriptor.");
    if (descriptor.inlineBytes && asset.status === "complete" && (asset.sha256 !== await sha256Hex(descriptor.inlineBytes) || asset.byteSize !== descriptor.inlineBytes.byteLength)) add("ASSET_INLINE_CONTENT_MISMATCH", "Stored inline asset does not match raw message bytes.");
  }
  return findings;
}

export class AssetCaptureError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AssetCaptureError";
  }
}

/**
 * Check real stored bytes, not an asset index hash or a completion marker.
 * AssetRecord.relativePath uses the archive-root ../../assets/ convention.
 * Paths other than the exact content-addressed asset store are never followed.
 */
function objectIdentity(asset: Pick<AssetRecord, "sha256" | "byteSize" | "relativePath">): AssetRecord["repairTarget"] {
  if (typeof asset.sha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(asset.sha256)
    || typeof asset.byteSize !== "number" || !Number.isSafeInteger(asset.byteSize) || asset.byteSize <= 0
    || typeof asset.relativePath !== "string") return undefined;
  const path = asset.relativePath.startsWith("../../") ? asset.relativePath.slice(6) : "";
  if (!/^assets\/[0-9a-f]{64}\.[A-Za-z0-9_-]{1,12}$/.test(path)
    || !path.startsWith(`assets/${asset.sha256}.`)) return undefined;
  return { sha256: asset.sha256, byteSize: asset.byteSize, relativePath: asset.relativePath };
}

export async function verifyPhysicalAsset(filesystem: ArchiveFileSystem, asset: AssetRecord): Promise<boolean> {
  const target = asset.status === "complete" ? objectIdentity(asset) : undefined;
  if (!target) return false;
  try {
    const measured = await hashFile(filesystem, target.relativePath.slice(6));
    return measured.byteSize === target.byteSize && measured.sha256 === target.sha256;
  } catch {
    return false; // Missing/denied/short-read files are never successfully resumed.
  }
}

export async function verifyPhysicalAssetRecords(filesystem: ArchiveFileSystem, records: AssetRecord[]): Promise<boolean> {
  for (const asset of records) if (!await verifyPhysicalAsset(filesystem, asset)) return false;
  return true;
}

async function hashFile(filesystem: ArchiveFileSystem, path: string): Promise<{ sha256: string; byteSize: number }> {
  const hash = new IncrementalSha256();
  let byteSize = 0;
  for await (const chunk of filesystem.readByteChunks(path)) {
    hash.update(chunk);
    byteSize += chunk.byteLength;
  }
  return { sha256: hash.digestHex(), byteSize };
}

function visit(value: JsonValue, path: string, messageId: string, output: DiscoveredAsset[]): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => visit(child, `${path}-${index}`, messageId, output));
    return;
  }
  if (!value || typeof value !== "object") return;
  const object = value as Record<string, JsonValue>;
  const contentType = optionalString(object.content_type) ?? optionalString(object.type) ?? "";
  const rawPointer = optionalString(object.asset_pointer) ?? optionalString(object.file_id);
  const dataUrl = rawPointer?.startsWith("data:") ? parseDataUrl(rawPointer) : null;
  const providerId = dataUrl ? null : providerIdFromPointer(rawPointer);
  if (providerId || dataUrl) {
    output.push({
      logicalId: `${path}-${providerId ?? "inline"}`,
      providerId,
      sourceMessageId: messageId,
      kind: assetKind(contentType),
      originalName: optionalString(object.name) ?? optionalString(object.filename),
      mediaType: dataUrl?.mediaType ?? optionalString(object.mime_type) ?? optionalString(object.mimeType),
      rawDescriptor: redactDescriptor(object),
      ...(dataUrl === null ? {} : { inlineBytes: dataUrl.bytes }),
    });
  }
  if (["canvas", "textdoc", "code_edit"].includes(contentType)) {
    const text = optionalString(object.text) ?? optionalString(object.content);
    if (text !== null) output.push({
      logicalId: `${path}-canvas`, providerId: null, sourceMessageId: messageId, kind: "canvas",
      originalName: optionalString(object.name), mediaType: "text/plain", rawDescriptor: redactDescriptor(object),
      inlineBytes: new TextEncoder().encode(text),
    });
  }
  for (const [key, child] of Object.entries(object)) {
    if (key === "asset_pointer" && typeof child === "string") continue;
    visit(child, `${path}-${safePathSegment(key, "field", 60)}`, messageId, output);
  }
}

function providerIdFromPointer(value: string | null): string | null {
  if (!value) return null;
  const stripped = value.replace(/^(?:sediment|file-service):\/\//, "");
  return /^[A-Za-z0-9_-]{1,256}$/.test(stripped) ? stripped : null;
}

function parseDataUrl(value: string): { mediaType: string; bytes: Uint8Array } | null {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value);
  if (!match) return null;
  try {
    const mediaType = match[1] || "application/octet-stream";
    const bytes = match[2] ? decodeBase64(match[3]!) : new TextEncoder().encode(decodeURIComponent(match[3]!));
    return { mediaType, bytes };
  } catch {
    return null;
  }
}

function redactDescriptor(value: Record<string, JsonValue>): JsonValue {
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactValue(child)]));
}

function redactValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    if (value.startsWith("data:")) return `[inline data omitted: ${value.length} characters]`;
    try {
      const url = new URL(value);
      if (url.protocol === "http:" || url.protocol === "https:") {
        url.search = "";
        url.hash = "";
        return url.toString();
      }
    } catch {
      // Ordinary strings remain unchanged.
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactValue(child)]));
  return value;
}

function assetKind(contentType: string): AssetRecord["kind"] {
  if (contentType.includes("image")) return "generated_image";
  if (contentType.includes("audio")) return "audio";
  if (contentType.includes("video")) return "video";
  if (contentType.includes("canvas") || contentType.includes("textdoc")) return "canvas";
  if (contentType.includes("research")) return "research";
  if (contentType.includes("file")) return "upload";
  return "unknown";
}

function requireObject(value: JsonValue, name: string): Record<string, JsonValue> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AssetCaptureError("ASSET_RESPONSE_INVALID", `${name} must be an object.`);
  return value;
}

function requiredString(value: JsonValue | undefined, name: string): string {
  if (typeof value !== "string" || !value) throw new AssetCaptureError("ASSET_RESPONSE_INVALID", `${name} must be a non-empty string.`);
  return value;
}

function optionalString(value: JsonValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function optionalNonNegativeInteger(value: JsonValue | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeFailure(error: unknown): SafeFailure {
  const candidate = error as { code?: unknown; retryable?: unknown; correlationId?: unknown } | null;
  return {
    code: typeof candidate?.code === "string" ? candidate.code : "ASSET_CAPTURE_FAILED",
    message: error instanceof Error ? error.message : "Asset capture failed.",
    retryable: candidate?.retryable === true,
    correlationId: typeof candidate?.correlationId === "string" ? candidate.correlationId : crypto.randomUUID(),
  };
}

async function* oneChunk(value: Uint8Array): AsyncIterable<Uint8Array> {
  yield value;
}
