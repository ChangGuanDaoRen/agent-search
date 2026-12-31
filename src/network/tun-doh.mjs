// TUN fake-IP 兼容：通过回环 HTTP 代理访问固定 DoH，取得真实地址后再交给策略校验。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { AppError, isAbortError } from '../errors.mjs';

export const DEFAULT_DOH_URL = 'https://cloudflare-dns.com/dns-query';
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
        fail(new AppError('DNS_LOOKUP_FAILED', `本地代理拒绝 CONNECT：HTTP ${connectResponse.statusCode}`));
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
            fail(new AppError('DNS_LOOKUP_FAILED', `DoH 返回 HTTP ${status}：${hostname}`));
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

/**
 * 通过回环 HTTP 代理访问固定 DoH，查询真实 A/AAAA 记录。
 * 代理只接触 DoH 主机，不解析或转发目标网站。
 */
export async function queryTunDoh(hostname, {
  proxyUrl,
  signal = null,
  timeoutMs = DOH_TIMEOUT_MS,
  dohUrl = DEFAULT_DOH_URL,
  tlsOptions = {},
} = {}) {
  const proxy = parseLoopbackProxy(proxyUrl);
  const parsedDoh = parseDohUrl(dohUrl);
  const host = String(hostname ?? '').trim();
  if (!host || /[\u0000-\u001f\u007f]/.test(host)) {
    throw new AppError('DNS_LOOKUP_FAILED', 'DoH 查询缺少合法主机名');
  }
  const [aRecords, aaaaRecords] = await Promise.all([
    requestDohType(parsedDoh, host, 'A', { proxy, signal, timeoutMs, tlsOptions }),
    requestDohType(parsedDoh, host, 'AAAA', { proxy, signal, timeoutMs, tlsOptions }),
  ]);
  const records = [...aRecords, ...aaaaRecords];
  if (records.length === 0) {
    throw new AppError('DNS_LOOKUP_FAILED', `DoH 未返回可用地址：${host}`);
  }
  return records;
}
