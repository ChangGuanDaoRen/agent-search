// Brave LLM Context 可选 Provider：只有配置 BRAVE_API_KEY 才注册；失败有限重试，日志不含密钥。
import { AppError, redactSecrets } from '../../errors.mjs';
import { normalizeSearchResults } from '../normalize.mjs';

const JSON_TYPES = ['application/json', 'text/json'];
const FRESHNESS_MAP = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };

export function extractBraveItems(data) {
  const candidates = [
    data?.grounding?.generic,
    data?.grounding?.urls,
    data?.results,
    data?.web?.results,
    data?.urls,
    data?.sources?.urls,
    data?.sources,
  ];
  const list = candidates.find((value) => Array.isArray(value)) ?? [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const url = item.url ?? item.link ?? item.source_url ?? '';
    if (typeof url !== 'string' || url.trim() === '') continue;
    const contentRaw = item.text ?? item.content ?? item.page_content ?? item.extracted_text ?? '';
    const content = typeof contentRaw === 'string' ? contentRaw.trim() : '';
    const snippetRaw = item.snippet ?? item.description ?? item.excerpt ?? '';
    const snippet = typeof snippetRaw === 'string' && snippetRaw.trim() !== ''
      ? snippetRaw.trim()
      : content.slice(0, 300);
    const title = item.title ?? item.name ?? '';
    const publishedRaw = item.page_age ?? item.publishedAt ?? item.published_at ?? item.date ?? null;
    out.push({
      title: typeof title === 'string' ? title : '',
      url,
      snippet,
      publishedAt: typeof publishedRaw === 'string' && publishedRaw.trim() !== '' ? publishedRaw.trim() : null,
      ...(content !== '' ? { content } : {}),
    });
  }
  return out;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new AppError('ABORTED', '请求已取消')); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError('ABORTED', '请求已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createBraveProvider({ sleep = (ms, signal) => wait(ms, signal) } = {}) {
  return {
    id: 'brave',
    kind: 'paid-optional',
    supports: { country: true, searchLang: true, freshness: true },
    async search(query, options, ctx) {
      const apiKey = ctx.config.braveApiKey;
      if (!apiKey) throw new AppError('BRAVE_API_KEY_MISSING', '未配置 BRAVE_API_KEY，Brave Provider 未启用', { provider: 'brave' });
      const params = new URLSearchParams({
        q: query,
        maximum_number_of_urls: String(options.count),
        maximum_number_of_tokens: String(ctx.config.braveMaxTokens),
      });
      if (options.country) params.set('country', options.country.toUpperCase());
      if (options.searchLang) params.set('search_lang', options.searchLang);
      if (options.freshness) params.set('freshness', FRESHNESS_MAP[options.freshness]);
      if (ctx.config.braveContextThresholdMode) {
        params.set('context_threshold_mode', ctx.config.braveContextThresholdMode);
      }
      const url = `https://api.search.brave.com/res/v1/llm/context?${params.toString()}`;
      const log = typeof ctx.logger === 'function' ? ctx.logger : () => {};
      let attempts = 0;

      for (let retry = 0; ; retry += 1) {
        attempts += 1;
        try {
          const response = await ctx.transport.request(url, {
            maxBytes: ctx.config.maxSearchResponseBytes,
            allowedContentTypes: JSON_TYPES,
            headers: {
              accept: 'application/json',
              'x-subscription-token': apiKey,
            },
            limiterKey: 'brave',
            signal: ctx.signal,
          });
          let data;
          try {
            data = JSON.parse(new TextDecoder('utf-8').decode(response.body));
          } catch {
            throw new AppError('BRAVE_PARSE_FAILED', 'Brave 返回的 JSON 无法解析', { provider: 'brave', status: response.statusCode });
          }
          const rawItems = extractBraveItems(data);
          const results = normalizeSearchResults(rawItems, { count: options.count });
          if (rawItems.length > 0 && results.length === 0) {
            throw new AppError('BRAVE_PARSE_FAILED', 'Brave 返回内容中没有合法 http/https URL', { provider: 'brave' });
          }
          log(`[search] brave 请求 #${attempts} 成功（${results.length} 条）`);
          return {
            provider: 'brave',
            results,
            recognizedEmpty: rawItems.length === 0,
            ignoredParams: [],
          };
        } catch (error) {
          const code = error?.code ?? 'BRAVE_REQUEST_FAILED';
          const status = Number.isInteger(error?.status) ? error.status : null;
          if (code === 'ABORTED' || ctx.signal?.aborted) throw new AppError('ABORTED', '请求已取消');
          const safeMessage = redactSecrets(error?.message ?? String(error), [apiKey]);
          log(`[search] brave 请求 #${attempts} 失败：${code}${status ? ` HTTP ${status}` : ''}`);
          if (status === 429) {
            throw new AppError('BRAVE_RATE_LIMITED', 'Brave API 返回 HTTP 429 限流，未重试', { provider: 'brave', status: 429 });
          }
          if (status !== null && status >= 500 && retry < ctx.config.braveMaxRetries) {
            await sleep(ctx.config.braveRetryBaseMs * (2 ** retry), ctx.signal);
            continue;
          }
          if (code === 'BRAVE_PARSE_FAILED' || code === 'UNSUPPORTED_CONTENT_TYPE' || code === 'RESPONSE_TOO_LARGE') {
            throw new AppError(code, safeMessage, { provider: 'brave', status });
          }
          throw new AppError(status !== null ? 'BRAVE_UPSTREAM_ERROR' : code, safeMessage, { provider: 'brave', status });
        }
      }
    },
  };
}
