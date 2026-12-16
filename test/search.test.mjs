// 内网地址判定、URL 白名单与真实 MCP 子进程协议。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivateAddress, assertPublicUrl } from '../server.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');

test('isPrivateAddress：回环、私网、链路本地、IPv6 私有与映射地址都算私有', () => {
  for (const address of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1',
    '169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2001:4860:4860::8888']) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('assertPublicUrl：拒绝非 http(s)、带凭据与内网/本机字面地址', async () => {
  const bad = [
    ['not a url', /URL 不合法/],
    ['file:///C:/Windows/win.ini', /只允许 http 或 https/],
    ['ftp://example.com/a', /只允许 http 或 https/],
    ['http://user:pass@example.com/', /不要带用户名或密码/],
    ['http://127.0.0.1:8790/api/state', /拒绝访问内网或本机地址/],
    ['http://10.0.0.1/', /拒绝访问内网或本机地址/],
    ['http://172.16.1.1/', /拒绝访问内网或本机地址/],
    ['http://192.168.1.1/', /拒绝访问内网或本机地址/],
    ['http://169.254.169.254/latest/meta-data', /拒绝访问内网或本机地址/],
    ['http://[::1]/', /拒绝访问内网或本机地址/],
  ];
  for (const [url, pattern] of bad) {
    await assert.rejects(() => assertPublicUrl(url), pattern, url);
  }
});

test('MCP：initialize、tools/list 与失败调用走真实子进程', async () => {
  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let id = 0;
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); reject(new Error('超时：' + method)); }, 8000);
    pending.set(current, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: current, method, params })}\n`);
  });
  try {
    const init = await request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'search');
    const list = await request('tools/list', {});
    assert.deepEqual(list.result.tools.map((tool) => tool.name).sort(), ['fetch', 'search']);

    const badFetch = await request('tools/call', { name: 'fetch', arguments: { url: 'file:///etc/passwd' } });
    assert.equal(badFetch.result.isError, true);
    assert.match(badFetch.result.content[0].text, /FETCH_BAD_URL/);

    const emptySearch = await request('tools/call', { name: 'search', arguments: { query: '   ' } });
    assert.equal(emptySearch.result.isError, true);
    assert.match(emptySearch.result.content[0].text, /SEARCH_NO_QUERY/);

    const unknown = await request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknown.result.isError, true);
    assert.match(unknown.result.content[0].text, /UNKNOWN_TOOL/);
  } finally {
    rl.close();
    try { child.stdin.end(); } catch { /* 已退出 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    if (child.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }
  }
});
