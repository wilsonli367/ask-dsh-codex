import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { collectWorkdirDiff } from '../src/git-diff.ts';
import { fitPayloadUnderLimit } from '../src/payload-limit.ts';
import { parseCodexEvents, parseDshEvents } from '../src/parsers.ts';
import { abortRun, getRunDetail, listRuns } from '../src/runs-store.ts';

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

test('runs-store isolates dsh and sol and safely aborts verified process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-mon-store-'));
  try {
    const dshBase = join(root, 'dsh');
    const solBase = join(root, 'sol');
    mkdirSync(join(dshBase, 'runs'), { recursive: true });
    mkdirSync(join(solBase, 'runs'), { recursive: true });

    mkdirSync(join(root, 'bin'), { recursive: true });
    const fakeDsh = join(root, 'bin', 'dsh');
    symlinkSync(process.execPath, fakeDsh);
    const child = spawn(fakeDsh, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
    });
    assert.ok(child.pid);

    const bogusChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)', '--', 'dsh'], {
      stdio: 'ignore',
    });
    assert.ok(bogusChild.pid);

    try {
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
          startedAt: Date.now(),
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

      const dshRuns = listRuns('dsh', dshBase);
      const solRuns = listRuns('codex', solBase);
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

      const isolatedDetail = await getRunDetail('dsh', 'stale-pid', dshBase);
      assert.equal(isolatedDetail?.finalText, '');

      const goodAbort = await abortRun('dsh', 'run-dsh-1', dshBase);
      assert.equal(goodAbort.ok, true);

      const detail = await getRunDetail('dsh', 'run-dsh-1', dshBase);
      assert.equal(detail?.summary.status, 'aborted');
    } finally {
      try { child.kill('SIGKILL'); } catch {}
      try { bogusChild.kill('SIGKILL'); } catch {}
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
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(join(repo, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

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
      finalText: bigChunk,
      diff: { isGitRepo: true, files: [], totalFiles: 0, truncated: false },
    },
  });
  const byteLen = Buffer.byteLength(JSON.stringify(capped), 'utf8');
  assert.ok(byteLen <= 750 * 1024, `Payload too large: ${byteLen}`);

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
  const cappedList = fitPayloadUnderLimit({ target: 'dsh', runs: hugeRuns }, 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(cappedList), 'utf8') <= 4096);
});

const PLUGINS_DIR = process.env.GEMINI_PLUGINS_DIR || join(homedir(), '.gemini', 'config', 'plugins');

for (const cfg of [
  {
    target: 'dsh',
    serverPath: join(PLUGINS_DIR, 'ask-dsh', 'dist', 'mcp-server.mjs'),
    openTool: 'open_dsh_monitor',
    uri: 'ui://ask-dsh/monitor.html',
    title: 'DSH 监控',
  },
  {
    target: 'codex',
    serverPath: join(PLUGINS_DIR, 'ask-codex', 'dist', 'mcp-server.mjs'),
    openTool: 'open_codex_monitor',
    uri: 'ui://ask-codex/monitor.html',
    title: 'Codex 监控',
  },
]) {
  test(`MCP stdio handshake & resource check for ${cfg.target}`, async () => {
    assert.ok(existsSync(cfg.serverPath), `Missing server bundle: ${cfg.serverPath}`);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cfg.serverPath, '--target', cfg.target],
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

      const callRes = await client.callTool({ name: cfg.openTool, arguments: {} });
      assert.equal(callRes.isError ?? false, false);
      assert.equal(callRes.structuredContent?.target, cfg.target);
    } finally {
      await client.close();
    }
  });
}
