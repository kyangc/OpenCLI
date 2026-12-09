const DEFAULT_REDACTION = '[REDACTED]';

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
]);

const SENSITIVE_FIELD_PATTERN = /(password|passwd|pwd|token|secret|authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?id|csrf|xsrf)/i;
const SENSITIVE_URL_PARAMS = /([?&#])(token|key|secret|password|passwd|auth|access_token|refresh_token|id_token|api_key|apikey|session_id|csrf|csrf_token|xsrf|xsrf_token|xsec_token)=[^&#]*/gi;
const SENSITIVE_URL_USERINFO = /([a-zA-Z][a-zA-Z\d+.-]*:\/\/[^/:@#?\s]+:)[^@/?#\s]+(@)/g;
const REDACT_TEXT_QUICK_RE = /bearer|passw|pwd|token|secret|api[_-]?key|apikey|csrf|session[_-]?id|cookie|eyJ/i;
const BEARER_RE = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const QUOTED_SECRET_RE = /(["'])(password|passwd|pwd|token|secret|api_key|apikey|apiKey|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|xsec_token|csrf_token|csrfToken|session_id|sessionId)\1\s*:\s*(["'])(.*?)\3/gi;
const KV_SECRET_RE = /(token|secret|password|api_key|apikey|apiKey|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|xsec_token|csrf_token|csrfToken|session_id|sessionId)[=:]\s*['"]?[^'"\s,;}&]+['"]?/gi;
const HEADER_COOKIE_RE = /(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
const PARAM_COOKIE_RE = /(\bcookie\s*=\s*)[^\r\n;]+/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

export interface RedactionOptions {
  allowlist?: string[];
  maxStringLength?: number;
  maxDepth?: number;
  maxArrayItems?: number;
  maxObjectFields?: number;
}

export function redactUrl(url: string): string {
  let out = url;
  if (out.includes('@')) out = out.replace(SENSITIVE_URL_USERINFO, '$1[REDACTED]$2');
  if (out.includes('=')) out = out.replace(SENSITIVE_URL_PARAMS, '$1$2=[REDACTED]');
  return out;
}

export function redactHeaders(
  headers: Record<string, unknown> | undefined,
  opts: RedactionOptions = {},
  allowSet: ReadonlySet<string> = new Set((opts.allowlist ?? []).map((key) => key.toLowerCase())),
  depth: number = 0,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> | undefined {
  if (!headers) return headers;
  const maxDepth = opts.maxDepth ?? 5;
  if (depth >= maxDepth) return { __truncated__: '[truncated: max depth reached]' };
  if (seen.has(headers)) return { __circular__: '[Circular]' };
  seen.add(headers);
  try {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      out[key] = SENSITIVE_HEADER_NAMES.has(lower) && !allowSet.has(lower)
        ? DEFAULT_REDACTION
        : redactValueInternal(value, opts, allowSet, key, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(headers);
  }
}

export function redactText(text: string, opts: RedactionOptions = {}): string {
  const max = opts.maxStringLength ?? 50_000;
  let out = text;
  if (REDACT_TEXT_QUICK_RE.test(text)) {
    out = text
      .replace(BEARER_RE, 'Bearer [REDACTED]')
      .replace(QUOTED_SECRET_RE, '$1$2$1:$3[REDACTED]$3')
      .replace(KV_SECRET_RE, '$1=[REDACTED]')
      .replace(HEADER_COOKIE_RE, '$1[REDACTED]')
      .replace(PARAM_COOKIE_RE, '$1[REDACTED]')
      .replace(JWT_RE, '[REDACTED_JWT]');
  }
  if (out.length > max) out = out.slice(0, max) + `\n...[truncated, ${out.length - max} chars omitted]`;
  return out;
}

export function redactValue(value: unknown, opts: RedactionOptions = {}, keyHint?: string, depth: number = 0): unknown {
  const allowSet = new Set((opts.allowlist ?? []).map((key) => key.toLowerCase()));
  return redactValueInternal(value, opts, allowSet, keyHint, depth, new WeakSet());
}

function redactValueInternal(
  value: unknown,
  opts: RedactionOptions,
  allowSet: ReadonlySet<string>,
  keyHint?: string,
  depth: number = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (keyHint && SENSITIVE_FIELD_PATTERN.test(keyHint) && !allowSet.has(keyHint.toLowerCase())) {
    return DEFAULT_REDACTION;
  }
  if (typeof value === 'string') {
    const urlRedacted = keyHint?.toLowerCase() === 'url' ? redactUrl(value) : value;
    return redactText(urlRedacted, opts);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;

  const maxDepth = opts.maxDepth ?? 5;
  if (depth >= maxDepth) return '[truncated: max depth reached]';

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (value instanceof Error) {
        return { name: value.name, message: redactText(value.message, opts) };
      }

      if (Array.isArray(value)) {
        const max = opts.maxArrayItems ?? 100;
        const items = value.slice(0, max).map((item) => redactValueInternal(item, opts, allowSet, undefined, depth + 1, seen));
        if (value.length > max) items.push(`[truncated, ${value.length - max} items omitted]`);
        return items;
      }

      const entries = Object.entries(value as Record<string, unknown>);
      const max = opts.maxObjectFields ?? 100;
      const out: Record<string, unknown> = {};
      for (const [key, child] of entries.slice(0, max)) {
        if (key.toLowerCase() === 'url' && typeof child === 'string') out[key] = redactText(redactUrl(child), opts);
        else if (key.toLowerCase().includes('headers') && child && typeof child === 'object' && !Array.isArray(child)) {
          out[key] = redactHeaders(child as Record<string, unknown>, opts, allowSet, depth + 1, seen);
        } else {
          out[key] = redactValueInternal(child, opts, allowSet, key, depth + 1, seen);
        }
      }
      if (entries.length > max) out.__truncated__ = `[${entries.length - max} fields omitted]`;
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return value;
}
