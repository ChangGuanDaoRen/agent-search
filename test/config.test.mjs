// 配置解析：环境变量校验、代理警告、Brave Key 不进入序列化输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, ConfigError, SERVER_VERSION, DEFAULTS } from '../src/config.mjs';

test('配置：默认值、环境变量覆盖与非法值拒绝', () => {
  const def = loadConfig({});
  assert.equal(SERVER_VERSION, '1.1.0');
  assert.equal(def.requestTimeoutMs, 12000);
  assert.equal(def.maxRedirects, 5);
  assert.equal(def.maxWireBytes, DEFAULTS.maxWireBytes);
  assert.equal(def.htmlMaxTags, DEFAULTS.htmlMaxTags);
  assert.equal(def.htmlMaxDepth, DEFAULTS.htmlMaxDepth);
  assert.equal(def.htmlMaxNodes, DEFAULTS.htmlMaxNodes);
  assert.equal(def.searchDeadlineMs, 15000);
  assert.equal(def.maxConcurrentRequests, 12);
  assert.equal(def.braveEnabled, false);
  assert.equal(def.braveApiKey, '');
  assert.equal(def.tunProxyUrl, '');
  assert.deepEqual(def.warnings, []);

  const cfg = loadConfig({
    SEARCH_TIMEOUT_MS: '3000',
    SEARCH_MAX_REDIRECTS: '3',
    SEARCH_MAX_CONCURRENCY: '4',
    SEARCH_MAX_PROVIDER_CONCURRENCY: '1',
    SEARCH_MAX_QUEUE: '0',
    SEARCH_MAX_URL_LENGTH: '1024',
    SEARCH_MAX_WIRE_BYTES: '2048',
    SEARCH_HTML_MAX_TAGS: '500',
    SEARCH_HTML_MAX_DEPTH: '32',
    SEARCH_HTML_MAX_NODES: '800',
    SEARCH_DEADLINE_MS: '9000',
  });
  assert.equal(cfg.requestTimeoutMs, 3000);
  assert.equal(cfg.maxRedirects, 3);
  assert.equal(cfg.maxConcurrentRequests, 4);
  assert.equal(cfg.maxProviderConcurrent, 1);
  assert.equal(cfg.maxQueueSize, 0);
  assert.equal(cfg.maxUrlLength, 1024);
  assert.equal(cfg.maxWireBytes, 2048);
  assert.equal(cfg.htmlMaxTags, 500);
  assert.equal(cfg.htmlMaxDepth, 32);
  assert.equal(cfg.htmlMaxNodes, 800);
  assert.equal(cfg.searchDeadlineMs, 9000);

  for (const env of [
    { SEARCH_TIMEOUT_MS: 'abc' },
    { SEARCH_TIMEOUT_MS: '10' },
    { SEARCH_MAX_REDIRECTS: '-1' },
    { SEARCH_MAX_CONCURRENCY: '0' },
    { SEARCH_MAX_RESPONSE_BYTES: '100' },
    { SEARCH_MAX_WIRE_BYTES: '100' },
    { SEARCH_HTML_MAX_TAGS: '10' },
    { SEARCH_HTML_MAX_DEPTH: '2' },
    { SEARCH_HTML_MAX_NODES: '10' },
    { SEARCH_HTML_MAX_TAGS: '500001' },
    { SEARCH_HTML_MAX_DEPTH: '2001' },
    { SEARCH_HTML_MAX_NODES: '1000001' },
    { SEARCH_BRAVE_CONTEXT_THRESHOLD_MODE: 'invalid' },
    { SEARCH_DEADLINE_MS: '0' },
    { SEARCH_DEADLINE_MS: 'abc' },
  ]) {
    assert.throws(() => loadConfig(env), (error) => error instanceof ConfigError, JSON.stringify(env));
  }
});

test('配置：SEARCH_TUN_PROXY 只接受无凭据、带端口的回环 HTTP 代理', () => {
  assert.equal(loadConfig({ SEARCH_TUN_PROXY: ' http://127.0.0.1:17890/ ' }).tunProxyUrl, 'http://127.0.0.1:17890');
  assert.equal(loadConfig({ SEARCH_TUN_PROXY: 'http://localhost:17890' }).tunProxyUrl, 'http://localhost:17890');
  assert.equal(loadConfig({ SEARCH_TUN_PROXY: 'http://[::1]:17890' }).tunProxyUrl, 'http://[::1]:17890');
  for (const value of [
    'https://127.0.0.1:17890',
    'http://10.0.0.1:17890',
    'http://user:pass@127.0.0.1:17890',
    'http://127.0.0.1:17890/path',
    'http://127.0.0.1',
    'not-a-url',
  ]) {
    assert.throws(() => loadConfig({ SEARCH_TUN_PROXY: value }), (error) => error instanceof ConfigError, value);
  }
});

test('配置：SEARCH_PROXY 只产生忽略警告；BRAVE_API_KEY 不被 JSON 序列化带出', () => {
  const key = 'fake-brave-key-1234567890';
  const cfg = loadConfig({ SEARCH_PROXY: 'http://user:secret-proxy-pass@127.0.0.1:7890', BRAVE_API_KEY: key });
  assert.equal(cfg.warnings.length, 1);
  assert.match(cfg.warnings[0], /SEARCH_PROXY 已忽略/);
  assert.equal(JSON.stringify(cfg).includes('secret-proxy-pass'), false);
  assert.equal(cfg.braveEnabled, true);
  assert.equal(cfg.braveApiKey, key);
  assert.equal(JSON.stringify(cfg).includes(key), false);
  assert.equal(Object.keys(cfg).includes('braveApiKey'), false);

  const noKey = loadConfig({ BRAVE_API_KEY: '   ' });
  assert.equal(noKey.braveEnabled, false);
  assert.equal(noKey.braveApiKey, '');
});
