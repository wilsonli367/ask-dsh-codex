export type MonitorTarget = 'dsh' | 'codex';

export type RunStatus = 'running' | 'completed' | 'failed' | 'aborted';

export const ALL_WINDOWS_ID = '__all__';

export interface WindowOption {
  conversationId: string;
  title: string;
  isActive: boolean;
  lastModifiedMs: number;
  runCount: number;
}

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
  prompt?: string;
  agyConversationId?: string;
  agyRootConversationId?: string;
  agyStepIndex?: number;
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
  rootConversationId?: string;
  conversationId?: string;
  fromSubagent?: boolean;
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
  prompt?: string;
  promptSource?: 'meta' | 'transcript';
  finalText: string;
  diff: WorkdirDiff;
}

export interface MonitorPayload {
  target: MonitorTarget;
  runs: RunSummary[];
  detail?: RunDetail | null;
  windows: WindowOption[];
  activeWindowId: string;
  explicitWindow?: boolean;
}
