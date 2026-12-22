// 结果融合：跨 Provider 去重、加权 RRF、共识与词法加分、排序与截断。
import { canonicalKey, cleanText } from './normalize.mjs';

const RRF_K = 60;
const W_LEXICAL = 0.3;
const W_CONSENSUS = 0.1;
const W_RECENCY = 0.05;
const DAY_MS = 86400000;
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const LATIN_RUN = /[0-9a-z]+/g;

/** 查询切词：拉丁按词（长度 >= 2），中文按 2-gram；只用于词法覆盖率，不参与请求。 */
export function queryTokens(query) {
  const text = String(query ?? '').toLowerCase();
  const tokens = new Set();
  for (const match of text.matchAll(LATIN_RUN)) {
    if (match[0].length >= 2) tokens.add(match[0]);
  }
  for (const match of text.matchAll(CJK_RUN)) {
    const chars = [...match[0]];
    if (chars.length === 1) {
      tokens.add(chars[0]);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i += 1) tokens.add(chars[i] + chars[i + 1]);
  }
  return [...tokens];
}

function haystackOf(entry) {
  return `${entry.title}\n${entry.snippet}\n${entry.url}`.toLowerCase();
}

/** 词法覆盖率：query 的 token 在标题/摘要/URL 里出现的比例，0～1。 */
export function lexicalCoverage(query, entry) {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return 0;
  const hay = haystackOf(entry);
  let hits = 0;
  for (const token of tokens) {
    if (hay.includes(token)) hits += 1;
  }
  return hits / tokens.length;
}

/** 时效分：30 天内满分，之后线性衰减到 1 年为零；无合法日期为 0。 */
export function recencyFactor(publishedAt, now = Date.now()) {
  if (typeof publishedAt !== 'string' || publishedAt.trim() === '') return 0;
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time)) return 0;
  const days = (now - time) / DAY_MS;
  if (!Number.isFinite(days)) return 0;
  if (days <= 30) return 1;
  if (days >= 365) return 0;
  return (365 - days) / 335;
}

function compareEntries(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.engines.length !== a.engines.length) return b.engines.length - a.engines.length;
  if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
  return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
}

/**
 * 融合多 Provider 的结果。
 * collected: [{ id, weight, results }]，results 为各 Provider 已规范化的结果数组。
 * 返回 { results, provider }；provider 是贡献分最高的引擎 id（无结果时为空字符串）。
 */
export function fuse(collected, { count = 8, query = '', now = Date.now() } = {}) {
  const groups = new Map();
  const order = [];

  for (const source of Array.isArray(collected) ? collected : []) {
    const id = String(source?.id ?? '');
    if (id === '') continue;
    const weight = Number.isFinite(source?.weight) && source.weight > 0 ? source.weight : 1;
    const results = Array.isArray(source?.results) ? source.results : [];
    results.forEach((item, index) => {
      if (!item || typeof item.url !== 'string') return;
      const key = canonicalKey(item.url);
      if (key === '') return;
      const rank = Number.isSafeInteger(item.rank) && item.rank > 0 ? item.rank : index + 1;
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          key,
          url: item.url,
          title: cleanText(item.title),
          snippet: cleanText(item.snippet ?? ''),
          publishedAt: null,
          content: '',
          engines: [],
          contributions: [],
          bestRank: rank,
        };
        groups.set(key, entry);
        order.push(key);
      }
      // 同一 Provider 的重复 URL 只计一次分，避免自相加
      const duplicated = entry.contributions.some((item2) => item2.id === id);
      if (!duplicated) {
        entry.contributions.push({ id, rank, weight, rrf: weight / (RRF_K + rank) });
      }
      if (!entry.engines.includes(id)) entry.engines.push(id);
      if (entry.bestRank > rank) entry.bestRank = rank;
      if (entry.url.startsWith('http:') && item.url.startsWith('https:')) entry.url = item.url;
      if ((item.title ?? '').length > entry.title.length) entry.title = cleanText(item.title);
      if ((item.snippet ?? '').length > entry.snippet.length) entry.snippet = cleanText(item.snippet ?? '');
      if (entry.publishedAt === null && typeof item.publishedAt === 'string' && item.publishedAt.trim() !== '') {
        entry.publishedAt = item.publishedAt.trim();
      }
      if (typeof item.content === 'string' && item.content.length > entry.content.length) entry.content = item.content;
    });
  }

  const scored = order.map((key) => {
    const entry = groups.get(key);
    const rrf = entry.contributions.reduce((sum, item) => sum + item.rrf, 0);
    const lexical = W_LEXICAL * lexicalCoverage(query, entry);
    const consensus = W_CONSENSUS * Math.max(0, entry.engines.length - 1);
    const recency = W_RECENCY * recencyFactor(entry.publishedAt, now);
    return { ...entry, score: rrf + lexical + consensus + recency, breakdown: { rrf, lexical, consensus, recency } };
  });
  scored.sort(compareEntries);
  const limited = scored.slice(0, Math.max(1, count));

  const contribution = new Map();
  for (const entry of limited) {
    for (const item of entry.contributions) {
      contribution.set(item.id, (contribution.get(item.id) ?? 0) + item.rrf);
    }
  }
  let provider = '';
  let best = -1;
  for (const [id, value] of contribution.entries()) {
    if (value > best) {
      best = value;
      provider = id;
    }
  }

  const results = limited.map((entry, index) => ({
    title: entry.title || '(无标题)',
    url: entry.url,
    snippet: entry.snippet,
    publishedAt: entry.publishedAt,
    rank: index + 1,
    engines: [...entry.engines],
    score: Math.round(entry.score * 1e6) / 1e6,
    scoreBreakdown: {
      rrf: Math.round(entry.breakdown.rrf * 1e6) / 1e6,
      lexical: Math.round(entry.breakdown.lexical * 1e6) / 1e6,
      consensus: Math.round(entry.breakdown.consensus * 1e6) / 1e6,
      recency: Math.round(entry.breakdown.recency * 1e6) / 1e6,
    },
    ...(entry.content !== '' ? { content: entry.content } : {}),
  }));

  return { results, provider };
}
