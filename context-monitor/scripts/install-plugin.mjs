import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginsRoot = join(homedir(), ".gemini", "config", "plugins");
const target = join(pluginsRoot, "agy-context-monitor");

// Order matters: update runtime artifacts before manifests so a crash mid-upgrade never points at missing dist files.
const files = [
  { src: join(root, "dist", "monitor.html"), rel: join("dist", "monitor.html") },
  { src: join(root, "dist", "mcp-server.mjs"), rel: join("dist", "mcp-server.mjs"), mode: 0o755 },
  { src: join(root, "assets", "logo.svg"), rel: join("assets", "logo.svg") },
  { src: join(root, "mcp_config.json"), rel: "mcp_config.json" },
  { src: join(root, "plugin.json"), rel: "plugin.json" },
];

for (const file of files) {
  const stats = statSync(file.src, { throwIfNoEntry: false });
  if (!stats?.isFile() || stats.size === 0) {
    console.error(`Missing or empty build artifact: ${file.src}. Run "npm run build" first.`);
    process.exit(1);
  }
}

mkdirSync(join(target, "dist"), { recursive: true });
mkdirSync(join(target, "assets"), { recursive: true });

const staged = [];
const suffix = `${process.pid}-${Date.now()}`;

try {
  // Stage all files inside the destination directories on the same filesystem first.
  for (const file of files) {
    const dest = join(target, file.rel);
    const tmp = join(dirname(dest), `.tmp-${basename(dest)}-${suffix}`);
    copyFileSync(file.src, tmp);
    if (file.mode) chmodSync(tmp, file.mode);
    staged.push({ tmp, dest });
  }

  // Atomically replace each file in place; the target directory and its files remain present throughout.
  for (const item of staged) {
    renameSync(item.tmp, item.dest);
  }
  console.log(`Installed Context Monitor plugin seamlessly to ${target}`);
} catch (err) {
  for (const item of staged) {
    rmSync(item.tmp, { force: true });
  }
  throw err;
}
