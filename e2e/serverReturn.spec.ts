import { API_PROTOCOL_HEADER } from '../packages/shared/src/protocol';
import { isProductionBuild } from './builds';
import { expect, type Page, type Request, type Route, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, openApp, seedNotes, signUp, waitForSyncedRow } from './helpers';
import { answerEverySecond, endOpenRequests } from './serverConnection';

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

/** The notes' titles as the server has them, without what this page still shows over them. */
const serverTitles = (page: Page) =>
  page.evaluate(async () => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    return [...notesCollection._state.syncedData.values()]
      .map(({ content }) => String(JSON.stringify(content).match(/(Bake|Simmer) \w+/)?.[0]))
      .sort();
  });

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

/** How many tables a page reads, the last of them a second or more after it has opened. */
const TABLES = 10;

/**
 * Follows what a page asks for its tables, from before it opens. The result waits until the server holds
 * a request for each. One that is cut off before it has all its rows asks for those again, which is
 * answered at once, so without this the test would only sometimes be about a page that is up to date.
 */
function followTables(page: Page) {
  const isHeld = new Map<string, boolean>();
  page.on('request', (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.startsWith('/api/shapes/')) isHeld.set(pathname, searchParams.has('live'));
  });
  return async () => {
    // The development server's app has none held (ADR 0007).
    if (!isProductionBuild) return;
    const held = () => [...isHeld.values()].filter(Boolean).length;
    await expect
      .poll(() => held() >= TABLES && held() === isHeld.size, { timeout: APP_LOAD_TIMEOUT })
      .toBe(true);
  };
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
    const tablesHeld = followTables(page);
    await start(page);
    // A tab without the outbox, which must not send what waits in it.
    const second = await context.newPage();
    await openApp(second, '/');
    await expect(card(second, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await page.bringToFront();
    await tablesHeld();
    isAway = true;
    await endOpenRequests(context);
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
  await endOpenRequests(page);
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect.poll(() => tries(page), { timeout: 60_000 }).toBe(5);
  isAway = false;
  await expect.poll(() => sent, { timeout: 13_000, intervals: [50] }).toEqual(['Bake rye']);
  release();
  await waitForSyncedRow(page, 'Bake rye');
});

for (const arrives of ['late', 'at once'] as const)
  test(`a text edit that gets no answer holds nothing up, also if it arrives ${arrives}`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile && arrives !== 'late', NOT_LAYOUT);
    await start(page);
    let isAway = false;
    const sent: string[] = [];
    const answers: unknown[] = [];
    let deliver = async (): Promise<unknown> => null;
    // Ending what a production build holds open would end the change on its way too.
    await answerEverySecond(page, /\/api\/shapes\//);
    await page.route('**/api/**', async (route) => {
      if (isAway) return route.abort('connectionrefused');
      const request = route.request();
      const titles = titleSent(request);
      sent.push(...titles);
      if (titles.length === 0) return route.fallback();
      if (sent.length > 1) {
        const response = await route.fetch();
        answers.push(await response.json());
        return route.fulfill({ response });
      }
      // The server vanishes with the first change on its way, without closing the connection.
      isAway = true;
      const copy = { headers: await request.allHeaders(), data: request.postData() ?? '' };
      deliver = async () => (await page.request.patch(request.url(), copy)).json();
      if (arrives === 'at once') answers.push(await deliver());
    });
    await retitle(page, 'Bake bread', 'Bake rye');
    await retitle(page, 'Simmer stock', 'Simmer broth');
    await expect(waiting(page)).toHaveAccessibleName('Offline, 2 changes waiting', {
      timeout: 30_000,
    });
    isAway = false;
    // Within 40 seconds of when it left, the next answer to a table, and five seconds after that.
    await expect
      .poll(() => sent, { timeout: 90_000, intervals: [50] })
      .toEqual(['Bake rye', ...TITLES]);
    await expect(waiting(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
    await expect.poll(() => serverTitles(page), { timeout: 30_000 }).toEqual(TITLES);
    const changed = { txid: expect.any(Number) };
    const hadIt = { txid: null, appliedTxid: expect.any(Number) };
    expect(answers).toEqual(arrives === 'late' ? [changed, changed] : [changed, hadIt, changed]);

    await retitle(page, 'Bake rye', 'Bake buns');
    await expect
      .poll(() => serverTitles(page), { timeout: 30_000 })
      .toEqual(['Bake buns', 'Simmer broth']);
    if (arrives === 'late') expect(await deliver()).toEqual({ txid: null });
    // Whatever that changed would stream before this does.
    await retitle(page, 'Simmer broth', 'Simmer soup');
    await expect
      .poll(() => serverTitles(page), { timeout: 30_000 })
      .toEqual(['Bake buns', 'Simmer soup']);
    await expect(card(page, 'Bake buns')).toBeVisible();
  });

test('a change that a proxy refuses is not sent over and over while a table fails', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await start(page);
  let asked = 0;
  // Every other time, so that it also gets through now and then.
  await answerEverySecond(page, /\/api\/shapes\/tags\b/);
  await page.route(/\/api\/shapes\/tags\b/, (route) => {
    asked += 1;
    return asked % 2 === 1 ? route.abort('connectionrefused') : route.fallback();
  });
  let sent = 0;
  await page.route('**/api/notes/*', (route) => {
    sent += 1;
    return route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' });
  });
  await endOpenRequests(page);
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect(waiting(page)).toHaveAccessibleName('Blocked, 1 change waiting');
  // Some 16 seconds in a production build and 25 on the development server, in which a change that is
  // sent again at each return leaves more than ten times.
  await expect.poll(() => asked, { timeout: 60_000 }).toBeGreaterThanOrEqual(20);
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
  await endOpenRequests(page);
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect.poll(() => tries(page), { timeout: 60_000 }).toBeGreaterThan(2);
  await page.evaluate(async () => {
    const { signOutCurrentAccount } = await import('/src/lib/accounts.ts');
    // However much that deletes.
    void signOutCurrentAccount(null);
  });
  await expect(page.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  isAway = false;
  await page.waitForTimeout(5000);
  expect(sent).toEqual([]);
});
