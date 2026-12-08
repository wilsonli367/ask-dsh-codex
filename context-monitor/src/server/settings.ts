import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CodexPricingRule, ModelPricingRule, MonitorSettings } from "../shared/types.ts";

export const MAX_SETTINGS_BYTES = 100_000;

export function canonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  let cursor = abs;
  const trailing: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cursor);
      const result = trailing.length ? join(real, ...trailing.reverse()) : real;
      return process.platform === "win32" ? result.toLowerCase() : result;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return process.platform === "win32" ? abs.toLowerCase() : abs;
      trailing.push(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
      cursor = parent;
    }
  }
}

export function isInsideDirectory(candidatePath: string, parentDir: string): boolean {
  const parent = canonicalPath(parentDir);
  const candidate = canonicalPath(candidatePath);
  const rel = relative(parent, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[\\/]/)[0];
  return firstSegment !== "..";
}

export function assertSafeSettingsDataDir(targetPath: string, antigravityDir?: string, ...externalDirs: string[]): void {
  if (antigravityDir && isInsideDirectory(targetPath, antigravityDir)) {
    throw new Error(`Settings data directory must be outside Antigravity data directory: ${targetPath}`);
  }
  if (externalDirs.some((dir) => isInsideDirectory(targetPath, dir))) {
    throw new Error(`Settings data directory must be outside ask-codex and ask-dsh data directories: ${targetPath}`);
  }
}

const DEFAULT_RULE: ModelPricingRule = {
  prefix: "default", label: "Default", inputPer1M: 1.25, cacheReadPer1M: 0.125,
  outputPer1M: 10, contextWindow: 1_000_000, compactionLine: 500_000,
};

const DEFAULT_CODEX_RULE: CodexPricingRule = {
  prefix: "default", label: "Default Codex",
  inputPer1M: 0.06, cacheReadPer1M: 0.003, cacheWritePer1M: 0.075, outputPer1M: 0.30,
};

export const DEFAULT_SETTINGS: MonitorSettings = {
  thresholds: {
    warnContextTokens: 150_000,
    dangerContextTokens: 250_000,
    cacheDropMinContext: 20_000,
    cacheDropHitRate: 0.5,
  },
  quota: { fiveHourBudgetUsd: 15, weeklyBudgetUsd: 150 },
  pricing: [
    { ...DEFAULT_RULE, prefix: "gemini-4-neon", label: "Gemini 4 Neon" },
    { ...DEFAULT_RULE, prefix: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen",
      inputPer1M: 0.30, cacheReadPer1M: 0.03, outputPer1M: 2.50 },
    { ...DEFAULT_RULE, prefix: "gemini-4-carbon", label: "Gemini 4 Carbon",
      inputPer1M: 0.15, cacheReadPer1M: 0.015, outputPer1M: 0.60 },
    { prefix: "claude-sonnet", label: "Claude Sonnet", inputPer1M: 3, cacheReadPer1M: 0.30,
      outputPer1M: 15, contextWindow: 200_000, compactionLine: 180_000 },
    { prefix: "claude-opus", label: "Claude Opus", inputPer1M: 15, cacheReadPer1M: 1.50,
      outputPer1M: 75, contextWindow: 200_000, compactionLine: 180_000 },
    { ...DEFAULT_RULE },
  ],
  codexPricing: [
    { ...DEFAULT_CODEX_RULE, prefix: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { prefix: "gpt-6.2-astra", label: "GPT-6.2 Astra",
      inputPer1M: 0.24, cacheReadPer1M: 0.012, cacheWritePer1M: 0.30, outputPer1M: 1.20 },
    { prefix: "gpt-6.2-sol-sale", label: "GPT-6.2 Sol Sale",
      inputPer1M: 0.032, cacheReadPer1M: 0.0016, cacheWritePer1M: 0.04, outputPer1M: 0.16 },
    { prefix: "gpt-6.2-astra-sale", label: "GPT-6.2 Astra Sale",
      inputPer1M: 0.128, cacheReadPer1M: 0.0064, cacheWritePer1M: 0.16, outputPer1M: 0.64 },
    { ...DEFAULT_CODEX_RULE },
  ],
  codexPricingSyncedAt: null,
  usdToCnyRate: 7.2,
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function nonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.max(0, value) : fallback;
}

function positive(value: unknown, fallback: number): number {
  return nonNegative(value, 0) || fallback;
}

function normalizeCodexPricing(input: unknown): CodexPricingRule[] {
  const pricing = new Map<string, CodexPricingRule>();
  for (const item of Array.isArray(input) ? input : DEFAULT_SETTINGS.codexPricing) {
    const rule = record(item);
    const prefix = typeof rule.prefix === "string" ? rule.prefix.trim().toLowerCase() : "";
    if (!prefix || pricing.has(prefix)) continue;
    const fallback = DEFAULT_SETTINGS.codexPricing.find((candidate) => candidate.prefix === prefix) ?? DEFAULT_CODEX_RULE;
    pricing.set(prefix, {
      prefix,
      label: (typeof rule.label === "string" && rule.label.trim()) || (prefix === fallback.prefix ? fallback.label : prefix),
      inputPer1M: nonNegative(rule.inputPer1M, fallback.inputPer1M),
      cacheReadPer1M: nonNegative(rule.cacheReadPer1M, fallback.cacheReadPer1M),
      cacheWritePer1M: nonNegative(rule.cacheWritePer1M, fallback.cacheWritePer1M),
      outputPer1M: nonNegative(rule.outputPer1M, fallback.outputPer1M),
    });
  }
  if (!pricing.has("default")) pricing.set("default", { ...DEFAULT_CODEX_RULE });
  return [...pricing.values()];
}

function normalizeSyncedAt(value: unknown): string | null {
  if (typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value)
    || !Number.isFinite(Date.parse(value))) return null;
  const date = value.slice(0, 10);
  return new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) === date ? value : null;
}

export function normalizeSettings(input: unknown): MonitorSettings {
  const settings = record(input);
  const thresholds = record(settings.thresholds);
  const defaults = DEFAULT_SETTINGS.thresholds;
  const quota = record(settings.quota);
  const hitRate = thresholds.cacheDropHitRate;
  const pricing: ModelPricingRule[] = [];
  const inputPricing = Array.isArray(settings.pricing) ? settings.pricing : DEFAULT_SETTINGS.pricing;
  for (const item of inputPricing) {
    const rule = record(item);
    if (typeof rule.prefix !== "string" || !rule.prefix.trim()) continue;
    const prefix = rule.prefix.trim().toLowerCase();
    const fallback = DEFAULT_SETTINGS.pricing.find((candidate) => candidate.prefix === prefix) ?? DEFAULT_RULE;
    pricing.push({
      prefix,
      label: typeof rule.label === "string" && rule.label.trim()
        ? rule.label.trim() : fallback.prefix === prefix ? fallback.label : prefix,
      inputPer1M: nonNegative(rule.inputPer1M, fallback.inputPer1M),
      cacheReadPer1M: nonNegative(rule.cacheReadPer1M, fallback.cacheReadPer1M),
      outputPer1M: nonNegative(rule.outputPer1M, fallback.outputPer1M),
      contextWindow: nonNegative(rule.contextWindow, fallback.contextWindow),
      compactionLine: nonNegative(rule.compactionLine, fallback.compactionLine),
    });
  }
  if (!pricing.some((rule) => rule.prefix === "default")) pricing.push({ ...DEFAULT_RULE });

  return {
    thresholds: {
      warnContextTokens: nonNegative(thresholds.warnContextTokens, defaults.warnContextTokens),
      dangerContextTokens: nonNegative(thresholds.dangerContextTokens, defaults.dangerContextTokens),
      cacheDropMinContext: nonNegative(thresholds.cacheDropMinContext, defaults.cacheDropMinContext),
      cacheDropHitRate: typeof hitRate === "number" && Number.isFinite(hitRate)
        ? Math.min(1, Math.max(0, hitRate)) : defaults.cacheDropHitRate,
    },
    quota: {
      fiveHourBudgetUsd: positive(quota.fiveHourBudgetUsd, DEFAULT_SETTINGS.quota.fiveHourBudgetUsd),
      weeklyBudgetUsd: positive(quota.weeklyBudgetUsd, DEFAULT_SETTINGS.quota.weeklyBudgetUsd),
    },
    pricing,
    codexPricing: normalizeCodexPricing(settings.codexPricing),
    codexPricingSyncedAt: normalizeSyncedAt(settings.codexPricingSyncedAt),
    usdToCnyRate: typeof settings.usdToCnyRate === "number" && Number.isFinite(settings.usdToCnyRate)
      && settings.usdToCnyRate >= 0.01 && settings.usdToCnyRate <= 100
      ? Number(settings.usdToCnyRate.toFixed(4))
      : DEFAULT_SETTINGS.usdToCnyRate,
  };
}

export function loadSettings(dataDir: string): MonitorSettings {
  try {
    const raw = readFileSync(join(dataDir, "settings.json"), "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_SETTINGS_BYTES) {
      return normalizeSettings(undefined);
    }
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return normalizeSettings(undefined);
  }
}

export function saveSettings(
  dataDir: string, settings: unknown, antigravityDir?: string, ...externalDirs: string[]
): MonitorSettings {
  const normalized = normalizeSettings(settings);
  const serialized = JSON.stringify(normalized, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > MAX_SETTINGS_BYTES) {
    throw new RangeError(`Settings size exceeds maximum allowed limit (${MAX_SETTINGS_BYTES} bytes)`);
  }
  assertSafeSettingsDataDir(dataDir, antigravityDir, ...externalDirs);
  mkdirSync(dataDir, { recursive: true });
  const realDataDir = realpathSync(dataDir);
  assertSafeSettingsDataDir(realDataDir, antigravityDir, ...externalDirs);
  const temporaryDir = mkdtempSync(join(realDataDir, ".settings-"));
  try {
    const temporaryFile = join(temporaryDir, "settings.json");
    writeFileSync(temporaryFile, serialized, { mode: 0o600 });
    assertSafeSettingsDataDir(realDataDir, antigravityDir, ...externalDirs);
    renameSync(temporaryFile, join(realDataDir, "settings.json"));
    return normalized;
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
}

export function resetSettings(dataDir: string, antigravityDir?: string, ...externalDirs: string[]): MonitorSettings {
  return saveSettings(dataDir, DEFAULT_SETTINGS, antigravityDir, ...externalDirs);
}

function matchRule<Rule extends { prefix: string }>(model: string, pricing: readonly Rule[], defaultRule: Rule): Rule {
  const modelName = model.toLowerCase();
  let best: Rule | undefined;
  let fallback: Rule | undefined;
  for (const rule of pricing) {
    const prefix = rule.prefix.toLowerCase();
    if (prefix === "default") {
      fallback ??= rule;
    } else if (prefix && prefix.length > (best?.prefix.length ?? 0) && modelName.startsWith(prefix)) {
      best = rule;
    }
  }
  return best ?? fallback ?? { ...defaultRule };
}

export function matchPricingRule(model: string, pricing: readonly ModelPricingRule[]): ModelPricingRule {
  return matchRule(model, pricing, DEFAULT_RULE);
}

export function matchCodexPricingRule(model: string, codexPricing: readonly CodexPricingRule[]): CodexPricingRule {
  return matchRule(model, codexPricing, DEFAULT_CODEX_RULE);
}

export function mergeSyncedCodexPricing(
  currentPricing: readonly CodexPricingRule[], fetchedRules: readonly CodexPricingRule[],
): CodexPricingRule[] {
  const pricing = new Map(normalizeCodexPricing(currentPricing).map((rule) => [rule.prefix, rule]));
  for (const rule of normalizeCodexPricing(fetchedRules)) {
    if (rule.prefix !== "default") pricing.set(rule.prefix, rule);
  }
  return [...pricing.values()];
}
