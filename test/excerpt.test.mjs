// 摘录定位：中英文分词、命中密度、窗口不重叠、偏移可直接切片复现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { locateExcerpts } from '../src/content/excerpt.mjs';

const FILLER = '这是一段与查询无关的填充文字，用来拉开命中位置之间的距离。';

function pageText() {
  return [
    FILLER.repeat(3),
    'Python 的 asyncio 提供事件循环，协程在事件循环里排队执行。',
    FILLER.repeat(6),
    '实际项目中，asyncio 的事件循环由 loop 对象驱动，任务通过 create_task 提交。',
    FILLER.repeat(6),
    '理解事件循环对写高并发服务很关键。',
  ].join('\n');
}

test('摘录：偏移与窗口切片一致，text 可由 start/end 原样复现', () => {
  const text = pageText();
  const excerpts = locateExcerpts(text, 'asyncio 事件循环', { window: 160, max: 3 });
  assert.equal(excerpts.length > 0, true);
  for (const item of excerpts) {
    assert.equal(text.slice(item.start, item.end), item.text);
    assert.equal(item.end - item.start <= 160, true);
    assert.equal(item.hits > 0, true);
    assert.equal(item.start >= 0, true);
    assert.equal(item.end <= text.length, true);
  }
});

test('摘录：按命中密度排序并取最多 max 个互不重叠窗口', () => {
  const text = pageText();
  const excerpts = locateExcerpts(text, 'asyncio', { window: 120, max: 2 });
  assert.equal(excerpts.length, 2);
  const [first, second] = excerpts;
  assert.equal(first.start < second.start, true, '返回按 start 升序');
  assert.equal(first.end <= second.start, true, '窗口不得重叠');
  assert.equal(first.hits >= second.hits, true, '命中多的窗口优先');
});

test('摘录：中文按 2-gram 命中，空查询与无命中都返回空数组', () => {
  const text = '协程调度与事件循环是异步编程的核心。';
  const excerpts = locateExcerpts(text, '事件循环', { window: 80, max: 2 });
  assert.equal(excerpts.length, 1);
  assert.equal(excerpts[0].text.includes('事件循环'), true);

  assert.deepEqual(locateExcerpts(text, '', { window: 80 }), []);
  assert.deepEqual(locateExcerpts(text, '完全不存在的内容', { window: 80 }), []);
  assert.deepEqual(locateExcerpts('', 'asyncio'), []);
  assert.deepEqual(locateExcerpts(text, '事件循环', { window: 80, max: 0 }), []);
});

test('摘录：英文大小写不敏感，但返回原文大小写', () => {
  const text = 'Using Asyncio in Python. ASYNCIO is a library.';
  const excerpts = locateExcerpts(text, 'asyncio', { window: 40, max: 2 });
  assert.equal(excerpts.length >= 1, true);
  assert.equal(excerpts[0].text, text.slice(excerpts[0].start, excerpts[0].end));
  assert.match(excerpts[0].text, /Asyncio|ASYNCIO/);
});

test('摘录：窗口超过全文长度时不越界', () => {
  const text = '短文本 asyncio';
  const excerpts = locateExcerpts(text, 'asyncio', { window: 9999, max: 1 });
  assert.equal(excerpts.length, 1);
  assert.equal(excerpts[0].start, 0);
  assert.equal(excerpts[0].end, text.length);
  assert.equal(excerpts[0].text, text);
});
