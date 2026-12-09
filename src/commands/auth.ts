import { normalizeOutputFormat } from '../output-format.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command, InvalidArgumentError, Option } from 'commander';
import { getOpenCliConfigDir } from '../config-paths.js';
import { AuthRequiredError, CommandExecutionError, CliError, getErrorMessage } from '../errors.js';
import {
  type BrowserCliCommand,
  type CliCommand,
  type CommandArgs,
  type InternalCliCommand,
  fullName,
  getRegistry,
} from '../registry.js';
import { render as renderOutput } from '../output.js';

type ExecuteCommandFn = typeof import('../execution.js').executeCommand;
let _executeCommandPromise: Promise<ExecuteCommandFn> | undefined;
function getExecuteCommand(): Promise<ExecuteCommandFn> {
  return _executeCommandPromise ??= import('../execution.js').then((mod) => mod.executeCommand);
}

type AuthStatus = 'logged_in' | 'not_logged_in' | 'unknown' | 'error';
type AuthStatusMode = 'quick' | 'full';
type AuthRefreshStatus = 'refreshed' | 'touched' | 'not_logged_in' | 'skipped' | 'unsupported' | 'error';

const AUTH_REFRESH_STATE_VERSION = 1;
const AUTH_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface AuthStatusRow {
  site: string;
  status: AuthStatus;
  logged_in: boolean | '';
  identity: string;
  checked: AuthStatusMode | 'skipped';
  error: string;
  /** Command that recovers a not_logged_in row, when the site registers a login command. */
  recovery?: string;
}

interface AuthStatusOptions {
  sites?: string;
  only?: string;
  full?: boolean;
  concurrency?: string | number;
  timeout?: string | number;
  profile?: string;
}

export interface AuthRefreshRow {
  site: string;
  status: AuthRefreshStatus;
  last_touched_at: string;
  next_refresh_at: string;
  error: string;
  /** Command that recovers a not_logged_in row, when the site registers a login command. */
  recovery?: string;
}

interface AuthRefreshOptions {
  sites?: string;
  all?: boolean;
  concurrency?: string | number;
  timeout?: string | number;
  profile?: string;
  statePath?: string;
  now?: Date;
}

interface AuthRefreshSiteState {
  last_touched_at?: string;
  last_attempt_at?: string;
  last_status?: AuthRefreshStatus;
}

interface AuthRefreshState {
  version: number;
  sites: Record<string, AuthRefreshSiteState>;
}

function parsePositiveInt(raw: string | number | undefined, label: string, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`${label} must be a positive integer. Received: "${String(raw)}"`);
  }
  return parsed;
}

function parseSiteFilter(raw: string | undefined): Set<string> | null {
  const sites = (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
  return sites.length > 0 ? new Set(sites) : null;
}

async function loadAuthRefreshState(statePath: string): Promise<AuthRefreshState> {
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<AuthRefreshState>;
    if (parsed?.version === AUTH_REFRESH_STATE_VERSION && parsed.sites && typeof parsed.sites === 'object') {
      return { version: AUTH_REFRESH_STATE_VERSION, sites: parsed.sites as Record<string, AuthRefreshSiteState> };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { version: AUTH_REFRESH_STATE_VERSION, sites: {} };
}

async function saveAuthRefreshState(statePath: string, state: AuthRefreshState): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function refreshTiming(entry: AuthRefreshSiteState | undefined, now: Date): { throttled: boolean; nextRefreshAt: string } {
  const parsed = entry?.last_touched_at ? Date.parse(entry.last_touched_at) : NaN;
  if (!Number.isFinite(parsed)) return { throttled: false, nextRefreshAt: '' };
  return {
    throttled: now.getTime() - parsed < AUTH_REFRESH_INTERVAL_MS,
    nextRefreshAt: new Date(parsed + AUTH_REFRESH_INTERVAL_MS).toISOString(),
  };
}

function authWhoamiCommands(selectedSites: Set<string> | null): CliCommand[] {
  const seen = new Set<CliCommand>();
  return [...getRegistry().values()]
    .filter((cmd) => {
      if (seen.has(cmd)) return false;
      seen.add(cmd);
      return cmd.name === 'whoami' && cmd.browser === true && cmd.access === 'read'
        && (!selectedSites || selectedSites.has(cmd.site));
    })
    .sort((a, b) => a.site.localeCompare(b.site));
}

async function loadLazyCommand(cmd: CliCommand): Promise<CliCommand> {
  const internal = cmd as InternalCliCommand;
  if (!internal._lazy || !internal._modulePath) return cmd;
  await import(pathToFileURL(internal._modulePath).href);
  return getRegistry().get(fullName(cmd)) ?? cmd;
}

function withTimeoutArg(cmd: CliCommand, timeoutSeconds: number): CliCommand {
  const hasTimeout = cmd.args.some(arg => arg.name === 'timeout');
  return {
    ...cmd,
    args: hasTimeout
      ? cmd.args
      : [...cmd.args, { name: 'timeout', type: 'int', default: timeoutSeconds, help: 'Per-site auth command timeout in seconds' }],
  };
}

async function executeProbe(
  cmd: CliCommand,
  timeoutSeconds: number,
  siteSession: 'ephemeral' | 'persistent',
  keepTab: 'false' | 'true',
  profile?: string,
): Promise<unknown> {
  const executeCommand = await getExecuteCommand();
  return executeCommand(cmd, { timeout: timeoutSeconds } as CommandArgs, false, {
    siteSession,
    keepTab,
    windowMode: 'background',
    ...(profile ? { profile } : {}),
  });
}

function quickCheckCommand(cmd: CliCommand, timeoutSeconds: number): BrowserCliCommand | null {
  if (cmd.browser !== true || typeof cmd.authStatus?.quickCheck !== 'function') return null;
  return withTimeoutArg({
    ...cmd,
    func: cmd.authStatus.quickCheck,
    navigateBefore: false,
    siteSession: 'ephemeral',
    defaultWindowMode: 'background',
  }, timeoutSeconds) as BrowserCliCommand;
}

function normalizeQuickResult(result: unknown): boolean | null {
  if (typeof result === 'boolean') return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const value = (result as Record<string, unknown>).logged_in;
    if (typeof value === 'boolean') return value;
  }
  return null;
}

function identitySummary(result: unknown): string {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  const row = result as Record<string, unknown>;
  const blocked = /(?:email|phone|real.?name|first.?name|last.?name|cookie|token|session|secret|password|csrf|jwt|bearer|wt2)/i;
  const asPrimitiveStr = (v: unknown) =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  for (const key of ['username', 'handle', 'user_id', 'id', 'name', 'nickname', 'user_type', 'url']) {
    if (!blocked.test(key)) {
      const value = asPrimitiveStr(row[key]);
      if (value) return value;
    }
  }
  for (const [key, raw] of Object.entries(row)) {
    if (key === 'site' || key === 'logged_in' || blocked.test(key)) continue;
    const value = asPrimitiveStr(raw);
    if (value) return value;
  }
  return '';
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9._@%+=:,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Suggest the site's own login command for a not_logged_in row. Only emitted
 * when `<site> login` is registered, and scoped to the same --profile the
 * check ran against so the hint targets the same browser session.
 */
function loginRecovery(site: string, profile?: string): { recovery?: string } {
  const login = getRegistry().get(fullName({ site, name: 'login' }));
  if (!login || login.browser !== true) return {};
  const profileArg = profile ? `--profile ${shellArg(profile)} ` : '';
  return { recovery: `opencli ${profileArg}${site} login` };
}

function formatCliError(error: unknown): string {
  const code = error instanceof CliError ? error.code : '';
  const message = getErrorMessage(error);
  return code ? `${code}: ${message}` : message;
}

function statusRow(
  site: string,
  status: AuthStatus,
  checked: AuthStatusMode | 'skipped',
  extra: { logged_in?: boolean | ''; identity?: string; error?: string; profile?: string } = {},
): AuthStatusRow {
  return {
    site,
    status,
    logged_in: extra.logged_in ?? '',
    identity: extra.identity ?? '',
    checked,
    error: extra.error ?? '',
    ...(status === 'not_logged_in' ? loginRecovery(site, extra.profile) : {}),
  };
}

function refreshCommand(cmd: CliCommand, timeoutSeconds: number): BrowserCliCommand | null {
  if (cmd.browser !== true) return null;
  let refreshFunc = cmd.authStatus?.refresh;
  if (typeof refreshFunc !== 'function') {
    const quickCheck = cmd.authStatus?.quickCheck;
    if (typeof quickCheck !== 'function' || !cmd.domain) return null;
    const refreshUrl = /^https?:\/\//.test(cmd.domain) ? cmd.domain : `https://${cmd.domain}`;
    refreshFunc = async (page, kwargs, debug) => {
      await page.goto(refreshUrl);
      await page.wait(1);
      const loggedIn = normalizeQuickResult(await quickCheck(page, kwargs, debug));
      if (loggedIn === false) {
        throw new AuthRequiredError(cmd.domain ?? cmd.site, `Auth refresh quickCheck failed for ${cmd.site}`);
      }
      if (loggedIn === null) throw new CommandExecutionError(`Auth refresh could not determine login status for ${cmd.site}; run whoami`);
      return { status: 'touched' };
    };
  }
  return withTimeoutArg({
    ...cmd,
    func: refreshFunc,
    navigateBefore: false,
    siteSession: 'persistent',
    defaultWindowMode: 'background',
  }, timeoutSeconds) as BrowserCliCommand;
}

async function runQuick(cmd: CliCommand, opts: { timeoutSeconds: number; profile?: string }): Promise<AuthStatusRow> {
  try {
    const loaded = await loadLazyCommand(cmd);
    const quickCmd = quickCheckCommand(loaded, opts.timeoutSeconds);
    if (!quickCmd) {
      return statusRow(cmd.site, 'unknown', 'skipped', { error: 'quickCheck not implemented; use --full to run whoami' });
    }
    const loggedIn = normalizeQuickResult(await executeProbe(quickCmd, opts.timeoutSeconds, 'ephemeral', 'false', opts.profile));
    if (loggedIn === true) return statusRow(cmd.site, 'logged_in', 'quick', { logged_in: true });
    if (loggedIn === false) return statusRow(cmd.site, 'not_logged_in', 'quick', { logged_in: false, profile: opts.profile });
    return statusRow(cmd.site, 'unknown', 'quick', { error: 'quickCheck returned no boolean logged_in signal' });
  } catch (error) {
    return error instanceof AuthRequiredError
      ? statusRow(cmd.site, 'not_logged_in', 'quick', { logged_in: false, profile: opts.profile })
      : statusRow(cmd.site, 'error', 'quick', { error: formatCliError(error) });
  }
}

async function runFull(cmd: CliCommand, opts: { timeoutSeconds: number; profile?: string }): Promise<AuthStatusRow> {
  try {
    const loaded = await loadLazyCommand(cmd);
    const result = await executeProbe(withTimeoutArg(loaded, opts.timeoutSeconds), opts.timeoutSeconds, 'ephemeral', 'false', opts.profile);
    if (normalizeQuickResult(result) === false) throw new AuthRequiredError(cmd.domain ?? cmd.site);
    const rows = Array.isArray(result) ? result : [result];
    if (!rows.length || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).length === 0 || ('logged_in' in row && typeof row.logged_in !== 'boolean'))) {
      throw new CommandExecutionError(`${cmd.site} whoami returned an invalid account result`);
    }
    if (rows.some(row => row.logged_in === false)) throw new AuthRequiredError(cmd.domain ?? cmd.site);
    return statusRow(cmd.site, 'logged_in', 'full', { logged_in: true, identity: identitySummary(result) });
  } catch (error) {
    return error instanceof AuthRequiredError
      ? statusRow(cmd.site, 'not_logged_in', 'full', { logged_in: false, profile: opts.profile })
      : statusRow(cmd.site, 'error', 'full', { error: formatCliError(error) });
  }
}

async function runRefresh(cmd: CliCommand, opts: {
  timeoutSeconds: number;
  profile?: string;
  now: Date;
  state: AuthRefreshState;
  force: boolean;
}): Promise<AuthRefreshRow> {
  // Keep legacy unprofiled state separate from every explicit browser profile.
  const stateKey = opts.profile ? JSON.stringify([opts.profile, cmd.site]) : cmd.site;
  const existing = opts.state.sites[stateKey];
  const timing = refreshTiming(existing, opts.now);
  const baseRow = (status: AuthRefreshStatus, error: string, touched = existing?.last_touched_at ?? '', next = timing.nextRefreshAt): AuthRefreshRow => ({
    site: cmd.site,
    status,
    last_touched_at: touched,
    next_refresh_at: next,
    error,
  });

  if (!opts.force && timing.throttled) return baseRow('skipped', '');

  const attemptAt = opts.now.toISOString();
  try {
    const loaded = await loadLazyCommand(cmd);
    const refreshCmd = refreshCommand(loaded, opts.timeoutSeconds);
    if (!refreshCmd) {
      opts.state.sites[stateKey] = { ...existing, last_attempt_at: attemptAt, last_status: 'unsupported' };
      return baseRow('unsupported', 'refresh probe is not available for this site');
    }

    const result = await executeProbe(refreshCmd, opts.timeoutSeconds, 'persistent', 'true', opts.profile);
    const row = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null;
    const status: AuthRefreshStatus = row?.status === 'refreshed' || row?.refreshed === true ? 'refreshed' : 'touched';
    opts.state.sites[stateKey] = { ...existing, last_attempt_at: attemptAt, last_touched_at: attemptAt, last_status: status };
    return baseRow(status, '', attemptAt, new Date(opts.now.getTime() + AUTH_REFRESH_INTERVAL_MS).toISOString());
  } catch (error) {
    const status: AuthRefreshStatus = error instanceof AuthRequiredError ? 'not_logged_in' : 'error';
    opts.state.sites[stateKey] = { ...existing, last_attempt_at: attemptAt, last_status: status };
    return error instanceof AuthRequiredError
      ? { ...baseRow('not_logged_in', ''), ...loginRecovery(cmd.site, opts.profile) }
      : baseRow('error', formatCliError(error));
  }
}

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function collectAuthStatus(options: AuthStatusOptions): Promise<AuthStatusRow[]> {
  const mode: AuthStatusMode = options.full ? 'full' : 'quick';
  const concurrency = parsePositiveInt(options.concurrency, '--concurrency', mode === 'full' ? 3 : 8);
  const timeoutSeconds = parsePositiveInt(options.timeout, '--timeout', mode === 'full' ? 20 : 8);
  const only = String(options.only ?? 'all');
  if (!['all', 'logged-in', 'not-logged-in', 'unknown', 'error'].includes(only)) {
    throw new InvalidArgumentError('--only must be one of: all, logged-in, not-logged-in, unknown, error');
  }

  const commands = authWhoamiCommands(parseSiteFilter(options.sites));
  const rows = await mapConcurrent(commands, concurrency, cmd => (
    mode === 'full'
      ? runFull(cmd, { timeoutSeconds, profile: options.profile })
      : runQuick(cmd, { timeoutSeconds, profile: options.profile })
  ));

  const normalizedOnly = only.replace(/-/g, '_');
  return normalizedOnly === 'all' ? rows : rows.filter(row => row.status === normalizedOnly);
}

export async function collectAuthRefresh(options: AuthRefreshOptions): Promise<AuthRefreshRow[]> {
  const concurrency = parsePositiveInt(options.concurrency, '--concurrency', 3);
  const timeoutSeconds = parsePositiveInt(options.timeout, '--timeout', 20);
  const statePath = options.statePath ?? join(getOpenCliConfigDir(), 'auth-refresh.json');
  const now = options.now ?? new Date();
  const state = await loadAuthRefreshState(statePath);

  const commands = authWhoamiCommands(parseSiteFilter(options.sites));
  const rows = await mapConcurrent(commands, concurrency, cmd => runRefresh(cmd, {
    timeoutSeconds,
    profile: options.profile,
    now,
    state,
    force: options.all === true,
  }));
  await saveAuthRefreshState(statePath, state);
  return rows;
}

function addCommonAuthOptions(command: Command, siteHelp: string): Command {
  return command
    .option('--site <sites>', siteHelp)
    .option('--concurrency <n>', 'Maximum sites to check at once')
    .option('--timeout <seconds>', 'Per-site timeout in seconds');
}

function commandProfile(command: Command): string | undefined {
  const globals = typeof command.optsWithGlobals === 'function' ? command.optsWithGlobals() as Record<string, unknown> : {};
  return typeof globals.profile === 'string' && globals.profile.trim() ? globals.profile.trim() : undefined;
}

function renderAuthRows(command: Command, opts: Record<string, unknown>, rows: unknown, columns: string[], title: string, source: string): void {
  renderOutput(rows, {
    fmt: typeof opts.format === 'string' ? opts.format : 'json',
    fmtExplicit: command.getOptionValueSource('format') === 'cli',
    columns,
    title,
    source,
  });
}

export function registerAuthCommands(program: Command): Command {
  const auth = program
    .command('auth')
    .description('Inspect website login status');

  const status = addCommonAuthOptions(
    auth.command('status').description('Show login status for sites with auth adapters'),
    'Comma-separated site names to check, e.g. github,chatgpt',
  )
    .option('--full', 'Run full per-site whoami probes instead of quick no-navigation checks', false)
    .addOption(new Option('--only <status>', 'Filter rows by status').choices(['all', 'logged-in', 'not-logged-in', 'unknown', 'error']).default('all'))
    .option('-f, --format <fmt>', 'Output format: table, plain, json, yaml, md, csv', normalizeOutputFormat, 'json')
    .action(async (opts) => {
      const rows = await collectAuthStatus({
        sites: opts.site,
        full: opts.full === true,
        concurrency: opts.concurrency,
        timeout: opts.timeout,
        only: opts.only,
        profile: commandProfile(status),
      });
      renderAuthRows(status, opts, rows, ['site', 'status', 'identity', 'checked', 'error'], 'opencli/auth status', opts.full ? 'full whoami probe' : 'quick auth check');
    });

  const refresh = addCommonAuthOptions(
    auth.command('refresh').description('Touch logged-in site sessions to keep browser auth fresh'),
    'Comma-separated site names to refresh, e.g. github,claude',
  )
    .option('--all', 'Ignore the 24h refresh throttle and force every selected site', false)
    .option('-f, --format <fmt>', 'Output format: table, plain, json, yaml, md, csv', normalizeOutputFormat, 'json')
    .action(async (opts) => {
      const rows = await collectAuthRefresh({
        sites: opts.site,
        all: opts.all === true,
        concurrency: opts.concurrency,
        timeout: opts.timeout,
        profile: commandProfile(refresh),
      });
      renderAuthRows(refresh, opts, rows, ['site', 'status', 'last_touched_at', 'next_refresh_at', 'error'], 'opencli/auth refresh', opts.all ? 'forced persistent touch' : 'persistent touch with 24h throttle');
    });

  return auth;
}
