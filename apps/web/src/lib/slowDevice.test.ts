// A measurement, not a test: it always passes. It opens a page on a database that answers one
// statement at a time, each taking a set time, and prints when the page opens, when its rows come,
// how long old text could be edited, and how many collections gave up and took all from the server.
//
//   ./scripts/dev.sh test > /tmp/out.txt 2>&1; grep PROBE /tmp/out.txt
//
// It runs the app's real adapters for twelve collections on SQLite in memory. The rest is copied
// from how a page starts: the order of its reads, and the wait of `TakenWrites.restore` for a change
// to a note the server has taken, at most LOOK_MS. Change that copy along with the app. The times
// are for comparing versions; they are not those of a real device.

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { it, vi } from 'vitest';
import { openLocalDatabase } from './localStore';
import { LOOK_MS } from './takenWrites';

const mocks = vi.hoisted(() => ({ open: vi.fn(), online: true }));
vi.mock('./compatibility', () => ({
  checkCompatibility: async () => {
    if (!mocks.online) throw new Error('Offline');
  },
}));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));
const OTHERS = [
  'board-columns',
  'link-previews',
  'attachments',
  'tags',
  'note-tags',
  'reminders',
  'note-shares',
  'shared-notes',
  'vault',
  'vault-notes',
];
const ALL = ['note-history', 'notes', ...OTHERS];

async function run(ms: number, online: boolean) {
  mocks.online = online;
  const sqlite = new DatabaseSync(':memory:');
  let delay = 0;
  let statements = 0;
  let line: Promise<unknown> = Promise.resolve();
  mocks.open.mockImplementation(async () => ({
    execute: (sql: string, params: readonly unknown[] = []) => {
      const turn = line.then(async () => {
        statements++;
        if (delay) await new Promise((r) => setTimeout(r, delay));
        try {
          return sqlite.prepare(sql).all(...(params as SQLInputValue[]));
        } catch (error) {
          throw new Error(String(error));
        }
      });
      line = turn.catch(() => {});
      return turn;
    },
    close: () => {},
  }));
  const held = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    onLine: true,
    storage: { getDirectory: async () => ({ keys: async function* () {} }) },
    locks: {
      request: (name: string, options: unknown, callback?: () => Promise<unknown>) => {
        const go = (callback ?? options) as () => Promise<unknown>;
        if (!name.endsWith(':save')) return go();
        const turn = (held.get(name) ?? Promise.resolve()).then(go, go);
        held.set(name, turn);
        return turn;
      },
    },
  });
  const gaveUp: string[] = [];
  vi.spyOn(console, 'warn').mockImplementation(
    (m, e) => void gaveUp.push(`${m} ${e instanceof Error ? e.stack?.slice(0, 700) : e}`),
  );
  const page = async () => {
    const local = await openLocalDatabase('probe');
    const resolve = local?.persistence.resolvePersistenceForCollection;
    if (!local || !resolve) throw new Error('no database');
    const adapters = Object.fromEntries(
      ALL.map((id) => [
        id,
        resolve({ collectionId: id, mode: 'sync-present', schemaVersion: 1 }).adapter,
      ]),
    );
    return { local, adapters };
  };
  const first = await page();
  for (const id of ALL) {
    await first.adapters[id]?.getStreamPosition?.(id);
    await first.adapters[id]?.applyCommittedTx(id, {
      txId: id,
      term: 1,
      seq: 1,
      rowVersion: 1,
      truncate: true,
      mutations: [{ type: 'insert', key: 'a', value: { id: 'a' } }],
      collectionMetadataMutations: [
        {
          type: 'set',
          key: 'electric:resume',
          value: { kind: 'resume', handle: 'log', offset: '10_0', shapeId: 's', updatedAt: 0 },
        },
      ],
    });
  }
  const setupWarnings = gaveUp.splice(0);
  if (setupWarnings.length) throw new Error(`PROBE seed ${setupWarnings[0]}`);
  const next = await page();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  delay = ms;
  statements = 0;
  const t0 = performance.now();
  const now = () => Math.round(performance.now() - t0);
  const rowsAt: Record<string, number> = {};
  /** What a collection reads as it starts. */
  const start = async (id: string) => {
    const adapter = next.adapters[id];
    await adapter?.getStreamPosition?.(id);
    await adapter?.loadCollectionMetadata?.(id);
    const rows = await adapter?.loadSubset(id, {});
    rowsAt[id] = rows?.length ? now() : -1;
  };
  let placeAt = -1;
  // The app: note-history and the taken write's collection first, the rest once the page opens.
  void start('note-history');
  const decided = start('notes')
    .then(() => next.local.rows.savedPosition('notes'))
    .then(
      () => {
        placeAt = now();
      },
      () => {
        placeAt = -2;
      },
    );
  let opens = -1;
  void Promise.race([decided, new Promise((r) => setTimeout(r, LOOK_MS))]).then(() => {
    opens = now();
    for (const id of OTHERS) void start(id);
  });
  for (let t = 0; t < 200_000; t += 100) await vi.advanceTimersByTimeAsync(100);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  const from = Math.max(opens, rowsAt.notes ?? 0);
  return {
    ms,
    online,
    statements,
    opens,
    notesRows: rowsAt.notes,
    takenShown: placeAt,
    oldRowsEditableFor: placeAt > from ? placeAt - from : 0,
    gaveUp: gaveUp.filter((w) => w.startsWith('This page takes')).length,
    lastRows: Math.max(...Object.values(rowsAt)),
    setupWarnings: setupWarnings.length,
  };
}

it('probe', { timeout: 60_000 }, async () => {
  for (const online of [true, false])
    for (const ms of [20, 100, 200, 300, 500, 1000, 2000])
      console.log('PROBE', JSON.stringify(await run(ms, online)));
});
