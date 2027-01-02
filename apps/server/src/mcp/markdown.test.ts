import { describe, expect, it } from 'vitest';
import { PAGE_LENGTH, readBlocks } from './markdown';

type Json = Record<string, unknown>;
const text = (value: string, styles: Json = {}) => ({ type: 'text', text: value, styles });
const block = (type: string, content: unknown = [], more: Json = {}): Json => ({
  type,
  props: {},
  content: typeof content === 'string' ? [text(content)] : content,
  children: [],
  ...more,
});
const markdown = (...blocks: Json[]) => readBlocks(blocks).markdown;
const FILE = '0199a0a0-0000-7000-8000-00000000000b';

describe('a note as Markdown', () => {
  it('writes each kind of text block', () => {
    expect(
      markdown(
        block('heading', 'Plan', { props: { level: 2 } }),
        block('paragraph', 'First line\nsecond line'),
        block('paragraph'),
        block('quote', 'Said once', { children: [block('paragraph', 'and again')] }),
        block('divider', undefined),
        block('codeBlock', 'let a = `1`;\n\nb();', { props: { language: 'typescript' } }),
        block('codeBlock', 'plain', { props: { language: 'text' } }),
      ),
    ).toBe(
      [
        '## Plan',
        'First line\\\nsecond line',
        '> Said once\n>\n> and again',
        '---',
        '```typescript\nlet a = `1`;\n\nb();\n```',
        '```\nplain\n```',
      ].join('\n\n'),
    );
  });

  it('nests lists of every kind and keeps their numbers', () => {
    expect(
      markdown(
        block('bulletListItem', 'Fruit', {
          children: [
            block('bulletListItem', 'Apples'),
            block('numberedListItem', 'Pears', { props: { start: 4 } }),
            block('numberedListItem', 'Plums', { props: { start: 9 } }),
          ],
        }),
        block('checkListItem', 'Buy', { props: { checked: true } }),
        block('checkListItem', 'Cook'),
        block('numberedListItem', 'One'),
        block('paragraph', 'Between'),
        block('numberedListItem', 'Anew'),
        block('toggleListItem', 'Folded', { children: [block('paragraph', 'Inside')] }),
      ),
    ).toBe(
      [
        '- Fruit\n\n  - Apples\n\n  4. Pears\n  5. Plums\n- [x] Buy\n- [ ] Cook',
        '1. One',
        'Between',
        '1. Anew',
        '- Folded\n\n  Inside',
      ].join('\n\n'),
    );
  });

  it('writes styles and links, and nothing in a text that would read as Markdown', () => {
    expect(
      markdown(
        block('paragraph', [
          text('bold', { bold: true }),
          text(' and '),
          text('both', { bold: true, italic: true }),
          text(', '),
          text('gone', { strike: true }),
          text(' '),
          text('a_b()', { code: true }),
          text(' '),
          { type: 'link', href: 'https://example.com/a', content: [text('there')] },
          text(' *not bold* https://example.com/b_c'),
        ]),
        block('paragraph', '# not a heading'),
        block('paragraph', '- not a list'),
      ),
    ).toBe(
      '**bold** and **_both_**, ~~gone~~ `a_b()` [there](https://example.com/a) \\*not bold\\* https://example.com/b_c\n\n\\# not a heading\n\n\\- not a list',
    );
  });

  it('keeps the spaces at the ends of a styled piece out of its marks', () => {
    expect(
      markdown(
        block('paragraph', [
          text('a '),
          text('bold ', { bold: true }),
          text('b'),
          text(' both\n', { bold: true, italic: true }),
          text('c'),
          text(' ', { bold: true }),
          text('d'),
        ]),
      ),
    ).toBe('a **bold** b **_both_**\\\nc d');
  });

  it('writes tables in the shapes that Catch has stored them in', () => {
    const cell = (value: string, props: Json = {}) => ({
      type: 'tableCell',
      content: [text(value)],
      props,
    });
    const table = (rows: unknown[], more: Json = {}) =>
      block('table', { type: 'tableContent', headerRows: 1, rows, ...more });
    const rows = [
      { cells: [cell('Day'), cell('Meal')] },
      { cells: [[text('Mon')], 'Soup | bread'] },
      { cells: [cell('Two\nlines'), cell('')] },
    ];
    expect(readBlocks([table(rows)])).toMatchObject({
      markdown: '| Day | Meal |\n| - | - |\n| Mon | Soup \\| bread |\n| Two lines | |',
      leftOut: [],
    });
    expect(
      readBlocks([
        table([{ cells: [cell('a', { colspan: 2, backgroundColor: 'red' })] }], {
          headerRows: undefined,
          columnWidths: [null, 120],
        }),
      ]).leftOut.sort(),
    ).toEqual(['colors', 'column widths', 'merged cells', 'table headings']);
  });

  it('names files and says what they are', () => {
    const files = new Map([[FILE, { name: 'Renamed.jpg', kind: 'image' as const }]]);
    const image = (props: Json) => block('image', undefined, { props });
    expect(
      readBlocks(
        [
          image({ url: `attachment:${FILE}`, name: 'old.jpg', caption: 'At the lake' }),
          block('audio', undefined, { props: { url: 'attachment:gone', name: 'talk.mp3' } }),
          image({ url: 'https://example.com/a.png', name: 'a' }),
          image({ url: '' }),
        ],
        { files },
      ).markdown,
    ).toBe(
      [
        `[image: Renamed.jpg](attachment:${FILE})\\\nAt the lake`,
        '[audio: talk.mp3](attachment:gone)',
        '![a](https://example.com/a.png)',
        'image: no file yet',
      ].join('\n\n'),
    );
  });

  it('gives the text of whatever it does not know', () => {
    const odd = [
      block('mindMap', 'Idea', { children: [block('paragraph', 'Branch')] }),
      block('paragraph', [{ type: 'mention', content: [text('@ada')] }, { type: 'blink' }, 7]),
      { type: 'paragraph', content: 'bare' },
      { content: null, children: 'no' },
      {},
    ] as Json[];
    const page = readBlocks(odd);
    expect(page.markdown).toBe('Idea\n\nBranch\n\n@ada\n\nbare');
    expect(page.leftOut).toContain('block type "mindMap"');
  });

  it('survives any nesting, and keeps the text that is too deep to show', () => {
    let deep = block('bulletListItem', 'bottom');
    for (let depth = 0; depth < 500; depth += 1)
      deep = block('bulletListItem', 'level', { children: [deep] });
    const page = readBlocks([deep]);
    expect(page.markdown).toContain('bottom');
    expect(page.leftOut).toEqual(['deep nesting']);
  });

  it('says for each block what Markdown has left out', () => {
    const page = readBlocks([
      block('paragraph', [text('a', { underline: true, textColor: 'red' })]),
      block('paragraph', 'b', {
        props: { textAlignment: 'center', textColor: 'default' },
        children: [block('paragraph', 'c')],
      }),
      block('heading', 'd', { props: { level: 9, isToggleable: true } }),
      block('divider', undefined, { props: { previewEnd: true } }),
    ]);
    expect(
      page.blocks.map(({ number, depth, markdown, leftOut }) => [number, depth, markdown, leftOut]),
    ).toEqual([
      [1, 0, 'a', ['colors', 'underline']],
      [2, 0, 'b', ['alignment']],
      [3, 1, 'c', []],
      [4, 0, '# d', ['folding']],
      [5, 0, '', ['card cutoff']],
    ]);
    expect(page.markdown).toBe('a\n\nb\n\nc\n\n# d');
    expect(page.leftOut).toContain('indentation');
  });

  it('reads a long note in parts that together are all of it, with lists that count on', () => {
    const content = [
      block('bulletListItem', 'parent', {
        children: Array.from({ length: 300 }, (_, i) =>
          block('numberedListItem', `${i + 1} ${'x'.repeat(300)}`),
        ),
      }),
      block('paragraph', 'the end'),
    ];
    const numbers: number[] = [];
    let from: number | null = 1;
    let whole = '';
    let parts = 0;
    while (from !== null) {
      const page = readBlocks(content, { from });
      expect(page.markdown.length).toBeLessThan(PAGE_LENGTH * 1.5);
      numbers.push(...page.blocks.map(({ number }) => number));
      whole += `\n${page.markdown}`;
      from = page.nextBlock;
      parts += 1;
    }
    expect(parts).toBeGreaterThan(1);
    expect(numbers).toEqual(Array.from({ length: 302 }, (_, i) => i + 1));
    for (let i = 1; i <= 300; i += 1) expect(whole).toMatch(new RegExp(`^ *${i}\\. ${i} x`, 'm'));
    expect(whole.trimEnd().endsWith('the end')).toBe(true);
  });

  it('cuts a single block that fits in no answer, and says so', () => {
    const page = readBlocks([
      block('codeBlock', 'y'.repeat(PAGE_LENGTH * 2)),
      block('paragraph', 'z'),
    ]);
    expect(page.markdown.length).toBeLessThanOrEqual(PAGE_LENGTH);
    expect(page.leftOut).toEqual(['the end of a very long block']);
    expect(page.nextBlock).toBe(2);

    const emoji = readBlocks([block('paragraph', `a${'😀'.repeat(PAGE_LENGTH)}`)]);
    for (const part of [emoji.markdown, emoji.blocks[0]!.markdown])
      expect(part.endsWith('😀'), part.slice(-3)).toBe(true);
  });
});
