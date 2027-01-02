// 响应体安全读取：内容类型白名单、原始字节与解压后字节双上限、压缩解码、空闲超时与取消。
import zlib from 'node:zlib';
import { Transform, Writable, pipeline } from 'node:stream';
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

export function assertAllowedContentType(headers, allowed, { allowMissing = false, supportedTypes = null, hint = '' } = {}) {
  const raw = headerValue(headers, 'content-type');
  if (raw.trim() === '') {
    if (allowMissing) return '';
    throw new AppError('UNSUPPORTED_CONTENT_TYPE', '响应缺少 Content-Type，拒绝读取');
  }
  const { type } = parseContentType(raw);
  const allowedByList = Array.isArray(allowed) && allowed.includes(type);
  const allowedByMatcher = typeof allowed === 'function' && allowed(type) === true;
  if (!allowedByList && !allowedByMatcher) {
    const supportHint = Array.isArray(supportedTypes) && supportedTypes.length > 0
      ? `；支持的类型：${supportedTypes.join('、')}`
      : '';
    const extraHint = hint ? `；${hint}` : '';
    throw new AppError('UNSUPPORTED_CONTENT_TYPE', `不支持的 Content-Type：${type || '(空)'}${supportHint}${extraHint}`);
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

function destroyStreams(stages) {
  for (const stream of stages) {
    try { stream.destroy(); } catch { /* ignore */ }
  }
}

/**
 * 流式读取 response：
 *   - 原始网络字节在进入解压器前受 maxWireBytes 限制；
 *   - 解压后的字节受 maxBytes 限制；
 *   - 不允许先聚合完整响应再检查；超出任何一层立即销毁底层响应/解压流。
 * 返回解压后的 Buffer；超限、空闲超时、取消、解压失败都抛 AppError 并释放资源。
 */
export function readResponseBody(response, {
  maxBytes,
  maxWireBytes = maxBytes,
  idleTimeoutMs = 6000,
  signal = null,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    return Promise.reject(new AppError('INTERNAL_ERROR', 'maxBytes 必须是正整数'));
  }
  if (!Number.isSafeInteger(maxWireBytes) || maxWireBytes < 1) {
    return Promise.reject(new AppError('INTERNAL_ERROR', 'maxWireBytes 必须是正整数'));
  }
  const source = response;
  const encoding = headerValue(source?.headers, 'content-encoding').trim().toLowerCase();
  const decoder = decoderFor(encoding);
  if (decoder === 'unsupported') {
    try { source.destroy(); } catch { /* ignore */ }
    return Promise.reject(new AppError('UNSUPPORTED_ENCODING', `不支持的 Content-Encoding：${encoding}`));
  }

  // Content-Length 可作为提前拒绝线索，但绝不能替代实际流式计数
  const declaredRaw = headerValue(source?.headers, 'content-length').trim();
  if (/^\d+$/.test(declaredRaw)) {
    const declared = Number(declaredRaw);
    if (Number.isSafeInteger(declared)) {
      if (declared > maxWireBytes) {
        try { source.destroy(); } catch { /* ignore */ }
        return Promise.reject(new AppError('RESPONSE_WIRE_TOO_LARGE', `响应原始字节超过上限 ${maxWireBytes} 字节`));
      }
      if (!decoder && declared > maxBytes) {
        try { source.destroy(); } catch { /* ignore */ }
        return Promise.reject(new AppError('RESPONSE_TOO_LARGE', `响应超过上限 ${maxBytes} 字节`));
      }
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let decodedBytes = 0;
    let wireBytes = 0;
    let settled = false;
    let idleTimer = null;
    let stageError = null;
    const stages = [source];

    const wireLimit = new Transform({
      transform(chunk, _encoding, callback) {
        if (settled) { callback(); return; }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        wireBytes += buf.length;
        if (wireBytes > maxWireBytes) {
          stageError = new AppError('RESPONSE_WIRE_TOO_LARGE', `响应原始字节超过上限 ${maxWireBytes} 字节`);
          callback(stageError);
          return;
        }
        resetIdle();
        callback(null, buf);
      },
    });
    stages.push(wireLimit);
    if (decoder) {
      stages.push(decoder);
    }
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        if (settled) { callback(); return; }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        decodedBytes += buf.length;
        if (decodedBytes > maxBytes) {
          stageError = new AppError('RESPONSE_TOO_LARGE', `响应超过上限 ${maxBytes} 字节`);
          callback(stageError);
          return;
        }
        resetIdle();
        chunks.push(buf);
        callback();
      },
    });
    stages.push(sink);

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener?.('abort', onAbort);
      source.removeListener?.('aborted', onAborted);
    };
    const destroyAll = () => destroyStreams(stages);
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
        const code = String(mapped?.code ?? '');
        if (signal?.aborted) mapped = new AppError('ABORTED', '请求已取消');
        else if (decoder && /^(Z_|ERR_ZLIB|BROTLI)/.test(code)) {
          mapped = new AppError('RESPONSE_DECODE_ERROR', `响应解压失败：${code || mapped?.message || 'unknown'}`);
        } else {
          mapped = new AppError('NETWORK_ERROR', `读取响应失败：${code || mapped?.message || 'unknown'}`);
        }
      }
      destroyAll();
      reject(mapped);
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(new AppError('RESPONSE_IDLE_TIMEOUT', `响应空闲超时（${idleTimeoutMs}ms）`)), idleTimeoutMs);
    };
    const onAbort = () => fail(new AppError('ABORTED', '请求已取消'));
    const onAborted = () => fail(stageError ?? new AppError('RESPONSE_ABORTED', '响应在读取过程中被中断'));

    if (signal) {
      if (signal.aborted) { fail(new AppError('ABORTED', '请求已取消')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    source.on?.('aborted', onAborted);
    resetIdle();
    pipeline(stages, (error) => {
      if (error) fail(error);
      else finish(resolve, Buffer.concat(chunks, decodedBytes));
    });
  });
}
