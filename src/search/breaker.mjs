// 熔断状态机：连续失败计数、指数退避、成功清零；网络抖动类失败缩短退避。
const IGNORED_OUTCOMES = new Set(['ok', 'empty']);
const SHORT_OUTCOMES = new Set(['timeout', 'network_error']);

/**
 * 创建熔断器。状态只存在内存里，进程重启即清零。
 * allow(id) 为 false 时调度器应跳过该 Provider 且不发任何请求。
 */
export function createBreaker({
  threshold = 3,
  baseMs = 600000,
  maxMs = 3600000,
  shortFactor = 0.25,
  shortMinMs = 1000,
  now = () => Date.now(),
} = {}) {
  const states = new Map();

  return {
    allow(id) {
      const state = states.get(id);
      if (!state) return true;
      return state.until <= now();
    },
    /** 返回该 Provider 的暂停到期时间戳；未熔断时为 0。 */
    suspendedUntil(id) {
      const state = states.get(id);
      return state ? state.until : 0;
    },
    recordFailure(id, outcome = 'error') {
      if (IGNORED_OUTCOMES.has(outcome)) return null;
      const state = states.get(id) ?? { failures: 0, until: 0, reason: null, lastFailureAt: 0 };
      state.failures += 1;
      state.reason = outcome;
      state.lastFailureAt = now();
      if (state.failures >= threshold) {
        const exponent = Math.min(state.failures - threshold, 4);
        let wait = Math.min(baseMs * (2 ** exponent), maxMs);
        if (SHORT_OUTCOMES.has(outcome)) wait = Math.max(shortMinMs, Math.round(wait * shortFactor));
        state.until = now() + wait;
      }
      states.set(id, state);
      return { ...state };
    },
    recordSuccess(id) {
      states.delete(id);
    },
    snapshot() {
      return Object.fromEntries([...states.entries()].map(([id, state]) => [id, { ...state }]));
    },
    size() {
      return states.size;
    },
  };
}
