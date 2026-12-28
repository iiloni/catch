import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
  createNote,
  openApp,
  openNote,
  reloadApp,
  seedNotes,
  signIn,
  signUp,
  waitForSyncedRow,
} from './helpers';

// One tab signs the account out while another has it open (ADR 0019).

const waiting = (page: Page) =>
  page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ });

/** Whether the account is marked as signing out, which every tab sees. */
const marked = (page: Page) =>
  page.evaluate(() =>
    Object.entries(localStorage).some(
      // Another value is there while the changes are counted.
      ([key, mark]) => key.startsWith('catch-account-removed:') && mark === 'true',
    ),
  );

/**
 * Opens a second tab and signs out there, as far as asking the server to end the session, which it
 * never answers. Held in the page, since a browser can still send a request that a test holds once
 * its tab closes, and before the page loads, since the auth client keeps `fetch`. With `giveUp`
 * the tab goes on without an answer after five seconds, as it does for people. Otherwise it waits
 * until it is closed, however slow the machine.
 */
async function startSigningOut(page: Page, { giveUp = false } = {}) {
  const tab = await page.context().newPage();
  await tab.addInitScript((giveUp) => {
    const start = window.setTimeout;
    if (!giveUp) {
      window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) =>
        ms === 5000 ? 0 : start(run, ms, ...rest)) as typeof window.setTimeout;
    }
    const send = window.fetch;
    window.fetch = (input, init) =>
      (input instanceof Request ? input.url : String(input)).endsWith('/api/auth/sign-out')
        ? new Promise(() => {})
        : send(input, init);
  }, giveUp);
  await openApp(tab, '/settings/account');
  await tab.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect.poll(() => marked(page)).toBe(true);
  return tab;
}

/** How many changes the device keeps for the server. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const { id } = getSignedInUser();
    const { queuedWriteIds } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    return (await queuedWriteIds(id)).length;
  });

/** Cuts the server off, so that a change is only safe once it is stored on the device. */
async function goOffline(page: Page) {
  await page.route('**/api/**', (route) => route.abort());
}

async function goOnline(page: Page) {
  await page.unroute('**/api/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
}

test('an edit made after another tab closed while signing out is kept', async ({ page }) => {
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  // Loads the editor before the server is gone.
  const loaded = await openNote(page, 'Shopping');
  await loaded.getByRole('button', { name: 'Close' }).click();
  await expect(loaded).toBeHidden();

  const tab = await startSigningOut(page);
  await goOffline(page);
  await tab.close();

  const dialog = await openNote(page, 'Shopping');
  await caretToEnd(dialog.getByText('Shopping'));
  await page.keyboard.type(' and bread');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await createNote(page, 'Written after');
  await expect(waiting(page)).toBeVisible();
  await expect(page.getByText('A change could not be saved')).toBeHidden();

  // What is on the screen is on the device too.
  await expect.poll(() => stored(page)).toBeGreaterThan(1);
  await reloadApp(page);
  await expect(card(page, 'Shopping and bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'Written after')).toBeVisible();

  await goOnline(page);
  await expect(waiting(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(page, 'Shopping and bread');
  await waitForSyncedRow(page, 'Written after');
});

test('a note made while another tab signs out is kept if that is cut short', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout; the test above runs on both.');
  test.slow();
  await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');

  const tab = await startSigningOut(page);
  await goOffline(page);
  await createNote(page, 'Written meanwhile');
  expect(await marked(page)).toBe(true);
  await tab.close();
  await expect.poll(() => marked(page)).toBe(false);
  await expect.poll(() => stored(page)).toBeGreaterThan(0);
  await expect(waiting(page)).toBeVisible();
  await expect(page.getByText('A change could not be saved')).toBeHidden();

  await reloadApp(page);
  await expect(card(page, 'Written meanwhile')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await goOnline(page);
  await expect(waiting(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(page, 'Written meanwhile');
});

test('an edit whose answer was lost stays after a sign-out that was cut short', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout; the test above runs on both.');
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  await page.route('**/api/shapes/**', (route) => route.abort());
  const answers: unknown[] = [];
  await page.route(/\/api\/notes\/[^/]+$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const response = await route.fetch();
    answers.push(await response.json());
    if (answers.length > 1) return route.fulfill({ response });
    await route.abort();
  });

  const tab = await startSigningOut(page);
  const dialog = await openNote(page, 'Shopping');
  await caretToEnd(dialog.getByText('Shopping'));
  await page.keyboard.type(' and bread');
  await tab.close();
  await expect.poll(() => marked(page), { timeout: APP_LOAD_TIMEOUT }).toBe(false);
  await expect.poll(() => answers.length, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(1);
  await expect.poll(() => stored(page), { timeout: APP_LOAD_TIMEOUT }).toBe(0);

  // The app opens again without a connection, before the edit has synced back.
  const reopened = await page.context().newPage();
  await goOffline(reopened);
  await page.close();
  await openApp(reopened, '/');
  await expect(card(reopened, 'Shopping and bread')).toBeVisible();
});

test('what an open tab has queued stays when signing its account out from another is cut short', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const leaving = await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');

  // Another tab adds a second account, and shows that one.
  const other = await page.context().newPage();
  const email = `e2e-added-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const response = await page.request.post('/api/auth/sign-up/email', {
    headers: { Origin: new URL(page.url()).origin },
    data: { email, name: '', password: 'password123' },
  });
  expect(response.ok()).toBeTruthy();
  await openApp(other, '/');
  const avatar = (name: string) =>
    other.getByRole('button', { name: `Account: ${name}`, exact: true });
  await avatar(leaving).click({ timeout: APP_LOAD_TIMEOUT });
  await other.getByRole('link', { name: 'Add account' }).click();
  await other.getByLabel('Email').fill(email);
  await other.getByLabel('Password').fill('password123');
  await other.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(avatar(email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  await goOffline(page);
  await createNote(page, 'Still queued');
  await expect(waiting(page)).toBeVisible();
  const outbox = () =>
    other.evaluate(async (email) => {
      const accounts = JSON.parse(localStorage.getItem('catch-accounts') ?? '[]') as {
        user: { id: string; email: string };
      }[];
      const id = accounts.find(({ user }) => user.email === email)?.user.id;
      const names = (await indexedDB.databases()).map(({ name }) => name);
      return { listed: Boolean(id), kept: names.includes(`catch-outbox-${id}`) };
    }, leaving);
  expect(await outbox()).toEqual({ listed: true, kept: true });
  // It signs the first account out, and gets no further than its database. The server is not told, or
  // the session would have ended and the changes would wait for the account to sign in again.
  await other.route('**/api/auth/sign-out', (route) => route.abort());
  await other.evaluate(() => {
    navigator.storage.getDirectory = () => new Promise(() => {});
  });
  await avatar(email).click();
  await other.getByRole('button', { name: `Sign out ${leaving}`, exact: true }).click();
  const confirm = other.getByRole('dialog', { name: `Sign out ${leaving}?` });
  await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(outbox, { timeout: 15_000 }).toEqual({ listed: true, kept: false });
  await other.close();

  await expect.poll(() => marked(page)).toBe(false);
  await createNote(page, 'Written after');
  await reloadApp(page);
  await expect(card(page, 'Still queued')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'Written after')).toBeVisible();
  await goOnline(page);
  await expect(waiting(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(page, 'Still queued');
  await waitForSyncedRow(page, 'Written after');
});

test('a sign-out that finishes stores nothing another open tab writes', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');
  // An open composer keeps this page from leaving with the account.
  await page.getByRole('button', { name: 'New note' }).click();
  await expect(
    page.getByRole('region', { name: 'New note', exact: true }).getByRole('textbox'),
  ).toBeFocused();

  const tab = await startSigningOut(page, { giveUp: true });
  await goOffline(page);
  await seedNotes(page, ['Too late']).catch(() => {});
  await expect(tab).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  const outboxes = () =>
    tab.evaluate(
      async () =>
        (await indexedDB.databases()).filter(({ name }) => name?.startsWith('catch-outbox-'))
          .length,
    );
  await expect.poll(outboxes).toBe(0);
  // Longer than it takes to find a sign-out cut short.
  await page.waitForTimeout(3000);
  expect(await marked(page)).toBe(true);
  await seedNotes(page, ['Later still']).catch(() => {});
  expect(await outboxes()).toBe(0);
});

test('signing in again beside a tab with an open composer loads, and keeps what that tab writes', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const email = await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');
  // This tab keeps the outbox open, and does not leave with the account while a composer is.
  await page.getByRole('button', { name: 'New note' }).click();
  await expect(
    page.getByRole('region', { name: 'New note', exact: true }).getByRole('textbox'),
  ).toBeFocused();

  const tab = await page.context().newPage();
  await openApp(tab, '/settings/account');
  await tab.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(tab).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  await signIn(tab, email);

  await goOffline(page);
  await page.keyboard.type('Finished later');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect.poll(() => stored(tab)).toBeGreaterThan(0);
  // The other tab takes the outbox over, with what this one left in it.
  await page.close();
  await expect(card(tab, 'Finished later')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(tab, 'Finished later');
});
