import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { defaultAntigravityDir, recoverPromptFromTranscript } from '../src/agy-windows.ts';
import { discoverSuggestions, getAllConfigPayload, getConfigPayload, loadConfig, resetAllConfig, resetConfig, saveAllConfig, saveConfig } from '../src/config-store.ts';
import { collectWorkdirDiff } from '../src/git-diff.ts';
import { fitPayloadUnderLimit } from '../src/payload-limit.ts';
import { getTargetConfig } from '../src/mcp-server-target.ts';
import { parseCodexEvents, parseDshEvents, parseEventsByTarget, parseWorkbuddyEvents } from '../src/parsers.ts';
import { abortRun, defaultBaseDir, getMonitorSnapshot, getRunDetail, listRuns, matchesTargetExecutable } from '../src/runs-store.ts';
import { ALL_WINDOWS_ID, MONITOR_TARGETS } from '../src/types.ts';

const STARTED_AT = Date.parse('2026-12-07T12:00:00Z');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ask-mon-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseDir = join(root, 'codex');
  const antigravityDir = join(root, 'agy');
  mkdirSync(join(baseDir, 'runs'), { recursive: true });
  mkdirSync(antigravityDir);
  return { root, baseDir, antigravityDir };
}

function writeRun(baseDir, runId, overrides = {}) {
  const meta = { runId, target: 'codex', pid: 1, mode: 'work', workdir: '', status: 'completed', startedAt: STARTED_AT, endedAt: STARTED_AT + 100, ...overrides };
  writeFileSync(join(baseDir, 'runs', runId + '.meta.json'), JSON.stringify(meta));
}

function writeTranscript(antigravityDir, id, ...steps) {
  const path = join(antigravityDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, steps.map((step) => typeof step === 'string' ? step : JSON.stringify({
    created_at: new Date(STARTED_AT).toISOString(), ...step,
  })).join('\n') + '\n');
  return path;
}

function createConversationDb(t, antigravityDir, { wal = false } = {}) {
  const db = new DatabaseSync(join(antigravityDir, 'conversation_summaries.db'));
  t.after(() => db.close());
  if (wal) db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER)');
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)');
  return (id, { title = id, parent = '', modified = STARTED_AT, active = false } = {}) => {
    insert.run(id, title, new Date(modified).toISOString(), parent, parent ? 1 : 0, Number(active));
  };
}

function windowFixture(t) {
  const options = fixture(t);
  const addConversation = createConversationDb(t, options.antigravityDir);
  addConversation('A', { active: true });
  addConversation('agent-A', { parent: 'A' });
  addConversation('nested-A', { parent: 'agent-A' });
  addConversation('B', { modified: STARTED_AT + 2000 });
  addConversation('C');
  writeRun(options.baseDir, 'a', { agyConversationId: ' nested-A ', agyRootConversationId: 'agent-A', prompt: '  精确派单\n第二行  ' });
  writeRun(options.baseDir, 'b', { agyRootConversationId: 'B', startedAt: STARTED_AT + 1000 });
  writeRun(options.baseDir, 'external', { startedAt: STARTED_AT + 2000 });
  writeRun(options.baseDir, 'dsh-only', { target: 'dsh', agyConversationId: 'C' });
  return options;
}

test('parseDshEvents parses tool calls, usage, and final text', () => {
  const jsonl = [
    JSON.stringify({ type: 'session', sessionId: 'session-dsh-1', cwd: '/tmp/proj' }),
    JSON.stringify({ type: 'status', phase: 'step_start', turn: 1, step: 1 }),
    JSON.stringify({ type: 'thinking', text: 'Inspect files' }),
    JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'bash', input: { command: 'ls -la' } }),
    JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok\n' }),
    JSON.stringify({
      type: 'status',
      phase: 'step_end',
      turn: 1,
      step: 1,
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 0, totalTokens: 1050 },
    }),
    JSON.stringify({ type: 'final', sessionId: 'session-dsh-1', reason: { kind: 'completed' }, text: '完成' }),
  ].join('\n');

  const parsed = parseDshEvents(jsonl, {
    runId: 'r1',
    target: 'dsh',
    pid: 1,
    mode: 'work',
    workdir: '/tmp/proj',
    status: 'completed',
    startedAt: 1000,
  });

  assert.equal(parsed.sessionId, 'session-dsh-1');
  assert.equal(parsed.finalText, '完成');
  assert.equal(parsed.stepCount, 1);
  assert.equal(parsed.usage.inputTokens, 200);
  assert.equal(parsed.usage.cacheReadTokens, 800);
  assert.equal(parsed.usage.cacheHitRate, 80);
  assert.equal(parsed.timeline.length, 2);
  assert.equal(parsed.timeline[1].status, 'completed');
});

test('parseCodexEvents ignores config warnings and normalizes command + usage', () => {
  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: '01a2-thread' }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_0',
        type: 'error',
        message: 'Codex is ignoring 2 unrecognized configuration settings.',
      },
    }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({
      type: 'item.started',
      item: { id: 'item_1', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt\n', exit_code: 0, status: 'completed' },
    }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: '汇报完毕' } }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 100 },
    }),
  ].join('\n');

  const parsed = parseCodexEvents(jsonl, {
    runId: 'r2',
    target: 'codex',
    pid: 1,
    mode: 'review',
    workdir: '/tmp/proj',
    status: 'completed',
    startedAt: 1000,
  });

  assert.equal(parsed.sessionId, '01a2-thread');
  assert.equal(parsed.finalText, '汇报完毕');
  assert.equal(parsed.usage.cacheReadTokens, 600);
  assert.equal(parsed.usage.inputTokens, 400);
  assert.equal(parsed.usage.cacheHitRate, 60);
  assert.equal(parsed.timeline.some((t) => t.kind === 'warning'), false);
  assert.equal(parsed.timeline[0].kind, 'command');
  assert.equal(parsed.timeline[0].output, 'a.txt\n');
});

test('parseWorkbuddyEvents parses thinking, tools, tool results, usage snapshots, credits and errors', () => {
  const cost = (usage, credits, hasCredits = true) => ({
    _meta: { 'codebuddy.ai/sessionCost': { total: { usage, credits, hasCredits, modelCalls: 1 } } },
  });
  const jsonl = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'wb-session-1', cwd: '/tmp/wb-proj' }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [
        { type: 'thinking', thinking: '需要检查目录' },
        { type: 'text', text: '稍等' },
      ] },
    }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [
        { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'ls -la', description: '列出文件' } },
        { type: 'tool_use', id: 'call-2', name: 'WebFetch', input: { url: 'https://example.com' } },
        { type: 'tool_use', id: 'call-3', name: 'Read', input: { file_path: '/tmp/a.txt' } },
      ] },
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [
        { type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: 'a.txt' }] },
        { type: 'tool_result', tool_use_id: 'call-2', content: '404', is_error: true },
      ] },
    }),
    JSON.stringify({
      type: 'system', subtype: 'usage_update',
      ...cost({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 10 }, 0.25),
    }),
    JSON.stringify({
      type: 'system', subtype: 'usage_update',
      ...cost({ inputTokens: 150, outputTokens: 40, cacheReadTokens: 600, cacheWriteTokens: 20 }, 0.5),
    }),
    JSON.stringify({ type: 'result', subtype: 'success', result: '  完成  ', ...cost(
      { inputTokens: 200, outputTokens: 60, cacheReadTokens: 800, cacheWriteTokens: 30 }, 0.75,
    ) }),
  ].join('\n');

  const meta = {
    runId: 'wb1', target: 'workbuddy', pid: 1, mode: 'work',
    workdir: '', status: 'completed', startedAt: 1000,
  };
  const parsed = parseWorkbuddyEvents(jsonl, meta);

  assert.equal(parsed.sessionId, 'wb-session-1');
  assert.equal(parsed.workdir, '/tmp/wb-proj');
  assert.equal(parsed.finalText, '完成');
  assert.equal(parsed.derivedStatus, 'completed');
  assert.deepEqual(parsed.timeline.map((item) => item.kind), [
    'thinking', 'command', 'web', 'file_op',
  ]);
  assert.equal(parsed.timeline[1].title, '列出文件');
  assert.equal(parsed.timeline[1].status, 'completed');
  assert.equal(parsed.timeline[1].output, 'a.txt');
  assert.equal(parsed.timeline[2].status, 'failed');
  assert.equal(parsed.timeline[2].output, '404');
  assert.equal(parsed.timeline[3].status, 'running');
  assert.equal(parsed.usage.inputTokens, 200);
  assert.equal(parsed.usage.cacheReadTokens, 800);
  assert.equal(parsed.usage.outputTokens, 60);
  assert.equal(parsed.usage.cacheWriteTokens, 30);
  assert.equal(parsed.usage.totalTokens, 1090);
  assert.equal(parsed.usage.credits, 0.75);
  assert.equal(parsed.usage.cacheHitRate, 80);
});

test('parseWorkbuddyEvents handles result errors, usage fallback and parseEventsByTarget routing', () => {
  const jsonl = [
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '中间回复' }] },
    }),
    JSON.stringify({
      type: 'result', subtype: 'error_during_execution',
      errors: ['boom', { message: 'nested' }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 5 },
    }),
  ].join('\n');
  const meta = {
    runId: 'wb2', target: 'workbuddy', pid: 1, mode: 'work',
    workdir: '/tmp/wb', status: 'completed', startedAt: 1000,
  };
  const parsed = parseWorkbuddyEvents(jsonl, meta);
  assert.equal(parsed.derivedStatus, 'failed');
  assert.equal(parsed.finalText, '中间回复');
  assert.deepEqual(parsed.timeline.filter((item) => item.kind === 'error').map((item) => item.detail), [
    'boom', '{\n  "message": "nested"\n}',
  ]);
  assert.equal(parsed.usage.totalTokens, 425);
  assert.equal(parsed.usage.cacheHitRate, 75);
  assert.equal(parsed.usage.credits, undefined);

  // Unknown credits (hasCredits: false) must remain undefined instead of 0 (free).
  const unknownCredits = parseWorkbuddyEvents(
    JSON.stringify({
      type: 'result', subtype: 'success', result: 'ok',
      _meta: { 'codebuddy.ai/sessionCost': { total: { credits: 0, hasCredits: false, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, modelCalls: 1 } } },
    }),
    meta,
  );
  assert.equal(unknownCredits.usage.credits, undefined);

  // Fallback result.usage where input_tokens includes cache_read_input_tokens must not double-count cacheReadTokens.
  const dedupFallback = parseWorkbuddyEvents(
    JSON.stringify({
      type: 'result', subtype: 'success', result: 'ok',
      usage: { input_tokens: 18963, output_tokens: 130, cache_read_input_tokens: 9216, cache_creation_input_tokens: 0 },
    }),
    meta,
  );
  assert.equal(dedupFallback.usage.inputTokens, 9747);
  assert.equal(dedupFallback.usage.cacheReadTokens, 9216);
  assert.equal(dedupFallback.usage.totalTokens, 19093);

  // turnUsage-only usage_update updates live token counts before sessionCost appears.
  const turnOnly = parseWorkbuddyEvents(
    JSON.stringify({
      type: 'system', subtype: 'usage_update',
      _meta: { 'codebuddy.ai/turnUsage': { total: { usage: { input_tokens: 6110, output_tokens: 33, cache_read_input_tokens: 110, cache_creation_input_tokens: 0 }, creditStatus: 'unknown' } } },
    }),
    meta,
  );
  assert.equal(turnOnly.usage.inputTokens, 6000);
  assert.equal(turnOnly.usage.outputTokens, 33);
  assert.equal(turnOnly.usage.totalTokens, 6143);
  assert.equal(turnOnly.usage.credits, undefined);
  assert.deepEqual(parseEventsByTarget('workbuddy', jsonl, meta), parsed);

  const failure = parseWorkbuddyEvents(JSON.stringify({ type: 'result', is_error: true, errors: ['fatal'] }), meta);
  assert.equal(failure.derivedStatus, 'failed');
  assert.equal(failure.timeline[0].detail, 'fatal');
});

test('runs-store isolates dsh and sol and safely aborts verified process', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ask-mon-store-'));
  try {
    const dshBase = join(root, 'dsh');
    const solBase = join(root, 'sol');
    const options = { antigravityDir: join(root, 'agy') };
    mkdirSync(join(dshBase, 'runs'), { recursive: true });
    mkdirSync(join(solBase, 'runs'), { recursive: true });

    mkdirSync(join(root, 'bin'), { recursive: true });
    const fakeDsh = join(root, 'bin', 'dsh');
    symlinkSync(process.execPath, fakeDsh);
    const child = spawn(fakeDsh, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
    });
    const childExit = once(child, 'exit');
    assert.ok(child.pid);

    const bogusChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)', '--', 'dsh'], {
      stdio: 'ignore',
    });
    const bogusExit = once(bogusChild, 'exit');
    assert.ok(bogusChild.pid);

    try {
      const startedAt = Date.now();
      try {
        execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart=']);
      } catch (error) {
        if (error.code !== 'EPERM') throw error;
        // Some macOS sandboxes disallow launching the system ps binary.
        // Supply its output for these two real child processes and verify the actual signal below.
        const processes = {
          [child.pid]: { 'comm=': fakeDsh, 'command=': fakeDsh + ' -e script' },
          [bogusChild.pid]: { 'comm=': process.execPath, 'command=': process.execPath + ' -e script -- dsh' },
        };
        const bin = join(root, 'bin');
        writeFileSync(join(bin, 'processes.json'), JSON.stringify({ startedAt, processes }));
        const stub = [
          '#!/usr/bin/env node',
          "const { startedAt, processes } = require('./processes.json');",
          'const [, , , pid, , field] = process.argv;',
          'const info = processes[pid];',
          'if (!info) process.exit(1);',
          'console.log(info[field] ?? new Date(startedAt).toUTCString());',
          '',
        ].join('\n');
        writeFileSync(join(bin, 'ps'), stub, { mode: 0o700 });
        const previousPath = process.env.PATH;
        process.env.PATH = bin + ':' + (previousPath ?? '');
        t.after(() => {
          if (previousPath === undefined) delete process.env.PATH;
          else process.env.PATH = previousPath;
        });
      }
      writeFileSync(
        join(dshBase, 'runs', 'run-dsh-1.meta.json'),
        JSON.stringify({
          runId: 'run-dsh-1',
          target: 'dsh',
          pid: child.pid,
          mode: 'work',
          workdir: root,
          model: 'deepseek-v4.1-flash',
          status: 'running',
          startedAt,
        }),
      );
      writeFileSync(join(dshBase, 'runs', 'run-dsh-1.events.jsonl'), '');

      writeFileSync(
        join(dshBase, 'runs', 'bogus-cmd.meta.json'),
        JSON.stringify({
          runId: 'bogus-cmd',
          target: 'dsh',
          pid: bogusChild.pid,
          mode: 'work',
          workdir: root,
          status: 'running',
          startedAt: Date.now(),
        }),
      );
      writeFileSync(join(dshBase, 'runs', 'bogus-cmd.events.jsonl'), '');

      writeFileSync(
        join(solBase, 'runs', 'run-sol-1.meta.json'),
        JSON.stringify({
          runId: 'run-sol-1',
          target: 'codex',
          pid: 999999,
          mode: 'review',
          workdir: root,
          model: 'gpt-6.2-sol',
          status: 'completed',
          startedAt: Date.now() - 1000,
          endedAt: Date.now(),
        }),
      );
      writeFileSync(join(solBase, 'runs', 'run-sol-1.events.jsonl'), '');

      symlinkSync(
        join(solBase, 'runs', 'run-sol-1.meta.json'),
        join(dshBase, 'runs', 'link-escape.meta.json'),
      );

      const dshRuns = listRuns('dsh', dshBase, 30, options);
      const solRuns = listRuns('codex', solBase, 30, options);
      assert.equal(dshRuns.length, 2);
      assert.equal(dshRuns.some((r) => r.runId === 'link-escape'), false);
      assert.equal(solRuns.length, 1);
      assert.equal(solRuns[0].runId, 'run-sol-1');

      const badAbort = await abortRun('dsh', '../evil', dshBase);
      assert.equal(badAbort.ok, false);

      const bogusAbort = await abortRun('dsh', 'bogus-cmd', dshBase);
      assert.equal(bogusAbort.ok, false);

      writeFileSync(
        join(dshBase, 'runs', 'stale-pid.meta.json'),
        JSON.stringify({
          runId: 'stale-pid',
          target: 'dsh',
          pid: child.pid,
          mode: 'work',
          workdir: root,
          status: 'running',
          startedAt: Date.now() - 120_000,
          eventsPath: join(solBase, 'runs', 'run-sol-1.events.jsonl'),
          outPath: join(solBase, 'secret.md'),
        }),
      );
      writeFileSync(join(dshBase, 'runs', 'stale-pid.events.jsonl'), '');
      writeFileSync(join(solBase, 'secret.md'), 'SOL_SECRET');
      const staleAbort = await abortRun('dsh', 'stale-pid', dshBase);
      assert.equal(staleAbort.ok, false);

      const isolatedDetail = await getRunDetail('dsh', 'stale-pid', dshBase, options);
      assert.equal(isolatedDetail?.finalText, '');

      const goodAbort = await abortRun('dsh', 'run-dsh-1', dshBase);
      assert.equal(goodAbort.ok, true, goodAbort.message);
      assert.deepEqual(await childExit, [null, 'SIGTERM']);

      const detail = await getRunDetail('dsh', 'run-dsh-1', dshBase, options);
      assert.equal(detail?.summary.status, 'aborted');
      assert.equal(detail?.prompt, undefined);

      writeFileSync(
        join(solBase, 'runs', 'run-sol-prompt.meta.json'),
        JSON.stringify({
          runId: 'run-sol-prompt',
          target: 'codex',
          pid: 999998,
          mode: 'work',
          workdir: root,
          model: 'gpt-6.2-sol',
          status: 'completed',
          startedAt: Date.now() - 500,
          endedAt: Date.now(),
          prompt: '  修复单价同步并验证草稿边界  ',
        }),
      );
      writeFileSync(join(solBase, 'runs', 'run-sol-prompt.events.jsonl'), '');
      const promptDetail = await getRunDetail('codex', 'run-sol-prompt', solBase, options);
      assert.equal(promptDetail?.prompt, '修复单价同步并验证草稿边界');
    } finally {
      try { child.kill('SIGKILL'); } catch {}
      try { bogusChild.kill('SIGKILL'); } catch {}
      await Promise.all([childExit, bogusExit]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectWorkdirDiff ignores poisoned GIT_DIR and diffs tracked + untracked files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-mon-diff-'));
  const repo = join(root, 'repo');
  const nonGit = join(root, 'plain');
  mkdirSync(repo);
  mkdirSync(nonGit);

  execFileSync('git', ['init'], { cwd: repo });
  writeFileSync(join(repo, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo });

  writeFileSync(join(repo, 'a.txt'), 'v1\nv2\n');
  writeFileSync(join(repo, 'new.txt'), 'hello\n');

  const outsideSecret = join(root, 'outside.txt');
  writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE\n');
  symlinkSync(outsideSecret, join(repo, 'escape-link.txt'));

  const prevGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = join(repo, '.git');
  try {
    const nonGitRes = await collectWorkdirDiff(nonGit);
    assert.equal(nonGitRes.isGitRepo, false);

    const repoRes = await collectWorkdirDiff(repo);
    assert.equal(repoRes.isGitRepo, true);
    assert.equal(repoRes.totalFiles, 3);
    assert.ok(repoRes.files.some((f) => f.path === 'a.txt' && f.patch.includes('+v2')));
    assert.ok(repoRes.files.some((f) => f.path === 'new.txt' && f.patch.includes('+hello')));
    const linkEntry = repoRes.files.find((f) => f.path === 'escape-link.txt');
    assert.ok(linkEntry && !linkEntry.patch.includes('TOP_SECRET_OUTSIDE'));
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('fitPayloadUnderLimit caps large CJK timeline + diff under 1 MiB', () => {
  const bigChunk = '汉'.repeat(6000);
  const timeline = Array.from({ length: 60 }, (_, i) => ({
    id: `c-${i}`,
    kind: 'command',
    title: `cmd ${i}`,
    detail: bigChunk,
    output: bigChunk,
    status: 'completed',
  }));
  const capped = fitPayloadUnderLimit({
    target: 'dsh',
    runs: [],
    windows: [],
    activeWindowId: ALL_WINDOWS_ID,
    detail: {
      summary: {
        runId: 'big-run',
        target: 'dsh',
        pid: 1,
        mode: 'work',
        workdir: '/tmp',
        provider: 'workbuddy',
        model: 'deepseek-v4.1-flash',
        sessionId: 's1',
        status: 'completed',
        startedAt: 1,
        endedAt: 2,
        elapsedMs: 1,
        stepCount: 60,
        currentStepLabel: '已完成',
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cacheHitRate: null, steps: 0 },
      },
      timeline,
      prompt: bigChunk,
      finalText: bigChunk,
      diff: { isGitRepo: true, files: [], totalFiles: 0, truncated: false },
    },
  });
  const byteLen = Buffer.byteLength(JSON.stringify(capped), 'utf8');
  assert.ok(byteLen <= 750 * 1024, `Payload too large: ${byteLen}`);
  assert.equal(capped.detail?.prompt, bigChunk);

  const tightCapped = fitPayloadUnderLimit(
    {
      target: 'dsh',
      runs: [],
      windows: [],
      activeWindowId: ALL_WINDOWS_ID,
      detail: {
        summary: capped.detail.summary,
        timeline: [],
        prompt: bigChunk,
        finalText: bigChunk,
        diff: { isGitRepo: true, files: [], totalFiles: 0, truncated: false },
      },
    },
    18000,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(tightCapped), 'utf8') <= 18000);
  assert.ok((tightCapped.detail?.prompt?.length ?? 0) <= 2100);

  const hugeRuns = Array.from({ length: 30 }, (_, i) => ({
    runId: `r-${i}`,
    target: 'dsh',
    pid: i + 1,
    mode: 'work',
    workdir: '/tmp/' + '目录'.repeat(100),
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    sessionId: 's-' + i,
    status: 'completed',
    startedAt: 1,
    endedAt: 2,
    elapsedMs: 1,
    stepCount: 1,
    currentStepLabel: '状态'.repeat(100),
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cacheHitRate: null, steps: 0 },
  }));
  const cappedList = fitPayloadUnderLimit({ target: 'dsh', runs: hugeRuns, windows: [], activeWindowId: ALL_WINDOWS_ID }, 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(cappedList), 'utf8') <= 4096);
});

test('window snapshots isolate root and nested runs and fall back only in all-windows mode', async (t) => {
  const options = windowFixture(t);
  const initial = await getMonitorSnapshot('codex', options);
  assert.equal(initial.activeWindowId, 'A');
  assert.deepEqual(initial.windows.map((w) => [w.conversationId, w.runCount, w.isActive]), [
    ['A', 1, true], ['B', 1, false], ['C', 0, false],
  ]);
  const [a] = listRuns('codex', options.baseDir, 30, { ...options, windowId: ' nested-A ' });
  assert.equal(a.runId, 'a');
  assert.equal(a.rootConversationId, 'A');
  assert.equal(a.conversationId, 'nested-A');
  assert.equal(a.fromSubagent, true);
  assert.equal(initial.detail.summary.runId, 'a');

  const b = await getMonitorSnapshot('codex', { ...options, windowId: 'B' });
  assert.deepEqual(b.runs.map((run) => run.runId), ['b']);
  assert.equal(b.detail.summary.fromSubagent, false);
  assert.equal(await getRunDetail('codex', 'b', options.baseDir, { ...options, windowId: 'A' }), null);
  const c = await getMonitorSnapshot('codex', { ...options, windowId: 'C' });
  assert.deepEqual(c.runs, []);
  assert.equal(c.detail, null);

  const all = await getMonitorSnapshot('codex', { ...options, windowId: ALL_WINDOWS_ID });
  assert.deepEqual(all.runs.map((run) => run.runId), ['external', 'b', 'a']);
  assert.equal(all.detail.summary.rootConversationId, undefined);
  assert.equal(all.detail.summary.fromSubagent, undefined);

  writeRun(options.baseDir, 'older-running', {
    agyConversationId: 'A', startedAt: STARTED_AT - 1000, status: 'running', pid: process.pid,
  });
  const latest = await getMonitorSnapshot('codex', { ...options, windowId: 'A', limit: 1 });
  assert.deepEqual(latest.runs.map((run) => run.runId), ['a']);
  assert.equal(latest.detail.summary.runId, 'a');
  assert.equal(latest.windows.find((w) => w.conversationId === 'A').runCount, 2);
});

test('window list caps recent roots, retains an older requested window and handles parent cycles', async (t) => {
  const options = fixture(t);
  const addConversation = createConversationDb(t, options.antigravityDir);
  for (let i = 0; i < 44; i++) addConversation('root-' + i, { modified: STARTED_AT + i });
  addConversation('cycle-b', { parent: 'cycle-a' });
  addConversation('cycle-a', { parent: 'cycle-b' });
  writeRun(options.baseDir, 'unknown-root', { agyConversationId: 'missing-db' });
  writeRun(options.baseDir, 'old', { agyConversationId: 'root-1' });
  writeRun(options.baseDir, 'cycle', { agyConversationId: 'cycle-b' });

  const initial = await getMonitorSnapshot('codex', options);
  assert.equal(initial.activeWindowId, 'root-43');
  assert.equal(initial.windows.length, 40);
  assert.ok(initial.windows.some((w) => w.conversationId === 'root-1' && w.runCount === 1));
  assert.ok(initial.windows.some((w) => w.conversationId === 'missing-db' && w.runCount === 1));
  const old = await getMonitorSnapshot('codex', { ...options, windowId: 'root-0' });
  assert.equal(old.windows.length, 40);
  assert.ok(old.windows.some((w) => w.conversationId === 'root-0'));
  const cycle = await getMonitorSnapshot('codex', { ...options, windowId: 'cycle-b' });
  assert.equal(cycle.activeWindowId, 'cycle-a');
  assert.equal(cycle.detail.summary.runId, 'cycle');
});

test('historical attribution trusts command output and refreshes its transcript cache', async (t) => {
  const options = fixture(t);
  const { root, antigravityDir, baseDir } = options;
  const addConversation = createConversationDb(t, antigravityDir);
  addConversation('A');
  addConversation('sub', { parent: 'A' });
  const logs = join(root, "logs with 'spaces'");
  mkdirSync(logs);
  const alias = join(root, 'alias');
  symlinkSync(logs, alias);
  const realLog = join(logs, 'old.log');
  // The log need not exist when the parent resolves through a symlink.
  writeRun(baseDir, 'old', { logPath: join(alias, 'old.log') });
  const rejected = ['backup', 'source', 'user', 'heredoc', 'preview', 'running', 'running-generic', 'quoted-report', 'planner', 'checkpoint', 'error'];
  const line = (name) => '过程日志: ' + join(logs, name + '.log');
  for (const name of rejected) writeRun(baseDir, name, { logPath: join(logs, name + '.log') });
  const paired = 'Command exited with code 0.\r\n\r\nCommand output:\r\n';
  const transcript = writeTranscript(antigravityDir, 'sub',
    '{invalid-json',
    { type: 'USER_INPUT', content: line('user') },
    { type: 'PLANNER_RESPONSE', content: paired + line('planner') },
    { type: 'CHECKPOINT', content: paired + line('checkpoint') },
    { type: 'ERROR_MESSAGE', content: paired + line('error') },
    { type: 'GENERIC', content: paired + line('backup') + '.bak' },
    { type: 'GENERIC', content: 'Showing lines 1-10 of 40\r\n' + paired + line('source') },
    { type: 'GENERIC', content: "cat <<'EOF'\nCommand output:\n" + line('heredoc') + '\nEOF' },
    { type: 'GENERIC', content: 'Command output:\n' + line('preview') + '\n' + paired + 'Codex 运行失败, 日志: ' + realLog + ' \t\r\n----- GPT 的汇报 -----\r\n' + paired + line('quoted-report') + '\r\n' },
    { type: 'GENERIC', content: 'Background command is still running\n' + paired + line('running-generic') },
    { type: 'SYSTEM_MESSAGE', content: 'Background command is still running\n' + paired + line('running') },
  );
  const a = await getMonitorSnapshot('codex', { ...options, windowId: 'A' });
  assert.deepEqual(a.runs.map((run) => run.runId), ['old']);
  assert.equal(a.detail.summary.conversationId, 'sub');
  assert.equal(a.detail.summary.fromSubagent, true);

  writeTranscript(antigravityDir, 'sub', { type: 'SYSTEM_MESSAGE', content: line('running') });
  const updated = listRuns('codex', baseDir, 30, { ...options, windowId: 'A' });
  assert.deepEqual(updated.map((run) => run.runId), ['running']);
  rmSync(transcript);
  assert.deepEqual(listRuns('codex', baseDir, 30, { ...options, windowId: 'A' }), []);
});

test('historical log ties use transcript activity range, distance and conversation ID', async (t) => {
  const options = fixture(t);
  const logPath = join(options.root, 'shared.log');
  writeRun(options.baseDir, 'shared', { logPath });
  const entry = (ms) => ({
    type: 'GENERIC', content: 'Command output:\n过程日志: ' + logPath, created_at: new Date(ms).toISOString(),
  });
  writeTranscript(options.antigravityDir, 'A-old', entry(STARTED_AT - 301_000));
  writeTranscript(options.antigravityDir, 'B-wide', entry(STARTED_AT - 900_000), entry(STARTED_AT + 900_000));
  const all = () => getMonitorSnapshot('codex', { ...options, windowId: ALL_WINDOWS_ID });
  assert.equal((await all()).detail.summary.conversationId, 'B-wide');
  writeTranscript(options.antigravityDir, 'Z-close', entry(STARTED_AT + 10));
  assert.equal((await all()).detail.summary.conversationId, 'Z-close');
  writeTranscript(options.antigravityDir, 'C-close', entry(STARTED_AT + 10));
  assert.equal((await all()).detail.summary.conversationId, 'C-close');
});

test('SQLite snapshots see uncheckpointed WAL changes, leave the source untouched and clean up', async (t) => {
  const options = fixture(t);
  const { root, antigravityDir } = options;
  const snapshotsDir = join(root, 'tmp');
  mkdirSync(snapshotsDir);
  const addConversation = createConversationDb(t, antigravityDir, { wal: true });
  addConversation('sqlite', { title: 'SQLite WAL 标题', active: true });
  const before = () => readdirSync(antigravityDir).filter((name) => name.startsWith('conversation_summaries.db')).sort().map((name) => {
    const path = join(antigravityDir, name);
    return [name, statSync(path).mtimeMs, readFileSync(path)];
  });
  const source = before();
  assert.deepEqual(source.map(([name]) => name), ['conversation_summaries.db', 'conversation_summaries.db-shm', 'conversation_summaries.db-wal']);
  assert.ok(source[2][2].length > 32);
  const previousTmpDir = process.env.TMPDIR;
  const previousAgyDir = process.env.AGY_DATA_DIR;
  process.env.TMPDIR = snapshotsDir;
  process.env.AGY_DATA_DIR = antigravityDir;
  try {
    assert.equal(defaultAntigravityDir(), antigravityDir);
    const view = await getMonitorSnapshot('codex', { baseDir: options.baseDir });
    assert.equal(view.activeWindowId, 'sqlite');
    assert.equal(view.windows[0].title, 'SQLite WAL 标题');
    assert.deepEqual(before(), source);
    assert.deepEqual(readdirSync(snapshotsDir), []);

    process.env.TMPDIR = antigravityDir;
    const protectedDir = await getMonitorSnapshot('codex', options);
    assert.equal(protectedDir.activeWindowId, ALL_WINDOWS_ID);
    assert.deepEqual(readdirSync(antigravityDir).sort(), source.map(([name]) => name));
    assert.deepEqual(before(), source);
    process.env.TMPDIR = snapshotsDir;

    const fallbackDir = join(root, 'fallback');
    const title = '界'.repeat(60);
    writeTranscript(fallbackDir, 'fallback', {
      type: 'USER_INPUT', content: 'Wrapper\n<USER_REQUEST>\n\n /dispatch ' + title + 'extra\nsecond line</USER_REQUEST>',
    }, { type: 'USER_INPUT', content: 'later title' });
    for (const invalidDb of [undefined, 'not a SQLite file', 'wrong schema']) {
      const dbPath = join(fallbackDir, 'conversation_summaries.db');
      if (invalidDb === 'not a SQLite file') writeFileSync(dbPath, invalidDb);
      if (invalidDb === 'wrong schema') {
        rmSync(dbPath);
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT)');
        db.close();
      }
      const fallback = await getMonitorSnapshot('codex', { ...options, antigravityDir: fallbackDir });
      assert.equal(fallback.activeWindowId, 'fallback');
      assert.equal(fallback.windows[0].title, title);
      assert.deepEqual(readdirSync(snapshotsDir), []);
    }
    const empty = await getMonitorSnapshot('codex', { ...options, antigravityDir: join(root, 'missing') });
    assert.equal(empty.activeWindowId, ALL_WINDOWS_ID);
  } finally {
    if (previousTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpDir;
    if (previousAgyDir === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = previousAgyDir;
  }
});

test('run detail prefers metadata and recovers only nearby target command prompts', async (t) => {
  const options = fixture(t);
  const { baseDir, antigravityDir } = options;
  const command = (id, startedAt, CommandLine) => writeTranscript(antigravityDir, id, {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(startedAt).toISOString(),
    tool_calls: [
      { name: 'read_file', args: { CommandLine: 'ask-codex /tmp "ignored"' } },
      { name: 'run_command', args: { CommandLine } },
    ],
  });
  writeRun(baseDir, 'fresh', { agyConversationId: 'codex', prompt: '  原始提示词\n继续  ' });
  writeRun(baseDir, 'old', { agyConversationId: 'codex', prompt: '   ' });
  const codexCall = (offset, commandLine) => ({
    type: 'PLANNER_RESPONSE',
    created_at: new Date(STARTED_AT + offset).toISOString(),
    tool_calls: [{ name: 'run_command', args: { CommandLine: commandLine } }],
  });
  writeTranscript(antigravityDir, 'codex',
    codexCall(2_000, "ask-codex /tmp 'farther'"),
    codexCall(0, "ask-dsh /tmp 'wrong target'"),
    codexCall(-1000, "cd /tmp && \"/path with spaces/ask-codex\" '/work dir' \"fix \\\"quote\\\"\n第二行\""),
  );
  writeRun(baseDir, 'dsh', { target: 'dsh', agyRootConversationId: 'dsh' });
  command('dsh', STARTED_AT - 180_000, "ask-dsh /tmp 'it'\\''s'\\ ready\\ now");
  for (const [id, at, cmd] of [
    ['late', STARTED_AT + 180_001, "ask-codex /tmp 'too late'"],
    ['flag', STARTED_AT, 'ask-codex /tmp --flag'],
    ['directory', STARTED_AT, "ask-codex --review '/tmp/dir with spaces'"],
    ['echo', STARTED_AT, "echo ask-codex /tmp 'not a call'"],
  ]) {
    writeRun(baseDir, id, { agyConversationId: id });
    command(id, at, cmd);
    const detail = await getRunDetail('codex', id, baseDir, options);
    assert.equal(detail.prompt, undefined);
    assert.equal(detail.promptSource, undefined);
  }
  const fresh = await getRunDetail('codex', 'fresh', baseDir, options);
  assert.equal(fresh.prompt, '原始提示词\n继续');
  assert.equal(fresh.promptSource, 'meta');
  const old = await getRunDetail('codex', 'old', baseDir, options);
  assert.equal(old.prompt, 'fix "quote"\n第二行');
  assert.equal(old.promptSource, 'transcript');
  const dsh = await getRunDetail('dsh', 'dsh', baseDir, options);
  assert.equal(dsh.prompt, "it's ready now");
  assert.equal(dsh.promptSource, 'transcript');

  // Same window with two different directories/modes must not cross-recover prompts.
  writeRun(baseDir, 'alpha-work', { agyConversationId: 'multi', mode: 'work', workdir: '/alpha', startedAt: STARTED_AT });
  writeTranscript(antigravityDir, 'multi',
    codexCall(100, "ask-codex --review /beta 'beta review prompt'"),
    codexCall(-2000, "ask-codex /alpha 'alpha work prompt'"),
  );
  const alphaDetail = await getRunDetail('codex', 'alpha-work', baseDir, options);
  assert.equal(alphaDetail.prompt, 'alpha work prompt');
  assert.equal(alphaDetail.promptSource, 'transcript');
});

test('payload limits preserve the selected window, first fifteen windows and prompt provenance', async (t) => {
  const options = windowFixture(t);
  const view = await getMonitorSnapshot('codex', { ...options, explicitWindow: true });
  const windows = Array.from({ length: 42 }, (_, i) => ({
    conversationId: 'root-' + i, title: '窗口'.repeat(7000), isActive: i === 35, lastModifiedMs: 42 - i, runCount: i,
  }));
  const activeWindowId = 'root-35';
  const prompt = '完整提示词😀\n'.repeat(100);
  const detail = { ...view.detail, prompt, promptSource: 'transcript', finalText: '报告'.repeat(10_000) };
  const payload = { ...view, windows, activeWindowId, detail };
  const keptIds = [...windows.slice(0, 15).map((window) => window.conversationId), activeWindowId];

  const capped = fitPayloadUnderLimit(payload, 9000);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= 9000);
  assert.equal(capped.activeWindowId, activeWindowId);
  assert.equal(capped.explicitWindow, true);
  assert.deepEqual(capped.windows.map((window) => window.conversationId), keptIds);
  assert.equal(capped.detail.prompt, prompt);
  assert.equal(capped.detail.promptSource, 'transcript');

  const oversizedPrompt = { ...payload, detail: { ...detail, prompt: '提示😀'.repeat(100_000) } };
  const tight = fitPayloadUnderLimit(oversizedPrompt, 5000);
  assert.ok(Buffer.byteLength(JSON.stringify(tight), 'utf8') <= 5000);
  assert.deepEqual(tight.windows.map((window) => window.conversationId), keptIds);
  assert.ok(tight.detail.prompt.startsWith('提示😀'));
  assert.ok(tight.detail.prompt.includes('已截断'));
  assert.equal(tight.detail.promptSource, 'transcript');
  assert.equal(payload.windows[0].title.length, 14_000);
});

const defaultConfigs = {
  codex: { workModel: 'gpt-6.2-sol', reviewModel: 'gpt-6.2-astra', effort: 'high' },
  dsh: {
    workModel: 'deepseek-v4.1-flash',
    reviewModel: 'deepseek-v4-pro',
    provider: '',
    workProvider: '',
    reviewProvider: '',
    effort: '',
    workEffort: '',
    reviewEffort: '',
  },
  workbuddy: { workModel: 'hy4flash-free', reviewModel: 'hy4flash-free', effort: 'high' },
};

for (const target of ['codex', 'dsh']) {
  test(`config-store saves, reads, and resets ${target} configuration`, (t) => {
    const { root } = fixture(t);
    const baseDir = join(root, 'monitor');
    const clientHomeDir = join(root, 'client');
    const configPath = join(baseDir, 'config.json');
    const defaults = defaultConfigs[target];
    const input = {
      workModel: '  test/work-v1:fast  ',
      reviewModel: '\ttest/review_v2\n',
      ...(target === 'codex' ? { effort: 'xhigh' } : { provider: 'test/provider' }),
    };
    const config = {
      ...input,
      workModel: 'test/work-v1:fast',
      reviewModel: 'test/review_v2',
      ...(target === 'dsh'
        ? {
          workProvider: input.provider,
          reviewProvider: input.provider,
          effort: '',
          workEffort: '',
          reviewEffort: '',
        }
        : {}),
    };
    const initial = getConfigPayload(target, baseDir, clientHomeDir);
    assert.deepEqual(initial.defaults, defaults);
    assert.deepEqual(initial.config, defaults);
    assert.equal(initial.target, target);
    assert.equal(initial.configPath, configPath);
    assert.deepEqual(resetConfig(target, baseDir, clientHomeDir), initial);
    assert.throws(() => lstatSync(baseDir), { code: 'ENOENT' });

    assert.deepEqual(saveConfig(target, input, baseDir, clientHomeDir), { ...initial, config });
    assert.equal(statSync(baseDir).mode & 0o777, 0o700);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.equal(readFileSync(configPath, 'utf8'), JSON.stringify(config, null, 2) + '\n');
    assert.deepEqual(loadConfig(target, baseDir), config);

    const originalInode = statSync(configPath).ino;
    const nextConfig = {
      ...config,
      workModel: 'x'.repeat(120),
      ...(target === 'dsh' ? { provider: '', workProvider: '' } : {}),
    };
    saveConfig(target, nextConfig, baseDir, clientHomeDir);
    assert.notEqual(statSync(configPath).ino, originalInode);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.deepEqual(loadConfig(target, baseDir), nextConfig);
    assert.deepEqual(readdirSync(baseDir), ['config.json']);

    assert.deepEqual(resetConfig(target, baseDir, clientHomeDir), initial);
    assert.throws(() => lstatSync(configPath), { code: 'ENOENT' });
    assert.deepEqual(loadConfig(target, baseDir), defaults);
  });

  test(`config-store falls back safely for invalid ${target} config files and fields`, (t) => {
    const { root, baseDir } = fixture(t);
    const configPath = join(baseDir, 'config.json');
    const defaults = defaultConfigs[target];
    const mixed = {
      workModel: 'valid/work', reviewModel: 'bad;review',
      ...(target === 'codex' || target === 'workbuddy' ? { effort: 'ultra' } : { provider: 'bad\nprovider' }),
    };
    writeFileSync(configPath, JSON.stringify(mixed));
    assert.deepEqual(loadConfig(target, baseDir), {
      ...defaults,
      workModel: mixed.workModel,
      ...(target === 'workbuddy' ? { effort: 'high' } : {}),
    });
    const json = JSON.stringify(mixed);
    const maxSize = json.padEnd(32768);
    writeFileSync(configPath, maxSize);
    assert.equal(loadConfig(target, baseDir).workModel, mixed.workModel);
    for (const raw of ['{broken', 'null', JSON.stringify({ ...mixed, padding: '界'.repeat(11000) })]) {
      writeFileSync(configPath, raw);
      assert.deepEqual(loadConfig(target, baseDir), defaults);
      assert.equal(readFileSync(configPath, 'utf8'), raw);
    }

    rmSync(configPath);
    mkdirSync(configPath);
    assert.deepEqual(loadConfig(target, baseDir), defaults);
    assert.throws(() => resetConfig(target, baseDir, join(root, 'client')), /普通文件/);
    assert.ok(statSync(configPath).isDirectory());
    assert.throws(() => saveConfig(target, defaults, baseDir, join(root, 'client')), /普通文件/);
    assert.deepEqual(readdirSync(baseDir).sort(), ['config.json', 'runs']);
  });
}

test('config-store saves, reads and resets workbuddy configuration', (t) => {
  const { root } = fixture(t);
  const baseDir = join(root, 'workbuddy-monitor');
  const clientHomeDir = join(root, 'client');
  const configPath = join(baseDir, 'config.json');
  const defaults = defaultConfigs.workbuddy;
  const initial = getConfigPayload('workbuddy', baseDir, clientHomeDir);
  assert.deepEqual(initial.defaults, defaults);
  assert.deepEqual(initial.config, defaults);
  assert.equal(initial.target, 'workbuddy');
  assert.equal(initial.configPath, configPath);
  assert.deepEqual(initial.workbuddyModels[0], { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00 credits' });

  const input = { workModel: '  work/model  ', reviewModel: '\treview/model\n', effort: 'minimal' };
  const config = { workModel: 'work/model', reviewModel: 'review/model', effort: 'minimal' };
  assert.deepEqual(saveConfig('workbuddy', input, baseDir, clientHomeDir).config, config);
  assert.deepEqual(loadConfig('workbuddy', baseDir), config);
  assert.equal(readFileSync(configPath, 'utf8'), JSON.stringify(config, null, 2) + '\n');

  writeFileSync(configPath, JSON.stringify({ ...config, effort: 'ultra' }));
  assert.deepEqual(loadConfig('workbuddy', baseDir), { ...config, effort: 'high' });
  assert.deepEqual(resetConfig('workbuddy', baseDir, clientHomeDir), initial);
  assert.deepEqual(loadConfig('workbuddy', baseDir), defaults);
  assert.throws(() => saveConfig('workbuddy', { ...defaults, effort: 'ultra' }, baseDir, clientHomeDir), /推理强度/);
  assert.throws(() => saveConfig('workbuddy', { ...defaults, workModel: 'bad;model' }, baseDir, clientHomeDir), /工作模型/);
  assert.throws(() => saveConfig('workbuddy', { ...defaults, reviewModel: '' }, baseDir, clientHomeDir), /审查模型/);
});

test('config-store discovers WorkBuddy models from local_storage and filters non-chat models', (t) => {
  const { root, baseDir } = fixture(t);
  const clientHomeDir = join(root, 'codebuddy');
  const storage = join(clientHomeDir, 'local_storage');
  mkdirSync(storage, { recursive: true });
  writeFileSync(join(storage, 'entry_models.info'), JSON.stringify({ data: [
    { models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00 credits' },
      { id: 'custom-model', name: 'Custom', credits: 'x1.20 credits', vendor: 'tencent' },
      { id: 'image-model', name: 'Image' },
      { id: 'video-model', name: 'Video' },
      { id: 'bad;id', name: 'Bad' },
    ] },
  ] }));
  writeFileSync(join(storage, 'entry_token_auth.info'), JSON.stringify({ data: [
    { models: [{ id: 'secret-model', name: 'Secret', credits: 'x0.01 credits' }] },
  ] }));
  writeFileSync(join(storage, 'entry_broken.info'), '{broken');
  writeFileSync(join(storage, 'entry_huge.info'), 'x'.repeat(1024 * 1024 + 1));
  writeRun(baseDir, 'a-workbuddy', { target: 'workbuddy', model: 'history/wb' });
  writeRun(baseDir, 'b-codex', { target: 'codex', model: 'history/codex' });

  const result = discoverSuggestions('workbuddy', baseDir, clientHomeDir);
  assert.deepEqual(result.workbuddyModels, [
    { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00 credits' },
    { id: 'custom-model', name: 'Custom', credits: 'x1.20 credits' },
    { id: 'history/wb', name: 'history/wb' },
  ]);
  assert.deepEqual(result.suggestedModels, ['hy4flash-free', 'custom-model', 'history/wb']);
  assert.deepEqual(readdirSync(storage).sort(), [
    'entry_broken.info', 'entry_huge.info', 'entry_models.info', 'entry_token_auth.info',
  ]);

  const fallback = discoverSuggestions('workbuddy', join(root, 'empty'), join(root, 'missing-client'));
  assert.equal(fallback.workbuddyModels[0].id, 'hy4flash-free');
  assert.equal(fallback.workbuddyModels.length, 8);
});

test('config-store protects CodeBuddy and WorkBuddy native dirs from writes', (t) => {
  const { root, baseDir } = fixture(t);
  const clientHomeDir = join(root, 'codebuddy');
  const previous = process.env.ASK_WORKBUDDY_HOME;
  process.env.ASK_WORKBUDDY_HOME = join(root, 'custom-home');
  try {
    assert.equal(defaultBaseDir('workbuddy'), join(root, 'custom-home'));
  } finally {
    if (previous === undefined) delete process.env.ASK_WORKBUDDY_HOME;
    else process.env.ASK_WORKBUDDY_HOME = previous;
  }

  for (const dir of [clientHomeDir]) {
    assert.throws(() => saveConfig('workbuddy', defaultConfigs.workbuddy, dir, clientHomeDir), /受保护/);
    assert.throws(() => resetConfig('workbuddy', dir, clientHomeDir), /受保护/);
  }
  assert.deepEqual(saveConfig('workbuddy', defaultConfigs.workbuddy, baseDir, clientHomeDir).config, defaultConfigs.workbuddy);
  assert.equal(existsSync(join(homedir(), '.codebuddy', 'config.json')), false);
});

test('config-store rejects values outside the Bash whitelists', (t) => {
  const { root } = fixture(t);
  const baseDir = join(root, 'monitor');
  const clientHomeDir = join(root, 'client');
  for (const invalid of ['has space', 'bad;arg', 'two\nlines', 'bad`command`', '/leading', 'a'.repeat(121)]) {
    for (const target of ['codex', 'dsh', 'workbuddy']) {
      const defaults = defaultConfigs[target];
      assert.throws(() => saveConfig(target, { ...defaults, workModel: invalid }, baseDir, clientHomeDir), /工作模型/);
      assert.throws(() => saveConfig(target, { ...defaults, reviewModel: invalid }, baseDir, clientHomeDir), /审查模型/);
    }
    assert.throws(() => saveConfig('dsh', { ...defaultConfigs.dsh, provider: invalid }, baseDir, clientHomeDir), /服务商/);
  }
  assert.throws(() => saveConfig('codex', { ...defaultConfigs.codex, workModel: ' \t' }, baseDir, clientHomeDir), /工作模型/);
  assert.throws(() => saveConfig('dsh', { ...defaultConfigs.dsh, provider: '  ' }, baseDir, clientHomeDir), /服务商/);
  for (const effort of ['ultra', 'High', 'high\n', undefined]) {
    assert.throws(() => saveConfig('codex', { ...defaultConfigs.codex, effort }, baseDir, clientHomeDir), /推理强度/);
  }
  assert.throws(() => lstatSync(baseDir), { code: 'ENOENT' });
});

test('DSH config stores independent providers and reads legacy and partially invalid configs', (t) => {
  const { root, baseDir } = fixture(t);
  const clientHomeDir = join(root, 'client');
  const configPath = join(baseDir, 'config.json');
  const models = { workModel: 'work/model', reviewModel: 'review/model' };
  const emptyEfforts = { effort: '', workEffort: '', reviewEffort: '' };
  const input = { ...models, provider: 'legacy', workProvider: 'workbuddy-global', reviewProvider: 'deepseek-official' };
  const config = { ...input, provider: input.workProvider, ...emptyEfforts };
  assert.deepEqual(saveConfig('dsh', input, baseDir, clientHomeDir).config, config);
  assert.deepEqual(loadConfig('dsh', baseDir), config);

  for (const [field, message] of [['workProvider', /工作服务商/], ['reviewProvider', /审查服务商/]]) {
    for (const invalid of ['bad provider', 'a'.repeat(121), null, 42]) {
      assert.throws(() => saveConfig('dsh', { ...input, [field]: invalid }, baseDir, clientHomeDir), message);
    }
  }
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), config);

  const legacy = { ...models, provider: 'legacy' };
  writeFileSync(configPath, JSON.stringify(legacy));
  assert.deepEqual(loadConfig('dsh', baseDir), { ...legacy, workProvider: 'legacy', reviewProvider: 'legacy', ...emptyEfforts });
  assert.deepEqual(saveConfig('dsh', { ...legacy, workProvider: '' }, baseDir, clientHomeDir).config, {
    ...models, provider: '', workProvider: '', reviewProvider: 'legacy', ...emptyEfforts,
  });

  writeFileSync(configPath, JSON.stringify({ ...legacy, workProvider: 'bad provider', reviewProvider: 'valid-review' }));
  assert.deepEqual(loadConfig('dsh', baseDir), { ...models, provider: '', workProvider: '', reviewProvider: 'valid-review', ...emptyEfforts });
  writeFileSync(configPath, JSON.stringify({ ...legacy, workProvider: 'valid-work', reviewProvider: 42 }));
  assert.deepEqual(loadConfig('dsh', baseDir), { ...models, provider: 'valid-work', workProvider: 'valid-work', reviewProvider: '', ...emptyEfforts });
});

test('config-store rejects symlink writes and preserves the links on read and reset', (t) => {
  const { root, baseDir } = fixture(t);
  const clientHomeDir = join(root, 'client');
  const outside = join(root, 'outside');
  const outsideConfig = join(outside, 'config.json');
  const raw = JSON.stringify({ ...defaultConfigs.codex, workModel: 'outside/model' });
  mkdirSync(outside);
  writeFileSync(outsideConfig, raw);
  const configPath = join(baseDir, 'config.json');
  symlinkSync(outsideConfig, configPath);
  const linkedDir = join(root, 'linked-monitor');
  symlinkSync(outside, linkedDir, 'dir');

  for (const directory of [baseDir, linkedDir + '/']) {
    assert.deepEqual(loadConfig('codex', directory), defaultConfigs.codex);
    assert.throws(() => saveConfig('codex', defaultConfigs.codex, directory, clientHomeDir), /配置文件|配置目录/);
    assert.throws(() => resetConfig('codex', directory, clientHomeDir), /配置文件|配置目录/);
  }
  assert.ok(lstatSync(configPath).isSymbolicLink());
  assert.ok(lstatSync(linkedDir).isSymbolicLink());
  assert.equal(readFileSync(outsideConfig, 'utf8'), raw);
  assert.deepEqual(readdirSync(outside), ['config.json']);

  rmSync(configPath);
  symlinkSync(join(outside, 'missing.json'), configPath);
  assert.throws(() => saveConfig('dsh', defaultConfigs.dsh, baseDir, clientHomeDir), /符号链接/);
  assert.throws(() => resetConfig('dsh', baseDir, clientHomeDir), /符号链接/);
  assert.ok(lstatSync(configPath).isSymbolicLink());
  assert.deepEqual(readdirSync(baseDir).sort(), ['config.json', 'runs']);

  // Protected native dirs (direct, nested, or reached via an ancestor symlink) must reject both save and reset.
  mkdirSync(clientHomeDir, { recursive: true });
  const nativeConfig = join(clientHomeDir, 'config.json');
  writeFileSync(nativeConfig, '{"keep":true}');
  const nestedReal = join(clientHomeDir, 'sub');
  mkdirSync(nestedReal);
  const parentLink = join(root, 'parent-link');
  symlinkSync(clientHomeDir, parentLink, 'dir');
  for (const forbidden of [clientHomeDir, nestedReal, join(parentLink, 'sub'), join(parentLink, 'new-child')]) {
    assert.throws(() => saveConfig('dsh', defaultConfigs.dsh, forbidden, clientHomeDir), /受保护/);
    assert.throws(() => resetConfig('dsh', forbidden, clientHomeDir), /受保护/);
  }
  assert.equal(readFileSync(nativeConfig, 'utf8'), '{"keep":true}');
});

test('config-store discovers safe Codex and DSH suggestions in source order without writes', (t) => {
  const { root, baseDir } = fixture(t);
  const codexHome = join(root, 'codex-client');
  const dshHome = join(root, 'dsh-client');
  const desktop = join(dshHome, 'profiles', 'desktop');
  mkdirSync(codexHome);
  mkdirSync(desktop, { recursive: true });

  const cacheModels = Array.from({ length: 19 }, (_, index) => `cache-${index}`);
  const sources = [
    [join(codexHome, 'cc-switch-model-catalog.json'), JSON.stringify({ models: [
      { slug: 'gpt-6.2-sol' }, { slug: 'catalog/slug' }, { id: 'catalog:id' },
      { slug: 'bad;slug', id: 'catalog:fallback' }, { slug: 'bad name' }, null,
    ] })],
    [join(codexHome, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'catalog/slug' }, ...cacheModels.map((slug) => ({ slug })), { slug: 'cache-over-limit' },
    ] })],
    [join(codexHome, 'config.toml'), 'model = "local/codex" # active\r\nmodel = "bad;model"\r\nmodel = "catalog/slug"\r\n'],
    [join(desktop, 'cordis.patch.yml'), [
      '- id: unrelated', '  config:', '    model: ignored-model', '    provider: ignored-provider',
      '- id: agent-default-model', '  config:', '    model: "local/dsh" # active',
      "    provider: 'local-provider'", '    nested:', '      model: bad;model',
      '- id: unrelated-after', '  config:', '    model: ignored-after',
    ].join('\n')],
  ];
  for (const [path, contents] of sources) writeFileSync(path, contents);
  const originalTimes = sources.map(([path]) => statSync(path).mtimeMs);
  const originalClientTrees = [codexHome, dshHome].map((path) => readdirSync(path, { recursive: true }).sort());
  writeRun(baseDir, 'a-codex', { model: 'history/codex' });
  writeRun(baseDir, 'b-codex', { model: 'local/codex' });
  writeRun(baseDir, 'a-dsh', { target: 'dsh', model: 'history/dsh', provider: 'history-provider' });
  writeRun(baseDir, 'b-dsh', { target: 'dsh', model: 'history/dsh', provider: 'local-provider' });
  writeRun(baseDir, 'c-dsh', { target: 'dsh', model: 'bad\nmodel', provider: 'bad`provider`' });
  writeFileSync(join(baseDir, 'runs', 'invalid.meta.json'), '{broken');
  const runsBefore = readdirSync(join(baseDir, 'runs')).sort();

  assert.deepEqual(discoverSuggestions('codex', baseDir, codexHome), {
    suggestedModels: [
      'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-sol-sale', 'gpt-6.2-astra-sale',
      'catalog/slug', 'catalog:id', 'catalog:fallback', ...cacheModels, 'local/codex', 'history/codex',
    ],
  });
  const dsh = discoverSuggestions('dsh', baseDir, dshHome);
  assert.deepEqual(dsh.suggestedModels, ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-flash', 'history/dsh']);
  assert.deepEqual(dsh.suggestedProviders, ['workbuddy', 'deepseek-official', 'history-provider', 'local-provider']);
  assert.deepEqual(dsh.desktopDefault, { provider: 'local-provider', model: 'local/dsh' });
  assert.deepEqual(dsh.providerCatalog.slice(-2), [
    { id: 'history-provider', displayName: 'history-provider', models: [{ id: 'history/dsh', name: 'history/dsh' }] },
    { id: 'local-provider', displayName: 'local-provider', models: [{ id: 'history/dsh', name: 'history/dsh' }] },
  ]);
  assert.deepEqual([codexHome, dshHome].map((path) => readdirSync(path, { recursive: true }).sort()), originalClientTrees);
  for (const [index, [path, contents]] of sources.entries()) {
    assert.equal(readFileSync(path, 'utf8'), contents);
    assert.equal(statSync(path).mtimeMs, originalTimes[index]);
  }
  assert.deepEqual(readdirSync(baseDir), ['runs']);
  assert.deepEqual(readdirSync(join(baseDir, 'runs')).sort(), runsBefore);
});

test('DSH desktop catalog reads direct models, custom providers and history in source order', (t) => {
  const { root, baseDir } = fixture(t);
  const clientHomeDir = join(root, 'dsh-client');
  const patchPath = join(clientHomeDir, 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(dirname(patchPath), { recursive: true });
  const displayName = 'A'.repeat(125);
  const modelName = 'B'.repeat(125);
  const patch = `- id: agent-default-model
  config:
    nested:
      provider: ignored-provider
      model: ignored-model
    provider: 'qwen-token-plan'
    model: "qwen3.8-max" # current
- id: dsh-connect-workbuddy
  config:
    regions:
      cn:
        enabled: true
        lastCatalog:
          - id: hy4std
            promos:
              - id: ignored-promo
                name: Promo
            name: "  Hy4  "
          - id: deepseek-v4.1-flash
            details:
              name: Ignored nested name
          - id: hy4std
            name: Ignored duplicate name
          - id: invalid;model
      global:
        enabled: true
        lastCatalog:
          - id: 'gpt-6.2-sol'
            name: '  GPT-6.2 Sol  ' # comment
- id: llm-pi-ai
  config:
    providers:
      qwen-token-plan:
        displayName: "  阿里云百炼  "
        apiKey: fixture-api-key
        models:
          - id: qwen3.8-max
            name: Qwen3.8 Max
            token: fixture-token
      moonshotai-cn:
        models:
          - id: kimi-k2.6
      xai:
        displayName: ${displayName}
        secret: fixture-secret
        models:
          - id: grok-4.7
            name: ${modelName}
      invalid;provider:
        models:
          - id: ignored-model
- id: llm-deepseek
  config:
    models:
      - id: deepseek-flash
        name: DeepSeek Flash
- id: llm-deepseek-account
  config:
    models:
      - id: deepseek-flash
        name: Ignored duplicate
      - id: deepseek-v4-pro
        name: DeepSeek V4 Pro
`;
  writeFileSync(patchPath, patch);
  writeRun(baseDir, 'a-history', { target: 'dsh', provider: 'qwen-token-plan', model: 'qwen3.8-max' });
  writeRun(baseDir, 'b-history', { target: 'dsh', provider: 'workbuddy', model: 'history/work' });
  writeRun(baseDir, 'c-history', { target: 'dsh', provider: 'run-provider', model: 'history/review' });
  writeRun(baseDir, 'd-history', { target: 'dsh', provider: 'bad provider', model: 'history/unassigned' });
  writeRun(baseDir, 'e-history', { target: 'dsh', provider: 'empty-provider', model: 'bad model' });
  writeRun(baseDir, 'f-history', { target: 'codex', provider: 'codex-only', model: 'codex/model' });

  const payload = getConfigPayload('dsh', baseDir, clientHomeDir);
  assert.deepEqual(payload.desktopDefault, { provider: 'qwen-token-plan', model: 'qwen3.8-max' });
  assert.deepEqual(payload.providerCatalog, [
    {
      id: 'workbuddy',
      displayName: 'WorkBuddy (CN)',
      models: [
        { id: 'hy4std', name: 'Hy4' },
        { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
        { id: 'history/work', name: 'history/work' },
      ],
    },
    {
      id: 'workbuddy-global', displayName: 'WorkBuddy Global',
      models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }],
    },
    { id: 'qwen-token-plan', displayName: '阿里云百炼', models: [{ id: 'qwen3.8-max', name: 'Qwen3.8 Max' }] },
    { id: 'moonshotai-cn', displayName: 'moonshotai-cn', models: [{ id: 'kimi-k2.6', name: 'kimi-k2.6' }] },
    { id: 'xai', displayName: displayName.slice(0, 120), models: [{ id: 'grok-4.7', name: modelName.slice(0, 120) }] },
    {
      id: 'deepseek-official',
      displayName: 'DeepSeek 官方',
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      ],
    },
    { id: 'run-provider', displayName: 'run-provider', models: [{ id: 'history/review', name: 'history/review' }] },
    { id: 'empty-provider', displayName: 'empty-provider', models: [] },
  ]);
  assert.deepEqual(payload.suggestedProviders, payload.providerCatalog.map(({ id }) => id));
  assert.deepEqual(payload.suggestedModels, [
    'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-flash', 'hy4std', 'history/work', 'gpt-6.2-sol',
    'qwen3.8-max', 'kimi-k2.6', 'grok-4.7', 'history/review', 'history/unassigned',
  ]);
  assert.doesNotMatch(JSON.stringify(payload), /fixture-(?:api-key|token|secret)/);
  assert.equal(readFileSync(patchPath, 'utf8'), patch);
});

test('DSH desktop catalog skips disabled regions and uses fallbacks for empty sources', (t) => {
  const { root, baseDir } = fixture(t);
  const clientHomeDir = join(root, 'dsh-client');
  const patchPath = join(clientHomeDir, 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(dirname(patchPath), { recursive: true });
  const missing = getConfigPayload('dsh', baseDir, clientHomeDir);
  assert.deepEqual(missing.providerCatalog, [
    {
      id: 'workbuddy', displayName: 'WorkBuddy (CN)',
      models: [
        { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
        { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' },
      ],
    },
    {
      id: 'deepseek-official', displayName: 'DeepSeek 官方',
      models: [
        { id: 'deepseek-flash', name: 'deepseek-flash' },
        { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' },
      ],
    },
  ]);
  writeFileSync(patchPath, `- id: dsh-connect-workbuddy
  config:
    regions:
      cn:
        lastCatalog:
          - name: Name First Model
            id: name-first-model
      global:
        lastCatalog:
          - id: disabled-model
        enabled: false
- id: llm-deepseek
  config:
    models: []
- id: agent-default-model
  config:
    provider: "invalid provider"
    model: valid-model
`);
  const parsed = getConfigPayload('dsh', baseDir, clientHomeDir);
  assert.deepEqual(parsed.providerCatalog.find((p) => p.id === 'workbuddy')?.models, [
    { id: 'name-first-model', name: 'Name First Model' },
  ]);
  assert.equal(parsed.providerCatalog.some((p) => p.id === 'workbuddy-global'), false);

  writeFileSync(patchPath, `- id: dsh-connect-workbuddy
  config:
    regions:
      cn:
        enabled: false
        lastCatalog:
          - id: cn-disabled
`);
  const cnDisabled = getConfigPayload('dsh', baseDir, clientHomeDir);
  assert.equal(cnDisabled.providerCatalog.some((p) => p.id === 'workbuddy'), false);
  assert.equal(cnDisabled.providerCatalog.some((p) => p.id === 'deepseek-official'), true);
});

for (const cfg of [
  {
    target: 'dsh',
    openTool: 'open_dsh_monitor',
    uri: 'ui://ask-dsh/monitor.html',
    title: 'DSH 监控',
  },
  {
    target: 'codex',
    openTool: 'open_codex_monitor',
    uri: 'ui://ask-codex/monitor.html',
    title: 'Codex 监控',
  },
  {
    target: 'workbuddy',
    openTool: 'open_workbuddy_monitor',
    uri: 'ui://ask-workbuddy/monitor.html',
    title: 'WorkBuddy 监控',
  },
]) {
  test(`MCP stdio handshake & resource check for ${cfg.target}`, async (t) => {
    const { root, baseDir, antigravityDir } = windowFixture(t);
    const clientHomeDir = join(root, 'client');
    mkdirSync(clientHomeDir);
    if (cfg.target === 'dsh') {
      const patchPath = join(clientHomeDir, 'profiles', 'desktop', 'cordis.patch.yml');
      mkdirSync(dirname(patchPath), { recursive: true });
      writeFileSync(patchPath, `- id: llm-pi-ai
  config:
    providers:
      stdio-provider:
        models:
          - id: stdio/work
- id: agent-default-model
  config:
    provider: stdio-provider
    model: stdio/work
`);
    }
    const serverPath = join(root, 'mcp-server.mjs');
    const htmlPath = join(root, 'monitor.html');
    const [, ui] = await Promise.all([
      build({
        entryPoints: ['src/mcp-server.ts'], outfile: serverPath, bundle: true, platform: 'node', format: 'esm',
        banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
      }),
      build({
        entryPoints: ['src/ui/app.ts'], write: false, bundle: true, format: 'iife', platform: 'browser', charset: 'utf8',
        define: { __MONITOR_TARGET__: JSON.stringify(cfg.target), __MONITOR_TITLE__: JSON.stringify(cfg.title) },
      }),
    ]);
    const template = readFileSync('src/ui/index.html', 'utf8');
    writeFileSync(htmlPath, template.replaceAll('__MONITOR_TITLE__', cfg.title).replace('/*__APP_JS__*/', () => ui.outputFiles[0].text));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, '--target', cfg.target],
      env: {
        AGY_DATA_DIR: antigravityDir,
        ASK_CODEX_HOME: baseDir,
        ASK_DSH_HOME: baseDir,
        ASK_WORKBUDDY_HOME: baseDir,
        ASK_MONITOR_HTML: htmlPath,
        CODEX_HOME: clientHomeDir,
        DSH_HOME: clientHomeDir,
        CODEBUDDY_HOME: clientHomeDir,
      },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const toolsRes = await client.listTools();
      const openTool = toolsRes.tools.find((t) => t.name === cfg.openTool);
      assert.ok(openTool, `Missing tool ${cfg.openTool}`);
      assert.equal(openTool._meta?.ui?.resourceUri, cfg.uri);

      const resList = await client.listResources();
      assert.ok(resList.resources.some((r) => r.uri === cfg.uri));

      const htmlRes = await client.readResource({ uri: cfg.uri });
      assert.equal(htmlRes.contents[0].mimeType, 'text/html;profile=mcp-app');
      assert.ok(htmlRes.contents[0].text.includes(cfg.title));
      assert.ok(htmlRes.contents[0].text.includes('派单提示词'));
      assert.ok(htmlRes.contents[0].text.includes('.prompt-preview'));
      assert.ok(htmlRes.contents[0].text.includes('.final-text'));
      assert.ok(!htmlRes.contents[0].text.match(/\.final-box\s*\{[^}]*white-space:\s*pre-wrap/));

      const callRes = await client.callTool({ name: cfg.openTool, arguments: {} });
      assert.equal(callRes.isError ?? false, false);
      assert.equal(callRes.structuredContent?.target, cfg.target);
      assert.equal(callRes.structuredContent?.explicitWindow, false);
      assert.equal(callRes.structuredContent?.activeWindowId, 'A');

      const call = async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
        return result.structuredContent;
      };
      const getConfigTool = `${cfg.target}_get_config`;
      const saveConfigTool = `${cfg.target}_save_config`;
      const resetConfigTool = `${cfg.target}_reset_config`;
      for (const name of [getConfigTool, saveConfigTool, resetConfigTool]) {
        const tool = toolsRes.tools.find((entry) => entry.name === name);
        assert.deepEqual(tool?._meta?.ui?.visibility, ['app'], name);
      }

      const configPath = join(baseDir, 'config.json');
      const initial = await call(getConfigTool);
      assert.equal(initial.target, cfg.target);
      assert.equal(initial.configPath, configPath);
      assert.deepEqual(initial.defaults, defaultConfigs[cfg.target]);
      assert.deepEqual(initial.config, initial.defaults);
      assert.ok(initial.suggestedModels.includes(initial.defaults.workModel));
      if (cfg.target === 'workbuddy') {
        assert.deepEqual(initial.suggestedModels, [
          'hy4flash-free', 'hy4std', 'deepseek-v4.1-flash', 'deepseek-v4-pro',
          'glm-5.3-flash', 'glm-5.4', 'kimi-k3.1-pro', 'minimax-m4',
        ]);
        assert.equal(initial.workbuddyModels?.[0].id, 'hy4flash-free');
        assert.equal('providerCatalog' in initial, false);
        assert.equal('desktopDefault' in initial, false);
      } else if (cfg.target === 'dsh') {
        assert.deepEqual(initial.suggestedProviders, ['stdio-provider', 'workbuddy', 'deepseek-official']);
        assert.deepEqual(initial.providerCatalog[0], {
          id: 'stdio-provider', displayName: 'stdio-provider', models: [{ id: 'stdio/work', name: 'stdio/work' }],
        });
        assert.deepEqual(initial.desktopDefault, { provider: 'stdio-provider', model: 'stdio/work' });
      } else {
        assert.equal('providerCatalog' in initial, false);
        assert.equal('desktopDefault' in initial, false);
      }

      const input = {
        workModel: 'stdio/work', reviewModel: 'stdio/review',
        ...(cfg.target === 'codex' ? { effort: 'low' }
          : cfg.target === 'workbuddy' ? { effort: 'minimal' }
            : { workProvider: 'stdio-provider', reviewProvider: 'deepseek-official', workEffort: 'low', reviewEffort: 'xhigh' }),
      };
      const config = cfg.target === 'dsh'
        ? { ...input, provider: input.workProvider, effort: input.workEffort }
        : input;
      assert.deepEqual(await call(saveConfigTool, input), { ok: true, ...initial, config });
      assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), config);
      assert.deepEqual(await call(getConfigTool, {}), { ...initial, config });
      const refused = await client.callTool({
        name: saveConfigTool, arguments: { ...config, workModel: 'bad;model' },
      });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /工作模型/);
      const invalidEffort = await client.callTool({
        name: saveConfigTool, arguments: { ...config, effort: 'ultra', ...(cfg.target === 'dsh' ? { workEffort: 'ultra' } : {}) },
      });
      assert.equal(invalidEffort.isError, true);
      const wrongType = await client.callTool({
        name: saveConfigTool, arguments: { ...config, workModel: 42 },
      });
      assert.equal(wrongType.isError, true);
      assert.match(wrongType.content[0].text, /工作模型必须是字符串/);
      assert.deepEqual(await call(getConfigTool), { ...initial, config });
      assert.deepEqual(await call(resetConfigTool), { ok: true, ...initial });
      assert.throws(() => lstatSync(configPath), { code: 'ENOENT' });
      assert.deepEqual(await call(getConfigTool), initial);

      symlinkSync(htmlPath, configPath);
      const failedWrite = await client.callTool({ name: saveConfigTool, arguments: config });
      assert.equal(failedWrite.isError, true);
      assert.match(failedWrite.content[0].text, /符号链接/);
      assert.deepEqual(await call(getConfigTool), initial);

      if (cfg.target === 'codex') {
        const byWindow = await call(cfg.openTool, { conversationId: 'agent-A' });
        assert.equal(byWindow.explicitWindow, true);
        assert.equal(byWindow.activeWindowId, 'A');
        assert.deepEqual(byWindow.runs.map((run) => run.runId), ['a']);
        assert.equal(byWindow.detail.prompt, '精确派单\n第二行');
        assert.equal(byWindow.detail.promptSource, 'meta');

        const byRun = await call(cfg.openTool, { runId: 'b' });
        assert.equal(byRun.explicitWindow, true);
        assert.equal(byRun.activeWindowId, 'B');
        assert.equal(byRun.detail.summary.runId, 'b');
        const crossWindow = await call(cfg.openTool, { conversationId: 'A', runId: 'b' });
        assert.equal(crossWindow.detail, null);

        const list = await call('codex_list_runs', { windowId: 'B' });
        assert.equal(list.activeWindowId, 'B');
        assert.deepEqual(list.runs.map((run) => run.runId), ['b']);
        assert.equal('detail' in list, false);
        assert.equal(list.windows.length, 3);

        const switched = await call('codex_get_run_detail', { windowId: 'B' });
        assert.equal(switched.activeWindowId, 'B');
        assert.equal(switched.detail.summary.runId, 'b');
        const all = await call('codex_get_run_detail', { windowId: ALL_WINDOWS_ID, runId: 'external' });
        assert.equal(all.activeWindowId, ALL_WINDOWS_ID);
        assert.deepEqual(all.runs.map((run) => run.runId), ['external', 'b', 'a']);
        assert.equal(all.detail.summary.runId, 'external');
        assert.equal(all.detail.summary.rootConversationId, undefined);
      }

      if (cfg.target === 'workbuddy') {
        const tools = (await client.listTools()).tools.map((entry) => entry.name);
        for (const name of [
          'open_workbuddy_monitor', 'workbuddy_list_runs', 'workbuddy_get_run_detail',
          'workbuddy_abort_run', 'workbuddy_get_config', 'workbuddy_save_config',
          'workbuddy_reset_config',
        ]) {
          assert.ok(tools.includes(name), `Missing tool ${name}`);
        }
        assert.deepEqual(getTargetConfig('workbuddy'), {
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
        });
        const list = await call('workbuddy_list_runs', {});
        assert.equal(list.target, 'workbuddy');
        assert.equal('detail' in list, false);
        const detail = await call('workbuddy_get_run_detail', {});
        assert.equal(detail.target, 'workbuddy');
      }
    } finally {
      await client.close();
    }
  });
}

test('matchesTargetExecutable accepts CodeBuddy node shebangs and rejects unrelated scripts referencing package paths', () => {
  assert.equal(matchesTargetExecutable('node', 'node /opt/homebrew/bin/codebuddy -p hi', 'workbuddy'), true);
  assert.equal(matchesTargetExecutable('node', 'node --optimize-for-size --max-semi-space-size=2 /opt/homebrew/bin/codebuddy-lowmem -p hi', 'workbuddy'), true);
  assert.equal(matchesTargetExecutable('node', 'node --require codebuddy other.js', 'workbuddy'), false);
  assert.equal(matchesTargetExecutable('node', 'node -r codebuddy other.js', 'workbuddy'), false);
  assert.equal(matchesTargetExecutable('node', 'node /tmp/inspect.js /opt/homebrew/lib/node_modules/@tencent-ai/codebuddy-code/', 'workbuddy'), false);
  assert.equal(matchesTargetExecutable('node', 'node /tmp/check.js "/Applications/CodeBuddy Code.app/Contents/MacOS/codebuddy"', 'workbuddy'), false);
});

test('protectedNativeDirs blocks exact overlap when CODEBUDDY_HOME and baseDir both point at HOME', (t) => {
  const prev = process.env.CODEBUDDY_HOME;
  process.env.CODEBUDDY_HOME = homedir();
  t.after(() => {
    if (prev === undefined) delete process.env.CODEBUDDY_HOME;
    else process.env.CODEBUDDY_HOME = prev;
  });
  assert.throws(
    () => saveConfig('workbuddy', { workModel: 'hy4flash-free', reviewModel: 'hy4flash-free', effort: 'high' }, homedir(), homedir()),
    /受保护/,
  );
  assert.throws(
    () => resetConfig('workbuddy', homedir(), homedir()),
    /受保护/,
  );
});

test('config-store parses DSH upstream reasoning tiers and saves per-role workEffort/reviewEffort', (t) => {
  const { root, baseDir } = fixture(t);
  const dshHome = join(root, 'dsh');
  const patchDir = join(dshHome, 'profiles', 'desktop');
  mkdirSync(patchDir, { recursive: true });
  writeFileSync(join(patchDir, 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: workbuddy',
    '    model: deepseek-v4.1-flash',
    '    reasoningEffort: high',
    '- id: dsh-connect-workbuddy',
    '  config:',
    '    regions:',
    '      cn:',
    '        enabled: true',
    '        lastCatalog:',
    '          - id: deepseek-v4.1-flash',
    '            name: DeepSeek-V4.1-Flash',
    '            reasoning:',
    '              supportedEfforts:',
    '                - low',
    '                - high',
    '                - max',
    '              defaultEffort: high',
    '              canDisableThinking: false',
    '              offRefused: true',
    '          - id: glm-5.4',
    '            name: GLM-5.4',
    '            reasoning:',
    '              supportedEfforts:',
    '                - low',
    '                - high',
    '                - max',
    '              defaultEffort: high',
    '              canDisableThinking: true',
    '          - id: hy4std',
    '            name: Hy4',
    '            reasoning:',
    '              supportedEfforts:',
    '                - high',
    '              defaultEffort: high',
    '              canDisableThinking: false',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      custom-ai:',
    '        displayName: Custom AI',
    '        models:',
    '          - id: custom-reasoner',
    '            name: Custom Reasoner',
    '            reasoningEfforts:',
    '              high: high',
    '              low: low',
    '          - id: custom-plain',
    '            name: Custom Plain',
    '            reasoningEfforts: false',
    '          - id: custom-unknown',
    '            name: Custom Unknown',
  ].join('\n') + '\n');

  const suggestions = discoverSuggestions('dsh', baseDir, dshHome);
  assert.deepEqual(suggestions.desktopDefault, {
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    effort: 'high',
  });
  const wb = suggestions.providerCatalog.find((p) => p.id === 'workbuddy');
  assert.ok(wb);
  assert.deepEqual(wb.models.find((m) => m.id === 'deepseek-v4.1-flash'), {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    supportedEfforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  });
  assert.deepEqual(wb.models.find((m) => m.id === 'glm-5.4'), {
    id: 'glm-5.4',
    name: 'GLM-5.4',
    supportedEfforts: ['off', 'low', 'high', 'max'],
    defaultEffort: 'high',
    canDisableThinking: true,
  });
  assert.deepEqual(wb.models.find((m) => m.id === 'hy4std'), {
    id: 'hy4std',
    name: 'Hy4',
    supportedEfforts: ['high'],
    defaultEffort: 'high',
    canDisableThinking: false,
  });

  const custom = suggestions.providerCatalog.find((p) => p.id === 'custom-ai');
  assert.ok(custom);
  assert.deepEqual(custom.models.find((m) => m.id === 'custom-reasoner'), {
    id: 'custom-reasoner',
    name: 'Custom Reasoner',
    supportedEfforts: ['low', 'high'],
  });
  assert.deepEqual(custom.models.find((m) => m.id === 'custom-plain'), {
    id: 'custom-plain',
    name: 'Custom Plain',
    supportedEfforts: [],
  });
  assert.deepEqual(custom.models.find((m) => m.id === 'custom-unknown'), {
    id: 'custom-unknown',
    name: 'Custom Unknown',
  });

  const saved = saveConfig('dsh', {
    workModel: 'deepseek-v4.1-flash',
    reviewModel: 'deepseek-v4-pro',
    workProvider: 'workbuddy',
    reviewProvider: 'workbuddy',
    workEffort: 'low',
    reviewEffort: 'xhigh',
  }, baseDir, dshHome);
  assert.equal(saved.config.workEffort, 'low');
  assert.equal(saved.config.reviewEffort, 'xhigh');
  assert.equal(saved.config.effort, 'low');
  assert.deepEqual(loadConfig('dsh', baseDir), saved.config);

  assert.throws(
    () => saveConfig('dsh', { ...saved.config, workEffort: 'ultra' }, baseDir, dshHome),
    /思考强度/,
  );
  assert.throws(
    () => saveConfig('dsh', { ...saved.config, reviewEffort: 'bad' }, baseDir, dshHome),
    /思考强度/,
  );
});

test('startup pid:0 grace, live command-call attribution, otherRunningRun, and parseRun cache refresh', async (t) => {
  const options = fixture(t);
  const { root, baseDir, antigravityDir } = options;
  const addConversation = createConversationDb(t, antigravityDir);
  addConversation('win-old', { title: '旧窗口', active: false, modified: STARTED_AT + 100 });
  addConversation('win-new', { title: '新派发窗口', active: false, modified: STARTED_AT + 50 });

  // 1. Fresh pid:0 running meta should stay 'running' during startup grace; stale pid:0 becomes 'aborted'.
  const now = Date.now();
  writeRun(baseDir, 'fresh-starting', {
    agyConversationId: 'win-new',
    workdir: root,
    status: 'running',
    pid: 0,
    startedAt: now - 1000,
  });
  writeRun(baseDir, 'stale-zero-pid', {
    agyConversationId: 'win-old',
    status: 'running',
    pid: 0,
    startedAt: now - 60_000,
  });

  // Because win-new has a newer startedAt, windowOptions bumps its lastModifiedMs above win-old.
  const autoSnap = await getMonitorSnapshot('codex', options);
  assert.equal(autoSnap.activeWindowId, 'win-new');
  assert.equal(autoSnap.runs[0].runId, 'fresh-starting');
  assert.equal(autoSnap.runs[0].status, 'running');

  // Viewing win-old (which has no live running task) should surface otherRunningRun pointing to win-new.
  const oldWinSnap = await getMonitorSnapshot('codex', { ...options, windowId: 'win-old' });
  assert.equal(oldWinSnap.runs[0].runId, 'stale-zero-pid');
  assert.equal(oldWinSnap.runs[0].status, 'aborted');
  assert.deepEqual(oldWinSnap.otherRunningRun, {
    target: 'codex',
    runId: 'fresh-starting',
    windowId: 'win-new',
    windowTitle: '新派发窗口',
    mode: 'work',
    workdir: root,
    startedAt: now - 1000,
  });

  // 2. Live running task WITHOUT agyConversationId or finished log output gets attributed via transcript run_command.
  addConversation('win-cmd', { title: '无环境变量窗口', active: false, modified: STARTED_AT + 10 });
  const cmdDir = join(root, 'cmd-proj');
  mkdirSync(cmdDir);
  writeTranscript(antigravityDir, 'win-cmd', {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(now - 500).toISOString(),
    tool_calls: [
      { name: 'run_command', args: { CommandLine: `ask-codex --review "${cmdDir}" "验收"` } },
    ],
  });
  writeRun(baseDir, 'live-cmd-run', {
    mode: 'review',
    workdir: cmdDir,
    status: 'running',
    pid: process.pid,
    startedAt: now - 200,
  });
  const cmdSnap = await getMonitorSnapshot('codex', { ...options, windowId: 'win-cmd' });
  assert.deepEqual(cmdSnap.runs.map((r) => r.runId), ['live-cmd-run']);
  assert.equal(cmdSnap.runs[0].status, 'running');
  assert.equal(cmdSnap.otherRunningRun, undefined);

  // 3. parseRun cache refreshes when .events.jsonl appends new events.
  const eventsPath = join(baseDir, 'runs', 'live-cmd-run.events.jsonl');
  writeFileSync(eventsPath, JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'first' } }) + '\n');
  const firstDetail = await getMonitorSnapshot('codex', { ...options, windowId: 'win-cmd', runId: 'live-cmd-run' });
  assert.equal(firstDetail.detail.finalText, 'first');
  writeFileSync(
    eventsPath,
    JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'first' } }) + '\n' +
    JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'second' } }) + '\n',
  );
  const secondDetail = await getMonitorSnapshot('codex', { ...options, windowId: 'win-cmd', runId: 'live-cmd-run' });
  assert.equal(secondDetail.detail.finalText, 'second');

  // 4. fitPayloadUnderLimit drops otherRunningRun under tight byte cap.
  const tightPayload = fitPayloadUnderLimit({
    ...oldWinSnap,
    windows: [{ conversationId: 'win-old', title: '旧', isActive: false, lastModifiedMs: 1, runCount: 1 }],
  }, 260);
  assert.equal(tightPayload.otherRunningRun, undefined);
});

test('concurrent live command attribution distinguishes review prompts even when the other call is closer', async (t) => {
  const options = fixture(t);
  const { root, baseDir, antigravityDir } = options;
  const addConversation = createConversationDb(t, antigravityDir);
  addConversation('win-a', { title: '窗口A', active: false, modified: STARTED_AT + 10 });
  addConversation('win-b', { title: '窗口B', active: false, modified: STARTED_AT + 20 });
  const sharedDir = join(root, 'shared-proj');
  mkdirSync(sharedDir);
  const now = Date.now();

  writeTranscript(antigravityDir, 'win-a', {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(now - 5000).toISOString(),
    tool_calls: [{ name: 'run_command', args: { CommandLine: `ask-codex --review "${sharedDir}" "任务A验收"` } }],
  });
  writeTranscript(antigravityDir, 'win-b', {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(now - 1000).toISOString(),
    tool_calls: [{ name: 'run_command', args: { CommandLine: `ask-codex --review "${sharedDir}" "任务B验收"` } }],
  });
  writeRun(baseDir, 'run-a', {
    mode: 'review', workdir: sharedDir, prompt: '任务A验收\n\n你是终审...',
    status: 'running', pid: process.pid, startedAt: now - 900,
  });
  writeRun(baseDir, 'run-b', {
    mode: 'review', workdir: sharedDir, prompt: '任务B验收\n\n你是终审...',
    status: 'running', pid: process.pid, startedAt: now - 800,
  });
  const snapA = await getMonitorSnapshot('codex', { ...options, windowId: 'win-a' });
  const snapB = await getMonitorSnapshot('codex', { ...options, windowId: 'win-b' });
  assert.deepEqual(snapA.runs.map((r) => r.runId), ['run-a']);
  assert.deepEqual(snapB.runs.map((r) => r.runId), ['run-b']);
});

test('live command attribution rejects arbitrary review prompt prefixes', async (t) => {
  const options = fixture(t);
  const { root, baseDir, antigravityDir } = options;
  const now = Date.now();
  writeTranscript(antigravityDir, 'win-p1', {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(now - 500).toISOString(),
    tool_calls: [{ name: 'run_command', args: { CommandLine: `ask-codex --review "${root}" "检查"` } }],
  });
  writeRun(baseDir, 'run-prefix-other', {
    mode: 'review', workdir: root, prompt: '检查订单\n\n你是终审, 只看不改。',
    status: 'running', pid: process.pid, startedAt: now - 400,
  });
  const snap = await getMonitorSnapshot('codex', { ...options, windowId: 'win-p1' });
  assert.deepEqual(snap.runs, []);
});

const samePrompt = '运行测试';
const plainCall = (dir) => `ask-codex "${dir}" "${samePrompt}"`;
const pathPromptCall = (dir) => `ask-codex "${dir}" "${dir}/a.ts 修正空值处理"`;

for (const {
  name, target = 'codex', mode = 'work', prompt, first = plainCall, second, redirected = false,
} of [
  {
    name: 'bare review commands', mode: 'review',
    first: (dir) => `ask-codex --review "${dir}"`,
    second: (dir) => `ask-codex --review "${dir}"`,
  },
  { name: 'identical prompts', prompt: samePrompt, second: plainCall },
  {
    name: 'trailing redirect', prompt: samePrompt, redirected: true,
    second: (dir) => `${plainCall(dir)} >/dev/null`,
  },
  {
    name: 'leading redirect', prompt: samePrompt, redirected: true,
    second: (dir) => `>/dev/null ${plainCall(dir)}`,
  },
  {
    name: 'here-string', prompt: samePrompt, redirected: true,
    second: (dir) => `${plainCall(dir)} <<< "input"`,
  },
  {
    name: 'heredoc', prompt: samePrompt, redirected: true,
    second: (dir) => `${plainCall(dir)} <<EOF\nask-codex "${dir}" "body text"\nEOF`,
  },
  {
    name: 'DSH combined output redirect', target: 'dsh', prompt: samePrompt, redirected: true,
    first: (dir) => `ask-dsh "${dir}" "运行测试"`,
    second: (dir) => `ask-dsh "${dir}" "运行测试" &>>log`,
  },
  {
    name: 'WorkBuddy leading file descriptor redirect', target: 'workbuddy', prompt: samePrompt, redirected: true,
    first: (dir) => `ask-workbuddy "${dir}" "运行测试"`,
    second: (dir) => `2>&1 ask-workbuddy "${dir}" "运行测试"`,
  },
  {
    name: 'shell variable workdir', prompt: samePrompt,
    second: () => 'ask-codex "/$REPO_DIR" "运行测试"',
  },
  {
    name: 'shell variable prompt', prompt: samePrompt,
    second: (dir) => `ask-codex "${dir}" "$TASK"`,
  },
  {
    name: 'discarded path prompt and shell expansion', prompt: '修复 b.ts', first: pathPromptCall,
    second: (dir) => `file=b.ts; ask-codex "${dir}" "修复 $file"`,
  },
  {
    name: 'discarded path prompt and redirect', prompt: '修复 b.ts', first: pathPromptCall, redirected: true,
    second: (dir) => `ask-codex "${dir}" "修复 b.ts" >/dev/null`,
  },
  {
    name: 'shell variable workdir without metadata prompt', first: pathPromptCall,
    second: () => 'ask-codex "/$REPO_DIR" "修复 v2"',
  },
]) {
  test(`concurrent live command attribution stays ambiguous for ${name}`, async (t) => {
    const options = fixture(t);
    const { root, baseDir, antigravityDir } = options;
    const addConversation = createConversationDb(t, antigravityDir);
    const now = Date.now();
    for (const [id, command, offset] of [['win-a', first, 500], ['win-b', second, 450]]) {
      addConversation(id);
      writeTranscript(antigravityDir, id, {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - offset).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: command(root) } }],
      });
    }
    const runIds = ['run-a', 'run-b'];
    for (const [index, runId] of runIds.entries()) {
      writeRun(baseDir, runId, {
        target, mode, workdir: root, prompt,
        status: 'running', pid: process.pid, startedAt: now - 420 + index * 20,
      });
    }
    for (const windowId of ['win-a', 'win-b']) {
      const snapshot = await getMonitorSnapshot(target, { ...options, windowId });
      assert.deepEqual(snapshot.runs, [], windowId);
    }
    const all = await getMonitorSnapshot(target, { ...options, windowId: ALL_WINDOWS_ID });
    assert.deepEqual(all.runs.map((run) => run.runId).sort(), runIds);
    if (redirected) {
      assert.equal(recoverPromptFromTranscript('win-b', target, mode, now, antigravityDir), undefined);
    }
  });
}

test('DSH inline YAML supportedEfforts arrays ([], [ ], [low, high]) are parsed accurately', (t) => {
  const { root, baseDir } = fixture(t);
  const dshHome = join(root, 'dsh-empty-arr');
  const patchDir = join(dshHome, 'profiles', 'desktop');
  mkdirSync(patchDir, { recursive: true });
  writeFileSync(join(patchDir, 'cordis.patch.yml'), [
    '- id: dsh-connect-workbuddy',
    '  config:',
    '    regions:',
    '      cn:',
    '        enabled: true',
    '        lastCatalog:',
    '          - id: no-think-model',
    '            name: No Think',
    '            reasoning:',
    '              supportedEfforts: []',
    '          - id: spaced-empty-model',
    '            name: Spaced Empty',
    '            reasoning:',
    '              supportedEfforts: [ ]',
    '          - id: inline-list-model',
    '            name: Inline List',
    '            reasoning:',
    '              supportedEfforts: [low, high]',
  ].join('\n') + '\n');
  const suggestions = discoverSuggestions('dsh', baseDir, dshHome);
  const wb = suggestions.providerCatalog.find((p) => p.id === 'workbuddy');
  assert.deepEqual(wb?.models.find((m) => m.id === 'no-think-model'), {
    id: 'no-think-model',
    name: 'No Think',
    supportedEfforts: [],
  });
  assert.deepEqual(wb?.models.find((m) => m.id === 'spaced-empty-model'), {
    id: 'spaced-empty-model',
    name: 'Spaced Empty',
    supportedEfforts: [],
  });
  assert.deepEqual(wb?.models.find((m) => m.id === 'inline-list-model'), {
    id: 'inline-list-model',
    name: 'Inline List',
    supportedEfforts: ['low', 'high'],
  });
});

test('default window ranking prefers recently viewed + latest user input over background-churning agent', async (t) => {
  const options = fixture(t);
  const { antigravityDir } = options;
  const dbPath = join(antigravityDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id text PRIMARY KEY,
    title text NOT NULL DEFAULT '',
    last_modified_time datetime NOT NULL,
    parent_conversation_id text NOT NULL DEFAULT '',
    nesting_depth integer NOT NULL DEFAULT 0,
    not_fully_idle numeric NOT NULL DEFAULT 0,
    last_user_input_time datetime NOT NULL DEFAULT ''
  )`);
  const ins = db.prepare(
    'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  ins.run('win-current', '当前对话', '2026-12-14 18:24:11+00:00', '', 0, 1, '2026-12-14 18:23:43+00:00');
  ins.run('win-bg', '后台跑活对话', '2026-12-14 18:24:12+00:00', '', 0, 1, '2026-12-14 18:09:04+00:00');
  ins.run('win-closed', '已切走对话', '2026-12-14 18:15:13+00:00', '', 0, 0, '2026-12-14 18:10:11+00:00');
  db.close();

  const annDir = join(antigravityDir, 'annotations');
  mkdirSync(annDir, { recursive: true });
  writeFileSync(join(annDir, 'win-current.pbtxt'), 'title:"当前对话"  last_user_view_time:{seconds:1797272698  nanos:479000000}\n');
  writeFileSync(join(annDir, 'win-bg.pbtxt'), 'title:"后台跑活对话"  last_user_view_time:{seconds:1797272698  nanos:479000000}\n');
  writeFileSync(join(annDir, 'win-closed.pbtxt'), 'title:"已切走对话"  last_user_view_time:{seconds:1797272534  nanos:912000000}\n');

  const snap = await getMonitorSnapshot('codex', options);
  assert.equal(snap.activeWindowId, 'win-current');
  assert.deepEqual(snap.windows.map((w) => w.conversationId), ['win-current', 'win-bg', 'win-closed']);
});

test('getMonitorSnapshot("all") aggregates engines, counts windows, disambiguates runId and finds cross-engine otherRunningRun', async (t) => {
  const { root, antigravityDir } = fixture(t);
  assert.deepEqual(MONITOR_TARGETS, ['codex', 'dsh', 'workbuddy']);
  const baseDirs = {
    codex: join(root, 'codex-base'),
    dsh: join(root, 'dsh-base'),
    workbuddy: join(root, 'workbuddy-base'),
  };
  for (const dir of Object.values(baseDirs)) mkdirSync(join(dir, 'runs'), { recursive: true });
  const addConversation = createConversationDb(t, antigravityDir);
  addConversation('win-mix', { title: '混合窗口', active: true, modified: STARTED_AT + 3000 });
  addConversation('win-old', { title: '旧窗口', modified: STARTED_AT + 500 });
  addConversation('win-live', { title: '运行窗口', modified: STARTED_AT - 1000 });

  writeRun(baseDirs.codex, 'codex-mix', {
    target: 'codex', agyConversationId: 'win-mix', startedAt: STARTED_AT + 1000, model: 'codex/mix',
  });
  writeRun(baseDirs.dsh, 'dsh-mix', {
    target: 'dsh', agyConversationId: 'win-mix', startedAt: STARTED_AT + 2000, model: 'dsh/mix',
  });
  writeRun(baseDirs.workbuddy, 'wb-mix', {
    target: 'workbuddy', agyConversationId: 'win-mix', startedAt: STARTED_AT + 3000, model: 'wb/mix',
  });
  writeRun(baseDirs.dsh, 'dup', {
    target: 'dsh', agyConversationId: 'win-mix', startedAt: STARTED_AT + 2500, model: 'dsh/dup',
  });
  writeRun(baseDirs.codex, 'dup', {
    target: 'codex', agyConversationId: 'win-old', startedAt: STARTED_AT + 500, model: 'codex/dup',
  });
  const liveStartedAt = STARTED_AT - 1000;
  writeRun(baseDirs.workbuddy, 'wb-live', {
    target: 'workbuddy', agyConversationId: 'win-live', status: 'running', pid: process.pid,
    mode: 'review', workdir: join(root, 'wb-work'), startedAt: liveStartedAt, model: 'wb/live',
  });
  writeRun(baseDirs.codex, 'codex-external', {
    target: 'codex', status: 'running', pid: process.pid, startedAt: STARTED_AT - 500, model: 'codex/ext',
  });

  const allWindows = await getMonitorSnapshot('all', {
    baseDirs, antigravityDir, windowId: ALL_WINDOWS_ID, includeDetail: false,
  });
  assert.equal(allWindows.target, 'all');
  assert.equal(allWindows.activeWindowId, ALL_WINDOWS_ID);
  assert.equal('detail' in allWindows, false);
  // Running tasks sort first in __all__, then pure time descending.
  assert.deepEqual(
    allWindows.runs.map((run) => `${run.target}:${run.runId}`),
    ['codex:codex-external', 'workbuddy:wb-live', 'workbuddy:wb-mix', 'dsh:dup', 'dsh:dsh-mix', 'codex:codex-mix', 'codex:dup'],
  );
  assert.equal(allWindows.windows.find((w) => w.conversationId === 'win-mix').runCount, 4);
  assert.equal(allWindows.windows.find((w) => w.conversationId === 'win-old').runCount, 1);
  assert.equal(allWindows.windows.find((w) => w.conversationId === 'win-live').runCount, 1);

  const mixed = await getMonitorSnapshot('all', { baseDirs, antigravityDir, windowId: 'win-mix' });
  assert.equal(mixed.activeWindowId, 'win-mix');
  assert.deepEqual(
    mixed.runs.map((run) => `${run.target}:${run.runId}`),
    ['workbuddy:wb-mix', 'dsh:dup', 'dsh:dsh-mix', 'codex:codex-mix'],
  );
  assert.equal(mixed.detail.summary.target, 'workbuddy');
  assert.deepEqual(mixed.otherRunningRun, {
    target: 'workbuddy',
    runId: 'wb-live',
    windowId: 'win-live',
    windowTitle: '运行窗口',
    mode: 'review',
    workdir: join(root, 'wb-work'),
    startedAt: liveStartedAt,
  });

  const dshDetail = await getMonitorSnapshot('all', {
    baseDirs, antigravityDir, windowId: 'win-mix', runId: 'dup', runTarget: 'dsh',
  });
  assert.equal(dshDetail.detail.summary.runId, 'dup');
  assert.equal(dshDetail.detail.summary.target, 'dsh');
  assert.equal(dshDetail.detail.summary.model, 'dsh/dup');

  const codexByRun = await getMonitorSnapshot('all', {
    baseDirs, antigravityDir, runId: 'dup', runTarget: 'codex', preferRunWindow: true,
  });
  assert.equal(codexByRun.activeWindowId, 'win-old');
  assert.equal(codexByRun.detail.summary.target, 'codex');
  assert.equal(codexByRun.detail.summary.model, 'codex/dup');

  const dshByRun = await getMonitorSnapshot('all', {
    baseDirs, antigravityDir, runId: 'dup', runTarget: 'dsh', preferRunWindow: true,
  });
  assert.equal(dshByRun.activeWindowId, 'win-mix');
  assert.equal(dshByRun.detail.summary.target, 'dsh');

  const mismatched = await getMonitorSnapshot('all', {
    baseDirs, antigravityDir, windowId: 'win-mix', runId: 'dup', runTarget: 'codex',
  });
  assert.equal(mismatched.detail, null);

  const tinyPaged = await getMonitorSnapshot('all', {
    baseDirs, antigravityDir, windowId: ALL_WINDOWS_ID, runId: 'dup', runTarget: 'dsh', limit: 1,
  });
  assert.equal(tinyPaged.runs.length, 1);
  assert.equal(tinyPaged.runs[0].target, 'dsh');
  assert.equal(tinyPaged.runs[0].runId, 'dup');
  assert.equal(tinyPaged.detail.summary.target, 'dsh');
});

test('config-store all-config validates and prechecks atomically before saving or resetting all targets', (t) => {
  const { root } = fixture(t);
  const baseDirs = {
    codex: join(root, 'all-codex'),
    dsh: join(root, 'all-dsh'),
    workbuddy: join(root, 'all-workbuddy'),
  };
  const clientHomeDirs = {
    codex: join(root, 'client-codex'),
    dsh: join(root, 'client-dsh'),
    workbuddy: join(root, 'client-workbuddy'),
  };
  const initial = getAllConfigPayload(baseDirs, clientHomeDirs);
  assert.equal(initial.target, 'all');
  assert.deepEqual(Object.keys(initial.configs), ['codex', 'dsh', 'workbuddy']);
  for (const target of MONITOR_TARGETS) {
    assert.equal(initial.configs[target].target, target);
    assert.equal(initial.configs[target].configPath, join(baseDirs[target], 'config.json'));
    assert.deepEqual(initial.configs[target].config, defaultConfigs[target]);
    assert.deepEqual(initial.configs[target].defaults, defaultConfigs[target]);
  }
  assert.deepEqual(resetAllConfig(baseDirs, clientHomeDirs), initial);
  for (const target of MONITOR_TARGETS) {
    assert.throws(() => lstatSync(baseDirs[target]), { code: 'ENOENT' });
  }

  const input = {
    codex: { workModel: '  codex/work  ', reviewModel: '\tcodex/review\n', effort: 'xhigh' },
    dsh: { workModel: ' dsh/work ', reviewModel: 'dsh/review', provider: 'workbuddy', effort: 'low' },
    workbuddy: { workModel: 'wb/work', reviewModel: 'wb/review', effort: 'max' },
  };
  const expected = {
    codex: { workModel: 'codex/work', reviewModel: 'codex/review', effort: 'xhigh' },
    dsh: {
      workModel: 'dsh/work',
      reviewModel: 'dsh/review',
      provider: 'workbuddy',
      workProvider: 'workbuddy',
      reviewProvider: 'workbuddy',
      effort: 'low',
      workEffort: 'low',
      reviewEffort: 'low',
    },
    workbuddy: { workModel: 'wb/work', reviewModel: 'wb/review', effort: 'max' },
  };

  assert.throws(
    () => saveAllConfig({ ...input, codex: { ...input.codex, workModel: 'bad;model' } }, baseDirs, clientHomeDirs),
    /^Error: Codex 配置无效：.*工作模型/,
  );
  assert.throws(
    () => saveAllConfig({ ...input, dsh: { ...input.dsh, effort: 'ultra' } }, baseDirs, clientHomeDirs),
    /^Error: DSH 配置无效：.*思考强度/,
  );
  assert.throws(
    () => saveAllConfig({ ...input, workbuddy: { ...input.workbuddy, effort: 'ultra' } }, baseDirs, clientHomeDirs),
    /^Error: WorkBuddy 配置无效：.*推理强度/,
  );
  for (const target of MONITOR_TARGETS) {
    assert.throws(() => lstatSync(baseDirs[target]), { code: 'ENOENT' });
  }

  const outside = join(root, 'outside');
  const outsideConfig = join(outside, 'config.json');
  const outsideRaw = '{"keep":true}\n';
  mkdirSync(outside);
  writeFileSync(outsideConfig, outsideRaw);
  mkdirSync(baseDirs.workbuddy);
  symlinkSync(outsideConfig, join(baseDirs.workbuddy, 'config.json'));
  assert.throws(
    () => saveAllConfig(input, baseDirs, clientHomeDirs),
    /^Error: WorkBuddy 配置无效：.*符号链接/,
  );
  assert.throws(() => lstatSync(baseDirs.codex), { code: 'ENOENT' });
  assert.throws(() => lstatSync(baseDirs.dsh), { code: 'ENOENT' });
  assert.ok(lstatSync(join(baseDirs.workbuddy, 'config.json')).isSymbolicLink());
  assert.equal(readFileSync(outsideConfig, 'utf8'), outsideRaw);
  rmSync(baseDirs.workbuddy, { recursive: true, force: true });

  mkdirSync(clientHomeDirs.dsh, { recursive: true });
  assert.throws(
    () => saveAllConfig(input, { ...baseDirs, dsh: clientHomeDirs.dsh }, clientHomeDirs),
    /^Error: DSH 配置无效：.*受保护/,
  );
  assert.throws(() => lstatSync(baseDirs.codex), { code: 'ENOENT' });
  assert.throws(() => lstatSync(baseDirs.dsh), { code: 'ENOENT' });

  mkdirSync(join(baseDirs.workbuddy, 'config.json'), { recursive: true });
  assert.throws(
    () => saveAllConfig(input, baseDirs, clientHomeDirs),
    /^Error: WorkBuddy 配置无效：.*普通文件/,
  );
  assert.throws(() => lstatSync(baseDirs.codex), { code: 'ENOENT' });
  assert.throws(() => lstatSync(baseDirs.dsh), { code: 'ENOENT' });
  rmSync(baseDirs.workbuddy, { recursive: true, force: true });

  const saved = saveAllConfig(input, baseDirs, clientHomeDirs);
  assert.equal(saved.target, 'all');
  assert.deepEqual(Object.keys(saved.configs), ['codex', 'dsh', 'workbuddy']);
  for (const target of MONITOR_TARGETS) {
    const configPath = join(baseDirs[target], 'config.json');
    assert.equal(saved.configs[target].target, target);
    assert.deepEqual(saved.configs[target].config, expected[target]);
    assert.equal(readFileSync(configPath, 'utf8'), JSON.stringify(expected[target], null, 2) + '\n');
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.equal(statSync(baseDirs[target]).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(baseDirs[target]), ['config.json']);
  }
  assert.deepEqual(getAllConfigPayload(baseDirs, clientHomeDirs), saved);

  mkdirSync(clientHomeDirs.codex, { recursive: true });
  assert.throws(
    () => resetAllConfig({ ...baseDirs, codex: clientHomeDirs.codex }, clientHomeDirs),
    /^Error: Codex 配置无效：.*受保护/,
  );
  for (const target of MONITOR_TARGETS) {
    assert.ok(existsSync(join(baseDirs[target], 'config.json')));
  }

  rmSync(join(baseDirs.dsh, 'config.json'));
  symlinkSync(outsideConfig, join(baseDirs.dsh, 'config.json'));
  assert.throws(
    () => resetAllConfig(baseDirs, clientHomeDirs),
    /^Error: DSH 配置无效：.*符号链接/,
  );
  assert.ok(existsSync(join(baseDirs.codex, 'config.json')));
  assert.ok(existsSync(join(baseDirs.workbuddy, 'config.json')));
  assert.ok(lstatSync(join(baseDirs.dsh, 'config.json')).isSymbolicLink());
  assert.equal(readFileSync(outsideConfig, 'utf8'), outsideRaw);
  rmSync(join(baseDirs.dsh, 'config.json'));

  assert.deepEqual(resetAllConfig(baseDirs, clientHomeDirs), initial);
  for (const target of MONITOR_TARGETS) {
    assert.throws(() => lstatSync(join(baseDirs[target], 'config.json')), { code: 'ENOENT' });
  }
});

test('fitPayloadUnderLimit keeps target "all" and otherRunningRun.target intact and drops optional extras safely', () => {
  const payload = {
    target: 'all',
    runs: [],
    windows: [{ conversationId: 'win', title: '旧', isActive: false, lastModifiedMs: 1, runCount: 1 }],
    activeWindowId: 'win',
    otherRunningRun: {
      target: 'workbuddy',
      runId: 'live',
      windowId: 'win2',
      windowTitle: '运行窗口',
      mode: 'review',
      workdir: '/tmp/work',
      startedAt: 1,
    },
  };
  const kept = fitPayloadUnderLimit(payload, 1000);
  assert.equal(kept.target, 'all');
  assert.equal(kept.otherRunningRun.target, 'workbuddy');
  const tight = fitPayloadUnderLimit(payload, 260);
  assert.equal(tight.target, 'all');
  assert.equal(tight.otherRunningRun, undefined);
});

test('MCP stdio target=all exposes and runs all seven suite tools end to end', async (t) => {
  const { root, antigravityDir } = fixture(t);
  const baseDirs = {
    codex: join(root, 'suite-codex'),
    dsh: join(root, 'suite-dsh'),
    workbuddy: join(root, 'suite-workbuddy'),
  };
  const clientHomeDirs = {
    codex: join(root, 'suite-client-codex'),
    dsh: join(root, 'suite-client-dsh'),
    workbuddy: join(root, 'suite-client-workbuddy'),
  };
  for (const dir of Object.values(baseDirs)) mkdirSync(join(dir, 'runs'), { recursive: true });
  for (const dir of Object.values(clientHomeDirs)) mkdirSync(dir, { recursive: true });
  const addConversation = createConversationDb(t, antigravityDir);
  addConversation('win-all', { title: '混合窗口', active: true, modified: STARTED_AT + 3000 });
  addConversation('win-other', { title: '其他窗口', modified: STARTED_AT + 500 });
  writeRun(baseDirs.codex, 'dup', {
    target: 'codex', agyConversationId: 'win-other', startedAt: STARTED_AT + 1000, model: 'codex/model',
  });
  writeRun(baseDirs.dsh, 'dup', {
    target: 'dsh', agyConversationId: 'win-all', startedAt: STARTED_AT + 2000, model: 'dsh/model',
  });
  writeRun(baseDirs.workbuddy, 'wb-run', {
    target: 'workbuddy', agyConversationId: 'win-all', startedAt: STARTED_AT + 1500, model: 'wb/model',
  });
  writeRun(baseDirs.workbuddy, 'wb-abort-target', {
    target: 'workbuddy', agyConversationId: 'win-other', status: 'completed', pid: 999999,
    startedAt: STARTED_AT + 1600, model: 'wb/model',
  });

  const serverPath = join(root, 'mcp-server.mjs');
  const htmlPath = join(root, 'monitor.html');
  writeFileSync(htmlPath, '<!doctype html><html><head><title>Ask 监控</title></head><body>suite monitor</body></html>');
  await build({
    entryPoints: ['src/mcp-server.ts'], outfile: serverPath, bundle: true, platform: 'node', format: 'esm',
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--target', 'all'],
    env: {
      AGY_DATA_DIR: antigravityDir,
      ASK_CODEX_HOME: baseDirs.codex,
      ASK_DSH_HOME: baseDirs.dsh,
      ASK_WORKBUDDY_HOME: baseDirs.workbuddy,
      ASK_MONITOR_HTML: htmlPath,
      CODEX_HOME: clientHomeDirs.codex,
      DSH_HOME: clientHomeDirs.dsh,
      CODEBUDDY_HOME: clientHomeDirs.workbuddy,
    },
  });
  const client = new Client({ name: 'suite-test-client', version: '1.0.0' });
  await client.connect(transport);
  try {
    assert.deepEqual(getTargetConfig('all'), {
      target: 'all',
      title: 'Ask 监控',
      serverName: 'ask-suite-monitor',
      resourceUri: 'ui://ask-suite/monitor.html',
      openToolName: 'open_ask_monitor',
      listToolName: 'ask_list_runs',
      detailToolName: 'ask_get_run_detail',
      abortToolName: 'ask_abort_run',
      getConfigToolName: 'ask_get_config',
      saveConfigToolName: 'ask_save_config',
      resetConfigToolName: 'ask_reset_config',
    });

    const toolsRes = await client.listTools();
    const toolNames = toolsRes.tools.map((tool) => tool.name).sort();
    assert.deepEqual(toolNames, [
      'ask_abort_run',
      'ask_get_config',
      'ask_get_run_detail',
      'ask_list_runs',
      'ask_reset_config',
      'ask_save_config',
      'open_ask_monitor',
    ]);
    const openTool = toolsRes.tools.find((tool) => tool.name === 'open_ask_monitor');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://ask-suite/monitor.html');
    for (const name of [
      'ask_list_runs', 'ask_get_run_detail', 'ask_abort_run',
      'ask_get_config', 'ask_save_config', 'ask_reset_config',
    ]) {
      const tool = toolsRes.tools.find((entry) => entry.name === name);
      assert.deepEqual(tool?._meta?.ui?.visibility, ['app'], name);
    }

    const resList = await client.listResources();
    assert.ok(resList.resources.some((resource) => resource.uri === 'ui://ask-suite/monitor.html'));
    const htmlRes = await client.readResource({ uri: 'ui://ask-suite/monitor.html' });
    assert.equal(htmlRes.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlRes.contents[0].text.includes('Ask 监控'));

    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
      return result.structuredContent;
    };

    const opened = await call('open_ask_monitor', { conversationId: 'win-all' });
    assert.equal(opened.target, 'all');
    assert.equal(opened.activeWindowId, 'win-all');
    assert.deepEqual(opened.runs.map((run) => `${run.target}:${run.runId}`), ['dsh:dup', 'workbuddy:wb-run']);
    assert.equal(opened.windows.find((w) => w.conversationId === 'win-all').runCount, 2);
    assert.equal(opened.windows.find((w) => w.conversationId === 'win-other').runCount, 2);

    const openedByTarget = await call('open_ask_monitor', { runId: 'dup', target: 'codex' });
    assert.equal(openedByTarget.activeWindowId, 'win-other');
    assert.equal(openedByTarget.detail.summary.target, 'codex');
    const openedByDsh = await call('open_ask_monitor', { runId: 'dup', target: 'dsh' });
    assert.equal(openedByDsh.activeWindowId, 'win-all');
    assert.equal(openedByDsh.detail.summary.target, 'dsh');

    const listed = await call('ask_list_runs', { limit: 10, windowId: ALL_WINDOWS_ID });
    assert.equal(listed.target, 'all');
    assert.equal(listed.activeWindowId, ALL_WINDOWS_ID);
    assert.equal('detail' in listed, false);
    assert.deepEqual(listed.runs.map((run) => `${run.target}:${run.runId}`), [
      'dsh:dup',
      'workbuddy:wb-abort-target',
      'workbuddy:wb-run',
      'codex:dup',
    ]);

    const codexDetail = await call('ask_get_run_detail', {
      runId: 'dup', target: 'codex', windowId: ALL_WINDOWS_ID,
    });
    assert.equal(codexDetail.target, 'all');
    assert.equal(codexDetail.detail.summary.target, 'codex');
    assert.equal(codexDetail.detail.summary.runId, 'dup');
    const dshDetail = await call('ask_get_run_detail', {
      runId: 'dup', target: 'dsh', windowId: ALL_WINDOWS_ID,
    });
    assert.equal(dshDetail.detail.summary.target, 'dsh');
    assert.equal(dshDetail.detail.summary.runId, 'dup');

    const abortFound = await client.callTool({
      name: 'ask_abort_run', arguments: { runId: 'wb-abort-target', target: 'workbuddy' },
    });
    assert.equal(abortFound.isError, true);
    assert.match(abortFound.content[0].text, /该任务已经结束/);
    assert.equal(abortFound.structuredContent.ok, false);
    const abortWrongEngine = await client.callTool({
      name: 'ask_abort_run', arguments: { runId: 'wb-abort-target', target: 'codex' },
    });
    assert.equal(abortWrongEngine.isError, true);
    assert.match(abortWrongEngine.content[0].text, /未找到对应任务记录/);
    assert.equal(abortWrongEngine.structuredContent.ok, false);

    const initialConfig = await call('ask_get_config');
    assert.equal(initialConfig.target, 'all');
    assert.deepEqual(Object.keys(initialConfig.configs), ['codex', 'dsh', 'workbuddy']);
    for (const target of MONITOR_TARGETS) {
      assert.equal(initialConfig.configs[target].target, target);
      assert.equal(initialConfig.configs[target].configPath, join(baseDirs[target], 'config.json'));
      assert.deepEqual(initialConfig.configs[target].config, defaultConfigs[target]);
      assert.deepEqual(initialConfig.configs[target].defaults, defaultConfigs[target]);
    }

    const allInput = {
      codex: { workModel: 'codex/work', reviewModel: 'codex/review', effort: 'low' },
      dsh: {
        workModel: 'dsh/work', reviewModel: 'dsh/review', provider: 'workbuddy',
        workProvider: 'workbuddy', reviewProvider: 'deepseek-official', workEffort: 'low', reviewEffort: 'xhigh',
      },
      workbuddy: { workModel: 'wb/work', reviewModel: 'wb/review', effort: 'minimal' },
    };
    const expectedDsh = {
      workModel: 'dsh/work',
      reviewModel: 'dsh/review',
      provider: 'workbuddy',
      workProvider: 'workbuddy',
      reviewProvider: 'deepseek-official',
      effort: 'low',
      workEffort: 'low',
      reviewEffort: 'xhigh',
    };
    const saved = await call('ask_save_config', allInput);
    assert.equal(saved.ok, true);
    assert.equal(saved.target, 'all');
    assert.deepEqual(saved.configs.codex.config, allInput.codex);
    assert.deepEqual(saved.configs.dsh.config, expectedDsh);
    assert.deepEqual(saved.configs.workbuddy.config, allInput.workbuddy);
    assert.deepEqual(JSON.parse(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8')), allInput.codex);
    assert.deepEqual(JSON.parse(readFileSync(join(baseDirs.dsh, 'config.json'), 'utf8')), expectedDsh);
    assert.deepEqual(JSON.parse(readFileSync(join(baseDirs.workbuddy, 'config.json'), 'utf8')), allInput.workbuddy);
    const reread = await call('ask_get_config');
    assert.deepEqual(reread.configs, saved.configs);

    const invalidSave = await client.callTool({
      name: 'ask_save_config',
      arguments: { ...allInput, codex: { ...allInput.codex, workModel: 'bad;model' } },
    });
    assert.equal(invalidSave.isError, true);
    assert.match(invalidSave.content[0].text, /Codex 配置无效：/);
    assert.deepEqual(JSON.parse(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8')), allInput.codex);
    assert.deepEqual(JSON.parse(readFileSync(join(baseDirs.dsh, 'config.json'), 'utf8')), expectedDsh);

    const reset = await call('ask_reset_config');
    assert.equal(reset.ok, true);
    assert.equal(reset.target, 'all');
    for (const target of MONITOR_TARGETS) {
      assert.deepEqual(reset.configs[target].config, defaultConfigs[target]);
      assert.throws(() => lstatSync(join(baseDirs[target], 'config.json')), { code: 'ENOENT' });
    }
    assert.deepEqual(await call('ask_get_config'), initialConfig);
  } finally {
    await client.close();
  }
});

test('saveAllConfig and resetAllConfig enforce atomicity, distinct dirs, and cross-engine clientHome protection', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ask-mon-all-guard-'));
  t.after(() => {
    for (const dir of ['codex', 'dsh', 'workbuddy']) {
      try { chmodSync(join(root, dir), 0o755); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  });

  const baseDirs = {
    codex: join(root, 'codex'),
    dsh: join(root, 'dsh'),
    workbuddy: join(root, 'workbuddy'),
  };
  const clientHomeDirs = {
    codex: join(root, 'native-codex'),
    dsh: join(root, 'native-dsh'),
    workbuddy: join(root, 'native-wb'),
  };
  for (const d of [...Object.values(baseDirs), ...Object.values(clientHomeDirs)]) {
    mkdirSync(d, { recursive: true });
  }

  const initialInput = {
    codex: { workModel: 'gpt-6.2-sol', reviewModel: 'gpt-6.2-astra', effort: 'medium' },
    dsh: { workModel: 'deepseek-v4.1-flash', reviewModel: 'deepseek-v4-pro', workProvider: 'workbuddy', reviewProvider: 'workbuddy', workEffort: 'low', reviewEffort: 'high' },
    workbuddy: { workModel: 'hy4flash-free', reviewModel: 'hy4std', effort: 'high' },
  };
  saveAllConfig(initialInput, baseDirs, clientHomeDirs);
  const beforeCodex = readFileSync(join(baseDirs.codex, 'config.json'), 'utf8');
  const beforeDsh = readFileSync(join(baseDirs.dsh, 'config.json'), 'utf8');
  const beforeWb = readFileSync(join(baseDirs.workbuddy, 'config.json'), 'utf8');

  const nextInput = {
    codex: { workModel: 'gpt-6.2-sol-sale', reviewModel: 'gpt-6.2-astra-sale', effort: 'xhigh' },
    dsh: { workModel: 'deepseek-flash', reviewModel: 'deepseek-v4-pro', workProvider: 'deepseek-official', reviewProvider: 'deepseek-official', workEffort: 'medium', reviewEffort: 'max' },
    workbuddy: { workModel: 'glm-5.4', reviewModel: 'kimi-k3.1-pro', effort: 'max' },
  };

  // 1. Overlapping baseDirs rejected before touching any file
  assert.throws(
    () => saveAllConfig(nextInput, { codex: baseDirs.codex, dsh: baseDirs.codex, workbuddy: baseDirs.workbuddy }, clientHomeDirs),
    /不能重合/,
  );
  assert.throws(
    () => resetAllConfig({ codex: baseDirs.codex, dsh: baseDirs.codex, workbuddy: baseDirs.workbuddy }, clientHomeDirs),
    /不能重合/,
  );
  assert.equal(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8'), beforeCodex);

  // 2. Cross-engine custom clientHomeDirs protection (dsh baseDir -> codex native dir)
  const sentinelPath = join(clientHomeDirs.codex, 'config.json');
  writeFileSync(sentinelPath, '{"sentinel":true}\n');
  assert.throws(
    () => saveAllConfig(nextInput, { codex: baseDirs.codex, dsh: clientHomeDirs.codex, workbuddy: baseDirs.workbuddy }, clientHomeDirs),
    /DSH 配置无效：.*受保护/,
  );
  assert.throws(
    () => resetAllConfig({ codex: baseDirs.codex, dsh: clientHomeDirs.codex, workbuddy: baseDirs.workbuddy }, clientHomeDirs),
    /DSH 配置无效：.*受保护/,
  );
  assert.equal(readFileSync(sentinelPath, 'utf8'), '{"sentinel":true}\n');
  assert.equal(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8'), beforeCodex);

  // 3. Read-only WorkBuddy directory keeps Codex & DSH untouched on both saveAllConfig and resetAllConfig
  if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
    chmodSync(baseDirs.workbuddy, 0o555);
    try {
      assert.throws(() => saveAllConfig(nextInput, baseDirs, clientHomeDirs), /WorkBuddy 配置保存失败/);
      assert.equal(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8'), beforeCodex);
      assert.equal(readFileSync(join(baseDirs.dsh, 'config.json'), 'utf8'), beforeDsh);
      assert.equal(readFileSync(join(baseDirs.workbuddy, 'config.json'), 'utf8'), beforeWb);

      assert.throws(() => resetAllConfig(baseDirs, clientHomeDirs), /WorkBuddy 配置删除失败/);
      assert.equal(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8'), beforeCodex);
      assert.equal(readFileSync(join(baseDirs.dsh, 'config.json'), 'utf8'), beforeDsh);
      assert.equal(readFileSync(join(baseDirs.workbuddy, 'config.json'), 'utf8'), beforeWb);
    } finally {
      chmodSync(baseDirs.workbuddy, 0o755);
    }
  }

  // 4. Partial saveAllConfig updates ONLY the provided engine without overwriting concurrent edits
  saveAllConfig({ workbuddy: nextInput.workbuddy }, baseDirs, clientHomeDirs);
  assert.equal(readFileSync(join(baseDirs.codex, 'config.json'), 'utf8'), beforeCodex);
  assert.equal(readFileSync(join(baseDirs.dsh, 'config.json'), 'utf8'), beforeDsh);
  assert.deepEqual(JSON.parse(readFileSync(join(baseDirs.workbuddy, 'config.json'), 'utf8')), nextInput.workbuddy);

  // 5. Dangling parent symlink aliasing on first dir creation is rejected before writing
  const aliasRoot = join(root, 'alias-case');
  mkdirSync(aliasRoot);
  const newTarget = join(aliasRoot, 'new-parent');
  const danglingLink = join(aliasRoot, 'link-parent');
  symlinkSync(newTarget, danglingLink);
  const aliasDirs = {
    codex: join(newTarget, 'ask'),
    dsh: join(danglingLink, 'ask'),
    workbuddy: join(aliasRoot, 'wb'),
  };
  assert.throws(() => saveAllConfig(nextInput, aliasDirs, clientHomeDirs), /不能重合/);
  assert.equal(existsSync(join(aliasDirs.codex, 'config.json')), false);
});

test('single shipped HTML injects runtime target for single-target MCP servers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ask-mon-runtime-html-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const serverOut = join(root, 'mcp-server.mjs');
  const htmlPath = join(root, 'monitor.html');
  await build({
    entryPoints: ['src/mcp-server.ts'],
    outfile: serverOut,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
  });
  writeFileSync(htmlPath, '<!doctype html><html><head><title>Ask 监控</title></head><body><script>/*bundle*/</script></body></html>');

  for (const singleTarget of ['codex', 'dsh', 'workbuddy']) {
    const cfg = getTargetConfig(singleTarget);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverOut, '--target', singleTarget],
      env: {
        ...process.env,
        ASK_MONITOR_HTML: htmlPath,
        ANTIGRAVITY_DIR: join(root, 'agy'),
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: `runtime-${singleTarget}`, version: '1.0.0' });
    await client.connect(transport);
    try {
      const htmlRes = await client.readResource({ uri: cfg.resourceUri });
      const htmlText = htmlRes.contents[0].text;
      assert.ok(htmlText.includes(`window.__ASK_MONITOR_RUNTIME__=${JSON.stringify({ target: singleTarget, title: cfg.title })};`));
      assert.ok(htmlText.indexOf('window.__ASK_MONITOR_RUNTIME__') < htmlText.indexOf('/*bundle*/'));
    } finally {
      await client.close();
    }
  }
});
