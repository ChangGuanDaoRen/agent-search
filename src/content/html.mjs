// HTML 基础处理：实体解码、标签剥离、属性解析；不引入第三方解析器。
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ensp: ' ', emsp: ' ', thinsp: ' ', middot: '·', mdash: '—', ndash: '–',
  hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
  times: '×', divide: '÷', deg: '°', plusmn: '±', sup2: '²', sup3: '³',
  frac12: '½', euro: '€', pound: '£', yen: '¥', cent: '¢',
  sect: '§', para: '¶', bull: '•', prime: '′', Prime: '″',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔',
  le: '≤', ge: '≥', ne: '≠', infin: '∞',
};

function numericEntityToChar(code) {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '\ufffd';
  if (code >= 0xd800 && code <= 0xdfff) return '\ufffd';
  return String.fromCodePoint(code);
}

/** 解码 HTML 实体（十进制、十六进制、常见命名实体）；单次替换避免二次解码。 */
export function decodeHtmlEntities(text) {
  return String(text ?? '').replace(/&(#(?:x|X)[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return numericEntityToChar(code);
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body];
    const lower = body.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower];
    return whole;
  });
}

/** 去掉注释、脚本、样式与标签，解码实体并压缩空白（用于标题与摘要）。 */
export function stripTags(text) {
  const cleaned = String(text ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  return decodeHtmlEntities(cleaned).replace(/\s+/g, ' ').trim();
}

/** 解析一段开始标签里的属性（大小写不敏感）。 */
export function parseTagAttributes(tagText) {
  const attrs = {};
  const body = String(tagText ?? '').replace(/^<\s*[A-Za-z0-9:-]+/, '').replace(/\/?\s*>$/, '');
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match;
  while ((match = pattern.exec(body))) {
    const name = match[1].toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(raw);
  }
  return attrs;
}

/** class 属性按空白分词、大小写不敏感匹配（不依赖 class 顺序或引号风格）。 */
export function hasClassToken(attrs, className) {
  const want = String(className ?? '').toLowerCase();
  if (want === '') return false;
  const tokens = String(attrs?.class ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.includes(want);
}

/**
 * 找出指定 tag（可省略为任意 tag）且带指定 class 的元素，返回属性与内部 HTML。
 * 开始标签扫描尊重单/双/无引号属性；括号内的 > 不会提前截断标签。
 */
export function findElements(html, { tag = null, className = null } = {}) {
  const source = String(html ?? '');
  const wanted = tag ? String(tag).toLowerCase() : null;
  const openRe = /<\s*([A-Za-z][A-Za-z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const out = [];
  let match;
  while ((match = openRe.exec(source))) {
    const currentTag = match[1].toLowerCase();
    if (wanted && currentTag !== wanted) continue;
    const attrs = parseTagAttributes(match[0]);
    if (className && !hasClassToken(attrs, className)) continue;
    const closeRe = new RegExp(`</${currentTag}\\s*>`, 'ig');
    closeRe.lastIndex = openRe.lastIndex;
    const close = closeRe.exec(source);
    const innerEnd = close ? close.index : source.length;
    out.push({
      tag: currentTag,
      attrs,
      inner: source.slice(openRe.lastIndex, innerEnd),
      start: match.index,
      end: close ? closeRe.lastIndex : source.length,
      closed: Boolean(close),
    });
  }
  return out;
}

export function truncateByCodePoints(text, maxChars) {
  const value = String(text ?? '');
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    return { text: value, chars: [...value].length, truncated: false };
  }
  let chars = 0;
  let cutIndex = -1;
  let offset = 0;
  for (const ch of value) {
    if (chars === maxChars && cutIndex === -1) cutIndex = offset;
    chars += 1;
    offset += ch.length;
  }
  if (chars <= maxChars) return { text: value, chars, truncated: false };
  return { text: value.slice(0, cutIndex), chars, truncated: true };
}
