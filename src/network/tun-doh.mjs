// TUN fake-IP 兼容：通过回环 HTTP 代理访问固定 DoH，取得真实地址后再交给策略校验。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { AppError, isAbortError } from '../errors.mjs';

export const DEFAULT_DOH_URL = 'https://cloudflare-dns.com/dns-query';
export const DEFAULT_DOH_URLS = Object.freeze(['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']);
const DOH_TIMEOUT_MS = 6000;
const MAX_DOH_RESPONSE_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function parseLoopbackProxy(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new AppError('TUN_PROXY_INVALID', 'SEARCH_TUN_PROXY 不是合法 URL');
  }
  if (url.protocol !== 'http:' || url.username || url.password || !url.port) {
    throw new AppError('TUN_PROXY_INVALID', 'SEARCH_TUN_PROXY 必须是无凭据、带端口的 http:// 回环代理');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new AppError('TUN_PROXY_INVALID', `SEARCH_TUN_PROXY 只允许回环地址：${host}`);
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new AppError('TUN_PROXY_INVALID', 'SEARCH_TUN_PROXY 不能包含路径、查询或片段');
  }
  return { host, port: Number(url.port) };
}

function parseDohUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new AppError('DNS_LOOKUP_FAILED', 'DoH 地址不是合法 URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new AppError('DNS_LOOKUP_FAILED', 'DoH 必须使用无凭据的 HTTPS 地址');
  }
  return url;
}

function hostForAuthority(hostname) {
  const bare = String(hostname ?? '').replace(/^\[|\]$/g, '');
  return bare.includes(':') ? `[${bare}]` : bare;
}

function buildQueryPath(dohUrl, hostname, type) {
  const url = new URL(dohUrl.toString());
  url.searchParams.set('name', hostname);
  url.searchParams.set('type', type);
  return `${url.pathname}${url.search}`;
}

export function parseDohRecords(body, { hostname = '目标域名', type = 'A' } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(String(body ?? ''));
  } catch {
    throw new AppError('DNS_LOOKUP_FAILED', `DoH 响应不是合法 JSON：${hostname}`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.Status !== 0) {
    throw new AppError('DNS_LOOKUP_FAILED', `DoH 查询失败：${hostname}（Status=${parsed?.Status ?? 'unknown'}）`);
  }
  const family = type === 'AAAA' ? 6 : 4;
  const qtype = family === 6 ? 28 : 1;
  const seen = new Set();
  const records = [];
  for (const answer of Array.isArray(parsed.Answer) ? parsed.Answer : []) {
    if (!answer || answer.type !== qtype || net.isIP(answer.data) !== family) continue;
    const address = String(answer.data).trim();
    if (seen.has(address)) continue;
    seen.add(address);
    records.push({ address, family });
  }
  return records;
}

function requestDohType(dohUrl, hostname, type, { proxy, signal, timeoutMs, tlsOptions }) {
  const dohHost = dohUrl.hostname.replace(/^\[|\]$/g, '');
  const dohPort = Number(dohUrl.port || 443);
  const authority = `${hostForAuthority(dohHost)}:${dohPort}`;
  const path = buildQueryPath(dohUrl, hostname, type);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError('ABORTED', '请求已取消'));
      return;
    }
    let settled = false;
    let connectReq = null;
    let dohReq = null;
    let agent = null;
    let tunnelSocket = null;
    let tlsSocket = null;
    let response = null;
    const chunks = [];
    let totalBytes = 0;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      try { response?.destroy(); } catch { /* ignore */ }
      try { dohReq?.destroy(); } catch { /* ignore */ }
      try { agent?.destroy(); } catch { /* ignore */ }
      try { tlsSocket?.destroy(); } catch { /* ignore */ }
      try { tunnelSocket?.destroy(); } catch { /* ignore */ }
      try { connectReq?.destroy(); } catch { /* ignore */ }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const fail = (error) => {
      if (settled) return;
      if (isAbortError(error, signal)) {
        finish(reject, new AppError('ABORTED', '请求已取消'));
        return;
      }
      const mapped = error instanceof AppError
        ? error
        : new AppError('DNS_LOOKUP_FAILED', `DoH 请求失败：${hostname}（${error?.code || error?.message || 'unknown'}）`, { cause: error });
      finish(reject, mapped);
    };
    const onAbort = () => fail(new AppError('ABORTED', '请求已取消'));
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      fail(new AppError('DNS_TIMEOUT', `DoH 查询超时：${hostname}`));
    }, timeoutMs > 0 ? timeoutMs : DOH_TIMEOUT_MS);
    timer.unref?.();

    connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority },
      agent: false,
    });
    connectReq.on('error', fail);
    connectReq.on('connect', (connectResponse, socket, head) => {
      tunnelSocket = socket;
      if (connectResponse.statusCode < 200 || connectResponse.statusCode >= 300) {
        fail(new AppError('DNS_LOOKUP_FAILED', `本地代理拒绝 CONNECT：HTTP ${connectResponse.statusCode}`, { retryable: [429, 502, 503, 504].includes(connectResponse.statusCode) }));
        return;
      }
      if (head?.length) socket.unshift(head);
      tlsSocket = tls.connect({
        ...tlsOptions,
        socket,
        servername: dohHost,
        rejectUnauthorized: true,
      });
      tlsSocket.once('error', fail);
      tlsSocket.once('secureConnect', () => {
        agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => tlsSocket;
        dohReq = https.request({
          hostname: dohHost,
          port: dohPort,
          path,
          method: 'GET',
          headers: {
            accept: 'application/dns-json',
            host: dohUrl.host,
            connection: 'close',
          },
          agent,
        }, (res) => {
          response = res;
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            fail(new AppError('DNS_LOOKUP_FAILED', `DoH 返回 HTTP ${status}：${hostname}`, { retryable: status === 429 || status >= 500 }));
            return;
          }
          const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (!['application/dns-json', 'application/json'].includes(contentType)) {
            fail(new AppError('DNS_LOOKUP_FAILED', `DoH 返回非 JSON 类型：${contentType || 'unknown'}`));
            return;
          }
          res.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_DOH_RESPONSE_BYTES) {
              fail(new AppError('DNS_LOOKUP_FAILED', `DoH 响应超过上限：${hostname}`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', fail);
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            try {
              finish(resolve, parseDohRecords(body, { hostname, type }));
            } catch (error) {
              fail(error);
            }
          });
        });
        dohReq.on('error', fail);
        dohReq.end();
      });
    });
    connectReq.end();
  });
}

const RETRYABLE_DOH_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET',
]);

function isRetryableDohError(error, signal) {
  if (isAbortError(error, signal) || error?.code === 'ABORTED') return false;
  if (error?.retryable === true || error?.code === 'DNS_TIMEOUT') return true;
  const causeCode = error?.cause?.code ?? error?.code;
  if (RETRYABLE_DOH_CODES.has(String(causeCode))) return true;
  const text = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`;
  return /ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|other side closed/i.test(text);
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError('ABORTED', '请求已取消'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError('ABORTED', '请求已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function requestDohTypeWithRetry(endpoints, hostname, type, {
  proxy, signal, timeoutMs, tlsOptions, maxAttempts,
}) {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const attempts = Math.max(1, maxAttempts);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const dohUrl = endpoints[attempt % endpoints.length];
    const attemptTimeout = Math.min(remaining, Math.max(1000, Math.ceil(timeoutMs / 2)));
    try {
      return await requestDohType(dohUrl, hostname, type, {
        proxy, signal, timeoutMs: attemptTimeout, tlsOptions,
      });
    } catch (error) {
      lastError = error;
      if (!isRetryableDohError(error, signal) || attempt === attempts - 1) break;
      const wait = Math.min(deadline - Date.now(), 150 * (attempt + 1));
      if (wait > 0) await delay(wait, signal);
    }
  }
  throw lastError ?? new AppError('DNS_TIMEOUT', `DoH 查询超时：${hostname}`);
}

/**
 * 通过回环 HTTP 代理访问固定 DoH，查询真实 A/AAAA 记录。
 * 代理只接触 DoH 主机，不解析或转发目标网站。
 * 短暂网络错误（超时、ECONNRESET、代理/DoH 5xx）会在总超时内重试，
 * 并在固定 DoH 端点之间切换；非临时错误直接 fail-closed。
 */
export async function queryTunDoh(hostname, {
  proxyUrl,
  signal = null,
  timeoutMs = DOH_TIMEOUT_MS,
  dohUrl = null,
  dohUrls = null,
  tlsOptions = {},
  maxAttempts = 3,
} = {}) {
  const proxy = parseLoopbackProxy(proxyUrl);
  const rawEndpoints = dohUrls ?? (dohUrl ? [dohUrl] : DEFAULT_DOH_URLS);
  const endpoints = (Array.isArray(rawEndpoints) ? rawEndpoints : [rawEndpoints]).map(parseDohUrl);
  if (endpoints.length === 0) {
    throw new AppError('DNS_LOOKUP_FAILED', 'DoH 端点列表为空');
  }
  const host = String(hostname ?? '').trim();
  if (!host || /[\x00-\x1f\x7f]/.test(host)) {
    throw new AppError('DNS_LOOKUP_FAILED', 'DoH 查询缺少合法主机名');
  }
  const options = { proxy, signal, timeoutMs, tlsOptions, maxAttempts };
  const [aRecords, aaaaRecords] = await Promise.all([
    requestDohTypeWithRetry(endpoints, host, 'A', options),
    requestDohTypeWithRetry(endpoints, host, 'AAAA', options),
  ]);
  const records = [...aRecords, ...aaaaRecords];
  if (records.length === 0) {
    throw new AppError('DNS_LOOKUP_FAILED', `DoH 未返回可用地址：${host}`);
  }
  return records;
}
