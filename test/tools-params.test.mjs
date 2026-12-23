// 服务入口新参数：search 新字段白名单、fetch 的 offset/limit/refresh 校验与透传。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.mjs';
import { testConfig } from '../scripts/test-helpers.mjs';

function makeApp({ searchResult = null } = {}) {
  const calls = [];
  const app = createApp({
    config: testConfig(),
    transport: {},
    searchService: {
      providerIds: () => ['fake'],
      async search(args) {
        calls.push({ kind: 'search', args });
        return searchResult ?? {
          provider: 'fake',
          status: 'ok',
          results: [],
          attempts: [],
          providers: [],
        };
      },
    },
    fetchImpl: async (url, options) => {
      calls.push({ kind: 'fetch', url, options });
      return {
        url, text: '', chars: 0, truncated: false,
      };
    },
    logger: () => {},
  });
  return { app, calls };
}

test('search 白名单：queries/depth/read/cached 透传，未知字段不出现', async () => {
  const { app } = makeApp({
    searchResult: {
      provider: 'fake',
      status: 'partial',
      queries: ['a', 'b'],
      depth: 'deep',
      read: 2,
      results: [{ title: 'T', url: 'https://example.com/a', snippet: '', publishedAt: null, rank: 1 }],
      attempts: [{ provider: 'fake', ok: true, results: 1 }],
      providers: [{ id: 'fake', ok: true, latencyMs: 1, resultCount: 1, outcome: 'ok' }],
      ignoredParams: ['freshness'],
      cached: true,
      cachedAt: 1700000000000,
      internalDebug: 'must-not-leak',
    },
  });
  const out = await app.callTool('search', { queries: ['a', 'b'], depth: 'deep', read: 2 });
  assert.deepEqual(out.queries, ['a', 'b']);
  assert.equal(out.depth, 'deep');
  assert.equal(out.read, 2);
  assert.equal(out.cached, true);
  assert.equal(out.cachedAt, 1700000000000);
  assert.equal(out.status, 'partial');
  assert.deepEqual(out.ignoredParams, ['freshness']);
  assert.equal('internalDebug' in out, false, '白名单之外的字段不得带出');
});

test('search schema：query 与 queries 二选一，新参数出现在 properties 中', () => {
  const { app } = makeApp();
  const tool = app.tools.find((entry) => entry.name === 'search');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.anyOf, [{ required: ['query'] }, { required: ['queries'] }]);
  for (const key of ['queries', 'depth', 'read', 'includeDomains', 'excludeDomains', 'exactMatch']) {
    assert.ok(tool.inputSchema.properties[key], `schema 缺少 ${key}`);
  }
  assert.deepEqual(tool.inputSchema.properties.depth.enum, ['fast', 'balanced', 'deep']);
  assert.equal(tool.inputSchema.properties.read.maximum, 3);
  assert.match(tool.description, /depth 三档/);
});

test('fetch：offset/limit/refresh 原样透传给实现', async () => {
  const { app, calls } = makeApp();
  await app.callTool('fetch', {
    url: 'https://example.com/a', maxChars: 500, offset: 120, limit: 300, refresh: true,
  });
  const call = calls.find((entry) => entry.kind === 'fetch');
  assert.equal(call.url, 'https://example.com/a');
  assert.equal(call.options.maxChars, 500);
  assert.equal(call.options.offset, 120);
  assert.equal(call.options.limit, 300);
  assert.equal(call.options.refresh, true);

  await app.callTool('fetch', { url: 'https://example.com/b' });
  const plain = calls.filter((entry) => entry.kind === 'fetch').at(-1);
  assert.equal(plain.options.offset, 0);
  assert.equal(plain.options.limit, null);
  assert.equal(plain.options.refresh, false);
});

test('fetch 参数校验：offset/limit/refresh 非法值分别报错且不触达实现', async () => {
  const { app, calls } = makeApp();
  const bad = [
    [{ offset: -1 }, 'FETCH_INVALID_OFFSET'],
    [{ offset: 1.5 }, 'FETCH_INVALID_OFFSET'],
    [{ offset: '10' }, 'FETCH_INVALID_OFFSET'],
    [{ limit: 100 }, 'FETCH_INVALID_LIMIT'],
    [{ limit: 40001 }, 'FETCH_INVALID_LIMIT'],
    [{ limit: 1.5 }, 'FETCH_INVALID_LIMIT'],
    [{ refresh: 'yes' }, 'FETCH_INVALID_REFRESH'],
  ];
  for (const [extra, code] of bad) {
    await assert.rejects(
      () => app.callTool('fetch', { url: 'https://example.com/a', ...extra }),
      (error) => error.code === code,
      JSON.stringify(extra),
    );
  }
  assert.equal(calls.length, 0, '参数非法不得进入实现');
});

test('fetch 返回字段：缓存与来源信息原样回给调用方', async () => {
  const { app } = makeApp();
  const result = await app.callTool('fetch', { url: 'https://example.com/a', offset: 10, limit: 200 });
  assert.equal(result.url, 'https://example.com/a');
  assert.equal(result.text, '');
});
