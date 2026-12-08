export type TimeRange = "7d" | "30d" | "all";
export type ViewMode = "session" | "global";
export type WarningLevel = "ok" | "warn" | "danger";

export interface ThresholdSettings {
  /** Yellow warning threshold for single-turn total context (default 150000) */
  warnContextTokens: number;
  /** Red warning threshold for single-turn total context (default 250000) */
  dangerContextTokens: number;
  /** Minimum context tokens before cache drop detection triggers (default 20000) */
  cacheDropMinContext: number;
  /** Cache hit rate below this ratio triggers a cache drop alert (0..1, default 0.5) */
  cacheDropHitRate: number;
}

export interface ModelPricingRule {
  /** Case-insensitive prefix matched against transcript model name; "default" is fallback */
  prefix: string;
  label: string;
  /** USD per 1M non-cached input tokens */
  inputPer1M: number;
  /** USD per 1M cache read tokens */
  cacheReadPer1M: number;
  /** USD per 1M output tokens */
  outputPer1M: number;
  /** Theoretical model context window in tokens */
  contextWindow: number;
  /** Expected auto-compaction threshold in tokens */
  compactionLine: number;
}

export interface QuotaBudgetSettings {
  /** 5-hour rolling inference cost budget in USD (default 15) */
  fiveHourBudgetUsd: number;
  /** 7-day rolling inference cost budget in USD (default 150) */
  weeklyBudgetUsd: number;
}

export interface CodexPricingRule {
  /** Case-insensitive prefix matched against Codex model name; "default" is fallback */
  prefix: string;
  label: string;
  /** USD per 1M non-cached input tokens (MyArtHub actual base tier) */
  inputPer1M: number;
  /** USD per 1M cache read tokens */
  cacheReadPer1M: number;
  /** USD per 1M cache write tokens */
  cacheWritePer1M: number;
  /** USD per 1M output tokens */
  outputPer1M: number;
}

export interface MonitorSettings {
  thresholds: ThresholdSettings;
  quota: QuotaBudgetSettings;
  pricing: ModelPricingRule[];
  codexPricing: CodexPricingRule[];
  codexPricingSyncedAt: string | null;
  /** USD to CNY exchange rate used for dual-currency display on ask-codex/ask-dsh costs (default 7.2) */
  usdToCnyRate: number;
}

export interface QuotaWindowStats {
  windowHours: number;
  usedUsd: number;
  budgetUsd: number;
  /** Ratio usedUsd / budgetUsd (0..Infinity; e.g. 0.25 = 25%) */
  percent: number;
  turnCount: number;
  totalTokens: number;
  warningLevel: WarningLevel;
}

export interface QuotaOverview {
  fiveHour: QuotaWindowStats;
  weekly: QuotaWindowStats;
}

export interface ExternalToolStats {
  runCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  models: string[];
  /** Number of legacy plaintext logs lacking input/cache/output split (excluded from cost estimate) */
  unpricedLegacyRuns: number;
  /** Total tokens recorded in those legacy unpriced logs */
  unpricedLegacyTokens: number;
  /** Cumulative WorkBuddy credits (non-negative number); absent for other tools */
  totalCredits?: number;
}

export type ExternalToolName = "codex" | "dsh" | "workbuddy";
export type ExternalMatchSource = "env" | "transcript";

export interface ExternalRunItem {
  runId: string;
  tool: ExternalToolName;
  /** Epoch milliseconds (startedAt ?? endedAt ?? file mtime) */
  timestamp: number;
  /** ISO timestamp string */
  startedAt: string;
  mode: string;
  model: string;
  status: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  /** Single WorkBuddy run's consumed credits (non-negative number) */
  credits?: number;
  /** Single-line truncated prompt summary (max 160 chars, empty if unavailable) */
  promptPreview: string;
  /** True when attributed to a descendant subagent of the viewed conversation */
  fromSubagent: boolean;
  /** Direct conversation ID that triggered this run (when known) */
  sourceConversationId?: string;
  /** True when this run is from a legacy plaintext log lacking split token usage */
  unpricedLegacy: boolean;
  /** How this run was matched to the conversation */
  matchSource: ExternalMatchSource;
}

export interface ExternalCostSummary {
  codex: ExternalToolStats;
  dsh: ExternalToolStats;
  workbuddy: ExternalToolStats;
  totalEstimatedCostUsd: number;
  /** Per-run details (populated only on SessionDetail.externalCosts, sorted by timestamp desc) */
  runs?: ExternalRunItem[];
  /** True if runs were truncated to fit MCP structuredContent payload budget */
  runsTruncated?: boolean;
  /** Original count of matched runs before truncation */
  totalRunsOriginal?: number;
}

export interface TurnToolCall {
  name: string;
  argsPreview: string;
}

export interface TurnStep {
  turnIndex: number;
  stepIndex: number;
  createdAt: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /** inputTokens + cacheReadTokens */
  totalContextTokens: number;
  /** 0..1 */
  cacheHitRate: number;
  /** Elapsed ms since immediately preceding transcript event; null if unavailable or > 600000ms */
  durationMs: number | null;
  toolCalls: TurnToolCall[];
  toolCallCount: number;
  /** True when non-first turn has context >= cacheDropMinContext, cacheHitRate < cacheDropHitRate, and not immediately after compaction */
  isCacheDrop: boolean;
  /** True when this turn immediately follows a CHECKPOINT compaction */
  afterCompaction: boolean;
  /** Factual hint for cache drop, e.g. "模型切换", "前置报错重试", "前缀变化或缓存过期", or null */
  cacheDropHint: string | null;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
}

export interface CompactionEvent {
  stepIndex: number;
  createdAt: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  beforeContextTokens: number | null;
  afterContextTokens: number | null;
}

export interface ErrorEvent {
  stepIndex: number;
  createdAt: string;
  error: string;
}

export interface TokenTotals {
  turnCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /** Sum of (inputTokens + cacheReadTokens) across all turns */
  totalInputProcessed: number;
  /** Peak single-turn totalContextTokens */
  peakContextTokens: number;
  /** Latest turn totalContextTokens */
  latestContextTokens: number;
  /** Weighted average cache hit rate across all turns (0..1) */
  avgCacheHitRate: number;
  /** Weighted average cache hit rate excluding the first turn of each session (0..1) */
  steadyCacheHitRate: number;
  cacheDropCount: number;
  compactionCount: number;
  errorCount: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
}

export interface SessionSummary {
  conversationId: string;
  title: string;
  workspace: string;
  lastModifiedAt: string;
  isActive: boolean;
  parentConversationId: string | null;
  rootConversationId: string;
  nestingDepth: number;
  childCount: number;
  primaryModel: string;
  contextWindow: number;
  compactionLine: number;
  warningLevel: WarningLevel;
  totals: TokenTotals;
  /** Combined totals including all descendant subagents (equals totals when childCount === 0) */
  treeTotals: TokenTotals;
}

export interface SubagentSummary {
  conversationId: string;
  title: string;
  lastModifiedAt: string;
  isActive: boolean;
  nestingDepth: number;
  primaryModel: string;
  warningLevel: WarningLevel;
  totals: TokenTotals;
}

export interface SessionDetail {
  summary: SessionSummary;
  parentTitle: string | null;
  turns: TurnStep[];
  compactions: CompactionEvent[];
  errors: ErrorEvent[];
  children: SubagentSummary[];
  /** True if turns were truncated to fit MCP structuredContent payload budget */
  turnsTruncated: boolean;
  totalTurnsOriginal: number;
  /** ask-codex, ask-dsh & ask-workbuddy runs strictly attributed to this conversation (and its descendant subagents) */
  externalCosts: ExternalCostSummary;
}

export interface DailyPoint {
  /** YYYY-MM-DD in local time */
  date: string;
  sessionCount: number;
  turnCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  avgCacheHitRate: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
}

export interface ModelBreakdownItem {
  model: string;
  turnCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  peakContextTokens: number;
  avgCacheHitRate: number;
  estimatedCostUsd: number;
}

export interface GlobalOverview {
  range: TimeRange;
  sessionCount: number;
  rootSessionCount: number;
  subagentSessionCount: number;
  totals: TokenTotals;
  daily: DailyPoint[];
  byModel: ModelBreakdownItem[];
  topByPeakContext: SessionSummary[];
  lowestCacheHit: SessionSummary[];
  topByCost: SessionSummary[];
  /** ask-codex, ask-dsh & ask-workbuddy totals filtered by the selected time range */
  externalCosts: ExternalCostSummary;
}

export interface BootstrapPayload {
  initialView: ViewMode;
  range: TimeRange;
  settings: MonitorSettings;
  quota: QuotaOverview;
  externalRecent7d: ExternalCostSummary;
  sessions: SessionSummary[];
  activeSession: SessionDetail | null;
  globalOverview: GlobalOverview;
  meta: {
    generatedAt: string;
    totalTranscriptFiles: number;
    dbAvailable: boolean;
    antigravityDir: string;
  };
}
