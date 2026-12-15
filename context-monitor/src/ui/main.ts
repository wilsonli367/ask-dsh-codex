import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  BootstrapPayload,
  CodexPricingRule,
  DailyPoint,
  ExternalCostSummary,
  ExternalRunItem,
  GlobalOverview,
  ModelPricingRule,
  MonitorSettings,
  QuotaOverview,
  SessionDetail,
  SessionSummary,
  TimeRange,
  TurnStep,
  ViewMode,
  WarningLevel,
} from "../shared/types.ts";
import {
  canCrossSession as canCrossSessionFor,
  findRootConversationId,
  isConversationAllowedInSidePane,
  resolveEffectiveView,
} from "./surface-lock.ts";

type TurnFilter = "all" | "drops" | "tools" | "events";
type RankTab = "peak" | "cache" | "cost";

interface AppState {
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  view: ViewMode;
  range: TimeRange;
  searchQuery: string;
  turnFilter: TurnFilter;
  rankTab: RankTab;
  hoveredTurnIndex: number | null;
  highlightedTurnIndex: number | null;
  hoveredDayIndex: number | null;
  externalRunsExpanded: boolean;
  settingsOpen: boolean;
  settingsDraft: MonitorSettings | null;
  savingSettings: boolean;
  syncingMyArtHub: boolean;
  toast: string | null;
  data: BootstrapPayload | null;
  requestedConversationId: string | null;
  initializedSurface: boolean;
  isGlobalSurface: boolean;
  lockedRootConversationId: string | null;
}

const state: AppState = {
  loading: true,
  refreshing: false,
  error: null,
  view: "session",
  range: "7d",
  searchQuery: "",
  turnFilter: "all",
  rankTab: "peak",
  hoveredTurnIndex: null,
  highlightedTurnIndex: null,
  hoveredDayIndex: null,
  externalRunsExpanded: false,
  settingsOpen: false,
  settingsDraft: null,
  savingSettings: false,
  syncingMyArtHub: false,
  toast: null,
  data: null,
  requestedConversationId: null,
  initializedSurface: false,
  isGlobalSurface: false,
  lockedRootConversationId: null,
};

let queuedOpenRefresh: { conversationId?: string; relock?: boolean } | null = null;
let connected = false;
let connectPromise: Promise<void> | null = null;
let pendingInitialView: ViewMode | null = null;
let refreshSeq = 0;
let lastBootstrapAt = 0;

function canCrossSession(): boolean {
  return canCrossSessionFor(state);
}

let toastTimer: number | null = null;
const rootEl = document.getElementById("app") as HTMLDivElement;

const app = new App({ name: "Context Monitor", version: "1.0.0" }, {});

function showToast(msg: string) {
  state.toast = msg;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    render();
  }, 2600);
  render();
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return String(Math.round(n));
}

function fmtCompactTick(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (abs >= 1_000) return `${Number((n / 1_000).toFixed(1))}K`;
  return String(Math.round(n));
}

function fmtExact(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "0";
}

function fmtPct(rate: number): string {
  if (!Number.isFinite(rate)) return "0.0%";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 10) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

function fmtCny(usd: number, rate: number): string {
  const r = Number.isFinite(rate) && rate > 0 ? rate : 7.2;
  const cny = usd * r;
  if (!Number.isFinite(cny) || cny <= 0) return "¥0.00";
  if (cny < 0.01) return `¥${cny.toFixed(4)}`;
  return `¥${cny.toFixed(2)}`;
}

function fmtDualCost(usd: number, rate: number): string {
  return `${fmtCny(usd, rate)} (${fmtUsd(usd)})`;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${m}m${rem}s`;
}

function fmtShortTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtTimeOnly(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function warningBadge(level: WarningLevel, compact = false): string {
  if (level === "danger") {
    return `<span class="badge badge-danger">${compact ? "高危" : "建议 /compact"}</span>`;
  }
  if (level === "warn") {
    return `<span class="badge badge-warn">${compact ? "注意" : "偏高注意"}</span>`;
  }
  return `<span class="badge badge-ok">健康</span>`;
}

function cloneSettings(s: MonitorSettings): MonitorSettings {
  return {
    thresholds: { ...s.thresholds },
    quota: { ...s.quota },
    pricing: s.pricing.map((r) => ({ ...r })),
    codexPricing: s.codexPricing.map((r) => ({ ...r })),
    codexPricingSyncedAt: s.codexPricingSyncedAt,
    usdToCnyRate: s.usdToCnyRate ?? 7.2,
  };
}

function extractStructured<T>(res: unknown): T | null {
  if (!res || typeof res !== "object") return null;
  const obj = res as Record<string, unknown>;
  if (obj.structuredContent && typeof obj.structuredContent === "object") {
    return obj.structuredContent as T;
  }
  return null;
}

function ensureLockedRoot(payload: BootstrapPayload, forceRelock = false) {
  if (state.isGlobalSurface) return;
  if (state.lockedRootConversationId && !forceRelock) return;
  const activeId = payload.activeSession?.summary.conversationId ?? null;
  if (activeId) {
    state.lockedRootConversationId = findRootConversationId(
      payload.sessions,
      activeId,
      payload.activeSession
    );
  }
}

async function callRefresh(conversationId?: string, silentToast = false, relock = false) {
  if (conversationId !== undefined) {
    state.requestedConversationId = conversationId;
  }
  if (state.refreshing) {
    queuedOpenRefresh = {
      conversationId: conversationId ?? state.requestedConversationId ?? undefined,
      relock: relock || Boolean(queuedOpenRefresh?.relock),
    };
    return;
  }
  const seq = ++refreshSeq;
  state.refreshing = true;
  state.error = null;
  render();
  try {
    if (!connected) {
      await connectHost();
    }
    const allowCross = canCrossSession();
    const targetId =
      conversationId ??
      state.data?.activeSession?.summary.conversationId ??
      state.lockedRootConversationId ??
      state.requestedConversationId ??
      undefined;
    const res = await app.callServerTool({
      name: "ctx_get_bootstrap",
      arguments: {
        conversationId: targetId,
        view: allowCross ? state.view : "session",
        range: state.range,
      },
    });
    if (seq !== refreshSeq) return;
    const payload = extractStructured<BootstrapPayload>(res);
    if (!payload) throw new Error("服务端返回数据格式异常");
    if (!allowCross) {
      ensureLockedRoot(payload, relock);
      if (
        state.lockedRootConversationId &&
        payload.activeSession &&
        !isConversationAllowedInSidePane(
          payload.activeSession.summary.conversationId,
          state.lockedRootConversationId,
          payload.sessions,
          payload.activeSession
        )
      ) {
        return;
      }
    }
    const prevSessionId = state.data?.activeSession?.summary.conversationId ?? null;
    state.data = payload;
    lastBootstrapAt = Date.now();
    if (!allowCross) {
      state.view = "session";
    }
    state.loading = false;
    state.hoveredTurnIndex = null;
    state.highlightedTurnIndex = null;
    if ((payload.activeSession?.summary.conversationId ?? null) !== prevSessionId) {
      state.externalRunsExpanded = false;
    }
    if (!silentToast) showToast("已刷新最新日志");
  } catch (err) {
    if (seq !== refreshSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
    state.loading = false;
    showToast(`刷新失败：${state.error}`);
  } finally {
    if (seq === refreshSeq) {
      state.refreshing = false;
      const queued = queuedOpenRefresh;
      queuedOpenRefresh = null;
      render();
      if (queued) {
        void callRefresh(queued.conversationId, true, Boolean(queued.relock));
      }
    }
  }
}

async function selectSession(conversationId: string, switchToSession = true, allowRelock = false) {
  if (!conversationId) return;
  const allowCross = canCrossSession();
  if (!allowCross) {
    if (
      !allowRelock &&
      !isConversationAllowedInSidePane(
        conversationId,
        state.lockedRootConversationId,
        state.data?.sessions ?? [],
        state.data?.activeSession ?? null
      )
    ) {
      return;
    }
    switchToSession = true;
  }
  const seq = ++refreshSeq;
  state.refreshing = true;
  state.error = null;
  if (switchToSession) state.view = "session";
  render();
  try {
    const res = await app.callServerTool({
      name: "ctx_get_session_detail",
      arguments: { conversationId },
    });
    if (seq !== refreshSeq) return;
    const payload = extractStructured<{
      session: SessionDetail | null;
      quota?: QuotaOverview;
      externalRecent7d?: ExternalCostSummary;
      generatedAt: string;
    }>(res);
    if (!payload || !state.data) throw new Error("未获取到会话详情");
    if (!canCrossSession() && payload.session) {
      if (allowRelock) {
        state.lockedRootConversationId = findRootConversationId(
          state.data.sessions,
          payload.session.summary.conversationId,
          payload.session
        );
        state.requestedConversationId = payload.session.summary.conversationId;
      } else if (
        state.lockedRootConversationId &&
        !isConversationAllowedInSidePane(
          payload.session.summary.conversationId,
          state.lockedRootConversationId,
          state.data.sessions,
          payload.session
        )
      ) {
        return;
      }
    }
    state.data = {
      ...state.data,
      activeSession: payload.session,
      quota: payload.quota ?? state.data.quota,
      externalRecent7d: payload.externalRecent7d ?? state.data.externalRecent7d,
      meta: { ...state.data.meta, generatedAt: payload.generatedAt },
    };
    state.hoveredTurnIndex = null;
    state.highlightedTurnIndex = null;
    state.turnFilter = "all";
    state.externalRunsExpanded = false;
  } catch (err) {
    if (seq !== refreshSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
    showToast(`切换失败：${state.error}`);
  } finally {
    if (seq === refreshSeq) {
      state.refreshing = false;
      render();
    }
  }
}

async function selectRange(range: TimeRange) {
  if (state.range === range && state.data?.globalOverview.range === range) return;
  state.range = range;
  state.refreshing = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "ctx_get_global_overview",
      arguments: { range },
    });
    const payload = extractStructured<{
      overview: GlobalOverview;
      quota?: QuotaOverview;
      externalRecent7d?: ExternalCostSummary;
      generatedAt: string;
    }>(res);
    if (!payload || !state.data) throw new Error("未获取到全局总览");
    state.data = {
      ...state.data,
      range,
      globalOverview: payload.overview,
      quota: payload.quota ?? state.data.quota,
      externalRecent7d: payload.externalRecent7d ?? state.data.externalRecent7d,
      meta: { ...state.data.meta, generatedAt: payload.generatedAt },
    };
    state.hoveredDayIndex = null;
  } catch (err) {
    showToast(`切换范围失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.refreshing = false;
    render();
  }
}

async function saveSettingsDraft() {
  if (!state.settingsDraft || state.savingSettings || state.syncingMyArtHub) return;
  state.savingSettings = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "ctx_save_settings",
      arguments: { settings: state.settingsDraft },
    });
    const saved = extractStructured<{ ok: boolean; settings: MonitorSettings }>(res);
    if (!saved?.ok) throw new Error("保存配置失败");
    state.settingsOpen = false;
    state.settingsDraft = null;
    state.savingSettings = false;
    await callRefresh();
    showToast("阈值与单价已保存并重新计算");
  } catch (err) {
    state.savingSettings = false;
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    render();
  }
}

async function resetSettingsToDefault() {
  if (state.savingSettings || state.syncingMyArtHub) return;
  state.savingSettings = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "ctx_reset_settings",
      arguments: {},
    });
    const reset = extractStructured<{ ok: boolean; settings: MonitorSettings }>(res);
    if (!reset?.ok) throw new Error("恢复默认失败");
    state.settingsDraft = cloneSettings(reset.settings);
    state.savingSettings = false;
    await callRefresh();
    showToast("已恢复默认阈值与参考单价");
  } catch (err) {
    state.savingSettings = false;
    showToast(`恢复失败：${err instanceof Error ? err.message : String(err)}`);
    render();
  }
}

function mergeDraftCodexPricing(
  draftPricing: CodexPricingRule[],
  fetchedRules: CodexPricingRule[]
): CodexPricingRule[] {
  const byPrefix = new Map<string, CodexPricingRule>();
  for (const r of fetchedRules) {
    const key = r.prefix.trim().toLowerCase();
    if (key && key !== "default") byPrefix.set(key, { ...r, prefix: key });
  }
  const merged: CodexPricingRule[] = [];
  const seen = new Set<string>();
  let defaultRule: CodexPricingRule | null = null;
  for (const existing of draftPricing) {
    const key = existing.prefix.trim().toLowerCase();
    if (key === "default") {
      defaultRule = { ...existing };
      continue;
    }
    const updated = byPrefix.get(key);
    merged.push(updated ? { ...updated } : { ...existing });
    seen.add(key);
  }
  for (const [key, rule] of byPrefix) {
    if (!seen.has(key)) merged.push({ ...rule });
  }
  if (defaultRule) merged.push(defaultRule);
  return merged;
}

async function syncMyArtHubPricing() {
  if (state.syncingMyArtHub || state.savingSettings) return;
  state.syncingMyArtHub = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "ctx_sync_myarthub_pricing",
      arguments: {},
    });
    const synced = extractStructured<{
      ok: boolean;
      settings?: MonitorSettings;
      fetchedRules?: CodexPricingRule[];
      updatedCount?: number;
      error?: string;
    }>(res);
    if (!synced?.ok || !synced.settings) {
      throw new Error(synced?.error || "同步失败");
    }
    if (state.settingsDraft) {
      const nextCodexPricing = Array.isArray(synced.fetchedRules) && synced.fetchedRules.length > 0
        ? mergeDraftCodexPricing(state.settingsDraft.codexPricing, synced.fetchedRules)
        : synced.settings.codexPricing.map((r) => ({ ...r }));
      state.settingsDraft = {
        ...state.settingsDraft,
        codexPricing: nextCodexPricing,
        codexPricingSyncedAt: synced.settings.codexPricingSyncedAt,
      };
    } else {
      state.settingsDraft = cloneSettings(synced.settings);
    }
    state.syncingMyArtHub = false;
    await callRefresh(undefined, true);
    showToast(`已同步 ${synced.updatedCount ?? 0} 条 MyArtHub 单价（已保留弹窗内未保存修改）`);
  } catch (err) {
    state.syncingMyArtHub = false;
    showToast(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    render();
  }
}

/* ==================== SVG Charts ==================== */

function renderSessionChart(session: SessionDetail, settings: MonitorSettings): string {
  const turns = session.turns;
  if (turns.length === 0) {
    return `<div class="empty-state">该会话暂无模型推理轮次</div>`;
  }

  const width = 760;
  const height = 220;
  const padL = 52;
  const padR = 44;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxCtxRaw = Math.max(
    ...turns.map((t) => t.totalContextTokens),
    settings.thresholds.dangerContextTokens * 1.15,
    50_000
  );
  // Round up cleanly
  const yMax = Math.ceil(maxCtxRaw / 50_000) * 50_000;

  const xAt = (i: number) =>
    turns.length === 1 ? padL + plotW / 2 : padL + (i / (turns.length - 1)) * plotW;
  const yCtx = (v: number) => padT + plotH - Math.min(1, v / yMax) * plotH;
  const yPct = (r: number) => padT + plotH - Math.max(0, Math.min(1, r)) * plotH;

  const ctxPoints = turns.map((t, i) => `${xAt(i).toFixed(1)},${yCtx(t.totalContextTokens).toFixed(1)}`).join(" ");
  const areaPath =
    turns.length > 1
      ? `M ${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} L ${turns
          .map((t, i) => `${xAt(i).toFixed(1)},${yCtx(t.totalContextTokens).toFixed(1)}`)
          .join(" L ")} L ${xAt(turns.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} Z`
      : "";

  const hitPoints = turns.map((t, i) => `${xAt(i).toFixed(1)},${yPct(t.cacheHitRate).toFixed(1)}`).join(" ");

  // Grid ticks
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const gridLines = yTicks
    .map((ratio) => {
      const y = (padT + plotH - ratio * plotH).toFixed(1);
      const val = yMax * ratio;
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="var(--border-2)" stroke-width="1"/>
        <text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" fill="var(--text-3)" font-size="10" font-family="var(--mono)">${fmtTokens(val)}</text>
        <text x="${width - padR + 6}" y="${Number(y) + 3.5}" text-anchor="start" fill="var(--text-3)" font-size="10" font-family="var(--mono)">${Math.round(ratio * 100)}%</text>
      `;
    })
    .join("");

  // Threshold reference lines
  const warnY = yCtx(settings.thresholds.warnContextTokens);
  const dangerY = yCtx(settings.thresholds.dangerContextTokens);
  const thresholdLines = `
    ${
      settings.thresholds.warnContextTokens <= yMax
        ? `<line x1="${padL}" y1="${warnY.toFixed(1)}" x2="${width - padR}" y2="${warnY.toFixed(1)}" stroke="#f59e0b" stroke-opacity="0.55" stroke-dasharray="4 3" stroke-width="1"/>`
        : ""
    }
    ${
      settings.thresholds.dangerContextTokens <= yMax
        ? `<line x1="${padL}" y1="${dangerY.toFixed(1)}" x2="${width - padR}" y2="${dangerY.toFixed(1)}" stroke="#ef4444" stroke-opacity="0.6" stroke-dasharray="4 3" stroke-width="1"/>`
        : ""
    }
  `;

  // Compaction vertical markers (stagger label rows when adjacent markers are close)
  let lastCpLabelX = -Infinity;
  let cpRow = 0;
  const cpMarkers = turns
    .map((t, i) => {
      if (!t.afterCompaction) return "";
      const xNum = xAt(i);
      const x = xNum.toFixed(1);
      if (xNum - lastCpLabelX < 28) {
        cpRow = (cpRow + 1) % 2;
      } else {
        cpRow = 0;
      }
      lastCpLabelX = xNum;
      const labelY = padT + 10 + cpRow * 11;
      return `
        <line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke="#a855f7" stroke-width="1.5" stroke-dasharray="3 2"/>
        <text x="${x}" y="${labelY}" text-anchor="middle" fill="#a855f7" font-size="9.5" font-weight="600">压缩</text>
      `;
    })
    .join("");

  // Interactive hit dots & hover targets
  const pointElements = turns
    .map((t, i) => {
      const x = xAt(i);
      const yc = yCtx(t.totalContextTokens);
      const yp = yPct(t.cacheHitRate);
      const isSelected = state.hoveredTurnIndex === t.turnIndex || state.highlightedTurnIndex === t.turnIndex;
      const dropDot = t.isCacheDrop
        ? `<circle cx="${x.toFixed(1)}" cy="${yp.toFixed(1)}" r="${isSelected ? 6 : 4.5}" fill="#ef4444" stroke="var(--bg-2)" stroke-width="1.5"/>`
        : isSelected
          ? `<circle cx="${x.toFixed(1)}" cy="${yp.toFixed(1)}" r="4.5" fill="#22c55e" stroke="var(--bg-2)" stroke-width="1.5"/>`
          : turns.length <= 40
            ? `<circle cx="${x.toFixed(1)}" cy="${yp.toFixed(1)}" r="2.2" fill="#22c55e"/>`
            : "";
      const ctxDot = isSelected
        ? `<circle cx="${x.toFixed(1)}" cy="${yc.toFixed(1)}" r="4.5" fill="#38bdf8" stroke="var(--bg-2)" stroke-width="1.5"/>`
        : turns.length <= 40
          ? `<circle cx="${x.toFixed(1)}" cy="${yc.toFixed(1)}" r="2.2" fill="#38bdf8"/>`
          : "";
      const bandW = turns.length === 1 ? plotW : Math.max(8, plotW / turns.length);
      return `
        ${
          isSelected
            ? `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--accent)" stroke-opacity="0.35" stroke-width="1"/>`
            : ""
        }
        ${ctxDot}
        ${dropDot}
        <rect
          x="${(x - bandW / 2).toFixed(1)}"
          y="${padT}"
          width="${bandW.toFixed(1)}"
          height="${plotH}"
          fill="transparent"
          style="cursor:pointer"
          data-turn-hover="${t.turnIndex}"
          data-turn-click="${t.turnIndex}"
        />
      `;
    })
    .join("");

  // X axis labels (max 6, avoid crowding right next to the last tick)
  const xStep = Math.max(1, Math.ceil(turns.length / 6));
  const lastTurnX = xAt(turns.length - 1);
  const xLabels = turns
    .map((t, i) => {
      const isLast = i === turns.length - 1;
      if (!isLast && (i % xStep !== 0 || Math.abs(lastTurnX - xAt(i)) < 36)) return "";
      return `<text x="${xAt(i).toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="var(--text-3)" font-size="10" font-family="var(--mono)">#${t.turnIndex}</text>`;
    })
    .join("");

  const activeTurn =
    turns.find((t) => t.turnIndex === state.hoveredTurnIndex) ??
    turns.find((t) => t.turnIndex === state.highlightedTurnIndex) ??
    turns[turns.length - 1];

  return `
    <div class="chart-legend">
      <span class="legend-item"><span class="legend-swatch" style="background:#38bdf8"></span>总上下文 (左轴)</span>
      <span class="legend-item"><span class="legend-swatch" style="background:#22c55e"></span>缓存命中率 (右轴)</span>
      <span class="legend-item"><span class="legend-dot" style="background:#ef4444"></span>缓存断崖</span>
      <span class="legend-item"><span class="legend-swatch" style="background:#f59e0b"></span>黄灯 ${fmtTokens(settings.thresholds.warnContextTokens)}</span>
      <span class="legend-item"><span class="legend-swatch" style="background:#ef4444"></span>红灯 ${fmtTokens(settings.thresholds.dangerContextTokens)}</span>
    </div>
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">
        <defs>
          <linearGradient id="ctxAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.24"/>
            <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        ${gridLines}
        ${thresholdLines}
        ${cpMarkers}
        ${areaPath ? `<path d="${areaPath}" fill="url(#ctxAreaGrad)"/>` : ""}
        <polyline fill="none" stroke="#38bdf8" stroke-width="2" points="${ctxPoints}"/>
        <polyline fill="none" stroke="#22c55e" stroke-width="1.8" points="${hitPoints}"/>
        ${xLabels}
        ${pointElements}
      </svg>
    </div>
    ${
      activeTurn
        ? `<div class="chart-tooltip">
            <span>轮次 <strong>#${activeTurn.turnIndex}</strong> (${fmtTimeOnly(activeTurn.createdAt)})</span>
            <span>总上下文 <strong>${fmtTokens(activeTurn.totalContextTokens)}</strong></span>
            <span>命中率 <strong style="color:${activeTurn.isCacheDrop ? "var(--danger)" : "var(--ok)"}">${fmtPct(activeTurn.cacheHitRate)}</strong></span>
            <span>新增 <strong>${fmtTokens(activeTurn.inputTokens)}</strong> / 缓存 <strong>${fmtTokens(activeTurn.cacheReadTokens)}</strong> / 输出 <strong>${fmtTokens(activeTurn.outputTokens)}</strong></span>
            <span>耗时 <strong>${fmtDuration(activeTurn.durationMs)}</strong></span>
            ${activeTurn.isCacheDrop ? `<span class="badge badge-danger">缓存断崖：${escapeHtml(activeTurn.cacheDropHint || "缓存失效")}</span>` : ""}
            ${activeTurn.afterCompaction ? `<span class="badge badge-info">压缩后首轮</span>` : ""}
          </div>`
        : ""
    }
  `;
}

function renderDailyChart(daily: DailyPoint[]): string {
  if (daily.length === 0) {
    return `<div class="empty-state">所选时间范围内暂无会话记录</div>`;
  }

  const width = 760;
  const height = 210;
  const padL = 52;
  const padR = 44;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxTok = Math.max(
    ...daily.map((d) => d.inputTokens + d.cacheReadTokens + d.outputTokens),
    10_000
  );
  const yMax = Math.ceil(maxTok / 100_000) * 100_000 || maxTok;

  const slotW = plotW / daily.length;
  const barW = Math.max(6, Math.min(34, slotW * 0.62));
  const xCenter = (i: number) => padL + slotW * i + slotW / 2;
  const yVal = (v: number) => padT + plotH - Math.min(1, v / yMax) * plotH;
  const yPct = (r: number) => padT + plotH - Math.max(0, Math.min(1, r)) * plotH;

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((ratio) => {
      const y = (padT + plotH - ratio * plotH).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="var(--border-2)" stroke-width="1"/>
        <text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" fill="var(--text-3)" font-size="10" font-family="var(--mono)">${fmtTokens(yMax * ratio)}</text>
        <text x="${width - padR + 6}" y="${Number(y) + 3.5}" text-anchor="start" fill="var(--text-3)" font-size="10" font-family="var(--mono)">${Math.round(ratio * 100)}%</text>
      `;
    })
    .join("");

  const bars = daily
    .map((d, i) => {
      const cx = xCenter(i);
      const x = (cx - barW / 2).toFixed(1);
      const hCache = (d.cacheReadTokens / yMax) * plotH;
      const hIn = (d.inputTokens / yMax) * plotH;
      const hOut = (d.outputTokens / yMax) * plotH;
      const yCache = padT + plotH - hCache;
      const yIn = yCache - hIn;
      const yOut = yIn - hOut;
      const isHover = state.hoveredDayIndex === i;
      return `
        ${isHover ? `<rect x="${(cx - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="var(--accent)" fill-opacity="0.08"/>` : ""}
        <rect x="${x}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, hCache).toFixed(1)}" fill="#22c55e" fill-opacity="0.72"/>
        <rect x="${x}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, hIn).toFixed(1)}" fill="#38bdf8" fill-opacity="0.82"/>
        <rect x="${x}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, hOut).toFixed(1)}" fill="#a855f7" fill-opacity="0.82"/>
        <rect x="${(cx - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:pointer" data-day-hover="${i}"/>
      `;
    })
    .join("");

  const hitLine = daily
    .map((d, i) => `${xCenter(i).toFixed(1)},${yPct(d.avgCacheHitRate).toFixed(1)}`)
    .join(" ");

  const xStep = Math.max(1, Math.ceil(daily.length / 7));
  const lastDayX = xCenter(daily.length - 1);
  const xLabels = daily
    .map((d, i) => {
      const isLast = i === daily.length - 1;
      if (!isLast && (i % xStep !== 0 || Math.abs(lastDayX - xCenter(i)) < 44)) return "";
      return `<text x="${xCenter(i).toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="var(--text-3)" font-size="10" font-family="var(--mono)">${d.date.slice(5)}</text>`;
    })
    .join("");

  const activeDay =
    state.hoveredDayIndex !== null && daily[state.hoveredDayIndex]
      ? daily[state.hoveredDayIndex]
      : daily[daily.length - 1];

  return `
    <div class="chart-legend">
      <span class="legend-item"><span class="legend-dot" style="background:#22c55e"></span>缓存命中</span>
      <span class="legend-item"><span class="legend-dot" style="background:#38bdf8"></span>新增输入</span>
      <span class="legend-item"><span class="legend-dot" style="background:#a855f7"></span>输出</span>
      <span class="legend-item"><span class="legend-swatch" style="background:#f59e0b"></span>日均命中率 (右轴)</span>
    </div>
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">
        ${gridLines}
        ${bars}
        <polyline fill="none" stroke="#f59e0b" stroke-width="2" points="${hitLine}"/>
        ${daily
          .map(
            (d, i) =>
              `<circle cx="${xCenter(i).toFixed(1)}" cy="${yPct(d.avgCacheHitRate).toFixed(1)}" r="${state.hoveredDayIndex === i ? 4.5 : 2.8}" fill="#f59e0b"/>`
          )
          .join("")}
        ${xLabels}
      </svg>
    </div>
    ${
      activeDay
        ? `<div class="chart-tooltip">
            <span>日期 <strong>${activeDay.date}</strong></span>
            <span>会话 <strong>${activeDay.sessionCount}</strong> / 轮次 <strong>${activeDay.turnCount}</strong></span>
            <span>缓存命中率 <strong>${fmtPct(activeDay.avgCacheHitRate)}</strong></span>
            <span>新增 <strong>${fmtTokens(activeDay.inputTokens)}</strong> / 缓存 <strong>${fmtTokens(activeDay.cacheReadTokens)}</strong> / 输出 <strong>${fmtTokens(activeDay.outputTokens)}</strong></span>
            <span>估算费用 <strong>${fmtUsd(activeDay.estimatedCostUsd)}</strong> (省 ${fmtUsd(activeDay.cacheSavingsUsd)})</span>
          </div>`
        : ""
    }
  `;
}

/* ==================== Shared Extended KPI Row ==================== */

function quotaColor(level: WarningLevel): string {
  if (level === "danger") return "var(--danger)";
  if (level === "warn") return "var(--warn)";
  return "var(--ok)";
}

function quotaWarningLevel(percent: number): WarningLevel {
  if (percent >= 1) return "danger";
  if (percent >= 0.8) return "warn";
  return "ok";
}

function fmtExternalMode(mode: string): string {
  const m = mode.trim().toLowerCase();
  if (m === "work") return "写代码";
  if (m === "review") return "终审";
  if (m === "resume") return "续聊";
  if (m === "research") return "调研";
  if (m === "check") return "自检";
  return mode.trim() || "运行";
}

function fmtExternalStatusBadge(status: string): string {
  const s = status.trim().toLowerCase();
  if (s === "running") return `<span class="badge badge-info">运行中</span>`;
  if (s === "failed") return `<span class="badge badge-danger">失败</span>`;
  if (s === "aborted") return `<span class="badge badge-warn">已中止</span>`;
  return `<span class="badge badge-ok">完成</span>`;
}

function fmtCredits(credits: number | undefined): string {
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits <= 0) return "0 积分";
  if (credits < 0.01) return `${Number(credits.toFixed(4))} 积分`;
  return `${Number(credits.toFixed(2))} 积分`;
}

function renderExternalRunRow(run: ExternalRunItem, usdToCnyRate: number): string {
  const toolBadge =
    run.tool === "codex"
      ? `<span class="ext-pill ext-pill-codex">Codex</span>`
      : run.tool === "workbuddy"
        ? `<span class="ext-pill ext-pill-workbuddy">WorkBuddy</span>`
        : `<span class="ext-pill ext-pill-dsh">DSH</span>`;
  const modeLabel = fmtExternalMode(run.mode);
  const shortModel = run.model ? run.model.replace(/^gpt-6\.2-/i, "") : "未知模型";
  const costText =
    run.tool === "dsh"
      ? "¥0.00 ($0.00)"
      : run.tool === "workbuddy"
        ? fmtCredits(run.credits)
        : run.unpricedLegacy
          ? "未估费"
          : fmtDualCost(run.estimatedCostUsd, usdToCnyRate);
  const costMuted =
    run.tool === "dsh" ||
    run.unpricedLegacy ||
    (run.tool === "workbuddy" && !(typeof run.credits === "number" && run.credits > 0));
  const tokenTitle = run.unpricedLegacy
    ? `旧版纯文本日志，仅记录总计 ${fmtExact(run.totalTokens)} tokens（无分项）`
    : `新增输入 ${fmtExact(run.inputTokens)} · 缓存读 ${fmtExact(run.cacheReadTokens)} · 缓存写 ${fmtExact(run.cacheWriteTokens)} · 输出 ${fmtExact(run.outputTokens)}`;
  const subagentBadge = run.fromSubagent
    ? run.sourceConversationId
      ? `<button type="button" class="ext-sub-link" data-open-session="${escapeHtml(run.sourceConversationId)}" title="点击切到该子代理会话">子代理 ↗</button>`
      : `<span class="badge badge-neutral">子代理</span>`
    : "";
  const sourceBadge =
    run.matchSource === "transcript"
      ? `<span class="ext-source-tag" title="历史记录，按本对话命令输出中的日志路径精确反查归属">日志反查</span>`
      : "";
  const legacyBadge = run.unpricedLegacy
    ? `<span class="badge badge-warn" title="旧版无分项日志，仅计入次数和总 Token，未计入估费">旧日志</span>`
    : "";

  return `
    <div class="ext-run-item">
      <div class="ext-run-top">
        <div class="ext-run-left">
          ${toolBadge}
          <span class="ext-run-mode">${escapeHtml(modeLabel)}</span>
          <span class="ext-run-model mono" title="${escapeHtml(run.model || "未知模型")}">${escapeHtml(shortModel)}</span>
          ${fmtExternalStatusBadge(run.status)}
          ${subagentBadge}
          ${legacyBadge}
          ${sourceBadge}
        </div>
        <div class="ext-run-right mono">
          <span class="ext-run-time">${fmtShortTime(run.startedAt)}</span>
          <span class="ext-run-tokens" title="${escapeHtml(tokenTitle)}">${fmtTokens(run.totalTokens)}</span>
          <span class="ext-run-cost ${costMuted ? "muted" : ""}">${escapeHtml(costText)}</span>
        </div>
      </div>
      ${
        run.promptPreview
          ? `<div class="ext-run-prompt" title="${escapeHtml(run.promptPreview)}">${escapeHtml(run.promptPreview)}</div>`
          : ""
      }
    </div>
  `;
}

function renderExternalRunsCard(external: ExternalCostSummary, usdToCnyRate: number): string {
  const runs = external.runs ?? [];
  if (!runs.length) return "";
  const totalCount = external.totalRunsOriginal ?? runs.length;
  const subagentCount = runs.filter((r) => r.fromSubagent).length;
  const truncatedNote = external.runsTruncated
    ? ` · 仅展示最新 ${runs.length} / ${totalCount} 笔`
    : "";
  const subNote =
    subagentCount > 0
      ? external.runsTruncated
        ? ` · 当前展示中含 ${subagentCount} 笔子代理派单`
        : ` · 含 ${subagentCount} 笔子代理派单`
      : "";

  return `
    <div class="card ext-runs-card">
      <div class="card-header" style="margin-bottom:8px">
        <div class="card-title">
          本对话派单明细（${totalCount} 笔）
          <span class="card-subtitle" style="font-weight:400">按时间倒序${escapeHtml(subNote)}${escapeHtml(truncatedNote)}</span>
        </div>
        <button type="button" class="btn btn-ghost" data-toggle-ext-runs style="padding:3px 8px;font-size:11.5px">收起明细 ▴</button>
      </div>
      <div class="ext-runs-list">
        ${runs.map((r) => renderExternalRunRow(r, usdToCnyRate)).join("")}
      </div>
    </div>
  `;
}

function renderQuotaAndExternalRow(
  quota: QuotaOverview,
  external: ExternalCostSummary,
  scopeLabel: string,
  options?: {
    recent7dFallback?: ExternalCostSummary;
    sessionTotals?: { estimatedCostUsd: number; turnCount: number };
    quotaBudget?: { fiveHourBudgetUsd: number; weeklyBudgetUsd: number };
    usdToCnyRate?: number;
  }
): string {
  const usdToCnyRate = Number.isFinite(options?.usdToCnyRate) && (options?.usdToCnyRate ?? 0) > 0 ? options!.usdToCnyRate! : 7.2;
  const isSessionScope = Boolean(options?.sessionTotals && options?.quotaBudget);
  const fhUsed = isSessionScope ? options!.sessionTotals!.estimatedCostUsd : quota.fiveHour.usedUsd;
  const fhBudget = isSessionScope ? options!.quotaBudget!.fiveHourBudgetUsd : quota.fiveHour.budgetUsd;
  const fhTurns = isSessionScope ? options!.sessionTotals!.turnCount : quota.fiveHour.turnCount;
  const fhPercent = fhBudget > 0 ? fhUsed / fhBudget : 0;
  const fhLevel = isSessionScope ? quotaWarningLevel(fhPercent) : quota.fiveHour.warningLevel;

  const wkUsed = isSessionScope ? options!.sessionTotals!.estimatedCostUsd : quota.weekly.usedUsd;
  const wkBudget = isSessionScope ? options!.quotaBudget!.weeklyBudgetUsd : quota.weekly.budgetUsd;
  const wkTurns = isSessionScope ? options!.sessionTotals!.turnCount : quota.weekly.turnCount;
  const wkPercent = wkBudget > 0 ? wkUsed / wkBudget : 0;
  const wkLevel = isSessionScope ? quotaWarningLevel(wkPercent) : quota.weekly.warningLevel;

  const overallLevel: WarningLevel =
    fhLevel === "danger" || wkLevel === "danger"
      ? "danger"
      : fhLevel === "warn" || wkLevel === "warn"
        ? "warn"
        : "ok";
  const overallBadge = isSessionScope
    ? overallLevel === "danger"
      ? `<span class="badge badge-danger">单窗超限</span>`
      : overallLevel === "warn"
        ? `<span class="badge badge-warn">占比偏高</span>`
        : `<span class="badge badge-ok">正常</span>`
    : overallLevel === "danger"
      ? `<span class="badge badge-danger">超出预算</span>`
      : overallLevel === "warn"
        ? `<span class="badge badge-warn">接近上限</span>`
        : `<span class="badge badge-ok">充裕</span>`;

  const fhPctNum = Math.max(0, fhPercent * 100);
  const wkPctNum = Math.max(0, wkPercent * 100);
  const recent7dFallback = options?.recent7dFallback;
  const codexModels =
    external.codex.models.length > 0
      ? external.codex.models.map((m) => m.replace(/^gpt-6\.2-/i, "")).join("/")
      : "Sol/Astra";
  const wbStats = external.workbuddy ?? {
    runCount: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    cacheSavingsUsd: 0,
    models: [],
    unpricedLegacyRuns: 0,
    unpricedLegacyTokens: 0,
    totalCredits: 0,
  };
  const wbModels = wbStats.models.length > 0 ? wbStats.models.slice(0, 3).join("/") : "CodeBuddy CLI";
  const wb7d = recent7dFallback?.workbuddy;
  const legacyNote =
    external.codex.unpricedLegacyRuns > 0
      ? ` · 含 ${external.codex.unpricedLegacyRuns} 次旧日志 (${fmtTokens(external.codex.unpricedLegacyTokens)}) 无分项未估费`
      : "";
  const recent7dLegacyNote =
    recent7dFallback && recent7dFallback.codex.unpricedLegacyRuns > 0
      ? `（含 ${recent7dFallback.codex.unpricedLegacyRuns} 次旧日志未估费）`
      : "";
  const matchedRuns = isSessionScope ? (external.runs ?? []) : [];
  const totalMatchedRuns = external.totalRunsOriginal ?? matchedRuns.length;
  const subagentRunCount = matchedRuns.filter((r) => r.fromSubagent).length;
  const extBadge = isSessionScope
    ? `<span class="badge badge-info" title="按反重力对话 ID 与历史日志路径严格一一对应，MyArtHub 站内单价估费">精确对应</span>`
    : `<span class="badge badge-info">MyArtHub</span>`;

  return `
    <div class="kpi-grid-wide">
      <div class="kpi-card">
        <div class="quota-row-head">
          <span class="kpi-label">${isSessionScope ? "本窗口额度占比（5h / 每周）" : "全机推理额度估算（5h / 每周）"}</span>
          ${overallBadge}
        </div>
        <div class="quota-row">
          <div class="quota-row-head">
            <span class="quota-pct" style="color:${quotaColor(fhLevel)}">${fhPctNum.toFixed(1)}% <span class="kpi-sub" style="font-weight:400">${isSessionScope ? "占 5h 额度" : "近 5h"}</span></span>
            <span class="kpi-sub mono">${fmtUsd(fhUsed)} / ${fmtUsd(fhBudget)} · ${fhTurns} 轮</span>
          </div>
          <div class="quota-track">
            <div class="quota-fill ${fhLevel}" style="width:${Math.min(100, fhPctNum).toFixed(1)}%"></div>
          </div>
        </div>
        <div class="quota-row">
          <div class="quota-row-head">
            <span class="quota-pct" style="color:${quotaColor(wkLevel)}">${wkPctNum.toFixed(1)}% <span class="kpi-sub" style="font-weight:400">${isSessionScope ? "占每周额度" : "每周"}</span></span>
            <span class="kpi-sub mono">${fmtUsd(wkUsed)} / ${fmtUsd(wkBudget)} · ${wkTurns} 轮</span>
          </div>
          <div class="quota-track">
            <div class="quota-fill ${wkLevel}" style="width:${Math.min(100, wkPctNum).toFixed(1)}%"></div>
          </div>
        </div>
        <div class="kpi-sub" style="margin-top:4px">
          ${
            isSessionScope
              ? `全机累计：近 5h ${(quota.fiveHour.percent * 100).toFixed(1)}% (${fmtUsd(quota.fiveHour.usedUsd)}) · 每周 ${(quota.weekly.percent * 100).toFixed(1)}% (${fmtUsd(quota.weekly.usedUsd)})`
              : "全机滚动窗口本地推算 · 非官方实时配额（设置可调预算）"
          }
        </div>
      </div>

      <div class="kpi-card">
        <div class="quota-row-head">
          <span class="kpi-label">外部派单估费与积分（${escapeHtml(scopeLabel)}）</span>
          ${extBadge}
        </div>
        <div class="kpi-value ext-dual-hero">
          <span>${fmtCny(external.totalEstimatedCostUsd, usdToCnyRate)}</span>
          <span class="ext-usd-sub">${fmtUsd(external.totalEstimatedCostUsd)}${typeof wbStats.totalCredits === "number" && wbStats.totalCredits > 0 ? ` · ${fmtCredits(wbStats.totalCredits)}` : ""}</span>
        </div>
        <div class="ext-breakdown">
          <div class="ext-row">
            <span class="ext-tag">ask-codex <span class="muted" style="font-weight:400">(${escapeHtml(codexModels)})</span></span>
            <span class="mono">${fmtDualCost(external.codex.estimatedCostUsd, usdToCnyRate)} · ${external.codex.runCount} 次 · ${fmtTokens(external.codex.totalTokens)}</span>
          </div>
          <div class="ext-row">
            <span class="ext-tag">ask-dsh <span class="muted" style="font-weight:400">(WorkBuddy 暂免)</span></span>
            <span class="mono muted">¥0.00 ($0.00) · ${external.dsh.runCount} 次 · ${fmtTokens(external.dsh.totalTokens)}</span>
          </div>
          <div class="ext-row">
            <span class="ext-tag">ask-workbuddy <span class="muted" style="font-weight:400">(${escapeHtml(wbModels)})</span></span>
            <span class="mono ${!(typeof wbStats.totalCredits === "number" && wbStats.totalCredits > 0) ? "muted" : ""}">${fmtCredits(wbStats.totalCredits)} · ${wbStats.runCount} 次 · ${fmtTokens(wbStats.totalTokens)}</span>
          </div>
        </div>
        <div class="ext-card-foot">
          <div class="kpi-sub">
            ${
              recent7dFallback
                ? `全机近 7 天：Codex ${fmtDualCost(recent7dFallback.codex.estimatedCostUsd, usdToCnyRate)} (${recent7dFallback.codex.runCount} 次)${escapeHtml(recent7dLegacyNote)} · DSH ¥0.00 ($0.00) (${recent7dFallback.dsh.runCount} 次) · WB ${fmtCredits(wb7d?.totalCredits)} (${wb7d?.runCount ?? 0} 次)${escapeHtml(legacyNote)}`
                : `按 MyArtHub 站内实付基础档估算 · 汇率 1:${Number(usdToCnyRate.toFixed(2))}（缓存约省 ${fmtDualCost(external.codex.cacheSavingsUsd, usdToCnyRate)}）${escapeHtml(legacyNote)}`
            }
          </div>
          ${
            isSessionScope && matchedRuns.length > 0
              ? `<button type="button" class="ext-toggle-btn" data-toggle-ext-runs aria-expanded="${state.externalRunsExpanded ? "true" : "false"}">${state.externalRunsExpanded ? `▾ 收起派单明细（${totalMatchedRuns} 笔）` : `▸ 展开派单明细（${totalMatchedRuns} 笔${subagentRunCount > 0 ? (external.runsTruncated ? `，已展示含 ${subagentRunCount} 笔子代理` : `，含 ${subagentRunCount} 笔子代理`) : ""}）`}</button>`
              : ""
          }
        </div>
      </div>
    </div>
    ${isSessionScope && state.externalRunsExpanded ? renderExternalRunsCard(external, usdToCnyRate) : ""}
  `;
}

/* ==================== Views ==================== */

function renderSessionView(data: BootstrapPayload): string {
  const { sessions, activeSession, settings } = data;
  const showFullPicker = canCrossSession();
  const q = state.searchQuery.trim().toLowerCase();
  const activeId = activeSession?.summary.conversationId ?? "";
  const baseSidePaneSessions = sessions.filter((s) => !s.parentConversationId || s.conversationId === activeId);
  const sidePaneSessions =
    activeSession && !baseSidePaneSessions.some((s) => s.conversationId === activeSession.summary.conversationId)
      ? [activeSession.summary, ...baseSidePaneSessions]
      : baseSidePaneSessions;
  const filteredSessions = showFullPicker
    ? q
      ? sessions.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.conversationId.toLowerCase().includes(q) ||
            s.primaryModel.toLowerCase().includes(q) ||
            s.workspace.toLowerCase().includes(q)
        )
      : sessions
    : sidePaneSessions;

  const optionsHtml = filteredSessions
    .map((s) => {
      const prefix = s.parentConversationId ? "↳ [子代理] " : "";
      const activeDot = s.isActive ? "● " : "";
      const childTag = s.childCount > 0 ? ` (+${s.childCount}子)` : "";
      const label = showFullPicker
        ? `${activeDot}${prefix}${s.title}${childTag} · 峰值 ${fmtTokens(s.totals.peakContextTokens)} · 命中 ${fmtPct(s.totals.avgCacheHitRate)}`
        : `${activeDot}${prefix}${s.title}${childTag} · 峰值 ${fmtTokens(s.totals.peakContextTokens)}`;
      return `<option value="${escapeHtml(s.conversationId)}" ${s.conversationId === activeId ? "selected" : ""}>${escapeHtml(label)}</option>`;
    })
    .join("");

  const selectorCardHtml = showFullPicker
    ? `<div class="card">
        <div class="selector-row">
          <input id="sessionSearch" class="search-input" type="search" placeholder="搜标题 / 模型 / ID…" value="${escapeHtml(state.searchQuery)}" />
          <select id="sessionSelect" class="select-input">${optionsHtml || `<option value="">暂无会话</option>`}</select>
        </div>
      </div>`
    : `<div class="card">
        <div class="selector-row">
          <select id="sessionSelect" class="select-input" aria-label="切换对话会话">${optionsHtml || `<option value="">暂无会话</option>`}</select>
        </div>
      </div>`;

  if (!activeSession) {
    return `
      ${selectorCardHtml}
      <div class="card">
        <div class="empty-state">本机暂未找到可解析的对话日志</div>
      </div>
    `;
  }

  const s = activeSession.summary;
  const t = s.totals;
  const denom = Math.max(s.contextWindow, s.compactionLine, t.peakContextTokens, 1);
  const latestPct = Math.min(100, (t.latestContextTokens / denom) * 100);
  const warnPos = Math.min(98, (settings.thresholds.warnContextTokens / denom) * 100);
  const dangerPos = Math.min(98, (settings.thresholds.dangerContextTokens / denom) * 100);
  const compactPos = Math.min(98, (s.compactionLine / denom) * 100);

  const totalTok = Math.max(1, t.cacheReadTokens + t.inputTokens + t.outputTokens);
  const cacheBarW = (t.cacheReadTokens / totalTok) * 100;
  const inputBarW = (t.inputTokens / totalTok) * 100;
  const outputBarW = (t.outputTokens / totalTok) * 100;

  const filteredTurns = activeSession.turns.filter((turn) => {
    if (state.turnFilter === "drops") return turn.isCacheDrop || turn.afterCompaction;
    if (state.turnFilter === "tools") return turn.toolCallCount > 0;
    return true;
  });

  const parentBanner = s.parentConversationId
    ? `<div class="banner">
        <span>当前查看的是子代理会话（嵌套深度 ${s.nestingDepth}），父对话：<strong>${escapeHtml(activeSession.parentTitle || s.parentConversationId.slice(0, 8))}</strong></span>
        <button class="btn" data-open-session="${escapeHtml(s.parentConversationId)}">返回主对话</button>
      </div>`
    : "";

  const alertBanner =
    s.warningLevel === "danger"
      ? `<div class="banner danger">
          <span>上下文已达 <strong>${fmtTokens(t.latestContextTokens)}</strong>（超过红灯线 ${fmtTokens(settings.thresholds.dangerContextTokens)}），响应首字延迟和缓存风险上升，建议在对话里执行 <code>/compact</code> 或新开会话。</span>
        </div>`
      : s.warningLevel === "warn"
        ? `<div class="banner warn">
            <span>上下文已达 <strong>${fmtTokens(t.latestContextTokens)}</strong>（超过黄灯线 ${fmtTokens(settings.thresholds.warnContextTokens)}），接近压缩观察区，建议留意后续轮次增长。</span>
          </div>`
        : "";

  return `
    ${selectorCardHtml}

    ${parentBanner}
    ${alertBanner}

    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">
            ${s.isActive ? `<span class="badge badge-ok">活跃</span>` : ""}
            <span>${escapeHtml(s.title)}</span>
            ${warningBadge(s.warningLevel)}
          </div>
          <div class="card-subtitle mono">
            ${escapeHtml(s.primaryModel)} · ${t.turnCount} 轮 · 更新于 ${fmtShortTime(s.lastModifiedAt)} · ID ${escapeHtml(s.conversationId.slice(0, 8))}
          </div>
        </div>
        <div class="ctx-denom">
          峰值 ${fmtTokens(t.peakContextTokens)} · 压缩线 ${fmtTokens(s.compactionLine)} · 窗口 ${fmtTokens(s.contextWindow)}
        </div>
      </div>

      <div class="ctx-hero">
        <div>
          <span class="ctx-number">${fmtTokens(t.latestContextTokens)}</span>
          <span class="ctx-denom"> / ${fmtTokens(s.contextWindow)} (${((t.latestContextTokens / Math.max(1, s.contextWindow)) * 100).toFixed(1)}%)</span>
        </div>
        <div class="card-subtitle">
          当前轮精确上下文 <span class="mono">${fmtExact(t.latestContextTokens)}</span> tokens
        </div>
      </div>

      <div class="progress-track">
        <div class="progress-fill ${s.warningLevel}" style="width:${latestPct.toFixed(2)}%"></div>
        <div class="progress-marker" style="left:${warnPos.toFixed(2)}%;background:#f59e0b" title="黄灯 ${fmtTokens(settings.thresholds.warnContextTokens)}"></div>
        <div class="progress-marker" style="left:${dangerPos.toFixed(2)}%;background:#ef4444" title="红灯 ${fmtTokens(settings.thresholds.dangerContextTokens)}"></div>
        ${
          compactPos < 98
            ? `<div class="progress-marker" style="left:${compactPos.toFixed(2)}%;background:#a855f7" title="自动压缩线 ${fmtTokens(s.compactionLine)}"></div>`
            : ""
        }
      </div>
      <div class="progress-labels" data-progress-labels>
        ${[
          { pos: warnPos, color: "#f59e0b", text: fmtCompactTick(settings.thresholds.warnContextTokens), title: `黄灯 ${fmtTokens(settings.thresholds.warnContextTokens)}` },
          { pos: dangerPos, color: "#ef4444", text: fmtCompactTick(settings.thresholds.dangerContextTokens), title: `红灯 ${fmtTokens(settings.thresholds.dangerContextTokens)}` },
          ...(compactPos < 98
            ? [{ pos: compactPos, color: "#a855f7", text: `压缩 ${fmtCompactTick(s.compactionLine)}`, title: `自动压缩线 ${fmtTokens(s.compactionLine)}` }]
            : []),
        ]
          .sort((a, b) => a.pos - b.pos)
          .map(
            (m) =>
              `<span class="progress-marker-label" data-marker-pos="${m.pos.toFixed(2)}" title="${escapeHtml(m.title)}"><span class="progress-marker-dot" style="background:${m.color}"></span>${escapeHtml(m.text)}</span>`
          )
          .join("")}
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">缓存命中率（加权）</div>
        <div class="kpi-value" style="color:${t.steadyCacheHitRate < settings.thresholds.cacheDropHitRate && t.turnCount > 1 ? "var(--danger)" : "var(--ok)"}">${fmtPct(t.avgCacheHitRate)}</div>
        <div class="kpi-sub">稳态（除首轮）${fmtPct(t.steadyCacheHitRate)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Token 累计拆解</div>
        <div class="kpi-value">${fmtTokens(t.totalInputProcessed + t.outputTokens)}</div>
        <div class="kpi-sub">缓存 ${fmtTokens(t.cacheReadTokens)} · 新增 ${fmtTokens(t.inputTokens)} · 输出 ${fmtTokens(t.outputTokens)}</div>
        <div class="token-bar" title="绿=缓存命中 蓝=新增输入 紫=输出">
          <div class="token-bar-cache" style="width:${cacheBarW.toFixed(1)}%"></div>
          <div class="token-bar-input" style="width:${inputBarW.toFixed(1)}%"></div>
          <div class="token-bar-output" style="width:${outputBarW.toFixed(1)}%"></div>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">推理轮次估算费用</div>
        <div class="kpi-value">${fmtUsd(t.estimatedCostUsd)}</div>
        <div class="kpi-sub">缓存约省 ${fmtUsd(t.cacheSavingsUsd)} · 未含压缩 · 非实扣账单</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">异常与事件</div>
        <div class="kpi-value" style="color:${t.cacheDropCount > 0 ? "var(--danger)" : "var(--text-1)"}">${t.cacheDropCount} <span style="font-size:12px;font-weight:500;color:var(--text-2)">次断崖</span></div>
        <div class="kpi-sub">压缩 ${t.compactionCount} 次 · 报错重试 ${t.errorCount} 次</div>
      </div>
    </div>

    ${renderQuotaAndExternalRow(data.quota, activeSession.externalCosts, "本对话", {
      recent7dFallback: data.externalRecent7d,
      sessionTotals: t,
      quotaBudget: settings.quota,
      usdToCnyRate: settings.usdToCnyRate,
    })}

    <div class="card">
      <div class="card-header">
        <div class="card-title">逐轮上下文与缓存命中率曲线</div>
        <div class="card-subtitle">悬停看当轮明细，点击定位下方排障表${activeSession.turnsTruncated ? `（仅展示最新 ${activeSession.turns.length} / ${activeSession.totalTurnsOriginal} 轮）` : ""}</div>
      </div>
      ${renderSessionChart(activeSession, settings)}
    </div>

    ${
      activeSession.children.length > 0
        ? `<div class="card">
            <div class="card-header">
              <div class="card-title">主对话 + 子代理聚合账单（共 ${activeSession.children.length} 个子代理）</div>
              <div class="card-subtitle mono">
                合并总处理 ${fmtTokens(s.treeTotals.totalInputProcessed + s.treeTotals.outputTokens)} · 合并估算 ${fmtUsd(s.treeTotals.estimatedCostUsd)} · 合并命中 ${fmtPct(s.treeTotals.avgCacheHitRate)}
              </div>
            </div>
            <div class="sub-list">
              ${activeSession.children
                .map(
                  (c) => `
                  <div class="sub-item" data-open-session="${escapeHtml(c.conversationId)}">
                    <div>
                      <div style="font-weight:500">${c.isActive ? "● " : ""}${escapeHtml(c.title)}</div>
                      <div class="card-subtitle mono">${escapeHtml(c.primaryModel)} · ${c.totals.turnCount} 轮 · 峰值 ${fmtTokens(c.totals.peakContextTokens)}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px">
                      <span class="mono muted">命中 ${fmtPct(c.totals.avgCacheHitRate)}</span>
                      <span class="mono">${fmtUsd(c.totals.estimatedCostUsd)}</span>
                      ${warningBadge(c.warningLevel, true)}
                    </div>
                  </div>
                `
                )
                .join("")}
            </div>
          </div>`
        : ""
    }

    <div class="card">
      <div class="card-header">
        <div class="card-title">逐轮排障明细</div>
        <div class="segmented">
          <button class="seg-btn ${state.turnFilter === "all" ? "active" : ""}" data-turn-filter="all">全部 (${activeSession.turns.length})</button>
          <button class="seg-btn ${state.turnFilter === "drops" ? "active" : ""}" data-turn-filter="drops">断崖/压缩 (${activeSession.turns.filter((x) => x.isCacheDrop || x.afterCompaction).length})</button>
          <button class="seg-btn ${state.turnFilter === "tools" ? "active" : ""}" data-turn-filter="tools">含工具 (${activeSession.turns.filter((x) => x.toolCallCount > 0).length})</button>
          <button class="seg-btn ${state.turnFilter === "events" ? "active" : ""}" data-turn-filter="events">报错/压缩日志 (${activeSession.errors.length + activeSession.compactions.length})</button>
        </div>
      </div>

      ${
        state.turnFilter === "events"
          ? renderEventsList(activeSession)
          : renderTurnsTable(filteredTurns)
      }
    </div>
  `;
}

function renderEventsList(session: SessionDetail): string {
  if (session.compactions.length === 0 && session.errors.length === 0) {
    return `<div class="empty-state">该会话没有压缩检查点或报错重试记录</div>`;
  }
  const items: Array<{ stepIndex: number; html: string }> = [];
  for (const cp of session.compactions) {
    items.push({
      stepIndex: cp.stepIndex,
      html: `<div class="event-item cp">
        <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:3px">
          <strong>压缩检查点 CHECKPOINT（Step #${cp.stepIndex}）</strong>
          <span class="mono muted">${fmtShortTime(cp.createdAt)}</span>
        </div>
        <div class="mono muted">
          压缩前 ${cp.beforeContextTokens !== null ? fmtTokens(cp.beforeContextTokens) : "—"} → 压缩后 ${cp.afterContextTokens !== null ? fmtTokens(cp.afterContextTokens) : "—"} · 压缩消耗：新增 ${fmtTokens(cp.inputTokens)} / 缓存 ${fmtTokens(cp.cacheReadTokens)} / 输出 ${fmtTokens(cp.outputTokens)}
        </div>
      </div>`,
    });
  }
  for (const er of session.errors) {
    items.push({
      stepIndex: er.stepIndex,
      html: `<div class="event-item err">
        <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:3px">
          <strong style="color:var(--danger)">报错重试 ERROR（Step #${er.stepIndex}）</strong>
          <span class="mono muted">${fmtShortTime(er.createdAt)}</span>
        </div>
        <div class="mono" style="word-break:break-all;color:var(--text-2)">${escapeHtml(er.error)}</div>
      </div>`,
    });
  }
  items.sort((a, b) => b.stepIndex - a.stepIndex);
  return `<div class="event-list">${items.map((x) => x.html).join("")}</div>`;
}

function renderTurnsTable(turns: TurnStep[]): string {
  if (turns.length === 0) {
    return `<div class="empty-state">当前筛选条件下没有匹配的轮次</div>`;
  }
  const rows = [...turns]
    .reverse()
    .map((t) => {
      const rowCls = [
        t.isCacheDrop ? "row-drop" : "",
        state.highlightedTurnIndex === t.turnIndex ? "row-highlight" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const toolsHtml =
        t.toolCalls.length > 0
          ? `<div class="tool-pills">${t.toolCalls
              .slice(0, 6)
              .map(
                (tc) =>
                  `<span class="tool-pill" title="${escapeHtml(tc.argsPreview)}">${escapeHtml(tc.name)}</span>`
              )
              .join("")}${t.toolCalls.length > 6 ? `<span class="tool-pill">+${t.toolCalls.length - 6}</span>` : ""}</div>`
          : `<span class="muted">—</span>`;
      const statusTag = t.isCacheDrop
        ? `<div style="margin-top:3px"><span class="badge badge-danger">断崖：${escapeHtml(t.cacheDropHint || "缓存失效")}</span></div>`
        : t.afterCompaction
          ? `<div style="margin-top:3px"><span class="badge badge-info">压缩后首轮</span></div>`
          : "";
      return `
        <tr id="turn-row-${t.turnIndex}" class="${rowCls}">
          <td class="num">#${t.turnIndex}</td>
          <td class="mono muted" style="white-space:nowrap">${fmtTimeOnly(t.createdAt)}</td>
          <td class="mono" style="white-space:nowrap">${escapeHtml(t.model)}</td>
          <td class="num"><strong>${fmtTokens(t.totalContextTokens)}</strong></td>
          <td class="num" style="color:${t.isCacheDrop ? "var(--danger)" : "var(--ok)"}">${fmtPct(t.cacheHitRate)}${statusTag}</td>
          <td class="num">${fmtTokens(t.inputTokens)}</td>
          <td class="num">${fmtTokens(t.cacheReadTokens)}</td>
          <td class="num">${fmtTokens(t.outputTokens)}</td>
          <td class="num muted">${fmtDuration(t.durationMs)}</td>
          <td>${toolsHtml}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th class="num">轮次</th>
            <th>时间</th>
            <th>模型</th>
            <th class="num">总上下文</th>
            <th class="num">命中率</th>
            <th class="num">新增输入</th>
            <th class="num">缓存命中</th>
            <th class="num">输出</th>
            <th class="num">耗时</th>
            <th>工具调用</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderGlobalView(data: BootstrapPayload): string {
  const g = data.globalOverview;
  const gt = g.totals;
  const rankList: SessionSummary[] =
    state.rankTab === "peak"
      ? g.topByPeakContext
      : state.rankTab === "cache"
        ? g.lowestCacheHit
        : g.topByCost;

  return `
    <div class="card">
      <div class="card-header" style="margin-bottom:0">
        <div>
          <div class="card-title">全局消耗与缓存总览</div>
          <div class="card-subtitle">已扫描本机 ${data.meta.totalTranscriptFiles} 份日志 · 当前范围内 ${g.sessionCount} 个会话（主对话 ${g.rootSessionCount} / 子代理 ${g.subagentSessionCount}）</div>
        </div>
        <div class="segmented">
          <button class="seg-btn ${g.range === "7d" ? "active" : ""}" data-range="7d">近 7 天</button>
          <button class="seg-btn ${g.range === "30d" ? "active" : ""}" data-range="30d">近 30 天</button>
          <button class="seg-btn ${g.range === "all" ? "active" : ""}" data-range="all">全部</button>
        </div>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">加权缓存命中率</div>
        <div class="kpi-value" style="color:var(--ok)">${fmtPct(gt.avgCacheHitRate)}</div>
        <div class="kpi-sub">稳态（除首轮）${fmtPct(gt.steadyCacheHitRate)} · 断崖 ${gt.cacheDropCount} 次</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">总处理 Token</div>
        <div class="kpi-value">${fmtTokens(gt.totalInputProcessed + gt.outputTokens)}</div>
        <div class="kpi-sub">缓存 ${fmtTokens(gt.cacheReadTokens)} · 新增 ${fmtTokens(gt.inputTokens)} · 输出 ${fmtTokens(gt.outputTokens)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">历史峰值上下文</div>
        <div class="kpi-value">${fmtTokens(gt.peakContextTokens)}</div>
        <div class="kpi-sub">共 ${gt.turnCount} 轮推理 · 压缩 ${gt.compactionCount} 次 · 报错 ${gt.errorCount} 次</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">推理轮次估算总费用</div>
        <div class="kpi-value">${fmtUsd(gt.estimatedCostUsd)}</div>
        <div class="kpi-sub">缓存累计省 ${fmtUsd(gt.cacheSavingsUsd)} · 未含压缩 · 非实扣账单</div>
      </div>
    </div>

    ${renderQuotaAndExternalRow(
      data.quota,
      g.externalCosts,
      g.range === "7d" ? "近 7 天" : g.range === "30d" ? "近 30 天" : "全部",
      { usdToCnyRate: data.settings.usdToCnyRate }
    )}

    <div class="card">
      <div class="card-header">
        <div class="card-title">每日消耗与缓存命中率趋势</div>
        <div class="card-subtitle">悬停柱状图查看单日拆解</div>
      </div>
      ${renderDailyChart(g.daily)}
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">按模型分布</div>
      </div>
      ${
        g.byModel.length === 0
          ? `<div class="empty-state">暂无模型统计</div>`
          : `<div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>模型</th>
                    <th class="num">轮次</th>
                    <th class="num">峰值上下文</th>
                    <th class="num">平均命中率</th>
                    <th class="num">新增输入</th>
                    <th class="num">缓存命中</th>
                    <th class="num">输出</th>
                    <th class="num">估算费用</th>
                  </tr>
                </thead>
                <tbody>
                  ${g.byModel
                    .map(
                      (m) => `
                    <tr>
                      <td class="mono">${escapeHtml(m.model)}</td>
                      <td class="num">${m.turnCount}</td>
                      <td class="num">${fmtTokens(m.peakContextTokens)}</td>
                      <td class="num" style="color:var(--ok)">${fmtPct(m.avgCacheHitRate)}</td>
                      <td class="num">${fmtTokens(m.inputTokens)}</td>
                      <td class="num">${fmtTokens(m.cacheReadTokens)}</td>
                      <td class="num">${fmtTokens(m.outputTokens)}</td>
                      <td class="num"><strong>${fmtUsd(m.estimatedCostUsd)}</strong></td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">重点会话排行（点击进入单对话诊断）</div>
        <div class="segmented">
          <button class="seg-btn ${state.rankTab === "peak" ? "active" : ""}" data-rank-tab="peak">峰值上下文 Top</button>
          <button class="seg-btn ${state.rankTab === "cache" ? "active" : ""}" data-rank-tab="cache">命中率最低 Top</button>
          <button class="seg-btn ${state.rankTab === "cost" ? "active" : ""}" data-rank-tab="cost">估算费用 Top</button>
        </div>
      </div>
      ${
        rankList.length === 0
          ? `<div class="empty-state">暂无符合条件的会话</div>`
          : `<div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>对话标题</th>
                    <th>模型</th>
                    <th class="num">轮次</th>
                    <th class="num">峰值上下文</th>
                    <th class="num">稳态命中率</th>
                    <th class="num">断崖</th>
                    <th class="num">估算费用</th>
                  </tr>
                </thead>
                <tbody>
                  ${rankList
                    .map(
                      (s) => `
                    <tr class="clickable" data-open-session="${escapeHtml(s.conversationId)}">
                      <td>
                        <div class="session-title-cell" title="${escapeHtml(s.title)}">
                          ${s.parentConversationId ? `<span class="badge badge-neutral">子代理</span> ` : ""}
                          ${escapeHtml(s.title)}
                        </div>
                      </td>
                      <td class="mono muted" style="white-space:nowrap">${escapeHtml(s.primaryModel)}</td>
                      <td class="num">${s.totals.turnCount}</td>
                      <td class="num"><strong>${fmtTokens(s.totals.peakContextTokens)}</strong> ${warningBadge(s.warningLevel, true)}</td>
                      <td class="num" style="color:${s.totals.steadyCacheHitRate < data.settings.thresholds.cacheDropHitRate ? "var(--danger)" : "var(--ok)"}">${fmtPct(s.totals.steadyCacheHitRate)}</td>
                      <td class="num" style="color:${s.totals.cacheDropCount > 0 ? "var(--danger)" : "var(--text-3)"}">${s.totals.cacheDropCount}</td>
                      <td class="num">${fmtUsd(s.totals.estimatedCostUsd)}</td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </div>
  `;
}

function renderSettingsModal(): string {
  if (!state.settingsOpen || !state.settingsDraft) return "";
  const draft = state.settingsDraft;
  const th = draft.thresholds;

  return `
    <div class="modal-backdrop" id="settingsBackdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-label="阈值与单价设置">
        <div class="modal-header">
          <div class="card-title">阈值与模型单价设置（持久化保存）</div>
          <button class="btn btn-ghost" id="closeSettingsBtn">关闭</button>
        </div>
        <div class="modal-body">
          <div>
            <div class="card-title" style="margin-bottom:8px">上下文与缓存预警阈值</div>
            <div class="form-grid">
              <div class="field">
                <label>黄灯警戒线（K tokens）</label>
                <input class="num-input" type="number" min="10" step="10" data-th="warnK" value="${Math.round(th.warnContextTokens / 1000)}" />
              </div>
              <div class="field">
                <label>红灯建议 /compact（K tokens）</label>
                <input class="num-input" type="number" min="20" step="10" data-th="dangerK" value="${Math.round(th.dangerContextTokens / 1000)}" />
              </div>
              <div class="field">
                <label>断崖检测最低上下文（K tokens）</label>
                <input class="num-input" type="number" min="1" step="5" data-th="dropMinK" value="${Math.round(th.cacheDropMinContext / 1000)}" />
              </div>
              <div class="field">
                <label>断崖命中率红线（%）</label>
                <input class="num-input" type="number" min="1" max="99" step="5" data-th="dropPct" value="${Math.round(th.cacheDropHitRate * 100)}" />
              </div>
            </div>
          </div>

          <div>
            <div class="card-title" style="margin-bottom:8px">推理额度预算上限（本地推算基准 · USD）</div>
            <div class="form-grid">
              <div class="field">
                <label>每 5 小时预算（USD）</label>
                <input class="num-input" type="number" min="1" step="1" data-qt="fiveHour" value="${draft.quota.fiveHourBudgetUsd}" />
              </div>
              <div class="field">
                <label>每周（7 天）预算（USD）</label>
                <input class="num-input" type="number" min="1" step="10" data-qt="weekly" value="${draft.quota.weeklyBudgetUsd}" />
              </div>
              <div class="field">
                <label>美元兑人民币汇率（USD → CNY）</label>
                <input class="num-input" type="number" min="0.01" max="100" step="0.05" data-qt="usdToCnyRate" value="${draft.usdToCnyRate ?? 7.2}" />
              </div>
            </div>
          </div>

          <div>
            <div class="card-header" style="margin-bottom:6px">
              <div>
                <div class="card-title">模型窗口上限与参考单价（USD / 1M tokens）</div>
                <div class="card-subtitle">按模型名前缀最长匹配；仅供本地估算参考，不代表实际账单扣费</div>
              </div>
              <button class="btn" id="addPricingRowBtn">+ 新增模型规则</button>
            </div>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>前缀</th>
                    <th>显示名</th>
                    <th>输入</th>
                    <th>缓存读</th>
                    <th>输出</th>
                    <th>窗口(K)</th>
                    <th>压缩线(K)</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${draft.pricing
                    .map(
                      (r, idx) => `
                    <tr>
                      <td><input class="pricing-row-input" data-pr-idx="${idx}" data-pr-key="prefix" value="${escapeHtml(r.prefix)}" ${r.prefix === "default" ? "disabled" : ""} /></td>
                      <td><input class="pricing-row-input" data-pr-idx="${idx}" data-pr-key="label" value="${escapeHtml(r.label)}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.01" min="0" data-pr-idx="${idx}" data-pr-key="inputPer1M" value="${r.inputPer1M}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.005" min="0" data-pr-idx="${idx}" data-pr-key="cacheReadPer1M" value="${r.cacheReadPer1M}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.05" min="0" data-pr-idx="${idx}" data-pr-key="outputPer1M" value="${r.outputPer1M}" /></td>
                      <td><input class="pricing-row-input" type="number" step="50" min="10" data-pr-idx="${idx}" data-pr-key="contextWindowK" value="${Math.round(r.contextWindow / 1000)}" /></td>
                      <td><input class="pricing-row-input" type="number" step="10" min="10" data-pr-idx="${idx}" data-pr-key="compactionLineK" value="${Math.round(r.compactionLine / 1000)}" /></td>
                      <td>
                        ${
                          r.prefix === "default"
                            ? `<span class="muted" style="font-size:11px">兜底</span>`
                            : `<button class="btn btn-ghost" data-del-pr="${idx}">删</button>`
                        }
                      </td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <div class="card-header" style="margin-bottom:6px">
              <div>
                <div class="card-title">ask-codex 模型单价（MyArtHub 站内实付基础档 · USD / 1M tokens）</div>
                <div class="card-subtitle">ask-dsh 反代 WorkBuddy 固定按 $0.00 处理${draft.codexPricingSyncedAt ? ` · 上次同步 ${fmtShortTime(draft.codexPricingSyncedAt)}` : " · 当前使用内置预设"}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn" id="syncMyArtHubBtn" ${state.syncingMyArtHub || state.savingSettings ? "disabled" : ""}>${state.syncingMyArtHub ? "同步中…" : "↻ 从 myarthub.top 同步"}</button>
                <button class="btn" id="addCodexPricingRowBtn">+ 新增规则</button>
              </div>
            </div>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>前缀</th>
                    <th>显示名</th>
                    <th>输入</th>
                    <th>缓存读</th>
                    <th>缓存写</th>
                    <th>输出</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${draft.codexPricing
                    .map(
                      (r, idx) => `
                    <tr>
                      <td><input class="pricing-row-input" data-cpr-idx="${idx}" data-cpr-key="prefix" value="${escapeHtml(r.prefix)}" ${r.prefix === "default" ? "disabled" : ""} /></td>
                      <td><input class="pricing-row-input" data-cpr-idx="${idx}" data-cpr-key="label" value="${escapeHtml(r.label)}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.005" min="0" data-cpr-idx="${idx}" data-cpr-key="inputPer1M" value="${r.inputPer1M}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.001" min="0" data-cpr-idx="${idx}" data-cpr-key="cacheReadPer1M" value="${r.cacheReadPer1M}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.005" min="0" data-cpr-idx="${idx}" data-cpr-key="cacheWritePer1M" value="${r.cacheWritePer1M}" /></td>
                      <td><input class="pricing-row-input" type="number" step="0.01" min="0" data-cpr-idx="${idx}" data-cpr-key="outputPer1M" value="${r.outputPer1M}" /></td>
                      <td>
                        ${
                          r.prefix === "default"
                            ? `<span class="muted" style="font-size:11px">兜底</span>`
                            : `<button class="btn btn-ghost" data-del-cpr="${idx}">删</button>`
                        }
                      </td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn" id="resetSettingsBtn" ${state.savingSettings || state.syncingMyArtHub ? "disabled" : ""}>恢复默认</button>
          <div style="display:flex;gap:8px">
            <button class="btn" id="cancelSettingsBtn">取消</button>
            <button class="btn btn-primary" id="saveSettingsBtn" ${state.savingSettings || state.syncingMyArtHub ? "disabled" : ""}>${state.savingSettings ? "保存中…" : "保存并生效"}</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

/* ==================== Main Render & Event Binding ==================== */

function render() {
  if (state.loading && !state.data) {
    rootEl.innerHTML = `
      <div class="loading-screen">
        <div class="spinner"></div>
        <div class="loading-text">正在读取本机反重力上下文数据…</div>
      </div>
    `;
    return;
  }

  if (!state.data) {
    rootEl.innerHTML = `
      <div class="main">
        <div class="card empty-state">
          <div style="margin-bottom:10px">加载失败：${escapeHtml(state.error || "未知错误")}</div>
          <button class="btn btn-primary" id="retryBtn">重试读取</button>
        </div>
      </div>
    `;
    document.getElementById("retryBtn")?.addEventListener("click", () => callRefresh());
    return;
  }

  const data = state.data;
  const allowCross = canCrossSession();
  const effectiveView = resolveEffectiveView(state.view, state);
  rootEl.innerHTML = `
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand">
          <span class="brand-dot"></span>
          <span>Context Monitor</span>
        </div>
        ${
          allowCross
            ? `<div class="segmented" role="tablist" aria-label="视图切换">
                <button class="seg-btn ${effectiveView === "session" ? "active" : ""}" data-view="session">单对话诊断</button>
                <button class="seg-btn ${effectiveView === "global" ? "active" : ""}" data-view="global">全局总览</button>
              </div>`
            : ""
        }
      </div>
      <div class="topbar-right">
        <span class="meta-stamp" title="上次读取时间">更新 ${fmtTimeOnly(data.meta.generatedAt)}</span>
        <button class="btn" id="refreshBtn" ${state.refreshing ? "disabled" : ""}>${state.refreshing ? "读取中…" : "↻ 刷新"}</button>
        <button class="btn" id="openSettingsBtn">⚙ 设置</button>
      </div>
    </header>
    <main class="main">
      ${effectiveView === "session" ? renderSessionView(data) : renderGlobalView(data)}
    </main>
    ${renderSettingsModal()}
    ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
  `;

  bindEvents();
  layoutProgressLabels();
}

function layoutProgressLabels() {
  const containers = rootEl.querySelectorAll<HTMLElement>("[data-progress-labels]");
  containers.forEach((container) => {
    container.classList.remove("stacked");
    const labels = Array.from(container.querySelectorAll<HTMLElement>("[data-marker-pos]"));
    if (labels.length === 0) return;
    const trackW = container.clientWidth;
    if (trackW <= 0) return;
    const gap = 8;
    const items = labels.map((el) => ({
      el,
      pos: Number(el.dataset.markerPos || "0"),
      w: el.getBoundingClientRect().width,
      left: 0,
    }));
    const totalNeeded = items.reduce((sum, it) => sum + it.w, 0) + gap * Math.max(0, items.length - 1);
    if (totalNeeded > trackW) {
      container.classList.add("stacked");
      items.forEach((it) => {
        it.el.style.left = "";
      });
      return;
    }
    for (const it of items) {
      it.left = Math.max(0, Math.min(trackW - it.w, (it.pos / 100) * trackW - it.w / 2));
    }
    for (let i = 1; i < items.length; i++) {
      const minLeft = items[i - 1].left + items[i - 1].w + gap;
      if (items[i].left < minLeft) items[i].left = minLeft;
    }
    const last = items[items.length - 1];
    if (last.left + last.w > trackW) {
      last.left = trackW - last.w;
      for (let i = items.length - 2; i >= 0; i--) {
        const maxLeft = items[i + 1].left - items[i].w - gap;
        if (items[i].left > maxLeft) items[i].left = Math.max(0, maxLeft);
      }
    }
    for (const it of items) {
      it.el.style.left = `${it.left.toFixed(1)}px`;
    }
  });
}

function bindEvents() {
  // View switch
  rootEl.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!canCrossSession()) return;
      const next = btn.dataset.view as ViewMode;
      if (next && next !== state.view) {
        state.view = next;
        render();
      }
    });
  });

  // Refresh
  document.getElementById("refreshBtn")?.addEventListener("click", () => {
    void callRefresh();
  });

  // Open settings
  document.getElementById("openSettingsBtn")?.addEventListener("click", () => {
    if (!state.data) return;
    state.settingsDraft = cloneSettings(state.data.settings);
    state.settingsOpen = true;
    render();
  });

  // Session search & select
  const searchEl = document.getElementById("sessionSearch") as HTMLInputElement | null;
  if (searchEl) {
    searchEl.addEventListener("input", () => {
      const pos = searchEl.selectionStart;
      state.searchQuery = searchEl.value;
      render();
      const restored = document.getElementById("sessionSearch") as HTMLInputElement | null;
      if (restored) {
        restored.focus();
        if (pos !== null) restored.setSelectionRange(pos, pos);
      }
    });
  }

  const selectEl = document.getElementById("sessionSelect") as HTMLSelectElement | null;
  if (selectEl) {
    selectEl.addEventListener("change", () => {
      if (selectEl.value) void selectSession(selectEl.value, true, !canCrossSession());
    });
  }

  // Open session (from subagents, parent button, or global ranking)
  rootEl.querySelectorAll<HTMLElement>("[data-open-session]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.openSession;
      if (id) void selectSession(id, true);
    });
  });

  // Toggle external runs detail card
  rootEl.querySelectorAll<HTMLButtonElement>("[data-toggle-ext-runs]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.externalRunsExpanded = !state.externalRunsExpanded;
      render();
    });
  });

  // Turn filter
  rootEl.querySelectorAll<HTMLButtonElement>("[data-turn-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.turnFilter = (btn.dataset.turnFilter as TurnFilter) || "all";
      render();
    });
  });

  // Session chart hover & click
  rootEl.querySelectorAll<SVGRectElement>("[data-turn-hover]").forEach((rect) => {
    rect.addEventListener("mouseenter", () => {
      const idx = Number(rect.dataset.turnHover);
      if (Number.isFinite(idx) && state.hoveredTurnIndex !== idx) {
        state.hoveredTurnIndex = idx;
        render();
      }
    });
    rect.addEventListener("click", () => {
      const idx = Number(rect.dataset.turnClick);
      if (Number.isFinite(idx)) {
        state.highlightedTurnIndex = idx;
        state.turnFilter = "all";
        render();
        document.getElementById(`turn-row-${idx}`)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }
    });
  });

  // Global range switch
  rootEl.querySelectorAll<HTMLButtonElement>("[data-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const r = btn.dataset.range as TimeRange;
      if (r) void selectRange(r);
    });
  });

  // Global rank tab
  rootEl.querySelectorAll<HTMLButtonElement>("[data-rank-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.rankTab = (btn.dataset.rankTab as RankTab) || "peak";
      render();
    });
  });

  // Global daily chart hover
  rootEl.querySelectorAll<SVGRectElement>("[data-day-hover]").forEach((rect) => {
    rect.addEventListener("mouseenter", () => {
      const idx = Number(rect.dataset.dayHover);
      if (Number.isFinite(idx) && state.hoveredDayIndex !== idx) {
        state.hoveredDayIndex = idx;
        render();
      }
    });
  });

  // Settings modal bindings
  if (state.settingsOpen && state.settingsDraft) {
    const closeModal = () => {
      state.settingsOpen = false;
      state.settingsDraft = null;
      render();
    };
    document.getElementById("closeSettingsBtn")?.addEventListener("click", closeModal);
    document.getElementById("cancelSettingsBtn")?.addEventListener("click", closeModal);
    document.getElementById("settingsBackdrop")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeModal();
    });
    document.getElementById("saveSettingsBtn")?.addEventListener("click", () => {
      void saveSettingsDraft();
    });
    document.getElementById("resetSettingsBtn")?.addEventListener("click", () => {
      void resetSettingsToDefault();
    });

    rootEl.querySelectorAll<HTMLInputElement>("[data-th]").forEach((input) => {
      input.addEventListener("input", () => {
        if (!state.settingsDraft) return;
        const val = Number(input.value);
        if (!Number.isFinite(val)) return;
        const key = input.dataset.th;
        if (key === "warnK") state.settingsDraft.thresholds.warnContextTokens = Math.max(1000, Math.round(val * 1000));
        if (key === "dangerK") state.settingsDraft.thresholds.dangerContextTokens = Math.max(1000, Math.round(val * 1000));
        if (key === "dropMinK") state.settingsDraft.thresholds.cacheDropMinContext = Math.max(0, Math.round(val * 1000));
        if (key === "dropPct") state.settingsDraft.thresholds.cacheDropHitRate = Math.max(0.01, Math.min(0.99, val / 100));
      });
    });

    rootEl.querySelectorAll<HTMLInputElement>("[data-qt]").forEach((input) => {
      input.addEventListener("input", () => {
        if (!state.settingsDraft) return;
        const val = Number(input.value);
        if (!Number.isFinite(val) || val <= 0) return;
        const key = input.dataset.qt;
        if (key === "fiveHour") state.settingsDraft.quota.fiveHourBudgetUsd = val;
        if (key === "weekly") state.settingsDraft.quota.weeklyBudgetUsd = val;
        if (key === "usdToCnyRate") state.settingsDraft.usdToCnyRate = Math.min(100, Math.max(0.01, val));
      });
    });

    document.getElementById("syncMyArtHubBtn")?.addEventListener("click", () => {
      void syncMyArtHubPricing();
    });

    rootEl.querySelectorAll<HTMLInputElement>("[data-cpr-idx]").forEach((input) => {
      input.addEventListener("input", () => {
        if (!state.settingsDraft) return;
        const idx = Number(input.dataset.cprIdx);
        const key = input.dataset.cprKey;
        const row = state.settingsDraft.codexPricing[idx];
        if (!row || !key) return;
        if (key === "prefix") row.prefix = input.value.trim().toLowerCase();
        else if (key === "label") row.label = input.value;
        else {
          const num = Number(input.value);
          if (!Number.isFinite(num) || num < 0) return;
          if (key === "inputPer1M") row.inputPer1M = num;
          else if (key === "cacheReadPer1M") row.cacheReadPer1M = num;
          else if (key === "cacheWritePer1M") row.cacheWritePer1M = num;
          else if (key === "outputPer1M") row.outputPer1M = num;
        }
      });
    });

    document.getElementById("addCodexPricingRowBtn")?.addEventListener("click", () => {
      if (!state.settingsDraft) return;
      const newRule: CodexPricingRule = {
        prefix: "gpt-6.2-custom",
        label: "Custom Codex",
        inputPer1M: 0.06,
        cacheReadPer1M: 0.003,
        cacheWritePer1M: 0.075,
        outputPer1M: 0.30,
      };
      const defaultIdx = state.settingsDraft.codexPricing.findIndex((r) => r.prefix === "default");
      if (defaultIdx >= 0) {
        state.settingsDraft.codexPricing.splice(defaultIdx, 0, newRule);
      } else {
        state.settingsDraft.codexPricing.push(newRule);
      }
      render();
    });

    rootEl.querySelectorAll<HTMLButtonElement>("[data-del-cpr]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.settingsDraft) return;
        const idx = Number(btn.dataset.delCpr);
        if (Number.isFinite(idx) && state.settingsDraft.codexPricing[idx]?.prefix !== "default") {
          state.settingsDraft.codexPricing.splice(idx, 1);
          render();
        }
      });
    });

    rootEl.querySelectorAll<HTMLInputElement>("[data-pr-idx]").forEach((input) => {
      input.addEventListener("input", () => {
        if (!state.settingsDraft) return;
        const idx = Number(input.dataset.prIdx);
        const key = input.dataset.prKey;
        const row = state.settingsDraft.pricing[idx];
        if (!row || !key) return;
        if (key === "prefix") row.prefix = input.value.trim().toLowerCase();
        else if (key === "label") row.label = input.value;
        else {
          const num = Number(input.value);
          if (!Number.isFinite(num) || num < 0) return;
          if (key === "inputPer1M") row.inputPer1M = num;
          else if (key === "cacheReadPer1M") row.cacheReadPer1M = num;
          else if (key === "outputPer1M") row.outputPer1M = num;
          else if (key === "contextWindowK") row.contextWindow = Math.max(1000, Math.round(num * 1000));
          else if (key === "compactionLineK") row.compactionLine = Math.max(1000, Math.round(num * 1000));
        }
      });
    });

    document.getElementById("addPricingRowBtn")?.addEventListener("click", () => {
      if (!state.settingsDraft) return;
      const newRule: ModelPricingRule = {
        prefix: "custom-model",
        label: "Custom Model",
        inputPer1M: 1.0,
        cacheReadPer1M: 0.1,
        outputPer1M: 5.0,
        contextWindow: 200_000,
        compactionLine: 180_000,
      };
      const defaultIdx = state.settingsDraft.pricing.findIndex((r) => r.prefix === "default");
      if (defaultIdx >= 0) {
        state.settingsDraft.pricing.splice(defaultIdx, 0, newRule);
      } else {
        state.settingsDraft.pricing.push(newRule);
      }
      render();
    });

    rootEl.querySelectorAll<HTMLButtonElement>("[data-del-pr]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.settingsDraft) return;
        const idx = Number(btn.dataset.delPr);
        if (Number.isFinite(idx) && state.settingsDraft.pricing[idx]?.prefix !== "default") {
          state.settingsDraft.pricing.splice(idx, 1);
          render();
        }
      });
    });
  }
}

/* ==================== MCP App Lifecycle ==================== */

app.ontoolinput = () => {
  if (!state.data) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = (result) => {
  const raw = extractStructured<Record<string, unknown>>(result);
  if (!raw) return;
  if (raw.mode === "open") {
    if (raw.initialView === "session" || raw.initialView === "global") {
      if (state.initializedSurface) {
        state.view = state.isGlobalSurface ? raw.initialView : "session";
      } else {
        pendingInitialView = raw.initialView;
      }
    }
    const nextRange =
      raw.range === "7d" || raw.range === "30d" || raw.range === "all"
        ? raw.range
        : undefined;
    const rangeChanged = Boolean(nextRange && nextRange !== state.range);
    if (nextRange) {
      state.range = nextRange;
    }
    const targetId =
      typeof raw.conversationId === "string" && raw.conversationId.trim()
        ? raw.conversationId.trim()
        : undefined;
    const needsFetch =
      Boolean(targetId) ||
      rangeChanged ||
      (!state.data && !state.refreshing) ||
      (!state.refreshing && Date.now() - lastBootstrapAt >= 1500);
    if (needsFetch) {
      void callRefresh(targetId, true, Boolean(targetId));
    } else {
      render();
    }
    return;
  }
  const payload = raw as unknown as BootstrapPayload;
  if (payload.meta && payload.globalOverview) {
    const prevSessionId = state.data?.activeSession?.summary.conversationId ?? null;
    if (!canCrossSession()) {
      ensureLockedRoot(payload);
    }
    state.data = payload;
    lastBootstrapAt = Date.now();
    state.view = canCrossSession() ? payload.initialView || state.view : "session";
    state.range = payload.range || state.range;
    state.loading = false;
    state.error = null;
    if ((payload.activeSession?.summary.conversationId ?? null) !== prevSessionId) {
      state.externalRunsExpanded = false;
    }
    render();
  }
};

function syncTheme(theme: Parameters<typeof applyDocumentTheme>[0]): void {
  applyDocumentTheme(theme);
  document.documentElement.style.colorScheme = theme === "light" ? "light" : "dark";
}

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) syncTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function connectHost() {
  if (connected) return;
  if (!connectPromise) {
    connectPromise = (async () => {
      await app.connect();
      connected = true;
      const caps = app.getHostCapabilities();
      state.isGlobalSurface = !caps?.message;
      state.initializedSurface = true;
      if (!state.isGlobalSurface) {
        state.view = "session";
        if (state.data) {
          ensureLockedRoot(state.data);
        }
      } else if (pendingInitialView) {
        state.view = pendingInitialView;
      }
      pendingInitialView = null;
      const ctx = app.getHostContext();
      if (ctx?.theme) syncTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    })().catch((err) => {
      connectPromise = null;
      throw err;
    });
  }
  await connectPromise;
}

async function init() {
  render();
  try {
    await connectHost();
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
    state.loading = false;
    render();
    return;
  }

  // Pull bootstrap immediately after host handshake instead of waiting 1.5s for an optional ontoolresult push.
  if (!state.data && !state.refreshing) {
    void callRefresh(undefined, true);
  } else {
    render();
  }
}

window.addEventListener("resize", () => {
  layoutProgressLabels();
});

void init();
