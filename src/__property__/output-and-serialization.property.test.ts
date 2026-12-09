import { afterEach, describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import { render } from '../output.js';
import { normalizeOutputFormat, OUTPUT_FORMATS } from '../output-format.js';
import { ArgumentError, CliError, attachTraceReceipt, toEnvelope } from '../errors.js';
import type { ObservationTraceReceipt } from '../observation/events.js';
import { formatBytes, formatDuration } from '../download/progress.js';

function parseCsv(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

function countUnescapedPipes(line: string): number {
  let count = 0;
  let backslashes = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      backslashes++;
    } else {
      if (line[i] === '|' && backslashes % 2 === 0) count++;
      backslashes = 0;
    }
  }
  return count;
}

describe('Property tests: output formatting, errors & progress helpers', () => {
  let logSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    logSpy?.mockRestore();
    logSpy = undefined;
  });

  it('CSV output preserves exact header and cell strings across RFC-4180 special chars (#2743)', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 1, maxLength: 5 }),
        fc.array(fc.array(fc.string({ maxLength: 20 }), { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 6 }),
        (cols, rawGrid) => {
          const rows = rawGrid.map((cells) =>
            Object.fromEntries(cols.map((col, idx) => [col, cells[idx % cells.length] ?? ''])),
          );
          const emitted: string[] = [];
          logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
            emitted.push(String(args[0] ?? ''));
          });
          render(rows, { fmt: 'csv', columns: cols });
          logSpy.mockRestore();

          const parsed = parseCsv(emitted.join('\n'));
          expect(parsed).toHaveLength(rows.length + 1);
          expect(parsed[0]).toEqual(cols);
          for (let r = 0; r < rows.length; r++) {
            expect(parsed[r + 1]).toEqual(cols.map((c) => String(rows[r][c])));
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('Markdown table keeps every row single-line with equal unescaped column separators (#2059, #2375)', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 2, maxLength: 4 }),
        fc.array(fc.array(fc.string({ maxLength: 20 }), { minLength: 2, maxLength: 4 }), { minLength: 1, maxLength: 5 }),
        (cols, rawGrid) => {
          const rows = rawGrid.map((cells) =>
            Object.fromEntries(cols.map((col, idx) => [col, cells[idx % cells.length] ?? ''])),
          );
          const emitted: string[] = [];
          logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
            emitted.push(String(args[0] ?? ''));
          });
          render(rows, { fmt: 'md', columns: cols });
          logSpy.mockRestore();

          expect(emitted).toHaveLength(rows.length + 2);
          for (const line of emitted) {
            expect(line).not.toMatch(/[\r\n]/);
            expect(countUnescapedPipes(line)).toBe(cols.length + 1);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('render never throws on arrays mixing null, primitives, and records', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant(null),
            fc.constant(undefined),
            fc.integer(),
            fc.string({ maxLength: 10 }),
            fc.record({ a: fc.string({ maxLength: 8 }), b: fc.integer() }),
          ),
          { minLength: 1, maxLength: 8 },
        ),
        fc.constantFrom('csv', 'md', 'plain', 'yaml'),
        (data, fmt) => {
          logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
          expect(() => render(data, { fmt })).not.toThrow();
          logSpy.mockRestore();
        },
      ),
      { numRuns: 100 },
    );
  });

  it('normalizeOutputFormat is idempotent on valid formats and throws ArgumentError on invalid ones', () => {
    fc.assert(
      fc.property(fc.constantFrom(...OUTPUT_FORMATS, 'yml', 'markdown'), (fmt) => {
        const first = normalizeOutputFormat(fmt);
        expect(OUTPUT_FORMATS).toContain(first);
        expect(normalizeOutputFormat(first)).toBe(first);
      }),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        fc.string().filter((s) => !['table', 'plain', 'json', 'yaml', 'yml', 'md', 'markdown', 'csv'].includes(s)),
        (bad) => {
          expect(() => normalizeOutputFormat(bad)).toThrow(ArgumentError);
        },
      ),
      { numRuns: 80 },
    );
  });

  it('toEnvelope always yields non-empty code + non-zero integer exitCode, terminates on cycles, and walks .cause for trace receipts', () => {
    const receipt: ObservationTraceReceipt = {
      schemaVersion: 1,
      opencliVersion: '3.2.0',
      traceId: 'trace-1',
      status: 'failure',
      traceDir: '/tmp/trace-1',
      summaryPath: '/tmp/trace-1/summary.json',
      receiptPath: '/tmp/trace-1/receipt.json',
      createdAt: '2026-12-09T00:00:00.000Z',
    };

    fc.assert(
      fc.property(
        fc.string(),
        fc.oneof(fc.constant(0), fc.constant(NaN), fc.constant(1.5), fc.integer({ min: 1, max: 255 })),
        fc.string(),
        (code, exitCode, message) => {
          const env = toEnvelope({ code, message, exitCode });
          expect(env.ok).toBe(false);
          expect(env.error.code.trim().length).toBeGreaterThan(0);
          expect(Number.isInteger(env.error.exitCode)).toBe(true);
          expect(env.error.exitCode).not.toBe(0);
        },
      ),
      { numRuns: 100 },
    );

    const cyclic: Error & { cause?: unknown } = new Error('cyclic');
    cyclic.cause = cyclic;
    const cyclicEnv = toEnvelope(cyclic);
    expect(cyclicEnv.error.code).toBe('UNKNOWN');

    const inner = new CliError('INNER', 'inner failed', 'retry', 69);
    attachTraceReceipt(inner, receipt);
    const wrapped = new Error('outer', { cause: inner });
    expect(toEnvelope(wrapped).trace?.traceId).toBe('trace-1');

    const errno = Object.assign(new Error('missing file'), { code: 'ENOENT' });
    expect(toEnvelope(errno).error.code).toBe('UNKNOWN');
  });

  it('formatBytes and formatDuration never produce NaN or Infinity', () => {
    fc.assert(
      fc.property(fc.double(), (n) => {
        const b = formatBytes(n);
        const d = formatDuration(n);
        expect(b).not.toContain('NaN');
        expect(b).not.toContain('Infinity');
        expect(d).not.toContain('NaN');
        expect(d).not.toContain('Infinity');
      }),
      { numRuns: 150 },
    );
  });
});
