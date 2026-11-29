import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { auditArchive } from "../../src/chatgpt/audit";
import { ChatGptCaptureEngine } from "../../src/chatgpt/capture-engine";
import type { ChatGptTransport, DiscoveredWorkspace } from "../../src/chatgpt/client";
import { ChatGptInventoryEngine, DEFAULT_INVENTORY_SETTINGS } from "../../src/chatgpt/inventory";
import { MemoryArchiveFileSystem } from "../../src/core/filesystem";
import type { JsonValue } from "../../src/core/types";
import { BRIDGE_PROTOCOL_VERSION } from "../../src/extension/protocol";
import { conversationDetail, conversationListItem } from "./chatgpt";

const workspace: DiscoveredWorkspace = {
  accountId: "synthetic-account", workspaceFingerprint: "b".repeat(32), label: "Synthetic",
  kind: "personal", deactivated: false,
};
const now = () => new Date("2026-11-29T14:00:00Z");

/** Build only synthetic browser output with the production inventory, capture, and audit engines. */
export async function writeBrowserArchiveFixture(
  directory: string, retrieval: "batch" | "current" = "batch", retainAbsent = false, includeAsset = false,
): Promise<void> {
  const filesystem = new MemoryArchiveFileSystem();
  const graph = conversationDetail();
  if (includeAsset) {
    graph.mapping["assistant-1"]!.message!.content = {
      content_type: "multimodal_text",
      parts: ["Synthetic response.", { content_type: "file", asset_pointer: "data:text/plain;base64,c3ludGhldGlj" }],
    };
  }
  let empty = false;
  const transport: ChatGptTransport = {
    async request(operation) {
      let response: unknown;
      switch (operation.operation) {
        case "conversation_page":
          response = { items: empty ? [] : [conversationListItem()], total: empty ? 0 : 1 };
          break;
        case "conversation_batch":
          if (retrieval === "current") throw Object.assign(new Error("Synthetic HTTP 404"), { status: 404 });
          response = [graph];
          break;
        case "conversation_current":
          response = {
            conversation_id: graph.id, title: graph.title, create_time: graph.create_time,
            update_time: graph.update_time, current_node: "message-assistant-1",
            messages: [graph.mapping["assistant-1"]!.message],
            page_info: { has_previous_page: true, start_cursor: "older" },
          };
          break;
        case "conversation_messages":
          if (operation.parameters.before !== "older") throw new Error("Incorrect synthetic cursor.");
          response = {
            conversation_id: graph.id, messages: [graph.mapping["user-1"]!.message],
            page_info: { has_previous_page: false, start_cursor: null },
          };
          break;
        default:
          throw new Error("Unexpected transport call in synthetic browser archive.");
      }
      return {
        requestId: "synthetic-request", protocolVersion: BRIDGE_PROTOCOL_VERSION, ok: true, status: 200,
        body: response as JsonValue, responseBytes: JSON.stringify(response).length, correlationId: "synthetic-correlation",
      };
    },
  };
  const inventory = new ChatGptInventoryEngine({
    filesystem, workspace, transport, now,
    settings: { ...DEFAULT_INVENTORY_SETTINGS, includeArchived: false, includeProjects: false, includeShared: false },
  });
  await inventory.run();
  await new ChatGptCaptureEngine({
    filesystem, workspace, transport, now, runId: "browser-fixture", includeAssets: includeAsset, includeAccountArtifacts: false,
  }).run();
  if (retainAbsent) {
    empty = true;
    await new ChatGptInventoryEngine({
      filesystem, workspace, transport, now,
      settings: { ...DEFAULT_INVENTORY_SETTINGS, includeArchived: false, includeProjects: false, includeShared: false },
    }).run();
  }
  const report = await auditArchive({ filesystem, now, extensionVersion: "synthetic" });
  if (report.terminalState !== "complete") throw new Error("The synthetic browser archive did not pass browser audit.");
  await mkdir(directory, { mode: 0o700 });
  for (const filename of filesystem.paths()) {
    const output = path.join(directory, filename);
    await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await writeFile(output, (await filesystem.readBytes(filename))!, { flag: "wx", mode: 0o600 });
  }
}
