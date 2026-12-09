/**
 * Pipeline steps: data transforms — select, map, filter, sort, limit.
 */

import type { IPage } from '../../types.js';
import { render, evalExpr } from '../template.js';

import { isRecord } from '../../utils.js';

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
  const result: Array<Record<string, unknown>> = [];
  const templateParams = isRecord(params) ? params : {};
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const row: Record<string, unknown> = {};
    for (const [key, template] of Object.entries(templateParams)) {
      if (key === 'select') continue;
      row[key] = render(template, { args, data: source, root: data, item, index: i });
    }
    result.push(row);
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
  return [...data].sort((a, b) => {
    const left = isRecord(a) ? a[key] : undefined;
    const right = isRecord(b) ? b[key] : undefined;
    const leftNum = parseFiniteSortNumber(left);
    const rightNum = parseFiniteSortNumber(right);
    const cmp = (leftNum !== null && rightNum !== null)
      ? (leftNum < rightNum ? -1 : leftNum > rightNum ? 1 : 0)
      : String(left ?? '').localeCompare(String(right ?? ''), undefined, { numeric: true });
    return reverse ? -cmp : cmp;
  });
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
