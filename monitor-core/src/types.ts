export type MonitorTarget = 'dsh' | 'codex' | 'workbuddy';

export type MonitorServerTarget = MonitorTarget | 'all';

export const MONITOR_TARGETS: readonly MonitorTarget[] = ['codex', 'dsh', 'workbuddy'];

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
  credits?: number;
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

export interface OtherRunningRun {
  target: MonitorTarget;
  runId: string;
  windowId: string;
  windowTitle: string;
  mode: string;
  workdir: string;
  startedAt: number;
}

export interface MonitorPayload {
  target: MonitorServerTarget;
  runs: RunSummary[];
  detail?: RunDetail | null;
  windows: WindowOption[];
  activeWindowId: string;
  explicitWindow?: boolean;
  otherRunningRun?: OtherRunningRun | null;
}

export type CodexEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface CodexMonitorConfig {
  workModel: string;
  reviewModel: string;
  effort: CodexEffort;
}

export type DshEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProviderModelOption {
  id: string;
  name: string;
  supportedEfforts?: DshEffort[];
  defaultEffort?: DshEffort;
  canDisableThinking?: boolean;
}

export interface ProviderCatalogEntry {
  id: string;
  displayName: string;
  models: ProviderModelOption[];
}

export interface DshMonitorConfig {
  workModel: string;
  reviewModel: string;
  provider: string;
  workProvider?: string;
  reviewProvider?: string;
  effort?: DshEffort | '';
  workEffort?: DshEffort | '';
  reviewEffort?: DshEffort | '';
}

export type WorkbuddyEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface WorkbuddyMonitorConfig {
  workModel: string;
  reviewModel: string;
  effort: WorkbuddyEffort;
}

export interface WorkbuddyModelOption {
  id: string;
  name: string;
  credits?: string;
}

export type MonitorConfig = CodexMonitorConfig | DshMonitorConfig | WorkbuddyMonitorConfig;

export interface ConfigPayload {
  target: MonitorTarget;
  config: MonitorConfig;
  defaults: MonitorConfig;
  suggestedModels: string[];
  suggestedProviders?: string[];
  providerCatalog?: ProviderCatalogEntry[];
  desktopDefault?: {
    provider: string;
    model: string;
    effort?: DshEffort;
  };
  workbuddyModels?: WorkbuddyModelOption[];
  configPath: string;
}

export interface AllConfigPayload {
  target: "all";
  configs: {
    codex: ConfigPayload;
    dsh: ConfigPayload;
    workbuddy: ConfigPayload;
  };
}
