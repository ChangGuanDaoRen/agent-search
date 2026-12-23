// 熔断状态机：连续失败计数、指数退避、网络抖动缩短退避、成功清零（注入时钟，不等待）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBreaker } from '../src/search/breaker.mjs';

function clocked(options = {}) {
  const state = { now: 1_000_000 };
  const breaker = createBreaker({
    threshold: 3,
    baseMs: 1000,
    maxMs: 8000,
    now: () => state.now,
    ...options,
  });
  return { breaker, state };
}

test('熔断：达到阈值才暂停，暂停到期自动恢复，成功一次清零', () => {
  const { breaker, state } = clocked();
  assert.equal(breaker.allow('so360'), true);

  breaker.recordFailure('so360', 'blocked');
  breaker.recordFailure('so360', 'blocked');
  assert.equal(breaker.allow('so360'), true, '未达阈值不得暂停');

  breaker.recordFailure('so360', 'blocked');
  assert.equal(breaker.allow('so360'), false, '第三次失败应暂停');
  assert.equal(breaker.suspendedUntil('so360'), state.now + 1000);

  state.now += 999;
  assert.equal(breaker.allow('so360'), false);
  state.now += 1;
  assert.equal(breaker.allow('so360'), true, '到期即恢复');

  breaker.recordSuccess('so360');
  assert.equal(breaker.suspendedUntil('so360'), 0);
  assert.equal(breaker.size(), 0);
});

test('熔断：继续失败按 2 的幂退避并被 maxMs 截顶', () => {
  const { breaker, state } = clocked();
  for (let i = 0; i < 3; i += 1) breaker.recordFailure('bing', 'parse_failed');
  assert.equal(breaker.suspendedUntil('bing'), state.now + 1000);

  breaker.recordFailure('bing', 'parse_failed');
  assert.equal(breaker.suspendedUntil('bing'), state.now + 2000);
  breaker.recordFailure('bing', 'parse_failed');
  assert.equal(breaker.suspendedUntil('bing'), state.now + 4000);
  breaker.recordFailure('bing', 'parse_failed');
  assert.equal(breaker.suspendedUntil('bing'), state.now + 8000);
  for (let i = 0; i < 4; i += 1) breaker.recordFailure('bing', 'parse_failed');
  assert.equal(breaker.suspendedUntil('bing'), state.now + 8000, '不能超过 maxMs');
});

test('熔断：timeout/network_error 退避缩短到 1/4，且不低于 1 秒', () => {
  const { breaker, state } = clocked();
  for (let i = 0; i < 3; i += 1) breaker.recordFailure('ddg', 'timeout');
  assert.equal(breaker.suspendedUntil('ddg'), state.now + 1000, '1/4 后低于下限应抬到 1000ms');
  breaker.recordFailure('ddg', 'timeout');
  assert.equal(breaker.suspendedUntil('ddg'), state.now + 1000);
  breaker.recordFailure('ddg', 'network_error');
  assert.equal(breaker.suspendedUntil('ddg'), state.now + 1000);

  const long = clocked({ baseMs: 600000, maxMs: 3600000 });
  for (let i = 0; i < 3; i += 1) long.breaker.recordFailure('ddg', 'timeout');
  assert.equal(long.breaker.suspendedUntil('ddg'), long.state.now + 150000, '600s 的 1/4');
});

test('熔断：ok/empty 不计失败，skipped 等未知 outcome 照常计失败', () => {
  const { breaker } = clocked();
  breaker.recordFailure('a', 'ok');
  breaker.recordFailure('a', 'empty');
  assert.equal(breaker.size(), 0);
  assert.equal(breaker.allow('a'), true);

  for (let i = 0; i < 3; i += 1) breaker.recordFailure('b', 'overloaded');
  assert.equal(breaker.allow('b'), false);
});

test('熔断：多 Provider 状态互不影响，snapshot 可读', () => {
  const { breaker } = clocked();
  for (let i = 0; i < 3; i += 1) breaker.recordFailure('bing', 'blocked');
  assert.equal(breaker.allow('bing'), false);
  assert.equal(breaker.allow('ddg'), true);
  const snapshot = breaker.snapshot();
  assert.equal(snapshot.bing.failures, 3);
  assert.equal(snapshot.bing.reason, 'blocked');
  assert.equal('ddg' in snapshot, false);
});
