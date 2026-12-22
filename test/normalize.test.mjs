// URL 规范化：去重键只做确定等价变换，输出 URL 不被改写。
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalKey, normalizeSearchResults } from '../src/search/normalize.mjs';

test('canonicalKey：协议/大小写/www/尾斜杠/锚点/追踪参数归一', () => {
  const cases = [
    ['https://example.com/a', 'example.com/a'],
    ['http://example.com/a', 'example.com/a'],
    ['https://WWW.Example.COM', 'example.com/'],
    ['https://www.example.com/a/', 'example.com/a'],
    ['https://example.com/a//', 'example.com/a'],
    ['https://example.com/a#frag', 'example.com/a'],
    ['https://example.com/a?utm_source=news&utm_medium=x', 'example.com/a'],
    ['https://example.com/a?spm=1&fbclid=x', 'example.com/a'],
    ['https://example.com/a?b=2&a=1', 'example.com/a?a=1&b=2'],
    ['https://example.com/a?a=1&b=2', 'example.com/a?a=1&b=2'],
    ['https://example.com:8443/a', 'example.com:8443/a'],
    ['https://example.com/?q=1', 'example.com/?q=1'],
    ['https://example.com', 'example.com/'],
    ['https://user:pass@example.com/', ''],
    ['ftp://example.com/a', ''],
    ['javascript:alert(1)', ''],
    ['', ''],
    ['not a url', ''],
  ];
  for (const [input, expected] of cases) {
    assert.equal(canonicalKey(input), expected, input);
  }
});

test('canonicalKey：不同路径/主机/参数值不被错误合并', () => {
  assert.notEqual(canonicalKey('https://example.com/a'), canonicalKey('https://example.com/b'));
  assert.notEqual(canonicalKey('https://example.com/a'), canonicalKey('https://example.org/a'));
  assert.notEqual(canonicalKey('https://example.com/a?x=1'), canonicalKey('https://example.com/a?x=2'));
  assert.notEqual(canonicalKey('https://example.com/a'), canonicalKey('https://example.com/a/b'));
  // 非追踪参数不能删
  assert.notEqual(canonicalKey('https://example.com/a?id=7'), canonicalKey('https://example.com/a'));
});

test('normalizeSearchResults：用 canonicalKey 去重，但输出保留原始 URL 形态', () => {
  const results = normalizeSearchResults([
    { title: 'first', url: 'https://example.com/a?utm_source=news', snippet: '' },
    { title: 'second', url: 'https://example.com/a', snippet: '' },
    { title: 'third', url: 'https://example.com/b/', snippet: '' },
    { title: 'fourth', url: 'https://example.com/b', snippet: '' },
  ], { count: 10 });
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://example.com/a?utm_source=news');
  assert.equal(results[0].rank, 1);
  assert.equal(results[1].url, 'https://example.com/b/');
  assert.equal(results[1].rank, 2);
});
