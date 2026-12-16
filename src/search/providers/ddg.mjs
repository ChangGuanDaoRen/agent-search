// DuckDuckGo HTML 与 Lite 搜索结果 Provider。
import { AppError } from '../../errors.mjs';
import { decodeBuffer } from '../../network/body.mjs';
import { decodeHtmlEntities, stripTags } from '../../content/html.mjs';
import { normalizeSearchResults } from '../normalize.mjs';

const HTML_TYPES = ['text/html', 'application/xhtml+xml'];

function unwrapDdgUrl(href) {
  let url = decodeHtmlEntities(href).trim();
  if (url.startsWith('//')) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    if (/(^|\.)duckduckgo\.com$/i.test(parsed.hostname) && parsed.pathname.includes('/l/')) {
      const target = parsed.searchParams.get('uddg');
      // URLSearchParams 已经解码一次；不能再次 decodeURIComponent，否则双重解码
      if (target) return target;
    }
  } catch { /* 交给 normalize 判断 */ }
  return url;
}

function extractAnchorsByClass(html, className) {
  const pattern = new RegExp(`<a\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'gi');
  const out = [];
  let match;
  while ((match = pattern.exec(html))) {
    const tag = match[0];
    const href = tag.match(/href\s*=\s*"([^"]*)"/i) ?? tag.match(/href\s*=\s*'([^']*)'/i);
    const start = pattern.lastIndex;
    const end = html.indexOf('</a>', start);
    if (end < 0) continue;
    out.push({ href: href ? href[1] : '', text: stripTags(html.slice(start, end)) });
    pattern.lastIndex = end + 4;
  }
  return out;
}

function extractElementsByClass(html, className) {
  const pattern = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi');
  const out = [];
  let match;
  while ((match = pattern.exec(html))) {
    out.push(stripTags(match[2]));
  }
  return out;
}

export function parseDdgHtml(html) {
  const titles = extractAnchorsByClass(String(html ?? ''), 'result__a');
  const snippets = extractElementsByClass(String(html ?? ''), 'result__snippet');
  const out = [];
  for (let index = 0; index < titles.length; index += 1) {
    const url = unwrapDdgUrl(titles[index].href);
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({
      title: titles[index].text || '(无标题)',
      url,
      snippet: snippets[index] ?? '',
      publishedAt: null,
    });
  }
  return out;
}

export function parseDdgLiteHtml(html) {
  const titles = extractAnchorsByClass(String(html ?? ''), 'result-link');
  const snippets = extractElementsByClass(String(html ?? ''), 'result-snippet');
  const out = [];
  for (let index = 0; index < titles.length; index += 1) {
    const url = unwrapDdgUrl(titles[index].href);
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({
      title: titles[index].text || '(无标题)',
      url,
      snippet: snippets[index] ?? '',
      publishedAt: null,
    });
  }
  return out;
}

function buildDdgUrl(id, query, options) {
  const base = id === 'ddg-lite'
    ? 'https://lite.duckduckgo.com/lite/'
    : 'https://html.duckduckgo.com/html/';
  const params = new URLSearchParams({ q: query });
  if (options.country || options.searchLang) {
    const region = options.country ? options.country.toLowerCase() : 'wt';
    const lang = options.searchLang ? options.searchLang.split('-')[0].toLowerCase() : 'en';
    params.set('kl', `${region}-${lang}`);
  }
  if (options.freshness) {
    const map = { day: 'd', week: 'w', month: 'm', year: 'y' };
    params.set('df', map[options.freshness]);
  }
  return `${base}?${params.toString()}`;
}

export function createDdgProvider(id = 'ddg') {
  const lite = id === 'ddg-lite';
  return {
    id,
    kind: 'free',
    supports: { country: true, searchLang: true, freshness: true },
    async search(query, options, ctx) {
      const url = buildDdgUrl(id, query, options);
      const response = await ctx.transport.request(url, {
        maxBytes: ctx.config.maxSearchResponseBytes,
        allowedContentTypes: HTML_TYPES,
        allowMissingContentType: true,
        headers: { accept: 'text/html,application/xhtml+xml' },
        limiterKey: id,
        signal: ctx.signal,
      });
      const html = decodeBuffer(response.body, response.contentType);
      const raw = lite ? parseDdgLiteHtml(html) : parseDdgHtml(html);
      if (raw.length === 0) {
        const lower = html.toLowerCase();
        if (/anomaly|captcha|challenge|verify you are human|人机验证|验证码/.test(lower)) {
          throw new AppError('PROVIDER_BLOCKED', `${id} 返回了验证码或反爬页面`, { provider: id, status: response.statusCode });
        }
        if (/no-results|no results|未找到相关结果|没有找到/.test(lower)) {
          return { provider: id, results: [], recognizedEmpty: true, ignoredParams: [] };
        }
        throw new AppError('PROVIDER_PARSE_FAILED', `${id} 页面结构无法识别（可能改版或返回了非结果页）`, { provider: id });
      }
      const results = normalizeSearchResults(raw, { count: options.count, baseUrl: url });
      if (results.length === 0) {
        throw new AppError('PROVIDER_PARSE_FAILED', `${id} 结果中没有合法 http/https URL`, { provider: id });
      }
      return { provider: id, results, ignoredParams: [] };
    },
  };
}
