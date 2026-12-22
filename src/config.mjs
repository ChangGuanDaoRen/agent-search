// 集中解析环境变量并校验；非法值启动即报错，不静默降级。
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const SERVER_NAME = 'search';
export const SERVER_VERSION = '1.1.0';

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export const DEFAULTS = Object.freeze({
  requestTimeoutMs: 12000,
  idleTimeoutMs: 6000,
  dnsTimeoutMs: 6000,
  maxRedirects: 5,
  maxResponseBytes: 5 * 1024 * 1024,
  maxSearchResponseBytes: 2 * 1024 * 1024,
  maxWireBytes: 8 * 1024 * 1024,
  htmlMaxTags: 30000,
  htmlMaxDepth: 128,
  htmlMaxNodes: 60000,
  maxFetchChars: 40000,
  defaultFetchChars: 8000,
  maxSearchCount: 20,
  defaultSearchCount: 8,
  maxQueryLength: 500,
  maxUrlLength: 4096,
  maxConcurrentRequests: 12,
  maxProviderConcurrent: 2,
  maxQueueSize: 32,
  maxMcpInflight: 16,
  // 一次 search 的总时长上限：所有 Provider 共享，到点即返回已得结果。
  searchDeadlineMs: 15000,
  braveMaxRetries: 2,
  braveRetryBaseMs: 300,
  braveMaxTokens: 4096,
  braveContextThresholdMode: '',
});

function parsePositiveInt(env, name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new ConfigError(`${name} 必须是正整数，收到：${text}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} 超出范围（${min}-${max}），收到：${text}`);
  }
  return value;
}

/** 解析并校验配置；BRAVE_API_KEY 只保存，不写入日志或错误信息。 */
export function loadConfig(env = process.env) {
  const warnings = [];
  const config = {
    requestTimeoutMs: parsePositiveInt(env, 'SEARCH_TIMEOUT_MS', DEFAULTS.requestTimeoutMs, { min: 100, max: 600000 }),
    idleTimeoutMs: parsePositiveInt(env, 'SEARCH_IDLE_TIMEOUT_MS', DEFAULTS.idleTimeoutMs, { min: 50, max: 600000 }),
    dnsTimeoutMs: parsePositiveInt(env, 'SEARCH_DNS_TIMEOUT_MS', DEFAULTS.dnsTimeoutMs, { min: 50, max: 60000 }),
    maxRedirects: parsePositiveInt(env, 'SEARCH_MAX_REDIRECTS', DEFAULTS.maxRedirects, { min: 0, max: 20 }),
    maxResponseBytes: parsePositiveInt(env, 'SEARCH_MAX_RESPONSE_BYTES', DEFAULTS.maxResponseBytes, { min: 1024, max: 64 * 1024 * 1024 }),
    maxSearchResponseBytes: parsePositiveInt(env, 'SEARCH_MAX_SEARCH_BYTES', DEFAULTS.maxSearchResponseBytes, { min: 1024, max: 64 * 1024 * 1024 }),
    maxWireBytes: parsePositiveInt(env, 'SEARCH_MAX_WIRE_BYTES', DEFAULTS.maxWireBytes, { min: 1024, max: 256 * 1024 * 1024 }),
    htmlMaxTags: parsePositiveInt(env, 'SEARCH_HTML_MAX_TAGS', DEFAULTS.htmlMaxTags, { min: 100, max: 500000 }),
    htmlMaxDepth: parsePositiveInt(env, 'SEARCH_HTML_MAX_DEPTH', DEFAULTS.htmlMaxDepth, { min: 8, max: 2000 }),
    htmlMaxNodes: parsePositiveInt(env, 'SEARCH_HTML_MAX_NODES', DEFAULTS.htmlMaxNodes, { min: 100, max: 1000000 }),
    maxFetchChars: DEFAULTS.maxFetchChars,
    defaultFetchChars: DEFAULTS.defaultFetchChars,
    maxSearchCount: DEFAULTS.maxSearchCount,
    defaultSearchCount: DEFAULTS.defaultSearchCount,
    maxQueryLength: DEFAULTS.maxQueryLength,
    maxUrlLength: parsePositiveInt(env, 'SEARCH_MAX_URL_LENGTH', DEFAULTS.maxUrlLength, { min: 64, max: 65536 }),
    maxConcurrentRequests: parsePositiveInt(env, 'SEARCH_MAX_CONCURRENCY', DEFAULTS.maxConcurrentRequests, { min: 1, max: 100 }),
    maxProviderConcurrent: parsePositiveInt(env, 'SEARCH_MAX_PROVIDER_CONCURRENCY', DEFAULTS.maxProviderConcurrent, { min: 1, max: 100 }),
    maxQueueSize: parsePositiveInt(env, 'SEARCH_MAX_QUEUE', DEFAULTS.maxQueueSize, { min: 0, max: 1000 }),
    maxMcpInflight: parsePositiveInt(env, 'SEARCH_MAX_MCP_INFLIGHT', DEFAULTS.maxMcpInflight, { min: 1, max: 1000 }),
    searchDeadlineMs: parsePositiveInt(env, 'SEARCH_DEADLINE_MS', DEFAULTS.searchDeadlineMs, { min: 100, max: 600000 }),
    braveMaxRetries: parsePositiveInt(env, 'SEARCH_BRAVE_MAX_RETRIES', DEFAULTS.braveMaxRetries, { min: 0, max: 4 }),
    braveRetryBaseMs: parsePositiveInt(env, 'SEARCH_BRAVE_RETRY_BASE_MS', DEFAULTS.braveRetryBaseMs, { min: 1, max: 60000 }),
    braveMaxTokens: parsePositiveInt(env, 'SEARCH_BRAVE_MAX_TOKENS', DEFAULTS.braveMaxTokens, { min: 256, max: 32768 }),
    userAgent: String(env.SEARCH_USER_AGENT ?? '').trim() || DEFAULT_USER_AGENT,
    braveEnabled: false,
    braveApiKey: '',
    warnings,
  };

  const proxy = String(env.SEARCH_PROXY ?? '').trim();
  if (proxy !== '') {
    // 无法保证代理端对目标域名使用已校验并固定的 IP，因此不启用代理兜底。
    warnings.push('SEARCH_PROXY 已忽略：当前版本不使用代理路径（无法保证代理端固定到已验证的目标 IP），所有请求走直连并逐跳校验');
  }

  const thresholdMode = String(env.SEARCH_BRAVE_CONTEXT_THRESHOLD_MODE ?? '').trim().toLowerCase();
  if (thresholdMode !== '' && !['strict', 'balanced', 'lenient'].includes(thresholdMode)) {
    throw new ConfigError('SEARCH_BRAVE_CONTEXT_THRESHOLD_MODE 只能是 strict、balanced 或 lenient');
  }
  config.braveContextThresholdMode = thresholdMode;

  const braveKey = String(env.BRAVE_API_KEY ?? '').trim();
  if (braveKey !== '') {
    config.braveEnabled = true;
    config.braveApiKey = braveKey;
  }
  // 避免对象被意外序列化时把密钥写进日志；代码仍可通过 config.braveApiKey 读取。
  Object.defineProperty(config, 'braveApiKey', { value: config.braveApiKey, enumerable: false, writable: false });
  return config;
}
