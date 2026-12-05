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
import { collectWorkdirDiff } from './git-diff.js';
import {
  isPidAlive,
  parseEventsByTarget,
  reconcileMetaStatus,
} from './parsers.js';
import type {
  MonitorTarget,
  RunDetail,
  RunMeta,
  RunSummary,
} from './types.js';

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

export function defaultBaseDir(target: MonitorTarget): string {
  return target === 'dsh'
    ? process.env.ASK_DSH_HOME || join(homedir(), '.ask-dsh')
    : process.env.ASK_CODEX_HOME || join(homedir(), '.ask-codex');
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

function readTextWithinDir(rootDir: string, candidatePath: string): string {
  try {
    if (!isRealDir(rootDir)) return '';
    const rootReal = realpathSync(rootDir);
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return '';
    const fileReal = realpathSync(candidatePath);
    if (!fileReal.startsWith(rootReal + sep)) return '';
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

function buildSummary(target: MonitorTarget, meta: RunMeta, eventsText: string): RunSummary {
  const parsed = parseEventsByTarget(target, eventsText, meta);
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
    provider: meta.provider || (target === 'dsh' ? 'deepseek' : 'codex'),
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
  };
}

/** List recent runs strictly scoped to the given target's baseDir. */
export function listRuns(target: MonitorTarget, baseDir = defaultBaseDir(target), limit = 30): RunSummary[] {
  const runsDir = runsDirOf(baseDir);
  if (!isRealDir(baseDir) || !isRealDir(runsDir)) return [];

  let files: string[];
  try {
    files = readdirSync(runsDir).filter((f) => f.endsWith('.meta.json'));
  } catch {
    return [];
  }

  const summaries: RunSummary[] = [];
  for (const file of files) {
    const meta = readJsonWithinDir<RunMeta>(runsDir, join(runsDir, file));
    if (!meta || !meta.runId || !SAFE_ID.test(meta.runId) || meta.target !== target) continue;
    const eventsPath = join(runsDir, `${meta.runId}.events.jsonl`);
    const eventsText = readTextWithinDir(runsDir, eventsPath);
    summaries.push(buildSummary(target, meta, eventsText));
  }

  summaries.sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1;
    if (a.status !== 'running' && b.status === 'running') return 1;
    return b.startedAt - a.startedAt;
  });

  return summaries.slice(0, limit);
}

/** Load full detail (timeline, final output, usage, git diff) for a runId or latest run. */
export async function getRunDetail(
  target: MonitorTarget,
  runId?: string,
  baseDir = defaultBaseDir(target),
): Promise<RunDetail | null> {
  const runsDir = runsDirOf(baseDir);
  if (!isRealDir(baseDir) || !isRealDir(runsDir)) return null;

  let chosenId = runId && SAFE_ID.test(runId) ? runId : '';
  if (!chosenId) {
    const all = listRuns(target, baseDir, 1);
    if (all.length === 0) return null;
    chosenId = all[0].runId;
  }

  const meta = readJsonWithinDir<RunMeta>(runsDir, join(runsDir, `${chosenId}.meta.json`));
  if (!meta || meta.runId !== chosenId || meta.target !== target) return null;

  const eventsPath = join(runsDir, `${chosenId}.events.jsonl`);
  const eventsText = readTextWithinDir(runsDir, eventsPath);
  const parsed = parseEventsByTarget(target, eventsText, meta);
  const summary = buildSummary(target, meta, eventsText);

  let finalText = parsed.finalText;
  if (!finalText && meta.outPath) {
    finalText = readTextWithinDir(resolve(baseDir), meta.outPath).trim();
  }

  const diff = summary.workdir
    ? await collectWorkdirDiff(summary.workdir)
    : { isGitRepo: false, files: [], totalFiles: 0, truncated: false };

  return {
    summary,
    timeline: parsed.timeline,
    finalText,
    diff,
  };
}

function matchesTargetExecutable(comm: string, fullCmd: string, target: MonitorTarget): boolean {
  if (!fullCmd || fullCmd.includes('mcp-server.mjs')) return false;
  const binName = (comm.split('/').pop() || '').trim();
  const argv0Name = (fullCmd.split(/\s+/)[0]?.split('/').pop() || '').trim();
  if (target === 'dsh') {
    return (
      binName === 'dsh' ||
      binName === 'ask-dsh' ||
      argv0Name === 'dsh' ||
      argv0Name === 'ask-dsh' ||
      fullCmd.includes('/cli/bin/dsh')
    );
  }
  return (
    binName === 'codex' ||
    binName === 'ask-codex' ||
    argv0Name === 'codex' ||
    argv0Name === 'ask-codex' ||
    fullCmd.includes('/CodexCLI.app/Contents/MacOS/codex')
  );
}

function getProcessInfo(pid: number): Promise<{ comm: string; command: string; startedAtMs: number | null }> {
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
  return new Promise((resolve) => {
    try {
      execFile('pkill', ['-TERM', '-P', String(pid)], { timeout: 2000 }, () => resolve());
    } catch {
      resolve();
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
    chmodSync(metaPath, 0o600);
  } catch {
    // Non-fatal if run metadata could not be updated
  }
}
