// 传输层默认解析器：正常公网 DNS 走原策略；仅 TUN fake-IP 时用固定 DoH 取真实 IP 再校验固定。
import { AppError, isAbortError } from '../errors.mjs';
import { resolvePublicTarget, validateResolvedRecords } from './policy.mjs';
import { queryTunDoh } from './tun-doh.mjs';

export async function resolveTargetForConfig(rawUrl, options = {}, {
  config,
  lookup = undefined,
  queryDoh = queryTunDoh,
} = {}) {
  if (!config) throw new AppError('INTERNAL_ERROR', 'resolveTargetForConfig 需要 config');
  const target = await resolvePublicTarget(rawUrl, {
    ...options,
    lookup,
    allowFakeIp: true,
  });
  if (!target.fakeIp) return target;
  if (!config.tunProxyUrl) {
    throw new AppError(
      'TUN_FAKEIP_UNRESOLVED',
      `域名 ${target.hostname} 解析到 TUN fake-IP（${target.address}），未配置 SEARCH_TUN_PROXY；`
        + '请启动本地代理并设置 SEARCH_TUN_PROXY=http://127.0.0.1:17890，不会直接连接假地址',
      { details: { hostname: target.hostname, proxyConfigured: false } },
    );
  }
  let records;
  try {
    records = await queryDoh(target.hostname, {
      proxyUrl: config.tunProxyUrl,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    if (isAbortError(error, options.signal) || error?.code === 'ABORTED') {
      throw new AppError('ABORTED', '请求已取消');
    }
    throw new AppError(
      'TUN_FAKEIP_UNRESOLVED',
      `域名 ${target.hostname} 解析到 TUN fake-IP，但通过本地代理查询真实 DNS 失败：`
        + `${error?.message || error?.code || 'unknown'}；不会连接假地址或把目标交给代理`,
      { cause: error, details: { hostname: target.hostname, proxyConfigured: true } },
    );
  }
  const { list } = validateResolvedRecords(records, {
    hostname: target.hostname,
    allowFakeIp: false,
  });
  const chosen = list.find((item) => item.family === 4) ?? list[0];
  return {
    ...target,
    address: chosen.address,
    family: chosen.family,
    all: list,
    fakeIp: false,
    resolvedVia: 'tun-doh',
  };
}
