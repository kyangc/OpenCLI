import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { evalExpr, normalizeEvaluateSource, render, resolvePath } from '../pipeline/template.js';
import { executePipeline } from '../pipeline/executor.js';
import { stepFetch } from '../pipeline/steps/fetch.js';
import { stepSort } from '../pipeline/steps/transform.js';
import { registerStep } from '../pipeline/registry.js';
import { mapConcurrent } from '../utils.js';
import { ArgumentError } from '../errors.js';
import type { IPage } from '../types.js';

describe('Property tests: pipeline template engine & execution', () => {
  it('blocks sandbox escapes and preserves host globals across arbitrary probe expressions', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "args['con'+'structor']['con'+'structor']('return pro'+'cess.version')()",
          "item['__pro'+'to__']['con'+'structor']['con'+'structor']('return process')()",
          "Math = { max: () => -999 }",
          "Math.max = () => -999",
          "JSON = { parse: () => null }",
          "x = 12345",
        ),
        (probe) => {
          const out = evalExpr(probe, { args: { a: 1 }, item: { b: 2 } });
          if (probe.includes('constructor')) {
            expect(out).toBeUndefined();
          }
          // Host & VM builtins remain intact after any probe
          expect(evalExpr('Math.max(1, 5)', {})).toBe(5);
          expect(evalExpr('JSON.parse(\'{"k":1}\').k', {})).toBe(1);
          expect(evalExpr('typeof x', {})).toBe('undefined');
        },
      ),
      { numRuns: 60 },
    );
  });

  it('always reflects in-place mutations to context objects (no stale sanitize cache)', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (first, second) => {
        const item = { val: first };
        const ctx = { item };
        expect(evalExpr('String(item.val)', ctx)).toBe(first);
        item.val = second;
        expect(evalExpr('String(item.val)', ctx)).toBe(second);
      }),
      { numRuns: 100 },
    );
  });

  it('evaluates quote-bounded JS concatenation expressions instead of returning them verbatim', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 20 }).filter(
          (s) =>
            !s.includes("'") &&
            !s.includes('\\') &&
            !s.includes('\n') &&
            !s.includes('\r') &&
            !/\b(constructor|__proto__|prototype|globalThis|process|require|import|eval)\b/.test(s),
        ),
        fc.string({ maxLength: 20 }),
        (prefix, val) => {
          const out = evalExpr(`'${prefix}' + item.v + '!'`, { item: { v: val } });
          expect(out).toBe(`${prefix}${val}!`);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('preserves pipes inside JS string literals even when chained with legacy join(/)', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 15 }).filter(
          (s) =>
            !s.includes("'") &&
            !s.includes('\\') &&
            !s.includes('\n') &&
            !s.includes('\r') &&
            !s.includes('${{') &&
            !/\b(constructor|__proto__|prototype|globalThis|process|require|import|eval)\b/.test(s),
        ),
        (mid) => {
          const literal = `left|${mid}|right`;
          const out = evalExpr(`(item.missing || '${literal}') | join(/) | upper`, { item: {} });
          expect(out).toBe(literal.toUpperCase());
        },
      ),
      { numRuns: 100 },
    );
  });

  it('renders inline multiline expressions consistently with single-expression templates', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.string({ maxLength: 15 }).filter((s) => !s.includes('${{') && !s.includes('}}')), (flag, label) => {
        const ctx = { args: { flag, label } };
        const single = render("${{\n  args.flag ?\n    args.label : 'fallback'\n}}", ctx);
        const inline = render("prefix:${{\n  args.flag ?\n    args.label : 'fallback'\n}}:suffix", ctx);
        expect(inline).toBe(`prefix:${String(single)}:suffix`);
      }),
      { numRuns: 100 },
    );
  });

  it('treats join(sep) accurately for all separators including empty string', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 6 }),
        fc.string({ maxLength: 4 }).filter((s) => !s.includes("'") && !s.includes('\\') && !s.includes('|') && !s.includes(')') && !s.includes('\n')),
        (arr, sep) => {
          expect(evalExpr(`item.arr | join('${sep}')`, { item: { arr } })).toBe(arr.join(sep));
        },
      ),
      { numRuns: 100 },
    );
  });

  it('handles index sub-paths without returning raw index number', () => {
    fc.assert(
      fc.property(fc.nat({ max: 1000 }), (idx) => {
        expect(resolvePath('index', { index: idx })).toBe(idx);
        expect(resolvePath('index.foo', { index: idx })).toBeNull();
        expect(evalExpr('index.toString()', { index: idx })).toBe(String(idx));
      }),
      { numRuns: 80 },
    );
  });

  it('normalizes function expressions with or without space before parens', () => {
    fc.assert(
      fc.property(fc.boolean(), (isAsync) => {
        const src = `${isAsync ? 'async ' : ''}function(){return 1}`;
        expect(normalizeEvaluateSource(src)).toBe(src);
      }),
      { numRuns: 20 },
    );
  });

  it('stepFetch always appends query params before any URL fragment (#2738)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
        fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
        fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
        fc.boolean(),
        async (key, val, frag, hasQuery) => {
          let capturedUrl = '';
          const mockPage = {
            fetchJson: async (url: string) => {
              capturedUrl = url;
              return { ok: true };
            },
          } as unknown as IPage;
          const base = hasQuery ? `https://example.com/api?existing=1#${frag}` : `https://example.com/api#${frag}`;
          await stepFetch(mockPage, { url: base, params: { [key]: val } }, null, {});
          const hashIdx = capturedUrl.indexOf('#');
          const paramIdx = capturedUrl.indexOf(`${encodeURIComponent(key)}=`);
          expect(hashIdx).toBeGreaterThan(-1);
          expect(paramIdx).toBeGreaterThan(-1);
          expect(paramIdx).toBeLessThan(hashIdx);
          expect(capturedUrl.slice(hashIdx)).toBe(`#${frag}`);
        },
      ),
      { numRuns: 80 },
    );
  });

  it('mapConcurrent rejects invalid concurrency limits (#2407) and preserves order for valid limits', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ max: 0 }),
          fc.double({ noNaN: true }).filter((n) => !Number.isInteger(n)),
          fc.constant(NaN),
          fc.constant(Infinity),
          fc.constant(-Infinity),
        ),
        async (badLimit) => {
          await expect(mapConcurrent([1, 2], badLimit, async (x) => x)).rejects.toThrow(ArgumentError);
        },
      ),
      { numRuns: 80 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer(), { maxLength: 20 }),
        fc.integer({ min: 1, max: 10 }),
        async (items, limit) => {
          const res = await mapConcurrent(items, limit, async (x, idx) => x + idx);
          expect(res).toEqual(items.map((x, idx) => x + idx));
        },
      ),
      { numRuns: 80 },
    );
  });

  it('stepSort sorts arbitrary finite numbers (including negatives and decimals) without mutating input', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
          { maxLength: 30 },
        ),
        fc.boolean(),
        async (nums, asStrings) => {
          const input = nums.map((n, i) => ({ id: i, v: asStrings ? String(n) : n }));
          const snapshot = input.map((x) => ({ ...x }));
          const sorted = (await stepSort(null, 'v', input, {})) as Array<{ id: number; v: number | string }>;
          expect(input).toEqual(snapshot);
          expect(sorted).toHaveLength(input.length);
          for (let i = 1; i < sorted.length; i++) {
            expect(Number(sorted[i - 1].v)).toBeLessThanOrEqual(Number(sorted[i].v));
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('executePipeline invokes step handlers at least once even on negative or NaN stepRetries', async () => {
    let calls = 0;
    registerStep('__prop_noop__', async () => {
      calls++;
      return 'ok';
    });

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.integer({ min: -10, max: 0 }), fc.constant(NaN)),
        async (retries) => {
          calls = 0;
          const res = await executePipeline(null, [{ __prop_noop__: true }], { stepRetries: retries });
          expect(calls).toBe(1);
          expect(res).toBe('ok');
        },
      ),
      { numRuns: 20 },
    );
  });
});
