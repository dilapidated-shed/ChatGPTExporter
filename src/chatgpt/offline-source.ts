import { graphFindings } from "./capture";
import { parseConversationDetail } from "./envelopes";
import { normalizeConversation } from "./normalize";
import { renderConversationMarkdown } from "../core/markdown";
import { offlineConversationBasePath } from "../core/paths";
import { prettyJson } from "../core/serialization";
import type { InventoryConversation, JsonValue, NormalizedConversation } from "../core/types";

const OFFLINE_NORMALIZER_VERSION = "chatgpt-web-v2";

/**
 * Projection of an explicitly supplied file. This is NOT a ChatGPT web capture:
 * there is no session, inventory enumeration, provider snapshot or asset fetch.
 */
export interface OfflineProjection {
  conversationId: string;
  directory: string;
  raw: string;
  normalized: string;
  markdown: string;
}

function objectsFromSuppliedSource(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.conversations)) return record.conversations;
    if (record.mapping && typeof record.mapping === "object") return [value];
  }
  throw new Error("Offline source must be a conversation array, one conversation, or an object containing a conversations array.");
}

export function projectOfflineConversations(value: unknown, inputSha256: string): OfflineProjection[] {
  if (!/^[0-9a-f]{64}$/.test(inputSha256)) throw new Error("Source digest is invalid.");
  const workspaceFingerprint = "offline-" + inputSha256.slice(0, 24);
  const output: OfflineProjection[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();

  for (const raw of objectsFromSuppliedSource(value)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Offline conversation must be an object.");
    const source = raw as Record<string, unknown>;
    const id = source.id ?? source.conversation_id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) {
      throw new Error("Offline conversation has an invalid identifier.");
    }
    const directory = offlineConversationBasePath(id);
    if (seenIds.has(id) || seenPaths.has(directory.toLowerCase())) {
      throw new Error("Offline source contains duplicate or colliding conversation IDs.");
    }
    seenIds.add(id);
    seenPaths.add(directory.toLowerCase());

    const detail = validateOriginalExportGraph(source, id);
    const inventory: InventoryConversation = {
      logicalKey: workspaceFingerprint + "/" + id,
      conversationId: id,
      title: detail.title,
      createTime: detail.create_time,
      updateTime: detail.update_time,
      memberships: [], // No fabricated main/archive/project scope.
      listingHashes: [], // There was no ChatGPT listing request.
    };
    const normalized: NormalizedConversation = {
      ...normalizeConversation(detail, inventory, workspaceFingerprint),
      normalizerVersion: OFFLINE_NORMALIZER_VERSION,
      coverage: { messages: "returned_provider_graph", providerGraph: "unknown", versions: "unknown" },
    };
    if (normalized.findings.some(finding => finding.severity === "error")) {
      throw new Error("Source graph could not be normalized without errors.");
    }
    output.push({
      conversationId: id,
      directory,
      raw: prettyJson(raw as JsonValue),
      normalized: prettyJson(normalized),
      markdown: renderConversationMarkdown(normalized),
    });
  }
  return output.sort((left, right) => left.conversationId.localeCompare(right.conversationId));
}

// Validate the offline single-graph form. Retained pagination evidence belongs
// to the live producer's separately verified current-branch envelope.
function validateOriginalExportGraph(source: Record<string, unknown>, id: string) {
  if (Object.hasOwn(source, "__pagination_evidence")) throw new Error("Invalid conversation evidence: source/evidence agreement.");
  const aliases = [source.id, source.conversation_id].filter(value => value !== undefined);
  if (aliases.some(value => value !== id)) throw new Error("Invalid conversation evidence: identity agreement.");

  const detail = parseConversationDetail(source);
  if (graphFindings(detail).length) throw new Error("Invalid conversation evidence: graph.");
  const messages = new Set<string>();
  for (const node of Object.values(detail.mapping)) {
    if (node.message) {
      if (messages.has(node.message.id)) throw new Error("Invalid conversation evidence: duplicate graph message.");
      messages.add(node.message.id);
    }
    if (node.parent !== null && !detail.mapping[node.parent]?.children.includes(node.id)) {
      throw new Error("Invalid conversation evidence: parent/child agreement.");
    }
    if (new Set(node.children).size !== node.children.length) {
      throw new Error("Invalid conversation evidence: duplicate child.");
    }
    for (const child of node.children) {
      if (detail.mapping[child]?.parent !== node.id) throw new Error("Invalid conversation evidence: child/parent agreement.");
    }
  }
  return detail;
}
