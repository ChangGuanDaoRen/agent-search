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

/** 解析标签属性的布尔/无值形态（如 hidden）。 */
export function findTags(html, tagName) {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  return [...String(html ?? '').matchAll(pattern)].map((match) => ({
    raw: match[0],
    attrs: parseTagAttributes(match[0]),
    index: match.index,
  }));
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
