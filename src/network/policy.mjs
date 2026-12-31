// 网络访问安全策略：URL 语法、IANA 非全球可路由地址段、DNS 全量校验与目标地址固定。
import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError, isAbortError } from '../errors.mjs';

const IPV4_BLOCKED = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

export const FAKEIP_V4_CIDR = '198.18.0.0/15';
export const FAKEIP_V6_CIDR = '2001:2::/48';

const IPV6_BLOCKED = [
  '::/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
  '5f00::/16',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
  'ff00::/8',
];

function parseIPv4Bytes(address) {
  if (typeof address !== 'string') return null;
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    if (!/^(0|[1-9]\d{0,2})$/.test(parts[i])) return null;
    const value = Number(parts[i]);
    if (value < 0 || value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

function parseIPv6Bytes(raw) {
  let address = String(raw ?? '').trim().toLowerCase();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  if (address === '' || address.includes('%')) return null;
  if (!address.includes(':')) return null;

  // 末尾 IPv4 点分形式（如 ::ffff:192.0.2.1）先折算成两个 16 位分组
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4Bytes(tail);
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  if (left.length + right.length > 8) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i];
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function bytesToBigInt(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

const cidrCache = new Map();
function parseCidr(cidr, family) {
  const key = `${family}:${cidr}`;
  if (cidrCache.has(key)) return cidrCache.get(key);
  const [base, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  const totalBits = family === 4 ? 32 : 128;
  const bytes = family === 4 ? parseIPv4Bytes(base) : parseIPv6Bytes(base);
  if (!bytes || !Number.isInteger(bits) || bits < 0 || bits > totalBits) {
    throw new Error(`内部错误：非法 CIDR ${cidr}`);
  }
  const entry = { base: bytesToBigInt(bytes), bits, totalBits };
  cidrCache.set(key, entry);
  return entry;
}

function inCidr(value, cidr, family) {
  const { base, bits, totalBits } = parseCidr(cidr, family);
  const shift = BigInt(totalBits - bits);
  return (value >> shift) === (base >> shift);
}

function checkIPv4Bytes(bytes) {
  const value = bytesToBigInt(bytes);
  for (const cidr of IPV4_BLOCKED) {
    if (inCidr(value, cidr, 4)) return { public: false, family: 4, reason: `IPv4 ${cidr}` };
  }
  return { public: true, family: 4, reason: 'global' };
}

function first16Prefix(bytes, prefixBytes) {
  for (let i = 0; i < prefixBytes.length; i += 1) {
    if (bytes[i] !== prefixBytes[i]) return false;
  }
  return true;
}

function embeddedIPv4(bytes, offset) {
  return new Uint8Array([bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]]);
}

/** 按 IANA 特殊地址登记表判断一个 IP 字面量是否全球可路由。 */
export function classifyAddress(address) {
  const text = String(address ?? '').trim();
  const family = net.isIP(text);
  if (family === 4) {
    const bytes = parseIPv4Bytes(text);
    if (!bytes) return { public: false, family: 4, reason: 'invalid_ipv4' };
    return checkIPv4Bytes(bytes);
  }
  if (family === 6) {
    const bytes = parseIPv6Bytes(text);
    if (!bytes) return { public: false, family: 6, reason: 'invalid_ipv6' };
    const value = bytesToBigInt(bytes);
    // IPv4-mapped IPv6（::ffff:0:0/96）：IANA 登记为 Globally Reachable=False，整段拒绝。
    // 不再按内嵌 IPv4 是否公网放行，避免 ::ffff:8.8.8.8 一类地址绕过策略。
    const mappedPrefix = new Uint8Array(12);
    mappedPrefix[10] = 0xff;
    mappedPrefix[11] = 0xff;
    if (first16Prefix(bytes, mappedPrefix)) {
      return { public: false, family: 6, reason: 'IPv4-mapped IPv6 ::ffff:0:0/96（Globally Reachable=False）' };
    }
    // NAT64 well-known prefix 64:ff9b::/96：也按内嵌 IPv4 判断，防止借 NAT64 绕回内网
    const nat64Prefix = parseIPv6Bytes('64:ff9b::');
    if (first16Prefix(bytes, nat64Prefix.slice(0, 12))) {
      const v4 = checkIPv4Bytes(embeddedIPv4(bytes, 12));
      return {
        public: v4.public,
        family: 6,
        reason: v4.public ? 'nat64-global' : `nat64 ${v4.reason}`,
      };
    }
    for (const cidr of IPV6_BLOCKED) {
      if (inCidr(value, cidr, 6)) return { public: false, family: 6, reason: `IPv6 ${cidr}` };
    }
    // 其余只允许 2000::/3 全球单播；不在该范围内的一律拒绝
    if (!inCidr(value, '2000::/3', 6)) {
      return { public: false, family: 6, reason: 'IPv6 非全球单播' };
    }
    return { public: true, family: 6, reason: 'global' };
  }
  return { public: false, family: 0, reason: 'not_an_ip' };
}

/** 仅用于识别 TUN 的 fake-IP；普通请求仍必须把该地址当作非公网地址拒绝。 */
export function isFakeIpAddress(address) {
  const text = String(address ?? '').trim();
  const family = net.isIP(text);
  if (family === 4) {
    const bytes = parseIPv4Bytes(text);
    return Boolean(bytes) && inCidr(bytesToBigInt(bytes), FAKEIP_V4_CIDR, 4);
  }
  if (family === 6) {
    const bytes = parseIPv6Bytes(text);
    return Boolean(bytes) && inCidr(bytesToBigInt(bytes), FAKEIP_V6_CIDR, 6);
  }
  return false;
}

/** 校验一组 DNS 记录：只允许全部公网，或显式允许时全部为 TUN fake-IP。 */
export function validateResolvedRecords(records, { hostname = '目标域名', allowFakeIp = false } = {}) {
  const list = (Array.isArray(records) ? records : [records])
    .filter((item) => item && typeof item.address === 'string' && item.address.trim() !== '')
    .map((item) => ({
      address: item.address.trim(),
      family: Number(item.family) || net.isIP(item.address.trim()),
    }));
  if (list.length === 0) {
    throw new AppError('DNS_LOOKUP_FAILED', `域名解析结果为空：${hostname}`);
  }
  let fakeCount = 0;
  for (const record of list) {
    if (net.isIP(record.address) === 0) {
      throw new AppError('DNS_LOOKUP_FAILED', `域名解析结果不是合法 IP：${hostname}`);
    }
    const verdict = classifyAddress(record.address);
    if (verdict.public) continue;
    if (allowFakeIp && isFakeIpAddress(record.address)) {
      fakeCount += 1;
      continue;
    }
    throw new AppError('BLOCKED_ADDRESS', `拒绝访问：${hostname} 解析到非公网地址 ${record.address}（${verdict.reason}）`);
  }
  if (fakeCount > 0 && fakeCount !== list.length) {
    throw new AppError('BLOCKED_ADDRESS', `拒绝访问：${hostname} 解析结果混合了 fake-IP 与真实地址`);
  }
  return { list, fakeIp: fakeCount > 0 };
}

export function isPublicAddress(address) {
  return classifyAddress(address).public;
}

/** 兼容旧导出：非 IP 字面量仍返回 false。 */
export function isPrivateAddress(address) {
  const text = String(address ?? '').trim().replace(/^\[|\]$/g, '');
  if (net.isIP(text) === 0) return false;
  return !classifyAddress(text).public;
}

export function bareHostname(url) {
  const host = String(url?.hostname ?? '');
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** 校验 URL 语法：只允许 http/https、无凭据、没有控制字符且长度受限。 */
export function validateHttpUrl(raw, { maxUrlLength = 4096 } = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new AppError('URL_INVALID', 'URL 不能为空', { details: { input: String(raw ?? '').slice(0, 80) } });
  }
  const input = raw.trim();
  if (input.length > maxUrlLength) throw new AppError('URL_TOO_LONG', `URL 超过长度上限 ${maxUrlLength}`);
  if (/[\u0000-\u001f\u007f]/.test(input)) throw new AppError('URL_INVALID', 'URL 含控制字符');
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new AppError('URL_INVALID', 'URL 不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError('UNSUPPORTED_PROTOCOL', `只允许 http 或 https：${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new AppError('URL_CREDENTIALS_REJECTED', 'URL 里不要带用户名或密码');
  }
  if (!parsed.hostname) throw new AppError('URL_INVALID', 'URL 缺少主机名');
  if (parsed.hostname.includes('%')) throw new AppError('URL_INVALID', '主机名含非法百分号转义');
  return parsed;
}

function withTimeoutAndAbort(promiseFactory, { signal, timeoutMs, timeoutCode, timeoutMessage }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, new AppError('ABORTED', '请求已取消'));
    const timer = setTimeout(
      () => finish(reject, new AppError(timeoutCode, timeoutMessage)),
      timeoutMs,
    );
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve()
      .then(promiseFactory)
      .then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

/**
 * 解析 URL 并验证所有 DNS 记录都在公网；返回固定的连接目标（address/family）。
 * 任一解析结果不安全就整体拒绝，不只挑一个可用地址。
 */
export async function resolvePublicTarget(rawUrl, {
  lookup = (host, options) => dns.lookup(host, options),
  signal = undefined,
  timeoutMs = 6000,
  maxUrlLength = 4096,
  allowFakeIp = false,
} = {}) {
  const url = rawUrl instanceof URL ? rawUrl : validateHttpUrl(rawUrl, { maxUrlLength });
  const hostname = bareHostname(url);
  const literalFamily = net.isIP(hostname);
  if (literalFamily !== 0) {
    const result = classifyAddress(hostname);
    if (!result.public) {
      throw new AppError('BLOCKED_ADDRESS', `拒绝访问非公网地址：${hostname}（${result.reason}）`);
    }
    return {
      url, hostname, address: hostname, family: literalFamily,
      all: [{ address: hostname, family: literalFamily }], fakeIp: false,
    };
  }

  let records;
  try {
    records = await withTimeoutAndAbort(
      () => lookup(hostname, { all: true, verbatim: true }),
      {
        signal,
        timeoutMs,
        timeoutCode: 'DNS_TIMEOUT',
        timeoutMessage: `域名解析超时：${hostname}`,
      },
    );
  } catch (error) {
    if (isAbortError(error, signal)) throw new AppError('ABORTED', '请求已取消');
    if (error instanceof AppError) throw error;
    throw new AppError('DNS_LOOKUP_FAILED', `域名解析失败：${hostname}（${error?.code ?? error?.message ?? 'unknown'}）`);
  }
  const { list, fakeIp } = validateResolvedRecords(records, { hostname, allowFakeIp });
  // 优先使用 IPv4，保证选择确定且避免不必要的 IPv6 兼容问题
  const chosen = list.find((item) => item.family === 4) ?? list[0];
  return { url, hostname, address: chosen.address, family: chosen.family, all: list, fakeIp };
}

/** 兼容旧导出：校验 URL 并解析 DNS，拒绝内网/本机；返回 URL 对象。 */
export async function assertPublicUrl(raw, options = {}) {
  const target = await resolvePublicTarget(raw, options);
  return target.url;
}
