import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '../packages/shared/src/protocol';
import { type Browser, expect, type Page, test } from './fixtures';
import {
  card,
  caretToEnd,
  createNote,
  openNote,
  reloadApp,
  seedNotes,
  signIn,
  signUp,
  waitForSyncedRow,
} from './helpers';
import { answerEverySecond, cutOffServer, endOpenRequests } from './serverConnection';

// The dev server has no service worker, so these tests keep the page's own code reachable
// and cut off the API instead of the whole network. A full offline reload of a production
// build (where the service worker serves the app) is covered by ADR 0007's manual checks.

const offlineIndicator = (page: Page) => page.getByRole('button', { name: /^Offline/ });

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

  const server = await cutOffServer(page);
  await createNote(page, 'Queued');
  await reloadApp(page);
  // Synced notes are kept on the device, and so is the write still waiting to go.
  await expect(card(page, 'First')).toContainText('Readable without the server');
  await expect(card(page, 'Queued')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Offline, 1 change waiting' })).toBeVisible();

  // Coming back online retries straight away instead of after the backoff.
  await server.up({ online: true });
  await expect(offlineIndicator(page)).toBeHidden();
  await expectOnServer(browser, email, ['First', 'Queued']);
});

test('shows queued changes on a page that opens after a sign-out was cut short', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  const email = await signUp(page);
  await seedNotes(page, ['Synced before']);
  await expect(card(page, 'Synced before')).toBeVisible();
  await waitForSyncedRow(page, 'Synced before');
  const server = await cutOffServer(page);
  await createNote(page, 'Still queued');
  await expect(page.getByRole('button', { name: 'Offline, 1 change waiting' })).toBeVisible();
  // As a tab leaves it that closes between marking the account and forgetting it.
  await page.evaluate(() => {
    const { id } = JSON.parse(localStorage.getItem('catch-user') ?? '');
    localStorage.setItem(`catch-account-removed:${id}`, 'true');
  });
  await reloadApp(page);
  await expect(card(page, 'Still queued')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Offline, 1 change waiting' })).toBeVisible();

  await server.up({ online: true });
  await expect(offlineIndicator(page)).toBeHidden();
  await expectOnServer(browser, email, ['Synced before', 'Still queued']);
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
  const streams = await cutOffServer(page, '**/api/shapes/**');
  const taken = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/api/notes'),
  );
  await createNote(page, 'Reached the server');
  expect((await taken).ok()).toBe(true);
  const server = await cutOffServer(page);
  await createNote(page, 'Still here');
  // Well before the 30 seconds that the first change waits for its stream.
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible({
    timeout: 12_000,
  });

  await streams.up();
  await server.up({ online: true });
  await expect(offlineIndicator(page)).toBeHidden({ timeout: 15_000 });
  await expectOnServer(browser, email, ['Reached the server', 'Still here']);
});

test('a table that has waited long for the server syncs as soon as another gets through', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What a stream does after a failure does not depend on the layout.');
  test.slow();
  // Waits between tries are random. At their longest they are 1, 2, 4, 8 and then 10 seconds.
  await page.addInitScript(() => {
    Math.random = () => 0.999;
  });
  await signUp(page);
  await seedNotes(page, ['Synced before']);
  await waitForSyncedRow(page, 'Synced before');
  const refused = { notes: false, tags: false };
  let failedAt = 0;
  let waited = 0;
  // Another table gets through once it is answered, which in production can take 20 seconds.
  await answerEverySecond(page, /\/api\/shapes\/(?!notes\b)/);
  await page.route(/\/api\/shapes\/(notes|tags)\b/, async (route) => {
    const shape = route.request().url().includes('/shapes/notes') ? 'notes' : 'tags';
    if (shape === 'notes') {
      if (failedAt) waited = Date.now() - failedAt;
      failedAt = refused.notes ? Date.now() : 0;
    }
    if (!refused[shape]) return route.fallback();
    // One failed try is enough for the tags, which are away only for a moment.
    if (shape === 'tags') refused.tags = false;
    await route.abort('connectionrefused');
  });
  refused.notes = true;
  // A production build holds them open, and asks again only once they end.
  await endOpenRequests(page);
  // Their waits start over as the other tables, whose requests ended too, get through again.
  await expect.poll(() => waited, { timeout: 60_000 }).toBeGreaterThan(7000);
  refused.notes = false;
  // As another device adds it.
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  const added = await page.request.post('/api/notes', {
    headers: {
      Authorization: `Bearer ${token}`,
      [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
    },
    data: {
      id: crypto.randomUUID().replace(/^(.{14})./, '$17'),
      content: [{ type: 'heading', props: { level: 3 }, content: 'From another device' }],
    },
  });
  expect(added.ok()).toBeTruthy();
  refused.tags = true;
  await page.waitForResponse(
    (response) => !refused.tags && response.url().includes('/api/shapes/tags'),
  );
  await expect(card(page, 'From another device')).toBeVisible();
  // By itself it would have waited for ten seconds.
  expect(waited).toBeLessThan(9000);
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
  await cutOffServer(page);
  await createNote(page, 'Left by the closed tab');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();
  await expect(card(tab, 'Left by the closed tab')).toBeHidden();
  await page.close();

  // It first gives the closed tab time to come back, in case that was a reload.
  await expect(card(tab, 'Left by the closed tab')).toBeVisible({ timeout: 20_000 });
  await expectOnServer(browser, email, ['Left by the closed tab']);
  // The tab keeps the queue from here on: its own offline changes wait instead of failing.
  const server = await cutOffServer(tab);
  await createNote(tab, 'Queued after taking over');
  await expect(tab.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();
  await server.up({ online: true });
  await expect(offlineIndicator(tab)).toBeHidden({ timeout: 15_000 });
  await expectOnServer(browser, email, ['Queued after taking over']);
});

test('a change made just after the tab with the queue closed goes after what it left', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
  const email = await signUp(page);
  await seedNotes(page, ['Shopping']);
  const context = page.context();
  const tab = await context.newPage();
  await tab.goto('/');
  await expect(card(tab, 'Shopping')).toBeVisible({ timeout: 30_000 });
  // Loads the lazy editor in both tabs, so that the second is soon ready to write.
  for (const each of [page, tab]) {
    await openNote(each, 'Shopping');
    await each.getByRole('button', { name: 'Close' }).click();
    await expect(each.getByRole('dialog')).toBeHidden();
  }
  const append = async (each: Page, text: string) => {
    const dialog = await openNote(each, 'Shopping');
    await caretToEnd(dialog.getByText('Shopping'));
    await each.keyboard.type(text);
    await expect(dialog.getByText('Saved on this device')).toBeVisible();
  };

  await context.route('**/api/notes/**', (route) => route.abort());
  await append(page, ' older');
  await page.close();

  // Well within the time that tab has to come back. The change is kept, not refused.
  await append(tab, ' newer');
  await tab.getByRole('button', { name: 'Close' }).click();
  await expect(card(tab, 'Shopping newer')).toBeVisible();

  const sent: string[] = [];
  context.on('request', (request) => {
    if (request.method() !== 'PATCH') return;
    const text = request.postData()?.match(/Shopping (older|newer)/)?.[1];
    if (text) sent.push(text);
  });
  await context.unroute('**/api/notes/**');
  await tab.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(offlineIndicator(tab)).toBeHidden({ timeout: 15_000 });
  await expectOnServer(browser, email, ['Shopping newer']);
  expect(sent.at(-1)).toBe('newer');
  await expect(card(tab, 'Shopping newer')).toBeVisible();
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

  const server = await cutOffServer(page);
  await createNote(page, 'Queued before the reload');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();
  await page.reload();
  await expect(card(page, 'Queued before the reload')).toBeVisible({ timeout: 20_000 });
  await createNote(page, 'Queued after the reload');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();

  await server.up({ online: true });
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
