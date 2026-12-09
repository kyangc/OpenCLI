import * as fs from 'node:fs';
import * as path from 'node:path';

export type ConventionRuleId =
  | 'silent-column-drop'
  | 'camelCase-in-columns'
  | 'missing-access-metadata'
  | 'silent-clamp'
  | 'silent-empty-fallback'
  | 'silent-sentinel'
  | 'write-without-delete-pair';

type ManifestArg = {
  name?: string;
  positional?: boolean;
  required?: boolean;
  help?: string;
};

export type ManifestCommand = {
  site?: string;
  name?: string;
  access?: string;
  args?: ManifestArg[];
  columns?: string[];
  modulePath?: string;
  sourceFile?: string;
};

export type ConventionViolation = {
  rule: ConventionRuleId;
  site: string;
  name: string;
  command: string;
  message: string;
  file?: string;
  line?: number;
  details?: Record<string, unknown>;
};

export type ConventionCategory = {
  rule: ConventionRuleId;
  count: number;
  violations: ConventionViolation[];
};

export type ConventionAuditReport = {
  ok: boolean;
  summary: {
    commands: number;
    sites: number;
    files_scanned: number;
    violations: number;
  };
  categories: ConventionCategory[];
};

export type ConventionAuditOptions = {
  projectRoot: string;
  manifestPath?: string;
  target?: string;
  site?: string;
};

const RULES: ConventionRuleId[] = [
  'silent-column-drop',
  'camelCase-in-columns',
  'missing-access-metadata',
  'silent-clamp',
  'silent-empty-fallback',
  'silent-sentinel',
  'write-without-delete-pair',
];

const COLUMN_DROP_IGNORED_KEYS = new Set([
  'ok',
  'error',
]);

const WRITE_PAIR_RULES = (
  [
    ['like', ['unlike'], ['unlike']],
    ['follow', ['unfollow'], ['unfollow']],
    ['subscribe', ['unsubscribe'], ['unsubscribe']],
    ['bookmark', ['unbookmark'], ['unbookmark']],
    ['save', ['unsave'], ['unsave', 'delete', 'remove', 'rm']],
    ['create', ['delete', 'remove'], ['delete', 'remove', 'rm']],
    ['post', ['delete'], ['delete', 'remove', 'rm']],
  ] as const
).map(([verb, replaceWith, fallbacks]) => ({
  match: new RegExp(`(^|[-_])${verb}($|[-_])`),
  describe: verb,
  expected: (name: string) => [
    ...replaceWith.map((r) => name.replaceAll(verb, r)),
    ...fallbacks,
  ],
}));

export function runConventionAudit(opts: ConventionAuditOptions): ConventionAuditReport {
  const manifestPath = opts.manifestPath ?? path.join(opts.projectRoot, 'cli-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ManifestCommand[];
  const filtered = manifest.filter((entry) => matchesTarget(entry, opts));
  const violations: ConventionViolation[] = [];
  const sourceCache = new Map<string, string | null>();
  const scannedFiles = new Set<string>();

  let commandCount = 0;

  for (const entry of filtered) {
    const command = normalizeCommand(entry);
    if (!command) continue;
    commandCount++;

    if (entry.access !== 'read' && entry.access !== 'write') {
      violations.push({
        rule: 'missing-access-metadata',
        ...command,
        message: `${command.command} must declare access: 'read' | 'write'`,
      });
    }

    for (const column of entry.columns ?? []) {
      if (/[a-z][A-Z]/.test(column)) {
        violations.push({
          rule: 'camelCase-in-columns',
          ...command,
          message: `${command.command} column "${column}" should use snake_case for agent-stable keys`,
          details: { column },
        });
      }
    }

    const relative = entry.sourceFile ?? entry.modulePath;
    const sourcePath = relative ? path.join(opts.projectRoot, 'clis', relative) : null;
    if (!sourcePath) continue;
    let source = sourceCache.get(sourcePath);
    if (source === undefined) {
      try {
        source = fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf-8') : null;
      } catch {
        source = null;
      }
      sourceCache.set(sourcePath, source);
    }
    if (source == null) continue;
    scannedFiles.add(sourcePath);

    const relFile = path.relative(opts.projectRoot, sourcePath).replaceAll(path.sep, '/');
    violations.push(...auditColumnDrop(command, entry, source, relFile));
    violations.push(...auditTypedErrorPatterns(command, source, relFile));
  }

  violations.push(...auditWriteDeletePair(filtered));

  const categories = RULES.map((rule) => {
    const items = violations.filter((violation) => violation.rule === rule);
    return { rule, count: items.length, violations: items };
  });

  const sites = new Set(filtered.map((entry) => entry.site).filter((site): site is string => typeof site === 'string'));
  return {
    ok: violations.length === 0,
    summary: {
      commands: commandCount,
      sites: sites.size,
      files_scanned: scannedFiles.size,
      violations: violations.length,
    },
    categories,
  };
}

export function renderConventionAuditText(report: ConventionAuditReport): string {
  const lines: string[] = [];
  lines.push('Convention Audit Report');
  lines.push(`Scanned ${report.summary.commands} command(s) across ${report.summary.sites} site(s), ${report.summary.files_scanned} source file(s).`);
  lines.push(`Violations: ${report.summary.violations}`);
  lines.push('');
  for (const category of report.categories) {
    const marker = category.count === 0 ? 'OK' : String(category.count);
    lines.push(`${category.rule}: ${marker}`);
    for (const violation of category.violations) {
      const location = violation.file ? ` (${violation.file}${violation.line ? `:${violation.line}` : ''})` : '';
      lines.push(`  - ${violation.command}${location}`);
      lines.push(`    ${violation.message}`);
      const details = formatDetails(violation.details);
      if (details) lines.push(`    ${details}`);
    }
    lines.push('');
  }
  if (report.ok) {
    lines.push('OK - no convention violations found.');
  } else {
    lines.push('Run with -f yaml or -f json for machine-readable output.');
  }
  return lines.join('\n');
}

function normalizeCommand(entry: ManifestCommand): Pick<ConventionViolation, 'site' | 'name' | 'command'> | null {
  if (typeof entry.site !== 'string' || typeof entry.name !== 'string') return null;
  return {
    site: entry.site,
    name: entry.name,
    command: `${entry.site}/${entry.name}`,
  };
}

function matchesTarget(entry: ManifestCommand, opts: Pick<ConventionAuditOptions, 'target' | 'site'>): boolean {
  const target = opts.target?.trim();
  const site = opts.site?.trim();
  if (site && entry.site !== site) return false;
  if (!target) return true;
  if (target.includes('/')) return `${entry.site}/${entry.name}` === target;
  return entry.site === target;
}

function auditColumnDrop(
  command: Pick<ConventionViolation, 'site' | 'name' | 'command'>,
  entry: ManifestCommand,
  source: string,
  relFile: string,
): ConventionViolation[] {
  const columns = new Set(entry.columns ?? []);
  if (columns.size === 0) return [];
  const transformedIntermediateKeys = findTransformedIntermediateKeys(source, columns);
  const seen = new Set<string>();
  const violations: ConventionViolation[] = [];
  for (const object of extractPotentialRowObjects(source)) {
    const props = extractObjectProperties(object.text);
    const okProp = props.find((p) => p.key === 'ok');
    if (okProp && /^false\b/.test(okProp.value)) continue;
    const keys = [...new Set(props.map((p) => p.key))].filter((key) => !COLUMN_DROP_IGNORED_KEYS.has(key));
    if (keys.length < 2) continue;
    if (keys.includes('site') && (keys.includes('description') || keys.includes('access') || keys.includes('strategy'))) continue;
    if (!keys.some((key) => columns.has(key))) continue;
    const missing = keys.filter((key) => !columns.has(key) && !transformedIntermediateKeys.has(key));
    if (missing.length === 0) continue;
    const signature = missing.sort().join(',');
    if (seen.has(signature)) continue;
    seen.add(signature);
    violations.push({
      rule: 'silent-column-drop',
      ...command,
      file: relFile,
      line: source.slice(0, object.index).split(/\r?\n/).length,
      message: `${command.command} row emits key(s) not present in columns: ${missing.join(', ')}`,
      details: { emitted_keys: keys, columns: [...columns], missing },
    });
  }
  return violations;
}

function auditTypedErrorPatterns(
  command: Pick<ConventionViolation, 'site' | 'name' | 'command'>,
  source: string,
  relFile: string,
): ConventionViolation[] {
  const violations: ConventionViolation[] = [];
  const lines = source.split(/\r?\n/);
  const catchRanges = findCatchBlockRanges(source);
  let offset = 0;
  lines.forEach((line, index) => {
    if (/Math\.min\s*\([^)]*limit[^)]*\)/i.test(line)) {
      violations.push({
        rule: 'silent-clamp',
        ...command,
        file: relFile,
        line: index + 1,
        message: 'limit is clamped with Math.min; prefer validating and throwing ArgumentError on invalid input',
        details: { text: line.trim() },
      });
    }
    const emptyReturnIndex = line.search(/\breturn\s+\[\s*\]\s*;?/);
    if (emptyReturnIndex >= 0 && catchRanges.some((r) => offset + emptyReturnIndex >= r.start && offset + emptyReturnIndex <= r.end)) {
      violations.push({
        rule: 'silent-empty-fallback',
        ...command,
        file: relFile,
        line: index + 1,
        message: 'empty array fallback hides fetch/parse failures from agents; prefer a typed error when data is expected',
        details: { text: line.trim() },
      });
    }
    const sentinel = /(?:\?\?|\|\|)\s*(['"])(unknown|Unknown|UNKNOWN|N\/A|n\/a|NA|未知|-)\1/.exec(line);
    // Only single-line `throw new X(...)` diagnostics are ignored.
    if (sentinel && !/\bthrow\s+new\b/.test(line)) {
      violations.push({
        rule: 'silent-sentinel',
        ...command,
        file: relFile,
        line: index + 1,
        message: `sentinel fallback ${sentinel[0].trim()} can turn missing data into fake data; prefer dropping the field or throwing a typed error`,
        details: { text: line.trim() },
      });
    }
    offset += line.length + 1;
  });
  return violations;
}

function auditWriteDeletePair(entries: ManifestCommand[]): ConventionViolation[] {
  const bySite = new Map<string, ManifestCommand[]>();
  for (const entry of entries) {
    if (!entry.site || !entry.name) continue;
    const list = bySite.get(entry.site) ?? [];
    list.push(entry);
    bySite.set(entry.site, list);
  }

  const violations: ConventionViolation[] = [];
  for (const [site, siteEntries] of bySite) {
    const names = new Set(siteEntries.map((entry) => entry.name).filter((name): name is string => typeof name === 'string'));
    for (const entry of siteEntries) {
      if (entry.access !== 'write' || !entry.name) continue;
      const pair = WRITE_PAIR_RULES.find((rule) => rule.match.test(entry.name!));
      if (!pair) continue;
      const expected = [...new Set(pair.expected(entry.name).filter((name) => name !== entry.name))];
      if (expected.some((name) => names.has(name))) continue;
      violations.push({
        rule: 'write-without-delete-pair',
        site,
        name: entry.name,
        command: `${site}/${entry.name}`,
        message: `write command "${entry.name}" looks like ${pair.describe} but no matching undo/delete command exists on this site`,
        details: { expected_any_of: expected },
      });
    }
  }
  return violations;
}

const DEFAULT_ROW_OBJECT_TRIGGERS = [
  /\.push\s*\(\s*{/g,
  /\breturn\s+(?:\(\s*)?{/g,
  /=>\s*\(\s*{/g,
  /\bmap\s*:\s*{/g,
];

function extractPotentialRowObjects(
  source: string,
  triggers: readonly RegExp[] = DEFAULT_ROW_OBJECT_TRIGGERS,
): Array<{ text: string; index: number }> {
  const objects: Array<{ text: string; index: number }> = [];
  for (const trigger of triggers) {
    for (const match of source.matchAll(trigger)) {
      const openOffset = match[0].lastIndexOf('{');
      if (match.index === undefined || openOffset < 0) continue;
      const index = match.index + openOffset;
      const end = findBalancedBlockEnd(source, index);
      if (end >= 0) objects.push({ text: source.slice(index, end + 1), index });
    }
  }
  return objects;
}

function findCatchBlockRanges(source: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of source.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*{/g)) {
    if (match.index === undefined) continue;
    const openIndex = match.index + match[0].lastIndexOf('{');
    const end = findBalancedBlockEnd(source, openIndex);
    if (end >= 0) ranges.push({ start: openIndex, end });
  }
  return ranges;
}

function findBalancedBlockEnd(source: string, openIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

function extractObjectProperties(objectText: string): Array<{ key: string; value: string }> {
  const body = objectText.trim().replace(/^\{/, '').replace(/\}$/, '');
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(body, ',', (idx) => {
    parts.push(body.slice(start, idx));
    start = idx + 1;
    return false;
  });
  parts.push(body.slice(start));
  const properties: Array<{ key: string; value: string }> = [];
  for (const part of parts) {
    const property = extractProperty(part);
    if (property) properties.push(property);
  }
  return properties;
}

function extractProperty(part: string): { key: string; value: string } | null {
  const trimmed = part.trim();
  if (!trimmed || trimmed.startsWith('...') || trimmed.startsWith('[')) return null;
  const colonIndex = scanTopLevel(trimmed, ':', () => true);
  if (colonIndex >= 0) {
    const raw = trimmed.slice(0, colonIndex).trim();
    const value = trimmed.slice(colonIndex + 1).trim();
    if (/^['"][^'"]+['"]$/.test(raw)) return { key: raw.slice(1, -1), value };
    const identifier = /^([A-Za-z_$][\w$]*)$/.exec(raw);
    return identifier ? { key: identifier[1], value } : null;
  }
  const shorthand = /^([A-Za-z_$][\w$]*)\b/.exec(trimmed);
  return shorthand ? { key: shorthand[1], value: shorthand[1] } : null;
}

function findTransformedIntermediateKeys(source: string, columns: Set<string>): Set<string> {
  const transformed = new Set<string>();
  for (const object of extractPotentialRowObjects(source, [/=>\s*\(\s*{/g])) {
    for (const property of extractObjectProperties(object.text)) {
      if (!columns.has(property.key)) continue;
      for (const match of property.value.matchAll(/\b([A-Za-z_$][\w$]*(?:Raw|Class))\b/g)) {
        const rawKey = match[1];
        if (rawKey !== property.key) transformed.add(rawKey);
      }
    }
  }
  return transformed;
}

function scanTopLevel(input: string, target: string, onMatch: (index: number) => boolean): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (depth === 0 && ch === target && onMatch(i)) return i;
  }
  return -1;
}

function formatDetails(details: Record<string, unknown> | undefined): string {
  if (!details) return '';
  return Object.entries(details)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
    .join(' | ');
}
