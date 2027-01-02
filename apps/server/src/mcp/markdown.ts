import { attachmentId, blocksToPlainText, isPreviewCutoff } from '@catch/shared';
import type { List, ListItem, Paragraph, PhrasingContent, RootContent, Table } from 'mdast';
import { gfmStrikethroughToMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableToMarkdown } from 'mdast-util-gfm-table';
import { gfmTaskListItemToMarkdown } from 'mdast-util-gfm-task-list-item';
import { toMarkdown } from 'mdast-util-to-markdown';

/**
 * A note as Markdown, for apps that read it (ADR 0026). The app's own export needs a browser.
 *
 * Every block has a number, in reading order from 1. Together with the note's version it names one
 * block of one text for good, also in a note whose blocks have no ids, which an import makes. What
 * Markdown cannot say about a block is listed beside it, so that an edit can keep it.
 */

type Json = Record<string, unknown>;

/** About how much of a note one answer holds, in characters. */
export const PAGE_LENGTH = 40_000;
/** What a block adds to an answer besides its text. */
const BLOCK_COST = 40;
/** Blocks inside blocks past this are read as plain text. */
const MAX_DEPTH = 32;

export type NoteFile = { name: string; kind: 'image' | 'video' | 'audio' | 'file' };

export type ReadBlock = {
  number: number;
  /** 0 for a block of the note itself, 1 for one inside it, and so on. */
  depth: number;
  type: string;
  /** The block alone, without those inside it. */
  markdown: string;
  leftOut: string[];
};

export type NotePage = {
  markdown: string;
  blocks: ReadBlock[];
  leftOut: string[];
  /** The block to go on from, or null at the end. */
  nextBlock: number | null;
};

type Numbered = {
  number: number;
  depth: number;
  block: Json;
  /** The number a numbered list item shows. */
  ordinal: number | null;
  children: Numbered[];
};

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const objects = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : []);
const object = (value: unknown): Json => (isObject(value) ? value : {});
const string = (value: unknown) => (typeof value === 'string' ? value : '');

function numbered(content: readonly Json[]) {
  let last = 0;
  const visit = (blocks: readonly Json[], depth: number): Numbered[] => {
    let ordinal: number | null = null;
    return blocks.map((block) => {
      last += 1;
      const number = last;
      const { start } = object(block.props);
      // A list keeps counting from its first item, whatever the later ones say.
      if (block.type !== 'numberedListItem') ordinal = null;
      else if (ordinal !== null) ordinal += 1;
      else ordinal = Number.isSafeInteger(start) ? Math.max(0, Number(start)) : 1;
      const children = depth < MAX_DEPTH ? visit(objects(block.children), depth + 1) : [];
      return { number, depth, block, ordinal, children };
    });
  };
  return visit(content, 0);
}

const flat = (blocks: readonly Numbered[]): Numbered[] =>
  blocks.flatMap((block) => [block, ...flat(block.children)]);

/** The blocks numbered from `from` up to `to`. One whose parent came before them stands alone. */
const between = (blocks: readonly Numbered[], from: number, to: number): Numbered[] =>
  blocks.flatMap((block) => {
    if (block.number >= to) return [];
    const children = between(block.children, from, to);
    return block.number < from ? children : [{ ...block, children }];
  });

class Writer {
  readonly leftOut = new Set<string>();
  constructor(private readonly files: ReadonlyMap<string, NoteFile>) {}

  write(blocks: readonly Numbered[]) {
    return toMarkdown(
      { type: 'root', children: this.nodes(blocks) },
      {
        bullet: '-',
        rule: '-',
        fences: true,
        listItemIndent: 'one',
        extensions: [
          gfmStrikethroughToMarkdown(),
          gfmTableToMarkdown({ tablePipeAlign: false }),
          gfmTaskListItemToMarkdown(),
        ],
      },
    ).trimEnd();
  }

  private nodes(blocks: readonly Numbered[]): RootContent[] {
    const nodes: RootContent[] = [];
    let list = null as List | null;
    for (const entry of blocks) {
      const item = this.listItem(entry);
      if (!item) {
        list = null;
        nodes.push(...this.block(entry));
        continue;
      }
      const ordered = entry.ordinal !== null;
      if (list?.ordered !== ordered) {
        list = { type: 'list', ordered, start: entry.ordinal, spread: false, children: [] };
        nodes.push(list);
      }
      list.children.push(item);
    }
    return nodes;
  }

  private listItem({ block, children, depth }: Numbered): ListItem | null {
    const { type } = block;
    if (
      type !== 'bulletListItem' &&
      type !== 'numberedListItem' &&
      type !== 'checkListItem' &&
      type !== 'toggleListItem'
    )
      return null;
    if (type === 'toggleListItem') this.leftOut.add('folding');
    const inside = [...this.nodes(children), ...this.tooDeep(block, depth)];
    return {
      type: 'listItem',
      // With no empty line between them, a list after another would read as more of its last item.
      spread: inside.length > 1,
      checked: type === 'checkListItem' ? object(block.props).checked === true : null,
      children: [this.paragraph(block), ...inside] as ListItem['children'],
    };
  }

  private block({ block, children, depth }: Numbered): RootContent[] {
    const props = object(block.props);
    const inside = [...this.nodes(children), ...this.tooDeep(block, depth)];
    if (block.type === 'quote') {
      const text = this.paragraph(block);
      return [
        {
          type: 'blockquote',
          children: [...(text.children.length ? [text] : []), ...inside] as Paragraph[],
        },
      ];
    }
    if (inside.length) this.leftOut.add('indentation');
    return [...this.own(block, props), ...inside];
  }

  private own(block: Json, props: Json): RootContent[] {
    switch (block.type) {
      case 'paragraph':
        break;
      case 'heading': {
        if (props.isToggleable === true) this.leftOut.add('folding');
        const depth = [1, 2, 3, 4, 5, 6].find((level) => level === props.level) ?? 1;
        const { children } = this.paragraph(block);
        return [{ type: 'heading', depth: depth as 1, children }];
      }
      case 'codeBlock': {
        const language = string(props.language);
        const lang = /^[\w+#.-]{1,40}$/.test(language) && language !== 'text' ? language : null;
        return [{ type: 'code', lang, value: plain(block.content) }];
      }
      case 'divider':
        if (!isPreviewCutoff(block)) return [{ type: 'thematicBreak' }];
        // It ends the note's card and is nothing to read.
        this.leftOut.add('card cutoff');
        return [];
      case 'table': {
        const table = this.table(block);
        if (table) return [table];
        break;
      }
      case 'image':
      case 'video':
      case 'audio':
      case 'file':
        return [this.file(block.type, props)];
      default:
        // From a newer Catch, or something that was never its own. Its text is still the user's.
        this.leftOut.add(`block type ${JSON.stringify(string(block.type).slice(0, 40))}`);
    }
    const text = this.paragraph(block);
    return text.children.length ? [text] : [];
  }

  /** What is inside a block that is nested too far for lists to be read. */
  private tooDeep(block: Json, depth: number): Paragraph[] {
    if (depth < MAX_DEPTH) return [];
    const value = blocksToPlainText(objects(block.children));
    if (value) this.leftOut.add('deep nesting');
    return value ? [{ type: 'paragraph', children: this.lines(value) }] : [];
  }

  private paragraph(block: Json): Paragraph {
    this.look(object(block.props));
    return { type: 'paragraph', children: trimmed(this.inline(block.content)) };
  }

  private look({ textColor, backgroundColor, textAlignment }: Json) {
    if ([textColor, backgroundColor].some((color) => color && color !== 'default'))
      this.leftOut.add('colors');
    if (textAlignment && textAlignment !== 'left') this.leftOut.add('alignment');
  }

  private inline(content: unknown): PhrasingContent[] {
    if (typeof content === 'string') return this.lines(content);
    if (!Array.isArray(content)) return [];
    return content.flatMap((item): PhrasingContent[] => {
      if (typeof item === 'string') return this.lines(item);
      if (!isObject(item)) return [];
      if (typeof item.text === 'string') return this.styled(item.text, object(item.styles));
      const children = this.inline(item.content);
      if (item.type !== 'link' || typeof item.href !== 'string') return children;
      return [{ type: 'link', url: item.href, children }] as PhrasingContent[];
    });
  }

  private styled(text: string, styles: Json): PhrasingContent[] {
    this.look(styles);
    if (styles.underline === true) this.leftOut.add('underline');
    const isCode = styles.code === true;
    // Marks do not work with a space inside of them at either end, so those go outside.
    const inner = isCode ? text : text.trim();
    if (!inner) return this.lines(text);
    const start = text.indexOf(inner);
    let nodes: PhrasingContent[] = isCode
      ? [{ type: 'inlineCode', value: text.replaceAll('\n', ' ') }]
      : this.lines(inner);
    for (const [style, type] of [
      ['italic', 'emphasis'],
      ['bold', 'strong'],
      ['strike', 'delete'],
    ] as const)
      if (styles[style] === true) nodes = [{ type, children: nodes }];
    return [
      ...this.lines(text.slice(0, start)),
      ...nodes,
      ...this.lines(text.slice(start + inner.length)),
    ];
  }

  private lines(text: string): PhrasingContent[] {
    return text
      .split('\n')
      .flatMap((line, index): PhrasingContent[] => [
        ...(index ? [{ type: 'break' } as const] : []),
        ...(line ? [{ type: 'text', value: line } as const] : []),
      ]);
  }

  private table(block: Json): Table | null {
    const content = object(block.content);
    const rows = objects(content.rows);
    if (!rows.length) return null;
    this.look(object(block.props));
    // Markdown has one heading row, always the first.
    if (content.headerRows !== 1 || content.headerCols) this.leftOut.add('table headings');
    const widths = Array.isArray(content.columnWidths) ? content.columnWidths : [];
    if (widths.some((width) => typeof width === 'number')) this.leftOut.add('column widths');
    return {
      type: 'table',
      children: rows.map((row) => ({
        type: 'tableRow',
        children: (Array.isArray(row.cells) ? row.cells : []).map((cell: unknown) => {
          const props = object(object(cell).props);
          this.look(props);
          if (Number(props.colspan ?? 1) > 1 || Number(props.rowspan ?? 1) > 1)
            this.leftOut.add('merged cells');
          return {
            type: 'tableCell',
            children: trimmed(this.inline(isObject(cell) ? cell.content : cell)),
          };
        }),
      })),
    };
  }

  private file(type: NoteFile['kind'], props: Json): Paragraph {
    this.look(props);
    const url = string(props.url);
    const id = attachmentId(url);
    const file = id ? this.files.get(id) : undefined;
    const name = file?.name ?? string(props.name);
    const caption = string(props.caption);
    const label = `${file?.kind ?? type}: ${name || 'unnamed'}`;
    return {
      type: 'paragraph',
      children: [
        !url
          ? { type: 'text', value: `${type}: no file yet` }
          : type === 'image' && !id
            ? { type: 'image', url, alt: name }
            : { type: 'link', url, children: [{ type: 'text', value: label }] },
        ...(caption ? [{ type: 'break' } as const, ...this.lines(caption)] : []),
      ],
    };
  }
}

/** Content that holds no styles, such as code. */
function plain(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) =>
      typeof item === 'string' ? item : string(object(item).text) || plain(object(item).content),
    )
    .join('');
}

/** Without line breaks at either end, which Markdown would show as a stray backslash. */
function trimmed(nodes: PhrasingContent[]) {
  let from = 0;
  let to = nodes.length;
  while (from < to && nodes[from]?.type === 'break') from += 1;
  while (to > from && nodes[to - 1]?.type === 'break') to -= 1;
  return nodes.slice(from, to);
}

/** As much as one answer holds, and never half of an emoji, which is no text at all. */
const firstPage = (markdown: string) =>
  markdown.slice(0, PAGE_LENGTH).replace(/[\uD800-\uDBFF]$/, '');

/** The part of a note from block `from` on that fits in one answer. */
export function readBlocks(
  content: readonly Json[],
  { from = 1, files = new Map() }: { from?: number; files?: ReadonlyMap<string, NoteFile> } = {},
): NotePage {
  const all = numbered(content);
  const blocks: ReadBlock[] = [];
  let length = 0;
  let nextBlock: number | null = null;
  for (const entry of flat(all)) {
    if (entry.number < from) continue;
    const writer = new Writer(files);
    let markdown = writer.write([{ ...entry, children: [] }]);
    if (blocks.length && length + markdown.length > PAGE_LENGTH) {
      nextBlock = entry.number;
      break;
    }
    if (markdown.length > PAGE_LENGTH) {
      markdown = firstPage(markdown);
      writer.leftOut.add('the end of a very long block');
    }
    length += markdown.length + BLOCK_COST;
    blocks.push({
      number: entry.number,
      depth: entry.depth,
      type: string(entry.block.type) || 'unknown',
      markdown,
      leftOut: [...writer.leftOut],
    });
  }
  const writer = new Writer(files);
  const markdown = writer.write(between(all, from, nextBlock ?? Number.POSITIVE_INFINITY));
  const cut = blocks.length === 1 && markdown.length > PAGE_LENGTH;
  return {
    markdown: cut ? firstPage(markdown) : markdown,
    blocks,
    leftOut: [...new Set([...writer.leftOut, ...blocks.flatMap((block) => block.leftOut)])],
    nextBlock,
  };
}
