import * as esbuild from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(root, "dist");
mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP server into a single self-contained ESM file
await esbuild.build({
  entryPoints: [resolve(root, "src/server/mcp-server.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: resolve(distDir, "mcp-server.mjs"),
  external: ["node:sqlite"],
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
  },
});

// 2. Bundle UI script & inline into single-file dist/monitor.html
const uiBundle = await esbuild.build({
  entryPoints: [resolve(root, "src/ui/main.ts")],
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "iife",
  write: false,
  minify: true,
});

const jsCode = uiBundle.outputFiles[0].text;
const cssCode = readFileSync(resolve(root, "src/ui/styles.css"), "utf8");
const htmlTemplate = readFileSync(resolve(root, "src/ui/index.html"), "utf8");

const finalHtml = htmlTemplate
  .replace("/*__INLINE_CSS__*/", () => cssCode)
  .replace("/*__INLINE_JS__*/", () => jsCode.replace(/<\/script>/gi, "<\\/script>"));

writeFileSync(resolve(distDir, "monitor.html"), finalHtml, "utf8");
console.log(
  `Built dist/mcp-server.mjs and dist/monitor.html (${(Buffer.byteLength(finalHtml) / 1024).toFixed(1)} KB)`
);
