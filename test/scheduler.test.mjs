// 调度器：能力闸、并行聚合、统一截止、外部取消与熔断钩子（全部假 Provider，不访问网络）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/errors.mjs';
import { testConfig } from '../scripts/test-helpers.mjs';
import { outcomeFromError, planTasks, runSearch } from '../src/search/scheduler.mjs';
import { normalizeProvider } from '../src/search/providers/contract.mjs';

const RESULTS = [
  { title: 'a', url: 'https://example.com/a', snippet: '', publishedAt: null, rank: 1 },
];

function provider(id, impl, extra = {}) {
  return normalizeProvider({ id, search: impl, ...extra });
}

function run(providers, { config = testConfig(), options = { query: 'q', count: 5 }, signal = null, breaker = null } = {}) {
  return runSearch({ providers, options, transport: {}, config, signal, logger: () => {}, breaker });
}

test('调度：全部成功时并行聚合，保留每个 Provider 的结果与权重', async () => {
  const calls = [];
  const providers = [
    provider('a', async () => { calls.push('a'); return { results: RESULTS }; }),
    provider('b', async () => {
      calls.push('b');
      return { results: [{ ...RESULTS[0], url: 'https://example.com/b' }] };
    }, { weight: 2 }),
  ];
  const out = await run(providers);
  assert.deepEqual(calls.sort(), ['a', 'b']);
  assert.equal(out.outcomes.length, 2);
  assert.equal(out.outcomes.every((item) => item.ok && item.outcome === 'ok'), true);
  assert.equal(out.outcomes[0].latencyMs >= 0, true);
  assert.equal(out.results.length, 2);
  assert.deepEqual(out.results.map((item) => item.id).sort(), ['a', 'b']);
  assert.equal(out.results.find((item) => item.id === 'b').weight, 2);
  assert.equal(out.deadlineFired, false);
  assert.deepEqual(out.ignoredParams, []);
});

test('调度：部分失败保留已得结果，失败按错误码归类', async () => {
  const providers = [
    provider('blocked', async () => { throw new AppError('PROVIDER_BLOCKED', '验证码', { provider: 'blocked', status: 403 }); }),
    provider('ok', async () => ({ results: RESULTS })),
  ];
  const out = await run(providers);
  assert.equal(out.results.length, 1);
  const blocked = out.outcomes.find((item) => item.id === 'blocked');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.error.code, 'PROVIDER_BLOCKED');
  assert.equal(blocked.error.status, 403);
  assert.equal(out.outcomes.find((item) => item.id === 'ok').outcome, 'ok');
});

test('调度：空结果未声明 recognizedEmpty 视为解析失败；声明了则为 empty', async () => {
  const providers = [
    provider('silent', async () => ({ results: [] })),
    provider('declared', async () => ({ results: [], recognizedEmpty: true })),
  ];
  const out = await run(providers);
  const silent = out.outcomes.find((item) => item.id === 'silent');
  assert.equal(silent.ok, false);
  assert.equal(silent.outcome, 'parse_failed');
  assert.equal(silent.error.code, 'PROVIDER_PARSE_FAILED');
  const declared = out.outcomes.find((item) => item.id === 'declared');
  assert.equal(declared.ok, true);
  assert.equal(declared.outcome, 'empty');
  assert.deepEqual(out.results, []);
});

test('调度：能力闸只跳过不支持该参数的 Provider，并记录 skipped 原因', async () => {
  const calls = [];
  const providers = [
    provider('full', async () => { calls.push('full'); return { results: RESULTS }; }, {
      supports: { country: true, searchLang: true, freshness: true },
    }),
    provider('plain', async () => { calls.push('plain'); return { results: RESULTS }; }),
  ];
  const out = await run(providers, { options: { query: 'q', count: 5, freshness: 'day' } });
  assert.deepEqual(calls, ['full']);
  const plain = out.outcomes.find((item) => item.id === 'plain');
  assert.equal(plain.outcome, 'skipped');
  assert.deepEqual(plain.skipped, { reason: 'unsupported_params', params: ['freshness'] });
  assert.equal(out.ignoredParams.includes('freshness'), false, '有 Provider 支持时不进顶层 ignoredParams');
});

test('调度：全员不支持某参数时照常请求，并在顶层 ignoredParams 报告', async () => {
  const calls = [];
  const providers = [
    provider('a', async () => { calls.push('a'); return { results: RESULTS }; }),
    provider('b', async () => { calls.push('b'); return { results: RESULTS }; }),
  ];
  const out = await run(providers, { options: { query: 'q', count: 5, freshness: 'week' } });
  assert.deepEqual(calls.sort(), ['a', 'b']);
  assert.deepEqual(out.ignoredParams, ['freshness']);
  assert.equal(out.outcomes.every((item) => item.outcome === 'ok'), true);
});

test('调度：显式指定 provider 时不因能力闸跳过，交给它自己报告 ignoredParams', async () => {
  const calls = [];
  const providers = [
    provider('plain', async () => {
      calls.push('plain');
      return { results: RESULTS, ignoredParams: ['freshness'] };
    }),
  ];
  const out = await run(providers, { options: { query: 'q', count: 5, provider: 'plain', freshness: 'day' } });
  assert.deepEqual(calls, ['plain']);
  assert.equal(out.outcomes[0].outcome, 'ok');
  assert.deepEqual(out.outcomes[0].ignoredParams, ['freshness']);
  assert.deepEqual(out.ignoredParams, ['freshness']);
});

test('planTasks：返回任务、跳过项与全局忽略参数', () => {
  const full = provider('full', async () => ({ results: [] }), { supports: { country: true } });
  const plain = provider('plain', async () => ({ results: [] }));
  const plan = planTasks([full, plain], { country: 'US', freshness: 'day' });
  assert.deepEqual(plan.tasks.map((item) => item.id), ['full']);
  assert.deepEqual(plan.skipped, [{ provider: plain, params: ['country'] }]);
  assert.deepEqual(plan.globalIgnored, ['freshness']);
});

test('调度：总截止到点立即返回，已得结果保留，未完成标 timeout', async () => {
  const config = testConfig({ SEARCH_DEADLINE_MS: '120' });
  let neverResolve;
  const providers = [
    provider('fast', async () => ({ results: RESULTS })),
    provider('hang', () => new Promise((resolve) => { neverResolve = resolve; })),
  ];
  const startedAt = Date.now();
  const out = await run(providers, { config });
  const elapsed = Date.now() - startedAt;
  assert.equal(elapsed < 1000, true, `截止后应尽快返回，实际 ${elapsed}ms`);
  assert.equal(out.deadlineFired, true);
  assert.equal(out.results.length, 1);
  const hang = out.outcomes.find((item) => item.id === 'hang');
  assert.equal(hang.ok, false);
  assert.equal(hang.outcome, 'timeout');
  assert.equal(hang.error.code, 'SCHEDULER_DEADLINE');
  assert.equal(out.outcomes.find((item) => item.id === 'fast').outcome, 'ok');
  neverResolve?.({ results: [] });
});

test('调度：外部取消整体抛 ABORTED，且不再等待在飞 Provider', async () => {
  const controller = new AbortController();
  const providers = [
    provider('hang', () => new Promise(() => {})),
  ];
  const pending = run(providers, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(() => pending, (error) => error.code === 'ABORTED');
});

test('调度：已有取消信号的请求直接拒绝，不启动任何 Provider', async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const providers = [provider('a', async () => { called = true; return { results: RESULTS }; })];
  await assert.rejects(() => run(providers, { signal: controller.signal }), (error) => error.code === 'ABORTED');
  assert.equal(called, false);
});

test('调度：熔断钩子 allow=false 时跳过且不发请求，成功/失败分别记账', async () => {
  const events = [];
  const calls = [];
  const breaker = {
    allow: (id) => id !== 'suspended',
    recordFailure: (id, outcome) => events.push(['failure', id, outcome]),
    recordSuccess: (id) => events.push(['success', id]),
  };
  const providers = [
    provider('suspended', async () => { calls.push('suspended'); return { results: RESULTS }; }),
    provider('failing', async () => { calls.push('failing'); throw new AppError('NETWORK_ERROR', 'reset'); }),
    provider('good', async () => { calls.push('good'); return { results: RESULTS }; }),
  ];
  const out = await run(providers, { breaker });
  assert.deepEqual(calls.sort(), ['failing', 'good']);
  const suspended = out.outcomes.find((item) => item.id === 'suspended');
  assert.equal(suspended.outcome, 'skipped');
  assert.deepEqual(suspended.skipped, { reason: 'suspended' });
  assert.deepEqual(events, [
    ['failure', 'failing', 'network_error'],
    ['success', 'good'],
  ]);
});

test('outcomeFromError：错误码到 outcome 的映射与截止取消的特殊处理', () => {
  assert.equal(outcomeFromError(new AppError('PROVIDER_BLOCKED', 'x')), 'blocked');
  assert.equal(outcomeFromError(new AppError('PROVIDER_PARSE_FAILED', 'x')), 'parse_failed');
  assert.equal(outcomeFromError(new AppError('QUEUE_OVERLOADED', 'x')), 'overloaded');
  assert.equal(outcomeFromError(new AppError('HTTP_ERROR', 'x', { status: 502 })), 'http_error');
  assert.equal(outcomeFromError(new AppError('ABORTED', 'x'), { deadlineFired: true }), 'timeout');
  assert.equal(outcomeFromError(new AppError('SOMETHING_NEW', 'x')), 'error');
  assert.equal(outcomeFromError(new Error('plain')), 'error');
});
