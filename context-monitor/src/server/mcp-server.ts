import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createDataEngine, fitPayloadUnderLimit } from "./data-engine.ts";
import { fetchMyArtHubCodexPricing, resolveExternalToolDirs } from "./external-tools.ts";
import {
  assertSafeSettingsDataDir, isInsideDirectory, loadSettings, mergeSyncedCodexPricing, resetSettings, saveSettings,
} from "./settings.ts";

const RESOURCE_URI = "ui://agy-context-monitor/monitor.html";
const timeRange = z.enum(["7d", "30d", "all"]);
const conversationIdSchema = z.string().max(256);
const bootstrapInput = {
  conversationId: conversationIdSchema.optional(),
  view: z.enum(["session", "global"]).optional(),
  range: timeRange.optional(),
};
const settingsInput = z.object({
  thresholds: z.object({
    warnContextTokens: z.number(),
    dangerContextTokens: z.number(),
    cacheDropMinContext: z.number(),
    cacheDropHitRate: z.number(),
  }),
  quota: z.object({
    fiveHourBudgetUsd: z.number(),
    weeklyBudgetUsd: z.number(),
  }),
  pricing: z.array(z.object({
    prefix: z.string(),
    label: z.string(),
    inputPer1M: z.number(),
    cacheReadPer1M: z.number(),
    outputPer1M: z.number(),
    contextWindow: z.number(),
    compactionLine: z.number(),
  })),
  codexPricing: z.array(z.object({
    prefix: z.string(),
    label: z.string(),
    inputPer1M: z.number(),
    cacheReadPer1M: z.number(),
    cacheWritePer1M: z.number(),
    outputPer1M: z.number(),
  })),
  codexPricingSyncedAt: z.string().nullable(),
  usdToCnyRate: z.number().optional(),
});

interface ServerOptions {
  antigravityDir: string;
  dataDir: string;
  codexDir?: string;
  dshDir?: string;
  workbuddyDir?: string;
  fetchImpl?: typeof fetch;
  loadHtml: () => string | Promise<string>;
}

const DEFAULT_DATA_DIR = join(homedir(), ".config", "agy-context-monitor");
const DEFAULT_PROTECTED_DIRS = [
  join(homedir(), ".gemini", "antigravity"),
  join(homedir(), ".ask-codex"),
  join(homedir(), ".ask-dsh"),
  join(homedir(), ".ask-workbuddy"),
  join(homedir(), ".codebuddy"),
  join(homedir(), ".workbuddy"),
  join(homedir(), ".workbuddy-ai"),
];

export { isInsideDirectory };

export function resolveSafeDataDir(
  requestedDataDir: string | undefined, antigravityDir: string, ...externalDirs: string[]
): string {
  const candidate = requestedDataDir?.trim() || DEFAULT_DATA_DIR;
  assertSafeSettingsDataDir(candidate, antigravityDir, ...DEFAULT_PROTECTED_DIRS, ...externalDirs);
  return resolve(candidate);
}

export function createContextMonitorServer({
  antigravityDir, dataDir, codexDir, dshDir, workbuddyDir, fetchImpl, loadHtml,
}: ServerOptions): McpServer {
  const externalDirs = resolveExternalToolDirs(codexDir, dshDir, workbuddyDir);
  const protectedDirs = [...new Set([
    ...DEFAULT_PROTECTED_DIRS, externalDirs.codexDir, externalDirs.dshDir, externalDirs.workbuddyDir,
  ])];
  const safeDataDir = resolveSafeDataDir(dataDir, antigravityDir, ...protectedDirs);
  const server = new McpServer({ name: "agy-context-monitor", version: "1.0.0" });
  const engine = createDataEngine({ antigravityDir, dataDir: safeDataDir, ...externalDirs });
  let settingsMutationSeq = 0;
  const resourceMeta = { ui: { prefersBorder: false } };
  const appOnly = { ui: { visibility: ["app" as const] } };
  const openMeta = {
    ui: { resourceUri: RESOURCE_URI },
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "Context Monitor" },
        { type: "global", title: "Context Monitor" },
      ],
    },
  };

  registerAppResource(server, "Context Monitor", RESOURCE_URI, {
    mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta,
  }, async () => ({
    contents: [{ uri: RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: await loadHtml(), _meta: resourceMeta }],
  }));

  const openTool = registerAppTool(server, "open_context_monitor", {
    title: "Context Monitor",
    description: "Open the Context Monitor for a conversation or the global overview.",
    inputSchema: bootstrapInput,
    _meta: openMeta,
  }, (options) => ({
    content: [{ type: "text", text: "Context Monitor 面板已打开。" }],
    structuredContent: {
      mode: "open",
      initialView: options?.view ?? "session",
      range: options?.range ?? "7d",
      conversationId: options?.conversationId ?? null,
    },
  }));
  // ext-apps also registers a legacy resource URI key. Keep the advertised metadata contract exact.
  openTool.update({ _meta: openMeta });

  registerAppTool(server, "ctx_get_bootstrap", {
    description: "Load settings, sessions, and the overview for Context Monitor.",
    inputSchema: bootstrapInput,
    _meta: appOnly,
  }, (options) => ({
    content: [],
    structuredContent: fitPayloadUnderLimit({ ...engine.getBootstrap(options) }),
  }));

  registerAppTool(server, "ctx_get_session_detail", {
    description: "Get Context Monitor metrics and events for a conversation.",
    inputSchema: { conversationId: conversationIdSchema },
    _meta: appOnly,
  }, ({ conversationId }) => ({
    content: [],
    structuredContent: fitPayloadUnderLimit(engine.getSessionSnapshot(conversationId, { now: new Date() })),
  }));

  registerAppTool(server, "ctx_get_global_overview", {
    description: "Get global Context Monitor metrics for a time range.",
    inputSchema: { range: timeRange },
    _meta: appOnly,
  }, ({ range }) => ({
    content: [],
    structuredContent: fitPayloadUnderLimit(engine.getGlobalSnapshot(range, { now: new Date() })),
  }));

  registerAppTool(server, "ctx_save_settings", {
    description: "Save the Context Monitor thresholds and model pricing.",
    inputSchema: { settings: settingsInput },
    _meta: appOnly,
  }, ({ settings }) => {
    settingsMutationSeq++;
    const saved = saveSettings(safeDataDir, settings, antigravityDir, ...protectedDirs);
    const result = fitPayloadUnderLimit({ ok: true, settings: saved });
    return { content: [], structuredContent: result };
  });

  registerAppTool(server, "ctx_reset_settings", {
    description: "Restore the default Context Monitor settings.",
    inputSchema: {},
    _meta: appOnly,
  }, () => {
    settingsMutationSeq++;
    return {
      content: [],
      structuredContent: fitPayloadUnderLimit({
        ok: true, settings: resetSettings(safeDataDir, antigravityDir, ...protectedDirs),
      }),
    };
  });

  registerAppTool(server, "ctx_sync_myarthub_pricing", {
    description: "Fetch and save the MyArtHub actual base-tier Codex pricing.",
    inputSchema: {},
    _meta: appOnly,
  }, async () => {
    const seqAtStart = settingsMutationSeq;
    try {
      const fetchedRules = await fetchMyArtHubCodexPricing(fetchImpl);
      if (settingsMutationSeq !== seqAtStart) {
        return { content: [], structuredContent: { ok: false, error: "同步期间配置已被修改或重置，已放弃覆盖，请重试。" } };
      }
      const currentSettings = loadSettings(safeDataDir);
      const syncedAt = new Date().toISOString();
      const settings = saveSettings(safeDataDir, {
        ...currentSettings,
        codexPricing: mergeSyncedCodexPricing(currentSettings.codexPricing, fetchedRules),
        codexPricingSyncedAt: syncedAt,
      }, antigravityDir, ...protectedDirs);
      settingsMutationSeq++;
      return {
        content: [],
        structuredContent: { ok: true, settings, fetchedRules, updatedCount: fetchedRules.length, syncedAt },
      };
    } catch (error) {
      return { content: [], structuredContent: { ok: false, error: error instanceof Error ? error.message : String(error) } };
    }
  });

  return server;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" }, "antigravity-dir": { type: "string" },
      "codex-dir": { type: "string" }, "dsh-dir": { type: "string" },
      "workbuddy-dir": { type: "string" },
    },
  });
  const defaultAntigravityDir = join(homedir(), ".gemini", "antigravity");
  const antigravityDir = values["antigravity-dir"] || process.env.AGY_DATA_DIR || defaultAntigravityDir;
  const externalDirs = resolveExternalToolDirs(
    values["codex-dir"], values["dsh-dir"], values["workbuddy-dir"] || process.env.AGY_ASK_WORKBUDDY_DIR,
  );
  const allProtected = [
    antigravityDir, ...DEFAULT_PROTECTED_DIRS, externalDirs.codexDir, externalDirs.dshDir, externalDirs.workbuddyDir,
  ];
  const requestedDataDir = values["data-dir"] || process.env.AGY_CONTEXT_MONITOR_DATA_DIR || DEFAULT_DATA_DIR;
  const dataDir = allProtected.some((dir) => isInsideDirectory(requestedDataDir, dir))
    ? DEFAULT_DATA_DIR
    : resolve(requestedDataDir);
  const here = dirname(fileURLToPath(import.meta.url));
  const htmlPath = process.env.AGY_CONTEXT_MONITOR_HTML || join(here, "monitor.html");
  const server = createContextMonitorServer({
    antigravityDir, dataDir, codexDir: values["codex-dir"], dshDir: values["dsh-dir"],
    workbuddyDir: externalDirs.workbuddyDir,
    loadHtml: () => readFileSync(htmlPath, "utf8"),
  });
  await server.connect(new StdioServerTransport());
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  await main();
}
