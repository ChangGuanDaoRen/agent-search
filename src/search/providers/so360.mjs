// 360 搜索 Provider：li.res-list 容器、data-mdurl 真实地址、pn 分页、adv_t 时间范围、匿名 cookie 预热。
import { AppError } from '../../errors.mjs';
import { decodeBuffer } from '../../network/body.mjs';
import { findElements, stripTags } from '../../content/html.mjs';
import { normalizeSearchResults } from '../normalize.mjs';

const HTML_TYPES = ['text/html', 'application/xhtml+xml'];
const HOME_URL = 'https://www.so.com/';
const SEARCH_BASE = 'https://www.so.com/s';
const PAGE_SIZE = 10;
const FRESHNESS_MAP = { day: 'd', week: 'w', month: 'm', year: 'y' };

function absoluteUrl(value) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  if (text.startsWith('//')) return `https:${text}`;
  return text;
}

/** 中间页（so.com/link、so.com/search）不能当作结果地址，只有 data-mdurl 能给出真实落地页。 */
export function isIntermediateSo360Url(url) {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)so\.com$/i.test(parsed.hostname)) return false;
    return parsed.pathname.startsWith('/link') || parsed.pathname.startsWith('/search');
  } catch {
    return false;
  }
}

export function parseSo360Html(html) {
  const out = [];
  const blocks = findElements(html, { tag: 'li', className: 'res-list' });
  for (const block of blocks) {
    const heading = findElements(block.inner, { tag: 'h3', className: 'res-title' })[0]
      ?? findElements(block.inner, { tag: 'h3' })[0]
      ?? null;
    const anchor = findElements(heading ? heading.inner : block.inner, { tag: 'a' })[0] ?? null;
    if (!anchor) continue;
    const mdurl = absoluteUrl(anchor.attrs['data-mdurl']);
    const href = absoluteUrl(anchor.attrs.href);
    const url = mdurl || href;
    if (!/^https?:\/\//i.test(url)) continue;
    // 只有中间页地址时整条丢弃：无法确定真实落地页，不能编造
    if (mdurl === '' && isIntermediateSo360Url(url)) continue;
    const desc = findElements(block.inner, { tag: 'p', className: 'res-desc' })[0]
      ?? findElements(block.inner, { className: 'res-list-summary' })[0]
      ?? null;
    out.push({
      title: stripTags(anchor.inner) || '(无标题)',
      url,
      snippet: desc ? stripTags(desc.inner) : '',
      publishedAt: null,
    });
  }
  return out;
}

function classifyEmptyPage(html) {
  const lower = html.toLowerCase();
  if (/验证码|captcha|antispider|访问异常|安全验证|人机验证/.test(lower)) {
    return 'blocked';
  }
  if (/没有找到|未找到|no-result|抱歉/.test(lower)) {
    return 'empty';
  }
  return 'parse_failed';
}

export function createSo360Provider() {
  let cookie = null;
  let cookieAt = 0;

  async function ensureCookie(ctx) {
    const ttl = ctx.config.cookieTtlMs ?? 3600000;
    if (cookie !== null && Date.now() - cookieAt < ttl) return cookie;
    try {
      const response = await ctx.transport.request(HOME_URL, {
        headersOnly: true,
        maxBytes: ctx.config.maxSearchResponseBytes,
        allowedContentTypes: HTML_TYPES,
        allowMissingContentType: true,
        headers: { accept: 'text/html,application/xhtml+xml' },
        limiterKey: 'so360',
        signal: ctx.signal,
      });
      const raw = response.headers?.['set-cookie'];
      const first = Array.isArray(raw) ? raw[0] : raw;
      if (typeof first === 'string' && first.trim() !== '') {
        // 只保留 name=value：这是服务端下发的匿名反爬令牌，不含用户凭据，不落盘
        cookie = first.split(';')[0].trim();
        cookieAt = Date.now();
      }
    } catch {
      // 预热失败不阻断搜索：无 cookie 也照发请求，失败由解析/反爬分类报告
    }
    return cookie;
  }

  function pageUrl(query, page, options) {
    const params = new URLSearchParams({ q: query, pn: String(page), ie: 'utf-8' });
    if (options.freshness) params.set('adv_t', FRESHNESS_MAP[options.freshness]);
    return `${SEARCH_BASE}?${params.toString()}`;
  }

  return {
    id: 'so360',
    kind: 'free',
    weight: 1.2,
    paging: true,
    maxPage: 3,
    supports: { country: false, searchLang: false, freshness: true },
    async search(query, options, ctx) {
      const config = ctx.config;
      // 每页 10 条：刚好整除时多取一页作余量，抵消跨页去重与解析损耗
      const needed = Math.ceil(options.count / PAGE_SIZE) + (options.count % PAGE_SIZE === 0 ? 1 : 0);
      const maxPages = Math.max(1, Math.min(config.maxPages ?? 3, needed));
      const header = await ensureCookie(ctx);
      const raw = [];
      const seen = new Set();
      let recognizedEmpty = false;

      for (let page = 1; page <= maxPages; page += 1) {
        // 分页串行：同源并发翻页更容易触发风控
        const url = pageUrl(query, page, options);
        const response = await ctx.transport.request(url, {
          maxBytes: config.maxSearchResponseBytes,
          allowedContentTypes: HTML_TYPES,
          allowMissingContentType: true,
          headers: {
            accept: 'text/html,application/xhtml+xml',
            referer: 'https://www.so.com/',
            ...(header ? { cookie: header } : {}),
          },
          limiterKey: 'so360',
          signal: ctx.signal,
        });
        const html = decodeBuffer(response.body, response.contentType);
        const parsed = parseSo360Html(html);
        if (parsed.length === 0) {
          if (page > 1) break;
          const kind = classifyEmptyPage(html);
          if (kind === 'blocked') {
            throw new AppError('PROVIDER_BLOCKED', '360 返回了验证码或访问异常页面', { provider: 'so360', status: response.statusCode });
          }
          if (kind === 'empty') {
            recognizedEmpty = true;
            break;
          }
          throw new AppError('PROVIDER_PARSE_FAILED', '360 页面结构无法识别（可能改版或返回了非结果页）', { provider: 'so360' });
        }
        for (const item of parsed) {
          if (seen.has(item.url)) continue;
          seen.add(item.url);
          raw.push(item);
        }
        // 取够 count 且已达到计划页数（含整除时的余量页）才停；否则继续翻页补足
        if (raw.length >= options.count && page >= needed) break;
      }

      const results = normalizeSearchResults(raw, { count: options.count, baseUrl: SEARCH_BASE });
      if (results.length === 0 && raw.length > 0) {
        throw new AppError('PROVIDER_PARSE_FAILED', '360 结果中没有合法 http/https URL', { provider: 'so360' });
      }
      return {
        provider: 'so360',
        results,
        ...(recognizedEmpty ? { recognizedEmpty: true } : {}),
        ignoredParams: [],
      };
    },
  };
}
