import type { OffsetRange, TopicLink } from '../model';
import { tokenizeInlineMarkdown, type InlineMarkdownToken } from './inlineMarkdown';

export interface ParsedTitleParts {
  readonly titleRaw: string;
  readonly displayTitle: string;
  readonly titleRange: OffsetRange;
  readonly preservedPrefix: string;
  readonly preservedBlockId: string | null;
  readonly links: readonly TopicLink[];
}

const TASK_PREFIX_RE = /^(\[[^[\]]\][ \t]+)/;
function skipSpaceLeft(text: string, start: number, end: number): number {
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return end;
}

/**
 * Extracts editable title range while protecting task markers ("[ ] ", "[x] ")
 * and trailing Obsidian block IDs ("^block-id") from accidental overwrites.
 */
export function parseTitleParts(
  lineText: string,
  lineStartOffset: number,
  contentStartColumn: number,
  isHeading: boolean,
): ParsedTitleParts {
  let contentStart = contentStartColumn;
  let contentEnd = lineText.length;

  if (isHeading) {
    const end = skipSpaceLeft(lineText, contentStart, contentEnd);
    let pos = end;
    while (pos > contentStart && lineText[pos - 1] === '#') pos--;
    const before = skipSpaceLeft(lineText, contentStart, pos);
    if (pos < end && before < pos) contentEnd = before;
  }

  let preservedPrefix = '';
  if (!isHeading) {
    const sliceAfterMarker = lineText.slice(contentStart, contentEnd);
    const taskMatch = TASK_PREFIX_RE.exec(sliceAfterMarker);
    if (taskMatch && taskMatch[1] !== undefined) {
      preservedPrefix = taskMatch[1];
      contentStart += preservedPrefix.length;
    }
  }

  let preservedBlockId: string | null = null;
  contentEnd = skipSpaceLeft(lineText, contentStart, contentEnd);
  let pos = contentEnd;
  while (pos > contentStart && /[a-zA-Z0-9-]/.test(lineText[pos - 1]!)) pos--;
  if (pos < contentEnd && pos > contentStart && lineText[pos - 1] === '^') {
    const before = skipSpaceLeft(lineText, contentStart, pos - 1);
    if (before < pos - 1) {
      preservedBlockId = lineText.slice(pos - 1, contentEnd);
      contentEnd = before;
    }
  }

  const titleRaw = lineText.slice(contentStart, contentEnd);
  const tokens = tokenizeInlineMarkdown(titleRaw);
  const links = linksFromTokens(tokens);
  const displayTitle = displayFromTokens(tokens);

  return {
    titleRaw,
    displayTitle,
    titleRange: {
      start: lineStartOffset + contentStart,
      end: lineStartOffset + contentEnd,
    },
    preservedPrefix,
    preservedBlockId,
    links,
  };
}

export function extractTitleLinks(titleRaw: string): readonly TopicLink[] {
  return linksFromTokens(tokenizeInlineMarkdown(titleRaw));
}

function linksFromTokens(tokens: readonly InlineMarkdownToken[]): readonly TopicLink[] {
  const links: TopicLink[] = [];
  for (const token of tokens) {
    if (token.kind === 'wikilink') {
      links.push({ kind: 'wikilink', target: token.target, label: token.label });
    } else if (token.kind === 'mdlink') {
      links.push({ kind: 'markdown', target: token.rawTarget, label: token.label });
    } else if (token.kind === 'url') {
      links.push({ kind: 'url', target: token.raw, label: token.raw });
    }
  }
  return links;
}

export function formatDisplayTitle(titleRaw: string): string {
  return displayFromTokens(tokenizeInlineMarkdown(titleRaw));
}

function displayFromTokens(tokens: readonly InlineMarkdownToken[]): string {
  let out = '';
  for (const token of tokens) {
    if (token.kind === 'plain') {
      out += token.text;
    } else if (token.kind === 'wikilink' || token.kind === 'mdlink') {
      out += token.label;
    } else {
      out += token.raw;
    }
  }
  return out.trim();
}
