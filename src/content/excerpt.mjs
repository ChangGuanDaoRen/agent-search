// 摘录定位：在完整提取文本里找 query 命中最密集的窗口，返回可复现的字符区间。
import { queryTokens } from './tokens.mjs';

const MAX_POSITIONS = 2000;

/**
 * 返回最多 max 个互不重叠的窗口，按 start 升序。
 * start/end 是该页完整提取文本的 UTF-16 下标（JS String#slice 直接可用），
 * 不是原始 HTML 偏移：正文提取已剥掉标签与噪声，偏移对不上原始 HTML。
 */
export function locateExcerpts(text, query, { window = 320, max = 3 } = {}) {
  const source = String(text ?? '');
  const size = Math.max(1, Number(window) || 320);
  const limit = Math.max(0, Number(max) || 0);
  if (source === '' || limit === 0) return [];
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];

  const lower = source.toLowerCase();
  const positions = [];
  for (const token of tokens) {
    let from = 0;
    while (positions.length < MAX_POSITIONS) {
      const at = lower.indexOf(token, from);
      if (at === -1) break;
      positions.push(at);
      from = at + token.length;
    }
  }
  if (positions.length === 0) return [];
  positions.sort((a, b) => a - b);

  const half = Math.floor(size / 2);
  const candidates = [];
  for (const at of positions) {
    const start = Math.max(0, at - half);
    const end = Math.min(source.length, start + size);
    candidates.push({ start, end });
  }
  for (const candidate of candidates) {
    let hits = 0;
    for (const at of positions) {
      if (at >= candidate.start && at < candidate.end) hits += 1;
    }
    candidate.hits = hits;
  }
  candidates.sort((a, b) => (b.hits - a.hits) || (a.start - b.start));

  const picked = [];
  for (const candidate of candidates) {
    if (picked.length >= limit) break;
    if (picked.some((item) => candidate.start < item.end && item.start < candidate.end)) continue;
    picked.push(candidate);
  }
  picked.sort((a, b) => a.start - b.start);
  return picked.map((item) => ({
    text: source.slice(item.start, item.end),
    start: item.start,
    end: item.end,
    hits: item.hits,
  }));
}
