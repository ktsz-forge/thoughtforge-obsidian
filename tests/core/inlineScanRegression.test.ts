import { describe, expect, it } from 'vitest';
import { parseMarkdownToMap } from '../../src/core/parser';
import { tokenizeInlineMarkdown } from '../../src/core/parser/inlineMarkdown';
import { extractImageEmbeds } from '../../src/core/view/imageEmbeds';
import { resolveTopicBySubpath } from '../../src/core/view/topicResolver';

// Regression guards for docs/security-hardening TEST-01 / TEST-02 / TEST-03.
// Budgets carry CI headroom; a quadratic regression exceeds them by orders of magnitude.

function medianMs(run: () => void, repeats = 3): number {
  const samples: number[] = [];
  for (let i = 0; i < repeats; i += 1) {
    const t0 = performance.now();
    run();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

function repeatTo(unit: string, bytes: number): string {
  return unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
}

function parseHeading(body: string): void {
  parseMarkdownToMap(`# ${body}`, 'Map');
}

const KB = 1024;

// Every run is longer than the previous one, so no later run can close an earlier one.
function growingBacktickRuns(bytes: number): string {
  let s = '';
  for (let k = 1; s.length < bytes; k += 1) s += `${'`'.repeat(k)}a`;
  return s;
}

// TEST-01: worst-case inputs that previously re-scanned the same range.
const worstCases: ReadonlyArray<{ readonly name: string; readonly run: (size: number) => void }> = [
  { name: 'unclosed label brackets', run: (n) => parseHeading(repeatTo('[a', n)) },
  { name: 'unclosed angle destinations', run: (n) => parseHeading(repeatTo('[a](<', n)) },
  { name: 'unclosed bare parentheses', run: (n) => parseHeading(repeatTo('[a]((', n)) },
  { name: 'unclosed title quotes', run: (n) => parseHeading(repeatTo('[a](u "', n)) },
  { name: 'failing wikilinks', run: (n) => parseHeading(`${repeatTo('[[', n)}x]]`) },
  { name: 'failing wiki embeds in notes', run: (n) => extractImageEmbeds(`${repeatTo('![[', n)}\n]]`) },
  {
    name: 'unclosed backtick runs of growing length',
    run: (n) => parseHeading(growingBacktickRuns(n)),
  },
  { name: 'unclosed image labels in notes', run: (n) => extractImageEmbeds(repeatTo('![a', n)) },
  { name: 'bare URL trailing punctuation', run: (n) => parseHeading(`https://${'.'.repeat(n)}a`) },
  { name: 'heading spaces before a non-hash', run: (n) => parseHeading(`a${' '.repeat(n)}x`) },
  {
    name: 'list spaces before a block-id near miss',
    run: (n) => parseMarkdownToMap(`- a${' '.repeat(n / 2)}^${'a'.repeat(n / 2)}!`, 'Map'),
  },
  {
    name: 'table separator near miss',
    run: (n) => parseMarkdownToMap(`| h |\n${' '.repeat(n / 2)}---${' '.repeat(n / 2)}|---a`, 'Map'),
  },
];

describe('inline scan regression (security-hardening TEST-01)', () => {
  it('builds backtick runs that stay unclosed', () => {
    const tokens = tokenizeInlineMarkdown(growingBacktickRuns(4 * KB));
    expect(tokens.some((token) => token.kind === 'code')).toBe(false);
  });
  for (const { name, run } of worstCases) {
    it(`stays linear for ${name}`, () => {
      run(4 * KB); // warm up JIT
      const small = medianMs(() => run(25 * KB));
      const large = medianMs(() => run(100 * KB));
      expect(large).toBeLessThan(50);
      // Quadratic growth would be ~16x; allow noise via a 2 ms floor.
      expect(large / Math.max(small, 2)).toBeLessThanOrEqual(6);
    });
  }

  it('handles 500 KB worst-case inputs within budget', () => {
    for (const { run } of worstCases) {
      expect(medianMs(() => run(500 * KB), 1)).toBeLessThan(200);
    }
  });
});

describe('inline scan equivalence (security-hardening TEST-02)', () => {
  it('keeps later links after a lone backtick or escape inside an earlier token', () => {
    const tail = [
      { kind: 'plain', text: ' and ' },
      { kind: 'mdlink', raw: '[c](d.md)', rawTarget: 'd.md', label: 'c' },
      { kind: 'plain', text: ' ' },
    ];
    expect(tokenizeInlineMarkdown('[a](b.md "foo`bar") and [c](d.md) `code`')).toEqual([
      { kind: 'mdlink', raw: '[a](b.md "foo`bar")', rawTarget: 'b.md', label: 'a' },
      ...tail,
      { kind: 'code', raw: '`code`' },
    ]);
    expect(tokenizeInlineMarkdown('[[Note|`alias]] and [c](d.md) `code`')).toEqual([
      { kind: 'wikilink', raw: '[[Note|`alias]]', target: 'Note', label: '`alias' },
      ...tail,
      { kind: 'code', raw: '`code`' },
    ]);
    expect(tokenizeInlineMarkdown('https://example.com/`path and [c](d.md) `code`')).toEqual([
      { kind: 'url', raw: 'https://example.com/`path' },
      ...tail,
      { kind: 'code', raw: '`code`' },
    ]);
    expect(tokenizeInlineMarkdown('https://example.com/\\`a` and [c](d.md) `b`')).toEqual([
      { kind: 'url', raw: 'https://example.com/\\`a`' },
      ...tail,
      { kind: 'code', raw: '`b`' },
    ]);
    expect(extractImageEmbeds('![[pic.png|`alt]] and ![c](pic2.png) `code`')).toEqual([
      { target: 'pic.png', alt: '`alt' },
      { target: 'pic2.png', alt: 'c' },
    ]);
    expect(extractImageEmbeds('![a](x.png "t`") ![b](y.png) `z`')).toEqual([
      { target: 'x.png', alt: 'a' },
      { target: 'y.png', alt: 'b' },
    ]);
  });

  it('matches existing boundaries for empty embeds, escapes, nesting, and destinations', () => {
    expect(tokenizeInlineMarkdown('![[]]pic.png]] [x](y.md)')).toEqual([
      { kind: 'plain', text: '![[]]pic.png]] ' },
      { kind: 'mdlink', raw: '[x](y.md)', rawTarget: 'y.md', label: 'x' },
    ]);
    expect(tokenizeInlineMarkdown('\\``code`` [z](z.md)')).toEqual([
      { kind: 'plain', text: '\\``code`` ' },
      { kind: 'mdlink', raw: '[z](z.md)', rawTarget: 'z.md', label: 'z' },
    ]);
    expect(tokenizeInlineMarkdown('[Use `[` op](Plan(1).md)')).toEqual([
      { kind: 'mdlink', raw: '[Use `[` op](Plan(1).md)', rawTarget: 'Plan(1).md', label: 'Use `[` op' },
    ]);
    expect(tokenizeInlineMarkdown('[outer [inner](ok.md)')).toEqual([
      { kind: 'plain', text: '[outer ' },
      { kind: 'mdlink', raw: '[inner](ok.md)', rawTarget: 'ok.md', label: 'inner' },
    ]);
    expect(tokenizeInlineMarkdown('[a](<b\\>c.md> "t\\"1")')).toEqual([
      { kind: 'mdlink', raw: '[a](<b\\>c.md> "t\\"1")', rawTarget: 'b>c.md', label: 'a' },
    ]);
    expect(tokenizeInlineMarkdown('[a]() [b](<   >) [c](  d.md  )')).toEqual([
      { kind: 'plain', text: '[a]() [b](<   >) ' },
      { kind: 'mdlink', raw: '[c](  d.md  )', rawTarget: 'd.md', label: 'c' },
    ]);
  });

  it('keeps closing hashes and block IDs outside the title as before', () => {
    const topic = (md: string) => {
      const res = parseMarkdownToMap(md, 'F');
      if (res.status !== 'ok') throw new Error(res.detail);
      const node = [...res.document.nodes.values()].find((n) => n.kind !== 'central-virtual');
      return { t: node?.titleRaw, id: node?.preservedBlockId, p: node?.preservedPrefix };
    };
    expect(topic('# Title  ###   ')).toEqual({ t: 'Title', id: null, p: '' });
    expect(topic('# T #')).toEqual({ t: 'T', id: null, p: '' });
    expect(topic('## Hash#tag ###')).toEqual({ t: 'Hash#tag', id: null, p: '' });
    expect(topic('- item   ^blk-1  ')).toEqual({ t: 'item', id: '^blk-1', p: '' });
    expect(topic('- a ^b ^c')).toEqual({ t: 'a ^b', id: '^c', p: '' });
    expect(topic('## x\t^id\t###')).toEqual({ t: 'x', id: '^id', p: '' });
    expect(topic('- [ ] task ^t-1')).toEqual({ t: 'task', id: '^t-1', p: '[ ] ' });
  });

  it('classifies table separators with and without outer pipes as before', () => {
    const kinds = (md: string) => {
      const res = parseMarkdownToMap(`# R\n${md}`, 'F');
      if (res.status !== 'ok') throw new Error(res.detail);
      return res.document.lineKinds;
    };
    expect(kinds('| a | b |\n|---|---|\n| 1 | 2 |')).toEqual(['heading', 'unmapped', 'unmapped', 'unmapped']);
    expect(kinds('a | b\n---|---')).toEqual(['heading', 'unmapped', 'unmapped']);
    expect(kinds('|a|\n|---|')).toEqual(['heading', 'unmapped', 'unmapped']);
    expect(kinds('| a |\n | --- :|--- |')).toEqual(['heading', 'topic-note', 'topic-note']);
  });
});

describe('heading emphasis stripping (security-hardening TEST-03)', () => {
  const headingDoc = (heading: string) => {
    const res = parseMarkdownToMap(`# Map\n## ${heading}`, 'Map');
    if (res.status !== 'ok') throw new Error(res.detail);
    const node = [...res.document.nodes.values()].find((n) => n.headingLevel === 2);
    if (!node) throw new Error('missing heading');
    return { doc: res.document, id: node.id };
  };

  // Each sample measures the first lookup on a distinct, already parsed document.
  const measureFirstLookup = (heading: string): number => {
    const docs = Array.from({ length: 3 }, () => headingDoc(heading).doc);
    let sample = 0;
    return medianMs(() => { resolveTopicBySubpath(docs[sample++]!, 'missing'); }, docs.length);
  };

  for (const unit of ['**a ', '~~a ', '__a ']) {
    it(`resolves a 100 KB unclosed ${unit.trim()} heading in linear time`, () => {
      measureFirstLookup(repeatTo(unit, 4 * KB));
      const small = measureFirstLookup(repeatTo(unit, 25 * KB));
      const large = measureFirstLookup(repeatTo(unit, 100 * KB));
      expect(large).toBeLessThan(50);
      expect(large / Math.max(small, 2)).toBeLessThanOrEqual(6);
    });
  }

  it('bounds deeply nested emphasis at exactly 8 passes (8 strips fully, 9 leaves outer layer)', () => {
    const makeLayered = (depth: number): string =>
      `${'*a '.repeat(depth)}x${' b*'.repeat(depth)}`;
    const makeFullyStripped = (depth: number): string =>
      `${'a '.repeat(depth)}x${' b'.repeat(depth)}`;

    // Exactly 8 nested layers unwrap completely on pass 8.
    const eight = headingDoc(makeLayered(8));
    expect(resolveTopicBySubpath(eight.doc, makeFullyStripped(8))).toBe(eight.id);

    // 9 nested layers stop after pass 8 with the outermost `*...*` intact.
    const nine = headingDoc(makeLayered(9));
    expect(resolveTopicBySubpath(nine.doc, makeFullyStripped(9))).toBeNull();
    expect(resolveTopicBySubpath(nine.doc, `*a ${makeFullyStripped(8)} b*`)).toBe(nine.id);

    // Large nested input also stays well within linear time budget.
    const deep = `${'**'.repeat(5000)}core${'**'.repeat(5000)}`;
    expect(measureFirstLookup(deep)).toBeLessThan(50);
  });

  it('handles short marker-only inputs and never pairs emphasis across line terminators', () => {
    for (const heading of ['**', 'a**', '__', '~~']) {
      const { doc, id } = headingDoc(heading);
      expect(resolveTopicBySubpath(doc, heading)).toBe(id);
    }

    // Same-line space pairs and strips, whereas any line terminator (\n, \r, \u2028, \u2029)
    // between opener and closer prevents pairing across lines.
    const starOne = headingDoc('* 1');
    expect(resolveTopicBySubpath(starOne.doc, '__* 1__')).toBe(starOne.id);
    expect(resolveTopicBySubpath(starOne.doc, '__*\n1__')).toBeNull();

    const plainAb = headingDoc('a b');
    for (const [open, close] of [
      ['**', '**'],
      ['~~', '~~'],
      ['__', '__'],
      ['*', '*'],
      ['_', '_'],
    ] as const) {
      expect(resolveTopicBySubpath(plainAb.doc, `${open}a b${close}`)).toBe(plainAb.id);
      for (const eol of ['\n', '\r', '\u2028', '\u2029']) {
        expect(resolveTopicBySubpath(plainAb.doc, `${open}a${eol}b${close}`)).toBeNull();
      }
    }
  });

  it('strips consecutive single-character emphasis independently', () => {
    for (const [heading, label] of [
      ['**a** and **b**', 'a and b'],
      ['__a__ and __b__', 'a and b'],
      ['~~x~~ or ~~y~~', 'x or y'],
    ] as const) {
      const { doc, id } = headingDoc(heading);
      expect(resolveTopicBySubpath(doc, label)).toBe(id);
    }
  });

  it('keeps intraword underscores next to astral letters and digits', () => {
    for (const heading of ['𠮷__bar__𠮷', '𝐀__bar__𝟙']) {
      const { doc, id } = headingDoc(heading);
      expect(resolveTopicBySubpath(doc, heading)).toBe(id);
      expect(resolveTopicBySubpath(doc, heading.replaceAll('__', ''))).toBeNull();
    }
  });
});
