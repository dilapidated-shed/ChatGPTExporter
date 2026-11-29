#!/usr/bin/env node
/** Independently replay an already captured browser archive from private disk. */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const usage = "Usage: npm run verify:browser -- PRIVATE_CAPTURE [--index NEW_PRIVATE_JSONL] [--source-sha256 HEX]";

function parseOptions(args) {
  const [archive, ...rest] = args;
  if (!archive || archive.startsWith("--") || rest.length % 2) throw new Error("Invalid arguments.");
  const options = { checkout };
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i], value = rest[i + 1];
    if (!value || value.startsWith("--")) throw new Error("Missing option value.");
    if (flag === "--index" && options.index === undefined) options.index = value;
    else if (flag === "--source-sha256" && options.sourceSha256 === undefined && /^[a-f0-9]{64}$/.test(value)) options.sourceSha256 = value;
    else throw new Error("Invalid or duplicate option.");
  }
  return { archive, options };
}

async function loadCore() {
  const packaged = new URL("./browser-core.mjs", import.meta.url);
  if (existsSync(packaged)) return import(packaged.href);
  const scratch = await mkdtemp(path.join(tmpdir(), "chatgpt-browser-code-"));
  try {
    const { build } = await import("esbuild");
    const result = await build({
      entryPoints: [fileURLToPath(new URL("./browser-archive-core.ts", import.meta.url))],
      bundle: true, platform: "node", format: "esm", write: false, target: "node22", legalComments: "none",
    });
    const bundled = path.join(scratch, "browser-core.mjs");
    await writeFile(bundled, result.outputFiles[0].contents, { mode: 0o600 });
    return await import(pathToFileURL(bundled).href);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
} else {
  let request;
  try { request = parseOptions(args); } catch {
    console.error(usage);
    process.exitCode = 1;
  }
  if (request) {
    try {
      const { verifyBrowserArchive } = await loadCore();
      console.log(JSON.stringify(await verifyBrowserArchive(request.archive, request.options)));
    } catch {
      console.error("Browser archive verification FAILED: source, replay, or private output evidence was rejected.");
      process.exitCode = 1;
    }
  }
}
