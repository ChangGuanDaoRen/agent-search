// 深读：对排在前面的结果并行取正文，定位 query 命中最密的摘录，回带 textHash 供复现。
import { AppError } from '../errors.mjs';
import { fetchPage } from '../content/extract.mjs';
import { locateExcerpts } from '../content/excerpt.mjs';

/**
 * 读取前 count 条结果并附加 excerpts 与 textHash。
 * 单条读取失败只影响该条（不附加 excerpt），不让整次搜索失败；外部取消仍然上抛。
 */
export async function readTop(results, count, {
  transport,
  config,
  signal = null,
  cache = null,
  query = '',
} = {}) {
  const list = Array.isArray(results) ? results : [];
  const limit = Math.max(0, Math.min(Number(count) || 0, list.length));
  if (limit === 0) return list;
  if (!transport) return list;

  const targets = list.slice(0, limit);
  const settled = await Promise.all(targets.map(async (item) => {
    try {
      const page = await fetchPage(item.url, {
        transport,
        config,
        signal,
        maxChars: config.maxFetchChars,
        cache,
      });
      const excerpts = page.empty
        ? []
        : locateExcerpts(page.text, query, { window: config.excerptWindow, max: config.excerptMax });
      return { url: item.url, textHash: page.textHash, excerpts };
    } catch (error) {
      if (error instanceof AppError && error.code === 'ABORTED') throw error;
      return null;
    }
  }));

  if (signal?.aborted) throw new AppError('ABORTED', '请求已取消');
  const byUrl = new Map(settled.filter(Boolean).map((item) => [item.url, item]));
  return list.map((item) => {
    const hit = byUrl.get(item.url);
    if (!hit) return item;
    return {
      ...item,
      ...(hit.excerpts.length > 0 ? { excerpts: hit.excerpts } : {}),
      ...(hit.textHash ? { textHash: hit.textHash } : {}),
    };
  });
}
