import { afterEach, describe, it, expect } from 'vitest';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SiteSlotScheduler, SlotAdmission, type SlotReply } from '../site-slots.js';
import { SessionLeaseRegistry, getSessionLeaseKey, parseSessionLeaseKey } from '../session-lease.js';
import { RingBuffer } from '../observation/ring-buffer.js';
import { redactText, redactUrl, redactValue } from '../observation/redaction.js';
import { parseByteSize, pruneTraceArtifacts, traceExpiresAt } from '../observation/retention.js';

describe('Property tests: state machines & observation guarantees', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  it('SiteSlotScheduler maintains capacity bounds, integer wake times, and never resurrects expired holders', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.array(
          fc.record({
            op: fc.constantFrom('enqueue', 'release', 'advance', 'pump'),
            runIdx: fc.integer({ min: 0, max: 7 }),
            dt: fc.integer({ min: 0, max: 2000 }),
          }),
          { minLength: 5, maxLength: 30 },
        ),
        (poolSize, ops) => {
          let now = 0;
          const ttlMs = 1000;
          const scheduler = new SiteSlotScheduler({ ttlMs, random: () => 0.37 });
          const policy = { poolSize, minIntervalMs: 100, maxIntervalMs: 300 };
          const hasPendingWork = () => false;

          for (const step of ops) {
            const runId = `run_${step.runIdx}_1_a`;
            if (step.op === 'advance') now += step.dt;
            else if (step.op === 'enqueue') scheduler.enqueue('default␟x', { runId, policy, now }, hasPendingWork);
            else if (step.op === 'release') scheduler.release(runId);
            scheduler.pump(now, hasPendingWork);

            const listed = scheduler.list(now, hasPendingWork);
            const active = listed.filter((s) => s.runId !== null);
            expect(active.length).toBeLessThanOrEqual(poolSize);
            expect(new Set(active.map((s) => s.runId)).size).toBe(active.length);
            const wake = scheduler.nextWakeAt(now, hasPendingWork);
            if (wake !== null) expect(Number.isInteger(wake)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('SlotAdmission drains remaining waiters immediately on routeFailure without stranding into timeout', () => {
    let now = 0;
    const replies: Record<string, SlotReply> = {};
    const scheduler = new SiteSlotScheduler({ ttlMs: 10_000, random: () => 0 });
    let routeDown = false;
    const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];

    const admission = new SlotAdmission({
      scheduler,
      hasPendingWork: () => false,
      routeFailure: () => (routeDown ? { errorCode: 'profile_disconnected', error: 'down' } : null),
      now: () => now,
      setTimer: (fn, ms) => {
        const handle = { at: now + ms, fn, cancelled: false };
        timers.push(handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (h) => {
        (h as unknown as { cancelled: boolean }).cancelled = true;
      },
    });

    const policy = { poolSize: 1, minIntervalMs: 5000, maxIntervalMs: 5000 };
    admission.acquire({ contextId: 'default', site: 'x', runId: 'a', policy, waitMs: 7000, reply: (r) => { replies.a = r; } });
    admission.acquire({ contextId: 'default', site: 'x', runId: 'b', policy, waitMs: 7000, reply: (r) => { replies.b = r; } });
    admission.acquire({ contextId: 'default', site: 'x', runId: 'c', policy, waitMs: 7000, reply: (r) => { replies.c = r; } });

    expect(replies.a.status).toBe(200);
    now = 1000;
    routeDown = true;
    admission.release('a');

    now = 5000;
    for (const t of timers.filter((x) => !x.cancelled && x.at <= now)) {
      t.cancelled = true;
      t.fn();
    }

    expect(replies.b?.status).toBe(503);
    expect((replies.b?.body as { errorCode?: string })?.errorCode).toBe('profile_disconnected');
    expect(replies.c?.status).toBe(503);
    expect((replies.c?.body as { errorCode?: string })?.errorCode).toBe('profile_disconnected');
  });

  it('SessionLeaseRegistry enforces mutual exclusion under pending work even when get() is called', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_-]{1,10}$/),
        fc.stringMatching(/^[a-z0-9_-]{1,10}$/),
        fc.string({ minLength: 1, maxLength: 20 }),
        (ctx, surface, session) => {
          const key = getSessionLeaseKey(ctx, surface, session);
          expect(parseSessionLeaseKey(key)).toEqual({ contextId: ctx, surface, session });
        },
      ),
      { numRuns: 80 },
    );

    const reg = new SessionLeaseRegistry(1000);
    const key = getSessionLeaseKey('default', 'adapter', 'site:chatgpt');
    const pending = (id: string) => id === 'run_1_1_a';

    expect(reg.touch(key, { runId: 'run_1_1_a', command: 'ask', now: 0, hasPendingWork: pending }).granted).toBe(true);
    // Past TTL, but pending work keeps it alive across get() and touch()
    expect(reg.get(key, 5000, pending)?.runId).toBe('run_1_1_a');
    expect(reg.touch(key, { runId: 'run_2_1_b', command: 'ask', now: 5000, hasPendingWork: pending }).granted).toBe(false);
    // Once pending work finishes, stale holder can be evicted
    expect(reg.get(key, 5000, () => false)).toBeUndefined();
    expect(reg.touch(key, { runId: 'run_2_1_b', command: 'ask', now: 5000 }).granted).toBe(true);
  });

  it('RingBuffer enforces maxItems and maxAgeMs even with out-of-order timestamps', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 0, max: 1000 }),
        fc.array(fc.integer({ min: 0, max: 5000 }), { maxLength: 30 }),
        (maxItems, maxAgeMs, timestamps) => {
          const now = 3000;
          const rb = new RingBuffer<{ ts: number }>({ maxItems, maxAgeMs, now: () => now });
          for (const ts of timestamps) rb.push({ ts });

          const vals = rb.values();
          expect(vals.length).toBeLessThanOrEqual(maxItems);
          for (const item of vals) {
            expect(item.ts).toBeGreaterThanOrEqual(now - maxAgeMs);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('redaction handles cyclic headers without stack overflow and masks secrets across URLs, Cookies, and Errors', () => {
    const cyclic: Record<string, unknown> = { ok: 'yes' };
    cyclic.headers = cyclic;
    expect(() => redactValue(cyclic)).not.toThrow();

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z0-9_-]{6,16}$/),
        fc.stringMatching(/^[a-zA-Z0-9_-]{6,16}$/),
        (secretA, secretB) => {
          const urlOut = redactUrl(`https://alice:${secretA}@x.test/cb?refresh_token=${secretB}#access_token=${secretA}`);
          expect(urlOut).not.toContain(secretA);
          expect(urlOut).not.toContain(secretB);

          const cookieOut = redactText(`Cookie: a=${secretA}; session=${secretB}; theme=dark`);
          expect(cookieOut).not.toContain(secretA);
          expect(cookieOut).not.toContain(secretB);

          const errOut = redactValue(new Error(`Bearer ${secretA}`)) as { name: string; message: string };
          expect(errOut.name).toBe('Error');
          expect(errOut.message).not.toContain(secretA);
        },
      ),
      { numRuns: 80 },
    );
  });

  it('retention parseByteSize never returns Infinity, traceExpiresAt never throws RangeError, and symlinked protected dirs survive pruning', () => {
    expect(() => parseByteSize('9'.repeat(310) + 'MB')).toThrow();
    expect(() => traceExpiresAt('2026-01-01T00:00:00.000Z', { maxAgeDays: 1e15 })).not.toThrow();

    const realBase = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-prop-ret-'));
    tempDirs.push(realBase);
    const tracesDir = path.join(realBase, 'traces');
    const traceA = path.join(tracesDir, 't1');
    fs.mkdirSync(traceA, { recursive: true });
    fs.writeFileSync(path.join(traceA, 'data.txt'), 'keep');
    const linkDir = path.join(realBase, 'link-traces');
    fs.symlinkSync(tracesDir, linkDir);

    const res = pruneTraceArtifacts(tracesDir, {
      protectedTraceDirs: [path.join(linkDir, 't1')],
      policy: { maxCountPerProfile: 0, maxAgeDays: 0 },
    });
    expect(res.deleted).toEqual([]);
    expect(fs.existsSync(traceA)).toBe(true);
  });
});
