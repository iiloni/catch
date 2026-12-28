import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, reloadApp, seedNotes, signUp, waitForSyncedRow } from './helpers';
import { endOpenRequests } from './serverConnection';

// Something in front of the server can answer 401, which says nothing about the session (ADR 0013).

const signInPage = {
  status: 401,
  contentType: 'text/html',
  headers: { 'WWW-Authenticate': 'Bearer' },
  body: '<html><h1>401 Authorization Required</h1>nginx</html>',
};

/** Gives the note whose text has `before` another heading, as typing in it would. */
const retitle = (page: Page, before: string, title: string) =>
  page.evaluate(
    async ({ before, title }) => {
      const { notesCollection, write } = await import('/src/lib/collections.ts');
      const note = [...notesCollection.values()].find(({ content }) =>
        JSON.stringify(content).includes(before),
      );
      write(() =>
        notesCollection.update(note.id, (draft) => {
          draft.content = [{ type: 'heading', props: { level: 3 }, content: title }];
        }),
      ).isPersisted.promise.catch(() => {});
    },
    { before, title },
  );

/** Has the outbox try again now, as returning to the app does, rather than after its wait. */
const retry = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));

const offline = (page: Page) => page.getByRole('button', { name: /^Offline/ });
const signedOut = (page: Page) => page.getByRole('button', { name: /^Signed out/ });

async function start(page: Page) {
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
}

async function expectSaved(page: Page) {
  await expect(offline(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'Bake rye')).toBeVisible();
  await waitForSyncedRow(page, 'Bake rye');
}

test.beforeEach(() => test.slow());

test('a proxy that asks for a sign-in reads as offline until it lets the app through', async ({
  page,
}) => {
  await start(page);
  let refusing = true;
  let sent = 0;
  await page.route('**/api/**', (route) => {
    if (!refusing) return route.fallback();
    if (route.request().method() === 'PATCH') sent += 1;
    return route.fulfill(signInPage);
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect(offline(page)).toHaveAccessibleName('Offline, 1 change waiting');
  // Each try ends at the check before it, so the change is not sent over and over.
  for (let tries = 0; tries < 3; tries += 1) {
    const check = page.waitForResponse('**/api/compatibility');
    await retry(page);
    await check;
  }
  expect(sent).toBeLessThanOrEqual(1);
  await expect(offline(page)).toBeVisible();
  await expect(signedOut(page)).toBeHidden();
  await expect(card(page, 'Bake rye')).toBeVisible();

  refusing = false;
  await retry(page);
  await expectSaved(page);
});

test('a change that a proxy answers with a 401 is kept and sent later', async ({ page }) => {
  await start(page);
  let refusing = true;
  let sent = 0;
  await page.route('**/api/notes/*', (route) => {
    if (!refusing) return route.fallback();
    sent += 1;
    return route.fulfill(signInPage);
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect.poll(() => sent).toBeGreaterThanOrEqual(1);
  await expect(offline(page)).toHaveAccessibleName('Offline, 1 change waiting');
  await retry(page);
  await expect.poll(() => sent).toBeGreaterThanOrEqual(2);
  await expect(offline(page)).toBeVisible();
  await expect(signedOut(page)).toBeHidden();
  await expect(card(page, 'Bake rye')).toBeVisible();

  refusing = false;
  await retry(page);
  await expectSaved(page);
});

test('tables that a proxy refuses read as offline, though the check gets through', async ({
  page,
}) => {
  await start(page);
  let refusing = true;
  let refused = 0;
  await page.route('**/api/shapes/**', (route) => {
    if (!refusing) return route.fallback();
    refused += 1;
    return route.fulfill(signInPage);
  });
  await reloadApp(page);
  await expect(offline(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // The device's own notes still show, as without a connection.
  await expect(card(page, 'Bake bread')).toBeVisible();
  const before = refused;
  await expect.poll(() => refused, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(before);
  await expect(offline(page)).toBeVisible();
  await expect(signedOut(page)).toBeHidden();

  refusing = false;
  await expect(offline(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expectSaved(page);
});

test('the app is online again soon after a proxy lets its tables through, though nothing changes', async ({
  page,
}) => {
  await start(page);
  let passing: 'none' | 'all but tags' | 'all' = 'none';
  let tagsRefused = 0;
  await page.route('**/api/shapes/**', (route) => {
    const isTags = new URL(route.request().url()).pathname.endsWith('/tags');
    // The server holds a request for a table in which nothing changes, for some 20 seconds. In
    // development it is not asked to hold one, so here none is ever answered.
    if (passing === 'all' || (passing === 'all but tags' && !isTags)) return;
    if (isTags) tagsRefused += 1;
    return route.fulfill(signInPage);
  });
  await endOpenRequests(page);
  await expect(offline(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect.poll(() => tagsRefused, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(0);

  passing = 'all but tags';
  const before = tagsRefused;
  await expect.poll(() => tagsRefused, { timeout: 45_000 }).toBeGreaterThan(before + 2);
  await expect(offline(page)).toBeVisible();

  // The tables wait at most ten seconds between tries, and two more tell that one is held.
  passing = 'all';
  await expect(offline(page)).toBeHidden({ timeout: 18_000 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a session that has ended is noticed behind a proxy’s own page', async ({
  page,
  isMobile,
}) => {
  test.skip(
    isMobile,
    'What the app asks does not depend on the layout; the tests above run on both.',
  );
  await start(page);
  // The proxy puts its page over every 401 of the server's, which now refuses all of these.
  await page.route('**/api/**', (route) =>
    /\/api\/(auth\/|compatibility$)/.test(route.request().url())
      ? route.fallback()
      : route.fulfill(signInPage),
  );
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  const left = await page.request.post('/api/auth/sign-out', {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: new URL(page.url()).origin,
    },
    data: {},
  });
  expect(left.ok()).toBe(true);
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect(signedOut(page)).toHaveAccessibleName('Signed out, 1 change waiting');
  await expect(card(page, 'Bake rye')).toBeVisible();
});
