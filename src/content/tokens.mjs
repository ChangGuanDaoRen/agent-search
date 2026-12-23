// 查询切词：拉丁按词（长度 >= 2），中文按 2-gram；只用于词法覆盖与摘录定位，不参与请求。
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const LATIN_RUN = /[0-9a-z]+/g;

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
