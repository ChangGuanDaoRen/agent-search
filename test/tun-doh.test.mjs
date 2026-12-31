// 固定 DoH 引导：回环 CONNECT 隧道、TLS 证书校验、响应上限与 A/AAAA 解析（全部本地 fixture）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { FIXTURES } from '../scripts/test-helpers.mjs';
import { parseDohRecords, queryTunDoh } from '../src/network/tun-doh.mjs';

const KEY = fs.readFileSync(path.join(FIXTURES, 'localhost-key.pem'));
const CERT = fs.readFileSync(path.join(FIXTURES, 'localhost-cert.pem'));

async function startDoh(handler) {
  const server = https.createServer({ key: KEY, cert: CERT }, handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startConnectProxy(upstreamPort) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    seen.push(req.url);
    const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(clientSocket);
    sockets.add(upstream);
    const drop = () => { clientSocket.destroy(); upstream.destroy(); };
    upstream.on('close', () => sockets.delete(upstream));
    clientSocket.on('close', () => sockets.delete(clientSocket));
    upstream.on('error', drop);
    clientSocket.on('error', drop);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('parseDohRecords：只取指定类型，忽略 CNAME 并去重', () => {
  const body = JSON.stringify({
    Status: 0,
    Answer: [
      { name: 'cn.bing.com.', type: 5, data: 'cnbing-cn.bing.com.trafficmanager.net.' },
      { name: 'x.', type: 1, data: '150.171.28.10' },
      { name: 'x.', type: 1, data: '150.171.28.10' },
      { name: 'x.', type: 28, data: '2606:4700::1' },
    ],
  });
  assert.deepEqual(parseDohRecords(body, { hostname: 'cn.bing.com', type: 'A' }), [
    { address: '150.171.28.10', family: 4 },
  ]);
  assert.deepEqual(parseDohRecords(body, { hostname: 'cn.bing.com', type: 'AAAA' }), [
    { address: '2606:4700::1', family: 6 },
  ]);
  assert.throws(
    () => parseDohRecords(JSON.stringify({ Status: 3 }), { hostname: 'cn.bing.com', type: 'A' }),
    (error) => error.code === 'DNS_LOOKUP_FAILED',
  );
});

test('queryTunDoh：经本地 CONNECT 代理访问 HTTPS DoH，代理只看到 DoH 主机', async (t) => {
  const queries = [];
  const doh = await startDoh((req, res) => {
    const url = new URL(req.url, 'https://localhost');
    const name = url.searchParams.get('name');
    const type = url.searchParams.get('type');
    queries.push({ name, type });
    const answers = type === 'AAAA'
      ? [{ name: `${name}.`, type: 28, data: '2606:4700::1' }]
      : [
        { name: `${name}.`, type: 5, data: 'alias.example.' },
        { name: 'alias.example.', type: 1, data: '150.171.28.10' },
      ];
    res.writeHead(200, { 'content-type': 'application/dns-json' });
    res.end(JSON.stringify({ Status: 0, Answer: answers }));
  });
  const proxy = await startConnectProxy(doh.port);
  t.after(() => proxy.close());
  t.after(() => doh.close());

  const records = await queryTunDoh('cn.bing.com', {
    proxyUrl: proxy.url,
    dohUrl: `https://localhost:${doh.port}/dns-query`,
    tlsOptions: { ca: CERT },
    timeoutMs: 3000,
  });
  assert.deepEqual(records, [
    { address: '150.171.28.10', family: 4 },
    { address: '2606:4700::1', family: 6 },
  ]);
  assert.deepEqual(queries.sort((a, b) => a.type.localeCompare(b.type)), [
    { name: 'cn.bing.com', type: 'A' },
    { name: 'cn.bing.com', type: 'AAAA' },
  ]);
  assert.equal(proxy.seen.length, 2);
  for (const target of proxy.seen) {
    assert.equal(target, `localhost:${doh.port}`);
    assert.equal(target.includes('bing.com'), false);
  }
});

test('queryTunDoh：DoH 非 200 时 fail-closed', async (t) => {
  const doh = await startDoh((req, res) => {
    const url = new URL(req.url, 'https://localhost');
    if (url.searchParams.get('type') === 'A') {
      res.writeHead(500, { 'content-type': 'application/dns-json' });
      res.end('{"Status":2}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/dns-json' });
    res.end('{"Status":0,"Answer":[]}');
  });
  const proxy = await startConnectProxy(doh.port);
  t.after(() => proxy.close());
  t.after(() => doh.close());
  await assert.rejects(
    () => queryTunDoh('cn.bing.com', {
      proxyUrl: proxy.url,
      dohUrl: `https://localhost:${doh.port}/dns-query`,
      tlsOptions: { ca: CERT },
      timeoutMs: 3000,
    }),
    (error) => error.code === 'DNS_LOOKUP_FAILED' && /HTTP 500/.test(error.message),
  );
});


async function startRejectProxy(status = 502) {
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, socket) => {
    socket.end(`HTTP/1.1 ${status} Bad Gateway\r\n\r\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('queryTunDoh：响应超限、非 JSON 类型与代理拒绝 CONNECT 都 fail-closed', async (t) => {
  const oversized = await startDoh((req, res) => {
    res.writeHead(200, { 'content-type': 'application/dns-json' });
    res.end(`{"Status":0,"Answer":[]}${' '.repeat(70 * 1024)}`);
  });
  const oversizedProxy = await startConnectProxy(oversized.port);
  t.after(() => oversizedProxy.close());
  t.after(() => oversized.close());
  await assert.rejects(
    () => queryTunDoh('cn.bing.com', {
      proxyUrl: oversizedProxy.url,
      dohUrl: `https://localhost:${oversized.port}/dns-query`,
      tlsOptions: { ca: CERT },
      timeoutMs: 3000,
    }),
    (error) => error.code === 'DNS_LOOKUP_FAILED' && /超过上限/.test(error.message),
  );

  const wrongType = await startDoh((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>not json</html>');
  });
  const wrongTypeProxy = await startConnectProxy(wrongType.port);
  t.after(() => wrongTypeProxy.close());
  t.after(() => wrongType.close());
  await assert.rejects(
    () => queryTunDoh('cn.bing.com', {
      proxyUrl: wrongTypeProxy.url,
      dohUrl: `https://localhost:${wrongType.port}/dns-query`,
      tlsOptions: { ca: CERT },
      timeoutMs: 3000,
    }),
    (error) => error.code === 'DNS_LOOKUP_FAILED' && /非 JSON 类型/.test(error.message),
  );

  const rejectProxy = await startRejectProxy(502);
  t.after(() => rejectProxy.close());
  await assert.rejects(
    () => queryTunDoh('cn.bing.com', {
      proxyUrl: rejectProxy.url,
      dohUrl: 'https://localhost:4443/dns-query',
      tlsOptions: { ca: CERT },
      timeoutMs: 3000,
    }),
    (error) => error.code === 'DNS_LOOKUP_FAILED' && /拒绝 CONNECT：HTTP 502/.test(error.message),
  );
});

async function startFlakyProxy(upstreamPort, dropCount) {
  let connects = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    connects += 1;
    if (connects <= dropCount) {
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(clientSocket);
    sockets.add(upstream);
    const drop = () => { clientSocket.destroy(); upstream.destroy(); };
    upstream.on('error', drop);
    clientSocket.on('error', drop);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    connects: () => connects,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('queryTunDoh：连接被重置后在总超时内重试并成功', async (t) => {
  const doh = await startDoh((req, res) => {
    const url = new URL(req.url, 'https://localhost');
    const type = url.searchParams.get('type');
    const answers = type === 'AAAA' ? [] : [{ name: 'cn.bing.com.', type: 1, data: '150.171.28.10' }];
    res.writeHead(200, { 'content-type': 'application/dns-json' });
    res.end(JSON.stringify({ Status: 0, Answer: answers }));
  });
  // A 与 AAAA 各被重置一次后再放行
  const proxy = await startFlakyProxy(doh.port, 2);
  t.after(() => proxy.close());
  t.after(() => doh.close());

  const records = await queryTunDoh('cn.bing.com', {
    proxyUrl: proxy.url,
    dohUrl: `https://localhost:${doh.port}/dns-query`,
    tlsOptions: { ca: CERT },
    timeoutMs: 4000,
  });
  assert.deepEqual(records, [{ address: '150.171.28.10', family: 4 }]);
  assert.equal(proxy.connects(), 4);
});

async function startRoutingConnectProxy() {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    seen.push(req.url);
    const upstreamPort = Number(String(req.url).split(':').pop());
    const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(clientSocket);
    sockets.add(upstream);
    const drop = () => { clientSocket.destroy(); upstream.destroy(); };
    upstream.on('error', drop);
    clientSocket.on('error', drop);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('queryTunDoh：主固定 DoH 端点失败时切换到备用固定端点', async (t) => {
  let primaryHits = 0;
  const primary = await startDoh((req, res) => {
    primaryHits += 1;
    res.writeHead(503, { 'content-type': 'application/dns-json' });
    res.end('{"Status":2}');
  });
  const secondaryQueries = [];
  const secondary = await startDoh((req, res) => {
    const url = new URL(req.url, 'https://localhost');
    const name = url.searchParams.get('name');
    const type = url.searchParams.get('type');
    secondaryQueries.push(type);
    const answers = type === 'AAAA' ? [] : [{ name: `${name}.`, type: 1, data: '150.171.28.10' }];
    res.writeHead(200, { 'content-type': 'application/dns-json' });
    res.end(JSON.stringify({ Status: 0, Answer: answers }));
  });
  const proxy = await startRoutingConnectProxy();
  t.after(() => proxy.close());
  t.after(() => primary.close());
  t.after(() => secondary.close());

  const records = await queryTunDoh('cn.bing.com', {
    proxyUrl: proxy.url,
    dohUrls: [
      `https://localhost:${primary.port}/dns-query`,
      `https://localhost:${secondary.port}/dns-query`,
    ],
    tlsOptions: { ca: CERT },
    timeoutMs: 4000,
    maxAttempts: 3,
  });
  assert.deepEqual(records, [{ address: '150.171.28.10', family: 4 }]);
  assert.equal(primaryHits, 2);
  assert.deepEqual(secondaryQueries.sort(), ['A', 'AAAA']);
  for (const target of proxy.seen) {
    assert.ok(target === `localhost:${primary.port}` || target === `localhost:${secondary.port}`);
  }
});
