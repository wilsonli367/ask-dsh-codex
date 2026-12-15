#!/usr/bin/env node
// Cross-platform installer for ask-dsh-codex (macOS / Windows / Linux)
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const ROOT = dirname(fileURLToPath(import.meta.url));
const GEMINI_DIR = process.env.GEMINI_DIR || join(homedir(), '.gemini');
const PLUGINS_DIR = join(GEMINI_DIR, 'config', 'plugins');
const SKILLS_DIR = join(GEMINI_DIR, 'config', 'skills');
const BIN_DIR = join(GEMINI_DIR, 'antigravity', 'bin');

const args = new Set(process.argv.slice(2));
const WITH_RULES = args.has('--with-rules');
const NO_RULES = args.has('--no-rules');

function formatStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function removeSymlinkOrJunction(targetPath) {
  try {
    unlinkSync(targetPath);
  } catch {
    rmdirSync(targetPath);
  }
}

function syncDirInPlace(src, dest) {
  // Update files in place without removing a real root directory, because on Windows
  // a running Antigravity MCP server holds the plugin directory as its cwd (rmSync -> EPERM).
  // Never follow symlinks or Windows junctions into external directories (e.g. ~/.ask-*).
  if (pathExistsOrSymlink(dest)) {
    const destStat = lstatSync(dest);
    if (destStat.isSymbolicLink()) {
      removeSymlinkOrJunction(dest);
    } else if (!destStat.isDirectory()) {
      rmSync(dest, { force: true });
    }
  }
  mkdirSync(dest, { recursive: true });
  const srcEntries = readdirSync(src, { withFileTypes: true });
  const expectedNames = new Set(srcEntries.map((e) => e.name));

  for (const entry of srcEntries) {
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (entry.isDirectory()) {
      syncDirInPlace(srcPath, destPath);
    } else if (entry.isFile()) {
      if (pathExistsOrSymlink(destPath)) {
        const st = lstatSync(destPath);
        if (st.isSymbolicLink()) {
          removeSymlinkOrJunction(destPath);
        } else if (st.isDirectory()) {
          rmSync(destPath, { recursive: true, force: true });
        }
      }
      const tmpPath = join(dest, `.tmp-${entry.name}-${process.pid}-${Date.now()}`);
      copyFileSync(srcPath, tmpPath);
      try {
        renameSync(tmpPath, destPath);
      } catch {
        copyFileSync(tmpPath, destPath);
        rmSync(tmpPath, { force: true });
      }
    }
  }

  for (const existing of readdirSync(dest, { withFileTypes: true })) {
    if (expectedNames.has(existing.name) || existing.name.startsWith('.tmp-')) continue;
    const stalePath = join(dest, existing.name);
    try {
      if (existing.isSymbolicLink()) {
        removeSymlinkOrJunction(stalePath);
      } else {
        rmSync(stalePath, { recursive: true, force: true });
      }
    } catch {
      // Ignore locked stale entries on Windows
    }
  }
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return false;
    throw err;
  }
}

function assertRealManagedDirs(rootDir, relativeSegmentsList) {
  const checked = new Set();
  const verify = (p) => {
    if (checked.has(p)) return;
    checked.add(p);
    if (!pathExistsOrSymlink(p)) return;
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`拒绝安装：目标目录不能是符号链接或非目录路径（${p}），请先检查该路径后再重试。`);
    }
  };
  verify(rootDir);
  for (const segments of relativeSegmentsList) {
    let cur = rootDir;
    for (const seg of segments) {
      cur = join(cur, seg);
      verify(cur);
    }
  }
}

function safeChmod(targetPath, mode) {
  if (IS_WIN) return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on unsupported filesystems
  }
}

function writeWindowsShim(binDir, name, scriptMjsPath) {
  const cmdPath = join(binDir, `${name}.cmd`);
  const cmdBody = [
    '@echo off',
    'setlocal',
    'set "NODE_BIN="',
    'for /f "delims=" %%i in (\'where node 2^>nul\') do (',
    '  set "NODE_BIN=%%i"',
    '  goto :found_node',
    ')',
    'if exist "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\bin\\node.cmd" (',
    `  call "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\bin\\node.cmd" "${scriptMjsPath}" %*`,
    '  exit /b %errorlevel%',
    ')',
    'echo 没找到 node 运行时 >&2',
    'exit /b 1',
    ':found_node',
    `"%NODE_BIN%" "${scriptMjsPath}" %*`,
    'exit /b %errorlevel%',
    '',
  ].join('\r\n');
  writeFileSync(cmdPath, cmdBody, 'utf8');

  // Also provide a POSIX shim so Git Bash users on Windows can invoke the command seamlessly.
  const posixPath = join(binDir, name);
  const posixTarget = scriptMjsPath.replace(/\\/g, '/');
  const shBody = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `exec node "${posixTarget}" "$@"`,
    '',
  ].join('\n');
  writeFileSync(posixPath, shBody, 'utf8');
}

function writePosixLink(binDir, name, scriptPath) {
  const linkPath = join(binDir, name);
  rmSync(linkPath, { force: true });
  symlinkSync(scriptPath, linkPath);
}

assertRealManagedDirs(resolve(GEMINI_DIR), [
  ['config', 'plugins'],
  ['config', 'skills'],
  ['antigravity', 'bin'],
]);

mkdirSync(PLUGINS_DIR, { recursive: true });
mkdirSync(SKILLS_DIR, { recursive: true });
mkdirSync(BIN_DIR, { recursive: true });

for (const pluginName of ['ask-suite', 'agy-context-monitor']) {
  syncDirInPlace(join(ROOT, 'plugins', pluginName), join(PLUGINS_DIR, pluginName));
}
syncDirInPlace(join(ROOT, 'skills', 'gpt-prompt-architect'), join(SKILLS_DIR, 'gpt-prompt-architect'));

const dshScript = resolve(PLUGINS_DIR, 'ask-suite', 'skills', 'ask-dsh', 'scripts', 'ask-dsh');
const dshMjs = `${dshScript}.mjs`;
const codexScript = resolve(PLUGINS_DIR, 'ask-suite', 'skills', 'ask-codex', 'scripts', 'ask-codex');
const codexMjs = `${codexScript}.mjs`;
const wbScript = resolve(PLUGINS_DIR, 'ask-suite', 'skills', 'ask-workbuddy', 'scripts', 'ask-workbuddy');
const wbMjs = `${wbScript}.mjs`;

for (const file of [
  dshScript,
  dshMjs,
  codexScript,
  codexMjs,
  wbScript,
  wbMjs,
  join(PLUGINS_DIR, 'ask-suite', 'dist', 'mcp-server.mjs'),
  join(PLUGINS_DIR, 'agy-context-monitor', 'dist', 'mcp-server.mjs'),
]) {
  safeChmod(file, 0o755);
}

if (IS_WIN) {
  writeWindowsShim(BIN_DIR, 'ask-dsh', dshMjs);
  writeWindowsShim(BIN_DIR, 'ask-codex', codexMjs);
  writeWindowsShim(BIN_DIR, 'ask-workbuddy', wbMjs);
} else {
  writePosixLink(BIN_DIR, 'ask-dsh', dshScript);
  writePosixLink(BIN_DIR, 'ask-codex', codexScript);
  writePosixLink(BIN_DIR, 'ask-workbuddy', wbScript);
}

// Clean up legacy split plugins (never touch ~/.ask-codex, ~/.ask-dsh, ~/.ask-workbuddy user data).
const lockedLegacy = [];
for (const legacyName of ['ask-dsh', 'ask-codex', 'ask-workbuddy']) {
  const legacyPath = join(PLUGINS_DIR, legacyName);
  if (!pathExistsOrSymlink(legacyPath)) continue;
  try {
    if (lstatSync(legacyPath).isSymbolicLink()) {
      removeSymlinkOrJunction(legacyPath);
    } else {
      rmSync(legacyPath, { recursive: true, force: true });
    }
  } catch {
    lockedLegacy.push(legacyPath);
  }
}

const geminiMd = join(GEMINI_DIR, 'GEMINI.md');
const templateMd = join(ROOT, 'templates', 'GEMINI.md');

if (WITH_RULES) {
  if (existsSync(geminiMd)) {
    copyFileSync(geminiMd, `${geminiMd}.bak.${formatStamp()}`);
  }
  copyFileSync(templateMd, geminiMd);
  console.log(`已安装全局规则模板到: ${geminiMd}`);
} else if (!NO_RULES && !existsSync(geminiMd)) {
  copyFileSync(templateMd, geminiMd);
  console.log(`已初始化全局规则模板到: ${geminiMd}`);
} else if (NO_RULES) {
  console.log(`已跳过全局规则模板（--no-rules）`);
} else {
  console.log(`保留现有 ${geminiMd}（如需覆盖为本仓库模板，可附加 --with-rules）`);
}

console.log('安装完成：');
console.log(`  - 插件: ${join(PLUGINS_DIR, 'ask-suite')}（三合一 Ask 监控 + 三套派单技能） , ${join(PLUGINS_DIR, 'agy-context-monitor')}`);
console.log(`  - 技能: ${join(SKILLS_DIR, 'gpt-prompt-architect')}`);
if (IS_WIN) {
  console.log(`  - 命令: ${join(BIN_DIR, 'ask-dsh.cmd')} , ${join(BIN_DIR, 'ask-codex.cmd')} , ${join(BIN_DIR, 'ask-workbuddy.cmd')}`);
} else {
  console.log(`  - 命令: ${join(BIN_DIR, 'ask-dsh')} , ${join(BIN_DIR, 'ask-codex')} , ${join(BIN_DIR, 'ask-workbuddy')}`);
}
if (lockedLegacy.length > 0) {
  console.log();
  console.log('提示：以下旧版分体插件目录因进程占用未能自动删除，请在关闭 Antigravity 后手动删除或重新运行本安装脚本：');
  for (const p of lockedLegacy) console.log(`  - ${p}`);
}
console.log();
console.log('提示：若此前已安装过旧版分体插件，请重启一次 Antigravity 让旧进程退出并启用全新的「Ask 监控」。');
console.log('下一步请在终端分别自检（确保已登录对应客户端 / CLI 或配置 API Key）：');
console.log('  ask-dsh --check');
console.log('  ask-codex --check');
console.log('  ask-workbuddy --check');
