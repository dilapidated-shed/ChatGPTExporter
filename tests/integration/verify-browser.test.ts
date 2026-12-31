import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { writeBrowserArchiveFixture } from "../fixtures/browser-archive";

const cli = fileURLToPath(new URL("../../scripts/verify-browser.mjs", import.meta.url));
const execute = promisify(execFile);
const sha256 = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");

async function manifest(root: string, relative = ""): Promise<string[]> {
  const records: string[] = [];
  for (const item of (await readdir(path.join(root, relative), { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const name = relative ? `${relative}/${item.name}` : item.name;
    if (item.isDirectory()) records.push(...await manifest(root, name));
    else {
      const bytes = await readFile(path.join(root, name));
      records.push(JSON.stringify([name, bytes.byteLength, sha256(bytes)]));
    }
  }
  return records;
}

async function fixture(run: (root: string, capture: string) => Promise<void>, retrieval: "batch" | "current" = "batch", retained = false): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "chatgpt-browser-verify-test-"));
  try {
    const capture = path.join(root, "capture");
    await writeBrowserArchiveFixture(capture, retrieval, retained);
    await run(root, capture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const transferCli = fileURLToPath(new URL("../../scripts/browser-transfer.py", import.meta.url));

describe("browser ZIP transport", () => {
  it("round-trips the complete stopped capture, including bytes outside the derived index", async () => {
    await fixture(async (root, capture) => {
      await mkdir(path.join(capture, "empty"));
      await writeFile(path.join(capture, "𐀀.bin"), Buffer.from([0, 1, 255]));
      await writeFile(path.join(capture, "\ue000.bin"), "other");
      const before = await manifest(capture);
      const zip = path.join(root, "capture.zip"), copy = path.join(root, "copy.zip");
      const result = JSON.parse((await execute("python3", [transferCli, "pack", capture, zip])).stdout);
      const again = JSON.parse((await execute("python3", [transferCli, "pack", capture, copy])).stdout);
      expect(result).toEqual(again);
      expect(result.zipSha256).toBe(sha256(await readFile(zip)));
      const target = path.join(root, "restore");
      const args = [transferCli, "unpack", copy, target, "--source-sha256", result.sourceSha256,
        "--zip-sha256", result.zipSha256];
      await expect(execute("python3", [...args.slice(0, -1), "0".repeat(64)])).rejects.toThrow();
      const wrongSource = [...args]; wrongSource[5] = "0".repeat(64);
      await expect(execute("python3", wrongSource)).rejects.toThrow();
      await expect(stat(target)).rejects.toThrow();
      const alteredZip = path.join(root, "damaged.zip");
      const damaged = await readFile(copy); damaged[40] = damaged[40]! ^ 1;
      await writeFile(alteredZip, damaged);
      const damagedArgs = [...args]; damagedArgs[2] = alteredZip;
      await expect(execute("python3", damagedArgs)).rejects.toThrow();
      await expect(stat(target)).rejects.toThrow();
      await mkdir(target);
      await expect(execute("python3", args)).rejects.toThrow();
      expect(await readdir(target)).toEqual([]);
      await rm(target, { recursive: true });
      await rm(capture, { recursive: true });
      const restored = JSON.parse((await execute("python3", args)).stdout).capture;
      expect(await manifest(restored)).toEqual(before);
      expect((await stat(path.join(restored, "empty"))).isDirectory()).toBe(true);
      expect((await stat(path.join(restored, "𐀀.bin"))).mode & 0o777).toBe(0o600);
      await expect(execute("python3", args)).rejects.toThrow();
      expect(await manifest(restored)).toEqual(before);
    }, "current", true);
  }, 20000);

  it("rejects duplicate paths, path traversal and symbolic links in transport ZIPs", async () => {
    await fixture(async (root) => {
      const createFixture = [
        "import stat,sys,zipfile", "z=zipfile.ZipFile(sys.argv[1],'w')",
        "entry=zipfile.ZipInfo(sys.argv[2])", "entry.external_attr=int(sys.argv[3])<<16",
        "z.writestr(entry,b'data')", "if sys.argv[4]=='duplicate': z.writestr(entry,b'again')",
        "z.close()",
      ].join("\n");
      for (const [i, [name, mode, scenario]] of [
        ["../escaped", 0o100600, "path"], ["file", 0o100600, "duplicate"],
        ["linked", 0o120777, "link"],
      ].entries()) {
        const archive = path.join(root, `invalid-${i}.zip`);
        await execute("python3", ["-c", createFixture, archive, String(name), String(mode), String(scenario)]);
        const target = path.join(root, `stage-${i}`);
        await mkdir(target);
        // Exercise the member reader directly so the final source digest cannot mask an extraction bug.
        const extraction = [
          "import pathlib,runpy,sys", "transfer=runpy.run_path(sys.argv[1])",
          "with open(sys.argv[2],'rb') as stream: transfer['extract_zip'](stream,pathlib.Path(sys.argv[3]))",
        ].join("\n");
        await expect(execute("python3", ["-c", extraction, transferCli, archive, target]))
          .rejects.toThrow(/Unsafe member name|Duplicate or unsupported ZIP entry|Unsupported ZIP member type/);
        await expect(stat(path.join(root, "escaped"))).rejects.toThrow();
      }
    });
  });
});

describe("host browser archive replay", () => {
  it.each([["batch", "returned_provider_graph", false], ["current", "current_branch", true]] as const)(
    "replays %s evidence without modifying the captured directory", async (retrieval, messages, retained) => {
      await fixture(async (root, capture) => {
        const before = await manifest(capture);
        const fingerprint = sha256(before.sort((a, b) => {
          const keyA = JSON.parse(a)[0];
          const keyB = JSON.parse(b)[0];
          return keyA < keyB ? -1 : keyA === keyB ? 0 : 1;
        }).join("\n") + "\n");
        const index = path.join(root, "handoff.jsonl");
        const { stdout } = await execute(process.execPath, [cli, capture, "--index", index, "--source-sha256", fingerprint]);
        const receipt = JSON.parse(stdout);
        const output = await readFile(index, "utf8");
        expect(receipt).toMatchObject({
          schemaVersion: 1, provider: "chatgpt-web", completionState: "browser_archive_verified", sourceSha256: fingerprint,
          indexSha256: sha256(output), conversations: 1, inventoryCoverage: "page_receipts",
          inventoryDiscovery: { traversalComplete: true, providerSnapshot: "unverified", offsetInstability: false },
          providerGraphCoverage: "unknown", versionCoverage: "unknown", terminalState: "complete",
        });
        const row = JSON.parse(output.trim());
        const raw = await readFile(path.join(capture, row.rawPath));
        expect(row).toMatchObject({
          conversationId: "conversation-1", rawSha256: sha256(raw), rawBytes: raw.byteLength, retrievalSource: retrieval,
          coverage: { messages, providerGraph: "unknown", versions: "unknown" }, absentFromCurrentInventory: retained,
        });
        expect(JSON.parse(raw.toString()).mapping).toBeDefined();
        expect((await stat(index)).mode & 0o777).toBe(0o600);
        expect(await manifest(capture)).toEqual(before);
        const copied = path.join(root, "copied");
        await cp(capture, copied, { recursive: true });
        expect(JSON.parse((await execute(process.execPath, [cli, copied])).stdout)).toEqual(receipt);
      }, retrieval, retained);
    },
  );

  it("rebuilds the handoff rather than trusting a persisted conversations index", async () => {
    await fixture(async (root, capture) => {
      const saved = path.join(capture, "indexes", "conversations.jsonl");
      await writeFile(saved, '{"conversationId":"unseen"}\n');
      const output = path.join(root, "derived.jsonl");
      await execute(process.execPath, [cli, capture, "--index", output]);
      expect(JSON.parse((await readFile(output, "utf8")).trim()).conversationId).toBe("conversation-1");
      expect(await readFile(saved, "utf8")).toContain("unseen");
    });
  });

  it("reports only documented inventory discovery fields", async () => {
    await fixture(async (root, capture) => {
      const saved = path.join(capture, "inventory.json");
      const inventory = JSON.parse(await readFile(saved, "utf8"));
      inventory.discovery.syntheticExtra = "private-input-marker";
      await writeFile(saved, JSON.stringify(inventory) + "\n");
      const output = path.join(root, "scope.jsonl");
      const { stdout } = await execute(process.execPath, [cli, capture, "--index", output]);
      expect(stdout).not.toContain("private-input-marker");
      expect(JSON.parse(stdout).inventoryDiscovery).toEqual({
        traversalComplete: true, providerSnapshot: "unverified", offsetInstability: false,
      });
    });
  });

  it("labels incomplete asset retention separately from verified conversations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "chatgpt-browser-partial-test-"));
    try {
      const capture = path.join(root, "capture");
      await writeBrowserArchiveFixture(capture, "batch", false, true);
      const assetRecords = (await manifest(capture)).map((record) => JSON.parse(record)[0] as string);
      const asset = assetRecords.find((filename) => filename.startsWith("assets/"));
      expect(asset).toBeDefined();
      await rm(path.join(capture, asset!));
      const output = path.join(root, "partial.jsonl");
      const { stdout } = await execute(process.execPath, [cli, capture, "--index", output]);
      expect(JSON.parse(stdout)).toMatchObject({ terminalState: "conversations_complete_assets_partial", conversations: 1 });
      expect(JSON.parse((await readFile(output, "utf8")).trim()).conversationId).toBe("conversation-1");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects raw mutation, symlink and bad expected digest without publishing", async () => {
    await fixture(async (root, capture) => {
      const output = path.join(root, "refused.jsonl");
      const invoke = (...args: string[]) => execute(process.execPath, [cli, capture, "--index", output, ...args]);
      await expect(invoke("--source-sha256", "0".repeat(64))).rejects.toThrow();
      const escape = path.join(capture, "linked");
      await symlink(root, escape);
      await expect(invoke()).rejects.toThrow();
      await rm(escape);
      const marker = JSON.parse(await readFile(path.join(capture, "conversations", "conversation-1", "raw-complete.json"), "utf8"));
      await writeFile(path.join(capture, marker.detailPath), "{}\n");
      await expect(invoke()).rejects.toThrow();
      expect(await readdir(root)).toEqual(["capture"]);
    });
  });

  it("requires a separate private index file and refuses to overwrite it", async () => {
    await fixture(async (root, capture) => {
      const existing = path.join(root, "saved.jsonl");
      const publicDirectory = path.join(root, "public");
      await mkdir(publicDirectory, { mode: 0o755 });
      await writeFile(existing, "keep\n");
      for (const output of [existing, path.join(publicDirectory, "output.jsonl"), path.join(capture, "output.jsonl")]) {
        await expect(execute(process.execPath, [cli, capture, "--index", output])).rejects.toThrow();
      }
      expect(await readFile(existing, "utf8")).toBe("keep\n");
    });
  });
});
