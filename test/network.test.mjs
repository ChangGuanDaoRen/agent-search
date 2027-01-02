// 网络层：HTTP 状态、重定向、流式上限、压缩、超时、取消、并发队列与 TLS 证书校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createLimiter, createTransport } from '../src/network/transport.mjs';
import { assertAllowedContentType, readResponseBody } from '../src/network/body.mjs';
import { AppError } from '../src/errors.mjs';
import {
  testConfig, startHttpServer, startHttpsServer, localTransport, waitFor,
} from '../scripts/test-helpers.mjs';

async function makeFixtureServer() {
  const timers = new Set();
  const service = await startHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/ok') {
      const body = Buffer.from('<html><body>ok</body></html>', 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length) });
      res.end(body);
      return;
    }
    if (url.pathname === '/no-length') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><body>');
      setTimeout(() => res.end('chunked</body></html>'), 5);
      return;
    }
    if (url.pathname === '/wrong-length') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '100' });
      res.write('<html>short');
      setTimeout(() => { try { res.destroy(); } catch { /* ignore */ } }, 5);
      return;
    }
    if (url.pathname === '/huge') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('A'.repeat(5000));
      return;
    }
    if (url.pathname === '/wire-chunked') {
      res.writeHead(200, { 'content-type': 'text/html' });
      for (let i = 0; i < 40; i += 1) res.write('X'.repeat(100));
      res.end();
      return;
    }
    if (url.pathname === '/gzip-wire-big') {
      const raw = crypto.randomBytes(6000);
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(raw));
      return;
    }
    if (url.pathname === '/declared-wire-big') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '999999' });
      res.end('small');
      return;
    }
    if (url.pathname === '/plain') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('hello plain');
      return;
    }
    if (url.pathname === '/pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end('%PDF');
      return;
    }
    if (url.pathname === '/slow') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html>start');
      const timer = setTimeout(() => { try { res.end('</html>'); } catch { /* ignore */ } }, 5000);
      timers.add(timer);
      req.on('close', () => { clearTimeout(timer); timers.delete(timer); });
      return;
    }
    if (url.pathname === '/hang') {
      // 永不回包；由客户端超时/取消销毁
      return;
    }
    if (url.pathname === '/delayed') {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>delayed</html>');
      }, 120);
      timers.add(timer);
      return;
    }
    if (url.pathname === '/gzip' || url.pathname === '/deflate' || url.pathname === '/br') {
      const raw = Buffer.from('<html><body>压缩正文</body></html>', 'utf8');
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': url.pathname.slice(1) });
      res.end(url.pathname === '/gzip' ? zlib.gzipSync(raw) : url.pathname === '/deflate' ? zlib.deflateSync(raw) : zlib.brotliCompressSync(raw));
      return;
    }
    if (url.pathname === '/gzip-bomb') {
      const raw = Buffer.from('A'.repeat(20000), 'utf8');
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(raw));
      return;
    }
    if (url.pathname === '/unsupported-encoding') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'zstd' });
      res.end('x');
      return;
    }
    if (url.pathname === '/truncated') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '1000' });
      res.write('<html>part');
      setTimeout(() => { try { req.socket.destroy(); } catch { /* ignore */ } }, 10);
      return;
    }
    if (url.pathname.startsWith('/status/')) {
      const code = Number(url.pathname.split('/')[2]);
      res.writeHead(code, { 'content-type': 'text/html' });
      res.end(`<html>${code}</html>`);
      return;
    }
    if (url.pathname.startsWith('/redirect/')) {
      const code = Number(url.pathname.split('/')[2]);
      res.writeHead(code, { location: '/ok' });
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('not found');
  });
  return {
    port: service.port,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      await service.close();
    },
  };
}

test('HTTP 状态与重定向：200 正常，403/404/429/500 带状态；301/302/303/307/308 与相对跳转可用', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const transport = localTransport(testConfig());
  const base = `http://public.invalid:${fixture.port}`;

  const ok = await transport.request(`${base}/ok`);
  assert.equal(ok.statusCode, 200);
  assert.match(ok.body.toString('utf8'), /<body>ok/);

  for (const code of [403, 404, 429, 500]) {
    await assert.rejects(
      () => transport.request(`${base}/status/${code}`),
      (error) => error.code === 'HTTP_ERROR' && error.status === code
        && error.retryable === (code === 429 || code >= 500),
      String(code),
    );
  }
  for (const code of [301, 302, 303, 307, 308]) {
    const res = await transport.request(`${base}/redirect/${code}`);
    assert.equal(res.statusCode, 200, String(code));
    assert.equal(res.finalUrl, `${base}/ok`);
    assert.match(res.body.toString('utf8'), /<body>ok/);
  }
});

test('流式读取：无 Content-Length 可读完；错误 Content-Length 与中断都报错；超大响应立即拒绝', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const transport = localTransport(testConfig());
  const base = `http://public.invalid:${fixture.port}`;

  const noLength = await transport.request(`${base}/no-length`);
  assert.match(noLength.body.toString('utf8'), /chunked<\/body><\/html>/);

  await assert.rejects(
    () => transport.request(`${base}/wrong-length`, { maxBytes: 1000 }),
    (error) => ['NETWORK_ERROR', 'NETWORK_ABORTED', 'RESPONSE_ABORTED'].includes(error.code) || error.message.includes('aborted'),
  );

  await assert.rejects(
    () => transport.request(`${base}/truncated`, { maxBytes: 1000 }),
    (error) => ['NETWORK_ERROR', 'RESPONSE_ABORTED', 'NETWORK_ABORTED'].includes(error.code) || /中断|aborted/i.test(error.message),
  );

  await assert.rejects(
    () => transport.request(`${base}/huge`, { maxBytes: 1000 }),
    (error) => error.code === 'RESPONSE_TOO_LARGE',
  );
});

test('压缩响应：gzip/deflate/br 正确解码；压缩炸弹按解压后字节拒绝；未知编码拒绝', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const transport = localTransport(testConfig());
  const base = `http://public.invalid:${fixture.port}`;
  for (const path of ['/gzip', '/deflate', '/br']) {
    const res = await transport.request(`${base}${path}`, { maxBytes: 4096 });
    assert.match(res.body.toString('utf8'), /压缩正文/, path);
  }
  await assert.rejects(
    () => transport.request(`${base}/gzip-bomb`, { maxBytes: 1024 }),
    (error) => error.code === 'RESPONSE_TOO_LARGE',
  );
  await assert.rejects(
    () => transport.request(`${base}/unsupported-encoding`),
    (error) => error.code === 'UNSUPPORTED_ENCODING',
  );
});

test('原始响应字节上限：未压缩/chunked/gzip 原始输入/声明 Content-Length 超限都拒绝，解压后超限仍报 RESPONSE_TOO_LARGE', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const transport = localTransport(testConfig());
  const base = `http://public.invalid:${fixture.port}`;

  await assert.rejects(
    () => transport.request(`${base}/wire-chunked`, { maxBytes: 100000, maxWireBytes: 500 }),
    (error) => error.code === 'RESPONSE_WIRE_TOO_LARGE',
  );
  await assert.rejects(
    () => transport.request(`${base}/gzip-wire-big`, { maxBytes: 100000, maxWireBytes: 500 }),
    (error) => error.code === 'RESPONSE_WIRE_TOO_LARGE',
  );
  await assert.rejects(
    () => transport.request(`${base}/declared-wire-big`, { maxBytes: 100000, maxWireBytes: 1000 }),
    (error) => error.code === 'RESPONSE_WIRE_TOO_LARGE',
  );
  await assert.rejects(
    () => transport.request(`${base}/gzip-bomb`, { maxBytes: 1024, maxWireBytes: 1024 * 1024 }),
    (error) => error.code === 'RESPONSE_TOO_LARGE',
  );
  // 解压后未超限时，gzip 正常通过（原始字节上限不能误伤正常压缩响应）
  const ok = await transport.request(`${base}/gzip`, { maxBytes: 4096, maxWireBytes: 4096 });
  assert.match(ok.body.toString('utf8'), /压缩正文/);
});

test('原始字节超限后服务器端连接被及时关闭', async () => {
  let closed = false;
  const timers = new Set();
  const service = await startHttpServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/html' });
      req.on('close', () => { closed = true; });
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); timers.delete(timer); return; }
        res.write('Y'.repeat(200));
      }, 10);
      timers.add(timer);
      return;
    }
    res.writeHead(404); res.end();
  });
  try {
    const transport = localTransport(testConfig());
    await assert.rejects(
      () => transport.request(`http://public.invalid:${service.port}/stream`, { maxBytes: 100000, maxWireBytes: 600 }),
      (error) => error.code === 'RESPONSE_WIRE_TOO_LARGE',
    );
    assert.equal(await waitFor(() => closed, 1000), true, '客户端超限后应关闭服务器连接');
  } finally {
    for (const timer of timers) clearInterval(timer);
    await service.close();
  }
});

test('超时与取消后并发槽释放，后续请求可继续使用同一传输层', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const config = testConfig();
  const limiter = createLimiter({ maxTotal: 1, maxPerKey: 1, maxQueue: 0 });
  const transport = createTransport({
    config,
    limiter,
    resolveTarget: async () => ({ address: '127.0.0.1', family: 4 }),
  });
  const base = `http://public.invalid:${fixture.port}`;
  await assert.rejects(
    () => transport.request(`${base}/hang`, { timeoutMs: 50 }),
    (error) => error.code === 'REQUEST_TIMEOUT',
  );
  assert.equal(limiter.stats().active, 0);
  const controller = new AbortController();
  const pending = transport.request(`${base}/slow`, { signal: controller.signal, timeoutMs: 2000 });
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(() => pending, (error) => error.code === 'ABORTED');
  assert.equal(limiter.stats().active, 0);
  const ok = await transport.request(`${base}/ok`, { timeoutMs: 2000 });
  assert.equal(ok.statusCode, 200);
});

test('内容类型限制：text/plain 可由调用方放行，application/pdf 默认拒绝', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const transport = localTransport(testConfig());
  const base = `http://public.invalid:${fixture.port}`;
  await assert.rejects(
    () => transport.request(`${base}/pdf`),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE' && /application\/pdf/.test(error.message),
  );
  const plain = await transport.request(`${base}/plain`, { allowedContentTypes: ['text/html', 'text/plain'] });
  assert.equal(plain.body.toString('utf8'), 'hello plain');
});

test('超时与空闲超时：整体请求超时、响应空闲超时都中断连接', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const config = testConfig({ SEARCH_TIMEOUT_MS: '120' });
  const transport = localTransport(config);
  const base = `http://public.invalid:${fixture.port}`;
  await assert.rejects(
    () => transport.request(`${base}/hang`, { timeoutMs: 60 }),
    (error) => error.code === 'REQUEST_TIMEOUT',
  );
  await assert.rejects(
    () => transport.request(`${base}/slow`, { timeoutMs: 2000, idleTimeoutMs: 60 }),
    (error) => error.code === 'RESPONSE_IDLE_TIMEOUT',
  );
});

test('AbortSignal：等待响应与排队阶段都能取消，且不会继续占用并发槽', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const config = testConfig();
  const limiter = createLimiter({ maxTotal: 1, maxPerKey: 1, maxQueue: 1 });
  const transport = createTransport({
    config,
    limiter,
    resolveTarget: async () => ({ address: '127.0.0.1', family: 4 }),
  });
  const base = `http://public.invalid:${fixture.port}`;

  const controller = new AbortController();
  const pending = transport.request(`${base}/hang`, { signal: controller.signal, timeoutMs: 5000 });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(() => pending, (error) => error.code === 'ABORTED');
  assert.equal(limiter.stats().active, 0, '取消后必须释放并发槽');

  // 排队中的第二个请求被取消
  const first = transport.request(`${base}/delayed`, { timeoutMs: 3000 });
  await waitFor(() => limiter.stats().active === 1);
  const secondController = new AbortController();
  const queued = transport.request(`${base}/ok`, { signal: secondController.signal, timeoutMs: 3000 });
  assert.equal(limiter.stats().queued, 1);
  secondController.abort();
  await assert.rejects(() => queued, (error) => error.code === 'ABORTED');
  await first;
  assert.equal(limiter.stats().active, 0);
  assert.equal(limiter.stats().queued, 0);
});

test('并发限制器：总并发、单 Provider 并发、队列上限与取消', async () => {
  const limiter = createLimiter({ maxTotal: 2, maxPerKey: 1, maxQueue: 1 });
  const releaseA = await limiter.acquire('bing');
  assert.equal(limiter.stats().active, 1);
  const releaseB = await limiter.acquire('ddg');
  assert.equal(limiter.stats().active, 2);

  let queuedResolved = false;
  const queuedA = limiter.acquire('bing').then((release) => { queuedResolved = true; return release; });
  assert.equal(limiter.stats().queued, 1);
  assert.equal(queuedResolved, false);
  await assert.rejects(() => limiter.acquire('other'), (error) => error.code === 'QUEUE_OVERLOADED');
  releaseA();
  const releaseA2 = await queuedA;
  assert.equal(queuedResolved, true);
  assert.equal(limiter.stats().active, 2);

  const controller = new AbortController();
  const abortQueued = limiter.acquire('bing', controller.signal);
  controller.abort();
  await assert.rejects(() => abortQueued, (error) => error.code === 'ABORTED');
  releaseA2();
  releaseB();
  assert.equal(limiter.stats().active, 0);
  assert.equal(limiter.stats().queued, 0);
  await assert.rejects(() => limiter.acquire('x', controller.signal), (error) => error.code === 'ABORTED');
});

test('传输层：配置的并发上限生效，过载明确拒绝', async (t) => {
  const fixture = await makeFixtureServer();
  t.after(() => fixture.close());
  const config = testConfig();
  const limiter = createLimiter({ maxTotal: 1, maxPerKey: 1, maxQueue: 0 });
  const transport = createTransport({
    config,
    limiter,
    resolveTarget: async () => ({ address: '127.0.0.1', family: 4 }),
  });
  const base = `http://public.invalid:${fixture.port}`;
  const first = transport.request(`${base}/delayed`, { timeoutMs: 3000 });
  await waitFor(() => limiter.stats().active === 1);
  await assert.rejects(
    () => transport.request(`${base}/ok`, { timeoutMs: 3000 }),
    (error) => error.code === 'QUEUE_OVERLOADED',
  );
  await first;
  const ok = await transport.request(`${base}/ok`, { timeoutMs: 3000 });
  assert.equal(ok.statusCode, 200);
});

test('连接失败：端口拒绝连接报 NETWORK_ERROR，不挂起', async () => {
  const temporary = await startHttpServer((req, res) => res.end('x'));
  const deadPort = temporary.port;
  await temporary.close();
  const transport = localTransport(testConfig());
  await assert.rejects(
    () => transport.request(`http://public.invalid:${deadPort}/`, { timeoutMs: 2000 }),
    (error) => error.code === 'NETWORK_ERROR',
  );
});

test('HTTPS：自签名证书校验失败报 TLS_ERROR，不关闭证书验证', async (t) => {
  const server = await startHttpsServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>tls</html>');
  });
  t.after(() => server.close());
  const transport = localTransport(testConfig());
  await assert.rejects(
    () => transport.request(`https://public.invalid:${server.port}/`, { timeoutMs: 3000 }),
    (error) => error.code === 'TLS_ERROR',
  );
});

test('内容类型白名单：数组精确匹配保持原语义，匹配函数可按后缀放行并返回提示', () => {
  const githubHeaders = { 'content-type': 'application/vnd.github+json; charset=utf-8' };
  assert.equal(
    assertAllowedContentType(githubHeaders, (type) => type === 'application/vnd.github+json'),
    'application/vnd.github+json; charset=utf-8',
  );
  assert.throws(
    () => assertAllowedContentType(githubHeaders, ['text/html']),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE' && /application\/vnd\.github\+json/.test(error.message),
  );
  assert.throws(
    () => assertAllowedContentType(
      { 'content-type': 'application/pdf' },
      ['text/html'],
      { supportedTypes: ['text/html', 'application/json'], hint: 'PDF、图片等二进制不支持' },
    ),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE'
      && /支持的类型：text\/html、application\/json/.test(error.message)
      && /PDF、图片等二进制不支持/.test(error.message),
  );
  assert.throws(
    () => assertAllowedContentType({}, ['text/html']),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE' && /缺少 Content-Type/.test(error.message),
  );
  assert.equal(assertAllowedContentType({}, ['text/html'], { allowMissing: true }), '');
});

test('readResponseBody：maxBytes 参数非法立即拒绝', async () => {
  await assert.rejects(
    () => readResponseBody({ headers: {} }, { maxBytes: 0 }),
    (error) => error.code === 'INTERNAL_ERROR',
  );
  assert.ok(new AppError('X', 'y') instanceof Error);
});
