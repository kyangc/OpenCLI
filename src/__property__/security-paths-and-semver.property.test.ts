import { afterEach, describe, it, expect } from 'vitest';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { managedPluginPath } from '../plugin-path.js';
import { _satisfiesRange as satisfiesRange } from '../plugin-manifest.js';
import { downloadArticle } from '../download/article-download.js';
import { requiresYtdlp } from '../download/index.js';
import { parseJsonOrThrowLoginWall } from '../utils.js';
import { LoginWallError } from '../errors.js';
import {
  getOpenCliCacheDir,
  getOpenCliConfigDir,
  getPluginLockFilePath,
  getPluginsDir,
  getUserClisDir,
} from '../config-paths.js';

describe('Property tests: path containment, semver, article restoration & config isolation', () => {
  const tempDirs: string[] = [];
  const origConfigDir = process.env.OPENCLI_CONFIG_DIR;
  const origCacheDir = process.env.OPENCLI_CACHE_DIR;

  afterEach(() => {
    if (origConfigDir === undefined) delete process.env.OPENCLI_CONFIG_DIR;
    else process.env.OPENCLI_CONFIG_DIR = origConfigDir;
    if (origCacheDir === undefined) delete process.env.OPENCLI_CACHE_DIR;
    else process.env.OPENCLI_CACHE_DIR = origCacheDir;

    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  it('managedPluginPath guarantees direct-child containment and rejects traversal / Windows reserved names (#2649)', () => {
    const root = '/tmp/opencli-managed-plugins';

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom('.', '..', 'a/b', 'a\\b', 'c:d', 'bad*name', 'bad?name', 'a|b', 'a<b', 'a>b', 'a"b', 'trailing.', 'trailing ', 'CON', 'nul.txt', 'COM1', 'LPT9', ' lead', 'trail '),
          fc.string({ maxLength: 20 }),
        ),
        (candidate) => {
          let resolved: string | null = null;
          try {
            resolved = managedPluginPath(root, candidate);
          } catch {
            resolved = null;
          }
          if (resolved !== null) {
            expect(path.dirname(resolved)).toBe(path.resolve(root));
            const base = path.basename(resolved);
            expect(base).not.toBe('');
            expect(base).not.toBe('.');
            expect(base).not.toBe('..');
            expect(/[\\/:\x00-\x1f\x7f*?"<>|]/.test(base)).toBe(false);
            expect(/[. ]$/.test(base)).toBe(false);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('satisfiesRange preserves semver reflexivity, caret <1.0.0 rules (#2299), whitespace, ||, and fails closed on bad targets', () => {
    const semverArb = fc.tuple(fc.nat({ max: 20 }), fc.nat({ max: 20 }), fc.nat({ max: 20 }));

    fc.assert(
      fc.property(semverArb, ([maj, min, pat]) => {
        const v = `${maj}.${min}.${pat}`;
        expect(satisfiesRange(v, v)).toBe(true);
        expect(satisfiesRange(v, `=${v}`)).toBe(true);
        expect(satisfiesRange(v, `>=${v}`)).toBe(true);
        expect(satisfiesRange(v, `<=${v}`)).toBe(true);
        expect(satisfiesRange(v, `>= ${v}`)).toBe(true);
        expect(satisfiesRange(v, `^${v}`)).toBe(true);
        expect(satisfiesRange(v, `~${v}`)).toBe(true);
        expect(satisfiesRange(v, `>${v}`)).toBe(false);
        expect(satisfiesRange(v, `<${v}`)).toBe(false);
        expect(satisfiesRange(v, `${v} || >=999.0.0`)).toBe(true);
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.nat({ max: 20 }), (min, pat) => {
        expect(satisfiesRange(`0.${min + 1}.0`, `^0.${min}.${pat}`)).toBe(false);
        expect(satisfiesRange(`0.${min}.${pat + 1}`, `^0.${min}.${pat}`)).toBe(true);
        expect(satisfiesRange(`0.0.${pat + 1}`, `^0.0.${pat}`)).toBe(false);
      }),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom('>=v1.0.0', '!=1.0.0', '^bad', '>= 1.0'),
        (badRange) => {
          expect(satisfiesRange('1.0.0', badRange)).toBe(false);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('downloadArticle keeps hostile titles strictly inside output dir and restores >=11 code blocks verbatim (#2745)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('..', '../escape', '???', 'CON', 'a/b/c', '...dots...', 'Normal Title'),
        async (title) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-prop-art-'));
          tempDirs.push(dir);
          const res = await downloadArticle({ title, contentHtml: '<p>hello</p>' }, { output: dir, downloadImages: false });
          expect(res[0].status).toBe('success');
          const rel = path.relative(path.resolve(dir), path.resolve(res[0].saved));
          expect(rel.startsWith('..')).toBe(false);
          expect(path.isAbsolute(rel)).toBe(false);
        },
      ),
      { numRuns: 20 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 11, max: 14 }),
        fc.constantFrom('$&', '$$', "$'", '-', '·'),
        async (count, token) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-prop-blocks-'));
          tempDirs.push(dir);
          const codeBlocks = Array.from({ length: count }, (_, i) => ({
            lang: 'ts',
            code: `const x${i} = "${token}";\n-\nconst y${i} = ${i};`,
          }));
          // Put index 10 first so prefix-collision (`1` matching `10`) would corrupt it
          const html = codeBlocks.map((_, i) => `<p>CODEBLOCK-PLACEHOLDER-${count - 1 - i}</p>`).join('');
          const res = await downloadArticle({ title: 'Blocks', contentHtml: html, codeBlocks }, { output: dir, downloadImages: false });
          const md = fs.readFileSync(res[0].saved, 'utf8');
          for (const block of codeBlocks) {
            expect(md).toContain(`\`\`\`ts\n${block.code}\n\`\`\``);
          }
          expect(md).not.toContain('CODEBLOCK-PLACEHOLDER-');
          expect(md).not.toMatch(/\n{3,}/);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('requiresYtdlp respects domain host boundaries (never substring matching)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('notyoutube.com', 'evil-x.com', 'mybilibili.com', 'example.org'),
        fc.constantFrom('youtube.com', 'x.com', 'bilibili.com'),
        (host, tokenInPath) => {
          expect(requiresYtdlp(`https://${host}/${tokenInPath}/watch`)).toBe(false);
          expect(requiresYtdlp(`https://${tokenInPath}/watch`)).toBe(true);
          expect(requiresYtdlp(`https://m.${tokenInPath}/watch`)).toBe(true);
        },
      ),
      { numRuns: 40 },
    );
  });

  it('parseJsonOrThrowLoginWall throws LoginWallError on mixed-case HTML bodies (#2120)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('<!DOCTYPE html>', '<!doctype HTML>', '<HTML>', '  \n <Html lang="en">', '<HEAD>', '<Body>'),
        fc.string({ maxLength: 30 }),
        async (tag, bodyTail) => {
          const resp = new Response(`${tag}${bodyTail}`, { status: 200, headers: { 'content-type': 'application/json' } });
          await expect(parseJsonOrThrowLoginWall(resp, { url: 'https://example.com' })).rejects.toThrow(LoginWallError);
        },
      ),
      { numRuns: 40 },
    );
  });

  it('OPENCLI_CONFIG_DIR and OPENCLI_CACHE_DIR derive consistent subpaths (#2868)', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_-]{2,12}$/),
        fc.stringMatching(/^[a-z0-9_-]{2,12}$/),
        (cfgName, cacheName) => {
          const cfgPath = `/tmp/oc-cfg-${cfgName}`;
          const cachePath = `/tmp/oc-cache-${cacheName}`;
          process.env.OPENCLI_CONFIG_DIR = cfgPath;
          delete process.env.OPENCLI_CACHE_DIR;

          expect(getOpenCliConfigDir()).toBe(path.resolve(cfgPath));
          expect(getUserClisDir()).toBe(path.join(path.resolve(cfgPath), 'clis'));
          expect(getPluginsDir()).toBe(path.join(path.resolve(cfgPath), 'plugins'));
          expect(getPluginLockFilePath()).toBe(path.join(path.resolve(cfgPath), 'plugins.lock.json'));
          expect(getOpenCliCacheDir()).toBe(path.join(path.resolve(cfgPath), 'cache'));

          process.env.OPENCLI_CACHE_DIR = cachePath;
          expect(getOpenCliCacheDir()).toBe(path.resolve(cachePath));
        },
      ),
      { numRuns: 40 },
    );
  });
});
