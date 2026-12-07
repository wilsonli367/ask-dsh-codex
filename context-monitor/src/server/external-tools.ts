import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  CodexPricingRule, ExternalCostSummary, ExternalRunItem, ExternalToolName, ExternalToolStats,
} from "../shared/types.ts";
import { canonicalPath, matchCodexPricingRule } from "./settings.ts";

type Usage = Pick<ExternalToolStats, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "outputTokens" | "totalTokens">;
type RunAttribution = Pick<ExternalRunItem, "matchSource" | "sourceConversationId" | "fromSubagent">;

interface CachedFile<T> {
  mtimeMs: number;
  size: number;
  ino: number;
  value: T;
}

type ExternalRun = Pick<ExternalRunItem,
  "runId" | "tool" | "timestamp" | "startedAt" | "mode" | "model" | "status" | "promptPreview" | "unpricedLegacy"
> & {
  usage: Usage;
  logPath: string;
  agyConversationId?: string;
  agyRootConversationId?: string;
};

type PricedRun = ExternalRun & Pick<ExternalRunItem, "estimatedCostUsd" | "cacheSavingsUsd">;

export function resolveExternalToolDirs(codexDir?: string, dshDir?: string) {
  return {
    codexDir: codexDir ?? (process.env.AGY_ASK_CODEX_DIR || join(homedir(), ".ask-codex")),
    dshDir: dshDir ?? (process.env.AGY_ASK_DSH_DIR || join(homedir(), ".ask-dsh")),
  };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function toNonNegInt(value: unknown): number {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(number)) : 0;
}

export function dollars(tokens: number, price: number): number {
  const product = tokens * price;
  return Number.isFinite(product) ? product / 1_000_000 : (tokens / 1_000_000) * price;
}

function emptyUsage(): Usage {
  return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function addUsage(total: Usage, usage: Usage): void {
  total.inputTokens += usage.inputTokens;
  total.cacheReadTokens += usage.cacheReadTokens;
  total.cacheWriteTokens += usage.cacheWriteTokens;
  total.outputTokens += usage.outputTokens;
  total.totalTokens += usage.totalTokens;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function parseUsage(text: string, tool: ExternalToolName): Usage {
  const totals = emptyUsage();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const event = parseObject(line);
    const usage = asRecord(event?.usage);
    if (!event || !usage) continue;

    if (tool === "codex" && event.type === "turn.completed") {
      const rawInput = toNonNegInt(usage.input_tokens);
      const cacheReadTokens = toNonNegInt(usage.cached_input_tokens);
      const outputTokens = toNonNegInt(usage.output_tokens);
      addUsage(totals, {
        inputTokens: Math.max(0, rawInput - cacheReadTokens),
        cacheReadTokens,
        cacheWriteTokens: toNonNegInt(usage.cache_write_input_tokens),
        outputTokens,
        totalTokens: rawInput + outputTokens,
      });
    } else if (tool === "dsh" && event.type === "status" && event.phase === "step_end") {
      const inputTokens = toNonNegInt(usage.inputTokens);
      const cacheReadTokens = toNonNegInt(usage.cacheReadTokens);
      const outputTokens = toNonNegInt(usage.outputTokens);
      addUsage(totals, {
        inputTokens, cacheReadTokens, outputTokens,
        cacheWriteTokens: toNonNegInt(usage.cacheWriteTokens),
        totalTokens: usage.totalTokens == null
          ? inputTokens + cacheReadTokens + outputTokens : toNonNegInt(usage.totalTokens),
      });
    }
  }
  return totals;
}

function readCachedFile<T>(
  path: string, cache: Map<string, CachedFile<T>>, parse: (text: string) => T,
): CachedFile<T> | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const { mtimeMs, size, ino } = stat;
      const cached = cache.get(path);
      if (cached && cached.mtimeMs === mtimeMs && cached.size === size && cached.ino === ino) return cached;
      const file = { mtimeMs, size, ino, value: parse(readFileSync(path, "utf8")) };
      cache.set(path, file);
      return file;
    }
  } catch {
    // The file may have disappeared or become unreadable during the scan.
  }
  cache.delete(path);
  return undefined;
}

function parseLegacyCodexLog(text: string): { usage: Usage; model: string; timestamp?: number } {
  const usage = emptyUsage();
  const tokenRegex = /^tokens used\r?\n([0-9,]+)\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    const n = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) usage.totalTokens += Math.floor(n);
  }
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/.exec(text);
  const parsedTs = isoMatch ? Date.parse(isoMatch[1]) : NaN;
  const modelMatch = /^\s*model:\s*([a-zA-Z0-9._-]+)\s*$/m.exec(text);
  return {
    usage,
    model: modelMatch?.[1] ?? "",
    timestamp: Number.isFinite(parsedTs) ? parsedTs : undefined,
  };
}

function parseFilenameTimestamp(fileName: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(fileName);
  if (!m) return undefined;
  const d = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6]),
  );
  const t = d.getTime();
  return Number.isFinite(t) ? t : undefined;
}

function runTime(value: unknown): number | undefined {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(new Date(time).getTime()) ? time : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function createRunScanner(dir: string, tool: ExternalToolName) {
  const runsDir = join(dir, "runs");
  const metaCache = new Map<string, CachedFile<ReturnType<typeof parseObject>>>();
  const eventsCache = new Map<string, CachedFile<Usage>>();
  const legacyCodexCache = new Map<string, CachedFile<ReturnType<typeof parseLegacyCodexLog>>>();
  const legacyDshCache = new Map<string, CachedFile<Usage>>();
  const parseEvents = (text: string) => parseUsage(text, tool);
  return (): ExternalRun[] => {
    const runs: ExternalRun[] = [];
    const metaPaths = new Set<string>();
    const eventPaths = new Set<string>();
    const coveredLogs = new Set<string>();

    let runEntries: string[] = [];
    try {
      runEntries = readdirSync(runsDir);
    } catch {
      metaCache.clear();
      eventsCache.clear();
    }

    for (const entry of runEntries) {
      const suffix = ".meta.json";
      if (!entry.endsWith(suffix)) continue;
      const metaPath = join(runsDir, entry);
      const fileId = entry.slice(0, -suffix.length);
      const eventPath = join(runsDir, fileId + ".events.jsonl");
      const meta = readCachedFile(metaPath, metaCache, parseObject);
      if (!meta) continue;
      metaPaths.add(metaPath);
      eventPaths.add(eventPath);
      const events = readCachedFile(eventPath, eventsCache, parseEvents);
      if (!meta.value && !events) continue;
      const { runId, startedAt, endedAt, mode, model, status, prompt, logPath, agyConversationId, agyRootConversationId } =
        meta.value ?? {};
      const timestamp = runTime(startedAt) ?? runTime(endedAt) ?? events?.mtimeMs ?? meta.mtimeMs;
      let canonicalLogPath = "";
      let fallbackDshUsage: Usage | undefined;
      if (typeof logPath === "string" && logPath.trim()) {
        canonicalLogPath = canonicalPath(logPath);
        coveredLogs.add(canonicalLogPath);
        if (tool === "dsh" && !events) {
          fallbackDshUsage = readCachedFile(logPath, legacyDshCache, parseEvents)?.value;
        }
      }
      runs.push({
        runId: typeof runId === "string" && runId.trim() ? runId : fileId,
        tool,
        timestamp,
        startedAt: new Date(timestamp).toISOString(),
        mode: typeof mode === "string" ? mode : "",
        model: typeof model === "string" ? model.trim() : "",
        status: typeof status === "string" ? status : "completed",
        usage: events?.value ?? fallbackDshUsage ?? emptyUsage(),
        promptPreview: typeof prompt === "string" ? prompt.replace(/\s+/g, " ").trim().slice(0, 160) : "",
        unpricedLegacy: false,
        logPath: canonicalLogPath,
        agyConversationId: nonEmptyString(agyConversationId),
        agyRootConversationId: nonEmptyString(agyRootConversationId),
      });
    }
    for (const path of metaCache.keys()) if (!metaPaths.has(path)) metaCache.delete(path);
    for (const path of eventsCache.keys()) if (!eventPaths.has(path)) eventsCache.delete(path);

    // Also scan legacy root *.log files not referenced by any runs/*.meta.json (deduped by logPath).
    const legacyPaths = new Set<string>();
    let rootEntries: string[] = [];
    try {
      rootEntries = readdirSync(dir);
    } catch {
      legacyCodexCache.clear();
      legacyDshCache.clear();
    }
    for (const entry of rootEntries) {
      if (!entry.endsWith(".log")) continue;
      const logFile = join(dir, entry);
      const logPath = canonicalPath(logFile);
      if (coveredLogs.has(logPath)) continue;
      legacyPaths.add(logFile);
      const codex = tool === "codex" ? readCachedFile(logFile, legacyCodexCache, parseLegacyCodexLog) : undefined;
      const dsh = tool === "dsh" ? readCachedFile(logFile, legacyDshCache, parseEvents) : undefined;
      const file = codex ?? dsh;
      const usage = codex?.value.usage ?? dsh?.value;
      if (!file || !usage?.totalTokens) continue;
      const timestamp = codex?.value.timestamp ?? parseFilenameTimestamp(entry) ?? file.mtimeMs;
      runs.push({
        runId: `legacy:${entry.slice(0, -".log".length)}`,
        tool,
        timestamp,
        startedAt: new Date(timestamp).toISOString(),
        mode: /-([a-zA-Z0-9_]+)\.log$/.exec(entry)?.[1] ?? "",
        model: codex?.value.model ?? "",
        status: "completed",
        usage,
        promptPreview: "",
        unpricedLegacy: tool === "codex",
        logPath,
      });
    }
    for (const path of legacyCodexCache.keys()) if (!legacyPaths.has(path)) legacyCodexCache.delete(path);
    for (const path of legacyDshCache.keys()) if (!legacyPaths.has(path)) legacyDshCache.delete(path);

    return runs;
  };
}

function priceRun(run: ExternalRun, pricing: readonly CodexPricingRule[]): PricedRun {
  const { tool, model, usage, unpricedLegacy } = run;
  if (tool === "dsh" || unpricedLegacy) return { ...run, estimatedCostUsd: 0, cacheSavingsUsd: 0 };
  const rule = matchCodexPricingRule(model, pricing);
  const cost = dollars(usage.inputTokens, rule.inputPer1M) + dollars(usage.cacheReadTokens, rule.cacheReadPer1M)
    + dollars(usage.cacheWriteTokens, rule.cacheWritePer1M) + dollars(usage.outputTokens, rule.outputPer1M);
  const cacheSavingsUsd = dollars(usage.cacheReadTokens, Math.max(0, rule.inputPer1M - rule.cacheReadPer1M));
  return { ...run, estimatedCostUsd: Math.min(Number.MAX_VALUE, cost), cacheSavingsUsd };
}

function emptyToolStats(): ExternalToolStats {
  return {
    ...emptyUsage(), runCount: 0, estimatedCostUsd: 0, cacheSavingsUsd: 0, models: [],
    unpricedLegacyRuns: 0, unpricedLegacyTokens: 0,
  };
}

function summarizeRuns(runs: readonly PricedRun[]): ExternalCostSummary {
  const stats = { codex: emptyToolStats(), dsh: emptyToolStats() };
  const models = { codex: new Set<string>(), dsh: new Set<string>() };
  for (const { tool, model, usage, unpricedLegacy, estimatedCostUsd, cacheSavingsUsd } of runs) {
    const totals = stats[tool];
    totals.runCount++;
    addUsage(totals, usage);
    if (model) models[tool].add(model);
    if (unpricedLegacy) {
      totals.unpricedLegacyRuns++;
      totals.unpricedLegacyTokens += usage.totalTokens;
    }
    totals.estimatedCostUsd = Math.min(Number.MAX_VALUE, totals.estimatedCostUsd + estimatedCostUsd);
    totals.cacheSavingsUsd = Math.min(Number.MAX_VALUE, totals.cacheSavingsUsd + cacheSavingsUsd);
  }
  stats.codex.models = [...models.codex].sort();
  stats.dsh.models = [...models.dsh].sort();
  return { ...stats, totalEstimatedCostUsd: stats.codex.estimatedCostUsd + stats.dsh.estimatedCostUsd };
}

export function createExternalToolReader(codexDir?: string, dshDir?: string) {
  const dirs = resolveExternalToolDirs(codexDir, dshDir);
  const readCodex = createRunScanner(dirs.codexDir, "codex");
  const readDsh = createRunScanner(dirs.dshDir, "dsh");
  return (pricing: readonly CodexPricingRule[]) => {
    const runs = [...readCodex(), ...readDsh()].map((run) => priceRun(run, pricing));
    return {
      summarizeRange: (start: number, end: number) =>
        summarizeRuns(runs.filter(({ timestamp }) => timestamp >= start && timestamp <= end)),
      summarizeSession(match: (run: ExternalRun) => RunAttribution | undefined): ExternalCostSummary {
        const matched: PricedRun[] = [];
        const items: ExternalRunItem[] = [];
        for (const run of runs) {
          const attribution = match(run);
          if (!attribution) continue;
          matched.push(run);
          const { usage, logPath, agyConversationId, agyRootConversationId, ...item } = run;
          items.push({ ...item, ...usage, ...attribution });
        }
        items.sort((a, b) => b.timestamp - a.timestamp || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
        return { ...summarizeRuns(matched), runs: items };
      },
    };
  };
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
}

function ratePerMillion(rate: Record<string, unknown>): number | undefined {
  const amount = finiteNumber(rate.value ?? rate.price ?? rate.amount ?? rate.rate ?? rate.usd);
  const unit = typeof rate.per === "string" ? rate.per.trim().toLowerCase().replace(/[,_]/g, "") : rate.per;
  const match = typeof unit === "string" ? /^(\d+(?:\.\d+)?)\s*([km])?\s*(?:tokens?|tok)?$/.exec(unit) : null;
  const per = match ? Number(match[1]) * (match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1)
    : finiteNumber(unit);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(per) || per <= 0) return undefined;
  const scaled = amount * (1_000_000 / per);
  return Number.isFinite(scaled) ? scaled : undefined;
}

export async function fetchMyArtHubCodexPricing(fetchImpl: typeof fetch = fetch): Promise<CodexPricingRule[]> {
  const response = await fetchImpl("https://myarthub.top/api/models", {
    signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`MyArtHub pricing request failed (HTTP ${response.status})`);
  const payload = asRecord(await response.json());
  const pricing = new Map<string, CodexPricingRule>();
  for (const model of array(payload?.models)) {
    for (const item of array(asRecord(model)?.variants)) {
      const variant = asRecord(item);
      const id = variant?.modelId ?? variant?.id;
      if (typeof id !== "string" || !/^(gpt-|o[134]|codex)/i.test(id)) continue;
      const prefix = id.trim().toLowerCase();
      const actual = asRecord(asRecord(variant?.priceView)?.actual);
      const tiers = array(actual?.tiers).map(asRecord);
      const base = tiers.find((tier) => tier?.label === "base") ?? tiers[0];
      const rates = new Map<string, number>();
      for (const item of array(base?.rates)) {
        const rate = asRecord(item);
        if (typeof rate?.component !== "string") continue;
        const price = ratePerMillion(rate);
        if (price !== undefined) rates.set(rate.component, price);
      }
      const inputPer1M = rates.get("p");
      const cacheReadPer1M = rates.get("cr");
      const outputPer1M = rates.get("c");
      if (inputPer1M === undefined || cacheReadPer1M === undefined || outputPer1M === undefined) continue;
      const label = typeof variant?.label === "string" ? variant.label.trim() : "";
      pricing.set(prefix, {
        prefix, label: label || id, inputPer1M, cacheReadPer1M,
        cacheWritePer1M: rates.get("cc") ?? 0, outputPer1M,
      });
    }
  }
  if (!pricing.size) throw new Error("MyArtHub response contains no usable Codex pricing");
  return [...pricing.values()];
}
