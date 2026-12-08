# Context Monitor API & Data Contract (Locked)

This contract is **immutable** during parallel backend/frontend implementation. Both `src/server/*` and `src/ui/*` must conform strictly to `src/shared/types.ts` and the definitions below.

## 1. Local Data Sources (Strictly Read-Only)

Default Antigravity data directory: `process.env.AGY_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity")`.

1. **Transcripts**: `<antigravityDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
   - Never write, modify, or delete any file in `<antigravityDir>`.
   - Skip malformed JSON lines gracefully without crashing.
2. **Metadata DB**: `<antigravityDir>/conversation_summaries.db`
   - Never write or create `-wal`/`-shm` files inside `<antigravityDir>`. Copy `conversation_summaries.db` (and any existing `-wal`/`-shm` companion files) into an ephemeral temp dir under `os.tmpdir()`, open the snapshot read-only via `node:sqlite`'s `new DatabaseSync(snapshotPath, { readOnly: true })`, query it, and remove the temp dir in `finally`.
   - Query table `conversation_summaries`:
     `conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, not_fully_idle`
   - If the DB is missing, locked, inconsistent, or unreadable, degrade gracefully (`dbAvailable: false`) using transcript file mtime and `USER_INPUT` title fallback.
3. **Plugin Settings Persistence**: `<dataDir>/settings.json`
   - `dataDir` comes from CLI `--data-dir <path>` or `process.env.AGY_CONTEXT_MONITOR_DATA_DIR` or fallback `path.join(os.homedir(), ".config", "agy-context-monitor")` (outside `<antigravityDir>`).
   - Must never write inside `<antigravityDir>`; reject or redirect any `dataDir` resolved inside `<antigravityDir>`.
   - Create `dataDir` recursively only when saving `settings.json`.

## 2. Exact Metric Formulas

For every JSONL line with `type === "PLANNER_RESPONSE"`:
- `inputTokens = toNonNegInt(line.input_tokens)`
- `cacheReadTokens = toNonNegInt(line.cache_read_tokens)`
- `outputTokens = toNonNegInt(line.output_tokens)`
- `totalContextTokens = inputTokens + cacheReadTokens`
- `cacheHitRate = totalContextTokens > 0 ? cacheReadTokens / totalContextTokens : 0`
- `durationMs`: difference in milliseconds between this line's `created_at` and the immediately preceding valid line's `created_at` in the same transcript. If missing, `< 0`, or `> 600_000` (10 min user idle gap), return `null`.
- `toolCalls`: array of `{ name: String(tc.name), argsPreview: compactString(tc.args, 120) }`.

### Compaction (`type === "CHECKPOINT"`)
- Extract `stepIndex`, `createdAt`, `inputTokens`, `cacheReadTokens`, `outputTokens`.
- `beforeContextTokens`: previous `PLANNER_RESPONSE.totalContextTokens` (or `null`).
- `afterContextTokens`: next `PLANNER_RESPONSE.totalContextTokens` (or `null`).
- Mark the very next `PLANNER_RESPONSE` with `afterCompaction: true`.

### Error (`type === "ERROR_MESSAGE"`)
- Extract `stepIndex`, `createdAt`, `error` (trimmed to max 240 chars).

### Cache Drop (`isCacheDrop`)
A `PLANNER_RESPONSE` has `isCacheDrop = true` if and only if ALL hold:
1. It is NOT the first `PLANNER_RESPONSE` of that transcript (`turnIndex > 1`).
2. `afterCompaction === false`.
3. Previous turn's `totalContextTokens >= settings.thresholds.cacheDropMinContext`.
4. Current turn's `totalContextTokens >= settings.thresholds.cacheDropMinContext`.
5. Current turn's `cacheHitRate < settings.thresholds.cacheDropHitRate`.

When `isCacheDrop === true`, set `cacheDropHint` factually:
- If `model !== prevModel` -> `"模型切换"`
- Else if an `ERROR_MESSAGE` occurred between the previous turn and this turn -> `"前置报错重试"`
- Else if the previous turn had >0 tool calls with names matching image/screenshot/read_file -> `"上下文内容变更或缓存失效"`
- Else -> `"前缀变化或缓存过期"`
When `isCacheDrop === false`, set `cacheDropHint = null`.

### Pricing & Cost Estimation
- Match `model.toLowerCase()` by **longest matching prefix** in `settings.pricing` (excluding `"default"`), falling back to rule with `prefix === "default"`.
- `estimatedCostUsd = (inputTokens * rule.inputPer1M + cacheReadTokens * rule.cacheReadPer1M + outputTokens * rule.outputPer1M) / 1_000_000`
- `cacheSavingsUsd = (cacheReadTokens * Math.max(0, rule.inputPer1M - rule.cacheReadPer1M)) / 1_000_000`

### Parent-Child Subagent Aggregation
- Parent link is `conversation_summaries.parent_conversation_id` (non-empty string).
- Resolve `rootConversationId` by walking up `parentConversationId` with cycle protection (`Set`).
- For each session, `treeTotals` aggregates the session plus all its descendant sessions (recursive).
- `SessionDetail.children` lists all descendant subagents sorted by `lastModifiedAt` desc.

### Title & Active Selection
- Title fallback order:
  1. Non-empty `conversation_summaries.title`
  2. First non-empty line inside `<USER_REQUEST>...</USER_REQUEST>` (or plain text) of the first `USER_INPUT` step, stripped of leading slash command if followed by text, max 60 chars
  3. First 8 chars of `conversationId`
- Default active session when `conversationId` is omitted:
  - Prefer most recently modified session with `isActive === true` and `turns.length > 0`
  - Otherwise most recently modified root session with `turns.length > 0`
  - Otherwise most recently modified session

## 3. MCP Server Contract

Server name: `"agy-context-monitor"`, version: `"1.0.0"`.
Resource URI: `"ui://agy-context-monitor/monitor.html"`, MIME type: `"text/html;profile=mcp-app"`, `_meta: { ui: { prefersBorder: false } }`.

### Tools
1. `open_context_monitor` (visible to entrypoints & model)
   - `_meta`:
     ```json
     {
       "ui": { "resourceUri": "ui://agy-context-monitor/monitor.html" },
       "com.google.antigravity/ui": {
         "entrypoints": [
           { "type": "aux_pane", "title": "Context Monitor" },
           { "type": "global", "title": "Context Monitor" }
         ]
       }
     }
     ```
   - Input (all optional): `{ conversationId?: string, view?: "session" | "global", range?: "7d" | "30d" | "all" }`
   - Output: `{ content: [{ type: "text", text: "Context Monitor 面板已打开。" }], structuredContent: { mode: "open", initialView, range, conversationId } }` (never leaks session titles, workspaces, or tool arguments to the model; the app fetches full data via app-only `ctx_get_bootstrap`).
2. `ctx_get_bootstrap` (`_meta: { ui: { visibility: ["app"] } }`)
   - Input: `{ conversationId?: string, view?: "session" | "global", range?: "7d" | "30d" | "all" }`
   - Output: `structuredContent: BootstrapPayload`
3. `ctx_get_session_detail` (`_meta: { ui: { visibility: ["app"] } }`)
   - Input: `{ conversationId: string }`
   - Output: `structuredContent: { session: SessionDetail | null, quota: QuotaOverview, externalRecent7d: ExternalCostSummary, generatedAt: string }`
4. `ctx_get_global_overview` (`_meta: { ui: { visibility: ["app"] } }`)
   - Input: `{ range: "7d" | "30d" | "all" }`
   - Output: `structuredContent: { overview: GlobalOverview, quota: QuotaOverview, externalRecent7d: ExternalCostSummary, generatedAt: string }`
5. `ctx_save_settings` (`_meta: { ui: { visibility: ["app"] } }`)
   - Input: `{ settings: MonitorSettings }`
   - Output: `structuredContent: { ok: true, settings: MonitorSettings }`
6. `ctx_reset_settings` (`_meta: { ui: { visibility: ["app"] } }`)
   - Input: `{}`
   - Output: `structuredContent: { ok: true, settings: MonitorSettings }`
7. `ctx_sync_myarthub_pricing` (`_meta: { ui: { visibility: ["app"] } }`)
   - Input: `{}`
   - Fetches `https://myarthub.top/api/models` (10s timeout), parses `priceView.actual` base-tier rates (`p`, `cr`, `cc`, `c`) for Codex/GPT models (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.2-sol-sale`, `gpt-6.2-astra-sale`, etc.), merges into `settings.codexPricing` while preserving `"default"` and custom prefixes, sets `codexPricingSyncedAt = new Date().toISOString()`, persists safely to `<dataDir>/settings.json`, and returns `{ ok: true, settings: MonitorSettings, updatedCount: number, syncedAt: string }` (or `{ ok: false, error: string }` on network/parse failure without corrupting existing settings).

## 4. Rolling 5h / Weekly Quota & External Tool Costs (ask-codex / ask-dsh / ask-workbuddy)

- **Rolling 5h & Weekly Quota (`QuotaOverview`)**:
  - Computed across ALL local Antigravity sessions using per-turn `createdAt` timestamps (falling back to session `modifiedMs`) within `[now - 5h, now]` and `[now - 7d, now]`.
  - `usedUsd` = sum of `turn.estimatedCostUsd` in the window.
  - `percent` = `budgetUsd > 0 ? usedUsd / budgetUsd : 0`.
  - `warningLevel`: `"danger"` if `percent >= 1`, `"warn"` if `percent >= 0.8`, else `"ok"`.
  - Default `settings.quota`: `{ fiveHourBudgetUsd: 15, weeklyBudgetUsd: 150 }`.
- **External Tools (`ask-codex`, `ask-dsh` & `ask-workbuddy`, Strictly Read-Only)**:
  - Default dirs: `codexDir = process.env.AGY_ASK_CODEX_DIR || path.join(os.homedir(), ".ask-codex")`, `dshDir = process.env.AGY_ASK_DSH_DIR || path.join(os.homedir(), ".ask-dsh")`, `workbuddyDir = process.env.AGY_ASK_WORKBUDDY_DIR || path.join(os.homedir(), ".ask-workbuddy")`.
  - Scan `<dir>/runs/*.meta.json` and corresponding `.events.jsonl` (mtime/size/ino cached, skip malformed lines gracefully).
  - `ask-codex`: read `type === "turn.completed"` events' `usage` (`input_tokens` includes `cached_input_tokens`, so `nonCachedInput = Math.max(0, input_tokens - cached_input_tokens)`, `cacheRead = cached_input_tokens`, `cacheWrite = cache_write_input_tokens`, `output = output_tokens`, `totalTokens = input_tokens + output_tokens`). Price with longest-prefix match against `settings.codexPricing` (MyArtHub actual base tier defaults: `gpt-6.2-sol` 0.06/0.003/0.075/0.30, `gpt-6.2-astra` 0.24/0.012/0.30/1.20, `gpt-6.2-sol-sale` 0.032/0.0016/0.04/0.16, `gpt-6.2-astra-sale` 0.128/0.0064/0.16/0.64, `default` 0.06/0.003/0.075/0.30).
  - `ask-dsh`: read `type === "status" && phase === "step_end"` events' `usage` (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `totalTokens`). Cost is always `0` (`estimatedCostUsd = 0`, `cacheSavingsUsd = 0`, temporary zero-cost policy).
  - `ask-workbuddy` (CodeBuddy CLI stream-json JSONL): read cumulative usage from the `result` event's `_meta["codebuddy.ai/sessionCost"].total` (preferred), otherwise from the last `usage_update` event's `sessionCost.total` — never sum snapshots. Snapshot fields: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`; `totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`. Credits come from `sessionCost.total.credits` (also accepts sibling `sessionCost.totalCredits`/`sessionCost.credits`), rounded to ≤ 4 decimals. When no `sessionCost` is present, fall back to `result.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`). WorkBuddy is billed in credits: `estimatedCostUsd = 0`, `cacheSavingsUsd = 0` (no USD conversion); `credits` is preserved on each `ExternalRunItem`, and `ExternalToolStats.totalCredits` sums them. Only `runs/*.meta.json` + `*.events.jsonl` are scanned (no legacy root `.log` scan).
  - Strict per-conversation attribution for `SessionDetail.externalCosts` (identical for all three tools):
    - **Primary (`matchSource: "env"`)**: Read `agyConversationId` and `agyRootConversationId` from `runs/*.meta.json` (written automatically by `ask-codex`/`ask-dsh`/`ask-workbuddy` from `ANTIGRAVITY_CONVERSATION_ID` and `ANTIGRAVITY_SOURCE_METADATA`).
    - **Historical fallback (`matchSource: "transcript"`)**: For legacy runs lacking `agyConversationId`/`agyRootConversationId` (both older `runs/*.meta.json` and root `*.log`), extract canonical log paths from tool execution outputs (`type === "GENERIC"` containing `Command output:` / `Command exited with code`, or `type === "SYSTEM_MESSAGE"`) matching `过程日志: <absPath>` or `(Codex|DeepSeek|WorkBuddy) 运行失败, 日志: <absPath>` in each conversation's `transcript.jsonl`. Never match paths mentioned in `USER_INPUT` or `PLANNER_RESPONSE`. Unmatched runs are excluded from all `SessionDetail.externalCosts` (never guessed by time window), while remaining included in global overview and `externalRecent7d`.
    - **Subagent aggregation**: Viewing a root conversation (`parentConversationId === null`) includes runs directly belonging to that conversation plus all its descendant subagents (and any run whose `agyRootConversationId === sessionId` and `agyConversationId !== sessionId`), marking descendant runs with `fromSubagent: true`. Viewing a subagent conversation (`parentConversationId !== null`) includes only runs directly attributed to that subagent (never aggregating nested descendants), with `fromSubagent: false`.
    - Populate `SessionDetail.externalCosts.runs` (`ExternalRunItem[]`, sorted by `timestamp` desc, then `runId` asc) with `promptPreview` compacted to max 160 chars. Global overview and `externalRecent7d` omit `runs`.
  - `ExternalCostSummary` contains `codex`, `dsh`, and `workbuddy` `ExternalToolStats` entries; `workbuddy` adds `totalCredits` (sum of per-run credits, rounded to ≤ 4 decimals). `totalEstimatedCostUsd` is the sum of the three tools' `estimatedCostUsd` (WorkBuddy contributes `0`).
  - Global overview `externalCosts` filters by `range` (`7d`, `30d`, `all`); `BootstrapPayload.externalRecent7d` always uses `[now - 7d, now]`.
  - CLI/stdio: `--workbuddy-dir <path>` or `AGY_ASK_WORKBUDDY_DIR` overrides the default WorkBuddy dir. Default protected dirs also include `~/.ask-workbuddy`, `~/.codebuddy`, `~/.workbuddy`, `~/.workbuddy-ai` (settings data dir may never be placed inside them).

### Payload Size Guard
All `structuredContent` objects MUST be safely under **850 KB** JSON UTF-8 bytes (Antigravity caps `CallToolResult` at 1 MiB). If `SessionDetail.turns` would push the payload over budget, keep the latest turns (e.g. tail slice) and set `turnsTruncated = true` and `totalTurnsOriginal = originalCount`.
