// 360 Provider：真实结构解析、中间页丢弃、去重、分页串行、cookie 预热与反爬分类。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, testConfig } from '../scripts/test-helpers.mjs';
import {
  createSo360Provider, isIntermediateSo360Url, parseSo360Html,
} from '../src/search/providers/so360.mjs';

const HOME = 'https://www.so.com/';

function fakeTransport({ page1 = fixture('so360.html'), page2 = fixture('so360-p2.html'), cookie = 'so.com=anon-token; path=/' } = {}) {
  const calls = [];
  return {
    calls,
    async request(url, options = {}) {
      const target = String(url);
      calls.push({ url: target, options });
      if (target === HOME) {
        return {
          statusCode: 200,
          headers: { 'set-cookie': [cookie], 'content-type': 'text/html' },
          contentType: 'text/html',
          body: Buffer.alloc(0),
          finalUrl: target,
        };
      }
      const pn = new URL(target).searchParams.get('pn');
      const html = pn === '2' ? page2 : page1;
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        finalUrl: target,
      };
    },
  };
}

function ctxOf(transport, extra = {}) {
  return { config: testConfig(), transport, signal: null, logger: () => {}, ...extra };
}

test('360 解析：data-mdurl 取真实落地页，中间页整条丢弃，标题与摘要清洗', () => {
  const parsed = parseSo360Html(fixture('so360.html'));
  assert.equal(parsed.length, 3, '第 3 条只有中间页应被丢弃，重复条目保留给去重环节');
  assert.equal(parsed[0].title, 'Python asyncio 模块 | 菜鸟教程');
  assert.equal(parsed[0].url, 'https://www.runoob.com/python3/python-asyncio.html');
  assert.match(parsed[0].snippet, /并发任务/);
  assert.equal(parsed[1].url, 'https://www.cnblogs.com/Red-Sun/p/16934843.html');
  assert.match(parsed[1].title, /异步协程/);
  for (const item of parsed) {
    assert.equal(/so\.com\/link/.test(item.url), false, '不能把中间页当结果地址');
  }
});

test('360 中间页判定：只认 so.com 的 /link 与 /search，其他域名不受影响', () => {
  assert.equal(isIntermediateSo360Url('https://www.so.com/link?m=x'), true);
  assert.equal(isIntermediateSo360Url('https://so.com/link?m=x'), true);
  assert.equal(isIntermediateSo360Url('https://www.so.com/search?q=x'), true);
  assert.equal(isIntermediateSo360Url('https://example.com/link?m=x'), false);
  assert.equal(isIntermediateSo360Url('https://www.so.com/s?q=x'), false);
  assert.equal(isIntermediateSo360Url('not a url'), false);
});

test('360 搜索：抽取唯一结果、去重、cookie 预热只发一次并带入后续请求', async () => {
  const transport = fakeTransport();
  const provider = createSo360Provider();
  const first = await provider.search('python asyncio', { count: 8 }, ctxOf(transport));
  assert.equal(first.results.length, 2, '同 URL 重复条目应被去重');
  assert.equal(first.results[0].rank, 1);
  assert.equal(first.results[1].rank, 2);
  assert.equal(first.results[0].url, 'https://www.runoob.com/python3/python-asyncio.html');

  const homeCalls = transport.calls.filter((call) => call.url === HOME);
  assert.equal(homeCalls.length, 1);
  assert.equal(homeCalls[0].options.headersOnly, true, '预热只读响应头');

  const pageCalls = transport.calls.filter((call) => call.url !== HOME);
  assert.equal(pageCalls.length, 1, 'count=8 只需第 1 页');
  const pageUrl = new URL(pageCalls[0].url);
  assert.equal(pageUrl.origin + pageUrl.pathname, 'https://www.so.com/s');
  assert.equal(pageUrl.searchParams.get('pn'), '1');
  assert.equal(pageUrl.searchParams.get('q'), 'python asyncio');
  assert.equal(pageCalls[0].options.headers.cookie, 'so.com=anon-token');

  await provider.search('python asyncio', { count: 8 }, ctxOf(transport));
  assert.equal(transport.calls.filter((call) => call.url === HOME).length, 1, 'cookie 未过期不重复预热');
});

test('360 分页：count=10 必须取两页且串行，第 2 页结果被并入', async () => {
  const transport = fakeTransport();
  const provider = createSo360Provider();
  const out = await provider.search('python asyncio', { count: 10 }, ctxOf(transport));
  const pageCalls = transport.calls.filter((call) => call.url !== HOME);
  assert.equal(pageCalls.length, 2);
  const pns = pageCalls.map((call) => new URL(call.url).searchParams.get('pn'));
  assert.deepEqual(pns, ['1', '2']);
  assert.equal(out.results.length, 4);
  assert.equal(out.results.some((item) => item.url.includes('zhihu.com')), true);
  assert.equal(out.results.some((item) => item.url.includes('csdn.net')), true);
});

test('360 时间范围：freshness 映射到 adv_t，未传时不带该参数', async () => {
  const withFresh = fakeTransport();
  await createSo360Provider().search('q', { count: 2, freshness: 'week' }, ctxOf(withFresh));
  const first = new URL(withFresh.calls.find((call) => call.url !== HOME).url);
  assert.equal(first.searchParams.get('adv_t'), 'w');

  const withoutFresh = fakeTransport();
  await createSo360Provider().search('q', { count: 2 }, ctxOf(withoutFresh));
  const second = new URL(withoutFresh.calls.find((call) => call.url !== HOME).url);
  assert.equal(second.searchParams.has('adv_t'), false);
});

test('360 反爬与无结果分开分类：验证码抛 PROVIDER_BLOCKED，明确无结果标记 recognizedEmpty', async () => {
  const blocked = fakeTransport({
    page1: '<html><body><div>访问异常，请完成安全验证</div></body></html>',
  });
  await assert.rejects(
    () => createSo360Provider().search('q', { count: 8 }, ctxOf(blocked)),
    (error) => error.code === 'PROVIDER_BLOCKED' && error.provider === 'so360',
  );

  const empty = fakeTransport({
    page1: '<html><body><p>抱歉，没有找到与“q”相关的结果</p></body></html>',
  });
  const out = await createSo360Provider().search('q', { count: 8 }, ctxOf(empty));
  assert.deepEqual(out.results, []);
  assert.equal(out.recognizedEmpty, true);

  const garbled = fakeTransport({ page1: '<html><body><p>random page</p></body></html>' });
  await assert.rejects(
    () => createSo360Provider().search('q', { count: 8 }, ctxOf(garbled)),
    (error) => error.code === 'PROVIDER_PARSE_FAILED',
  );
});

test('360 能力声明：支持时间范围，不支持 country/searchLang，权重与分页位正确', async () => {
  const provider = createSo360Provider();
  assert.equal(provider.id, 'so360');
  assert.equal(provider.kind, 'free');
  assert.equal(provider.weight, 1.2);
  assert.equal(provider.paging, true);
  assert.equal(provider.supports.freshness, true);
  assert.equal(provider.supports.country, false);
  assert.equal(provider.supports.searchLang, false);
});
