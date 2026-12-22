// 搜索结果统一规范化：URL 校验/去重、标题摘要清洗、排名与 publishedAt 保留。
export function cleanText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeResultUrl(raw, baseUrl) {
  const value = cleanText(raw);
  if (value === '') return null;
  let parsed;
  try {
    parsed = new URL(value, baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (!parsed.hostname) return null;
  // 去掉片段，作为去重与展示用的规范 URL
  parsed.hash = '';
  return parsed.toString();
}

// 只做「确定等价」的变换：协议不分 http/https、去 www.、去追踪参数、去尾斜杠、去锚点。
// 不能按内容猜，否则会把不同页面合并成一条。
const TRACKING_PARAMS = new Set([
  'spm', 'from', 'ref', 'referrer', 'fbclid', 'gclid', 'msclkid', 'yclid',
  'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'igshid', 'share_token',
]);

function isTrackingParam(name) {
  const key = String(name ?? '').toLowerCase();
  return key.startsWith('utm_') || TRACKING_PARAMS.has(key);
}

/** 去重键：无协议、无 www、无追踪参数、无尾斜杠、参数排序。输出用的 URL 不经过它改写。 */
export function canonicalKey(rawUrl) {
  const value = cleanText(rawUrl);
  if (value === '') return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username !== '' || parsed.password !== '') return '';
  if (!parsed.hostname) return '';
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('www.')) host = host.slice(4);
  const pairs = [...parsed.searchParams.entries()]
    .filter(([key]) => !isTrackingParam(key))
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0)) : (a[0] < b[0] ? -1 : 1)));
  let search = '';
  if (pairs.length > 0) {
    const params = new URLSearchParams();
    for (const [key, val] of pairs) params.append(key, val);
    search = `?${params.toString()}`;
  }
  let pathname = parsed.pathname === '' ? '/' : parsed.pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  const port = parsed.port === '' ? '' : `:${parsed.port}`;
  return `${host}${port}${pathname}${search}`;
}

export function normalizeSearchResults(rawResults, { count = 8, baseUrl = undefined } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(rawResults) ? rawResults : []) {
    if (!item || typeof item !== 'object') continue;
    const url = normalizeResultUrl(item.url, baseUrl);
    if (!url) continue;
    const key = canonicalKey(url) || url;
    if (seen.has(key)) continue;
    seen.add(key);
    const title = cleanText(item.title) || '(无标题)';
    const snippet = cleanText(item.snippet ?? '');
    const publishedAt = typeof item.publishedAt === 'string' && item.publishedAt.trim() !== ''
      ? item.publishedAt.trim()
      : null;
    const result = {
      title,
      url,
      snippet,
      publishedAt,
      rank: out.length + 1,
    };
    if (typeof item.content === 'string' && item.content !== '') result.content = item.content;
    out.push(result);
    if (out.length >= count) break;
  }
  return out;
}
