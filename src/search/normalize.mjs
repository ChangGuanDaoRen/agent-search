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

export function normalizeSearchResults(rawResults, { count = 8, baseUrl = undefined } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(rawResults) ? rawResults : []) {
    if (!item || typeof item !== 'object') continue;
    const url = normalizeResultUrl(item.url, baseUrl);
    if (!url) continue;
    if (seen.has(url)) continue;
    seen.add(url);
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
