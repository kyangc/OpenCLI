/**
 * Output formatting: table, JSON, Markdown, CSV, YAML.
 */

import { createRequire } from 'node:module';
import { emitResult } from './command-output.js';
import type Table from 'cli-table3';
import type yaml from 'js-yaml';
import { normalizeOutputFormat } from './output-format.js';

const require = createRequire(import.meta.url);
let _Table: typeof Table | undefined;
let _yaml: typeof yaml | undefined;
function getTable(): typeof Table {
  if (!_Table) {
    const mod = require('cli-table3') as typeof Table & { default?: typeof Table };
    _Table = mod.default ?? mod;
  }
  return _Table;
}
function getYaml(): typeof yaml {
  if (!_yaml) _yaml = require('js-yaml') as typeof yaml;
  return _yaml;
}

export interface RenderOptions {
  fmt?: string;
  /** True when the user explicitly passed -f on the command line */
  fmtExplicit?: boolean;
  columns?: string[];
  title?: string;
  elapsed?: number;
  source?: string;
  footerExtra?: string;
}

function normalizeRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map(item =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : { value: item },
    );
  }
  if (data && typeof data === 'object') return [data as Record<string, unknown>];
  return [{ value: data }];
}

function resolveColumns(rows: Record<string, unknown>[], opts: RenderOptions): string[] {
  return opts.columns ?? Object.keys(rows[0] ?? {});
}

export function render(data: unknown, opts: RenderOptions = {}): void {
  const fmt = normalizeOutputFormat(opts.fmt ?? 'json');
  if (fmt === 'json') { emitResult(data); return; }
  switch (fmt) {
    case 'plain': renderPlain(data); break;
    case 'md': case 'markdown': renderMarkdown(data, opts); break;
    case 'csv': renderCsv(data, opts); break;
    case 'yaml': case 'yml': renderYaml(data); break;
    default: renderTable(data, opts); break;
  }
}

function renderTable(data: unknown, opts: RenderOptions): void {
  const rows = normalizeRows(data);
  if (!rows.length) { console.log('(no data)'); return; }
  const columns = resolveColumns(rows, opts);

  const header = columns.map(c => capitalize(c));
  const TableCtor = getTable();
  const table = new TableCtor({
    head: [...header],
    style: { head: [], border: [] },
    wordWrap: true,
    wrapOnWordBoundary: true,
  });

  for (const row of rows) {
    table.push(columns.map(c => {
      const v = (row as Record<string, unknown>)[c];
      return v === null || v === undefined ? '' : String(v);
    }));
  }

  console.log();
  if (opts.title) console.log(`  ${opts.title}`);
  console.log(table.toString());
  const footer: string[] = [];
  footer.push(`${rows.length} items`);
  if (opts.elapsed !== undefined) footer.push(`${opts.elapsed.toFixed(1)}s`);
  if (opts.source) footer.push(opts.source);
  if (opts.footerExtra) footer.push(opts.footerExtra);
  console.log(footer.join(' · '));
}

function renderPlain(data: unknown): void {
  const rows = normalizeRows(data);
  if (!rows.length) return;

  // Single-row single-field shortcuts for chat-style commands.
  if (rows.length === 1) {
    const row = rows[0];
    const entries = Object.entries(row);
    if (entries.length === 1) {
      const [key, value] = entries[0];
      if (key === 'response' || key === 'content' || key === 'markdown' || key === 'text' || key === 'value') {
        console.log(String(value ?? ''));
        return;
      }
    }
  }

  rows.forEach((row, index) => {
    const entries = Object.entries(row).filter(([, value]) => value !== undefined && value !== null && String(value) !== '');
    entries.forEach(([key, value]) => {
      console.log(`${key}: ${value}`);
    });
    if (index < rows.length - 1) console.log('');
  });
}


function markdownCell(value: unknown): string {
  return String(value ?? '')
    .replace(/(\\*)\|/g, (_m, backslashes: string) => backslashes + backslashes + '\\|')
    // Any embedded line break would split the physical table row.
    .replace(/\r\n?|\n/g, '<br>');
}

function renderMarkdown(data: unknown, opts: RenderOptions): void {
  const rows = normalizeRows(data);
  if (!rows.length) return;
  if (rows.length === 1) {
    const entries = Object.entries(rows[0]);
    if (entries.length === 1) {
      const [key, value] = entries[0];
      if (key === 'content' || key === 'markdown' || key === 'text' || key === 'value') {
        console.log(String(value ?? ''));
        return;
      }
    }
  }
  const columns = resolveColumns(rows, opts);
  console.log('| ' + columns.map(markdownCell).join(' | ') + ' |');
  console.log('| ' + columns.map(() => '---').join(' | ') + ' |');
  for (const row of rows) {
    console.log('| ' + columns.map(c => markdownCell((row as Record<string, unknown>)[c])).join(' | ') + ' |');
  }
}

function csvCell(value: unknown): string {
  const text = String(value ?? '');
  return text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')
    ? `"${text.replace(/"/g, '""')}"` : text;
}

function renderCsv(data: unknown, opts: RenderOptions): void {
  const rows = normalizeRows(data);
  if (!rows.length) return;
  const columns = resolveColumns(rows, opts);
  console.log(columns.map(csvCell).join(','));
  for (const row of rows) {
    console.log(columns.map(c => csvCell((row as Record<string, unknown>)[c])).join(','));
  }
}

function renderYaml(data: unknown): void {
  console.log(getYaml().dump(data, { sortKeys: false, lineWidth: 120, noRefs: true }));
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
