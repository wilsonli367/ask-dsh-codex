#!/usr/bin/env node
// ask-dsh: 总指挥把活派给 DeepSeek Harness (dsh 命令行) — macOS / Windows / Linux 通用
//   ask-dsh --check                           自检 (read-only)
//   ask-dsh <目录> "任务"                     写代码 (workspace-write)
//   ask-dsh --resume <会话ID> <目录> "追加"   接着上次干 (沿用原会话权限)
//   ask-dsh --review <目录> ["补充要求"]      终审改动 (read-only, 目录须是已提交的 git 仓库)
//   ask-dsh --research <目录> "问题"          上网查资料 (read-only), 结论附来源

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
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PATCH = resolve(SCRIPT_DIR, '..', 'config', 'headless-auth.patch.yml');

const LOG_DIR = process.env.ASK_DSH_HOME || join(homedir(), '.ask-dsh');
const SESS_DIR = join(LOG_DIR, 'sessions');
const RUNS_DIR = join(LOG_DIR, 'runs');

const RULES = `规则: 只做任务写明的, 不顺手加功能; 接口已定死的不改。
任务里的事实和代码或数据对不上时, 先停下来指出。不装依赖、不提交、不推送。
最后用中文交回: 改了哪些文件、怎么测的、测试结果。`;

const READONLY_FOLLOWUP = '规则: 保持只读审查, 不要修改、创建或删除任何文件。';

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
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${process.pid}`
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

function unwrapWindowsDshCmd(cmdPath) {
  const ext = extname(cmdPath).toLowerCase();
  if (!IS_WIN || (ext !== '.cmd' && ext !== '.bat')) {
    return { command: cmdPath, prefixArgs: [], envOverlay: {}, displayPath: cmdPath, useShell: false };
  }
  try {
    const content = readFileSync(cmdPath, 'utf8');
    const cmdDir = dirname(cmdPath);

    // DeepSeek Harness Desktop Windows wrapper:
    //   set "ELECTRON_RUN_AS_NODE=1"
    //   "%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\...\cli.js" %*
    if (/ELECTRON_RUN_AS_NODE=1/i.test(content)) {
      const exeMatch = content.match(/"%~dp0([^"\r\n]+\.exe)"/i);
      const cliMatch = content.match(/"%~dp0([^"\r\n]+cli\.js)"/i);
      if (exeMatch && cliMatch) {
        const exePath = resolve(cmdDir, exeMatch[1]);
        const cliPath = resolve(cmdDir, cliMatch[1]);
        const extraFlags = content.includes('--expose-internals') ? ['--expose-internals'] : [];
        if (isExistingFile(exePath)) {
          return {
            command: exePath,
            prefixArgs: [...extraFlags, cliPath],
            envOverlay: { ELECTRON_RUN_AS_NODE: '1' },
            displayPath: cmdPath,
            useShell: false,
          };
        }
      }
    }

    // Generic npm cmd-shim
    const jsMatch = content.match(/"%(?:~)?dp0%[\\/]?([^"\r\n]+\.(?:m?js|cjs))"/i);
    if (jsMatch) {
      const scriptPath = resolve(cmdDir, jsMatch[1]);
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

function resolveDshCommand() {
  const candidates = [];
  if (process.env.DSH_BIN) candidates.push(process.env.DSH_BIN);

  const fromPath = findInPath(IS_WIN ? ['dsh.exe', 'dsh.cmd', 'dsh.bat', 'dsh'] : ['dsh']);
  if (fromPath) candidates.push(fromPath);

  if (IS_MAC) {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh');
  } else if (IS_WIN) {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || '';
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    }
    if (programFiles) {
      candidates.push(join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    }
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return unwrapWindowsDshCmd(candidate);
    }
  }
  return null;
}

function requireRuntime() {
  const dshCmd = resolveDshCommand();
  if (!dshCmd) {
    console.error('没找到 dsh: 请先安装 DeepSeek Harness 桌面版（或设置环境变量 DSH_BIN）');
    process.exit(1);
  }
  if (!isExistingFile(PATCH)) {
    console.error(`缺少叠加配置: ${PATCH}`);
    process.exit(1);
  }
  return dshCmd;
}

function usageErr() {
  console.error('参数不对, 用法见脚本开头');
  process.exit(2);
}

function need(actual, expected) {
  if (actual < expected) usageErr();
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

function saveSessionMode(sid, mode) {
  if (/^[A-Za-z0-9._-]+$/.test(sid) && mode) {
    const p = join(SESS_DIR, `${sid}.mode`);
    writeFileSync(p, `${mode}\n`, { encoding: 'utf8', mode: 0o600 });
    safeChmod(p, 0o600);
  }
}

function loadSessionMode(sid) {
  if (!/^[A-Za-z0-9._-]+$/.test(sid)) return '';
  const p = join(SESS_DIR, `${sid}.mode`);
  if (!isExistingFile(p)) return '';
  try {
    const firstLine = readFileSync(p, 'utf8').split(/\r?\n/, 1)[0] || '';
    return firstLine.replace(/\s+/g, '');
  } catch {
    return '';
  }
}

function loadSavedDshConfig() {
  const SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
  const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  let work = '';
  let review = '';
  let workProvider = '';
  let reviewProvider = '';
  let workEffort = '';
  let reviewEffort = '';
  try {
    const cfgPath = join(LOG_DIR, 'config.json');
    const st = lstatSync(cfgPath);
    if (st.isFile() && st.size <= 32768) {
      const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        const pick = (v) => (typeof v === 'string' && SAFE_RE.test(v.trim()) ? v.trim() : '');
        const pickEffort = (v) => {
          const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
          return EFFORTS.has(s) ? s : '';
        };
        work = pick(raw.workModel);
        review = pick(raw.reviewModel);
        const legacyProv = pick(raw.provider);
        const hasWorkProv = Object.prototype.hasOwnProperty.call(raw, 'workProvider');
        const hasReviewProv = Object.prototype.hasOwnProperty.call(raw, 'reviewProvider');
        workProvider = hasWorkProv ? pick(raw.workProvider) : legacyProv;
        reviewProvider = hasReviewProv ? pick(raw.reviewProvider) : legacyProv;
        const legacyEffort = pickEffort(raw.effort);
        const hasWorkEffort = Object.prototype.hasOwnProperty.call(raw, 'workEffort');
        const hasReviewEffort = Object.prototype.hasOwnProperty.call(raw, 'reviewEffort');
        workEffort = hasWorkEffort ? pickEffort(raw.workEffort) : legacyEffort;
        reviewEffort = hasReviewEffort ? pickEffort(raw.reviewEffort) : legacyEffort;
      }
    }
  } catch {
    // Ignore invalid or missing config.json
  }
  return { work, review, workProvider, reviewProvider, workEffort, reviewEffort };
}

function buildRuntimePatch(basePatchPath, outPatchPath, modeDefaultModel = '', configProvider = '', configEffort = '') {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const desktopPatchPath = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
  const wbEntryPath = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-connect-workbuddy', 'lib', 'index.js');

  const out = [readFileSync(basePatchPath, 'utf8').trimEnd()];
  let desktopProvider = '';
  let desktopModel = '';
  let hasWorkbuddy = false;

  if (existsSync(desktopPatchPath)) {
    const desktopRaw = readFileSync(desktopPatchPath, 'utf8');
    const blocks = desktopRaw.split(/\r?\n(?=- )/);

    const modelBlock = blocks.find((b) => /^- id:\s*agent-default-model\b/.test(b));
    if (modelBlock) {
      const lines = modelBlock.split(/\r?\n/);
      const cfgIdx = lines.findIndex((l) => /^\s{2}config:\s*$/.test(l));
      if (cfgIdx !== -1) {
        let fieldIndent = -1;
        for (const line of lines.slice(cfgIdx + 1)) {
          if (/^\s*(?:#.*)?$/.test(line)) continue;
          const indent = line.search(/\S/);
          if (indent <= 2) break;
          if (fieldIndent === -1) fieldIndent = indent;
          if (indent !== fieldIndent) continue;
          const pm = /^provider:\s*(.+)$/.exec(line.slice(indent));
          const mm = /^model:\s*(.+)$/.exec(line.slice(indent));
          const unquote = (s) => s.replace(/(?:^|\s+)#.*$/, '').trim().replace(/^["']|["']$/g, '');
          if (pm && !desktopProvider) desktopProvider = unquote(pm[1]);
          if (mm && !desktopModel) desktopModel = unquote(mm[1]);
        }
      }
    }

    const wbBlock = blocks.find((b) => /^- id:\s*dsh-connect-workbuddy\b/.test(b));
    if (wbBlock && existsSync(wbEntryPath)) {
      hasWorkbuddy = true;
      const wbLines = wbBlock.split(/\r?\n/);
      const cfgIdx = wbLines.findIndex((l) => /^\s{2}config:\s*$/.test(l));
      out.push('- insert:');
      out.push('    - id: dsh-connect-workbuddy');
      out.push('      name: ' + JSON.stringify(wbEntryPath));
      if (cfgIdx !== -1) {
        for (const line of wbLines.slice(cfgIdx)) {
          out.push(line ? '    ' + line : '');
        }
      }
    }

    for (const passthroughId of ['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account']) {
      const blk = blocks.find((b) => new RegExp('^- id:\\s*' + passthroughId + '\\b').test(b));
      if (blk && blk.trim()) {
        out.push(blk.trimEnd());
      }
    }
  }

  const envProvider = (process.env.DSH_PROVIDER || '').trim();
  const cfgProvider = (configProvider || '').trim();
  const envModel = (process.env.DSH_MODEL || '').trim();
  let finalProvider = envProvider || cfgProvider || desktopProvider || (hasWorkbuddy ? 'workbuddy' : 'deepseek-official');
  let chosenRoleModel = modeDefaultModel;
  if (!hasWorkbuddy && chosenRoleModel === 'deepseek-v4.1-flash') {
    chosenRoleModel = '';
  }
  const finalModel = envModel || chosenRoleModel || desktopModel || 'deepseek-flash';
  if (!envProvider && !cfgProvider && envModel === 'deepseek-flash') {
    finalProvider = 'deepseek-official';
  }

  out.push('- id: agent-default-model');
  out.push('  config:');
  out.push('    provider: ' + JSON.stringify(finalProvider));
  out.push('    model: ' + JSON.stringify(finalModel));
  const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  const finalEffort = typeof configEffort === 'string' ? configEffort.trim().toLowerCase() : '';
  if (EFFORTS.has(finalEffort)) {
    out.push('    reasoningEffort: ' + JSON.stringify(finalEffort));
  }

  writeFileSync(outPatchPath, out.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  safeChmod(outPatchPath, 0o600);
  return { provider: finalProvider, model: finalModel, effort: EFFORTS.has(finalEffort) ? finalEffort : '' };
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
    } catch {}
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
    target: 'dsh',
    pid: Number(fields.pid) || 0,
    mode: fields.mode,
    workdir: fields.workdir,
    provider: fields.provider,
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
  } catch {}
}

function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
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

async function run(name, recordMode, workdir, prompt, dshArgs) {
  ensurePrivateDir(LOG_DIR);
  ensurePrivateDir(SESS_DIR);
  ensurePrivateDir(RUNS_DIR);

  const dshCmd = requireRuntime();
  const tsPrefix = formatTsPrefix();
  const logBase = join(LOG_DIR, tsPrefix);
  const runId = `${tsPrefix}-${name}`;
  const outPath = `${logBase}-${name}.md`;
  const errPath = `${logBase}-${name}.err.log`;
  const logPath = `${logBase}-${name}.log`;
  const patchTmp = `${logBase}-${name}.patch.yml`;
  const eventsPath = join(RUNS_DIR, `${runId}.events.jsonl`);
  const metaPath = join(RUNS_DIR, `${runId}.meta.json`);

  for (const f of [eventsPath, errPath, logPath, outPath, patchTmp]) {
    writeFileSync(f, '', { encoding: 'utf8', mode: 0o600 });
    safeChmod(f, 0o600);
  }

  const savedCfg = loadSavedDshConfig();
  const modeDefaultModel =
    name === 'review'
      ? process.env.DSH_REVIEW_MODEL || savedCfg.review || 'deepseek-v4-pro'
      : process.env.DSH_WORK_MODEL || savedCfg.work || 'deepseek-v4.1-flash';
  const modeConfigProvider = name === 'review' ? savedCfg.reviewProvider : savedCfg.workProvider;
  const pickEnvEffort = (v) => {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
    return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(s) ? s : '';
  };
  const modeConfigEffort =
    name === 'check'
      ? ''
      : name === 'review'
        ? pickEnvEffort(process.env.DSH_REVIEW_EFFORT) || pickEnvEffort(process.env.DSH_EFFORT) || savedCfg.reviewEffort
        : pickEnvEffort(process.env.DSH_WORK_EFFORT) || pickEnvEffort(process.env.DSH_EFFORT) || savedCfg.workEffort;

  const { provider: runtimeProvider, model: runtimeModel } = buildRuntimePatch(
    PATCH,
    patchTmp,
    modeDefaultModel,
    modeConfigProvider,
    modeConfigEffort,
  );

  const startedAt = Date.now();
  const baseMeta = {
    runId,
    pid: 0,
    mode: name,
    workdir,
    provider: runtimeProvider,
    model: runtimeModel,
    sessionId: '',
    status: 'running',
    startedAt,
    logPath,
    outPath,
    eventsPath,
    prompt,
  };
  writeRunMeta(metaPath, baseMeta);

  const eventsFd = openSync(eventsPath, 'w', 0o600);
  const errFd = openSync(errPath, 'w', 0o600);
  const fullArgs = [...dshCmd.prefixArgs, '--profile', 'headless', '--patch', patchTmp, '--json', ...dshArgs];

  let child;
  try {
    child = spawn(dshCmd.command, fullArgs, {
      cwd: workdir,
      env: { ...process.env, ...dshCmd.envOverlay },
      stdio: ['ignore', eventsFd, errFd],
      shell: dshCmd.useShell,
      windowsHide: true,
    });
  } catch (err) {
    closeSync(eventsFd);
    closeSync(errFd);
    try { rmSync(patchTmp, { force: true }); } catch {}
    writeRunMeta(metaPath, { ...baseMeta, status: 'failed', endedAt: Date.now(), exitCode: 1 });
    console.error(`启动 DeepSeek Harness 失败: ${err?.message || err}`);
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
    try { rmSync(patchTmp, { force: true }); } catch {}
    try { rmSync(errPath, { force: true }); } catch {}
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
  try { rmSync(patchTmp, { force: true }); } catch {}

  let errRaw = '';
  let eventsRaw = '';
  try { errRaw = readFileSync(errPath, 'utf8'); } catch {}
  try { eventsRaw = readFileSync(eventsPath, 'utf8'); } catch {}
  const combinedLog = `=== STDERR ===\n${errRaw}${errRaw && !errRaw.endsWith('\n') ? '\n' : ''}=== STDOUT (JSONL) ===\n${eventsRaw}`;
  writeFileSync(logPath, combinedLog, { encoding: 'utf8', mode: 0o600 });
  safeChmod(logPath, 0o600);
  try { rmSync(errPath, { force: true }); } catch {}

  const clean = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();
  let sid = '';
  let deltaText = '';
  let finalText = '';
  let reason = '';
  let errmsg = '';
  let parseErr = '';

  for (const line of eventsRaw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const ev = JSON.parse(s);
      if (ev.sessionId) sid = String(ev.sessionId);
      if (ev.type === 'text' && typeof ev.text === 'string') deltaText += ev.text;
      if (ev.type === 'final') {
        if (typeof ev.text === 'string') finalText = ev.text;
        if (ev.reason && ev.reason.kind) reason = String(ev.reason.kind);
      }
      if (ev.type === 'error' && ev.message) errmsg = String(ev.message);
    } catch (e) {
      parseErr = `输出事件解析失败: ${e?.message || e}`;
      break;
    }
  }

  const text = (finalText || deltaText).trim();
  writeFileSync(outPath, text ? text + '\n' : '', { encoding: 'utf8', mode: 0o600 });
  safeChmod(outPath, 0o600);

  sid = clean(sid);
  reason = clean(reason);
  errmsg = clean(errmsg);
  parseErr = clean(parseErr);
  const hasText = Boolean(text);
  const endedAt = Date.now();

  if (rc !== 0 || parseErr || errmsg || reason !== 'completed' || !sid || !hasText) {
    const failStatus = rc === 130 || rc === 143 ? 'aborted' : 'failed';
    writeRunMeta(metaPath, {
      ...baseMeta,
      pid: childPid,
      sessionId: sid,
      status: failStatus,
      endedAt,
      exitCode: rc,
    });
    console.error(`DeepSeek 运行失败, 日志: ${logPath}`);
    if (parseErr) console.error(parseErr);
    if (combinedLog.includes('MISSING_CREDENTIAL')) {
      console.error('未检测到可用凭证: 请在 DeepSeek Harness 桌面端登录/配置模型密钥, 或设置环境变量 DEEPSEEK_API_KEY');
    }
    const tail = tailLines(logPath, 20);
    if (tail) console.error(tail);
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

  if (recordMode) saveSessionMode(sid, recordMode);

  console.log(`会话ID: ${sid}`);
  console.log(`过程日志: ${logPath}`);
  console.log('----- DeepSeek 的汇报 -----');
  process.stdout.write(readFileSync(outPath, 'utf8'));
  return 0;
}

async function main() {
  const args = process.argv.slice(2);
  const first = args[0] || '';

  if (first === '--check') {
    requireRuntime();
    const tmpDir = mkdtempSync(join(tmpdir(), 'ask-dsh-check-'));
    try {
      const code = await run(
        'check',
        'read-only',
        tmpDir,
        '只回复这一句: DeepSeek 已接通',
        ['--permission-mode', 'read-only', '--approval-policy', 'never', '只回复这一句: DeepSeek 已接通'],
      );
      process.exit(code);
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  } else if (first === '--resume') {
    need(args.length, 4);
    const workdir = resolveDir(args[2]);
    const savedMode = loadSessionMode(args[1]);
    let followup = args[3];
    if (savedMode === 'read-only') followup = `${args[3]} ${READONLY_FOLLOWUP}`;
    else if (savedMode === 'workspace-write') followup = `${args[3]} ${RULES}`;
    const code = await run(
      'resume',
      '',
      workdir,
      args[3],
      ['--session-id', args[1], '--approval-policy', 'never', followup],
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
      console.error('不是有效 git 仓库或尚未提交, 先 git init 并提交一次');
      process.exit(1);
    }
    const extra = args[2] || '';
    const reviewPrompt = extra ? `${extra}\n\n${REVIEW_ASK}` : REVIEW_ASK;
    const code = await run(
      'review',
      'read-only',
      workdir,
      reviewPrompt,
      ['--permission-mode', 'read-only', '--approval-policy', 'never', `${REVIEW_ASK} ${extra}`],
    );
    process.exit(code);
  } else if (first === '--research') {
    need(args.length, 3);
    const workdir = resolveDir(args[1]);
    const code = await run(
      'research',
      'read-only',
      workdir,
      args[2],
      [
        '--permission-mode',
        'read-only',
        '--approval-policy',
        'never',
        `上网查资料回答问题: 多个来源互相核对, 结论附网址, 查不到就直说。\n中文交回, 先写结论。问题: ${args[2]}`,
      ],
    );
    process.exit(code);
  } else if (!first || first.startsWith('-')) {
    usageErr();
  } else {
    need(args.length, 2);
    const workdir = resolveDir(args[0]);
    const code = await run(
      'work',
      'workspace-write',
      workdir,
      args[1],
      ['--permission-mode', 'workspace-write', '--approval-policy', 'never', `${args[1]} ${RULES}`],
    );
    process.exit(code);
  }
}

await main();
