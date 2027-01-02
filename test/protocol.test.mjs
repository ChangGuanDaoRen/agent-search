// MCP 协议规范与真实 stdio 子进程：版本协商、通知不回复、错误分类、并发与取消、日志隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../src/errors.mjs';
import {
  createApp, createMcpProtocol, LEGACY_PROTOCOL_VERSIONS, MODERN_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, SERVER_VERSION, isValidRequestId,
} from '../server.mjs';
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
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: legacyInitParams() });
  await waitFor(() => sent.some((m) => m.id === 1));
  assert.equal(sent.find((m) => m.id === 1).result.protocolVersion, '2025-06-18');
  assert.equal(sent.find((m) => m.id === 1).result.serverInfo.name, 'search');
  assert.equal(sent.find((m) => m.id === 1).result.serverInfo.version, SERVER_VERSION);
  assert.equal(sent.find((m) => m.id === 1).result.protocolVersion, '2025-06-18');
  assert.equal('resultType' in sent.find((m) => m.id === 1).result, false, '旧版响应不得加入 resultType');
  assert.deepEqual(sent.find((m) => m.id === 1).result.capabilities, { tools: { listChanged: false } });
  assert.match(sent.find((m) => m.id === 1).result.instructions, /不可信外部内容/);

  send({ jsonrpc: '2.0', id: 'abc', method: 'initialize', params: legacyInitParams({ protocolVersion: '1999-01-01' }) });
  await waitFor(() => sent.some((m) => m.id === 'abc'));
  assert.equal(sent.find((m) => m.id === 'abc').result.protocolVersion, LEGACY_PROTOCOL_VERSIONS[0]);

  send({ jsonrpc: '2.0', id: 0, method: 'ping' });
  await waitFor(() => sent.some((m) => m.id === 0));
  assert.deepEqual(sent.find((m) => m.id === 0).result, {});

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
  assert.match(fetchTool.description, /application\/json/);
  assert.match(fetchTool.description, /text\/markdown/);
  assert.match(fetchTool.description, /application\/\*\+json/);
  assert.match(fetchTool.description, /不支持 PDF、图片等二进制/);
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
    env: { ...process.env, BRAVE_API_KEY: '', SEARCH_TIMEOUT_MS: '2000', SEARCH_CACHE: '0' },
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
    const init = await request('initialize', legacyInitParams());
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.version, '1.1.0');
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


/* -------------------- P0：请求 ID / 重复 ID / 取消槽位 / 关闭 -------------------- */

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
};
const modernParams = (extra = {}) => ({ ...extra, _meta: { ...MODERN_META } });
const legacyInitParams = (extra = {}) => ({
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0.0' },
  ...extra,
});

test('请求 ID 严格校验：只接受字符串或安全整数，null/小数/非安全整数/对象/数组/布尔都拒绝且不执行', async () => {
  assert.equal(isValidRequestId('abc'), true);
  assert.equal(isValidRequestId(0), true);
  assert.equal(isValidRequestId(-1), true);
  assert.equal(isValidRequestId(Number.MAX_SAFE_INTEGER), true);
  assert.equal(isValidRequestId(null), false);
  assert.equal(isValidRequestId(1.5), false);
  assert.equal(isValidRequestId(Number.MAX_SAFE_INTEGER + 1), false);
  assert.equal(isValidRequestId({}), false);
  assert.equal(isValidRequestId([]), false);
  assert.equal(isValidRequestId(true), false);

  let calls = 0;
  const { sent, send, protocol } = makeProtocol({ callTool: async () => { calls += 1; return { ok: true }; } });
  for (const badId of [null, 1.5, 9007199254740992, { bad: true }, [], true]) {
    send({ jsonrpc: '2.0', id: badId, method: 'tools/call', params: { name: 'search', arguments: { query: 'x' } } });
    const response = sent.at(-1);
    assert.equal(response.error.code, -32600, JSON.stringify(badId));
    assert.equal(response.id, null, JSON.stringify(badId));
  }
  protocol.handleLine('{"jsonrpc":"2.0","id":1e400,"method":"ping"}');
  if (sent.at(-1).error) assert.equal(sent.at(-1).error.code, -32600);
  await settle();
  assert.equal(calls, 0, '非法 ID 不得进入请求执行流程');

  // params 只接受对象；数组/字符串/null 都拒绝
  for (const badParams of [[], 'x', null]) {
    send({ jsonrpc: '2.0', id: 1, method: 'ping', params: badParams });
    assert.equal(sent.at(-1).error.code, -32602, JSON.stringify(badParams));
    assert.equal(sent.at(-1).id, 1);
  }
  // 合法字符串/整数 ID 正常处理
  send({ jsonrpc: '2.0', id: 'str-id', method: 'ping' });
  send({ jsonrpc: '2.0', id: -2, method: 'ping' });
  await waitFor(() => sent.some((m) => m.id === 'str-id') && sent.some((m) => m.id === -2));
  assert.deepEqual(sent.find((m) => m.id === 'str-id').result, {});
  assert.deepEqual(sent.find((m) => m.id === -2).result, {});
});

test('重复在途 ID：第二个请求被拒绝，不覆盖记录、不增加任务、不改变并发计数', async () => {
  const pending = [];
  let calls = 0;
  const { sent, send, protocol } = makeProtocol({
    config: testConfig({ SEARCH_MAX_MCP_INFLIGHT: '1' }),
    callTool: (name, args) => {
      calls += 1;
      return new Promise((resolve) => pending.push({ resolve, args }));
    },
  });
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { query: 'first' } } });
  await waitFor(() => pending.length === 1);
  assert.equal(protocol.inFlightCount(), 1);

  // 同 ID 重复在途：错误返回，不启动第二个任务
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { query: 'second' } } });
  const duplicate = sent.find((m) => m.id === 7 && m.error);
  assert.ok(duplicate, '重复 ID 应返回 JSON-RPC 错误');
  assert.equal(duplicate.error.code, -32600);
  assert.equal(calls, 1);
  assert.equal(protocol.inFlightCount(), 1);

  // 另一个新 ID 仍受 maxMcpInflight 限制（重复 ID 不能绕过并发上限）
  send({ jsonrpc: '2.0', id: 8, method: 'ping' });
  assert.equal(sent.find((m) => m.id === 8).error.code, -32000);

  pending[0].resolve({ ok: 'first-done' });
  await waitFor(() => sent.some((m) => m.id === 7 && m.result));
  assert.match(sent.find((m) => m.id === 7 && m.result).result.content[0].text, /first-done/);
  await waitFor(() => protocol.inFlightCount() === 0);

  // 原请求结束后，同一 ID 可以重新使用
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { query: 'again' } } });
  await waitFor(() => pending.length === 2);
  assert.equal(calls, 2);
  pending[1].resolve({ ok: 'again-done' });
  await waitFor(() => sent.some((m) => m.id === 7 && m.result && m.result.content[0].text.includes('again-done')));
  await waitFor(() => protocol.inFlightCount() === 0);
});

test('取消后的槽位：任务真正结束前不释放；同 ID 不能立即复用；任务 finally 后才释放', async () => {
  const pending = [];
  const signals = [];
  const { sent, send, protocol } = makeProtocol({
    config: testConfig({ SEARCH_MAX_MCP_INFLIGHT: '1' }),
    callTool: (name, args, { signal }) => new Promise((resolve, reject) => {
      signals.push(signal);
      pending.push({ name, args, resolve, reject, signal, aborted: false });
      signal.addEventListener('abort', () => { pending.at(-1).aborted = true; }, { once: true });
    }),
  });
  send({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'search', arguments: { query: 'cancel-me' } } });
  await waitFor(() => pending.length === 1);
  assert.equal(protocol.inFlightCount(), 1);

  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42, reason: 'user' } });
  await waitFor(() => signals[0].aborted === true);
  assert.equal(protocol.inFlightCount(), 1, '取消通知后槽位不能立即释放');
  assert.equal(pending[0].aborted, true);

  // 取消后但仍未结束：同 ID 再次请求被拒绝，其它 ID 也受并发上限约束
  send({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'search', arguments: { query: 'reuse-too-early' } } });
  assert.equal(sent.find((m) => m.id === 42 && m.error)?.error.code, -32600);
  send({ jsonrpc: '2.0', id: 43, method: 'ping' });
  assert.equal(sent.find((m) => m.id === 43).error.code, -32000);

  // 任务真正结束后，由 finally 释放；取消的请求全程不得发响应
  pending[0].resolve({ ok: 'late-cancelled' });
  await waitFor(() => protocol.inFlightCount() === 0);
  await settle();
  assert.equal(sent.some((m) => m.id === 42 && m.result), false, '已取消请求不能发送响应');

  // 槽位释放后同 ID 可重新使用
  send({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'search', arguments: { query: 'after-cleanup' } } });
  await waitFor(() => pending.length === 2);
  pending[1].resolve({ ok: 'fresh' });
  await waitFor(() => sent.some((m) => m.id === 42 && m.result && m.result.content[0].text.includes('fresh')));
});

test('服务关闭：所有在途任务都收到取消信号，任务结束后记录才清理，且不再输出响应', async () => {
  const pending = [];
  const signals = [];
  const { sent, send, protocol } = makeProtocol({
    callTool: (name, args, { signal }) => new Promise((resolve, reject) => {
      signals.push(signal);
      pending.push({ resolve, reject });
      signal.addEventListener('abort', () => reject(new AppError('ABORTED', 'closed')), { once: true });
    }),
  });
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'a' } } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'b' } } });
  await waitFor(() => pending.length === 2);
  assert.equal(protocol.inFlightCount(), 2);
  const beforeClose = sent.length;
  protocol.close();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, true);
  await waitFor(() => protocol.inFlightCount() === 0);
  await settle();
  assert.equal(sent.length, beforeClose, '关闭后不得再发送响应');
  // 关闭后的输入不再处理
  send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  await settle();
  assert.equal(sent.length, beforeClose);
});

/* -------------------- P1：MCP 2026-07-28 现代协议双兼容 -------------------- */

test('现代协议：server/discover 返回完整发现结果与 serverInfo，能力只声明 tools', async () => {
  const tools = [{ name: 'search' }, { name: 'fetch' }];
  const { sent, send } = makeProtocol({ tools });
  send({ jsonrpc: '2.0', id: 'discover-1', method: 'server/discover', params: modernParams() });
  await waitFor(() => sent.some((m) => m.id === 'discover-1'));
  const result = sent.find((m) => m.id === 'discover-1').result;
  assert.equal(result.resultType, 'complete');
  assert.ok(result.supportedVersions.includes(MODERN_PROTOCOL_VERSION));
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'search');
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].version, SERVER_VERSION);
  assert.match(result.instructions, /不可信外部内容/);
  assert.equal(Number.isInteger(result.ttlMs) && result.ttlMs > 0, true);
  assert.equal(result.cacheScope, 'public');
  assert.equal('resources' in result.capabilities, false);
});

test('现代协议：版本逐请求校验，不支持版本返回 -32022 与 supported/requested，缺元数据返回 -32602', async () => {
  let calls = 0;
  const { sent, send } = makeProtocol({ callTool: async () => { calls += 1; return { ok: true }; } });
  send({
    jsonrpc: '2.0', id: 1, method: 'server/discover',
    params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
  });
  await waitFor(() => sent.some((m) => m.id === 1));
  const err = sent.find((m) => m.id === 1).error;
  assert.equal(err.code, -32022);
  assert.deepEqual(err.data, { supported: [MODERN_PROTOCOL_VERSION], requested: '1900-01-01' });

  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'x' }, _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } });
  await waitFor(() => sent.some((m) => m.id === 2));
  assert.equal(sent.find((m) => m.id === 2).error.code, -32022);
  assert.equal(calls, 0, '不支持版本的请求不得执行工具');

  const malformed = [
    // 含现代命名空间但缺少版本字段：按现代协议拒绝，不能降级为旧版执行
    [3, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } }],
    [4, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }],
    [5, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': [] } }],
    [6, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'x' } } }],
    [7, { name: 'search', arguments: { query: 'x' }, _meta: [] }],
    // 伪造/拼写错误的现代命名空间字段仍归现代协议，不能绕过版本必需校验
    [9, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/other': true } }],
    [15, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01', 'io.modelcontextprotocol/clientCapabilities': [] } }],
  ];
  for (const [id, params] of malformed) {
    send({ jsonrpc: '2.0', id, method: 'tools/call', params });
    await waitFor(() => sent.some((m) => m.id === id));
    assert.equal(sent.find((m) => m.id === id).error.code, -32602, String(id));
  }
  send({ jsonrpc: '2.0', id: 8, method: 'server/discover' });
  await waitFor(() => sent.some((m) => m.id === 8));
  assert.equal(sent.find((m) => m.id === 8).error.code, -32602);
  assert.equal(calls, 0);
});

test('现代协议：tools/list/ping/tools/call 结果包含 resultType=complete 与 serverInfo；工具失败仍是 isError 结果', async () => {
  const tools = [{ name: 'search' }, { name: 'fetch' }];
  const { sent, send } = makeProtocol({
    tools,
    callTool: async (name, args) => {
      if (name === 'fetch' && args.url === 'bad') throw new AppError('FETCH_BAD_URL', 'URL 不合法');
      return { ok: true, echo: args };
    },
  });
  send({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: modernParams() });
  await waitFor(() => sent.some((m) => m.id === 10));
  const list = sent.find((m) => m.id === 10).result;
  assert.equal(list.resultType, 'complete');
  assert.deepEqual(list.tools, tools);
  assert.equal(list._meta['io.modelcontextprotocol/serverInfo'].name, 'search');
  assert.equal(Number.isInteger(list.ttlMs), true);
  assert.ok(list.ttlMs > 0);
  assert.equal(['public', 'private'].includes(list.cacheScope), true);
  assert.equal(list.cacheScope, 'private');

  send({ jsonrpc: '2.0', id: 11, method: 'ping', params: modernParams() });
  await waitFor(() => sent.some((m) => m.id === 11));
  const ping = sent.find((m) => m.id === 11);
  assert.equal(ping.error.code, -32601);
  assert.equal('result' in ping, false);
  assert.equal('result' in ping, false, '现代 ping 错误响应不得带 result 字段');

  send({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: modernParams({ name: 'search', arguments: { query: 'x' } }) });
  await waitFor(() => sent.some((m) => m.id === 12));
  const ok = sent.find((m) => m.id === 12).result;
  assert.equal(ok.resultType, 'complete');
  assert.deepEqual(JSON.parse(ok.content[0].text), { ok: true, echo: { query: 'x' } });
  assert.ok(ok._meta['io.modelcontextprotocol/serverInfo']);
  assert.equal('ttlMs' in ok, false);
  assert.equal('cacheScope' in ok, false);

  send({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: modernParams({ name: 'fetch', arguments: { url: 'bad' } }) });
  await waitFor(() => sent.some((m) => m.id === 13));
  const failed = sent.find((m) => m.id === 13).result;
  assert.equal(failed.isError, true);
  assert.equal(failed.resultType, 'complete');
  assert.match(failed.content[0].text, /FETCH_BAD_URL/);
  assert.ok(failed._meta['io.modelcontextprotocol/serverInfo']);
  assert.equal('ttlMs' in failed, false);
  assert.equal('cacheScope' in failed, false);

  send({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: modernParams({ name: 'fetch', arguments: 'bad' }) });
  await waitFor(() => sent.some((m) => m.id === 14));
  assert.equal(sent.find((m) => m.id === 14).error.code, -32602);
});

test('新旧协议共存：legacy initialize 不影响现代请求的逐请求版本校验；旧版结果不加入新版字段', async () => {
  let calls = 0;
  const { sent, send } = makeProtocol({ callTool: async () => { calls += 1; return { ok: true }; } });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: legacyInitParams() });
  await waitFor(() => sent.some((m) => m.id === 1));
  const legacyInit = sent.find((m) => m.id === 1).result;
  assert.equal(legacyInit.protocolVersion, '2025-06-18');
  assert.equal('resultType' in legacyInit, false);

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await waitFor(() => sent.some((m) => m.id === 2));
  assert.equal('resultType' in sent.find((m) => m.id === 2).result, false);
  assert.equal('_meta' in sent.find((m) => m.id === 2).result, false);

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search', arguments: { query: 'old' } } });
  await waitFor(() => sent.some((m) => m.id === 3));
  assert.equal('resultType' in sent.find((m) => m.id === 3).result, false);
  assert.equal(calls, 1);

  // 旧版协商版本不能被拿来放行新版请求：现代请求必须独立提供合法 _meta 版本
  send({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'search', arguments: { query: 'new' }, _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '2025-06-18' } },
  });
  await waitFor(() => sent.some((m) => m.id === 4));
  assert.equal(sent.find((m) => m.id === 4).error.code, -32022);
  assert.equal(calls, 1);

  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: modernParams({ name: 'search', arguments: { query: 'new' } }) });
  await waitFor(() => sent.some((m) => m.id === 5));
  const modern = sent.find((m) => m.id === 5).result;
  assert.equal(modern.resultType, 'complete');
  assert.ok(modern._meta['io.modelcontextprotocol/serverInfo']);
  assert.equal(calls, 2);
});

test('真实 stdio 子进程：现代协议 discover/list/ping/工具失败/版本错误与旧版 initialize 同时可用', async () => {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, BRAVE_API_KEY: '', SEARCH_TIMEOUT_MS: '2000', SEARCH_CACHE: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const messages = [];
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => { if (line.trim()) messages.push(line); });
  let nextId = 100;
  const rawRequest = (message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时：' + message.method)), 6000);
    const expectsId = Object.prototype.hasOwnProperty.call(message, 'id');
    const check = setInterval(() => {
      if (!expectsId) return;
      const found = messages.find((line) => {
        try { return JSON.parse(line).id === message.id; } catch { return false; }
      });
      if (found) { clearTimeout(timer); clearInterval(check); resolve(JSON.parse(found)); }
    }, 10);
    child.stdin.write(JSON.stringify(message) + '\n');
  });
  try {
    const discover = await rawRequest({ jsonrpc: '2.0', id: 100, method: 'server/discover', params: modernParams() });
    assert.equal(discover.result.resultType, 'complete');
    assert.ok(discover.result.supportedVersions.includes(MODERN_PROTOCOL_VERSION));
    assert.equal(discover.result.capabilities.tools.listChanged, false);
    assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].version, '1.1.0');

    const list = await rawRequest({ jsonrpc: '2.0', id: 101, method: 'tools/list', params: modernParams() });
    assert.equal(list.result.resultType, 'complete');
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['fetch', 'search']);
    assert.equal(list.result._meta['io.modelcontextprotocol/serverInfo'].name, 'search');
    assert.equal(Number.isInteger(list.result.ttlMs), true);
    assert.ok(list.result.ttlMs > 0);
    assert.equal(list.result.cacheScope, 'private');

    const ping = await rawRequest({ jsonrpc: '2.0', id: 102, method: 'ping', params: modernParams() });
    assert.equal(ping.error.code, -32601);
    assert.equal('result' in ping, false);

    const modernCall = await rawRequest({ jsonrpc: '2.0', id: 103, method: 'tools/call', params: modernParams({ name: 'search', arguments: { query: '   ' } }) });
    assert.equal(modernCall.result.resultType, 'complete');
    assert.equal(modernCall.result.isError, true);
    assert.match(modernCall.result.content[0].text, /SEARCH_NO_QUERY/);

    const unsupported = await rawRequest({
      jsonrpc: '2.0', id: 104, method: 'server/discover',
      params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
    });
    assert.equal(unsupported.error.code, -32022);
    assert.deepEqual(unsupported.error.data, { supported: [MODERN_PROTOCOL_VERSION], requested: '1900-01-01' });

    const missingMeta = await rawRequest({ jsonrpc: '2.0', id: 105, method: 'server/discover' });
    assert.equal(missingMeta.error.code, -32602);

    const legacyInit = await rawRequest({ jsonrpc: '2.0', id: 106, method: 'initialize', params: legacyInitParams() });
    assert.equal(legacyInit.result.protocolVersion, '2025-06-18');
    assert.equal('resultType' in legacyInit.result, false);
    const legacyList = await rawRequest({ jsonrpc: '2.0', id: 107, method: 'tools/list' });
    assert.equal('resultType' in legacyList.result, false);
    const legacyProgressList = await rawRequest({
      jsonrpc: '2.0', id: 108, method: 'tools/list', params: { _meta: { progressToken: 'stdio-progress' } },
    });
    assert.equal('resultType' in legacyProgressList.result, false);
    assert.equal('ttlMs' in legacyProgressList.result, false);
    assert.equal('cacheScope' in legacyProgressList.result, false);
    const missingVersion = await rawRequest({
      jsonrpc: '2.0', id: 109, method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } },
    });
    assert.equal(missingVersion.error.code, -32602);

    // stdout 只能出现合法 JSON-RPC
    for (const line of messages) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, '2.0');
    }
    const exitPromise = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    const code = await Promise.race([exitPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('未退出')), 3000))]);
    assert.equal(code, 0);
  } finally {
    rl.close();
    try { child.kill(); } catch { /* 已退出 */ }
  }
});

/* -------------------- P1：旧版 _meta.progressToken 兼容与纪元识别 -------------------- */

test('旧版 _meta.progressToken：initialize/tools/list/tools/call 均保持旧版路径，不触发现代协议字段', async () => {
  const calls = [];
  const { sent, send } = makeProtocol({
    callTool: async (name, args) => { calls.push({ name, args }); return { ok: true, echo: args }; },
  });

  send({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { ...legacyInitParams({ protocolVersion: '2025-11-25' }), _meta: { progressToken: 'init-token' } },
  });
  await waitFor(() => sent.some((m) => m.id === 1));
  const init = sent.find((m) => m.id === 1).result;
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.equal('resultType' in init, false);
  assert.equal('_meta' in init, false);

  send({
    jsonrpc: '2.0', id: 2, method: 'tools/list',
    params: { _meta: { progressToken: 'list-token' } },
  });
  await waitFor(() => sent.some((m) => m.id === 2));
  const list = sent.find((m) => m.id === 2).result;
  assert.deepEqual(list.tools, []);
  assert.equal('resultType' in list, false);
  assert.equal('_meta' in list, false);
  assert.equal('ttlMs' in list, false);
  assert.equal('cacheScope' in list, false);

  send({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: {
      name: 'search',
      arguments: { query: 'legacy-progress' },
      _meta: { progressToken: 123 },
    },
  });
  await waitFor(() => sent.some((m) => m.id === 3));
  const call = sent.find((m) => m.id === 3).result;
  assert.equal('resultType' in call, false);
  assert.equal('_meta' in call, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'search');
  assert.equal(calls[0].args.query, 'legacy-progress');

  // initialize 固定走旧版，即使带现代命名空间字段也不改变其旧版握手路径
  send({
    jsonrpc: '2.0', id: 4, method: 'initialize',
    params: {
      ...legacyInitParams(),
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    },
  });
  await waitFor(() => sent.some((m) => m.id === 4));
  const forcedLegacy = sent.find((m) => m.id === 4).result;
  assert.equal(forcedLegacy.protocolVersion, '2025-06-18');
  assert.equal('resultType' in forcedLegacy, false);
});

test('旧版初始化参数严格校验：必填 protocolVersion/capabilities/clientInfo，未知合法版本仍走协商', async () => {
  const { sent, send } = makeProtocol({});
  const badCases = [
    [1, undefined],
    [2, {}],
    [3, { ...legacyInitParams({ protocolVersion: '' }) }],
    [4, { protocolVersion: '2025-06-18', clientInfo: legacyInitParams().clientInfo }],
    [5, { ...legacyInitParams({ capabilities: [] }) }],
    [6, { ...legacyInitParams({ capabilities: 'bad' }) }],
    [7, { protocolVersion: '2025-06-18', capabilities: {} }],
    [8, legacyInitParams({ clientInfo: {} })],
    [9, legacyInitParams({ clientInfo: { name: '', version: '1.0.0' } })],
    [10, legacyInitParams({ clientInfo: { name: 'x', version: '' } })],
    [11, legacyInitParams({ clientInfo: [] })],
  ];
  for (const [id, params] of badCases) {
    send({ jsonrpc: '2.0', id, method: 'initialize', ...(params !== undefined ? { params } : {}) });
    await waitFor(() => sent.some((m) => m.id === id));
    assert.equal(sent.find((m) => m.id === id).error.code, -32602, String(id));
  }
  // 扩展字段不拒绝；未知但格式合法的旧版版本仍按当前策略协商到最新支持旧版
  send({
    jsonrpc: '2.0', id: 12, method: 'initialize',
    params: legacyInitParams({ protocolVersion: '1999-01-01', extension: { any: true } }),
  });
  await waitFor(() => sent.some((m) => m.id === 12));
  const ok = sent.find((m) => m.id === 12).result;
  assert.equal(ok.protocolVersion, LEGACY_PROTOCOL_VERSIONS[0]);
  assert.equal('resultType' in ok, false);
});

test('旧版 ping 正常成功，带 progressToken 也保持旧版成功', async () => {
  const { sent, send } = makeProtocol({});
  send({ jsonrpc: '2.0', id: 1, method: 'ping' });
  await waitFor(() => sent.some((m) => m.id === 1));
  assert.deepEqual(sent.find((m) => m.id === 1).result, {});
  send({ jsonrpc: '2.0', id: 2, method: 'ping', params: { _meta: { progressToken: 'legacy-ping-token' } } });
  await waitFor(() => sent.some((m) => m.id === 2));
  assert.deepEqual(sent.find((m) => m.id === 2).result, {});
});

test('现代协议 ping：合法元数据返回 -32601；缺失必需元数据 -32602；不支持版本 -32022', async () => {
  const { sent, send } = makeProtocol({});
  send({ jsonrpc: '2.0', id: 1, method: 'ping', params: modernParams() });
  await waitFor(() => sent.some((m) => m.id === 1));
  const okPing = sent.find((m) => m.id === 1);
  assert.equal(okPing.error.code, -32601);
  assert.equal('result' in okPing, false);
  assert.equal('resultType' in okPing, false);

  send({ jsonrpc: '2.0', id: 2, method: 'ping', params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } } });
  await waitFor(() => sent.some((m) => m.id === 2));
  assert.equal(sent.find((m) => m.id === 2).error.code, -32602);
  assert.equal('result' in sent.find((m) => m.id === 2), false);

  send({
    jsonrpc: '2.0', id: 3, method: 'ping',
    params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
  });
  await waitFor(() => sent.some((m) => m.id === 3));
  assert.equal(sent.find((m) => m.id === 3).error.code, -32022);
  assert.deepEqual(sent.find((m) => m.id === 3).error.data, {
    supported: [MODERN_PROTOCOL_VERSION], requested: '1900-01-01',
  });
});

test('现代协议：缺少版本/能力字段、畸形 _meta 与未知现代命名空间字段均拒绝且不执行', async () => {
  let calls = 0;
  const { sent, send } = makeProtocol({
    callTool: async () => { calls += 1; return { ok: true }; },
  });
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'x' }, _meta: { progressToken: 'only-legacy' } } });
  await waitFor(() => sent.some((m) => m.id === 1));
  assert.ok(sent.find((m) => m.id === 1).result, '只有 progressToken 的 _meta 应按旧版执行');
  assert.equal(calls, 1);

  const malformed = [
    [2, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } }],
    [3, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }],
    [4, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': 'bad' } }],
    [5, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/unknown': 'field' } }],
    [6, { name: 'search', arguments: { query: 'x' }, _meta: [] }],
    [7, { name: 'search', arguments: { query: 'x' }, _meta: null }],
    [8, { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'only-name' } } }],
  ];
  for (const [id, params] of malformed) {
    send({ jsonrpc: '2.0', id, method: 'tools/call', params });
    await waitFor(() => sent.some((m) => m.id === id));
    assert.equal(sent.find((m) => m.id === id).error.code, -32602, String(id));
  }
  send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'search', arguments: { query: 'x' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01', 'io.modelcontextprotocol/clientCapabilities': {} } } });
  await waitFor(() => sent.some((m) => m.id === 9));
  assert.equal(sent.find((m) => m.id === 9).error.code, -32022);
  assert.equal(calls, 1, '畸形/不支持版本的现代请求都不得降级执行');
});
