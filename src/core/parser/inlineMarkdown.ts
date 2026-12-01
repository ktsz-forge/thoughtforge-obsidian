export interface ParsedMarkdownInlineLink {
  readonly end: number;
  readonly isImage: boolean;
  readonly label: string;
  readonly rawTarget: string;
}

export type InlineMarkdownToken =
  | { readonly kind: 'plain'; readonly text: string }
  | { readonly kind: 'code'; readonly raw: string }
  | { readonly kind: 'wikiembed'; readonly raw: string }
  | { readonly kind: 'mdimage'; readonly raw: string }
  | { readonly kind: 'wikilink'; readonly raw: string; readonly target: string; readonly label: string }
  | { readonly kind: 'mdlink'; readonly raw: string; readonly rawTarget: string; readonly label: string }
  | { readonly kind: 'url'; readonly raw: string };

// Each table describes the result of scanning a suffix. Build it only when a
// matching construct is requested, then reuse it for every candidate in the input.
export class InlineScanIndex {
  private ticks?: Int32Array;
  private labels?: Int32Array;
  private destinations?: Int32Array;
  private readonly stops = new Map<string, Int32Array>();

  constructor(private readonly text: string) {}

  codeEnd(start: number): number | null {
    if (!this.ticks) {
      const ends = new Int32Array(this.text.length);
      const nextByLength = new Map<number, number>();
      let end = this.text.length;
      while (end > 0) {
        if (this.text[end - 1] !== '`') {
          end--;
          continue;
        }
        let begin = end;
        while (begin > 0 && this.text[begin - 1] === '`') {
          begin--;
          ends[begin] = nextByLength.get(end - begin) ?? -end;
        }
        nextByLength.set(end - begin, end);
        end = begin;
      }
      this.ticks = ends;
    }
    const end = this.ticks[start] ?? 0;
    return end > 0 ? end : null;
  }

  // At a nested opener, jump over its already-computed matching closer.
  // The entry at every offset is valid even after an escape or code-span jump.
  private balancedStops(label: boolean): Int32Array {
    const text = this.text;
    const n = text.length;
    const stops = new Int32Array(n + 1);
    stops[n] = n;
    const open = label ? '[' : '(';
    const close = label ? ']' : ')';
    for (let i = n - 1; i >= 0; i--) {
      const ch = text[i];
      if (ch === close || (!label && /[ \t\n\r]/.test(ch!))) {
        stops[i] = i;
      } else if (ch === open) {
        const end = stops[i + 1]!;
        stops[i] = text[end] === close ? stops[end + 1]! : n;
        // An unclosed nested destination must fail, including at whitespace.
      } else if (ch === '\\' && i + 1 < n) {
        stops[i] = stops[i + 2]!;
      } else if (label && ch === '`') {
        this.codeEnd(i);
        stops[i] = stops[Math.abs(this.ticks![i]!)]!;
      } else {
        stops[i] = stops[i + 1]!;
      }
    }
    return stops;
  }

  private nextStop(start: number, kind: string): number {
    let stops = this.stops.get(kind);
    if (!stops) {
      const text = this.text;
      stops = new Int32Array(text.length + 1);
      stops[text.length] = text.length;
      for (let i = text.length - 1; i >= 0; i--) {
        const ch = text[i];
        let next = i + 1;
        let hit: boolean;
        switch (kind) {
          case 'nonblank': hit = !/\s/.test(ch!); break;
          case 'spaces': hit = ch !== ' ' && ch !== '\t'; break;
          case 'wiki': hit = ch === '[' || ch === ']' || ch === '\n'; break;
          case 'embed': hit = ch === '\n' || (ch === ']' && text[i + 1] === ']'); break;
          default:
            hit = ch === kind || ch === '\n';
            if (ch === '\\' && next < text.length) next++;
        }
        stops[i] = hit ? i : stops[next]!;
      }
      this.stops.set(kind, stops);
    }
    return stops[start]!;
  }

  wikiEnd(start: number, embed: boolean): number {
    const end = this.nextStop(start, embed ? 'embed' : 'wiki');
    return end > start && this.text.startsWith(']]', end) ? end : -1;
  }

  link(start: number): ParsedMarkdownInlineLink | null {
    const text = this.text;
    const isImage = text[start] === '!';
    const open = isImage ? start + 1 : start;
    if (text[open] !== '[' || text[open + 1] === '[' || (!isImage && text[start - 1] === '!')) return null;
    this.labels ??= this.balancedStops(true);
    const close = this.labels[open + 1]!;
    if (text[close] !== ']' || text[close + 1] !== '(') return null;
    let from = this.nextStop(close + 2, 'spaces');
    const angle = text[from] === '<';
    let to: number;
    if (angle) {
      to = this.nextStop(++from, '>');
      if (text[to] !== '>') return null;
    } else {
      this.destinations ??= this.balancedStops(false);
      to = this.destinations[from]!;
    }
    let end = this.nextStop(angle ? to + 1 : to, 'spaces');
    const quote = text[end];
    if (quote === '"' || quote === "'") {
      const quoteEnd = this.nextStop(end + 1, quote);
      if (text[quoteEnd] !== quote) return null;
      end = this.nextStop(quoteEnd + 1, 'spaces');
    }
    if (text[end] !== ')' || from === to) return null;
    if (/\s/.test(text[from]!) && this.nextStop(from, 'nonblank') >= to) return null;
    const target = text.slice(from, to);
    const rawTarget = target.replace(angle ? /\\([<>\\])/g : /\\([()\\])/g, '$1');
    return { end: end + 1, isImage, label: text.slice(open + 1, close), rawTarget };
  }
}

// One-off entry points. Scanners with multiple candidates share an InlineScanIndex.
export function findCodeSpanEnd(text: string, start: number): number | null {
  return new InlineScanIndex(text).codeEnd(start);
}

export function parseMarkdownLinkOrImageAt(text: string, start: number): ParsedMarkdownInlineLink | null {
  return new InlineScanIndex(text).link(start);
}

/**
 * Tokenizes single-pass O(L) inline Markdown constructs inside a topic title so link
 * extraction, display-title formatting, and `#tag` tokenization stay 100% consistent and
 * share CommonMark code-span / parenthesis / angle-bracket destination parsing.
 */
export function tokenizeInlineMarkdown(text: string): readonly InlineMarkdownToken[] {
  if (text.length === 0) return [];
  const tokens: InlineMarkdownToken[] = [];
  const index = new InlineScanIndex(text);
  let plainBuf = '';

  const flushPlain = (): void => {
    if (plainBuf.length > 0) {
      tokens.push({ kind: 'plain', text: plainBuf });
      plainBuf = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? '';

    // Backslash escape outside code spans
    if (ch === '\\' && i + 1 < text.length) {
      plainBuf += text.slice(i, i + 2);
      i += 2;
      continue;
    }

    // Inline code span of arbitrary backtick length
    if (ch === '`') {
      const codeEnd = index.codeEnd(i);
      if (codeEnd !== null) {
        flushPlain();
        tokens.push({ kind: 'code', raw: text.slice(i, codeEnd) });
        i = codeEnd;
        continue;
      }
      while (i < text.length && text[i] === '`') {
        plainBuf += '`';
        i += 1;
      }
      continue;
    }

    // Obsidian wiki embed ![[...]]
    if (ch === '!' && text[i + 1] === '[' && text[i + 2] === '[') {
      const closeIdx = index.wikiEnd(i + 3, true);
      if (closeIdx > i + 3) {
        flushPlain();
        tokens.push({ kind: 'wikiembed', raw: text.slice(i, closeIdx + 2) });
        i = closeIdx + 2;
        continue;
      }
    }

    // CommonMark image ![alt](dest)
    if (ch === '!' && text[i + 1] === '[' && text[i + 2] !== '[') {
      const parsed = index.link(i);
      if (parsed !== null && parsed.isImage) {
        flushPlain();
        tokens.push({ kind: 'mdimage', raw: text.slice(i, parsed.end) });
        i = parsed.end;
        continue;
      }
    }

    // Obsidian wikilink [[target]] or [[target|alias]] (never preceded by '!')
    if (ch === '[' && text[i + 1] === '[' && (i === 0 || text[i - 1] !== '!')) {
      const closeIdx = index.wikiEnd(i + 2, false);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (!inner.includes('\n') && !inner.includes('[') && !inner.includes(']')) {
          const pipeIdx = inner.indexOf('|');
          const rawTarget = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
          const rawAlias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : undefined;
          const target = rawTarget.trim();
          if (target.length > 0) {
            const label = (rawAlias ?? target).trim();
            flushPlain();
            tokens.push({ kind: 'wikilink', raw: text.slice(i, closeIdx + 2), target, label });
            i = closeIdx + 2;
            continue;
          }
        }
      }
    }

    // CommonMark link [label](dest) (never preceded by '!')
    if (ch === '[' && text[i + 1] !== '[' && (i === 0 || text[i - 1] !== '!')) {
      const parsed = index.link(i);
      if (parsed !== null && !parsed.isImage) {
        flushPlain();
        tokens.push({
          kind: 'mdlink',
          raw: text.slice(i, parsed.end),
          rawTarget: parsed.rawTarget.trim(),
          label: parsed.label.trim() || parsed.rawTarget.trim(),
        });
        i = parsed.end;
        continue;
      }
    }

    // Bare http/https URL
    if (
      (ch === 'h' || ch === 'H') &&
      (text.slice(i, i + 7).toLowerCase() === 'http://' ||
        text.slice(i, i + 8).toLowerCase() === 'https://')
    ) {
      let end = i;
      while (end < text.length && !/[\s<>()]/.test(text[end] ?? '')) {
        end += 1;
      }
      while (end > i && /[.,;:!?]/.test(text[end - 1]!)) end--;
      const rawUrl = text.slice(i, end);
      if (rawUrl.length > 0) {
        flushPlain();
        tokens.push({ kind: 'url', raw: rawUrl });
        i += rawUrl.length;
        continue;
      }
    }

    plainBuf += ch;
    i += 1;
  }

  flushPlain();
  return tokens;
}
