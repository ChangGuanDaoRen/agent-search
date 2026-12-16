// Bing 搜索结果 Provider。
import { AppError } from '../../errors.mjs';
import { decodeBuffer } from '../../network/body.mjs';
import { decodeHtmlEntities, stripTags } from '../../content/html.mjs';
import { normalizeSearchResults } from '../normalize.mjs';

const HTML_TYPES = ['text/html', 'application/xhtml+xml'];

function unwrapBingUrl(href) {
  let url = decodeHtmlEntities(href).trim();
  if (url.startsWith('//')) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    if (/(^|\.)bing\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith('/ck/')) {
      const raw = parsed.searchParams.get('u');
      if (raw && raw.startsWith('a1')) {
        const base64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const decoded = Buffer.from(padded, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
  } catch { /* 交给 normalize 判断 */ }
  return url;
}

export function parseBingHtml(html) {
  const chunks = String(html ?? '').split(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1);
  const out = [];
  for (const chunk of chunks) {
    const heading = chunk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    if (!heading) continue;
    const anchor = heading[1].match(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const url = unwrapBingUrl(anchor[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    const para = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
      ?? chunk.match(/<div[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    out.push({
      title: stripTags(anchor[2]) || '(无标题)',
      url,
      snippet: para ? stripTags(para[1]) : '',
      publishedAt: null,
    });
  }
  return out;
}

export function createBingProvider() {
  return {
    id: 'bing',
    kind: 'free',
    supports: { country: true, searchLang: true, freshness: false },
    async search(query, options, ctx) {
      const params = new URLSearchParams({
        q: query,
        count: String(options.count),
        setlang: options.searchLang || 'zh-CN',
        ensearch: '0',
      });
      if (options.country) params.set('cc', options.country.toUpperCase());
      const ignoredParams = [];
      if (options.freshness) ignoredParams.push('freshness');
      const url = `https://cn.bing.com/search?${params.toString()}`;
      const response = await ctx.transport.request(url, {
        maxBytes: ctx.config.maxSearchResponseBytes,
        allowedContentTypes: HTML_TYPES,
        allowMissingContentType: true,
        headers: { accept: 'text/html,application/xhtml+xml' },
        limiterKey: 'bing',
        signal: ctx.signal,
      });
      const html = decodeBuffer(response.body, response.contentType);
      const raw = parseBingHtml(html);
      if (raw.length === 0) {
        const lower = html.toLowerCase();
        if (/captcha|verify you are human|unusual traffic|人机验证|验证码/.test(lower)) {
          throw new AppError('PROVIDER_BLOCKED', 'Bing 返回了验证码或反爬页面', { provider: 'bing', status: response.statusCode });
        }
        if (/\bb_no\b|there are no results|no results found|未找到相关结果|没有找到/.test(lower)) {
          return { provider: 'bing', results: [], recognizedEmpty: true, ignoredParams };
        }
        throw new AppError('PROVIDER_PARSE_FAILED', 'Bing 页面结构无法识别（可能改版或返回了非结果页）', { provider: 'bing' });
      }
      const results = normalizeSearchResults(raw, { count: options.count, baseUrl: url });
      if (results.length === 0) {
        throw new AppError('PROVIDER_PARSE_FAILED', 'Bing 结果中没有合法 http/https URL', { provider: 'bing' });
      }
      return { provider: 'bing', results, ignoredParams };
    },
  };
}
