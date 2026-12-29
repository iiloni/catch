import {
  type Attachment,
  acceptShareSchema,
  attachmentSchema,
  blocksToPlainText,
  boardColumnSchema,
  createAttachmentSchema,
  createBoardColumnSchema,
  createNoteSchema,
  createNoteShareSchema,
  createTagSchema,
  createVaultNoteSchema,
  type HistoryCapture,
  type HistoryVersion,
  historyArchiveSchema,
  historyCaptureResultSchema,
  historyListSchema,
  historySummarySchema,
  type LinkPreview,
  linkPreviewSchema,
  MAX_NOTES_PER_REQUEST,
  type NoteShare,
  type NoteTags,
  normalizeSecondaryTags,
  noteSchema,
  noteShareSchema,
  noteTagsSchema,
  type Reminder,
  type ReminderAlarm,
  reminderAlarm,
  reminderSchema,
  saveReminderSchema,
  sharedAttachments,
  sharedNoteSchema,
  type Tag,
  type TxidResponse,
  tagSchema,
  updateAttachmentSchema,
  updateBoardColumnSchema,
  updateNoteSchema,
  updateNoteTagsSchema,
  updateSharedNoteSchema,
  updateTagSchema,
  updateVaultNoteSchema,
  VAULT_REMINDER_TEXT,
  vaultNoteSchema,
  vaultSchema,
  type WidgetSnapshot,
} from '@catch/shared';
import { BackoffDefaults, snakeCamelMapper } from '@electric-sql/client';
import {
  type PersistedCollectionPersistence,
  type PersistedSyncWrappedOptions,
  persistedCollectionOptions,
} from '@tanstack/db-sqlite-persistence-core';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import {
  NonRetriableError,
  type OfflineConfig,
  type OfflineTransaction,
  startOfflineExecutor,
} from '@tanstack/offline-transactions';
import {
  createCollection,
  type PendingMutation,
  type Transaction,
  useLiveQuery,
  withCollectionConfigFactory,
} from '@tanstack/react-db';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { ApiError, api } from './api';
import {
  clearAttachmentFiles,
  forgetAttachmentBlob,
  getAttachmentBlob,
  markAttachmentUploaded,
  refreshAttachmentUrls,
  watchAttachmentFiles,
} from './attachmentFiles';
import { getAuthToken, resolveSignedInUser } from './auth';
import {
  BlockedError,
  describeWrite,
  discardOf,
  madeAnew,
  ownAnswer,
  withoutGone,
} from './blockedWrites';
import { catchUp } from './catchUp';
import {
  CompatibilityError,
  isServerThere,
  noteWriteDone,
  onServerBack,
  watchWritesSent,
} from './compatibility';
import { FinishedWrites } from './finishedWrites';
import { ChangeHeldError, holdChangesWhile } from './heldChanges';
import {
  historyOriginId,
  historyUploaded,
  outboxTakenOver,
  takeHistoryContentKey,
} from './historyEvents';
import {
  cacheHistoryVersion,
  deleteHistoryStorage,
  getHistoryRecord,
  historyRecordsForNote,
  markHistoryRejected,
  markHistoryUploaded,
  type StoredHistory,
  storeHistoryRecord,
} from './historyStorage';
import {
  createOnlineDetector,
  createOutboxStorage,
  deleteOutbox,
  openLocalDatabase,
  outboxName,
  SIGN_OUT_WAIT_MS,
} from './localStore';
import { mergeQueuedWrites } from './mergeQueuedWrites';
import {
  createWrite,
  dropDependants,
  dropRefused,
  keepTaken,
  keepTrying,
  OutboxLeader,
  queuedWrites,
  readOutboxFirst,
  serverHas,
  storeQueue,
  storeQueued,
  takeOut,
} from './outboxLeader';
import { getServerUrl } from './serverUrl';
import { shapeFetch } from './shapeFetch';
import { type LogPosition, logPositionSchema, ShapeLogs } from './shapeLog';
import { MAX_WAIT_MS, retryingShape, tryAgainSoon } from './shapeRetry';
import { createSharedNotesView } from './sharedNotesView';
import { clearIncomingShares } from './shareInbox';
import { type GoesOn, isSigningOut as isSigningOutNow, signOutSettled } from './signOutLock';
import { isHeld, isLeaving, onSignOutMark, tellWhenHeld, untilSignOutMark } from './signOutMark';
import { watchPreferences } from './storage';
import {
  addPendingWrite,
  getPendingWriteIds,
  getSyncStatus,
  isSettledWrite,
  settlePendingWrite,
  subscribeToSyncStatus,
  updateSyncStatus,
  useAwaitingSync,
} from './syncStatus';
import { type TakenMutation, type TakenStore, TakenWrites } from './takenWrites';
import { type SignalFor, UnansweredError, unlessUnanswered } from './unanswered';
import { forgetVault } from './vaultKeyStore';
import { type WidgetImageSource, widgetImageSources } from './widgetImages';
import { widgetSnapshot } from './widgetSnapshot';

// Collections read from and write to the signed-in user's store on this device, so notes
// show and can be edited without a connection (ADR 0007).
const user = await resolveSignedInUser();
const shapeLogs = new ShapeLogs();
const database = user
  ? await openLocalDatabase(user.id, (collectionId) => shapeLogs.of(collectionId).startOver())
  : null;

/** Keeps nothing: without a database, collections live in memory as they did before. */
const memoryOnly: PersistedCollectionPersistence = {
  adapter: {
    loadSubset: async () => [],
    applyCommittedTx: async () => {},
    ensureIndex: async () => {},
  },
};
const persistence = database?.persistence ?? memoryOnly;
const localHydrators = new Map<string, () => Promise<unknown>>();

/**
 * Adds the database to a synced collection's options. The wrapper swaps in a `sync` that
 * serves rows from the database first and saves synced changes to it; the rest of the
 * options, and so the collection's types, stay as they were.
 *
 * Bump `schemaVersion` whenever the columns the collection's shape syncs change (in the
 * server's `routes/shapes.ts` or the shared schema). Devices then drop their copy of the
 * collection and sync it again, rather than reading rows of the old shape.
 */
function persisted<TOptions extends object>(options: TOptions, schemaVersion: number): TOptions {
  const wrapped = persistedCollectionOptions({
    ...shapeLogs.follow(options as PersistedSyncWrappedOptions<object, string | number>),
    persistence,
    schemaVersion,
  });
  const { id = '', sync } = wrapped;
  wrapped.sync = {
    ...sync,
    sync: shapeLogs.startingOver(id, (params) => {
      const result = sync.sync(params);
      if (typeof result !== 'object') return { cleanup: result || undefined };
      if (result.loadSubset) localHydrators.set(id, () => Promise.resolve(result.loadSubset?.({})));
      return result;
    }),
  };
  // Keep our loader wrapper when TanStack materializes a fresh adapter for the collection.
  return withCollectionConfigFactory(
    { ...wrapped },
    () => persisted(options, schemaVersion) as unknown as typeof wrapped,
  ) as unknown as TOptions;
}

/** How a collection's shape is read from the server. */
const streamOf = (id: string) => {
  // Only the notes are read on every page, the others once something needs them.
  if (user) catchUp.watch(id, shapeLogs.of(id), id === 'notes');
  return {
    url: `${getServerUrl()}/api/shapes/${id}`,
    fetchClient: shapeLogs.fetchFor(id, retryingShape(shapeFetch)),
    // For the answers its client still retries by itself, which say when to come back.
    backoffOptions: { ...BackoffDefaults, maxDelay: MAX_WAIT_MS },
    headers: { Authorization: () => `Bearer ${getAuthToken() ?? ''}` },
    columnMapper: snakeCamelMapper(),
  };
};

/**
 * All of the signed-in user's notes, synced from Postgres through Electric. Change them
 * through `write` (see `lib/notes.ts`), never directly.
 */
export const notesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'notes',
      schema: noteSchema,
      getKey: (note) => note.id,
      shapeOptions: {
        ...streamOf('notes'),
        // Synced rows skip the collection schema, so parse timestamps here.
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    2,
  ),
);

export const boardColumnsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'board-columns',
      schema: boardColumnSchema,
      getKey: (column) => column.id,
      shapeOptions: streamOf('board-columns'),
    }),
    1,
  ),
);

/**
 * What the server found at the links in the user's notes, keyed by normalized URL. Read
 * only: the server adds and fills rows as notes are saved (see `api.refreshLinkPreview`).
 */
export const linkPreviewsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'link-previews',
      schema: linkPreviewSchema,
      getKey: (preview) => preview.url,
      shapeOptions: {
        ...streamOf('link-previews'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

export const attachmentsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'attachments',
      schema: attachmentSchema,
      getKey: (attachment) => attachment.id,
      shapeOptions: {
        ...streamOf('attachments'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

export const tagsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'tags',
      schema: tagSchema,
      getKey: (row) => row.id,
      shapeOptions: streamOf('tags'),
    }),
    1,
  ),
);

export const noteTagsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'note-tags',
      schema: noteTagsSchema,
      getKey: (row) => row.id,
      shapeOptions: streamOf('note-tags'),
    }),
    1,
  ),
);

/** Each note's reminder, keyed by the note's id (ADR 0018). */
export const remindersCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'reminders',
      schema: reminderSchema,
      getKey: (reminder) => reminder.noteId,
      shapeOptions: {
        ...streamOf('reminders'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

/** The links to the user's notes that they have shared, keyed by the note's id (ADR 0021). */
export const noteSharesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'note-shares',
      schema: noteShareSchema,
      getKey: (share) => share.noteId,
      shapeOptions: {
        ...streamOf('note-shares'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

/**
 * Other people's notes the user added to their gallery, keyed by the note's id. The server
 * rewrites a row when its owner changes the note; the user changes only where it sits.
 */
export const sharedNotesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'shared-notes',
      schema: sharedNoteSchema,
      getKey: (shared) => shared.noteId,
      shapeOptions: {
        ...streamOf('shared-notes'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    3,
  ),
);

/** Do not open an accepted note until its copy has arrived in this account's gallery. */
export async function awaitSharedNote(noteId: string, txid: number | null) {
  await sharedNotesCollection.preload();
  if (txid !== null) await sharedNotesCollection.utils.awaitTxId(txid, SYNC_WAIT_MS);
  if (!sharedNotesCollection.has(noteId)) throw new Error('Shared note has not synced');
}

/**
 * The user's vault (ADR 0020): its key as the server keeps it, sealed. Read only here; the
 * vault's own requests change it (see `lib/vault.ts`).
 */
export const vaultCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'vault',
      schema: vaultSchema,
      getKey: (vault) => vault.userId,
      shapeOptions: {
        ...streamOf('vault'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

/** The vault's notes as ciphertext, which is also all the device's database keeps of them. */
export const vaultNotesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'vault-notes',
      schema: vaultNoteSchema,
      getKey: (note) => note.id,
      shapeOptions: {
        ...streamOf('vault-notes'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

/** Only the small control row is synced; history payloads are fetched on demand. */
export const noteHistoryCollection = createCollection(
  persisted(
    electricCollectionOptions({
      id: 'note-history',
      schema: historySummarySchema,
      getKey: (row) => row.id,
      shapeOptions: {
        ...streamOf('note-history'),
        parser: { timestamptz: (value: string) => new Date(value) },
      },
    }),
    1,
  ),
);

/** Settles once a change the vault's own requests made has synced back, or after a wait. */
export const awaitVaultSync = (txid: number | null) =>
  txid === null
    ? Promise.resolve(false)
    : vaultCollection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false);

const writableCollections = {
  noteHistory: noteHistoryCollection,
  noteShares: noteSharesCollection,
  sharedNotes: sharedNotesCollection,
  notes: notesCollection,
  vaultNotes: vaultNotesCollection,
  tags: tagsCollection,
  noteTags: noteTagsCollection,
  boardColumns: boardColumnsCollection,
  attachments: attachmentsCollection,
  reminders: remindersCollection,
};

type WritableCollection = (typeof writableCollections)[keyof typeof writableCollections];

/** Nothing of an account may be written down once it is being signed out. */
const isSigningOut = () => user !== null && isLeaving(user.id);
/** Also while a sign-out counts the changes that wait, after which its user may keep the account. */
const isCounted = () => user !== null && isHeld(user.id);

/**
 * The writes this page made while the account was not signing out, and that nothing has stored yet,
 * nor the server taken. A sign-out waits for these before it counts.
 */
const unstored = new Set<string>();
let onAllStored = () => {};
function noteStored(id: string) {
  unstored.delete(id);
  if (unstored.size === 0) onAllStored();
}

const outboxStorage = createOutboxStorage(user?.id ?? null, isSigningOut, {
  isHeld: isCounted,
  isEarlier: (id) => unstored.has(id),
  settled: async () => {
    if (!user) return;
    await Promise.race([signOutSettled(user.id), untilSignOutMark(user.id, () => !isCounted())]);
  },
});
if (user)
  void tellWhenHeld(user.id, async () => {
    if (unstored.size > 0) await new Promise<void>((resolve) => (onAllStored = resolve));
  }).catch(() => {});

/**
 * What is to be kept of the writes that the device could not keep as taken, and of the parts of others
 * (`splitTaken`). It is tried once more before they leave the outbox: a page that then opens offline
 * would otherwise show the rows from before them. Until then it moves along here with the log, and
 * goes once their rows are saved.
 */
const unkept = new Map<string, string>();
const partsOf = (id: string) => [...unkept.keys()].filter((part) => part.startsWith(`${id}:`));

/** Keeps one of them now, if it is still needed. */
async function keepLate(id: string) {
  const value = unkept.get(id);
  if (value === undefined) return;
  await outboxStorage.taken?.take(id, value);
  const latest = unkept.get(id);
  unkept.delete(id);
  // What became of it while it was being stored.
  if (latest !== value) await outboxStorage.taken?.revise(id, () => latest ?? null).catch(() => {});
}

async function keepParts(id: string) {
  for (const part of partsOf(id)) await keepLate(part);
}

/** Takes the writes that are done out of the outbox, in order also when the device's storage fails. */
const finished = new FinishedWrites(outboxName(user?.id ?? ''), {
  remove: async (id) => {
    await keepParts(id).catch(() => {});
    const isKept =
      unkept.has(id) &&
      (await keepLate(id).then(
        () => true,
        () => false,
      ));
    if (!isKept) await executor.removeFromOutbox(id);
    for (const each of [id, ...partsOf(id)]) unkept.delete(each);
  },
  rehearse: (id) => outboxStorage.rehearseRemoval(id),
  store: async (ids) => {
    for (const id of ids) await keepParts(id);
    await storeQueued(executor, ids);
  },
  isSigningOut,
});

/** Moves writes out of the outbox too, so not before the older ones that are done. */
const takenInOrder: TakenStore | null = outboxStorage.taken && {
  ...outboxStorage.taken,
  take: async (id, value) => {
    try {
      if (!(await finished.clear())) throw new Error('An older change is still in the outbox.');
      await outboxStorage.taken?.take(id, value);
      unkept.delete(id);
    } catch (error) {
      unkept.set(id, value);
      throw error;
    }
  },
  revise: async (id, revise) => {
    const value = unkept.get(id);
    const next = value === undefined ? null : revise(value, true);
    if (next !== null) return void unkept.set(id, next);
    unkept.delete(id);
    // Also one that is dropped as it waits: the device may have it, though it said that it could not.
    await outboxStorage.taken?.revise(id, revise);
  },
};

/** Writes the server has taken, which stay on the device until their rows are. */
const takenWrites = new TakenWrites(
  shapeLogs,
  writableCollections,
  database && takenInOrder && { store: takenInOrder, rows: database.rows },
  (collectionId, row) => {
    if (collectionId !== noteTagsCollection.id) return row;
    // Of two changes to a note's tags, the server fits what one left to the other.
    const assigned = row as NoteTags;
    return {
      ...assigned,
      secondaryTagIds: normalizeSecondaryTags(
        [...tagsCollection.values()],
        assigned.secondaryTagIds.filter((id) => id !== assigned.primaryTagId),
      ),
    };
  },
);

/**
 * How far each collection's log had been read before a write was first sent, which it keeps with it
 * in the outbox. First that is where it was as the write was made, so that a page that closes before
 * its first try has ended leaves one too. A write queued by an app up to v0.8.8 has none, and those
 * apps read the rest of its metadata all the same.
 */
const placesSchema = z.object({ places: z.record(z.string(), logPositionSchema) });
/** The writes this page made and has not tried to send. */
const untried = new Set<string>();

/** The transaction that made a change which the server had already, if it says. */
const appliedSchema = z.object({ appliedTxid: z.int() });

/** How long the app's start waits for a sign-out that an earlier page left to be dropped. */
const LEFT_SIGN_OUT_MS = 3000;

/** How long to wait for Electric to stream a write back before letting it settle anyway. */
const SYNC_WAIT_MS = 30_000;

holdChangesWhile(isSigningOut);

/**
 * Whether a change may not leave now. Its user agreed to lose those that wait when the account signs
 * out. One that a tab without the outbox sends goes on while they are counted, since it is not one of
 * them.
 */
const mayNotSend = (isQueued: boolean) => (isQueued ? isCounted() : isSigningOut());

async function untilMaySend(isQueued: boolean) {
  if (user) await untilSignOutMark(user.id, () => !mayNotSend(isQueued));
}

/**
 * Makes one request of a change once it may leave. This is the one place that keeps the changes of an
 * account that is signing out, whatever woke the outbox. Such a change waits here rather than fail, so
 * it is sent as if nothing had happened if the account stays. One that has left cannot be called back.
 */
async function sendUnlessHeld<T>(id: string, isQueued: boolean, send: () => Promise<T>) {
  for (;;) {
    if (mayNotSend(isQueued)) {
      // What is held has not been sent since the server was last back.
      if (isQueued) hasSent = NOT_SENT;
      await untilMaySend(isQueued);
      if (discarded.has(id)) throw new NonRetriableError('Discarded');
    }
    try {
      return await send();
    } catch (error) {
      // Held only as it was about to leave.
      if (!(error instanceof ChangeHeldError)) throw error;
    }
  }
}

/**
 * Sends one queued transaction to the API, then waits until Electric streams it back so the
 * optimistic state hands over to synced rows without flicker. The outbox retries whatever
 * this throws, except `NonRetriableError`, which drops the write and rolls it back.
 */
async function pushWrites({
  transaction,
  idempotencyKey,
}: Parameters<OfflineConfig['mutationFns'][string]>[0]) {
  const taken: TakenMutation[] = [];
  /** Those of them that the server had from an earlier try. */
  const hadAlready = new Set<TakenMutation>();
  /** The rows whose change the server has, also one it had from an earlier try. */
  const accepted = new Set<string>();
  let addImplied = () => {};
  const waits: { collection: WritableCollection; txid: number }[] = [];
  /**
   * Without the outbox, nothing sends it again. This tab may have the outbox by the time it fails, and
   * be sending a change from there, so what is noted of that one is left alone.
   */
  const isQueued = executor.isOfflineEnabled;
  if (isQueued) hasSent = NOT_SENT;
  /** What is not through yet. */
  let left: PendingMutation[] = [];
  await untilMaySend(isQueued);
  if (discarded.has(transaction.id)) {
    await dropDiscarded(transaction, accepted);
    throw new NonRetriableError('Discarded');
  }
  try {
    const { requests, implied } = requestsFor(transaction.mutations, {
      idempotencyKey,
      metadata: transaction.metadata,
    });
    const places = placesSchema.safeParse(transaction.metadata).data?.places ?? {};
    if (untried.delete(transaction.id)) {
      // The writes before it may have streamed while it waited for them.
      for (const { id } of new Set(transaction.mutations.map(({ collection }) => collection))) {
        const place = await placeOf(writableOf(id));
        if (place) places[id] = place;
      }
      // The outbox stores it again if this try fails.
      Object.assign(transaction.metadata, { places });
    }
    const impliedAt = new Map<string, LogPosition | null>();
    for (const { collection } of implied)
      impliedAt.set(collection.id, await placeOf(writableOf(collection.id)));
    addImplied = () => {
      for (const mutation of implied) {
        const cause = taken.findLast((each) => isCause(each.mutation, mutation));
        if (!cause) continue;
        const { txid } = cause;
        const { id } = mutation.collection;
        const sentAt = (hadAlready.has(cause) ? places[id] : impliedAt.get(id)) ?? null;
        // A note's color always takes the tag off, so that streams back with it. It leaves the
        // secondary tags as another device may have set them.
        if (clearsMainTag(cause.mutation, mutation))
          taken.push({ mutation: { ...mutation, changes: sentFields(mutation) }, txid, sentAt });
        else taken.push({ mutation, txid, sentAt, implied: true });
      }
    };
    // Notes and parents must exist before dependent rows. Preserve mutation order,
    // also during a retry after only the first requests reached the server.
    for (const [index, { mutations, request }] of requests.entries()) {
      left = requests.slice(index).flatMap((each) => each.mutations);
      const collection = writableOf(mutations[0]?.collection.id);
      const { sentAt, answer } = await sendUnlessHeld(transaction.id, isQueued, async () => {
        const sent = watchWritesSent();
        if (isQueued) hasSent = sent;
        const place = await placeOf(collection);
        // What was sent directly is undone when it fails, so it is waited for.
        const sending = isQueued
          ? unlessUnanswered(
              `${transaction.id}:${mutations[0]?.globalKey}`,
              sent.beforeBack,
              giveUp,
              request,
            )
          : request();
        return { sentAt: place, answer: sending && ownAnswer(await sending) };
      });
      for (const { globalKey } of mutations) accepted.add(globalKey);
      const applied = appliedSchema.safeParse(answer).data;
      if (applied) {
        // The answer to an earlier try was lost. What that made may have streamed since, also to an
        // earlier page, and something newer after it, so it only shows over rows from before the
        // first try. For the same reason nothing waits for it to stream.
        for (const mutation of mutations) {
          const change = {
            mutation: { ...mutation, changes: sentFields(mutation) },
            txid: applied.appliedTxid,
            sentAt: places[collection.id] ?? null,
          };
          hadAlready.add(change);
          taken.push(change);
        }
        continue;
      }
      const txid = answer?.txid ?? null;
      if (txid === null) continue;
      waits.push({ collection, txid });
      for (const mutation of mutations)
        taken.push({ mutation: { ...mutation, changes: sentFields(mutation) }, txid, sentAt });
    }
    addImplied();
  } catch (error) {
    const isDiscarded = discarded.has(transaction.id);
    const classified = classifyWriteError(error, isDiscarded);
    addImplied();
    if (isQueued) noteAccepted(transaction, accepted);
    await splitTaken(transaction, taken);
    if (classified instanceof BlockedError) {
      // Such as a hotel's sign-in page, or a proxy whose server restarts. Waiting helps there.
      const isThere = await isServerThere();
      // What was sent directly is undone rather than tried again, so it holds nothing up.
      if (isQueued) noteHeldUp(isThere ? { id: transaction.id, left } : null);
      updateSyncStatus({ offline: !isThere });
      throw isThere ? classified : new Error('Server unreachable');
    }
    if (isQueued) noteHeldUp(null);
    if (classified instanceof NonRetriableError) {
      if (isDiscarded) await dropDiscarded(transaction, accepted);
      else {
        turnedDown.add(transaction.id);
        await correctLater(transaction.id, accepted);
        settlePendingWrite(transaction.id);
        if (isQueued) noteWriteDone();
      }
    }
    throw classified;
  }
  // It got through before it could be.
  discarded.delete(transaction.id);
  updateSyncStatus({ offline: false, signedOut: false });
  if (isQueued) noteHeldUp(null);
  settlePendingWrite(transaction.id);
  // If the device keeps it all the same, the next page must not undo it with what was built on it.
  if (discardOf(transaction)) await storeMark(transaction.id, null).catch(() => {});
  // Out of the outbox now rather than once it streams back: a page that closed in between would
  // send it again at its next start, over anything newer. That page shows it instead. What cannot
  // be kept leaves all the same, and the outbox removes it once more after this.
  const kept = !isSigningOut() && taken.length > 0 && takenWrites.take(transaction.id, taken);
  if (!(await kept) && isQueued) await finished.finish(transaction.id);
  await Promise.all(
    waits.map(({ collection, txid }) =>
      // The server has the write; a slow stream only delays the hand-over.
      collection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false),
    ),
  );
  takenWrites.show(transaction.id);
  // Not before: the next is sent only now, and the server can have come and gone in the meantime.
  if (isQueued) noteWriteDone();
}

/** Keeps what the server has of a write that failed as taken, and leaves the rest of it queued. */
async function splitTaken(
  transaction: { id: string; mutations: PendingMutation[] },
  taken: readonly TakenMutation[],
) {
  const [first] = taken;
  if (!first || isSigningOut()) return;
  // By a row, which is in one part only. One transaction may be named for several parts.
  const part = `${transaction.id}:${first.mutation.globalKey}`;
  const kept = takenWrites.take(part, taken, false);
  // Shown under the write before it is taken out of it, so that it never leaves the screen.
  takenWrites.show(part);
  takeOut(executor, transaction, new Set(taken.map(({ mutation }) => mutation.globalKey)));
  // Not stored without that part before it is kept.
  if (!(await kept)) await finished.store([transaction.id]);
}

function writableOf(collectionId: string | undefined): WritableCollection {
  const found = Object.values(writableCollections).find(({ id }) => id === collectionId);
  if (!found) throw new NonRetriableError(`Writes to ${collectionId} are not supported`);
  return found;
}

/** How far the collection has been read before a write is sent, also of one nothing has used yet. */
function placeOf(collection: WritableCollection) {
  collection.startSyncImmediate();
  return takenWrites.placeOf(collection.id);
}

/** Whether the server made the second change because of the first. */
function isCause(cause: PendingMutation, implied: PendingMutation) {
  const { collection, type, key } = cause;
  if (implied.type === 'delete')
    return collection.id === notesCollection.id && type === 'delete' && key === implied.key;
  return collection.id === tagsCollection.id || clearsMainTag(cause, implied);
}

/**
 * Whether the request for the first change, to a note's color, takes the note's main tag off as the
 * second does. Asked to do so again, the server would find nothing to change, or take off one that
 * another device chose in between. A color that stays is not sent, so it takes nothing off. New
 * content the server turns down leaves the color as it was, and the tag with it.
 */
function clearsMainTag(
  { collection, type, key, changes }: PendingMutation,
  other: PendingMutation,
) {
  return (
    collection.id === notesCollection.id &&
    type === 'update' &&
    changes.color !== undefined &&
    changes.content === undefined &&
    other.collection.id === noteTagsCollection.id &&
    other.type === 'update' &&
    other.key === key &&
    other.changes.primaryTagId === null
  );
}

/**
 * The fields the request for a change set on the server's row, as they show here. Of an insert,
 * those that replace the ones of a row the server has already.
 */
function sentFields(mutation: PendingMutation): Record<string, unknown> {
  const { collection, type, modified, changes } = mutation;
  if (type === 'delete') return {};
  const own = (sent: object) =>
    Object.fromEntries(Object.keys(sent).map((field) => [field, modified[field]]));
  // The server works out `nextAt` from what it is sent, as this page did.
  if (collection.id === remindersCollection.id)
    return own({ ...saveReminderSchema.parse(modified), nextAt: null });
  if (collection.id === noteTagsCollection.id) return own(noteTagsRequest(mutation));
  if (type === 'insert') return {};
  if (collection.id === vaultNotesCollection.id) return own(updateVaultNoteSchema.parse(modified));
  return changes;
}

/**
 * The API calls a transaction makes. New notes go together, a request's worth at a time,
 * so an import or a copy of many notes does not send a request for each.
 */
function requestsFor(
  mutations: readonly PendingMutation[],
  transaction: { idempotencyKey: string; metadata: unknown },
) {
  const newNotes = mutations.filter(
    (mutation) => mutation.collection.id === notesCollection.id && mutation.type === 'insert',
  );
  const batched = newNotes.length > 1 ? new Set(newNotes) : new Set<PendingMutation>();
  const treeCleanup = mutations.some(
    (mutation) =>
      mutation.collection.id === tagsCollection.id &&
      (mutation.type === 'delete' ||
        (mutation.type === 'update' && mutation.changes.parentId !== undefined)),
  );
  const colorLink = mutations.some(
    (mutation) =>
      mutation.collection.id === tagsCollection.id &&
      mutation.modified.color &&
      (mutation.type === 'insert' ||
        (mutation.type === 'update' &&
          mutation.modified.color !==
            ('color' in mutation.original ? mutation.original.color : undefined))),
  );
  // Derived optimistic cleanup is handled against the server's current assignments.
  // Sending local arrays here would overwrite assignments added on another device.
  const implied = mutations.filter(
    (mutation) =>
      (mutation.collection.id === noteTagsCollection.id &&
        // Deleting a note deletes its assignment.
        (treeCleanup ||
          colorLink ||
          mutation.type === 'delete' ||
          mutations.some((other) => clearsMainTag(other, mutation)))) ||
      (colorLink &&
        mutation.collection.id === notesCollection.id &&
        mutation.type === 'update' &&
        Object.keys(mutation.changes).every((key) => key === 'color')),
  );
  const requests = mutations
    .filter((mutation) => !batched.has(mutation) && !implied.includes(mutation))
    .map((mutation) => ({
      mutations: [mutation],
      request: (signalFor?: SignalFor) => send(mutation, transaction, signalFor),
    }));
  for (let start = 0; start < batched.size; start += MAX_NOTES_PER_REQUEST) {
    const chunk = newNotes.slice(start, start + MAX_NOTES_PER_REQUEST);
    requests.splice(start / MAX_NOTES_PER_REQUEST, 0, {
      mutations: chunk,
      request: (_?: SignalFor) =>
        api.createNotes({
          notes: chunk.map((mutation) => createNoteSchema.parse(mutation.modified)),
        }),
    });
  }
  return { requests, implied };
}

/** What a change to a note's tags asks of the server. */
function noteTagsRequest(mutation: PendingMutation) {
  const body = updateNoteTagsSchema.parse(
    mutation.type === 'insert' ? mutation.modified : mutation.changes,
  );
  if (mutation.type === 'update' && body.primaryTagId !== undefined) {
    // Secondary cleanup when changing a primary is derived on the server as well.
    delete body.secondaryTagIds;
  } else if (mutation.type === 'insert') {
    // A locally missing row does not prove that the other role is empty on the server.
    if (body.primaryTagId === null) delete body.primaryTagId;
    else if (!body.secondaryTagIds?.length) delete body.secondaryTagIds;
  }
  return body;
}

/** The API call for one mutation, or null when there is nothing to send. */
function send(
  mutation: PendingMutation,
  transaction: { idempotencyKey: string; metadata: unknown },
  signalFor?: SignalFor,
): Promise<TxidResponse> | null {
  const key = String(mutation.key);
  const metadata = z
    .object({
      originId: z.string(),
      contentKeys: z.record(z.string(), z.string()).optional(),
      readingKeys: z.record(z.string(), z.string()).optional(),
    })
    .safeParse(transaction.metadata);
  const history = {
    operationId: transaction.idempotencyKey,
    originId: metadata.success ? metadata.data.originId : transaction.idempotencyKey,
    contentKey: metadata.success ? metadata.data.contentKeys?.[key] : undefined,
    readingKey: metadata.success ? metadata.data.readingKeys?.[key] : undefined,
  };
  if (mutation.collection.id === noteHistoryCollection.id)
    return sendHistoryCapture(String(mutation.modified.latestCaptureId));
  if (mutation.collection.id === notesCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return api.createNote(createNoteSchema.parse(mutation.modified));
      case 'update': {
        const changes = updateNoteSchema.parse(mutation.changes);
        // Saving unchanged content leaves only `updatedAt`, which the server owns. Such a
        // write changes no synced column, so Electric would never stream its txid back.
        const fields = Object.keys(changes);
        if (fields.length === 0) return null;
        const body = { ...changes, history };
        // With anything else beside it, it is waited for like every other change.
        const isText = fields.every((field) => field === 'content');
        return isText ? api.updateNote(key, body, signalFor) : api.updateNote(key, body);
      }
      case 'delete':
        return api.deleteNote(key);
    }
  }
  if (mutation.collection.id === boardColumnsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return api.createBoardColumn(createBoardColumnSchema.parse(mutation.modified));
      case 'update':
        return api.updateBoardColumn(key, updateBoardColumnSchema.parse(mutation.changes));
      case 'delete':
        return api.deleteBoardColumn(key);
    }
  }
  if (mutation.collection.id === attachmentsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sendAttachment(createAttachmentSchema.parse(mutation.modified));
      case 'update':
        return api.updateAttachment(key, updateAttachmentSchema.parse(mutation.changes));
      case 'delete':
        return api.updateAttachment(key, { deletedAt: new Date() });
    }
  }
  if (mutation.collection.id === tagsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return api.createTag(createTagSchema.parse(mutation.modified));
      case 'update':
        return api.updateTag(key, updateTagSchema.parse(mutation.changes));
      case 'delete':
        return api.deleteTag(key);
    }
  }
  if (mutation.collection.id === noteTagsCollection.id) {
    return api.updateNoteTags(key, noteTagsRequest(mutation));
  }
  if (mutation.collection.id === remindersCollection.id) {
    // A reminder is saved whole, so replaying an insert or an update is the same request.
    return mutation.type === 'delete'
      ? api.deleteReminder(key)
      : api.saveReminder(key, saveReminderSchema.parse(mutation.modified));
  }
  if (mutation.collection.id === noteSharesCollection.id) {
    // A link is made once and never changed, so replaying either request is safe.
    if (mutation.type === 'insert')
      return api.createNoteShare(key, createNoteShareSchema.parse(mutation.modified));
    if (mutation.type === 'delete') return api.deleteNoteShare(key);
  }
  if (mutation.collection.id === sharedNotesCollection.id) {
    // Only a removal undone adds one here: the link's page adds it by a request of its own.
    // Either way it is added by its link, which the server takes again and again.
    if (mutation.type === 'insert') {
      const { token, ...place } = sharedNoteSchema.parse(mutation.modified);
      return api.acceptShare(token, acceptShareSchema.parse(place));
    }
    if (mutation.type === 'update')
      return api.updateSharedNote(key, updateSharedNoteSchema.parse(mutation.changes));
    if (mutation.type === 'delete') return api.deleteSharedNote(key);
  }
  if (mutation.collection.id === vaultNotesCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return api.createVaultNote({
          ...createVaultNoteSchema.parse(mutation.modified),
          history,
        });
      case 'update':
        // A note is sealed whole, so the latest `data` is the whole change.
        return api.updateVaultNote(
          key,
          { ...updateVaultNoteSchema.parse(mutation.modified), history },
          signalFor,
        );
      case 'delete':
        return api.deleteVaultNote(key);
    }
  }
  throw new NonRetriableError(`Writes to ${mutation.collection.id} are not supported`);
}

async function sendAttachment(body: ReturnType<typeof createAttachmentSchema.parse>) {
  const created = ownAnswer(await api.createAttachment(body));
  if (body.sourceId) return created;
  const blob = await getAttachmentBlob(body.id);
  if (!blob) throw new NonRetriableError('The attachment file is missing on this device');
  const result = ownAnswer(await api.uploadAttachment(body.id, blob));
  await markAttachmentUploaded(body.id);
  return result;
}

/**
 * Sorts a failed write into one to retry (the connection or the server may come back, or
 * the user may sign in again) and one that will never succeed. Retried errors get fixed
 * messages: the outbox gives up on any whose message mentions some 4xx status codes.
 */
function classifyWriteError(error: unknown, quiet: boolean): Error {
  // A protocol mismatch must never become a permanent rejection that discards local edits.
  if (error instanceof CompatibilityError) return new Error(error.message);
  // The server answers other requests, so this says neither that it is away nor that it refused.
  if (error instanceof UnansweredError) return new Error('No answer');
  if (error instanceof NonRetriableError) return reject(error.message, quiet);
  if (error instanceof z.ZodError) return reject('Invalid change', quiet);
  // A page in place of the answer, such as a firewall's or a sign-in's, though it says it went well.
  if (error instanceof BlockedError || error instanceof SyntaxError) return new BlockedError();
  if (error instanceof ApiError) {
    if (error.status === 401) {
      updateSyncStatus({ signedOut: true });
      return new Error('Waiting for sign-in');
    }
    if (error.status >= 500 || error.status === 408 || error.status === 429) {
      updateSyncStatus({ offline: true });
      return new Error('Server unavailable');
    }
    if (!error.refused) return new BlockedError();
    // Refused, so the server is there, and no later success of this write will say so.
    updateSyncStatus({ offline: false });
    // A 404 is an edit to a note or column deleted on another device before it arrived.
    if (error.status === 404) return reject('It was deleted on another device.', quiet);
    // A 413 is the server's limit on one request or on an account's attachment storage, or
    // an upload that is not the size it was announced as. The server says which.
    return reject(
      error.status === 413
        ? (serverReason(error.message) ?? 'It is too large for the server.')
        : 'The server turned it down.',
      quiet,
    );
  }
  // `fetch` rejects when the server cannot be reached.
  updateSyncStatus({ offline: true });
  return new Error('Server unreachable');
}

/** The reason in an API error's `{ error }` body, when it has one. */
function serverReason(body: string) {
  try {
    return z.object({ error: z.string().min(1) }).parse(JSON.parse(body)).error;
  } catch {
    return null;
  }
}

const NOT_SENT: ReturnType<typeof watchWritesSent> = { now: () => false, beforeBack: () => false };
/** Whether the outbox's last try has sent the change it is at, and had when the server was last back. */
let hasSent = NOT_SENT;

/** Has the outbox try once more after the try under way, if that fails and this `isNeeded` then. */
async function tryOnceMore(isNeeded = () => true) {
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to send before the wait is over.
  const sender = executor['executor'];
  const [trying] = queuedWrites(executor);
  // One that found the outbox gone has set no time for its next try either.
  await sender?.executeAll().catch(() => {});
  // The ones after it are first sent once it is through, to a server that is back.
  if (queuedWrites(executor)[0]?.id !== trying?.id || !isNeeded()) return;
  sender?.resetRetryDelays();
  await sender?.executeAll();
}

/** Calls off the request that the outbox waits for, and has it sent again. */
function giveUp(abort: () => void) {
  // One that is discarded would be dropped in place of its next try, though this one may get through.
  if (isSigningOut() || isDiscardNext()) return;
  // First, since it waits for the try that this ends. The outbox's own wait can be a minute long.
  tryOnceMore().catch(() => {});
  abort();
}

type QueuedWrite = { id: string; mutations: PendingMutation[]; metadata?: Record<string, unknown> };

/** Writes the user gave up on, which are dropped in place of their next try. */
const discarded = new Set<string>();
/** Writes that the server itself refused. */
const turnedDown = new Set<string>();

/** Of the write this page tried last, the rows whose change the server took in any of its tries. */
let tried = { id: '', accepted: new Set<string>() };

function noteAccepted({ id, metadata }: QueuedWrite, accepted: ReadonlySet<string>) {
  if (tried.id !== id) tried = { id, accepted: new Set() };
  for (const globalKey of accepted) tried.accepted.add(globalKey);
  // The outbox stores it again after this.
  if (discardOf({ metadata })) Object.assign(metadata ?? {}, { discarded: [...tried.accepted] });
}

/**
 * Shows the write that something in front of the server refuses, by what is left of it to send. The
 * ones after it wait, and only its next try can tell that it is through.
 */
function noteHeldUp(next: { id: string; left: PendingMutation[] } | null) {
  const described =
    next &&
    describeWrite(next.left, {
      note: (id) => notesCollection.get(id),
      isVaultNote: (id) => vaultNotesCollection.has(id),
    });
  const { blocked } = getSyncStatus();
  if (!next || !described) updateSyncStatus({ blocked: null });
  else if (
    blocked?.id !== next.id ||
    blocked.label !== described.label ||
    blocked.lost !== described.lost
  )
    updateSyncStatus({ blocked: { id: next.id, ...described } });
}

/** The rows that a write makes and that will not be, once it is discarded. */
const creationsOf = (mutations: readonly PendingMutation[], accepted: ReadonlySet<string>) =>
  mutations.filter(
    (mutation) =>
      mutation.type === 'insert' &&
      !accepted.has(mutation.globalKey) &&
      // The server can have a file's row without its bytes, and it does not copy such a file.
      (mutation.collection.id === attachmentsCollection.id || !serverHas(mutation)),
  );

/** Takes what was built on a discarded write out of those after it (`dropDependants`). */
async function discardDependants(
  { id, mutations }: { id: string; mutations: PendingMutation[] },
  accepted: ReadonlySet<string>,
) {
  const creations = creationsOf(mutations, accepted);
  const { dropped, emptied } = await dropDependants(executor, id, creations, withoutGone, madeAnew);
  // They count as discarded too, for whoever waits to hear how they went.
  for (const each of emptied) discarded.add(each);
  for (const { collection, type, key, modified } of [...mutations, ...dropped]) {
    // Its captures stay on the device, and would be queued again at the next start.
    if (collection.id === noteHistoryCollection.id)
      await markHistoryRejected(String(modified.latestCaptureId));
    // Only now: until it is dropped, the upload may still get through, and needs the file.
    if (collection.id === attachmentsCollection.id && type === 'insert')
      await forgetAttachmentBlob(String(key)).catch(() => {});
  }
}

const correctLater = (id: string, accepted: ReadonlySet<string>) =>
  dropRefused(executor, id, accepted).catch((problem) =>
    console.warn('The writes after a refused one could not be corrected.', problem),
  );

/**
 * Undoes a discarded write here, with what cannot be without it. It leaves the outbox after this.
 * Rejects when the notes of its files could not be stored without them: then it is tried again.
 */
async function dropDiscarded(transaction: QueuedWrite, justAccepted: ReadonlySet<string>) {
  const { id, mutations } = transaction;
  const accepted = new Set([
    ...justAccepted,
    ...(discardOf(transaction) ?? []),
    ...(tried.id === id ? tried.accepted : []),
  ]);
  // A page that has just opened knows what the server has only once the device's rows are in.
  await readFromDevice(mutations.map(({ collection }) => collection.id));
  const hasFiles = filesOf(id, accepted).length > 0;
  if (hasFiles)
    await readFromDevice([notesCollection.id, vaultNotesCollection.id, attachmentsCollection.id]);
  const files = filesOf(id, accepted).filter(({ keepsNote }) => keepsNote);
  if (files.length > 0) {
    // It builds on this module.
    const { removeFiles } = await import('./discardBlocked');
    removeFiles(files);
    // A page that closes after this one has left would not know of them.
    await waitForPendingWritesStored();
    if (files.some(({ file }) => attachmentsCollection.get(file.id)?.deletedAt === null))
      throw new Error('The files of a discarded change could not be taken out of their notes.');
  }
  await correctLater(id, accepted);
  await discardDependants(transaction, accepted).catch((problem) =>
    console.warn('What followed a discarded change could not be discarded.', problem),
  );
  noteHeldUp(null);
  settlePendingWrite(id);
  noteWriteDone();
}

/** Waits until the device's rows are in these collections. */
async function readFromDevice(collectionIds: readonly string[]) {
  await Promise.all(
    [...new Set(collectionIds)].map((id) => {
      writableOf(id).startSyncImmediate();
      return shapeLogs.of(id).hydrated.catch(() => {});
    }),
  );
}

/**
 * Drops a change that something in front of the server keeps refusing, and undoes it here, so that
 * the ones after it are sent: whatever its last try met, also offline, and on the next page if this
 * one closes first. One that gets through after all before then stays: `saved`. Rejects when the
 * device could not take it out of the outbox, or not note that it is discarded: then it stays.
 */
export async function discardBlockedWrite(id: string): Promise<'discarded' | 'saved'> {
  if (!executor.isOfflineEnabled) throw new Error('Another tab has the outbox.');
  // One that is asked for twice must not be taken back by the second.
  const discarding = discards.get(id) ?? discardQueued(id).finally(() => discards.delete(id));
  discards.set(id, discarding);
  await discarding;
  return !discarded.has(id) && !turnedDown.has(id) ? 'saved' : 'discarded';
}

/** The discards that are being made. */
const discards = new Map<string, Promise<void>>();

const queuedWrite = (id: string) => queuedWrites(executor).find((write) => write.id === id);

async function discardQueued(id: string) {
  if (isSettledWrite(id) || !queuedWrite(id)) return;
  try {
    // Only tried: it leaves once those after it are corrected, in case the page closes in between.
    await finished.rehearse(id, async () => {
      if (!isSettledWrite(id)) await storeMark(id, tried.id === id ? [...tried.accepted] : []);
    });
    if (isSettledWrite(id)) return;
    discarded.add(id);
    await dropNow(id);
    if (!isSettledWrite(id)) throw new Error('The change could not be taken out.');
  } catch (error) {
    if (isSettledWrite(id)) return;
    // It stays, as its user is told, also on the next page.
    discarded.delete(id);
    const write = queuedWrite(id);
    if (write && discardOf(write)) {
      delete write.metadata?.discarded;
      // A try that ended meanwhile can have stored it so.
      void finished.store([id]);
    }
    throw error;
  }
}

/** Stores with a queued write that it is discarded, and what the server has of it, or that it is not. */
async function storeMark(id: string, accepted: string[] | null) {
  const write = queuedWrite(id);
  if (!write) return;
  write.metadata ??= {};
  if (accepted) write.metadata.discarded = accepted;
  else delete write.metadata.discarded;
  await storeQueued(executor, new Set([id]));
}

/**
 * Drops a discarded write, once a try that is under way is over: that can still get it through. Does
 * not wait for what comes after it, which can take long to send.
 */
async function dropNow(id: string) {
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to send before the wait is over.
  const sender = executor['executor'];
  const send = async () => {
    await sender?.executeAll();
    if (isSettledWrite(id)) return;
    sender?.resetRetryDelays();
    await sender?.executeAll();
  };
  let stop = () => {};
  const settled = new Promise<void>((resolve) => {
    stop = subscribeToSyncStatus(() => {
      if (isSettledWrite(id)) resolve();
    });
  });
  try {
    await Promise.race([send(), settled]);
  } finally {
    stop();
  }
}

/** Whether the outbox has something to do without a connection. */
const isDiscardNext = () => discarded.has(queuedWrites(executor)[0]?.id ?? '') && !isSigningOut();

/** Whether the user gave up on the write with this transaction id, so its failure is no news. */
export const isDiscardedWrite = (id: string) => discarded.has(id);

/** A file whose upload goes with a discarded write, and whether its note stays. */
export type FileOfDiscarded = { file: Attachment; keepsNote: boolean };

/** The files that go with a queued write if it is discarded, copies of them included. */
function filesOf(id: string, accepted: ReadonlySet<string>): FileOfDiscarded[] {
  const queue = queuedWrites(executor);
  const place = queue.findIndex((queued) => queued.id === id);
  const [write, ...later] = queue.slice(Math.max(place, 0));
  if (place < 0 || !write) return [];
  const gone = creationsOf(write.mutations, accepted);
  const isGone = (collectionId: string, key: unknown) =>
    gone.some((creation) => creation.collection.id === collectionId && creation.key === key);
  for (const mutation of later.flatMap(({ mutations }) => mutations))
    if (mutation.type === 'insert' && withoutGone(mutation, isGone) === null) gone.push(mutation);
  return gone
    .filter(({ collection }) => collection.id === attachmentsCollection.id)
    .map(({ modified }) => {
      const file = attachmentSchema.parse(modified);
      const isNoteGone = [notesCollection, vaultNotesCollection].some((notes) =>
        isGone(notes.id, file.noteId),
      );
      return { file, keepsNote: !isNoteGone };
    });
}

function reject(reason: string, quiet: boolean) {
  if (!quiet) reportUnsaved(reason);
  return new NonRetriableError(reason);
}

function reportUnsaved(reason: string) {
  toast.error('A change could not be saved', { description: reason });
}

// Left by a tab that closed as it signed the account out. While it stands, nothing is noted of what
// the server takes or refuses, so it goes before the outbox is read and sent.
if (user && isCounted() && !(await isSigningOutNow(user.id)))
  await Promise.race([
    signOutSettled(user.id),
    // A sign-out can begin just then, which would keep the app from starting.
    new Promise((resolve) => setTimeout(resolve, LEFT_SIGN_OUT_MS)),
  ]);

/** Whether the outbox is trying a change, rather than waiting for its next try. */
// biome-ignore lint/complexity/useLiteralKeys: private, and the only way to learn of it.
const isTrying = () => Boolean(executor['executor']?.getRunningCount());

// What a try has sent as the server comes back may have left before that, and fail. A change whose own
// check found the server back has yet to leave, and needs no second try. Nor does the one that the
// detector starts, so this comes before it.
onServerBack(() => {
  if (isTrying() && hasSent.beforeBack()) tryOnceMore().catch(() => {});
});
const onlineDetector = createOnlineDetector();
// The same when the connection or the app comes back, which the outbox hears of only between tries. A
// try also asks whether the server is there, before its request and after a refusal. If it had yet to
// send that request, only one that then never left needs another try. This comes before the outbox
// listens, or it would take the try that a return starts for one under way.
onlineDetector.onConnection(() => {
  if (!onlineDetector.isConnected() || !isTrying()) return;
  const atReturn = hasSent;
  const hadLeft = atReturn.now();
  // Of a write with several requests, the one that fails can have left later than the one at the return.
  tryOnceMore(() => (hadLeft ? hasSent === atReturn : !hasSent.now())).catch(() => {});
});
/** What the server has taken could not be read, as in a tab that opens while the account signs out. */
let isTakenUnread = false;
// The account stays after all: what was held goes at once.
if (user)
  onSignOutMark(user.id, () => {
    if (isCounted()) return;
    onlineDetector.wakeOutbox();
    // That has the outbox read again, but only in the tab that has it.
    if (isTakenUnread && !executor.isOfflineEnabled) void restoreTaken();
  });

/**
 * The outbox: writes are stored on the device before they are sent, and sent in order,
 * retrying until the server has them. Only one tab per user keeps the outbox; the others
 * send their writes straight away and need a connection, until that tab closes and the next
 * in line takes the outbox over, or the first with something to write.
 */
const leader = OutboxLeader.isSupported()
  ? new OutboxLeader(`catch-outbox-${user?.id ?? ''}`)
  : undefined;
const executor = startOfflineExecutor({
  collections: writableCollections,
  mutationFns: { push: pushWrites },
  storage: outboxStorage,
  // Without Web Locks the executor falls back to electing a leader over a BroadcastChannel.
  leaderElection: leader,
  onlineDetector: {
    ...onlineDetector,
    isOnline: () => onlineDetector.isOnline() || isDiscardNext(),
  },
  // Called with the writes an earlier visit, or the tab that had the outbox before this one,
  // left in it. They show, and count as pending, until they sync.
  beforeRetry: (queued: OfflineTransaction[]) => {
    const kept = mergeQueuedWrites(queued, notesCollection.id);
    for (const write of kept) {
      addPendingWrite(write.id);
      // An earlier page closed before it left.
      if (discardOf(write)) discarded.add(write.id);
    }
    return kept;
  },
  onLeadershipChange: (isLeader) => {
    updateSyncStatus({ sharedTab: !isLeader });
    // The tab that has the outbox now finds out for itself.
    if (!isLeader) {
      noteHeldUp(null);
      finished.forget();
    } else for (const listener of outboxTakenOver) listener();
  },
});
/** A write that was slow to be decided on may show under ones that were queued since. */
const restoreTaken = () => {
  isTakenUnread = false;
  return (
    takenWrites
      .restore(() => void keepTaken(executor, takenWrites.shown()))
      // They stay for the next page. The app starts without them, as it does without its database.
      .catch((error) => {
        isTakenUnread = true;
        console.warn('What the server has taken could not be read.', error);
      })
  );
};
readOutboxFirst(executor, () => outboxStorage.open(), {
  restore: restoreTaken,
  shown: () => takenWrites.shown(),
});
keepTrying(executor, finished, isSigningOut);
// biome-ignore lint/complexity/useLiteralKeys: private, and the only way to learn that one is stored.
const persistWrite = executor['persistTransaction'].bind(executor);
// biome-ignore lint/complexity/useLiteralKeys: private, as above.
executor['persistTransaction'] = async (queued: OfflineTransaction) => {
  await persistWrite(queued);
  noteStored(queued.id);
};

const updateConnection = () => updateSyncStatus({ offline: !onlineDetector.isConnected() });
updateConnection();
window.addEventListener('offline', updateConnection);
// Not when it is only the server that is back: the device is offline until a change gets through.
onlineDetector.onConnection(() => {
  updateConnection();
  // Never each time a shape is answered: one that syncs must not hurry one that keeps failing.
  if (onlineDetector.isConnected()) tryAgainSoon();
});

// Restores the writes an earlier visit left in the outbox, so they show until they sync.
await executor.waitForInit();
// A tab without the outbox shows what the server has taken too, before anyone can edit the rows
// from before that.
if (!executor.isOfflineEnabled) await restoreTaken();

if (user) {
  // The device reads one thing at a time, and nearly every page needs these first.
  notesCollection.startSyncImmediate();
  // Controls must stay hydrated even before the viewer opens: queued captures await this shape. Not
  // before the page has what it waited for above.
  noteHistoryCollection.subscribeChanges(() => {}, { includeInitialState: true });
}

/**
 * Applies the changes `mutate` makes to the collections optimistically and queues them for
 * the server. The returned transaction's `isPersisted.promise` settles once the server has
 * them, which offline can be much later.
 */
export function write(mutate: () => void): Transaction {
  const contentKeys: Record<string, string> = {};
  const readingKeys: Record<string, string> = {};
  const places: Record<string, LogPosition> = {};
  const metadata = { originId: historyOriginId, contentKeys, readingKeys, places };
  // Whether it goes without the outbox, which another tab has. This one may have taken it over by the
  // time that fails.
  let direct = false;
  const offline = createWrite(
    executor,
    leader,
    pushWrites,
    {
      mutationFnName: 'push',
      autoCommit: false,
      // Ordered within a millisecond, unlike the outbox's own times (see `mergeQueuedWrites`).
      idempotencyKey: uuidv7(),
      metadata,
    },
    () => {
      direct = getSyncStatus().sharedTab;
    },
  );
  const transaction = offline.mutate(mutate);
  untried.add(transaction.id);
  for (const mutation of transaction.mutations) {
    const { position } = shapeLogs.of(mutation.collection.id);
    if (position) places[mutation.collection.id] = position;
    if (
      mutation.collection.id !== vaultNotesCollection.id ||
      typeof mutation.modified.data !== 'string'
    )
      continue;
    const keys = takeHistoryContentKey(mutation.modified.data);
    if (!keys) continue;
    contentKeys[String(mutation.key)] = keys.contentKey;
    readingKeys[String(mutation.key)] = keys.readingKey;
  }
  addPendingWrite(transaction.id);
  // One made while others wait for a sign-out to settle has to go after them.
  if (!isCounted() && !outboxStorage.isWaiting()) unstored.add(transaction.id);
  const settle = () => {
    noteStored(transaction.id);
    settlePendingWrite(transaction.id);
  };
  offline.commit().then(settle, (error: unknown) => {
    settle();
    // `pushWrites` reports the changes the server refused. Anything else failed on the
    // device: in a tab without the outbox, a write that could not be sent straight away.
    if (!(error instanceof NonRetriableError)) {
      reportUnsaved(
        !direct
          ? 'It could not be stored on this device.'
          : error instanceof BlockedError
            ? 'Something between this device and your server refused it.'
            : 'Catch is open in another tab, and only that tab can save changes offline.',
      );
    }
  });
  return transaction;
}

/** Captures must survive a reload or popup closing before confirming success. */
export async function waitForWriteStored(transaction: Transaction): Promise<void> {
  await waitForQueuedWrite(transaction.id, transaction.isPersisted.promise);
}

/** The ids of the writes in the outbox. One that cannot be read vouches for none of them. */
const storedWriteIds = async () =>
  new Set((await executor.peekOutbox().catch(() => [])).map((queued) => queued.id));

/** How long a new write may take to be stored: the outbox holds it while the account signs out. */
const storeDeadline = () => Date.now() + 10_000 + (isCounted() ? SIGN_OUT_WAIT_MS : 0);

/** A reload must wait for in-flight writes to reach durable storage or the server. */
export async function waitForPendingWritesStored(): Promise<void> {
  const deadline = storeDeadline();
  while (getPendingWriteIds().length) {
    const queued = await storedWriteIds();
    if (getPendingWriteIds().every((id) => queued.has(id))) return;
    if (Date.now() >= deadline) {
      throw new Error('Changes are still being saved. Wait a moment and try reloading again.');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function waitForQueuedWrite(id: string, completion: Promise<unknown>): Promise<void> {
  let finished = false;
  const persisted = completion.finally(() => {
    finished = true;
  });
  const queued = (async () => {
    const deadline = storeDeadline();
    while (!finished && Date.now() < deadline) {
      if (takenWrites.hasTaken(id) || (await storedWriteIds()).has(id)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!finished)
      throw new Error('Could not save on this device. Close other Catch windows and try again.');
    return persisted;
  })();
  await Promise.race([persisted, queued]);
}

/** Hydrate device rows without waiting for Electric's first online snapshot. */
export async function loadShareCollections() {
  await hydrateLocalCollections([
    notesCollection,
    attachmentsCollection,
    boardColumnsCollection,
    tagsCollection,
    noteTagsCollection,
  ]);
}

async function hydrateLocalCollections(
  collections: readonly { id: string; startSyncImmediate(): void }[],
) {
  await Promise.all(
    collections.map(async (collection) => {
      collection.startSyncImmediate();
      // Electric is eager, so collection._sync.loadSubset is a no-op. The persistence
      // wrapper's loader waits for cached rows without waiting for an online snapshot.
      const hydrate = localHydrators.get(collection.id);
      if (!hydrate) throw new Error('Could not load stored notes. Try again.');
      await hydrate();
    }),
  );
}

/** Keeps what this page has queued after a sign-out that was cut short, and sends it on. */
export async function resumeOutbox() {
  await storeQueue(executor);
  // A try that found the outbox gone has set no time for the next.
  onlineDetector.wakeOutbox();
}

/**
 * Signs out of this device: forgets writes that have not synced and deletes the device's
 * copy of the user's data. Stops once the sign-out no longer `goesOn`. The page must reload
 * afterwards.
 */
export async function clearLocalData(goesOn: GoesOn) {
  const steps = [
    () => finished.forget(),
    // One that cannot be read is still deleted below.
    () => executor.clearOutbox().catch(() => {}),
    () => executor.dispose(),
    clearAttachmentFiles,
    () => user && clearIncomingShares(user.id),
    () => user && forgetVault(user.id),
    () => user && deleteHistoryStorage(user.id),
  ];
  for (const step of steps) {
    if (!(await goesOn())) return;
    await step();
  }
  if (!(await goesOn())) return;
  try {
    await database?.destroy(goesOn);
  } finally {
    // Closing the database can take a while. The outbox by now may be the one of a new session.
    if (user && (await goesOn())) deleteOutbox(user.id);
  }
}

/**
 * Keeps the user's notes synced while the calling page is open, for pages that change notes
 * without showing them: an import has to know which notes are here and where they end.
 * Returns whether the notes have synced with the server, which offline they never do.
 */
export function useSyncedNotes() {
  const [synced, setSynced] = useState(() => notesCollection.isReady());
  useEffect(() => {
    // A subscriber also keeps the collection from being cleaned up while the page is open.
    const subscription = notesCollection.subscribeChanges(() => {});
    const stopWaiting = notesCollection.onFirstReady(() => setSynced(true));
    return () => {
      stopWaiting();
      subscription.unsubscribe();
    };
  }, []);
  return synced;
}

/** Notes available on this device, including local writes, for capture duplicate checks. */
export function useCaptureNotes() {
  const { data = [] } = useLiveQuery({ query: (q) => q.from({ note: notesCollection }) });
  return data;
}

export function useSyncedAttachments() {
  const [synced, setSynced] = useState(() => attachmentsCollection.isReady());
  useEffect(() => {
    const subscription = attachmentsCollection.subscribeChanges(() => {});
    const stopWaiting = attachmentsCollection.onFirstReady(() => setSynced(true));
    return () => {
      stopWaiting();
      subscription.unsubscribe();
    };
  }, []);
  return synced;
}

let noteCollectionsStarted = false;

/**
 * Starts the collections that nothing reads until a note opens: its files, and the Deck's
 * columns in its dock. Left to the first note, they read the device's database and open
 * their streams while that note grows out of its card, which costs the transition frames.
 */
export function startNoteCollections() {
  if (noteCollectionsStarted) return;
  noteCollectionsStarted = true;
  // Kept for the session: a collection nobody subscribes to is cleaned up and starts over.
  attachmentsCollection.subscribeChanges(() => {});
  boardColumnsCollection.subscribeChanges(() => {});
}

/** The signed-in user's Deck columns, unordered. */
export function useBoardColumns() {
  const { data = [] } = useLiveQuery((q) => q.from({ column: boardColumnsCollection }));
  return data;
}

// Every card on a page reads previews, so they share one subscription instead of a live
// query each.
let previewsByUrl: ReadonlyMap<string, LinkPreview> = new Map();
const previewListeners = new Set<() => void>();
let previewsSubscribed = false;

function subscribeToPreviews(listener: () => void) {
  previewListeners.add(listener);
  if (previewsSubscribed) return () => previewListeners.delete(listener);
  previewsSubscribed = true;
  // Kept for the session, like the collection's own sync.
  linkPreviewsCollection.subscribeChanges(
    () => {
      previewsByUrl = new Map(
        [...linkPreviewsCollection.values()].map((preview) => [preview.url, preview]),
      );
      for (const notify of previewListeners) notify();
    },
    { includeInitialState: true },
  );
  return () => previewListeners.delete(listener);
}

/** The user's link previews by URL. */
export function useLinkPreviews(): ReadonlyMap<string, LinkPreview> {
  return useSyncExternalStore(subscribeToPreviews, () => previewsByUrl);
}

// As with previews: every card reads its note's reminder.
let remindersByNote: ReadonlyMap<string, Reminder> = new Map();
const reminderListeners = new Set<() => void>();
let remindersSubscribed = false;

function subscribeToReminders(listener: () => void) {
  reminderListeners.add(listener);
  if (remindersSubscribed) return () => reminderListeners.delete(listener);
  remindersSubscribed = true;
  remindersCollection.subscribeChanges(
    () => {
      remindersByNote = new Map(
        [...remindersCollection.values()].map((reminder) => [reminder.noteId, reminder]),
      );
      for (const notify of reminderListeners) notify();
    },
    { includeInitialState: true },
  );
  return () => reminderListeners.delete(listener);
}

/** No reminders is only known once the reminders have synced: they trail the notes. */
export function useRemindersReady() {
  const [ready, setReady] = useState(() => remindersCollection.isReady());
  useEffect(() => remindersCollection.onFirstReady(() => setReady(true)), []);
  return ready;
}

/** The user's reminders by note id. */
export function useReminders(): ReadonlyMap<string, Reminder> {
  return useSyncExternalStore(subscribeToReminders, () => remindersByNote);
}

/**
 * What the Android app should ring (ADR 0018), told again whenever a reminder or a note
 * changes: a notification shows its note's words as they are now.
 */
export function watchReminderAlarms(listener: (alarms: ReminderAlarm[]) => void) {
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const tell = () => {
    scheduled = undefined;
    listener(
      [...remindersCollection.values()].flatMap((reminder) => {
        const note = notesCollection.get(reminder.noteId);
        // A vault note's alarm cannot say what the note does: the phone shows it locked.
        if (!note && vaultNotesCollection.has(reminder.noteId)) {
          return reminderAlarm(reminder, VAULT_REMINDER_TEXT) ?? [];
        }
        if (!note || note.deletedAt) return [];
        return reminderAlarm(reminder, blocksToPlainText(note.content)) ?? [];
      }),
    );
  };
  // Typing in a note changes it on every key; the phone need only hear once it settles.
  const changed = () => {
    if (scheduled === undefined) scheduled = setTimeout(tell, 500);
  };
  const reminders = remindersCollection.subscribeChanges(changed, { includeInitialState: true });
  const notes = notesCollection.subscribeChanges(changed);
  return () => {
    clearTimeout(scheduled);
    reminders.unsubscribe();
    notes.unsubscribe();
  };
}

/**
 * What a note's reminder is snoozed until: null for not snoozed, undefined for no reminder
 * (or none loaded yet).
 */
export const reminderSnooze = (noteId: string) => remindersCollection.get(noteId)?.snoozedUntil;

let attachmentRows: readonly Attachment[] = [];
const attachmentListeners = new Set<() => void>();
let attachmentsSubscribed = false;
function subscribeAttachments(listener: () => void) {
  attachmentListeners.add(listener);
  if (!attachmentsSubscribed) {
    attachmentsSubscribed = true;
    // A shared note's files come with the note, and are shown by the views that show the
    // user's own.
    const update = () => {
      attachmentRows = [
        ...attachmentsCollection.values(),
        ...[...sharedNotesCollection.values()].flatMap(sharedAttachments),
      ];
      for (const notify of attachmentListeners) notify();
      refreshAttachmentUrls();
    };
    attachmentsCollection.subscribeChanges(update, { includeInitialState: true });
    sharedNotesCollection.subscribeChanges(update, { includeInitialState: true });
  }
  return () => {
    attachmentListeners.delete(listener);
  };
}
export function useAttachments(): readonly Attachment[] {
  return useSyncExternalStore(subscribeAttachments, () => attachmentRows);
}

let tagRows: readonly Tag[] = [];
const tagListeners = new Set<() => void>();
let tagSubscribed = false;
function subscribeTags(listener: () => void) {
  tagListeners.add(listener);
  if (!tagSubscribed) {
    tagSubscribed = true;
    tagsCollection.subscribeChanges(
      () => {
        tagRows = [...tagsCollection.values()];
        for (const notify of tagListeners) notify();
      },
      { includeInitialState: true },
    );
  }
  return () => {
    tagListeners.delete(listener);
  };
}
export function useTags(): readonly Tag[] {
  return useSyncExternalStore(subscribeTags, () => tagRows);
}

let assignmentRows: ReadonlyMap<string, NoteTags> = new Map();
let syncedAssignments: ReadonlyMap<string, NoteTags> = new Map();
let vaultAssignments: ReadonlyMap<string, NoteTags> = new Map();
const assignmentListeners = new Set<() => void>();
let assignmentsSubscribed = false;
function subscribeNoteTags(listener: () => void) {
  assignmentListeners.add(listener);
  if (!assignmentsSubscribed) {
    assignmentsSubscribed = true;
    noteTagsCollection.subscribeChanges(
      () => {
        syncedAssignments = new Map([...noteTagsCollection.values()].map((row) => [row.id, row]));
        assignmentRows = new Map([...syncedAssignments, ...vaultAssignments]);
        for (const notify of assignmentListeners) notify();
      },
      { includeInitialState: true },
    );
  }
  return () => {
    assignmentListeners.delete(listener);
  };
}
export function useNoteTagAssignments(): ReadonlyMap<string, NoteTags> {
  return useSyncExternalStore(subscribeNoteTags, () => assignmentRows);
}

/**
 * The tags of the unlocked vault's notes, which are sealed inside each note rather than
 * kept in a collection (ADR 0020). They read as assignments like any other note's.
 */
export function publishVaultAssignments(rows: ReadonlyMap<string, NoteTags>) {
  if (rows.size === 0 && vaultAssignments.size === 0) return;
  vaultAssignments = rows;
  assignmentRows = new Map([...syncedAssignments, ...vaultAssignments]);
  for (const notify of assignmentListeners) notify();
}

/** An empty cached relationship is meaningful only after its first snapshot online. */
export function useTagReadiness() {
  const [tagsReady, setTagsReady] = useState(() => tagsCollection.isReady());
  const [assignmentsReady, setAssignmentsReady] = useState(() => noteTagsCollection.isReady());
  useEffect(() => {
    const tags = tagsCollection.subscribeChanges(() => {});
    const assignments = noteTagsCollection.subscribeChanges(() => {});
    const stopTags = tagsCollection.onFirstReady(() => setTagsReady(true));
    const stopAssignments = noteTagsCollection.onFirstReady(() => setAssignmentsReady(true));
    return () => {
      stopTags();
      stopAssignments();
      tags.unsubscribe();
      assignments.unsubscribe();
    };
  }, []);
  return {
    awaitingTags: useAwaitingSync(!tagsReady, 0),
    awaitingAssignments: useAwaitingSync(!assignmentsReady, 0),
  };
}

// As with previews: every card asks whether its note is shared.
let sharesByNote: ReadonlyMap<string, NoteShare> = new Map();
const shareListeners = new Set<() => void>();
let sharesSubscribed = false;
function subscribeToShares(listener: () => void) {
  shareListeners.add(listener);
  if (!sharesSubscribed) {
    sharesSubscribed = true;
    noteSharesCollection.subscribeChanges(
      () => {
        sharesByNote = new Map(
          [...noteSharesCollection.values()].map((share) => [share.noteId, share]),
        );
        for (const notify of shareListeners) notify();
      },
      { includeInitialState: true },
    );
  }
  return () => {
    shareListeners.delete(listener);
  };
}

/** The links to the user's own shared notes, by note id. */
export function useNoteShares(): ReadonlyMap<string, NoteShare> {
  return useSyncExternalStore(subscribeToShares, () => sharesByNote);
}

const sharedNotesView = createSharedNotesView(
  () => sharedNotesCollection.values(),
  (update) => {
    sharedNotesCollection.subscribeChanges(update, { includeInitialState: true });
  },
);

/**
 * Other people's notes in the user's gallery (ADR 0021), shaped like the user's own so the
 * same pages and cards show them. `isSharedNote` tells them apart.
 */
export function useSharedNotes() {
  return useSyncExternalStore(sharedNotesView.subscribe, sharedNotesView.getSnapshot);
}

/** Whether the shared notes have synced: until then, one that is not here may yet arrive. */
export function useSharedNotesReady() {
  const [ready, setReady] = useState(() => sharedNotesCollection.isReady());
  useEffect(() => sharedNotesCollection.onFirstReady(() => setReady(true)), []);
  return ready;
}

/** Subscribe only after local hydration, including offline; never export the vault view. */
export function watchWidgetSnapshot(
  listener: (snapshot: WidgetSnapshot, images: Map<string, WidgetImageSource>) => void,
) {
  let stopped = false;
  let hydrated = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (!hydrated || stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped && user)
        listener(
          widgetSnapshot(
            user.id,
            [...notesCollection.values()],
            [...tagsCollection.values()],
            [...noteTagsCollection.values()],
            [...boardColumnsCollection.values()],
          ),
          widgetImageSources(
            user.id,
            [...notesCollection.values()],
            [...attachmentsCollection.values()],
            [...linkPreviewsCollection.values()],
            localStorage.getItem('catch-link-previews') !== 'false',
          ),
        );
    }, 250);
  };
  const subscriptions = [
    notesCollection,
    tagsCollection,
    noteTagsCollection,
    boardColumnsCollection,
    attachmentsCollection,
    linkPreviewsCollection,
  ].map((collection) => collection.subscribeChanges(changed));
  const stops = [watchAttachmentFiles(changed), watchPreferences(changed)];
  void hydrateLocalCollections([
    notesCollection,
    tagsCollection,
    noteTagsCollection,
    boardColumnsCollection,
    attachmentsCollection,
    linkPreviewsCollection,
  ])
    .then(() => {
      hydrated = true;
      changed();
    })
    .catch((error: unknown) => console.error('Widget notes could not be loaded', error));
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const subscription of subscriptions) subscription.unsubscribe();
    for (const stop of stops) stop();
  };
}

function historyErrorCode(error: unknown) {
  if (!(error instanceof ApiError)) return null;
  try {
    return z.object({ code: z.string() }).parse(JSON.parse(error.message)).code;
  } catch {
    return null;
  }
}
/**
 * The version the server has with this one's content. One it kept from a sealed note is known by
 * its ciphertext instead, so there how it reads has to do. Without one, whether the server can have
 * had it and let it go since: it keeps the newest versions only.
 */
async function lookUpContentOf(
  capture: HistoryCapture,
): Promise<{ known: HistoryVersion | null; mayHaveExpired: boolean }> {
  let cursor: number | undefined;
  let oldest: HistoryVersion | undefined;
  do {
    const answer = historyListSchema.safeParse(await api.history(capture.noteId, cursor));
    // A sign-in page or a gateway answered in the server's place.
    if (!answer.success) throw new BlockedError();
    const list = answer.data;
    if (list.summary.epoch !== capture.epoch) return { known: null, mayHaveExpired: false };
    const same = list.versions.find(
      (version) =>
        version.contentKey === capture.contentKey ||
        (version.representation === 'vault-note' &&
          version.readingKey !== null &&
          version.readingKey === capture.readingKey),
    );
    if (same) return { known: same, mayHaveExpired: false };
    oldest = list.versions.at(-1) ?? oldest;
    cursor = list.nextCursor ?? undefined;
  } while (cursor);
  const mayHaveExpired = !!oldest && oldest.sequence > 1 && capture.capturedAt < oldest.receivedAt;
  return { known: null, mayHaveExpired };
}
/**
 * Sends a version after the ones its tab made of the note before it. The server passes over one that
 * comes after a newer one of the same tab, and a tab without the outbox leaves those that it could
 * not send to the tab that has it. One that the server, or something in front of it, turns down does
 * not hold up the others: it stays on the device, and is still saved if it gets through later.
 */
async function sendHistoryCapture(id: string): Promise<TxidResponse> {
  const record = await getHistoryRecord(id);
  if (!isUnsent(record)) return { txid: null };
  const { originId } = record.capture;
  const earlier = (await historyRecordsForNote(record.noteId))
    .filter(isUnsent)
    .filter((other) => other.capture.originId === originId && other.id < id)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const other of earlier)
    try {
      await uploadHistoryCapture(other, true);
    } catch (error) {
      if (error instanceof ChangeHeldError) throw error;
      const classified = classifyWriteError(error, true);
      // Behind a hotel's sign-in page none gets through, and they are to go in order after it.
      const isTurnedDown =
        classified instanceof NonRetriableError ||
        (classified instanceof BlockedError && (await isServerThere()));
      if (!isTurnedDown) throw error;
    }
  return uploadHistoryCapture(record, record.recovered);
}
type UnsentHistory = StoredHistory & { capture: HistoryCapture };
const isUnsent = (record: StoredHistory | null): record is UnsentHistory =>
  !!record?.capture && record.pending && !record.rejected;

/** `isLate` for one that is sent well after it was made. */
async function uploadHistoryCapture(record: UnsentHistory, isLate = false): Promise<TxidResponse> {
  const { id, noteId, fallback } = record;
  let { capture } = record;
  const post = async (originId: string) => {
    try {
      return ownAnswer(await api.captureHistory(noteId, { ...capture, originId }));
    } catch (error) {
      if (historyErrorCode(error) !== 'HISTORY_PARENT_MISSING' || !fallback) throw error;
      capture = fallback;
      await storeHistoryRecord({ ...record, capture });
      return ownAnswer(await api.captureHistory(noteId, { ...capture, originId }));
    }
  };
  const asKnown = (known: HistoryVersion) => ({ txid: null, versionId: known.id, version: known });
  try {
    // Sent this late, a text the server already has would be listed again, as the newest.
    const known = isLate ? (await lookUpContentOf(capture)).known : null;
    let result = historyCaptureResultSchema.parse(
      known ? asKnown(known) : await post(capture.originId),
    );
    if (!result.version) {
      // The server has it from an earlier try, or passed over it for a newer one of the same tab. It
      // does not say which. Under an origin of its own, there is no newer one, and it is saved once.
      const { known: saved, mayHaveExpired } = await lookUpContentOf(capture);
      if (saved) result = asKnown(saved);
      // One that expired must not come back as the newest. The list still shows this device's own.
      else if (!mayHaveExpired) result = historyCaptureResultSchema.parse(await post(id));
    }
    const { version } = result;
    if (version && version.id !== id) {
      const archive = historyArchiveSchema.parse(await api.historyVersion(noteId, version.id));
      for (const each of archive.versions) await cacheHistoryVersion(each);
    }
    if (version) for (const listener of historyUploaded) listener(noteId, id, version);
    await markHistoryUploaded(id, version);
    return { txid: result.txid };
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.refused &&
      (error.status === 404 || error.status === 409 || error.status === 413)
    ) {
      await markHistoryRejected(id);
      toast.error('A local version could not be added to history', {
        description: 'It is still available on this device to save as a new note.',
      });
      return { txid: null };
    }
    throw error;
  }
}
/** A restore waits for this note's queued edits, not unrelated uploads. */
export async function waitForNoteWritesSynced(noteId: string) {
  await waitForPendingWritesStored();
  const deadline = Date.now() + 15_000;
  while (
    takenWrites.isWaiting(noteId) ||
    (await executor.peekOutbox()).some(
      (tx) =>
        !finished.has(tx.id) && tx.mutations.some((mutation) => String(mutation.key) === noteId),
    )
  ) {
    if (!onlineDetector.isConnected()) throw new Error('Connect to restore the original note.');
    if (Date.now() >= deadline)
      throw new Error('This note is still syncing. Try again in a moment.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
export async function queuedHistoryCaptureIds() {
  return new Set(
    (await executor.peekOutbox()).flatMap((tx) =>
      tx.mutations
        .filter((mutation) => mutation.collection.id === noteHistoryCollection.id)
        .map((mutation) => String(mutation.modified.latestCaptureId)),
    ),
  );
}
// Import after collection initialization so recovery can queue durable history jobs.
if (user)
  void import('./noteHistory')
    .then((history) => history.startHistory())
    .catch(() => toast.error('History could not start on this device.'));
