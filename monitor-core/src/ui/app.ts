import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { z } from 'zod';
import {
  ALL_WINDOWS_ID,
  type AllConfigPayload,
  type CodexEffort,
  type CodexMonitorConfig,
  type ConfigPayload,
  type DshEffort,
  type DshMonitorConfig,
  type MonitorPayload,
  type MonitorServerTarget,
  type MonitorTarget,
  type OtherRunningRun,
  type ProviderCatalogEntry,
  type ProviderModelOption,
  type RunDetail,
  type RunStatus,
  type RunSummary,
  type TimelineItem,
  type WindowOption,
  type WorkbuddyEffort,
  type WorkbuddyModelOption,
  type WorkbuddyMonitorConfig,
} from '../types.js';

declare const __MONITOR_TARGET__: MonitorServerTarget;
declare const __MONITOR_TITLE__: string;

const RUNTIME_CONFIG = (
  globalThis as { __ASK_MONITOR_RUNTIME__?: { target?: MonitorServerTarget; title?: string } }
).__ASK_MONITOR_RUNTIME__;
const TARGET: MonitorServerTarget =
  RUNTIME_CONFIG?.target === 'all' ||
  RUNTIME_CONFIG?.target === 'codex' ||
  RUNTIME_CONFIG?.target === 'dsh' ||
  RUNTIME_CONFIG?.target === 'workbuddy'
    ? RUNTIME_CONFIG.target
    : __MONITOR_TARGET__;
const IS_ALL = TARGET === 'all';
const TITLE: string =
  typeof RUNTIME_CONFIG?.title === 'string' && RUNTIME_CONFIG.title ? RUNTIME_CONFIG.title : __MONITOR_TITLE__;
const TOOL_PREFIX = IS_ALL ? 'ask' : TARGET;
const LIST_TOOL = `${TOOL_PREFIX}_list_runs`;
const DETAIL_TOOL = `${TOOL_PREFIX}_get_run_detail`;
const ABORT_TOOL = `${TOOL_PREFIX}_abort_run`;
const GET_CONFIG_TOOL = `${TOOL_PREFIX}_get_config`;
const SAVE_CONFIG_TOOL = `${TOOL_PREFIX}_save_config`;
const RESET_CONFIG_TOOL = `${TOOL_PREFIX}_reset_config`;
const CLI_CMD = IS_ALL ? 'ask-codex / ask-dsh / ask-workbuddy' : `ask-${TARGET}`;

const ENGINE_LABEL: Record<MonitorTarget, string> = {
  codex: 'Codex',
  dsh: 'DSH',
  workbuddy: 'WorkBuddy',
};

const STATUS_LABEL: Record<RunStatus, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  aborted: '已中止',
};

const KIND_LABEL: Record<string, string> = {
  thinking: '思考',
  command: '命令',
  file_op: '文件',
  web: '联网',
  message: '回复',
  warning: '提示',
  error: '错误',
};

type Payload = Partial<MonitorPayload>;

let windows: WindowOption[] = [];
let lockedWindowId = '';
let windowExplicitlyChosen = false;
let windowLockedByHost = false;
let isGlobalSurface = false;
let initializedSurface = false;
let runs: RunSummary[] = [];
let detail: RunDetail | null = null;
let otherRunningRun: OtherRunningRun | null = null;
let selectedRunKey = '';
let userLockedRunKey = '';
let lastFetchOkAt = 0;
let activeTab: 'stream' | 'diff' = 'stream';
let showThinking = false;
let abortArmed = false;
let isSwitching = false;
let selectBusy = false;
let selectBusyTimer: number | null = null;
let windowSelectBusy = false;
let windowSelectBusyTimer: number | null = null;
let lastOptionsSig = '';
let lastWindowOptionsSig = '';
let lastRenderedHtml = '';
let fetchSeq = 0;
let pollTimer: number | null = null;
let tickTimer: number | null = null;
let copiedResetTimer: number | null = null;
let copiedRunKey = '';
let noticeTimer: number | null = null;
let noticeTone: 'warn' | 'ok' = 'warn';
let inFlight = false;
let settingsOpen = false;
let settingsLoading = false;
let settingsLoaded = false;
let settingsSaving = false;
let settingsError = '';
let settingsLoadSeq = 0;
const engineConfigs: Record<MonitorTarget, ConfigPayload | null> = {
  codex: null,
  dsh: null,
  workbuddy: null,
};
const draftCodex = {
  workModel: '',
  reviewModel: '',
  effort: 'high' as CodexEffort,
};
const draftDsh = {
  provider: '',
  workProvider: '',
  reviewProvider: '',
  workModel: '',
  reviewModel: '',
  workEffort: '' as DshEffort | '',
  reviewEffort: '' as DshEffort | '',
  workFilter: '',
  reviewFilter: '',
};
const draftWorkbuddy = {
  workModel: '',
  reviewModel: '',
  effort: 'high' as WorkbuddyEffort,
  workFilter: '',
  reviewFilter: '',
};
const DSH_ALL_EFFORTS: DshEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const expandedIds = new Set<string>();

const el = (id: string) => document.getElementById(id)!;
const shellEl = document.querySelector<HTMLElement>('.shell');
const brandBadge = el('brandBadge');
document.title = TITLE;
brandBadge.textContent = TITLE;
const statsBar = document.getElementById('statsBar');
const stCreditsWrap = document.getElementById('stCreditsWrap');
const stCredits = document.getElementById('stCredits');
const windowSelect = el('windowSelect') as HTMLSelectElement;
const runSelect = el('runSelect') as HTMLSelectElement;
const statusBadge = el('statusBadge');
const statusText = el('statusText');
const metaModel = el('metaModel');
const metaMode = el('metaMode');
const metaElapsed = el('metaElapsed');
const metaWorkdir = el('metaWorkdir');
const stInput = el('stInput');
const stOutput = el('stOutput');
const stCacheRead = el('stCacheRead');
const stCacheRate = el('stCacheRate');
const stTotal = el('stTotal');
const tabStream = el('tabStream');
const tabDiff = el('tabDiff');
const btnRefresh = el('btnRefresh') as HTMLButtonElement;
const btnSettings = el('btnSettings') as HTMLButtonElement;
const btnAbort = el('btnAbort') as HTMLButtonElement;
const settingsModal = el('settingsModal');
const settingsTitle = el('settingsTitle');
const settingsBody = el('settingsBody');
const btnCloseSettings = el('btnCloseSettings') as HTMLButtonElement;
const btnCancelSettings = el('btnCancelSettings') as HTMLButtonElement;
const btnResetSettings = el('btnResetSettings') as HTMLButtonElement;
const btnSaveSettings = el('btnSaveSettings') as HTMLButtonElement;
const runningBanner = el('runningBanner');
const runningBannerText = el('runningBannerText');
const btnJumpRunning = el('btnJumpRunning') as HTMLButtonElement;
const noticeBar = el('noticeBar');
const contentBody = el('contentBody');

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n: number | undefined): string {
  if (!n) return '0';
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function showNotice(msg: string, tone: 'warn' | 'ok' = 'warn', autoHideMs = 0): void {
  if (noticeTimer !== null) {
    window.clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (!msg) {
    noticeTone = 'warn';
    noticeBar.classList.remove('show', 'ok');
    noticeBar.textContent = '';
    return;
  }
  noticeTone = tone;
  noticeBar.textContent = msg;
  noticeBar.classList.toggle('ok', tone === 'ok');
  noticeBar.classList.add('show');
  if (autoHideMs > 0) {
    noticeTimer = window.setTimeout(() => {
      noticeTimer = null;
      showNotice('');
    }, autoHideMs);
  }
}

function clearWarnNotice(): void {
  if (noticeTone === 'warn') showNotice('');
}

function projName(workdir: string): string {
  if (!workdir) return '-';
  const parts = workdir.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workdir;
}

function syncTheme(theme: Parameters<typeof applyDocumentTheme>[0]): void {
  applyDocumentTheme(theme);
  document.documentElement.style.colorScheme = theme === 'light' ? 'light' : 'dark';
}

function setBodyHtml(html: string): void {
  if (html === lastRenderedHtml) return;
  const prevTop = contentBody.scrollTop;
  contentBody.innerHTML = html;
  lastRenderedHtml = html;
  contentBody.scrollTop = prevTop;
}

function armSelectBusy(): void {
  selectBusy = true;
  if (selectBusyTimer !== null) window.clearTimeout(selectBusyTimer);
  selectBusyTimer = window.setTimeout(() => {
    selectBusy = false;
    selectBusyTimer = null;
    renderRunOptions();
  }, 4000);
}

function clearSelectBusy(): void {
  selectBusy = false;
  if (selectBusyTimer !== null) {
    window.clearTimeout(selectBusyTimer);
    selectBusyTimer = null;
  }
}

function armWindowSelectBusy(): void {
  windowSelectBusy = true;
  if (windowSelectBusyTimer !== null) window.clearTimeout(windowSelectBusyTimer);
  windowSelectBusyTimer = window.setTimeout(() => {
    windowSelectBusy = false;
    windowSelectBusyTimer = null;
    renderWindowOptions();
  }, 4000);
}

function clearWindowSelectBusy(): void {
  windowSelectBusy = false;
  if (windowSelectBusyTimer !== null) {
    window.clearTimeout(windowSelectBusyTimer);
    windowSelectBusyTimer = null;
  }
}

function currentWindowTitle(): string {
  if (!lockedWindowId || lockedWindowId === ALL_WINDOWS_ID) return '全部窗口';
  const found = windows.find((w) => w.conversationId === lockedWindowId);
  return found ? found.title : lockedWindowId.slice(0, 8);
}

function runKeyOf(target: MonitorTarget, runId: string): string {
  if (!runId) return '';
  return IS_ALL ? `${target}:${runId}` : runId;
}

function parseRunKey(key: string): { target?: MonitorTarget; runId: string } {
  if (!key) return { runId: '' };
  if (IS_ALL) {
    const idx = key.indexOf(':');
    if (idx > 0) {
      const maybeTarget = key.slice(0, idx) as MonitorTarget;
      if (maybeTarget === 'codex' || maybeTarget === 'dsh' || maybeTarget === 'workbuddy') {
        return { target: maybeTarget, runId: key.slice(idx + 1) };
      }
    }
  }
  return { runId: key };
}

function summaryKey(r: Pick<RunSummary, 'target' | 'runId'>): string {
  return runKeyOf(r.target, r.runId);
}

function getLatestRunByTime(): RunSummary | undefined {
  return runs.reduce<RunSummary | undefined>(
    (best, r) => (!best || r.startedAt > best.startedAt ? r : best),
    undefined,
  );
}

function getAutoFollowTargetKey(): string {
  const newestRunning = runs.find((r) => r.status === 'running');
  if (newestRunning) return summaryKey(newestRunning);
  const latest = getLatestRunByTime();
  return latest ? summaryKey(latest) : '';
}

function renderWindowOptions(): void {
  if (windowSelectBusy) return;
  const allowAllOption = initializedSurface && isGlobalSurface;
  const effectiveWin = lockedWindowId || (allowAllOption ? ALL_WINDOWS_ID : windows[0]?.conversationId || '');
  const sig =
    `${allowAllOption ? 1 : 0}|${effectiveWin}|` +
    windows.map((w) => `${w.conversationId}:${w.isActive ? 1 : 0}:${w.runCount}:${w.title}`).join('|');
  if (sig === lastWindowOptionsSig && windowSelect.options.length > 0) {
    if (effectiveWin && windowSelect.value !== effectiveWin) {
      windowSelect.value = effectiveWin;
    }
    return;
  }
  lastWindowOptionsSig = sig;
  windowSelect.innerHTML = '';

  const hasCurrentInList =
    !effectiveWin ||
    effectiveWin === ALL_WINDOWS_ID ||
    windows.some((w) => w.conversationId === effectiveWin);
  if (!hasCurrentInList && effectiveWin) {
    const opt = document.createElement('option');
    opt.value = effectiveWin;
    opt.textContent = `会话 ${effectiveWin.slice(0, 8)} (0单)`;
    opt.selected = true;
    windowSelect.appendChild(opt);
  }

  for (const w of windows) {
    const opt = document.createElement('option');
    opt.value = w.conversationId;
    const dot = w.isActive ? '● ' : '';
    const countTag = w.runCount > 0 ? ` (${w.runCount}单)` : '';
    opt.textContent = `${dot}${w.title}${countTag}`;
    if (w.conversationId === effectiveWin) opt.selected = true;
    windowSelect.appendChild(opt);
  }

  if (allowAllOption) {
    const allOpt = document.createElement('option');
    allOpt.value = ALL_WINDOWS_ID;
    allOpt.textContent = '全部窗口（含外部终端）';
    if (effectiveWin === ALL_WINDOWS_ID) allOpt.selected = true;
    windowSelect.appendChild(allOpt);
  }

  if (windowSelect.options.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无会话';
    windowSelect.appendChild(opt);
  }
}

function renderRunOptions(): void {
  if (selectBusy) {
    return;
  }
  const sig =
    `${lockedWindowId}|` +
    runs.map((r) => `${r.target}:${r.runId}:${r.status}:${r.workdir}:${r.mode}:${r.model}:${r.fromSubagent ? 1 : 0}`).join('|');
  if (sig === lastOptionsSig && runSelect.options.length > 0) {
    if (selectedRunKey && runSelect.value !== selectedRunKey) {
      runSelect.value = selectedRunKey;
    }
    return;
  }
  lastOptionsSig = sig;
  runSelect.innerHTML = '';
  if (runs.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent =
      lockedWindowId && lockedWindowId !== ALL_WINDOWS_ID
        ? '当前主窗口暂无派单记录'
        : '暂无任务记录';
    runSelect.appendChild(opt);
    runSelect.disabled = true;
    return;
  }
  runSelect.disabled = false;
  for (const r of runs) {
    const opt = document.createElement('option');
    const key = summaryKey(r);
    opt.value = key;
    const prefix = r.status === 'running' ? '● ' : '';
    const engineTag = IS_ALL ? `[${ENGINE_LABEL[r.target]}] ` : '';
    const subTag = r.fromSubagent ? '[子代理] ' : '';
    const t = new Date(r.startedAt).toLocaleTimeString([], { hour12: false });
    opt.textContent = `${prefix}${engineTag}${subTag}${t} · ${projName(r.workdir)} · ${r.mode} · ${r.model}`;
    if (key === selectedRunKey) opt.selected = true;
    runSelect.appendChild(opt);
  }
}

function renderRunningBanner(): void {
  const activeRun = runs.find((r) => r.status === 'running' && summaryKey(r) !== selectedRunKey);
  if (activeRun) {
    const t = new Date(activeRun.startedAt).toLocaleTimeString([], { hour12: false });
    const engineTag = IS_ALL ? `[${ENGINE_LABEL[activeRun.target]}] ` : '';
    runningBannerText.textContent = `后台运行中：${engineTag}${t} · ${projName(activeRun.workdir)} · ${activeRun.mode}`;
    btnJumpRunning.textContent = '跳转查看';
    runningBanner.dataset.runKey = summaryKey(activeRun);
    runningBanner.dataset.windowId = '';
    runningBanner.classList.add('show');
    return;
  }

  const currentSel = runs.find((r) => summaryKey(r) === selectedRunKey);
  const latestRun = getLatestRunByTime();
  if (
    latestRun &&
    currentSel &&
    summaryKey(latestRun) !== selectedRunKey &&
    latestRun.startedAt > currentSel.startedAt
  ) {
    const t = new Date(latestRun.startedAt).toLocaleTimeString([], { hour12: false });
    const statusLabel = STATUS_LABEL[latestRun.status] || latestRun.status;
    const engineTag = IS_ALL ? `[${ENGINE_LABEL[latestRun.target]}] ` : '';
    runningBannerText.textContent = `发现新任务（${statusLabel}）：${engineTag}${t} · ${projName(latestRun.workdir)} · ${latestRun.mode}`;
    btnJumpRunning.textContent = '跳转查看';
    runningBanner.dataset.runKey = summaryKey(latestRun);
    runningBanner.dataset.windowId = '';
    runningBanner.classList.add('show');
    return;
  }

  const hasRunningHere = runs.some((r) => r.status === 'running') || detail?.summary.status === 'running';
  const canShowOtherRunning =
    Boolean(otherRunningRun?.runId) &&
    (isGlobalSurface || otherRunningRun?.windowId !== ALL_WINDOWS_ID);
  if (!hasRunningHere && canShowOtherRunning && otherRunningRun) {
    const t = new Date(otherRunningRun.startedAt).toLocaleTimeString([], { hour12: false });
    const engineTag = IS_ALL ? `[${ENGINE_LABEL[otherRunningRun.target]}] ` : '';
    runningBannerText.textContent =
      `其他窗口运行中（${otherRunningRun.windowTitle}）：${engineTag}${t} · ${projName(otherRunningRun.workdir)} · ${otherRunningRun.mode}`;
    btnJumpRunning.textContent = '切过去看';
    runningBanner.dataset.runKey = runKeyOf(otherRunningRun.target, otherRunningRun.runId);
    runningBanner.dataset.windowId = otherRunningRun.windowId;
    runningBanner.classList.add('show');
    return;
  }

  runningBanner.dataset.runKey = '';
  runningBanner.dataset.windowId = '';
  runningBanner.classList.remove('show');
}

function renderDiffText(patch: string): string {
  return patch
    .split('\n')
    .map((line) => {
      const safe = esc(line);
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return `<span class="diff-line diff-add">${safe}</span>`;
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        return `<span class="diff-line diff-del">${safe}</span>`;
      }
      if (line.startsWith('@@')) {
        return `<span class="diff-line diff-hunk">${safe}</span>`;
      }
      return `<span class="diff-line">${safe}</span>`;
    })
    .join('');
}

function renderTimelineItem(item: TimelineItem): string {
  const isOpen = expandedIds.has(item.id) || item.status === 'running' || item.kind === 'error';
  const kind = KIND_LABEL[item.kind] || item.kind;
  const dotColor =
    item.status === 'running'
      ? 'var(--info)'
      : item.status === 'failed'
        ? 'var(--err)'
        : 'var(--ok)';
  const parts: string[] = [];
  if (item.detail) parts.push(item.detail);
  if (item.output) parts.push(`--- 输出 ---\n${item.output}`);
  const body = parts.join('\n\n');

  return `
    <div class="card">
      <div class="card-hd" data-toggle-id="${esc(item.id)}">
        <div class="card-title">
          <span class="dot" style="color:${dotColor}"></span>
          <span class="kind-tag">${esc(kind)}</span>
          <span class="truncate">${esc(item.title)}</span>
        </div>
        <span style="color:var(--txt-3);font-size:11px">${isOpen ? '收起' : '展开'}</span>
      </div>
      ${body ? `<div class="card-bd ${isOpen ? '' : 'hidden'}">${esc(body)}</div>` : ''}
    </div>`;
}

function updateBrandAndCredits(activeTarget: MonitorTarget | null, credits?: number): void {
  if (IS_ALL) {
    if (activeTarget) {
      brandBadge.textContent = ENGINE_LABEL[activeTarget];
      brandBadge.className = `brand brand-${activeTarget}`;
    } else {
      brandBadge.textContent = TITLE;
      brandBadge.className = 'brand';
    }
  } else {
    brandBadge.textContent = TITLE;
    brandBadge.className = `brand brand-${TARGET}`;
  }

  const showCredits = activeTarget === 'workbuddy' || (!IS_ALL && TARGET === 'workbuddy');
  if (stCreditsWrap && stCredits) {
    stCreditsWrap.style.display = showCredits ? '' : 'none';
    statsBar?.classList.toggle('six', showCredits);
    if (showCredits) {
      stCredits.textContent =
        typeof credits === 'number' && Number.isFinite(credits)
          ? credits === 0
            ? '0 (免)'
            : credits < 0.01
              ? credits.toFixed(4)
              : Number(credits.toFixed(2)).toString()
          : '-';
    }
  }
}

function render(): void {
  renderWindowOptions();
  renderRunOptions();
  renderRunningBanner();
  if (isSwitching || !detail || (selectedRunKey && summaryKey(detail.summary) !== selectedRunKey)) {
    const pendingTarget = selectedRunKey ? (parseRunKey(selectedRunKey).target ?? null) : null;
    updateBrandAndCredits(isSwitching ? pendingTarget : null);
    statusBadge.className = 'badge aborted';
    statusText.textContent = isSwitching ? '切换中' : '空闲';
    metaModel.textContent = '-';
    metaMode.textContent = '-';
    metaElapsed.textContent = '-';
    metaWorkdir.textContent = '-';
    stInput.textContent = '-';
    stOutput.textContent = '-';
    stCacheRead.textContent = '-';
    stCacheRate.textContent = '-';
    stTotal.textContent = '-';
    btnAbort.disabled = true;
    tabDiff.textContent = '改动对比';
    const isScopedWindow = Boolean(lockedWindowId && lockedWindowId !== ALL_WINDOWS_ID);
    const emptyMsg = isSwitching
      ? '<div class="empty">正在加载任务详情...</div>'
      : isScopedWindow
        ? isGlobalSurface
          ? `<div class="empty">当前主窗口「${esc(currentWindowTitle())}」暂无 ${esc(TITLE)} 派单记录。<br/>在本窗口派一次 ${esc(CLI_CMD)} 会自动实时出现，也可在顶部切到「全部窗口」。</div>`
          : `<div class="empty">当前会话「${esc(currentWindowTitle())}」暂无 ${esc(TITLE)} 派单记录。<br/>在本会话派一次 ${esc(CLI_CMD)} 会自动实时出现，若非目标会话可点顶部下拉框切换。</div>`
        : `<div class="empty">还没有 ${esc(TITLE)} 运行记录。<br/>用 ${esc(CLI_CMD)} 派一次活就会在这里实时出现。</div>`;
    setBodyHtml(emptyMsg);
    return;
  }

  const s = detail.summary;
  const activeKey = summaryKey(s);
  updateBrandAndCredits(s.target, s.usage.credits);
  statusBadge.className = `badge ${s.status}`;
  statusText.textContent = STATUS_LABEL[s.status] || s.status;
  metaModel.textContent = `${s.provider} / ${s.model}`;
  metaMode.textContent = `${s.mode} · ${s.currentStepLabel}`;
  const liveElapsed = s.status === 'running' ? Date.now() - s.startedAt : s.elapsedMs;
  metaElapsed.textContent = fmtElapsed(liveElapsed);
  metaWorkdir.textContent = s.workdir || '-';
  metaWorkdir.title = s.workdir || '';

  stInput.textContent = fmtNum(s.usage.inputTokens);
  stOutput.textContent = fmtNum(s.usage.outputTokens);
  stCacheRead.textContent = fmtNum(s.usage.cacheReadTokens);
  stCacheRate.textContent = s.usage.cacheHitRate == null ? '-' : `${s.usage.cacheHitRate}%`;
  stTotal.textContent = fmtNum(s.usage.totalTokens);

  btnAbort.disabled = isSwitching || s.status !== 'running';
  btnAbort.textContent = abortArmed ? '确认中止?' : '中止任务';

  tabDiff.textContent = `改动对比 (${detail.diff.totalFiles})`;

  if (activeTab === 'stream') {
    const blocks: string[] = [];
    const promptText = detail.prompt?.trim() || '';
    if (promptText) {
      const promptToggleId = `prompt:${activeKey}`;
      const isPromptOpen = expandedIds.has(promptToggleId);
      const compactPreview = promptText.replace(/\s+/g, ' ').trim();
      const sourceTag =
        detail.promptSource === 'transcript'
          ? `<span class="kind-tag" title="老任务元数据无提示词，已从对应反重力对话记录自动补抓">对话补抓</span>`
          : '';
      const isCopied = copiedRunKey === activeKey;
      blocks.push(
        `<div class="card prompt-card">` +
        `<div class="card-hd" data-toggle-id="${esc(promptToggleId)}">` +
        `<div class="card-title">` +
        `<span class="kind-tag" style="background:var(--info-bg);color:var(--info)">派单提示词</span>` +
        `${sourceTag}` +
        `<span class="prompt-meta">${promptText.length} 字</span>` +
        `</div>` +
        `<div class="prompt-hd-right">` +
        `<button class="btn-mini ${isCopied ? 'copied' : ''}" type="button" data-copy-prompt>${isCopied ? '已复制 ✓' : '复制'}</button>` +
        `<span style="color:var(--txt-3);font-size:11px">${isPromptOpen ? '收起' : '展开'}</span>` +
        `</div>` +
        `</div>` +
        (isPromptOpen
          ? `<div class="card-bd prompt-body">${esc(promptText)}</div>`
          : `<div class="prompt-preview" data-toggle-id="${esc(promptToggleId)}">${esc(compactPreview)}</div>`) +
        `</div>`,
      );
    } else {
      blocks.push(
        `<div class="card prompt-card-muted">` +
        `<div class="prompt-empty-row">` +
        `<span class="kind-tag">派单提示词</span>` +
        `<span>旧任务未记录提示词</span>` +
        `</div>` +
        `</div>`,
      );
    }
    if (detail.finalText) {
      blocks.push(
        `<div class="final-box"><div class="final-label">最终汇报</div><div class="final-text">${esc(detail.finalText.trim())}</div></div>`,
      );
    }

    const thinkCount = detail.timeline.filter((t) => t.kind === 'thinking').length;
    const hasNonThinking = detail.timeline.some((t) => t.kind !== 'thinking');
    const visibleItems =
      showThinking || !hasNonThinking
        ? detail.timeline
        : detail.timeline.filter((t) => t.kind !== 'thinking');

    if (detail.timeline.length > 0) {
      const thinkToggle =
        thinkCount > 0 && hasNonThinking
          ? `<button class="btn" type="button" id="btnToggleThinking">${showThinking ? `隐藏思考 (${thinkCount})` : `显示思考 (${thinkCount})`}</button>`
          : '';
      blocks.push(`
        <div class="section-bar">
          <span>执行步骤 (${visibleItems.length}${thinkCount > 0 && !showThinking && hasNonThinking ? ` · 已折叠 ${thinkCount} 条思考` : ''})</span>
          ${thinkToggle}
        </div>`);
    }

    for (const item of visibleItems) {
      blocks.push(renderTimelineItem(item));
    }

    setBodyHtml(blocks.length > 0 ? blocks.join('') : '<div class="empty">等待首个事件输出...</div>');
  } else {
    const diff = detail.diff;
    if (diff.error) {
      setBodyHtml(`<div class="empty">读取 Git 差异失败：${esc(diff.error)}</div>`);
    } else if (!diff.isGitRepo) {
      setBodyHtml('<div class="empty">该任务目录不是 Git 仓库，无法展示代码差异。</div>');
    } else if (diff.files.length === 0) {
      setBodyHtml('<div class="empty">当前工作区干净，暂无文件改动。</div>');
    } else {
      const blocks = diff.files.map((f) => `
        <div class="card">
          <div class="card-hd" data-toggle-id="diff:${esc(f.path)}">
            <div class="card-title">
              <span class="kind-tag">${esc(f.status)}</span>
              <span class="mono truncate">${esc(f.path)}</span>
            </div>
            <button class="btn" type="button" data-open-file="${esc(f.path)}">打开文件</button>
          </div>
          <div class="card-bd">${renderDiffText(f.patch || '(无文本差异)')}</div>
        </div>`);
      if (diff.truncated) {
        blocks.push('<div class="final-box">差异内容较大，已截断部分文件预览。</div>');
      }
      setBodyHtml(blocks.join(''));
    }
  }
}

const app = new App({ name: TITLE, version: '1.0.0' }, {});

function needsSidebarFallback(payload: Payload, fromToolResult: boolean): boolean {
  if (isGlobalSurface || (payload.windows ?? windows).length === 0) return false;
  if (lockedWindowId === ALL_WINDOWS_ID) return true;
  // Also handle a payload that would bind the sidebar to all windows for the first time.
  if (payload.activeWindowId !== ALL_WINDOWS_ID) return false;
  if (!lockedWindowId) return true;
  return fromToolResult && (payload.explicitWindow === true || (!windowLockedByHost && !windowExplicitlyChosen));
}

function applyPayload(payload: Payload | undefined, fromToolResult = false): void {
  if (!payload) return;
  if (Array.isArray(payload.windows)) {
    windows = payload.windows;
  }

  // Resolve the sidebar scope before rejecting pushes or polls from a different window.
  if (needsSidebarFallback(payload, fromToolResult)) {
    const active = payload.activeWindowId;
    lockedWindowId = active && active !== ALL_WINDOWS_ID && windows.some((w) => w.conversationId === active)
      ? active
      : windows[0].conversationId;
    if (fromToolResult) {
      windowLockedByHost = true;
      if (payload.explicitWindow) windowExplicitlyChosen = true;
    }
    selectedRunKey = '';
    userLockedRunKey = '';
    detail = null;
    otherRunningRun = null;
    runs = [];
    lastRenderedHtml = '';
    abortArmed = false;
    isSwitching = true;
    render();
    void fetchDetail(undefined, true);
    return;
  }

  const prevRunKey = selectedRunKey;

  if (fromToolResult) {
    if (payload.explicitWindow && payload.activeWindowId) {
      const changed = lockedWindowId !== payload.activeWindowId;
      lockedWindowId = payload.activeWindowId;
      windowExplicitlyChosen = true;
      windowLockedByHost = true;
      // Invalidate any in-flight poll started before explicit window binding.
      fetchSeq++;
      inFlight = false;
      isSwitching = false;
      if (changed) {
        selectedRunKey = '';
        userLockedRunKey = '';
        detail = null;
        otherRunningRun = null;
        lastRenderedHtml = '';
        abortArmed = false;
      }
    } else if (!lockedWindowId || (!windowLockedByHost && !windowExplicitlyChosen)) {
      if (initializedSurface && isGlobalSurface) {
        lockedWindowId = ALL_WINDOWS_ID;
        windowLockedByHost = true;
        fetchSeq++;
        inFlight = false;
        if (payload.activeWindowId && payload.activeWindowId !== ALL_WINDOWS_ID) {
          render();
          void fetchDetail(undefined, true);
          return;
        }
      } else if (payload.activeWindowId) {
        const changed = lockedWindowId !== payload.activeWindowId;
        lockedWindowId = payload.activeWindowId;
        windowLockedByHost = true;
        // Invalidate any earlier unscoped poll so it cannot overwrite the locked window.
        fetchSeq++;
        inFlight = false;
        if (changed) {
          selectedRunKey = '';
          userLockedRunKey = '';
          detail = null;
          otherRunningRun = null;
          lastRenderedHtml = '';
          abortArmed = false;
        }
      }
    } else if (payload.activeWindowId && payload.activeWindowId !== lockedWindowId) {
      // Already locked to a specific window; ignore passive push from another window without delaying active polling.
      renderWindowOptions();
      if (pollTimer === null && !inFlight) scheduleNextPoll();
      return;
    } else {
      // Accepted same-window push: invalidate any older in-flight poll so stale responses cannot revert state.
      fetchSeq++;
      inFlight = false;
    }
  } else {
    if (!lockedWindowId && payload.activeWindowId) {
      lockedWindowId = initializedSurface && isGlobalSurface ? ALL_WINDOWS_ID : payload.activeWindowId;
    } else if (lockedWindowId && payload.activeWindowId && payload.activeWindowId !== lockedWindowId) {
      // Discard stale response belonging to a different window than our locked window.
      renderWindowOptions();
      if (pollTimer === null && !inFlight) scheduleNextPoll();
      return;
    }
  }

  otherRunningRun = payload.otherRunningRun ?? null;
  const incomingDetailKey = payload.detail ? summaryKey(payload.detail.summary) : '';
  if (Array.isArray(payload.runs)) {
    runs = payload.runs;
    if (userLockedRunKey && !runs.some((r) => summaryKey(r) === userLockedRunKey)) {
      userLockedRunKey = '';
    }
    const autoTargetKey = getAutoFollowTargetKey();
    const latestRun = getLatestRunByTime();
    if (runs.length === 0) {
      selectedRunKey = '';
      detail = null;
    } else if (
      fromToolResult &&
      incomingDetailKey &&
      runs.some((r) => summaryKey(r) === incomingDetailKey) &&
      (payload.explicitWindow || !userLockedRunKey)
    ) {
      selectedRunKey = incomingDetailKey;
      if (payload.explicitWindow && incomingDetailKey !== autoTargetKey) {
        userLockedRunKey = incomingDetailKey;
      } else if (incomingDetailKey === autoTargetKey) {
        userLockedRunKey = '';
      }
    } else if (!selectedRunKey || !runs.some((r) => summaryKey(r) === selectedRunKey)) {
      selectedRunKey = summaryKey(runs[0]);
    } else if (!userLockedRunKey) {
      const currentSel = runs.find((r) => summaryKey(r) === selectedRunKey);
      if (currentSel && currentSel.status !== 'running') {
        const newestRunning = runs.find((r) => r.status === 'running');
        if (newestRunning && summaryKey(newestRunning) !== selectedRunKey) {
          selectedRunKey = summaryKey(newestRunning);
        } else if (latestRun && summaryKey(latestRun) !== selectedRunKey && latestRun.startedAt > currentSel.startedAt) {
          selectedRunKey = summaryKey(latestRun);
        }
      }
    }
  }
  if (payload.detail !== undefined) {
    if (runs.length === 0) {
      detail = null;
    } else if (!selectedRunKey || !incomingDetailKey || incomingDetailKey === selectedRunKey) {
      detail = payload.detail;
      if (detail && !selectedRunKey) selectedRunKey = summaryKey(detail.summary);
    }
  }
  const needFetchNewDetail = Boolean(selectedRunKey && selectedRunKey !== prevRunKey && incomingDetailKey !== selectedRunKey);
  if (selectedRunKey !== prevRunKey) {
    abortArmed = false;
    if (needFetchNewDetail) {
      isSwitching = true;
      detail = null;
      lastRenderedHtml = '';
    }
  }
  render();
  if (needFetchNewDetail) {
    void fetchDetail(selectedRunKey, true);
  } else {
    scheduleNextPoll();
  }
}

async function fetchDetail(explicitRunKey?: string, force = false): Promise<void> {
  if (inFlight && !force) return;
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  const seq = ++fetchSeq;
  const requestedWindowId = lockedWindowId;
  inFlight = true;
  let hadError = false;
  try {
    const targetKey = explicitRunKey ?? selectedRunKey;
    const parsed = parseRunKey(targetKey);
    const args: Record<string, string> = {};
    if (parsed.runId) args.runId = parsed.runId;
    if (IS_ALL && parsed.target) args.target = parsed.target;
    if (requestedWindowId) args.windowId = requestedWindowId;
    const res = await app.callServerTool({
      name: DETAIL_TOOL,
      arguments: args,
    });
    if (seq !== fetchSeq) return;
    if (res.isError || !res.structuredContent) {
      hadError = true;
      const errText = (res.content?.[0] as { text?: string } | undefined)?.text || '服务返回异常';
      isSwitching = false;
      render();
      showNotice(`刷新失败: ${errText}`);
      return;
    }
    const incoming = res.structuredContent as Payload;
    const differentWindow = lockedWindowId && incoming.activeWindowId && incoming.activeWindowId !== lockedWindowId;
    if (differentWindow && !needsSidebarFallback(incoming, false)) return;
    if (requestedWindowId && lockedWindowId && requestedWindowId !== lockedWindowId) return;
    if (explicitRunKey && explicitRunKey !== selectedRunKey) return;
    lastFetchOkAt = Date.now();
    isSwitching = false;
    clearWarnNotice();
    applyPayload(incoming, false);
  } catch (err: unknown) {
    hadError = true;
    if (seq === fetchSeq) {
      isSwitching = false;
      render();
      showNotice(`刷新失败: ${(err as Error)?.message || '未知错误'}`);
    }
  } finally {
    if (seq === fetchSeq) {
      inFlight = false;
      if (pollTimer === null) {
        scheduleNextPoll(hadError);
      }
    }
  }
}

function scheduleNextPoll(afterError = false): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  const hasRunning =
    runs.some((r) => r.status === 'running') ||
    detail?.summary.status === 'running' ||
    Boolean(otherRunningRun);
  const intervalMs = afterError ? 3000 : hasRunning ? 800 : 1500;
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (!document.hidden) void fetchDetail();
    else scheduleNextPoll();
  }, intervalMs);
}

app.ontoolinput = () => {
  showNotice('');
};
app.ontoolresult = (result) => {
  applyPayload(result.structuredContent as Payload | undefined, true);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) syncTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

windowSelect.addEventListener('mousedown', armWindowSelectBusy);
windowSelect.addEventListener('blur', () => {
  clearWindowSelectBusy();
  renderWindowOptions();
});
windowSelect.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    clearWindowSelectBusy();
    windowSelect.blur();
  } else if (ev.key === ' ' || ev.key === 'Enter' || ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    armWindowSelectBusy();
  }
});
windowSelect.addEventListener('change', () => {
  clearWindowSelectBusy();
  const nextWindowId = windowSelect.value || (isGlobalSurface ? ALL_WINDOWS_ID : '');
  if (!nextWindowId || nextWindowId === lockedWindowId) return;
  if (!isGlobalSurface && nextWindowId === ALL_WINDOWS_ID) return;
  lockedWindowId = nextWindowId;
  windowExplicitlyChosen = true;
  selectedRunKey = '';
  userLockedRunKey = '';
  abortArmed = false;
  isSwitching = true;
  detail = null;
  otherRunningRun = null;
  runs = [];
  lastRenderedHtml = '';
  render();
  void fetchDetail(undefined, true);
});

runSelect.addEventListener('mousedown', armSelectBusy);
runSelect.addEventListener('blur', () => {
  clearSelectBusy();
  renderRunOptions();
});
runSelect.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    clearSelectBusy();
    runSelect.blur();
  } else if (ev.key === ' ' || ev.key === 'Enter' || ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    armSelectBusy();
  }
});
runSelect.addEventListener('change', () => {
  clearSelectBusy();
  selectedRunKey = runSelect.value;
  const autoTargetKey = getAutoFollowTargetKey();
  userLockedRunKey = selectedRunKey && selectedRunKey !== autoTargetKey ? selectedRunKey : '';
  abortArmed = false;
  isSwitching = true;
  detail = null;
  lastRenderedHtml = '';
  render();
  void fetchDetail(selectedRunKey, true);
});

btnJumpRunning.addEventListener('click', () => {
  const targetKey = runningBanner.dataset.runKey || '';
  const targetWindowId = runningBanner.dataset.windowId || '';
  if (!targetKey) return;
  if (targetWindowId && targetWindowId !== lockedWindowId) {
    if (!isGlobalSurface && targetWindowId === ALL_WINDOWS_ID) return;
    lockedWindowId = targetWindowId;
    windowExplicitlyChosen = true;
    runs = [];
    otherRunningRun = null;
    userLockedRunKey = '';
  } else {
    const autoTargetKey = getAutoFollowTargetKey();
    userLockedRunKey = targetKey !== autoTargetKey ? targetKey : '';
  }
  selectedRunKey = targetKey;
  abortArmed = false;
  isSwitching = true;
  detail = null;
  lastRenderedHtml = '';
  render();
  void fetchDetail(targetKey, true);
});

tabStream.addEventListener('click', () => {
  activeTab = 'stream';
  tabStream.classList.add('active');
  tabDiff.classList.remove('active');
  render();
});

tabDiff.addEventListener('click', () => {
  activeTab = 'diff';
  tabDiff.classList.add('active');
  tabStream.classList.remove('active');
  render();
});

const initialDrafts: Record<MonitorTarget, string> = {
  codex: '',
  dsh: '',
  workbuddy: '',
};

function currentCodexPayload() {
  return {
    workModel: draftCodex.workModel.trim(),
    reviewModel: draftCodex.reviewModel.trim(),
    effort: draftCodex.effort,
  };
}

function currentDshPayload() {
  return {
    workModel: draftDsh.workModel.trim(),
    reviewModel: draftDsh.reviewModel.trim(),
    workProvider: draftDsh.workProvider.trim(),
    reviewProvider: draftDsh.reviewProvider.trim(),
    provider: draftDsh.workProvider.trim(),
    workEffort: draftDsh.workEffort,
    reviewEffort: draftDsh.reviewEffort,
    effort: draftDsh.workEffort,
  };
}

function currentWorkbuddyPayload() {
  return {
    workModel: draftWorkbuddy.workModel.trim(),
    reviewModel: draftWorkbuddy.reviewModel.trim(),
    effort: draftWorkbuddy.effort,
  };
}

function syncDraftFromConfig(payload: ConfigPayload): void {
  engineConfigs[payload.target] = payload;
  if (payload.target === 'codex') {
    const cfg = payload.config as CodexMonitorConfig;
    draftCodex.workModel = cfg.workModel || '';
    draftCodex.reviewModel = cfg.reviewModel || '';
    draftCodex.effort = (cfg.effort || 'high') as CodexEffort;
    initialDrafts.codex = JSON.stringify(currentCodexPayload());
  } else if (payload.target === 'workbuddy') {
    const cfg = payload.config as WorkbuddyMonitorConfig;
    draftWorkbuddy.workModel = cfg.workModel || '';
    draftWorkbuddy.reviewModel = cfg.reviewModel || '';
    draftWorkbuddy.effort = (cfg.effort || 'high') as WorkbuddyEffort;
    draftWorkbuddy.workFilter = '';
    draftWorkbuddy.reviewFilter = '';
    initialDrafts.workbuddy = JSON.stringify(currentWorkbuddyPayload());
  } else {
    const cfg = payload.config as DshMonitorConfig;
    draftDsh.workModel = cfg.workModel || '';
    draftDsh.reviewModel = cfg.reviewModel || '';
    draftDsh.provider = cfg.provider || '';
    draftDsh.workProvider = cfg.workProvider ?? cfg.provider ?? '';
    draftDsh.reviewProvider = cfg.reviewProvider ?? cfg.provider ?? '';
    draftDsh.workEffort = (cfg.workEffort ?? cfg.effort ?? '') as DshEffort | '';
    draftDsh.reviewEffort = (cfg.reviewEffort ?? cfg.effort ?? '') as DshEffort | '';
    draftDsh.workFilter = '';
    draftDsh.reviewFilter = '';
    initialDrafts.dsh = JSON.stringify(currentDshPayload());
  }
}

function syncDraftFromAllConfig(payload: AllConfigPayload): void {
  syncDraftFromConfig(payload.configs.codex);
  syncDraftFromConfig(payload.configs.dsh);
  syncDraftFromConfig(payload.configs.workbuddy);
}

function hasLoadedConfigs(): boolean {
  if (IS_ALL) {
    return Boolean(engineConfigs.codex && engineConfigs.dsh && engineConfigs.workbuddy);
  }
  return Boolean(engineConfigs[TARGET as MonitorTarget]);
}

function getWorkbuddyModels(): WorkbuddyModelOption[] {
  const cfg = engineConfigs.workbuddy;
  if (cfg?.workbuddyModels?.length) return cfg.workbuddyModels;
  return (cfg?.suggestedModels ?? []).map((id) => ({ id, name: id }));
}

function formatCreditsBadge(credits?: string): { text: string; isFree: boolean } {
  if (!credits) return { text: '', isFree: false };
  const trimmed = credits.trim();
  if (!trimmed) return { text: '', isFree: false };
  if (/^x?0+(?:\.0+)?(?:\s*credits?)?$/i.test(trimmed)) return { text: '免费 (x0.00)', isFree: true };
  return { text: trimmed.replace(/\s*credits?$/i, ''), isFree: false };
}

function renderWorkbuddyModelChips(
  field: 'work' | 'review',
  currentModel: string,
  models: WorkbuddyModelOption[],
  filterText: string,
  disabled: boolean,
): string {
  const q = filterText.trim().toLowerCase();
  const filtered = q
    ? models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          (m.credits || '').toLowerCase().includes(q),
      )
    : models;
  if (filtered.length === 0) {
    return `<div class="field-hint" data-wb-model-list="${field}" style="padding:4px 2px">${models.length === 0 ? '暂未读取到账号模型，可直接在上方手填模型 ID' : '未匹配到模型，可直接手填或清空筛选'}</div>`;
  }
  const trimmed = currentModel.trim();
  const disAttr = disabled ? ' disabled' : '';
  return `<div class="dsh-model-list" data-wb-model-list="${field}">${filtered
    .map((m) => {
      const active = trimmed === m.id ? ' active' : '';
      const badge = formatCreditsBadge(m.credits);
      const subParts = [m.id];
      if (badge.text) subParts.push(badge.text);
      return (
        `<button type="button" class="model-chip${active}" data-pick-engine="workbuddy" data-pick-field="${field}" data-pick-val="${esc(m.id)}" title="${esc(m.name)} (${esc(m.id)})${m.credits ? ' · ' + esc(m.credits) : ''}"${disAttr}>` +
        `<span class="model-chip-name">${esc(m.name)}</span>` +
        `<span class="model-chip-id${badge.isFree ? ' model-chip-free' : ''}">${esc(subParts.join(' · '))}</span>` +
        `</button>`
      );
    })
    .join('')}</div>`;
}

function renderWorkbuddyRoleSection(
  field: 'work' | 'review',
  title: string,
  hint: string,
  selectedModel: string,
  filterText: string,
  disabled: boolean,
): string {
  const models = getWorkbuddyModels();
  const disAttr = disabled ? ' disabled' : '';
  return `
    <div class="cfg-section">
      <div class="field-label">
        <span>${esc(title)}</span>
        <span class="field-hint">${esc(hint)}</span>
      </div>
      <input class="text-input" data-cfg-engine="workbuddy" data-cfg-role="${field}" data-cfg-kind="model" type="text" placeholder="输入或从下方点选模型 ID" value="${esc(selectedModel)}"${disAttr} />
      ${
        models.length > 5
          ? `<input class="cfg-filter" data-cfg-engine="workbuddy" data-cfg-role="${field}" data-cfg-kind="filter" type="search" placeholder="筛选 WorkBuddy 账号下的 ${models.length} 个模型（可搜 free / hy4 / glm / kimi）..." value="${esc(filterText)}"${disAttr} />`
          : ''
      }
      ${renderWorkbuddyModelChips(field, selectedModel, models, filterText, disabled)}
    </div>
  `;
}

function getDshCatalog(): ProviderCatalogEntry[] {
  return engineConfigs.dsh?.providerCatalog ?? [];
}

function resolveDshProviderEntry(selectedProvider: string): ProviderCatalogEntry | undefined {
  const catalog = getDshCatalog();
  const effectiveId = selectedProvider.trim() || engineConfigs.dsh?.desktopDefault?.provider || '';
  if (effectiveId) {
    return catalog.find((p) => p.id === effectiveId);
  }
  return catalog[0];
}

function resolveDshModelOption(selectedProvider: string, selectedModel: string): ProviderModelOption | undefined {
  const entry = resolveDshProviderEntry(selectedProvider);
  const id = selectedModel.trim();
  if (!entry || !id) return undefined;
  return entry.models.find((m) => m.id === id);
}

function sanitizeDshDraftEffort(field: 'work' | 'review'): void {
  const provider = field === 'work' ? draftDsh.workProvider : draftDsh.reviewProvider;
  const model = field === 'work' ? draftDsh.workModel : draftDsh.reviewModel;
  const current = field === 'work' ? draftDsh.workEffort : draftDsh.reviewEffort;
  if (!current) return;
  const opt = resolveDshModelOption(provider, model);
  if (opt?.supportedEfforts !== undefined && !opt.supportedEfforts.includes(current)) {
    if (field === 'work') draftDsh.workEffort = '';
    else draftDsh.reviewEffort = '';
  }
}

function renderDshEffortBlock(
  field: 'work' | 'review',
  selectedProvider: string,
  selectedModel: string,
  currentEffort: DshEffort | '',
  disabled: boolean,
): string {
  const disAttr = disabled ? ' disabled' : '';
  const modelOpt = resolveDshModelOption(selectedProvider, selectedModel);
  const declared = modelOpt?.supportedEfforts;

  if (declared !== undefined && declared.length === 0) {
    return `
      <div class="dsh-effort-row" data-dsh-effort-wrap="${field}">
        <div class="field-label">
          <span>思考强度</span>
          <span class="field-hint">上游声明该模型无独立档位</span>
        </div>
        <div class="field-hint" style="padding:2px 0">将自动跟随上游默认思考行为。</div>
      </div>
    `;
  }

  const tiers: DshEffort[] = declared !== undefined ? declared : DSH_ALL_EFFORTS;
  const hint =
    declared !== undefined
      ? modelOpt?.defaultEffort
        ? `上游支持 ${tiers.length} 档 · 默认 ${modelOpt.defaultEffort}`
        : `上游支持 ${tiers.length} 档`
      : '上游未声明档位 · 显示全部 DSH 档位';

  const hasOutOfListCurrent = Boolean(currentEffort) && !tiers.includes(currentEffort as DshEffort);
  const buttons: Array<{ val: DshEffort | ''; label: string; title: string }> = [
    {
      val: '',
      label: '自动',
      title: modelOpt?.defaultEffort ? `跟随上游默认（${modelOpt.defaultEffort}）` : '跟随上游/模型默认思考强度',
    },
    ...tiers.map((ef) => ({
      val: ef,
      label: ef,
      title: modelOpt?.defaultEffort === ef ? `${ef}（上游默认）` : ef,
    })),
    ...(hasOutOfListCurrent
      ? [
          {
            val: currentEffort,
            label: `${currentEffort}*`,
            title: '当前已保存档位，但上游未列出此档位',
          },
        ]
      : []),
  ];

  return `
    <div class="dsh-effort-row" data-dsh-effort-wrap="${field}">
      <div class="field-label">
        <span>思考强度</span>
        <span class="field-hint">${esc(hint)}</span>
      </div>
      <div class="seg-group-wrap">
        ${buttons
          .map(
            (b) =>
              `<button type="button" class="seg-opt${currentEffort === b.val ? ' active' : ''}" data-dsh-effort-field="${field}" data-dsh-effort-val="${esc(b.val)}" title="${esc(b.title)}"${disAttr}>${esc(b.label)}</button>`,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderDshModelChips(
  field: 'work' | 'review',
  currentModel: string,
  models: ProviderModelOption[],
  filterText: string,
  disabled: boolean,
): string {
  const q = filterText.trim().toLowerCase();
  const filtered = q
    ? models.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
    : models;
  if (filtered.length === 0) {
    return `<div class="field-hint" data-dsh-model-list="${field}" style="padding:4px 2px">${models.length === 0 ? '该提供商暂无预设模型，可直接在上方手填模型 ID' : '未匹配到模型，可直接手填或清空筛选'}</div>`;
  }
  const trimmed = currentModel.trim();
  const disAttr = disabled ? ' disabled' : '';
  return `<div class="dsh-model-list" data-dsh-model-list="${field}">${filtered
    .map((m) => {
      const active = trimmed === m.id ? ' active' : '';
      const sameLabel = m.name.trim().toLowerCase() === m.id.toLowerCase();
      return (
        `<button type="button" class="model-chip${active}" data-pick-engine="dsh" data-pick-field="${field}" data-pick-val="${esc(m.id)}" title="${esc(m.name)} (${esc(m.id)})"${disAttr}>` +
        `<span class="model-chip-name">${esc(m.name)}</span>` +
        (sameLabel ? '' : `<span class="model-chip-id">${esc(m.id)}</span>`) +
        `</button>`
      );
    })
    .join('')}</div>`;
}

function renderDshRoleSection(
  field: 'work' | 'review',
  title: string,
  hint: string,
  selectedProvider: string,
  selectedModel: string,
  selectedEffort: DshEffort | '',
  filterText: string,
  disabled: boolean,
): string {
  const catalog = getDshCatalog();
  const disAttr = disabled ? ' disabled' : '';
  const desktopProvId = engineConfigs.dsh?.desktopDefault?.provider || '';
  const desktopProvEntry = desktopProvId ? catalog.find((p) => p.id === desktopProvId) : undefined;
  const autoLabel = desktopProvEntry
    ? `自动跟随 DSH 桌面端（当前: ${desktopProvEntry.displayName}）`
    : desktopProvId
      ? `自动跟随 DSH 桌面端（当前: ${desktopProvId}）`
      : '自动跟随 DSH 桌面端';

  const hasCustomProvider =
    Boolean(selectedProvider.trim()) && !catalog.some((p) => p.id === selectedProvider.trim());
  const provOptions = [
    `<option value=""${selectedProvider.trim() === '' ? ' selected' : ''}>${esc(autoLabel)}</option>`,
    ...catalog.map((p) => {
      const label =
        p.displayName && p.displayName !== p.id
          ? `${p.displayName} (${p.id}) · ${p.models.length}个模型`
          : `${p.id} · ${p.models.length}个模型`;
      return `<option value="${esc(p.id)}"${selectedProvider.trim() === p.id ? ' selected' : ''}>${esc(label)}</option>`;
    }),
    ...(hasCustomProvider
      ? [
          `<option value="${esc(selectedProvider.trim())}" selected>${esc(selectedProvider.trim())}（自定义）</option>`,
        ]
      : []),
  ].join('');

  const activeEntry = resolveDshProviderEntry(selectedProvider);
  const models = activeEntry?.models ?? [];

  return `
    <div class="cfg-section">
      <div class="field-label">
        <span>${esc(title)}</span>
        <span class="field-hint">${esc(hint)}</span>
      </div>
      <select class="cfg-select" data-dsh-provider="${field}" aria-label="${esc(title)}提供商"${disAttr}>
        ${provOptions}
      </select>
      <input class="text-input" data-cfg-engine="dsh" data-cfg-role="${field}" data-cfg-kind="model" type="text" placeholder="输入或从下方点选模型 ID" value="${esc(selectedModel)}"${disAttr} />
      ${
        models.length > 8
          ? `<input class="cfg-filter" data-cfg-engine="dsh" data-cfg-role="${field}" data-cfg-kind="filter" type="search" placeholder="筛选 ${esc(activeEntry?.displayName || activeEntry?.id || '')} 下的 ${models.length} 个模型..." value="${esc(filterText)}"${disAttr} />`
          : ''
      }
      ${renderDshModelChips(field, selectedModel, models, filterText, disabled)}
      ${renderDshEffortBlock(field, selectedProvider, selectedModel, selectedEffort, disabled)}
    </div>
  `;
}

function renderCodexModelChips(
  field: 'work' | 'review',
  current: string,
  suggestions: string[],
  disabled: boolean,
): string {
  if (!suggestions.length) return '';
  const trimmed = current.trim();
  const disAttr = disabled ? ' disabled' : '';
  return `<div class="chip-list">${suggestions
    .map((m) => {
      const active = trimmed === m ? ' active' : '';
      return `<button type="button" class="chip${active}" data-pick-engine="codex" data-pick-field="${field}" data-pick-val="${esc(m)}"${disAttr}>${esc(m)}</button>`;
    })
    .join('')}</div>`;
}

function renderCodexEngineFields(disabled: boolean, showNote: boolean): string {
  const cfg = engineConfigs.codex;
  const disAttr = disabled ? ' disabled' : '';
  const suggestions = cfg?.suggestedModels ?? [];
  const efforts: CodexEffort[] = ['low', 'medium', 'high', 'xhigh'];
  const configPath = cfg?.configPath || '~/.ask-codex/config.json';
  const envHint = 'CODEX_WORK_MODEL / CODEX_REVIEW_MODEL / SOL_EFFORT';
  return `
    <div class="field">
      <div class="field-label">
        <span>写代码 / 续聊默认模型</span>
        <span class="field-hint">work / resume / check</span>
      </div>
      <input class="text-input" data-cfg-engine="codex" data-cfg-role="work" data-cfg-kind="model" type="text" placeholder="输入或点选模型名" value="${esc(draftCodex.workModel)}"${disAttr} />
      ${renderCodexModelChips('work', draftCodex.workModel, suggestions, disabled)}
    </div>
    <div class="field">
      <div class="field-label">
        <span>终审 / 调研默认模型</span>
        <span class="field-hint">review / research</span>
      </div>
      <input class="text-input" data-cfg-engine="codex" data-cfg-role="review" data-cfg-kind="model" type="text" placeholder="输入或点选模型名" value="${esc(draftCodex.reviewModel)}"${disAttr} />
      ${renderCodexModelChips('review', draftCodex.reviewModel, suggestions, disabled)}
    </div>
    <div class="field">
      <div class="field-label">
        <span>推理强度（Reasoning Effort）</span>
        <span class="field-hint">默认 high</span>
      </div>
      <div class="seg-group">
        ${efforts
          .map(
            (ef) =>
              `<button type="button" class="seg-opt${draftCodex.effort === ef ? ' active' : ''}" data-pick-effort-engine="codex" data-pick-effort="${ef}"${disAttr}>${ef}</button>`,
          )
          .join('')}
      </div>
    </div>
    ${
      showNote
        ? `<div class="modal-note">
            配置文件：<span class="mono">${esc(configPath)}</span><br/>
            保存后对下一单立即生效；若命令显式传了环境变量（<span class="mono">${esc(envHint)}</span>）仍以环境变量优先。
          </div>`
        : ''
    }
  `;
}

function renderDshEngineFields(disabled: boolean, showNote: boolean): string {
  const cfg = engineConfigs.dsh;
  const configPath = cfg?.configPath || '~/.ask-dsh/config.json';
  const envHint = 'DSH_MODEL / DSH_WORK_MODEL / DSH_REVIEW_MODEL / DSH_PROVIDER / DSH_EFFORT';
  return `
    ${renderDshRoleSection('work', '写代码 / 续聊 / 调研默认模型', 'work / resume / research / check', draftDsh.workProvider, draftDsh.workModel, draftDsh.workEffort, draftDsh.workFilter, disabled)}
    ${renderDshRoleSection('review', '终审默认模型', 'review', draftDsh.reviewProvider, draftDsh.reviewModel, draftDsh.reviewEffort, draftDsh.reviewFilter, disabled)}
    ${
      showNote
        ? `<div class="modal-note">
            模型目录与思考档位实时读取自本机 DSH 桌面配置（共 ${getDshCatalog().length} 个提供商）。<br/>
            配置文件：<span class="mono">${esc(configPath)}</span><br/>
            保存后对下一单立即生效；若命令显式传了环境变量（<span class="mono">${esc(envHint)}</span>）仍以环境变量优先。
          </div>`
        : ''
    }
  `;
}

function renderWorkbuddyEngineFields(disabled: boolean, showNote: boolean): string {
  const cfg = engineConfigs.workbuddy;
  const disAttr = disabled ? ' disabled' : '';
  const wbEfforts: WorkbuddyEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const configPath = cfg?.configPath || '~/.ask-workbuddy/config.json';
  const envHint = 'WORKBUDDY_MODEL / WORKBUDDY_WORK_MODEL / WORKBUDDY_REVIEW_MODEL / WORKBUDDY_EFFORT';
  return `
    ${renderWorkbuddyRoleSection('work', '写代码 / 续聊 / 自检默认模型', 'work / resume / check', draftWorkbuddy.workModel, draftWorkbuddy.workFilter, disabled)}
    ${renderWorkbuddyRoleSection('review', '终审 / 调研默认模型', 'review / research', draftWorkbuddy.reviewModel, draftWorkbuddy.reviewFilter, disabled)}
    <div class="field">
      <div class="field-label">
        <span>思考强度（Reasoning Effort）</span>
        <span class="field-hint">默认 high</span>
      </div>
      <div class="seg-group">
        ${wbEfforts
          .map(
            (ef) =>
              `<button type="button" class="seg-opt${draftWorkbuddy.effort === ef ? ' active' : ''}" data-pick-effort-engine="workbuddy" data-pick-effort="${ef}"${disAttr}>${ef}</button>`,
          )
          .join('')}
      </div>
    </div>
    ${
      showNote
        ? `<div class="modal-note">
            模型目录实时读取自本机 CodeBuddy 账号缓存（共 ${getWorkbuddyModels().length} 个模型，标绿为 0 积分免费模型）。<br/>
            配置文件：<span class="mono">${esc(configPath)}</span><br/>
            保存后对下一单立即生效；若命令显式传了环境变量（<span class="mono">${esc(envHint)}</span>）仍以环境变量优先。
          </div>`
        : ''
    }
  `;
}

function renderSettingsModal(): void {
  settingsModal.classList.toggle('open', settingsOpen);
  if (shellEl) {
    (shellEl as HTMLElement & { inert: boolean }).inert = settingsOpen;
  }
  btnSettings.disabled = settingsOpen;
  if (!settingsOpen) return;
  settingsTitle.textContent = IS_ALL
    ? 'Ask 默认模型设置'
    : TARGET === 'codex'
      ? 'Codex 默认模型设置'
      : TARGET === 'workbuddy'
        ? 'WorkBuddy 默认模型设置'
        : 'DSH 默认模型设置';
  const formLocked = settingsLoading || settingsSaving || !settingsLoaded;
  btnSaveSettings.disabled = formLocked;
  btnSaveSettings.textContent = settingsSaving ? '保存中…' : '保存并生效';
  btnResetSettings.disabled = formLocked;
  btnCloseSettings.disabled = settingsSaving;
  btnCancelSettings.disabled = settingsSaving;

  if (settingsLoading) {
    settingsBody.innerHTML = '<div class="empty" style="margin:12px auto">正在读取最新配置与候选模型...</div>';
    return;
  }

  if (!settingsLoaded || !hasLoadedConfigs()) {
    settingsBody.innerHTML = `
      <div class="modal-err show" id="cfgErrBox">${esc(settingsError || '读取配置失败')}</div>
      <div style="text-align:center;padding:8px 0">
        <button class="btn primary" type="button" data-retry-config>重新读取配置</button>
      </div>
    `;
    return;
  }

  if (IS_ALL) {
    const codexPath = engineConfigs.codex?.configPath || '~/.ask-codex/config.json';
    const dshPath = engineConfigs.dsh?.configPath || '~/.ask-dsh/config.json';
    const wbPath = engineConfigs.workbuddy?.configPath || '~/.ask-workbuddy/config.json';
    settingsBody.innerHTML = `
      <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
      <div class="engine-group">
        <div class="engine-group-hd">
          <div class="engine-group-title"><span class="engine-pill">Codex</span><span>ask-codex 默认模型</span></div>
          <span class="field-hint mono">${esc(codexPath)}</span>
        </div>
        ${renderCodexEngineFields(settingsSaving, false)}
      </div>
      <div class="engine-group">
        <div class="engine-group-hd">
          <div class="engine-group-title"><span class="engine-pill dsh">DSH</span><span>ask-dsh 默认模型</span></div>
          <span class="field-hint">共 ${getDshCatalog().length} 个上游提供商</span>
        </div>
        ${renderDshEngineFields(settingsSaving, false)}
      </div>
      <div class="engine-group">
        <div class="engine-group-hd">
          <div class="engine-group-title"><span class="engine-pill workbuddy">WorkBuddy</span><span>ask-workbuddy 默认模型</span></div>
          <span class="field-hint">共 ${getWorkbuddyModels().length} 个账号模型 · 标绿免费</span>
        </div>
        ${renderWorkbuddyEngineFields(settingsSaving, false)}
      </div>
      <div class="modal-note">
        统一保存会先校验三套配置全部合法后再写入（<span class="mono">${esc(codexPath)}</span>、<span class="mono">${esc(dshPath)}</span>、<span class="mono">${esc(wbPath)}</span>），不会出现只保存一半的情况。<br/>
        保存后对下一单立即生效；若命令显式传了环境变量仍以环境变量优先。
      </div>
    `;
    if (settingsError) settingsBody.scrollTop = 0;
    return;
  }

  if (TARGET === 'workbuddy') {
    settingsBody.innerHTML = `
      <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
      ${renderWorkbuddyEngineFields(settingsSaving, true)}
    `;
    if (settingsError) settingsBody.scrollTop = 0;
    return;
  }

  if (TARGET === 'dsh') {
    settingsBody.innerHTML = `
      <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
      ${renderDshEngineFields(settingsSaving, true)}
    `;
    if (settingsError) settingsBody.scrollTop = 0;
    return;
  }

  settingsBody.innerHTML = `
    <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
    ${renderCodexEngineFields(settingsSaving, true)}
  `;
  if (settingsError) settingsBody.scrollTop = 0;
}

async function openSettingsModal(): Promise<void> {
  const seq = ++settingsLoadSeq;
  settingsOpen = true;
  settingsLoading = true;
  settingsLoaded = false;
  settingsError = '';
  renderSettingsModal();
  btnCloseSettings.focus();
  try {
    const res = await app.callServerTool({
      name: GET_CONFIG_TOOL,
      arguments: {},
    });
    if (seq !== settingsLoadSeq || !settingsOpen) return;
    if (IS_ALL) {
      const sc = res.structuredContent as AllConfigPayload | undefined;
      if (res.isError || !sc?.configs?.codex?.config || !sc?.configs?.dsh?.config || !sc?.configs?.workbuddy?.config) {
        const text = (res.content?.[0] as { text?: string } | undefined)?.text || '读取配置失败';
        settingsError = text;
        settingsLoaded = false;
      } else {
        syncDraftFromAllConfig(sc);
        settingsLoaded = true;
      }
    } else {
      const sc = res.structuredContent as ConfigPayload | undefined;
      if (res.isError || !sc?.config) {
        const text = (res.content?.[0] as { text?: string } | undefined)?.text || '读取配置失败';
        settingsError = text;
        settingsLoaded = false;
      } else {
        syncDraftFromConfig(sc);
        settingsLoaded = true;
      }
    }
  } catch (err: unknown) {
    if (seq !== settingsLoadSeq || !settingsOpen) return;
    settingsError = `读取配置失败：${(err as Error)?.message || '未知错误'}`;
    settingsLoaded = false;
  } finally {
    if (seq === settingsLoadSeq) {
      settingsLoading = false;
      renderSettingsModal();
    }
  }
}

function closeSettingsModal(): void {
  if (settingsSaving) return;
  settingsLoadSeq++;
  settingsOpen = false;
  settingsLoading = false;
  settingsLoaded = false;
  settingsError = '';
  renderSettingsModal();
  btnSettings.focus();
}

async function saveSettingsModal(): Promise<void> {
  if (settingsSaving || settingsLoading || !settingsLoaded) return;

  if (IS_ALL) {
    const codexPayload = currentCodexPayload();
    const dshPayload = currentDshPayload();
    const wbPayload = currentWorkbuddyPayload();
    const codexDirty = JSON.stringify(codexPayload) !== initialDrafts.codex;
    const dshDirty = JSON.stringify(dshPayload) !== initialDrafts.dsh;
    const wbDirty = JSON.stringify(wbPayload) !== initialDrafts.workbuddy;

    if (!codexDirty && !dshDirty && !wbDirty) {
      settingsOpen = false;
      settingsLoaded = false;
      renderSettingsModal();
      showNotice('默认模型配置无改动', 'ok', 2000);
      btnSettings.focus();
      return;
    }

    if (codexDirty && (!codexPayload.workModel || !codexPayload.reviewModel)) {
      settingsError = 'Codex 默认模型名称不能为空';
      renderSettingsModal();
      return;
    }
    if (dshDirty && (!dshPayload.workModel || !dshPayload.reviewModel)) {
      settingsError = 'DSH 默认模型名称不能为空';
      renderSettingsModal();
      return;
    }
    if (wbDirty && (!wbPayload.workModel || !wbPayload.reviewModel)) {
      settingsError = 'WorkBuddy 默认模型名称不能为空';
      renderSettingsModal();
      return;
    }

    const args: Record<string, unknown> = {};
    if (codexDirty) args.codex = codexPayload;
    if (dshDirty) args.dsh = dshPayload;
    if (wbDirty) args.workbuddy = wbPayload;

    settingsSaving = true;
    settingsError = '';
    renderSettingsModal();
    try {
      const res = await app.callServerTool({
        name: SAVE_CONFIG_TOOL,
        arguments: args,
      });
      const sc = res.structuredContent as (AllConfigPayload & { ok?: boolean }) | undefined;
      if (res.isError || !sc?.configs?.codex?.config || !sc?.configs?.dsh?.config || !sc?.configs?.workbuddy?.config) {
        const text = (res.content?.[0] as { text?: string } | undefined)?.text || '保存配置失败';
        settingsError = text;
        return;
      }
      syncDraftFromAllConfig(sc);
      settingsOpen = false;
      settingsLoaded = false;
      showNotice('默认模型设置已保存，下一单生效', 'ok', 2800);
      window.setTimeout(() => {
        if (!settingsOpen) btnSettings.focus();
      }, 0);
    } catch (err: unknown) {
      settingsError = `保存失败：${(err as Error)?.message || '未知错误'}`;
    } finally {
      settingsSaving = false;
      renderSettingsModal();
    }
    return;
  }

  const singleTarget = TARGET as MonitorTarget;
  const workModel =
    singleTarget === 'codex'
      ? draftCodex.workModel.trim()
      : singleTarget === 'workbuddy'
        ? draftWorkbuddy.workModel.trim()
        : draftDsh.workModel.trim();
  const reviewModel =
    singleTarget === 'codex'
      ? draftCodex.reviewModel.trim()
      : singleTarget === 'workbuddy'
        ? draftWorkbuddy.reviewModel.trim()
        : draftDsh.reviewModel.trim();
  if (!workModel || !reviewModel) {
    settingsError = '默认模型名称不能为空';
    renderSettingsModal();
    return;
  }
  settingsSaving = true;
  settingsError = '';
  renderSettingsModal();
  try {
    const args: Record<string, string> = { workModel, reviewModel };
    if (singleTarget === 'codex') {
      args.effort = draftCodex.effort;
    } else if (singleTarget === 'workbuddy') {
      args.effort = draftWorkbuddy.effort;
    } else {
      args.workProvider = draftDsh.workProvider.trim();
      args.reviewProvider = draftDsh.reviewProvider.trim();
      args.provider = draftDsh.workProvider.trim();
      args.workEffort = draftDsh.workEffort;
      args.reviewEffort = draftDsh.reviewEffort;
      args.effort = draftDsh.workEffort;
    }
    const res = await app.callServerTool({
      name: SAVE_CONFIG_TOOL,
      arguments: args,
    });
    const sc = res.structuredContent as (ConfigPayload & { ok?: boolean }) | undefined;
    if (res.isError || !sc?.config) {
      const text = (res.content?.[0] as { text?: string } | undefined)?.text || '保存配置失败';
      settingsError = text;
      return;
    }
    syncDraftFromConfig(sc);
    settingsOpen = false;
    settingsLoaded = false;
    showNotice('默认模型设置已保存，下一单生效', 'ok', 2800);
    window.setTimeout(() => {
      if (!settingsOpen) btnSettings.focus();
    }, 0);
  } catch (err: unknown) {
    settingsError = `保存失败：${(err as Error)?.message || '未知错误'}`;
  } finally {
    settingsSaving = false;
    renderSettingsModal();
  }
}

async function resetSettingsModal(): Promise<void> {
  if (settingsSaving || settingsLoading || !settingsLoaded) return;
  settingsSaving = true;
  settingsError = '';
  renderSettingsModal();
  try {
    const res = await app.callServerTool({
      name: RESET_CONFIG_TOOL,
      arguments: {},
    });
    if (IS_ALL) {
      const sc = res.structuredContent as (AllConfigPayload & { ok?: boolean }) | undefined;
      if (res.isError || !sc?.configs?.codex?.config || !sc?.configs?.dsh?.config || !sc?.configs?.workbuddy?.config) {
        const text = (res.content?.[0] as { text?: string } | undefined)?.text || '恢复默认失败';
        settingsError = text;
        return;
      }
      syncDraftFromAllConfig(sc);
      showNotice('已将三引擎恢复为默认模型配置，下一单生效', 'ok', 2800);
    } else {
      const sc = res.structuredContent as (ConfigPayload & { ok?: boolean }) | undefined;
      if (res.isError || !sc?.config) {
        const text = (res.content?.[0] as { text?: string } | undefined)?.text || '恢复默认失败';
        settingsError = text;
        return;
      }
      syncDraftFromConfig(sc);
      showNotice('已恢复默认模型配置，下一单生效', 'ok', 2800);
    }
  } catch (err: unknown) {
    settingsError = `恢复默认失败：${(err as Error)?.message || '未知错误'}`;
  } finally {
    settingsSaving = false;
    renderSettingsModal();
  }
}

btnRefresh.addEventListener('click', () => void fetchDetail(undefined, true));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void fetchDetail();
});
window.addEventListener('focus', () => {
  if (!document.hidden && Date.now() - lastFetchOkAt > 800) {
    void fetchDetail();
  }
});
btnSettings.addEventListener('click', () => {
  if (settingsOpen || settingsSaving) return;
  void openSettingsModal();
});
btnCloseSettings.addEventListener('click', closeSettingsModal);
btnCancelSettings.addEventListener('click', closeSettingsModal);
btnSaveSettings.addEventListener('click', () => void saveSettingsModal());
btnResetSettings.addEventListener('click', () => void resetSettingsModal());

settingsModal.addEventListener('click', (ev) => {
  if (ev.target === settingsModal) closeSettingsModal();
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && settingsOpen) {
    closeSettingsModal();
  }
});

settingsBody.addEventListener('change', (ev) => {
  if (settingsLoading || settingsSaving || !settingsLoaded) return;
  const select = ev.target as HTMLSelectElement;
  const role = select.dataset?.dshProvider;
  if (role === 'work' || role === 'review') {
    const nextProvider = select.value;
    if (role === 'work') {
      draftDsh.workProvider = nextProvider;
      draftDsh.workFilter = '';
      const entry = resolveDshProviderEntry(nextProvider);
      if (entry && entry.models.length > 0 && !entry.models.some((m) => m.id === draftDsh.workModel.trim())) {
        draftDsh.workModel = entry.models[0].id;
      }
      sanitizeDshDraftEffort('work');
    } else {
      draftDsh.reviewProvider = nextProvider;
      draftDsh.reviewFilter = '';
      const entry = resolveDshProviderEntry(nextProvider);
      if (entry && entry.models.length > 0 && !entry.models.some((m) => m.id === draftDsh.reviewModel.trim())) {
        draftDsh.reviewModel = entry.models[0].id;
      }
      sanitizeDshDraftEffort('review');
    }
    settingsError = '';
    const scrollTop = settingsBody.scrollTop;
    renderSettingsModal();
    settingsBody.scrollTop = scrollTop;
  }
});

settingsBody.addEventListener('input', (ev) => {
  if (settingsLoading || settingsSaving || !settingsLoaded) return;
  const input = ev.target as HTMLInputElement;
  const engine = input.dataset?.cfgEngine as MonitorTarget | undefined;
  const role = input.dataset?.cfgRole as 'work' | 'review' | undefined;
  const kind = input.dataset?.cfgKind;
  if (!engine || (role !== 'work' && role !== 'review')) return;

  if (kind === 'model') {
    const val = input.value;
    if (engine === 'codex') {
      if (role === 'work') draftCodex.workModel = val;
      else draftCodex.reviewModel = val;
    } else if (engine === 'workbuddy') {
      if (role === 'work') draftWorkbuddy.workModel = val;
      else draftWorkbuddy.reviewModel = val;
    } else if (engine === 'dsh') {
      if (role === 'work') draftDsh.workModel = val;
      else draftDsh.reviewModel = val;
    }
    settingsBody
      .querySelectorAll<HTMLButtonElement>(`[data-pick-engine="${engine}"][data-pick-field="${role}"]`)
      .forEach((btn) => {
        btn.classList.toggle('active', (btn.dataset.pickVal || '') === val.trim());
      });
    if (engine === 'dsh') {
      sanitizeDshDraftEffort(role);
      const host = settingsBody.querySelector<HTMLElement>(`[data-dsh-effort-wrap="${role}"]`);
      if (host) {
        const prov = role === 'work' ? draftDsh.workProvider : draftDsh.reviewProvider;
        const ef = role === 'work' ? draftDsh.workEffort : draftDsh.reviewEffort;
        const wrap = document.createElement('div');
        wrap.innerHTML = renderDshEffortBlock(role, prov, val, ef, settingsSaving);
        if (wrap.firstElementChild) host.replaceWith(wrap.firstElementChild);
      }
    }
  } else if (kind === 'filter') {
    if (engine === 'workbuddy') {
      if (role === 'work') draftWorkbuddy.workFilter = input.value;
      else draftWorkbuddy.reviewFilter = input.value;
      const listHost = settingsBody.querySelector<HTMLElement>(`[data-wb-model-list="${role}"]`);
      if (listHost) {
        const currentVal = role === 'work' ? draftWorkbuddy.workModel : draftWorkbuddy.reviewModel;
        const html = renderWorkbuddyModelChips(role, currentVal, getWorkbuddyModels(), input.value, settingsSaving);
        const wrap = document.createElement('div');
        wrap.innerHTML = html;
        const replacement = wrap.firstElementChild;
        if (replacement) listHost.replaceWith(replacement);
      }
    } else if (engine === 'dsh') {
      if (role === 'work') draftDsh.workFilter = input.value;
      else draftDsh.reviewFilter = input.value;
      const listHost = settingsBody.querySelector<HTMLElement>(`[data-dsh-model-list="${role}"]`);
      const entry = resolveDshProviderEntry(role === 'work' ? draftDsh.workProvider : draftDsh.reviewProvider);
      if (listHost && entry) {
        const currentVal = role === 'work' ? draftDsh.workModel : draftDsh.reviewModel;
        const html = renderDshModelChips(role, currentVal, entry.models, input.value, settingsSaving);
        const wrap = document.createElement('div');
        wrap.innerHTML = html;
        const replacement = wrap.firstElementChild;
        if (replacement) listHost.replaceWith(replacement);
      }
    }
  }
});

settingsBody.addEventListener('click', (ev) => {
  const target = ev.target as HTMLElement;
  if (target.closest('[data-retry-config]')) {
    if (!settingsLoading && !settingsSaving) void openSettingsModal();
    return;
  }
  if (settingsLoading || settingsSaving || !settingsLoaded) return;
  const pickBtn = target.closest<HTMLButtonElement>('[data-pick-field]');
  if (pickBtn) {
    const engine = pickBtn.dataset.pickEngine as MonitorTarget | undefined;
    const field = pickBtn.dataset.pickField;
    const val = pickBtn.dataset.pickVal ?? '';
    if (engine === 'codex') {
      if (field === 'work') draftCodex.workModel = val;
      else if (field === 'review') draftCodex.reviewModel = val;
    } else if (engine === 'workbuddy') {
      if (field === 'work') draftWorkbuddy.workModel = val;
      else if (field === 'review') draftWorkbuddy.reviewModel = val;
    } else if (engine === 'dsh') {
      if (field === 'work') {
        draftDsh.workModel = val;
        sanitizeDshDraftEffort('work');
      } else if (field === 'review') {
        draftDsh.reviewModel = val;
        sanitizeDshDraftEffort('review');
      } else if (field === 'provider') {
        draftDsh.provider = val;
      }
    }
    settingsError = '';
    const scrollTop = settingsBody.scrollTop;
    renderSettingsModal();
    settingsBody.scrollTop = scrollTop;
    return;
  }
  const dshEffortBtn = target.closest<HTMLButtonElement>('[data-dsh-effort-field]');
  if (dshEffortBtn) {
    const efField = dshEffortBtn.dataset.dshEffortField;
    const efVal = (dshEffortBtn.dataset.dshEffortVal ?? '') as DshEffort | '';
    if (efField === 'work') draftDsh.workEffort = efVal;
    else if (efField === 'review') draftDsh.reviewEffort = efVal;
    settingsError = '';
    const scrollTop = settingsBody.scrollTop;
    renderSettingsModal();
    settingsBody.scrollTop = scrollTop;
    return;
  }
  const effortBtn = target.closest<HTMLButtonElement>('[data-pick-effort]');
  if (effortBtn) {
    const efEngine = effortBtn.dataset.pickEffortEngine as MonitorTarget | undefined;
    const ef = effortBtn.dataset.pickEffort;
    if (ef && efEngine === 'codex') {
      draftCodex.effort = ef as CodexEffort;
      settingsError = '';
      const scrollTop = settingsBody.scrollTop;
      renderSettingsModal();
      settingsBody.scrollTop = scrollTop;
    } else if (ef && efEngine === 'workbuddy') {
      draftWorkbuddy.effort = ef as WorkbuddyEffort;
      settingsError = '';
      const scrollTop = settingsBody.scrollTop;
      renderSettingsModal();
      settingsBody.scrollTop = scrollTop;
    }
  }
});

btnAbort.addEventListener('click', async () => {
  if (settingsOpen || !detail || detail.summary.status !== 'running') return;
  if (!abortArmed) {
    abortArmed = true;
    render();
    window.setTimeout(() => {
      if (abortArmed) {
        abortArmed = false;
        render();
      }
    }, 4000);
    return;
  }
  abortArmed = false;
  btnAbort.disabled = true;
  try {
    const abortArgs: Record<string, string> = { runId: detail.summary.runId };
    if (IS_ALL) abortArgs.target = detail.summary.target;
    const res = await app.callServerTool({
      name: ABORT_TOOL,
      arguments: abortArgs,
    });
    const text = (res.content?.[0] as { text?: string } | undefined)?.text || '';
    if (res.isError) showNotice(text || '中止失败');
    await fetchDetail(summaryKey(detail.summary), true);
  } catch (err: unknown) {
    showNotice(`中止失败: ${(err as Error)?.message || '未知错误'}`);
  }
});

async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

contentBody.addEventListener('click', async (ev) => {
  const target = ev.target as HTMLElement;
  if (target.closest('[data-copy-prompt]')) {
    ev.stopPropagation();
    const text = detail?.prompt?.trim() || '';
    const runKey = detail ? summaryKey(detail.summary) : '';
    if (!text || !runKey) return;
    const ok = await copyText(text);
    if (ok) {
      copiedRunKey = runKey;
      if (copiedResetTimer !== null) window.clearTimeout(copiedResetTimer);
      copiedResetTimer = window.setTimeout(() => {
        copiedRunKey = '';
        copiedResetTimer = null;
        render();
      }, 1800);
      render();
    } else {
      showNotice('复制失败：当前环境限制访问剪贴板，可展开后手动选中复制');
    }
    return;
  }
  if (target.closest('#btnToggleThinking')) {
    showThinking = !showThinking;
    render();
    return;
  }
  const openFileBtn = target.closest<HTMLElement>('[data-open-file]');
  if (openFileBtn && detail?.summary.workdir) {
    ev.stopPropagation();
    const rel = openFileBtn.dataset.openFile || '';
    const isAbs = rel.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rel);
    const rawFull = isAbs ? rel : `${detail.summary.workdir}/${rel}`;
    const normalized = rawFull.replace(/\\/g, '/').replace(/\/+/g, '/');
    const fileUri = normalized.startsWith('/')
      ? `file://${encodeURI(normalized)}`
      : `file:///${encodeURI(normalized)}`;
    try {
      const res = await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: fileUri },
        },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      if (res?.isError) {
        showNotice('无法在当前视图打开该文件');
      }
    } catch {
      showNotice('当前视图不支持直接打开文件标签页');
    }
    return;
  }

  const hd = target.closest<HTMLElement>('[data-toggle-id]');
  if (!hd) return;
  const id = hd.dataset.toggleId || '';
  if (expandedIds.has(id)) expandedIds.delete(id);
  else expandedIds.add(id);
  render();
});

async function init(): Promise<void> {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) syncTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    const caps = app.getHostCapabilities();
    isGlobalSurface = !caps?.message;
    initializedSurface = true;
    if (isGlobalSurface && !windowExplicitlyChosen) {
      lockedWindowId = ALL_WINDOWS_ID;
    }

    if (tickTimer === null) {
      tickTimer = window.setInterval(() => {
        if (detail?.summary.status === 'running') {
          metaElapsed.textContent = fmtElapsed(Date.now() - detail.summary.startedAt);
        }
      }, 1000);
    }

    await fetchDetail();
  } catch (err: unknown) {
    showNotice(`连接宿主失败: ${(err as Error)?.message || '未知错误'}`);
  }
}

void init();
