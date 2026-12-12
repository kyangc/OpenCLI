import { Command, InvalidArgumentError } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getOpenCliCacheDir } from '../config-paths.js';
import { DEFAULT_BROWSER_CONNECT_TIMEOUT } from '../browser/config.js';
import { bindTab, BrowserCommandError, sendCommand } from '../browser/daemon-client.js';
import { fetchDaemonStatus, type DaemonSessionActivity } from '../browser/daemon-transport.js';
import { buildFindJs, buildSemanticFindJs, buildSemanticLocatorWaitJs, isFindError, type FindError, type FindResult, type SemanticFindOptions } from '../browser/find.js';
import { buildHtmlTreeJs, type HtmlTreeResult } from '../browser/html-tree.js';
import { DEFAULT_TTL_MS, findEntry, loadNetworkCache, saveNetworkCache, type CachedNetworkEntry } from '../browser/network-cache.js';
import { NETWORK_INTERCEPTOR_JS } from '../browser/network-interceptor.js';
import { assignKeys } from '../browser/network-key.js';
import { sanitizeCapturedRequest, sanitizeCapturedUrl, type SafeNetworkRequest } from '../browser/network-request.js';
import { profileRouteParams, resolveProfileSelection, type ProfileSelection } from '../browser/profile.js';
import { parseFilter, shapeMatchesFilter } from '../browser/shape-filter.js';
import { inferShape } from '../browser/shape.js';
import { TargetError, type TargetErrorCode } from '../browser/target-errors.js';
import { getAttributesResolvedJs, getTextResolvedJs, getValueResolvedJs, isAutocompleteResolvedJs, resolveTargetJs, selectResolvedJs, type ResolveOptions, type TargetMatchLevel } from '../browser/target-resolver.js';
import { EXIT_CODES, getErrorMessage } from '../errors.js';
import { installCommanderNamespaceStructuredHelp } from '../help.js';
import { log } from '../logger.js';
import type { BrowserWindowMode } from '../runtime.js';
import type { BrowserDownloadWaitResult, IPage, ScreenshotOptions } from '../types.js';


import { emitHook, type HookContext } from '../hooks.js';
import { getSessionLeaseKey, parseSessionLeaseKey, type SessionLeaseHolder } from '../session-lease.js';
import { captureCommandOutput, type CommandOutputCapture, emitFailure, emitResult } from '../command-output.js';
const BROWSER_TAB_OPTION_DESCRIPTION = 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"';
const FOLLOW_POLL_MS = 1_000;

type BrowserNetworkItem = {
  url: string;
  method: string;
  status: number;
  size: number;
  ct: string;
  body: unknown;
  /** Full body size in chars before any capture-layer truncation. */
  bodyFullSize?: number;
  /** True when the capture layer had to cap the stored body to protect memory. */
  bodyTruncated?: boolean;
  /** Epoch milliseconds when the request was observed. */
  timestamp?: number;
  /** Sanitized request context captured by CDP. */
  request?: SafeNetworkRequest;
};

function parseDurationMs(raw: unknown, flagName: string): number | null | { error: string } {
  if (raw === undefined || raw === null || raw === '') return null;
  const str = String(raw).trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(str);
  if (!match) return { error: `--${flagName} must be a duration like 500ms, 30s, 2m, got "${str}"` };
  const multiplier = match[2] === 'h' ? 3_600_000 : match[2] === 'm' ? 60_000 : match[2] === 's' ? 1_000 : 1;
  return Math.round(Number.parseFloat(match[1]) * multiplier);
}

function timestampFromRaw(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Date.now();
}

function toIsoTimestamp(timestamp: unknown): string | undefined {
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
    ? new Date(timestamp).toISOString()
    : undefined;
}

interface ExtensionSessionEntry {
  session: string;
  surface: string;
  kind: string;
  ownership: string;
  lifecycle: string;
  windowRole: string | null;
  contextId: string;
  windowId: number;
  tabs: Array<{ page?: string; url?: string; title?: string; active: boolean }>;
  lastActivityAt: number | null;
  idleDeadlineAt: number | null;
}

function formatSessionRow(base: {
  session: string;
  surface: string;
  kind: string;
  ownership: string;
  lifecycle: string;
  windowRole: string | null;
  contextId: string;
  windowId: number;
  tabs: ExtensionSessionEntry['tabs'];
  lastActivityMs: number;
  idleDeadlineAt: number | null;
  lease?: SessionLeaseHolder;
  activity?: DaemonSessionActivity;
}) {
  const { lease, activity, lastActivityMs } = base;
  return {
    session: base.session,
    surface: base.surface,
    kind: base.kind,
    ownership: base.ownership,
    lifecycle: base.lifecycle,
    windowRole: base.windowRole,
    contextId: base.contextId,
    windowId: base.windowId,
    tabs: base.tabs,
    pid: lease?.pid ?? activity?.pid ?? null,
    inFlight: activity?.inFlight ?? false,
    lastCommand: activity?.command ?? lease?.command ?? null,
    lastActivityAt: lastActivityMs > 0 ? (toIsoTimestamp(lastActivityMs) ?? null) : null,
    idleDeadlineAt: toIsoTimestamp(base.idleDeadlineAt) ?? null,
    activeLease: lease ? {
      runId: lease.runId,
      command: lease.command,
      pid: lease.pid,
      startedAt: toIsoTimestamp(lease.startedAt) ?? null,
      lastSeenAt: toIsoTimestamp(lease.lastSeenAt) ?? null,
    } : null,
  };
}

function buildSessionList(opts: {
  extensionSessions: ExtensionSessionEntry[];
  sessionLeases?: Array<{ key: string } & SessionLeaseHolder>;
  sessionActivity?: DaemonSessionActivity[];
  fallbackContextId?: string;
  contextFilter?: string;
  surfaceFilter?: 'browser' | 'adapter';
}) {
  const leasesByKey = new Map((opts.sessionLeases ?? []).map((entry) => [entry.key, entry]));
  const activityByKey = new Map((opts.sessionActivity ?? []).map((entry) => [entry.key, entry]));
  const seenKeys = new Set<string>();

  const lookupByKeys = <T>(map: Map<string, T>, contextId: string, surface: string, session: string): { key: string; value?: T } => {
    const primary = getSessionLeaseKey(contextId, surface, session);
    if (map.has(primary)) return { key: primary, value: map.get(primary) };
    if (opts.fallbackContextId && opts.fallbackContextId !== contextId) {
      const secondary = getSessionLeaseKey(opts.fallbackContextId, surface, session);
      if (map.has(secondary)) return { key: secondary, value: map.get(secondary) };
    }
    return { key: primary, value: undefined };
  };

  const rows = opts.extensionSessions
    .filter((entry) => !opts.surfaceFilter || entry.surface === opts.surfaceFilter)
    .map((entry) => {
      const ctx = entry.contextId || opts.fallbackContextId || 'default';
      const leaseMatch = lookupByKeys(leasesByKey, ctx, entry.surface, entry.session);
      const activityMatch = lookupByKeys(activityByKey, ctx, entry.surface, entry.session);
      seenKeys.add(leaseMatch.key);
      seenKeys.add(activityMatch.key);
      return formatSessionRow({
        ...entry,
        lastActivityMs: Math.max(entry.lastActivityAt ?? 0, activityMatch.value?.lastActivityAt ?? 0, leaseMatch.value?.lastSeenAt ?? 0),
        lease: leaseMatch.value,
        activity: activityMatch.value,
      });
    });

  for (const lease of opts.sessionLeases ?? []) {
    if (seenKeys.has(lease.key)) continue;
    const parsed = parseSessionLeaseKey(lease.key);
    if (!parsed) continue;
    if (opts.contextFilter && parsed.contextId !== opts.contextFilter) continue;
    if (opts.surfaceFilter && parsed.surface !== opts.surfaceFilter) continue;
    const activity = activityByKey.get(lease.key);
    rows.push(formatSessionRow({
      session: parsed.session,
      surface: parsed.surface,
      kind: 'lease',
      ownership: 'unknown',
      lifecycle: 'daemon-lease',
      windowRole: null,
      contextId: parsed.contextId,
      windowId: -1,
      tabs: [],
      lastActivityMs: Math.max(activity?.lastActivityAt ?? 0, lease.lastSeenAt ?? 0),
      idleDeadlineAt: null,
      lease,
      activity,
    }));
  }

  return rows.sort((a, b) => a.surface.localeCompare(b.surface) || a.session.localeCompare(b.session));
}

function filterByTimeWindow<T extends { timestamp?: number }>(items: T[], opts: { sinceMs?: number | null; untilMs?: number | null }, now: number = Date.now()): T[] {
  const sinceTs = opts.sinceMs != null ? now - opts.sinceMs : undefined;
  const untilTs = opts.untilMs != null ? now - opts.untilMs : undefined;
  return items.filter((item) => {
    const ts = item.timestamp ?? now;
    if (sinceTs !== undefined && ts < sinceTs) return false;
    if (untilTs !== undefined && ts > untilTs) return false;
    return true;
  });
}

export function selectFreshByTimestamp<T extends { timestamp?: unknown }>(
  items: T[],
  lastSeenTs: number,
): { fresh: T[]; lastSeenTs: number } {
  const fresh = items.filter((item) => Number(item.timestamp ?? 0) > lastSeenTs);
  const nextSeenTs = fresh.length > 0
    ? Math.max(lastSeenTs, ...fresh.map((item) => Number(item.timestamp ?? 0)).filter(Number.isFinite))
    : lastSeenTs;
  return { fresh, lastSeenTs: nextSeenTs };
}

async function captureNetworkItems(page: import('../types.js').IPage): Promise<BrowserNetworkItem[]> {
  if (page.readNetworkCapture) {
    const raw = await page.readNetworkCapture();
    if (Array.isArray(raw) && raw.length > 0) {
      return (raw as Array<Record<string, unknown>>).map((e) => {
        const preview = (e.responsePreview as string) ?? null;
        let body: unknown = null;
        if (preview) {
          try { body = JSON.parse(preview); } catch { body = preview; }
        }
        const fullSize = typeof e.responseBodyFullSize === 'number'
          ? (e.responseBodyFullSize as number)
          : (preview ? preview.length : 0);
        const truncated = e.responseBodyTruncated === true;
        const request = sanitizeCapturedRequest({
          headers: e.requestHeaders,
          bodyKind: e.requestBodyKind,
          bodyPreview: e.requestBodyPreview,
          bodyFullSize: e.requestBodyFullSize,
          bodyTruncated: e.requestBodyTruncated,
        });
        return {
          url: sanitizeCapturedUrl((e.url as string) || ''),
          method: (e.method as string) || 'GET',
          status: (e.responseStatus as number) || 0,
          size: fullSize,
          ct: (e.responseContentType as string) || '',
          body,
          bodyFullSize: fullSize,
          bodyTruncated: truncated,
          timestamp: timestampFromRaw(e.timestamp),
          ...(request ? { request } : {}),
        };
      });
    }
  }
  const raw = await page.evaluate(`(function(){ var out = window.__opencli_net || []; window.__opencli_net = []; return JSON.stringify(out); })()`) as string;
  try {
    const parsed = JSON.parse(raw) as BrowserNetworkItem[];
    return parsed.map((item) => ({
      ...item,
      url: sanitizeCapturedUrl(item.url),
      timestamp: timestampFromRaw(item.timestamp),
    }));
  } catch {
    if (process.env.OPENCLI_VERBOSE) log.warn(`[network] Failed to parse interceptor buffer: ${typeof raw === 'string' ? raw.slice(0, 200) : String(raw)}`);
    return [];
  }
}

/** Drop static-resource / telemetry noise so agents see only API-shaped traffic. */
function filterNetworkItems<T extends Pick<BrowserNetworkItem, 'url' | 'ct'>>(items: T[]): T[] {
  return items.filter((r) => {
    const ct = r.ct?.toLowerCase() ?? '';
    return (
      (ct.includes('json') || ct.includes('xml') || ct.includes('text/plain') || ct.includes('javascript') || ct.includes('text/x-component') || /\/rsc-action(?:\/|\?|$)/i.test(r.url)) &&
      !/\.(js|css|png|jpg|gif|svg|woff|ico|map)(\?|$)/i.test(r.url) &&
      !/analytics|tracking|telemetry|beacon|pixel|gtag|fbevents/i.test(r.url)
    );
  });
}

/** Exit codes by network error code — usage errors vs runtime failures. */
const NETWORK_ERROR_EXIT: Record<string, number> = {
  invalid_args: EXIT_CODES.USAGE_ERROR,
  invalid_filter: EXIT_CODES.USAGE_ERROR,
  invalid_max_body: EXIT_CODES.USAGE_ERROR,
};

/** Emit a structured error JSON so agents can branch on `error.code` without regex. */
function emitNetworkError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  emitFailure({ code, message, ...extra }, NETWORK_ERROR_EXIT[code] ?? EXIT_CODES.GENERIC_ERROR);
}

type BrowserTargetState = {
  defaultPage?: string;
  updatedAt: string;
};

type BrowserTabSummary = {
  page?: string;
};

function getBrowserTargetStatePath(scope: string): string {
  const safeSession = scope.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return path.join(getOpenCliCacheDir(), 'browser-state', `${safeSession}.json`);
}

function loadBrowserTargetState(scope: string): BrowserTargetState | null {
  try {
    const raw = fs.readFileSync(getBrowserTargetStatePath(scope), 'utf-8');
    const parsed = JSON.parse(raw) as BrowserTargetState | null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function saveBrowserTargetState(defaultPage: string | undefined, scope: string): void {
  const target = getBrowserTargetStatePath(scope);
  if (!defaultPage) {
    fs.rmSync(target, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ defaultPage, updatedAt: new Date().toISOString() }), 'utf-8');
}

function hasBrowserTabTarget(tabs: unknown[], targetPage: string): boolean {
  return tabs.some((tab) => {
    return typeof tab === 'object'
      && tab !== null
      && 'page' in tab
      && typeof (tab as BrowserTabSummary).page === 'string'
      && (tab as BrowserTabSummary).page === targetPage;
  });
}

async function resolveBrowserTargetInSession(
  page: import('../types.js').IPage,
  targetPage: string,
  opts: { scope: string; source: 'explicit' | 'saved' },
): Promise<string | undefined> {
  const candidate = targetPage.trim();
  if (!candidate) return undefined;

  let tabs: unknown[];
  try {
    tabs = await page.tabs();
  } catch (err) {
    if (opts.source === 'saved') {
      saveBrowserTargetState(undefined, opts.scope);
      return undefined;
    }
    throw new Error(
      `Target tab ${candidate} could not be validated in the current browser session. ` +
      'The Browser Bridge session may have restarted; re-run "opencli browser tab list" and choose a current target.',
      { cause: err },
    );
  }

  if (Array.isArray(tabs) && hasBrowserTabTarget(tabs, candidate)) {
    return candidate;
  }

  if (opts.source === 'saved') {
    saveBrowserTargetState(undefined, opts.scope);
    return undefined;
  }

  throw new Error(
    `Target tab ${candidate} is not part of the current browser session. ` +
    'The Browser Bridge session may have restarted; re-run "opencli browser tab list" and choose a current target.',
  );
}

function getBrowserScope(session: string, contextId?: string): string {
  return contextId ? `${contextId}:${session}` : session;
}

async function resolveStoredBrowserTarget(page: import('../types.js').IPage, scope: string): Promise<string | undefined> {
  const defaultPage = loadBrowserTargetState(scope)?.defaultPage?.trim();
  if (!defaultPage) return undefined;
  return resolveBrowserTargetInSession(page, defaultPage, { scope, source: 'saved' });
}

/** Create a browser page for browser commands. Uses a named browser session for continuity. */
async function getBrowserPage(
  session: string,
  targetPage?: string,
  profileSelection?: ProfileSelection,
  opts: { windowMode?: BrowserWindowMode } = {},
): Promise<import('../types.js').IPage> {
  const { BrowserBridge } = await import('../browser/index.js');
  const bridge = new BrowserBridge();
  // Internal GC timeout for browser sessions. Not the per-command runtime timeout.
  const envTimeout = process.env.OPENCLI_BROWSER_IDLE_TIMEOUT;
  const idleTimeout = envTimeout ? parseInt(envTimeout, 10) : undefined;
  const page = await bridge.connect({
    timeout: DEFAULT_BROWSER_CONNECT_TIMEOUT,
    session,
    surface: 'browser',
    ...profileRouteParams(profileSelection),
    ...(idleTimeout && idleTimeout > 0 && { idleTimeout }),
    windowMode: opts.windowMode ?? getBrowserWindowMode(undefined, 'foreground'),
  });
  const targetScope = getBrowserScope(session, profileSelection?.contextId);
  const resolvedTargetPage = targetPage
    ? await resolveBrowserTargetInSession(page, targetPage, { scope: targetScope, source: 'explicit' })
    : await resolveStoredBrowserTarget(page, targetScope);
  if (resolvedTargetPage) {
    if (!page.setActivePage) {
      throw new Error('This browser session does not support explicit tab targeting');
    }
    page.setActivePage(resolvedTargetPage);
  }
  return page;
}

function getBrowserWindowMode(command: Command | undefined, defaultMode: BrowserWindowMode): BrowserWindowMode {
  const optionRaw = getCommandOption(command, 'window');
  if (optionRaw !== undefined && optionRaw !== '') {
    if (optionRaw === 'foreground' || optionRaw === 'background') return optionRaw;
    throw new Error(`--window must be one of: foreground, background. Received: "${String(optionRaw)}"`);
  }
  const envRaw = process.env.OPENCLI_WINDOW;
  if (envRaw !== undefined && envRaw !== '') {
    if (envRaw === 'foreground' || envRaw === 'background') return envRaw;
    throw new Error(`OPENCLI_WINDOW must be one of: foreground, background. Received: "${envRaw}"`);
  }
  return defaultMode;
}

function addBrowserTabOption(command: Command): Command {
  return command.option('--tab <targetId>', BROWSER_TAB_OPTION_DESCRIPTION);
}

function getBrowserTargetId(command?: Command): string | undefined {
  if (!command) return undefined;
  const opts = command.optsWithGlobals ? command.optsWithGlobals() : command.opts();
  return typeof opts.tab === 'string' && opts.tab.trim() ? opts.tab.trim() : undefined;
}

function getCommandOption(command: Command | undefined, option: string): unknown {
  let current: Command | undefined = command;
  while (current) {
    const opts = current.opts();
    if (Object.prototype.hasOwnProperty.call(opts, option) && opts[option] !== undefined) return opts[option];
    current = current.parent as Command | undefined;
  }
  return undefined;
}

function getBrowserSession(command?: Command): string {
  const raw = getCommandOption(command, 'session');
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  throw Object.assign(new Error('Page commands require --session <name>.'), { code: 'usage_error' });
}

function getBrowserProfileSelection(command?: Command): ProfileSelection | undefined {
  const raw = getCommandOption(command, 'profile');
  return resolveProfileSelection(typeof raw === 'string' && raw.trim() ? raw.trim() : undefined);
}

function getPageSession(page: import('../types.js').IPage): string {
  const session = (page as unknown as { session?: unknown }).session;
  if (typeof session === 'string' && session.trim()) return session.trim();
  throw new Error('Browser page is missing a session');
}

function getPageScope(page: import('../types.js').IPage): string {
  // Scope is keyed by the SELECTED profile (explicit or preferred), matching
  // getBrowserPage's targetScope — reading only the explicit contextId would
  // save and look up the remembered tab under different keys whenever the
  // profile came from the config default.
  const { contextId, preferredContextId } = page as unknown as { contextId?: unknown; preferredContextId?: unknown };
  const selected = typeof contextId === 'string' && contextId.trim()
    ? contextId.trim()
    : (typeof preferredContextId === 'string' && preferredContextId.trim() ? preferredContextId.trim() : undefined);
  return getBrowserScope(getPageSession(page), selected);
}

type SnapshotSource = 'dom' | 'ax';

function snapshotMetricText(snapshot: unknown): string {
  return typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot, null, 2);
}

function snapshotMetrics(snapshot: unknown, elapsedMs: number): Record<string, unknown> {
  const text = snapshotMetricText(snapshot);
  const interactiveMatch = text.match(/^interactive:\s*(\d+)\s*$/m);
  return {
    ok: true,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text ? text.split(/\r?\n/).length : 0,
    approx_tokens: Math.ceil(text.length / 4),
    refs: (text.match(/(^|\n)\s*\[\d+\]/g) ?? []).length,
    frame_sections: (text.match(/(^|\n)frame /g) ?? []).length,
    ...(interactiveMatch ? { interactive: Number(interactiveMatch[1]) } : {}),
    elapsed_ms: elapsedMs,
  };
}

async function snapshotSourceMetrics(page: IPage, source: SnapshotSource): Promise<Record<string, unknown>> {
  const started = Date.now();
  try {
    const snapshot = await page.snapshot({ viewportExpand: 2000, source });
    return snapshotMetrics(snapshot, Date.now() - started);
  } catch (err) {
    return {
      ok: false,
      elapsed_ms: Date.now() - started,
      error: {
        ...(err instanceof Error && 'code' in err ? { code: String((err as { code?: unknown }).code) } : {}),
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function resolveBrowserTabTarget(targetId?: string, opts?: { tab?: string } | Command): string | undefined {
  if (typeof targetId === 'string' && targetId.trim()) return targetId.trim();
  const tab = opts instanceof Command ? opts.opts().tab : opts?.tab;
  if (typeof tab === 'string' && tab.trim()) return tab.trim();
  return undefined;
}

function parsePositiveIntOption(val: string | undefined, label: string, fallback: number): number {
  if (val === undefined) return fallback;
  const parsed = parseInt(val, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    emitFailure(`[cli] Invalid ${label}="${val}", using default ${fallback}`);
    return fallback;
  }
  return parsed;
}

function parseScreenshotDim(val: string, label: string): number {
  if (!/^\d+$/.test(val)) {
    throw new InvalidArgumentError(`--${label} must be a positive integer (got "${val}")`);
  }
  const parsed = parseInt(val, 10);
  if (parsed <= 0) {
    throw new InvalidArgumentError(`--${label} must be a positive integer (got "${val}")`);
  }
  return parsed;
}


class StructuredBrowserFailure extends Error {
  constructor(readonly payload: Record<string, unknown>, readonly exitCode: number = EXIT_CODES.USAGE_ERROR) {
    super(String(payload.message ?? ''));
  }
}

export function registerBrowserCommands(program: Command): Command {
  const browser = program.command('browser')
    .option('--session <name>', 'Page session (required for page commands)')
    .option('--window <mode>', 'Browser window mode: foreground or background')
    .description('Inspect pages, interact with elements, and manage Chrome resources');
  const originalBrowserDescription = browser.description();

  async function resolveRef(
    page: IPage,
    ref: string,
    opts: ResolveOptions = {},
  ): Promise<{ matches_n: number; match_level: TargetMatchLevel }> {
    const resolution = await page.evaluate(resolveTargetJs(ref, opts)) as
      | { ok: true; matches_n: number; match_level: TargetMatchLevel }
      | { ok: false; code: TargetErrorCode; message: string; hint: string; candidates?: string[]; matches_n?: number };
    if (!resolution.ok) {
      throw new TargetError({
        code: resolution.code,
        message: resolution.message,
        hint: resolution.hint,
        candidates: resolution.candidates,
        matches_n: resolution.matches_n,
      });
    }
    return { matches_n: resolution.matches_n, match_level: resolution.match_level };
  }

  function parseNonNegInt(raw: unknown, flag: string, code = 'usage_error', opts: { positive?: boolean } = {}): number | null {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw);
    const valid = /^\d+$/.test(str) && (!opts.positive || Number.parseInt(str, 10) > 0);
    if (!valid) {
      throw new StructuredBrowserFailure({
        code,
        message: `${flag} must be a ${opts.positive ? 'positive' : 'non-negative'} integer, got "${str}"`,
      }, EXIT_CODES.USAGE_ERROR);
    }
    return Number.parseInt(str, 10);
  }

  function resolveNthOpts(raw: unknown, flag = '--nth'): ResolveOptions {
    const n = parseNonNegInt(raw, flag);
    return n !== null ? { nth: n } : {};
  }

  function parseTimeWindowOrThrow(opts: { since?: unknown; until?: unknown }, errorExit: number = EXIT_CODES.USAGE_ERROR) {
    const sinceMs = parseDurationMs(opts.since, 'since');
    if (sinceMs && typeof sinceMs === 'object') throw new StructuredBrowserFailure({ code: 'invalid_since', message: sinceMs.error }, errorExit);
    const untilMs = parseDurationMs(opts.until, 'until');
    if (untilMs && typeof untilMs === 'object') throw new StructuredBrowserFailure({ code: 'invalid_until', message: untilMs.error }, errorExit);
    return { sinceMs, untilMs };
  }

  async function ensureNetworkCapture(page: IPage): Promise<void> {
    if (!(await page.startNetworkCapture?.())) {
      try { await page.evaluate(NETWORK_INTERCEPTOR_JS); } catch { /* non-fatal */ }
    }
  }

  function browserLifecycle<Args extends unknown[]>(action: (...args: Args) => Promise<unknown>) {
    return async (...args: Args) => {
      const command = args.at(-1) instanceof Command ? args.at(-1) as Command : undefined;
      const names: string[] = [];
      for (let node = command; node && node !== browser; node = node.parent ?? undefined) names.unshift(node.name());
      const hookArgs: Record<string, unknown> = { ...command?.optsWithGlobals() };
      command?.registeredArguments.forEach((argument, index) => {
        hookArgs[argument.name()] = command.processedArgs[index];
      });
      const context: HookContext = { command: ['browser', ...names].join('/'), args: hookArgs, startedAt: Date.now() };
      const output: CommandOutputCapture = {};
      await emitHook('onBeforeExecute', context);
      try {
        await captureCommandOutput(output, () => action(...args));
      } catch (error) {
        context.error = error;
        throw error;
      } finally {
        context.error ??= output.error;
        context.finishedAt = Date.now();
        await emitHook('onAfterExecute', context, output.result);
      }
    };
  }

  /** Wrap browser actions with error handling and optional --json output */
  function browserAction<Args extends unknown[]>(fn: (page: IPage, ...args: Args) => Promise<unknown>) {
    return browserLifecycle(async (...args: Args) => {
      try {
        const command = args.at(-1) instanceof Command ? args.at(-1) as Command : undefined;
        const page = await getBrowserPage(
          getBrowserSession(command),
          getBrowserTargetId(command),
          getBrowserProfileSelection(command),
          { windowMode: getBrowserWindowMode(command, 'foreground') },
        );
        await fn(page, ...args);
      } catch (err) {
        if (err instanceof StructuredBrowserFailure) {
          emitFailure(err.payload, err.exitCode);
        } else if (getErrorMessage(err).toLowerCase().includes('javascript dialog')) {
          emitFailure({
            code: 'javascript_dialog_open',
            message: getErrorMessage(err),
            hint: 'Handle the modal first: opencli browser dialog accept (or dismiss). Use --text for prompt dialogs.',
          });
        } else {
          emitFailure(err);
        }
      }
    });
  }

  for (const [name, desc, run] of [
    ['bind', 'Bind the current Chrome tab/window to the browser session named by <session>', async (session: string, contextId?: string) => {
      const data = await bindTab(session, { ...(contextId && { contextId }) });
      saveBrowserTargetState(undefined, getBrowserScope(session, contextId));
      emitResult({ session, ...((data && typeof data === 'object') ? data as Record<string, unknown> : { data }) });
    }],
    ['unbind', 'Detach the bound browser session named by <session> without closing the user tab/window', async (session: string, contextId?: string) => {
      await sendCommand('close-window', { session, surface: 'browser', ...(contextId && { contextId }) });
      saveBrowserTargetState(undefined, getBrowserScope(session, contextId));
      emitResult({ unbound: true, session });
    }],
  ] as const) {
    browser.command(name).description(desc).action(browserLifecycle(async (optsOrCommand: unknown, maybeCommand?: Command) => {
      const command = optsOrCommand instanceof Command ? optsOrCommand : maybeCommand;
      try {
        const session = getBrowserSession(command);
        const profileSelection = getBrowserProfileSelection(command);
        const { BrowserBridge } = await import('../browser/index.js');
        await new BrowserBridge().connect({ timeout: DEFAULT_BROWSER_CONNECT_TIMEOUT, session, surface: 'browser', ...profileRouteParams(profileSelection) });
        await run(session, profileSelection?.contextId);
      } catch (err) { emitFailure(err); }
    }));
  }

  const browserSession = browser
    .command('session')
    .description('Inspect active automation sessions, bound tabs, and process holders');

  browserSession.command('list')
    .description('List active automation sessions, bound tabs, and active daemon leases')
    .option('--surface <surface>', 'Filter by surface: browser or adapter')
    .action(async (opts: { surface?: string }, command: Command) => {
      try {
        const rawSurface = opts.surface?.trim();
        if (rawSurface && rawSurface !== 'browser' && rawSurface !== 'adapter') {
          emitFailure({
            code: 'invalid_surface',
            message: `--surface must be "browser" or "adapter", got "${rawSurface}"`,
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const surfaceFilter = rawSurface as ('browser' | 'adapter') | undefined;
        const profileSelection = getBrowserProfileSelection(command);
        const route = profileRouteParams(profileSelection);
        const status = await fetchDaemonStatus(route);
        if (!status) {
          emitResult({
            daemonRunning: false,
            extensionConnected: false,
            ...(profileSelection?.contextId ? { contextId: profileSelection.contextId } : {}),
            ...(surfaceFilter ? { surface: surfaceFilter } : {}),
            sessions: [],
          });
          return;
        }

        let extensionSessions: ExtensionSessionEntry[] = [];
        let extensionSessionsSupported = true;
        let extensionHint: string | undefined;
        if (status.extensionConnected && !status.profileRequired && !status.profileDisconnected) {
          try {
            const data = await sendCommand('sessions', route) as { sessions?: ExtensionSessionEntry[] } | undefined;
            if (Array.isArray(data?.sessions)) extensionSessions = data.sessions;
          } catch (err) {
            const code = err instanceof BrowserCommandError ? err.code : undefined;
            const message = err instanceof Error ? err.message : String(err);
            if (code === 'session_required' || /session is required|unknown action/i.test(message)) {
              extensionSessionsSupported = false;
              extensionHint = 'Browser Bridge extension does not support live session listing yet; showing daemon-tracked leases only. Update the extension for tab-level session details.';
            } else {
              throw err;
            }
          }
        }

        const sessions = buildSessionList({
          extensionSessions,
          sessionLeases: status.sessionLeases,
          sessionActivity: status.sessionActivity,
          fallbackContextId: status.contextId,
          contextFilter: route.contextId ?? status.contextId,
          surfaceFilter,
        });

        emitResult({
          daemonRunning: true,
          extensionConnected: status.extensionConnected,
          ...(!extensionSessionsSupported ? { extensionSessionsSupported: false, hint: extensionHint } : {}),
          ...(status.contextId ?? profileSelection?.contextId ? { contextId: status.contextId ?? profileSelection?.contextId } : {}),
          ...(status.profileRequired ? { profileRequired: true } : {}),
          ...(status.profileDisconnected ? { profileDisconnected: true } : {}),
          ...(surfaceFilter ? { surface: surfaceFilter } : {}),
          sessions,
        });
      } catch (err) {
        emitFailure(err);
      }
    });

  const browserTab = browser
    .command('tab')
    .description('Tab management — list, create, and close tabs in the browser session');

  browserTab.command('list')
    .description('List tabs in the browser session with target IDs')
    .action(browserAction(async (page) => {
      const tabs = await page.tabs();
      emitResult(tabs);
    }));

  browserTab.command('new')
    .argument('[url]', 'Optional URL to open in the new tab')
    .description('Create a new tab and print its target ID')
    .action(browserAction(async (page, url?: string) => {
      if (!page.newTab) {
        throw new Error('This browser session does not support creating tabs');
      }
      const createdPage = await page.newTab(url);
      emitResult({
        page: createdPage,
        url: url ?? null,
      });
    }));

  addBrowserTabOption(browserTab.command('select')
    .argument('[targetId]', 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"')
    .description('Select a tab by target ID and make it the default browser tab'))
    .action(browserAction(async (page, targetId?: string, opts?: { tab?: string } | Command) => {
      const resolvedTarget = resolveBrowserTabTarget(targetId, opts);
      if (!resolvedTarget) {
        throw new Error('Target tab required. Pass it as an argument or --tab <targetId>.');
      }
      await page.selectTab(resolvedTarget);
      saveBrowserTargetState(resolvedTarget, getPageScope(page));
      emitResult({ selected: resolvedTarget });
    }));

  addBrowserTabOption(browserTab.command('close')
    .argument('[targetId]', 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"')
    .description('Close a tab by target ID'))
    .action(browserAction(async (page, targetId?: string, opts?: { tab?: string } | Command) => {
      const resolvedTarget = resolveBrowserTabTarget(targetId, opts);
      if (!page.closeTab) {
        throw new Error('This browser session does not support closing tabs');
      }
      if (!resolvedTarget) {
        throw new Error('Target tab required. Pass it as an argument or --tab <targetId>.');
      }
      const validatedTarget = await resolveBrowserTargetInSession(page, resolvedTarget, {
        scope: getPageScope(page),
        source: 'explicit',
      });
      if (!validatedTarget) {
        throw new Error(`Target tab ${resolvedTarget} is not part of the current browser session.`);
      }
      await page.closeTab(validatedTarget);
      const scope = getPageScope(page);
      if (loadBrowserTargetState(scope)?.defaultPage === validatedTarget) {
        saveBrowserTargetState(undefined, scope);
      }
      emitResult({ closed: validatedTarget });
    }));

  // ── Navigation ──

  addBrowserTabOption(browser.command('open').argument('<url>').description('Open URL in the browser session'))
    .action(browserAction(async (page, url) => {
      const hasSessionCapture = await page.startNetworkCapture?.() ?? false;
      await page.goto(url);
      await page.wait(2);
      if (!hasSessionCapture) {
        try { await page.evaluate(NETWORK_INTERCEPTOR_JS); } catch { /* non-fatal */ }
      }
      emitResult({
        url: await page.getCurrentUrl?.() ?? url,
        ...(page.getActivePage?.() ? { page: page.getActivePage?.() } : {}),
      });
    }));

  addBrowserTabOption(browser.command('back').description('Go back in browser history'))
    .action(browserAction(async (page) => {
      await page.evaluate('history.back()');
      await page.wait(2);
      emitResult('Navigated back');
    }));

  addBrowserTabOption(browser.command('scroll').argument('<direction>', 'up or down').option('--amount <pixels>', 'Pixels to scroll', '500'))
    .description('Scroll page')
    .action(browserAction(async (page, direction, opts) => {
      if (direction !== 'up' && direction !== 'down') {
        emitFailure(`Invalid direction "${direction}". Use "up" or "down".`, EXIT_CODES.USAGE_ERROR);
        return;
      }
      await page.scroll(direction, parseInt(opts.amount, 10));
      emitResult(`Scrolled ${direction}`);
    }));

  // ── Inspect ──

  addBrowserTabOption(browser.command('state').description('Page state: URL, title, interactive elements with [N] indices')
    .option('--source <source>', 'Snapshot backend: dom (default) or ax prototype', 'dom')
    .option('--diagnostics', 'Include page facts: title, URL and initial-state globals')
    .option('--compare-sources', 'Print DOM vs AX snapshot metrics for observation promotion decisions', false))
    .action(browserAction(async (page, opts) => {
      if (opts.compareSources === true) {
        const [dom, ax] = await Promise.all([
          snapshotSourceMetrics(page, 'dom'),
          snapshotSourceMetrics(page, 'ax'),
        ]);
        emitResult({
          url: await page.getCurrentUrl?.() ?? '',
          sources: { dom, ax },
        });
        return;
      }
      const source = String(opts.source ?? 'dom').toLowerCase();
      if (source !== 'dom' && source !== 'ax') {
        emitFailure({
          code: 'invalid_source',
          message: `--source must be "dom" or "ax", got "${opts.source}"`,
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const snapshot = await page.snapshot({ viewportExpand: 2000, source: source as 'dom' | 'ax' });
      const url = await page.getCurrentUrl?.() ?? '';
      const diagnostics = opts.diagnostics ? await page.evaluate(`(() => ({
        title: document.title, url: location.href,
        initialState: ['__INITIAL_STATE__','__NUXT__','__NEXT_DATA__','__APOLLO_STATE__'].filter(key => typeof window[key] !== 'undefined')
      }))()`) : undefined;
      emitResult({ url, snapshot, ...(diagnostics ? { diagnostics } : {}) });
    }));

  addBrowserTabOption(browser.command('frames').description('List cross-origin iframe targets in snapshot order'))
    .action(browserAction(async (page) => {
      const frames = await page.frames?.() ?? [];
      emitResult(frames);
    }));

  addBrowserTabOption(browser.command('screenshot').argument('[path]', 'Save to file (base64 if omitted)'))
    .option('--full-page', 'Capture the full scrollable page, not just the viewport', false)
    .option('--annotate', 'Overlay visible browser state ref labels on the screenshot', false)
    .option('--width <n>', 'Override viewport width in CSS pixels for this screenshot only', (v: string) => parseScreenshotDim(v, 'width'))
    .option('--height <n>', 'Override viewport height in CSS pixels for this screenshot only (ignored with --full-page)', (v: string) => parseScreenshotDim(v, 'height'))
    .description('Take screenshot')
    .action(browserAction(async (page, path, opts) => {
      const shotOpts: ScreenshotOptions = {
        fullPage: opts.fullPage === true,
        annotate: opts.annotate === true,
        width: opts.width,
        height: opts.height,
      };
      const capture = opts.annotate === true
        ? (page.annotatedScreenshot ?? page.screenshot).bind(page)
        : page.screenshot.bind(page);
      if (path) {
        await capture({ ...shotOpts, path });
        emitResult(`Screenshot saved to: ${path}`);
      } else {
        emitResult(await capture({ ...shotOpts, format: 'png' }));
      }
    }));

  addBrowserTabOption(browser.command('console'))
    .option('--level <level>', 'Console level: all, error, warning, log, info, debug', 'all')
    .option('--since <duration>', 'Only include messages from the last duration (for example: 30s, 2m)')
    .option('--until <duration>', 'Only include messages older than the duration from now')
    .option('--follow', 'Continuously print new console messages as JSON lines', false)
    .description('Read recent browser console messages')
    .action(browserAction(async (page, opts) => {
      const { sinceMs, untilMs } = parseTimeWindowOrThrow(opts);
      const normalize = (messages: unknown[]): Array<Record<string, unknown>> => messages.map((message) => (
        message && typeof message === 'object'
          ? { ...(message as Record<string, unknown>), timestamp: timestampFromRaw((message as Record<string, unknown>).timestamp) }
          : { type: 'log', text: String(message), timestamp: Date.now() }
      ));
      const filter = (messages: Array<Record<string, unknown>>) =>
        filterByTimeWindow(messages, { sinceMs, untilMs }).filter((message) => {
          if (opts.level === 'all') return true;
          const type = String(message.type ?? message.level ?? '').toLowerCase();
          return opts.level === 'error'
            ? type === 'error' || type === 'warning'
            : type === String(opts.level).toLowerCase();
        });

      if (opts.follow) {
        let lastSeenTs = 0;
        while (true) {
          const messages = filter(normalize(await page.consoleMessages('all')));
          const next = selectFreshByTimestamp(messages, lastSeenTs);
          for (const message of next.fresh) {
            emitResult({
              ...message,
              timestamp: toIsoTimestamp(message.timestamp),
            });
          }
          lastSeenTs = next.lastSeenTs;
          await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS));
        }
      }

      const messages = filter(normalize(await page.consoleMessages(opts.level)));
      emitResult({
        session: getPageSession(page),
        captured_at: new Date().toISOString(),
        count: messages.length,
        messages: messages.map((message) => ({
          ...message,
          timestamp: toIsoTimestamp(message.timestamp),
        })),
      });
    }));

  // ── Native Chrome management ──
  const nativeChrome = browser.command('chrome').description('Manage native Chrome tabs, groups and windows without attaching a page');
  const nativeAction = (mode: 'chrome-call' | 'chrome-describe') => browserLifecycle(async (...args: any[]) => {
    try {
      const command = args.at(-1) as Command;
      const method = args[0] as string | undefined;
      const chromeArgs = mode === 'chrome-call' ? JSON.parse(args[1]) : [];
      if (!Array.isArray(chromeArgs)) throw Object.assign(new Error('Chrome arguments must be a JSON array.'), { code: 'invalid_args' });
      const result = await sendCommand(mode, {
        surface: 'browser',
        ...profileRouteParams(getBrowserProfileSelection(command)), chromeMethod: method, chromeArgs
      });
      emitResult(result);
    } catch (error) {
      const err = error as Error & { code?: string };
      emitFailure(err instanceof SyntaxError ? { code: 'invalid_args', message: err.message, exitCode: 2 } : err);
    }
  });
  nativeChrome.command('describe').argument('[method]').description('List supported methods or inspect signature and live permissions').action(nativeAction('chrome-describe'));
  nativeChrome.command('call').argument('<method>').argument('[args]', 'JSON array of native positional arguments', '[]')
    .description('Call a Chrome browser-management method; created resources persist').action(nativeAction('chrome-call'));

  // ── Find (structured CSS query, agent-native) ──
  //
  // `browser find --css <sel>` lets agents jump straight from a semantic
  // selector to a JSON list of matching elements, without having to parse
  // the free-text state snapshot to recover indices.
  const SEMANTIC_KEYS = ['role', 'name', 'label', 'text', 'testid'] as const;

  const addSemanticLocatorOptions = (cmd: Command, prefix?: string): Command => {
    const p = prefix ? `${prefix}-` : '';
    const descPrefix = prefix ? `${prefix} ` : '';
    return cmd
      .option(`--${p}role <role>`, prefix ? `${descPrefix}semantic role` : 'Semantic role (button, link, textbox, option, etc.)')
      .option(`--${p}name <text>`, prefix ? `${descPrefix}accessible name contains text` : 'Accessible name contains text (aria-label, label, title, placeholder, or visible text)')
      .option(`--${p}label <text>`, prefix ? `${descPrefix}associated label contains text` : 'Associated label contains text')
      .option(`--${p}text <text>`, prefix ? `${descPrefix}visible text contains text` : 'Visible text contains text')
      .option(`--${p}testid <id>`, prefix ? `${descPrefix}data-testid / data-test / test-id contains id` : 'data-testid / data-test / test-id contains id');
  };

  const semanticLocatorFromOptions = (opts: Record<string, unknown>, prefix?: string): SemanticFindOptions | null => {
    const locator: SemanticFindOptions = {};
    for (const key of SEMANTIC_KEYS) {
      const optKey = prefix ? `${prefix}${key[0].toUpperCase()}${key.slice(1)}` : key;
      const value = opts[optKey];
      if (typeof value === 'string' && value.trim()) locator[key] = value.trim();
    }
    return Object.keys(locator).length > 0 ? locator : null;
  };

  async function resolveTargetFromLocatorOrExplicit(
    page: IPage,
    target: unknown,
    opts: Record<string, unknown>,
    mode: 'read' | 'write',
    prefix?: string,
    label = 'target',
  ): Promise<{ target: string; total_matches?: number }> {
    const explicit = typeof target === 'string' && target.trim() ? target.trim() : '';
    const locator = semanticLocatorFromOptions(opts, prefix);
    if (explicit && locator) {
      throw new StructuredBrowserFailure({
        code: 'usage_error',
        message: prefix
          ? `Pass either <${label}> or --${prefix}-* semantic locator flags, not both.`
          : 'Pass either <target> or semantic locator flags, not both.',
      });
    }
    if (explicit) return { target: explicit };
    if (!locator) {
      throw new StructuredBrowserFailure({
        code: 'usage_error',
        message: prefix
          ? `Missing ${label}. Pass a numeric ref/CSS selector, or --${prefix}-role/--${prefix}-name semantic flags.`
          : 'Missing target. Pass a numeric ref/CSS selector, or semantic flags like --role button --name Submit.',
      });
    }
    const result = await page.evaluate(buildSemanticLocatorWaitJs({
      ...locator,
      limit: 6,
      timeoutMs: 8_000,
      requireUnique: mode === 'write',
    })) as FindResult | FindError;
    if (isFindError(result)) throw new StructuredBrowserFailure(result.error as unknown as Record<string, unknown>);
    if (mode === 'write' && result.matches_n !== 1) {
      throw new StructuredBrowserFailure({
        code: 'semantic_ambiguous',
        message: `Semantic locator matched ${result.matches_n} elements; write actions require a unique target.`,
        hint: 'Add --name/--label/--text/--testid or use browser find with a narrower locator.',
        matches_n: result.matches_n,
        entries: result.entries,
      });
    }
    const first = result.entries[0];
    if (!first) {
      throw new StructuredBrowserFailure({
        code: 'semantic_not_found',
        message: 'Semantic locator matched 0 elements',
        hint: 'Try browser state, --source ax, or relax the semantic locator.',
      });
    }
    return { target: String(first.ref), ...(mode === 'read' && result.matches_n > 1 ? { total_matches: result.matches_n } : {}) };
  }

  async function resolveWriteTargetAndValue(
    page: IPage,
    targetOrValue: unknown,
    value: unknown,
    opts: Record<string, unknown>,
    valueLabel: string,
  ): Promise<{ target: string; value: string }> {
    const hasSemantic = !!semanticLocatorFromOptions(opts);
    if (hasSemantic && value !== undefined) {
      throw new StructuredBrowserFailure({
        code: 'usage_error',
        message: `When using semantic locator flags, pass only <${valueLabel}> as the positional argument.`,
      });
    }
    const resolvedValue = hasSemantic ? targetOrValue : value;
    if (resolvedValue === undefined) {
      throw new StructuredBrowserFailure({
        code: 'usage_error',
        message: `Missing ${valueLabel}.`,
        hint: hasSemantic
          ? `With semantic locator flags, pass the ${valueLabel} as the only positional argument.`
          : `Pass both a target and ${valueLabel}.`,
      });
    }
    const { target } = await resolveTargetFromLocatorOrExplicit(page, hasSemantic ? undefined : targetOrValue, opts, 'write');
    return { target, value: String(resolvedValue) };
  }

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('find'))
      .option('--css <selector>', 'CSS selector (required)')
      .option('--limit <n>', 'Max entries returned', '50')
      .option('--text-max <n>', 'Max chars of trimmed text per entry', '120')
      .description('Find DOM elements by CSS or semantic locator — returns JSON {matches_n, entries[]}'),
  )
    .action(browserAction(async (page, opts) => {
      const locator = semanticLocatorFromOptions(opts);
      if ((!opts.css || typeof opts.css !== 'string') && !locator) {
        emitFailure({
          code: 'usage_error',
          message: '--css <selector> or a semantic locator flag is required',
          hint: 'Examples: opencli browser find --css ".btn.primary"; opencli browser find --role button --name Save',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (opts.css && locator) {
        emitFailure({ code: 'usage_error', message: 'Pass either --css or semantic locator flags, not both.' }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const limit = parseNonNegInt(opts.limit, '--limit') ?? undefined;
      const textMax = parseNonNegInt(opts.textMax, '--text-max') ?? undefined;
      const result = await page.evaluate(
        locator ? buildSemanticFindJs({ ...locator, limit, textMax }) : buildFindJs(opts.css, { limit, textMax }),
      ) as FindResult | FindError;
      if (isFindError(result)) { emitFailure(result.error, EXIT_CODES.GENERIC_ERROR); return; }
      emitResult(result);
    }));

  // ── Get commands (structured data extraction) ──

  const get = browser.command('get').description('Get page properties');

  addBrowserTabOption(get.command('title').description('Page title'))
    .action(browserAction(async (page) => emitResult(await page.evaluate('document.title'))));

  addBrowserTabOption(get.command('url').description('Current page URL'))
    .action(browserAction(async (page) => emitResult(await page.getCurrentUrl?.() ?? await page.evaluate('location.href'))));

  for (const [name, evalJsFn, desc, field] of [
    ['text', getTextResolvedJs, 'Element text content — JSON envelope {value, matches_n}', 'text'],
    ['value', getValueResolvedJs, 'Input/textarea value — JSON envelope {value, matches_n}', 'value'],
    ['attributes', getAttributesResolvedJs, 'Element attributes — JSON envelope {value, matches_n}', 'attributes'],
  ] as const) {
    addBrowserTabOption(
      addSemanticLocatorOptions(get.command(name))
        .argument('[target]', 'Numeric ref (from browser state / find), CSS selector, or omit when using --role/--name/etc.')
        .option('--nth <n>', 'Pick the nth match (0-based) when <target> is a multi-match CSS selector')
        .description(desc),
    ).action(browserAction(async (page, target, opts) => {
      const { target: targetRef, total_matches } = await resolveTargetFromLocatorOrExplicit(page, target, opts ?? {}, 'read');
      const resolveOpts = resolveNthOpts(opts?.nth);
      const { matches_n, match_level } = await resolveRef(page, targetRef, {
        firstOnMulti: resolveOpts.nth === undefined,
        ...resolveOpts,
      });
      const raw = await page.evaluate(evalJsFn());
      let value: unknown = raw ?? null;
      if (field === 'attributes') {
        try { value = raw == null ? {} : JSON.parse(String(raw)); } catch { value = raw; }
      }
      emitResult({
        value,
        matches_n,
        match_level,
        ...(total_matches && total_matches > 1 ? { total_matches } : {}),
      });
    }));
  }

  addBrowserTabOption(
    get.command('html')
      .option('--selector <css>', 'CSS selector scope (first match)')
      .option('--as <format>', 'Output format: "html" (default) or "json" for structured tree', 'html')
      .option('--max <n>', 'Max characters of raw HTML to return (0 = unlimited)', '0')
      .option('--depth <n>', '(--as json) Max tree depth below root (0 = root only, 0 disables = unlimited via empty)', '')
      .option('--children-max <n>', '(--as json) Max element children kept per node (empty = unlimited)', '')
      .option('--text-max <n>', '(--as json) Max chars of direct text kept per node (empty = unlimited)', '')
      .description('Page HTML (or scoped); use --as json for a {tag, attrs, text, children} tree'),
  )
    .action(browserAction(async (page, opts) => {
      const format = String(opts.as || 'html').toLowerCase();
      if (format !== 'html' && format !== 'json') {
        emitFailure({ code: 'invalid_format', message: `--as must be "html" or "json", got "${opts.as}"` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const max = parseNonNegInt(opts.max ?? '0', '--max', 'invalid_max') ?? 0;

      if (format === 'json') {
        const result = await page.evaluate(buildHtmlTreeJs({
          selector: opts.selector ?? null,
          depth: parseNonNegInt(opts.depth, '--depth', 'invalid_budget'),
          childrenMax: parseNonNegInt(opts.childrenMax, '--children-max', 'invalid_budget'),
          textMax: parseNonNegInt(opts.textMax, '--text-max', 'invalid_budget'),
        })) as HtmlTreeResult | { selector: string; invalidSelector: true; reason: string } | null;
        if (result && typeof result === 'object' && 'invalidSelector' in result && result.invalidSelector) {
          throw new StructuredBrowserFailure({ code: 'invalid_selector', message: `Selector "${opts.selector}" is not a valid CSS selector: ${result.reason}` });
        }
        const ok = result as HtmlTreeResult | null;
        if (!ok || ok.matched === 0) {
          throw new StructuredBrowserFailure({
            code: 'selector_not_found',
            message: opts.selector ? `Selector "${opts.selector}" matched 0 elements.` : 'Page has no documentElement.',
          });
        }
        emitResult(ok);
        return;
      }

      const sel = opts.selector ? JSON.stringify(opts.selector) : 'null';
      const rawResult = await page.evaluate(
        `(() => {
          const s = ${sel};
          if (s) {
            try { const el = document.querySelector(s); return { kind: 'ok', html: el ? el.outerHTML : null }; }
            catch (e) { return { kind: 'invalid_selector', reason: (e && e.message) || String(e) }; }
          }
          return { kind: 'ok', html: document.documentElement ? document.documentElement.outerHTML : null };
        })()`,
      ) as { kind: 'ok'; html: string | null } | { kind: 'invalid_selector'; reason: string };

      if (rawResult.kind === 'invalid_selector') {
        throw new StructuredBrowserFailure({ code: 'invalid_selector', message: `Selector "${opts.selector}" is not a valid CSS selector: ${rawResult.reason}` });
      }
      if (rawResult.html === null) {
        if (opts.selector) throw new StructuredBrowserFailure({ code: 'selector_not_found', message: `Selector "${opts.selector}" matched 0 elements.` });
        emitResult('(empty)');
        return;
      }
      emitResult(max > 0 && rawResult.html.length > max
        ? `<!-- opencli: truncated ${max} of ${rawResult.html.length} chars; re-run without --max (or --max 0) for full -->\n${rawResult.html.slice(0, max)}`
        : rawResult.html);
    }));

  // ── Interact ──

  function resolveUploadFilePaths(rawFiles: unknown): string[] {
    const inputs = Array.isArray(rawFiles) ? rawFiles : [];
    if (inputs.length === 0) {
      throw new StructuredBrowserFailure({
        code: 'usage_error',
        message: 'At least one file path is required.',
        hint: 'Example: opencli browser upload "input[type=file]" ./receipt.pdf',
      });
    }
    return inputs.map((input) => {
      const raw = String(input);
      const resolved = path.resolve(raw === '~' || raw.startsWith(`~${path.sep}`) ? path.join(os.homedir(), raw.slice(2)) : raw);
      if (!fs.existsSync(resolved)) throw new StructuredBrowserFailure({ code: 'file_not_found', message: `File not found: ${resolved}` });
      if (!fs.statSync(resolved).isFile()) throw new StructuredBrowserFailure({ code: 'not_a_file', message: `Not a regular file: ${resolved}` });
      return resolved;
    });
  }

  function registerTargetCommand(
    name: string,
    desc: string,
    nthDesc: string,
    run: (page: IPage, resolvedTarget: string, resolveOpts: ResolveOptions) => Promise<void>,
  ): void {
    addBrowserTabOption(
      addSemanticLocatorOptions(browser.command(name))
        .argument('[target]', 'Numeric ref (from browser state / find), CSS selector, or omit when using --role/--name/etc.')
        .option('--nth <n>', nthDesc)
        .description(desc),
    ).action(browserAction(async (page, target, opts) => {
      const { target: resolvedTarget } = await resolveTargetFromLocatorOrExplicit(page, target, opts ?? {}, 'write');
      await run(page, resolvedTarget, resolveNthOpts(opts?.nth));
    }));
  }

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('click'))
      .argument('[target]', 'Numeric ref (from browser state / find), CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'When <target> is a multi-match CSS selector, pick the nth match (0-based)')
      .description('Click element — JSON envelope {clicked, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts) => {
      const locator = semanticLocatorFromOptions(opts ?? {});
      if (locator && (target == null || String(target).trim() === '') && opts?.nth == null && typeof page.locatorClick === 'function') {
        const { matches_n, match_level, click_method } = await page.locatorClick(locator);
        emitResult({
          clicked: true,
          locator,
          matches_n,
          match_level,
          ...(click_method && { click_method }),
        });
        return;
      }
      const { target: resolvedTarget } = await resolveTargetFromLocatorOrExplicit(page, target, opts ?? {}, 'write');
      const { matches_n, match_level, click_method, hit, retargeted } = await page.click(resolvedTarget, resolveNthOpts(opts?.nth));
      emitResult({
        clicked: true, target: resolvedTarget, matches_n, match_level,
        ...(click_method && { click_method }),
        ...(hit && { hit }),
        ...(retargeted && { retargeted }),
      });
    }));

  registerTargetCommand(
    'hover',
    'Move the mouse over an element — JSON envelope {hovered, target, matches_n}',
    'When <target> is a multi-match CSS selector, pick the nth match (0-based)',
    async (page, resolvedTarget, resolveOpts) => {
      if (typeof page.hover !== 'function') throw new Error('browser hover is not supported by this browser backend');
      const { matches_n, match_level } = await page.hover(resolvedTarget, resolveOpts);
      emitResult({ hovered: true, target: resolvedTarget, matches_n, match_level });
    },
  );

  registerTargetCommand(
    'focus',
    'Focus an element — JSON envelope {focused, target, matches_n}',
    'When <target> is a multi-match CSS selector, pick the nth match (0-based)',
    async (page, resolvedTarget, resolveOpts) => {
      if (typeof page.focus !== 'function') throw new Error('browser focus is not supported by this browser backend');
      const { focused, matches_n, match_level } = await page.focus(resolvedTarget, resolveOpts);
      emitResult({ focused, target: resolvedTarget, matches_n, match_level });
    },
  );

  registerTargetCommand(
    'dblclick',
    'Double-click element — JSON envelope {dblclicked, target, matches_n}',
    'When <target> is a multi-match CSS selector, pick the nth match (0-based)',
    async (page, resolvedTarget, resolveOpts) => {
      if (typeof page.dblClick !== 'function') throw new Error('browser dblclick is not supported by this browser backend');
      const { matches_n, match_level } = await page.dblClick(resolvedTarget, resolveOpts);
      emitResult({ dblclicked: true, target: resolvedTarget, matches_n, match_level });
    },
  );

  for (const [cmdName, checked, desc] of [
    ['check', true, 'Ensure a checkbox/radio/aria-checked control is checked — JSON envelope {checked, changed, target, matches_n}'],
    ['uncheck', false, 'Ensure a checkbox/aria-checked control is unchecked — JSON envelope {checked, changed, target, matches_n}'],
  ] as const) {
    registerTargetCommand(
      cmdName,
      desc,
      'When <target> is a multi-match CSS selector, pick the nth match (0-based)',
      async (page, resolvedTarget, resolveOpts) => {
        if (typeof page.setChecked !== 'function') throw new Error(`browser ${cmdName} is not supported by this browser backend`);
        const result = await page.setChecked(resolvedTarget, checked, resolveOpts);
        emitResult({
          checked: result.checked,
          changed: result.changed,
          target: resolvedTarget,
          matches_n: result.matches_n,
          match_level: result.match_level,
          ...(result.kind ? { kind: result.kind } : {}),
        });
      },
    );
  }

  function registerTargetValueCommand(
    name: string,
    targetArg: string,
    targetHelp: string,
    valArg: string,
    valHelp: string,
    valueLabel: string,
    desc: string,
    run: (page: IPage, target: string, value: string, resolveOpts: ResolveOptions) => Promise<void>,
  ): void {
    addBrowserTabOption(
      addSemanticLocatorOptions(browser.command(name))
        .argument(targetArg, targetHelp)
        .argument(valArg, valHelp)
        .option('--nth <n>', 'When <target> is a multi-match CSS selector, pick the nth match (0-based)')
        .description(desc),
    ).action(browserAction(async (page, targetOrVal, val, opts) => {
      const resolved = await resolveWriteTargetAndValue(page, targetOrVal, val, opts ?? {}, valueLabel);
      await run(page, resolved.target, resolved.value, resolveNthOpts(opts?.nth));
    }));
  }

  registerTargetValueCommand(
    'type', '[targetOrText]', 'Numeric ref/CSS target, or text when using --role/--name/etc.',
    '[text]', 'Text to type', 'text',
    'Click element, then type text — JSON envelope {typed, text, target, matches_n, autocomplete}',
    async (page, target, value, resolveOpts) => {
      await page.click(target, resolveOpts);
      await page.wait(0.3);
      const { matches_n, match_level } = await page.typeText(target, value, resolveOpts);
      const isAutocomplete = await page.evaluate(isAutocompleteResolvedJs()) as boolean;
      if (isAutocomplete) await page.wait(0.4);
      emitResult({ typed: true, text: value, target, matches_n, match_level, autocomplete: !!isAutocomplete });
    },
  );

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('upload'))
      .argument('[targetOrFile]', 'Numeric ref/CSS target, or first file when using --role/--name/etc.')
      .argument('[files...]', 'Local file path(s) to attach')
      .option('--nth <n>', 'When <target> is a multi-match CSS selector, pick the nth match (0-based)')
      .description('Attach local files to a file input — JSON envelope {uploaded, files, file_names, target, matches_n}'),
  )
    .action(browserAction(async (page, targetOrFile, files, opts) => {
      if (typeof page.uploadFiles !== 'function') throw new Error('browser upload is not supported by this browser backend');
      const hasSemantic = !!semanticLocatorFromOptions(opts ?? {});
      const { target: resolvedTarget } = await resolveTargetFromLocatorOrExplicit(page, hasSemantic ? undefined : targetOrFile, opts ?? {}, 'write');
      const resolveOpts = resolveNthOpts(opts?.nth);
      const rawFiles = hasSemantic
        ? [targetOrFile, ...(Array.isArray(files) ? files : [])].filter((value) => value !== undefined)
        : files;
      emitResult(await page.uploadFiles(resolvedTarget, resolveUploadFilePaths(rawFiles), resolveOpts));
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(addSemanticLocatorOptions(browser.command('drag'), 'from'), 'to')
      .argument('[source]', 'Numeric ref/CSS selector to drag from, or omit with --from-role/--from-name/etc.')
      .argument('[target]', 'Numeric ref/CSS selector to drop onto, or omit with --to-role/--to-name/etc.')
      .option('--from-nth <n>', 'When <source> is a multi-match CSS selector, pick the nth match (0-based)')
      .option('--to-nth <n>', 'When <target> is a multi-match CSS selector, pick the nth match (0-based)')
      .description('Drag one element to another — JSON envelope {dragged, source, target, source_matches_n, target_matches_n}'),
  )
    .action(browserAction(async (page, source, target, opts) => {
      if (typeof page.drag !== 'function') throw new Error('browser drag is not supported by this browser backend');
      const { target: resolvedSource } = await resolveTargetFromLocatorOrExplicit(page, source, opts ?? {}, 'write', 'from', 'source');
      const { target: resolvedTarget } = await resolveTargetFromLocatorOrExplicit(page, target, opts ?? {}, 'write', 'to', 'target');
      emitResult(await page.drag(resolvedSource, resolvedTarget, {
        from: resolveNthOpts(opts?.fromNth, '--from-nth'),
        to: resolveNthOpts(opts?.toNth, '--to-nth'),
      }));
    }));

  registerTargetValueCommand(
    'fill', '[targetOrText]', 'Numeric ref/CSS target, or text when using --role/--name/etc.',
    '[text]', 'Text to set exactly', 'text',
    'Set input/textarea/contenteditable text exactly and verify the value — JSON envelope {filled, verified, text, actual}',
    async (page, target, value, resolveOpts) => {
      const result = await page.fillText(target, value, resolveOpts);
      if (!result.verified) {
        emitFailure({ code: 'value_mismatch', message: 'The input did not retain the requested value.', expected: value, actual: result.actual });
        return;
      }
      emitResult({
        filled: result.filled, verified: result.verified, target, text: value,
        actual: result.actual, length: result.length, matches_n: result.matches_n, match_level: result.match_level,
        ...(result.mode ? { mode: result.mode } : {}),
      });
    },
  );

  registerTargetValueCommand(
    'select', '[targetOrOption]', 'Numeric ref/CSS target, or option text when using --role/--name/etc.',
    '[option]', 'Option text (or value) to select', 'option',
    'Select dropdown option — JSON envelope {selected, target, matches_n}',
    async (page, target, value, resolveOpts) => {
      const { matches_n, match_level } = await resolveRef(page, target, resolveOpts);
      const result = await page.evaluate(selectResolvedJs(value)) as { error?: string; selected?: string; available?: string[] } | null;
      if (result?.error) {
        emitFailure({
          code: result.error === 'Not a <select>' ? 'not_a_select' : 'option_not_found',
          message: result.error,
          ...(result.available && { available: result.available }),
          matches_n,
        }, EXIT_CODES.GENERIC_ERROR);
        return;
      }
      emitResult({ selected: result?.selected ?? value, target, matches_n, match_level });
    },
  );

  addBrowserTabOption(browser.command('keys').argument('<key>', 'Key to press (Enter, Escape, Tab, Control+a)'))
    .description('Press keyboard key')
    .action(browserAction(async (page, key) => {
      await page.pressKey(key);
      emitResult(`Pressed: ${key}`);
    }));

  const browserDialog = browser
    .command('dialog')
    .description('Handle a blocking JavaScript alert/confirm/prompt dialog');

  async function runDialogAction(page: IPage, accept: boolean, text?: string): Promise<void> {
    if (!page.handleJavaScriptDialog) {
      throw new Error('This browser session does not support JavaScript dialog handling');
    }
    try {
      await page.handleJavaScriptDialog(accept, text);
    } catch (err) {
      if (getErrorMessage(err).toLowerCase().includes('no dialog')) {
        throw new StructuredBrowserFailure({ code: 'no_javascript_dialog', message: 'No JavaScript dialog is currently open.' });
      }
      throw err;
    }
    emitResult({ handled: true, action: accept ? 'accept' : 'dismiss', ...(accept && text !== undefined ? { text } : {}) });
  }

  addBrowserTabOption(browserDialog.command('accept')
    .option('--text <text>', 'Prompt text to submit for prompt() dialogs')
    .description('Accept the currently open JavaScript dialog'))
    .action(browserAction(async (page, opts?: { text?: string }) => runDialogAction(page, true, opts?.text)));

  addBrowserTabOption(browserDialog.command('dismiss')
    .description('Dismiss the currently open JavaScript dialog'))
    .action(browserAction(async (page) => runDialogAction(page, false)));

  // ── Wait commands ──

  addBrowserTabOption(browser.command('wait'))
    .argument('<type>', 'selector, text, time, xhr, or download')
    .argument('[value]', 'CSS selector, text string, seconds, XHR URL regex, or download filename/URL pattern')
    .option('--timeout <ms>', 'Timeout in milliseconds', '10000')
    .description('Wait for selector, text, time, matching XHR, or browser download (e.g. wait selector ".loaded", wait text "Success", wait time 3, wait xhr "/api/search", wait download receipt.pdf)')
    .action(browserAction(async (page, type, value, opts) => {
      const timeout = parseInt(opts.timeout, 10);
      if (type === 'time') {
        const seconds = parseFloat(value ?? '2');
        await page.wait(seconds);
        emitResult(`Waited ${seconds}s`);
      } else if (type === 'selector') {
        if (!value) { emitFailure('Missing CSS selector', EXIT_CODES.USAGE_ERROR); return; }
        await page.wait({ selector: value, timeout: timeout / 1000 });
        emitResult(`Element "${value}" appeared`);
      } else if (type === 'text') {
        if (!value) { emitFailure('Missing text', EXIT_CODES.USAGE_ERROR); return; }
        await page.wait({ text: value, timeout: timeout / 1000 });
        emitResult(`Text "${value}" appeared`);
      } else if (type === 'xhr') {
        // Poll the capture ring until an entry matches the URL regex — turns
        // the common "open page, wait N seconds, hope the data landed" idiom
        // into a deterministic barrier keyed on the API the agent actually
        // cares about. Prevents silent "empty DOM" failures on slow SPAs.
        if (!value) { emitFailure('Missing XHR URL regex', EXIT_CODES.USAGE_ERROR); return; }
        let re: RegExp;
        try { re = new RegExp(value); } catch (err) {
          emitFailure(`Invalid regex "${value}": ${err instanceof Error ? err.message : String(err)}`, EXIT_CODES.USAGE_ERROR);
          return;
        }
        await ensureNetworkCapture(page);
        await captureNetworkItems(page);
        const deadline = Date.now() + timeout;
        const pollMs = 400;
        let matched: BrowserNetworkItem | null = null;
        while (Date.now() < deadline && !matched) {
          const items = await captureNetworkItems(page);
          matched = items.find((e) => re.test(e.url)) ?? null;
          if (!matched) await new Promise((r) => setTimeout(r, pollMs));
        }
        if (!matched) {
          emitFailure({
            code: 'xhr_not_seen',
            message: `No captured XHR matched /${value}/ within ${timeout}ms`,
            hint: 'Check the pattern against `browser network` output; the endpoint may not have fired yet, or capture is disabled.',
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        emitResult({
          matched: { url: matched.url, status: matched.status, contentType: matched.ct },
        });
      } else if (type === 'download') {
        if (typeof page.waitForDownload !== 'function') {
          emitFailure({
            code: 'download_wait_unavailable',
            message: 'The active browser backend does not support download lifecycle waits.',
            hint: 'Use the Browser Bridge extension version 1.0.8 or newer, then retry the command.',
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        const result = await page.waitForDownload(String(value ?? ''), timeout) as BrowserDownloadWaitResult;
        if (!result.downloaded) {
          const code = result.state === 'interrupted' && result.id !== undefined ? 'download_failed' : 'download_not_seen';
          emitFailure({
            code,
            download: result,
            message: result.error ?? `No download matched "${value ?? '*'}" within ${timeout}ms`,
            hint: 'Check the pattern against the expected filename or URL; use a longer --timeout if the download starts slowly.',
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        emitResult(result);
      } else {
        emitFailure(`Unknown wait type "${type}". Use: selector, text, time, xhr, or download`, EXIT_CODES.USAGE_ERROR);
      }
    }));

  // ── Extract ──

  addBrowserTabOption(
    browser.command('eval')
      .argument('<js>', 'JavaScript code')
      .option('--frame <index>', 'Cross-origin iframe index from "browser frames"')
      .description('Execute JS in page context, return result'),
  )
    .action(browserAction(async (page, js, opts) => {
      let result: unknown;
      if (opts.frame !== undefined) {
        const frameIndex = Number.parseInt(opts.frame, 10);
        if (!Number.isInteger(frameIndex) || frameIndex < 0) {
          emitFailure(`Invalid frame index "${opts.frame}". Use a 0-based index from "browser frames".`, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (!page.evaluateInFrame) {
          throw new Error('This browser session does not support frame-targeted evaluation');
        }
        result = await page.evaluateInFrame(js, frameIndex);
      } else {
        result = await page.evaluate(js);
      }
      emitResult(result);
    }));

  // ── Extract (content reading) ──
  //
  // `extract` answers the "read this page" question that `get html` / `get text`
  // can't: denoise → markdown → paragraph-aware chunking. Agents walk long pages
  // by passing back the `next_start_char` cursor instead of juggling selectors.

  addBrowserTabOption(
    browser.command('extract')
      .option('--selector <css>', 'CSS selector scope; defaults to <main>/<article>/<body>')
      .option('--chunk-size <chars>', 'Target chunk size in chars', '20000')
      .option('--start <char>', 'Start offset (use next_start_char from a previous extract)', '0')
      .description('Extract page content as markdown, paragraph-aware chunks for long pages'),
  )
    .action(browserAction(async (page, opts) => {
      const chunkSize = parseNonNegInt(opts.chunkSize ?? '20000', '--chunk-size', 'invalid_chunk_size', { positive: true })!;
      const start = parseNonNegInt(opts.start ?? '0', '--start', 'invalid_start')!;
      const selector = typeof opts.selector === 'string' && opts.selector.length > 0 ? opts.selector : null;

      const { buildExtractHtmlJs, runExtractFromHtml } = await import('../browser/extract.js');
      const js = buildExtractHtmlJs(selector);
      const res = await page.evaluate(js) as
        | { ok: true; url: string; title: string; html: string }
        | { invalidSelector: true; reason: string }
        | { notFound: true }
        | null;

      if (!res) {
        emitFailure({ code: 'extract_failed', message: 'Page returned no root element.' }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if ('invalidSelector' in res) {
        emitFailure({ code: 'invalid_selector', message: `Selector "${selector}" is not a valid CSS selector: ${res.reason}` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if ('notFound' in res) {
        emitFailure({ code: 'selector_not_found', message: selector ? `Selector "${selector}" matched 0 elements.` : 'Page has no body/main/article element.' }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const envelope = runExtractFromHtml({
        html: res.html,
        url: res.url,
        title: res.title,
        selector,
        start,
        chunkSize,
      });
      emitResult(envelope);
    }));

  // ── Network (API discovery) ──
  //
  // Default output is JSON (agent-native). Each entry carries a stable `key`
  // (GraphQL operationName or `METHOD host+pathname`) so agents can fetch
  // full bodies with `--detail <key>` even after subsequent commands.
  // Captures are persisted per browser session under ~/.opencli/cache/browser-network/.

  addBrowserTabOption(browser.command('network'))
    .option('--static', 'Include AST endpoint candidates from loaded scripts')
    .option('--detail <key>', 'Emit full body for the entry with this key')
    .option('--all', 'Include static resources (js/css/images/telemetry)')
    .option('--raw', 'Emit full bodies for every entry (skip shape preview)')
    .option('--filter <fields>', 'Comma-separated field names; keep only entries whose body shape has ALL names as path segments')
    .option('--since <duration>', 'Only include entries from the last duration (for example: 30s, 2m)')
    .option('--until <duration>', 'Only include entries older than the duration from now')
    .option('--follow', 'Continuously print new matching entries as JSON lines', false)
    .option('--failed', 'Only include failed HTTP requests (status 0 or >= 400)', false)
    .option('--max-body <chars>', 'With --detail: cap the emitted body at N chars (0 = unlimited, default)', '0')
    .option('--ttl <ms>', 'Cache TTL in ms for --detail lookups', String(DEFAULT_TTL_MS))
    .description('Capture network requests as shape previews; retrieve full bodies by key')
    .action(browserAction(async (page, opts) => {
      if (opts.static && (opts.follow || opts.detail || opts.raw || opts.filter)) {
        emitFailure({ code: 'usage_error', message: '--static cannot be combined with --follow, --detail, --raw or --filter.' });
        return;
      }
      const ttlMs = parsePositiveIntOption(opts.ttl, 'ttl', DEFAULT_TTL_MS);
      const session = getPageSession(page);
      const cacheScope = getPageScope(page);
      const hasDetail = typeof opts.detail === 'string' && opts.detail.length > 0;
      const hasFilter = typeof opts.filter === 'string';
      const { sinceMs, untilMs } = parseTimeWindowOrThrow(opts, EXIT_CODES.GENERIC_ERROR);

      // --detail and --filter do different things (one request by key vs. narrow
      // the list by shape), don't compose, and combining them has no sensible
      // semantic. Reject up front with a structured error instead of silently
      // dropping one.
      if (hasDetail && hasFilter) {
        emitNetworkError('invalid_args', '--filter and --detail cannot be used together (one narrows a list, the other fetches a specific entry).');
        return;
      }

      let filterFields: string[] | null = null;
      if (hasFilter) {
        const parsed = parseFilter(opts.filter as string);
        if ('reason' in parsed) {
          emitNetworkError('invalid_filter', parsed.reason);
          return;
        }
        filterFields = parsed.fields;
      }

      if (hasDetail && opts.follow) {
        emitNetworkError('invalid_args', '--follow cannot be used with --detail.');
        return;
      }

      // --detail short-circuits: read from cache only, no live capture needed.
      if (hasDetail) {
        const res = loadNetworkCache(cacheScope, { ttlMs });
        if (res.status === 'missing') {
          emitNetworkError('cache_missing', `No cached capture. Run "browser network" first (in session "${session}").`);
          return;
        }
        if (res.status === 'expired') {
          emitNetworkError('cache_expired', `Cache is stale (age ${res.ageMs}ms > ttl ${ttlMs}ms). Re-run "browser network" to refresh.`);
          return;
        }
        if (res.status === 'corrupt' || !res.file) {
          emitNetworkError('cache_corrupt', 'Cache file is malformed; re-run "browser network" to regenerate.');
          return;
        }
        const entry = findEntry(res.file, opts.detail);
        if (!entry) {
          emitNetworkError('key_not_found', `Key "${opts.detail}" not in cache.`, {
            available_keys: res.file.entries.map((e) => e.key),
          });
          return;
        }
        const maxBody = parseNonNegInt(opts.maxBody ?? '0', '--max-body', 'invalid_max_body')!;

        // Body shape/source:
        // - If capture already truncated it (entry.body_truncated), the body is a string.
        // - If the adapter stored a JSON value, it parsed cleanly at capture time; leave it.
        // - --max-body applies a transport-level cap when the caller wants to keep output small.
        let outputBody: unknown = entry.body;
        let transportTruncated = false;
        if (maxBody > 0 && typeof entry.body === 'string' && entry.body.length > maxBody) {
          outputBody = entry.body.slice(0, maxBody);
          transportTruncated = true;
        }
        const captureTruncated = entry.body_truncated === true;

        const detailEnvelope: Record<string, unknown> = {
          key: entry.key,
          url: entry.url,
          method: entry.method,
          status: entry.status,
          ct: entry.ct,
          size: entry.size,
          ...(typeof entry.timestamp === 'number' ? { timestamp: toIsoTimestamp(entry.timestamp) } : {}),
          shape: inferShape(entry.body),
          body: outputBody,
          ...(entry.request ? { request: entry.request } : {}),
        };
        if (captureTruncated || transportTruncated) {
          detailEnvelope.body_truncated = true;
          detailEnvelope.body_full_size = entry.body_full_size ?? entry.size;
          detailEnvelope.body_truncation_reason = captureTruncated
            ? 'capture-limit'
            : 'max-body';
        }
        emitResult(detailEnvelope);
        return;
      }

      if (opts.follow) {
        await ensureNetworkCapture(page);
        while (true) {
          const rawItems = await captureNetworkItems(page).catch((err) => {
            emitNetworkError('capture_failed', `Could not read network capture: ${(err as Error).message}`);
            return [];
          });
          let items = opts.all ? rawItems : filterNetworkItems(rawItems);
          items = filterByTimeWindow(items, { sinceMs, untilMs });
          if (opts.failed) items = items.filter((item) => item.status === 0 || item.status >= 400);
          for (const item of assignKeys(items)) {
            emitResult({
              key: item.key,
              timestamp: toIsoTimestamp(item.timestamp),
              method: item.method,
              status: item.status,
              url: item.url,
              ct: item.ct,
              size: item.size,
              ...(item.bodyTruncated ? { body_truncated: true } : {}),
            });
          }
          await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS));
        }
      }

      // Fresh capture path.
      let rawItems: BrowserNetworkItem[];
      try {
        rawItems = await captureNetworkItems(page);
      } catch (err) {
        emitNetworkError('capture_failed', `Could not read network capture: ${(err as Error).message}`);
        return;
      }

      let selectedRaw = filterByTimeWindow(rawItems, { sinceMs, untilMs });
      if (opts.failed) selectedRaw = selectedRaw.filter((item) => item.status === 0 || item.status >= 400);

      let cacheEntries: CachedNetworkEntry[] = assignKeys(selectedRaw).map((it) => ({
        key: it.key,
        url: it.url,
        method: it.method,
        status: it.status,
        size: it.size,
        ct: it.ct,
        body: it.body,
        ...(typeof it.timestamp === 'number' ? { timestamp: it.timestamp } : {}),
        ...(it.bodyTruncated ? { body_truncated: true } : {}),
        ...(it.bodyTruncated && typeof it.bodyFullSize === 'number'
          ? { body_full_size: it.bodyFullSize }
          : {}),
        ...(it.request ? { request: it.request } : {}),
      }));

      let reusedCache = false;
      let cachedSavedAt: string | undefined;
      if (rawItems.length === 0) {
        const cached = loadNetworkCache(cacheScope, { ttlMs });
        if (cached.status === 'ok' && cached.file) {
          cacheEntries = filterByTimeWindow(cached.file.entries, { sinceMs, untilMs });
          if (opts.failed) cacheEntries = cacheEntries.filter((item) => item.status === 0 || item.status >= 400);
          reusedCache = true;
          cachedSavedAt = cached.file.savedAt;
        }
      }

      const displayEntries = opts.all ? cacheEntries : filterNetworkItems(cacheEntries);
      const filteredOut = (reusedCache ? cacheEntries.length : rawItems.length) - displayEntries.length;
      let cacheWarning: string | null = null;
      if (!reusedCache && rawItems.length > 0) {
        try {
          saveNetworkCache(cacheScope, cacheEntries);
        } catch (err) {
          cacheWarning = `Could not persist capture cache: ${(err as Error).message}. --detail lookups may miss this capture.`;
        }
      }

      if (opts.static) {
        const { discoverEndpoints } = await import('../browser/discover.js');
        emitResult({
          ...await discoverEndpoints(page, displayEntries, true),
          networkSource: reusedCache ? 'cache' : rawItems.length ? 'live' : 'empty',
          ...(cachedSavedAt ? { networkSavedAt: cachedSavedAt } : {}),
          ...(cacheWarning ? { cacheWarning } : {}),
        });
        return;
      }

      // Pair each cache entry with its shape up front so --filter can read
      // segments without recomputing, and the --raw view can keep the full
      // body. Cache persistence above stored the unfiltered set on purpose:
      // later `--detail <key>` lookups must still see requests that the
      // current --filter narrowed out.
      const shaped = displayEntries.map((e) => ({ entry: e, shape: inferShape(e.body) }));
      const visible = filterFields
        ? shaped.filter((s) => shapeMatchesFilter(s.shape, filterFields))
        : shaped;
      const filterDropped = filterFields ? shaped.length - visible.length : 0;

      const envelope: Record<string, unknown> = {
        session,
        captured_at: new Date().toISOString(),
        count: visible.length,
        filtered_out: filteredOut,
      };
      if (reusedCache) envelope.cache_reused = true;
      if (filterFields) {
        envelope.filter = filterFields;
        envelope.filter_dropped = filterDropped;
      }
      if (cacheWarning) envelope.cache_warning = cacheWarning;

      const truncatedCount = visible.filter((s) => s.entry.body_truncated).length;
      if (truncatedCount > 0) {
        envelope.body_truncated_count = truncatedCount;
        envelope.body_truncated_hint = 'Some bodies exceeded the capture limit; their `shape` reflects only the captured prefix.';
      }

      if (opts.raw) {
        envelope.entries = visible.map((s) => ({
          ...s.entry,
          ...(typeof s.entry.timestamp === 'number' ? { timestamp: toIsoTimestamp(s.entry.timestamp) } : {}),
        }));
      } else {
        envelope.entries = visible.map((s) => ({
          key: s.entry.key,
          method: s.entry.method,
          ...(typeof s.entry.timestamp === 'number' ? { timestamp: toIsoTimestamp(s.entry.timestamp) } : {}),
          status: s.entry.status,
          url: s.entry.url,
          ct: s.entry.ct,
          size: s.entry.size,
          shape: s.shape,
          ...(s.entry.body_truncated ? { body_truncated: true } : {}),
        }));
        envelope.detail_hint = `Run opencli browser network --detail <key> --session ${JSON.stringify(session)} for full body.`;
      }
      emitResult(envelope);
    }));

  // ── Session ──

  browser.command('close').description('Release the current browser session tab lease')
    .action(browserAction(async (page) => {
      await page.closeWindow?.();
      emitResult('Browser session tab lease released');
    }));


  function addScopeOptions(command: Command, native = false): void {
    native ||= command.name() === 'chrome' || command.name() === 'session';
    if (!command.commands.length) {
      if (!native) {
        command.option('--session <name>', 'Required page session');
        command.option('--window <mode>', 'Browser window mode: foreground or background');
      }
      command.option('--profile <name>', 'Chrome profile/context');
    }
    for (const child of command.commands) addScopeOptions(child, native);
  }
  addScopeOptions(browser);
  installCommanderNamespaceStructuredHelp(browser, { globalCommand: program, description: originalBrowserDescription });
  return browser;
}
