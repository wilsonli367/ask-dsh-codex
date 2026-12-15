import assert from "node:assert/strict";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BootstrapPayload, GlobalOverview, MonitorSettings, SessionDetail, TimeRange } from "../src/shared/types.ts";
import { createDataEngine, fitPayloadUnderLimit } from "../src/server/data-engine.ts";
import { createContextMonitorServer } from "../src/server/mcp-server.ts";
import {
  DEFAULT_SETTINGS, MAX_SETTINGS_BYTES, isInsideDirectory, loadSettings, matchCodexPricingRule, matchPricingRule,
  normalizeSettings, resetSettings, saveSettings,
} from "../src/server/settings.ts";
import {
  canCrossSession,
  findRootConversationId,
  isConversationAllowedInSidePane,
  resolveEffectiveView,
} from "../src/ui/surface-lock.ts";

const EPOCH = new Date("2026-01-02T03:04:05.000Z");
const day = 86_400_000;
const hour = day / 24;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "agy-context-monitor-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const antigravityDir = join(root, "antigravity");
  const dataDir = join(root, "plugin-data");
  const codexDir = join(root, "ask-codex");
  const dshDir = join(root, "ask-dsh");
  const workbuddyDir = join(root, "ask-workbuddy");
  mkdirSync(antigravityDir);
  const paths = { antigravityDir, dataDir, codexDir, dshDir, workbuddyDir };
  return {
    ...paths,
    dbPath: join(antigravityDir, "conversation_summaries.db"),
    engine: createDataEngine(paths),
  };
}

function timestamp(offset: number): string {
  return new Date(EPOCH.getTime() + offset).toISOString();
}

function turn(step: number, input: unknown, cache: unknown, extras: Record<string, unknown> = {}) {
  return {
    type: "PLANNER_RESPONSE", step_index: step, created_at: timestamp(step * 1_000),
    model: "gemini-4-neon", input_tokens: input, cache_read_tokens: cache, output_tokens: 0,
    ...extras,
  };
}

function writeTranscript(dir: string, id: string, lines: unknown[], modified = EPOCH): string {
  const path = join(dir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n");
  utimesSync(path, modified, modified);
  return path;
}

function writeRun(
  dir: string, id: string, meta: Record<string, unknown> | string, events?: unknown[], modified = EPOCH,
) {
  const runs = join(dir, "runs");
  mkdirSync(runs, { recursive: true });
  const metaPath = join(runs, id + ".meta.json");
  const eventPath = join(runs, id + ".events.jsonl");
  writeFileSync(metaPath, typeof meta === "string" ? meta : JSON.stringify(meta));
  utimesSync(metaPath, modified, modified);
  if (events) {
    writeFileSync(eventPath, events.map((event) => typeof event === "string" ? event : JSON.stringify(event)).join("\n") + "\n");
    utimesSync(eventPath, modified, modified);
  }
  return { metaPath, eventPath };
}

function codexUsage(rawInput: unknown, cacheRead: unknown = 0, cacheWrite: unknown = 0, output: unknown = 0) {
  return {
    type: "turn.completed",
    usage: { input_tokens: rawInput, cached_input_tokens: cacheRead, cache_write_input_tokens: cacheWrite, output_tokens: output },
  };
}

function dshUsage(usage: Record<string, unknown>) {
  return { type: "status", phase: "step_end", usage };
}

interface DbRow {
  id: string;
  title?: string;
  modified?: string;
  workspace?: string;
  parent?: string;
  depth?: number;
  active?: number;
}

function createDatabase(path: string, wal = false): DatabaseSync {
  const db = new DatabaseSync(path);
  if (wal) db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE conversation_summaries (" +
    "conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, workspace_uris TEXT, " +
    "parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle NUMERIC)");
  return db;
}

function insertMetadata(db: DatabaseSync, rows: DbRow[]): void {
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const row of rows) {
    insert.run(row.id, row.title ?? "", row.modified ?? "", row.workspace ?? "[]", row.parent ?? "",
      row.depth ?? 0, row.active ?? 0);
  }
}

function detail(engine: ReturnType<typeof createDataEngine>, id: string): SessionDetail {
  const result = engine.getSessionDetail(id);
  assert.ok(result);
  return result;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

test("settings default, normalize, persist atomically, recover from corrupt JSON, and reset", (t) => {
  const { dataDir } = fixture(t);
  assert.deepEqual(loadSettings(dataDir), DEFAULT_SETTINGS);
  assert.equal(existsSync(dataDir), false);
  assert.deepEqual(DEFAULT_SETTINGS.thresholds, {
    warnContextTokens: 150_000, dangerContextTokens: 250_000, cacheDropMinContext: 20_000, cacheDropHitRate: 0.5,
  });
  assert.deepEqual(DEFAULT_SETTINGS.pricing.map((rule) => [
    rule.prefix, rule.inputPer1M, rule.cacheReadPer1M, rule.outputPer1M, rule.contextWindow, rule.compactionLine,
  ]), [
    ["gemini-4-neon", 1.25, 0.125, 10, 1_000_000, 500_000],
    ["gemini-4-hydrogen", 0.3, 0.03, 2.5, 1_000_000, 500_000],
    ["gemini-4-carbon", 0.15, 0.015, 0.6, 1_000_000, 500_000],
    ["claude-sonnet", 3, 0.3, 15, 200_000, 180_000],
    ["claude-opus", 15, 1.5, 75, 200_000, 180_000],
    ["default", 1.25, 0.125, 10, 1_000_000, 500_000],
  ]);

  const input = {
    thresholds: { warnContextTokens: -1, dangerContextTokens: 300_000, cacheDropMinContext: Infinity, cacheDropHitRate: 1.5 },
    pricing: [{ prefix: " CUSTOM ", label: " Test ", inputPer1M: 0, cacheReadPer1M: -1, outputPer1M: NaN }, {}],
  };
  const settings = saveSettings(dataDir, input);
  assert.deepEqual(settings.thresholds, { ...DEFAULT_SETTINGS.thresholds, dangerContextTokens: 300_000, cacheDropHitRate: 1 });
  assert.equal(normalizeSettings({ thresholds: { cacheDropHitRate: -0.2 } }).thresholds.cacheDropHitRate, 0);
  assert.deepEqual(settings.pricing.map(({ prefix }) => prefix), ["custom", "default"]);
  assert.equal(settings.pricing[0].inputPer1M, 0);
  assert.equal(settings.pricing[0].cacheReadPer1M, 0.125);
  assert.equal(settings.pricing[0].outputPer1M, 10);
  assert.equal(settings.pricing[0].label, "Test");
  assert.deepEqual(readdirSync(dataDir), ["settings.json"]);
  assert.deepEqual(loadSettings(dataDir), settings);

  writeFileSync(join(dataDir, "settings.json"), "{damaged");
  assert.deepEqual(loadSettings(dataDir), DEFAULT_SETTINGS);
  assert.deepEqual(resetSettings(dataDir), DEFAULT_SETTINGS);
  assert.deepEqual(loadSettings(dataDir), DEFAULT_SETTINGS);

  rmSync(join(dataDir, "settings.json"));
  mkdirSync(join(dataDir, "settings.json"));
  assert.throws(() => saveSettings(dataDir, input));
  assert.deepEqual(readdirSync(dataDir), ["settings.json"]);
});

test("pricing rules use the longest case-insensitive prefix and default fallback", () => {
  const pricing = normalizeSettings({ pricing: [
    { prefix: "CLAUDE", inputPer1M: 1 }, { prefix: "claude-sonnet", inputPer1M: 3 },
    { prefix: "Default", inputPer1M: 4 }, { prefix: "claude-sonnet-special", inputPer1M: 5 },
  ] }).pricing;
  assert.equal(matchPricingRule("CLAUDE-SONNET-SPECIAL-v1", pricing).inputPer1M, 5);
  assert.equal(matchPricingRule("Claude-sonnet-5", pricing).inputPer1M, 3);
  assert.equal(matchPricingRule("cLaUdE-unknown", pricing).inputPer1M, 1);
  assert.equal(matchPricingRule("no-match", pricing).inputPer1M, 4);
  assert.equal(matchPricingRule("no-match", []).prefix, "default");
});

test("legacy settings retain existing values and acquire quota and Codex defaults without rewriting the file", (t) => {
  const { dataDir } = fixture(t);
  mkdirSync(dataDir);
  const path = join(dataDir, "settings.json");
  const legacy = JSON.stringify({
    thresholds: { ...DEFAULT_SETTINGS.thresholds, warnContextTokens: 155_000 },
    pricing: [{ ...DEFAULT_SETTINGS.pricing.at(-1), inputPer1M: 7 }],
  });
  writeFileSync(path, legacy);
  const loaded = loadSettings(dataDir);
  assert.equal(loaded.thresholds.warnContextTokens, 155_000);
  assert.equal(loaded.pricing[0].inputPer1M, 7);
  assert.deepEqual(loaded.quota, { fiveHourBudgetUsd: 15, weeklyBudgetUsd: 150 });
  assert.deepEqual(loaded.codexPricing.map((rule) => [
    rule.prefix, rule.label, rule.inputPer1M, rule.cacheReadPer1M, rule.cacheWritePer1M, rule.outputPer1M,
  ]), [
    ["gpt-6.2-sol", "GPT-6.2 Sol", 0.06, 0.003, 0.075, 0.30],
    ["gpt-6.2-astra", "GPT-6.2 Astra", 0.24, 0.012, 0.30, 1.20],
    ["gpt-6.2-sol-sale", "GPT-6.2 Sol Sale", 0.032, 0.0016, 0.04, 0.16],
    ["gpt-6.2-astra-sale", "GPT-6.2 Astra Sale", 0.128, 0.0064, 0.16, 0.64],
    ["default", "Default Codex", 0.06, 0.003, 0.075, 0.30],
  ]);
  assert.equal(loaded.codexPricingSyncedAt, null);
  assert.equal(readFileSync(path, "utf8"), legacy);
});

test("quota and Codex settings normalize invalid values, and Codex pricing matches the longest case-insensitive prefix", () => {
  const settings = normalizeSettings({
    quota: { fiveHourBudgetUsd: 0, weeklyBudgetUsd: Infinity },
    codexPricing: [
      { prefix: " GPT-6.2-SOL ", label: "  Custom Sol ", inputPer1M: 0, cacheReadPer1M: -2, cacheWritePer1M: Infinity },
      { prefix: "gpt-6.2-sol-sale", outputPer1M: 1 }, { prefix: "gpt-6.2-sol", outputPer1M: 2 }, {},
    ],
    codexPricingSyncedAt: "2026-02-30T00:00:00.000Z",
  });
  assert.deepEqual(settings.quota, DEFAULT_SETTINGS.quota);
  assert.deepEqual(normalizeSettings({ quota: { fiveHourBudgetUsd: -3, weeklyBudgetUsd: 123.45 } }).quota,
    { fiveHourBudgetUsd: 15, weeklyBudgetUsd: 123.45 });
  assert.equal(settings.codexPricingSyncedAt, null);
  for (const value of ["", timestamp(0) + " invalid", "January 2, 2026", 0]) {
    assert.equal(normalizeSettings({ codexPricingSyncedAt: value }).codexPricingSyncedAt, null);
  }
  assert.equal(normalizeSettings({ codexPricingSyncedAt: timestamp(0) }).codexPricingSyncedAt, timestamp(0));
  assert.deepEqual(settings.codexPricing[0], {
    prefix: "gpt-6.2-sol", label: "Custom Sol", inputPer1M: 0,
    cacheReadPer1M: 0.003, cacheWritePer1M: 0.075, outputPer1M: 0.30,
  });
  assert.deepEqual(settings.codexPricing.map(({ prefix }) => prefix), ["gpt-6.2-sol", "gpt-6.2-sol-sale", "default"]);
  assert.equal(matchCodexPricingRule("GPT-6.2-SOL-SALE-v1", settings.codexPricing).outputPer1M, 1);
  assert.equal(matchCodexPricingRule("GPT-6.2-SOL-v1", settings.codexPricing).outputPer1M, 0.30);
  assert.equal(matchCodexPricingRule("unknown-model", [{ ...settings.codexPricing[2], outputPer1M: 10 }]).outputPer1M, 10);
  assert.equal(matchCodexPricingRule("unknown-model", []).label, "Default Codex");
});

test("bootstrap quota counts each machine-wide turn once at its effective timestamp and applies exact warning boundaries", (t) => {
  const { antigravityDir, codexDir, dataDir, dbPath, engine } = fixture(t);
  const pricing = [{
    ...DEFAULT_SETTINGS.pricing[0], inputPer1M: 1, cacheReadPer1M: 0.5, outputPer1M: 1,
  }];
  saveSettings(dataDir, { pricing, quota: { fiveHourBudgetUsd: 5, weeklyBudgetUsd: 10 } });
  const db = createDatabase(dbPath);
  insertMetadata(db, [{ id: "root" }, { id: "child", parent: "root" }]);
  db.close();
  writeTranscript(antigravityDir, "root", [
    turn(1, 2_000_000, 1_000_000, { created_at: timestamp(-5 * hour), output_tokens: 500_000 }),
    turn(2, 1_000_000, 0, { created_at: timestamp(0) }),
    turn(3, 999_000_000, 0, { created_at: timestamp(1) }),
  ], new Date(timestamp(-8 * day)));
  writeTranscript(antigravityDir, "child", [turn(1, 2_000_000, 0, { created_at: "" })], new Date(timestamp(-6 * hour)));
  writeTranscript(antigravityDir, "other", [
    turn(1, 4_000_000, 0, { created_at: timestamp(-7 * day) }),
    turn(2, 999_000_000, 0, { created_at: timestamp(-7 * day - 1) }),
  ]);
  writeRun(codexDir, "external", { startedAt: timestamp(0) }, [codexUsage(50_000_000)]);
  const quota = engine.getBootstrap({ now: EPOCH, range: "all", conversationId: "child" }).quota;
  assert.deepEqual(quota, {
    fiveHour: { windowHours: 5, budgetUsd: 5, usedUsd: 4, turnCount: 2, totalTokens: 4_500_000, percent: 0.8, warningLevel: "warn" },
    weekly: { windowHours: 168, budgetUsd: 10, usedUsd: 10, turnCount: 4, totalTokens: 10_500_000, percent: 1, warningLevel: "danger" },
  });
  saveSettings(dataDir, { pricing, quota: { fiveHourBudgetUsd: 5.01, weeklyBudgetUsd: 12.5 } });
  const second = engine.getBootstrap({ now: EPOCH, range: "7d" }).quota;
  assert.equal(second.fiveHour.warningLevel, "ok");
  assert.equal(second.fiveHour.percent, 4 / 5.01);
  assert.equal(second.weekly.warningLevel, "warn");
  assert.equal(second.weekly.percent, 0.8);
});

test("large finite pricing does not overflow before converting to USD per million tokens", (t) => {
  const { antigravityDir, dataDir, engine } = fixture(t);
  saveSettings(dataDir, { pricing: [
    { ...DEFAULT_SETTINGS.pricing[5], inputPer1M: Number.MAX_VALUE, cacheReadPer1M: 0 },
  ] });
  writeTranscript(antigravityDir, "expensive", [turn(1, 10, 20)]);
  const [priced] = detail(engine, "expensive").turns;
  assert.equal(priced.estimatedCostUsd, (10 / 1_000_000) * Number.MAX_VALUE);
  assert.equal(priced.cacheSavingsUsd, (20 / 1_000_000) * Number.MAX_VALUE);
});

test("transcript parsing skips malformed lines, computes weighted rates and pricing, and uses the last turn for warnings", (t) => {
  const { antigravityDir, engine } = fixture(t);
  const id = "log-conversation";
  writeTranscript(antigravityDir, id, [
    { type: "USER_INPUT", step_index: 1, created_at: timestamp(900), content:
      "outside\n<USER_REQUEST>\n\n  /agent  调试上下文计量\n另一行\n</USER_REQUEST>" },
    "broken-json", "null", "[]",
    turn(2, "160000.9", 100_000, { output_tokens: "100", tool_calls: [
      { name: 22, args: { query: "value" } }, { name: "long_args", args: "参".repeat(300) }, null,
    ] }),
    { type: "TOOL_RESULT", created_at: timestamp(2_900) },
    "broken-json-again",
    turn(3, 100_000, 50_000, { output_tokens: 200 }),
    turn(4, -1, "NaN", { output_tokens: -9 }),
  ]);
  const bootstrap = engine.getBootstrap({ now: EPOCH });
  assert.equal(bootstrap.initialView, "session");
  assert.equal(bootstrap.range, "7d");
  assert.deepEqual(bootstrap.meta, {
    generatedAt: EPOCH.toISOString(), totalTranscriptFiles: 1, dbAvailable: false, antigravityDir,
  });
  const session = bootstrap.activeSession;
  assert.ok(session);
  assert.equal(session.summary.title, "调试上下文计量");
  assert.equal(session.summary.lastModifiedAt, EPOCH.toISOString());
  assert.equal(session.summary.warningLevel, "ok");
  assert.equal(session.summary.contextWindow, 1_000_000);
  assert.equal(session.summary.compactionLine, 500_000);
  assert.equal(session.summary.totals.latestContextTokens, 0);
  assert.equal(session.summary.totals.peakContextTokens, 260_000);
  assert.equal(session.summary.totals.totalInputProcessed, 410_000);
  assert.equal(session.summary.totals.avgCacheHitRate, 150_000 / 410_000);
  assert.equal(session.summary.totals.steadyCacheHitRate, 50_000 / 150_000);
  assert.equal(session.summary.totals.estimatedCostUsd,
    (160_000 * 1.25 + 100_000 * 0.125 + 100 * 10) / 1_000_000 +
    (100_000 * 1.25 + 50_000 * 0.125 + 200 * 10) / 1_000_000);
  assert.equal(session.summary.totals.cacheSavingsUsd, 0.16875);
  assert.deepEqual(session.turns.map((current) => current.durationMs), [1_100, 100, 1_000]);
  assert.deepEqual(session.turns.map((current) => current.totalContextTokens), [260_000, 150_000, 0]);
  assert.equal(session.turns[0].toolCallCount, 2);
  assert.deepEqual(session.turns[0].toolCalls[0], { name: "22", argsPreview: '{"query":"value"}' });
  assert.equal(session.turns[0].toolCalls[1].argsPreview, "参".repeat(120));
  assert.equal(session.summary.totals.cacheDropCount, 1);
  assert.deepEqual(session.summary.treeTotals, session.summary.totals);
  assert.equal(session.totalTurnsOriginal, 3);
  assert.equal(session.turnsTruncated, false);
});

test("duration handles idle gaps, missing and out-of-order times; title uses only the first USER_INPUT", (t) => {
  const { antigravityDir, engine } = fixture(t);
  writeTranscript(antigravityDir, "plain-id", [
    { type: "USER_INPUT", created_at: timestamp(0), content: "\n" + "文".repeat(80) },
    turn(2, 150_000, 0, { created_at: timestamp(600_000) }),
    turn(3, 150_000, 0, { created_at: timestamp(1_200_001) }),
    turn(4, 150_000, 0, { created_at: timestamp(1_200_000) }),
    { type: "TOOL_RESULT" },
    turn(6, 150_000, 0, { created_at: timestamp(1_200_100) }),
    turn(7, 150_000, 0, { created_at: "not-a-date" }),
  ]);
  writeTranscript(antigravityDir, "empty-first-input", [
    { type: "USER_INPUT", content: "<USER_REQUEST> \n </USER_REQUEST>" },
    { type: "USER_INPUT", content: "Second input" },
    turn(2, 250_000, 0),
  ]);
  writeTranscript(antigravityDir, "command-only", [{ type: "USER_INPUT", content: "/compact" }]);
  const session = detail(engine, "plain-id");
  assert.equal(session.summary.title, "文".repeat(60));
  assert.equal(session.summary.warningLevel, "warn");
  assert.deepEqual(session.turns.map(({ durationMs }) => durationMs), [600_000, null, null, null, null]);
  const other = detail(engine, "empty-first-input");
  assert.equal(other.summary.title, "empty-fi");
  assert.equal(other.summary.warningLevel, "danger");
  assert.equal(detail(engine, "command-only").summary.title, "/compact");
});

test("compactions compare adjacent planner turns and suppress cache drops on exactly the next planner turn", (t) => {
  const { antigravityDir, engine } = fixture(t);
  const checkpoint = (step: number) => ({
    type: "CHECKPOINT", step_index: step, created_at: timestamp(step * 1_000),
    input_tokens: 1, cache_read_tokens: 2, output_tokens: 3,
  });
  writeTranscript(antigravityDir, "compact", [
    checkpoint(1),
    turn(2, 10_000, 250_000),
    checkpoint(3),
    { type: "ERROR_MESSAGE", step_index: 4, created_at: timestamp(4_000), error: "  " + "错".repeat(250) + "  " },
    checkpoint(5),
    turn(6, 30_000, 0),
    turn(7, 31_000, 0),
    checkpoint(8),
  ]);
  const session = detail(engine, "compact");
  assert.deepEqual(session.compactions.map((event) => [event.stepIndex, event.beforeContextTokens, event.afterContextTokens]),
    [[1, null, 260_000], [3, 260_000, 30_000], [5, 260_000, 30_000], [8, 31_000, null]]);
  assert.deepEqual(session.compactions[0], {
    stepIndex: 1, createdAt: timestamp(1_000), inputTokens: 1, cacheReadTokens: 2, outputTokens: 3,
    beforeContextTokens: null, afterContextTokens: 260_000,
  });
  assert.deepEqual(session.turns.map((current) => [current.afterCompaction, current.isCacheDrop, current.cacheDropHint]),
    [[true, false, null], [true, false, null], [false, true, "前缀变化或缓存过期"]]);
  assert.equal(session.summary.totals.steadyCacheHitRate, 0);
  assert.equal(session.summary.totals.compactionCount, 4);
  assert.equal(session.summary.totals.errorCount, 1);
  assert.deepEqual(session.errors, [{ stepIndex: 4, createdAt: timestamp(4_000), error: "错".repeat(240) }]);
});

test("cache drops require both context thresholds and use the contracted hint priority", (t) => {
  const { antigravityDir, dataDir, engine } = fixture(t);
  const error = { type: "ERROR_MESSAGE", error: "retry" };
  const screenshot = { tool_calls: [{ name: "capture_screenshot", args: {} }] };
  writeTranscript(antigravityDir, "drops", [
    turn(1, 20_000, 0), turn(2, 19_999, 0), turn(3, 20_000, 0), turn(4, 10_000, 10_000, screenshot),
    error, turn(5, 12_000, 8_000, { ...screenshot, model: "claude-sonnet-5" }),
    error, turn(6, 12_000, 8_000, { ...screenshot, model: "claude-sonnet-5" }),
    turn(7, 12_000, 8_000, { model: "claude-sonnet-5" }),
    turn(8, 12_000, 8_000, { model: "claude-sonnet-5" }),
  ]);
  const session = detail(engine, "drops");
  assert.deepEqual(session.turns.map((current) => current.cacheDropHint), [
    null, null, null, null, "模型切换", "前置报错重试", "上下文内容变更或缓存失效", "前缀变化或缓存过期",
  ]);
  assert.equal(session.summary.totals.cacheDropCount, 4);
  assert.equal(session.summary.contextWindow, 200_000);
  assert.equal(session.summary.compactionLine, 180_000);
  saveSettings(dataDir, { thresholds: { cacheDropHitRate: 0.4 }, pricing: [
    { ...DEFAULT_SETTINGS.pricing[5], inputPer1M: 0.01, cacheReadPer1M: 0.1 },
  ] });
  const updated = detail(engine, "drops");
  assert.equal(updated.summary.totals.cacheDropCount, 0);
  assert.equal(updated.summary.totals.cacheSavingsUsd, 0);
  assert.notEqual(updated.summary.totals.estimatedCostUsd, session.summary.totals.estimatedCostUsd);
});

test("transcript refresh sees appends, same-size rewrites, and deleted log files", (t) => {
  const { antigravityDir, engine } = fixture(t);
  const path = writeTranscript(antigravityDir, "refresh", [turn(1, 123, 0)]);
  assert.equal(detail(engine, "refresh").turns.length, 1);
  appendFileSync(path, JSON.stringify(turn(2, 456, 0)) + "\n");
  utimesSync(path, EPOCH, EPOCH);
  assert.equal(detail(engine, "refresh").turns.length, 2);
  const previous = readFileSync(path, "utf8");
  writeFileSync(path, previous.replace('"input_tokens":456', '"input_tokens":999'));
  const changed = new Date(EPOCH.getTime() + 1_000);
  utimesSync(path, changed, changed);
  assert.equal(detail(engine, "refresh").summary.totals.latestContextTokens, 999);
  rmSync(path);
  assert.equal(engine.getSessionDetail("refresh"), null);
  assert.equal(engine.getBootstrap().meta.totalTranscriptFiles, 0);
});

test("SQLite metadata builds recursive subagent totals, parent titles, and a deterministic cycle root", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  const turns = [turn(1, 9_000, 1_000), turn(2, 2_000, 18_000)];
  for (const id of ["root", "direct", "grandchild", "sibling", "loop-a", "loop-b", "orphan", "depth-is-not-parent"]) {
    writeTranscript(antigravityDir, id, [{ type: "USER_INPUT", content: "log title" }, ...turns]);
  }
  writeTranscript(antigravityDir, "grandchild", [
    turn(1, 100, 0), turn(2, 20_000, 0),
    { type: "CHECKPOINT" }, { type: "ERROR_MESSAGE", error: "failed" },
  ]);
  const db = createDatabase(dbPath);
  try {
    insertMetadata(db, [
      { id: "root", title: " DB root ", modified: "2026-01-02 03:04:05.000000+00:00", workspace: '["file:///work","file:///other"]' },
      { id: "direct", parent: "root", depth: 1, modified: timestamp(1_000) },
      { id: "grandchild", parent: "direct", depth: 2, modified: timestamp(2_000), active: 1 },
      { id: "sibling", parent: "root", depth: 1, modified: timestamp(3_000) },
      { id: "loop-a", parent: "loop-b", depth: 1 },
      { id: "loop-b", parent: "loop-a", depth: 2 },
      { id: "orphan", parent: "missing" },
      { id: "depth-is-not-parent", depth: 3 },
      { id: "db-only", title: "Metadata only", modified: timestamp(4_000), active: 1 },
    ]);
  } finally {
    db.close();
  }
  const bootstrap = engine.getBootstrap();
  assert.equal(bootstrap.meta.dbAvailable, true);
  assert.equal(bootstrap.meta.totalTranscriptFiles, 8);
  assert.equal(bootstrap.sessions.length, 9);
  assert.equal(bootstrap.activeSession?.summary.conversationId, "grandchild");
  const root = detail(engine, "root");
  assert.equal(root.summary.title, "DB root");
  assert.equal(root.summary.workspace, "file:///work");
  assert.equal(root.summary.lastModifiedAt, EPOCH.toISOString());
  assert.equal(root.summary.childCount, 3);
  assert.deepEqual(root.children.map(({ conversationId }) => conversationId), ["sibling", "grandchild", "direct"]);
  assert.equal(root.summary.totals.turnCount, 2);
  assert.equal(root.summary.treeTotals.turnCount, 8);
  assert.equal(root.summary.treeTotals.totalInputProcessed, 110_100);
  assert.equal(root.summary.treeTotals.steadyCacheHitRate, 54_000 / 80_000);
  assert.equal(root.summary.treeTotals.compactionCount, 1);
  assert.equal(root.summary.treeTotals.errorCount, 1);
  const child = detail(engine, "grandchild");
  assert.equal(child.parentTitle, "log title");
  assert.equal(child.summary.rootConversationId, "root");
  assert.equal(child.summary.nestingDepth, 2);
  assert.equal(detail(engine, "direct").parentTitle, "DB root");
  assert.equal(detail(engine, "direct").summary.childCount, 1);
  for (const id of ["loop-a", "loop-b"]) {
    const loop = detail(engine, id);
    assert.equal(loop.summary.rootConversationId, "loop-a");
    assert.equal(loop.summary.childCount, 1);
    assert.equal(loop.summary.treeTotals.turnCount, 4);
    assert.notEqual(loop.children[0].conversationId, id);
  }
  assert.equal(detail(engine, "orphan").summary.rootConversationId, "missing");
  assert.equal(detail(engine, "depth-is-not-parent").summary.parentConversationId, null);
  assert.equal(engine.getBootstrap({ conversationId: "db-only" }).activeSession?.turns.length, 0);
  assert.equal(engine.getBootstrap({ conversationId: "absent" }).activeSession, null);
});

test("active-session defaults prefer active turns, then roots with turns, then newest session", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  writeTranscript(antigravityDir, "root", [turn(1, 10, 0)]);
  writeTranscript(antigravityDir, "child", [turn(1, 10, 0)]);
  writeTranscript(antigravityDir, "empty", []);
  const db = createDatabase(dbPath);
  try {
    insertMetadata(db, [
      { id: "root", modified: timestamp(0) },
      { id: "child", modified: timestamp(1_000), parent: "root" },
      { id: "empty", modified: timestamp(2_000), active: 1 },
    ]);
    assert.equal(engine.getBootstrap().activeSession?.summary.conversationId, "root");
    db.exec("UPDATE conversation_summaries SET not_fully_idle = 1 WHERE conversation_id = 'child'");
    assert.equal(engine.getBootstrap().activeSession?.summary.conversationId, "child");
    writeTranscript(antigravityDir, "root", []);
    writeTranscript(antigravityDir, "child", []);
    assert.equal(engine.getBootstrap().activeSession?.summary.conversationId, "empty");
  } finally {
    db.close();
  }
});

test("missing, damaged, schema-mismatched and rollback-locked DBs degrade to transcript metadata", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  writeTranscript(antigravityDir, "fallback", [{ type: "USER_INPUT", content: "Fallback title" }, turn(1, 1, 0)]);
  function assertFallback() {
    const bootstrap = engine.getBootstrap();
    assert.equal(bootstrap.meta.dbAvailable, false);
    assert.equal(bootstrap.activeSession?.summary.title, "Fallback title");
    assert.equal(bootstrap.activeSession?.summary.lastModifiedAt, EPOCH.toISOString());
  }
  assertFallback();
  writeFileSync(dbPath, "malformed SQLite file");
  assertFallback();
  rmSync(dbPath);
  const wrongSchema = new DatabaseSync(dbPath);
  wrongSchema.exec("CREATE TABLE conversation_summaries (conversation_id TEXT)");
  wrongSchema.close();
  assertFallback();
  rmSync(dbPath);
  const db = createDatabase(dbPath);
  try {
    insertMetadata(db, [{ id: "fallback", title: "DB title" }]);
    db.exec("BEGIN EXCLUSIVE; UPDATE conversation_summaries SET title = 'uncommitted'");
    assertFallback();
    db.exec("ROLLBACK");
    assert.equal(engine.getBootstrap().activeSession?.summary.title, "DB title");
  } finally {
    db.close();
  }
});

test("clean and active WAL snapshots preserve source directory files and include committed WAL updates", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  writeTranscript(antigravityDir, "wal-session", [turn(1, 1, 0)]);
  const initial = createDatabase(dbPath, true);
  insertMetadata(initial, [{ id: "wal-session", title: "Checkpointed" }]);
  initial.close();

  const before = readdirSync(antigravityDir).sort();
  assert.deepEqual(before, ["brain", "conversation_summaries.db"]);
  const cleanBytes = readFileSync(dbPath);
  assert.equal(detail(engine, "wal-session").summary.title, "Checkpointed");
  assert.deepEqual(readdirSync(antigravityDir).sort(), before);
  assert.deepEqual(readFileSync(dbPath), cleanBytes);

  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("UPDATE conversation_summaries SET title = 'Committed in WAL'");
    const activeFiles = readdirSync(antigravityDir).sort();
    assert.deepEqual(activeFiles, [...before, "conversation_summaries.db-shm", "conversation_summaries.db-wal"]);
    const sourceFiles = new Map(["", "-wal", "-shm"].map((suffix) =>
      [suffix, readFileSync(dbPath + suffix)]));
    assert.equal(detail(engine, "wal-session").summary.title, "Committed in WAL");
    assert.deepEqual(readdirSync(antigravityDir).sort(), activeFiles);
    for (const [suffix, original] of sourceFiles) assert.deepEqual(readFileSync(dbPath + suffix), original);
  } finally {
    writer.close();
  }
});

test("global ranges use per-turn timestamps, local calendar dates, and per-turn model breakdowns", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  const now = new Date(2026, 0, 30, 12);
  const cutoff7 = new Date(now.getTime() - 7 * day);
  const cutoff30 = new Date(now.getTime() - 30 * day);
  const oldest = new Date(now.getTime() - 31 * day);
  const at = (d: Date, sec = 0) => new Date(d.getTime() + sec * 1_000).toISOString();
  const cases = [
    {
      id: "new-root", date: now,
      turns: [
        turn(1, 100_000, 0, { model: "claude-opus-latest", created_at: at(now, -60) }),
        turn(2, 5_000, 25_000, { created_at: at(now, -30) }),
      ],
    },
    {
      id: "new-child", date: now,
      turns: [
        turn(1, 10_000, 20_000, { created_at: at(now, -50) }),
        turn(2, 20_000, 10_000, { created_at: at(now, -20) }),
      ],
    },
    { id: "week-boundary", date: cutoff7, turns: [turn(1, 60_000, 0, { created_at: at(cutoff7) })] },
    {
      id: "month-boundary", date: cutoff30,
      turns: [
        turn(1, 100, 0, { created_at: at(cutoff30) }),
        turn(2, 100, 0, { created_at: at(cutoff30, 5) }),
      ],
    },
    { id: "old", date: oldest, turns: [turn(1, 300_000, 0, { created_at: at(oldest) })] },
  ];
  for (const item of cases) {
    writeTranscript(antigravityDir, item.id, item.turns, oldest);
  }
  const db = createDatabase(dbPath);
  try {
    insertMetadata(db, cases.map(({ id, date }) => ({
      id, modified: date.toISOString(), parent: id === "new-child" ? "new-root" : "",
    })));
  } finally {
    db.close();
  }
  const ranges: TimeRange[] = ["7d", "30d", "all"];
  const [week, month, all] = ranges.map((range) => engine.getGlobalOverview(range, { now }));
  assert.deepEqual([week.sessionCount, month.sessionCount, all.sessionCount], [3, 4, 5]);
  assert.deepEqual([week.rootSessionCount, week.subagentSessionCount], [2, 1]);
  assert.equal(week.totals.turnCount, 5);
  assert.equal(week.totals.totalInputProcessed, 250_000);
  assert.equal(week.totals.avgCacheHitRate, 55_000 / 250_000);
  assert.equal(week.totals.steadyCacheHitRate, 35_000 / 60_000);
  assert.equal(month.totals.steadyCacheHitRate, 35_000 / 60_100);
  assert.deepEqual(week.daily.map(({ date, sessionCount, turnCount }) => [date, sessionCount, turnCount]),
    [["2026-01-23", 1, 1], ["2026-01-30", 2, 4]]);
  assert.equal(week.daily[1].avgCacheHitRate, 55_000 / 190_000);
  assert.deepEqual(week.byModel.map(({ model, turnCount, peakContextTokens }) => [model, turnCount, peakContextTokens]), [
    ["claude-opus-latest", 1, 100_000], ["gemini-4-neon", 4, 60_000],
  ]);
  assert.equal(week.byModel[1].avgCacheHitRate, 55_000 / 150_000);
  assert.deepEqual(week.lowestCacheHit.map(({ conversationId }) => conversationId), ["new-child", "new-root"]);
  assert.deepEqual(month.lowestCacheHit.map(({ conversationId }) => conversationId), ["new-child", "new-root"]);
  assert.equal(all.topByPeakContext[0].conversationId, "old");
  assert.equal(all.topByCost[0].conversationId, "new-root");
  const bootstrap = engine.getBootstrap({ view: "global", range: "30d", now });
  assert.equal(bootstrap.initialView, "global");
  assert.deepEqual(bootstrap.globalOverview, month);
});

test("cross-day sessions bucket costs and turns into their actual turn dates instead of lastModifiedAt", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  const now = new Date(2026, 1, 10, 12);
  const lastMonth = new Date(2026, 0, 5, 12);
  writeTranscript(antigravityDir, "cross-day", [
    turn(1, 1_000_000, 0, { created_at: lastMonth.toISOString(), model: "claude-opus-latest" }),
    turn(2, 100_000, 0, { created_at: now.toISOString(), model: "gemini-4-neon" }),
  ], now);
  const db = createDatabase(dbPath);
  try {
    insertMetadata(db, [{ id: "cross-day", title: "Cross Day", modified: now.toISOString() }]);
  } finally {
    db.close();
  }
  const week = engine.getGlobalOverview("7d", { now });
  assert.equal(week.sessionCount, 1);
  assert.equal(week.totals.turnCount, 1);
  assert.equal(week.totals.inputTokens, 100_000);
  assert.equal(week.totals.estimatedCostUsd, 0.125);
  assert.deepEqual(week.daily.map((d) => [d.date, d.turnCount, d.estimatedCostUsd]), [
    ["2026-02-10", 1, 0.125],
  ]);
  const all = engine.getGlobalOverview("all", { now });
  assert.equal(all.totals.turnCount, 2);
  assert.deepEqual(all.daily.map((d) => [d.date, d.sessionCount, d.turnCount, d.estimatedCostUsd]), [
    ["2026-01-05", 1, 1, 15],
    ["2026-02-10", 1, 1, 0.125],
  ]);
  // Scoped ranking treeTotals must match scoped totals when there are no subagents.
  assert.equal(week.topByCost[0].totals.estimatedCostUsd, 0.125);
  assert.equal(week.topByCost[0].treeTotals.estimatedCostUsd, 0.125);
});

test("numeric timestamps preserve real turn dates and standalone error events count in range", (t) => {
  const { antigravityDir, dbPath, engine } = fixture(t);
  const now = new Date(2026, 11, 7, 12);
  const oldUnixSec = Math.floor(new Date(2026, 10, 1, 12).getTime() / 1000);
  writeTranscript(antigravityDir, "numeric-ts", [
    turn(1, 1_000_000, 0, { created_at: oldUnixSec, model: "gemini-4-neon" }),
    { type: "ERROR_MESSAGE", step_index: 2, created_at: now.getTime(), error: "transient EOF" },
  ], now);
  writeTranscript(antigravityDir, "err-only", [
    { type: "ERROR_MESSAGE", step_index: 1, created_at: now.toISOString(), error: "startup failure" },
  ], now);
  const db = createDatabase(dbPath);
  try {
    insertMetadata(db, [
      { id: "numeric-ts", title: "Numeric TS", modified: now.toISOString() },
      { id: "err-only", title: "Error Only", modified: now.toISOString() },
    ]);
  } finally {
    db.close();
  }
  const week = engine.getGlobalOverview("7d", { now });
  assert.equal(week.totals.turnCount, 0);
  assert.equal(week.totals.estimatedCostUsd, 0);
  assert.equal(week.totals.errorCount, 2);
  const all = engine.getGlobalOverview("all", { now });
  assert.equal(all.totals.turnCount, 1);
  assert.equal(all.totals.estimatedCostUsd, 1.25);
  assert.equal(all.daily[0].date, "2026-11-01");
  assert.equal(all.daily[0].estimatedCostUsd, 1.25);
});

test("external usage separates Codex cache tokens and charges the sale rate while DSH counts steps at zero cost", (t) => {
  const { codexDir, dshDir, engine } = fixture(t);
  assert.equal(engine.getGlobalOverview("all").externalCosts.codex.runCount, 0);
  const { metaPath, eventPath } = writeRun(codexDir, "priced", { model: "GPT-6.2-ASTRA-SALE-v2", startedAt: EPOCH.getTime() }, [
    "{broken",
    { ...codexUsage(999_999), type: "turn.started" },
    { type: "turn.completed" },
    codexUsage("1000000", 250_000, 100_000, 50_000),
    codexUsage(100, 300, -3, -10),
  ]);
  const originalFiles = [readFileSync(metaPath), readFileSync(eventPath)];
  writeRun(dshDir, "steps", { model: "WorkBuddy", startedAt: timestamp(0) }, [
    "{broken", dshUsage({ inputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 3, totalTokens: 22 }),
    dshUsage({ inputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 4 }),
    dshUsage({ totalTokens: 0, inputTokens: 1 }),
    { ...dshUsage({ totalTokens: 99 }), phase: "step_start" },
    { ...dshUsage({ totalTokens: 88 }), type: "turn.completed" },
  ]);
  writeRun(dshDir, "no-usage-yet", { model: "WorkBuddy", startedAt: timestamp(0) });
  const { codex, dsh, totalEstimatedCostUsd } = engine.getGlobalOverview("7d", { now: EPOCH }).externalCosts;
  const { estimatedCostUsd, cacheSavingsUsd, ...tokens } = codex;
  assert.deepEqual(tokens, {
    runCount: 1, inputTokens: 750_000, cacheReadTokens: 250_300, cacheWriteTokens: 100_000,
    outputTokens: 50_000, totalTokens: 1_050_100, models: ["GPT-6.2-ASTRA-SALE-v2"],
    unpricedLegacyRuns: 0, unpricedLegacyTokens: 0, totalCredits: 0,
  });
  assert.ok(Math.abs(estimatedCostUsd - 0.14560192) < 1e-12);
  assert.ok(Math.abs(cacheSavingsUsd - 0.03043648) < 1e-12);
  assert.equal(totalEstimatedCostUsd, estimatedCostUsd);
  assert.deepEqual(dsh, {
    runCount: 2, inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 7,
    totalTokens: 34, estimatedCostUsd: 0, cacheSavingsUsd: 0, models: ["WorkBuddy"],
    unpricedLegacyRuns: 0, unpricedLegacyTokens: 0, totalCredits: 0,
  });
  assert.deepEqual([readFileSync(metaPath), readFileSync(eventPath)], originalFiles);
  assert.deepEqual(readdirSync(join(codexDir, "runs")).sort(), ["priced.events.jsonl", "priced.meta.json"]);
});

test("external scans refresh appended usage, same-size inode changes, metadata edits and removed runs", (t) => {
  const { codexDir, dataDir, engine } = fixture(t);
  const { metaPath, eventPath } = writeRun(codexDir, "changing", { model: "gpt-6.2-sol", startedAt: timestamp(0) }, [
    codexUsage(1),
  ]);
  const stats = () => engine.getGlobalOverview("7d", { now: EPOCH }).externalCosts.codex;
  assert.equal(stats().totalTokens, 1);
  appendFileSync(eventPath, JSON.stringify(codexUsage(2)) + "\n");
  assert.equal(stats().totalTokens, 3);
  utimesSync(eventPath, EPOCH, EPOCH);
  assert.equal(stats().totalTokens, 3);
  const replacement = eventPath + ".replacement";
  writeFileSync(replacement, [codexUsage(5), codexUsage(6)].map((usage) => JSON.stringify(usage)).join("\n") + "\n");
  utimesSync(replacement, EPOCH, EPOCH);
  renameSync(replacement, eventPath);
  assert.equal(stats().totalTokens, 11);
  const before = stats().estimatedCostUsd;
  saveSettings(dataDir, {
    codexPricing: [{ ...DEFAULT_SETTINGS.codexPricing[0], inputPer1M: 0.12 }],
  });
  assert.equal(stats().estimatedCostUsd, before * 2);
  writeFileSync(metaPath, JSON.stringify({ model: "gpt-6.2-astra", startedAt: timestamp(1) }));
  assert.equal(stats().runCount, 0);
  writeFileSync(metaPath, "{broken");
  assert.equal(stats().totalTokens, 11);
  rmSync(eventPath);
  assert.equal(stats().runCount, 0);
  rmSync(metaPath);
  assert.equal(engine.getGlobalOverview("all").externalCosts.codex.runCount, 0);
});

test("legacy root *.log files are parsed and deduplicated against runs/*.meta.json logPath", (t) => {
  const { antigravityDir, codexDir, dshDir, engine } = fixture(t);
  const now = new Date(2026, 11, 7, 19, 0, 0);
  const dupCodexLog = join(codexDir, "20261207-185000-work.log");
  const legacyCodexLog = join(codexDir, "20261207-183000-review.log");
  const dupDshLog = join(dshDir, "20261207-185500-work.log");
  const legacyDshLog = join(dshDir, "20261207-184000-review.log");
  const legacyCodexStart = new Date(2026, 11, 7, 18, 30, 0).toISOString();
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(dshDir, { recursive: true });

  writeFileSync(dupCodexLog, "2026-12-07T10:50:00Z WARN ...\ntokens used\n999,999\n");
  writeRun(codexDir, "covered-codex", { model: "gpt-6.2-sol", startedAt: now.getTime(), logPath: dupCodexLog }, [
    codexUsage(100_000, 80_000, 0, 2_000),
  ]);
  writeFileSync(legacyCodexLog, `${legacyCodexStart} INFO start\ntokens used\n154,250\n`);
  writeFileSync(join(codexDir, "unmatched.log"), `${legacyCodexStart} INFO start\ntokens used\n900\n`);

  writeFileSync(dupDshLog, JSON.stringify(dshUsage({ inputTokens: 999, outputTokens: 999, totalTokens: 1998 })) + "\n");
  writeRun(dshDir, "covered-dsh", { model: "deepseek-v4-pro", startedAt: now.getTime(), logPath: dupDshLog }, [
    dshUsage({ inputTokens: 100, cacheReadTokens: 200, outputTokens: 50, totalTokens: 350 }),
  ]);
  writeFileSync(
    legacyDshLog,
    "=== STDERR ===\nlog line\n=== STDOUT (JSONL) ===\n" +
      JSON.stringify(dshUsage({ inputTokens: 500, cacheReadTokens: 4_000, outputTokens: 100, totalTokens: 4_600 })) + "\n",
  );
  writeTranscript(antigravityDir, "legacy", [{
    type: "SYSTEM_MESSAGE",
    content: [dupCodexLog, legacyCodexLog, legacyDshLog].map((logPath) => `过程日志: ${logPath}`).join("\n"),
  }]);

  const ext = engine.getGlobalOverview("7d", { now }).externalCosts;
  assert.equal(ext.codex.runCount, 3);
  assert.equal(ext.codex.unpricedLegacyRuns, 2);
  assert.equal(ext.codex.unpricedLegacyTokens, 154_250 + 900);
  assert.equal(ext.codex.totalTokens, 102_000 + 154_250 + 900);
  assert.equal(ext.dsh.runCount, 2);
  assert.equal(ext.dsh.totalTokens, 350 + 4_600);
  assert.equal(ext.dsh.estimatedCostUsd, 0);
  const session = detail(engine, "legacy").externalCosts;
  assert.equal(session.codex.runCount, 2);
  assert.equal(session.codex.unpricedLegacyRuns, 1);
  assert.equal(session.codex.unpricedLegacyTokens, 154_250);
  assert.equal(session.dsh.runCount, 1);
  assert.deepEqual(session.runs?.map(({ runId, tool, mode, status, matchSource, unpricedLegacy }) =>
    [runId, tool, mode, status, matchSource, unpricedLegacy]), [
    ["covered-codex", "codex", "", "completed", "transcript", false],
    ["legacy:20261207-184000-review", "dsh", "review", "completed", "transcript", false],
    ["legacy:20261207-183000-review", "codex", "review", "completed", "transcript", true],
  ]);
  const legacyCodex = session.runs?.find(({ unpricedLegacy }) => unpricedLegacy);
  assert.equal(legacyCodex?.estimatedCostUsd, 0);
  assert.equal(legacyCodex?.startedAt, legacyCodexStart);
  assert.equal(legacyCodex?.promptPreview, "");
});

test("MCP server protects default real tool dirs even when overridden and returns fresh quota on detail/overview switches", async (t) => {
  const { antigravityDir, dataDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  assert.throws(
    () => createContextMonitorServer({
      antigravityDir, codexDir, dshDir, workbuddyDir,
      dataDir: join(homedir(), ".ask-codex"),
      loadHtml: () => "<html/>",
    }),
    /must be outside/,
  );
  assert.throws(
    () => createContextMonitorServer({
      antigravityDir, codexDir, dshDir, workbuddyDir,
      dataDir: join(homedir(), ".ask-dsh"),
      loadHtml: () => "<html/>",
    }),
    /must be outside/,
  );

  const now = new Date();
  writeTranscript(antigravityDir, "sync-test", [turn(1, 50_000, 0, { created_at: now.toISOString() })], now);
  const server = createContextMonitorServer({ antigravityDir, dataDir, codexDir, dshDir, workbuddyDir, loadHtml: () => "<html/>" });
  const client = new Client({ name: "snap-client", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);

  writeRun(codexDir, "fresh-run", { model: "gpt-6.2-sol", startedAt: now.getTime(), agyConversationId: "sync-test" }, [
    codexUsage(200_000, 100_000, 0, 5_000),
  ]);
  const sessRes = await client.callTool({ name: "ctx_get_session_detail", arguments: { conversationId: "sync-test" } });
  const sessSc = sessRes.structuredContent as {
    session: SessionDetail | null;
    quota: { fiveHour: { turnCount: number } };
    externalRecent7d: { codex: { runCount: number } };
  };
  assert.equal(sessSc.quota.fiveHour.turnCount, 1);
  assert.equal(sessSc.externalRecent7d.codex.runCount, 1);
  assert.equal(sessSc.session?.externalCosts.codex.runCount, 1);

  const ovRes = await client.callTool({ name: "ctx_get_global_overview", arguments: { range: "30d" } });
  const ovSc = ovRes.structuredContent as {
    quota: { fiveHour: { turnCount: number } };
    externalRecent7d: { codex: { runCount: number } };
  };
  assert.equal(ovSc.quota.fiveHour.turnCount, 1);
  assert.equal(ovSc.externalRecent7d.codex.runCount, 1);
});

test("external timestamps support start, end, and file mtime fallbacks across global ranges", (t) => {
  const { antigravityDir, codexDir, dshDir, engine } = fixture(t);
  writeTranscript(antigravityDir, "bound", [turn(1, 1, 0)]);
  const agyConversationId = "bound";
  writeRun(codexDir, "before-session", { model: "before", startedAt: timestamp(-3 * hour - 60_001) }, []);
  writeRun(codexDir, "lower-bound", {
    model: "start", startedAt: timestamp(-3 * hour - 60_000), endedAt: timestamp(1000), agyConversationId,
  }, []);
  writeRun(codexDir, "compaction-bound", { model: "compaction", startedAt: timestamp(-2 * hour - 60_000) }, []);
  writeRun(codexDir, "end-fallback", {
    model: "end", startedAt: "invalid", endedAt: EPOCH.getTime() - 29 * 60_000, agyConversationId,
  }, []);
  writeRun(codexDir, "event-mtime", { model: "now", agyConversationId }, [], EPOCH);
  writeRun(dshDir, "meta-mtime", { model: "grace", agyConversationId }, undefined, new Date(timestamp(60_000)));
  writeRun(dshDir, "after-upper-bound", { model: "too-late", startedAt: timestamp(60_001) }, []);
  writeRun(codexDir, "weekly-edge", { model: "weekly", startedAt: timestamp(-7 * day) }, []);
  const { metaPath } = writeRun(codexDir, "monthly-edge", {
    model: "monthly", agyConversationId,
  }, [], new Date(timestamp(-30 * day)));
  utimesSync(metaPath, EPOCH, EPOCH);
  writeRun(dshDir, "too-old", { model: "all", startedAt: timestamp(-30 * day - 1) }, []);

  const active = engine.getBootstrap({ now: EPOCH, conversationId: "bound", range: "all" });
  assert.deepEqual(active.activeSession?.externalCosts.codex.models, ["end", "monthly", "now", "start"]);
  assert.deepEqual(active.activeSession?.externalCosts.dsh.models, ["grace"]);
  assert.deepEqual(active.activeSession?.externalCosts.runs?.map(({ startedAt }) => startedAt), [
    timestamp(60_000), timestamp(0), timestamp(-29 * 60_000), timestamp(-3 * hour - 60_000), timestamp(-30 * day),
  ]);
  const weekly = engine.getGlobalOverview("7d", { now: EPOCH }).externalCosts;
  assert.deepEqual(weekly.codex.models, ["before", "compaction", "end", "now", "start", "weekly"]);
  assert.equal(weekly.dsh.runCount, 0);
  const monthly = engine.getGlobalOverview("30d", { now: EPOCH }).externalCosts;
  assert.deepEqual(monthly.codex.models, ["before", "compaction", "end", "monthly", "now", "start", "weekly"]);
  assert.equal(monthly.dsh.runCount, 0);
  assert.deepEqual(active.globalOverview.externalCosts.dsh.models, ["all", "grace", "too-late"]);
  assert.deepEqual(active.externalRecent7d, weekly);
  for (const costs of [weekly, monthly, active.globalOverview.externalCosts, active.externalRecent7d]) {
    assert.equal(Object.hasOwn(costs, "runs"), false);
  }
});

test("env binds concurrent external runs to their conversation and overrides historical mentions", (t) => {
  const { antigravityDir, codexDir, dshDir, engine } = fixture(t);
  const otherLog = join(dshDir, "other.log");
  writeTranscript(antigravityDir, "first", [
    turn(1, 1, 0, { created_at: timestamp(0) }),
    { type: "SYSTEM_MESSAGE", content: `过程日志: ${otherLog}` },
  ]);
  writeTranscript(antigravityDir, "second", [turn(1, 1, 0, { created_at: timestamp(0) })]);
  writeRun(codexDir, "z-on-disk", {
    runId: "a-run", agyConversationId: " first\n", startedAt: timestamp(0), mode: "review",
    model: "gpt-6.2-astra-sale-v2", status: "running", prompt: " \t Review\n\n this  " + "字".repeat(180) + " ",
  }, [codexUsage(1_000_000, 250_000, 100_000, 50_000)]);
  writeRun(dshDir, "b-run", { agyConversationId: "first", startedAt: timestamp(0) }, [
    dshUsage({ inputTokens: 3, outputTokens: 2, totalTokens: 5 }),
  ]);
  writeRun(dshDir, "other-run", { agyConversationId: "second", startedAt: timestamp(0), logPath: otherLog });
  writeRun(codexDir, "terminal", { agyConversationId: "  ", agyRootConversationId: 123, startedAt: timestamp(0) });

  const { session, externalRecent7d } = engine.getSessionSnapshot("first", { now: EPOCH });
  assert.ok(session);
  const first = session.externalCosts;
  assert.equal(first.codex.runCount, 1);
  assert.equal(first.dsh.runCount, 1);
  assert.equal(first.totalEstimatedCostUsd, first.codex.estimatedCostUsd);
  assert.ok(first.runs);
  assert.deepEqual(first.runs.map(({ runId }) => runId), ["a-run", "b-run"]);
  const [codex, dsh] = first.runs;
  assert.deepEqual(codex, {
    runId: "a-run", tool: "codex", timestamp: EPOCH.getTime(), startedAt: timestamp(0),
    mode: "review", model: "gpt-6.2-astra-sale-v2", status: "running",
    inputTokens: 750_000, cacheReadTokens: 250_000, cacheWriteTokens: 100_000, outputTokens: 50_000,
    totalTokens: 1_050_000, estimatedCostUsd: first.codex.estimatedCostUsd, cacheSavingsUsd: first.codex.cacheSavingsUsd,
    promptPreview: "Review this " + "字".repeat(148), unpricedLegacy: false,
    matchSource: "env", fromSubagent: false, sourceConversationId: "first",
  });
  assert.ok(Math.abs(codex.estimatedCostUsd - 0.1456) < 1e-12);
  assert.ok(Math.abs(codex.cacheSavingsUsd - 0.0304) < 1e-12);
  assert.equal(dsh.tool, "dsh");
  assert.equal(dsh.estimatedCostUsd, 0);
  assert.equal(dsh.cacheSavingsUsd, 0);
  assert.equal(dsh.status, "completed");
  assert.equal(dsh.mode, "");
  assert.equal(dsh.promptPreview, "");
  const second = detail(engine, "second").externalCosts;
  assert.equal(second.codex.runCount, 0);
  assert.equal(second.dsh.runCount, 1);
  assert.deepEqual(second.runs?.map(({ runId }) => runId), ["other-run"]);
  assert.equal(externalRecent7d.codex.runCount, 2);
  assert.equal(externalRecent7d.dsh.runCount, 2);
  assert.equal(Object.hasOwn(externalRecent7d, "runs"), false);
  assert.deepEqual(engine.getGlobalOverview("all").externalCosts, externalRecent7d);
});

test("historical lookup accepts canonical paths in command output and system messages", (t) => {
  const { antigravityDir, codexDir, dshDir, engine } = fixture(t);
  const log = (id: string) => join(codexDir, id + ".log");
  const spacedDir = join(codexDir, "Casey's Run Logs");
  mkdirSync(spacedDir, { recursive: true });
  const spacedLog = join(spacedDir, "has space.log");
  for (const id of [
    "output", "system", "user", "planner", "checkpoint", "error", "source", "source-marker", "inline",
    "before-marker", "heredoc-preview", "backup",
  ]) {
    writeRun(codexDir, id, {
      startedAt: timestamp(-30 * day), logPath: log(id), agyConversationId: "  ", agyRootConversationId: "",
    });
  }
  writeRun(codexDir, "spaced", {
    startedAt: timestamp(-30 * day), logPath: spacedLog, agyConversationId: "  ", agyRootConversationId: "",
  });
  const failedDshLog = join(dshDir, "exited.log");
  writeRun(dshDir, "exited", { startedAt: timestamp(-30 * day), logPath: failedDshLog });
  const aliasDir = join(antigravityDir, "log-alias");
  symlinkSync(codexDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
  writeTranscript(antigravityDir, "history", [
    { type: "GENERIC", content: `Created At: earlier\r\nCommand output:\r\n  过程日志: ${join(aliasDir, "output.log")}\r\n过程日志: ${log("output")}` },
    { type: "GENERIC", content: `Command exited with code 1\nDeepSeek 运行失败, 日志: ${failedDshLog}` },
    { type: "GENERIC", content: `Command output:\n过程日志: ${spacedLog}  \n` },
    { type: "GENERIC", content: `过程日志: ${log("before-marker")}\nCommand exited with code 0.\n` },
    { type: "GENERIC", content: `Command: cat <<'EOF'\nCommand output:\n过程日志: ${log("heredoc-preview")}\nEOF\nCommand exited with code 0.\n\nCommand output:\nOK\n` },
    { type: "GENERIC", content: `Command output:\n过程日志: ${log("backup")}.bak\n` },
    { type: "SYSTEM_MESSAGE", content: `Codex 运行失败, 日志: ${log("system")}` },
    { type: "USER_INPUT", content: `Command output:\n过程日志: ${log("user")}` },
    turn(1, 1, 0, { content: `Command output:\n过程日志: ${log("planner")}` }),
    { type: "CHECKPOINT", content: `过程日志: ${log("checkpoint")}` },
    { type: "ERROR_MESSAGE", content: `过程日志: ${log("error")}` },
    { type: "GENERIC", content: `read_file output\n过程日志: ${log("source")}` },
    { type: "GENERIC", content: `Created At: earlier\nShowing lines 1-3 of 3\nCommand output:\n过程日志: ${log("source-marker")}` },
    { type: "SYSTEM_MESSAGE", content: `Inline reference to 过程日志: ${log("inline")}` },
  ]);
  const costs = detail(engine, "history").externalCosts;
  assert.equal(costs.codex.runCount, 3);
  assert.equal(costs.dsh.runCount, 1);
  assert.deepEqual(costs.runs?.map(({ runId, matchSource, sourceConversationId, fromSubagent }) =>
    [runId, matchSource, sourceConversationId, fromSubagent]), [
    ["exited", "transcript", "history", false],
    ["output", "transcript", "history", false],
    ["spaced", "transcript", "history", false],
    ["system", "transcript", "history", false],
  ]);
  assert.equal(engine.getGlobalOverview("all").externalCosts.codex.runCount, 13);
});

test("competing log references use inclusive turn bounds, activity distance, and conversation ID", (t) => {
  const { antigravityDir, codexDir, engine } = fixture(t);
  const boundaryLog = join(codexDir, "boundary.log");
  const distanceLog = join(codexDir, "distance.log");
  const reference = (logPath: string) => ({ type: "SYSTEM_MESSAGE", content: `过程日志: ${logPath}` });
  writeTranscript(antigravityDir, "turns", [
    reference(boundaryLog),
    turn(1, 1, 0, { created_at: timestamp(10_000) }),
    turn(2, 1, 0, { created_at: timestamp(-10_000) }),
  ]);
  writeTranscript(antigravityDir, "mtime-earlier", [reference(boundaryLog)], new Date(timestamp(-310_000)));
  writeTranscript(antigravityDir, "mtime-later", [reference(boundaryLog)], new Date(timestamp(310_000)));
  writeTranscript(antigravityDir, "z-activity", [reference(distanceLog), turn(1, 1, 0, { created_at: timestamp(-2_000) })]);
  writeTranscript(antigravityDir, "a-activity", [reference(distanceLog), turn(1, 1, 0, { created_at: timestamp(2_000) })]);
  for (const [id, offset, logPath] of [
    ["before", -310_001, boundaryLog], ["lower-edge", -310_000, boundaryLog],
    ["upper-edge", 310_000, boundaryLog], ["after", 310_001, boundaryLog],
    ["closest", -1_000, distanceLog], ["tie", 0, distanceLog], ["outside", hour, distanceLog],
  ] as const) {
    writeRun(codexDir, id, { logPath, startedAt: timestamp(offset) });
  }
  const runIds = (id: string) => detail(engine, id).externalCosts.runs?.map(({ runId }) => runId);
  assert.deepEqual(runIds("turns"), ["upper-edge", "lower-edge"]);
  assert.deepEqual(runIds("mtime-earlier"), ["before"]);
  assert.deepEqual(runIds("mtime-later"), ["after"]);
  assert.deepEqual(runIds("z-activity"), ["closest"]);
  assert.deepEqual(runIds("a-activity"), ["outside", "tie"]);
});

test("session trees aggregate descendants while env root bindings work without the database", (t) => {
  const { antigravityDir, codexDir, dshDir, dbPath, engine } = fixture(t);
  for (const id of ["root", "child", "sibling"]) writeTranscript(antigravityDir, id, [turn(1, 1, 0)]);
  const grandchildLog = join(dshDir, "grandchild.log");
  writeTranscript(antigravityDir, "grandchild", [{ type: "SYSTEM_MESSAGE", content: `过程日志: ${grandchildLog}` }]);
  const db = createDatabase(dbPath);
  insertMetadata(db, [
    { id: "root" }, { id: "child", parent: "root", depth: 1 },
    { id: "sibling", parent: "root", depth: 1 }, { id: "grandchild", parent: "child", depth: 2 },
  ]);
  db.close();
  writeRun(codexDir, "root", { agyConversationId: "root", agyRootConversationId: "root" });
  writeRun(codexDir, "root-only", { agyConversationId: " ", agyRootConversationId: " root\n" });
  writeRun(codexDir, "child", { agyConversationId: "child", agyRootConversationId: "root" });
  writeRun(codexDir, "sibling", { agyConversationId: "sibling" });
  writeRun(codexDir, "orphan", { agyConversationId: "missing-child", agyRootConversationId: "root" });
  writeRun(codexDir, "grandchild-env", { agyConversationId: "grandchild", agyRootConversationId: "root" });
  writeRun(dshDir, "grandchild", { logPath: grandchildLog });
  const runs = (id: string) => detail(engine, id).externalCosts.runs?.map(
    ({ runId, sourceConversationId, fromSubagent, matchSource }) => [runId, sourceConversationId, fromSubagent, matchSource],
  );
  assert.deepEqual(runs("root"), [
    ["child", "child", true, "env"],
    ["grandchild", "grandchild", true, "transcript"],
    ["grandchild-env", "grandchild", true, "env"],
    ["orphan", "missing-child", true, "env"],
    ["root", "root", false, "env"],
    ["root-only", "root", false, "env"],
    ["sibling", "sibling", true, "env"],
  ]);
  assert.deepEqual(runs("child"), [
    ["child", "child", false, "env"],
  ]);
  assert.deepEqual(runs("sibling"), [["sibling", "sibling", false, "env"]]);
  assert.deepEqual(runs("grandchild"), [
    ["grandchild", "grandchild", false, "transcript"],
    ["grandchild-env", "grandchild", false, "env"],
  ]);

  rmSync(dbPath);
  assert.equal(engine.getBootstrap().meta.dbAvailable, false);
  assert.deepEqual(runs("root"), [
    ["child", "child", true, "env"],
    ["grandchild-env", "grandchild", true, "env"],
    ["orphan", "missing-child", true, "env"],
    ["root", "root", false, "env"],
    ["root-only", "root", false, "env"],
  ]);
  assert.deepEqual(runs("child"), [["child", "child", false, "env"]]);
});

test("read-only path guard catches ..cache subfolders, runtime symlink swaps, and oversized settings", (t) => {
  const { antigravityDir, dataDir, codexDir } = fixture(t);
  assert.equal(isInsideDirectory(join(antigravityDir, "..cache"), antigravityDir), true);
  assert.equal(isInsideDirectory(dataDir, antigravityDir), false);

  // Oversized settings must be rejected before write and safely fall back on load.
  const hugePricing = Array.from({ length: 1_200 }, (_, i) => ({
    prefix: `custom-model-${i}-${"x".repeat(60)}`,
    label: `Custom ${i}`,
    inputPer1M: 1, cacheReadPer1M: 0.1, outputPer1M: 5, contextWindow: 200_000, compactionLine: 180_000,
  }));
  assert.throws(
    () => saveSettings(dataDir, { ...DEFAULT_SETTINGS, pricing: hugePricing }, antigravityDir),
    /exceeds maximum allowed limit/,
  );
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "settings.json"), " ".repeat(MAX_SETTINGS_BYTES + 10));
  assert.deepEqual(loadSettings(dataDir), DEFAULT_SETTINGS);

  // Runtime symlink pointing into antigravityDir must be blocked on save.
  const symlinkDir = join(dirname(dataDir), "swapped-data-dir");
  const innerTarget = join(antigravityDir, "inner-target");
  mkdirSync(innerTarget, { recursive: true });
  symlinkSync(innerTarget, symlinkDir, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => saveSettings(symlinkDir, DEFAULT_SETTINGS, antigravityDir),
    /outside Antigravity data directory/,
  );
  assert.deepEqual(readdirSync(innerTarget), []);

  const externalSymlink = join(dirname(dataDir), "swapped-external-dir");
  mkdirSync(codexDir);
  symlinkSync(codexDir, externalSymlink, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => saveSettings(externalSymlink, DEFAULT_SETTINGS, antigravityDir, codexDir),
    /outside ask-codex and ask-dsh data directories/,
  );
  assert.deepEqual(readdirSync(codexDir), []);
});

test("each global ranking is ordered and capped at 15 sessions", (t) => {
  const { antigravityDir, engine } = fixture(t);
  for (let index = 0; index < 17; index++) {
    writeTranscript(antigravityDir, "rank-" + index, [
      turn(1, 30_000 + index * 1_000, 0),
      turn(2, 30_000 - index * 1_000, index * 1_000),
    ]);
  }
  const overview = engine.getGlobalOverview("all");
  assert.equal(overview.topByPeakContext.length, 15);
  assert.equal(overview.lowestCacheHit.length, 15);
  assert.equal(overview.topByCost.length, 15);
  assert.equal(overview.topByPeakContext[0].conversationId, "rank-16");
  assert.deepEqual(overview.lowestCacheHit.map(({ conversationId }) => conversationId),
    Array.from({ length: 15 }, (_, index) => "rank-" + index));
  assert.ok(overview.topByCost.every(({ totals }, index, list) =>
    index === 0 || totals.estimatedCostUsd <= list[index - 1].totals.estimatedCostUsd));
});

test("UTF-8 payload guard retains the newest turns and leaves full aggregates and the original object untouched", (t) => {
  const { antigravityDir, engine } = fixture(t);
  const calls = Array.from({ length: 3 }, () => ({ name: "read_file", args: "读".repeat(120) }));
  const count = 850;
  writeTranscript(antigravityDir, "large", Array.from(
    { length: count }, (_, index) => turn(index, 1, 0, { tool_calls: calls }),
  ));
  const payload = engine.getBootstrap();
  assert.ok(bytes(payload) > 850_000);
  const fitted = fitPayloadUnderLimit(payload);
  assert.ok(bytes(fitted) < 820_000);
  assert.ok(bytes({ content: [], structuredContent: fitted }) < 850_000);
  assert.ok(fitted.activeSession);
  assert.ok(payload.activeSession);
  assert.ok(fitted.activeSession.turns.length > 1 && fitted.activeSession.turns.length < count);
  assert.equal(fitted.activeSession.turnsTruncated, true);
  assert.equal(fitted.activeSession.totalTurnsOriginal, count);
  assert.deepEqual(fitted.activeSession.turns, payload.activeSession.turns.slice(-fitted.activeSession.turns.length));
  assert.deepEqual(fitted.activeSession.summary.totals, payload.activeSession.summary.totals);
  assert.equal(payload.activeSession.turns.length, count);
  assert.equal(payload.activeSession.turnsTruncated, false);
  const alreadyFit = fitPayloadUnderLimit(fitted);
  assert.equal(alreadyFit, fitted);
  const smaller = fitPayloadUnderLimit(fitted, 10_000);
  assert.equal(smaller.activeSession?.totalTurnsOriginal, count);
  assert.ok(bytes(smaller) < 10_000);
});

test("payload guard shrinks errors and tool previews when the newest turn by itself would exceed the budget", (t) => {
  const { antigravityDir, engine } = fixture(t);
  writeTranscript(antigravityDir, "noisy", [
    ...Array.from({ length: 20 }, (_, index) => ({ type: "ERROR_MESSAGE", step_index: index, error: "错".repeat(240) })),
    turn(21, 20_000, 0, {
      tool_calls: Array.from({ length: 25 }, () => ({ name: "read_file", args: "参".repeat(120) })),
    }),
  ]);
  const session = detail(engine, "noisy");
  const wrapped = { session, generatedAt: timestamp(0) };
  const fitted = fitPayloadUnderLimit(wrapped, 4_000);
  assert.ok(bytes(fitted) < 4_000);
  assert.equal(fitted.session.errors.length, 0);
  assert.equal(fitted.session.turns.length, 1);
  assert.equal(fitted.session.turnsTruncated, false);
  assert.equal(fitted.session.turns[0].toolCallCount, 25);
  assert.equal(fitted.session.turns[0].toolCalls.length, 25);
  assert.ok(fitted.session.turns[0].toolCalls.every((call) => call.argsPreview === ""));
  assert.equal(fitted.session.summary.totals.errorCount, 20);
  assert.equal(wrapped.session.errors.length, 20);
});

test("payload guard fits external model lists while retaining run and cost totals", (t) => {
  const overview = fixture(t).engine.getGlobalOverview("all");
  const codex = overview.externalCosts.codex;
  codex.models = Array.from({ length: 30 }, (_, i) => `${i}-${"模".repeat(500)}`);
  codex.runCount = 30;
  codex.estimatedCostUsd = 42;
  overview.externalCosts.totalEstimatedCostUsd = 42;
  const { externalCosts } = fitPayloadUnderLimit(overview, 4_000);
  assert.ok(bytes(externalCosts) < 4_000);
  assert.ok(externalCosts.codex.models.length < 30);
  assert.equal(externalCosts.codex.runCount, 30);
  assert.equal(externalCosts.totalEstimatedCostUsd, 42);
  assert.equal(codex.models.length, 30);
});

test("payload guard clears external prompts before keeping only the newest runs", (t) => {
  const { antigravityDir, codexDir, engine } = fixture(t);
  const conversationId = "many-runs";
  const count = 14;
  writeTranscript(antigravityDir, conversationId, [turn(1, 1, 0), turn(2, 1, 0)]);
  for (let index = 0; index < count; index++) {
    writeRun(codexDir, `run-${index}`, {
      agyConversationId: conversationId,
      startedAt: timestamp(-index),
      model: "gpt-6.2-sol",
      prompt: "详".repeat(160),
    }, [codexUsage(1_000, 200, 0, 50)]);
  }
  const session = detail(engine, conversationId);
  const payload = { session };
  const { runs, ...originalTotals } = session.externalCosts;
  assert.ok(runs);
  assert.equal(runs.length, count);
  const withoutPrompts = runs.map((run) => ({ ...run, promptPreview: "" }));
  const strippedLimit = bytes({ session: { ...session, externalCosts: { ...originalTotals, runs: withoutPrompts } } }) + 1;
  assert.ok(bytes(payload) > strippedLimit);
  const stripped = fitPayloadUnderLimit(payload, strippedLimit);
  assert.ok(bytes(stripped) < strippedLimit);
  assert.deepEqual(stripped.session.externalCosts, { ...originalTotals, runs: withoutPrompts });
  assert.deepEqual(stripped.session.turns, session.turns);

  const truncation = { runsTruncated: true, totalRunsOriginal: count };
  const limitFor = (length: number) => bytes({
    session: { ...session, externalCosts: { ...originalTotals, ...truncation, runs: withoutPrompts.slice(0, length) } },
  }) + 1;
  const trimmed = fitPayloadUnderLimit(payload, limitFor(4));
  assert.ok(bytes(trimmed) < limitFor(4));
  assert.deepEqual(trimmed.session.externalCosts, {
    ...originalTotals, ...truncation, runs: withoutPrompts.slice(0, 4),
  });
  const trimmedAgain = fitPayloadUnderLimit(trimmed, limitFor(2));
  assert.ok(bytes(trimmedAgain) < limitFor(2));
  assert.deepEqual(trimmedAgain.session.externalCosts, {
    ...originalTotals, ...truncation, runs: withoutPrompts.slice(0, 2),
  });
  assert.equal(runs.length, count);
  assert.ok(runs.every(({ promptPreview }) => promptPreview === "详".repeat(160)));
});

test("MCP exposes the locked tool schemas, visibility, resource, and structured responses", async (t) => {
  const { antigravityDir, dataDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  const html = "<!doctype html><title>Context Monitor</title>";
  writeTranscript(antigravityDir, "mcp", [{ type: "USER_INPUT", content: "MCP session" }, turn(1, 25_000, 10_000)]);
  let requests = 0;
  const server = createContextMonitorServer({
    antigravityDir, dataDir, codexDir, dshDir, workbuddyDir, loadHtml: () => html,
    fetchImpl: async () => { requests++; throw new Error("Unexpected network call"); },
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  assert.equal(client.getServerVersion()?.name, "agy-context-monitor");
  assert.equal(client.getServerVersion()?.version, "1.0.0");
  const { tools } = await client.listTools();
  const toolNames = [
    "open_context_monitor", "ctx_get_bootstrap", "ctx_get_session_detail", "ctx_get_global_overview",
    "ctx_save_settings", "ctx_reset_settings", "ctx_sync_myarthub_pricing",
  ];
  assert.deepEqual(tools.map(({ name }) => name).sort(), [...toolNames].sort());
  const uri = "ui://agy-context-monitor/monitor.html";
  const entrypoint = tools.find(({ name }) => name === toolNames[0]);
  assert.deepEqual(entrypoint?._meta, {
    ui: { resourceUri: uri },
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "Context Monitor" },
        { type: "global", title: "Context Monitor" },
      ],
    },
  });
  assert.deepEqual(Object.keys(entrypoint?.inputSchema.properties ?? {}).sort(), ["conversationId", "range", "view"]);
  for (const tool of tools.filter(({ name }) => name !== toolNames[0])) {
    assert.deepEqual(tool._meta, { ui: { visibility: ["app"] } });
  }
  const syncTool = tools.find(({ name }) => name === "ctx_sync_myarthub_pricing");
  assert.deepEqual(syncTool?.inputSchema.properties, {});
  const saveTool = tools.find(({ name }) => name === "ctx_save_settings");
  const settingsSchema = saveTool?.inputSchema.properties?.settings as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(settingsSchema.properties).sort(),
    ["codexPricing", "codexPricingSyncedAt", "pricing", "quota", "thresholds", "usdToCnyRate"]);

  const { resources } = await client.listResources();
  assert.equal(resources.length, 1);
  assert.equal(resources[0].uri, uri);
  assert.equal(resources[0].mimeType, "text/html;profile=mcp-app");
  assert.deepEqual(resources[0]._meta, { ui: { prefersBorder: false } });
  const { contents } = await client.readResource({ uri });
  assert.deepEqual(contents, [{ uri, mimeType: "text/html;profile=mcp-app", text: html,
    _meta: { ui: { prefersBorder: false } } }]);

  const open = await client.callTool({ name: toolNames[0], arguments: { conversationId: "mcp", range: "all" } });
  assert.deepEqual(open.content, [{ type: "text", text: "Context Monitor 面板已打开。" }]);
  assert.deepEqual(open.structuredContent, {
    mode: "open", initialView: "session", range: "all", conversationId: "mcp",
  });
  assert.equal("sessions" in (open.structuredContent as Record<string, unknown>), false);
  assert.equal("activeSession" in (open.structuredContent as Record<string, unknown>), false);
  assert.equal("globalOverview" in (open.structuredContent as Record<string, unknown>), false);
  const bootstrap = await client.callTool({ name: "ctx_get_bootstrap", arguments: { range: "all" } });
  assert.equal((bootstrap.structuredContent as BootstrapPayload).initialView, "session");
  assert.equal((bootstrap.structuredContent as BootstrapPayload).activeSession?.summary.conversationId, "mcp");
  assert.equal((bootstrap.structuredContent as BootstrapPayload).globalOverview.sessionCount, 1);
  assert.deepEqual(bootstrap.content, []);
  const session = await client.callTool({ name: "ctx_get_session_detail", arguments: { conversationId: "missing" } });
  assert.equal((session.structuredContent as { session: unknown }).session, null);
  const overview = await client.callTool({ name: "ctx_get_global_overview", arguments: { range: "all" } });
  assert.equal((overview.structuredContent as { overview: { sessionCount: number } }).overview.sessionCount, 1);
  const invalid = await client.callTool({ name: "ctx_get_global_overview", arguments: { range: "1d" } });
  assert.equal(invalid.isError, true);
  const input = {
    ...DEFAULT_SETTINGS, thresholds: { ...DEFAULT_SETTINGS.thresholds, cacheDropHitRate: 2 },
    quota: { fiveHourBudgetUsd: 20, weeklyBudgetUsd: 0 },
    codexPricing: [{ ...DEFAULT_SETTINGS.codexPricing[0], cacheWritePer1M: 1 }],
    codexPricingSyncedAt: timestamp(0),
  };
  const saved = await client.callTool({ name: "ctx_save_settings", arguments: { settings: input } });
  assert.deepEqual(saved.structuredContent, { ok: true, settings: normalizeSettings(input) });
  assert.equal(loadSettings(dataDir).thresholds.cacheDropHitRate, 1);
  const reset = await client.callTool({ name: "ctx_reset_settings" });
  assert.deepEqual(reset.structuredContent, { ok: true, settings: DEFAULT_SETTINGS });
  assert.deepEqual(loadSettings(dataDir), DEFAULT_SETTINGS);
  const longId = await client.callTool({ name: toolNames[0], arguments: { conversationId: "a".repeat(300) } });
  assert.equal(longId.isError, true);
  assert.deepEqual(readdirSync(antigravityDir), ["brain"]);
  assert.equal(requests, 0);
});

test("MyArtHub MCP sync fetches once, selects actual base tiers, merges rules, and preserves disk settings on failure", async (t) => {
  const { antigravityDir, dataDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  const defaultRule = { ...DEFAULT_SETTINGS.codexPricing[4], inputPer1M: 1.5 };
  const customRule = { ...defaultRule, prefix: "my-custom-route", label: "My Custom Route" };
  const initial = saveSettings(dataDir, {
    ...DEFAULT_SETTINGS,
    quota: { fiveHourBudgetUsd: 25, weeklyBudgetUsd: 220 },
    codexPricing: [...DEFAULT_SETTINGS.codexPricing.slice(0, -1), defaultRule, customRule],
    codexPricingSyncedAt: timestamp(-day),
  });
  const rate = (component: string, value: number, per: number | string = 1_000_000) => ({ component, value, per });
  const baseRates = [rate("p", 0.1, 500_000), rate("cr", 0.01, "1M tokens"), rate("cc", 0.0025, "10k"), rate("c", 1)];
  const standardRates = [rate("p", 0.4), rate("cr", 0.04), rate("c", 2)];
  const pricedVariant = (id: string, rates = standardRates) => ({
    id, priceView: { actual: { tiers: [{ label: "first", rates }] } },
  });
  const models = [{
    variants: [
      {
        id: "GPT-6.2-SOL", label: "Updated Sol",
        priceView: {
          list: { tiers: [{ label: "base", rates: standardRates }] },
          actual: { tiers: [{ label: "high", rates: standardRates }, { label: "base", rates: baseRates }] },
        },
      },
      pricedVariant("o3-mini"), pricedVariant("claude-ignore"),
      pricedVariant("gpt-invalid", [rate("p", 1, 0), ...standardRates.slice(1)]),
      { id: "gpt-no-actual", priceView: { list: { tiers: [{ rates: standardRates }] } } },
    ],
  }];
  const path = join(dataDir, "settings.json");
  const requests: { input: Parameters<typeof fetch>[0]; init?: RequestInit }[] = [];
  let respond = () => Response.json({ models });
  const server = createContextMonitorServer({
    antigravityDir, dataDir, codexDir, dshDir, workbuddyDir, loadHtml: () => "<html/>",
    fetchImpl: async (input, init) => {
      requests.push({ input, init });
      return respond();
    },
  });
  const client = new Client({ name: "sync-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const sync = () => client.callTool({ name: "ctx_sync_myarthub_pricing", arguments: {} });
  const result = await sync();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input, "https://myarthub.top/api/models");
  assert.equal(requests[0].init?.redirect, "error");
  assert.ok(requests[0].init?.signal instanceof AbortSignal);
  assert.equal(requests[0].init?.signal?.aborted, false);
  assert.equal(result.isError, undefined);
  const saved = loadSettings(dataDir);
  const updated = result.structuredContent as { ok: true; updatedCount: number; syncedAt: string; settings: MonitorSettings };
  assert.equal(updated.ok, true);
  assert.equal(updated.updatedCount, 2);
  assert.equal(new Date(updated.syncedAt).toISOString(), updated.syncedAt);
  assert.equal(saved.codexPricingSyncedAt, updated.syncedAt);
  assert.deepEqual(saved, updated.settings);
  assert.deepEqual(saved.quota, initial.quota);
  assert.deepEqual(saved.pricing, initial.pricing);
  assert.deepEqual(saved.codexPricing, [
    { prefix: "gpt-6.2-sol", label: "Updated Sol", inputPer1M: 0.2, cacheReadPer1M: 0.01, cacheWritePer1M: 0.25, outputPer1M: 1 },
    ...initial.codexPricing.slice(1),
    { prefix: "o3-mini", label: "o3-mini", inputPer1M: 0.4, cacheReadPer1M: 0.04, cacheWritePer1M: 0, outputPer1M: 2 },
  ]);
  const savedFile = readFileSync(path, "utf8");
  const failures: [() => Response, RegExp][] = [
    [() => { throw new Error("network unavailable"); }, /network unavailable/],
    [() => new Response(null, { status: 503 }), /HTTP 503/],
    [() => new Response("{"), /JSON/],
    [() => Response.json({ models: [{ variants: [{ id: "gpt-unpriced" }] }] }), /no usable Codex pricing/],
    [() => Response.json({ models: [{ variants: [pricedVariant("gpt-" + "x".repeat(MAX_SETTINGS_BYTES))] }] }),
      /exceeds maximum allowed limit/],
  ];
  for (const [mock, errorPattern] of failures) {
    respond = mock;
    const failed = await sync();
    assert.equal(failed.isError, undefined);
    const structured = failed.structuredContent as { ok: false; error: string } | undefined;
    assert.equal(structured?.ok, false);
    assert.match(structured.error, errorPattern);
    assert.equal(readFileSync(path, "utf8"), savedFile);
    assert.deepEqual(readdirSync(dataDir), ["settings.json"]);
  }
  assert.equal(requests.length, 1 + failures.length);
});

test("MCP server rejects settings dataDir inside antigravityDir to enforce read-only source directory", (t) => {
  const { antigravityDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  assert.throws(
    () => createContextMonitorServer({
      antigravityDir, codexDir, dshDir, workbuddyDir,
      dataDir: join(antigravityDir, "plugin_data", "agy-context-monitor"),
      loadHtml: () => "<html/>",
    }),
    /outside Antigravity data directory/,
  );
  for (const dir of [codexDir, dshDir, workbuddyDir]) {
    assert.throws(
      () => createContextMonitorServer({
        antigravityDir, codexDir, dshDir, workbuddyDir, dataDir: join(dir, "plugin"), loadHtml: () => "",
      }),
      /outside ask-codex and ask-dsh data directories/,
    );
    assert.equal(existsSync(dir), false);
  }
});

test("the stdio entry point uses CLI directories and the HTML environment override", async (t) => {
  const { antigravityDir, dataDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  writeTranscript(antigravityDir, "stdio", [turn(1, 30_000, 0)]);
  writeRun(codexDir, "codex", { model: "cli-codex" }, [codexUsage(1)]);
  writeRun(dshDir, "dsh", { model: "cli-dsh" }, [dshUsage({ inputTokens: 2 })]);
  writeRun(workbuddyDir, "workbuddy", { model: "cli-workbuddy" }, [
    { type: "usage_update", _meta: { "codebuddy.ai/sessionCost": {
      total: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1, credits: 0.5 },
    } } },
  ]);
  const htmlPath = join(dirname(antigravityDir), "monitor.html");
  writeFileSync(htmlPath, "<title>stdio fixture</title>");
  const entry = fileURLToPath(new URL("../src/server/mcp-server.ts", import.meta.url));
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  t.after(() => client.close());
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--experimental-strip-types", entry, "--antigravity-dir", antigravityDir, "--data-dir", dataDir,
      "--codex-dir", codexDir, "--dsh-dir", dshDir, "--workbuddy-dir", workbuddyDir,
    ],
    env: {
      AGY_DATA_DIR: join(dirname(antigravityDir), "unused-source"),
      AGY_CONTEXT_MONITOR_DATA_DIR: join(dirname(dataDir), "unused-output"),
      AGY_ASK_CODEX_DIR: join(dirname(codexDir), "unused-codex"),
      AGY_ASK_DSH_DIR: join(dirname(dshDir), "unused-dsh"),
      AGY_ASK_WORKBUDDY_DIR: join(dirname(workbuddyDir), "unused-workbuddy"),
      AGY_CONTEXT_MONITOR_HTML: htmlPath,
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  const overview = await client.callTool({ name: "ctx_get_global_overview", arguments: { range: "all" } });
  const global = (overview.structuredContent as { overview: GlobalOverview }).overview;
  assert.equal(global.sessionCount, 1);
  assert.deepEqual(global.externalCosts.codex.models, ["cli-codex"]);
  assert.deepEqual(global.externalCosts.dsh.models, ["cli-dsh"]);
  assert.deepEqual(global.externalCosts.workbuddy.models, ["cli-workbuddy"]);
  assert.equal(global.externalCosts.workbuddy.totalCredits, 0.5);
  const resource = await client.readResource({ uri: "ui://agy-context-monitor/monitor.html" });
  const [content] = resource.contents;
  assert.ok(content && "text" in content);
  assert.equal(content.text, "<title>stdio fixture</title>");
  const reset = await client.callTool({ name: "ctx_reset_settings" });
  assert.deepEqual(reset.structuredContent, { ok: true, settings: DEFAULT_SETTINGS });
  assert.deepEqual(readdirSync(dataDir), ["settings.json"]);
  assert.equal(existsSync(join(dirname(dataDir), "unused-output")), false);
});

function wbSnapshot(total: {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; credits: number;
}) {
  const { credits, ...usage } = total;
  return { _meta: { "codebuddy.ai/sessionCost": { total: { credits, hasCredits: true, usage, modelCalls: 1 } } } };
}

function wbUsage(inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number) {
  return { input_tokens: inputTokens, output_tokens: outputTokens,
    cache_read_input_tokens: cacheReadTokens, cache_creation_input_tokens: cacheWriteTokens };
}

test("workbuddy runs parse cumulative sessionCost snapshots without double counting and sum credits in USD-zero stats", (t) => {
  const { antigravityDir, workbuddyDir, engine } = fixture(t);
  writeTranscript(antigravityDir, "wb-context", [turn(1, 1, 0)]);
  // system usage_update snapshots are cumulative: the last one wins, never summed.
  writeRun(workbuddyDir, "snapshot", { model: "hy4flash-free", startedAt: timestamp(0), agyConversationId: "wb-context" }, [
    "{broken",
    { type: "system", subtype: "usage_update", ...wbSnapshot({ inputTokens: 10, outputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, credits: 0.1 }) },
    { type: "system", subtype: "usage_update", ...wbSnapshot({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 30, credits: 0.4 }) },
  ]);
  // result is authoritative even if later usage_update snapshots appear after it.
  writeRun(workbuddyDir, "result-final", { model: "hy4flash-free", startedAt: timestamp(-1_000) }, [
    { type: "system", subtype: "usage_update", ...wbSnapshot({ inputTokens: 1_000, outputTokens: 1_000, cacheReadTokens: 1_000, cacheWriteTokens: 1_000, credits: 9 }) },
    { type: "result", ...wbSnapshot({ inputTokens: 500, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 25, credits: 1.23456 }) },
    { type: "system", subtype: "usage_update", ...wbSnapshot({ inputTokens: 9_999, outputTokens: 9_999, cacheReadTokens: 9_999, cacheWriteTokens: 9_999, credits: 99 }) },
  ]);
  // No sessionCost -> fall back to result.usage, no credits.
  writeRun(workbuddyDir, "fallback", { model: "hy4flash-free", startedAt: timestamp(-2_000) }, [
    { type: "result", usage: wbUsage(7, 3, 2, 1) },
  ]);
  const ext = engine.getGlobalOverview("7d", { now: EPOCH }).externalCosts;
  assert.deepEqual(ext.workbuddy, {
    runCount: 3, inputTokens: 605, cacheReadTokens: 122, cacheWriteTokens: 56, outputTokens: 63,
    totalTokens: 846, estimatedCostUsd: 0, cacheSavingsUsd: 0, models: ["hy4flash-free"],
    unpricedLegacyRuns: 0, unpricedLegacyTokens: 0, totalCredits: 1.6346,
  });
  assert.equal(ext.totalEstimatedCostUsd, 0);
  assert.equal(ext.codex.totalCredits, 0);
  assert.equal(ext.dsh.totalCredits, 0);
  // Root *.log files are ignored for WorkBuddy.
  writeFileSync(join(workbuddyDir, "legacy.log"), JSON.stringify(
    { type: "usage_update", ...wbSnapshot({ inputTokens: 10_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 100 }) },
  ) + "\n");
  assert.equal(engine.getGlobalOverview("7d", { now: EPOCH }).externalCosts.workbuddy.runCount, 3);
  const sessionRuns = detail(engine, "wb-context").externalCosts.runs;
  assert.deepEqual(sessionRuns?.map(({ runId, tool, credits, totalTokens, estimatedCostUsd }) =>
    [runId, tool, credits, totalTokens, estimatedCostUsd]), [
    ["snapshot", "workbuddy", 0.4, 160, 0],
  ]);
});

test("workbuddy runs attribute precisely by env, transcript and subagent aggregation", (t) => {
  const { antigravityDir, dbPath, workbuddyDir, engine } = fixture(t);
  for (const id of ["root", "child"]) writeTranscript(antigravityDir, id, [turn(1, 1, 0)]);
  const childLog = join(workbuddyDir, "child.log");
  writeTranscript(antigravityDir, "grandchild", [{ type: "SYSTEM_MESSAGE", content: `过程日志: ${childLog}` }]);
  const db = createDatabase(dbPath);
  insertMetadata(db, [
    { id: "root" }, { id: "child", parent: "root", depth: 1 }, { id: "grandchild", parent: "child", depth: 2 },
    { id: "other", parent: "root", depth: 1 },
  ]);
  db.close();
  writeRun(workbuddyDir, "env-root", { agyConversationId: "root", agyRootConversationId: "root",
    model: "hy4flash-free", startedAt: timestamp(0) }, [
    { type: "result", ...wbSnapshot({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1, credits: 0.25 }) },
  ]);
  writeRun(workbuddyDir, "env-child", { agyConversationId: "child", agyRootConversationId: "root",
    model: "hy4flash-free", startedAt: timestamp(1_000) }, [
    { type: "result", ...wbSnapshot({ inputTokens: 20, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, credits: 0.125 }) },
  ]);
  writeRun(workbuddyDir, "transcript-child", { logPath: childLog, model: "hy4flash-free", startedAt: timestamp(2_000) }, [
    { type: "result", ...wbSnapshot({ inputTokens: 30, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0, credits: 0.0625 }) },
  ]);
  writeRun(workbuddyDir, "unmatched", { model: "hy4flash-free", startedAt: timestamp(3_000) }, [
    { type: "result", ...wbSnapshot({ inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 9 }) },
  ]);
  // Transcript log path using the WorkBuddy failure header.
  const otherLog = join(workbuddyDir, "other.log");
  writeTranscript(antigravityDir, "other", [
    { type: "SYSTEM_MESSAGE", content: `WorkBuddy 运行失败, 日志: ${otherLog}` },
  ]);
  writeRun(workbuddyDir, "workbuddy-failure", { logPath: otherLog, model: "hy4flash-free", startedAt: timestamp(4_000) }, [
    { type: "result", ...wbSnapshot({ inputTokens: 40, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 0.5 }) },
  ]);
  const runs = (id: string) => detail(engine, id).externalCosts.runs?.map(
    ({ runId, sourceConversationId, fromSubagent, matchSource, tool, credits }) =>
      [runId, sourceConversationId, fromSubagent, matchSource, tool, credits],
  );
  assert.deepEqual(runs("root"), [
    ["workbuddy-failure", "other", true, "transcript", "workbuddy", 0.5],
    ["transcript-child", "grandchild", true, "transcript", "workbuddy", 0.0625],
    ["env-child", "child", true, "env", "workbuddy", 0.125],
    ["env-root", "root", false, "env", "workbuddy", 0.25],
  ]);
  assert.deepEqual(runs("child"), [["env-child", "child", false, "env", "workbuddy", 0.125]]);
  assert.deepEqual(runs("grandchild"), [
    ["transcript-child", "grandchild", false, "transcript", "workbuddy", 0.0625],
  ]);
  const global = engine.getGlobalOverview("all").externalCosts;
  assert.equal(global.workbuddy.runCount, 5);
  assert.equal(global.workbuddy.totalCredits, 9.9375);
  const rootCosts = detail(engine, "root").externalCosts;
  assert.equal(rootCosts.workbuddy.totalCredits, 0.9375);
  assert.equal(rootCosts.totalEstimatedCostUsd, 0);
});

test("default protected dirs forbid settings writes into WorkBuddy and CodeBuddy directories", (t) => {
  const { antigravityDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  for (const dir of [
    join(homedir(), ".ask-workbuddy"), join(homedir(), ".codebuddy"),
    join(homedir(), ".workbuddy"), join(homedir(), ".workbuddy-ai"),
  ]) {
    assert.throws(
      () => createContextMonitorServer({
        antigravityDir, codexDir, dshDir, workbuddyDir,
        dataDir: join(dir, "plugin"), loadHtml: () => "",
      }),
      /must be outside/,
    );
  }
  assert.throws(
    () => createContextMonitorServer({
      antigravityDir, codexDir, dshDir, workbuddyDir,
      dataDir: workbuddyDir, loadHtml: () => "",
    }),
    /must be outside ask-codex and ask-dsh data directories/,
  );
});

test("stdio CLI --workbuddy-dir overrides AGY_ASK_WORKBUDDY_DIR and reports WorkBuddy credits", async (t) => {
  const { antigravityDir, dataDir, codexDir, dshDir, workbuddyDir } = fixture(t);
  writeTranscript(antigravityDir, "wb-cli", [turn(1, 30_000, 0)]);
  writeRun(workbuddyDir, "cli-wb", { model: "cli-workbuddy", startedAt: timestamp(0), agyConversationId: "wb-cli" }, [
    { type: "result", ...wbSnapshot({ inputTokens: 8, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1, credits: 0.75 }) },
  ]);
  const htmlPath = join(dirname(antigravityDir), "wb-monitor.html");
  writeFileSync(htmlPath, "<title>wb-cli</title>");
  const entry = fileURLToPath(new URL("../src/server/mcp-server.ts", import.meta.url));
  const client = new Client({ name: "wb-stdio-test", version: "1.0.0" });
  t.after(() => client.close());
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--experimental-strip-types", entry, "--antigravity-dir", antigravityDir, "--data-dir", dataDir,
      "--codex-dir", codexDir, "--dsh-dir", dshDir, "--workbuddy-dir", workbuddyDir,
    ],
    env: {
      AGY_DATA_DIR: join(dirname(antigravityDir), "unused-source"),
      AGY_ASK_WORKBUDDY_DIR: join(dirname(workbuddyDir), "unused-workbuddy"),
      AGY_CONTEXT_MONITOR_HTML: htmlPath,
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  const session = await client.callTool({ name: "ctx_get_session_detail", arguments: { conversationId: "wb-cli" } });
  const costs = (session.structuredContent as { session: SessionDetail | null }).session?.externalCosts;
  assert.deepEqual(costs?.workbuddy.models, ["cli-workbuddy"]);
  assert.equal(costs?.workbuddy.totalCredits, 0.75);
  assert.deepEqual(costs?.runs?.map(({ runId, tool, credits }) => [runId, tool, credits]), [
    ["cli-wb", "workbuddy", 0.75],
  ]);
});

test("side-pane surface lock hides global view and allows only current session tree including its subagents", () => {
  assert.equal(canCrossSession({ initializedSurface: false, isGlobalSurface: true }), false);
  assert.equal(canCrossSession({ initializedSurface: true, isGlobalSurface: false }), false);
  assert.equal(canCrossSession({ initializedSurface: true, isGlobalSurface: true }), true);

  assert.equal(resolveEffectiveView("global", { initializedSurface: false, isGlobalSurface: false }), "session");
  assert.equal(resolveEffectiveView("global", { initializedSurface: true, isGlobalSurface: false }), "session");
  assert.equal(resolveEffectiveView("global", { initializedSurface: true, isGlobalSurface: true }), "global");

  const sessions = [
    { conversationId: "root-a", parentConversationId: null },
    { conversationId: "child-a1", parentConversationId: "root-a" },
    { conversationId: "grandchild-a1", parentConversationId: "child-a1" },
    { conversationId: "root-b", parentConversationId: null },
    { conversationId: "child-b1", parentConversationId: "root-b" },
  ];

  assert.equal(findRootConversationId(sessions, "root-a"), "root-a");
  assert.equal(findRootConversationId(sessions, "child-a1"), "root-a");
  assert.equal(findRootConversationId(sessions, "grandchild-a1"), "root-a");

  // Locked to root-a: root-a and its descendants are allowed; root-b and its descendants are blocked.
  assert.equal(isConversationAllowedInSidePane("root-a", "root-a", sessions), true);
  assert.equal(isConversationAllowedInSidePane("child-a1", "root-a", sessions), true);
  assert.equal(isConversationAllowedInSidePane("grandchild-a1", "root-a", sessions), true);
  assert.equal(isConversationAllowedInSidePane("root-b", "root-a", sessions), false);
  assert.equal(isConversationAllowedInSidePane("child-b1", "root-a", sessions), false);
  assert.equal(isConversationAllowedInSidePane("", "root-a", sessions), false);

  // Even if a freshly spawned subagent is not yet in sessions list, links on activeSession in locked tree remain allowed.
  const activeRoot = {
    summary: { conversationId: "root-a", parentConversationId: null },
    children: [{ conversationId: "fresh-child-a" }] as SessionDetail["children"],
    externalCosts: {
      runs: [{ fromSubagent: true, sourceConversationId: "fresh-sub-run" }],
    } as SessionDetail["externalCosts"],
  };
  assert.equal(isConversationAllowedInSidePane("fresh-child-a", "root-a", sessions, activeRoot), true);
  assert.equal(isConversationAllowedInSidePane("fresh-sub-run", "root-a", sessions, activeRoot), true);
  assert.equal(isConversationAllowedInSidePane("root-b", "root-a", sessions, activeRoot), false);
});

test("bootstrap selects recently viewed + latest user input session over background-churning active session", (t) => {
  const { antigravityDir, engine } = fixture(t);
  writeTranscript(antigravityDir, "win-current", [turn(1000, 500, 100)]);
  writeTranscript(antigravityDir, "win-bg", [turn(2000, 500, 100)]);
  writeTranscript(antigravityDir, "win-closed", [turn(1500, 500, 100)]);

  const dbPath = join(antigravityDir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id text PRIMARY KEY,
    title text NOT NULL DEFAULT '',
    last_modified_time datetime NOT NULL,
    workspace_uris text NOT NULL DEFAULT '',
    parent_conversation_id text NOT NULL DEFAULT '',
    nesting_depth integer NOT NULL DEFAULT 0,
    not_fully_idle numeric NOT NULL DEFAULT 0,
    last_user_input_time datetime NOT NULL DEFAULT ''
  )`);
  const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  ins.run("win-current", "当前对话", "2026-12-14 18:24:11+00:00", "", "", 0, 1, "2026-12-14 18:23:43+00:00");
  ins.run("win-bg", "后台跑活对话", "2026-12-14 18:24:12+00:00", "", "", 0, 1, "2026-12-14 18:09:04+00:00");
  ins.run("win-closed", "已切走对话", "2026-12-14 18:15:13+00:00", "", "", 0, 0, "2026-12-14 18:10:11+00:00");
  db.close();

  const annDir = join(antigravityDir, "annotations");
  mkdirSync(annDir, { recursive: true });
  writeFileSync(join(annDir, "win-current.pbtxt"), 'title:"当前对话"  last_user_view_time:{seconds:1797272698  nanos:479000000}\n');
  writeFileSync(join(annDir, "win-bg.pbtxt"), 'title:"后台跑活对话"  last_user_view_time:{seconds:1797272698  nanos:479000000}\n');
  writeFileSync(join(annDir, "win-closed.pbtxt"), 'title:"已切走对话"  last_user_view_time:{seconds:1797272534  nanos:912000000}\n');

  const boot = engine.getBootstrap();
  assert.equal(boot.activeSession?.summary.conversationId, "win-current");
  assert.deepEqual(boot.sessions.map((s) => s.conversationId), ["win-current", "win-bg", "win-closed"]);
});
