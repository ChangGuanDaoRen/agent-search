// 响应体安全读取：内容类型白名单、流式字节上限、压缩解码、空闲超时与取消。
import zlib from 'node:zlib';
import { AppError } from '../errors.mjs';

export function headerValue(headers, name) {
  const value = headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined || value === null ? '' : String(value);
}

export function parseContentType(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return { type: '', charset: '', raw: '' };
  const [typePart, ...params] = text.split(';');
  let charset = '';
  for (const part of params) {
    const match = /^\s*charset\s*=\s*"?([^";\s]+)"?\s*$/i.exec(part);
    if (match) { charset = match[1].trim().toLowerCase(); break; }
  }
  return { type: typePart.trim().toLowerCase(), charset, raw: text };
}

export function assertAllowedContentType(headers, allowed, { allowMissing = false } = {}) {
  const raw = headerValue(headers, 'content-type');
  if (raw.trim() === '') {
    if (allowMissing) return '';
    throw new AppError('UNSUPPORTED_CONTENT_TYPE', '响应缺少 Content-Type，拒绝读取');
  }
  const { type } = parseContentType(raw);
  if (!allowed.includes(type)) {
    throw new AppError('UNSUPPORTED_CONTENT_TYPE', `不支持的 Content-Type：${type || '(空)'}`);
  }
  return raw;
}

function sniffCharset(buffer) {
  const head = buffer.subarray(0, 4096).toString('latin1');
  const meta = /<meta\b[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/i.exec(head);
  if (meta) return meta[1].toLowerCase();
  return '';
}

/** 按 BOM / Content-Type / HTML meta 解码；TextDecoder 不可用的编码退回 UTF-8。 */
export function decodeBuffer(buffer, contentType = '') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  const fromHeader = parseContentType(contentType).charset;
  const label = fromHeader || sniffCharset(buf) || 'utf-8';
  try {
    return new TextDecoder(label).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

function decoderFor(encoding) {
  switch (encoding) {
    case '': case 'identity': return null;
    case 'gzip': case 'x-gzip': return zlib.createGunzip();
    case 'deflate': return zlib.createInflate();
    case 'br': return zlib.createBrotliDecompress();
    default: return 'unsupported';
  }
}

/**
 * 流式读取 response 并强制最大字节数；使用解码后的字节计数，防压缩炸弹。
 * 返回 Buffer；超限、空闲超时、取消、解压失败都抛 AppError 并销毁流。
 */
export function readResponseBody(response, {
  maxBytes,
  idleTimeoutMs = 6000,
  signal = null,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    return Promise.reject(new AppError('INTERNAL_ERROR', 'maxBytes 必须是正整数'));
  }
  const encoding = headerValue(response?.headers, 'content-encoding').trim().toLowerCase();
  const decoder = decoderFor(encoding);
  if (decoder === 'unsupported') {
    try { response.destroy(); } catch { /* ignore */ }
    return Promise.reject(new AppError('UNSUPPORTED_ENCODING', `不支持的 Content-Encoding：${encoding}`));
  }
  const source = response;
  const stream = decoder ? source.pipe(decoder) : source;

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let idleTimer = null;

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener?.('abort', onAbort);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      stream.removeListener('aborted', onAborted);
      if (source !== stream) source.removeListener('error', onError);
    };
    const destroyAll = () => {
      try { stream.destroy(); } catch { /* ignore */ }
      if (source !== stream) { try { source.destroy(); } catch { /* ignore */ } }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      let mapped = error;
      if (!(mapped instanceof AppError)) {
        if (signal?.aborted) mapped = new AppError('ABORTED', '请求已取消');
        else if (decoder) mapped = new AppError('RESPONSE_DECODE_ERROR', `响应解压失败：${error?.code ?? error?.message ?? 'unknown'}`);
        else mapped = new AppError('NETWORK_ERROR', `读取响应失败：${error?.code ?? error?.message ?? 'unknown'}`);
      }
      destroyAll();
      reject(mapped);
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(new AppError('RESPONSE_IDLE_TIMEOUT', `响应空闲超时（${idleTimeoutMs}ms）`)), idleTimeoutMs);
    };
    const onAbort = () => fail(new AppError('ABORTED', '请求已取消'));
    const onData = (chunk) => {
      if (settled) return;
      resetIdle();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(new AppError('RESPONSE_TOO_LARGE', `响应超过上限 ${maxBytes} 字节`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks, total));
    const onError = (error) => fail(error);
    const onAborted = () => fail(new AppError('RESPONSE_ABORTED', '响应在读取过程中被中断'));

    if (signal) {
      if (signal.aborted) { fail(new AppError('ABORTED', '请求已取消')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('aborted', onAborted);
    if (source !== stream) source.on('error', onError);
    resetIdle();
  });
}
