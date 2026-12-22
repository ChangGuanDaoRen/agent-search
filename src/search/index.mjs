// 搜索调度：Provider 注册、参数校验、并行聚合与融合排序；解析逻辑留在各 Provider。
import { AppError } from '../errors.mjs';
import { createBingProvider } from './providers/bing.mjs';
import { createDdgProvider } from './providers/ddg.mjs';
import { createDdgLiteProvider } from './providers/ddg-lite.mjs';
import { createBraveProvider } from './providers/brave.mjs';
import { capabilityMatrix, normalizeProvider } from './providers/contract.mjs';
import { runSearch } from './scheduler.mjs';
import { fuse } from './fusion.mjs';

export const FRESHNESS_VALUES = ['day', 'week', 'month', 'year'];
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const SEARCH_PARAM_KEYS = new Set(['query', 'count', 'provider', 'country', 'searchLang', 'freshness']);
const FAILURE_OUTCOMES = new Set([
  'blocked', 'parse_failed', 'timeout', 'network_error', 'overloaded', 'http_error', 'error',
]);

export function validateSearchOptions(args = {}, config) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new AppError('INVALID_ARGUMENTS', 'search 参数必须是对象');
  }
  for (const key of Object.keys(args)) {
    if (!SEARCH_PARAM_KEYS.has(key)) {
      throw new AppError('SEARCH_UNKNOWN_PARAM', `未知参数：${key}`);
    }
  }
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (query === '') throw new AppError('SEARCH_NO_QUERY', 'query 不能为空');
  if (query.length > config.maxQueryLength) {
    throw new AppError('SEARCH_QUERY_TOO_LONG', `query 过长（上限 ${config.maxQueryLength} 字符）`);
  }
  let count = config.defaultSearchCount;
  if (args.count !== undefined && args.count !== null) {
    if (typeof args.count !== 'number' || !Number.isFinite(args.count) || args.count < 1 || args.count > config.maxSearchCount) {
      throw new AppError('SEARCH_INVALID_COUNT', `count 必须是 1-${config.maxSearchCount} 的数字`);
    }
    if (!Number.isInteger(args.count)) {
      throw new AppError('SEARCH_INVALID_COUNT', `count 必须是整数`);
    }
    count = args.count;
  }
  let provider = null;
  if (args.provider !== undefined && args.provider !== null && args.provider !== '') {
    if (typeof args.provider !== 'string') throw new AppError('SEARCH_INVALID_PROVIDER', 'provider 必须是字符串');
    provider = args.provider.trim();
  }
  let country = null;
  if (args.country !== undefined && args.country !== null && args.country !== '') {
    if (typeof args.country !== 'string' || !COUNTRY_RE.test(args.country.trim())) {
      throw new AppError('SEARCH_INVALID_COUNTRY', 'country 必须是两位字母代码（如 US、CN）');
    }
    country = args.country.trim().toUpperCase();
  }
  let searchLang = null;
  if (args.searchLang !== undefined && args.searchLang !== null && args.searchLang !== '') {
    if (typeof args.searchLang !== 'string' || !LANG_RE.test(args.searchLang.trim())) {
      throw new AppError('SEARCH_INVALID_LANG', 'searchLang 必须是合法语言标签（如 zh-CN、en）');
    }
    searchLang = args.searchLang.trim();
  }
  let freshness = null;
  if (args.freshness !== undefined && args.freshness !== null && args.freshness !== '') {
    if (typeof args.freshness !== 'string' || !FRESHNESS_VALUES.includes(args.freshness.trim())) {
      throw new AppError('SEARCH_INVALID_FRESHNESS', `freshness 只能是 ${FRESHNESS_VALUES.join('、')}`);
    }
    freshness = args.freshness.trim();
  }
  return { query, count, provider, country, searchLang, freshness };
}

function attemptOf(outcome) {
  return {
    provider: outcome.id,
    ok: outcome.ok,
    results: outcome.resultCount,
    ...(outcome.ignoredParams.length > 0 ? { ignoredParams: outcome.ignoredParams } : {}),
    ...(outcome.ok ? {} : {
      code: outcome.error?.code ?? (outcome.outcome === 'skipped' ? 'SKIPPED' : 'PROVIDER_ERROR'),
      ...(outcome.error?.status !== undefined ? { status: outcome.error.status } : {}),
      ...(outcome.error ? { error: outcome.error.message } : {}),
    }),
  };
}

function providerViewOf(outcome) {
  return {
    id: outcome.id,
    ok: outcome.ok,
    latencyMs: outcome.latencyMs,
    resultCount: outcome.resultCount,
    outcome: outcome.outcome,
    ...(outcome.skipped ? { skipped: outcome.skipped } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  };
}

function assemble({ outcome, options, attempts, providers }) {
  const fused = fuse(outcome.results, { count: options.count, query: options.query });
  const ignoredParams = outcome.ignoredParams;
  const tail = {
    ...(ignoredParams.length > 0 ? { ignoredParams } : {}),
  };
  if (fused.results.length > 0) {
    const partial = outcome.outcomes.some((item) => item.outcome === 'skipped')
      || outcome.outcomes.some((item) => !item.ok && FAILURE_OUTCOMES.has(item.outcome));
    return {
      provider: fused.provider,
      status: partial ? 'partial' : 'ok',
      results: fused.results,
      attempts,
      providers,
      ...tail,
    };
  }
  const successes = outcome.outcomes.filter((item) => item.ok);
  if (successes.length > 0) {
    return {
      provider: successes[successes.length - 1].id,
      status: 'empty',
      results: [],
      attempts,
      providers,
      ...tail,
    };
  }
  const reasons = attempts
    .filter((item) => !item.ok)
    .map((item) => `${item.provider}：${item.code}${item.status ? ` HTTP ${item.status}` : ''}${item.error ? `（${item.error}）` : ''}`)
    .join('；');
  throw new AppError(
    'SEARCH_ALL_PROVIDERS_FAILED',
    `所有搜索 Provider 均失败：${reasons || '没有可用结果'}`,
    { details: { attempts, providers } },
  );
}

export function createSearchService({
  config,
  transport,
  logger = () => {},
  providers = null,
  breaker = null,
} = {}) {
  if (!config || !transport) throw new Error('createSearchService 需要 config 与 transport');
  const map = new Map();
  const sources = providers
    ? providers
    : [
      createBingProvider(),
      createDdgProvider('ddg'),
      createDdgLiteProvider(),
      ...(config.braveEnabled ? [createBraveProvider()] : []),
    ];
  for (const raw of sources) {
    const provider = normalizeProvider(raw);
    map.set(provider.id, provider);
  }
  const order = [...map.values()];

  return {
    providerIds() {
      return [...map.keys()];
    },
    defaultOrder() {
      return [...map.keys()];
    },
    capabilities() {
      return capabilityMatrix(order);
    },
    async search(args, { signal = null } = {}) {
      const options = validateSearchOptions(args, config);
      if (options.provider && !map.has(options.provider)) {
        if (options.provider === 'brave' && !config.braveEnabled) {
          throw new AppError('BRAVE_API_KEY_MISSING', '未配置 BRAVE_API_KEY，Brave Provider 未启用', { provider: 'brave' });
        }
        throw new AppError('UNKNOWN_PROVIDER', `未知的 provider：${options.provider}（可用：${[...map.keys()].join('、')}）`);
      }
      let outcome;
      if (options.provider) {
        outcome = await runSearch({
          providers: [map.get(options.provider)], options, transport, config, signal, logger, breaker,
        });
      } else {
        // 付费 Provider 不参与默认并行：只有免费源全部没有结果时才作为最后兜底调用，避免每次搜索都产生费用。
        const free = order.filter((provider) => provider.kind !== 'paid-optional');
        outcome = await runSearch({
          providers: free, options, transport, config, signal, logger, breaker,
        });
        const paid = order.filter((provider) => provider.kind === 'paid-optional');
        if (outcome.results.length === 0 && paid.length > 0 && signal?.aborted !== true) {
          const fallback = await runSearch({
            providers: paid, options, transport, config, signal, logger, breaker,
          });
          outcome = {
            outcomes: [...outcome.outcomes, ...fallback.outcomes],
            results: [...outcome.results, ...fallback.results],
            ignoredParams: [...new Set([...outcome.ignoredParams, ...fallback.ignoredParams])],
            deadlineFired: outcome.deadlineFired || fallback.deadlineFired,
          };
        }
      }
      const attempts = outcome.outcomes.map(attemptOf);
      const providersView = outcome.outcomes.map(providerViewOf);
      return assemble({ outcome, options, attempts, providers: providersView });
    },
  };
}
