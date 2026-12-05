import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { z } from 'zod';
import type {
  MonitorTarget,
  RunDetail,
  RunStatus,
  RunSummary,
  TimelineItem,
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

interface Payload {
  target?: MonitorTarget;
  runs?: RunSummary[];
  detail?: RunDetail | null;
}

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
let lastOptionsSig = '';
let lastRenderedHtml = '';
let fetchSeq = 0;
let pollTimer: number | null = null;
let tickTimer: number | null = null;
let inFlight = false;
const expandedIds = new Set<string>();

const el = (id: string) => document.getElementById(id)!;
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

function renderRunOptions(): void {
  if (selectBusy) {
    return;
  }
  const sig = runs.map((r) => `${r.runId}:${r.status}:${r.workdir}:${r.mode}:${r.model}`).join('|');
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
    opt.textContent = '暂无任务记录';
    runSelect.appendChild(opt);
    return;
  }
  for (const r of runs) {
    const opt = document.createElement('option');
    opt.value = r.runId;
    const prefix = r.status === 'running' ? '● ' : '';
    const t = new Date(r.startedAt).toLocaleTimeString([], { hour12: false });
    opt.textContent = `${prefix}${t} · ${projName(r.workdir)} · ${r.mode} · ${r.model}`;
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
    setBodyHtml(
      isSwitching
        ? '<div class="empty">正在加载任务详情...</div>'
        : `<div class="empty">还没有 ${esc(TITLE)} 运行记录。<br/>用 ${esc(CLI_CMD)} 派一次活就会在这里实时出现。</div>`,
    );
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
    if (detail.finalText) {
      blocks.push(`
        <div class="final-box">
          <div class="final-label">最终汇报</div>
          <div>${esc(detail.finalText)}</div>
        </div>`);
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

function applyPayload(payload: Payload | undefined): void {
  if (!payload) return;
  if (Array.isArray(payload.runs)) {
    runs = payload.runs;
    if (userLockedRunId && !runs.some((r) => r.runId === userLockedRunId)) {
      userLockedRunId = '';
    }
    if (!selectedRunId && runs.length > 0) {
      selectedRunId = runs[0].runId;
    } else if (selectedRunId && !runs.some((r) => r.runId === selectedRunId)) {
      selectedRunId = runs[0]?.runId || '';
    }
  }
  if (payload.detail !== undefined) {
    const incomingId = payload.detail?.summary.runId || '';
    if (!selectedRunId || !incomingId || incomingId === selectedRunId) {
      detail = payload.detail;
      if (detail && !selectedRunId) selectedRunId = detail.summary.runId;
    }
  }
  render();
  scheduleNextPoll();
}

async function fetchDetail(explicitRunId?: string, force = false): Promise<void> {
  if (inFlight && !force) return;
  const seq = ++fetchSeq;
  inFlight = true;
  try {
    const targetId = explicitRunId ?? selectedRunId;
    const res = await app.callServerTool({
      name: DETAIL_TOOL,
      arguments: targetId ? { runId: targetId } : {},
    });
    if (seq !== fetchSeq) return;
    if (explicitRunId && explicitRunId !== selectedRunId) return;
    isSwitching = false;
    showNotice('');
    applyPayload(res.structuredContent as Payload | undefined);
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
  applyPayload(result.structuredContent as Payload | undefined);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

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
  followupBar.classList.toggle('open');
  if (followupBar.classList.contains('open')) followupInput.focus();
});

btnCancelFollowup.addEventListener('click', () => {
  followupBar.classList.remove('open');
});

btnSendFollowup.addEventListener('click', async () => {
  if (
    isSwitching ||
    !detail?.summary.sessionId ||
    detail.summary.runId !== selectedRunId ||
    (runSelect.value && detail.summary.runId !== runSelect.value)
  ) {
    return;
  }
  const note = followupInput.value.trim() || '请按当前进度继续排查或完善改动';
  const prompt = `请继续用 ${CLI_CMD} --resume ${detail.summary.sessionId} ${detail.summary.workdir} 执行：${note}`;
  btnSendFollowup.disabled = true;
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    followupInput.value = '';
    followupBar.classList.remove('open');
  } catch (err: unknown) {
    showNotice(`发送失败: ${(err as Error)?.message || '当前视图不支持发回对话'}`);
  } finally {
    btnSendFollowup.disabled = false;
  }
});

contentBody.addEventListener('click', async (ev) => {
  const target = ev.target as HTMLElement;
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
    if (caps?.message) {
      btnFollowup.style.display = 'inline-block';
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
