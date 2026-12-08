import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { z } from 'zod';
import {
  ALL_WINDOWS_ID,
  type CodexEffort,
  type CodexMonitorConfig,
  type ConfigPayload,
  type DshMonitorConfig,
  type MonitorPayload,
  type MonitorTarget,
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

declare const __MONITOR_TARGET__: MonitorTarget;
declare const __MONITOR_TITLE__: string;

const TARGET: MonitorTarget = __MONITOR_TARGET__;
const TITLE: string = __MONITOR_TITLE__;
const LIST_TOOL = `${TARGET}_list_runs`;
const DETAIL_TOOL = `${TARGET}_get_run_detail`;
const ABORT_TOOL = `${TARGET}_abort_run`;
const GET_CONFIG_TOOL = `${TARGET}_get_config`;
const SAVE_CONFIG_TOOL = `${TARGET}_save_config`;
const RESET_CONFIG_TOOL = `${TARGET}_reset_config`;
const CLI_CMD = `ask-${TARGET}`;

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
let selectedRunId = '';
let userLockedRunId = '';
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
let copiedRunId = '';
let noticeTimer: number | null = null;
let noticeTone: 'warn' | 'ok' = 'warn';
let followupDraftRunId = '';
let inFlight = false;
let settingsOpen = false;
let settingsLoading = false;
let settingsLoaded = false;
let settingsSaving = false;
let settingsError = '';
let settingsLoadSeq = 0;
let configState: ConfigPayload | null = null;
let draftWorkModel = '';
let draftReviewModel = '';
let draftEffort: CodexEffort | WorkbuddyEffort = 'high';
let draftProvider = '';
let draftWorkProvider = '';
let draftReviewProvider = '';
let dshWorkFilter = '';
let dshReviewFilter = '';
let wbWorkFilter = '';
let wbReviewFilter = '';
const expandedIds = new Set<string>();

const el = (id: string) => document.getElementById(id)!;
const shellEl = document.querySelector<HTMLElement>('.shell');
const statsBar = document.getElementById('statsBar');
const stCreditsWrap = document.getElementById('stCreditsWrap');
const stCredits = document.getElementById('stCredits');
const windowLabel = el('windowLabel');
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
const btnFollowup = el('btnFollowup') as HTMLButtonElement;
const settingsModal = el('settingsModal');
const settingsTitle = el('settingsTitle');
const settingsBody = el('settingsBody');
const btnCloseSettings = el('btnCloseSettings') as HTMLButtonElement;
const btnCancelSettings = el('btnCancelSettings') as HTMLButtonElement;
const btnResetSettings = el('btnResetSettings') as HTMLButtonElement;
const btnSaveSettings = el('btnSaveSettings') as HTMLButtonElement;
const followupBar = el('followupBar');
const followupInput = el('followupInput') as HTMLInputElement;
const btnSendFollowup = el('btnSendFollowup') as HTMLButtonElement;
const btnCancelFollowup = el('btnCancelFollowup') as HTMLButtonElement;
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

function renderWindowOptions(): void {
  const showSelector = initializedSurface && isGlobalSurface;
  windowSelect.classList.toggle('hidden', !showSelector);
  windowLabel.classList.toggle('hidden', showSelector);

  if (!showSelector) {
    const title = currentWindowTitle();
    const count = runs.length;
    const labelText = lockedWindowId && lockedWindowId !== ALL_WINDOWS_ID
      ? `${title}${count > 0 ? ` (${count}单)` : ''}`
      : '当前会话';
    windowLabel.textContent = labelText;
    windowLabel.title = `已锁定本会话：${title}`;
    return;
  }

  if (windowSelectBusy) return;
  const effectiveWin = lockedWindowId || ALL_WINDOWS_ID;
  const sig =
    `${effectiveWin}|` +
    windows.map((w) => `${w.conversationId}:${w.isActive ? 1 : 0}:${w.runCount}:${w.title}`).join('|');
  if (sig === lastWindowOptionsSig && windowSelect.options.length > 0) {
    if (windowSelect.value !== effectiveWin) {
      windowSelect.value = effectiveWin;
    }
    return;
  }
  lastWindowOptionsSig = sig;
  windowSelect.innerHTML = '';

  const hasCurrentInList =
    effectiveWin === ALL_WINDOWS_ID || windows.some((w) => w.conversationId === effectiveWin);
  if (!hasCurrentInList && effectiveWin) {
    const opt = document.createElement('option');
    opt.value = effectiveWin;
    opt.textContent = `窗口 ${effectiveWin.slice(0, 8)} (0单)`;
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

  const allOpt = document.createElement('option');
  allOpt.value = ALL_WINDOWS_ID;
  allOpt.textContent = '全部窗口（含外部终端）';
  if (effectiveWin === ALL_WINDOWS_ID) allOpt.selected = true;
  windowSelect.appendChild(allOpt);
}

function renderRunOptions(): void {
  if (selectBusy) {
    return;
  }
  const sig =
    `${lockedWindowId}|` +
    runs.map((r) => `${r.runId}:${r.status}:${r.workdir}:${r.mode}:${r.model}:${r.fromSubagent ? 1 : 0}`).join('|');
  if (sig === lastOptionsSig && runSelect.options.length > 0) {
    if (selectedRunId && runSelect.value !== selectedRunId) {
      runSelect.value = selectedRunId;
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
    opt.value = r.runId;
    const prefix = r.status === 'running' ? '● ' : '';
    const subTag = r.fromSubagent ? '[子代理] ' : '';
    const t = new Date(r.startedAt).toLocaleTimeString([], { hour12: false });
    opt.textContent = `${prefix}${subTag}${t} · ${projName(r.workdir)} · ${r.mode} · ${r.model}`;
    if (r.runId === selectedRunId) opt.selected = true;
    runSelect.appendChild(opt);
  }
}

function renderRunningBanner(): void {
  const activeRun = runs.find((r) => r.status === 'running' && r.runId !== selectedRunId);
  if (!activeRun) {
    runningBanner.classList.remove('show');
    return;
  }
  const t = new Date(activeRun.startedAt).toLocaleTimeString([], { hour12: false });
  runningBannerText.textContent = `后台运行中：${t} · ${projName(activeRun.workdir)} · ${activeRun.mode}`;
  runningBanner.dataset.runId = activeRun.runId;
  runningBanner.classList.add('show');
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

function render(): void {
  renderWindowOptions();
  renderRunOptions();
  renderRunningBanner();
  if (isSwitching || !detail || (selectedRunId && detail.summary.runId !== selectedRunId)) {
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
    if (TARGET === 'workbuddy' && stCreditsWrap && stCredits) {
      stCreditsWrap.style.display = '';
      statsBar?.classList.add('six');
      stCredits.textContent = '-';
    }
    btnAbort.disabled = true;
    btnFollowup.disabled = true;
    tabDiff.textContent = '改动对比';
    const isScopedWindow = Boolean(lockedWindowId && lockedWindowId !== ALL_WINDOWS_ID);
    const emptyMsg = isSwitching
      ? '<div class="empty">正在加载任务详情...</div>'
      : isScopedWindow
        ? isGlobalSurface
          ? `<div class="empty">当前主窗口「${esc(currentWindowTitle())}」暂无 ${esc(TITLE)} 派单记录。<br/>在本窗口派一次 ${esc(CLI_CMD)} 会自动实时出现，也可在顶部切到「全部窗口」。</div>`
          : `<div class="empty">当前会话「${esc(currentWindowTitle())}」暂无 ${esc(TITLE)} 派单记录。<br/>在本会话派一次 ${esc(CLI_CMD)} 会自动实时出现。</div>`
        : `<div class="empty">还没有 ${esc(TITLE)} 运行记录。<br/>用 ${esc(CLI_CMD)} 派一次活就会在这里实时出现。</div>`;
    setBodyHtml(emptyMsg);
    return;
  }

  const s = detail.summary;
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
  if (TARGET === 'workbuddy' && stCreditsWrap && stCredits) {
    stCreditsWrap.style.display = '';
    statsBar?.classList.add('six');
    const c = s.usage.credits;
    stCredits.textContent =
      typeof c === 'number' && Number.isFinite(c)
        ? c === 0
          ? '0 (免)'
          : c < 0.01
            ? c.toFixed(4)
            : Number(c.toFixed(2)).toString()
        : '-';
  }

  btnAbort.disabled = isSwitching || s.status !== 'running';
  btnAbort.textContent = abortArmed ? '确认中止?' : '中止任务';
  btnFollowup.disabled = isSwitching || !s.sessionId || s.runId !== selectedRunId;

  tabDiff.textContent = `改动对比 (${detail.diff.totalFiles})`;

  if (activeTab === 'stream') {
    const blocks: string[] = [];
    const promptText = detail.prompt?.trim() || '';
    if (promptText) {
      const promptToggleId = `prompt:${s.runId}`;
      const isPromptOpen = expandedIds.has(promptToggleId);
      const compactPreview = promptText.replace(/\s+/g, ' ').trim();
      const sourceTag =
        detail.promptSource === 'transcript'
          ? `<span class="kind-tag" title="老任务元数据无提示词，已从对应反重力对话记录自动补抓">对话补抓</span>`
          : '';
      const isCopied = copiedRunId === s.runId;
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

function clearFollowupDraft(): void {
  followupDraftRunId = '';
  followupInput.value = '';
  followupBar.classList.remove('open');
}

function applyPayload(payload: Payload | undefined, fromToolResult = false): void {
  if (!payload) return;
  if (Array.isArray(payload.windows)) {
    windows = payload.windows;
  }

  const prevRunId = selectedRunId;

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
        selectedRunId = '';
        userLockedRunId = '';
        detail = null;
        lastRenderedHtml = '';
        abortArmed = false;
        clearFollowupDraft();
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
          selectedRunId = '';
          userLockedRunId = '';
          detail = null;
          lastRenderedHtml = '';
          abortArmed = false;
          clearFollowupDraft();
        }
      }
    } else if (payload.activeWindowId && payload.activeWindowId !== lockedWindowId) {
      // Already locked to a specific window; ignore passive push from another window.
      renderWindowOptions();
      return;
    }
  } else {
    if (!lockedWindowId && payload.activeWindowId) {
      lockedWindowId = initializedSurface && isGlobalSurface ? ALL_WINDOWS_ID : payload.activeWindowId;
    } else if (lockedWindowId && payload.activeWindowId && payload.activeWindowId !== lockedWindowId) {
      // Discard stale response belonging to a different window than our locked window.
      renderWindowOptions();
      return;
    }
  }

  const incomingDetailId = payload.detail?.summary.runId || '';
  if (Array.isArray(payload.runs)) {
    runs = payload.runs;
    if (userLockedRunId && !runs.some((r) => r.runId === userLockedRunId)) {
      userLockedRunId = '';
    }
    if (runs.length === 0) {
      selectedRunId = '';
      detail = null;
    } else if (fromToolResult && incomingDetailId && runs.some((r) => r.runId === incomingDetailId)) {
      selectedRunId = incomingDetailId;
      if (payload.explicitWindow) userLockedRunId = incomingDetailId;
    } else if (!selectedRunId || !runs.some((r) => r.runId === selectedRunId)) {
      selectedRunId = runs[0].runId;
    }
  }
  if (payload.detail !== undefined) {
    if (runs.length === 0) {
      detail = null;
    } else if (!selectedRunId || !incomingDetailId || incomingDetailId === selectedRunId) {
      detail = payload.detail;
      if (detail && !selectedRunId) selectedRunId = detail.summary.runId;
    }
  }
  if (selectedRunId !== prevRunId) {
    abortArmed = false;
    clearFollowupDraft();
  }
  render();
  scheduleNextPoll();
}

async function fetchDetail(explicitRunId?: string, force = false): Promise<void> {
  if (inFlight && !force) return;
  const seq = ++fetchSeq;
  const requestedWindowId = lockedWindowId;
  inFlight = true;
  try {
    const targetId = explicitRunId ?? selectedRunId;
    const args: Record<string, string> = {};
    if (targetId) args.runId = targetId;
    if (requestedWindowId) args.windowId = requestedWindowId;
    const res = await app.callServerTool({
      name: DETAIL_TOOL,
      arguments: args,
    });
    if (seq !== fetchSeq) return;
    const incoming = res.structuredContent as Payload | undefined;
    if (lockedWindowId && incoming?.activeWindowId && incoming.activeWindowId !== lockedWindowId) return;
    if (requestedWindowId && lockedWindowId && requestedWindowId !== lockedWindowId) return;
    if (explicitRunId && explicitRunId !== selectedRunId) return;
    isSwitching = false;
    clearWarnNotice();
    applyPayload(incoming, false);
  } catch (err: unknown) {
    if (seq === fetchSeq) {
      isSwitching = false;
      render();
      showNotice(`刷新失败: ${(err as Error)?.message || '未知错误'}`);
    }
  } finally {
    if (seq === fetchSeq) inFlight = false;
  }
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  const hasRunning = runs.some((r) => r.status === 'running') || detail?.summary.status === 'running';
  const intervalMs = hasRunning ? 800 : 3000;
  pollTimer = window.setTimeout(() => {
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
  if (!isGlobalSurface) return;
  const nextWindowId = windowSelect.value || ALL_WINDOWS_ID;
  if (nextWindowId === lockedWindowId) return;
  lockedWindowId = nextWindowId;
  windowExplicitlyChosen = true;
  selectedRunId = '';
  userLockedRunId = '';
  abortArmed = false;
  isSwitching = true;
  detail = null;
  runs = [];
  lastRenderedHtml = '';
  followupInput.value = '';
  followupBar.classList.remove('open');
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
  selectedRunId = runSelect.value;
  userLockedRunId = selectedRunId;
  abortArmed = false;
  isSwitching = true;
  detail = null;
  lastRenderedHtml = '';
  followupInput.value = '';
  followupBar.classList.remove('open');
  render();
  void fetchDetail(selectedRunId, true);
});

btnJumpRunning.addEventListener('click', () => {
  const targetId = runningBanner.dataset.runId || '';
  if (!targetId) return;
  selectedRunId = targetId;
  userLockedRunId = targetId;
  abortArmed = false;
  isSwitching = true;
  detail = null;
  lastRenderedHtml = '';
  followupInput.value = '';
  followupBar.classList.remove('open');
  render();
  void fetchDetail(targetId, true);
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

function syncDraftFromConfig(payload: ConfigPayload): void {
  configState = payload;
  draftWorkModel = payload.config.workModel || '';
  draftReviewModel = payload.config.reviewModel || '';
  if (TARGET === 'codex') {
    draftEffort = ((payload.config as CodexMonitorConfig).effort || 'high') as CodexEffort;
  } else if (TARGET === 'workbuddy') {
    draftEffort = ((payload.config as WorkbuddyMonitorConfig).effort || 'high') as WorkbuddyEffort;
    wbWorkFilter = '';
    wbReviewFilter = '';
  } else {
    const dshCfg = payload.config as DshMonitorConfig;
    draftProvider = dshCfg.provider || '';
    draftWorkProvider = dshCfg.workProvider ?? dshCfg.provider ?? '';
    draftReviewProvider = dshCfg.reviewProvider ?? dshCfg.provider ?? '';
    dshWorkFilter = '';
    dshReviewFilter = '';
  }
}

function getWorkbuddyModels(): WorkbuddyModelOption[] {
  if (configState?.workbuddyModels?.length) return configState.workbuddyModels;
  return (configState?.suggestedModels ?? []).map((id) => ({ id, name: id }));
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
        `<button type="button" class="model-chip${active}" data-pick-field="${field}" data-pick-val="${esc(m.id)}" title="${esc(m.name)} (${esc(m.id)})${m.credits ? ' · ' + esc(m.credits) : ''}"${disAttr}>` +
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
  const inputId = field === 'work' ? 'cfgWorkInput' : 'cfgReviewInput';
  const filterId = field === 'work' ? 'cfgWorkFilter' : 'cfgReviewFilter';
  return `
    <div class="cfg-section">
      <div class="field-label">
        <span>${esc(title)}</span>
        <span class="field-hint">${esc(hint)}</span>
      </div>
      <input class="text-input" id="${inputId}" type="text" placeholder="输入或从下方点选模型 ID" value="${esc(selectedModel)}"${disAttr} />
      ${
        models.length > 5
          ? `<input class="cfg-filter" id="${filterId}" type="search" placeholder="筛选 WorkBuddy 账号下的 ${models.length} 个模型（可搜 free / hy4 / glm / kimi）..." value="${esc(filterText)}"${disAttr} />`
          : ''
      }
      ${renderWorkbuddyModelChips(field, selectedModel, models, filterText, disabled)}
    </div>
  `;
}

function getDshCatalog(): ProviderCatalogEntry[] {
  return configState?.providerCatalog ?? [];
}

function resolveDshProviderEntry(selectedProvider: string): ProviderCatalogEntry | undefined {
  const catalog = getDshCatalog();
  const effectiveId = selectedProvider.trim() || configState?.desktopDefault?.provider || '';
  if (effectiveId) {
    return catalog.find((p) => p.id === effectiveId);
  }
  return catalog[0];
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
        `<button type="button" class="model-chip${active}" data-pick-field="${field}" data-pick-val="${esc(m.id)}" title="${esc(m.name)} (${esc(m.id)})"${disAttr}>` +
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
  filterText: string,
  disabled: boolean,
): string {
  const catalog = getDshCatalog();
  const disAttr = disabled ? ' disabled' : '';
  const desktopProvId = configState?.desktopDefault?.provider || '';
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
  const inputId = field === 'work' ? 'cfgWorkInput' : 'cfgReviewInput';
  const filterId = field === 'work' ? 'cfgWorkFilter' : 'cfgReviewFilter';

  return `
    <div class="cfg-section">
      <div class="field-label">
        <span>${esc(title)}</span>
        <span class="field-hint">${esc(hint)}</span>
      </div>
      <select class="cfg-select" data-dsh-provider="${field}" aria-label="${esc(title)}提供商"${disAttr}>
        ${provOptions}
      </select>
      <input class="text-input" id="${inputId}" type="text" placeholder="输入或从下方点选模型 ID" value="${esc(selectedModel)}"${disAttr} />
      ${
        models.length > 8
          ? `<input class="cfg-filter" id="${filterId}" type="search" placeholder="筛选 ${esc(activeEntry?.displayName || activeEntry?.id || '')} 下的 ${models.length} 个模型..." value="${esc(filterText)}"${disAttr} />`
          : ''
      }
      ${renderDshModelChips(field, selectedModel, models, filterText, disabled)}
    </div>
  `;
}

function renderModelChips(field: 'work' | 'review', current: string, suggestions: string[], disabled: boolean): string {
  if (!suggestions.length) return '';
  const trimmed = current.trim();
  const disAttr = disabled ? ' disabled' : '';
  return `<div class="chip-list">${suggestions
    .map((m) => {
      const active = trimmed === m ? ' active' : '';
      return `<button type="button" class="chip${active}" data-pick-field="${field}" data-pick-val="${esc(m)}"${disAttr}>${esc(m)}</button>`;
    })
    .join('')}</div>`;
}

function renderSettingsModal(): void {
  settingsModal.classList.toggle('open', settingsOpen);
  if (shellEl) {
    (shellEl as HTMLElement & { inert: boolean }).inert = settingsOpen;
  }
  btnSettings.disabled = settingsOpen;
  if (!settingsOpen) return;
  settingsTitle.textContent =
    TARGET === 'codex'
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

  if (!settingsLoaded || !configState) {
    settingsBody.innerHTML = `
      <div class="modal-err show" id="cfgErrBox">${esc(settingsError || '读取配置失败')}</div>
      <div style="text-align:center;padding:8px 0">
        <button class="btn primary" type="button" data-retry-config>重新读取配置</button>
      </div>
    `;
    return;
  }

  const disAttr = settingsSaving ? ' disabled' : '';
  const configPath =
    configState.configPath ||
    (TARGET === 'codex'
      ? '~/.ask-codex/config.json'
      : TARGET === 'workbuddy'
        ? '~/.ask-workbuddy/config.json'
        : '~/.ask-dsh/config.json');
  const envHint =
    TARGET === 'codex'
      ? 'CODEX_WORK_MODEL / CODEX_REVIEW_MODEL / SOL_EFFORT'
      : TARGET === 'workbuddy'
        ? 'WORKBUDDY_MODEL / WORKBUDDY_WORK_MODEL / WORKBUDDY_REVIEW_MODEL / WORKBUDDY_EFFORT'
        : 'DSH_MODEL / DSH_WORK_MODEL / DSH_REVIEW_MODEL / DSH_PROVIDER';

  if (TARGET === 'workbuddy') {
    const wbEfforts: WorkbuddyEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    settingsBody.innerHTML = `
      <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
      ${renderWorkbuddyRoleSection('work', '写代码 / 续聊 / 自检默认模型', 'work / resume / check', draftWorkModel, wbWorkFilter, settingsSaving)}
      ${renderWorkbuddyRoleSection('review', '终审 / 调研默认模型', 'review / research', draftReviewModel, wbReviewFilter, settingsSaving)}
      <div class="field">
        <div class="field-label">
          <span>思考强度（Reasoning Effort）</span>
          <span class="field-hint">默认 high</span>
        </div>
        <div class="seg-group">
          ${wbEfforts
            .map(
              (ef) =>
                `<button type="button" class="seg-opt${draftEffort === ef ? ' active' : ''}" data-pick-effort="${ef}"${disAttr}>${ef}</button>`,
            )
            .join('')}
        </div>
      </div>
      <div class="modal-note">
        模型目录实时读取自本机 CodeBuddy 账号缓存（共 ${getWorkbuddyModels().length} 个模型，标绿为 0 积分免费模型）。<br/>
        配置文件：<span class="mono">${esc(configPath)}</span><br/>
        保存后对下一单立即生效；若命令显式传了环境变量（<span class="mono">${esc(envHint)}</span>）仍以环境变量优先。
      </div>
    `;
    return;
  }

  if (TARGET === 'dsh') {
    settingsBody.innerHTML = `
      <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
      ${renderDshRoleSection('work', '写代码 / 续聊 / 调研默认模型', 'work / resume / research / check', draftWorkProvider, draftWorkModel, dshWorkFilter, settingsSaving)}
      ${renderDshRoleSection('review', '终审默认模型', 'review', draftReviewProvider, draftReviewModel, dshReviewFilter, settingsSaving)}
      <div class="modal-note">
        模型目录实时读取自本机 DSH 桌面配置（共 ${getDshCatalog().length} 个提供商）。<br/>
        配置文件：<span class="mono">${esc(configPath)}</span><br/>
        保存后对下一单立即生效；若命令显式传了环境变量（<span class="mono">${esc(envHint)}</span>）仍以环境变量优先。
      </div>
    `;
    return;
  }

  const suggestions = configState.suggestedModels ?? [];
  const efforts: CodexEffort[] = ['low', 'medium', 'high', 'xhigh'];
  settingsBody.innerHTML = `
    <div class="modal-err${settingsError ? ' show' : ''}" id="cfgErrBox">${esc(settingsError)}</div>
    <div class="field">
      <div class="field-label">
        <span>写代码 / 续聊默认模型</span>
        <span class="field-hint">work / resume / check</span>
      </div>
      <input class="text-input" id="cfgWorkInput" type="text" placeholder="输入或点选模型名" value="${esc(draftWorkModel)}"${disAttr} />
      ${renderModelChips('work', draftWorkModel, suggestions, settingsSaving)}
    </div>
    <div class="field">
      <div class="field-label">
        <span>终审 / 调研默认模型</span>
        <span class="field-hint">review / research</span>
      </div>
      <input class="text-input" id="cfgReviewInput" type="text" placeholder="输入或点选模型名" value="${esc(draftReviewModel)}"${disAttr} />
      ${renderModelChips('review', draftReviewModel, suggestions, settingsSaving)}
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
              `<button type="button" class="seg-opt${draftEffort === ef ? ' active' : ''}" data-pick-effort="${ef}"${disAttr}>${ef}</button>`,
          )
          .join('')}
      </div>
    </div>
    <div class="modal-note">
      配置文件：<span class="mono">${esc(configPath)}</span><br/>
      保存后对下一单立即生效；若命令显式传了环境变量（<span class="mono">${esc(envHint)}</span>）仍以环境变量优先。
    </div>
  `;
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
    const sc = res.structuredContent as ConfigPayload | undefined;
    if (res.isError || !sc?.config) {
      const text = (res.content?.[0] as { text?: string } | undefined)?.text || '读取配置失败';
      settingsError = text;
      settingsLoaded = false;
    } else {
      syncDraftFromConfig(sc);
      settingsLoaded = true;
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
  const workModel = draftWorkModel.trim();
  const reviewModel = draftReviewModel.trim();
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
    if (TARGET === 'codex' || TARGET === 'workbuddy') {
      args.effort = draftEffort;
    } else {
      args.workProvider = draftWorkProvider.trim();
      args.reviewProvider = draftReviewProvider.trim();
      args.provider = draftWorkProvider.trim();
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
    const sc = res.structuredContent as (ConfigPayload & { ok?: boolean }) | undefined;
    if (res.isError || !sc?.config) {
      const text = (res.content?.[0] as { text?: string } | undefined)?.text || '恢复默认失败';
      settingsError = text;
      return;
    }
    syncDraftFromConfig(sc);
    showNotice('已恢复默认模型配置，下一单生效', 'ok', 2800);
  } catch (err: unknown) {
    settingsError = `恢复默认失败：${(err as Error)?.message || '未知错误'}`;
  } finally {
    settingsSaving = false;
    renderSettingsModal();
  }
}

btnRefresh.addEventListener('click', () => void fetchDetail());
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
      draftWorkProvider = nextProvider;
      dshWorkFilter = '';
      const entry = resolveDshProviderEntry(nextProvider);
      if (entry && entry.models.length > 0 && !entry.models.some((m) => m.id === draftWorkModel.trim())) {
        draftWorkModel = entry.models[0].id;
      }
    } else {
      draftReviewProvider = nextProvider;
      dshReviewFilter = '';
      const entry = resolveDshProviderEntry(nextProvider);
      if (entry && entry.models.length > 0 && !entry.models.some((m) => m.id === draftReviewModel.trim())) {
        draftReviewModel = entry.models[0].id;
      }
    }
    settingsError = '';
    renderSettingsModal();
  }
});

settingsBody.addEventListener('input', (ev) => {
  if (settingsLoading || settingsSaving || !settingsLoaded) return;
  const input = ev.target as HTMLInputElement;
  if (input.id === 'cfgWorkInput') {
    draftWorkModel = input.value;
    settingsBody.querySelectorAll<HTMLButtonElement>('[data-pick-field="work"]').forEach((btn) => {
      btn.classList.toggle('active', (btn.dataset.pickVal || '') === draftWorkModel.trim());
    });
  } else if (input.id === 'cfgReviewInput') {
    draftReviewModel = input.value;
    settingsBody.querySelectorAll<HTMLButtonElement>('[data-pick-field="review"]').forEach((btn) => {
      btn.classList.toggle('active', (btn.dataset.pickVal || '') === draftReviewModel.trim());
    });
  } else if (input.id === 'cfgWorkFilter' || input.id === 'cfgReviewFilter') {
    const field = input.id === 'cfgWorkFilter' ? 'work' : 'review';
    if (TARGET === 'workbuddy') {
      if (field === 'work') wbWorkFilter = input.value;
      else wbReviewFilter = input.value;
      const listHost = settingsBody.querySelector<HTMLElement>(`[data-wb-model-list="${field}"]`);
      if (listHost) {
        const currentVal = field === 'work' ? draftWorkModel : draftReviewModel;
        const html = renderWorkbuddyModelChips(field, currentVal, getWorkbuddyModels(), input.value, settingsSaving);
        const wrap = document.createElement('div');
        wrap.innerHTML = html;
        const replacement = wrap.firstElementChild;
        if (replacement) listHost.replaceWith(replacement);
      }
      return;
    }
    if (field === 'work') dshWorkFilter = input.value;
    else dshReviewFilter = input.value;
    const listHost = settingsBody.querySelector<HTMLElement>(`[data-dsh-model-list="${field}"]`);
    const entry = resolveDshProviderEntry(field === 'work' ? draftWorkProvider : draftReviewProvider);
    if (listHost && entry) {
      const currentVal = field === 'work' ? draftWorkModel : draftReviewModel;
      const html = renderDshModelChips(field, currentVal, entry.models, input.value, settingsSaving);
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      const replacement = wrap.firstElementChild;
      if (replacement) listHost.replaceWith(replacement);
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
    const field = pickBtn.dataset.pickField;
    const val = pickBtn.dataset.pickVal ?? '';
    if (field === 'work') draftWorkModel = val;
    else if (field === 'review') draftReviewModel = val;
    else if (field === 'provider') draftProvider = val;
    settingsError = '';
    renderSettingsModal();
    return;
  }
  const effortBtn = target.closest<HTMLButtonElement>('[data-pick-effort]');
  if (effortBtn) {
    const ef = effortBtn.dataset.pickEffort as CodexEffort | WorkbuddyEffort;
    if (ef) {
      draftEffort = ef;
      settingsError = '';
      renderSettingsModal();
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
    const res = await app.callServerTool({
      name: ABORT_TOOL,
      arguments: { runId: detail.summary.runId },
    });
    const text = (res.content?.[0] as { text?: string } | undefined)?.text || '';
    if (res.isError) showNotice(text || '中止失败');
    await fetchDetail(detail.summary.runId);
  } catch (err: unknown) {
    showNotice(`中止失败: ${(err as Error)?.message || '未知错误'}`);
  }
});

btnFollowup.addEventListener('click', () => {
  const willOpen = !followupBar.classList.contains('open');
  followupBar.classList.toggle('open', willOpen);
  if (willOpen) {
    followupDraftRunId = detail?.summary.runId || '';
    followupInput.focus();
  } else {
    followupDraftRunId = '';
  }
});

btnCancelFollowup.addEventListener('click', () => {
  clearFollowupDraft();
});

btnSendFollowup.addEventListener('click', async () => {
  if (
    settingsOpen ||
    isSwitching ||
    !detail?.summary.sessionId ||
    detail.summary.runId !== selectedRunId ||
    (followupDraftRunId && detail.summary.runId !== followupDraftRunId) ||
    (runSelect.value && detail.summary.runId !== runSelect.value)
  ) {
    clearFollowupDraft();
    return;
  }
  const sentRunId = detail.summary.runId;
  const sentRawInput = followupInput.value;
  const note = sentRawInput.trim() || '请按当前进度继续排查或完善改动';
  const prompt = `请继续用 ${CLI_CMD} --resume ${detail.summary.sessionId} ${detail.summary.workdir} 执行：${note}`;
  btnSendFollowup.disabled = true;
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    if (selectedRunId === sentRunId && followupInput.value === sentRawInput) {
      clearFollowupDraft();
    }
  } catch (err: unknown) {
    showNotice(`发送失败: ${(err as Error)?.message || '当前视图不支持发回对话'}`);
  } finally {
    btnSendFollowup.disabled = false;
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
    const runId = detail?.summary.runId || '';
    if (!text || !runId) return;
    const ok = await copyText(text);
    if (ok) {
      copiedRunId = runId;
      if (copiedResetTimer !== null) window.clearTimeout(copiedResetTimer);
      copiedResetTimer = window.setTimeout(() => {
        copiedRunId = '';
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
    if (caps?.message) {
      btnFollowup.style.display = 'inline-block';
    } else if (!windowExplicitlyChosen) {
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
