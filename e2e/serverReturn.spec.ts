import { API_PROTOCOL_HEADER } from '../packages/shared/src/protocol';
import { expect, type Page, type Request, type Route, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, openApp, seedNotes, signUp, waitForSyncedRow } from './helpers';

// The server goes away and comes back while the device keeps its connection, as when the server or
// its proxy restarts: no `online` event ends the outbox's wait (ADR 0007).

const NOT_LAYOUT = 'The outbox does not depend on the layout; the first test runs on both.';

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

/** How often the outbox has tried the first change in it. */
const tries = (page: Page) =>
  page.evaluate(async () => {
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const { createOutboxStorage, queuedWriteIds } = await import('/src/lib/localStore.ts');
    const { id } = getSignedInUser();
    const outbox = createOutboxStorage(id);
    const queued = await Promise.all(
      (await queuedWriteIds(id)).map((write) => outbox.get(`tx:${write}`)),
    );
    return Math.max(0, ...queued.map((value) => Number(JSON.parse(value ?? '{}').retryCount) || 0));
  });

const TITLES = ['Bake rye', 'Simmer broth'];

/** The title that a request gives a note, if that is what it does. */
const titleSent = (request: Request) =>
  request.method() === 'PATCH' && request.url().includes('/api/notes/')
    ? TITLES.filter((title) => request.postData()?.includes(title))
    : [];

const isCheck = (route: Route) => route.request().url().endsWith('/api/compatibility');

const waiting = (page: Page) =>
  page.getByRole('button', { name: /^(Offline|Blocked), \d+ changes? waiting$/ });

/** An account with two notes on the server and on the device. */
async function start(page: Page) {
  await signUp(page);
  await seedNotes(page, ['Simmer stock', 'Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
}

test.beforeEach(() => test.slow());

type Case = {
  name: string;
  /** What answers while the server is away. */
  away?: (route: Route) => Promise<void>;
  /** What answers once it is back. */
  back?: (route: Route) => Promise<void>;
};

const cases: Case[] = [
  { name: 'the server is back' },
  {
    name: 'an older server is back',
    // One that does not mark its answers.
    back: async (route) => {
      if (!isCheck(route)) return route.fallback();
      const response = await route.fetch();
      const { [API_PROTOCOL_HEADER.toLowerCase()]: _, ...headers } = response.headers();
      return route.fulfill({ response, headers });
    },
  },
  {
    name: 'its database is back, though the server answered the check all along',
    away: (route) =>
      isCheck(route)
        ? route.fallback()
        : route.fulfill({ status: 500, json: { error: 'No database' } }),
  },
];

for (const { name, away, back } of cases)
  test(`changes are sent once, in order and soon after ${name}`, async ({
    page,
    context,
    isMobile,
  }) => {
    test.skip(isMobile && name !== cases[0]?.name, NOT_LAYOUT);
    let isAway = false;
    const sent: string[] = [];
    let firstSentAt = 0;
    await context.route('**/api/**', (route) => {
      if (isAway) return away ? away(route) : route.abort('connectionrefused');
      sent.push(...titleSent(route.request()));
      if (sent.length > 0) firstSentAt ||= Date.now();
      return back ? back(route) : route.fallback();
    });
    await start(page);
    // A tab without the outbox, which must not send what waits in it.
    const second = await context.newPage();
    await openApp(second, '/');
    await expect(card(second, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await page.bringToFront();
    isAway = true;
    await retitle(page, 'Bake bread', 'Bake rye');
    await retitle(page, 'Simmer stock', 'Simmer broth');
    await expect(waiting(page)).toHaveAccessibleName('Offline, 2 changes waiting');
    // By itself the outbox now waits another 16 seconds or more.
    await expect.poll(() => tries(page), { timeout: 60_000 }).toBe(5);

    isAway = false;
    const backAt = Date.now();
    // The tables wait at most ten seconds between tries.
    await expect.poll(() => sent.length, { timeout: 13_000, intervals: [50] }).toBeGreaterThan(0);
    // For a run with `--reporter=json`.
    const seconds = ((firstSentAt - backAt) / 1000).toFixed(2);
    test.info().annotations.push({ type: 'seconds to the first change', description: seconds });
    await expect(waiting(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
    await waitForSyncedRow(page, 'Bake rye');
    await waitForSyncedRow(page, 'Simmer broth');
    await expect(card(second, 'Simmer broth')).toBeVisible();
    expect(sent).toEqual(TITLES);
  });

test('changes are sent soon after the server is back, though it holds the tables’ requests', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await start(page);
  let isAway = true;
  const sent: string[] = [];
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/**', async (route) => {
    if (isAway) return route.abort('connectionrefused');
    // As in production, where one is answered only once there are new rows, or after 20 seconds.
    if (route.request().url().includes('/api/shapes/')) await released;
    sent.push(...titleSent(route.request()));
    return route.fallback();
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect.poll(() => tries(page), { timeout: 60_000 }).toBe(5);
  isAway = false;
  await expect.poll(() => sent, { timeout: 13_000, intervals: [50] }).toEqual(['Bake rye']);
  release();
  await waitForSyncedRow(page, 'Bake rye');
});

test('a change that gets no answer does not hold up the others once the server is back', async ({
  page,
}) => {
  await start(page);
  let isAway = false;
  const sent: string[] = [];
  await page.route('**/api/**', async (route) => {
    if (isAway) return route.abort('connectionrefused');
    const titles = titleSent(route.request());
    sent.push(...titles);
    // The server vanishes with the first change on its way, without closing the connection.
    if (titles.length > 0 && sent.length === 1) {
      isAway = true;
      return;
    }
    return route.fallback();
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await retitle(page, 'Simmer stock', 'Simmer broth');
  await expect.poll(() => sent).toEqual(['Bake rye']);
  await expect(waiting(page)).toHaveAccessibleName('Offline, 2 changes waiting', {
    timeout: 30_000,
  });
  isAway = false;
  await expect
    .poll(() => sent, { timeout: 60_000, intervals: [50] })
    .toEqual(['Bake rye', ...TITLES]);
  await expect(waiting(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(page, 'Bake rye');
  await waitForSyncedRow(page, 'Simmer broth');
});

test('a change that a proxy refuses is not sent over and over while a table fails', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await start(page);
  let asked = 0;
  // Every other time, so that it also gets through now and then.
  await page.route(/\/api\/shapes\/tags\b/, (route) => {
    asked += 1;
    return asked % 2 === 1 ? route.abort('connectionrefused') : route.fallback();
  });
  let sent = 0;
  await page.route('**/api/notes/*', (route) => {
    sent += 1;
    return route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' });
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect(waiting(page)).toHaveAccessibleName('Blocked, 1 change waiting');
  await expect.poll(() => asked, { timeout: 40_000 }).toBeGreaterThanOrEqual(12);
  // By itself the outbox tries after 0, 1, 3, 7, 15 and 31 seconds, or a little later.
  expect(sent).toBeLessThanOrEqual(6);
});

test('nothing is sent for an account that signed out while the server was away', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await start(page);
  let isAway = true;
  const sent: string[] = [];
  await page.route('**/api/**', (route) => {
    if (isAway) return route.abort('connectionrefused');
    sent.push(...titleSent(route.request()));
    return route.fallback();
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect.poll(() => tries(page), { timeout: 60_000 }).toBeGreaterThan(2);
  await page.evaluate(async () => {
    const { signOutCurrentAccount } = await import('/src/lib/accounts.ts');
    void signOutCurrentAccount();
  });
  await expect(page.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  isAway = false;
  await page.waitForTimeout(5000);
  expect(sent).toEqual([]);
});
