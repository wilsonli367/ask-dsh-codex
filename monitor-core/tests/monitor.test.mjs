import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { defaultAntigravityDir } from '../src/agy-windows.ts';
import { collectWorkdirDiff } from '../src/git-diff.ts';
import { fitPayloadUnderLimit } from '../src/payload-limit.ts';
import { parseCodexEvents, parseDshEvents } from '../src/parsers.ts';
import { abortRun, getMonitorSnapshot, getRunDetail, listRuns } from '../src/runs-store.ts';
import { ALL_WINDOWS_ID } from '../src/types.ts';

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
]) {
  test(`MCP stdio handshake & resource check for ${cfg.target}`, async (t) => {
    const { root, baseDir, antigravityDir } = windowFixture(t);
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
        ASK_MONITOR_HTML: htmlPath,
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

      if (cfg.target === 'codex') {
        const call = async (name, args) => {
          const result = await client.callTool({ name, arguments: args });
          assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
          return result.structuredContent;
        };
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
    } finally {
      await client.close();
    }
  });
}
