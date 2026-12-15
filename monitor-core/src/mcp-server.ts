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
import {
  getAllConfigPayload,
  getConfigPayload,
  resetAllConfig,
  resetConfig,
  saveAllConfig,
  saveConfig,
} from './config-store.js';
import { fitPayloadUnderLimit } from './payload-limit.js';
import {
  abortRun,
  defaultBaseDir,
  getMonitorSnapshot,
} from './runs-store.js';
import { MONITOR_TARGETS, type MonitorServerTarget, type MonitorTarget } from './types.js';
import { getTargetConfig, type TargetConfig } from './mcp-server-target.js';

export { getTargetConfig, type TargetConfig } from './mcp-server-target.js';

function singleBaseDirFor(
  target: MonitorTarget,
  baseDir?: string | Partial<Record<MonitorTarget, string>>,
): string {
  if (typeof baseDir === 'string') return baseDir;
  return baseDir?.[target] ?? defaultBaseDir(target);
}

function singleClientHomeDirFor(
  target: MonitorTarget,
  clientHomeDir?: string | Partial<Record<MonitorTarget, string>>,
): string | undefined {
  return typeof clientHomeDir === 'string' ? clientHomeDir : clientHomeDir?.[target];
}

const codexConfigSchema = z.object({
  workModel: z.string({ required_error: '请填写工作模型。', invalid_type_error: '工作模型必须是字符串。' }),
  reviewModel: z.string({ required_error: '请填写审查模型。', invalid_type_error: '审查模型必须是字符串。' }),
  effort: z.string({ required_error: '请填写推理强度。', invalid_type_error: '推理强度必须是字符串。' }),
});

const dshConfigSchema = z.object({
  workModel: z.string({ required_error: '请填写工作模型。', invalid_type_error: '工作模型必须是字符串。' }),
  reviewModel: z.string({ required_error: '请填写审查模型。', invalid_type_error: '审查模型必须是字符串。' }),
  provider: z.string({ invalid_type_error: '服务商必须是字符串。' }).optional(),
  workProvider: z.string({ invalid_type_error: '工作服务商必须是字符串。' }).optional(),
  reviewProvider: z.string({ invalid_type_error: '审查服务商必须是字符串。' }).optional(),
  effort: z.string({ invalid_type_error: '推理强度必须是字符串。' }).optional(),
  workEffort: z.string({ invalid_type_error: '工作思考强度必须是字符串。' }).optional(),
  reviewEffort: z.string({ invalid_type_error: '审查思考强度必须是字符串。' }).optional(),
});

const workbuddyConfigSchema = z.object({
  workModel: z.string({ required_error: '请填写工作模型。', invalid_type_error: '工作模型必须是字符串。' }),
  reviewModel: z.string({ required_error: '请填写审查模型。', invalid_type_error: '审查模型必须是字符串。' }),
  effort: z.string({ required_error: '请填写推理强度。', invalid_type_error: '推理强度必须是字符串。' }),
});

function injectRuntimeTarget(html: string, target: MonitorServerTarget, title: string): string {
  const payload = JSON.stringify({ target, title }).replace(/</g, '\\u003c');
  const scriptTag = `<script>window.__ASK_MONITOR_RUNTIME__=${payload};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', () => `${scriptTag}</head>`);
  }
  const scriptIdx = html.indexOf('<script');
  if (scriptIdx !== -1) {
    return `${html.slice(0, scriptIdx)}${scriptTag}${html.slice(scriptIdx)}`;
  }
  return `${scriptTag}${html}`;
}

export function createMonitorServer(
  target: MonitorServerTarget,
  loadHtml: () => string,
  baseDir?: string | Partial<Record<MonitorTarget, string>>,
  antigravityDir = defaultAntigravityDir(),
  clientHomeDir?: string | Partial<Record<MonitorTarget, string>>,
): McpServer {
  const cfg = getTargetConfig(target);
  const isAll = target === 'all';
  const allBaseDirs: Record<MonitorTarget, string> = {
    codex: singleBaseDirFor('codex', baseDir),
    dsh: singleBaseDirFor('dsh', baseDir),
    workbuddy: singleBaseDirFor('workbuddy', baseDir),
  };
  const allClientHomeDirs: Partial<Record<MonitorTarget, string>> | undefined = typeof clientHomeDir === 'string'
    ? { codex: clientHomeDir, dsh: clientHomeDir, workbuddy: clientHomeDir }
    : clientHomeDir;
  const protectedClientHomes = allClientHomeDirs
    ? MONITOR_TARGETS.map((entry) => allClientHomeDirs[entry])
    : undefined;
  const singleBaseDir = target === 'all' ? allBaseDirs.codex : singleBaseDirFor(target, baseDir);
  const singleClientHomeDir = target === 'all' ? undefined : singleClientHomeDirFor(target, clientHomeDir);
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
          text: injectRuntimeTarget(loadHtml(), cfg.target, cfg.title),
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
        ...(isAll ? {
          target: z.enum(['codex', 'dsh', 'workbuddy']).optional()
            .describe('可选，指定任务所属引擎；同名 runId 时用于精确定位'),
        } : {}),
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
      const runTarget = isAll
        ? (args as { target?: MonitorTarget } | undefined)?.target
        : undefined;
      const payload = fitPayloadUnderLimit(await getMonitorSnapshot(target, {
        antigravityDir,
        ...(isAll ? { baseDirs: allBaseDirs } : { baseDir: singleBaseDir }),
        windowId: args?.conversationId,
        runId: args?.runId,
        ...(isAll ? { runTarget } : {}),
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
        antigravityDir,
        ...(isAll ? { baseDirs: allBaseDirs } : { baseDir: singleBaseDir }),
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
        ...(isAll ? {
          target: z.enum(['codex', 'dsh', 'workbuddy']).optional()
            .describe('可选，指定任务所属引擎；同名 runId 时用于精确定位'),
        } : {}),
        windowId: z.string().optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args) => {
      const runTarget = isAll
        ? (args as { target?: MonitorTarget } | undefined)?.target
        : undefined;
      const payload = fitPayloadUnderLimit(await getMonitorSnapshot(target, {
        antigravityDir,
        ...(isAll ? { baseDirs: allBaseDirs } : { baseDir: singleBaseDir }),
        runId: args?.runId,
        ...(isAll ? { runTarget } : {}),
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
      inputSchema: isAll
        ? {
            runId: z.string(),
            target: z.enum(['codex', 'dsh', 'workbuddy']),
          }
        : {
            runId: z.string(),
          },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args) => {
      const abortTarget: MonitorTarget = isAll
        ? (args as { target: MonitorTarget }).target
        : target as MonitorTarget;
      const abortBaseDir = isAll ? allBaseDirs[abortTarget] : singleBaseDir;
      const res = await abortRun(abortTarget, args.runId, abortBaseDir);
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
        const payload = isAll
          ? getAllConfigPayload(allBaseDirs, allClientHomeDirs)
          : getConfigPayload(target as MonitorTarget, singleBaseDir, singleClientHomeDir);
        return {
          content: [{ type: 'text', text: '已读取模型配置。' }],
          structuredContent: { ...payload },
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
      inputSchema: isAll
        ? {
            codex: codexConfigSchema.optional(),
            dsh: dshConfigSchema.optional(),
            workbuddy: workbuddyConfigSchema.optional(),
          }
        : {
            workModel: z.string({ required_error: '请填写工作模型。', invalid_type_error: '工作模型必须是字符串。' }),
            reviewModel: z.string({ required_error: '请填写审查模型。', invalid_type_error: '审查模型必须是字符串。' }),
            effort: z.string({ invalid_type_error: '推理强度必须是字符串。' }).optional(),
            provider: z.string({ invalid_type_error: '服务商必须是字符串。' }).optional(),
            ...(target === 'dsh' ? {
              workProvider: z.string({ invalid_type_error: '工作服务商必须是字符串。' }).optional(),
              reviewProvider: z.string({ invalid_type_error: '审查服务商必须是字符串。' }).optional(),
              workEffort: z.string({ invalid_type_error: '工作思考强度必须是字符串。' }).optional(),
              reviewEffort: z.string({ invalid_type_error: '审查思考强度必须是字符串。' }).optional(),
            } : {}),
          },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      try {
        const payload = isAll
          ? saveAllConfig(
              args as Partial<Record<MonitorTarget, unknown>>,
              allBaseDirs,
              allClientHomeDirs,
            )
          : saveConfig(target as MonitorTarget, args, singleBaseDir, singleClientHomeDir, protectedClientHomes);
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
        const payload = isAll
          ? resetAllConfig(allBaseDirs, allClientHomeDirs)
          : resetConfig(target as MonitorTarget, singleBaseDir, singleClientHomeDir, protectedClientHomes);
        return {
          content: [{ type: 'text', text: '已恢复默认模型配置。' }],
          structuredContent: { ok: true, ...payload },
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

function parseCliTarget(argv: string[]): MonitorServerTarget {
  const idx = argv.indexOf('--target');
  const val = idx !== -1 ? argv[idx + 1] : process.env.ASK_MONITOR_TARGET;
  if (val === 'all' || val === 'dsh' || val === 'codex' || val === 'workbuddy') return val;
  throw new Error('Missing or invalid --target (expected "all", "dsh", "codex" or "workbuddy")');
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
