// 统一网络访问层：DNS 解析结果固定到连接、逐跳校验重定向、流式上限与并发控制。
// 不使用 curl，也不使用会重新解析域名的代理路径。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { AppError, isAbortError } from '../errors.mjs';
import { bareHostname, validateHttpUrl } from './policy.mjs';
import { resolveTargetForConfig } from './resolve.mjs';
import {
  assertAllowedContentType, headerValue, readResponseBody,
} from './body.mjs';

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const HTML_CONTENT_TYPES = ['text/html', 'application/xhtml+xml'];

export function createLimiter({
  maxTotal = 8,
  maxPerKey = 2,
  maxQueue = 32,
} = {}) {
  let active = 0;
  const perKey = new Map();
  const queue = [];

  const canRun = (key) => active < maxTotal && (perKey.get(key) ?? 0) < maxPerKey;
  const take = (item) => {
    active += 1;
    perKey.set(item.key, (perKey.get(item.key) ?? 0) + 1);
    item.signal?.removeEventListener?.('abort', item.onAbort);
    let released = false;
    item.resolve(() => {
      if (released) return;
      released = true;
      active -= 1;
      const next = (perKey.get(item.key) ?? 1) - 1;
      if (next <= 0) perKey.delete(item.key);
      else perKey.set(item.key, next);
      pump();
    });
  };
  const pump = () => {
    for (let index = 0; index < queue.length;) {
      const item = queue[index];
      if (!canRun(item.key)) { index += 1; continue; }
      queue.splice(index, 1);
      take(item);
    }
  };

  async function acquire(key, signal = null) {
    if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');
    if (canRun(key) && queue.length === 0) {
      return new Promise((resolve) => take({ key, resolve, signal: null }));
    }
    if (queue.length >= maxQueue) {
      throw new AppError('QUEUE_OVERLOADED', `请求队列已满（上限 ${maxQueue}）`);
    }
    return new Promise((resolve, reject) => {
      const item = { key, resolve, signal, onAbort: null };
      item.onAbort = () => {
        const at = queue.indexOf(item);
        if (at >= 0) queue.splice(at, 1);
        reject(new AppError('ABORTED', '请求已取消'));
      };
      signal?.addEventListener('abort', item.onAbort, { once: true });
      queue.push(item);
    });
  }

  return {
    acquire,
    stats() {
      return {
        active,
        queued: queue.length,
        perKey: Object.fromEntries(perKey.entries()),
      };
    },
  };
}

function mapNetworkError(error, signal) {
  if (error instanceof AppError) return error;
  if (isAbortError(error, signal)) return new AppError('ABORTED', '请求已取消');
  const code = String(error?.code ?? '');
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return new AppError('TLS_ERROR', `TLS 证书校验失败：${code}`, { cause: error });
  }
  return new AppError('NETWORK_ERROR', `网络请求失败：${code || error?.message || 'unknown'}`, { cause: error });
}

function normalizePinnedTarget(resolved) {
  if (typeof resolved === 'string') {
    const family = net.isIP(resolved);
    if (family === 0) throw new AppError('INTERNAL_ERROR', '注入的解析目标不是 IP');
    return { address: resolved, family };
  }
  const address = String(resolved?.address ?? '').trim();
  const family = Number(resolved?.family) || net.isIP(address);
  if (address === '' || family === 0) throw new AppError('INTERNAL_ERROR', '解析目标缺少合法 address/family');
  return { address, family };
}

/**
 * 创建统一传输层。resolveTarget 可注入用于测试，但生产默认必须走 resolvePublicTarget。
 */
export function createTransport({
  config,
  resolveTarget = null,
  limiter = createLimiter({
    maxTotal: config.maxConcurrentRequests,
    maxPerKey: config.maxProviderConcurrent,
    maxQueue: config.maxQueueSize,
  }),
} = {}) {
  if (!config) throw new Error('createTransport 需要 config');
  const resolve = resolveTarget
    ?? ((url, options) => resolveTargetForConfig(url, options, { config }));

  function requestHop(url, pinned, options) {
    const isHttps = url.protocol === 'https:';
    const hostname = bareHostname(url);
    const port = url.port ? Number(url.port) : (isHttps ? 443 : 80);
    const headers = {
      'user-agent': config.userAgent,
      'accept-encoding': 'gzip, deflate, br',
      ...(options.headers ?? {}),
    };
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'host')) headers.host = url.host;

    const requestOptions = {
      protocol: url.protocol,
      hostname,
      port,
      path: `${url.pathname}${url.search}`,
      method: options.method ?? 'GET',
      headers,
      agent: false,
      rejectUnauthorized: true,
      lookup: (_host, lookupOptions, callback) => {
        // 连接必须使用已经验证并固定的地址；Node 不会再次解析域名
        if (lookupOptions?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
        else callback(null, pinned.address, pinned.family);
      },
    };
    if (isHttps && net.isIP(hostname) === 0) requestOptions.servername = hostname;

    const timeoutMs = options.timeoutMs ?? config.requestTimeoutMs;
    const idleTimeoutMs = options.idleTimeoutMs ?? config.idleTimeoutMs;
    const allowedTypes = options.allowedContentTypes ?? HTML_CONTENT_TYPES;
    const maxBytes = options.maxBytes ?? config.maxResponseBytes;
    const maxWireBytes = options.maxWireBytes ?? config.maxWireBytes;
    const module = isHttps ? https : http;

    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      let res = null;
      let overallTimer = null;
      const hopController = new AbortController();
      const externalSignal = options.signal ?? null;

      const cleanup = () => {
        if (overallTimer) clearTimeout(overallTimer);
        externalSignal?.removeEventListener?.('abort', onExternalAbort);
        hopController.signal.removeEventListener('abort', onHopAbort);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const fail = (error) => {
        if (settled) return;
        const mapped = mapNetworkError(error, externalSignal);
        try { res?.destroy(); } catch { /* ignore */ }
        try { req?.destroy(); } catch { /* ignore */ }
        finish(reject, mapped);
      };
      const onExternalAbort = () => {
        const error = new AppError('ABORTED', '请求已取消');
        hopController.abort(error);
        fail(error);
      };
      const onHopAbort = () => {
        const reason = hopController.signal.reason;
        fail(reason instanceof AppError ? reason : new AppError('ABORTED', '请求已取消'));
      };

      if (externalSignal?.aborted) {
        reject(new AppError('ABORTED', '请求已取消'));
        return;
      }
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
      hopController.signal.addEventListener('abort', onHopAbort, { once: true });
      if (timeoutMs > 0) {
        overallTimer = setTimeout(() => {
          const error = new AppError('REQUEST_TIMEOUT', `请求超时（${timeoutMs}ms）`);
          hopController.abort(error);
          fail(error);
        }, timeoutMs);
      }

      try {
        req = module.request(requestOptions, (response) => {
          res = response;
          const status = response.statusCode ?? 0;
          if (REDIRECT_STATUS.has(status)) {
            const location = headerValue(response.headers, 'location');
            // 不读取跳转响应体，直接关闭连接，避免大响应拖住或绕过校验
            try { response.destroy(); } catch { /* ignore */ }
            if (location.trim() === '') {
              fail(new AppError('REDIRECT_INVALID', `跳转缺少 Location（HTTP ${status}）`, { status }));
              return;
            }
            finish(resolve, { redirect: true, location, statusCode: status, headers: response.headers });
            return;
          }
          if (status < 200 || status >= 300) {
            try { response.destroy(); } catch { /* ignore */ }
            finish(resolve, {
              statusCode: status,
              headers: response.headers,
              body: Buffer.alloc(0),
              contentType: headerValue(response.headers, 'content-type'),
              finalUrl: url.toString(),
            });
            return;
          }
          if (options.headersOnly === true) {
            // 只要响应头（例如匿名 cookie 预热）：拿到头立即销毁连接，不读、不聚合 body
            try { response.destroy(); } catch { /* ignore */ }
            finish(resolve, {
              statusCode: status,
              headers: response.headers,
              body: Buffer.alloc(0),
              contentType: headerValue(response.headers, 'content-type'),
              finalUrl: url.toString(),
            });
            return;
          }
          let rawType = '';
          try {
            rawType = assertAllowedContentType(response.headers, allowedTypes, {
              allowMissing: options.allowMissingContentType === true,
              supportedTypes: options.supportedContentTypes ?? null,
              hint: options.contentTypeHint ?? '',
            });
          } catch (error) {
            try { response.destroy(); } catch { /* ignore */ }
            fail(error);
            return;
          }
          readResponseBody(response, {
            maxBytes,
            maxWireBytes,
            idleTimeoutMs,
            signal: hopController.signal,
          }).then((body) => {
            finish(resolve, {
              statusCode: status,
              headers: response.headers,
              body,
              contentType: rawType,
              finalUrl: url.toString(),
            });
          }, (error) => fail(error));
        });
        req.on('error', (error) => fail(error));
        req.end();
      } catch (error) {
        fail(error);
      }
    });
  }

  async function request(rawUrl, options = {}) {
    const signal = options.signal ?? null;
    if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');
    const limiterKey = options.limiterKey ?? 'default';
    const release = await limiter.acquire(limiterKey, signal);
    try {
      let current = validateHttpUrl(rawUrl, { maxUrlLength: config.maxUrlLength });
      const visited = new Set();
      const maxRedirects = options.maxRedirects ?? config.maxRedirects;
      let redirects = 0;

      for (;;) {
        const key = current.toString();
        if (visited.has(key)) throw new AppError('REDIRECT_LOOP', `重定向循环：${current.hostname}`);
        visited.add(key);
        const resolved = await resolve(current, {
          signal,
          timeoutMs: config.dnsTimeoutMs,
          maxUrlLength: config.maxUrlLength,
        });
        const pinned = normalizePinnedTarget(resolved);
        const response = await requestHop(current, pinned, options);
        if (response.redirect) {
          redirects += 1;
          if (redirects > maxRedirects) {
            throw new AppError('TOO_MANY_REDIRECTS', `重定向次数超过上限 ${maxRedirects}`);
          }
          let next;
          try {
            next = new URL(response.location, current);
          } catch {
            throw new AppError('REDIRECT_INVALID', '重定向 Location 不是合法 URL');
          }
          current = validateHttpUrl(next.toString(), { maxUrlLength: config.maxUrlLength });
          continue;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          throw new AppError('HTTP_ERROR', `HTTP ${response.statusCode}`, {
            status: response.statusCode,
            retryable: response.statusCode === 429 || response.statusCode >= 500,
          });
        }
        return {
          ...response,
          finalUrl: current.toString(),
        };
      }
    } finally {
      release();
    }
  }

  return { request, limiter, config };
}
