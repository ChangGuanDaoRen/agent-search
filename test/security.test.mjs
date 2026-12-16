// 网络策略安全：IANA 地址段、URL 规则、DNS 全量校验、目标固定、重定向逐跳校验与代理禁用。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAddress, isPrivateAddress, isPublicAddress, validateHttpUrl,
  resolvePublicTarget, assertPublicUrl,
} from '../src/network/policy.mjs';
import { AppError } from '../src/errors.mjs';
import { testConfig, startHttpServer, localTransport } from '../scripts/test-helpers.mjs';

test('IPv4 地址分类：回环/私网/共享/链路本地/文档/保留/组播全部拒绝，公网放行', () => {
  for (const address of [
    '127.0.0.1', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255',
    '192.168.0.1', '192.168.255.254', '100.64.0.1', '100.127.255.255',
    '169.254.169.254', '0.0.0.1', '0.255.255.255', '192.0.0.1', '192.0.2.1',
    '192.88.99.1', '198.18.0.1', '198.19.255.254', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '100.128.0.1', '172.32.0.1', '198.20.0.1', '223.255.255.254']) {
    assert.equal(isPublicAddress(address), true, address);
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('IPv6 地址分类：IPv4-mapped 整段拒绝，NAT64 按内嵌 IPv4 判断，其余特殊段拒绝', () => {
  for (const address of [
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '2001:db8::1', '2001::1', '2001:2::1', '2001:10::1', '2001:20::1',
    '2002:0808:0808::1', '3fff::1', '100::1', '64:ff9b:1::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', '::ffff:169.254.169.254',
    '::ffff:8.8.8.8', '::ffff:1.1.1.1',
    '64:ff9b::127.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b::192.168.1.1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
    assert.equal(classifyAddress(address).public, false, address);
  }
  for (const address of ['2001:4860:4860::8888', '2606:4700:4700::1111', '64:ff9b::8.8.8.8']) {
    assert.equal(isPublicAddress(address), true, address);
  }
  assert.match(classifyAddress('::ffff:8.8.8.8').reason, /IPv4-mapped/);
  assert.equal(classifyAddress('64:ff9b::127.0.0.1').public, false);
  assert.match(classifyAddress('64:ff9b::8.8.8.8').reason, /nat64-global/);
  assert.equal(isPrivateAddress('not-an-ip'), false);
});

test('URL 校验：拒绝非法协议、凭据、控制字符、超长与各种内网表示', async () => {
  const bad = [
    ['not a url', /URL 不合法/],
    ['file:///C:/Windows/win.ini', /只允许 http 或 https/],
    ['ftp://example.com/a', /只允许 http 或 https/],
    ['http://user:pass@example.com/', /不要带用户名或密码/],
    ['http://user@example.com/', /不要带用户名或密码/],
    ['http://user%3Apass@example.com/', /不要带用户名或密码/],
    ['http://example.com/\u0000', /含控制字符/],
  ];
  for (const [url, pattern] of bad) {
    await assert.rejects(() => assertPublicUrl(url), pattern, url);
  }
  assert.throws(() => validateHttpUrl(`https://example.com/${'a'.repeat(100)}`, { maxUrlLength: 64 }), (error) => error.code === 'URL_TOO_LONG');

  for (const url of [
    'http://127.0.0.1:8790/api/state',
    'http://10.0.0.1/',
    'http://172.16.1.1/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.1/',
    'http://192.0.2.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:8.8.8.8]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://2130706433/', // 十进制 127.0.0.1
    'http://0x7f000001/', // 十六进制 127.0.0.1
    'http://127.1/', // 简写 127.0.0.1
  ]) {
    await assert.rejects(() => assertPublicUrl(url), (error) => error instanceof AppError && error.code === 'BLOCKED_ADDRESS', url);
  }
});

test('DNS 解析：混合公网与内网记录整体拒绝，空记录/失败/超时/取消分类清晰，连接目标固定', async () => {
  const publicOnly = await resolvePublicTarget('https://public.example/a', {
    lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }, { address: '8.8.8.8', family: 4 }],
  });
  assert.equal(publicOnly.address, '8.8.8.8');
  assert.equal(publicOnly.family, 4);
  assert.equal(publicOnly.all.length, 2);

  await assert.rejects(
    () => resolvePublicTarget('https://mixed.example/', {
      lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }],
    }),
    (error) => error.code === 'BLOCKED_ADDRESS' && /mixed\.example/.test(error.message) && /127\.0\.0\.1/.test(error.message),
  );
  await assert.rejects(
    () => resolvePublicTarget('https://empty.example/', { lookup: async () => [] }),
    (error) => error.code === 'DNS_LOOKUP_FAILED' && /为空/.test(error.message),
  );
  await assert.rejects(
    () => resolvePublicTarget('https://fail.example/', { lookup: async () => { throw Object.assign(new Error('dns boom'), { code: 'EAI_AGAIN' }); } }),
    (error) => error.code === 'DNS_LOOKUP_FAILED' && /EAI_AGAIN/.test(error.message),
  );
  await assert.rejects(
    () => resolvePublicTarget('https://slow.example/', { lookup: () => new Promise(() => {}), timeoutMs: 20 }),
    (error) => error.code === 'DNS_TIMEOUT',
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => resolvePublicTarget('https://abort.example/', { lookup: () => new Promise(() => {}), signal: controller.signal }),
    (error) => error.code === 'ABORTED',
  );
});

test('目标 IP 固定：实际连接使用已验证地址而不是重新解析域名（DNS Rebinding 修复）', async (t) => {
  const seen = [];
  const server = await startHttpServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host });
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>ok</body></html>');
  });
  t.after(() => server.close());
  const config = testConfig();
  const resolverCalls = [];
  const transport = localTransport(config, async (url) => {
    resolverCalls.push(url.hostname);
    return { address: '127.0.0.1', family: 4 };
  });
  const res = await transport.request(`http://rebind.invalid:${server.port}/pinned`, {
    allowedContentTypes: ['text/html'],
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.toString('utf8'), '<html><body>ok</body></html>');
  assert.deepEqual(resolverCalls, ['rebind.invalid']);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, `rebind.invalid:${server.port}`);
  assert.equal(seen[0].url, '/pinned');
});

test('重定向逐跳校验：相对跳转、多级跳转可用；跳转内网在连接前拒绝且不访问内网端点', async (t) => {
  const hits = [];
  const server = await startHttpServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/r1') { res.writeHead(302, { location: '/r2' }); res.end(); return; }
    if (req.url === '/r2') { res.writeHead(301, { location: `/final?x=1` }); res.end(); return; }
    if (req.url === '/to-private') { res.writeHead(307, { location: `http://127.0.0.1:${server.port}/secret` }); res.end(); return; }
    if (req.url === '/loop-a') { res.writeHead(302, { location: '/loop-b' }); res.end(); return; }
    if (req.url === '/loop-b') { res.writeHead(302, { location: '/loop-a' }); res.end(); return; }
    if (req.url.startsWith('/chain/')) {
      const n = Number(req.url.split('/')[2]);
      if (n < 5) { res.writeHead(302, { location: `/chain/${n + 1}` }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>end</html>'); return;
    }
    if (req.url === '/final?x=1') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>final</html>'); return; }
    if (req.url === '/secret') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('SECRET'); return; }
    res.writeHead(404); res.end();
  });
  t.after(() => server.close());
  const config = testConfig();
  const transport = localTransport(config);
  const ok = await transport.request(`http://public.invalid:${server.port}/r1`, { allowedContentTypes: ['text/html'] });
  assert.equal(ok.body.toString('utf8'), '<html>final</html>');
  assert.equal(ok.finalUrl, `http://public.invalid:${server.port}/final?x=1`);
  assert.deepEqual(hits.slice(0, 3), ['/r1', '/r2', '/final?x=1']);

  // 跳到 127.0.0.1：注入的 resolver 在收到 private 目标时拒绝，确保内网路径未被连接
  const resolverCalls = [];
  const guarded = localTransport(config, async (url) => {
    resolverCalls.push(url.href);
    if (url.hostname === '127.0.0.1') throw new AppError('BLOCKED_ADDRESS', '拒绝访问非公网地址：127.0.0.1');
    return { address: '127.0.0.1', family: 4 };
  });
  await assert.rejects(
    () => guarded.request(`http://public.invalid:${server.port}/to-private`, { allowedContentTypes: ['text/html'] }),
    (error) => error.code === 'BLOCKED_ADDRESS',
  );
  assert.ok(resolverCalls.length === 2);
  assert.ok(resolverCalls[1].includes('127.0.0.1'));
  assert.equal(hits.includes('/secret'), false);

  await assert.rejects(
    () => transport.request(`http://public.invalid:${server.port}/loop-a`, { allowedContentTypes: ['text/html'] }),
    (error) => error.code === 'REDIRECT_LOOP',
  );
  await assert.rejects(
    () => transport.request(`http://public.invalid:${server.port}/chain/1`, { allowedContentTypes: ['text/html'], maxRedirects: 2 }),
    (error) => error.code === 'TOO_MANY_REDIRECTS',
  );
});

test('代理机制：SEARCH_PROXY 只产生警告并被忽略，请求不经过代理服务', async (t) => {
  const proxyHits = [];
  const proxy = await startHttpServer((req, res) => { proxyHits.push(req.url); res.end('proxy'); });
  const target = await startHttpServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>direct</html>'); });
  t.after(() => proxy.close());
  t.after(() => target.close());
  const config = testConfig({ SEARCH_PROXY: proxy.url });
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /SEARCH_PROXY 已忽略/);
  const transport = localTransport(config);
  const res = await transport.request(`http://public.invalid:${target.port}/x`, { allowedContentTypes: ['text/html'] });
  assert.equal(res.body.toString('utf8'), '<html>direct</html>');
  assert.equal(proxyHits.length, 0);
});
