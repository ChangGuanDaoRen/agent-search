// 搜索 Provider、结果规范化、回退策略与 Brave 可选 Provider（全部本地假传输，不访问公网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/errors.mjs';
import { testConfig, fixture } from '../scripts/test-helpers.mjs';
import { normalizeResultUrl, normalizeSearchResults } from '../src/search/normalize.mjs';
import { createApp } from '../server.mjs';
import { createBingProvider, parseBingHtml } from '../src/search/providers/bing.mjs';
import { createDdgProvider } from '../src/search/providers/ddg.mjs';
import { createDdgLiteProvider } from '../src/search/providers/ddg-lite.mjs';
import { createBraveProvider, extractBraveItems } from '../src/search/providers/brave.mjs';
import { createSearchService, validateSearchOptions } from '../src/search/index.mjs';

function fakeTransport(html, { contentType = 'text/html; charset=utf-8', status = 200 } = {}) {
  const calls = [];
  return {
    calls,
    async request(url, options) {
      calls.push({ url: String(url), options });
      return {
        statusCode: status,
        headers: { 'content-type': contentType },
        contentType,
        body: Buffer.isBuffer(html) ? html : Buffer.from(html, 'utf8'),
        finalUrl: String(url),
      };
    },
  };
}

function providerCtx(transport, config = testConfig(), extra = {}) {
  return { config, transport, signal: null, logger: () => {}, ...extra };
}

test('结果规范化：URL 去片段/拒绝非法协议与凭据、去重、排名与摘要清洗', () => {
  assert.equal(normalizeResultUrl(' https://Example.com/a#x '), 'https://example.com/a');
  assert.equal(normalizeResultUrl('javascript:alert(1)'), null);
  assert.equal(normalizeResultUrl('https://user:pass@example.com/'), null);
  assert.equal(normalizeResultUrl('/relative', 'https://example.com/base/'), 'https://example.com/relative');
  const results = normalizeSearchResults([
    { title: '  A  ', url: 'https://example.com/a#one', snippet: ' s1 ', publishedAt: null },
    { title: 'dup', url: 'https://example.com/a#two', snippet: 'dup' },
    { title: '', url: 'https://example.com/b', snippet: '', publishedAt: '2026-01-01' },
    { title: 'bad', url: 'javascript:alert(1)' },
  ], { count: 10 });
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    title: 'A', url: 'https://example.com/a', snippet: 's1', publishedAt: null, rank: 1,
  });
  assert.equal(results[1].title, '(无标题)');
  assert.equal(results[1].rank, 2);
  assert.equal(results[1].publishedAt, '2026-01-01');
  assert.equal(normalizeSearchResults([{ title: 'x', url: 'https://example.com/a' }, { title: 'y', url: 'https://example.com/b' }], { count: 1 }).length, 1);
});

test('Bing：HTML fixture 解析、实体解码、URL 规范化、去重与数量限制', async () => {
  const transport = fakeTransport(fixture('bing.html'));
  const provider = createBingProvider();
  const out = await provider.search('测试 搜索', { count: 8 }, providerCtx(transport));
  assert.equal(out.provider, 'bing');
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].title, '标题 & 中文');
  assert.equal(out.results[0].url, 'https://example.com/a');
  assert.equal(out.results[0].snippet, '摘要一 😀 重点');
  assert.equal(out.results[0].rank, 1);
  assert.equal(out.results[1].url, 'https://example.com/b');
  assert.equal(out.results[1].rank, 2);
  const reqUrl = new URL(transport.calls[0].url);
  assert.equal(reqUrl.hostname, 'cn.bing.com');
  assert.equal(reqUrl.searchParams.get('q'), '测试 搜索');
  assert.equal(reqUrl.searchParams.get('count'), '8');

  const limited = await provider.search('测试', { count: 1 }, providerCtx(transport));
  assert.equal(limited.results.length, 1);
});

test('Bing：区分验证码、解析失败与真正无结果；不支持的 freshness 明确记录', async () => {
  const provider = createBingProvider();
  await assert.rejects(
    () => provider.search('q', { count: 8 }, providerCtx(fakeTransport('<html>verify you are human captcha</html>'))),
    (error) => error.code === 'PROVIDER_BLOCKED',
  );
  await assert.rejects(
    () => provider.search('q', { count: 8 }, providerCtx(fakeTransport('<html><body>random page</body></html>'))),
    (error) => error.code === 'PROVIDER_PARSE_FAILED',
  );
  const empty = await provider.search('q', { count: 8 }, providerCtx(fakeTransport('<html><body><div class="b_no">There are no results</div></body></html>')));
  assert.equal(empty.results.length, 0);
  assert.equal(empty.recognizedEmpty, true);

  const freshTransport = fakeTransport(fixture('bing.html'));
  const withFresh = await provider.search('q', { count: 8, freshness: 'day', country: 'US', searchLang: 'en-US' }, providerCtx(freshTransport));
  assert.deepEqual(withFresh.ignoredParams, ['freshness']);
  const url = new URL(freshTransport.calls[0].url);
  assert.equal(url.searchParams.get('cc'), 'US');
  assert.equal(url.searchParams.get('setlang'), 'en-US');
});

test('DuckDuckGo HTML / Lite：uddg 只解码一次、实体与非 BMP 解码、去重、参数映射', async () => {
  const transport = fakeTransport(fixture('ddg.html'));
  const ddg = createDdgProvider('ddg');
  const out = await ddg.search('q', { count: 8, country: 'US', searchLang: 'zh-CN', freshness: 'week' }, providerCtx(transport));
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].title, 'DDG 标题 & 测试');
  assert.equal(out.results[0].url, 'https://example.com/a%2Fb', 'uddg 不能二次解码成 /');
  assert.equal(out.results[0].snippet, 'DDG 摘要 📖');
  assert.equal(out.results[1].url, 'https://example.org/direct');
  const url = new URL(transport.calls[0].url);
  assert.equal(url.hostname, 'html.duckduckgo.com');
  assert.equal(url.searchParams.get('kl'), 'us-zh');
  assert.equal(url.searchParams.get('df'), 'w');

  const liteTransport = fakeTransport(fixture('ddg-lite.html'));
  const lite = createDdgLiteProvider();
  const liteOut = await lite.search('q', { count: 8 }, providerCtx(liteTransport));
  assert.equal(liteOut.results.length, 1);
  assert.equal(liteOut.results[0].title, 'Lite 标题');
  assert.equal(liteOut.results[0].url, 'https://example.net/x?q=1');
  assert.equal(new URL(liteTransport.calls[0].url).hostname, 'lite.duckduckgo.com');
});

test('DuckDuckGo：验证码/反爬、解析失败与无结果分开分类', async () => {
  const ddg = createDdgProvider('ddg');
  await assert.rejects(
    () => ddg.search('q', { count: 8 }, providerCtx(fakeTransport('<html><body class="anomaly">challenge</body></html>'))),
    (error) => error.code === 'PROVIDER_BLOCKED',
  );
  await assert.rejects(
    () => ddg.search('q', { count: 8 }, providerCtx(fakeTransport('<html><body>nothing here</body></html>'))),
    (error) => error.code === 'PROVIDER_PARSE_FAILED',
  );
  const empty = await ddg.search('q', { count: 8 }, providerCtx(fakeTransport('<html><body><div class="no-results">No results</div></body></html>')));
  assert.equal(empty.results.length, 0);
  assert.equal(empty.recognizedEmpty, true);
});

test('搜索服务：有序回退时保留失败原因；全部失败汇总；空结果与显式 Provider 处理', async () => {
  const config = testConfig();
  const results = [{ title: 'ok', url: 'https://example.com/a', snippet: 's', publishedAt: null, rank: 1 }];
  const failed = {
    id: 'bing',
    async search() { throw new AppError('PROVIDER_BLOCKED', 'Bing 被拦截', { provider: 'bing', status: 403 }); },
  };
  const okProvider = {
    id: 'ddg',
    async search() { return { provider: 'ddg', results, ignoredParams: [] }; },
  };
  const service = createSearchService({ config, transport: {}, providers: [failed, okProvider] });
  const out = await service.search({ query: 'q', count: 5 });
  assert.equal(out.provider, 'ddg');
  assert.equal(out.results.length, 1);
  assert.equal(out.attempts[0].provider, 'bing');
  assert.equal(out.attempts[0].ok, false);
  assert.equal(out.attempts[0].code, 'PROVIDER_BLOCKED');
  assert.equal(out.attempts[0].status, 403);
  assert.equal(out.attempts[1].ok, true);

  const allFail = createSearchService({
    config,
    transport: {},
    providers: [
      failed,
      { id: 'ddg', async search() { throw new AppError('PROVIDER_PARSE_FAILED', '结构变了', { provider: 'ddg' }); } },
    ],
  });
  await assert.rejects(
    () => allFail.search({ query: 'q' }),
    (error) => error.code === 'SEARCH_ALL_PROVIDERS_FAILED'
      && /bing/.test(error.message) && /ddg/.test(error.message)
      && /PROVIDER_BLOCKED/.test(error.message) && /结构变了/.test(error.message)
      && error.details.attempts.length === 2,
  );

  const emptyThenOk = createSearchService({
    config,
    transport: {},
    providers: [
      { id: 'bing', async search() { return { provider: 'bing', results: [], recognizedEmpty: true }; } },
      okProvider,
    ],
  });
  const fallback = await emptyThenOk.search({ query: 'q' });
  assert.equal(fallback.provider, 'ddg');
  assert.equal(fallback.results.length, 1);
  assert.equal(fallback.attempts[0].results, 0);

  const allEmpty = createSearchService({
    config,
    transport: {},
    providers: [
      { id: 'bing', async search() { return { provider: 'bing', results: [], recognizedEmpty: true }; } },
      { id: 'ddg', async search() { return { provider: 'ddg', results: [], recognizedEmpty: true }; } },
    ],
  });
  const empty = await allEmpty.search({ query: 'q' });
  assert.equal(empty.provider, 'ddg');
  assert.deepEqual(empty.results, []);
  assert.equal(empty.attempts.length, 2);

  const explicit = createSearchService({ config, transport: {}, providers: [okProvider] });
  await assert.rejects(() => explicit.search({ query: 'q', provider: 'bing' }), (error) => error.code === 'UNKNOWN_PROVIDER');
  await assert.rejects(() => createSearchService({ config, transport: {}, providers: [okProvider] }).search({ query: 'q', provider: 'brave' }), (error) => error.code === 'BRAVE_API_KEY_MISSING');
});

test('搜索参数严格校验：query/count/country/searchLang/freshness/未知字段', () => {
  const config = testConfig();
  assert.equal(validateSearchOptions({ query: '  hi  ' }, config).query, 'hi');
  assert.throws(() => validateSearchOptions({ query: '   ' }, config), (error) => error.code === 'SEARCH_NO_QUERY');
  assert.throws(() => validateSearchOptions({ query: 'x'.repeat(501) }, config), (error) => error.code === 'SEARCH_QUERY_TOO_LONG');
  assert.throws(() => validateSearchOptions({ query: 'x', count: 0 }, config), (error) => error.code === 'SEARCH_INVALID_COUNT');
  assert.throws(() => validateSearchOptions({ query: 'x', count: 21 }, config), (error) => error.code === 'SEARCH_INVALID_COUNT');
  assert.throws(() => validateSearchOptions({ query: 'x', count: 1.5 }, config), (error) => error.code === 'SEARCH_INVALID_COUNT');
  assert.throws(() => validateSearchOptions({ query: 'x', country: 'USA' }, config), (error) => error.code === 'SEARCH_INVALID_COUNTRY');
  assert.throws(() => validateSearchOptions({ query: 'x', searchLang: 'zh_CN!' }, config), (error) => error.code === 'SEARCH_INVALID_LANG');
  assert.throws(() => validateSearchOptions({ query: 'x', freshness: 'hour' }, config), (error) => error.code === 'SEARCH_INVALID_FRESHNESS');
  assert.throws(() => validateSearchOptions({ query: 'x', proxy: 'http://evil' }, config), (error) => error.code === 'SEARCH_UNKNOWN_PARAM');
  const valid = validateSearchOptions({ query: 'x', count: 3, provider: 'bing', country: 'us', searchLang: 'zh-CN', freshness: 'month' }, config);
  assert.deepEqual(valid, { query: 'x', count: 3, provider: 'bing', country: 'US', searchLang: 'zh-CN', freshness: 'month' });
});

test('Brave 可选 Provider：未配置 Key 不注册、不发请求；配置后只走明确参数与请求头', async () => {
  const noKeyConfig = testConfig();
  assert.equal(noKeyConfig.braveEnabled, false);
  const noKeyTransport = fakeTransport('{}', { contentType: 'application/json' });
  const noKeyService = createSearchService({ config: noKeyConfig, transport: noKeyTransport });
  assert.deepEqual(noKeyService.providerIds(), ['bing', 'ddg', 'ddg-lite', 'so360']);
  await assert.rejects(() => noKeyService.search({ query: 'q', provider: 'brave' }), (error) => error.code === 'BRAVE_API_KEY_MISSING');
  assert.equal(noKeyTransport.calls.length, 0);

  const secretKey = 'fake-brave-key-1234567890';
  const config = testConfig({
    BRAVE_API_KEY: secretKey,
    SEARCH_BRAVE_CONTEXT_THRESHOLD_MODE: 'strict',
    SEARCH_BRAVE_MAX_TOKENS: '2048',
  });
  assert.equal(config.braveEnabled, true);
  assert.equal(JSON.stringify(config).includes(secretKey), false, '配置序列化不能带出 Key');
  const transport = fakeTransport(JSON.stringify({
    grounding: {
      generic: [{
        url: 'https://example.com/brave',
        title: 'Brave 来源',
        snippet: '摘要',
        text: '提取的长上下文正文片段',
        page_age: '2026-05-01',
      }],
    },
  }), { contentType: 'application/json' });
  const logs = [];
  const service = createSearchService({ config, transport, logger: (line) => logs.push(line) });
  assert.deepEqual(service.providerIds(), ['bing', 'ddg', 'ddg-lite', 'so360', 'brave']);
  const out = await service.search({
    query: 'brave test', count: 2, provider: 'brave', country: 'US', searchLang: 'zh-CN', freshness: 'day',
  });
  assert.equal(out.provider, 'brave');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].title, 'Brave 来源');
  assert.equal(out.results[0].url, 'https://example.com/brave');
  assert.equal(out.results[0].snippet, '摘要');
  assert.equal(out.results[0].content, '提取的长上下文正文片段');
  assert.equal(out.results[0].publishedAt, '2026-05-01');
  assert.equal(out.results[0].rank, 1);

  const req = transport.calls[0];
  const url = new URL(req.url);
  assert.equal(url.origin + url.pathname, 'https://api.search.brave.com/res/v1/llm/context');
  assert.equal(url.searchParams.get('q'), 'brave test');
  assert.equal(url.searchParams.get('country'), 'US');
  assert.equal(url.searchParams.get('search_lang'), 'zh-CN');
  assert.equal(url.searchParams.get('freshness'), 'pd');
  assert.equal(url.searchParams.get('maximum_number_of_urls'), '2');
  assert.equal(url.searchParams.get('maximum_number_of_tokens'), '2048');
  assert.equal(url.searchParams.get('context_threshold_mode'), 'strict');
  assert.equal(req.options.headers['x-subscription-token'], secretKey);
  assert.equal(logs.join('\n').includes(secretKey), false);
});

test('Brave：429 不重试；5xx 有限指数退避；解析失败分类；日志不含 Key', async () => {
  const secretKey = 'fake-brave-key-abcdefghijk';
  const config = testConfig({ BRAVE_API_KEY: secretKey, SEARCH_BRAVE_RETRY_BASE_MS: '1', SEARCH_BRAVE_MAX_RETRIES: '2' });
  const provider = createBraveProvider({ sleep: async () => {} });
  const makeLogs = () => [];
  const ctxOf = (transport, logs) => ({ config, transport, signal: null, logger: (line) => logs.push(line) });

  let calls = 0;
  const rateLimited = { async request() { calls += 1; throw new AppError('HTTP_ERROR', 'HTTP 429', { status: 429, retryable: true }); } };
  const logs429 = makeLogs();
  await assert.rejects(
    () => provider.search('q', { count: 3 }, ctxOf(rateLimited, logs429)),
    (error) => error.code === 'BRAVE_RATE_LIMITED' && error.status === 429,
  );
  assert.equal(calls, 1, '429 不能重试');
  assert.equal(logs429.join('\n').includes(secretKey), false);

  let seqCalls = 0;
  const sequence = {
    async request() {
      seqCalls += 1;
      if (seqCalls < 3) throw new AppError('HTTP_ERROR', 'HTTP 503', { status: 503, retryable: true });
      return {
        statusCode: 200, headers: { 'content-type': 'application/json' }, contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ results: [{ url: 'https://example.com/ok', title: 'ok', snippet: 's' }] }), 'utf8'),
        finalUrl: 'https://api.search.brave.com/res/v1/llm/context',
      };
    },
  };
  const logs503 = makeLogs();
  const out = await provider.search('q', { count: 3 }, ctxOf(sequence, logs503));
  assert.equal(seqCalls, 3, '5xx 应有限重试');
  assert.equal(out.results.length, 1);
  assert.equal(logs503.length, 3);
  assert.match(logs503[0], /brave 请求 #1 失败/);
  assert.equal(logs503.join('\n').includes(secretKey), false);

  const exhausted = {
    async request() { return Promise.reject(new AppError('HTTP_ERROR', 'HTTP 502', { status: 502, retryable: true })); },
  };
  await assert.rejects(
    () => provider.search('q', { count: 3 }, ctxOf(exhausted, makeLogs())),
    (error) => error.code === 'BRAVE_UPSTREAM_ERROR' && error.status === 502,
  );

  const badJson = fakeTransport('not json', { contentType: 'application/json' });
  await assert.rejects(
    () => provider.search('q', { count: 3 }, ctxOf(badJson, makeLogs())),
    (error) => error.code === 'BRAVE_PARSE_FAILED',
  );

  const items = extractBraveItems({
    grounding: { generic: [{ url: 'https://example.com/a', title: 't', text: 'abc', snippet: '' }] },
  });
  assert.deepEqual(items[0], {
    title: 't', url: 'https://example.com/a', snippet: 'abc', publishedAt: null, content: 'abc',
  });
});

test('parseBingHtml：坏链接被跳过，没有可解析结果时返回空数组', () => {
  assert.deepEqual(parseBingHtml('<html><body>empty</body></html>'), []);
});

test('搜索服务默认装配：真实 Provider 组合下 Bing 被拦截会回退到 DuckDuckGo 并保留失败原因', async () => {
  const transport = {
    calls: [],
    async request(url, options) {
      this.calls.push(String(url));
      if (String(url).includes('bing.com')) {
        throw new AppError('HTTP_ERROR', 'HTTP 429', { status: 429, retryable: true });
      }
      if (String(url).includes('html.duckduckgo.com')) {
        return {
          statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
          contentType: 'text/html; charset=utf-8', body: Buffer.from(fixture('ddg.html'), 'utf8'), finalUrl: String(url),
        };
      }
      throw new Error('unexpected url ' + url);
    },
  };
  const service = createSearchService({ config: testConfig(), transport });
  const out = await service.search({ query: 'q', count: 2 });
  assert.equal(out.provider, 'ddg');
  assert.equal(out.results.length, 2);
  assert.equal(out.attempts[0].provider, 'bing');
  assert.equal(out.attempts[0].ok, false);
  assert.equal(out.attempts[0].status, 429);
  assert.equal(out.attempts[1].ok, true);
  assert.ok(transport.calls.length >= 2);
});

test('Provider 健壮性：单双引号、大小写、class 顺序、缺标题摘要、坏 URL 与数量限制', async () => {
  const bingHtml = `<html><body>
    <LI CLASS='foo B_ALGO bar'><H2><A HREF='https://example.com/one'>标题一 &amp; 测试</A></H2><P>摘要一</P></LI>
    <li id="x" class="B_ALGO"><h2><a href=https://example.com/two>无摘要</a></h2></li>
    <li class="b_algo"><h2><a href='https://example.com/three'></a></h2><p>无标题</p></li>
    <li class="b_algo"><h2><a href="https://example.com/one">重复</a></h2><p>重复摘要</p></li>
    <li class="b_algo"><h2><a href="mailto:x@example.com">坏链接</a></h2></li>
  </body></html>`;
  const bingTransport = fakeTransport(bingHtml);
  const bing = await createBingProvider().search('q', { count: 10 }, providerCtx(bingTransport));
  assert.equal(bing.results.length, 3);
  assert.equal(bing.results[0].title, '标题一 & 测试');
  assert.equal(bing.results[0].url, 'https://example.com/one');
  assert.equal(bing.results[1].url, 'https://example.com/two');
  assert.equal(bing.results[1].snippet, '');
  assert.equal(bing.results[2].title, '(无标题)');
  assert.equal(bing.results[2].snippet, '无标题');
  const limitedBing = await createBingProvider().search('q', { count: 2 }, providerCtx(fakeTransport(bingHtml)));
  assert.equal(limitedBing.results.length, 2);

  const ddgHtml = `<html><body>
    <div class="result"><A CLASS='x result__a' HREF='https://example.com/a'>标题一</A><A CLASS='result__snippet extra' HREF='#'>摘要一</A></div>
    <div class="result"><a class='result__a' href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">重复</a><a class='result__snippet'>重复摘要</a></div>
    <div class="result"><a class="result__a" href="https://example.com/b">无摘要</a></div>
    <div class="result"><a class="result__a" href="javascript:alert(1)">坏链接</a><a class="result__snippet">坏</a></div>
  </body></html>`;
  const ddg = createDdgProvider('ddg');
  const ddgOut = await ddg.search('q', { count: 10 }, providerCtx(fakeTransport(ddgHtml)));
  assert.equal(ddgOut.results.length, 2);
  assert.equal(ddgOut.results[0].title, '标题一');
  assert.equal(ddgOut.results[0].url, 'https://example.com/a');
  assert.equal(ddgOut.results[1].url, 'https://example.com/b');
  assert.equal(ddgOut.results[1].snippet, '');
  const limitedDdg = await ddg.search('q', { count: 1 }, providerCtx(fakeTransport(ddgHtml)));
  assert.equal(limitedDdg.results.length, 1);
});

test('工具未知参数拒绝：search/fetch 在校验阶段拒绝，不触达网络或实现', async () => {
  const calls = [];
  const app = createApp({
    config: testConfig(),
    transport: {},
    searchService: {
      providerIds: () => ['bing'],
      async search(args) { calls.push({ search: args }); return { provider: 'bing', results: [] }; },
    },
    fetchImpl: async (url) => { calls.push({ fetch: url }); return { url }; },
  });
  await assert.rejects(
    () => app.callTool('search', { query: 'x', unexpected: 1 }),
    (error) => error.code === 'SEARCH_UNKNOWN_PARAM',
  );
  await assert.rejects(
    () => app.callTool('fetch', { url: 'https://example.com', maxChars: 500, proxy: 'http://127.0.0.1:1' }),
    (error) => error.code === 'FETCH_UNKNOWN_PARAM',
  );
  await assert.rejects(
    () => app.callTool('fetch', { url: 'https://example.com', headers: {} }),
    (error) => error.code === 'FETCH_UNKNOWN_PARAM',
  );
  assert.equal(calls.length, 0, '未知参数不得进入 Provider 或网络层');
});

test('付费 Provider 成本闸：默认并行不调用，免费源全无结果时才兜底，显式指定只走付费', async () => {
  const config = testConfig({ BRAVE_API_KEY: 'fake-brave-key-1234567890' });
  const resultOf = (url) => [{
    title: 'T', url, snippet: '', publishedAt: null, rank: 1,
  }];

  const freeCalls = [];
  const freeOk = {
    id: 'bing',
    async search() { freeCalls.push('bing'); return { results: resultOf('https://example.com/free'), ignoredParams: [] }; },
  };
  const paidCalls = [];
  const paid = {
    id: 'brave',
    kind: 'paid-optional',
    async search() { paidCalls.push('brave'); return { results: resultOf('https://example.com/paid'), ignoredParams: [] }; },
  };
  const service = createSearchService({ config, transport: {}, providers: [freeOk, paid] });
  const out = await service.search({ query: 'q' });
  assert.deepEqual(freeCalls, ['bing']);
  assert.deepEqual(paidCalls, [], '免费源有结果时不得调用付费接口');
  assert.equal(out.results.length, 1);
  assert.equal(out.attempts.length, 1);

  const failingCalls = [];
  const failingFree = {
    id: 'bing',
    async search() { failingCalls.push('bing'); throw new AppError('NETWORK_ERROR', 'reset'); },
  };
  const fallbackPaidCalls = [];
  const fallbackPaid = {
    id: 'brave',
    kind: 'paid-optional',
    async search() { fallbackPaidCalls.push('brave'); return { results: resultOf('https://example.com/paid'), ignoredParams: [] }; },
  };
  const fallback = await createSearchService({
    config, transport: {}, providers: [failingFree, fallbackPaid],
  }).search({ query: 'q' });
  assert.deepEqual(failingCalls, ['bing']);
  assert.deepEqual(fallbackPaidCalls, ['brave']);
  assert.equal(fallback.results.length, 1);
  assert.equal(fallback.attempts.length, 2);
  assert.equal(fallback.attempts[0].ok, false);
  assert.equal(fallback.attempts[1].ok, true);

  const explicitPaidCalls = [];
  const explicitFreeCalls = [];
  const explicitPaid = {
    id: 'brave',
    kind: 'paid-optional',
    async search() { explicitPaidCalls.push('brave'); return { results: resultOf('https://example.com/paid'), ignoredParams: [] }; },
  };
  const explicitFree = {
    id: 'bing',
    async search() { explicitFreeCalls.push('bing'); return { results: resultOf('https://example.com/free'), ignoredParams: [] }; },
  };
  await createSearchService({
    config, transport: {}, providers: [explicitFree, explicitPaid],
  }).search({ query: 'q', provider: 'brave' });
  assert.deepEqual(explicitPaidCalls, ['brave']);
  assert.deepEqual(explicitFreeCalls, [], '显式指定付费源时不应调用免费源');
});
