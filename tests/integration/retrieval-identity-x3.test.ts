import { describe, expect, it } from "vitest";

import { ChatGptDetailFetcher } from "../../src/chatgpt/capture";
import { ChatGptCaptureEngine } from "../../src/chatgpt/capture-engine";
import { auditArchive } from "../../src/chatgpt/audit";
import { validateConversationEvidence } from "../../src/chatgpt/evidence";
import { MemoryArchiveFileSystem } from "../../src/core/filesystem";
import { conversationBasePath, legacyConversationBasePath } from "../../src/core/paths";
import { prettyJson } from "../../src/core/serialization";
import { conversationDetail } from "../fixtures/chatgpt";
import { filesystem, http, item, page, pagesTransport, transport, workspace } from "../fixtures/adversarial";

function capture(fs: MemoryArchiveFileSystem, t: ReturnType<typeof transport>, runId: string) {
  return new ChatGptCaptureEngine({
    filesystem: fs, transport: t, workspace, runId, batchSize: 2,
    includeAssets: false, includeAccountArtifacts: false,
  }).run();
}

describe("X3 D04 checkpoint survival", () => {
  it("commits an earlier batch sibling before a later plural fallback fails, then skips it on resume", async () => {
    const fs = await filesystem([item("good"), item("bad")]);
    const first = transport(op => {
      if (op.operation === "conversation_batch") return [conversationDetail({ id: "good" })] as any;
      if (op.operation === "conversation_current") throw http(503);
      throw new Error("unexpected first capture operation");
    });
    await expect(capture(fs, first, "first")).rejects.toMatchObject({ status: 503 });
    const goodBase = conversationBasePath("good");
    const badBase = conversationBasePath("bad");
    expect(await fs.readText(goodBase + "/complete.json")).toBeDefined();
    expect(await fs.readText(goodBase + "/raw-complete.json")).toBeDefined();
    expect(await fs.readText(badBase + "/complete.json")).toBeUndefined();
    const marker = JSON.parse((await fs.readText(goodBase + "/raw-complete.json"))!);
    expect(marker.retrievalSource).toBe("batch");
    expect(marker.batchHash).toBeTruthy();
    const firstReport = JSON.parse((await fs.readText("reports/capture-first.json"))!);
    expect(firstReport).toMatchObject({ capturedCount: 1, failedCount: 1 });

    const second = transport(op => {
      if (op.operation === "conversation_batch") {
        expect(op.parameters.conversationIds).toEqual(["bad"]);
        return [conversationDetail({ id: "bad" })] as any;
      }
      throw new Error("previously committed conversation must never refetch");
    });
    const result = await capture(fs, second, "second");
    expect(result).toMatchObject({ inventoryCount: 2, capturedCount: 1, skippedCount: 1, failedCount: 0 });
    expect((await auditArchive({ filesystem: fs, extensionVersion: "synthetic" })).terminalState).toBe("complete");
  });

  it("retains all other conversations for every position of one failed lookup", async () => {
    for (let width = 2; width <= 10; width++) {
      for (let missing = 0; missing < width; missing++) {
        const ids = Array.from({ length: width }, (_, i) => "test-" + i);
        const failed = ids[missing]!;
        const good = ids.filter(id => id !== failed);
        const fs = await filesystem(ids.map(id => item(id)));
        const run = (t: ReturnType<typeof transport>, runId: string) => new ChatGptCaptureEngine({
          filesystem: fs, transport: t, workspace, runId, batchSize: width,
          includeAssets: false, includeAccountArtifacts: false,
        }).run();
        const first = transport(op => {
          if (op.operation === "conversation_batch") return [...good].reverse().map(id => conversationDetail({ id })) as any;
          if (op.operation === "conversation_current" && op.parameters.conversationId === failed) throw http(503);
          throw new Error("unexpected operation");
        });
        await expect(run(first, "first")).rejects.toMatchObject({ status: 503 });
        const report = JSON.parse((await fs.readText("reports/capture-first.json"))!);
        expect(report).toMatchObject({ capturedCount: width - 1, failedCount: 1 });
        for (const id of good) {
          const base = conversationBasePath(id);
          expect(await fs.readText(base + "/complete.json")).toBeDefined();
          const marker = JSON.parse((await fs.readText(base + "/raw-complete.json"))!);
          expect(marker.retrievalSource).toBe("batch");
          expect(marker.batchHash).toBeTruthy();
        }
        const second = transport(op => {
          if (op.operation !== "conversation_batch") throw new Error("unexpected fallback on resume");
          expect(op.parameters.conversationIds).toEqual([failed]);
          return [conversationDetail({ id: failed })] as any;
        });
        expect(await run(second, "second")).toMatchObject({ capturedCount: 1, skippedCount: width - 1, failedCount: 0 });
      }
    }
  }, 30000);

  it("persists valid results before fallback but returns the inventory order", async () => {
    const t = transport(op => {
      if (op.operation === "conversation_batch") return [
        conversationDetail({ id: "last" }), conversationDetail({ id: "duplicate" }),
        conversationDetail({ id: "duplicate" }), conversationDetail({ id: "middle" }),
      ] as any;
      if (op.operation === "conversation_current") {
        const id = op.parameters.conversationId;
        return page(["m-" + id], null, { conversation_id: id });
      }
      throw new Error("unexpected operation");
    });
    const ids = ["missing", "middle", "duplicate", "last"];
    const saved: string[] = [];
    const result = await new ChatGptDetailFetcher(t, workspace).fetchAll(ids.map(id => item(id)), async checkpoint => {
      saved.push(...checkpoint.conversations.map(c => c.inventory.conversationId));
    });
    expect(saved).toEqual(["middle", "last", "missing", "duplicate"]);
    expect(result.conversations.map(c => c.inventory.conversationId)).toEqual(ids);
    expect(result.conversations.map(c => c.fallbackReason)).toEqual(["batch_missing", undefined, "batch_duplicate", undefined]);
  });

  it("rejects a wrong fallback identity without dropping a later valid sibling", async () => {
    const t = transport(op => {
      if (op.operation === "conversation_batch") return [conversationDetail({ id: "good" })] as any;
      return page(["other"], null, { conversation_id: "not-the-requested-id" });
    });
    const saved: string[] = [];
    await expect(new ChatGptDetailFetcher(t, workspace).fetchAll([item("bad"), item("good")], async checkpoint => {
      saved.push(...checkpoint.conversations.map(c => c.inventory.conversationId));
    })).rejects.toMatchObject({ code: "DETAIL_ID_MISMATCH" });
    expect(saved).toEqual(["good"]);
  });

  it("saves the first plural-recovered sibling after batch 404 when the next history fails", async () => {
    const fs = await filesystem([item("first"), item("second")]);
    const firstPage = page(["m-1"], null, { conversation_id: "first" });
    const secondPage = page(["m-2"], "cursor", { conversation_id: "second" });
    const firstTransport = transport(op => {
      if (op.operation === "conversation_batch") throw http(404);
      if (op.operation === "conversation_current") return op.parameters.conversationId === "first" ? firstPage : secondPage;
      if (op.operation === "conversation_messages") throw http(429);
      throw new Error("unexpected operation");
    });
    await expect(capture(fs, firstTransport, "plural-first")).rejects.toMatchObject({ status: 429 });
    expect(await fs.readText(conversationBasePath("first") + "/complete.json")).toBeDefined();
    expect(await fs.readText(conversationBasePath("second") + "/complete.json")).toBeUndefined();
  });
});

describe("X3 D07 pagination ordering", () => {
  it("rejects contradictory order with byte-identical overlapping messages", async () => {
    const t = pagesTransport([page(["b", "c"], "older"), page(["a", "c", "b"])]);
    await expect(new ChatGptDetailFetcher(t, workspace).fetchAll([item()]))
      .rejects.toMatchObject({ code: "PAGINATION_ORDER_CONFLICT" });
  });
  it("accepts stable overlaps and validates replay", async () => {
    const t = pagesTransport([page(["b", "c"], "older"), page(["a", "b"])]);
    const result = (await new ChatGptDetailFetcher(t, workspace).fetchAll([item()])).conversations[0]!;
    expect(validateConversationEvidence(result.raw, "conversation-1", "current").coverage.messages).toBe("current_branch");
    expect(Object.values(result.detail.mapping).filter(node => node.message)).toHaveLength(3);
  });
  it("rejects an older page inventing a new message after a previously observed anchor", async () => {
    const t = pagesTransport([page(["b", "c"], "older"), page(["a", "b", "x"])]);
    await expect(new ChatGptDetailFetcher(t, workspace).fetchAll([item()]))
      .rejects.toMatchObject({ code: "PAGINATION_ORDER_CONFLICT" });
  });
});

describe("X3 D08 identity aliases", () => {
  it("rejects conflicting aliases in initial and older paginated pages", async () => {
    for (const pages of [
      [page(["m"], null, { id: "other" })],
      [page(["b"], "cursor"), page(["a", "b"], null, { id: "other" })],
    ]) {
      await expect(new ChatGptDetailFetcher(pagesTransport(pages), workspace).fetchAll([item()]))
        .rejects.toMatchObject({ code: "PAGINATION_IDENTITY_CONFLICT" });
    }
  });
  it("does not trust a batch record with contradicting aliases", async () => {
    const conflicting = { ...conversationDetail(), conversation_id: "other" };
    const t = transport(op => {
      if (op.operation === "conversation_batch") return [conflicting] as any;
      if (op.operation === "conversation_current") return page(["m"]);
      throw new Error("unexpected");
    });
    const result = await new ChatGptDetailFetcher(t, workspace).fetchAll([item()]);
    expect(result.conversations[0]?.source).toBe("current");
    expect(result.conversations[0]?.fallbackReason).toBe("batch_invalid");
  });
  it("rejects conflicting legacy singular and shared aliases", async () => {
    const t = transport(op => {
      if (op.operation === "conversation_detail" || op.operation === "shared_detail") {
        return { ...conversationDetail(), conversation_id: "other" } as any;
      }
      throw http(404);
    });
    await expect(new ChatGptDetailFetcher(t, workspace).fetchAll([item()]))
      .rejects.toMatchObject({ code: "DETAIL_IDENTITY_CONFLICT" });
    const share = item("share_shared");
    share.memberships = [{ scope: "shared", shareId: "shared" }];
    await expect(new ChatGptDetailFetcher(t, workspace).fetchAll([share]))
      .rejects.toMatchObject({ code: "DETAIL_IDENTITY_CONFLICT" });
  });
});

describe("X3 D13 injective archival paths", () => {
  it("maps long, leading/trailing-hyphen, uppercase and reserved IDs to distinct safe paths", () => {
    const prefix = "a".repeat(160);
    const ids = [prefix + "x", prefix + "y", "conversation", "-conversation", "conversation-", "A", "a", "CON", "_con"];
    const paths = ids.map(id => conversationBasePath(id));
    expect(new Set(paths.map(path => path.toLowerCase())).size).toBe(ids.length);
    expect(conversationBasePath("conversation-1")).toBe("conversations/conversation-1");
    expect(legacyConversationBasePath("-conversation")).toBe("conversations/conversation");
    expect(conversationBasePath("-conversation")).not.toBe(conversationBasePath("conversation"));
    expect(paths.every(path => path.split("/").every(segment => segment.length <= 160))).toBe(true);
  });
  it("blocks a prior lossy-layout conversation before writing anything", async () => {
    const fs = await filesystem([item("-conversation-1")]);
    const legacy = legacyConversationBasePath("-conversation-1");
    await fs.writeTextAtomic(legacy + "/raw-complete.json", prettyJson({ conversationId: "-conversation-1" }));
    const before = await fs.listPaths();
    const offline = transport(() => { throw new Error("network forbidden"); });
    await expect(capture(fs, offline, "legacy-refusal")).rejects.toThrow(/migration/);
    expect(await fs.listPaths()).toEqual(before);
    expect(offline.request).not.toHaveBeenCalled();
  });
  it("archives two formerly colliding IDs independently and resumes both", async () => {
    const ids = ["conversation-1", "-conversation-1"];
    const fs = await filesystem(ids.map(id => item(id)));
    const first = transport(op => {
      if (op.operation === "conversation_batch") return ids.map(id => conversationDetail({ id })) as any;
      throw new Error("unexpected");
    });
    const result = await capture(fs, first, "pair");
    expect(result).toMatchObject({ capturedCount: 2, failedCount: 0 });
    for (const id of ids) {
      const root = conversationBasePath(id);
      const marker = JSON.parse((await fs.readText(root + "/complete.json"))!);
      expect(marker.conversationId).toBe(id);
      expect(await fs.readText(root + "/conversation.json")).toBeDefined();
    }
    const offline = transport(() => { throw new Error("network forbidden"); });
    expect((await capture(fs, offline, "pair-repeat")).skippedCount).toBe(2);
    expect(offline.request).not.toHaveBeenCalled();
    expect((await auditArchive({ filesystem: fs, extensionVersion: "synthetic" })).terminalState).toBe("complete");
  });
});
