import { afterEach, describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { escapeLeadingDashPositional, type DashPositionalManifestEntry } from '../cli-argv-preprocess.js';
import { coerceAndValidateArgs } from '../execution.js';
import { getCompletionsFromManifest, printCompletionScriptFast } from '../completion-fast.js';
import { isIgnorableDaemonPortEnv, DEFAULT_DAEMON_PORT } from '../constants.js';
import { ArgumentError } from '../errors.js';

describe('Property tests: CLI argv, arg validation & fast completion', () => {
  const tempDirs: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    writeSpy?.mockRestore();
    writeSpy = undefined;
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  const manifest: DashPositionalManifestEntry[] = [
    {
      site: 'boss',
      name: 'detail',
      aliases: ['show'],
      browser: true,
      args: [
        { name: 'security-id', positional: true, required: true },
        { name: 'retry', positional: false, valueRequired: true },
      ],
    },
  ];

  it('escapeLeadingDashPositional never hoists tokens after `--` and treats aliases like canonical names', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('detail', 'show'),
        fc.stringMatching(/^-[a-zA-Z0-9]{1,8}$/).filter((s) => !s.startsWith('-f') && s !== '-v' && s !== '-h'),
        fc.array(fc.constantFrom('--help', '-f', 'json', '--retry', '2', 'literal'), { minLength: 1, maxLength: 4 }),
        (cmdOrAlias, dashId, postDash) => {
          const argv = ['boss', cmdOrAlias, dashId, '--', ...postDash];
          const out = escapeLeadingDashPositional(argv, manifest);
          const firstDashDash = out.indexOf('--');
          const secondDashDash = out.indexOf('--', firstDashDash + 1);
          expect(firstDashDash).toBeGreaterThan(-1);
          expect(secondDashDash).toBeGreaterThan(firstDashDash);
          expect(out.slice(secondDashDash + 1)).toEqual(postDash);
          expect(out[firstDashDash + 1]).toBe(dashId);
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z0-9_]{1,10}$/),
        (normalId) => {
          const argv = ['boss', 'detail', normalId, '-f', 'json'];
          expect(escapeLeadingDashPositional(argv, manifest)).toEqual(argv);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('coerceAndValidateArgs rejects booleans, empty/whitespace, NaN, and non-integers for int/number (#2300)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.boolean(),
          fc.constant(''),
          fc.constant('   \t\n '),
          fc.constant('NaN'),
          fc.constant('Infinity'),
          fc.constant('abc'),
        ),
        (bad) => {
          expect(() => coerceAndValidateArgs([{ name: 'limit', type: 'int' }], { limit: bad })).toThrow(ArgumentError);
          expect(() => coerceAndValidateArgs([{ name: 'ratio', type: 'number' }], { ratio: bad })).toThrow(ArgumentError);
        },
      ),
      { numRuns: 80 },
    );

    fc.assert(
      fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }).filter((n) => !Number.isInteger(n)), (flt) => {
        expect(() => coerceAndValidateArgs([{ name: 'limit', type: 'int' }], { limit: String(flt) })).toThrow(ArgumentError);
      }),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(fc.integer({ min: -1e9, max: 1e9 }), (n) => {
        expect(coerceAndValidateArgs([{ name: 'limit', type: 'int' }], { limit: String(n) }).limit).toBe(n);
      }),
      { numRuns: 80 },
    );
  });

  it('printCompletionScriptFast handles only own shell keys and ignores prototype keys', () => {
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    for (const valid of ['bash', 'zsh', 'fish']) {
      expect(printCompletionScriptFast(valid)).toBe(true);
    }

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom('toString', 'valueOf', 'constructor', '__proto__', 'hasOwnProperty'),
          fc.string().filter((s) => s !== 'bash' && s !== 'zsh' && s !== 'fish'),
        ),
        (unknownShell) => {
          writeSpy!.mockClear();
          expect(printCompletionScriptFast(unknownShell)).toBe(false);
          expect(writeSpy).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 80 },
    );
  });

  it('getCompletionsFromManifest safely falls back (returns null) on malformed manifest arrays (#2298)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('[null]'),
          fc.constant('[123]'),
          fc.constant('[{"site":123,"name":"x"}]'),
          fc.constant('[{"site":"twitter"}]'),
          fc.string().filter((s) => {
            try {
              const p = JSON.parse(s);
              return !Array.isArray(p);
            } catch {
              return true;
            }
          }),
        ),
        (raw) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-prop-comp-'));
          tempDirs.push(dir);
          const p = path.join(dir, 'cli-manifest.json');
          fs.writeFileSync(p, raw, 'utf-8');
          expect(getCompletionsFromManifest([], 1, [p])).toBeNull();
        },
      ),
      { numRuns: 40 },
    );
  });

  it('isIgnorableDaemonPortEnv accepts only unset, whitespace, or DEFAULT_DAEMON_PORT (#2074)', () => {
    expect(isIgnorableDaemonPortEnv(undefined)).toBe(true);
    expect(isIgnorableDaemonPortEnv('')).toBe(true);
    expect(isIgnorableDaemonPortEnv('   ')).toBe(true);
    expect(isIgnorableDaemonPortEnv(String(DEFAULT_DAEMON_PORT))).toBe(true);

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }).filter((p) => p !== DEFAULT_DAEMON_PORT),
        (port) => {
          expect(isIgnorableDaemonPortEnv(String(port))).toBe(false);
        },
      ),
      { numRuns: 80 },
    );
  });
});
