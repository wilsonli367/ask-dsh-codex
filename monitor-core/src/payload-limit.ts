import type { MonitorPayload, RunSummary } from './types.js';

export const MAX_RESULT_BYTES = 750 * 1024;

function clipStr(s: string, maxChars: number): string {
  return s.length <= maxChars ? s : s.slice(0, maxChars) + '…';
}

function trimSummary(s: RunSummary): RunSummary {
  return {
    ...s,
    workdir: clipStr(s.workdir, 200),
    currentStepLabel: clipStr(s.currentStepLabel, 140),
    model: clipStr(s.model, 80),
    sessionId: clipStr(s.sessionId, 120),
  };
}

/** Ensure structuredContent stays strictly below the 1 MiB MCP App payload cap. */
export function fitPayloadUnderLimit(
  payload: MonitorPayload,
  maxBytes = MAX_RESULT_BYTES,
): MonitorPayload {
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= maxBytes) return payload;
  const next: MonitorPayload = {
    ...payload,
    runs: payload.runs.map(trimSummary),
    ...(payload.detail !== undefined
      ? {
          detail: payload.detail
            ? {
                ...payload.detail,
                summary: trimSummary(payload.detail.summary),
                timeline: payload.detail.timeline.map((t) => ({ ...t })),
                diff: {
                  ...payload.detail.diff,
                  files: payload.detail.diff.files.map((f) => ({ ...f })),
                },
              }
            : null,
        }
      : {}),
  };

  const fits = () => Buffer.byteLength(JSON.stringify(next), 'utf8') <= maxBytes;
  if (fits()) return next;

  next.windows = next.windows.filter((window, i) => i < 15 || window.conversationId === next.activeWindowId);
  if (fits()) return next;
  next.windows = next.windows.map((window) => ({ ...window, title: clipStr(window.title, 60) }));

  const activeDetail = next.detail?.summary;
  const isActiveDetail = (run: RunSummary | undefined) => Boolean(
    activeDetail && run && run.runId === activeDetail.runId && run.target === activeDetail.target,
  );
  const trimRunsTo = (minCount: number) => {
    while (!fits() && next.runs.length > minCount) {
      const last = next.runs[next.runs.length - 1];
      if (isActiveDetail(last) && next.runs.length > 1) {
        next.runs.splice(next.runs.length - 2, 1);
      } else {
        next.runs.pop();
      }
    }
  };

  trimRunsTo(5);

  if (next.detail) {
    const detail = next.detail;
    if (!fits() && detail.diff.files.length > 0) {
      for (let i = detail.diff.files.length - 1; i >= 0 && !fits(); i--) {
        if (detail.diff.files[i].patch) {
          detail.diff.files[i].patch = '(内容过大，已省略补丁正文)';
          detail.diff.files[i].truncated = true;
          detail.diff.truncated = true;
        }
      }
    }

    if (!fits()) {
      for (let i = 0; i < detail.timeline.length && !fits(); i++) {
        const item = detail.timeline[i];
        item.title = clipStr(item.title, 160);
        if (item.output && item.output.length > 300) {
          item.output = item.output.slice(0, 300) + '\n... (已为控制面板体积截断)';
        }
        if (item.detail && item.detail.length > 300) {
          item.detail = item.detail.slice(0, 300) + '\n... (已为控制面板体积截断)';
        }
      }
    }

    while (!fits() && detail.timeline.length > 0) {
      detail.timeline.shift();
    }

    if (!fits() && detail.finalText.length > 2000) {
      detail.finalText = detail.finalText.slice(0, 2000) + '\n... (汇报过长已截断，完整内容请看本地日志)';
    }

    if (!fits()) {
      detail.diff.files = [];
      detail.diff.truncated = true;
    }

    if (!fits()) detail.finalText = '';
    if (!fits()) delete detail.diff.error;
  }

  trimRunsTo(activeDetail ? 1 : 0);
  if (fits()) return next;

  next.windows = next.windows.map((window) => ({ ...window, title: clipStr(window.title, 20) }));
  if (fits()) return next;

  if (next.detail?.prompt) {
    const detail = next.detail;
    const prompt = Array.from(detail.prompt!);
    const suffix = '\n... (提示词过长已截断，完整内容请看本地记录)';
    let low = 0;
    let high = Math.min(2000, prompt.length - 1);
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      detail.prompt = prompt.slice(0, mid).join('') + suffix;
      if (fits()) low = mid + 1;
      else high = mid - 1;
    }
    detail.prompt = high > 0 ? prompt.slice(0, high).join('') + suffix : undefined;
    if (!detail.prompt) delete detail.promptSource;
  }

  trimRunsTo(0);
  if (!fits()) delete next.otherRunningRun;
  if (!fits() && next.detail) next.detail = null;
  if (!fits()) next.windows = next.windows.map((window) => ({ ...window, title: '' }));
  if (!fits()) throw new RangeError('Payload byte limit is smaller than the required window metadata');

  return next;
}
