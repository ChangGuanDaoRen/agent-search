// Provider 契约：旧形态自动补齐、非法形态拒绝、能力闸判定与能力表输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilityMatrix, normalizeProvider, unsupportedParams } from '../src/search/providers/contract.mjs';

test('契约：旧形态 {id, search, supports} 自动补齐能力位与默认值', () => {
  const provider = normalizeProvider({
    id: 'legacy',
    supports: { country: true, searchLang: false, freshness: true },
    async search() { return { provider: 'legacy', results: [] }; },
  });
  assert.equal(provider.id, 'legacy');
  assert.equal(provider.kind, 'free');
  assert.equal(provider.weight, 1);
  assert.equal(provider.paging, false);
  assert.equal(provider.maxPage, 1);
  assert.equal(provider.timeRange, true);
  assert.deepEqual(provider.locale, { country: true, lang: false });
  assert.equal(typeof provider.search, 'function');
});

test('契约：裸 {id, search} 形态全部能力位为假', () => {
  const provider = normalizeProvider({ id: 'bare', async search() {} });
  assert.equal(provider.timeRange, false);
  assert.deepEqual(provider.locale, { country: false, lang: false });
});

test('契约：显式声明优先于 supports 推断', () => {
  const provider = normalizeProvider({
    id: 'x',
    weight: 2.5,
    paging: true,
    maxPage: 3,
    timeRange: false,
    locale: { country: false, lang: true },
    supports: { freshness: true, country: true, searchLang: true },
    async search() {},
  });
  assert.equal(provider.weight, 2.5);
  assert.equal(provider.paging, true);
  assert.equal(provider.maxPage, 3);
  assert.equal(provider.timeRange, false);
  assert.deepEqual(provider.locale, { country: false, lang: true });
});

test('契约：非法 Provider 明确报 PROVIDER_INVALID', () => {
  for (const bad of [null, undefined, {}, { id: '' }, { id: 'x' }, { id: 'x', search: 'nope' }, []]) {
    assert.throws(() => normalizeProvider(bad), (error) => error.code === 'PROVIDER_INVALID');
  }
});

test('契约：unsupportedParams 只报告用户实际传入且该 Provider 不支持的参数', () => {
  const provider = normalizeProvider({ id: 'p', supports: { country: true }, async search() {} });
  assert.deepEqual(unsupportedParams(provider, {}), []);
  assert.deepEqual(unsupportedParams(provider, { country: 'US' }), []);
  assert.deepEqual(unsupportedParams(provider, { freshness: 'day' }), ['freshness']);
  assert.deepEqual(
    unsupportedParams(provider, { country: 'US', freshness: 'day', searchLang: 'zh-CN' }),
    ['freshness', 'searchLang'],
  );
});

test('契约：capabilityMatrix 只输出能力表，不带 search 函数', () => {
  const list = capabilityMatrix([
    normalizeProvider({ id: 'a', supports: { freshness: true }, async search() {} }),
  ]);
  assert.deepEqual(list, [{
    id: 'a',
    kind: 'free',
    weight: 1,
    paging: false,
    maxPage: 1,
    timeRange: true,
    locale: { country: false, lang: false },
  }]);
});
