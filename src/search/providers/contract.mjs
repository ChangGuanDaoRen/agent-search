// Provider 契约：统一 id / 能力声明 / 权重默认值；旧形态自动补齐，非法形态直接报错。
import { AppError } from '../../errors.mjs';

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * 把 Provider 补齐成统一形态。
 * 旧形态（只写 id + search + supports）自动映射能力位，不需要改解析器。
 */
export function normalizeProvider(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError('PROVIDER_INVALID', 'Provider 必须是对象');
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (id === '') throw new AppError('PROVIDER_INVALID', 'Provider 缺少非空 id');
  if (typeof raw.search !== 'function') {
    throw new AppError('PROVIDER_INVALID', `Provider ${id} 缺少 search 方法`);
  }
  const supports = raw.supports && typeof raw.supports === 'object' ? raw.supports : {};
  const weight = Number.isFinite(raw.weight) && raw.weight > 0 ? raw.weight : 1;
  const maxPage = Number.isSafeInteger(raw.maxPage) && raw.maxPage > 0 ? raw.maxPage : 1;
  return {
    ...raw,
    id,
    kind: typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : 'free',
    weight,
    paging: raw.paging === true,
    maxPage,
    timeRange: boolOr(raw.timeRange, supports.freshness === true),
    locale: {
      country: boolOr(raw.locale?.country, supports.country === true),
      lang: boolOr(raw.locale?.lang, supports.searchLang === true),
    },
  };
}

/**
 * 返回「用户传了、但该 Provider 兑现不了」的参数名；用户没传的参数不算。
 * 只用于调度闸与 ignoredParams 汇总，不改变 Provider 自身发出的请求。
 */
export function unsupportedParams(provider, options = {}) {
  const out = [];
  if (options?.freshness && provider.timeRange !== true) out.push('freshness');
  if (options?.country && provider.locale?.country !== true) out.push('country');
  if (options?.searchLang && provider.locale?.lang !== true) out.push('searchLang');
  return out;
}

/** 只读能力表，用于诊断与测试；不参与调度。 */
export function capabilityMatrix(providers = []) {
  return providers.map((provider) => ({
    id: provider.id,
    kind: provider.kind,
    weight: provider.weight,
    paging: provider.paging,
    maxPage: provider.maxPage,
    timeRange: provider.timeRange,
    locale: { ...provider.locale },
  }));
}
