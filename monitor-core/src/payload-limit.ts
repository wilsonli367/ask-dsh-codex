import type { MonitorTarget, RunDetail, RunSummary } from './types.js';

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
  payload: { target: MonitorTarget; runs: RunSummary[]; detail?: RunDetail | null },
  maxBytes = MAX_RESULT_BYTES,
): { target: MonitorTarget; runs: RunSummary[]; detail?: RunDetail | null } {
  const next: { target: MonitorTarget; runs: RunSummary[]; detail?: RunDetail | null } = {
    target: payload.target,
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

  const sizeOf = () => Buffer.byteLength(JSON.stringify(next), 'utf8');
  if (sizeOf() <= maxBytes) return next;

  while (sizeOf() > maxBytes && next.runs.length > 5) {
    next.runs.pop();
  }

  if (next.detail) {
    const detail = next.detail;
    if (sizeOf() > maxBytes && detail.diff.files.length > 0) {
      for (let i = detail.diff.files.length - 1; i >= 0 && sizeOf() > maxBytes; i--) {
        if (detail.diff.files[i].patch) {
          detail.diff.files[i].patch = '(内容过大，已省略补丁正文)';
          detail.diff.files[i].truncated = true;
          detail.diff.truncated = true;
        }
      }
    }

    if (sizeOf() > maxBytes) {
      for (let i = 0; i < detail.timeline.length && sizeOf() > maxBytes; i++) {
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

    while (sizeOf() > maxBytes && detail.timeline.length > 0) {
      detail.timeline.shift();
    }

    if (sizeOf() > maxBytes && detail.finalText.length > 2000) {
      detail.finalText = detail.finalText.slice(0, 2000) + '\n... (汇报过长已截断，完整内容请看本地日志)';
    }

    if (sizeOf() > maxBytes) {
      detail.diff.files = [];
      detail.diff.truncated = true;
    }

    if (sizeOf() > maxBytes) {
      detail.finalText = '';
    }
  }

  while (sizeOf() > maxBytes && next.runs.length > 0) {
    next.runs.pop();
  }

  return next;
}
