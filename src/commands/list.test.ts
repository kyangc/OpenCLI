import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { cli, getRegistry, Strategy, type CliCommand } from '../registry.js';
import { registerListCommand, serializeAdapterCatalog } from './list.js';

const registry = getRegistry();
let saved: Map<string, ReturnType<typeof cli>>;

beforeEach(() => {
  saved = new Map(registry);
  registry.clear();
});
afterEach(() => {
  registry.clear();
  for (const [key, command] of saved) registry.set(key, command);
  vi.restoreAllMocks();
});

async function list(...args: string[]) {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = new Command().exitOverride();
  registerListCommand(program);
  await program.parseAsync(['node', 'opencli', 'list', ...args]);
  return JSON.parse(String(output.mock.calls.at(-1)?.[0]));
}

describe('list --full catalog export', () => {
  it('exports every unique adapter and complete argument metadata beyond the default page', async () => {
    for (let index = 0; index < 30; index++) {
      cli({
        site: 'catalog', name: `read-${index}`, aliases: [`alias-${index}`],
        description: 'Read catalog data', access: 'read', browser: true,
        strategy: Strategy.PUBLIC, siteSession: 'persistent', domain: 'catalog.test',
        args: [{ name: 'query', positional: true, required: true, help: 'Search query' }],
        columns: ['title'],
      });
    }
    const result = await list('--full', '-f', 'json');
    expect(result.ok).toBe(true);
    expect(result.data).toHaveLength(30);
    expect(result.data[0]).toMatchObject({
      command: 'catalog/read-0', site: 'catalog', name: 'read-0', aliases: ['alias-0'],
      access: 'read', browser: true, domain: 'catalog.test', siteSession: 'persistent',
      args: [{ name: 'query', type: 'string', positional: true, required: true, help: 'Search query' }],
      columns: ['title'],
    });
    expect(result.data.some((row: { command: string }) => row.command === 'list')).toBe(false);
  });

  it('applies site and text filters while keeping the summary list paginated by default', async () => {
    for (const site of ['first', 'second']) {
      for (const name of ['read', 'write']) {
        cli({ site, name, description: `${name} data`, access: name === 'read' ? 'read' : 'write', strategy: Strategy.PUBLIC });
      }
    }
    expect((await list('read', '--site', 'second', '--full')).data).toEqual([
      expect.objectContaining({ command: 'second/read', site: 'second', args: [] }),
    ]);
    const summary = (await list('--site', 'first', '--limit', '1')).data;
    expect(summary).toEqual({ total: 2, nextOffset: 1, commands: [
      { command: 'first read', description: 'read data', access: 'read' },
    ] });
  });
});

describe('serializeAdapterCatalog', () => {
  it('serializes builtin, user, override, and plugin adapters with args and origin', () => {
    const commands: CliCommand[] = [
      {
        site: 'wttr',
        name: 'current',
        description: 'Local override weather',
        access: 'read',
        browser: false,
        strategy: Strategy.PUBLIC,
        origin: 'override',
        args: [
          { name: 'city', type: 'str', positional: true, required: true, help: 'City name' },
        ],
      },
      {
        site: 'privateprobe',
        name: 'ping',
        description: 'Custom private adapter',
        access: 'write',
        browser: true,
        domain: 'example.com',
        strategy: Strategy.COOKIE,
        origin: 'user',
        args: [
          { name: 'count', type: 'int', default: 1, help: 'Ping count' },
        ],
      },
    ];

    const result = serializeAdapterCatalog(commands);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      site: 'privateprobe',
      name: 'ping',
      access: 'write',
      browser: true,
      origin: 'user',
      args: [{ name: 'count', type: 'int', default: 1, required: false, help: 'Ping count' }],
    });
    expect(result[1]).toMatchObject({
      site: 'wttr',
      name: 'current',
      access: 'read',
      browser: false,
      origin: 'override',
      args: [{ name: 'city', type: 'str', positional: true, required: true, help: 'City name' }],
    });
  });

  it('defaults origin to builtin when unset and filters by site and query terms', () => {
    const commands: CliCommand[] = [
      { site: 'alpha', name: 'one', description: 'First', access: 'read', browser: false, args: [] },
      { site: 'beta', name: 'two', description: 'Second', access: 'read', browser: false, args: [] },
    ];
    expect(serializeAdapterCatalog(commands, 'beta')).toHaveLength(1);
    expect(serializeAdapterCatalog(commands, undefined, 'first')).toEqual([
      expect.objectContaining({ site: 'alpha', name: 'one', origin: 'builtin' }),
    ]);
  });

  it('exposes --catalog via opencli list --catalog -f json', async () => {
    const cmd = cli({ site: 'pluginprobe', name: 'check', description: 'Plugin check', access: 'read', strategy: Strategy.PUBLIC });
    cmd.origin = 'plugin';
    const result = await list('--catalog', '--site', 'pluginprobe', '-f', 'json');
    expect(result.ok).toBe(true);
    expect(result.data).toEqual([
      expect.objectContaining({ site: 'pluginprobe', name: 'check', origin: 'plugin' }),
    ]);
  });
});
