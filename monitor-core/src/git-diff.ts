import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { DiffFile, WorkdirDiff } from './types.js';

const MAX_DIFF_BYTES = 96 * 1024;
const MAX_UNTRACKED_BYTES = 16 * 1024;

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
}

function runGit(workdir: string, args: string[], timeoutMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        '-c',
        'diff.external=',
        ...args,
      ],
      {
        cwd: workdir,
        env: cleanGitEnv(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout);
      },
    );
  });
}

function splitUnifiedDiff(diffText: string): Map<string, string> {
  const map = new Map<string, string>();
  const chunks = diffText.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const firstLine = chunk.split(/\r?\n/, 1)[0] || '';
    const m = firstLine.match(/^a\/(.+?)\s+b\/(.+)$/);
    const filePath = m ? m[2] : firstLine.trim();
    map.set(filePath, 'diff --git ' + chunk);
  }
  return map;
}

function previewUntracked(workdir: string, relPath: string): { patch: string; truncated: boolean } {
  const full = join(workdir, relPath);
  if (!existsSync(full)) return { patch: '', truncated: false };
  try {
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) return { patch: '(符号链接已跳过)', truncated: false };
    if (!lst.isFile()) return { patch: '(目录或非普通文件)', truncated: false };
    const rootReal = realpathSync(workdir);
    const fileReal = realpathSync(full);
    const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    const inside = process.platform === 'win32'
      ? fileReal.toLowerCase().startsWith(rootPrefix.toLowerCase())
      : fileReal.startsWith(rootPrefix);
    if (!inside) return { patch: '(越界路径已跳过)', truncated: false };
    if (lst.size > MAX_UNTRACKED_BYTES) {
      const buf = readFileSync(fileReal).subarray(0, MAX_UNTRACKED_BYTES);
      return {
        patch: toAddedDiff(relPath, buf.toString('utf8')),
        truncated: true,
      };
    }
    const buf = readFileSync(fileReal);
    if (buf.includes(0)) return { patch: '(二进制文件)', truncated: false };
    return { patch: toAddedDiff(relPath, buf.toString('utf8')), truncated: false };
  } catch {
    return { patch: '(无法读取预览)', truncated: false };
  }
}

function toAddedDiff(relPath: string, content: string): string {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const body = lines.map((l) => `+${l}`).join('\n');
  return `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`;
}

/** Collect bounded, read-only git status + diff for a run working directory. */
export async function collectWorkdirDiff(workdir: string): Promise<WorkdirDiff> {
  if (!workdir || !existsSync(workdir)) {
    return { isGitRepo: false, files: [], totalFiles: 0, truncated: false, error: '工作目录不存在' };
  }

  try {
    const inside = (await runGit(workdir, ['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside !== 'true') {
      return { isGitRepo: false, files: [], totalFiles: 0, truncated: false };
    }
  } catch {
    return { isGitRepo: false, files: [], totalFiles: 0, truncated: false };
  }

  try {
    const statusOut = await runGit(workdir, ['status', '--porcelain=v1', '-uall']);
    const entries: Array<{ status: string; path: string }> = [];
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const code = line.slice(0, 2).trim() || 'M';
      let p = line.slice(3).trim();
      const renameIdx = p.indexOf(' -> ');
      if (renameIdx !== -1) p = p.slice(renameIdx + 4);
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      entries.push({ status: code, path: p });
    }

    if (entries.length === 0) {
      return { isGitRepo: true, files: [], totalFiles: 0, truncated: false };
    }

    let hasHead = false;
    try {
      await runGit(workdir, ['rev-parse', '--verify', 'HEAD']);
      hasHead = true;
    } catch {
      hasHead = false;
    }

    const diffText = hasHead
      ? await runGit(workdir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD'])
      : await runGit(workdir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color']);
    const patchMap = splitUnifiedDiff(diffText);

    const files: DiffFile[] = [];
    let usedBytes = 0;
    let truncated = false;

    for (const entry of entries) {
      let patch = patchMap.get(entry.path) || '';
      let fileTruncated = false;
      if (!patch && entry.status === '??') {
        const preview = previewUntracked(workdir, entry.path);
        patch = preview.patch;
        fileTruncated = preview.truncated;
      }
      if (patch.length > MAX_UNTRACKED_BYTES * 2) {
        patch = patch.slice(0, MAX_UNTRACKED_BYTES * 2) + '\n... (diff truncated)';
        fileTruncated = true;
      }
      const nextFile: DiffFile = {
        path: entry.path,
        status: entry.status,
        patch,
        truncated: fileTruncated,
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(nextFile), 'utf8');
      if (usedBytes + entryBytes > MAX_DIFF_BYTES && files.length > 0) {
        truncated = true;
        break;
      }
      usedBytes += entryBytes;
      files.push(nextFile);
    }

    return {
      isGitRepo: true,
      files,
      totalFiles: entries.length,
      truncated,
    };
  } catch (err: unknown) {
    return {
      isGitRepo: true,
      files: [],
      totalFiles: 0,
      truncated: false,
      error: (err as Error)?.message || '读取 git 差异失败',
    };
  }
}
