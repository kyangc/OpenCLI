/**
 * Pipeline template engine: ${{ ... }} expression rendering.
 */

import vm from 'node:vm';
import { parseExpressionAt, tokenizer } from 'acorn';

export interface RenderContext {
  args?: Record<string, unknown>;
  data?: unknown;
  root?: unknown;
  item?: unknown;
  index?: number;
}

import { isRecord } from '../utils.js';
import { log } from '../logger.js';

const MAX_TEMPLATE_CACHE_SIZE = 512;
const MAX_EXPR_CACHE_SIZE = 512;
const SIMPLE_PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.(?:[A-Za-z_$][A-Za-z0-9_$]*|\d+))*$/;
const FORBIDDEN_KEYS = new Set(['constructor', '__proto__', 'prototype']);
const ALLOWED_ROOTS = new Set(['args', 'item', 'data', 'root', 'index', 'undefined', 'NaN', 'Infinity']);
const BLOCKED_ACCESS = new Error('Blocked prototype/constructor access');
const OPTIONAL_SHORT_CIRCUIT = Symbol('optional_short_circuit');

type CompiledFilter = {
  name: string;
  rawArgs: string | undefined;
  filterArg: string;
  defaultNum: number | null;
  truncateLen: number;
  replaceArgs: [string, string] | null;
};

type CompiledSimplePath = {
  root: 'args' | 'item' | 'data' | 'root' | 'index' | 'implicit';
  parts: Array<string | number>;
};

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };
type SafeAstEvaluator = (ctx: RenderContext) => unknown;

type CompiledExpr =
  | { kind: 'blocked'; raw: string }
  | { kind: 'literal'; value: unknown }
  | { kind: 'piped'; base: CompiledExpr; filters: CompiledFilter[] }
  | { kind: 'eval'; raw: string; simplePath: CompiledSimplePath | null; safeAst: SafeAstEvaluator | null; vmMeta: CompiledVmScript | null };

type CompiledTemplate =
  | { kind: 'single'; expr: CompiledExpr }
  | { kind: 'parts'; literals: string[]; exprs: CompiledExpr[] };

const _templateCache = new Map<string, CompiledTemplate>();
const _exprCache = new Map<string, CompiledExpr>();

function setLru<K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function compileTemplate(template: string): CompiledTemplate {
  const cached = _templateCache.get(template);
  if (cached) return cached;

  let compiled: CompiledTemplate;
  const trimmed = template.trim();
  const fullMatch = trimmed.match(/^\$\{\{\s*([^}]*(?:\}[^}][^}]*)*)\s*\}\}$/);
  if (fullMatch && !trimmed.includes('}}-') && !trimmed.includes('}}${{')) {
    compiled = { kind: 'single', expr: compileExpr(fullMatch[1].trim()) };
  } else {
    const singleExpr = trimmed.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
    const inner = singleExpr?.[1];
    if (inner !== undefined && !inner.includes('${{')) {
      compiled = { kind: 'single', expr: compileExpr(inner.trim()) };
    } else {
      const re = /\$\{\{\s*([\s\S]*?)\s*\}\}/g;
      const literals: string[] = [];
      const exprs: CompiledExpr[] = [];
      let last = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(template)) !== null) {
        literals.push(template.slice(last, match.index));
        exprs.push(compileExpr(match[1].trim()));
        last = match.index + match[0].length;
      }
      literals.push(template.slice(last));
      compiled = { kind: 'parts', literals, exprs };
    }
  }

  setLru(_templateCache, template, compiled, MAX_TEMPLATE_CACHE_SIZE);
  return compiled;
}

export function render(template: unknown, ctx: RenderContext): unknown {
  if (typeof template !== 'string') return template;
  if (!template.includes('${{')) return template;
  const compiled = compileTemplate(template);
  if (compiled.kind === 'single') return evalCompiledExpr(compiled.expr, ctx);
  const { literals, exprs } = compiled;
  let out = literals[0];
  for (let i = 0; i < exprs.length; i++) {
    out += String(evalCompiledExpr(exprs[i], ctx)) + literals[i + 1];
  }
  return out;
}

function compileSimplePath(pathStr: string): CompiledSimplePath {
  const rawParts = pathStr.split('.');
  const first = rawParts[0];
  let root: CompiledSimplePath['root'];
  let sliceStart = 1;
  if (first === 'args' || first === 'item' || first === 'data' || first === 'root' || first === 'index') {
    root = first;
  } else {
    root = 'implicit';
    sliceStart = 0;
  }
  const parts: Array<string | number> = [];
  for (let i = sliceStart; i < rawParts.length; i++) {
    const p = rawParts[i];
    parts.push(/^\d+$/.test(p) ? parseInt(p, 10) : p);
  }
  return { root, parts };
}

function compileFilter(filterExpr: string): CompiledFilter {
  const match = filterExpr.match(/^(\w+)(?:\((.*)\))?$/);
  if (!match) {
    return { name: '', rawArgs: undefined, filterArg: '', defaultNum: null, truncateLen: 50, replaceArgs: null };
  }
  const [, name, rawArgs] = match;
  const filterArg = rawArgs?.replace(/^['"]|['"]$/g, '') ?? '';
  let defaultNum: number | null = null;
  if (name === 'default') {
    const trimmedArg = filterArg.trim();
    if (trimmedArg !== '' && /^-?\d+(?:\.\d+)?$/.test(trimmedArg)) {
      const n = Number(trimmedArg);
      if (Number.isFinite(n) && String(n) === trimmedArg) defaultNum = n;
    }
  }
  let truncateLen = 50;
  if (name === 'truncate') {
    const parsed = parseInt(filterArg, 10);
    if (Number.isFinite(parsed) && parsed >= 0) truncateLen = parsed;
  }
  let replaceArgs: [string, string] | null = null;
  if (name === 'replace' && rawArgs !== undefined) {
    const parts = parseFilterArgs(rawArgs);
    if (parts.length >= 2) replaceArgs = [parts[0], parts[1]];
  }
  return { name, rawArgs, filterArg, defaultNum, truncateLen, replaceArgs };
}

function compileExpr(expr: string): CompiledExpr {
  const cached = _exprCache.get(expr);
  if (cached) return cached;

  let compiled: CompiledExpr;
  const pipeSegments = expr.includes('|') ? splitPipeSegments(expr) : [expr];
  if (pipeSegments.length > 1) {
    compiled = {
      kind: 'piped',
      base: compileExpr(pipeSegments[0]),
      filters: pipeSegments.slice(1).map(compileFilter),
    };
  } else {
    const strLit = expr.match(/^'([^'\\]*)'$|^"([^"\\]*)"$/);
    if (strLit) {
      compiled = { kind: 'literal', value: strLit[1] ?? strLit[2] };
    } else if (/^\d+(\.\d+)?$/.test(expr)) {
      compiled = { kind: 'literal', value: Number(expr) };
    } else if (expr.length > 2000 || FORBIDDEN_EXPR_PATTERNS.test(expr)) {
      compiled = { kind: 'blocked', raw: expr };
    } else {
      const simplePath = SIMPLE_PATH_RE.test(expr) ? compileSimplePath(expr) : null;
      const safeAst = tryCompileSafeAst(expr);
      compiled = {
        kind: 'eval',
        raw: expr,
        simplePath,
        safeAst,
        vmMeta: null,
      };
    }
  }

  setLru(_exprCache, expr, compiled, MAX_EXPR_CACHE_SIZE);
  return compiled;
}

function resolveSimplePath(compiled: CompiledSimplePath, ctx: RenderContext): unknown {
  let obj: unknown;
  switch (compiled.root) {
    case 'args': obj = ctx.args ?? {}; break;
    case 'item': obj = ctx.item ?? {}; break;
    case 'data': obj = ctx.data; break;
    case 'root': obj = ctx.root; break;
    case 'index': return compiled.parts.length === 0 ? (ctx.index ?? 0) : null;
    case 'implicit': obj = ctx.item ?? {}; break;
  }
  const parts = compiled.parts;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (isRecord(obj)) obj = obj[part as string];
    else if (Array.isArray(obj) && typeof part === 'number') obj = obj[part];
    else return null;
  }
  return obj;
}

function evalCompiledExpr(compiled: CompiledExpr, ctx: RenderContext): unknown {
  switch (compiled.kind) {
    case 'literal':
      return compiled.value;
    case 'blocked':
      return undefined;
    case 'piped': {
      let result = evalCompiledExpr(compiled.base, ctx);
      for (let i = 0; i < compiled.filters.length; i++) {
        result = applyCompiledFilter(compiled.filters[i], result);
      }
      return result;
    }
    case 'eval': {
      if (compiled.simplePath) {
        const resolved = resolveSimplePath(compiled.simplePath, ctx);
        if (resolved !== null && resolved !== undefined) return resolved;
      }
      if (compiled.safeAst) {
        try {
          return compiled.safeAst(ctx);
        } catch {
          return undefined;
        }
      }
      compiled.vmMeta ??= compileVmScript(compiled.raw);
      return evalCompiledVm(compiled.vmMeta, ctx);
    }
  }
}

export function evalExpr(expr: string, ctx: RenderContext): unknown {
  return evalCompiledExpr(compileExpr(expr), ctx);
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
function applyCompiledFilter(filter: CompiledFilter, value: unknown): unknown {
  if (!filter.name) return value;
  const { name, rawArgs, filterArg } = filter;

  switch (name) {
    case 'default':
      if (value === null || value === undefined || value === '') {
        return filter.defaultNum !== null ? filter.defaultNum : filterArg;
      }
      return value;
    case 'join':
      return Array.isArray(value) ? value.join(rawArgs === undefined ? ', ' : filterArg) : value;
    case 'upper':
      return typeof value === 'string' ? value.toUpperCase() : value;
    case 'lower':
      return typeof value === 'string' ? value.toLowerCase() : value;
    case 'trim':
      return typeof value === 'string' ? value.trim() : value;
    case 'truncate':
      return typeof value === 'string' && value.length > filter.truncateLen
        ? `${value.slice(0, filter.truncateLen)}...`
        : value;
    case 'replace':
      return typeof value === 'string' && filter.replaceArgs
        ? value.replaceAll(filter.replaceArgs[0], filter.replaceArgs[1])
        : value;
    case 'keys':
      return value && typeof value === 'object' ? Object.keys(value) : value;
    case 'length':
      return Array.isArray(value) || typeof value === 'string' ? value.length : value;
    case 'first':
      return Array.isArray(value) ? value[0] : value;
    case 'last':
      return Array.isArray(value) ? value[value.length - 1] : value;
    case 'json':
      return JSON.stringify(value ?? null);
    case 'slugify':
      return typeof value === 'string'
        ? value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
        : value;
    case 'sanitize':
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional - strips C0 control chars from filenames
      return typeof value === 'string' ? value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') : value;
    case 'ext': {
      if (typeof value !== 'string') return value;
      const lastDot = value.lastIndexOf('.');
      const lastSlash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
      return lastDot > lastSlash ? value.slice(lastDot) : '';
    }
    case 'basename': {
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
function safeMemberGet(obj: unknown, key: unknown): unknown {
  if (typeof key === 'symbol') return undefined;
  const propKey = String(key);
  if (FORBIDDEN_KEYS.has(propKey)) throw BLOCKED_ACCESS;
  if (typeof obj === 'string') {
    if (propKey === 'length') return obj.length;
    if (/^\d+$/.test(propKey)) {
      const idx = Number(propKey);
      if (idx < obj.length) return obj[idx];
    }
    return undefined;
  }
  if (typeof obj !== 'object' || obj === null) return undefined;
  if (Array.isArray(obj) && propKey === 'length') return obj.length;
  if (!Object.hasOwn(obj, propKey)) return undefined;
  const val = (obj as Record<string, unknown>)[propKey];
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'function') return undefined;
  return val;
}

function compileSafeAstNode(node: AstNode): SafeAstEvaluator | null {
  switch (node.type) {
    case 'Literal': {
      if ('regex' in node && node.regex) return null;
      const val = typeof node.value === 'bigint' ? node.value.toString() : node.value;
      return () => val;
    }
    case 'Identifier': {
      const name = String(node.name);
      if (!ALLOWED_ROOTS.has(name)) return null;
      switch (name) {
        case 'args': return (ctx) => ctx.args ?? {};
        case 'item': return (ctx) => ctx.item ?? {};
        case 'data': return (ctx) => ctx.data;
        case 'root': return (ctx) => ctx.root;
        case 'index': return (ctx) => ctx.index ?? 0;
        case 'undefined': return () => undefined;
        case 'NaN': return () => NaN;
        case 'Infinity': return () => Infinity;
        default: return null;
      }
    }
    case 'ChainExpression': {
      const inner = compileSafeAstNode(node.expression as AstNode);
      if (!inner) return null;
      return (ctx) => {
        const res = inner(ctx);
        return res === OPTIONAL_SHORT_CIRCUIT ? undefined : res;
      };
    }
    case 'MemberExpression': {
      const objFn = compileSafeAstNode(node.object as AstNode);
      if (!objFn) return null;
      const optional = node.optional === true;
      if (node.computed) {
        const propFn = compileSafeAstNode(node.property as AstNode);
        if (!propFn) return null;
        return (ctx) => {
          const obj = objFn(ctx);
          if (obj === OPTIONAL_SHORT_CIRCUIT) return OPTIONAL_SHORT_CIRCUIT;
          if (obj === null || obj === undefined) {
            if (optional) return OPTIONAL_SHORT_CIRCUIT;
            throw new TypeError('Cannot read properties of null/undefined');
          }
          return safeMemberGet(obj, propFn(ctx));
        };
      }
      const propNode = node.property as AstNode;
      if (propNode.type !== 'Identifier') return null;
      const propName = String(propNode.name);
      if (FORBIDDEN_KEYS.has(propName)) return null;
      return (ctx) => {
        const obj = objFn(ctx);
        if (obj === OPTIONAL_SHORT_CIRCUIT) return OPTIONAL_SHORT_CIRCUIT;
        if (obj === null || obj === undefined) {
          if (optional) return OPTIONAL_SHORT_CIRCUIT;
          throw new TypeError('Cannot read properties of null/undefined');
        }
        return safeMemberGet(obj, propName);
      };
    }
    case 'UnaryExpression': {
      const argFn = compileSafeAstNode(node.argument as AstNode);
      if (!argFn) return null;
      switch (node.operator) {
        case '!': return (ctx) => !argFn(ctx);
        case '+': return (ctx) => +(argFn(ctx) as number);
        case '-': return (ctx) => -(argFn(ctx) as number);
        case '~': return (ctx) => ~(argFn(ctx) as number);
        case 'typeof': return (ctx) => typeof argFn(ctx);
        case 'void': return (ctx) => (argFn(ctx), undefined);
        default: return null;
      }
    }
    case 'BinaryExpression': {
      const leftFn = compileSafeAstNode(node.left as AstNode);
      const rightFn = compileSafeAstNode(node.right as AstNode);
      if (!leftFn || !rightFn) return null;
      switch (node.operator) {
        case '===': return (ctx) => leftFn(ctx) === rightFn(ctx);
        case '!==': return (ctx) => leftFn(ctx) !== rightFn(ctx);
        case '==': return (ctx) => leftFn(ctx) == rightFn(ctx); // eslint-disable-line eqeqeq
        case '!=': return (ctx) => leftFn(ctx) != rightFn(ctx); // eslint-disable-line eqeqeq
        case '<': return (ctx) => (leftFn(ctx) as number) < (rightFn(ctx) as number);
        case '<=': return (ctx) => (leftFn(ctx) as number) <= (rightFn(ctx) as number);
        case '>': return (ctx) => (leftFn(ctx) as number) > (rightFn(ctx) as number);
        case '>=': return (ctx) => (leftFn(ctx) as number) >= (rightFn(ctx) as number);
        case '+': return (ctx) => (leftFn(ctx) as number) + (rightFn(ctx) as number);
        case '-': return (ctx) => (leftFn(ctx) as number) - (rightFn(ctx) as number);
        case '*': return (ctx) => (leftFn(ctx) as number) * (rightFn(ctx) as number);
        case '/': return (ctx) => (leftFn(ctx) as number) / (rightFn(ctx) as number);
        case '%': return (ctx) => (leftFn(ctx) as number) % (rightFn(ctx) as number);
        case '**': return (ctx) => (leftFn(ctx) as number) ** (rightFn(ctx) as number);
        case '|': return (ctx) => (leftFn(ctx) as number) | (rightFn(ctx) as number);
        case '&': return (ctx) => (leftFn(ctx) as number) & (rightFn(ctx) as number);
        case '^': return (ctx) => (leftFn(ctx) as number) ^ (rightFn(ctx) as number);
        case '<<': return (ctx) => (leftFn(ctx) as number) << (rightFn(ctx) as number);
        case '>>': return (ctx) => (leftFn(ctx) as number) >> (rightFn(ctx) as number);
        case '>>>': return (ctx) => (leftFn(ctx) as number) >>> (rightFn(ctx) as number);
        default: return null;
      }
    }
    case 'LogicalExpression': {
      const leftFn = compileSafeAstNode(node.left as AstNode);
      const rightFn = compileSafeAstNode(node.right as AstNode);
      if (!leftFn || !rightFn) return null;
      switch (node.operator) {
        case '||': return (ctx) => leftFn(ctx) || rightFn(ctx);
        case '&&': return (ctx) => leftFn(ctx) && rightFn(ctx);
        case '??': return (ctx) => leftFn(ctx) ?? rightFn(ctx);
        default: return null;
      }
    }
    case 'ConditionalExpression': {
      const testFn = compileSafeAstNode(node.test as AstNode);
      const consFn = compileSafeAstNode(node.consequent as AstNode);
      const altFn = compileSafeAstNode(node.alternate as AstNode);
      if (!testFn || !consFn || !altFn) return null;
      return (ctx) => (testFn(ctx) ? consFn(ctx) : altFn(ctx));
    }
    case 'TemplateLiteral': {
      const quasisRaw = node.quasis as Array<{ value?: { cooked?: string | null } }>;
      const exprNodes = node.expressions as AstNode[];
      const cooked: string[] = [];
      for (const q of quasisRaw) {
        if (typeof q.value?.cooked !== 'string') return null;
        cooked.push(q.value.cooked);
      }
      const exprFns: SafeAstEvaluator[] = [];
      for (const e of exprNodes) {
        const fn = compileSafeAstNode(e);
        if (!fn) return null;
        exprFns.push(fn);
      }
      return (ctx) => {
        let out = cooked[0];
        for (let i = 0; i < exprFns.length; i++) {
          out += String(exprFns[i](ctx)) + cooked[i + 1];
        }
        return out;
      };
    }
    case 'ArrayExpression': {
      const elems = node.elements as Array<AstNode | null>;
      const fns: SafeAstEvaluator[] = [];
      for (const el of elems) {
        if (!el || el.type === 'SpreadElement') return null;
        const fn = compileSafeAstNode(el);
        if (!fn) return null;
        fns.push(fn);
      }
      return (ctx) => {
        const arr = new Array(fns.length);
        for (let i = 0; i < fns.length; i++) arr[i] = fns[i](ctx);
        return arr;
      };
    }
    case 'ObjectExpression': {
      const props = node.properties as AstNode[];
      const entries: Array<{ computed: boolean; staticKey?: string; keyFn?: SafeAstEvaluator; valFn: SafeAstEvaluator }> = [];
      for (const prop of props) {
        if (prop.type !== 'Property' || prop.kind !== 'init' || prop.method) return null;
        const valFn = compileSafeAstNode(prop.value as AstNode);
        if (!valFn) return null;
        const keyNode = prop.key as AstNode;
        if (prop.computed) {
          const keyFn = compileSafeAstNode(keyNode);
          if (!keyFn) return null;
          entries.push({ computed: true, keyFn, valFn });
        } else {
          let staticKey: string;
          if (keyNode.type === 'Identifier') staticKey = String(keyNode.name);
          else if (keyNode.type === 'Literal') staticKey = String(keyNode.value);
          else return null;
          if (FORBIDDEN_KEYS.has(staticKey)) return null;
          entries.push({ computed: false, staticKey, valFn });
        }
      }
      return (ctx) => {
        const obj: Record<string, unknown> = {};
        for (const e of entries) {
          const k = e.computed ? String(e.keyFn!(ctx)) : e.staticKey!;
          if (FORBIDDEN_KEYS.has(k)) throw BLOCKED_ACCESS;
          Object.defineProperty(obj, k, {
            value: e.valFn(ctx),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return obj;
      };
    }
    default:
      return null;
  }
}

function tryCompileSafeAst(expr: string): SafeAstEvaluator | null {
  try {
    const ast = parseExpressionAt(expr, 0, { ecmaVersion: 'latest' }) as unknown as AstNode;
    if (ast.end !== expr.length) return null;
    return compileSafeAstNode(ast);
  } catch {
    return null;
  }
}

function serializeForVm(obj: unknown): string {
  if (obj === undefined) return 'undefined';
  try {
    return JSON.stringify(obj) ?? 'undefined';
  } catch (err) {
    if (err instanceof TypeError && err.message.includes('BigInt')) {
      try {
        return JSON.stringify(obj, (_key, value) =>
          typeof value === 'bigint' ? value.toString() : value,
        ) ?? 'undefined';
      } catch {
        // fall through to warning
      }
    }
    log.warn(
      `[pipeline/template] sanitizeContext failed: ${err instanceof Error ? err.message : String(err)}. ` +
      `Returning {} for this branch. Likely cause: circular reference, Symbol, or other non-serializable value in pipeline context.`,
    );
    return '{}';
  }
}

interface CompiledVmScript {
  script: vm.Script;
  usesArgs: boolean;
  usesItem: boolean;
  usesData: boolean;
  usesRoot: boolean;
  usesIndex: boolean;
}

/** LRU-bounded cache for compiled VM scripts — prevents unbounded memory growth. */
const MAX_VM_CACHE_SIZE = 256;
const _vmCache = new Map<string, CompiledVmScript>();

function compileVmScript(expr: string): CompiledVmScript {
  let compiled = _vmCache.get(expr);
  if (compiled) return compiled;

  compiled = {
    script: new vm.Script(`(${expr})`),
    usesArgs: /\bargs\b/.test(expr),
    usesItem: /\bitem\b/.test(expr),
    usesData: /\bdata\b/.test(expr),
    usesRoot: /\broot\b/.test(expr),
    usesIndex: /\bindex\b/.test(expr),
  };
  setLru(_vmCache, expr, compiled, MAX_VM_CACHE_SIZE);
  return compiled;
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

function evalCompiledVm(vmMeta: CompiledVmScript, ctx: RenderContext): unknown {
  try {
    const { sandbox, context, parseInVm, cleanInVm } = getReusableContext();

    // Clean any global properties added inside the VM by prior evaluations.
    cleanInVm();

    // Only serialize + VM-parse context roots that the expression actually references.
    sandbox.args = vmMeta.usesArgs ? parseInVm(serializeForVm(ctx.args ?? {})) : undefined;
    sandbox.item = vmMeta.usesItem ? parseInVm(serializeForVm(ctx.item ?? {})) : undefined;
    sandbox.data = vmMeta.usesData ? parseInVm(serializeForVm(ctx.data)) : undefined;
    sandbox.root = vmMeta.usesRoot ? parseInVm(serializeForVm(ctx.root)) : undefined;
    sandbox.index = vmMeta.usesIndex ? (ctx.index ?? 0) : 0;
    return vmMeta.script.runInContext(context, { timeout: 50 });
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
