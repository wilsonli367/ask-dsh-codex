import type { MonitorTarget } from './types.js';

export interface TargetConfig {
  target: MonitorTarget;
  title: string;
  serverName: string;
  resourceUri: string;
  openToolName: string;
  listToolName: string;
  detailToolName: string;
  abortToolName: string;
  getConfigToolName: string;
  saveConfigToolName: string;
  resetConfigToolName: string;
}

export function getTargetConfig(target: MonitorTarget): TargetConfig {
  if (target === 'dsh') {
    return {
      target: 'dsh',
      title: 'DSH 监控',
      serverName: 'ask-dsh-monitor',
      resourceUri: 'ui://ask-dsh/monitor.html',
      openToolName: 'open_dsh_monitor',
      listToolName: 'dsh_list_runs',
      detailToolName: 'dsh_get_run_detail',
      abortToolName: 'dsh_abort_run',
      getConfigToolName: 'dsh_get_config',
      saveConfigToolName: 'dsh_save_config',
      resetConfigToolName: 'dsh_reset_config',
    };
  }
  if (target === 'workbuddy') {
    return {
      target: 'workbuddy',
      title: 'WorkBuddy 监控',
      serverName: 'ask-workbuddy-monitor',
      resourceUri: 'ui://ask-workbuddy/monitor.html',
      openToolName: 'open_workbuddy_monitor',
      listToolName: 'workbuddy_list_runs',
      detailToolName: 'workbuddy_get_run_detail',
      abortToolName: 'workbuddy_abort_run',
      getConfigToolName: 'workbuddy_get_config',
      saveConfigToolName: 'workbuddy_save_config',
      resetConfigToolName: 'workbuddy_reset_config',
    };
  }
  return {
    target: 'codex',
    title: 'Codex 监控',
    serverName: 'ask-codex-monitor',
    resourceUri: 'ui://ask-codex/monitor.html',
    openToolName: 'open_codex_monitor',
    listToolName: 'codex_list_runs',
    detailToolName: 'codex_get_run_detail',
    abortToolName: 'codex_abort_run',
    getConfigToolName: 'codex_get_config',
    saveConfigToolName: 'codex_save_config',
    resetConfigToolName: 'codex_reset_config',
  };
}
