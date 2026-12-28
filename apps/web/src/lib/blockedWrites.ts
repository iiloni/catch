import {
  attachmentSchema,
  blocksToPlainText,
  type Note,
  type NoteTags,
  noteTagsSchema,
  type TxidResponse,
} from '@catch/shared';
import type { PendingMutation } from '@tanstack/react-db';
import { z } from 'zod';

/** Something in front of the server refused a write, which says nothing about the write itself. */
export class BlockedError extends Error {
  constructor() {
    super('Refused on the way to the server');
  }
}

/**
 * Every write route of every server names a transaction, or null. A sign-in page or a gateway that
 * answers with JSON of its own does not, and the server never saw the write.
 */
export function ownAnswer<Answer extends TxidResponse>(answer: Answer): Answer {
  if ((answer as Partial<TxidResponse> | null)?.txid === undefined) throw new BlockedError();
  return answer;
}

const discardSchema = z.object({ discarded: z.array(z.string()) });

/**
 * What a write that the user discarded says of that in the outbox, for the next page: the rows whose
 * change the server has all the same, by their global keys. Null for a write that is not discarded.
 */
export const discardOf = ({ metadata }: { metadata?: unknown }) =>
  discardSchema.safeParse(metadata).data?.discarded ?? null;

type Lookup = {
  note: (id: string) => Pick<Note, 'content'> | undefined;
  isVaultNote: (id: string) => boolean;
};

const LABEL_LENGTH = 60;

/** A note by the start of its text, in quotes. */
function noteName(content: Note['content'] | undefined) {
  const [line = ''] = blocksToPlainText(content ?? [])
    .split('\n')
    .map((text) => text.trim())
    .filter(Boolean);
  if (!line) return null;
  return `“${line.length > LABEL_LENGTH ? `${line.slice(0, LABEL_LENGTH).trimEnd()}…` : line}”`;
}

/**
 * What a change is to, for the user to tell which one it is. The names of what is in the vault stay
 * in the vault, also while it is unlocked.
 */
function changeLabel({ collection, type, original, modified, key }: PendingMutation, look: Lookup) {
  const row: Record<string, unknown> = type === 'delete' ? original : modified;
  const named = (noun: string, name: unknown) =>
    typeof name === 'string' && name ? `${noun} “${name}”` : noun;
  /** Of a row that belongs to a note, by that note. */
  const ofNote = (noun: string, id: string) =>
    look.isVaultNote(id)
      ? `${noun} a vault note`
      : `${noun} ${noteName(look.note(id)?.content) ?? 'a note'}`;
  const id = String(key);
  switch (collection.id) {
    case 'notes':
      return ['Note', noteName(row.content as Note['content'])].filter(Boolean).join(' ');
    case 'shared-notes':
      return ['Shared note', noteName(row.content as Note['content'])].filter(Boolean).join(' ');
    case 'vault-notes':
      return 'A vault note';
    case 'tags':
      return named('Tag', row.name);
    case 'board-columns':
      return named('Column', row.name);
    case 'attachments':
      return look.isVaultNote(String(row.noteId))
        ? 'A file in a vault note'
        : named('File', row.name);
    case 'note-tags':
      return ofNote('Tags of', id);
    case 'reminders':
      return ofNote('Reminder on', id);
    case 'note-shares':
      return ofNote('Link to', id);
    case 'note-history':
      return ofNote('Earlier version of', id);
    default:
      return 'A change';
  }
}

const NOTE_LOST = 'The note was never saved on your server, so all of it is deleted.';
const lostWithNew: Record<string, string> = {
  notes: NOTE_LOST,
  'vault-notes': NOTE_LOST,
  tags: 'The tag is deleted, and comes off the notes you put it on.',
  'board-columns': 'The column is deleted. Its notes stay, in the first column.',
  attachments: 'The file was never saved on your server, so it is deleted and leaves its note.',
};

/** What discarding a change does here. */
function lostWith({ collection, type }: PendingMutation) {
  if (collection.id === 'note-history')
    return 'This version is not added to the history on your server. The note stays as it is.';
  if (type === 'delete') return 'What you removed comes back.';
  const lost = type === 'insert' ? lostWithNew[collection.id] : undefined;
  return lost ?? 'This change is undone. The ones you made after it are kept.';
}

/** Names a write that is held up by the changes of it that are left to send. */
export function describeWrite(left: readonly PendingMutation[], look: Lookup) {
  const [first, ...others] = left;
  if (!first) return null;
  const more = others.length;
  return {
    label: `${changeLabel(first, look)}${more > 0 ? ` and ${more} more` : ''}`,
    lost: `${lostWith(first)}${more > 0 ? ' What was changed with it is undone too.' : ''}`,
  };
}

const fileOrigin = attachmentSchema.pick({ noteId: true, sourceId: true });

/** Whether a row will never be, since the change that made it is discarded. */
type IsGone = (collectionId: string, key: unknown) => boolean;

/** Rows that belong to a note, and have its id. */
const OF_NOTE = new Set([
  'notes',
  'vault-notes',
  'note-tags',
  'reminders',
  'note-shares',
  'note-history',
]);

/**
 * What a later change to a row makes of it when the change that made the row is discarded, for rows
 * that the server makes with any change to them. Null for others: it would not know the row.
 */
export function madeAnew({ collection, changes, modified }: PendingMutation) {
  const row: Record<string, unknown> = modified;
  if (collection.id === 'reminders' || collection.id === 'note-history') return row;
  if (collection.id !== 'note-tags') return null;
  return { ...row, primaryTagId: null, secondaryTagIds: [], ...changes };
}

/** Whether a change to a note's color made way for a main tag that is gone. */
const isForGoneTag = (note: PendingMutation, others: readonly PendingMutation[], isGone: IsGone) =>
  others.some(
    ({ collection, type, key, changes, modified }) =>
      collection.id === 'note-tags' &&
      key === note.key &&
      isGone('tags', ((type === 'insert' ? modified : changes) as Partial<NoteTags>).primaryTagId),
  );

/**
 * What is left of a later change once some rows are gone: the fields it sets, or null for nothing
 * at all. The server would refuse a change that names a row it never had. `others` are all the
 * changes of its write.
 */
export function withoutGone(
  mutation: PendingMutation,
  isGone: IsGone,
  others: readonly PendingMutation[] = [],
): Record<string, unknown> | null {
  const { collection, type, key, changes, original, modified } = mutation;
  const isNoteGone = (id: unknown) => isGone('notes', id) || isGone('vault-notes', id);
  const fields: Record<string, unknown> = type === 'insert' ? modified : changes;
  if (OF_NOTE.has(collection.id) && isNoteGone(key)) return null;
  if (collection.id === 'attachments') {
    // The server takes a change to a file it does not have for done, and it may have the file's row
    // without its bytes: then it is what removes that.
    if (type !== 'insert') return fields;
    const { noteId, sourceId } = fileOrigin.parse(modified);
    return isNoteGone(noteId) || (sourceId && isGone('attachments', sourceId)) ? null : fields;
  }
  if (isGone(collection.id, key)) return null;
  if (type === 'delete') return fields;
  if (collection.id === 'notes' && type === 'update') {
    if (fields.color === undefined || !isForGoneTag(mutation, others, isGone)) return fields;
    const { color: _, ...kept } = fields;
    return kept;
  }
  if (collection.id === 'tags') {
    if (!fields.parentId || !isGone('tags', fields.parentId)) return fields;
    // A tag made under it stands by itself. One moved there stays where it was.
    if (type === 'insert') return { ...fields, parentId: null };
    const { parentId: _, ...others } = fields;
    return others;
  }
  if (collection.id === 'note-tags') {
    const isPrimaryGone = Boolean(fields.primaryTagId) && isGone('tags', fields.primaryTagId);
    // The secondary tags it sets are only cleaned up after that one.
    if (type === 'update' && isPrimaryGone) return {};
    const secondary = noteTagsSchema.shape.secondaryTagIds.safeParse(fields.secondaryTagIds);
    if (!secondary.success) return fields;
    const secondaryTagIds = secondary.data.filter((id) => !isGone('tags', id));
    if (type === 'insert')
      return {
        ...fields,
        secondaryTagIds,
        primaryTagId: isPrimaryGone ? null : fields.primaryTagId,
      };
    if (secondaryTagIds.length === secondary.data.length) return fields;
    const before = noteTagsSchema.shape.secondaryTagIds.parse(
      (original as Partial<NoteTags>).secondaryTagIds,
    );
    const { secondaryTagIds: _, ...others } = fields;
    const isChange =
      before.length !== secondaryTagIds.length ||
      before.some((id) => !secondaryTagIds.includes(id));
    return isChange ? { ...others, secondaryTagIds } : others;
  }
  return fields;
}
