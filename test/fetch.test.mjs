// 正文提取与 fetch 工具返回结构：Unicode 实体、噪声剔除、正文识别、截断与来源字段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlEntities, truncateByCodePoints, stripTags } from '../src/content/html.mjs';
import {
  extractReadable, fetchPage, parseHtmlTree, DEFAULT_HTML_PARSE_LIMITS, isFetchContentType,
} from '../src/content/extract.mjs';
import { decodeBuffer } from '../src/network/body.mjs';
import { fixture, testConfig, startHttpServer, localTransport } from '../scripts/test-helpers.mjs';
import { DEFAULTS } from '../src/config.mjs';

test('HTML 实体：十进制/十六进制/非 BMP 与常见命名实体正确解码，且不二次解码', () => {
  assert.equal(decodeHtmlEntities('&amp; &lt; &gt; &quot; &apos; &nbsp;'), '& < > " \' \u00a0');
  assert.equal(decodeHtmlEntities('&#20013;&#25991;'), '中文');
  assert.equal(decodeHtmlEntities('&#x4E2D;&#x6587; &#X1F680;'), '中文 🚀');
  assert.equal(decodeHtmlEntities('&#x1F600; 𠀀'), '😀 𠀀');
  assert.equal(decodeHtmlEntities('&#x110000; &#0; &#xD800;'), '\ufffd \ufffd \ufffd');
  assert.equal(decodeHtmlEntities('&amp;amp;'), '&amp;');
  assert.equal(decodeHtmlEntities('&unknown;'), '&unknown;');
  assert.equal(stripTags('<p>你好&nbsp;<b>世界</b></p><script>x</script>'), '你好 世界');
});

test('decodeBuffer：UTF-8 BOM、UTF-16 BOM、Content-Type charset 与 meta charset', () => {
  assert.equal(decodeBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文', 'utf8')]), 'text/html'), '中文');
  assert.equal(decodeBuffer(Buffer.from('\ufeffhello', 'utf16le'), 'text/html'), 'hello');
  assert.equal(decodeBuffer(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'text/html; charset=iso-8859-1'), 'café');
  const gbkMeta = Buffer.concat([Buffer.from('<meta charset="utf-8">', 'ascii'), Buffer.from('中文', 'utf8')]);
  assert.match(decodeBuffer(gbkMeta, 'text/html'), /中文/);
});

test('extractReadable：优先 article，剔除 script/style/nav/footer/aside/广告/评论，保留列表表格与链接文本', () => {
  const out = extractReadable(fixture('article.html'));
  assert.equal(out.title, '示例文章 & 标题');
  assert.equal(out.publishedAt, '2026-05-01T08:30:00.000Z');
  assert.equal(out.empty, false);
  for (const expected of [
    '文章主标题',
    '第一段中文内容，包含实体 & 和十六进制 🚀 与非 BMP 字符：𠀀。',
    '第二段 English text with <tags> and 中文 entities.',
    '- 列表项一',
    '- 列表项二',
    '列A 列B',
    '值1 值2',
    '链接文本保留',
  ]) {
    assert.ok(out.text.includes(expected), `缺少：${expected}\n实际：${out.text}`);
  }
  for (const forbidden of ['脚本里的假正文', '.x { color: red; }', '导航栏不应出现', '侧边栏广告', '评论区不应出现', '侧栏无关内容', '页脚版权信息']) {
    assert.equal(out.text.includes(forbidden), false, `不应出现：${forbidden}`);
  }
});

test('extractReadable：main 容器、h1 标题回退、无效日期不编造、空页面明确标记', () => {
  const main = extractReadable('<html><body><main><p>正文段落一</p><p>正文段落二</p></main></body></html>');
  assert.match(main.text, /正文段落一\n\n正文段落二/);

  const h1 = extractReadable('<html><head><title>  </title></head><body><h1>只有 H1 标题</h1><p>内容</p></body></html>');
  assert.equal(h1.title, '只有 H1 标题');

  const invalidDate = extractReadable('<html><head><meta name="pubdate" content="not-a-date"></head><body><article>正文</article></body></html>');
  assert.equal(invalidDate.publishedAt, null);

  const empty = extractReadable('<html><head><title>空</title></head><body><script>no</script></body></html>');
  assert.equal(empty.empty, true);
  assert.equal(empty.text, '');
});

test('truncateByCodePoints：chars 是完整提取字符数，截断不切半个非 BMP 字符', () => {
  const text = 'ab😀中文';
  const full = truncateByCodePoints(text, 100);
  assert.deepEqual(full, { text, chars: 5, truncated: false });
  const cut = truncateByCodePoints(text, 3);
  assert.equal(cut.chars, 5);
  assert.equal(cut.truncated, true);
  assert.equal(cut.text, 'ab😀');
  assert.equal(cut.text.includes('\ufffd'), false);
});

test('fetchPage：保留兼容字段并新增 finalUrl/title/status/contentType/publishedAt；chars 与 truncated 准确', async () => {
  const html = fixture('article.html').replace('</article>', `<p>${'很长的段落'.repeat(50)}</p></article>`);
  const config = testConfig();
  const transport = {
    async request(url) {
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        finalUrl: url.replace('/redirect', '/article'),
      };
    },
  };
  const full = await fetchPage('https://example.com/redirect', { transport, config, maxChars: 40000 });
  assert.equal(full.url, 'https://example.com/redirect');
  assert.equal(full.finalUrl, 'https://example.com/article');
  assert.equal(full.status, 200);
  assert.equal(full.contentType, 'text/html');
  assert.equal(full.title, '示例文章 & 标题');
  assert.equal(full.publishedAt, '2026-05-01T08:30:00.000Z');
  assert.equal(full.truncated, false);
  assert.equal(full.parseLimited, false);
  assert.equal(full.chars, [...full.text].length);
  assert.ok(full.chars > 60);

  const short = await fetchPage('https://example.com/redirect', { transport, config, maxChars: 200 });
  assert.equal(short.chars, full.chars);
  assert.equal(short.truncated, true);
  assert.equal([...short.text].length, 200);
  assert.equal(short.text.includes('\ufffd'), false);
});

test('fetchPage：真实本地 HTTP 重定向、text/plain、空页面与非 HTML 拒绝', async (t) => {
  const html = fixture('article.html');
  const service = await startHttpServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/article' }); res.end(); return; }
    if (req.url === '/article') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
    if (req.url === '/plain') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('第一行\n第二行'); return; }
    if (req.url === '/empty') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body></body></html>'); return; }
    if (req.url === '/pdf') { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end('%PDF'); return; }
    res.writeHead(404); res.end();
  });
  t.after(() => service.close());
  const config = testConfig();
  const transport = localTransport(config);
  const base = `http://public.invalid:${service.port}`;

  const redirected = await fetchPage(`${base}/redirect`, { transport, config });
  assert.equal(redirected.url, `${base}/redirect`);
  assert.equal(redirected.finalUrl, `${base}/article`);
  assert.equal(redirected.status, 200);
  assert.equal(redirected.title, '示例文章 & 标题');
  assert.match(redirected.text, /第一段中文内容/);
  assert.equal(redirected.truncated, false);

  const plain = await fetchPage(`${base}/plain`, { transport, config });
  assert.equal(plain.contentType, 'text/plain');
  assert.equal(plain.parseLimited, false);
  assert.equal(plain.title, '');
  assert.equal(plain.text, '第一行\n第二行');

  const empty = await fetchPage(`${base}/empty`, { transport, config });
  assert.equal(empty.text, '');
  assert.equal(empty.parseLimited, false);
  assert.equal(empty.chars, 0);
  assert.equal(empty.truncated, false);
  assert.equal(empty.empty, true);

  await assert.rejects(
    () => fetchPage(`${base}/pdf`, { transport, config }),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE',
  );
});

test('fetchPage：支持JSON、application/*+json与Markdown文本类型，并传递Accept', async (t) => {
  const accepts = [];
  const service = await startHttpServer((req, res) => {
    accepts.push(String(req.headers.accept ?? ''));
    if (req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{\r\n  "name": "agent-search",\r\n  "count": 2\r\n}');
      return;
    }
    if (req.url === '/github-json') {
      res.writeHead(200, { 'content-type': 'application/vnd.github+json' });
      res.end('{"stargazers_count": 3, "private": false}');
      return;
    }
    if (req.url === '/problem-json') {
      res.writeHead(200, { 'content-type': 'application/problem+json' });
      res.end('{"title": "链路失败"}');
      return;
    }
    if (req.url === '/markdown') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      res.end('# 标题\r\n\r\n第一段\n');
      return;
    }
    if (req.url === '/x-markdown') {
      res.writeHead(200, { 'content-type': 'text/x-markdown' });
      res.end('## 二级标题');
      return;
    }
    if (req.url === '/invalid-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not { json');
      return;
    }
    if (req.url === '/empty-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(' \r\n ');
      return;
    }
    if (req.url === '/pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end('%PDF');
      return;
    }
    if (req.url === '/image') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('png');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => service.close());
  const config = testConfig();
  const transport = localTransport(config);
  const base = `http://public.invalid:${service.port}`;

  const json = await fetchPage(`${base}/json`, { transport, config });
  assert.equal(json.contentType, 'application/json');
  assert.equal(json.text, '{\n  "name": "agent-search",\n  "count": 2\n}');
  assert.equal(json.title, '');
  assert.equal(json.publishedAt, null);
  assert.equal(json.parseLimited, false);
  assert.equal(json.empty, false);
  assert.equal(json.chars, [...json.text].length);
  assert.match(accepts[0], /application\/json/);
  assert.match(accepts[0], /text\/markdown/);

  const github = await fetchPage(`${base}/github-json`, { transport, config });
  assert.equal(github.contentType, 'application/vnd.github+json');
  assert.equal(github.text, '{"stargazers_count": 3, "private": false}');
  assert.equal(github.empty, false);

  const problem = await fetchPage(`${base}/problem-json`, { transport, config });
  assert.equal(problem.contentType, 'application/problem+json');
  assert.equal(problem.text, '{"title": "链路失败"}');

  const markdown = await fetchPage(`${base}/markdown`, { transport, config });
  assert.equal(markdown.contentType, 'text/markdown');
  assert.equal(markdown.text, '# 标题\n\n第一段');
  assert.equal(markdown.title, '');
  assert.equal(markdown.parseLimited, false);

  const xMarkdown = await fetchPage(`${base}/x-markdown`, { transport, config });
  assert.equal(xMarkdown.contentType, 'text/x-markdown');
  assert.equal(xMarkdown.text, '## 二级标题');

  const invalidJson = await fetchPage(`${base}/invalid-json`, { transport, config });
  assert.equal(invalidJson.text, 'not { json');
  assert.equal(invalidJson.empty, false);

  const emptyJson = await fetchPage(`${base}/empty-json`, { transport, config });
  assert.equal(emptyJson.text, '');
  assert.equal(emptyJson.empty, true);
  assert.equal(emptyJson.chars, 0);

  const windowed = await fetchPage(`${base}/json`, { transport, config, offset: 2, limit: 10 });
  assert.equal(windowed.chars, json.chars);
  assert.equal(windowed.text, json.text.slice(2, 12));
  assert.equal(windowed.offset, 2);
  assert.equal(windowed.limit, 10);
  assert.equal(windowed.truncated, true);

  await assert.rejects(
    () => fetchPage(`${base}/pdf`, { transport, config }),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE'
      && /支持的类型：.*application\/json/.test(error.message)
      && /application\/\*\+json/.test(error.message)
      && /PDF、图片等二进制不支持/.test(error.message),
  );
  await assert.rejects(
    () => fetchPage(`${base}/image`, { transport, config }),
    (error) => error.code === 'UNSUPPORTED_CONTENT_TYPE',
  );
});

test('isFetchContentType：仅接受明确文本类型与合法的+json后缀', () => {
  assert.equal(isFetchContentType('text/html'), true);
  assert.equal(isFetchContentType('application/xhtml+xml'), true);
  assert.equal(isFetchContentType('text/plain'), true);
  assert.equal(isFetchContentType('text/markdown'), true);
  assert.equal(isFetchContentType('text/x-markdown'), true);
  assert.equal(isFetchContentType('application/json; charset=utf-8'), true);
  assert.equal(isFetchContentType('application/vnd.github+json'), true);
  assert.equal(isFetchContentType('application/problem+json'), true);
  assert.equal(isFetchContentType('application/pdf'), false);
  assert.equal(isFetchContentType('image/png'), false);
  assert.equal(isFetchContentType('application/octet-stream'), false);
  assert.equal(isFetchContentType('application/+json'), false);
  assert.equal(isFetchContentType('application/foo+json/extra'), false);
});

test('HTML 解析预算：大量嵌套 div 在深度上限处停止，extractReadable 走确定性线性降级', () => {
  const deep = '<div>'.repeat(500) + '深处的正文' + '</div>'.repeat(500);
  const parsed = parseHtmlTree(deep, { maxDepth: 32, maxTags: 2000, maxNodes: 2000 });
  assert.equal(parsed.stats.limitsExceeded, true);
  assert.equal(parsed.stats.limitReason, 'maxDepth');
  assert.ok(parsed.stats.maxDepth <= 32);
  assert.ok(parsed.stats.tags <= 33);
  assert.ok(parsed.stats.nodes <= 32);
  const first = extractReadable(deep, { limits: { maxDepth: 32, maxTags: 2000, maxNodes: 2000 } });
  const second = extractReadable(deep, { limits: { maxDepth: 32, maxTags: 2000, maxNodes: 2000 } });
  assert.equal(first.parseLimited, true);
  assert.deepEqual(first, second, '预算超限时降级结果必须确定');
  assert.match(first.text, /深处的正文/);
});

test('HTML 解析预算：大量重复正文容器与缺失结束标签都受标签/节点上限控制', () => {
  const repeated = '<div class="content"><p>条目</p></div>'.repeat(1000);
  const parsedRepeated = parseHtmlTree(repeated, { maxTags: 300, maxDepth: 64, maxNodes: 1000 });
  assert.equal(parsedRepeated.stats.limitsExceeded, true);
  assert.equal(parsedRepeated.stats.limitReason, 'maxTags');
  assert.ok(parsedRepeated.stats.tags <= 301);
  assert.ok(parsedRepeated.stats.nodes <= 1001);
  const outRepeated = extractReadable(repeated, { limits: { maxTags: 300, maxDepth: 64, maxNodes: 1000 } });
  assert.equal(outRepeated.parseLimited, true);
  assert.ok(outRepeated.text.includes('条目'));

  const missing = '<div><section><p>未闭合正文'.repeat(200);
  const parsedMissing = parseHtmlTree(missing, { maxTags: 1000, maxDepth: 20, maxNodes: 2000 });
  assert.equal(parsedMissing.stats.limitsExceeded, true);
  assert.equal(parsedMissing.stats.limitReason, 'maxDepth');
  assert.ok(parsedMissing.stats.stoppedAt !== null);
  const outMissing = extractReadable(missing, { limits: { maxTags: 1000, maxDepth: 20, maxNodes: 2000 } });
  assert.equal(outMissing.parseLimited, true);
  assert.equal(typeof outMissing.text, 'string');
});

test('畸形嵌套与缺失结束标签：有稳定降级结果，不抛异常也不无限扫描', () => {
  const malformed = '<article><div><p>甲</div><p>乙</article><main><p>丙';
  const parsed = parseHtmlTree(malformed);
  assert.equal(parsed.stats.limitsExceeded, false);
  assert.equal(parsed.stats.stoppedAt, null);
  const out = extractReadable(malformed);
  assert.equal(out.parseLimited, false);
  assert.match(out.text, /甲/);
  assert.match(out.text, /乙/);
  assert.match(out.text, /丙/);
  const normal = extractReadable(fixture('article.html'));
  assert.equal(normal.parseLimited, false);
  assert.equal(DEFAULT_HTML_PARSE_LIMITS.maxDepth >= 64, true);
});

test('HTML 预算默认生效：fetchPage 默认深度预算触发 parseLimited，正常文章不受影响', async () => {
  const transportFor = (html) => ({
    async request(url) {
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        finalUrl: url,
      };
    },
  });
  assert.equal(DEFAULT_HTML_PARSE_LIMITS.maxTags, DEFAULTS.htmlMaxTags);
  assert.equal(DEFAULT_HTML_PARSE_LIMITS.maxDepth, DEFAULTS.htmlMaxDepth);
  assert.equal(DEFAULT_HTML_PARSE_LIMITS.maxNodes, DEFAULTS.htmlMaxNodes);

  const deep = '<div>'.repeat(140) + '深层正文' + '</div>'.repeat(140);
  const limited = await fetchPage('https://example.com/deep', {
    transport: transportFor(deep),
    config: testConfig(),
    maxChars: 40000,
  });
  assert.equal(limited.parseLimited, true);
  assert.match(limited.text, /深层正文/);

  const normal = await fetchPage('https://example.com/article', {
    transport: transportFor(fixture('article.html')),
    config: testConfig(),
    maxChars: 40000,
  });
  assert.equal(normal.parseLimited, false);
  assert.equal(normal.title, '示例文章 & 标题');
  assert.match(normal.text, /第一段中文内容/);
});

test('HTML 预算环境变量：SEARCH_HTML_MAX_TAGS / MAX_DEPTH / MAX_NODES 实际传入解析器并生效', async () => {
  const transportFor = (html) => ({
    async request(url) {
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        finalUrl: url,
      };
    },
  });

  // 标签数覆盖：60 个 <p> 共 120 个标签，超过自定义上限 100；默认上限不会触发
  const manyTags = '<p>标签条目</p>'.repeat(60);
  const tagsLimited = await fetchPage('https://example.com/tags', {
    transport: transportFor(manyTags),
    config: testConfig({ SEARCH_HTML_MAX_TAGS: '100' }),
  });
  assert.equal(tagsLimited.parseLimited, true);
  assert.match(tagsLimited.text, /标签条目/);
  const tagsNormal = await fetchPage('https://example.com/tags-default', {
    transport: transportFor(manyTags),
    config: testConfig(),
  });
  assert.equal(tagsNormal.parseLimited, false);

  // 深度覆盖：12 层嵌套超过自定义上限 8；默认 128 不触发
  const deepHtml = '<div>'.repeat(12) + '深度覆盖' + '</div>'.repeat(12);
  const depthLimited = await fetchPage('https://example.com/depth', {
    transport: transportFor(deepHtml),
    config: testConfig({ SEARCH_HTML_MAX_DEPTH: '8' }),
  });
  assert.equal(depthLimited.parseLimited, true);
  assert.match(depthLimited.text, /深度覆盖/);
  const depthNormal = await fetchPage('https://example.com/depth-default', {
    transport: transportFor(deepHtml),
    config: testConfig(),
  });
  assert.equal(depthNormal.parseLimited, false);

  // 节点数覆盖：120 个元素/文本节点超过自定义上限 100；标签数默认 30000、深度默认 128 不触发
  const manyNodes = '<p>节点条目</p>'.repeat(60);
  const nodesLimited = await fetchPage('https://example.com/nodes', {
    transport: transportFor(manyNodes),
    config: testConfig({ SEARCH_HTML_MAX_NODES: '100' }),
  });
  assert.equal(nodesLimited.parseLimited, true);
  assert.match(nodesLimited.text, /节点条目/);

  // 正常文章在自定义但足够的预算下仍返回完整提取结果
  const article = await fetchPage('https://example.com/article', {
    transport: transportFor(fixture('article.html')),
    config: testConfig({ SEARCH_HTML_MAX_TAGS: '500', SEARCH_HTML_MAX_DEPTH: '32', SEARCH_HTML_MAX_NODES: '800' }),
  });
  assert.equal(article.parseLimited, false);
  assert.equal(article.title, '示例文章 & 标题');
  assert.equal(article.publishedAt, '2026-05-01T08:30:00.000Z');
  assert.match(article.text, /第一段中文内容/);

  // 外部配置不能突破配置允许的硬上限
  assert.throws(() => testConfig({ SEARCH_HTML_MAX_TAGS: '500001' }), /SEARCH_HTML_MAX_TAGS/);
  assert.throws(() => testConfig({ SEARCH_HTML_MAX_DEPTH: '2001' }), /SEARCH_HTML_MAX_DEPTH/);
  assert.throws(() => testConfig({ SEARCH_HTML_MAX_NODES: '1000001' }), /SEARCH_HTML_MAX_NODES/);
});
