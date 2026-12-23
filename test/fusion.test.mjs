// 融合排序：加权 RRF、跨源去重合并、共识/词法/时效加分与截断。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fuse, lexicalCoverage, recencyFactor } from '../src/search/fusion.mjs';
import { queryTokens } from '../src/content/tokens.mjs';

const NOW = Date.parse('2026-12-22T00:00:00Z');

function item(url, title, rank, extra = {}) {
  return { title, url, snippet: '', publishedAt: null, rank, ...extra };
}

test('queryTokens：拉丁词长 >= 2、中文 2-gram、单字保留、去重', () => {
  assert.deepEqual(queryTokens('Hello AI').sort(), ['ai', 'hello']);
  // 四字中文按滑动窗口产生 3 个 2-gram
  assert.deepEqual(queryTokens('中文搜索').sort(), ['中文', '搜索', '文搜'].sort());
  assert.deepEqual(queryTokens('中'), ['中']);
  assert.deepEqual(queryTokens('a'), [], '单字母拉丁词不计入');
  assert.deepEqual(queryTokens(''), []);
  assert.deepEqual(queryTokens('AI ai').sort(), ['ai']);
});

test('lexicalCoverage：命中比例 0～1，空查询为 0', () => {
  const entry = { title: 'Hello World 示例', snippet: '', url: 'https://example.com/hello' };
  assert.equal(lexicalCoverage('hello world', entry), 1);
  assert.equal(lexicalCoverage('hello missing', entry), 0.5);
  assert.equal(lexicalCoverage('zzz qqq', entry), 0);
  assert.equal(lexicalCoverage('', entry), 0);
});

test('recencyFactor：30 天内满分、1 年以上归零、无日期为 0', () => {
  assert.equal(recencyFactor(null, NOW), 0);
  assert.equal(recencyFactor('not-a-date', NOW), 0);
  assert.equal(recencyFactor(new Date(NOW - 5 * 86400000).toISOString(), NOW), 1);
  assert.equal(recencyFactor(new Date(NOW - 400 * 86400000).toISOString(), NOW), 0);
  const mid = recencyFactor(new Date(NOW - 100 * 86400000).toISOString(), NOW);
  assert.equal(mid > 0 && mid < 1, true);
});

test('fuse：跨源同 URL 合并，标题/摘要取最长、https 优先、引擎取并集', () => {
  const out = fuse([
    { id: 'a', weight: 1, results: [item('https://example.com/x', 'A 页面', 1, { snippet: '短' }), item('https://example.com/y', 'A 第二', 2)] },
    {
      id: 'b',
      weight: 1,
      results: [
        item('http://www.example.com/x/', 'B 页面更长标题', 1, { snippet: '更长的摘要内容', publishedAt: '2026-12-01' }),
        item('https://example.com/z', 'B 第三', 2),
      ],
    },
  ], { count: 8, query: '页面', now: NOW });
  assert.equal(out.results.length, 3);
  const first = out.results[0];
  assert.equal(first.url, 'https://example.com/x', 'https 优先且保留原始路径');
  assert.equal(first.title, 'B 页面更长标题');
  assert.equal(first.snippet, '更长的摘要内容');
  assert.equal(first.publishedAt, '2026-12-01');
  assert.deepEqual(first.engines, ['a', 'b']);
  assert.equal(first.rank, 1);
  assert.deepEqual(Object.keys(first.scoreBreakdown).sort(), ['consensus', 'lexical', 'recency', 'rrf']);
  assert.equal(first.score > out.results[1].score, true);
});

test('fuse：两个引擎都命中的结果优先于单引擎结果', () => {
  const shared = item('https://example.com/shared', 'X', 2);
  const out = fuse([
    { id: 'a', weight: 1, results: [item('https://example.com/only-a', 'Y', 1), shared] },
    { id: 'b', weight: 1, results: [item('https://example.com/shared', 'X', 2)] },
  ], { count: 5, query: 'x', now: NOW });
  assert.equal(out.results[0].url, 'https://example.com/shared');
  assert.deepEqual(out.results[0].engines, ['a', 'b']);
  assert.equal(out.results[0].scoreBreakdown.rrf > 0, true);
  assert.equal(out.results[0].scoreBreakdown.consensus > 0, true);
});

test('fuse：权重影响排序，同源重复 URL 不重复计分', () => {
  const weighted = fuse([
    { id: 'heavy', weight: 3, results: [item('https://example.com/h', 'H', 1)] },
    { id: 'light', weight: 1, results: [item('https://example.com/l', 'L', 1)] },
  ], { count: 5, query: '', now: NOW });
  assert.equal(weighted.results[0].url, 'https://example.com/h');

  const duplicated = fuse([
    { id: 'a', weight: 1, results: [item('https://example.com/x', 'X', 1), item('https://example.com/x?utm_source=s', 'X2', 1)] },
    { id: 'b', weight: 1, results: [item('https://example.com/y', 'Y', 1)] },
  ], { count: 5, query: '', now: NOW });
  assert.equal(duplicated.results.length, 2);
  const x = duplicated.results.find((entry) => entry.url.startsWith('https://example.com/x'));
  assert.equal(x.engines.length, 1);
  assert.equal(x.scoreBreakdown.consensus, 0);
});

test('fuse：截断到 count，rank 连续，provider 为贡献最高分的引擎', () => {
  const out = fuse([
    { id: 'a', weight: 1, results: [item('https://example.com/1', 'T1', 1), item('https://example.com/2', 'T2', 2)] },
    { id: 'b', weight: 1, results: [item('https://example.com/3', 'T3', 1)] },
  ], { count: 2, query: '', now: NOW });
  assert.equal(out.results.length, 2);
  assert.deepEqual(out.results.map((entry) => entry.rank), [1, 2]);
  // 截断后只剩两条第 1 名：同权重同顺位时贡献相同，先遍历到的 a 胜出
  assert.equal(out.provider, 'a');
  // 权重差异能改变贡献最高者
  const weighted = fuse([
    { id: 'a', weight: 1, results: [item('https://example.com/1', 'T1', 1)] },
    { id: 'b', weight: 2, results: [item('https://example.com/2', 'T2', 1)] },
  ], { count: 2, query: '', now: NOW });
  assert.equal(weighted.provider, 'b');
  assert.equal(fuse([], { count: 5 }).provider, '');
  assert.deepEqual(fuse([], { count: 5 }).results, []);
});

test('fuse：无有效 URL 或非 http(s) 的条目被丢弃', () => {
  const out = fuse([
    { id: 'a', weight: 1, results: [{ title: 'bad', url: 'javascript:alert(1)', rank: 1 }, { title: 'ok', url: 'https://example.com/ok', rank: 2 }] },
  ], { count: 5, query: '', now: NOW });
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].url, 'https://example.com/ok');
});
