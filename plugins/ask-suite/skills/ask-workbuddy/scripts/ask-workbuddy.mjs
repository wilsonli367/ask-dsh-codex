#!/usr/bin/env node
// ask-workbuddy: 总指挥把活派给 WorkBuddy (官方 CodeBuddy Code CLI) — macOS / Windows / Linux 通用
//   ask-workbuddy <目录> "任务"                     写代码
//   ask-workbuddy --resume <会话ID> <目录> "追加"   接着上次干
//   ask-workbuddy --review <目录> ["补充要求"]      只读终审改动 (目录须是 git 仓库)
//   ask-workbuddy --research <目录> "问题"          上网查资料, 结论附来源 (可省略目录)
//   ask-workbuddy --check                           自检连通性与登录态

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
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

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const RULES = `规则: 只做任务写明的, 不顺手加功能; 接口已定死的不改。
任务里的事实和代码或数据对不上时, 先停下来指出。不装依赖、不提交、不推送。
最后用中文交回: 改了哪些文件、怎么测的、测试结果。`;

const REVIEW_ASK = `你是终审, 只看不改。先用 git status 和 git diff (含未跟踪的新文件)
看清全部改动, 必要时跑测试, 对照验收标准逐条审查。问题分两级:
【挡上线】= 会算错钱、丢数据、越权、发错消息、让发布出事故, 且说得清怎么发生;
其他都是【建议】, 不挡上线。中文输出: 先写结论 (通过 / 不通过), 再列两级问题。`;

const REVIEW_ALLOWED_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git rev-parse:*)',
  'Bash(npm test:*)',
  'Bash(npm run test:*)',
  'Bash(npm run typecheck:*)',
  'Bash(pytest:*)',
  'Bash(go test:*)',
  'Bash(cargo test:*)',
];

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
    return { command: cmdPath, prefixArgs: [], displayPath: cmdPath };
  }
  try {
    const content = readFileSync(cmdPath, 'utf8');
    const cmdDir = dirname(cmdPath);
    // Standard npm cmd-shim: "%_prog%" "%dp0%\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy" %*
    const match = content.match(/"%(?:~)?dp0%[\\/]?([^"\r\n]+?bin[\\/][^"\r\n]+)"/i)
      || content.match(/"%(?:~)?dp0%[\\/]?([^"\r\n]+\.(?:m?js|cjs))"/i);
    if (match) {
      const scriptPath = resolve(cmdDir, match[1]);
      if (isExistingFile(scriptPath)) {
        return {
          command: process.execPath,
          prefixArgs: [scriptPath],
          displayPath: cmdPath,
        };
      }
    }
    const siblingBin = resolve(cmdDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
    if (isExistingFile(siblingBin)) {
      return {
        command: process.execPath,
        prefixArgs: [siblingBin],
        displayPath: cmdPath,
      };
    }
  } catch {
    // Fall back to cmd.exe below
  }
  return {
    command: process.env.ComSpec || 'cmd.exe',
    prefixArgs: ['/d', '/s', '/c', cmdPath],
    displayPath: cmdPath,
  };
}

function resolveCodebuddyCommand() {
  const candidates = [];
  if (process.env.CODEBUDDY_BIN) candidates.push(process.env.CODEBUDDY_BIN);

  const fromPath = findInPath(
    IS_WIN ? ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy.bat', 'codebuddy'] : ['codebuddy'],
  );
  if (fromPath) candidates.push(fromPath);

  if (IS_MAC) {
    candidates.push('/opt/homebrew/bin/codebuddy', '/usr/local/bin/codebuddy', join(homedir(), '.local', 'bin', 'codebuddy'));
  } else if (IS_WIN) {
    const appData = process.env.APPDATA || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    if (appData) {
      candidates.push(join(appData, 'npm', 'codebuddy.cmd'));
      candidates.push(join(appData, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'));
    }
    if (localAppData) {
      candidates.push(join(localAppData, 'npm', 'codebuddy.cmd'));
    }
  } else {
    candidates.push('/usr/local/bin/codebuddy', join(homedir(), '.local', 'bin', 'codebuddy'));
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      if (IS_WIN && extname(candidate) === '') {
        return { command: process.execPath, prefixArgs: [candidate], displayPath: candidate };
      }
      return unwrapWindowsCmd(candidate);
    }
  }
  return null;
}

function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
}

function resolveWorkdir(dirArg) {
  if (!dirArg || !existsSync(dirArg)) {
    process.stderr.write(`目录不存在: ${dirArg || ''}\n`);
    process.exit(2);
  }
  try {
    if (!statSync(dirArg).isDirectory()) {
      process.stderr.write(`目录不存在: ${dirArg}\n`);
      process.exit(2);
    }
    return realpathSync(dirArg);
  } catch {
    return resolve(dirArg);
  }
}

function readUserConfig(logDir) {
  const cfgPath = join(logDir, 'config.json');
  const out = { work: '', review: '', effort: '' };
  try {
    const st = lstatSync(cfgPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32768) return out;
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (raw && typeof raw === 'object') {
      const w = typeof raw.workModel === 'string' ? raw.workModel.trim() : '';
      const r = typeof raw.reviewModel === 'string' ? raw.reviewModel.trim() : '';
      const e = typeof raw.effort === 'string' ? raw.effort.trim().toLowerCase() : '';
      if (MODEL_RE.test(w)) out.work = w;
      if (MODEL_RE.test(r)) out.review = r;
      if (EFFORTS.has(e)) out.effort = e;
    }
  } catch {
    // Missing or unreadable config falls back to defaults
  }
  return out;
}

function sessionIsReadonly(runsDir, targetSid) {
  try {
    const files = readdirSync(runsDir)
      .filter((f) => f.endsWith('.meta.json'))
      .sort()
      .reverse()
      .slice(0, 300);
    for (const f of files) {
      try {
        const raw = JSON.parse(readFileSync(join(runsDir, f), 'utf8'));
        if (raw && raw.sessionId === targetSid) {
          return raw.mode === 'review' || raw.mode === 'research' || raw.mode === 'check';
        }
      } catch {
        // Skip unreadable meta file
      }
    }
  } catch {
    // Runs dir missing
  }
  return false;
}

function getAntigravityAttribution() {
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
      // Ignore malformed source metadata
    }
  }
  if (!agyRootConversationId && agyConversationId) {
    agyRootConversationId = agyConversationId;
  }
  return { agyConversationId, agyRootConversationId, agyStepIndex };
}

function writeRunMeta(metaPath, fields) {
  const { agyConversationId, agyRootConversationId, agyStepIndex } = getAntigravityAttribution();
  const data = {
    runId: fields.runId,
    target: 'workbuddy',
    pid: Number(fields.pid) || 0,
    mode: fields.mode,
    workdir: fields.workdir,
    provider: 'workbuddy',
    model: fields.model,
    sessionId: fields.sessionId || '',
    status: fields.status,
    startedAt: fields.startedAt,
    endedAt: fields.endedAt,
    exitCode: fields.exitCode,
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

function parseEventsAndWriteOutputs(eventsPath, outPath, errPath) {
  const raw = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : '';
  let sid = '';
  let model = '';
  let resultText = '';
  let lastAssistantText = '';
  let isErr = false;
  const errLines = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(s);
    } catch {
      continue;
    }
    if (typeof ev.session_id === 'string' && ev.session_id) sid = ev.session_id;
    if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string' && ev.model) {
      model = ev.model;
    }
    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      const texts = [];
      for (const blk of ev.message.content) {
        if (blk && blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
          texts.push(blk.text);
        }
      }
      if (texts.length) lastAssistantText = texts.join('\n');
    }
    if (ev.type === 'result') {
      if (typeof ev.result === 'string' && ev.result.trim()) resultText = ev.result;
      if (ev.is_error === true || ev.subtype === 'error_during_execution') {
        isErr = true;
        if (Array.isArray(ev.errors)) {
          for (const e of ev.errors) {
            if (typeof e === 'string' && e.trim()) errLines.push(e.trim());
          }
        }
      }
    }
  }
  const finalText = (resultText || lastAssistantText || '').trim();
  if (finalText) {
    writeFileSync(outPath, finalText + '\n', { encoding: 'utf8', mode: 0o600 });
    safeChmod(outPath, 0o600);
  }
  if (errLines.length) {
    appendFileSync(errPath, '\n' + errLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    safeChmod(errPath, 0o600);
  }
  const allErr = (errLines.join(' ') + ' ' + finalText).toLowerCase();
  const isAuth = allErr.includes('authentication required') || allErr.includes('/login');
  return { sid, model, finalText, isErr, isAuth };
}

function tailLines(filePath, count = 20) {
  try {
    const text = readFileSync(filePath, 'utf8');
    return text.split(/\r?\n/).slice(-count).join('\n');
  } catch {
    return '';
  }
}

function terminateChild(child) {
  if (!child || !child.pid) return;
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Process already exited
  }
}

async function runWorkbuddy({ logDir, runsDir, tsPrefix, name, workdir, model, prompt, cliArgs }) {
  const resolved = resolveCodebuddyCommand();
  if (!resolved) {
    process.stderr.write('没找到 codebuddy CLI: 请先运行 npm i -g @tencent-ai/codebuddy-code 并完成 codebuddy /login 登录（或设置 CODEBUDDY_BIN）\n');
    process.exit(1);
  }

  const runId = `${tsPrefix}-${process.pid}-${name}`;
  const baseLog = join(logDir, `${tsPrefix}-${process.pid}`);
  const outPath = `${baseLog}-${name}.md`;
  const errPath = `${baseLog}-${name}.log`;
  const eventsPath = join(runsDir, `${runId}.events.jsonl`);
  const metaPath = join(runsDir, `${runId}.meta.json`);

  for (const p of [outPath, errPath, eventsPath]) {
    writeFileSync(p, '', { encoding: 'utf8', mode: 0o600 });
    safeChmod(p, 0o600);
  }

  const startedAt = Date.now();
  const metaBase = {
    runId,
    mode: name,
    workdir,
    model,
    logPath: errPath,
    outPath,
    eventsPath,
    prompt,
    startedAt,
  };

  writeRunMeta(metaPath, { ...metaBase, pid: 0, status: 'running' });

  const eventsFd = openSync(eventsPath, 'w', 0o600);
  const errFd = openSync(errPath, 'w', 0o600);

  let child;
  try {
    child = spawn(resolved.command, [...resolved.prefixArgs, ...cliArgs], {
      cwd: workdir,
      stdio: ['ignore', eventsFd, errFd],
      windowsHide: true,
    });
  } catch (err) {
    closeSync(eventsFd);
    closeSync(errFd);
    writeRunMeta(metaPath, { ...metaBase, pid: 0, status: 'failed', endedAt: Date.now(), exitCode: 1 });
    process.stderr.write(`启动 codebuddy 失败: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  closeSync(eventsFd);
  closeSync(errFd);

  const childPid = child.pid || 0;
  writeRunMeta(metaPath, { ...metaBase, pid: childPid, status: 'running' });

  let aborted = false;
  const onSignal = () => {
    if (aborted) return;
    aborted = true;
    terminateChild(child);
    writeRunMeta(metaPath, {
      ...metaBase,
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
        appendFileSync(errPath, `\n${err.message}\n`, 'utf8');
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

  const parsed = parseEventsAndWriteOutputs(eventsPath, outPath, errPath);
  const actualModel = parsed.model || model;
  const endedAt = Date.now();

  if (rc !== 0 || parsed.isErr) {
    const failStatus = rc === 130 || rc === 143 ? 'aborted' : 'failed';
    const exitCode = rc === 0 ? 1 : rc;
    writeRunMeta(metaPath, {
      ...metaBase,
      model: actualModel,
      pid: childPid,
      status: failStatus,
      endedAt,
      exitCode,
      sessionId: parsed.sid,
    });
    if (parsed.isAuth) {
      process.stdout.write('WorkBuddy (CodeBuddy CLI) 未登录或登录已过期: 请在终端运行 codebuddy 完成 /login 后重试\n');
    }
    process.stdout.write(`WorkBuddy 运行失败, 日志: ${errPath}\n`);
    const tail = tailLines(errPath, 20);
    if (tail) process.stdout.write(tail + '\n');
    return 1;
  }

  writeRunMeta(metaPath, {
    ...metaBase,
    model: actualModel,
    pid: childPid,
    status: 'completed',
    endedAt,
    exitCode: 0,
    sessionId: parsed.sid,
  });

  process.stdout.write(`会话ID: ${parsed.sid}\n`);
  process.stdout.write(`过程日志: ${errPath}\n`);
  process.stdout.write('----- WorkBuddy 的汇报 -----\n');
  if (existsSync(outPath)) {
    process.stdout.write(readFileSync(outPath, 'utf8'));
  }
  process.stdout.write('\n');
  return 0;
}

function need(argc, min) {
  if (argc < min) {
    process.stderr.write('参数不对, 用法见脚本开头\n');
    process.exit(2);
  }
}

async function main() {
  const logDir = process.env.ASK_WORKBUDDY_HOME || join(homedir(), '.ask-workbuddy');
  const runsDir = join(logDir, 'runs');
  ensurePrivateDir(logDir);
  ensurePrivateDir(runsDir);

  const cfg = readUserConfig(logDir);
  const workModel = process.env.WORKBUDDY_WORK_MODEL || process.env.WORKBUDDY_MODEL || cfg.work || 'hy4flash-free';
  const reviewModel = process.env.WORKBUDDY_REVIEW_MODEL || process.env.WORKBUDDY_MODEL || cfg.review || 'hy4flash-free';
  const rawEffort = (process.env.WORKBUDDY_EFFORT || cfg.effort || 'high').trim().toLowerCase();
  const effort = EFFORTS.has(rawEffort) ? rawEffort : 'high';
  const tsPrefix = formatTsPrefix();

  const argv = process.argv.slice(2);
  const first = argv[0] || '';

  if (first === '--check') {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ask-workbuddy-check-'));
    try {
      const rc = await runWorkbuddy({
        logDir,
        runsDir,
        tsPrefix,
        name: 'check',
        workdir: tmpDir,
        model: workModel,
        prompt: '只回复这一句: WorkBuddy 已接通',
        cliArgs: [
          '-p',
          '--output-format', 'stream-json',
          '--model', workModel,
          '--effort', 'low',
          '--tools', '',
          '--max-turns', '1',
          '--',
          '只回复这一句: WorkBuddy 已接通',
        ],
      });
      process.exit(rc);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (first === '--resume') {
    need(argv.length, 4);
    const sid = argv[1];
    const workdir = resolveWorkdir(argv[2]);
    const extra = argv[3];
    const readonly = sessionIsReadonly(runsDir, sid);
    const rc = await runWorkbuddy({
      logDir,
      runsDir,
      tsPrefix,
      name: 'resume',
      workdir,
      model: readonly ? reviewModel : workModel,
      prompt: extra,
      cliArgs: readonly
        ? [
            '-p',
            '--resume', sid,
            '--output-format', 'stream-json',
            '--model', reviewModel,
            '--effort', effort,
            '--permission-mode', 'dontAsk',
            '--tools', 'Read,Glob,Grep,WebSearch,WebFetch,Bash',
            '--allowedTools', ...REVIEW_ALLOWED_TOOLS, 'WebSearch', 'WebFetch',
            '--',
            extra,
          ]
        : [
            '-p',
            '--resume', sid,
            '--output-format', 'stream-json',
            '--model', workModel,
            '--effort', effort,
            '--permission-mode', 'bypassPermissions',
            '--',
            `${extra} ${RULES}`,
          ],
    });
    process.exit(rc);
  }

  if (first === '--review') {
    need(argv.length, 2);
    const workdir = resolveWorkdir(argv[1]);
    const gitEnv = cleanGitEnv();
    const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: workdir,
      env: gitEnv,
      encoding: 'utf8',
      windowsHide: true,
    });
    const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: workdir,
      env: gitEnv,
      encoding: 'utf8',
      windowsHide: true,
    });
    if ((inside.stdout || '').trim() !== 'true' || head.status !== 0) {
      process.stdout.write('不是 git 仓库, 先 git init 并提交一次\n');
      process.exit(1);
    }
    const extra = argv[2] || '';
    const reviewPrompt = extra ? `${extra}\n\n${REVIEW_ASK}` : REVIEW_ASK;
    const rc = await runWorkbuddy({
      logDir,
      runsDir,
      tsPrefix,
      name: 'review',
      workdir,
      model: reviewModel,
      prompt: reviewPrompt,
      cliArgs: [
        '-p',
        '--output-format', 'stream-json',
        '--model', reviewModel,
        '--effort', effort,
        '--permission-mode', 'dontAsk',
        '--tools', 'Read,Glob,Grep,Bash',
        '--allowedTools', ...REVIEW_ALLOWED_TOOLS,
        '--',
        `${REVIEW_ASK} ${extra}`,
      ],
    });
    process.exit(rc);
  }

  if (first === '--image') {
    process.stderr.write('ask-workbuddy 已停用出图，生图请仅使用反重力自带生图能力\n');
    process.exit(2);
  }

  if (first === '--research') {
    need(argv.length, 2);
    const workdir = argv.length >= 3 ? resolveWorkdir(argv[1]) : process.cwd();
    const question = argv.length >= 3 ? argv[2] : argv[1];
    const rc = await runWorkbuddy({
      logDir,
      runsDir,
      tsPrefix,
      name: 'research',
      workdir,
      model: reviewModel,
      prompt: question,
      cliArgs: [
        '-p',
        '--output-format', 'stream-json',
        '--model', reviewModel,
        '--effort', effort,
        '--permission-mode', 'dontAsk',
        '--tools', 'Read,Glob,Grep,WebSearch,WebFetch',
        '--allowedTools', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch',
        '--',
        `上网查资料回答问题: 多个来源互相核对, 结论附网址, 查不到就直说。\n中文交回, 先写结论。问题: ${question}`,
      ],
    });
    process.exit(rc);
  }

  if (!first || first.startsWith('-')) {
    process.stderr.write('参数不对, 用法见脚本开头\n');
    process.exit(2);
  }

  need(argv.length, 2);
  const workdir = resolveWorkdir(argv[0]);
  const task = argv[1];
  const rc = await runWorkbuddy({
    logDir,
    runsDir,
    tsPrefix,
    name: 'work',
    workdir,
    model: workModel,
    prompt: task,
    cliArgs: [
      '-p',
      '--output-format', 'stream-json',
      '--model', workModel,
      '--effort', effort,
      '--permission-mode', 'bypassPermissions',
      '--',
      `${task} ${RULES}`,
    ],
  });
  process.exit(rc);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
