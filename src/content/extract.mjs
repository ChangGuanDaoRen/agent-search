// 正文提取：优先 article/main/常见正文容器，移除脚本、导航、页脚、广告等噪声。
// 零依赖启发式实现，不保证所有网站都能提取成功；失败/空页面返回明确状态。
import { decodeBuffer, headerValue, parseContentType } from '../network/body.mjs';
import {
  decodeHtmlEntities, findTags, parseTagAttributes, stripTags, truncateByCodePoints,
} from './html.mjs';

const HTML_TYPES = ['text/html', 'application/xhtml+xml'];
const FETCH_TYPES = [...HTML_TYPES, 'text/plain'];
const NOISE_TAGS = [
  'script', 'style', 'noscript', 'svg', 'canvas', 'template', 'iframe', 'object', 'embed',
  'nav', 'footer', 'aside', 'form', 'button', 'select', 'textarea',
];
const NOISE_CLASS_RE = /(^|[\s_-])(nav|navbar|menu|footer|sidebar|comment|comments|advert|ads|ad|banner|breadcrumb|breadcrumbs|share|social|related|recommend|promo|cookie|popup|modal|subscribe|newsletter|widget|toolbar|pagination)($|[\s_-])/i;

function findBalancedBlocks(html, tagName, filter = null) {
  const text = String(html ?? '');
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  const closeRe = new RegExp(`</${tagName}\\s*>`, 'gi');
  const blocks = [];
  let match;
  while ((match = openRe.exec(text))) {
    if (match[0].endsWith('/>')) continue;
    if (filter && !filter(parseTagAttributes(match[0]), match[0])) continue;
    let depth = 1;
    let cursor = openRe.lastIndex;
    closeRe.lastIndex = cursor;
    let close = closeRe.exec(text);
    while (close && depth > 0) {
      const nestedOpen = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
      nestedOpen.lastIndex = cursor;
      let nestedCount = 0;
      let nested;
      while ((nested = nestedOpen.exec(text)) && nested.index < close.index) {
        if (!nested[0].endsWith('/>')) nestedCount += 1;
      }
      depth = depth - 1 + nestedCount;
      cursor = closeRe.lastIndex;
      if (depth <= 0) break;
      close = closeRe.exec(text);
    }
    if (depth <= 0 && close) {
      blocks.push({
        inner: text.slice(openRe.lastIndex, close.index),
        start: match.index,
        end: closeRe.lastIndex,
      });
    }
  }
  return blocks;
}

function removeNoise(html) {
  let out = String(html ?? '');
  out = out.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of NOISE_TAGS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' ');
    out = out.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), ' ');
  }
  // 常见噪声容器的 class/id（按同名标签配对块删除）
  const noiseBlock = /<(div|section|ul|ol|span|p)\b([^>]*(?:class|id)\s*=\s*(?:"[^"]*"|'[^']*'))[^>]*>[\s\S]*?<\/\1\s*>/gi;
  out = out.replace(noiseBlock, (whole, _tag, attrs) => {
    const parsed = parseTagAttributes(`<div ${attrs}>`);
    const label = `${parsed.class ?? ''} ${parsed.id ?? ''}`;
    return NOISE_CLASS_RE.test(label) ? ' ' : whole;
  });
  return out;
}

function chooseMainHtml(html) {
  const source = String(html ?? '');
  const articles = findBalancedBlocks(source, 'article');
  if (articles.length > 0) {
    return articles.sort((a, b) => b.inner.length - a.inner.length)[0].inner;
  }
  const mains = findBalancedBlocks(source, 'main');
  if (mains.length > 0) {
    return mains.sort((a, b) => b.inner.length - a.inner.length)[0].inner;
  }
  const candidates = findBalancedBlocks(source, 'div', (attrs) => {
    const label = `${attrs.class ?? ''} ${attrs.id ?? ''}`;
    return /(^|[\s_-])(article|content|post|entry|main|story|markdown|prose|body)($|[\s_-])/i.test(label);
  });
  if (candidates.length > 0) {
    return candidates.sort((a, b) => b.inner.length - a.inner.length)[0].inner;
  }
  const bodies = findBalancedBlocks(source, 'body');
  if (bodies.length > 0) return bodies[0].inner;
  return source;
}

function htmlToText(html) {
  let out = String(html ?? '');
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/(p|div|section|article|main|h[1-6]|blockquote|pre|tr|table|ul|ol|li)\s*>/gi, '\n');
  out = out.replace(/<hr\b[^>]*\/?>/gi, '\n');
  out = out.replace(/<(p|div|section|article|main|h[1-6]|blockquote|pre|tr|table|ul|ol)(\b[^>]*)>/gi, '\n');
  out = out.replace(/<li\b[^>]*>/gi, '\n- ');
  out = out.replace(/<\/?(td|th)\b[^>]*>/gi, '\t');
  out = out.replace(/<[^>]*>/g, ' ');
  out = decodeHtmlEntities(out);
  const lines = out.split('\n').map((line) => line
    .replace(/\r/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .trim());
  const compact = [];
  for (const line of lines) {
    if (line === '') {
      if (compact.length > 0 && compact[compact.length - 1] !== '') compact.push('');
    } else {
      compact.push(line);
    }
  }
  while (compact.length > 0 && compact[compact.length - 1] === '') compact.pop();
  return compact.join('\n');
}

function extractTitle(html) {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(String(html ?? ''));
  if (title) {
    const text = stripTags(title[1]);
    if (text !== '') return text;
  }
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(String(html ?? ''));
  return h1 ? stripTags(h1[1]) : '';
}

function validIsoDate(value) {
  const text = String(value ?? '').trim();
  if (text === '') return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function extractPublishedAt(html) {
  const source = String(html ?? '');
  for (const tag of findTags(source, 'meta')) {
    const key = String(tag.attrs.property ?? tag.attrs.name ?? tag.attrs.itemprop ?? '').toLowerCase();
    if (!['article:published_time', 'datepublished', 'pubdate', 'publishdate', 'og:article:published_time', 'date'].includes(key)) continue;
    const iso = validIsoDate(tag.attrs.content);
    if (iso) return iso;
  }
  for (const match of source.matchAll(/<time\b[^>]*>/gi)) {
    const attrs = parseTagAttributes(match[0]);
    const iso = validIsoDate(attrs.datetime);
    if (iso) return iso;
  }
  return null;
}

/**
 * 提取可读正文与标题。返回 { title, text, publishedAt, empty }。
 * 空页面文本为空、empty=true；不编造内容。
 */
export function extractReadable(html) {
  const source = String(html ?? '');
  const title = extractTitle(source);
  const publishedAt = extractPublishedAt(source);
  const mainHtml = chooseMainHtml(source);
  const cleaned = removeNoise(mainHtml);
  const text = htmlToText(cleaned);
  return { title, text, publishedAt, empty: text.trim() === '' };
}

/**
 * 抓取一个 URL 并提取正文。返回兼容旧字段 + 新增来源信息。
 */
export async function fetchPage(rawUrl, {
  transport,
  config,
  signal = null,
  maxChars = config.defaultFetchChars,
} = {}) {
  if (!transport) throw new Error('fetchPage 需要 transport');
  const inputUrl = String(rawUrl ?? '').trim();
  const response = await transport.request(inputUrl, {
    maxBytes: config.maxResponseBytes,
    allowedContentTypes: FETCH_TYPES,
    allowMissingContentType: true,
    headers: {
      accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8',
    },
    limiterKey: 'fetch',
    signal,
  });
  const contentTypeRaw = response.contentType || headerValue(response.headers, 'content-type');
  const type = parseContentType(contentTypeRaw).type || 'text/html';
  const decoded = decodeBuffer(response.body, contentTypeRaw);
  let title = '';
  let text = '';
  let publishedAt = null;
  let empty = false;
  if (type === 'text/plain') {
    text = decoded.replace(/\r\n?/g, '\n').trim();
    empty = text === '';
  } else {
    const extracted = extractReadable(decoded);
    title = extracted.title;
    text = extracted.text;
    publishedAt = extracted.publishedAt;
    empty = extracted.empty;
  }
  const truncatedInfo = truncateByCodePoints(text, maxChars);
  return {
    url: inputUrl,
    finalUrl: response.finalUrl,
    title,
    status: response.statusCode,
    contentType: type,
    publishedAt,
    text: truncatedInfo.text,
    chars: truncatedInfo.chars,
    truncated: truncatedInfo.truncated,
    empty,
  };
}
