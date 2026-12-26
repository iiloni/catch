import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, seedNotes, signUp, waitForSyncedRow } from './helpers';

/** Opens the test's database in this tab, with the library the app keeps its rows in. */
const openDatabase = (page: Page) =>
  page.evaluate(async () => {
    const { openBrowserWASQLiteOPFSDatabase } = await import(
      /* @vite-ignore */ '/@id/@tanstack/browser-db-sqlite-persistence'
    );
    Object.assign(window, {
      database: await openBrowserWASQLiteOPFSDatabase({ databaseName: 'shared-test.sqlite' }),
    });
  });

const run = (page: Page, sql: string) =>
  page.evaluate(
    (sql) =>
      (
        window as unknown as { database: { execute: (sql: string) => Promise<unknown[]> } }
      ).database.execute(sql),
    sql,
  );

async function openTab(page: Page) {
  const tab = await page.context().newPage();
  await tab.goto('/login');
  await openDatabase(tab);
  return tab;
}

/** Every transaction raises `n` in all rows, so rows that differ are from a half-finished one. */
const raiseAll = 'UPDATE t SET n = n + 1, filler = hex(randomblob(400))';
const values = (page: Page) => run(page, 'SELECT DISTINCT n FROM t');

for (const end of ['closes', 'reloads'] as const)
  test(`a tab that ${end} halfway through a save leaves the others a whole database`, async ({
    page,
    context,
    isMobile,
  }) => {
    test.skip(isMobile, 'The database does not depend on the layout.');
    // Pages go to the disk one at a time. Hold the saving tab between two of them, as a slow disk
    // does, so that it ends there every time.
    await context.route(/opfs-worker/, async (route) => {
      const response = await route.fetch();
      if (!response.headers()['content-type']?.includes('javascript'))
        return route.fulfill({ response });
      const slowDisk = `
        if (globalThis.WorkerGlobalScope) {
          const channel = new BroadcastChannel('slow-disk');
          let slow = false;
          channel.onmessage = ({ data }) => {
            if (data !== 'slow') return;
            slow = true;
            channel.postMessage('slowed');
          };
          const files = new WeakMap();
          const { createSyncAccessHandle } = FileSystemFileHandle.prototype;
          FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...options) {
            const handle = await createSyncAccessHandle.apply(this, options);
            files.set(handle, this.name);
            return handle;
          };
          const { write } = FileSystemSyncAccessHandle.prototype;
          let pages = 0;
          FileSystemSyncAccessHandle.prototype.write = function (...data) {
            const written = write.apply(this, data);
            if (slow && files.get(this)?.endsWith('.sqlite') && ++pages === 5) {
              channel.postMessage('halfway');
              const start = performance.now();
              while (performance.now() - start < 10_000);
            }
            return written;
          };
        }`;
      await route.fulfill({ response, body: `${await response.text()}\n${slowDisk}` });
    });

    const saving = await openTab(page);
    await run(saving, 'CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, filler TEXT)');
    await run(
      saving,
      `WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 200)
       INSERT INTO t SELECT id, 1, hex(randomblob(400)) FROM ids`,
    );
    // Only the tab that is open by now, so the other one saves at full speed.
    await saving.evaluate(() => {
      const channel = new BroadcastChannel('slow-disk');
      const slowed = new Promise<void>((resolve) => {
        channel.onmessage = ({ data }) => data === 'slowed' && resolve();
      });
      channel.postMessage('slow');
      return slowed;
    });
    const other = await openTab(page);
    expect(await values(other)).toEqual([{ n: 1 }]);

    await saving.evaluate((sql) => {
      const channel = new BroadcastChannel('slow-disk');
      const halfway = new Promise<void>((resolve) => {
        channel.onmessage = ({ data }) => data === 'halfway' && resolve();
      });
      const { database } = window as unknown as {
        database: { execute: (sql: string) => Promise<unknown[]> };
      };
      // Never answered: the tab ends first.
      void database.execute(sql).catch(() => {});
      return halfway;
    }, raiseAll);
    if (end === 'closes') await saving.close();
    else await saving.reload();

    expect(await values(other)).toEqual([{ n: 1 }]);
    await run(other, raiseAll);
    expect(await values(other)).toEqual([{ n: 2 }]);
    expect(await run(other, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  });

/** Runs SQL on the database the app keeps the signed-in account's rows in. */
const runOnRows = (page: Page, sql: string) =>
  page.evaluate(async (sql) => {
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const { openBrowserWASQLiteOPFSDatabase } = await import(
      /* @vite-ignore */ '/@id/@tanstack/browser-db-sqlite-persistence'
    );
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `catch-${getSignedInUser().id}.sqlite`,
    });
    const rows: Record<string, unknown>[] = await database.execute(sql);
    await database.close?.();
    return rows;
  }, sql);

const withoutMark = (page: Page) =>
  runOnRows(
    page,
    `SELECT collection_id FROM collection_metadata
     WHERE key = 'electric:resume' AND json_extract(value, '$.gapless') IS NULL`,
  );

test('a device that missed an edit shows its notes offline, and the edit once it is back', async ({
  page,
}) => {
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Another note', 'Newest text']);
  await waitForSyncedRow(page, 'Another note');
  await waitForSyncedRow(page, 'Newest text');
  await expect.poll(() => withoutMark(page)).toEqual([]);

  // As two tabs of an older build left it: the saved offsets are past an edit the rows lack.
  await page.route('**/api/**', (route) => route.abort());
  const [table] = await runOnRows(
    page,
    `SELECT table_name AS name FROM collection_registry WHERE collection_id = 'notes'`,
  );
  await runOnRows(
    page,
    `UPDATE ${table?.name} SET value = replace(value, 'Newest text', 'Old text')`,
  );
  await runOnRows(page, `UPDATE collection_metadata SET value = json_remove(value, '$.gapless')`);

  await page.reload();
  await expect(card(page, 'Old text')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'Another note')).toBeVisible();
  // It did not get its rows yet, so the next page has to try again.
  expect(await withoutMark(page)).not.toEqual([]);

  await page.unroute('**/api/**');
  const starts: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/shapes/notes')) starts.push(url.searchParams.get('offset') ?? '');
  });
  await page.reload();
  await expect(card(page, 'Newest text')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'Old text')).toBeHidden();
  await expect(card(page, 'Another note')).toBeVisible();
  expect(starts[0]).toBe('-1');
  await expect.poll(() => withoutMark(page), { timeout: 15_000 }).toEqual([]);

  // Only once: from here on it goes on from what it has.
  starts.length = 0;
  await page.reload();
  await expect(card(page, 'Newest text')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect.poll(() => starts.length).toBeGreaterThan(0);
  expect(starts[0]).not.toBe('-1');
});
