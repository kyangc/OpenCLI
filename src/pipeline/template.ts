/**
 * Pipeline template engine: ${{ ... }} expression rendering.
 */

import vm from 'node:vm';
import { tokenizer } from 'acorn';

export interface RenderContext {
  args?: Record<string, unknown>;
  data?: unknown;
  root?: unknown;
  item?: unknown;
  index?: number;
}

import { isRecord } from '../utils.js';
import { log } from '../logger.js';

export function render(template: unknown, ctx: RenderContext): unknown {
  if (typeof template !== 'string') return template;
  const trimmed = template.trim();
  // Full expression: entire string is a single ${{ ... }}
  // Use [^}] to prevent matching across }} boundaries (e.g. "${{ a }}-${{ b }}")
  const fullMatch = trimmed.match(/^\$\{\{\s*([^}]*(?:\}[^}][^}]*)*)\s*\}\}$/);
  if (fullMatch && !trimmed.includes('}}-') && !trimmed.includes('}}${{')) return evalExpr(fullMatch[1].trim(), ctx);
  // Check if the entire string is a single expression (no other text around it)
  const singleExpr = trimmed.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
  if (singleExpr) {
    // Verify it's truly a single expression (no other ${{ inside)
    const inner = singleExpr[1];
    if (!inner.includes('${{')) return evalExpr(inner.trim(), ctx);
  }
  return template.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_m, expr) => String(evalExpr(expr.trim(), ctx)));
}

export function evalExpr(expr: string, ctx: RenderContext): unknown {
  const args = ctx.args ?? {};
  const item = ctx.item ?? {};
  const data = ctx.data;
  const root = ctx.root;
  const index = ctx.index ?? 0;

  // ── Pipe filters: expr | filter1(arg) | filter2 ──
  // Only top-level operators separate filters; quoted/regex/nested pipes belong to JS.
  const pipeSegments = expr.includes('|') ? splitPipeSegments(expr) : [expr];
  if (pipeSegments.length > 1) {
    let result = evalExpr(pipeSegments[0], ctx);
    for (let i = 1; i < pipeSegments.length; i++) {
      result = applyFilter(pipeSegments[i], result);
    }
    return result;
  }

  // Fast path: quoted string literal — skip VM overhead.
  // The body must not contain its own quote or a backslash, otherwise
  // `'a' + item.x + 'b'` would be returned verbatim instead of evaluated.
  const strLit = expr.match(/^'([^'\\]*)'$|^"([^"\\]*)"$/);
  if (strLit) return strLit[1] ?? strLit[2];

  // Fast path: numeric literal
  if (/^\d+(\.\d+)?$/.test(expr)) return Number(expr);

  // Try resolving as a simple dotted path (item.foo.bar, args.limit, index)
  const resolved = resolvePath(expr, { args, item, data, root, index });
  if (resolved !== null && resolved !== undefined) return resolved;

  // Fallback: evaluate as JS in a sandboxed VM.
  // Handles ||, ??, arithmetic, ternary, method calls, etc. natively.
  return evalJsExpr(expr, { args, item, data, root, index });
}

function splitPipeRemainder(expr: string, start: number, segments: string[]): string[] {
  let segStart = start;
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;
  for (let i = start; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
    } else if (ch === '|' && depth === 0) {
      if (expr[i + 1] === '|') { i++; continue; }
      segments.push(expr.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }
  segments.push(expr.slice(segStart).trim());
  return segments;
}

function splitPipeSegments(expr: string): string[] {
  if (!/['"`()[\]{}\/]/.test(expr)) {
    return expr.split(/(?<!\|)\|(?!\|)/).map(s => s.trim());
  }
  const segments: string[] = [];
  let start = 0;
  let depth = 0;
  try {
    for (const token of tokenizer(expr, { ecmaVersion: 'latest' })) {
      const label = token.type.label;
      if (label === '(' || label === '[' || label === '{' || label === '${') depth++;
      else if (label === ')' || label === ']' || label === '}') depth--;
      else if (label === '|' && depth === 0) {
        segments.push(expr.slice(start, token.start).trim());
        start = token.end;
      }
    }
  } catch {
    // Keep any already-parsed segments (e.g. regex/quoted expressions before a legacy `join(/)`)
    // and split only the unparsed remainder with quote/bracket awareness.
    return splitPipeRemainder(expr, start, segments);
  }
  segments.push(expr.slice(start).trim());
  return segments;
}

function parseFilterArgs(rawArgs: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i];
    if (quote) {
      if (ch === '\\' && i + 1 < rawArgs.length) {
        current += rawArgs[++i];
        continue;
      }
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ',') {
      args.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  args.push(current.trim());
  return args;
}

/**
 * Apply a named filter to a value.
 * Supported filters:
 *   default(val), join(sep), upper, lower, truncate(n), trim,
 *   replace(old,new), keys, length, first, last, json
 */
function applyFilter(filterExpr: string, value: unknown): unknown {
  const match = filterExpr.match(/^(\w+)(?:\((.*)\))?$/);
  if (!match) return value;
  const [, name, rawArgs] = match;
  const filterArg = rawArgs?.replace(/^['"]|['"]$/g, '') ?? '';

  switch (name) {
    case 'default': {
      if (value === null || value === undefined || value === '') {
        const trimmedArg = filterArg.trim();
        if (trimmedArg !== '' && /^-?\d+(?:\.\d+)?$/.test(trimmedArg)) {
          const numVal = Number(trimmedArg);
          if (Number.isFinite(numVal) && String(numVal) === trimmedArg) return numVal;
        }
        return filterArg;
      }
      return value;
    }
    case 'join':
      return Array.isArray(value) ? value.join(rawArgs === undefined ? ', ' : filterArg) : value;
    case 'upper':
      return typeof value === 'string' ? value.toUpperCase() : value;
    case 'lower':
      return typeof value === 'string' ? value.toLowerCase() : value;
    case 'trim':
      return typeof value === 'string' ? value.trim() : value;
    case 'truncate': {
      const parsed = parseInt(filterArg, 10);
      const n = Number.isFinite(parsed) && parsed >= 0 ? parsed : 50;
      return typeof value === 'string' && value.length > n ? `${value.slice(0, n)}...` : value;
    }
    case 'replace': {
      if (typeof value !== 'string') return value;
      const parts = rawArgs !== undefined ? parseFilterArgs(rawArgs) : [];
      return parts.length >= 2 ? value.replaceAll(parts[0], parts[1]) : value;
    }
    case 'keys':
      return value && typeof value === 'object' ? Object.keys(value) : value;
    case 'length':
      return Array.isArray(value) ? value.length : typeof value === 'string' ? value.length : value;
    case 'first':
      return Array.isArray(value) ? value[0] : value;
    case 'last':
      return Array.isArray(value) ? value[value.length - 1] : value;
    case 'json':
      return JSON.stringify(value ?? null);
    case 'slugify':
      // Convert to URL-safe slug
      return typeof value === 'string'
        ? value
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '-')
            .replace(/^-|-$/g, '')
        : value;
    case 'sanitize':
      // Remove invalid filename characters
      return typeof value === 'string'
        // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional - strips C0 control chars from filenames
        ? value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        : value;
    case 'ext': {
      // Extract file extension from URL or path
      if (typeof value !== 'string') return value;
      const lastDot = value.lastIndexOf('.');
      const lastSlash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
      return lastDot > lastSlash ? value.slice(lastDot) : '';
    }
    case 'basename': {
      // Extract filename from URL or path
      if (typeof value !== 'string') return value;
      const parts = value.split(/[/\\]/);
      return parts[parts.length - 1] || value;
    }
    case 'urlencode':
      return typeof value === 'string' ? encodeURIComponent(value) : value;
    case 'urldecode':
      return typeof value === 'string' ? decodeURIComponent(value) : value;
    default:
      return value;
  }
}

export function resolvePath(pathStr: string, ctx: RenderContext): unknown {
  const args = ctx.args ?? {};
  const item = ctx.item ?? {};
  const data = ctx.data;
  const root = ctx.root;
  const index = ctx.index ?? 0;
  const parts = pathStr.split('.');
  const rootName = parts[0];
  let obj: unknown;
  let rest: string[];
  if (rootName === 'args') { obj = args; rest = parts.slice(1); }
  else if (rootName === 'item') { obj = item; rest = parts.slice(1); }
  else if (rootName === 'data') { obj = data; rest = parts.slice(1); }
  else if (rootName === 'root') { obj = root; rest = parts.slice(1); }
  else if (rootName === 'index') return parts.length === 1 ? index : null;
  else { obj = item; rest = parts; }
  for (const part of rest) {
    if (isRecord(obj)) obj = obj[part];
    else if (Array.isArray(obj) && /^\d+$/.test(part)) obj = obj[parseInt(part, 10)];
    else return null;
  }
  return obj;
}

/**
 * Evaluate arbitrary JS expressions as a last-resort fallback.
 * Runs inside a `node:vm` sandbox with dynamic code generation disabled.
 *
 * Compiled functions are cached by expression string to avoid re-creating
 * VM contexts on every invocation — critical for loops where the same
 * expression is evaluated hundreds of times.
 */
const FORBIDDEN_EXPR_PATTERNS = /\b(constructor|__proto__|prototype|globalThis|process|require|import|eval)\b/;

/**
 * Deep-copy plain data to sever prototype chains, preventing sandbox escape
 * via `args.constructor.constructor('return process')()` etc.
 *
 * Uses a WeakMap cache keyed by object reference: when the same object
 * (e.g. `args` or `data`) is passed repeatedly across loop iterations,
 * the expensive JSON round-trip is performed only once. The WeakMap
 * lets entries be GC'd when the source object is no longer referenced.
 */
/**
 * Cache serialized JSON strings (not parsed objects) by source reference.
 * Caching the parsed object would be unsafe: the VM sandbox could mutate it,
 * and the polluted version would leak to subsequent calls. By caching the
 * string and returning a fresh JSON.parse() each time, every evaluation gets
 * its own clean deep-copy while still avoiding redundant JSON.stringify()
 * for the same unchanged source object across loop iterations.
 */
function serializeForVm(obj: unknown): string {
  if (obj === undefined) return 'undefined';
  try {
    // BigInt is non-serializable by default but is the most common cause of
    // serialization failures (e.g. GraphQL 64-bit IDs). Coerce to string
    // so callers see the value instead of a silent {}.
    return JSON.stringify(obj, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    ) ?? 'undefined';
  } catch (err) {
    log.warn(
      `[pipeline/template] sanitizeContext failed: ${err instanceof Error ? err.message : String(err)}. ` +
      `Returning {} for this branch. Likely cause: circular reference, Symbol, or other non-serializable value in pipeline context.`,
    );
    return '{}';
  }
}

/** LRU-bounded cache for compiled VM scripts — prevents unbounded memory growth. */
const MAX_VM_CACHE_SIZE = 256;
const _vmCache = new Map<string, vm.Script>();

function getOrCompileScript(expr: string): vm.Script {
  let script = _vmCache.get(expr);
  if (script) return script;

  // Evict oldest entry when cache is full
  if (_vmCache.size >= MAX_VM_CACHE_SIZE) {
    const firstKey = _vmCache.keys().next().value;
    if (firstKey !== undefined) _vmCache.delete(firstKey);
  }

  script = new vm.Script(`(${expr})`);
  _vmCache.set(expr, script);
  return script;
}

/**
 * Reusable VM sandbox context.
 *
 * All data objects are parsed *inside* the VM realm via `_parseInVm` so their
 * prototype chain points to the VM realm's `Object.prototype` / `Function`
 * (where `codeGeneration: { strings: false }` blocks dynamic code execution),
 * rather than host-realm objects. Realm-native builtins are frozen and bound
 * non-writably on VM `globalThis` so expressions cannot poison subsequent runs.
 */
let _reusableSandbox: Record<string, unknown> | null = null;
let _reusableContext: vm.Context | null = null;
let _parseInVm: ((jsonStr: string) => unknown) | null = null;
let _cleanInVm: (() => void) | null = null;

function getReusableContext(): {
  sandbox: Record<string, unknown>;
  context: vm.Context;
  parseInVm: (jsonStr: string) => unknown;
  cleanInVm: () => void;
} {
  if (_reusableSandbox && _reusableContext && _parseInVm && _cleanInVm) {
    return {
      sandbox: _reusableSandbox,
      context: _reusableContext,
      parseInVm: _parseInVm,
      cleanInVm: _cleanInVm,
    };
  }
  _reusableSandbox = {
    args: {},
    item: {},
    data: null,
    root: null,
    index: 0,
  };
  _reusableContext = vm.createContext(_reusableSandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  const helpers = vm.runInContext(`(function() {
    const parse = JSON.parse;
    const names = [
      'Math', 'JSON', 'Array', 'Date', 'String', 'Number', 'Boolean',
      'Object', 'RegExp', 'encodeURIComponent', 'decodeURIComponent'
    ];
    for (const name of names) {
      if (name in globalThis) {
        try {
          const val = globalThis[name];
          if (typeof val === 'object' && val !== null) Object.freeze(val);
          if (typeof val === 'function') {
            if (val.prototype) Object.freeze(val.prototype);
            Object.freeze(val);
          }
          Object.defineProperty(globalThis, name, {
            value: val,
            writable: false,
            configurable: false,
          });
        } catch {}
      }
    }
    const initialGlobals = new Set(Object.getOwnPropertyNames(globalThis));
    return {
      parseInVm: function parseJsonInVm(str) {
        return str === 'undefined' ? undefined : parse(str);
      },
      cleanInVm: function cleanVmGlobals() {
        for (const key of Object.getOwnPropertyNames(globalThis)) {
          if (!initialGlobals.has(key)) {
            try { delete globalThis[key]; } catch {}
          }
        }
      },
    };
  })()`, _reusableContext) as {
    parseInVm: (jsonStr: string) => unknown;
    cleanInVm: () => void;
  };
  _parseInVm = helpers.parseInVm;
  _cleanInVm = helpers.cleanInVm;
  return {
    sandbox: _reusableSandbox,
    context: _reusableContext,
    parseInVm: _parseInVm,
    cleanInVm: _cleanInVm,
  };
}

function evalJsExpr(expr: string, ctx: RenderContext): unknown {
  // Guard against absurdly long expressions that could indicate injection.
  if (expr.length > 2000) return undefined;

  // Block obvious sandbox escape attempts.
  if (FORBIDDEN_EXPR_PATTERNS.test(expr)) return undefined;

  try {
    const script = getOrCompileScript(expr);
    const { sandbox, context, parseInVm, cleanInVm } = getReusableContext();

    // Clean any global properties added inside the VM by prior evaluations.
    cleanInVm();

    // Update mutable sandbox properties — parsed inside VM realm to sever host prototypes.
    sandbox.args = parseInVm(serializeForVm(ctx.args ?? {}));
    sandbox.item = parseInVm(serializeForVm(ctx.item ?? {}));
    sandbox.data = parseInVm(serializeForVm(ctx.data));
    sandbox.root = parseInVm(serializeForVm(ctx.root));
    sandbox.index = ctx.index ?? 0;
    return script.runInContext(context, { timeout: 50 });
  } catch {
    return undefined;
  }
}

/**
 * Normalize JavaScript source for browser evaluate() calls.
 */
export function normalizeEvaluateSource(source: string): string {
  const stripped = source.trim();
  if (!stripped) return '() => undefined';
  if (stripped.startsWith('(') && stripped.endsWith(')()')) return `() => (${stripped})`;
  if (/^(async\s+)?\([^)]*\)\s*=>/.test(stripped)) return stripped;
  if (/^(async\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=>/.test(stripped)) return stripped;
  if (/^(async\s+)?function(?:\s|\()/.test(stripped)) return stripped;
  return `() => (${stripped})`;
}
