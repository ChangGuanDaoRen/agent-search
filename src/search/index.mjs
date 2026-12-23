// 搜索编排：Provider 注册、参数校验、多变体调度、融合排序、深度读取与查询缓存。
// 解析逻辑留在各 Provider；本文件只负责编排。
import { AppError } from '../errors.mjs';
import { createBingProvider } from './providers/bing.mjs';
import { createDdgProvider } from './providers/ddg.mjs';
import { createDdgLiteProvider } from './providers/ddg-lite.mjs';
import { createBraveProvider } from './providers/brave.mjs';
import { createSo360Provider } from './providers/so360.mjs';
import { normalizeProvider } from './providers/contract.mjs';
import { createBreaker } from './breaker.mjs';
import { runSearch } from './scheduler.mjs';
import { fuse } from './fusion.mjs';
import { readTop } from './deep.mjs';
import { queryKey } from '../cache/key.mjs';

export const FRESHNESS_VALUES = ['day', 'week', 'month', 'year'];
export const DEPTH_VALUES = ['fast', 'balanced', 'deep'];
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const DOMAIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const MAX_DOMAINS = 20;
const SEARCH_PARAM_KEYS = new Set([
  'query', 'queries', 'count', 'provider', 'country', 'searchLang', 'freshness',
  'depth', 'read', 'includeDomains', 'excludeDomains', 'exactMatch',
]);
const FAILURE_OUTCOMES = new Set([
  'blocked', 'parse_failed', 'timeout', 'network_error', 'overloaded', 'http_error', 'error',
]);

function validateQueries(args, config) {
  if (args.queries === undefined || args.queries === null) return null;
  if (!Array.isArray(args.queries)) throw new AppError('SEARCH_INVALID_QUERIES', 'queries 必须是字符串数组');
  if (args.queries.length === 0) throw new AppError('SEARCH_INVALID_QUERIES', 'queries 不能是空数组');
  if (args.queries.length > config.maxVariants) {
    throw new AppError('SEARCH_INVALID_QUERIES', `queries 最多 ${config.maxVariants} 个变体`);
  }
  const out = [];
  for (const item of args.queries) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new AppError('SEARCH_INVALID_QUERIES', 'queries 的每一项都必须是非空字符串');
    }
    const value = item.trim();
    if (value.length > config.maxQueryLength) {
      throw new AppError('SEARCH_QUERY_TOO_LONG', `query 过长（上限 ${config.maxQueryLength} 字符）`);
    }
    out.push(value);
  }
  return out;
}

function validateDomains(value, name) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new AppError('SEARCH_INVALID_DOMAINS', `${name} 必须是字符串数组`);
  if (value.length === 0) return null;
  if (value.length > MAX_DOMAINS) throw new AppError('SEARCH_INVALID_DOMAINS', `${name} 最多 ${MAX_DOMAINS} 个域名`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new AppError('SEARCH_INVALID_DOMAINS', `${name} 的每一项都必须是字符串`);
    const host = item.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
    if (host === '' || host.length > 253 || !DOMAIN_RE.test(host)) {
      throw new AppError('SEARCH_INVALID_DOMAINS', `${name} 含非法域名：${item}`);
    }
    out.push(host);
  }
  return out;
}

export function validateSearchOptions(args = {}, config) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new AppError('INVALID_ARGUMENTS', 'search 参数必须是对象');
  }
  for (const key of Object.keys(args)) {
    if (!SEARCH_PARAM_KEYS.has(key)) {
      throw new AppError('SEARCH_UNKNOWN_PARAM', `未知参数：${key}`);
    }
  }
  const queries = validateQueries(args, config);
  const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
  if (queries !== null && rawQuery !== '') {
    throw new AppError('SEARCH_QUERY_CONFLICT', 'query 与 queries 不能同时使用');
  }
  const query = queries !== null ? queries[0] : rawQuery;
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
      throw new AppError('SEARCH_INVALID_COUNT', 'count 必须是整数');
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
  let depth = 'balanced';
  if (args.depth !== undefined && args.depth !== null && args.depth !== '') {
    if (typeof args.depth !== 'string' || !DEPTH_VALUES.includes(args.depth.trim())) {
      throw new AppError('SEARCH_INVALID_DEPTH', `depth 只能是 ${DEPTH_VALUES.join('、')}`);
    }
    depth = args.depth.trim();
  }
  let read = null;
  if (args.read !== undefined && args.read !== null) {
    if (typeof args.read !== 'number' || !Number.isInteger(args.read) || args.read < 0 || args.read > config.maxRead) {
      throw new AppError('SEARCH_INVALID_READ', `read 必须是 0-${config.maxRead} 的整数`);
    }
    read = args.read;
  }
  if (read !== null && read > 0 && depth === 'fast') {
    throw new AppError('SEARCH_INVALID_READ', 'depth=fast 不读取正文，read 必须为 0 或省略');
  }
  const includeDomains = validateDomains(args.includeDomains, 'includeDomains');
  const excludeDomains = validateDomains(args.excludeDomains, 'excludeDomains');
  let exactMatch = null;
  if (args.exactMatch !== undefined && args.exactMatch !== null && args.exactMatch !== '') {
    if (typeof args.exactMatch !== 'string') throw new AppError('SEARCH_INVALID_EXACT_MATCH', 'exactMatch 必须是字符串');
    const value = args.exactMatch.trim().replace(/^["']+|["']+$/g, '').trim();
    if (value === '') throw new AppError('SEARCH_INVALID_EXACT_MATCH', 'exactMatch 不能为空');
    if (value.length > config.maxQueryLength) {
      throw new AppError('SEARCH_INVALID_EXACT_MATCH', `exactMatch 过长（上限 ${config.maxQueryLength} 字符）`);
    }
    exactMatch = value;
  }

  const options = {
    query, count, provider, country, searchLang, freshness,
  };
  // 新参数只在显式给出时出现，保持旧调用方拿到的对象形状不变
  if (queries !== null) options.queries = queries;
  if (depth !== 'balanced') options.depth = depth;
  if (read !== null) options.read = read;
  if (includeDomains !== null) options.includeDomains = includeDomains;
  if (excludeDomains !== null) options.excludeDomains = excludeDomains;
  if (exactMatch !== null) options.exactMatch = exactMatch;
  return options;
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

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/** 融合后过滤：域名后缀匹配 + 精确短语匹配；不支持下推给引擎（各家 site: 语义不一致）。 */
export function buildFilter(options = {}) {
  const include = Array.isArray(options.includeDomains) ? options.includeDomains : [];
  const exclude = Array.isArray(options.excludeDomains) ? options.excludeDomains : [];
  const exact = typeof options.exactMatch === 'string' ? options.exactMatch.toLowerCase() : '';
  if (include.length === 0 && exclude.length === 0 && exact === '') return null;
  return (entry) => {
    const host = hostOf(entry.url);
    if (host === '') return false;
    if (include.length > 0 && !include.some((domain) => hostMatches(host, domain))) return false;
    if (exclude.length > 0 && exclude.some((domain) => hostMatches(host, domain))) return false;
    if (exact !== '') {
      const hay = `${entry.title}\n${entry.snippet}`.toLowerCase();
      if (!hay.includes(exact)) return false;
    }
    return true;
  };
}

/** 多变体时把同一 Provider 的多次 outcome 合并成一条，避免 providers[] 出现重复 id。 */
function mergeOutcomes(list) {
  const map = new Map();
  for (const item of list) {
    const prev = map.get(item.id);
    if (!prev) {
      map.set(item.id, { ...item, ignoredParams: [...item.ignoredParams] });
      continue;
    }
    const resultCount = prev.resultCount + item.resultCount;
    const ok = prev.ok || item.ok;
    let outcome;
    if (!ok) outcome = prev.outcome === 'skipped' && item.outcome === 'skipped' ? 'skipped' : prev.outcome;
    else outcome = resultCount > 0 ? 'ok' : 'empty';
    map.set(item.id, {
      id: item.id,
      ok,
      latencyMs: Math.max(prev.latencyMs, item.latencyMs),
      resultCount,
      outcome,
      skipped: outcome === 'skipped' ? (prev.skipped ?? item.skipped ?? null) : null,
      ignoredParams: [...new Set([...prev.ignoredParams, ...item.ignoredParams])],
      error: ok ? null : (prev.error ?? item.error ?? null),
    });
  }
  return [...map.values()];
}

function assemble({ outcome, options, attempts, providers }) {
  const filter = buildFilter(options);
  // 多变体时词法分覆盖全部变体，避免只按第一个变体打分
  const lexicalQuery = Array.isArray(options.queries) && options.queries.length > 0
    ? options.queries.join(' ')
    : options.query;
  const fused = fuse(outcome.results, {
    count: options.count,
    query: lexicalQuery,
    filter,
    lexical: options.depth !== 'fast',
  });
  const ignoredParams = outcome.ignoredParams;
  const tail = {
    ...(options.queries ? { queries: options.queries } : {}),
    ...(options.depth ? { depth: options.depth } : {}),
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
  cache = null,
} = {}) {
  if (!config || !transport) throw new Error('createSearchService 需要 config 与 transport');
  const map = new Map();
  const sources = providers
    ? providers
    : [
      createBingProvider(),
      createDdgProvider('ddg'),
      createDdgLiteProvider(),
      ...(config.so360Enabled !== false ? [createSo360Provider()] : []),
      ...(config.braveEnabled ? [createBraveProvider()] : []),
    ];
  for (const raw of sources) {
    const provider = normalizeProvider(raw);
    map.set(provider.id, provider);
  }
  const order = [...map.values()];
  const circuit = breaker ?? createBreaker({
    threshold: config.breakerThreshold ?? 3,
    baseMs: config.breakerBaseMs ?? 600000,
    maxMs: config.breakerMaxMs ?? 3600000,
  });

  async function runOne(variantOptions, signal) {
    if (variantOptions.provider) {
      return runSearch({
        providers: [map.get(variantOptions.provider)],
        options: variantOptions,
        transport,
        config,
        signal,
        logger,
        breaker: circuit,
      });
    }
    // 付费 Provider 不参与默认并行：只有免费源全部没有结果时才兜底，避免每次搜索都产生费用。
    const free = order.filter((provider) => provider.kind !== 'paid-optional');
    let outcome = await runSearch({
      providers: free, options: variantOptions, transport, config, signal, logger, breaker: circuit,
    });
    const paid = order.filter((provider) => provider.kind === 'paid-optional');
    if (outcome.results.length === 0 && paid.length > 0) {
      const fallback = await runSearch({
        providers: paid, options: variantOptions, transport, config, signal, logger, breaker: circuit,
      });
      outcome = {
        outcomes: [...outcome.outcomes, ...fallback.outcomes],
        results: [...outcome.results, ...fallback.results],
        ignoredParams: [...new Set([...outcome.ignoredParams, ...fallback.ignoredParams])],
        deadlineFired: outcome.deadlineFired || fallback.deadlineFired,
      };
    }
    return outcome;
  }

  return {
    providerIds() {
      return [...map.keys()];
    },
    defaultOrder() {
      return [...map.keys()];
    },
    breaker: circuit,
    async search(args, { signal = null } = {}) {
      const options = validateSearchOptions(args, config);
      if (options.provider && !map.has(options.provider)) {
        if (options.provider === 'brave' && !config.braveEnabled) {
          throw new AppError('BRAVE_API_KEY_MISSING', '未配置 BRAVE_API_KEY，Brave Provider 未启用', { provider: 'brave' });
        }
        throw new AppError('UNKNOWN_PROVIDER', `未知的 provider：${options.provider}（可用：${[...map.keys()].join('、')}）`);
      }
      if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');

      const useCache = Boolean(cache?.enabled) && options.depth !== 'deep';
      const key = useCache ? queryKey(options) : '';
      if (useCache) {
        const hit = cache.getQuery(key);
        if (hit) return { ...hit.payload, cached: true, cachedAt: hit.createdAt };
      }

      const variants = options.queries ?? [options.query];
      let outcome;
      if (variants.length > 1) {
        const merged = {
          outcomes: [], results: [], ignoredParams: new Set(), deadlineFired: false,
        };
        for (const variant of variants) {
          const part = await runOne({ ...options, query: variant }, signal);
          merged.outcomes.push(...part.outcomes);
          merged.results.push(...part.results);
          for (const name of part.ignoredParams) merged.ignoredParams.add(name);
          merged.deadlineFired = merged.deadlineFired || part.deadlineFired;
        }
        outcome = {
          outcomes: mergeOutcomes(merged.outcomes),
          results: merged.results,
          ignoredParams: [...merged.ignoredParams],
          deadlineFired: merged.deadlineFired,
        };
      } else {
        outcome = await runOne(options, signal);
      }

      const attempts = outcome.outcomes.map(attemptOf);
      const providersView = outcome.outcomes.map(providerViewOf);
      let payload = assemble({ outcome, options, attempts, providers: providersView });

      const readCount = options.depth === 'deep'
        ? Math.max(0, Math.min(options.read ?? config.readDefault, config.maxRead))
        : 0;
      if (readCount > 0 && payload.results.length > 0) {
        const enriched = await readTop(payload.results, readCount, {
          transport, config, signal, cache, query: options.query,
        });
        payload = { ...payload, results: enriched, read: readCount };
      }

      if (useCache) {
        cache.putQuery(key, payload);
        cache.prune();
      }
      return payload;
    },
  };
}
