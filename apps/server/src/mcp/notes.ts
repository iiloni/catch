import { createHash } from 'node:crypto';
import {
  attachmentKindSchema,
  canonicalHistory,
  instantToLocal,
  recurrenceSchema,
  reminderFireTime,
  reminderZone,
  tagPath,
  tagSchema,
  tagSubtreeIds,
} from '@catch/shared';
import {
  and,
  asc,
  eq,
  getTableColumns,
  ilike,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import {
  attachments,
  boardColumns,
  notes,
  noteTags,
  reminderSettings,
  reminders,
  tags,
} from '../db/schema';
import { issuer } from '../oauth/tokens';
import { readBlocks } from './markdown';
import { ToolError, tool } from './tool';

/**
 * The tools that read (ADR 0026). Each query goes by the grant's account, and each starts from
 * `notes`, where a vault note never is: its reminder and its files are rows in the same tables as
 * the others', and are left out by that.
 */

const PAGE = 20;
const MAX_PAGE = 50;

const noteId = z.uuid().describe('The note’s id, from list_notes or search_notes.');
const cursor = z
  .string()
  .max(500)
  .optional()
  .describe('The nextCursor of the page before, with everything else the same as for that one.');
const limit = (most: number, usual: number) =>
  z.number().int().min(1).max(most).default(usual).describe(`How many to return, ${most} at most.`);
const nextCursor = z.string().nullable().describe('Pass it as cursor for more. Null at the end.');
const time = z.string().describe('An instant, in UTC.');

const encodeCursor = (place: object) => Buffer.from(JSON.stringify(place)).toString('base64url');
function decodeCursor<T>(schema: z.ZodType<T>, value: string): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw new ToolError('This cursor is not one of Catch’s. Start again without a cursor.');
  }
}

/** An instant as Postgres has it, to the microsecond, where a `Date` would lose some of it. */
const exact = (column: typeof notes.updatedAt | typeof reminders.fireAt) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const exactTime = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);

const noteUrl = (id: string) => `${issuer}/?note=${id}`;
const noteUrlSchema = z.string().describe('Opens the note in Catch, for its owner.');

const placeSchema = z
  .enum(['gallery', 'board', 'archive', 'trash'])
  .describe('The gallery holds the notes that are in no column of the board.');
const inTrash = isNotNull(notes.deletedAt);
const inArchive = and(eq(notes.isArchived, true), not(inTrash));
const inUse = and(eq(notes.isArchived, false), not(inTrash));
const PLACES = {
  gallery: and(inUse, isNull(notes.status)),
  board: and(inUse, isNotNull(notes.status)),
  archive: inArchive,
  trash: inTrash,
  'gallery and board': inUse,
  'all but trash': not(inTrash),
} satisfies Record<string, SQL | undefined>;
const placeFilter = z.enum([
  'gallery',
  'board',
  'archive',
  'trash',
  'gallery and board',
  'all but trash',
]);

function placeOf(note: {
  deletedAt: Date | null;
  isArchived: boolean;
  status: string | null;
}): z.infer<typeof placeSchema> {
  if (note.deletedAt) return 'trash';
  if (note.isArchived) return 'archive';
  return note.status === null ? 'gallery' : 'board';
}

const tagRef = z.object({
  id: z.string(),
  path: z.string().describe('The tag’s name after those of the tags it is in: Work / Ideas.'),
});
const columnRef = z.object({ id: z.string(), name: z.string() });

const noteFields = {
  id: z.string(),
  title: z.string().describe('The note’s first line. Notes have no titles of their own.'),
  place: placeSchema,
  column: columnRef.nullable().describe('The board column, which an archived note keeps.'),
  tags: z.array(tagRef).describe('The note’s main tag comes first.'),
  isPinned: z.boolean(),
  createdAt: time,
  updatedAt: time,
  url: noteUrlSchema,
};

const allTags = async (userId: string) =>
  z.array(tagSchema).parse(await db.select().from(tags).where(eq(tags.userId, userId)));
type Tags = Awaited<ReturnType<typeof allTags>>;

const pathOf = (all: Tags, id: string) =>
  tagPath(all, id)
    .map((tag) => tag.name)
    .join(' / ');

/** Columns and joins that every answer about a note needs. */
const noteColumns = {
  id: notes.id,
  status: notes.status,
  isArchived: notes.isArchived,
  isPinned: notes.isPinned,
  createdAt: notes.createdAt,
  updatedAt: notes.updatedAt,
  deletedAt: notes.deletedAt,
  // Enough for the first line and what follows it.
  start: sql<string>`left(ltrim(${notes.searchText}), 600)`,
  columnName: boardColumns.name,
  primaryTagId: noteTags.primaryTagId,
  secondaryTagIds: noteTags.secondaryTagIds,
};
const columnOfNote = and(eq(boardColumns.userId, notes.userId), eq(boardColumns.id, notes.status));
const tagsOfNote = and(eq(noteTags.id, notes.id), eq(noteTags.userId, notes.userId));

type NoteRow = Pick<
  typeof notes.$inferSelect,
  'id' | 'status' | 'isArchived' | 'isPinned' | 'createdAt' | 'updatedAt' | 'deletedAt'
> & {
  start: string;
  columnName: string | null;
  primaryTagId: string | null;
  secondaryTagIds: string[] | null;
};

// By code point: cutting between the two halves of an emoji leaves a broken character.
const clip = (text: string, length: number) => {
  const points = Array.from(text);
  return points.length > length ? `${points.slice(0, length).join('').trimEnd()}…` : text;
};
const titleOf = (start: string) => clip(start.split('\n')[0]?.trim() || 'Note without text', 120);

function describeNote(row: NoteRow, all: Tags) {
  const ids = [row.primaryTagId, ...(row.secondaryTagIds ?? [])];
  return {
    id: row.id,
    title: titleOf(row.start),
    place: placeOf(row),
    column: row.status === null ? null : { id: row.status, name: row.columnName ?? row.status },
    tags: [...new Set(ids)].flatMap((id) => {
      const path = id && pathOf(all, id);
      return path ? [{ id, path }] : [];
    }),
    isPinned: row.isPinned,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    url: noteUrl(row.id),
  };
}

const filters = {
  columnId: z
    .string()
    .max(64)
    .optional()
    .describe('Only notes in this board column, by its id from list_columns.'),
  tagId: z
    .uuid()
    .optional()
    .describe('Only notes with this tag or one inside it, by its id from list_tags.'),
  pinned: z.boolean().optional().describe('True for pinned notes only, false for the others only.'),
};
const foundNotes = z.object({
  notes: z.array(
    z.object({
      ...noteFields,
      excerpt: z.string().describe('A piece of the note. Use read_note for all of it.'),
    }),
  ),
  nextCursor,
});

const placeInPages = z.object({ rank: z.string().max(40), at: exactTime, id: z.uuid() });

type Find = {
  place: z.infer<typeof placeFilter>;
  columnId?: string | undefined;
  tagId?: string | undefined;
  pinned?: boolean | undefined;
  query?: string;
  limit: number;
  cursor?: string | undefined;
};

async function findNotes(userId: string, find: Find): Promise<z.input<typeof foundNotes>> {
  const all = await allTags(userId);
  const wanted: (SQL | undefined)[] = [eq(notes.userId, userId), PLACES[find.place]];
  if (find.columnId !== undefined) {
    const [column] = await db
      .select({ id: boardColumns.id })
      .from(boardColumns)
      .where(and(eq(boardColumns.userId, userId), eq(boardColumns.id, find.columnId)));
    if (!column) throw new ToolError('There is no such column. Use list_columns to see them.');
    wanted.push(eq(notes.status, column.id));
  }
  if (find.tagId !== undefined) {
    if (!all.some((tag) => tag.id === find.tagId))
      throw new ToolError('There is no such tag. Use list_tags to see them.');
    const ids = [...tagSubtreeIds(all, find.tagId)];
    const secondary = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
    wanted.push(
      or(
        inArray(noteTags.primaryTagId, ids),
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${noteTags.secondaryTagIds}) AS secondary(id) WHERE secondary.id IN (${secondary}))`,
      ),
    );
  }
  if (find.pinned !== undefined) wanted.push(eq(notes.isPinned, find.pinned));

  let rank = sql`0::real`;
  let excerpt = sql<string>`left(ltrim(${notes.searchText}), 600)`;
  if (find.query !== undefined) {
    const words = [...new Set(find.query.split(/\s+/).filter(Boolean))].slice(0, 12);
    const query = sql`websearch_to_tsquery('english', ${find.query})`;
    // The index knows English words alone, and only whole ones. Any other text is looked up as it is.
    wanted.push(
      or(
        sql`${notes.search} @@ ${query}`,
        and(
          ...words.map((word) => ilike(notes.searchText, `%${word.replace(/[\\%_]/g, '\\$&')}%`)),
        ),
      ),
    );
    rank = sql`ts_rank(${notes.search}, ${query})`;
    const longest = words.reduce((a, b) => (b.length > a.length ? b : a), '');
    excerpt = sql<string>`substring(${notes.searchText} FROM greatest(1, strpos(lower(${notes.searchText}), lower(${longest})) - 100) FOR 600)`;
  }
  if (find.cursor !== undefined) {
    const after = decodeCursor(placeInPages, find.cursor);
    if (!Number.isFinite(Number(after.rank))) throw new ToolError('Start again without a cursor.');
    wanted.push(
      sql`(${rank}, ${notes.updatedAt}, ${notes.id}) < (${after.rank}::real, ${after.at}::timestamptz, ${after.id}::uuid)`,
    );
  }
  const rows = await db
    .select({
      ...noteColumns,
      excerpt,
      rank: sql<string>`(${rank})::text`,
      at: exact(notes.updatedAt),
    })
    .from(notes)
    .leftJoin(boardColumns, columnOfNote)
    .leftJoin(noteTags, tagsOfNote)
    .where(and(...wanted))
    .orderBy(sql`${rank} DESC`, sql`${notes.updatedAt} DESC`, sql`${notes.id} DESC`)
    .limit(find.limit + 1);
  const page = rows.slice(0, find.limit);
  const last = rows.length > find.limit ? page.at(-1) : undefined;
  return {
    notes: page.map((row) => ({
      ...describeNote(row, all),
      excerpt: clip(row.excerpt.replace(/\s*\n\s*/g, ' / ').trim(), 300),
    })),
    nextCursor: last ? encodeCursor({ rank: last.rank, at: last.at, id: last.id }) : null,
  };
}

const listNotes = tool({
  name: 'list_notes',
  title: 'List notes',
  description:
    'Use this to browse notes: the newest ones, one board column, one tag, the pinned ones, the archive or the trash. The most recently changed come first, a page at a time, each with its first line and an excerpt. To find notes about something, use search_notes.',
  access: 'read',
  input: z.object({
    place: placeFilter
      .default('gallery and board')
      .describe('Where to look. Archived notes and the trash are left out unless asked for.'),
    ...filters,
    limit: limit(MAX_PAGE, PAGE),
    cursor,
  }),
  output: foundNotes,
  run: (grant, input) => findNotes(grant.userId, input),
});

const searchNotes = tool({
  name: 'search_notes',
  title: 'Search notes',
  description:
    'Use this to find notes by words in them. Every word has to be in the note. Use a few telling words rather than a question, and try others when nothing comes up. The best matches come first, a page at a time, each with an excerpt around the match. Read the ones that matter with read_note before answering from them.',
  access: 'read',
  input: z.object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Words to look for. Put "quotes" around a phrase, and OR between alternatives.'),
    place: placeFilter
      .default('all but trash')
      .describe('Where to look. Archived notes are searched too; the trash only if asked for.'),
    ...filters,
    limit: limit(MAX_PAGE, PAGE),
    cursor,
  }),
  output: foundNotes,
  run: (grant, input) => findNotes(grant.userId, input),
});

/**
 * Names one text of a note. An edit sends it back, and is refused if the note says something else
 * by then. It goes by the text itself, as not every note has a history with a token of its own.
 */
export const contentVersion = (content: readonly unknown[]) =>
  createHash('sha256').update(canonicalHistory(content)).digest('base64url').slice(0, 22);

const reminderFields = {
  at: z.string().describe('When it next rings, on the clock in timeZone: 2027-01-31T09:00.'),
  timeZone: z.string(),
  instant: time.describe('The same moment in UTC.'),
  isSnoozed: z.boolean(),
  repeats: recurrenceSchema
    .nullable()
    .describe('Null for one that rings once. Weekdays count from 0, Sunday.'),
};

function describeReminder(row: typeof reminders.$inferSelect, userTimeZone: string | null) {
  const timeZone = reminderZone(row, userTimeZone);
  const fires = reminderFireTime(row, timeZone);
  return (
    fires && {
      at: instantToLocal(fires, timeZone),
      timeZone,
      instant: fires.toISOString(),
      isSnoozed: row.snoozedUntil !== null,
      repeats: row.recurrence,
    }
  );
}

async function timeZoneOf(userId: string) {
  const [settings] = await db
    .select({ timeZone: reminderSettings.timeZone })
    .from(reminderSettings)
    .where(eq(reminderSettings.userId, userId));
  return settings?.timeZone ?? null;
}

const readNote = tool({
  name: 'read_note',
  title: 'Read a note',
  description:
    'Use this for the full text of one note, as Markdown, with its tags, column, reminder and the names of its files. The files themselves cannot be opened here. A very long note comes in parts: go on with fromBlock while nextBlock is not null.',
  access: 'read',
  input: z.object({
    id: noteId,
    asBlocks: z
      .boolean()
      .default(false)
      .describe(
        'Return the text as numbered blocks instead, to point at a part of the note. Not needed to read it.',
      ),
    fromBlock: z
      .number()
      .int()
      .min(1)
      .default(1)
      .describe('Where to go on in a long note: the nextBlock of the part before.'),
  }),
  output: z.object({
    ...noteFields,
    color: z.string(),
    reminder: z.object(reminderFields).nullable(),
    files: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        kind: attachmentKindSchema,
        mimeType: z.string(),
        bytes: z.number(),
      }),
    ),
    version: z.string().describe('Names this text of the note. It changes with every edit.'),
    markdown: z.string().nullable().describe('Null when asked for blocks.'),
    blocks: z
      .array(
        z.object({
          number: z.number().describe('Names the block, in this version of the note alone.'),
          depth: z.number().describe('How many blocks it is inside of.'),
          type: z.string(),
          markdown: z.string().describe('This block alone, without those inside it.'),
          leftOut: z.array(z.string()),
        }),
      )
      .nullable(),
    leftOut: z
      .array(z.string())
      .describe('What the note has that Markdown cannot show, such as colors.'),
    nextBlock: z.number().nullable(),
  }),
  run: async ({ userId }, { id, asBlocks, fromBlock }) => {
    const [row] = await db
      .select({ ...noteColumns, content: notes.content, color: notes.color })
      .from(notes)
      .leftJoin(boardColumns, columnOfNote)
      .leftJoin(noteTags, tagsOfNote)
      .where(and(eq(notes.id, id), eq(notes.userId, userId)));
    if (!row) throw new ToolError('There is no such note. Use search_notes to find the right one.');
    const [all, files, [reminder], timeZone] = await Promise.all([
      allTags(userId),
      db
        .select({
          id: attachments.id,
          name: attachments.name,
          kind: attachments.kind,
          mimeType: attachments.mimeType,
          bytes: attachments.size,
        })
        .from(attachments)
        .where(
          and(
            eq(attachments.noteId, row.id),
            eq(attachments.userId, userId),
            isNull(attachments.deletedAt),
          ),
        )
        .orderBy(asc(attachments.createdAt), asc(attachments.id)),
      db
        .select()
        .from(reminders)
        .where(and(eq(reminders.noteId, row.id), eq(reminders.userId, userId))),
      timeZoneOf(userId),
    ]);
    const page = readBlocks(row.content, {
      from: fromBlock,
      files: new Map(files.map((file) => [file.id, file])),
    });
    return {
      ...describeNote(row, all),
      color: row.color,
      reminder: reminder ? describeReminder(reminder, timeZone) : null,
      files,
      version: contentVersion(row.content),
      markdown: asBlocks ? null : page.markdown,
      blocks: asBlocks ? page.blocks : null,
      leftOut: page.leftOut,
      nextBlock: page.nextBlock,
    };
  },
});

const listColumns = tool({
  name: 'list_columns',
  title: 'List board columns',
  description:
    'Use this for the columns of the user’s board, from left to right, with how many notes each has. Notes that are in no column are in the gallery.',
  access: 'read',
  input: z.object({}),
  output: z.object({
    columns: z.array(columnRef.extend({ color: z.string(), notes: z.number() })),
  }),
  run: async ({ userId }) => ({
    columns: await db
      .select({
        id: boardColumns.id,
        name: boardColumns.name,
        color: boardColumns.color,
        notes: sql<number>`count(${notes.id})::int`,
      })
      .from(boardColumns)
      .leftJoin(notes, and(columnOfNote, inUse))
      .where(eq(boardColumns.userId, userId))
      .groupBy(boardColumns.userId, boardColumns.id)
      .orderBy(sql`${boardColumns.position} COLLATE "C"`, boardColumns.id),
  }),
});

const MAX_TAGS = 200;

const listTags = tool({
  name: 'list_tags',
  title: 'List tags',
  description:
    'Use this for the user’s tags, in alphabetical order. A tag can be inside another, which its path shows.',
  access: 'read',
  input: z.object({ limit: limit(MAX_TAGS, MAX_TAGS), cursor }),
  output: z.object({
    tags: z.array(
      tagRef.extend({ name: z.string(), parentId: z.string().nullable() }).describe('A tag.'),
    ),
    nextCursor,
  }),
  run: async ({ userId }, { limit, cursor }) => {
    const from = cursor
      ? decodeCursor(z.object({ from: z.number().int().min(0) }), cursor).from
      : 0;
    const all = await allTags(userId);
    const sorted = all
      .map(({ id, name, parentId }) => ({ id, name, parentId, path: pathOf(all, id) }))
      .sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
    const next = from + limit;
    return {
      tags: sorted.slice(from, next),
      nextCursor: next < sorted.length ? encodeCursor({ from: next }) : null,
    };
  },
});

const listReminders = tool({
  name: 'list_reminders',
  title: 'List reminders',
  description:
    'Use this for the reminders still to come, the soonest first, each with the note it belongs to. A note has one reminder at most.',
  access: 'read',
  input: z.object({ limit: limit(MAX_PAGE, PAGE), cursor }),
  output: z.object({
    timeZone: z.string().nullable().describe('Where the user was last, if Catch knows.'),
    reminders: z.array(
      z.object({ noteId: z.string(), title: z.string(), url: noteUrlSchema, ...reminderFields }),
    ),
    nextCursor,
  }),
  run: async ({ userId }, input) => {
    const after =
      input.cursor !== undefined &&
      decodeCursor(z.object({ at: exactTime, id: z.uuid() }), input.cursor);
    const [timeZone, rows] = await Promise.all([
      timeZoneOf(userId),
      db
        .select({
          reminder: getTableColumns(reminders),
          start: noteColumns.start,
          at: exact(reminders.fireAt),
        })
        .from(reminders)
        // Never an outer join: a reminder without a note here is a vault note's.
        .innerJoin(notes, and(eq(notes.id, reminders.noteId), eq(notes.userId, reminders.userId)))
        .where(
          and(
            eq(reminders.userId, userId),
            isNull(notes.deletedAt),
            isNotNull(reminders.fireAt),
            after
              ? sql`(${reminders.fireAt}, ${reminders.noteId}) > (${after.at}::timestamptz, ${after.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(asc(reminders.fireAt), asc(reminders.noteId))
        .limit(input.limit + 1),
    ]);
    const page = rows.slice(0, input.limit);
    const last = rows.length > input.limit ? page.at(-1) : undefined;
    return {
      timeZone,
      reminders: page.flatMap(({ reminder, start }) => {
        const described = describeReminder(reminder, timeZone);
        const { noteId } = reminder;
        return described
          ? [{ noteId, title: titleOf(start), url: noteUrl(noteId), ...described }]
          : [];
      }),
      nextCursor: last ? encodeCursor({ at: last.at, id: last.reminder.noteId }) : null,
    };
  },
});

export const readTools = [listNotes, searchNotes, readNote, listColumns, listTags, listReminders];
