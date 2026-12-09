import { afterEach, describe, it, expect } from 'vitest';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assignKeys } from '../browser/network-key.js';
import { loadNetworkCache, saveNetworkCache, findEntry } from '../browser/network-cache.js';
import { inferShape } from '../browser/shape.js';
import { collectShapeSegments, shapeMatchesFilter } from '../browser/shape-filter.js';
import { formatSnapshot } from '../snapshotFormatter.js';
import { buildHtmlTreeJs } from '../browser/html-tree.js';
import { resolveTargetJs } from '../browser/target-resolver.js';

describe('Property tests: browser keys, cache, shape, snapshot & DOM scripts', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  it('assignKeys always produces strictly unique keys across arbitrary and malformed URLs', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            method: fc.constantFrom('GET', 'POST', 'PUT'),
            url: fc.oneof(
              fc.constant('https://a.com/x'),
              fc.constant('a.com/x#2'),
              fc.constant('a.com/x#3'),
              fc.webUrl(),
              fc.string({ maxLength: 40 }),
            ),
          }),
          { maxLength: 30 },
        ),
        (reqs) => {
          const keyed = assignKeys(reqs);
          expect(keyed).toHaveLength(reqs.length);
          expect(new Set(keyed.map((k) => k.key)).size).toBe(reqs.length);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('network-cache prevents cross-session aliasing and rejects corrupt entry elements', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-prop-nc-'));
    tempDirs.push(dir);
    saveNetworkCache('p1:s', [{ key: 'k1', url: 'https://x.com', method: 'GET', status: 200, size: 1, ct: 'application/json', body: {} }], dir);
    expect(loadNetworkCache('p1_s', { baseDir: dir }).status).toBe('missing');
    expect(loadNetworkCache('p1:s', { baseDir: dir }).status).toBe('ok');

    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-prop-nc-bad-'));
    tempDirs.push(badDir);
    fs.mkdirSync(path.join(badDir, 'browser-network'), { recursive: true });
    fs.writeFileSync(
      path.join(badDir, 'browser-network', 'ws.json'),
      JSON.stringify({ version: 1, session: 'ws', savedAt: new Date().toISOString(), entries: [null] }),
    );
    expect(loadNetworkCache('ws', { baseDir: badDir }).status).toBe('corrupt');
    expect(findEntry({ version: 1, session: 'ws', savedAt: '', entries: [] }, 'k')).toBeNull();
  });

  it('inferShape obeys UTF-8 byte budgets and round-trips keys (including `]`) through shapeMatchesFilter', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 64, max: 2048 }),
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 15 }),
          fc.oneof(fc.string({ maxLength: 10 }), fc.integer(), fc.boolean()),
          { minKeys: 1, maxKeys: 40 },
        ),
        (maxBytes, obj) => {
          const shape = inferShape(obj, { maxBytes });
          expect(Buffer.byteLength(JSON.stringify(shape), 'utf8')).toBeLessThanOrEqual(maxBytes);
          expect(collectShapeSegments(shape).has('(truncated)')).toBe(false);
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 16 }),
        (weirdKey) => {
          const shape = inferShape({ [weirdKey]: { inner: 1 } });
          expect(shapeMatchesFilter(shape, [weirdKey, 'inner'])).toBe(true);
        },
      ),
      { numRuns: 100 },
    );

    // Cyclic object termination
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => inferShape(cyc)).not.toThrow();
  });

  it('formatSnapshot never crashes or emits duplicate [@N] refs', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            depth: fc.integer({ min: 0, max: 3 }),
            role: fc.constantFrom('generic', 'list', 'listitem', 'link', 'button', 'heading', 'text'),
            label: fc.string({ maxLength: 15 }).filter((s) => !s.includes('\n') && !s.includes('\r') && !s.includes('"')),
            withRef: fc.boolean(),
          }),
          { minLength: 1, maxLength: 15 },
        ),
        (nodes) => {
          let prevDepth = 0;
          const lines = nodes.map((n, idx) => {
            const d = Math.min(n.depth, prevDepth + 1);
            prevDepth = d;
            const ref = n.withRef ? ` [ref=e${idx + 1}]` : '';
            const label = n.label ? ` "${n.label}"` : '';
            const colon = idx + 1 < nodes.length ? ':' : '';
            return `${'  '.repeat(d)}- ${n.role}${label}${ref}${colon}`;
          });
          const out = formatSnapshot(lines.join('\n'));
          const refs = [...out.matchAll(/\[@(\d+)\]/g)].map((m) => m[1]);
          expect(new Set(refs).size).toBe(refs.length);
        },
      ),
      { numRuns: 120 },
    );
  });

  it('buildHtmlTreeJs and resolveTargetJs always emit syntactically valid JS for arbitrary selectors/nth', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 30 }),
        fc.oneof(fc.integer({ min: -5, max: 100 }), fc.constant(NaN), fc.constant(4294967296)),
        (selector, nth) => {
          const htmlTreeCode = buildHtmlTreeJs({ selector });
          const targetCode = resolveTargetJs(selector, { nth });
          expect(() => new Function(`return (${htmlTreeCode})`)).not.toThrow();
          expect(() => new Function(`return (${targetCode})`)).not.toThrow();
          if (!Number.isInteger(nth)) {
            expect(targetCode).toContain('const nth = -1;');
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
