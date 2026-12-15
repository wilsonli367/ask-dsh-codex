import type {
  MonitorTarget,
  RunMeta,
  RunStatus,
  TimelineItem,
  UsageSummary,
} from './types.js';

const MAX_TIMELINE_ITEMS = 120;
const MAX_DETAIL_CHARS = 4000;
const MAX_OUTPUT_CHARS = 6000;

function clip(text: unknown, maxLen: number): string {
  const s = typeof text === 'string' ? text : text == null ? '' : JSON.stringify(text, null, 2);
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + `\n... (truncated ${s.length - maxLen} chars)`;
}

function emptyUsage(): UsageSummary {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: null,
    steps: 0,
  };
}

function finalizeUsage(u: UsageSummary): UsageSummary {
  const denom = u.inputTokens + u.cacheReadTokens;
  return {
    ...u,
    cacheHitRate: denom > 0 ? Math.round((u.cacheReadTokens / denom) * 1000) / 10 : null,
  };
}

/** Check whether a local PID is still alive without signaling it. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

const STARTUP_PID_GRACE_MS = 15_000;

/** Reconcile stale "running" status when the runner process no longer exists. */
export function reconcileMetaStatus(meta: RunMeta): RunStatus {
  if (meta.status !== 'running') return meta.status;
  if (
    meta.pid === 0 &&
    Number.isFinite(meta.startedAt) &&
    Date.now() - meta.startedAt < STARTUP_PID_GRACE_MS &&
    meta.startedAt <= Date.now() + 60_000
  ) {
    return 'running';
  }
  return isPidAlive(meta.pid) ? 'running' : 'aborted';
}

function classifyTool(tool: string): 'command' | 'file_op' | 'web' {
  if (tool === 'bash' || tool === 'pwsh' || tool === 'command_execution') return 'command';
  if (tool === 'web_search' || tool === 'web_fetch') return 'web';
  return 'file_op';
}

function formatToolTitle(tool: string, input: Record<string, unknown> | undefined): { title: string; detail: string; filePath?: string } {
  if (!input) return { title: tool, detail: '' };
  if (tool === 'bash' || tool === 'pwsh') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    const desc = typeof input.description === 'string' ? input.description : '';
    return {
      title: desc || `bash: ${clip(cmd, 80)}`,
      detail: clip(cmd, MAX_DETAIL_CHARS),
    };
  }
  const filePath = typeof input.file_path === 'string'
    ? input.file_path
    : typeof input.path === 'string'
      ? input.path
      : undefined;
  if (filePath) {
    return {
      title: `${tool}: ${filePath}`,
      detail: clip(input, MAX_DETAIL_CHARS),
      filePath,
    };
  }
  if (tool === 'web_search' || tool === 'web_fetch') {
    const q = typeof input.query === 'string' ? input.query : typeof input.url === 'string' ? input.url : '';
    return { title: `${tool}: ${clip(q, 80)}`, detail: clip(input, MAX_DETAIL_CHARS) };
  }
  return { title: tool, detail: clip(input, MAX_DETAIL_CHARS) };
}

export interface ParsedEvents {
  sessionId: string;
  workdir: string;
  timeline: TimelineItem[];
  finalText: string;
  usage: UsageSummary;
  stepCount: number;
  currentStepLabel: string;
  derivedStatus?: RunStatus;
}

/** Parse DeepSeek Harness (`dsh --json`) newline-delimited JSON events. */
export function parseDshEvents(jsonlText: string, meta: RunMeta): ParsedEvents {
  let sessionId = meta.sessionId || '';
  let workdir = meta.workdir || '';
  let finalText = '';
  let deltaText = '';
  let stepCount = 0;
  let currentStepLabel = meta.status === 'running' ? '启动中' : '';
  let derivedStatus: RunStatus | undefined;
  const usage = emptyUsage();
  const items: TimelineItem[] = [];
  const byCallId = new Map<string, TimelineItem>();

  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof ev.sessionId === 'string' && ev.sessionId) sessionId = ev.sessionId;
    if (typeof ev.cwd === 'string' && ev.cwd && !workdir) workdir = ev.cwd;

    const type = ev.type;
    if (type === 'status') {
      const phase = ev.phase;
      if (phase === 'step_start') {
        stepCount = Math.max(stepCount, Number(ev.step || stepCount + 1));
        currentStepLabel = `第 ${stepCount} 步思考中`;
      } else if (phase === 'step_end') {
        const u = ev.usage as Record<string, unknown> | undefined;
        if (u) {
          usage.inputTokens += Number(u.inputTokens || 0);
          usage.outputTokens += Number(u.outputTokens || 0);
          usage.cacheReadTokens += Number(u.cacheReadTokens || 0);
          usage.cacheWriteTokens += Number(u.cacheWriteTokens || 0);
          usage.totalTokens += Number(u.totalTokens || 0);
          usage.steps += 1;
        }
      } else if (phase === 'turn_end') {
        const reason = ev.reason as Record<string, unknown> | undefined;
        if (reason?.kind === 'completed') derivedStatus = 'completed';
        else if (reason?.kind === 'aborted') derivedStatus = 'aborted';
        else if (reason?.kind === 'error') derivedStatus = 'failed';
      }
    } else if (type === 'thinking') {
      const text = typeof ev.text === 'string' ? ev.text.trim() : '';
      if (text) {
        items.push({
          id: `think-${items.length}`,
          kind: 'thinking',
          title: '思考过程',
          detail: clip(text, MAX_DETAIL_CHARS),
          status: 'completed',
        });
      }
    } else if (type === 'tool_call') {
      const callId = String(ev.callId || `call-${items.length}`);
      const tool = String(ev.tool || 'tool');
      const input = ev.input as Record<string, unknown> | undefined;
      const fmt = formatToolTitle(tool, input);
      currentStepLabel = fmt.title;
      const item: TimelineItem = {
        id: callId,
        kind: classifyTool(tool),
        title: fmt.title,
        detail: fmt.detail,
        status: 'running',
        filePath: fmt.filePath,
      };
      byCallId.set(callId, item);
      items.push(item);
    } else if (type === 'tool_result') {
      const callId = String(ev.callId || '');
      const status = ev.status === 'completed' ? 'completed' : 'failed';
      const existing = byCallId.get(callId);
      const output = clip(ev.result, MAX_OUTPUT_CHARS);
      if (existing) {
        existing.status = status;
        existing.output = output;
      } else {
        items.push({
          id: `res-${items.length}`,
          kind: 'command',
          title: '工具输出',
          output,
          status,
        });
      }
    } else if (type === 'text' && typeof ev.text === 'string') {
      deltaText += ev.text;
    } else if (type === 'final') {
      if (typeof ev.text === 'string') finalText = ev.text;
      const reason = ev.reason as Record<string, unknown> | undefined;
      if (reason?.kind === 'completed') derivedStatus = 'completed';
      else if (reason?.kind === 'error') {
        derivedStatus = 'failed';
        const err = reason.error as Record<string, unknown> | undefined;
        if (err?.message) {
          items.push({
            id: `err-${items.length}`,
            kind: 'error',
            title: '执行失败',
            detail: String(err.message),
            status: 'failed',
          });
        }
      }
    } else if (type === 'error') {
      items.push({
        id: `err-${items.length}`,
        kind: 'error',
        title: '错误',
        detail: String(ev.message || '未知错误'),
        status: 'failed',
      });
    }
  }

  return {
    sessionId,
    workdir,
    timeline: items.slice(-MAX_TIMELINE_ITEMS),
    finalText: (finalText || deltaText).trim(),
    usage: finalizeUsage(usage),
    stepCount,
    currentStepLabel: derivedStatus ? '已完成' : currentStepLabel,
    derivedStatus,
  };
}

/** Parse Codex CLI (`codex exec --json`) newline-delimited JSON events. */
export function parseCodexEvents(jsonlText: string, meta: RunMeta): ParsedEvents {
  let sessionId = meta.sessionId || '';
  let finalText = '';
  let stepCount = 0;
  let currentStepLabel = meta.status === 'running' ? '启动中' : '';
  let derivedStatus: RunStatus | undefined;
  const usage = emptyUsage();
  const items: TimelineItem[] = [];
  const byItemId = new Map<string, TimelineItem>();

  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = ev.type;
    if (type === 'thread.started' && typeof ev.thread_id === 'string') {
      sessionId = ev.thread_id;
    } else if (type === 'turn.started') {
      stepCount += 1;
      currentStepLabel = '思考与调度中';
    } else if (type === 'turn.completed') {
      derivedStatus = 'completed';
      currentStepLabel = '已完成';
      const u = ev.usage as Record<string, unknown> | undefined;
      if (u) {
        const input = Number(u.input_tokens || 0);
        const cached = Number(u.cached_input_tokens || 0);
        const cacheWrite = Number(u.cache_write_input_tokens || 0);
        const output = Number(u.output_tokens || 0);
        usage.inputTokens += Math.max(0, input - cached);
        usage.cacheReadTokens += cached;
        usage.cacheWriteTokens += cacheWrite;
        usage.outputTokens += output;
        usage.totalTokens += input + output;
        usage.steps += 1;
      }
    } else if (type === 'turn.failed' || type === 'error') {
      derivedStatus = 'failed';
      const errObj = ev.error as Record<string, unknown> | undefined;
      const msg = String(errObj?.message || ev.message || '执行失败');
      items.push({
        id: `err-${items.length}`,
        kind: 'error',
        title: '执行失败',
        detail: msg,
        status: 'failed',
      });
    } else if (type === 'item.started' || type === 'item.completed' || type === 'item.updated') {
      const item = ev.item as Record<string, unknown> | undefined;
      if (!item) continue;
      const id = String(item.id || `item-${items.length}`);
      const itemType = String(item.type || '');
      const status: 'running' | 'completed' | 'failed' =
        item.status === 'failed'
          ? 'failed'
          : item.status === 'in_progress'
            ? 'running'
            : 'completed';

      if (itemType === 'error') {
        const msg = String(item.message || '');
        if (msg.includes('Codex is ignoring') && msg.includes('configuration settings')) {
          continue;
        }
        items.push({
          id,
          kind: 'warning',
          title: '提示信息',
          detail: clip(msg, MAX_DETAIL_CHARS),
          status: 'completed',
        });
      } else if (itemType === 'reasoning') {
        const text = String(item.text || '').trim();
        if (text) {
          upsertItem(byItemId, items, {
            id,
            kind: 'thinking',
            title: '思考过程',
            detail: clip(text, MAX_DETAIL_CHARS),
            status,
          });
        }
      } else if (itemType === 'command_execution') {
        const cmd = String(item.command || '');
        const exitCode = item.exit_code;
        const resolvedStatus =
          status === 'completed' && typeof exitCode === 'number' && exitCode !== 0
            ? 'failed'
            : status;
        currentStepLabel = `命令: ${clip(cmd, 60)}`;
        upsertItem(byItemId, items, {
          id,
          kind: 'command',
          title: `bash: ${clip(cmd, 80)}`,
          detail: clip(cmd, MAX_DETAIL_CHARS),
          output: clip(item.aggregated_output, MAX_OUTPUT_CHARS),
          status: resolvedStatus,
        });
      } else if (itemType === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes
          .map((c) => (typeof (c as Record<string, unknown>)?.path === 'string' ? (c as Record<string, unknown>).path : ''))
          .filter(Boolean);
        currentStepLabel = paths[0] ? `改动: ${paths[0]}` : '改动文件';
        upsertItem(byItemId, items, {
          id,
          kind: 'file_op',
          title: `文件改动 (${changes.length})`,
          detail: clip(changes, MAX_DETAIL_CHARS),
          status,
          filePath: typeof paths[0] === 'string' ? paths[0] : undefined,
        });
      } else if (itemType === 'web_search') {
        const q = String(item.query || '');
        currentStepLabel = `搜索: ${clip(q, 50)}`;
        upsertItem(byItemId, items, {
          id,
          kind: 'web',
          title: `web_search: ${clip(q, 80)}`,
          detail: clip(item, MAX_DETAIL_CHARS),
          status,
        });
      } else if (itemType === 'agent_message') {
        const text = String(item.text || '').trim();
        if (text) {
          finalText = text;
          upsertItem(byItemId, items, {
            id,
            kind: 'message',
            title: '阶段回复',
            detail: clip(text, MAX_DETAIL_CHARS),
            status,
          });
        }
      } else {
        upsertItem(byItemId, items, {
          id,
          kind: 'file_op',
          title: itemType || '工具调用',
          detail: clip(item, MAX_DETAIL_CHARS),
          status,
        });
      }
    }
  }

  return {
    sessionId,
    workdir: meta.workdir || '',
    timeline: items.slice(-MAX_TIMELINE_ITEMS),
    finalText,
    usage: finalizeUsage(usage),
    stepCount: Math.max(stepCount, items.length),
    currentStepLabel: derivedStatus ? '已完成' : currentStepLabel,
    derivedStatus,
  };
}

function upsertItem(
  byId: Map<string, TimelineItem>,
  list: TimelineItem[],
  next: TimelineItem,
): void {
  const existing = byId.get(next.id);
  if (existing) {
    Object.assign(existing, next);
  } else {
    byId.set(next.id, next);
    list.push(next);
  }
}

/** Parse CodeBuddy CLI (`--output-format stream-json`) newline-delimited JSON events. */
export function parseWorkbuddyEvents(jsonlText: string, meta: RunMeta): ParsedEvents {
  let sessionId = meta.sessionId || '';
  let workdir = meta.workdir || '';
  let finalText = '';
  let currentStepLabel = meta.status === 'running' ? '启动中' : '';
  let derivedStatus: RunStatus | undefined;
  const usage = emptyUsage();
  const items: TimelineItem[] = [];
  const byCallId = new Map<string, TimelineItem>();

  const applyCostTotal = (total: unknown): void => {
    const cost = fieldsOf(total);
    const u = fieldsOf(cost.usage);
    if (Object.keys(u).length === 0 && Object.keys(cost).length === 0) return;
    usage.inputTokens = num(u.inputTokens);
    usage.outputTokens = num(u.outputTokens);
    usage.cacheReadTokens = num(u.cacheReadTokens);
    usage.cacheWriteTokens = num(u.cacheWriteTokens);
    usage.totalTokens =
      usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
    const modelCalls = num(cost.modelCalls);
    usage.steps = modelCalls > 0 ? Math.max(usage.steps, Math.floor(modelCalls)) : Math.max(usage.steps, 1);
    if (cost.hasCredits === false) {
      usage.credits = undefined;
    } else if (typeof cost.credits === 'number' && Number.isFinite(cost.credits)) {
      usage.credits = cost.credits;
    }
  };

  const applyRawUsage = (rawUsage: unknown): void => {
    const u = fieldsOf(rawUsage);
    if (Object.keys(u).length === 0) return;
    const rawInput = num(u.input_tokens);
    const cacheRead = num(u.cache_read_input_tokens);
    const cacheWrite = num(u.cache_creation_input_tokens);
    const output = num(u.output_tokens);
    usage.inputTokens = rawInput >= cacheRead ? rawInput - cacheRead : rawInput;
    usage.outputTokens = output;
    usage.cacheReadTokens = cacheRead;
    usage.cacheWriteTokens = cacheWrite;
    usage.totalTokens =
      usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
    usage.steps = Math.max(usage.steps, 1);
  };

  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof ev.session_id === 'string' && ev.session_id) sessionId = ev.session_id;
    if (typeof ev.cwd === 'string' && ev.cwd && !workdir) workdir = ev.cwd;

    const type = ev.type;
    if (type === 'assistant') {
      const content = Array.isArray(ev.message && fieldsOf(ev.message).content)
        ? fieldsOf(ev.message).content as unknown[]
        : [];
      for (const rawBlock of content) {
        const block = fieldsOf(rawBlock);
        if (block.type === 'thinking') {
          const text = String(block.thinking ?? '').trim();
          if (text) {
            currentStepLabel = '思考中';
            items.push({
              id: `think-${items.length}`,
              kind: 'thinking',
              title: '思考过程',
              detail: clip(block.thinking, MAX_DETAIL_CHARS),
              status: 'completed',
            });
          }
        } else if (block.type === 'tool_use') {
          const callId = String(block.id || `call-${items.length}`);
          const tool = String(block.name || 'tool').toLowerCase();
          const input = fieldsOf(block.input);
          const fmt = formatToolTitle(formatWorkbuddyTool(tool), input);
          const itemTitle = workbuddyToolTitle(tool, input, fmt);
          currentStepLabel = itemTitle;
          const item: TimelineItem = {
            id: callId,
            kind: classifyWorkbuddyTool(tool),
            title: itemTitle,
            detail: fmt.detail,
            status: 'running',
            filePath: fmt.filePath,
          };
          byCallId.set(callId, item);
          items.push(item);
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          finalText = block.text.trim();
        }
      }
    } else if (type === 'user') {
      const content = Array.isArray(ev.message && fieldsOf(ev.message).content)
        ? fieldsOf(ev.message).content as unknown[]
        : [];
      for (const rawBlock of content) {
        const block = fieldsOf(rawBlock);
        if (block.type !== 'tool_result') continue;
        const callId = String(block.tool_use_id ?? '');
        const existing = byCallId.get(callId);
        const output = clip(toolResultText(block.content), MAX_OUTPUT_CHARS);
        const status = block.is_error === true ? 'failed' : 'completed';
        if (existing) {
          existing.status = status;
          existing.output = output;
        } else {
          items.push({
            id: `res-${items.length}`,
            kind: 'command',
            title: '工具输出',
            output,
            status,
          });
        }
      }
    } else if (type === 'system' && ev.subtype === 'usage_update') {
      const metaObj = fieldsOf(ev._meta);
      const sessionTotal = fieldsOf(metaObj['codebuddy.ai/sessionCost']).total;
      if (Object.keys(fieldsOf(sessionTotal)).length > 0) {
        applyCostTotal(sessionTotal);
      } else {
        const turnTotal = fieldsOf(fieldsOf(metaObj['codebuddy.ai/turnUsage']).total);
        applyRawUsage(turnTotal.usage);
        if (turnTotal.creditStatus === 'known' && typeof turnTotal.credits === 'number' && Number.isFinite(turnTotal.credits)) {
          usage.credits = turnTotal.credits;
        }
      }
    } else if (type === 'result') {
      if (typeof ev.result === 'string' && ev.result.trim()) finalText = ev.result.trim();
      if (ev.is_error === true || ev.subtype === 'error_during_execution') {
        derivedStatus = 'failed';
        const errors = Array.isArray(ev.errors) ? ev.errors : [];
        for (const error of errors) {
          items.push({
            id: `err-${items.length}`,
            kind: 'error',
            title: '执行失败',
            detail: clip(error, MAX_DETAIL_CHARS),
            status: 'failed',
          });
        }
      } else if (ev.subtype === 'success') {
        derivedStatus = 'completed';
      }

      const metaCost = fieldsOf(fieldsOf(ev._meta)['codebuddy.ai/sessionCost']).total;
      if (Object.keys(fieldsOf(metaCost)).length > 0) {
        applyCostTotal(metaCost);
      } else {
        applyRawUsage(ev.usage);
      }
    }
  }

  return {
    sessionId,
    workdir,
    timeline: items.slice(-MAX_TIMELINE_ITEMS),
    finalText,
    usage: finalizeUsage(usage),
    stepCount: Math.max(items.length, usage.steps),
    currentStepLabel: derivedStatus ? '已完成' : currentStepLabel,
    derivedStatus,
  };
}

function fieldsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = fieldsOf(part);
        return p.type === 'text' && typeof p.text === 'string' ? p.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function classifyWorkbuddyTool(tool: string): 'command' | 'web' | 'file_op' {
  if (tool === 'bash' || tool === 'powershell') return 'command';
  if (tool === 'websearch' || tool === 'webfetch') return 'web';
  return 'file_op';
}

function formatWorkbuddyTool(tool: string): string {
  if (tool === 'bash') return 'bash';
  if (tool === 'powershell') return 'powershell';
  if (tool === 'websearch') return 'web_search';
  if (tool === 'webfetch') return 'web_fetch';
  return tool;
}

function workbuddyToolTitle(
  tool: string,
  input: Record<string, unknown>,
  fmt: { title: string },
): string {
  const command = typeof input.command === 'string' && input.command.trim()
    ? input.command.trim()
    : '';
  const description = typeof input.description === 'string' && input.description.trim()
    ? input.description.trim()
    : '';
  const target = ['file_path', 'path', 'query', 'url']
    .map((key) => (typeof input[key] === 'string' ? input[key] as string : ''))
    .find((value) => value.trim());
  if (description) return clip(description, 80);
  if (command) return `${tool}: ${clip(command, 80)}`;
  if (target) return `${tool}: ${clip(target, 80)}`;
  return fmt.title;
}

export function parseEventsByTarget(
  target: MonitorTarget,
  jsonlText: string,
  meta: RunMeta,
): ParsedEvents {
  if (target === 'dsh') return parseDshEvents(jsonlText, meta);
  if (target === 'workbuddy') return parseWorkbuddyEvents(jsonlText, meta);
  return parseCodexEvents(jsonlText, meta);
}
