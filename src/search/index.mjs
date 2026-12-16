// 搜索调度：Provider 注册、参数校验、有序回退、失败原因汇总。
import { AppError, isAbortError } from '../errors.mjs';
import { createBingProvider } from './providers/bing.mjs';
import { createDdgProvider } from './providers/ddg.mjs';
import { createDdgLiteProvider } from './providers/ddg-lite.mjs';
import { createBraveProvider } from './providers/brave.mjs';

export const FRESHNESS_VALUES = ['day', 'week', 'month', 'year'];
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const SEARCH_PARAM_KEYS = new Set(['query', 'count', 'provider', 'country', 'searchLang', 'freshness']);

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

export function createSearchService({
  config,
  transport,
  logger = () => {},
  providers = null,
} = {}) {
  if (!config || !transport) throw new Error('createSearchService 需要 config 与 transport');
  const map = new Map();
  if (providers) {
    for (const provider of providers) map.set(provider.id, provider);
  } else {
    for (const provider of [createBingProvider(), createDdgProvider('ddg'), createDdgLiteProvider()]) {
      map.set(provider.id, provider);
    }
    if (config.braveEnabled) map.set('brave', createBraveProvider());
  }
  const defaultOrder = [...map.keys()];

  return {
    providerIds() {
      return [...map.keys()];
    },
    defaultOrder() {
      return [...defaultOrder];
    },
    async search(args, { signal = null } = {}) {
      const options = validateSearchOptions(args, config);
      const ids = options.provider ? [options.provider] : defaultOrder;
      if (options.provider && !map.has(options.provider)) {
        if (options.provider === 'brave' && !config.braveEnabled) {
          throw new AppError('BRAVE_API_KEY_MISSING', '未配置 BRAVE_API_KEY，Brave Provider 未启用', { provider: 'brave' });
        }
        throw new AppError('UNKNOWN_PROVIDER', `未知的 provider：${options.provider}（可用：${[...map.keys()].join('、')}）`);
      }

      const attempts = [];
      const ignoredAll = new Set();
      let bestEmpty = null;
      for (const id of ids) {
        if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');
        const provider = map.get(id);
        try {
          const out = await provider.search(options.query, options, {
            config, transport, signal, logger,
          });
          const ignored = Array.isArray(out.ignoredParams) ? out.ignoredParams : [];
          for (const name of ignored) ignoredAll.add(name);
          attempts.push({
            provider: id,
            ok: true,
            results: out.results?.length ?? 0,
            ...(ignored.length > 0 ? { ignoredParams: ignored } : {}),
          });
          if (out.results && out.results.length > 0) {
            return {
              provider: id,
              results: out.results,
              attempts,
              ...(ignoredAll.size > 0 ? { ignoredParams: [...ignoredAll] } : {}),
            };
          }
          if (out.recognizedEmpty) {
            bestEmpty = {
              provider: id,
              results: [],
              recognizedEmpty: true,
              ...(ignoredAll.size > 0 ? { ignoredParams: [...ignoredAll] } : {}),
            };
            continue;
          }
          throw new AppError('PROVIDER_PARSE_FAILED', `${id} 没有返回可识别结果`, { provider: id });
        } catch (error) {
          if (isAbortError(error, signal) || error?.code === 'ABORTED') {
            throw new AppError('ABORTED', '请求已取消');
          }
          const appError = error instanceof AppError
            ? error
            : new AppError('PROVIDER_ERROR', String(error?.message ?? error), { provider: id });
          if (!appError.provider) appError.provider = id;
          attempts.push({
            provider: id,
            ok: false,
            code: appError.code,
            ...(appError.status !== null && appError.status !== undefined ? { status: appError.status } : {}),
            error: appError.message,
          });
        }
      }
      if (bestEmpty) return { ...bestEmpty, attempts };
      const reasons = attempts
        .filter((item) => !item.ok)
        .map((item) => `${item.provider}：${item.code}${item.status ? ` HTTP ${item.status}` : ''}（${item.error}）`)
        .join('；');
      throw new AppError(
        'SEARCH_ALL_PROVIDERS_FAILED',
        `所有搜索 Provider 均失败：${reasons || '没有可用结果'}`,
        { details: { attempts } },
      );
    },
  };
}
