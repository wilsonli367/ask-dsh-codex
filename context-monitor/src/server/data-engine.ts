import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BootstrapPayload, CompactionEvent, DailyPoint, ErrorEvent, ExternalCostSummary, GlobalOverview, ModelBreakdownItem,
  MonitorSettings, QuotaOverview, QuotaWindowStats, SessionDetail, SessionSummary, SubagentSummary, TimeRange,
  TokenTotals, TurnStep, ViewMode, WarningLevel,
} from "../shared/types.ts";
import { asRecord, createExternalToolReader, dollars, toNonNegInt } from "./external-tools.ts";
import { canonicalPath, loadSettings, matchPricingRule } from "./settings.ts";

interface EnginePaths {
  antigravityDir: string;
  dataDir: string;
  codexDir?: string;
  dshDir?: string;
  workbuddyDir?: string;
}

interface QueryOptions {
  now?: Date;
}

interface BootstrapOptions extends QueryOptions {
  conversationId?: string;
  view?: ViewMode;
  range?: TimeRange;
}

const DAY_MS = 86_400_000;
const MISSING_TIME = Number.NEGATIVE_INFINITY;
const UNKNOWN_MODEL = "unknown";
const RECENT_VIEW_TIE_MS = 5_000;

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseTime(value: unknown): number {
  if (typeof value === "number" || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value))) {
    const number = Number(value);
    const milliseconds = Math.abs(number) < 100_000_000_000 ? number * 1_000 : number;
    return Number.isFinite(new Date(milliseconds).getTime()) ? milliseconds : MISSING_TIME;
  }
  const time = Date.parse(asString(value));
  return Number.isFinite(time) ? time : MISSING_TIME;
}

function compactString(value: unknown, maxLength: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function userTitle(content: string): string {
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
  const text = request?.[1] ?? content;
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  return firstLine.replace(/^\/\S+\s+(?=\S)/, "").slice(0, 60);
}

type ParsedTurn = Omit<TurnStep, "isCacheDrop" | "cacheDropHint" | "estimatedCostUsd" | "cacheSavingsUsd"> & {
  precededByError: boolean;
};

interface ParsedTranscript {
  title: string;
  turns: ParsedTurn[];
  compactions: CompactionEvent[];
  errors: ErrorEvent[];
  externalLogPaths: string[];
}

function parseTranscript(text: string): ParsedTranscript {
  const transcript: ParsedTranscript = { title: "", turns: [], compactions: [], errors: [], externalLogPaths: [] };
  const externalLogPaths = new Set<string>();
  const logDeclaration =
    /(?:^|\r?\n)[ \t]*(?:过程日志:|(?:Codex|DeepSeek|WorkBuddy)\s+运行失败,\s*日志:)[ \t]*((?:\/|[A-Za-z]:[\\/])[^\r\n"`<>]+?\.log)(?=[ \t]*(?:\r?\n|$))/g;
  let previousTime = MISSING_TIME;
  let sawUserInput = false;
  let precededByError = false;
  const pendingCompactions: CompactionEvent[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let line: Record<string, unknown> | null;
    try {
      line = asRecord(JSON.parse(raw));
    } catch {
      continue;
    }
    if (!line) continue;

    const timestamp = parseTime(line.created_at);
    const rawCreatedAt = asString(line.created_at).trim();
    const createdAt = Number.isFinite(timestamp)
      ? (rawCreatedAt && !/^-?\d+(\.\d+)?$/.test(rawCreatedAt) ? rawCreatedAt : new Date(timestamp).toISOString())
      : rawCreatedAt;
    const delta = timestamp - previousTime;
    previousTime = timestamp;
    const stepIndex = toNonNegInt(line.step_index);
    const previousTurn = transcript.turns.at(-1);

    switch (line.type) {
      case "GENERIC":
      case "SYSTEM_MESSAGE": {
        const content = asString(line.content);
        let scanText = content;
        const lastMatch = (re: RegExp) => [...content.matchAll(re)].at(-1);
        const pairedHeader = lastMatch(
          /(?:^|\r?\n)Command exited with code \d+\.?[ \t]*\r?\n(?:[ \t]*\r?\n)*Command output:[ \t]*(?:\r?\n|$)/g,
        );
        const outHeader = lastMatch(/(?:^|\r?\n)Command output:[ \t]*(?:\r?\n|$)/g);
        const exitHeader = lastMatch(/(?:^|\r?\n)Command exited with code \d+\.?[ \t]*(?:\r?\n|$)/g);
        const header = pairedHeader ?? outHeader ?? exitHeader;
        if (line.type === "GENERIC") {
          if (!header) break;
          const firstMarkerIdx = Math.min(
            pairedHeader?.index ?? Infinity,
            outHeader?.index ?? Infinity,
            exitHeader?.index ?? Infinity,
          );
          if (/^Showing lines \d+-\d+ of \d+\r?$/m.test(content.slice(0, firstMarkerIdx))) break;
          scanText = content.slice(header.index! + header[0].length);
        } else if (content.includes("Background command is still running")) {
          break;
        } else if (header) {
          scanText = content.slice(header.index! + header[0].length);
        }
        for (const [, logPath] of scanText.matchAll(logDeclaration)) externalLogPaths.add(canonicalPath(logPath));
        break;
      }
      case "USER_INPUT":
        if (!sawUserInput) transcript.title = userTitle(asString(line.content));
        sawUserInput = true;
        break;
      case "ERROR_MESSAGE":
        transcript.errors.push({ stepIndex, createdAt, error: asString(line.error).trim().slice(0, 240) });
        precededByError = true;
        break;
      case "CHECKPOINT": {
        const event = {
          stepIndex, createdAt,
          inputTokens: toNonNegInt(line.input_tokens),
          cacheReadTokens: toNonNegInt(line.cache_read_tokens),
          outputTokens: toNonNegInt(line.output_tokens),
          beforeContextTokens: previousTurn?.totalContextTokens ?? null,
          afterContextTokens: null,
        };
        transcript.compactions.push(event);
        pendingCompactions.push(event);
        break;
      }
      case "PLANNER_RESPONSE": {
        const inputTokens = toNonNegInt(line.input_tokens);
        const cacheReadTokens = toNonNegInt(line.cache_read_tokens);
        const totalContextTokens = inputTokens + cacheReadTokens;
        const toolCalls = Array.isArray(line.tool_calls)
          ? line.tool_calls.map(asRecord).filter((call) => call !== null).map((call) => ({
            name: String(call.name), argsPreview: compactString(call.args, 120),
          }))
          : [];
        transcript.turns.push({
          turnIndex: transcript.turns.length + 1,
          stepIndex, createdAt, inputTokens, cacheReadTokens, totalContextTokens, toolCalls,
          model: asString(line.model).trim() || UNKNOWN_MODEL,
          outputTokens: toNonNegInt(line.output_tokens),
          cacheHitRate: totalContextTokens ? cacheReadTokens / totalContextTokens : 0,
          durationMs: delta >= 0 && delta <= 600_000 ? delta : null,
          toolCallCount: toolCalls.length,
          afterCompaction: pendingCompactions.length > 0,
          precededByError,
        });
        for (const event of pendingCompactions) event.afterContextTokens = totalContextTokens;
        pendingCompactions.length = 0;
        precededByError = false;
        break;
      }
    }
  }
  transcript.externalLogPaths = [...externalLogPaths];
  return transcript;
}

function cacheDropHint(turn: ParsedTurn, previous: TurnStep | undefined, settings: MonitorSettings): string | null {
  const { cacheDropMinContext, cacheDropHitRate } = settings.thresholds;
  if (!previous || turn.afterCompaction || previous.totalContextTokens < cacheDropMinContext
    || turn.totalContextTokens < cacheDropMinContext || turn.cacheHitRate >= cacheDropHitRate) return null;
  if (turn.model !== previous.model) return "模型切换";
  if (turn.precededByError) return "前置报错重试";
  if (previous.toolCalls.some(({ name }) => /image|screenshot|read_file/i.test(name))) {
    return "上下文内容变更或缓存失效";
  }
  return "前缀变化或缓存过期";
}

function priceTurns(transcript: ParsedTranscript, settings: MonitorSettings): TurnStep[] {
  const turns: TurnStep[] = [];
  for (const parsed of transcript.turns) {
    const { precededByError, ...turn } = parsed;
    const rule = matchPricingRule(turn.model, settings.pricing);
    const { inputTokens, cacheReadTokens, outputTokens } = turn;
    const hint = cacheDropHint(parsed, turns.at(-1), settings);
    const unscaledCost = inputTokens * rule.inputPer1M + cacheReadTokens * rule.cacheReadPer1M
      + outputTokens * rule.outputPer1M;
    // Scale before multiplying if the intermediate token-price products overflow.
    const cost = Number.isFinite(unscaledCost) ? unscaledCost / 1_000_000
      : dollars(inputTokens, rule.inputPer1M) + dollars(cacheReadTokens, rule.cacheReadPer1M)
        + dollars(outputTokens, rule.outputPer1M);
    turns.push({
      ...turn,
      isCacheDrop: hint !== null,
      cacheDropHint: hint,
      estimatedCostUsd: Math.min(Number.MAX_VALUE, cost),
      cacheSavingsUsd: Math.min(Number.MAX_VALUE, dollars(cacheReadTokens, Math.max(0, rule.inputPer1M - rule.cacheReadPer1M))),
    });
  }
  return turns;
}

interface Metadata {
  title: string;
  workspace: string;
  lastModifiedMs: number;
  lastUserInputMs: number;
  parentConversationId: string | null;
  nestingDepth: number;
  isActive: boolean;
}

function firstWorkspace(value: unknown): string {
  const text = asString(value).trim();
  if (!text.startsWith("[")) return text;
  try {
    const uris: unknown = JSON.parse(text);
    return Array.isArray(uris) ? uris.map(asString).find((uri) => uri.trim())?.trim() ?? "" : "";
  } catch {
    return "";
  }
}

function snapshotStamp(path: string): string | undefined {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stats) return undefined;
  if (!stats.isFile()) throw new Error("Expected a SQLite file");
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
}

function readMetadata(antigravityDir: string): Map<string, Metadata> | null {
  const dbPath = join(antigravityDir, "conversation_summaries.db");
  const sourcePaths = [dbPath, dbPath + "-wal", dbPath + "-shm"];
  const rollbackJournal = dbPath + "-journal";
  try {
    const stamps = sourcePaths.map(snapshotStamp);
    if (!stamps[0] || snapshotStamp(rollbackJournal)) return null;
    const tempDir = mkdtempSync(join(tmpdir(), "agy-context-monitor-db-"));
    try {
      for (const [index, source] of sourcePaths.entries()) {
        if (stamps[index]) copyFileSync(source, join(tempDir, basename(source)));
      }
      // A changed source or companion set can mix different SQLite transactions in the snapshot.
      if (sourcePaths.some((source, index) => snapshotStamp(source) !== stamps[index])
        || snapshotStamp(rollbackJournal)) return null;

      const snapshotPath = join(tempDir, basename(dbPath));
      const db = new DatabaseSync(snapshotPath, { readOnly: true });
      try {
        const cols = new Set(
          db.prepare("PRAGMA table_info(conversation_summaries)").all().map((r) => asString(r.name).trim()),
        );
        const selectInputTime = cols.has("last_user_input_time") ? ", last_user_input_time" : "";
        const rows = db.prepare(
          "SELECT conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, " +
          `nesting_depth, not_fully_idle${selectInputTime} FROM conversation_summaries`,
        ).all();
        const metadata = new Map<string, Metadata>();
        for (const row of rows) {
          const id = asString(row.conversation_id);
          if (!id) continue;
          const rawInput = cols.has("last_user_input_time")
            ? asString(row.last_user_input_time).trim().replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T")
            : "";
          metadata.set(id, {
            title: asString(row.title).trim(),
            workspace: firstWorkspace(row.workspace_uris),
            lastModifiedMs: parseTime(row.last_modified_time),
            lastUserInputMs: rawInput ? parseTime(rawInput) : MISSING_TIME,
            parentConversationId: asString(row.parent_conversation_id).trim() || null,
            nestingDepth: toNonNegInt(row.nesting_depth),
            isActive: row.not_fully_idle === 1 || row.not_fully_idle === "1",
          });
        }
        return metadata;
      } finally {
        db.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

interface Aggregate {
  totals: TokenTotals;
  steadyContext: number;
  steadyCache: number;
  latestTurnAt: number;
}

function emptyAggregate(): Aggregate {
  return {
    totals: {
      turnCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalInputProcessed: 0,
      peakContextTokens: 0, latestContextTokens: 0, avgCacheHitRate: 0, steadyCacheHitRate: 0,
      cacheDropCount: 0, compactionCount: 0, errorCount: 0, estimatedCostUsd: 0, cacheSavingsUsd: 0,
    },
    steadyContext: 0,
    steadyCache: 0,
    latestTurnAt: MISSING_TIME,
  };
}

function addTurn(aggregate: Aggregate, turn: TurnStep): void {
  const { totals } = aggregate;
  totals.turnCount++;
  totals.inputTokens += turn.inputTokens;
  totals.cacheReadTokens += turn.cacheReadTokens;
  totals.outputTokens += turn.outputTokens;
  totals.totalInputProcessed += turn.totalContextTokens;
  totals.peakContextTokens = Math.max(totals.peakContextTokens, turn.totalContextTokens);
  totals.latestContextTokens = turn.totalContextTokens;
  totals.cacheDropCount += Number(turn.isCacheDrop);
  totals.estimatedCostUsd = Math.min(Number.MAX_VALUE, totals.estimatedCostUsd + turn.estimatedCostUsd);
  totals.cacheSavingsUsd = Math.min(Number.MAX_VALUE, totals.cacheSavingsUsd + turn.cacheSavingsUsd);
  if (turn.turnIndex > 1) {
    aggregate.steadyContext += turn.totalContextTokens;
    aggregate.steadyCache += turn.cacheReadTokens;
  }
}

function addAggregate(target: Aggregate, source: Aggregate): void {
  const { totals } = target;
  const other = source.totals;
  if (other.turnCount > 0 && (!totals.turnCount || source.latestTurnAt > target.latestTurnAt)) {
    target.latestTurnAt = source.latestTurnAt;
    totals.latestContextTokens = other.latestContextTokens;
  }
  totals.turnCount += other.turnCount;
  totals.inputTokens += other.inputTokens;
  totals.cacheReadTokens += other.cacheReadTokens;
  totals.outputTokens += other.outputTokens;
  totals.totalInputProcessed += other.totalInputProcessed;
  totals.peakContextTokens = Math.max(totals.peakContextTokens, other.peakContextTokens);
  totals.cacheDropCount += other.cacheDropCount;
  totals.compactionCount += other.compactionCount;
  totals.errorCount += other.errorCount;
  totals.estimatedCostUsd = Math.min(Number.MAX_VALUE, totals.estimatedCostUsd + other.estimatedCostUsd);
  totals.cacheSavingsUsd = Math.min(Number.MAX_VALUE, totals.cacheSavingsUsd + other.cacheSavingsUsd);
  target.steadyCache += source.steadyCache;
  target.steadyContext += source.steadyContext;
}

function finishAggregate({ totals, steadyCache, steadyContext }: Aggregate): TokenTotals {
  totals.avgCacheHitRate = totals.totalInputProcessed ? totals.cacheReadTokens / totals.totalInputProcessed : 0;
  totals.steadyCacheHitRate = steadyContext ? steadyCache / steadyContext : 0;
  return totals;
}

function resolveRoot(conversationId: string, metadata: Map<string, Metadata>): string {
  const seen = new Set<string>();
  let current = conversationId;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = metadata.get(current)?.parentConversationId;
    if (!parent) return current;
    current = parent;
  }
  // Give all members of a cycle and their descendants the same stable root.
  let root = current;
  let member = metadata.get(current)?.parentConversationId;
  while (member && member !== current) {
    if (member < root) root = member;
    member = metadata.get(member)?.parentConversationId;
  }
  return root;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  ino: number;
  transcript: ParsedTranscript;
}

interface SessionRecord {
  summary: SessionSummary;
  modifiedMs: number;
  lastUserViewMs: number;
  lastUserInputMs: number;
  aggregate: Aggregate;
  turns: TurnStep[];
  compactions: CompactionEvent[];
  errors: ErrorEvent[];
}

const annotationViewCache = new Map<string, { key: string; viewMs: number }>();

function readUserViewTimes(antigravityDir: string): Map<string, number> {
  const result = new Map<string, number>();
  const dir = join(antigravityDir, "annotations");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".pbtxt"));
  } catch {
    return result;
  }
  const present = new Set<string>();
  for (const file of files) {
    const id = file.slice(0, -".pbtxt".length);
    if (!id) continue;
    const full = join(dir, file);
    present.add(full);
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size > 65536) continue;
      const key = `${st.mtimeMs}:${st.size}:${st.ino}`;
      const cached = annotationViewCache.get(full);
      if (cached?.key === key) {
        if (cached.viewMs > 0) result.set(id, cached.viewMs);
        continue;
      }
      const text = readFileSync(full, "utf8");
      const m = /last_user_view_time\s*:\s*\{\s*seconds\s*:\s*(\d+)(?:\s+nanos\s*:\s*(\d+))?/.exec(text);
      const viewMs = m ? Number(m[1]) * 1000 + Math.floor((Number(m[2] || 0) || 0) / 1e6) : 0;
      annotationViewCache.set(full, { key, viewMs: Number.isFinite(viewMs) ? viewMs : 0 });
      if (viewMs > 0 && Number.isFinite(viewMs)) result.set(id, viewMs);
    } catch {
      annotationViewCache.delete(full);
    }
  }
  const prefix = dir + "/";
  for (const key of annotationViewCache.keys()) {
    if (key.startsWith(prefix) && !present.has(key)) annotationViewCache.delete(key);
  }
  return result;
}

function byRecent(a: SessionRecord, b: SessionRecord): number {
  return (b.modifiedMs - a.modifiedMs) || a.summary.conversationId.localeCompare(b.summary.conversationId);
}

function warningLevel(turn: TurnStep | undefined, settings: MonitorSettings): WarningLevel {
  if (!turn) return "ok";
  if (turn.totalContextTokens >= settings.thresholds.dangerContextTokens) return "danger";
  return turn.totalContextTokens >= settings.thresholds.warnContextTokens ? "warn" : "ok";
}

function descendants(id: string, childrenByParent: Map<string, SessionRecord[]>): SessionRecord[] {
  const seen = new Set([id]);
  const result: SessionRecord[] = [];
  const pending = [...(childrenByParent.get(id) ?? [])];
  while (pending.length > 0) {
    const child = pending.pop()!;
    const childId = child.summary.conversationId;
    if (seen.has(childId)) continue;
    seen.add(childId);
    result.push(child);
    for (const next of childrenByParent.get(childId) ?? []) pending.push(next);
  }
  return result;
}

function localDate(timestamp: number): string {
  const date = new Date(timestamp);
  return String(date.getFullYear()).padStart(4, "0") + "-" +
    String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
}

function inRange(timestamp: number, range: TimeRange, cutoff: number, until: number): boolean {
  if (range === "all") return true;
  return Number.isFinite(timestamp) && timestamp >= cutoff && timestamp <= until;
}

function effectiveTurnTime({ createdAt }: TurnStep, modifiedMs: number): number {
  const timestamp = parseTime(createdAt);
  return Number.isFinite(timestamp) ? timestamp : modifiedMs;
}

function buildQuotaOverview(sessions: SessionRecord[], now: Date, settings: MonitorSettings): QuotaOverview {
  const end = now.getTime();
  const windows = [
    { windowHours: 5, budgetUsd: settings.quota.fiveHourBudgetUsd, usedUsd: 0, turnCount: 0, totalTokens: 0 },
    { windowHours: 7 * 24, budgetUsd: settings.quota.weeklyBudgetUsd, usedUsd: 0, turnCount: 0, totalTokens: 0 },
  ];
  const starts = windows.map(({ windowHours }) => end - windowHours * (DAY_MS / 24));
  for (const { turns, modifiedMs } of sessions) {
    for (const turn of turns) {
      const time = effectiveTurnTime(turn, modifiedMs);
      if (!(time >= starts[1] && time <= end)) continue;
      for (const [index, window] of windows.entries()) {
        if (time < starts[index]) continue;
        window.usedUsd = Math.min(Number.MAX_VALUE, window.usedUsd + turn.estimatedCostUsd);
        window.turnCount++;
        window.totalTokens += turn.totalContextTokens + turn.outputTokens;
      }
    }
  }
  const [fiveHour, weekly] = windows.map((window): QuotaWindowStats => {
    const percent = window.budgetUsd > 0 ? window.usedUsd / window.budgetUsd : 0;
    const warningLevel = percent >= 1 ? "danger" : percent >= 0.8 ? "warn" : "ok";
    return { ...window, percent, warningLevel };
  });
  return { fiveHour, weekly };
}

function matchExternalLogPath(
  timestamp: number, candidates: string[], records: Map<string, SessionRecord>,
): string | undefined {
  if (candidates.length <= 1) return candidates[0];
  const ranked = candidates.map((id) => {
    const { turns, modifiedMs } = records.get(id)!;
    let earliestTurnMs = Infinity;
    let latestTurnMs = MISSING_TIME;
    let distance = Infinity;
    for (const turn of turns) {
      const time = effectiveTurnTime(turn, modifiedMs);
      earliestTurnMs = Math.min(earliestTurnMs, time);
      latestTurnMs = Math.max(latestTurnMs, time);
      distance = Math.min(distance, Math.abs(timestamp - time));
    }
    return {
      id,
      withinTurnWindow: timestamp >= earliestTurnMs - 300_000 && timestamp <= latestTurnMs + 300_000,
      distance: Number.isFinite(distance) ? distance : Math.abs(timestamp - modifiedMs),
    };
  });
  ranked.sort((a, b) => Number(b.withinTurnWindow) - Number(a.withinTurnWindow) || a.distance - b.distance ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ranked[0].id;
}

function buildOverview(
  sessions: SessionRecord[],
  childrenByParent: Map<string, SessionRecord[]>,
  range: TimeRange,
  now: Date,
  settings: MonitorSettings,
  summarizeExternal: (start: number, end: number) => ExternalCostSummary,
): GlobalOverview {
  const until = now.getTime();
  const cutoff = until - (range === "7d" ? 7 : 30) * DAY_MS;
  const aggregate = emptyAggregate();
  const days = new Map<string, { sessionIds: Set<string>; aggregate: Aggregate }>();
  const models = new Map<string, Aggregate>();
  const scopedAggById = new Map<string, Aggregate>();
  const scopedSessions: Array<{ record: SessionRecord; summary: SessionSummary }> = [];
  let rootSessionCount = 0;

  const touchDay = (timestamp: number, conversationId: string) => {
    if (!Number.isFinite(timestamp)) return undefined;
    const date = localDate(timestamp);
    let day = days.get(date);
    if (!day) {
      day = { sessionIds: new Set<string>(), aggregate: emptyAggregate() };
      days.set(date, day);
    }
    day.sessionIds.add(conversationId);
    return day;
  };

  for (const session of sessions) {
    const id = session.summary.conversationId;
    const sessionAgg = emptyAggregate();
    let matchedTurns = 0;
    let matchedEvents = 0;
    let lastMatchedTurn: TurnStep | undefined;

    for (const turn of session.turns) {
      const turnTime = effectiveTurnTime(turn, session.modifiedMs);
      if (!inRange(turnTime, range, cutoff, until)) continue;
      matchedTurns++;
      lastMatchedTurn = turn;
      addTurn(sessionAgg, turn);
      if (Number.isFinite(turnTime)) sessionAgg.latestTurnAt = turnTime;

      const day = touchDay(turnTime, id);
      if (day) addTurn(day.aggregate, turn);

      let model = models.get(turn.model);
      if (!model) {
        model = emptyAggregate();
        models.set(turn.model, model);
      }
      addTurn(model, turn);
    }

    for (const cp of session.compactions) {
      const t = parseTime(cp.createdAt);
      const effective = Number.isFinite(t) ? t : session.modifiedMs;
      if (inRange(effective, range, cutoff, until)) {
        matchedEvents++;
        sessionAgg.totals.compactionCount++;
        const day = touchDay(effective, id);
        if (day) day.aggregate.totals.compactionCount++;
      }
    }
    for (const er of session.errors) {
      const t = parseTime(er.createdAt);
      const effective = Number.isFinite(t) ? t : session.modifiedMs;
      if (inRange(effective, range, cutoff, until)) {
        matchedEvents++;
        sessionAgg.totals.errorCount++;
        const day = touchDay(effective, id);
        if (day) day.aggregate.totals.errorCount++;
      }
    }

    const emptySessionInRange = session.turns.length === 0 && inRange(session.modifiedMs, range, cutoff, until);
    if (matchedTurns === 0 && matchedEvents === 0 && !emptySessionInRange) continue;

    if (emptySessionInRange && matchedEvents === 0) {
      touchDay(session.modifiedMs, id);
    }

    scopedAggById.set(id, sessionAgg);
    addAggregate(aggregate, sessionAgg);
    if (!session.summary.parentConversationId) rootSessionCount++;
    const scopedTotals = finishAggregate(sessionAgg);
    scopedSessions.push({
      record: session,
      summary: {
        ...session.summary,
        warningLevel: warningLevel(lastMatchedTurn, settings),
        totals: scopedTotals,
        treeTotals: scopedTotals,
      },
    });
  }

  // Recompute treeTotals strictly within the selected time range so totals and treeTotals stay consistent.
  const finalSummaries: SessionSummary[] = scopedSessions.map(({ record, summary }) => {
    const id = summary.conversationId;
    const childRecords = descendants(id, childrenByParent);
    if (!childRecords.length) return summary;
    const selfAgg = scopedAggById.get(id);
    const tree = emptyAggregate();
    if (selfAgg) addAggregate(tree, selfAgg);
    for (const child of childRecords) {
      const childAgg = scopedAggById.get(child.summary.conversationId);
      if (childAgg) addAggregate(tree, childAgg);
    }
    return {
      ...summary,
      treeTotals: finishAggregate(tree),
    };
  });

  const daily: DailyPoint[] = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, day]) => {
    const { turnCount, inputTokens, cacheReadTokens, outputTokens, avgCacheHitRate, estimatedCostUsd,
      cacheSavingsUsd } = finishAggregate(day.aggregate);
    return { date, sessionCount: day.sessionIds.size, turnCount, inputTokens, cacheReadTokens, outputTokens,
      avgCacheHitRate, estimatedCostUsd, cacheSavingsUsd };
  });
  const byModel: ModelBreakdownItem[] = [...models].map(([model, totals]) => {
    const { turnCount, inputTokens, cacheReadTokens, outputTokens, peakContextTokens, avgCacheHitRate,
      estimatedCostUsd } = finishAggregate(totals);
    return { model, turnCount, inputTokens, cacheReadTokens, outputTokens, peakContextTokens,
      avgCacheHitRate, estimatedCostUsd };
  });
  byModel.sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || a.model.localeCompare(b.model));
  const rank = (records: SessionSummary[], compare: (a: TokenTotals, b: TokenTotals) => number) =>
    [...records].sort((a, b) => compare(a.totals, b.totals)).slice(0, 15);
  return {
    range, daily, byModel, rootSessionCount,
    sessionCount: finalSummaries.length,
    subagentSessionCount: finalSummaries.length - rootSessionCount,
    totals: finishAggregate(aggregate),
    topByPeakContext: rank(finalSummaries, (a, b) => b.peakContextTokens - a.peakContextTokens),
    lowestCacheHit: rank(finalSummaries.filter(({ totals }) =>
      totals.turnCount >= 2 && totals.peakContextTokens >= settings.thresholds.cacheDropMinContext),
    (a, b) => a.steadyCacheHitRate - b.steadyCacheHitRate),
    topByCost: rank(finalSummaries, (a, b) => b.estimatedCostUsd - a.estimatedCostUsd),
    externalCosts: range === "all" ? summarizeExternal(-Infinity, Infinity) : summarizeExternal(cutoff, until),
  };
}

export function createDataEngine({ antigravityDir, dataDir, codexDir, dshDir, workbuddyDir }: EnginePaths) {
  const cache = new Map<string, CachedTranscript>();
  const readExternal = createExternalToolReader(codexDir, dshDir, workbuddyDir);

  function scanTranscripts(): Map<string, CachedTranscript> {
    const files = new Map<string, CachedTranscript>();
    const brain = join(antigravityDir, "brain");
    let entries;
    try {
      entries = readdirSync(brain, { withFileTypes: true });
    } catch {
      cache.clear();
      return files;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(brain, entry.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const stats = statSync(path, { throwIfNoEntry: false });
        if (!stats?.isFile()) continue;
        const { mtimeMs, size, ino } = stats;
        let file = cache.get(entry.name);
        if (!file || file.mtimeMs !== mtimeMs || file.size !== size || file.ino !== ino) {
          file = { mtimeMs, size, ino, transcript: parseTranscript(readFileSync(path, "utf8")) };
          cache.set(entry.name, file);
        }
        files.set(entry.name, file);
      } catch {
        cache.delete(entry.name);
      }
    }
    for (const id of cache.keys()) {
      if (!files.has(id)) cache.delete(id);
    }
    return files;
  }

  function collect() {
    const files = scanTranscripts();
    const database = readMetadata(antigravityDir);
    const metadata = database ?? new Map<string, Metadata>();
    const settings = loadSettings(dataDir);
    const { summarizeRange: summarizeExternal, summarizeSession } = readExternal(settings.codexPricing);
    const records = new Map<string, SessionRecord>();
    const childrenByParent = new Map<string, SessionRecord[]>();
    const conversationsByLogPath = new Map<string, string[]>();
    const ids = new Set([...files.keys(), ...metadata.keys()]);
    const userViewTimes = readUserViewTimes(antigravityDir);
    const emptyTranscript = parseTranscript("");
    for (const id of ids) {
      const meta = metadata.get(id);
      const file = files.get(id);
      const transcript = file?.transcript ?? emptyTranscript;
      const { compactions, errors, externalLogPaths } = transcript;
      const turns = priceTurns(transcript, settings);
      const latestTurn = turns.at(-1);
      const primaryModel = latestTurn?.model ?? UNKNOWN_MODEL;
      const pricing = matchPricingRule(primaryModel, settings.pricing);
      const modifiedMs = meta && Number.isFinite(meta.lastModifiedMs) ? meta.lastModifiedMs : file?.mtimeMs ?? MISSING_TIME;
      const aggregate = emptyAggregate();
      for (const turn of turns) addTurn(aggregate, turn);
      aggregate.totals.errorCount = errors.length;
      aggregate.totals.compactionCount = compactions.length;
      if (latestTurn) {
        const turnTime = parseTime(latestTurn.createdAt);
        aggregate.latestTurnAt = Number.isFinite(turnTime) ? turnTime : modifiedMs;
      }
      const totals = finishAggregate(aggregate);
      const summary: SessionSummary = {
        conversationId: id,
        title: meta?.title || file?.transcript.title || id.slice(0, 8),
        workspace: meta?.workspace ?? "",
        lastModifiedAt: Number.isFinite(modifiedMs) ? new Date(modifiedMs).toISOString() : "",
        isActive: meta?.isActive ?? false,
        parentConversationId: meta?.parentConversationId ?? null,
        rootConversationId: resolveRoot(id, metadata),
        nestingDepth: meta?.nestingDepth ?? 0,
        childCount: 0,
        primaryModel,
        contextWindow: pricing.contextWindow,
        compactionLine: pricing.compactionLine,
        warningLevel: warningLevel(latestTurn, settings),
        totals,
        treeTotals: totals,
      };
      const session: SessionRecord = {
        summary,
        modifiedMs,
        lastUserViewMs: userViewTimes.get(id) ?? 0,
        lastUserInputMs: meta && Number.isFinite(meta.lastUserInputMs) ? meta.lastUserInputMs : 0,
        aggregate,
        turns,
        compactions,
        errors,
      };
      records.set(id, session);
      for (const logPath of externalLogPaths) {
        const candidates = conversationsByLogPath.get(logPath) ?? [];
        candidates.push(id);
        conversationsByLogPath.set(logPath, candidates);
      }
      if (summary.parentConversationId) {
        const siblings = childrenByParent.get(summary.parentConversationId) ?? [];
        siblings.push(session);
        childrenByParent.set(summary.parentConversationId, siblings);
      }
    }
    const allSessions = [...records.values()];
    let maxUserViewMs = 0;
    let hasUserSignals = false;
    for (const s of allSessions) {
      if (!s.summary.parentConversationId && s.lastUserViewMs > maxUserViewMs) {
        maxUserViewMs = s.lastUserViewMs;
      }
      if (s.lastUserViewMs > 0 || s.lastUserInputMs > 0) hasUserSignals = true;
    }
    const isRecentlyViewed = (s: SessionRecord) =>
      maxUserViewMs > 0 && s.lastUserViewMs > 0 && maxUserViewMs - s.lastUserViewMs <= RECENT_VIEW_TIE_MS;
    const byUserPriority = (a: SessionRecord, b: SessionRecord): number => {
      const rv = Number(isRecentlyViewed(b)) - Number(isRecentlyViewed(a));
      if (rv) return rv;
      const inp = b.lastUserInputMs - a.lastUserInputMs;
      if (inp) return inp;
      const vw = b.lastUserViewMs - a.lastUserViewMs;
      if (vw) return vw;
      return byRecent(a, b);
    };
    const sessions = allSessions.sort(hasUserSignals ? byUserPriority : byRecent);
    for (const session of sessions) {
      const children = descendants(session.summary.conversationId, childrenByParent);
      if (!children.length) continue;
      const tree = emptyAggregate();
      addAggregate(tree, session.aggregate);
      for (const child of children) addAggregate(tree, child.aggregate);
      session.summary.childCount = children.length;
      session.summary.treeTotals = finishAggregate(tree);
    }

    function detail(session: SessionRecord | undefined): SessionDetail | null {
      if (!session) return null;
      const { summary, turns, compactions, errors } = session;
      const sid = summary.conversationId;
      const isRootSession = !summary.parentConversationId;
      const parent = summary.parentConversationId ? records.get(summary.parentConversationId) : undefined;
      const subagents = descendants(sid, childrenByParent);
      const aggregateDescendantIds = isRootSession
        ? new Set(subagents.map(({ summary }) => summary.conversationId))
        : new Set<string>();
      const children: SubagentSummary[] = subagents
        .sort(byRecent).map(({ summary: child }) => {
          const { conversationId, title, lastModifiedAt, isActive, nestingDepth, primaryModel, warningLevel,
            totals } = child;
          return { conversationId, title, lastModifiedAt, isActive, nestingDepth, primaryModel, warningLevel, totals };
        });
      const externalCosts = summarizeSession(({ agyConversationId, agyRootConversationId, logPath, timestamp }) => {
        if (agyConversationId || agyRootConversationId) {
          if (
            agyConversationId === sid ||
            (isRootSession && (agyRootConversationId === sid || (agyConversationId && aggregateDescendantIds.has(agyConversationId))))
          ) {
            const sourceConversationId = agyConversationId ?? sid;
            return { matchSource: "env", sourceConversationId, fromSubagent: sourceConversationId !== sid };
          }
          return undefined;
        }
        const candidates = conversationsByLogPath.get(logPath);
        if (!candidates) return undefined;
        const sourceConversationId = matchExternalLogPath(timestamp, candidates, records);
        if (
          sourceConversationId === sid ||
          (isRootSession && sourceConversationId && aggregateDescendantIds.has(sourceConversationId))
        ) {
          return { matchSource: "transcript", sourceConversationId, fromSubagent: sourceConversationId !== sid };
        }
        return undefined;
      });
      return {
        summary, turns, compactions, errors, children,
        parentTitle: parent?.summary.title ?? null,
        turnsTruncated: false,
        totalTurnsOriginal: turns.length,
        externalCosts,
      };
    }

    return {
      sessions, records, childrenByParent, settings, detail, summarizeExternal,
      totalTranscriptFiles: files.size, dbAvailable: database !== null,
    };
  }

  return {
    getBootstrap(options: BootstrapOptions = {}): BootstrapPayload {
      const now = options.now ?? new Date();
      const range = options.range ?? "7d";
      const { sessions, records, childrenByParent, settings, detail, summarizeExternal, totalTranscriptFiles, dbAvailable } =
        collect();
      const rootCandidates = sessions.filter(({ summary }) => !summary.parentConversationId);
      const hasUserFocusSignals = rootCandidates.some((s) => s.lastUserViewMs > 0 || s.lastUserInputMs > 0);
      const activeWithTurns = sessions.filter(({ summary, turns }) => summary.isActive && turns.length > 0);
      const bestActive = activeWithTurns.sort(
        (a, b) =>
          (Math.max(b.modifiedMs, b.aggregate.latestTurnAt) - Math.max(a.modifiedMs, a.aggregate.latestTurnAt)) ||
          byRecent(a, b),
      )[0];
      const bestUserFocused = hasUserFocusSignals
        ? (rootCandidates.find(({ turns }) => turns.length > 0) ?? rootCandidates[0])
        : undefined;
      const selected = options.conversationId !== undefined ? records.get(options.conversationId) :
        bestUserFocused ??
        bestActive ??
        sessions.find(({ summary, turns }) => !summary.parentConversationId && turns.length > 0) ?? sessions[0];
      const globalOverview = buildOverview(sessions, childrenByParent, range, now, settings, summarizeExternal);
      return {
        initialView: options.view ?? "session",
        range, settings,
        quota: buildQuotaOverview(sessions, now, settings),
        externalRecent7d: range === "7d" ? globalOverview.externalCosts
          : summarizeExternal(now.getTime() - 7 * DAY_MS, now.getTime()),
        sessions: sessions.map(({ summary }) => summary),
        activeSession: detail(selected),
        globalOverview,
        meta: { generatedAt: now.toISOString(), totalTranscriptFiles, dbAvailable, antigravityDir },
      };
    },

    getSessionDetail(conversationId: string, _options: QueryOptions = {}): SessionDetail | null {
      const { records, detail } = collect();
      return detail(records.get(conversationId));
    },

    getSessionSnapshot(conversationId: string, options: QueryOptions = {}) {
      const now = options.now ?? new Date();
      const { sessions, records, settings, detail, summarizeExternal } = collect();
      return {
        session: detail(records.get(conversationId)),
        quota: buildQuotaOverview(sessions, now, settings),
        externalRecent7d: summarizeExternal(now.getTime() - 7 * DAY_MS, now.getTime()),
        generatedAt: now.toISOString(),
      };
    },

    getGlobalOverview(range: TimeRange, options: QueryOptions = {}): GlobalOverview {
      const { sessions, childrenByParent, settings, summarizeExternal } = collect();
      return buildOverview(sessions, childrenByParent, range, options.now ?? new Date(), settings, summarizeExternal);
    },

    getGlobalSnapshot(range: TimeRange, options: QueryOptions = {}) {
      const now = options.now ?? new Date();
      const { sessions, childrenByParent, settings, summarizeExternal } = collect();
      const overview = buildOverview(sessions, childrenByParent, range, now, settings, summarizeExternal);
      return {
        overview,
        quota: buildQuotaOverview(sessions, now, settings),
        externalRecent7d: range === "7d" ? overview.externalCosts
          : summarizeExternal(now.getTime() - 7 * DAY_MS, now.getTime()),
        generatedAt: now.toISOString(),
      };
    },
  };
}

export function fitPayloadUnderLimit<T extends object>(payload: T, maxBytes = 820_000): T {
  const fits = (value: T) => Buffer.byteLength(JSON.stringify(value), "utf8") < maxBytes;
  if (fits(payload)) return payload;
  const fitted = structuredClone(payload);
  const root = fitted as {
    activeSession?: SessionDetail | null;
    session?: SessionDetail | null;
    turns?: TurnStep[];
    sessions?: SessionSummary[];
    overview?: GlobalOverview;
    globalOverview?: GlobalOverview;
    externalRecent7d?: ExternalCostSummary;
    daily?: DailyPoint[];
  };
  const detail = root.activeSession ?? root.session ?? (root.turns ? root as SessionDetail : undefined);
  const overview = root.overview ?? root.globalOverview ?? (root.daily ? root as GlobalOverview : undefined);

  function shorten<Item>(items: Item[], assign: (items: Item[]) => void, keepTail: boolean, minimum = 0): void {
    if (!items.length || fits(fitted)) return;
    let low = minimum;
    let high = items.length - 1;
    let best = minimum;
    const select = (count: number) => keepTail ? items.slice(items.length - count) : items.slice(0, count);
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      assign(select(length));
      if (fits(fitted)) {
        best = length;
        low = length + 1;
      } else {
        high = length - 1;
      }
    }
    assign(select(best));
  }

  const externalCosts = detail?.externalCosts;
  if (externalCosts?.runs?.length && !fits(fitted)) {
    const runs = externalCosts.runs;
    for (const run of runs) run.promptPreview = "";
    if (!fits(fitted)) {
      externalCosts.runsTruncated = true;
      externalCosts.totalRunsOriginal = Math.max(externalCosts.totalRunsOriginal ?? 0, runs.length);
      shorten(runs, (items) => { externalCosts.runs = items; }, false);
    }
  }
  if (detail?.turns.length && !fits(fitted)) {
    detail.totalTurnsOriginal = Math.max(detail.totalTurnsOriginal, detail.turns.length);
    const turnCount = detail.turns.length;
    detail.turnsTruncated = true;
    shorten(detail.turns, (turns) => { detail.turns = turns; }, true, 1);
    if (detail.turns.length === turnCount) detail.turnsTruncated = turnCount < detail.totalTurnsOriginal;
  }
  if (detail && !fits(fitted)) {
    shorten(detail.errors, (errors) => { detail.errors = errors; }, true);
    if (!fits(fitted)) {
      for (const turn of detail.turns) {
        turn.toolCalls = turn.toolCalls.map((call) => ({ ...call, argsPreview: "" }));
        shorten(turn.toolCalls, (toolCalls) => { turn.toolCalls = toolCalls; }, false);
      }
    }
    shorten(detail.compactions, (compactions) => { detail.compactions = compactions; }, true);
    shorten(detail.children, (children) => { detail.children = children; }, false);
  }
  if (overview) {
    shorten(overview.topByPeakContext, (items) => { overview.topByPeakContext = items; }, false);
    shorten(overview.lowestCacheHit, (items) => { overview.lowestCacheHit = items; }, false);
    shorten(overview.topByCost, (items) => { overview.topByCost = items; }, false);
    shorten(overview.byModel, (items) => { overview.byModel = items; }, false);
    shorten(overview.daily, (items) => { overview.daily = items; }, true);
  }
  if (root.sessions) shorten(root.sessions, (sessions) => { root.sessions = sessions; }, false);
  for (const external of [detail?.externalCosts, overview?.externalCosts, root.externalRecent7d]) {
    if (!external) continue;
    shorten(external.codex.models, (models) => { external.codex.models = models; }, false);
    shorten(external.dsh.models, (models) => { external.dsh.models = models; }, false);
    shorten(external.workbuddy.models, (models) => { external.workbuddy.models = models; }, false);
  }
  if (!fits(fitted)) throw new RangeError("Context Monitor response exceeds the payload byte limit");
  return fitted;
}
