import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  defaultAntigravityDir,
  readAntigravityWindows,
  recoverPromptFromTranscript,
  type RunAttribution,
} from './agy-windows.js';
import { collectWorkdirDiff } from './git-diff.js';
import {
  isPidAlive,
  parseEventsByTarget,
  reconcileMetaStatus,
} from './parsers.js';
import {
  ALL_WINDOWS_ID,
  type MonitorPayload,
  type MonitorTarget,
  type RunDetail,
  type RunMeta,
  type RunSummary,
} from './types.js';

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

export function defaultBaseDir(target: MonitorTarget): string {
  if (target === 'dsh') {
    return process.env.ASK_DSH_HOME || join(homedir(), '.ask-dsh');
  }
  if (target === 'workbuddy') {
    return process.env.ASK_WORKBUDDY_HOME || join(homedir(), '.ask-workbuddy');
  }
  return process.env.ASK_CODEX_HOME || join(homedir(), '.ask-codex');
}

export function runsDirOf(baseDir: string): string {
  return join(baseDir, 'runs');
}

function isRealDir(dirPath: string): boolean {
  try {
    const lst = lstatSync(dirPath);
    return !lst.isSymbolicLink() && lst.isDirectory();
  } catch {
    return false;
  }
}

function isWithinDir(rootReal: string, fileReal: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (process.platform === 'win32') {
    return fileReal.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return fileReal.startsWith(prefix);
}

function readTextWithinDir(rootDir: string, candidatePath: string): string {
  try {
    if (!isRealDir(rootDir)) return '';
    const rootReal = realpathSync(rootDir);
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return '';
    const fileReal = realpathSync(candidatePath);
    if (!isWithinDir(rootReal, fileReal)) return '';
    return readFileSync(fileReal, 'utf8');
  } catch {
    return '';
  }
}

function readJsonWithinDir<T>(rootDir: string, filePath: string): T | null {
  const raw = readTextWithinDir(rootDir, filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function buildSummary(
  target: MonitorTarget,
  meta: RunMeta,
  parsed: ReturnType<typeof parseEventsByTarget>,
  attribution?: RunAttribution,
): RunSummary {
  let status = reconcileMetaStatus(meta);
  if (status === 'running' && parsed.derivedStatus && !isPidAlive(meta.pid)) {
    status = parsed.derivedStatus;
  }
  const now = Date.now();
  const endedAt = meta.endedAt ?? (status !== 'running' ? now : null);
  const elapsedMs = Math.max(0, (endedAt ?? now) - meta.startedAt);

  return {
    runId: meta.runId,
    target,
    pid: meta.pid,
    mode: meta.mode || 'work',
    workdir: parsed.workdir || meta.workdir || '',
    provider: meta.provider || (target === 'dsh' ? 'deepseek' : target === 'workbuddy' ? 'workbuddy' : 'codex'),
    model: meta.model || 'default',
    sessionId: parsed.sessionId || meta.sessionId || '',
    status,
    startedAt: meta.startedAt,
    endedAt,
    elapsedMs,
    stepCount: parsed.stepCount,
    currentStepLabel:
      status === 'running'
        ? parsed.currentStepLabel || '运行中'
        : status === 'completed'
          ? '已完成'
          : status === 'aborted'
            ? '已中止'
            : '执行失败',
    usage: parsed.usage,
    ...attribution,
  };
}

interface WindowQuery {
  antigravityDir?: string;
  windowId?: string;
}

interface MonitorQuery extends WindowQuery {
  baseDir?: string;
  runId?: string;
  limit?: number;
  explicitWindow?: boolean;
  preferRunWindow?: boolean;
  includeDetail?: boolean;
}

interface IndexedRun {
  meta: RunMeta;
  attribution?: RunAttribution;
}

function readRunMetas(target: MonitorTarget, baseDir: string, runsDir: string): RunMeta[] {
  if (!isRealDir(baseDir) || !isRealDir(runsDir)) return [];

  let files: string[];
  try {
    files = readdirSync(runsDir).filter((file) => file.endsWith('.meta.json'));
  } catch {
    return [];
  }

  const metas: RunMeta[] = [];
  for (const file of files) {
    const meta = readJsonWithinDir<RunMeta>(runsDir, join(runsDir, file));
    if (!meta || !meta.runId || !SAFE_ID.test(meta.runId) || meta.target !== target
      || file !== meta.runId + '.meta.json') continue;
    metas.push(meta);
  }
  return metas;
}

function createRunView(target: MonitorTarget, {
  baseDir = defaultBaseDir(target),
  antigravityDir = defaultAntigravityDir(),
  windowId,
  runId,
  preferRunWindow,
}: MonitorQuery) {
  const runsDir = runsDirOf(baseDir);
  const index = readAntigravityWindows(antigravityDir);
  const indexedRuns = readRunMetas(target, baseDir, runsDir).map((meta) => ({
    meta,
    attribution: index.resolveAttribution(meta),
  }));
  const matchedRun = preferRunWindow && runId
    ? indexedRuns.find(({ meta }) => meta.runId === runId)
    : undefined;
  const runWindow = matchedRun
    ? (matchedRun.attribution?.rootConversationId ?? ALL_WINDOWS_ID)
    : undefined;
  const requested = windowId?.trim() || runWindow;
  const resolveRequestedRoot = (id: string): string => {
    const fromDb = index.resolveRoot(id);
    if (fromDb !== id) return fromDb;
    const fromMeta = indexedRuns.find(({ meta }) => (
      typeof meta.agyConversationId === 'string' && meta.agyConversationId.trim() === id
      && typeof meta.agyRootConversationId === 'string' && meta.agyRootConversationId.trim()
    ))?.attribution?.rootConversationId;
    return fromMeta || fromDb;
  };
  const { windows, activeWindowId } = index.windowOptions(
    indexedRuns,
    requested && requested !== ALL_WINDOWS_ID ? resolveRequestedRoot(requested) : requested,
  );
  const scoped = indexedRuns.filter(({ attribution }) => (
    activeWindowId === ALL_WINDOWS_ID || attribution?.rootConversationId === activeWindowId
  ));
  return { baseDir, antigravityDir, runsDir, scoped, windows, activeWindowId, windowRequested: Boolean(requested) };
}

type RunView = ReturnType<typeof createRunView>;

function parseRun(target: MonitorTarget, { meta }: IndexedRun, runsDir: string) {
  const eventsText = readTextWithinDir(runsDir, join(runsDir, meta.runId + '.events.jsonl'));
  return parseEventsByTarget(target, eventsText, meta);
}

function listSummaries(target: MonitorTarget, view: RunView): RunSummary[] {
  const summaries = view.scoped.map((entry) => (
    buildSummary(target, entry.meta, parseRun(target, entry, view.runsDir), entry.attribution)
  ));
  return summaries.sort((a, b) => {
    if (view.activeWindowId === ALL_WINDOWS_ID) {
      const runningFirst = Number(b.status === 'running') - Number(a.status === 'running');
      if (runningFirst) return runningFirst;
    }
    return b.startedAt - a.startedAt;
  });
}

/** List recent runs scoped to the target and, when supplied, a specific window. */
export function listRuns(
  target: MonitorTarget,
  baseDir = defaultBaseDir(target),
  limit = 30,
  options: WindowQuery = {},
): RunSummary[] {
  const view = createRunView(target, { ...options, baseDir, windowId: options.windowId?.trim() || ALL_WINDOWS_ID });
  return listSummaries(target, view).slice(0, limit);
}

/** Load full detail (timeline, final output, usage, git diff) for a runId or latest run. */
export async function getRunDetail(
  target: MonitorTarget,
  runId?: string,
  baseDir = defaultBaseDir(target),
  options: WindowQuery = {},
): Promise<RunDetail | null> {
  const view = createRunView(target, { ...options, baseDir, windowId: options.windowId?.trim() || ALL_WINDOWS_ID });
  return readDetail(target, view, view.activeWindowId === ALL_WINDOWS_ID && runId && !SAFE_ID.test(runId) ? undefined : runId);
}

async function readDetail(
  target: MonitorTarget,
  view: RunView,
  runId?: string,
  orderedRuns?: RunSummary[],
): Promise<RunDetail | null> {
  let chosen: IndexedRun | undefined;
  if (runId || orderedRuns || view.activeWindowId === ALL_WINDOWS_ID) {
    const chosenId = runId || (orderedRuns ?? listSummaries(target, view))[0]?.runId;
    chosen = view.scoped.find(({ meta }) => meta.runId === chosenId);
  } else {
    chosen = view.scoped.reduce<IndexedRun | undefined>((latest, entry) => (
      !latest || entry.meta.startedAt > latest.meta.startedAt ? entry : latest
    ), undefined);
  }
  if (!chosen) return null;

  const { meta, attribution } = chosen;
  const parsed = parseRun(target, chosen, view.runsDir);
  const summary = buildSummary(target, meta, parsed, attribution);

  let finalText = parsed.finalText;
  if (!finalText && meta.outPath) {
    finalText = readTextWithinDir(resolve(view.baseDir), meta.outPath).trim();
  }
  const metaPrompt = typeof meta.prompt === 'string' ? meta.prompt.trim() : '';
  const conversationId = attribution?.conversationId || attribution?.rootConversationId;
  const prompt = metaPrompt || (conversationId
    ? recoverPromptFromTranscript(conversationId, target, summary.mode, meta.startedAt, view.antigravityDir, summary.workdir)
    : undefined);

  const diff = summary.workdir
    ? await collectWorkdirDiff(summary.workdir)
    : { isGitRepo: false, files: [], totalFiles: 0, truncated: false };

  return {
    summary,
    timeline: parsed.timeline,
    ...(prompt ? { prompt, promptSource: metaPrompt ? 'meta' : 'transcript' } : {}),
    finalText,
    diff,
  };
}

export async function getMonitorSnapshot(
  target: MonitorTarget,
  options: MonitorQuery = {},
): Promise<MonitorPayload> {
  const view = createRunView(target, options);
  const runs = listSummaries(target, view);
  const limit = options.limit ?? 30;
  const detail = options.includeDetail === false ? undefined : await readDetail(target, view, options.runId, runs);
  const pagedRuns = runs.slice(0, limit);
  if (detail && !pagedRuns.some((r) => r.runId === detail.summary.runId)) {
    if (pagedRuns.length >= limit && pagedRuns.length > 0) pagedRuns[pagedRuns.length - 1] = detail.summary;
    else pagedRuns.push(detail.summary);
  }
  return {
    target,
    runs: pagedRuns,
    ...(options.includeDetail === false ? {} : { detail }),
    windows: view.windows,
    activeWindowId: view.activeWindowId,
    explicitWindow: options.explicitWindow ?? view.windowRequested,
  };
}

function extractExeBaseName(raw: string): string {
  const stripped = raw.trim().replace(/^["']|["']$/g, '');
  const base = (stripped.split(/[\\/]/).pop() || '').trim();
  return base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
}

function tokenizeCommandLine(fullCmd: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(fullCmd)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return tokens;
}

export function matchesTargetExecutable(comm: string, fullCmd: string, target: MonitorTarget): boolean {
  if (!fullCmd || fullCmd.includes('mcp-server.mjs')) return false;
  const argv = tokenizeCommandLine(fullCmd);
  const binName = extractExeBaseName(comm);
  const argv0Name = extractExeBaseName(argv[0] || '');
  const normalizedCmd = fullCmd.replace(/\\/g, '/').toLowerCase();
  if (target === 'dsh') {
    return (
      binName === 'dsh' ||
      binName === 'ask-dsh' ||
      argv0Name === 'dsh' ||
      argv0Name === 'ask-dsh' ||
      normalizedCmd.includes('/cli/bin/dsh') ||
      normalizedCmd.includes('dsh-desktop-host/lib/cli.js') ||
      normalizedCmd.includes('/scripts/ask-dsh.mjs')
    );
  }
  if (target === 'workbuddy') {
    if (
      binName === 'codebuddy' ||
      binName === 'ask-workbuddy' ||
      argv0Name === 'codebuddy' ||
      argv0Name === 'ask-workbuddy'
    ) {
      return true;
    }
    const isNode = binName === 'node' || argv0Name === 'node';
    if (!isNode) return false;
    let scriptArg = '';
    for (let i = 1; i < argv.length; i++) {
      const tok = argv[i];
      if (!tok) continue;
      // Only allow self-contained V8/Node flags that never consume a following argv token
      // (e.g. codebuddy-lowmem's `--optimize-for-size --max-semi-space-size=2`).
      if (tok === '--optimize-for-size' || /^--[A-Za-z0-9-]+=/.test(tok)) continue;
      if (tok.startsWith('-')) return false;
      scriptArg = tok;
      break;
    }
    const scriptName = extractExeBaseName(scriptArg);
    return (
      scriptName === 'codebuddy' ||
      scriptName === 'codebuddy-lowmem' ||
      scriptName === 'codebuddy-lite-wb.mjs' ||
      scriptName === 'ask-workbuddy.mjs'
    );
  }
  return (
    binName === 'codex' ||
    binName === 'ask-codex' ||
    argv0Name === 'codex' ||
    argv0Name === 'ask-codex' ||
    normalizedCmd.includes('/codexcli.app/contents/macos/codex') ||
    normalizedCmd.includes('/@openai/codex/bin/codex.js') ||
    normalizedCmd.includes('/scripts/ask-codex.mjs')
  );
}

function getProcessInfo(pid: number): Promise<{ comm: string; command: string; startedAtMs: number | null }> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const psScript = [
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${Math.floor(pid)}" -ErrorAction SilentlyContinue`,
        'if ($p) {',
        '  $ms = if ($p.CreationDate) { [int64]([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { $null }',
        '  [PSCustomObject]@{ comm = [string]$p.Name; command = [string]$p.CommandLine; startedAtMs = $ms } | ConvertTo-Json -Compress',
        '}',
      ].join('; ');
      try {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          { timeout: 4000, windowsHide: true },
          (err, stdout) => {
            if (err || !stdout.trim()) {
              resolve({ comm: '', command: '', startedAtMs: null });
              return;
            }
            try {
              const parsed = JSON.parse(stdout.trim()) as { comm?: string; command?: string; startedAtMs?: number | null };
              const startedAtMs = typeof parsed.startedAtMs === 'number' && Number.isFinite(parsed.startedAtMs)
                ? parsed.startedAtMs
                : null;
              resolve({
                comm: typeof parsed.comm === 'string' ? parsed.comm.trim() : '',
                command: typeof parsed.command === 'string' ? parsed.command.trim() : '',
                startedAtMs,
              });
            } catch {
              resolve({ comm: '', command: '', startedAtMs: null });
            }
          },
        );
      } catch {
        resolve({ comm: '', command: '', startedAtMs: null });
      }
    });
  }
  return new Promise((resolve) => {
    try {
      execFile('ps', ['-p', String(pid), '-o', 'lstart='], { timeout: 2000 }, (lErr, lOut) => {
        const parsedTime = !lErr && lOut.trim() ? Date.parse(lOut.trim()) : NaN;
        const startedAtMs = Number.isFinite(parsedTime) ? parsedTime : null;
        try {
          execFile('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000 }, (mErr, mOut) => {
            const comm = mErr ? '' : mOut.trim();
            try {
              execFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 2000 }, (cErr, cOut) => {
                resolve({ comm, command: cErr ? '' : cOut.trim(), startedAtMs });
              });
            } catch {
              resolve({ comm, command: '', startedAtMs });
            }
          });
        } catch {
          resolve({ comm: '', command: '', startedAtMs });
        }
      });
    } catch {
      resolve({ comm: '', command: '', startedAtMs: null });
    }
  });
}

function killChildren(pid: number): Promise<void> {
  if (process.platform === 'win32') return Promise.resolve();
  return new Promise((resolve) => {
    try {
      execFile('pkill', ['-TERM', '-P', String(pid)], { timeout: 2000 }, () => resolve());
    } catch {
      resolve();
    }
  });
}

function terminateWindowsTree(pid: number): Promise<{ ok: boolean; notFound?: boolean; error?: string }> {
  return new Promise((resolve) => {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 4000, windowsHide: true }, (err, _out, stderr) => {
        if (!err) {
          resolve({ ok: true });
          return;
        }
        const msg = `${stderr || err.message || ''}`.trim();
        if (!isPidAlive(pid) || /not found|没有找到进程/i.test(msg)) {
          resolve({ ok: false, notFound: true });
          return;
        }
        resolve({ ok: false, error: msg });
      });
    } catch (err: unknown) {
      resolve({ ok: false, error: (err as Error)?.message || 'taskkill failed' });
    }
  });
}

/** Abort an active tracked run after verifying runId, PID start time, and executable ownership. */
export async function abortRun(
  target: MonitorTarget,
  runId: string,
  baseDir = defaultBaseDir(target),
): Promise<{ ok: boolean; message: string }> {
  if (!runId || !SAFE_ID.test(runId)) {
    return { ok: false, message: '无效的任务 ID' };
  }

  const runsDir = runsDirOf(baseDir);
  if (!isRealDir(baseDir) || !isRealDir(runsDir)) {
    return { ok: false, message: '运行目录无效' };
  }

  const metaPath = join(runsDir, `${runId}.meta.json`);
  const meta = readJsonWithinDir<RunMeta>(runsDir, metaPath);
  if (!meta || meta.runId !== runId || meta.target !== target) {
    return { ok: false, message: '未找到对应任务记录' };
  }

  if (meta.pid === process.pid || meta.pid <= 1) {
    return { ok: false, message: '非法目标进程 ID' };
  }

  if (meta.status !== 'running' || !isPidAlive(meta.pid)) {
    if (meta.status === 'running') {
      persistAbortedMetaIfRunning(runsDir, metaPath, runId, target);
    }
    return { ok: false, message: '该任务已经结束' };
  }

  const info = await getProcessInfo(meta.pid);
  const matchesCmd = matchesTargetExecutable(info.comm, info.command, target);
  const skewMs = info.startedAtMs !== null ? Math.abs(info.startedAtMs - meta.startedAt) : null;
  const matchesStartTime = skewMs !== null && skewMs <= 5_000;

  if (!matchesCmd || !matchesStartTime) {
    if (skewMs !== null && skewMs > 5_000) {
      persistAbortedMetaIfRunning(runsDir, metaPath, runId, target);
    }
    return { ok: false, message: '进程身份或启动时间校验未通过，已拒绝中止操作' };
  }

  if (process.platform === 'win32') {
    const res = await terminateWindowsTree(meta.pid);
    if (!res.ok) {
      if (res.notFound) {
        const latest = readJsonWithinDir<RunMeta>(runsDir, metaPath);
        if (latest && latest.status !== 'running') {
          return { ok: false, message: '该任务已先一步结束' };
        }
      } else {
        return { ok: false, message: `中止失败: ${res.error || 'unknown error'}` };
      }
    }
  } else {
    await killChildren(meta.pid);
    try {
      process.kill(meta.pid, 'SIGTERM');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ESRCH') {
        return { ok: false, message: `中止失败: ${(err as Error)?.message || code}` };
      }
      const latest = readJsonWithinDir<RunMeta>(runsDir, metaPath);
      if (latest && latest.status !== 'running') {
        return { ok: false, message: '该任务已先一步结束' };
      }
    }
  }

  persistAbortedMetaIfRunning(runsDir, metaPath, runId, target);
  return { ok: true, message: '已发送中止信号' };
}

function persistAbortedMetaIfRunning(
  runsDir: string,
  metaPath: string,
  runId: string,
  target: MonitorTarget,
): void {
  try {
    if (!isRealDir(runsDir)) return;
    const latest = readJsonWithinDir<RunMeta>(runsDir, metaPath);
    if (!latest || latest.runId !== runId || latest.target !== target || latest.status !== 'running') {
      return;
    }
    const updated: RunMeta = {
      ...latest,
      status: 'aborted',
      endedAt: Date.now(),
    };
    writeFileSync(metaPath, JSON.stringify(updated, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(metaPath, 0o600);
  } catch {
    // Non-fatal if run metadata could not be updated
  }
}
