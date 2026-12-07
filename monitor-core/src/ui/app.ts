import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { z } from 'zod';
import {
  ALL_WINDOWS_ID,
  type MonitorPayload,
  type MonitorTarget,
  type RunDetail,
  type RunStatus,
  type RunSummary,
  type TimelineItem,
  type WindowOption,
} from '../types.js';

declare const __MONITOR_TARGET__: MonitorTarget;
declare const __MONITOR_TITLE__: string;

const TARGET: MonitorTarget = __MONITOR_TARGET__;
const TITLE: string = __MONITOR_TITLE__;
const LIST_TOOL = TARGET === 'dsh' ? 'dsh_list_runs' : 'codex_list_runs';
const DETAIL_TOOL = TARGET === 'dsh' ? 'dsh_get_run_detail' : 'codex_get_run_detail';
const ABORT_TOOL = TARGET === 'dsh' ? 'dsh_abort_run' : 'codex_abort_run';
const CLI_CMD = TARGET === 'dsh' ? 'ask-dsh' : 'ask-codex';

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
let followupDraftRunId = '';
let inFlight = false;
const expandedIds = new Set<string>();

const el = (id: string) => document.getElementById(id)!;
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
const btnAbort = el('btnAbort') as HTMLButtonElement;
const btnFollowup = el('btnFollowup') as HTMLButtonElement;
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

function showNotice(msg: string): void {
  if (!msg) {
    noticeBar.classList.remove('show');
    noticeBar.textContent = '';
    return;
  }
  noticeBar.textContent = msg;
  noticeBar.classList.add('show');
}

function projName(workdir: string): string {
  if (!workdir) return '-';
  const parts = workdir.split('/').filter(Boolean);
  return parts[parts.length - 1] || workdir;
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
    btnAbort.disabled = true;
    btnFollowup.disabled = true;
    tabDiff.textContent = '改动对比';
    const isScopedWindow = Boolean(lockedWindowId && lockedWindowId !== ALL_WINDOWS_ID);
    const emptyMsg = isSwitching
      ? '<div class="empty">正在加载任务详情...</div>'
      : isScopedWindow
        ? `<div class="empty">当前主窗口「${esc(currentWindowTitle())}」暂无 ${esc(TITLE)} 派单记录。<br/>在本窗口派一次 ${esc(CLI_CMD)} 会自动实时出现，也可在顶部切到「全部窗口」。</div>`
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
    showNotice('');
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
  if (ctx.theme) applyDocumentTheme(ctx.theme);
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

btnRefresh.addEventListener('click', () => void fetchDetail());

btnAbort.addEventListener('click', async () => {
  if (!detail || detail.summary.status !== 'running') return;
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
    const full = rel.startsWith('/') ? rel : `${detail.summary.workdir}/${rel}`;
    try {
      const res = await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: `file://${encodeURI(full)}` },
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
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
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
