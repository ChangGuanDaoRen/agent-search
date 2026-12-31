// 集中解析环境变量并校验；非法值启动即报错，不静默降级。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const SERVER_NAME = 'search';
export const SERVER_VERSION = '1.1.0';

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

// 缓存库默认落在仓库内 data/ 目录（2026-12-22 用户指定，不用 ~/.cache）。
export const DEFAULT_CACHE_DB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'cache.db');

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
  // 360 搜索：分页、匿名 cookie 预热与熔断。
  so360Enabled: true,
  maxPages: 3,
  breakerThreshold: 3,
  breakerBaseMs: 600000,
  breakerMaxMs: 3600000,
  cookieTtlMs: 3600000,
  // 缓存：默认开；测试用 SEARCH_CACHE=0 关闭，库路径由用户指定。
  cacheEnabled: true,
  cacheDb: DEFAULT_CACHE_DB,
  cacheTtlMs: 7 * 86400000,
  queryCacheTtlMs: 30 * 60 * 1000,
  cacheMaxBytes: 200 * 1024 * 1024,
  // 深度档、摘录与查询变体。
  maxVariants: 5,
  maxRead: 3,
  readDefault: 2,
  excerptWindow: 320,
  excerptMax: 3,
  braveMaxRetries: 2,
  braveRetryBaseMs: 300,
  braveMaxTokens: 4096,
  braveContextThresholdMode: '',
  tunProxyUrl: '',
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

function parseLoopbackProxy(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return '';
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError(`SEARCH_TUN_PROXY 不是合法 URL：${text.slice(0, 80)}`);
  }
  if (url.protocol !== 'http:') {
    throw new ConfigError(`SEARCH_TUN_PROXY 只接受 http:// 回环代理，收到：${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError('SEARCH_TUN_PROXY 不允许携带用户名或密码');
  }
  const hostname = url.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) {
    throw new ConfigError(`SEARCH_TUN_PROXY 只允许回环地址，收到：${hostname}`);
  }
  if (!url.port) throw new ConfigError('SEARCH_TUN_PROXY 必须显式写明端口');
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new ConfigError('SEARCH_TUN_PROXY 不能包含路径、查询或片段');
  }
  const normalizedHost = hostname === '[::1]' || hostname === '::1' ? '[::1]' : hostname;
  return `http://${normalizedHost}:${url.port}`;
}

function parseFlag(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  throw new ConfigError(`${name} 只接受 1/0、true/false、yes/no、on/off，收到：${text}`);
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
    so360Enabled: parseFlag(env, 'SEARCH_ENABLE_360', DEFAULTS.so360Enabled),
    maxPages: parsePositiveInt(env, 'SEARCH_MAX_PAGES', DEFAULTS.maxPages, { min: 1, max: 5 }),
    breakerThreshold: parsePositiveInt(env, 'SEARCH_BREAKER_THRESHOLD', DEFAULTS.breakerThreshold, { min: 1, max: 20 }),
    breakerBaseMs: parsePositiveInt(env, 'SEARCH_BREAKER_BASE_MS', DEFAULTS.breakerBaseMs, { min: 1000, max: 86400000 }),
    breakerMaxMs: parsePositiveInt(env, 'SEARCH_BREAKER_MAX_MS', DEFAULTS.breakerMaxMs, { min: 1000, max: 86400000 }),
    cookieTtlMs: parsePositiveInt(env, 'SEARCH_COOKIE_TTL_MS', DEFAULTS.cookieTtlMs, { min: 1000, max: 86400000 }),
    cacheEnabled: parseFlag(env, 'SEARCH_CACHE', DEFAULTS.cacheEnabled),
    cacheDb: String(env.SEARCH_CACHE_DB ?? '').trim() || DEFAULTS.cacheDb,
    cacheTtlMs: parsePositiveInt(env, 'SEARCH_CACHE_TTL_MS', DEFAULTS.cacheTtlMs, { min: 1000, max: 365 * 86400000 }),
    queryCacheTtlMs: parsePositiveInt(env, 'SEARCH_QUERY_CACHE_TTL_MS', DEFAULTS.queryCacheTtlMs, { min: 1000, max: 7 * 86400000 }),
    cacheMaxBytes: parsePositiveInt(env, 'SEARCH_CACHE_MAX_BYTES', DEFAULTS.cacheMaxBytes, { min: 1024 * 1024, max: 4 * 1024 * 1024 * 1024 }),
    maxVariants: parsePositiveInt(env, 'SEARCH_MAX_VARIANTS', DEFAULTS.maxVariants, { min: 1, max: 10 }),
    maxRead: parsePositiveInt(env, 'SEARCH_MAX_READ', DEFAULTS.maxRead, { min: 1, max: 10 }),
    readDefault: parsePositiveInt(env, 'SEARCH_READ_DEFAULT', DEFAULTS.readDefault, { min: 1, max: 10 }),
    excerptWindow: DEFAULTS.excerptWindow,
    excerptMax: DEFAULTS.excerptMax,
    braveMaxRetries: parsePositiveInt(env, 'SEARCH_BRAVE_MAX_RETRIES', DEFAULTS.braveMaxRetries, { min: 0, max: 4 }),
    braveRetryBaseMs: parsePositiveInt(env, 'SEARCH_BRAVE_RETRY_BASE_MS', DEFAULTS.braveRetryBaseMs, { min: 1, max: 60000 }),
    braveMaxTokens: parsePositiveInt(env, 'SEARCH_BRAVE_MAX_TOKENS', DEFAULTS.braveMaxTokens, { min: 256, max: 32768 }),
    userAgent: String(env.SEARCH_USER_AGENT ?? '').trim() || DEFAULT_USER_AGENT,
    braveEnabled: false,
    braveApiKey: '',
    tunProxyUrl: parseLoopbackProxy(env.SEARCH_TUN_PROXY),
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
