// 正文提取：单次扫描 + 栈式标签配对构建轻量树，再优先选取 article/main/常见正文容器。
// 零依赖启发式实现，有明确的标签数/嵌套深度/节点数预算；达到预算时线性降级，不继续无界扫描。
import crypto from 'node:crypto';
import { AppError } from '../errors.mjs';
import { urlKey } from '../cache/key.mjs';
import { decodeBuffer, headerValue, parseContentType } from '../network/body.mjs';
import {
  decodeHtmlEntities, parseTagAttributes, truncateByCodePoints,
} from './html.mjs';

const HTML_TYPES = ['text/html', 'application/xhtml+xml'];
const TEXT_TYPES = ['text/plain', 'text/markdown', 'text/x-markdown'];
const JSON_CONTENT_TYPE = 'application/json';
const JSON_SUFFIX_TYPE_RE = /^application\/[a-z0-9!#$&^_.+-]+\+json$/;
const FETCH_TYPES = [...HTML_TYPES, ...TEXT_TYPES, JSON_CONTENT_TYPE];
const FETCH_CONTENT_TYPE_LABELS = [...FETCH_TYPES, 'application/*+json'];
const FETCH_CONTENT_TYPE_HINT = 'PDF、图片等二进制不支持';

export function isFetchContentType(type) {
  const normalized = parseContentType(type).type;
  return FETCH_TYPES.includes(normalized) || JSON_SUFFIX_TYPE_RE.test(normalized);
}

function isTextFetchType(type) {
  return TEXT_TYPES.includes(type) || type === JSON_CONTENT_TYPE || JSON_SUFFIX_TYPE_RE.test(type);
}

export const DEFAULT_HTML_PARSE_LIMITS = Object.freeze({
  maxTags: 30000,
  maxDepth: 128,
  maxNodes: 60000,
});

// 与 config.mjs 的环境变量范围一致：外部配置可以收紧或在此范围内调整，但不能突破硬上限。
export const MAX_HTML_PARSE_LIMITS = Object.freeze({
  maxTags: 500000,
  maxDepth: 2000,
  maxNodes: 1000000,
});

function resolveHtmlLimit(value, fallback, hardMax) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) return fallback;
  return Math.min(number, hardMax);
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'textarea', 'title']);
const NOISE_TAGS = new Set([
  'head', 'title', 'meta', 'link', 'base', 'script', 'style', 'noscript', 'svg',
  'canvas', 'template', 'iframe', 'object', 'embed', 'nav', 'footer', 'aside',
  'form', 'button', 'select', 'textarea',
]);
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'tr', 'table', 'ul', 'ol', 'li',
]);
const NOISE_CLASS_RE = /(^|[\s_-])(nav|navbar|menu|footer|sidebar|comment|comments|advert|ads|ad|banner|breadcrumb|breadcrumbs|share|social|related|recommend|promo|cookie|popup|modal|subscribe|newsletter|widget|toolbar|pagination)($|[\s_-])/i;
const CONTENT_CLASS_RE = /(^|[\s_-])(article|content|post|entry|main|story|markdown|prose|body)($|[\s_-])/i;

function attrLabel(attrs) {
  return `${attrs?.class ?? ''} ${attrs?.id ?? ''}`;
}

function isNoiseAttrs(attrs) {
  return NOISE_CLASS_RE.test(attrLabel(attrs));
}

function findTagEnd(source, start) {
  let quote = '';
  for (let j = start + 1; j < source.length; j += 1) {
    const ch = source[j];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return j + 1;
    }
  }
  return -1;
}

/**
 * 单次遍历扫描 HTML 标签并用栈完成配对，返回轻量节点树与解析统计。
 * 预算：maxTags/maxDepth/maxNodes；超限时立即停止结构解析并置 limitsExceeded。
 */
export function parseHtmlTree(html, options = {}) {
  const limits = {
    maxTags: resolveHtmlLimit(options.maxTags, DEFAULT_HTML_PARSE_LIMITS.maxTags, MAX_HTML_PARSE_LIMITS.maxTags),
    maxDepth: resolveHtmlLimit(options.maxDepth, DEFAULT_HTML_PARSE_LIMITS.maxDepth, MAX_HTML_PARSE_LIMITS.maxDepth),
    maxNodes: resolveHtmlLimit(options.maxNodes, DEFAULT_HTML_PARSE_LIMITS.maxNodes, MAX_HTML_PARSE_LIMITS.maxNodes),
  };
  const source = String(html ?? '');
  const stats = {
    tags: 0,
    nodes: 0,
    maxDepth: 0,
    limitsExceeded: false,
    limitReason: null,
    stoppedAt: null,
  };
  const root = {
    type: 'root', tag: '#root', attrs: {}, children: [], parent: null,
    start: 0, startTagEnd: 0, end: source.length, closed: true,
  };
  const stack = [root];

  const markLimit = (reason, at) => {
    stats.limitsExceeded = true;
    stats.limitReason = reason;
    stats.stoppedAt = at;
  };
  const addText = (text, parent) => {
    if (text === '') return true;
    if (stats.nodes + 1 > limits.maxNodes) return false;
    parent.children.push({ type: 'text', text, parent });
    stats.nodes += 1;
    return true;
  };

  let i = 0;
  while (i < source.length && !stats.limitsExceeded) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      if (!addText(source.slice(i), stack[stack.length - 1])) markLimit('maxNodes', i);
      break;
    }
    if (lt > i) {
      if (!addText(source.slice(i, lt), stack[stack.length - 1])) { markLimit('maxNodes', i); break; }
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      const contentEnd = end === -1 ? source.length : end;
      if (!addText(source.slice(lt + 9, contentEnd), stack[stack.length - 1])) { markLimit('maxNodes', lt); break; }
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source[lt + 1] === '!' || source[lt + 1] === '?') {
      const end = source.indexOf('>', lt + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    // 找到标签结束位置（尊重引号内的 >）
    const tagEndPos = findTagEnd(source, lt);
    if (tagEndPos === -1) {
      if (!addText(source.slice(lt), stack[stack.length - 1])) markLimit('maxNodes', lt);
      i = source.length;
      break;
    }
    const j = tagEndPos - 1;
    const raw = source.slice(lt, tagEndPos);
    const match = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(raw);
    if (!match) {
      if (!addText(raw, stack[stack.length - 1])) { markLimit('maxNodes', lt); break; }
      i = j + 1;
      continue;
    }
    const isClosing = Boolean(match[1]);
    const tag = match[2].toLowerCase();
    stats.tags += 1;
    if (stats.tags > limits.maxTags) { markLimit('maxTags', lt); break; }

    if (isClosing) {
      let found = -1;
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k].tag === tag) { found = k; break; }
      }
      if (found > 0) {
        for (let k = stack.length - 1; k > found; k -= 1) {
          stack[k].end = lt;
          stack[k].closed = false;
        }
        stack[found].end = lt;
        stack[found].closed = true;
        stack.length = found;
      }
      i = j + 1;
      continue;
    }

    const depth = stack.length;
    if (depth > limits.maxDepth) { markLimit('maxDepth', lt); break; }
    if (stats.nodes + 1 > limits.maxNodes) { markLimit('maxNodes', lt); break; }
    const attrs = parseTagAttributes(raw);
    const node = {
      type: 'element', tag, attrs, children: [],
      parent: stack[stack.length - 1], start: lt, startTagEnd: j + 1, end: null, closed: false,
    };
    stack[stack.length - 1].children.push(node);
    stats.nodes += 1;
    if (depth > stats.maxDepth) stats.maxDepth = depth;

    const selfClosing = /\/\s*>$/.test(raw) || VOID_TAGS.has(tag);
    if (selfClosing) {
      node.end = j + 1;
      node.closed = true;
      i = j + 1;
      continue;
    }
    if (RAW_TEXT_TAGS.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'ig');
      closeRe.lastIndex = j + 1;
      const close = closeRe.exec(source);
      const contentEnd = close ? close.index : source.length;
      if (tag === 'title') {
        if (!addText(source.slice(j + 1, contentEnd), node)) { markLimit('maxNodes', j + 1); break; }
      }
      if (close) {
        node.end = close.index;
        node.closed = true;
        i = closeRe.lastIndex;
      } else {
        node.end = source.length;
        node.closed = false;
        i = source.length;
      }
      continue;
    }
    stack.push(node);
    i = j + 1;
  }

  for (let k = stack.length - 1; k >= 1; k -= 1) {
    if (stack[k].end === null) stack[k].end = source.length;
    stack[k].closed = false;
  }
  return { root, stats, source, limits };
}

function validIsoDate(value) {
  const text = String(value ?? '').trim();
  if (text === '') return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function collectMetadata(root) {
  let title = '';
  let h1 = '';
  let publishedAt = null;
  const DATE_KEYS = new Set([
    'article:published_time', 'datepublished', 'pubdate', 'publishdate',
    'og:article:published_time', 'date',
  ]);
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.type === 'element') {
      if (node.tag === 'title' && title === '') {
        const text = node.children.map((child) => child.text ?? '').join(' ');
        title = decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();
      }
      if (node.tag === 'h1' && h1 === '') {
        const text = renderNodeText(node);
        h1 = text.replace(/\s+/g, ' ').trim();
      }
      if (node.tag === 'meta' && publishedAt === null) {
        const key = String(node.attrs.property ?? node.attrs.name ?? node.attrs.itemprop ?? '').toLowerCase();
        if (DATE_KEYS.has(key)) publishedAt = validIsoDate(node.attrs.content);
      }
      if (node.tag === 'time' && publishedAt === null) {
        publishedAt = validIsoDate(node.attrs.datetime);
      }
    }
    // 逆序压栈保持文档顺序；类型为 root/text 的节点也要继续遍历其子节点
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return { title: title || h1, publishedAt };
}

function collectPieces(node, pieces) {
  if (!node) return;
  if (node.type === 'text') {
    pieces.push(decodeHtmlEntities(node.text));
    return;
  }
  if (node.type === 'element') {
    if (NOISE_TAGS.has(node.tag) || isNoiseAttrs(node.attrs)) return;
    if (node.tag === 'br' || node.tag === 'hr') {
      pieces.push('\n');
      return;
    }
    if (node.tag === 'li') pieces.push('\n- ');
    else if (node.tag === 'td' || node.tag === 'th') pieces.push('\t');
    else if (BLOCK_TAGS.has(node.tag)) pieces.push('\n');
    for (const child of node.children) collectPieces(child, pieces);
    if (node.tag === 'td' || node.tag === 'th') pieces.push('\t');
    else if (BLOCK_TAGS.has(node.tag)) pieces.push('\n');
    return;
  }
  for (const child of node.children) collectPieces(child, pieces);
}

function normalizeText(text) {
  const lines = String(text ?? '').split('\n').map((line) => line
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

function renderNodeText(node) {
  if (!node) return '';
  const pieces = [];
  collectPieces(node, pieces);
  return normalizeText(pieces.join(''));
}

function estimateSpan(node, sourceLength) {
  return Math.max(0, (node.end ?? sourceLength) - node.startTagEnd);
}

function findBestContainer(root, sourceLength, tag, filter = null) {
  let best = null;
  let bestSpan = -1;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.type !== 'element') continue;
    if (node.tag === tag && (!filter || filter(node.attrs)) && !isNoiseAttrs(node.attrs)) {
      const span = estimateSpan(node, sourceLength);
      if (span > bestSpan) { best = node; bestSpan = span; }
    }
    for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
  }
  return best;
}

function chooseContentNode(root, sourceLength) {
  const article = findBestContainer(root, sourceLength, 'article');
  if (article) return article;
  const main = findBestContainer(root, sourceLength, 'main');
  if (main) return main;
  const candidate = findBestContainer(root, sourceLength, 'div', (attrs) => CONTENT_CLASS_RE.test(attrLabel(attrs)));
  if (candidate) return candidate;
  const body = findBestContainer(root, sourceLength, 'body');
  if (body) return body;
  return root;
}

/** 预算超限时的线性降级：单次扫描剥标签并跳过 script/style/noscript，不做容器推断。 */
function degradedText(source) {
  const text = String(source ?? '');
  const pieces = [];
  let i = 0;
  let skipTag = '';
  while (i < text.length) {
    if (skipTag) {
      const close = text.indexOf('</', i);
      if (close === -1) break;
      const end = findTagEnd(text, close);
      if (end === -1) break;
      const tagMatch = /^<\/\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(text.slice(close, end));
      if (tagMatch && tagMatch[1].toLowerCase() === skipTag) {
        skipTag = '';
        i = end;
      } else {
        i = close + 2;
      }
      continue;
    }
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      if (i < text.length) pieces.push(text.slice(i));
      break;
    }
    if (lt > i) pieces.push(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    const end = findTagEnd(text, lt);
    if (end === -1) {
      pieces.push(text.slice(lt));
      break;
    }
    const tagText = text.slice(lt, end);
    const tagMatch = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(tagText);
    if (tagMatch) {
      const closing = Boolean(tagMatch[1]);
      const tag = tagMatch[2].toLowerCase();
      if (!closing && !/\/\s*>$/.test(tagText) && (tag === 'script' || tag === 'style' || tag === 'noscript')) {
        skipTag = tag;
        i = end;
        continue;
      }
    }
    i = end;
  }
  return normalizeText(decodeHtmlEntities(pieces.join('')).replace(/\u00a0/g, ' '));
}

/**
 * 提取可读正文与标题。返回 { title, text, publishedAt, empty, parseLimited }。
 * 达到解析预算时 parseLimited=true 并走线性降级；不编造内容，空页面 empty=true。
 */
export function extractReadable(html, options = {}) {
  const source = String(html ?? '');
  const limits = options.limits && typeof options.limits === 'object' && !Array.isArray(options.limits)
    ? options.limits
    : options;
  const parsed = parseHtmlTree(source, limits);
  const { title, publishedAt } = collectMetadata(parsed.root);
  if (parsed.stats.limitsExceeded) {
    const text = degradedText(source);
    return { title, text, publishedAt, empty: text.trim() === '', parseLimited: true };
  }
  const content = chooseContentNode(parsed.root, source.length);
  const text = renderNodeText(content);
  return { title, text, publishedAt, empty: text === '', parseLimited: false };
}

const TEXT_HASH_LENGTH = 16;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex');
}

/**
 * 按 offset/limit 或 maxChars 切出返回文本。
 * offset/limit 用 UTF-16 下标（与 String#slice 一致），另有 chars 给完整提取的码点数。
 */
function applyWindow(text, { maxChars, offset, limit }) {
  const chars = [...text].length;
  const useWindow = offset > 0 || (Number.isInteger(limit) && limit > 0);
  if (!useWindow) {
    const info = truncateByCodePoints(text, maxChars);
    return {
      text: info.text, chars: info.chars, truncated: info.truncated, offset: 0, limit: null,
    };
  }
  const start = Math.max(0, Math.min(offset, text.length));
  const size = Number.isInteger(limit) && limit > 0 ? limit : Math.max(1, maxChars);
  const end = Math.min(text.length, start + size);
  return {
    text: text.slice(start, end),
    chars,
    truncated: end < text.length,
    offset: start,
    limit: size,
  };
}

function buildFetchResult(page, inputUrl, { maxChars, offset, limit, cached, cachedAt, cacheAvailable }) {
  const text = String(page.text ?? '');
  const window = applyWindow(text, { maxChars, offset, limit });
  const ageSeconds = cached && Number.isFinite(cachedAt)
    ? Math.max(0, Math.floor((Date.now() - cachedAt) / 1000))
    : undefined;
  return {
    url: inputUrl,
    finalUrl: page.finalUrl,
    title: page.title ?? '',
    status: page.status ?? null,
    contentType: page.contentType ?? '',
    publishedAt: page.publishedAt ?? null,
    text: window.text,
    chars: window.chars,
    truncated: window.truncated,
    empty: page.empty === true,
    parseLimited: page.parseLimited === true,
    etag: page.etag ?? null,
    lastModified: page.lastModified ?? null,
    textHash: page.textHash ?? sha256Hex(text).slice(0, TEXT_HASH_LENGTH),
    ...(window.limit !== null ? { offset: window.offset, limit: window.limit } : {}),
    ...(cached ? { cached: true, cachedAt, ageSeconds } : {}),
    ...(cacheAvailable === false ? { cacheAvailable: false } : {}),
  };
}

/**
 * 抓取一个 URL 并提取正文。返回兼容旧字段 + 新增来源信息。
 * 传入 cache 且未 refresh 时优先读缓存；过期条目用条件请求续期（304 只更新时间）。
 */
export async function fetchPage(rawUrl, {
  transport,
  config,
  signal = null,
  maxChars = config.defaultFetchChars,
  cache = null,
  refresh = false,
  offset = 0,
  limit = null,
} = {}) {
  if (!transport) throw new Error('fetchPage 需要 transport');
  const inputUrl = String(rawUrl ?? '').trim();
  const cacheUsable = Boolean(cache?.enabled);
  const cacheKey = cacheUsable ? urlKey(inputUrl) : '';
  let stale = null;
  if (cacheUsable && !refresh) {
    const hit = cache.getPage(cacheKey);
    if (hit && Date.now() - hit.fetchedAt < cache.ttlMs) {
      return buildFetchResult(hit, inputUrl, {
        maxChars, offset, limit, cached: true, cachedAt: hit.fetchedAt,
      });
    }
    stale = hit;
  }
  const conditionalHeaders = {};
  if (stale?.etag) conditionalHeaders['if-none-match'] = stale.etag;
  if (stale?.lastModified) conditionalHeaders['if-modified-since'] = stale.lastModified;
  let response;
  try {
    response = await transport.request(inputUrl, {
      maxBytes: config.maxResponseBytes,
      maxWireBytes: config.maxWireBytes,
      allowedContentTypes: isFetchContentType,
      allowMissingContentType: true,
      supportedContentTypes: FETCH_CONTENT_TYPE_LABELS,
      contentTypeHint: FETCH_CONTENT_TYPE_HINT,
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8,application/json;q=0.8,text/markdown;q=0.8,text/x-markdown;q=0.7',
        ...conditionalHeaders,
      },
      limiterKey: 'fetch',
      signal,
    });
  } catch (error) {
    // 304 不是错误：内容未变，只续期缓存并返回已有正文
    if (stale && error instanceof AppError && error.status === 304) {
      cache.touch(cacheKey);
      const refreshed = cache.getPage(cacheKey) ?? stale;
      return buildFetchResult(refreshed, inputUrl, {
        maxChars, offset, limit, cached: true, cachedAt: refreshed.fetchedAt,
      });
    }
    throw error;
  }
  const contentTypeRaw = response.contentType || headerValue(response.headers, 'content-type');
  const type = parseContentType(contentTypeRaw).type || 'text/html';
  const decoded = decodeBuffer(response.body, contentTypeRaw);
  let title = '';
  let text = '';
  let publishedAt = null;
  let empty = false;
  let parseLimited = false;
  if (isTextFetchType(type)) {
    text = decoded.replace(/\r\n?/g, '\n').trim();
    empty = text === '';
  } else {
    const extracted = extractReadable(decoded, {
      limits: {
        maxTags: config.htmlMaxTags,
        maxDepth: config.htmlMaxDepth,
        maxNodes: config.htmlMaxNodes,
      },
    });
    title = extracted.title;
    text = extracted.text;
    publishedAt = extracted.publishedAt;
    empty = extracted.empty;
    parseLimited = extracted.parseLimited;
  }
  const record = {
    urlHash: cacheKey,
    url: inputUrl,
    finalUrl: response.finalUrl,
    title,
    text,
    textHash: sha256Hex(text).slice(0, TEXT_HASH_LENGTH),
    etag: headerValue(response.headers, 'etag').trim() || null,
    lastModified: headerValue(response.headers, 'last-modified').trim() || null,
    status: response.statusCode,
    contentType: type,
    publishedAt,
    empty,
    parseLimited,
    fetchedAt: Date.now(),
  };
  if (cacheUsable) {
    cache.putPage(record);
    cache.prune();
  }
  return buildFetchResult(record, inputUrl, {
    maxChars,
    offset,
    limit,
    cacheAvailable: cache ? cache.enabled : undefined,
  });
}
