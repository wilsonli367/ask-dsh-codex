import {
  copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ALL_WINDOWS_ID, type MonitorTarget, type RunMeta, type WindowOption } from './types.js';

interface SqliteStatement {
  all(): Record<string, unknown>[];
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;

let cachedSqliteCtor: DatabaseSyncCtor | null | undefined;
function getDatabaseSyncCtor(): DatabaseSyncCtor | null {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor };
    cachedSqliteCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

const DATABASE_NAME = 'conversation_summaries.db';
const SNAPSHOT_PREFIX = 'ask-monitor-agy-';
const MAX_WINDOWS = 40;
const LOG_TIME_MARGIN_MS = 300_000;
const PROMPT_TIME_MARGIN_MS = 180_000;

interface CommandCall {
  target: MonitorTarget;
  timestamp: number;
  args: string[];
}

interface Transcript {
  title: string;
  externalLogPaths: Set<string>;
  earliestTurnMs?: number;
  latestTurnMs?: number;
  modifiedMs: number;
  commands: CommandCall[];
}

interface Conversation {
  title: string;
  parentConversationId: string;
  lastModifiedMs?: number;
  isActive: boolean;
}

export interface RunAttribution {
  conversationId: string;
  rootConversationId: string;
  fromSubagent: boolean;
}

const transcriptCache = new Map<string, { key: string; transcript: Transcript }>();

export function defaultAntigravityDir(): string {
  return process.env.AGY_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function timestampMs(value: unknown): number | undefined {
  const text = trimmed(value);
  let ms: number;
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(text)) {
    ms = Number(value);
  } else {
    // SQLite timestamps can have a space between the UTC date and time.
    const date = text.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
    ms = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(date) ? date : date + 'Z');
  }
  return Number.isFinite(ms) ? ms : undefined;
}

function readConversations(antigravityDir: string): Map<string, Conversation> {
  const conversations = new Map<string, Conversation>();
  const source = join(antigravityDir, DATABASE_NAME);
  if (!existsSync(source)) return conversations;
  const DatabaseSync = getDatabaseSyncCtor();
  if (!DatabaseSync) return conversations;

  let snapshotDir: string | undefined;
  try {
    const tempRoot = realpathSync(tmpdir());
    const fromSource = relative(realpathSync(antigravityDir), tempRoot);
    // A configured TMPDIR inside the source must never receive a snapshot.
    if (!fromSource || (!isAbsolute(fromSource) && fromSource !== '..' && !fromSource.startsWith('..' + sep))) {
      return conversations;
    }
    snapshotDir = mkdtempSync(join(tempRoot, SNAPSHOT_PREFIX));
    const snapshotPath = join(snapshotDir, DATABASE_NAME);
    copyFileSync(source, snapshotPath);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(source + suffix)) copyFileSync(source + suffix, snapshotPath + suffix);
    }
    const db = new DatabaseSync(snapshotPath, { readOnly: true });
    try {
      const rows = db.prepare(
        'SELECT conversation_id, title, last_modified_time, parent_conversation_id, nesting_depth, not_fully_idle FROM conversation_summaries',
      ).all();
      for (const row of rows) {
        const id = trimmed(row.conversation_id);
        if (!id) continue;
        conversations.set(id, {
          title: trimmed(row.title),
          parentConversationId: trimmed(row.parent_conversation_id),
          lastModifiedMs: timestampMs(row.last_modified_time),
          isActive: row.not_fully_idle === 1 || /^(?:1|true)$/i.test(trimmed(row.not_fully_idle)),
        });
      }
    } finally {
      db.close();
    }
  } catch {
    // A missing, incompatible, or changing database can be replaced by transcript metadata.
    conversations.clear();
  } finally {
    if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });
  }
  return conversations;
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function normalizeLogPath(path: string): string | undefined {
  if (!isAbsolute(path) && !/^[A-Za-z]:[\\/]/.test(path)) return undefined;
  let resolved: string;
  try {
    resolved = realpathSync(path);
  } catch {
    try {
      resolved = join(realpathSync(dirname(path)), basename(path));
    } catch {
      resolved = resolve(path);
    }
  }
  return pathKey(resolved);
}

function userTitle(content: string): string {
  const request = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1];
  const firstLine = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  const title = (firstLine(request ?? '') || firstLine(content)).replace(/^\/[\w-]+(?:\s+|$)/, '');
  return Array.from(title).slice(0, 60).join('');
}

function collectLogPaths(type: string, content: string, paths: Set<string>): void {
  if (type !== 'GENERIC' && type !== 'SYSTEM_MESSAGE') return;
  if (content.includes('Background command is still running')) return;

  // Exclude heredoc previews first, then strip GPT/DeepSeek final report bodies before selecting command output headers.
  const heredocs: { start: number; end: number }[] = [];
  const heredocStart = /<<-?[ \t]*(?:['"]([A-Za-z_]\w*)['"]|\\?([A-Za-z_]\w*))[^\r\n]*\r?\n/g;
  for (const match of content.matchAll(heredocStart)) {
    if (heredocs.some(({ start, end }) => match.index >= start && match.index < end)) continue;
    const start = match.index + match[0].length;
    const end = new RegExp('^[\\t]*' + (match[1] ?? match[2]) + '\\r?$', 'gm');
    end.lastIndex = start;
    heredocs.push({ start, end: end.exec(content)?.index ?? content.length });
  }
  const outsidePreview = (index: number) => !heredocs.some(({ start, end }) => index >= start && index < end);
  const reportDividerMatch = [...content.matchAll(/(?:^|\r?\n)-----\s*(?:GPT|DeepSeek|WorkBuddy)\s*的汇报\s*-----/g)]
    .find((match) => outsidePreview(match.index + (match[0].match(/^\r?\n/)?.[0].length ?? 0)));
  const scanContent = reportDividerMatch ? content.slice(0, reportDividerMatch.index) : content;

  const pairedHead = /(?:^|\r?\n)Command exited with code \d+\.?[ \t]*\r?\n(?:[ \t]*\r?\n)*Command output:[ \t]*(?:\r?\n|$)/g;
  const singleHead = /^(?:Command output:|Command exited with code \d+\.?)[ \t]*\r?$/gm;
  const heads = [...scanContent.matchAll(singleHead)];
  if (type === 'GENERIC' && (!heads.length || /^Showing lines \d+-\d+ of \d+\r?$/m.test(scanContent.slice(0, heads[0].index)))) return;

  const paired = [...scanContent.matchAll(pairedHead)].filter((match) => {
    const leadingBreak = match[0].match(/^\r?\n/)?.[0].length ?? 0;
    return outsidePreview(match.index + leadingBreak);
  }).at(-1);
  const head = paired ?? heads.filter((match) => outsidePreview(match.index)).at(-1);
  if (!head && (type === 'GENERIC' || heads.length)) return;

  const rawOutput = head ? scanContent.slice(head.index + head[0].length) : scanContent;
  const headerRegion = rawOutput.split(/\r?\n/).slice(0, 8).join('\n');
  const pathPattern = /(?:^|\r?\n)[ \t]*(?:过程日志:|(?:Codex|DeepSeek|WorkBuddy)\s+运行失败,\s*日志:)[ \t]*((?:\/|[A-Za-z]:[\\/])[^\r\n"\x60<>]+?\.log)(?=[ \t]*(?:\r?\n|$))/g;
  for (const match of headerRegion.matchAll(pathPattern)) {
    const logPath = normalizeLogPath(match[1]);
    if (logPath) paths.add(logPath);
  }
}

function matchCliTarget(word: string): MonitorTarget | undefined {
  const base = (word.split(/[\\/]/).pop() || '').replace(/\.(?:cmd|exe|bat|mjs)$/i, '').toLowerCase();
  if (base === 'ask-codex') return 'codex';
  if (base === 'ask-dsh') return 'dsh';
  if (base === 'ask-workbuddy') return 'workbuddy';
  return undefined;
}

function collectCommands(line: string, timestamp: number, commands: CommandCall[]): void {
  if (!line.includes('ask-codex') && !line.includes('ask-dsh') && !line.includes('ask-workbuddy')) return;
  // Tokenize plain shell words without expanding anything or evaluating the command.
  const token = /[ \t\r]+|[;\n|&]+|[<>]|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s'"\\;|&<>$`\n]|[^\s'"\\;|&<>]|\\)+/gy;
  let words: string[] = [];
  let redirected = false;
  const record = () => {
    if (redirected) return;
    let index = 0;
    if (words[index] === 'env') index++;
    while (/^[A-Za-z_]\w*=/.test(words[index] ?? '')) index++;
    const direct = matchCliTarget(words[index] ?? '');
    if (direct) {
      commands.push({ target: direct, timestamp, args: words.slice(index + 1) });
      return;
    }
    const launcher = (words[index] ?? '').split(/[\\/]/).pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (launcher === 'node' && index + 1 < words.length) {
      const viaNode = matchCliTarget(words[index + 1] ?? '');
      if (viaNode) {
        commands.push({ target: viaNode, timestamp, args: words.slice(index + 2) });
      }
    }
  };
  let consumed = 0;
  for (const match of line.matchAll(token)) {
    const word = match[0];
    consumed += word.length;
    if (/^[ \t\r]/.test(word)) continue;
    if (word === '<' && line[consumed] === '<') return;
    if (word === '<' || word === '>') redirected = true;
    else if (/^[;\n|&]/.test(word)) {
      record();
      words = [];
      redirected = false;
    } else {
      if (word.startsWith('#')) {
        record();
        return;
      }
      const value = word.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s'"\\;|&<>$`\n])/g, (_, single, double, escaped) => {
        if (single !== undefined) return single;
        if (double === undefined) return escaped === '\n' ? '' : escaped;
        return double.replace(/\\([\\$"\x60]|\n)/g, (_escape: string, char: string) => char === '\n' ? '' : char);
      });
      words.push(value);
    }
  }
  if (consumed === line.length) record();
}

function readTranscript(path: string): Transcript | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      transcriptCache.delete(path);
      return undefined;
    }
    const key = [stat.mtimeMs, stat.size, stat.ino].join(':');
    const cached = transcriptCache.get(path);
    if (cached?.key === key) return cached.transcript;

    const transcript: Transcript = { title: '', externalLogPaths: new Set(), modifiedMs: stat.mtimeMs, commands: [] };
    let sawUserInput = false;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row.type !== 'string') continue;
      const timestamp = timestampMs(row.created_at ?? row.timestamp);
      if (timestamp !== undefined) {
        transcript.earliestTurnMs = Math.min(transcript.earliestTurnMs ?? timestamp, timestamp);
        transcript.latestTurnMs = Math.max(transcript.latestTurnMs ?? timestamp, timestamp);
      }
      const content = typeof row.content === 'string' ? row.content : '';
      if (!sawUserInput && row.type === 'USER_INPUT') {
        sawUserInput = true;
        transcript.title = userTitle(content);
      }
      collectLogPaths(row.type, content, transcript.externalLogPaths);
      if (row.type !== 'PLANNER_RESPONSE' || timestamp === undefined || !Array.isArray(row.tool_calls)) continue;
      for (const call of row.tool_calls) {
        if (call?.name === 'run_command' && typeof call.args?.CommandLine === 'string') {
          collectCommands(call.args.CommandLine, timestamp, transcript.commands);
        }
      }
    }
    transcriptCache.set(path, { key, transcript });
    return transcript;
  } catch {
    transcriptCache.delete(path);
    return undefined;
  }
}

function transcriptPath(brainDir: string, conversationId: string): string {
  return join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

function compareWindows(a: WindowOption, b: WindowOption): number {
  return Number(b.isActive) - Number(a.isActive)
    || b.lastModifiedMs - a.lastModifiedMs
    || compareIds(a.conversationId, b.conversationId);
}

export function readAntigravityWindows(antigravityDir = defaultAntigravityDir()) {
  const conversations = readConversations(antigravityDir);
  const brainDir = resolve(antigravityDir, 'brain');
  const transcripts = new Map<string, Transcript>();
  const logIndex = new Map<string, string[]>();
  const present = new Set<string>();
  let conversationIds: string[];
  try {
    conversationIds = readdirSync(brainDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    conversationIds = [];
  }
  for (const id of conversationIds) {
    const path = transcriptPath(brainDir, id);
    const transcript = readTranscript(path);
    if (!transcript) continue;
    present.add(path);
    transcripts.set(id, transcript);
    for (const logPath of transcript.externalLogPaths) {
      const candidates = logIndex.get(logPath);
      if (candidates) candidates.push(id);
      else logIndex.set(logPath, [id]);
    }
  }
  for (const path of transcriptCache.keys()) {
    if (path.startsWith(brainDir + sep) && !present.has(path)) transcriptCache.delete(path);
  }

  const roots = new Map<string, string>();
  function resolveRoot(conversationId: string): string {
    const visited = new Set<string>();
    let id = conversationId;
    while (!roots.has(id) && !visited.has(id)) {
      visited.add(id);
      const parent = conversations.get(id)?.parentConversationId;
      if (!parent) break;
      id = parent;
    }
    // Resolve a parent cycle to the same ID from each entry point into that cycle.
    const path = [...visited];
    const cycle = conversations.get(id)?.parentConversationId ? path.slice(path.indexOf(id)) : [];
    const root = roots.get(id) ?? cycle.sort(compareIds)[0] ?? id;
    for (const child of visited) roots.set(child, root);
    return root;
  }

  function resolveAttribution(meta: RunMeta): RunAttribution | undefined {
    const directId = trimmed(meta.agyConversationId);
    const declaredRoot = trimmed(meta.agyRootConversationId);
    if (directId || declaredRoot) {
      const root = resolveRoot(declaredRoot || directId);
      return { conversationId: directId || declaredRoot, rootConversationId: root, fromSubagent: Boolean(directId && directId !== root) };
    }
    const logPath = normalizeLogPath(trimmed(meta.logPath));
    const candidates = logPath ? logIndex.get(logPath) : undefined;
    if (!candidates) return undefined;

    const ranked = candidates.map((id) => {
      const transcript = transcripts.get(id)!;
      const { earliestTurnMs, latestTurnMs, modifiedMs } = transcript;
      const earliest = earliestTurnMs ?? modifiedMs;
      const latest = latestTurnMs ?? modifiedMs;
      return {
        id,
        inRange: earliestTurnMs !== undefined && latestTurnMs !== undefined
          && meta.startedAt >= earliestTurnMs - LOG_TIME_MARGIN_MS && meta.startedAt <= latestTurnMs + LOG_TIME_MARGIN_MS,
        distance: Math.min(Math.abs(meta.startedAt - earliest), Math.abs(meta.startedAt - latest)),
      };
    }).sort((a, b) => Number(b.inRange) - Number(a.inRange) || a.distance - b.distance || compareIds(a.id, b.id));
    const id = ranked[0].id;
    const root = resolveRoot(id);
    return { conversationId: id, rootConversationId: root, fromSubagent: id !== root };
  }

  function windowOptions(runs: Iterable<{ meta: RunMeta; attribution?: RunAttribution }>, requestedWindowId?: string) {
    const windows = new Map<string, WindowOption>();
    const addWindow = (id: string, startedAt = 0) => {
      if (id === ALL_WINDOWS_ID || windows.has(id)) return;
      const conversation = conversations.get(id);
      const transcript = transcripts.get(id);
      windows.set(id, {
        conversationId: id,
        title: conversation?.title || transcript?.title || id,
        isActive: conversation?.isActive ?? false,
        lastModifiedMs: conversation?.lastModifiedMs ?? transcript?.modifiedMs ?? startedAt,
        runCount: 0,
      });
    };
    for (const id of new Set([...conversations.keys(), ...transcripts.keys()])) {
      if (!conversations.get(id)?.parentConversationId) addWindow(id);
    }
    for (const { meta, attribution } of runs) {
      if (!attribution) continue;
      const id = attribution.rootConversationId;
      addWindow(id, meta.startedAt);
      const window = windows.get(id);
      if (!window) continue;
      window.runCount++;
      if (!conversations.has(id) && !transcripts.has(id)) {
        window.lastModifiedMs = Math.max(window.lastModifiedMs, meta.startedAt);
      }
    }
    const sorted = [...windows.values()].sort(compareWindows);
    const defaultWindowId = sorted[0]?.conversationId ?? ALL_WINDOWS_ID;
    const activeWindowId = requestedWindowId || defaultWindowId;
    const pinned = sorted.filter((window) => window.runCount > 0 || window.conversationId === activeWindowId);
    const retained = new Set(pinned.slice(0, MAX_WINDOWS).map((window) => window.conversationId));
    // Keep the selected window in the list even when more than 40 windows have runs.
    if (windows.has(activeWindowId) && !retained.has(activeWindowId)) {
      if (retained.size === MAX_WINDOWS) retained.delete(pinned[MAX_WINDOWS - 1].conversationId);
      retained.add(activeWindowId);
    }
    for (const window of sorted) {
      if (retained.size >= MAX_WINDOWS) break;
      retained.add(window.conversationId);
    }
    return { windows: sorted.filter((window) => retained.has(window.conversationId)), defaultWindowId, activeWindowId };
  }

  return { resolveRoot, resolveAttribution, windowOptions };
}

function parseCommandShape(args: string[]): { mode: string; workdir?: string; prompt?: string } | undefined {
  if (!args.length) return undefined;
  const first = args[0];
  let mode = 'work';
  let workdirArg: string | undefined;
  let promptArg: string | undefined;
  if (first === '--check') {
    return { mode: 'check' };
  } else if (first === '--resume') {
    if (args.length < 4) return undefined;
    mode = 'resume';
    workdirArg = args[2];
    promptArg = args[3];
  } else if (first === '--review') {
    if (args.length < 2) return undefined;
    mode = 'review';
    workdirArg = args[1];
    promptArg = args.length >= 3 ? args[2] : undefined;
  } else if (first === '--research') {
    if (args.length < 3) return undefined;
    mode = 'research';
    workdirArg = args[1];
    promptArg = args[2];
  } else if (first.startsWith('-')) {
    return undefined;
  } else {
    if (args.length < 2) return undefined;
    mode = 'work';
    workdirArg = args[0];
    promptArg = args[1];
  }
  const prompt = promptArg?.trim();
  if (!prompt || /^-{1,2}\S+$/.test(prompt) || /^(?:\/|~[\\/]|[A-Za-z]:[\\/]|\.{1,2}(?:[\\/]|$))[^\r\n]*$/.test(prompt)) {
    return { mode, workdir: workdirArg };
  }
  return { mode, workdir: workdirArg, prompt };
}

export function recoverPromptFromTranscript(
  conversationId: string,
  target: MonitorTarget,
  mode: string,
  startedAt: number,
  antigravityDir = defaultAntigravityDir(),
  workdir?: string,
): string | undefined {
  if (!Number.isFinite(startedAt)) return undefined;
  if (!conversationId || conversationId === '.' || conversationId === '..' || basename(conversationId) !== conversationId) return undefined;
  const transcript = readTranscript(transcriptPath(resolve(antigravityDir, 'brain'), conversationId));
  const normalizedTargetMode = mode.trim().toLowerCase() || 'work';
  const normalizedWorkdir = workdir ? normalizeLogPath(workdir) ?? pathKey(resolve(workdir)) : undefined;
  let nearestPrompt: string | undefined;
  let nearestDistance = PROMPT_TIME_MARGIN_MS;
  for (const command of transcript?.commands ?? []) {
    if (command.target !== target) continue;
    const distance = Math.abs(command.timestamp - startedAt);
    if (distance > nearestDistance || (nearestPrompt && distance === nearestDistance)) continue;
    const shape = parseCommandShape(command.args);
    if (!shape || !shape.prompt) continue;
    if (shape.mode === 'check' || shape.mode !== normalizedTargetMode) continue;
    if (normalizedWorkdir && shape.workdir && (isAbsolute(shape.workdir) || /^[A-Za-z]:[\\/]/.test(shape.workdir))) {
      const cmdDir = normalizeLogPath(shape.workdir) ?? pathKey(resolve(shape.workdir));
      if (cmdDir !== normalizedWorkdir) continue;
    }
    nearestPrompt = shape.prompt;
    nearestDistance = distance;
  }
  return nearestPrompt;
}
