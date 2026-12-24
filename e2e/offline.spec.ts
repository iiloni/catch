import { type Browser, expect, type Page, test } from './fixtures';
import {
  card,
  caretToEnd,
  createNote,
  openNote,
  seedNotes,
  signIn,
  signUp,
  waitForSyncedRow,
} from './helpers';

// The dev server has no service worker, so these tests keep the page's own code reachable
// and cut off the API instead of the whole network. A full offline reload of a production
// build (where the service worker serves the app) is covered by ADR 0007's manual checks.

const offlineIndicator = (page: Page) => page.getByRole('button', { name: /^Offline/ });

/** Whether this tab, of those open for its account, is the one that keeps the queue. */
const keepsQueue = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
    return !getSyncStatus().sharedTab;
  });

/** Waits until this tab has no change left to send, and none in the queue it may keep. */
const waitForQueue = (page: Page) =>
  expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
          const { getSignedInUser } = await import('/src/lib/auth.ts');
          const { queuedWriteIds } = await import('/src/lib/localStore.ts');
          const queued = getSyncStatus().sharedTab
            ? []
            : await queuedWriteIds(getSignedInUser().id);
          return getSyncStatus().pending + queued.length;
        }),
      { timeout: 15_000 },
    )
    .toBe(0);

/** Pins or unpins the account's only note. */
const setPinned = (page: Page, isPinned: boolean) =>
  page.evaluate(async (isPinned) => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    const { setNotePinned } = await import('/src/lib/notes.ts');
    setNotePinned([...notesCollection.keys()][0], isPinned);
  }, isPinned);

/** Checks what the server has by signing in from a fresh device. */
async function expectOnServer(browser: Browser, email: string, titles: string[]) {
  const device = await browser.newContext();
  const page = await device.newPage();
  await signIn(page, email);
  // Queued writes may still be on their way; the fresh device streams them in as they land.
  for (const title of titles) await expect(card(page, title)).toBeVisible({ timeout: 15_000 });
  await device.close();
}

test('changes made offline are queued and sync when back online', async ({
  page,
  context,
  browser,
}) => {
  const email = await signUp(page);
  // Loads the lazy editor while the dev server can still serve it.
  await createNote(page, 'Written online');

  await context.setOffline(true);
  await expect(offlineIndicator(page)).toBeVisible();
  await createNote(page, 'Written offline');
  const dialog = await openNote(page, 'Written online');
  await caretToEnd(dialog.getByText('Written online'));
  await page.keyboard.type(' and edited offline');
  await expect(dialog.getByText('Saved on this device')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();

  await context.setOffline(false);
  await expect(offlineIndicator(page)).toBeHidden();
  await expectOnServer(browser, email, ['Written offline', 'Written online and edited offline']);
});

test('notes and queued changes survive a reload without the server, then sync', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout; the test above runs on both.');
  const email = await signUp(page);
  // Seeded, which waits for the server: a typed note's card shows before its write is sent,
  // and that write would be cut off below and counted with the queued one.
  await seedNotes(page, [{ title: 'First', body: 'Readable without the server' }]);
  await expect(card(page, 'First')).toBeVisible();
  await waitForSyncedRow(page, 'First');

  await page.route('**/api/**', (route) => route.abort());
  await createNote(page, 'Queued');
  await page.reload();
  // Synced notes are kept on the device, and so is the write still waiting to go.
  await expect(card(page, 'First')).toContainText('Readable without the server');
  await expect(card(page, 'Queued')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Offline, 1 change waiting' })).toBeVisible();

  await page.unroute('**/api/**');
  // Coming back online retries straight away instead of after the backoff.
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(offlineIndicator(page)).toBeHidden();
  await expectOnServer(browser, email, ['First', 'Queued']);
});

test('says it is offline while a change the server has waits to stream back', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  const email = await signUp(page);
  await seedNotes(page, ['Already synced']);
  await expect(card(page, 'Already synced')).toBeVisible();

  // The server takes a change but its stream does not bring it back, so the outbox, which sends
  // one at a time, holds the next one and never finds out that the server has gone.
  await page.route('**/api/shapes/**', (route) => route.abort());
  const taken = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/api/notes'),
  );
  await createNote(page, 'Reached the server');
  expect((await taken).ok()).toBe(true);
  await page.route('**/api/**', (route) => route.abort());
  await createNote(page, 'Still here');
  // Well before the 30 seconds that the first change waits for its stream.
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible({
    timeout: 12_000,
  });

  await page.unroute('**/api/**');
  await page.unroute('**/api/shapes/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(offlineIndicator(page)).toBeHidden({ timeout: 15_000 });
  await expectOnServer(browser, email, ['Reached the server', 'Still here']);
});

test('closing the tab that keeps the queue hands it to another open tab', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
  const email = await signUp(page);
  await seedNotes(page, ['Already synced']);
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(card(tab, 'Already synced')).toBeVisible({ timeout: 30_000 });

  // Only the first tab loses the server, so what it queues stays on the device.
  await page.route('**/api/**', (route) => route.abort());
  await createNote(page, 'Left by the closed tab');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();
  await expect(card(tab, 'Left by the closed tab')).toBeHidden();
  await page.close();

  // It first gives the closed tab time to come back, in case that was a reload.
  await expect(card(tab, 'Left by the closed tab')).toBeVisible({ timeout: 20_000 });
  await expectOnServer(browser, email, ['Left by the closed tab']);
  // The tab keeps the queue from here on: its own offline changes wait instead of failing.
  await tab.route('**/api/**', (route) => route.abort());
  await createNote(tab, 'Queued after taking over');
  await expect(tab.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();
  await tab.unroute('**/api/**');
  await tab.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(offlineIndicator(tab)).toBeHidden({ timeout: 15_000 });
  await expectOnServer(browser, email, ['Queued after taking over']);
});

test('a change the server has is not sent again over a newer one when its tab closes', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Pinned and unpinned']);
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(card(tab, 'Pinned and unpinned')).toBeVisible({ timeout: 30_000 });
  const pinned = tab.getByRole('heading', { name: 'Pinned', exact: true });

  // The server takes the first tab's change, whose stream does not bring it back.
  await page.route('**/api/shapes/**', (route) => route.abort());
  await setPinned(page, true);
  await expect(pinned).toBeVisible({ timeout: 15_000 });
  await setPinned(tab, false);
  await expect(pinned).toBeHidden();
  await waitForQueue(tab);

  const sent: string[] = [];
  tab.on('request', (request) => {
    if (request.method() === 'PATCH') sent.push(request.postData() ?? '');
  });
  await page.close();
  // The other tab takes over the queue, and by then would have sent what it found in it.
  await expect.poll(() => keepsQueue(tab), { timeout: 20_000 }).toBe(true);
  await waitForQueue(tab);
  expect(sent).toEqual([]);
  await expect(pinned).toBeHidden();
});

test('the tab that keeps the queue still has it after a reload, with another tab open', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
  const email = await signUp(page);
  await seedNotes(page, ['Already synced']);
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(card(tab, 'Already synced')).toBeVisible({ timeout: 30_000 });

  await page.route('**/api/**', (route) => route.abort());
  await createNote(page, 'Queued before the reload');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();
  await page.reload();
  await expect(card(page, 'Queued before the reload')).toBeVisible({ timeout: 20_000 });
  await createNote(page, 'Queued after the reload');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();

  await page.unroute('**/api/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(offlineIndicator(page)).toBeHidden({ timeout: 15_000 });
  // The later one follows once Electric, which waits longer after each failure, tries again.
  await expectOnServer(browser, email, ['Queued before the reload']);
});

test('tabs that open together all get a database on the device', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Opening the database does not depend on the layout.');
  await signUp(page);
  // What closed tabs leave behind, which each new tab's SQLite worker clears away as it starts.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    for (let i = 0; i < 40; i++) {
      const directory = await root.getDirectoryHandle(`.ahp-left${i}`, { create: true });
      await directory.getFileHandle('0.tmp', { create: true });
    }
  });
  const warnings: string[] = [];
  const tabs = await Promise.all(Array.from({ length: 3 }, () => page.context().newPage()));
  for (const tab of tabs) {
    tab.on('console', (message) => {
      if (message.text().startsWith('Local storage is unavailable')) warnings.push(message.text());
    });
  }
  await Promise.all(tabs.map((tab) => tab.goto('/')));
  // The app only renders once its database has opened, or failed to.
  for (const tab of tabs) {
    await expect(tab.getByRole('heading', { name: 'Gallery' })).toBeVisible({ timeout: 30_000 });
  }
  expect(warnings).toEqual([]);
});
