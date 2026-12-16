// 统一错误类型：分类明确、可携带 HTTP 状态与 Provider 信息，不把密钥写进消息。
export class AppError extends Error {
  constructor(code, message, { status = null, provider = null, retryable = false, cause = null, details = null } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.provider = provider;
    this.retryable = retryable;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

/** 抹掉错误/日志文本中的令牌；调用方不要传入空串。 */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of Array.isArray(secrets) ? secrets : [secrets]) {
    const value = typeof secret === 'string' ? secret.trim() : '';
    if (value.length >= 8) out = out.split(value).join('<redacted-token>');
  }
  out = out.replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '<redacted-token>');
  out = out.replace(/github_pat_[A-Za-z0-9_]{20,}/g, '<redacted-token>');
  return out;
}

export function isAbortError(error, signal) {
  return Boolean(
    signal?.aborted
    || error?.name === 'AbortError'
    || error?.code === 'ABORTED'
    || error?.code === 'REQUEST_CANCELLED',
  );
}
