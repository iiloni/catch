import {
  HISTORY_FORMAT,
  type HistoryCapture,
  type HistoryVersion,
  historyCaptureSchema,
} from '@catch/shared';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import {
  allHistoryRecords,
  cacheHistoryVersion,
  deleteHistoryStorage,
  forgetClearedHistory,
  historyDrafts,
  markHistoryRecovered,
  markHistoryRejected,
  markHistoryUploaded,
  stageFrozenHistory,
  storeHistoryDraft,
} from './historyStorage';

vi.mock('./auth', () => ({ getSignedInUser: () => ({ id: 'history-storage-test' }) }));
const noteId = '0199a0a0-0000-7000-8000-000000000001';
const parent: HistoryVersion & { data: string; format: 1 } = {
  id: '0199a0a0-0000-7000-8000-000000000002',
  noteId,
  epoch: noteId,
  sequence: 1,
  capturedAt: new Date(0),
  receivedAt: new Date(0),
  reason: 'baseline',
  representation: 'snapshot',
  parentId: null,
  depth: 0,
  contentKey: 'a'.repeat(64),
  payloadKey: 'b'.repeat(64),
  readingKey: null,
  format: HISTORY_FORMAT,
  data: 'YWJj',
};
const capture: HistoryCapture = historyCaptureSchema.parse({
  ...parent,
  id: '0199a0a0-0000-7000-8000-000000000003',
  kind: 'note',
  originId: noteId,
  sourceKey: null,
  parentId: parent.id,
  representation: 'delta',
  depth: 1,
});
afterEach(async () => {
  await deleteHistoryStorage('history-storage-test');
  vi.unstubAllGlobals();
});
it('clears downloaded versions while preserving an unsynced version and its independent recovery snapshot', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  await cacheHistoryVersion(parent);
  const fallback = {
    ...capture,
    representation: 'snapshot' as const,
    depth: 0,
    parentId: null,
    data: 'ZGVm',
  };
  await stageFrozenHistory(capture, fallback);
  await markHistoryRejected(capture.id);
  await forgetClearedHistory(noteId, noteId);
  expect(await allHistoryRecords()).toEqual([
    expect.objectContaining({ id: capture.id, rejected: true, fallback }),
  ]);
});
it('removes a signed-out account’s history database', async () => {
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  await cacheHistoryVersion(parent);
  await deleteHistoryStorage('history-storage-test');
  expect(await factory.databases()).toEqual([]);
});

it('leaves the draft an open page has put in the place of a recovered one', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const left = { ...capture, representation: 'snapshot' as const, depth: 0, parentId: null };
  const newer = { ...left, id: '0199a0a0-0000-7000-8000-000000000004' };
  await storeHistoryDraft(newer);
  await stageFrozenHistory(left, left, true);
  expect((await historyDrafts()).map(({ id }) => id)).toEqual([newer.id]);
  await stageFrozenHistory(newer, newer, true);
  expect(await historyDrafts()).toEqual([]);
  expect((await allHistoryRecords()).every(({ recovered }) => recovered)).toBe(true);
});

it('marks a version left by a closed page only while it is still to be sent', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  await stageFrozenHistory(capture, capture);
  expect(await markHistoryRecovered(capture.id)).toBe(true);
  expect(await allHistoryRecords()).toMatchObject([{ pending: true, recovered: true }]);
  await markHistoryUploaded(capture.id);
  expect(await markHistoryRecovered(capture.id)).toBe(false);
  expect(await allHistoryRecords()).toMatchObject([{ pending: false }]);
});
