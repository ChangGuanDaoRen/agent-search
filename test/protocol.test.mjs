// MCP 协议规范与真实 stdio 子进程：版本协商、通知不回复、错误分类、并发与取消、日志隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../src/errors.mjs';
import { createApp, createMcpProtocol, SUPPORTED_PROTOCOL_VERSIONS } from '../server.mjs';
import { testConfig, waitFor } from '../scripts/test-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');

function makeProtocol({ config = testConfig(), tools = [], callTool = async () => ({ ok: true }), logger = () => {} } = {}) {
  const sent = [];
  const protocol = createMcpProtocol({
    config,
    tools,
    callTool,
    logger,
    send: (obj) => sent.push(obj),
  });
  const send = (obj) => protocol.handleLine(JSON.stringify(obj));
  return { protocol, sent, send };
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test('协议：initialize 版本协商、ping、tools/list、id 类型与通知不回复', async () => {
  const tools = [{ name: 'search', description: 'x', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, openWorldHint: true } }];
  const { sent, send } = makeProtocol({ tools });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await waitFor(() => sent.some((m) => m.id === 1));
  assert.equal(sent.find((m) => m.id === 1).result.protocolVersion, '2025-06-18');
  assert.equal(sent.find((m) => m.id === 1).result.serverInfo.name, 'search');
  assert.equal(sent.find((m) => m.id === 1).result.serverInfo.version, '1.0.0');
  assert.deepEqual(sent.find((m) => m.id === 1).result.capabilities, { tools: { listChanged: false } });
  assert.match(sent.find((m) => m.id === 1).result.instructions, /不可信外部内容/);

  send({ jsonrpc: '2.0', id: 'abc', method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  await waitFor(() => sent.some((m) => m.id === 'abc'));
  assert.equal(sent.find((m) => m.id === 'abc').result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);

  send({ jsonrpc: '2.0', id: null, method: 'ping' });
  await waitFor(() => sent.some((m) => m.id === null));
  assert.deepEqual(sent.find((m) => m.id === null).result, {});

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await waitFor(() => sent.some((m) => m.id === 2));
  assert.deepEqual(sent.find((m) => m.id === 2).result.tools, tools);

  const before = sent.length;
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } });
  send({ jsonrpc: '2.0', method: 'notifications/unknown' });
  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: 'bad' });
  await settle();
  assert.equal(sent.length, before, '通知不得回复');
});

test('协议：JSON 解析错误、非法请求、未知方法与无效参数分类正确', async () => {
  const { sent, protocol, send } = makeProtocol();
  protocol.handleLine('{not json');
  assert.equal(sent[0].error.code, -32700);
  assert.equal(sent[0].id, null);

  protocol.handleLine('null');
  assert.equal(sent.at(-1).error.code, -32600);
  assert.equal(sent.at(-1).id, null);

  send({ jsonrpc: '1.0', id: 1, method: 'ping' });
  assert.equal(sent.at(-1).error.code, -32600);
  assert.equal(sent.at(-1).id, 1);

  send({ jsonrpc: '2.0', id: 2 });
  assert.equal(sent.at(-1).error.code, -32600);

  send({ jsonrpc: '2.0', id: 3, method: 'ping', params: 'bad' });
  assert.equal(sent.at(-1).error.code, -32602);

  send({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
  assert.equal(sent.at(-1).error.code, -32600);
  assert.equal(sent.at(-1).id, null);

  send({ jsonrpc: '2.0', id: 4, method: 'unknown/method' });
  await waitFor(() => sent.some((m) => m.id === 4));
  assert.equal(sent.find((m) => m.id === 4).error.code, -32601);

  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: 'bad' });
  await waitFor(() => sent.some((m) => m.id === 5));
  assert.equal(sent.find((m) => m.id === 5).error.code, -32602);

  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'fetch', arguments: 'bad' } });
  await waitFor(() => sent.some((m) => m.id === 6));
  assert.equal(sent.find((m) => m.id === 6).error.code, -32602);
});

test('协议：tools/call 成功与工具级失败；参数校验与工具结果结构', async () => {
  const calls = [];
  const { sent, send } = makeProtocol({
    tools: [{ name: 'search' }, { name: 'fetch' }],
    callTool: async (name, args, { signal }) => {
      calls.push({ name, args, signal });
      if (name === 'fetch' && args.url === 'bad') throw new AppError('FETCH_BAD_URL', 'URL 不合法');
      return { ok: true, name, args };
    },
  });
  send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'search', arguments: { query: 'x' } } });
  await waitFor(() => sent.some((m) => m.id === 10));
  const ok = sent.find((m) => m.id === 10).result;
  assert.ok(!ok.isError);
  assert.deepEqual(JSON.parse(ok.content[0].text), { ok: true, name: 'search', args: { query: 'x' } });
  assert.ok(calls[0].signal instanceof AbortSignal);

  send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'fetch', arguments: { url: 'bad' } } });
  await waitFor(() => sent.some((m) => m.id === 11));
  const failed = sent.find((m) => m.id === 11).result;
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /FETCH_BAD_URL/);
  assert.match(failed.content[0].text, /URL 不合法/);
});

test('协议：并发请求上限与取消通知中止正在执行的请求且不回复', async () => {
  const pending = [];
  const signals = [];
  const { sent, send, protocol } = makeProtocol({
    config: testConfig({ SEARCH_MAX_MCP_INFLIGHT: '2' }),
    callTool: (name, args, { signal }) => new Promise((resolve, reject) => {
      signals.push(signal);
      pending.push({ name, args, resolve, reject, signal });
      signal.addEventListener('abort', () => reject(new AppError('ABORTED', '取消')), { once: true });
    }),
  });
  send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'search', arguments: { query: 'a' } } });
  send({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'search', arguments: { query: 'b' } } });
  await waitFor(() => pending.length === 2);
  assert.equal(protocol.inFlightCount(), 2);

  send({ jsonrpc: '2.0', id: 22, method: 'ping' });
  await waitFor(() => sent.some((m) => m.id === 22));
  assert.equal(sent.find((m) => m.id === 22).error.code, -32000);

  pending[0].resolve({ ok: 'first' });
  pending[1].resolve({ ok: 'second' });
  await waitFor(() => sent.some((m) => m.id === 20) && sent.some((m) => m.id === 21));
  assert.ok(sent.some((m) => m.id === 20 && m.result.content[0].text.includes('first')));
  assert.ok(sent.some((m) => m.id === 21 && m.result.content[0].text.includes('second')));
  await waitFor(() => protocol.inFlightCount() === 0);

  // 取消：请求被中止且不发响应
  send({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'search', arguments: { query: 'cancel' } } });
  await waitFor(() => pending.length === 3);
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 30 } });
  await waitFor(() => signals[2].aborted === true);
  await settle(50);
  assert.equal(sent.some((m) => m.id === 30), false, '已取消请求不应回复');
  assert.equal(protocol.inFlightCount(), 0);

  send({ jsonrpc: '2.0', id: 31, method: 'ping' });
  await waitFor(() => sent.some((m) => m.id === 31));
  assert.deepEqual(sent.find((m) => m.id === 31).result, {});
});

test('createApp：search 返回统一结构，fetch 校验与转发；工具注解与描述符合 MCP 安全提示', async () => {
  const config = testConfig({ BRAVE_API_KEY: 'secret-for-app-test-123' });
  const calls = [];
  const app = createApp({
    config,
    transport: {},
    searchService: {
      providerIds: () => ['bing', 'ddg', 'ddg-lite', 'brave'],
      async search(args) {
        calls.push(args);
        return {
          provider: 'bing',
          results: [{ title: 'T', url: 'https://example.com', snippet: 'S', publishedAt: null, rank: 1 }],
          attempts: [{ provider: 'bing', ok: true, results: 1 }],
          ignoredParams: ['freshness'],
        };
      },
    },
    fetchImpl: async (url, options) => {
      calls.push({ fetch: url, maxChars: options.maxChars });
      return { url, finalUrl: url, title: '', status: 200, contentType: 'text/html', publishedAt: null, text: 'ok', chars: 2, truncated: false };
    },
  });

  const searchTool = app.tools.find((t) => t.name === 'search');
  const fetchTool = app.tools.find((t) => t.name === 'fetch');
  assert.deepEqual(searchTool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(fetchTool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.match(searchTool.description, /不可信外部数据/);
  assert.match(fetchTool.description, /不可信外部数据/);
  assert.deepEqual(searchTool.inputSchema.properties.provider.enum, ['bing', 'ddg', 'ddg-lite', 'brave']);

  const search = await app.callTool('search', { query: ' q ', count: 2, freshness: 'day' });
  assert.deepEqual(search, {
    query: 'q',
    provider: 'bing',
    results: [{ title: 'T', url: 'https://example.com', snippet: 'S', publishedAt: null, rank: 1 }],
    attempts: [{ provider: 'bing', ok: true, results: 1 }],
    ignoredParams: ['freshness'],
  });
  assert.equal(calls[0].query, ' q ');

  const fetched = await app.callTool('fetch', { url: ' https://example.com/a ', maxChars: 500 });
  assert.equal(fetched.url, 'https://example.com/a');
  assert.equal(calls[1].maxChars, 500);

  await assert.rejects(() => app.callTool('fetch', { url: 'file:///etc/passwd' }), (error) => error.code === 'FETCH_BAD_URL');
  await assert.rejects(() => app.callTool('fetch', { url: 'https://example.com', maxChars: 100 }), (error) => error.code === 'FETCH_INVALID_MAX_CHARS');
  await assert.rejects(() => app.callTool('search', { query: '' }), (error) => error.code === 'SEARCH_NO_QUERY');
  await assert.rejects(() => app.callTool('nope', {}), (error) => error.code === 'UNKNOWN_TOOL');
  await assert.rejects(() => app.callTool('search', []), (error) => error.code === 'INVALID_ARGUMENTS');
});

test('真实 stdio 子进程：初始化/tools/list/错误分类、通知无回复、stdout 只有 JSON-RPC、stdin 关闭正常退出', async () => {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, BRAVE_API_KEY: '', SEARCH_TIMEOUT_MS: '2000' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdoutRaw = '';
  let stderr = '';
  const messages = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => { stdoutRaw += chunk; });
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    messages.push(line);
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`超时：${method}`)), 6000);
    const check = setInterval(() => {
      const found = messages.find((line) => {
        try { const msg = JSON.parse(line); return msg.id === id; } catch { return false; }
      });
      if (found) { clearTimeout(timer); clearInterval(check); resolve(JSON.parse(found)); }
    }, 10);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.version, '1.0.0');
    const list = await request('tools/list', {});
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['fetch', 'search']);
    for (const tool of list.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.openWorldHint, true);
      assert.match(tool.description, /不可信外部数据/);
    }
    const ping = await request('ping', {});
    assert.deepEqual(ping.result, {});

    // 通知不回复
    const before = messages.length;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await settle(80);
    assert.equal(messages.length, before);

    // 坏 JSON 返回可解析的 -32700
    child.stdin.write('{bad json\n');
    await waitFor(() => messages.length > before);
    const parseErr = JSON.parse(messages.at(-1));
    assert.equal(parseErr.error.code, -32700);
    assert.equal(parseErr.id, null);

    const badFetch = await request('tools/call', { name: 'fetch', arguments: { url: 'file:///etc/passwd' } });
    assert.equal(badFetch.result.isError, true);
    assert.match(badFetch.result.content[0].text, /FETCH_BAD_URL/);

    const emptySearch = await request('tools/call', { name: 'search', arguments: { query: '   ' } });
    assert.equal(emptySearch.result.isError, true);
    assert.match(emptySearch.result.content[0].text, /SEARCH_NO_QUERY/);

    const braveMissing = await request('tools/call', { name: 'search', arguments: { query: 'x', provider: 'brave' } });
    assert.equal(braveMissing.result.isError, true);
    assert.match(braveMissing.result.content[0].text, /BRAVE_API_KEY_MISSING/);

    const unknown = await request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknown.result.isError, true);
    assert.match(unknown.result.content[0].text, /UNKNOWN_TOOL/);

    const invalidArgs = await request('tools/call', { name: 'fetch', arguments: 'bad' });
    assert.equal(invalidArgs.error.code, -32602);

    // stdout 每行都必须是 JSON-RPC 消息
    for (const line of messages) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, '2.0', line);
    }
    // 关闭 stdin 正常退出
    const exitPromise = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    const exitCode = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('子进程未退出')), 3000)),
    ]);
    assert.equal(exitCode, 0);
  } finally {
    rl.close();
    try { child.kill(); } catch { /* 已退出 */ }
  }
});

test('真实 stdio 子进程：配置非法以退出码 2 退出，错误走 stderr，stdout 为空', async () => {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, SEARCH_TIMEOUT_MS: 'abc' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /配置错误/);
  assert.match(stderr, /SEARCH_TIMEOUT_MS/);
});
