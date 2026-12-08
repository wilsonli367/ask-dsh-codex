import esbuild from 'esbuild';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PLUGINS_DIR = process.env.GEMINI_PLUGINS_DIR || join(homedir(), '.gemini', 'config', 'plugins');

const TARGETS = [
  {
    target: 'dsh',
    title: 'DSH 监控',
    outDir: join(PLUGINS_DIR, 'ask-dsh', 'dist'),
  },
  {
    target: 'codex',
    title: 'Codex 监控',
    outDir: join(PLUGINS_DIR, 'ask-codex', 'dist'),
  },
  {
    target: 'workbuddy',
    title: 'WorkBuddy 监控',
    outDir: join(PLUGINS_DIR, 'ask-workbuddy', 'dist'),
  },
];

const SERVER_BANNER = `import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);
`;

async function buildTarget({ target, title, outDir }) {
  mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: [join(ROOT, 'src/mcp-server.ts')],
    outfile: join(outDir, 'mcp-server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: ['node:sqlite'],
    minify: false,
    banner: { js: SERVER_BANNER },
  });
  if (process.platform !== 'win32') {
    chmodSync(join(outDir, 'mcp-server.mjs'), 0o755);
  }

  const uiRes = await esbuild.build({
    entryPoints: [join(ROOT, 'src/ui/app.ts')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: true,
    charset: 'utf8',
    define: {
      __MONITOR_TARGET__: JSON.stringify(target),
      __MONITOR_TITLE__: JSON.stringify(title),
    },
  });

  const bundleJs = uiRes.outputFiles[0].text;
  const htmlTemplate = readFileSync(join(ROOT, 'src/ui/index.html'), 'utf8');
  const html = htmlTemplate
    .replaceAll('__MONITOR_TITLE__', title)
    .replace('/*__APP_JS__*/', () => bundleJs);

  const htmlPath = join(outDir, 'monitor.html');
  writeFileSync(htmlPath, html, 'utf8');
  const sizeKb = Math.round(Buffer.byteLength(html, 'utf8') / 1024);
  console.log(`[build] target=${target} -> ${outDir} (monitor.html: ${sizeKb} KiB)`);
}

for (const t of TARGETS) {
  await buildTarget(t);
}
