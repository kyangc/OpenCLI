/**
 * Pipeline steps: data transforms — select, map, filter, sort, limit.
 */

import type { IPage } from '../../types.js';
import { render, evalExpr, type RenderContext } from '../template.js';

import { isRecord } from '../../utils.js';

const NUMERIC_COLLATOR = new Intl.Collator(undefined, { numeric: true });

export async function stepSelect(_page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  const pathStr = String(render(params, { args, data }));
  if (data && typeof data === 'object') {
    let current: unknown = data;
    for (const part of pathStr.split('.')) {
      if (isRecord(current)) current = current[part];
      else if (Array.isArray(current) && /^\d+$/.test(part)) current = current[parseInt(part, 10)];
      else return null;
    }
    return current;
  }
  return data;
}

export async function stepMap(_page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (!data || typeof data !== 'object') return data;
  let source: unknown = data;

  // Support inline select: { map: { select: 'path', key: '${{ item.x }}' } }
  if (isRecord(params) && 'select' in params) {
    source = await stepSelect(null, params.select, data, args);
  }

  if (!source || typeof source !== 'object') return source;

  let items: unknown[] = Array.isArray(source) ? source : [source];
  if (isRecord(source) && Array.isArray(source.data)) items = source.data;
  const fieldEntries = isRecord(params)
    ? Object.entries(params).filter(([key]) => key !== 'select')
    : [];
  const result = new Array<Record<string, unknown>>(items.length);
  const ctx: RenderContext = { args, data: source, root: data, item: undefined, index: 0 };
  for (let i = 0; i < items.length; i++) {
    ctx.item = items[i];
    ctx.index = i;
    const row: Record<string, unknown> = {};
    for (let j = 0; j < fieldEntries.length; j++) {
      const [key, template] = fieldEntries[j];
      row[key] = render(template, ctx);
    }
    result[i] = row;
  }
  return result;
}

export async function stepFilter(_page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (!Array.isArray(data)) return data;
  return data.filter((item, i) => evalExpr(String(params), { args, item, index: i }));
}

function parseFiniteSortNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '' && /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export async function stepSort(_page: IPage | null, params: unknown, data: unknown, _args: Record<string, unknown>): Promise<unknown> {
  if (!Array.isArray(data)) return data;
  const key = isRecord(params) ? String(params.by ?? '') : String(params);
  const reverse = isRecord(params) ? params.order === 'desc' : false;
  const len = data.length;
  const decorated = new Array<{ item: unknown; num: number | null; str: string }>(len);
  let allNumeric = true;
  for (let i = 0; i < len; i++) {
    const item = data[i];
    const raw = isRecord(item) ? item[key] : undefined;
    const num = parseFiniteSortNumber(raw);
    if (num === null) allNumeric = false;
    decorated[i] = { item, num, str: allNumeric ? '' : String(raw ?? '') };
  }
  if (!allNumeric) {
    // Backfill strings for earlier numeric elements only if at least one non-numeric element existed.
    for (let i = 0; i < len; i++) {
      if (decorated[i].num !== null) {
        const item = decorated[i].item;
        decorated[i].str = String(isRecord(item) ? item[key] : '');
      }
    }
  }
  decorated.sort((a, b) => {
    const cmp = (a.num !== null && b.num !== null)
      ? (a.num < b.num ? -1 : a.num > b.num ? 1 : 0)
      : NUMERIC_COLLATOR.compare(a.str, b.str);
    return reverse ? -cmp : cmp;
  });
  return decorated.map((d) => d.item);
}

export async function stepLimit(_page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (!Array.isArray(data)) return data;
  const rendered = render(params, { args, data });
  if (rendered === undefined || rendered === null || rendered === '') return data;
  const n = Number(rendered);
  if (!Number.isFinite(n)) return data;
  if (n <= 0) return [];
  return data.slice(0, Math.floor(n));
}
