export type MonitorTarget = 'dsh' | 'codex';

export type RunStatus = 'running' | 'completed' | 'failed' | 'aborted';

export interface RunMeta {
  runId: string;
  target: MonitorTarget;
  pid: number;
  mode: string;
  workdir: string;
  provider?: string;
  model?: string;
  sessionId?: string;
  status: RunStatus;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  logPath?: string;
  outPath?: string;
  eventsPath?: string;
}

export type TimelineKind =
  | 'thinking'
  | 'command'
  | 'file_op'
  | 'web'
  | 'message'
  | 'warning'
  | 'error';

export interface TimelineItem {
  id: string;
  kind: TimelineKind;
  title: string;
  detail?: string;
  output?: string;
  status: 'running' | 'completed' | 'failed';
  filePath?: string;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  steps: number;
}

export interface RunSummary {
  runId: string;
  target: MonitorTarget;
  pid: number;
  mode: string;
  workdir: string;
  provider: string;
  model: string;
  sessionId: string;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  elapsedMs: number;
  stepCount: number;
  currentStepLabel: string;
  usage: UsageSummary;
}

export interface DiffFile {
  path: string;
  status: string;
  patch: string;
  truncated: boolean;
}

export interface WorkdirDiff {
  isGitRepo: boolean;
  files: DiffFile[];
  totalFiles: number;
  truncated: boolean;
  error?: string;
}

export interface RunDetail {
  summary: RunSummary;
  timeline: TimelineItem[];
  finalText: string;
  diff: WorkdirDiff;
}
