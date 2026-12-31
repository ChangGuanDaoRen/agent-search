// TUN fake-IP 解析兼容：只有 fake-IP 才经固定 DoH 取真实地址，仍执行原 SSRF 校验与固定连接。
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/errors.mjs';
import { resolveTargetForConfig } from '../src/network/resolve.mjs';
import { createTransport } from '../src/network/transport.mjs';
import { startHttpServer, testConfig } from '../scripts/test-helpers.mjs';

const FAKE = [{ address: '198.18.0.8', family: 4 }];

test('TUN fake-IP：配置回环代理后经 DoH 取真实 IP，选择 IPv4 并标记解析来源', async () => {
  const calls = [];
  const config = testConfig({ SEARCH_TUN_PROXY: 'http://127.0.0.1:17890' });
  const target = await resolveTargetForConfig('https://cn.bing.com/search?q=test', { timeoutMs: 2000 }, {
    config,
    lookup: async () => FAKE,
    queryDoh: async (hostname, options) => {
      calls.push({ hostname, options });
      return [
        { address: '2606:4700::1', family: 6 },
        { address: '150.171.28.10', family: 4 },
      ];
    },
  });
  assert.equal(target.hostname, 'cn.bing.com');
  assert.equal(target.address, '150.171.28.10');
  assert.equal(target.family, 4);
  assert.equal(target.fakeIp, false);
  assert.equal(target.resolvedVia, 'tun-doh');
  assert.equal(target.all.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hostname, 'cn.bing.com');
  assert.equal(calls[0].options.proxyUrl, 'http://127.0.0.1:17890');
});

test('TUN fake-IP：IPv6 fake-IP 同样触发 DoH，未配置代理时 fail-closed', async () => {
  let called = false;
  await assert.rejects(
    () => resolveTargetForConfig('https://example.com/', {}, {
      config: testConfig(),
      lookup: async () => [{ address: '2001:2::1', family: 6 }],
      queryDoh: async () => { called = true; return [{ address: '8.8.8.8', family: 4 }]; },
    }),
    (error) => error instanceof AppError
      && error.code === 'TUN_FAKEIP_UNRESOLVED'
      && error.details?.proxyConfigured === false,
  );
  assert.equal(called, false);
});

test('TUN fake-IP：DoH 返回私网/保留地址仍按原策略拒绝，不连接目标', async () => {
  const config = testConfig({ SEARCH_TUN_PROXY: 'http://127.0.0.1:17890' });
  for (const address of ['127.0.0.1', '10.0.0.1', '198.18.0.5']) {
    await assert.rejects(
      () => resolveTargetForConfig('https://cn.bing.com/', {}, {
        config,
        lookup: async () => FAKE,
        queryDoh: async () => [{ address, family: 4 }],
      }),
      (error) => error.code === 'BLOCKED_ADDRESS',
      address,
    );
  }
});

test('TUN fake-IP：DoH 失败与取消分类清晰', async () => {
  const config = testConfig({ SEARCH_TUN_PROXY: 'http://127.0.0.1:17890' });
  await assert.rejects(
    () => resolveTargetForConfig('https://cn.bing.com/', {}, {
      config,
      lookup: async () => FAKE,
      queryDoh: async () => { throw new Error('proxy down'); },
    }),
    (error) => error.code === 'TUN_FAKEIP_UNRESOLVED' && /proxy down/.test(error.message),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => resolveTargetForConfig('https://cn.bing.com/', { signal: controller.signal }, {
      config,
      lookup: async () => FAKE,
      queryDoh: async () => [{ address: '150.171.28.10', family: 4 }],
    }),
    (error) => error.code === 'ABORTED',
  );
});

test('TUN fake-IP：混合 fake-IP 与真实地址整体拒绝；正常公网 DNS 不触发 DoH', async () => {
  let called = false;
  await assert.rejects(
    () => resolveTargetForConfig('https://mixed.example/', {}, {
      config: testConfig({ SEARCH_TUN_PROXY: 'http://127.0.0.1:17890' }),
      lookup: async () => [{ address: '198.18.0.8', family: 4 }, { address: '8.8.8.8', family: 4 }],
      queryDoh: async () => { called = true; return []; },
    }),
    (error) => error.code === 'BLOCKED_ADDRESS' && /混合/.test(error.message),
  );
  assert.equal(called, false);
  const direct = await resolveTargetForConfig('https://public.example/', {}, {
    config: testConfig({ SEARCH_TUN_PROXY: 'http://127.0.0.1:17890' }),
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    queryDoh: async () => { called = true; return []; },
  });
  assert.equal(direct.address, '8.8.8.8');
  assert.equal(direct.fakeIp, false);
  assert.equal(direct.resolvedVia, undefined);
  assert.equal(called, false);
});


test('TUN fake-IP：传输层逐跳复验重定向，跳到私网或 DoH 失败在连接前拒绝', async (t) => {
  const hits = [];
  const server = await startHttpServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/start') { res.writeHead(302, { location: `/next` }); res.end(); return; }
    if (req.url === '/hop') {
      res.writeHead(302, { location: `http://second.invalid:${server.port}/next` });
      res.end();
      return;
    }
    if (req.url === '/to-blocked') {
      res.writeHead(302, { location: `http://blocked.invalid:${server.port}/secret` });
      res.end();
      return;
    }
    if (req.url === '/to-broken') {
      res.writeHead(302, { location: `http://broken.invalid:${server.port}/secret` });
      res.end();
      return;
    }
    if (req.url === '/next') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>ok</html>'); return; }
    if (req.url === '/secret') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('SECRET'); return; }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  const config = testConfig({ SEARCH_TUN_PROXY: 'http://127.0.0.1:17890' });
  const resolved = [];
  const fakeLookup = async () => [{ address: '198.18.0.8', family: 4 }];
  const transport = createTransport({
    config,
    resolveTarget: async (url, options) => {
      const target = await resolveTargetForConfig(url.href, options, {
        config,
        lookup: fakeLookup,
        queryDoh: async (hostname) => {
          resolved.push(hostname);
          if (hostname === 'blocked.invalid') return [{ address: '10.0.0.1', family: 4 }];
          if (hostname === 'broken.invalid') throw new Error('proxy down');
          return [{ address: '150.171.28.10', family: 4 }];
        },
      });
      // 离线测试把已验证的公网 IP 映射到本机 fixture 服务；fake-IP→DoH→校验链完整执行
      assert.equal(target.resolvedVia, 'tun-doh');
      return { address: '127.0.0.1', family: 4 };
    },
  });

  const ok = await transport.request(`http://first.invalid:${server.port}/hop`, {
    allowedContentTypes: ['text/html'],
  });
  assert.equal(ok.body.toString('utf8'), '<html>ok</html>');
  assert.equal(ok.finalUrl, `http://second.invalid:${server.port}/next`);
  assert.deepEqual(resolved, ['first.invalid', 'second.invalid']);
  assert.deepEqual(hits, ['/hop', '/next']);

  const before = hits.length;
  await assert.rejects(
    () => transport.request(`http://first.invalid:${server.port}/to-blocked`, {
      allowedContentTypes: ['text/html'],
    }),
    (error) => error.code === 'BLOCKED_ADDRESS' && /blocked\.invalid/.test(error.message),
  );
  assert.deepEqual(resolved.slice(-1), ['blocked.invalid']);
  // 首跳正常请求（/to-blocked）后，重定向目标在连接前被拒绝，/secret 从未被访问
  assert.deepEqual(hits.slice(before), ['/to-blocked']);
  const beforeBroken = hits.length;

  await assert.rejects(
    () => transport.request(`http://first.invalid:${server.port}/to-broken`, {
      allowedContentTypes: ['text/html'],
    }),
    (error) => error.code === 'TUN_FAKEIP_UNRESOLVED' && /broken\.invalid/.test(error.message),
  );
  assert.deepEqual(resolved.slice(-1), ['broken.invalid']);
  assert.deepEqual(hits.slice(beforeBroken), ['/to-broken']);
  assert.equal(hits.includes('/secret'), false);

  // fake-IP 但未配置代理：传输层在连接前拒绝，且不触发 DoH
  let dohCalled = false;
  const noProxyConfig = testConfig();
  const noProxyTransport = createTransport({
    config: noProxyConfig,
    resolveTarget: (url, options) => resolveTargetForConfig(url.href, options, {
      config: noProxyConfig,
      lookup: fakeLookup,
      queryDoh: async () => { dohCalled = true; return [{ address: '150.171.28.10', family: 4 }]; },
    }),
  });
  await assert.rejects(
    () => noProxyTransport.request(`http://first.invalid:${server.port}/start`, {
      allowedContentTypes: ['text/html'],
    }),
    (error) => error.code === 'TUN_FAKEIP_UNRESOLVED' && /SEARCH_TUN_PROXY/.test(error.message),
  );
  assert.equal(dohCalled, false);
  assert.deepEqual(hits.slice(beforeBroken), ['/to-broken']);
  assert.equal(hits.includes('/start'), false);
});
