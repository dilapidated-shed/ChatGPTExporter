import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = new URL("./", import.meta.url);
const licenses = await Promise.all(["../LICENSE", "../node_modules/fflate/LICENSE"].map(
  path => readFile(new URL(path, here), "utf8")
));
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("app.mjs", here))],
  bundle: true, write: false, format: "iife", platform: "browser",
  target: "chrome100", minify: true, legalComments: "inline", charset: "ascii",
});
const script = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const hash = createHash("sha256").update(script).digest("base64");
const template = await readFile(new URL("page.html", here), "utf8");
const html = template.replace("__SCRIPT_HASH__", hash).replace("__BUNDLED_SCRIPT__", () => script)
  + "\n<!-- Bundled source licenses\n" + licenses.join("\n") + "\n-->\n";
const output = new URL("../dist/portable/", here);
await mkdir(output, {recursive: true});
await writeFile(new URL("ChatGPT-local-export.html", output), html);
