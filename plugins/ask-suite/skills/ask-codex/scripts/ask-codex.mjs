#!/usr/bin/env node
// ask-codex: 总指挥把活派给 GPT (Codex 命令行) — macOS / Windows / Linux 通用
//   ask-codex <目录> "任务"                     写代码 (GPT-6.2 Sol)
//   ask-codex --resume <会话ID> <目录> "追加"   接着上次干
//   ask-codex --review <目录> ["补充要求"]      终审改动 (GPT-6.2 Astra, 目录须是 git 仓库)
//   ask-codex --research <目录> "问题"          上网查资料, 结论附来源
//   ask-codex --check                           自检

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, extname, join, resolve } from 'node:path';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const LOG_DIR = process.env.ASK_CODEX_HOME || join(homedir(), '.ask-codex');
const RUNS_DIR = join(LOG_DIR, 'runs');

function loadSavedCodexConfig() {
  const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
  const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
  let work = '';
  let review = '';
  let effort = '';
  try {
    const cfgPath = join(LOG_DIR, 'config.json');
    const st = lstatSync(cfgPath);
    if (st.isFile() && st.size <= 32768) {
      const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        const w = typeof raw.workModel === 'string' ? raw.workModel.trim() : '';
        const r = typeof raw.reviewModel === 'string' ? raw.reviewModel.trim() : '';
        const e = typeof raw.effort === 'string' ? raw.effort.trim().toLowerCase() : '';
        if (MODEL_RE.test(w)) work = w;
        if (MODEL_RE.test(r)) review = r;
        if (EFFORTS.has(e)) effort = e;
      }
    }
  } catch {
    // Ignore invalid or missing config.json
  }
  return { work, review, effort };
}

const SAVED_CFG = loadSavedCodexConfig();
const WORK = process.env.CODEX_WORK_MODEL || SAVED_CFG.work || 'gpt-6.2-sol';
const REVIEW = process.env.CODEX_REVIEW_MODEL || SAVED_CFG.review || 'gpt-6.2-astra';
const EFFORT_VAL = process.env.SOL_EFFORT || SAVED_CFG.effort || 'high';
const EFFORT = `model_reasoning_effort="${EFFORT_VAL}"`;

const RULES = `规则: 只做任务写明的, 不顺手加功能; 接口已定死的不改。
任务里的事实和代码或数据对不上时, 先停下来指出。不装依赖、不提交、不推送。
最后用中文交回: 改了哪些文件、怎么测的、测试结果。`;

const REVIEW_ASK = `你是终审, 只看不改。先用 git status 和 git diff (含未跟踪的新文件)
看清全部改动, 必要时跑测试, 对照验收标准逐条审查。问题分两级:
【挡上线】= 会算错钱、丢数据、越权、发错消息、让发布出事故, 且说得清怎么发生;
其他都是【建议】, 不挡上线。中文输出: 先写结论 (通过 / 不通过), 再列两级问题。`;

function safeChmod(targetPath, mode) {
  if (IS_WIN) return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore permission errors on unsupported filesystems
  }
}

function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  safeChmod(dirPath, 0o700);
}

function formatTsPrefix(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function isExistingFile(p) {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findInPath(names) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = join(dir, name);
      if (isExistingFile(full)) return full;
    }
  }
  return '';
}

function unwrapWindowsCmd(cmdPath) {
  const ext = extname(cmdPath).toLowerCase();
  if (!IS_WIN || (ext !== '.cmd' && ext !== '.bat')) {
    return { command: cmdPath, prefixArgs: [], envOverlay: {}, displayPath: cmdPath, useShell: false };
  }
  try {
    const content = readFileSync(cmdPath, 'utf8');
    const cmdDir = dirname(cmdPath);
    // Standard npm cmd-shim: "%_prog%" "%dp0%\node_modules\...\bin\codex.js" %*
    const match = content.match(/"%(?:~)?dp0%[\\/]?([^"\r\n]+\.(?:m?js|cjs))"/i);
    if (match) {
      const scriptPath = resolve(cmdDir, match[1]);
      if (isExistingFile(scriptPath)) {
        return {
          command: process.execPath,
          prefixArgs: [scriptPath],
          envOverlay: {},
          displayPath: cmdPath,
          useShell: false,
        };
      }
    }
    // Check sibling @openai/codex JS entry as fallback
    const siblingJs = resolve(cmdDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (isExistingFile(siblingJs)) {
      return {
        command: process.execPath,
        prefixArgs: [siblingJs],
        envOverlay: {},
        displayPath: cmdPath,
        useShell: false,
      };
    }
  } catch {
    // Fall back to cmd.exe below
  }
  return {
    command: process.env.ComSpec || 'cmd.exe',
    prefixArgs: ['/d', '/s', '/c', cmdPath],
    envOverlay: {},
    displayPath: cmdPath,
    useShell: false,
  };
}

function readCodexConfigToml() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  const cfgPath = join(codexHome, 'config.toml');
  try {
    return readFileSync(cfgPath, 'utf8');
  } catch {
    return '';
  }
}

function findWindowsMsixCodex() {
  // Fast path: Codex desktop writes CODEX_CLI_PATH into ~/.codex/config.toml
  const cfg = readCodexConfigToml();
  const cfgMatch = cfg.match(/^\s*CODEX_CLI_PATH\s*=\s*['"]([^'"\r\n]+)['"]/m);
  if (cfgMatch && isExistingFile(cfgMatch[1])) {
    return cfgMatch[1];
  }

  // Fallback: query installed MSIX package OpenAI.Codex (Microsoft Store / desktop app)
  try {
    const res = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty InstallLocation)",
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    const loc = (res.stdout || '').trim();
    if (loc) {
      const exePath = join(loc, 'app', 'resources', 'codex.exe');
      if (isExistingFile(exePath)) return exePath;
    }
  } catch {
    // Ignore PowerShell lookup errors
  }
  return '';
}

function hasCustomProviderAuth() {
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) return true;
  const cfg = readCodexConfigToml();
  if (!cfg) return false;
  const providerMatch = cfg.match(/^\s*model_provider\s*=\s*['"]([^'"\r\n]+)['"]/m);
  if (providerMatch && providerMatch[1].trim().toLowerCase() !== 'openai') return true;
  if (/^\s*experimental_bearer_token\s*=\s*['"][^'"\r\n]+['"]/m.test(cfg)) return true;
  if (/^\s*requires_openai_auth\s*=\s*false\b/m.test(cfg)) return true;
  return false;
}

function resolveCodexCommand() {
  const candidates = [];
  if (process.env.CODEX_BIN) candidates.push(process.env.CODEX_BIN);

  const fromPath = findInPath(IS_WIN ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex']);
  if (fromPath) candidates.push(fromPath);

  if (IS_MAC) {
    candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
  } else if (IS_WIN) {
    const appData = process.env.APPDATA || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    if (appData) candidates.push(join(appData, 'npm', 'codex.cmd'));
    candidates.push(join(homedir(), '.cargo', 'bin', 'codex.exe'));
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'OpenAI', 'codex.exe'));
      candidates.push(join(localAppData, 'Programs', 'ChatGPT', 'resources', 'codex-cli', 'codex.exe'));
      candidates.push(join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe'));
    }
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return unwrapWindowsCmd(candidate);
    }
  }

  if (IS_WIN) {
    const msixCodex = findWindowsMsixCodex();
    if (msixCodex) return unwrapWindowsCmd(msixCodex);
  }
  return null;
}

function missingCodexMessage() {
  if (IS_WIN) {
    return '没找到 Codex: 请先安装 Codex 桌面版或 Codex CLI（如 npm i -g @openai/codex），或设置环境变量 CODEX_BIN';
  }
  return '没找到 Codex: 请先装 ChatGPT 桌面版（或安装 codex CLI / 设置 CODEX_BIN）';
}

function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
}

function resolveDir(target) {
  if (!target || !existsSync(target) || !statSync(target).isDirectory()) {
    console.error(`目录不存在: ${target ?? ''}`);
    process.exit(2);
  }
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function need(actual, expected) {
  if (actual < expected) {
    console.error('参数不对, 用法见脚本开头');
    process.exit(2);
  }
}

function readAgyMeta() {
  let agyConversationId = (process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || undefined;
  let agyRootConversationId;
  let agyStepIndex;
  const rawSourceMeta = process.env.ANTIGRAVITY_SOURCE_METADATA || '';
  if (rawSourceMeta.trim()) {
    try {
      const sm = JSON.parse(rawSourceMeta);
      if (!agyConversationId && typeof sm.conversationId === 'string' && sm.conversationId.trim()) {
        agyConversationId = sm.conversationId.trim();
      }
      if (typeof sm.rootConversationId === 'string' && sm.rootConversationId.trim()) {
        agyRootConversationId = sm.rootConversationId.trim();
      }
      if (typeof sm.stepIndex === 'number' && Number.isFinite(sm.stepIndex) && sm.stepIndex >= 0) {
        agyStepIndex = Math.floor(sm.stepIndex);
      }
    } catch {
      // Ignore malformed metadata
    }
  }
  if (!agyRootConversationId && agyConversationId) {
    agyRootConversationId = agyConversationId;
  }
  return { agyConversationId, agyRootConversationId, agyStepIndex };
}

function writeRunMeta(metaPath, fields) {
  const { agyConversationId, agyRootConversationId, agyStepIndex } = readAgyMeta();
  const data = {
    runId: fields.runId,
    target: 'codex',
    pid: Number(fields.pid) || 0,
    mode: fields.mode,
    workdir: fields.workdir,
    provider: 'codex',
    model: fields.model,
    sessionId: fields.sessionId,
    status: fields.status,
    startedAt: Number(fields.startedAt) || Date.now(),
    endedAt: fields.endedAt !== undefined ? Number(fields.endedAt) : undefined,
    exitCode: fields.exitCode !== undefined ? Number(fields.exitCode) : undefined,
    logPath: fields.logPath,
    outPath: fields.outPath,
    eventsPath: fields.eventsPath,
    prompt: fields.prompt || undefined,
    agyConversationId,
    agyRootConversationId,
    agyStepIndex,
  };
  const tmpPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  const body = JSON.stringify(data, null, 2) + '\n';
  try {
    writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
    safeChmod(tmpPath, 0o600);
    renameSync(tmpPath, metaPath);
  } catch {
    try { rmSync(tmpPath, { force: true }); } catch {}
    writeFileSync(metaPath, body, { encoding: 'utf8', mode: 0o600 });
    safeChmod(metaPath, 0o600);
  }
}

function killProcessTree(pid) {
  if (!pid || pid <= 0) return;
  if (IS_WIN) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 3000 });
    } catch {
      try { process.kill(pid); } catch {}
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already exited
  }
}

function tailLines(filePath, count = 20) {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-count).join('\n');
  } catch {
    return '';
  }
}

async function run(name, workdir, model, prompt, codexArgs) {
  ensurePrivateDir(LOG_DIR);
  ensurePrivateDir(RUNS_DIR);

  const codexCmd = resolveCodexCommand();
  if (!codexCmd) {
    console.error(missingCodexMessage());
    return 1;
  }

  const tsPrefix = formatTsPrefix();
  const logBase = join(LOG_DIR, `${tsPrefix}-${process.pid}`);
  const runId = `${tsPrefix}-${process.pid}-${name}`;
  const outPath = `${logBase}-${name}.md`;
  const errPath = `${logBase}-${name}.log`;
  const eventsPath = join(RUNS_DIR, `${runId}.events.jsonl`);
  const metaPath = join(RUNS_DIR, `${runId}.meta.json`);

  for (const f of [outPath, errPath, eventsPath]) {
    writeFileSync(f, '', { encoding: 'utf8', mode: 0o600 });
    safeChmod(f, 0o600);
  }

  const startedAt = Date.now();
  const baseMeta = {
    runId,
    pid: 0,
    mode: name,
    workdir,
    model,
    sessionId: '',
    status: 'running',
    startedAt,
    logPath: errPath,
    outPath,
    eventsPath,
    prompt,
  };
  writeRunMeta(metaPath, baseMeta);

  const eventsFd = openSync(eventsPath, 'w', 0o600);
  const errFd = openSync(errPath, 'w', 0o600);
  const fullArgs = [...codexCmd.prefixArgs, ...codexArgs, '-o', outPath];

  let child;
  try {
    child = spawn(codexCmd.command, fullArgs, {
      cwd: workdir,
      env: { ...process.env, ...codexCmd.envOverlay },
      stdio: ['ignore', eventsFd, errFd],
      shell: codexCmd.useShell,
      windowsHide: true,
    });
  } catch (err) {
    closeSync(eventsFd);
    closeSync(errFd);
    writeRunMeta(metaPath, { ...baseMeta, status: 'failed', endedAt: Date.now(), exitCode: 1 });
    console.error(`启动 Codex 失败: ${err?.message || err}`);
    return 1;
  }

  const childPid = child.pid || 0;
  writeRunMeta(metaPath, { ...baseMeta, pid: childPid });

  let aborted = false;
  const onSignal = () => {
    if (aborted) return;
    aborted = true;
    killProcessTree(childPid);
    writeRunMeta(metaPath, {
      ...baseMeta,
      pid: childPid,
      status: 'aborted',
      endedAt: Date.now(),
      exitCode: 130,
    });
    process.exit(130);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const rc = await new Promise((resolveExit) => {
    child.on('error', (err) => {
      try {
        writeFileSync(errPath, `spawn error: ${err?.message || err}\n`, { flag: 'a', encoding: 'utf8' });
      } catch {}
      resolveExit(1);
    });
    child.on('close', (code, signal) => {
      if (typeof code === 'number') resolveExit(code);
      else if (signal === 'SIGINT') resolveExit(130);
      else if (signal === 'SIGTERM') resolveExit(143);
      else resolveExit(1);
    });
  });

  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  try { closeSync(eventsFd); } catch {}
  try { closeSync(errFd); } catch {}

  let sid = '';
  try {
    const errRaw = readFileSync(errPath, 'utf8');
    const m = errRaw.match(/^session id:\s*(\S+)/m);
    if (m) sid = m[1];
  } catch {}

  let outHasContent = false;
  try {
    outHasContent = statSync(outPath).size > 0;
  } catch {}

  if (!sid || !outHasContent) {
    try {
      const rawEvents = readFileSync(eventsPath, 'utf8');
      let tid = '';
      let lastMsg = '';
      for (const line of rawEvents.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try {
          const ev = JSON.parse(s);
          if (ev.type === 'thread.started' && ev.thread_id) tid = String(ev.thread_id);
          if (
            ev.type === 'item.completed' &&
            ev.item &&
            ev.item.type === 'agent_message' &&
            typeof ev.item.text === 'string'
          ) {
            lastMsg = ev.item.text;
          }
        } catch {}
      }
      if (!outHasContent && lastMsg.trim()) {
        writeFileSync(outPath, lastMsg.trim() + '\n', { encoding: 'utf8', mode: 0o600 });
        safeChmod(outPath, 0o600);
      }
      if (!sid && tid) sid = tid;
    } catch {}
  }

  const endedAt = Date.now();
  if (rc !== 0) {
    const failStatus = rc === 130 || rc === 143 ? 'aborted' : 'failed';
    writeRunMeta(metaPath, {
      ...baseMeta,
      pid: childPid,
      sessionId: sid,
      status: failStatus,
      endedAt,
      exitCode: rc,
    });
    console.log(`Codex 运行失败, 日志: ${errPath}`);
    const tail = tailLines(errPath, 20);
    if (tail) console.log(tail);
    return 1;
  }

  writeRunMeta(metaPath, {
    ...baseMeta,
    pid: childPid,
    sessionId: sid,
    status: 'completed',
    endedAt,
    exitCode: rc,
  });

  console.log(`会话ID: ${sid}`);
  console.log(`过程日志: ${errPath}`);
  console.log('----- GPT 的汇报 -----');
  try {
    process.stdout.write(readFileSync(outPath, 'utf8'));
    console.log();
  } catch {}
  return 0;
}

async function main() {
  const args = process.argv.slice(2);
  const first = args[0] || '';

  if (first === '--check') {
    const codexCmd = resolveCodexCommand();
    if (!codexCmd) {
      console.log(missingCodexMessage());
      process.exit(1);
    }
    const loginRes = spawnSync(
      codexCmd.command,
      [...codexCmd.prefixArgs, 'login', 'status'],
      {
        stdio: 'ignore',
        env: { ...process.env, ...codexCmd.envOverlay },
        shell: codexCmd.useShell,
        windowsHide: true,
      },
    );
    if (loginRes.status !== 0 && !hasCustomProviderAuth()) {
      console.log(
        IS_WIN
          ? 'Codex 未登录: 请先在 Codex 桌面版登录、运行 codex login 或在 ~/.codex/config.toml 配置自定义 Provider'
          : 'Codex 未登录: 打开 ChatGPT 桌面版登录',
      );
      process.exit(1);
    }
    const tmpDir = mkdtempSync(join(tmpdir(), 'ask-codex-check-'));
    try {
      const code = await run(
        'check',
        tmpDir,
        WORK,
        '只回复这一句: GPT 已接通',
        [
          'exec',
          '--json',
          '-m',
          WORK,
          '-c',
          'model_reasoning_effort="low"',
          '-s',
          'read-only',
          '--skip-git-repo-check',
          '-C',
          tmpDir,
          '只回复这一句: GPT 已接通',
        ],
      );
      process.exit(code);
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  } else if (first === '--resume') {
    need(args.length, 4);
    const workdir = resolveDir(args[2]);
    const code = await run(
      'resume',
      workdir,
      WORK,
      args[3],
      [
        'exec',
        'resume',
        '--json',
        args[1],
        '-m',
        WORK,
        '-c',
        EFFORT,
        '-c',
        'sandbox_mode="workspace-write"',
        `${args[3]} ${RULES}`,
      ],
    );
    process.exit(code);
  } else if (first === '--review') {
    need(args.length, 2);
    const workdir = resolveDir(args[1]);
    const gitEnv = cleanGitEnv();
    const insideRes = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: workdir,
      env: gitEnv,
      encoding: 'utf8',
      windowsHide: true,
    });
    const headRes = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: workdir,
      env: gitEnv,
      stdio: 'ignore',
      windowsHide: true,
    });
    if ((insideRes.stdout || '').trim() !== 'true' || headRes.status !== 0) {
      console.log('不是 git 仓库, 先 git init 并提交一次');
      process.exit(1);
    }
    const extra = args[2] || '';
    const reviewPrompt = extra ? `${extra}\n\n${REVIEW_ASK}` : REVIEW_ASK;
    const code = await run(
      'review',
      workdir,
      REVIEW,
      reviewPrompt,
      [
        'exec',
        '--json',
        '-m',
        REVIEW,
        '-c',
        EFFORT,
        '-s',
        'read-only',
        '-C',
        '.',
        `${REVIEW_ASK} ${extra}`,
      ],
    );
    process.exit(code);
  } else if (first === '--image') {
    console.error('ask-codex 已停用出图，生图请仅使用反重力自带生图能力');
    process.exit(2);
  } else if (first === '--research') {
    need(args.length, 3);
    const workdir = resolveDir(args[1]);
    const code = await run(
      'research',
      workdir,
      REVIEW,
      args[2],
      [
        'exec',
        '--json',
        '-m',
        REVIEW,
        '-s',
        'workspace-write',
        '--skip-git-repo-check',
        '-C',
        workdir,
        `上网查资料回答问题: 多个来源互相核对, 结论附网址, 查不到就直说。\n中文交回, 先写结论。问题: ${args[2]}`,
      ],
    );
    process.exit(code);
  } else if (!first || first.startsWith('-')) {
    console.error('参数不对, 用法见脚本开头');
    process.exit(2);
  } else {
    need(args.length, 2);
    const workdir = resolveDir(args[0]);
    const code = await run(
      'work',
      workdir,
      WORK,
      args[1],
      [
        'exec',
        '--json',
        '-m',
        WORK,
        '-c',
        EFFORT,
        '-s',
        'workspace-write',
        '--skip-git-repo-check',
        '-C',
        workdir,
        `${args[1]} ${RULES}`,
      ],
    );
    process.exit(code);
  }
}

await main();
