// 深度档、多变体、域名过滤与精确匹配（全部假 Provider 与假传输，不访问网络）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilter, createSearchService, hostOf } from '../src/search/index.mjs';
import { fetchPage } from '../src/content/extract.mjs';
import { testConfig } from '../scripts/test-helpers.mjs';

const ARTICLE = [
  '<html><head><title>asyncio 指南</title></head><body><article>',
  `<p>${'与查询无关的前言。'.repeat(20)}</p>`,
  '<p>asyncio 的事件循环由 loop 对象驱动，任务通过 create_task 提交到事件循环。</p>',
  `<p>${'其他内容。'.repeat(30)}</p>`,
  '</article></body></html>',
].join('');

function item(url, title = 'T', extra = {}) {
  return {
    title, url, snippet: '', publishedAt: null, rank: 1, ...extra,
  };
}

function fakeProvider(id, impl, extra = {}) {
  return { id, search: impl, ...extra };
}

function htmlTransport(html = ARTICLE) {
  const calls = [];
  return {
    calls,
    async request(url, options = {}) {
      calls.push({ url: String(url), limiterKey: options.limiterKey ?? '' });
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        finalUrl: String(url),
      };
    },
  };
}

function serviceOf(transport, providers, config = testConfig()) {
  return createSearchService({ config, transport, providers });
}

test('depth=fast：不读正文、不做词法加分，返回值带 depth 且无 excerpts', async () => {
  const transport = htmlTransport();
  const service = serviceOf(transport, [
    fakeProvider('fake', async () => ({ results: [item('https://example.com/a', 'asyncio 事件循环')] })),
  ]);
  const out = await service.search({ query: 'asyncio 事件循环', depth: 'fast' });
  assert.equal(transport.calls.length, 0, 'fast 档不得抓取任何页面');
  assert.equal(out.depth, 'fast');
  assert.equal(out.results[0].scoreBreakdown.lexical, 0, 'fast 档不做词法加分');
  assert.equal('excerpts' in out.results[0], false);
  assert.equal('textHash' in out.results[0], false);
});

test('depth=deep：读前 N 条正文，带 excerpts 与 textHash，偏移可直接切片复现', async () => {
  const config = testConfig();
  const transport = htmlTransport();
  const service = serviceOf(transport, [
    fakeProvider('fake', async () => ({ results: [item('https://example.com/deep', 'asyncio')] })),
  ], config);
  const out = await service.search({ query: 'asyncio 事件循环', depth: 'deep', read: 1 });
  assert.equal(transport.calls.length, 1, 'deep 只读 read 条');
  assert.equal(out.read, 1);
  const first = out.results[0];
  assert.equal(typeof first.textHash, 'string');
  assert.equal(first.textHash.length, 16);
  assert.equal(Array.isArray(first.excerpts), true);
  assert.equal(first.excerpts.length > 0, true);

  // 用同一份文本复现：excerpt.text 必须逐字符等于 full.slice(start, end)
  const page = await fetchPage('https://example.com/deep', { transport, config, maxChars: config.maxFetchChars });
  for (const excerpt of first.excerpts) {
    assert.equal(page.text.slice(excerpt.start, excerpt.end), excerpt.text);
    assert.equal(excerpt.end - excerpt.start <= config.excerptWindow, true);
    assert.equal(excerpt.hits > 0, true);
  }
});

test('depth=deep：read 默认只读前 2 条，未读到的条目不附加摘录', async () => {
  const transport = htmlTransport();
  const results = [1, 2, 3].map((index) => item(`https://example.com/p${index}`, `asyncio ${index}`));
  const service = serviceOf(transport, [
    fakeProvider('fake', async () => ({ results })),
  ]);
  const out = await service.search({ query: 'asyncio', depth: 'deep' });
  assert.equal(transport.calls.length, 2, '默认 read=2');
  assert.equal(out.read, 2);
  assert.equal(out.results.length, 3);
  assert.equal(out.results.filter((entry) => Array.isArray(entry.excerpts)).length <= 2, true);
});

test('参数校验：fast 与 read 冲突、read 超上限、depth 非法都明确报错', async () => {
  const service = serviceOf({}, [fakeProvider('fake', async () => ({ results: [] }))]);
  await assert.rejects(
    () => service.search({ query: 'q', depth: 'fast', read: 1 }),
    (error) => error.code === 'SEARCH_INVALID_READ',
  );
  await assert.rejects(
    () => service.search({ query: 'q', depth: 'deep', read: 4 }),
    (error) => error.code === 'SEARCH_INVALID_READ',
  );
  await assert.rejects(
    () => service.search({ query: 'q', depth: 'turbo' }),
    (error) => error.code === 'SEARCH_INVALID_DEPTH',
  );
});

test('queries 多变体：每个变体各查一次、结果合并去重、providers 不重复', async () => {
  const seen = [];
  const service = serviceOf({}, [
    fakeProvider('fake', async (query) => {
      seen.push(query);
      return {
        results: [
          item('https://example.com/shared', '共享结果'),
          item(`https://example.com/${encodeURIComponent(query)}`, `${query} 独有`),
        ],
      };
    }),
  ]);
  const out = await service.search({ queries: ['alpha', 'beta'], count: 10 });
  assert.deepEqual(seen, ['alpha', 'beta']);
  assert.deepEqual(out.queries, ['alpha', 'beta']);
  assert.equal(out.results.length, 3, '共享 URL 合并，独有 URL 保留');
  assert.equal(out.results.filter((entry) => entry.url === 'https://example.com/shared').length, 1);
  assert.equal(out.providers.length, 1, '同一 Provider 的多变体结果合并成一条遥测');
  assert.equal(out.providers[0].ok, true);
  assert.equal(out.providers[0].resultCount, 4);
});

test('参数校验：query 与 queries 互斥、变体数量与内容受限', async () => {
  const service = serviceOf({}, [fakeProvider('fake', async () => ({ results: [] }))]);
  await assert.rejects(
    () => service.search({ query: 'a', queries: ['b'] }),
    (error) => error.code === 'SEARCH_QUERY_CONFLICT',
  );
  await assert.rejects(
    () => service.search({ queries: [] }),
    (error) => error.code === 'SEARCH_INVALID_QUERIES',
  );
  await assert.rejects(
    () => service.search({ queries: ['a', 'b', 'c', 'd', 'e', 'f'] }),
    (error) => error.code === 'SEARCH_INVALID_QUERIES',
  );
  await assert.rejects(
    () => service.search({ queries: ['a', '  '] }),
    (error) => error.code === 'SEARCH_INVALID_QUERIES',
  );
});

test('域名过滤：includeDomains 后缀匹配，excludeDomains 优先排除，融合后生效', async () => {
  const results = [
    item('https://example.com/a', '主域'),
    item('https://a.example.com/b', '子域'),
    item('https://notexample.com/c', '形近域'),
    item('https://other.org/d', '其他域'),
  ];
  const service = serviceOf({}, [fakeProvider('fake', async () => ({ results }))]);
  const only = await service.search({ query: 'q', count: 10, includeDomains: ['example.com'] });
  assert.deepEqual(only.results.map((entry) => hostOf(entry.url)).sort(), ['a.example.com', 'example.com']);

  const excluded = await service.search({ query: 'q', count: 10, excludeDomains: ['example.com'] });
  assert.deepEqual(excluded.results.map((entry) => hostOf(entry.url)).sort(), ['notexample.com', 'other.org']);
});

test('精确匹配：exactMatch 使标题或摘要必须包含完整短语', async () => {
  const results = [
    item('https://example.com/1', 'Python asyncio 教程'),
    item('https://example.com/2', '协程入门', { snippet: '本文介绍 asyncio 的基本用法' }),
    item('https://example.com/3', '无关页面', { snippet: '完全不同的内容' }),
  ];
  const service = serviceOf({}, [fakeProvider('fake', async () => ({ results }))]);
  const out = await service.search({ query: 'asyncio', count: 10, exactMatch: 'asyncio' });
  assert.deepEqual(out.results.map((entry) => entry.url).sort(), ['https://example.com/1', 'https://example.com/2']);
});

test('参数校验：域名数组拒绝非法值，exactMatch 拒绝空串', async () => {
  const service = serviceOf({}, [fakeProvider('fake', async () => ({ results: [] }))]);
  await assert.rejects(
    () => service.search({ query: 'q', includeDomains: 'example.com' }),
    (error) => error.code === 'SEARCH_INVALID_DOMAINS',
  );
  await assert.rejects(
    () => service.search({ query: 'q', includeDomains: ['not a domain'] }),
    (error) => error.code === 'SEARCH_INVALID_DOMAINS',
  );
  await assert.rejects(
    () => service.search({ query: 'q', excludeDomains: [''] }),
    (error) => error.code === 'SEARCH_INVALID_DOMAINS',
  );
  await assert.rejects(
    () => service.search({ query: 'q', exactMatch: '   ' }),
    (error) => error.code === 'SEARCH_INVALID_EXACT_MATCH',
  );
});

test('hostOf / buildFilter：域名归一与无过滤时返回 null', () => {
  assert.equal(hostOf('https://WWW.Example.com/a'), 'www.example.com');
  assert.equal(hostOf('not a url'), '');
  assert.equal(buildFilter({}), null);
  const filter = buildFilter({ includeDomains: ['example.com'], excludeDomains: ['bad.example.com'] });
  assert.equal(filter({ url: 'https://example.com/a', title: '', snippet: '' }), true);
  assert.equal(filter({ url: 'https://bad.example.com/a', title: '', snippet: '' }), false);
  assert.equal(filter({ url: 'https://other.org/a', title: '', snippet: '' }), false);
});
