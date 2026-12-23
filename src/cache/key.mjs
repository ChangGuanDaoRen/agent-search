// 缓存键：URL 用 canonicalKey 归一后哈希；查询用参与结果的参数集合哈希。
import crypto from 'node:crypto';
import { canonicalKey } from '../search/normalize.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** URL 缓存键：与跨源去重同一口径，避免同一页面存多份。 */
export function urlKey(rawUrl) {
  const canonical = canonicalKey(rawUrl) || String(rawUrl ?? '').trim();
  return sha256(canonical);
}

const QUERY_KEY_FIELDS = [
  'query', 'queries', 'count', 'provider', 'country', 'searchLang', 'freshness',
  'depth', 'read', 'includeDomains', 'excludeDomains', 'exactMatch',
];

/** 查询缓存键：只包含会影响结果的字段，字段顺序固定。 */
export function queryKey(options = {}) {
  const payload = {};
  for (const field of QUERY_KEY_FIELDS) {
    const value = options[field];
    if (value === undefined || value === null || value === '') continue;
    payload[field] = Array.isArray(value) ? [...value] : value;
  }
  return sha256(JSON.stringify(payload));
}
