// 搜索调度：能力闸、并行执行、统一截止、熔断钩子与结果归集；不写解析逻辑。
import { AppError, isAbortError } from '../errors.mjs';
import { unsupportedParams } from './providers/contract.mjs';

export const GATED_PARAMS = ['freshness', 'country', 'searchLang'];

const OUTCOME_BY_CODE = new Map([
  ['PROVIDER_BLOCKED', 'blocked'],
  ['BRAVE_RATE_LIMITED', 'blocked'],
  ['PROVIDER_PARSE_FAILED', 'parse_failed'],
  ['BRAVE_PARSE_FAILED', 'parse_failed'],
  ['REQUEST_TIMEOUT', 'timeout'],
  ['RESPONSE_IDLE_TIMEOUT', 'timeout'],
  ['DNS_TIMEOUT', 'timeout'],
  ['SCHEDULER_DEADLINE', 'timeout'],
  ['NETWORK_ERROR', 'network_error'],
  ['DNS_LOOKUP_FAILED', 'network_error'],
  ['TLS_ERROR', 'network_error'],
  ['QUEUE_OVERLOADED', 'overloaded'],
  ['HTTP_ERROR', 'http_error'],
  ['BRAVE_UPSTREAM_ERROR', 'http_error'],
]);

/** 把 Provider 错误归类成可读 outcome；截止时间触发的取消算 timeout，不算取消。 */
export function outcomeFromError(error, { deadlineFired = false } = {}) {
  if (deadlineFired && isAbortError(error, null)) return 'timeout';
  const code = error instanceof AppError ? error.code : 'PROVIDER_ERROR';
  return OUTCOME_BY_CODE.get(code) ?? 'error';
}

/**
 * 能力闸：用户传了、但该 Provider 兑现不了的参数。
 * 规则照 SearXNG：只有「至少一个 Provider 支持该参数」时才跳过不支持的 Provider；
 * 全员都不支持的参数不跳任何 Provider，改为顶层 ignoredParams 报告。
 * 显式指定 provider 时不跳，交给该 Provider 自己报告 ignoredParams。
 */
export function planTasks(providers, options = {}) {
  const requested = GATED_PARAMS.filter((key) => options[key]);
  const supportedSomewhere = new Set(requested.filter((key) => providers.some(
    (provider) => unsupportedParams(provider, { [key]: options[key] }).length === 0,
  )));
  const globalIgnored = requested.filter((key) => !supportedSomewhere.has(key));
  const tasks = [];
  const skipped = [];
  for (const provider of providers) {
    const missing = options.provider
      ? []
      : requested.filter((key) => supportedSomewhere.has(key)
        && unsupportedParams(provider, { [key]: options[key] }).includes(key));
    if (missing.length > 0) skipped.push({ provider, params: missing });
    else tasks.push(provider);
  }
  return { tasks, skipped, globalIgnored };
}

/**
 * 并行执行搜索。
 * - 所有 Provider 共享一个总截止时间（config.searchDeadlineMs）；到点立即返回已得结果，
 *   未完成的标 timeout，不等无视取消信号的实现；
 * - 外部取消整体抛 ABORTED；
 * - 已返回的结果一律保留，不因其他源失败而丢弃。
 * 返回 { outcomes, results, ignoredParams, deadlineFired }，不抛 Provider 业务错误。
 */
export async function runSearch({
  providers,
  options,
  transport,
  config,
  signal = null,
  logger = () => {},
  breaker = null,
}) {
  const { tasks, skipped, globalIgnored } = planTasks(providers, options);
  const deadlineMs = Number.isFinite(config.searchDeadlineMs) ? config.searchDeadlineMs : 0;

  if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');
  const controller = new AbortController();
  let deadlineFired = false;
  const onExternalAbort = () => controller.abort(new AppError('ABORTED', '请求已取消'));
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = deadlineMs > 0
    ? setTimeout(() => {
      deadlineFired = true;
      controller.abort(new AppError('SCHEDULER_DEADLINE', `搜索总时长超过 ${deadlineMs}ms`));
    }, deadlineMs)
    : null;

  // 每个 Provider 与「取消/截止」竞速，避免无视 signal 的实现拖住整次查询
  const abortMarker = new Promise((resolve) => {
    controller.signal.addEventListener('abort', () => resolve({ cancelled: true }), { once: true });
  });

  const ignoredParams = new Set(globalIgnored);
  const collected = [];
  const outcomesById = new Map();

  try {
    const settled = await Promise.allSettled(tasks.map((provider) => (async () => {
      if (typeof breaker?.allow === 'function' && breaker.allow(provider.id) === false) {
        return { provider, suspended: true, latencyMs: 0 };
      }
      const startedAt = Date.now();
      const call = (async () => {
        try {
          const out = await provider.search(options.query, options, {
            config, transport, signal: controller.signal, logger,
          });
          return { provider, out, latencyMs: Date.now() - startedAt };
        } catch (error) {
          return { provider, error, latencyMs: Date.now() - startedAt };
        }
      })();
      const raced = await Promise.race([call, abortMarker]);
      if (raced.cancelled) {
        return { provider, deadline: true, latencyMs: Date.now() - startedAt };
      }
      return raced;
    })()));

    if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');

    const settledById = new Map();
    tasks.forEach((provider, index) => {
      const entry = settled[index];
      settledById.set(provider.id, entry.status === 'fulfilled'
        ? entry.value
        : { provider, error: entry.reason, latencyMs: 0 });
    });

    for (const provider of providers) {
      const id = provider.id;
      const skipEntry = skipped.find((item) => item.provider.id === id);
      if (skipEntry) {
        outcomesById.set(id, {
          id,
          ok: false,
          latencyMs: 0,
          resultCount: 0,
          outcome: 'skipped',
          skipped: { reason: 'unsupported_params', params: skipEntry.params },
          error: null,
          ignoredParams: [],
        });
        continue;
      }
      const value = settledById.get(id);
      if (!value) continue;
      if (value.suspended) {
        const until = typeof breaker?.suspendedUntil === 'function' ? breaker.suspendedUntil(id) : 0;
        outcomesById.set(id, {
          id,
          ok: false,
          latencyMs: 0,
          resultCount: 0,
          outcome: 'skipped',
          skipped: { reason: 'suspended', ...(until > 0 ? { until } : {}) },
          error: null,
          ignoredParams: [],
        });
        continue;
      }
      if (value.deadline) {
        outcomesById.set(id, {
          id,
          ok: false,
          latencyMs: value.latencyMs ?? 0,
          resultCount: 0,
          outcome: 'timeout',
          skipped: null,
          ignoredParams: [],
          error: { code: 'SCHEDULER_DEADLINE', message: `搜索总时长超过 ${deadlineMs}ms` },
        });
        continue;
      }
      if (value.error) {
        const appError = value.error instanceof AppError
          ? value.error
          : new AppError('PROVIDER_ERROR', String(value.error?.message ?? value.error), { provider: id });
        const outcome = outcomeFromError(appError, { deadlineFired });
        breaker?.recordFailure?.(id, outcome);
        outcomesById.set(id, {
          id,
          ok: false,
          latencyMs: value.latencyMs ?? 0,
          resultCount: 0,
          outcome,
          skipped: null,
          ignoredParams: [],
          error: {
            code: appError.code,
            message: appError.message,
            ...(appError.status !== null && appError.status !== undefined ? { status: appError.status } : {}),
          },
        });
        continue;
      }
      const out = value.out ?? {};
      const list = Array.isArray(out.results) ? out.results : [];
      const ownIgnored = Array.isArray(out.ignoredParams) ? out.ignoredParams : [];
      for (const name of ownIgnored) ignoredParams.add(name);
      if (list.length === 0 && out.recognizedEmpty !== true) {
        // 与旧行为一致：空结果但未声明 recognizedEmpty，视为解析失败
        breaker?.recordFailure?.(id, 'parse_failed');
        outcomesById.set(id, {
          id,
          ok: false,
          latencyMs: value.latencyMs ?? 0,
          resultCount: 0,
          outcome: 'parse_failed',
          skipped: null,
          ignoredParams: ownIgnored,
          error: { code: 'PROVIDER_PARSE_FAILED', message: `${id} 没有返回可识别结果` },
        });
        continue;
      }
      breaker?.recordSuccess?.(id);
      outcomesById.set(id, {
        id,
        ok: true,
        latencyMs: value.latencyMs ?? 0,
        resultCount: list.length,
        outcome: list.length > 0 ? 'ok' : 'empty',
        skipped: null,
        ignoredParams: ownIgnored,
        error: null,
      });
      if (list.length > 0) collected.push({ id, weight: Number(provider.weight) || 1, results: list });
    }
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.('abort', onExternalAbort);
  }

  return {
    outcomes: providers.map((provider) => outcomesById.get(provider.id)).filter(Boolean),
    results: collected,
    ignoredParams: [...ignoredParams],
    deadlineFired,
  };
}
