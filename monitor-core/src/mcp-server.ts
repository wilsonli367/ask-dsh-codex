import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { defaultAntigravityDir } from './agy-windows.js';
import { getConfigPayload, resetConfig, saveConfig } from './config-store.js';
import { fitPayloadUnderLimit } from './payload-limit.js';
import {
  abortRun,
  defaultBaseDir,
  getMonitorSnapshot,
} from './runs-store.js';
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

export function createMonitorServer(
  target: MonitorTarget,
  loadHtml: () => string,
  baseDir = defaultBaseDir(target),
  antigravityDir = defaultAntigravityDir(),
  clientHomeDir?: string,
): McpServer {
  const cfg = getTargetConfig(target);
  const directories = { baseDir, antigravityDir };
  const server = new McpServer({
    name: cfg.serverName,
    version: '1.0.0',
  });

  registerAppResource(
    server,
    cfg.title,
    cfg.resourceUri,
    {
      description: `${cfg.title} 实时进度与改动看板`,
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: cfg.resourceUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    }),
  );

  registerAppTool(
    server,
    cfg.openToolName,
    {
      title: cfg.title,
      description: `在右侧栏或全屏页面打开 ${cfg.title} 实时进度看板（仅当用户明确要求打开看板时调用）。`,
      inputSchema: {
        runId: z.string().optional().describe('可选，指定要展示的任务 runId；留空默认展示最新任务'),
        conversationId: z.string().optional().describe('可选，指定要绑定的反重力主窗口对话 ID；留空时自动识别当前活跃主窗口'),
      },
      _meta: {
        ui: {
          resourceUri: cfg.resourceUri,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: cfg.title },
            { type: 'global', title: cfg.title },
          ],
        },
      },
    },
    async (args) => {
      const payload = fitPayloadUnderLimit(await getMonitorSnapshot(target, {
        ...directories,
        windowId: args?.conversationId,
        runId: args?.runId,
        limit: 20,
        preferRunWindow: true,
      }));
      const summary = payload.detail?.summary;
      const summaryLine = summary
        ? `当前${cfg.title}任务 ${summary.runId}：${summary.status}（${summary.model}）`
        : `${cfg.title}已就绪，当前暂无任务记录。`;
      return {
        content: [{ type: 'text', text: summaryLine }],
        structuredContent: payload,
      };
    },
  );

  registerAppTool(
    server,
    cfg.listToolName,
    {
      title: `${cfg.title}列表`,
      description: '读取本地任务列表（仅界面轮询用）',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional(),
        windowId: z.string().optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args) => {
      const payload = fitPayloadUnderLimit(await getMonitorSnapshot(target, {
        ...directories,
        windowId: args?.windowId,
        limit: args?.limit ?? 25,
        includeDetail: false,
      }));
      return {
        content: [{ type: 'text', text: `runs: ${payload.runs.length}` }],
        structuredContent: payload,
      };
    },
  );

  registerAppTool(
    server,
    cfg.detailToolName,
    {
      title: `${cfg.title}详情`,
      description: '读取单个任务的实时时间线、改动对比和额度统计（仅界面轮询用）',
      inputSchema: {
        runId: z.string().optional(),
        windowId: z.string().optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args) => {
      const payload = fitPayloadUnderLimit(await getMonitorSnapshot(target, {
        ...directories,
        runId: args?.runId,
        windowId: args?.windowId,
        limit: 25,
      }));
      return {
        content: [{ type: 'text', text: payload.detail?.summary.status ?? 'empty' }],
        structuredContent: payload,
      };
    },
  );

  registerAppTool(
    server,
    cfg.abortToolName,
    {
      title: `中止 ${cfg.title}任务`,
      description: '向正在运行的任务发送中止信号（仅界面按钮调用）',
      inputSchema: {
        runId: z.string(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args) => {
      const res = await abortRun(target, args.runId, baseDir);
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: res.message }],
        structuredContent: res,
      };
    },
  );

  registerAppTool(
    server,
    cfg.getConfigToolName,
    {
      title: `读取 ${cfg.title}配置`,
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      try {
        return {
          content: [{ type: 'text', text: '已读取模型配置。' }],
          structuredContent: { ...getConfigPayload(target, baseDir, clientHomeDir) },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: 'text', text: `无法读取模型配置。${detail}` }],
        };
      }
    },
  );

  registerAppTool(
    server,
    cfg.saveConfigToolName,
    {
      title: `保存 ${cfg.title}配置`,
      inputSchema: {
        workModel: z.string({ required_error: '请填写工作模型。', invalid_type_error: '工作模型必须是字符串。' }),
        reviewModel: z.string({ required_error: '请填写审查模型。', invalid_type_error: '审查模型必须是字符串。' }),
        effort: z.string({ invalid_type_error: '推理强度必须是字符串。' }).optional(),
        provider: z.string({ invalid_type_error: '服务商必须是字符串。' }).optional(),
        ...(target === 'dsh' ? {
          workProvider: z.string({ invalid_type_error: '工作服务商必须是字符串。' }).optional(),
          reviewProvider: z.string({ invalid_type_error: '审查服务商必须是字符串。' }).optional(),
        } : {}),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      try {
        const payload = saveConfig(target, args, baseDir, clientHomeDir);
        return {
          content: [{ type: 'text', text: '已保存模型配置。' }],
          structuredContent: { ok: true, ...payload },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: 'text', text: `无法保存模型配置。${detail}` }],
        };
      }
    },
  );

  registerAppTool(
    server,
    cfg.resetConfigToolName,
    {
      title: `恢复 ${cfg.title}默认配置`,
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      try {
        return {
          content: [{ type: 'text', text: '已恢复默认模型配置。' }],
          structuredContent: { ok: true, ...resetConfig(target, baseDir, clientHomeDir) },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: 'text', text: `无法恢复默认配置。${detail}` }],
        };
      }
    },
  );

  return server;
}

function parseCliTarget(argv: string[]): MonitorTarget {
  const idx = argv.indexOf('--target');
  const val = idx !== -1 ? argv[idx + 1] : process.env.ASK_MONITOR_TARGET;
  if (val === 'dsh' || val === 'codex') return val;
  throw new Error('Missing or invalid --target (expected "dsh" or "codex")');
}

const isMain = Boolean(
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)),
);
if (isMain) {
  const target = parseCliTarget(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const loadHtml = () => {
    const htmlPath = process.env.ASK_MONITOR_HTML || join(here, 'monitor.html');
    return readFileSync(htmlPath, 'utf8');
  };
  const server = createMonitorServer(target, loadHtml);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
