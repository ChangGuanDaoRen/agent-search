// 测试共用：本地 HTTP 服务、fixture 读取、受控传输层。
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createTransport } from '../src/network/transport.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.join(HERE, '..', 'test', 'fixtures');

export function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

// 测试默认关闭缓存，避免在仓库里留下 data/cache.db；需要缓存的用例显式传 SEARCH_CACHE=1 与临时库路径。
export function testConfig(env = {}) {
  return loadConfig({
    SEARCH_TIMEOUT_MS: '5000',
    SEARCH_IDLE_TIMEOUT_MS: '1000',
    SEARCH_DNS_TIMEOUT_MS: '1000',
    SEARCH_CACHE: '0',
    ...env,
  });
}

export async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startHttpsServer(handler) {
  const key = fs.readFileSync(path.join(FIXTURES, 'localhost-key.pem'));
  const cert = fs.readFileSync(path.join(FIXTURES, 'localhost-cert.pem'));
  const server = https.createServer({ key, cert }, handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    server,
    port,
    url: `https://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** 测试用传输：把任意域名固定到本地 127.0.0.1；只用于本机测试服务。 */
export function localTransport(config, resolver = async () => ({ address: '127.0.0.1', family: 4 })) {
  return createTransport({ config, resolveTarget: resolver });
}

export async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}
