/**
 * Aria snapshot formatter: parses snapshot text into clean format.
 *
 * 4-pass pipeline:
 * 1. Parse & filter: strip annotations, metadata, noise, ads, boilerplate subtrees
 * 2. Deduplicate: generic/text parent match, heading+link, nested identical links
 * 3. Prune: empty containers (iterative bottom-up)
 * 4. Collapse: single-child containers
 */

import type { SnapshotOptions } from './types.js';

const DEFAULT_MAX_TEXT_LENGTH = 200;

// Roles that are pure noise and should always be filtered
const NOISE_ROLES = new Set([
  'none', 'presentation', 'separator', 'paragraph', 'tooltip', 'status',
]);

// Roles whose entire subtree should be removed (footer boilerplate, etc.)
const SUBTREE_NOISE_ROLES = new Set([
  'contentinfo',
]);

// Roles considered interactive (clickable/typeable)
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio',
  'combobox', 'tab', 'menuitem', 'option', 'switch',
  'slider', 'spinbutton', 'searchbox',
]);

// Structural landmark roles kept even in interactive mode
const LANDMARK_ROLES = new Set([
  'main', 'navigation', 'banner', 'heading', 'search',
  'region', 'list', 'listitem', 'article', 'complementary',
  'group', 'toolbar', 'tablist',
]);

// Container roles eligible for pruning and collapse
const CONTAINER_ROLES = new Set([
  'list', 'listitem', 'group', 'toolbar', 'tablist',
  'navigation', 'region', 'complementary',
  'search', 'article', 'paragraph', 'figure',
]);

// Decorator / separator text that adds no semantic value
const DECORATOR_TEXT = new Set(['•', '·', '|', '—', '-', '/', '\\']);

// Ad-related & boilerplate patterns (precompiled)
const AD_TEXT_RE = /sponsored|advertisement|广告/i;
const AD_URL_RE = /googleadservices\.com\/pagead\/|alb\.reddit\.com\/cr\?|doubleclick\.net\/|cm\.bilibili\.com\/cm\/api\/fees\//;
const BOILERPLATE_RE = /回到顶部|back to top|scroll to top|go to top/i;

/**
 * Parse role and text from a trimmed snapshot line.
 * Handles quoted labels and trailing text after colon correctly,
 * including lines wrapped in single quotes.
 */
function parseLine(trimmed: string): { role: string; text: string; hasText: boolean; trailingText: string } {
  // Unwrap outer single quotes if present (snapshot wraps lines with special chars)
  let line = trimmed;
  if (line.startsWith("'") && line.endsWith("':")) {
    line = line.slice(1, -2) + ':';
  } else if (line.startsWith("'") && line.endsWith("'")) {
    line = line.slice(1, -1);
  }

  // Role is the first word
  const roleMatch = line.match(/^([a-zA-Z]+)\b/);
  const role = roleMatch ? roleMatch[1].toLowerCase() : '';

  // Extract quoted text content (the semantic label)
  const textMatch = line.match(/"([^"]*)"/);
  const text = textMatch ? textMatch[1] : '';

  // For trailing text: locate the last structural `:` outside quoted strings and bracket annotations.
  // This avoids matching colons inside quoted labels like "Account: user@email.com".
  let origColonIdx = -1;
  let inQuotes = false;
  let bracketDepth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      else if (ch === ':' && bracketDepth === 0) origColonIdx = i;
    }
  }
  const trailingText = origColonIdx !== -1 ? line.slice(origColonIdx + 1).trim() : '';

  return { role, text, hasText: text.length > 0 || trailingText.length > 0, trailingText };
}

/**
 * Strip ALL bracket annotations from a content line, preserving quoted strings.
 * Handles both double-quoted and outer single-quoted lines.
 */
function stripAnnotations(content: string): string {
  if (!content.includes('[') && !content.startsWith("'")) {
    return content.includes('  ') ? content.replace(/\s{2,}/g, ' ').trim() : content.trim();
  }
  // Unwrap outer single quotes first
  let line = content;
  if (line.startsWith("'") && (line.endsWith("':") || line.endsWith("'"))) {
    if (line.endsWith("':")) {
      line = line.slice(1, -2) + ':';
    } else {
      line = line.slice(1, -1);
    }
  }

  // Split by double quotes to protect quoted content
  const parts = line.split('"');
  for (let i = 0; i < parts.length; i += 2) {
    // Only strip annotations from non-quoted parts (even indices)
    parts[i] = parts[i].replace(/\s*\[[^\]]*\]/g, '');
  }
  return parts.join('"').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Check if a line is a metadata-only line (like /url: ...).
 */
function isMetadataLine(trimmed: string): boolean {
  return /^\/[a-zA-Z]+:/.test(trimmed);
}

/**
 * Check if text content is purely decorative (separators, dots, etc.)
 */
function isDecoratorText(text: string): boolean {
  return DECORATOR_TEXT.has(text.trim());
}

/**
 * Check if a node is ad-related based on its text content.
 */
function isAdNode(text: string, trailingText: string): boolean {
  return AD_TEXT_RE.test(text) || AD_TEXT_RE.test(trailingText)
    || AD_URL_RE.test(text) || AD_URL_RE.test(trailingText);
}

/**
 * Check if a node is boilerplate UI (back-to-top, etc.)
 */
function isBoilerplateNode(text: string): boolean {
  return BOILERPLATE_RE.test(text);
}

/**
 * Check if a role is noise that should be filtered.
 */
function isNoiseNode(role: string, hasText: boolean, text: string, trailingText: string): boolean {
  if (NOISE_ROLES.has(role)) return true;
  // generic without text is a wrapper
  if (role === 'generic' && !hasText) return true;
  // img without alt text is noise
  if (role === 'img' && !hasText) return true;
  // Decorator-only text nodes
  if ((role === 'generic' || role === 'text') && hasText) {
    const content = trailingText || text;
    if (isDecoratorText(content)) return true;
  }
  return false;
}

interface Entry {
  depth: number;
  content: string;
  role: string;
  text: string;
  trailingText: string;
  isInteractive: boolean;
  isLandmark: boolean;
}

export function formatSnapshot(raw: string, opts: SnapshotOptions = {}): string {
  if (!raw || typeof raw !== 'string') return '';

  const maxTextLen = opts.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
  const lines = raw.split('\n');

  // === Pass 1: Parse, filter, and collect entries (merged with ad/boilerplate subtree skip) ===
  const parsed: Entry[] = [];
  let refCounter = 0;
  let skipUntilDepth = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    const indent = line.length - line.trimStart().length;
    const depth = Math.floor(indent / 2);

    // Subtree skip zone (noise roles, ads, boilerplate)
    if (skipUntilDepth >= 0) {
      if (depth > skipUntilDepth) continue;
      skipUntilDepth = -1;
    }

    let content = line.trimStart();
    if (content.startsWith('- ')) content = content.slice(2);
    if (isMetadataLine(content)) continue;
    if (opts.maxDepth !== undefined && depth > opts.maxDepth) continue;

    const { role, text, hasText, trailingText } = parseLine(content);

    if (isNoiseNode(role, hasText, text, trailingText)) continue;

    // Subtree noise roles (contentinfo footer, etc.)
    if (SUBTREE_NOISE_ROLES.has(role)) { skipUntilDepth = depth; continue; }

    // Ads and boilerplate — skip entire subtree (merged from old Pass 2)
    if (isAdNode(text, trailingText) || isBoilerplateNode(text)) { skipUntilDepth = depth; continue; }

    content = stripAnnotations(content);

    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isLandmark = LANDMARK_ROLES.has(role);
    if (opts.interactive && !isInteractive && !isLandmark && !hasText) continue;

    if (opts.compact) {
      content = content.replace(/\s*\[.*?\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
    }
    if (maxTextLen > 0 && content.length > maxTextLen) {
      content = content.slice(0, maxTextLen) + '…';
    }
    if (isInteractive) {
      refCounter++;
      content = `[@${refCounter}] ${content}`;
    }

    parsed.push({ depth, content, role, text, trailingText, isInteractive, isLandmark });
  }

  // === Pass 2: Deduplicate (O(N) monotonic parent stack + heading/link + nested links) ===
  const deduped: Entry[] = [];
  const depthStack: Entry[] = [];
  const pushDeduped = (kept: Entry) => {
    deduped.push(kept);
    while (depthStack.length > 0 && depthStack[depthStack.length - 1].depth >= kept.depth) {
      depthStack.pop();
    }
    depthStack.push(kept);
  };
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];

    // Dedup: generic/text child matching parent label
    if (entry.role === 'generic' || entry.role === 'text') {
      let parent: Entry | undefined;
      for (let j = depthStack.length - 1; j >= 0; j--) {
        if (depthStack[j].depth < entry.depth) { parent = depthStack[j]; break; }
        if (depthStack[j].depth === entry.depth) break;
      }
      if (parent) {
        const childText = entry.trailingText || entry.text;
        if (childText && parent.text && childText === parent.text) continue;
      }
    }

    // Dedup: heading + child link with identical label
    if (entry.role === 'heading' && entry.text) {
      const next = parsed[i + 1];
      if (next && next.role === 'link' && next.text === entry.text && next.depth === entry.depth + 1) {
        pushDeduped(entry);
        i++; // skip the link, preserve its children
        continue;
      }
    }

    // Dedup: nested identical links (skip parent, keep child)
    if (entry.role === 'link' && entry.text) {
      const next = parsed[i + 1];
      if (next && next.role === 'link' && next.text === entry.text && next.depth === entry.depth + 1) {
        continue;
      }
    }

    pushDeduped(entry);
  }

  // === Pass 3: O(N) reverse prune of empty containers ===
  const current: Entry[] = [];
  for (let i = deduped.length - 1; i >= 0; i--) {
    const entry = deduped[i];
    if (CONTAINER_ROLES.has(entry.role) && !entry.text && !entry.trailingText) {
      const nextKept = current[current.length - 1];
      if (!nextKept || nextKept.depth <= entry.depth) continue;
    }
    current.push(entry);
  }
  current.reverse();

  // === Pass 4: O(N) collapse of single-child containers ===
  const collapsed: Entry[] = [];
  for (let i = 0; i < current.length; i++) {
    const entry = current[i];

    if (CONTAINER_ROLES.has(entry.role) && !entry.text && !entry.trailingText) {
      const next = current[i + 1];
      const afterNext = current[i + 2];
      if (next && next.depth === entry.depth + 1 && (!afterNext || afterNext.depth <= entry.depth)) {
        collapsed.push({
          ...entry,
          content: entry.content.replace(/:$/, '') + ' > ' + next.content,
          role: next.role,
          text: next.text,
          trailingText: next.trailingText,
          isInteractive: next.isInteractive,
        });
        i++;
        continue;
      }
    }

    collapsed.push(entry);
  }

  return collapsed.map(e => '  '.repeat(e.depth) + e.content).join('\n');
}
