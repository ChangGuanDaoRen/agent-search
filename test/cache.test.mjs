// 本地缓存：命中/过期条件请求/refresh/分片读取/查询缓存/降级（临时目录，不碰仓库 data/）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCache } from '../src/cache/store.mjs';
import { urlKey } from '../src/cache/key.mjs';
import { fetchPage } from '../src/content/extract.mjs';
import { createSearchService } from '../src/search/index.mjs';
import { AppError } from '../src/errors.mjs';
import { testConfig } from '../scripts/test-helpers.mjs';

const DAY = 86400000;

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-search-cache-'));
  return {
    dir,
    dbPath: path.join(dir, 'cache.db'),
    // Windows 上 SQLite 的 -wal/-shm 句柄关闭有延迟，删除要带重试
    cleanup() {
      fs.rmSync(dir, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 50,
      });
    },
  };
}

/** 统一收尾：必须先关库再删目录，否则 Windows 上会 EPERM（t.after 按注册顺序执行）。 */
function useCache(t, tmp) {
  const config = testConfig({ SEARCH_CACHE: '1', SEARCH_CACHE_DB: tmp.dbPath });
  const cache = createCache({ config });
  t.after(() => {
    cache.close();
    tmp.cleanup();
  });
  return { config, cache };
}

function pageTransport({ html = '<html><head><title>T</title></head><body><article><p>asyncio 事件循环正文</p></article></body></html>', etag = '"v1"' } = {}) {
  const calls = [];
  return {
    calls,
    async request(url, options = {}) {
      calls.push({ url: String(url), headers: options.headers ?? {} });
      const conditional = options.headers?.['if-none-match'];
      if (conditional === etag) {
        throw new AppError('HTTP_ERROR', 'HTTP 304', { status: 304 });
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', etag },
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        finalUrl: String(url),
      };
    },
  };
}

function seedStalePage(cache, url, { etag = '"v1"', text = '旧正文 asyncio 事件循环' } = {}) {
  cache.putPage({
    urlHash: urlKey(url),
    url,
    finalUrl: url,
    title: '旧标题',
    text,
    textHash: 'oldhash0000000000',
    etag,
    lastModified: null,
    status: 200,
    contentType: 'text/html',
    publishedAt: null,
    empty: false,
    parseLimited: false,
    fetchedAt: Date.now() - 30 * DAY,
  });
}

test('缓存：第二次 fetch 命中本地库，不再发请求并带 cached/ageSeconds/textHash', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  const transport = pageTransport();
  const url = 'https://example.com/article';

  const first = await fetchPage(url, { transport, config, cache });
  assert.equal(first.cached, undefined);
  assert.equal(first.textHash.length, 16);
  assert.match(first.text, /asyncio 事件循环正文/);
  assert.equal(transport.calls.length, 1);

  const second = await fetchPage(url, { transport, config, cache });
  assert.equal(transport.calls.length, 1, '命中缓存不得再发请求');
  assert.equal(second.cached, true);
  assert.equal(second.textHash, first.textHash);
  assert.equal(typeof second.ageSeconds, 'number');
  assert.equal(second.ageSeconds >= 0, true);
  assert.equal(second.text, first.text);

  const stats = cache.stats();
  assert.equal(stats.available, true);
  assert.equal(stats.pages, 1);
  assert.equal(stats.bytes > 0, true);
});

test('缓存：JSON文本响应可写入并命中缓存', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  let calls = 0;
  const transport = {
    async request(url) {
      calls += 1;
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from('{"ok":true}', 'utf8'),
        finalUrl: String(url),
      };
    },
  };
  const url = 'https://example.com/data.json';
  const first = await fetchPage(url, { transport, config, cache });
  assert.equal(first.contentType, 'application/json');
  assert.equal(first.text, '{"ok":true}');
  assert.equal(first.cached, undefined);

  const second = await fetchPage(url, { transport, config, cache });
  assert.equal(calls, 1, 'JSON 缓存命中不得再发请求');
  assert.equal(second.cached, true);
  assert.equal(second.textHash, first.textHash);
  assert.equal(second.text, first.text);
});

test('缓存：过期后用 If-None-Match 条件请求，304 只续期并返回旧正文', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  const transport = pageTransport();
  const url = 'https://example.com/stale';
  seedStalePage(cache, url);

  const out = await fetchPage(url, { transport, config, cache });
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].headers['if-none-match'], '"v1"');
  assert.equal(out.cached, true);
  assert.equal(out.title, '旧标题');
  assert.match(out.text, /旧正文/);

  const refreshed = cache.getPage(urlKey(url));
  assert.equal(Date.now() - refreshed.fetchedAt < 60000, true, '304 应刷新 fetched_at');
});

test('缓存：过期且服务端返回 200 时覆盖旧条目', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  const transport = pageTransport({ etag: '"v2"' });
  const url = 'https://example.com/updated';
  seedStalePage(cache, url);

  const out = await fetchPage(url, { transport, config, cache });
  assert.equal(out.cached, undefined);
  assert.equal(out.title, 'T');
  assert.match(out.text, /asyncio 事件循环正文/);
  assert.equal(cache.getPage(urlKey(url)).etag, '"v2"');
});

test('缓存：refresh=true 跳过缓存读，强制重取', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  const transport = pageTransport();
  const url = 'https://example.com/refresh';

  await fetchPage(url, { transport, config, cache });
  assert.equal(transport.calls.length, 1);
  const forced = await fetchPage(url, { transport, config, cache, refresh: true });
  assert.equal(transport.calls.length, 2);
  assert.equal(forced.cached, undefined);
});

test('分片读取：offset/limit 与完整文本同一坐标系，chars 仍是全文码点数', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  const longText = `开头${'中间内容'.repeat(200)}结尾`;
  const transport = pageTransport({
    html: `<html><body><article><p>${longText}</p></article></body></html>`,
  });
  const url = 'https://example.com/long';
  const full = await fetchPage(url, { transport, config, cache, maxChars: 40000 });

  const slice = await fetchPage(url, { transport, config, cache, offset: 10, limit: 200 });
  assert.equal(transport.calls.length, 1, '分片读取应复用缓存');
  assert.equal(slice.chars, full.chars);
  assert.equal(slice.offset, 10);
  assert.equal(slice.limit, 200);
  assert.equal(slice.text, full.text.slice(10, 210));
  assert.equal(slice.truncated, true);

  const tail = await fetchPage(url, { transport, config, cache, offset: full.text.length - 30, limit: 200 });
  assert.equal(tail.text, full.text.slice(full.text.length - 30));
  assert.equal(tail.truncated, false);
});

test('查询缓存：同一 query 第二次直接返回缓存，Provider 不再被调用', async (t) => {
  const tmp = tempDb();
  const { config, cache } = useCache(t, tmp);
  let calls = 0;
  const provider = {
    id: 'fake',
    async search() {
      calls += 1;
      return { results: [{ title: 'T', url: 'https://example.com/a', snippet: '', publishedAt: null, rank: 1 }] };
    },
  };
  const service = createSearchService({ config, transport: {}, providers: [provider], cache });
  const first = await service.search({ query: '缓存测试', count: 3 });
  assert.equal(calls, 1);
  assert.equal(first.cached, undefined);
  assert.equal(first.results.length, 1);

  const second = await service.search({ query: '缓存测试', count: 3 });
  assert.equal(calls, 1, '查询缓存命中不得再调用 Provider');
  assert.equal(second.cached, true);
  assert.equal(second.results.length, 1);
  assert.equal(second.provider, first.provider);

  await service.search({ query: '缓存测试', count: 4 });
  assert.equal(calls, 2, 'count 变化属于不同 key，应重新查询');
});

test('缓存降级：SEARCH_CACHE=0 时不建库、不写盘，fetch 明确带 cacheAvailable=false', async (t) => {
  const tmp = tempDb();
  const config = testConfig({ SEARCH_CACHE_DB: tmp.dbPath });
  assert.equal(config.cacheEnabled, false);
  const cache = createCache({ config });
  t.after(() => {
    cache.close();
    tmp.cleanup();
  });
  const transport = pageTransport();

  const out = await fetchPage('https://example.com/nocache', { transport, config, cache });
  assert.equal(out.cacheAvailable, false);
  assert.match(out.text, /asyncio 事件循环正文/);
  assert.equal(fs.existsSync(tmp.dbPath), false, '关闭缓存不得创建库文件');
  assert.equal(cache.stats().available, false);
});

test('缓存键：URL 归一后同键，不同查询参数不同键', () => {
  assert.equal(urlKey('https://example.com/a?utm_source=x'), urlKey('https://example.com/a/'));
  assert.notEqual(urlKey('https://example.com/a?x=1'), urlKey('https://example.com/a?x=2'));
});
