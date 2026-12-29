import { expect, type Page, type Route, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, openApp, seedNotes, signUp, waitForSyncedRow } from './helpers';
import { cutOffServer } from './serverConnection';

// A change the server has taken, followed by two tabs that read the log at different speeds (ADR 0007).

type Message = {
  value?: unknown;
  headers: { control?: string; lsn?: string; op_position?: number };
};

/** Where a tab leaves when its comparison ended. */
type Comparing = { comparison: Promise<number> };

const heading = (title: string) => [{ type: 'heading', props: { level: 3 }, content: title }];

/**
 * Has a tab read the notes' log only up to where one gets a text, as if it had asked just before.
 * Its later requests are held.
 */
async function slowReader(page: Page) {
  let isHolding = false;
  let text: string | null = null;
  const held: Route[] = [];
  async function answer(route: Route) {
    if (text === null) return route.fallback();
    const until = text;
    const response = await route.fetch();
    const messages: unknown = await response.json().catch(() => null);
    const end = Array.isArray(messages)
      ? messages.findIndex(({ value }: Message) => JSON.stringify(value ?? null).includes(until))
      : -1;
    if (end < 0) return route.fulfill({ response });
    const read = (messages as Message[]).slice(0, end);
    const last = read.at(-1);
    if (!last) throw new Error(`Nothing comes before ${until}.`);
    isHolding = true;
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        'electric-offset': `${last.headers.lsn}_${last.headers.op_position}`,
        'electric-up-to-date': '',
      },
      json: [...read, { headers: { control: 'up-to-date' } }],
    });
  }
  await page.route(/\/api\/shapes\/notes\?/, async (route) => {
    if (isHolding) held.push(route);
    else await answer(route);
  });
  /** Waits until the tab has read all it was given: only then does it ask for more. */
  const isWaiting = () =>
    expect.poll(() => held.length, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(0);
  return {
    isWaiting,
    hold: async () => {
      isHolding = true;
      await isWaiting();
    },
    readUntil: async (next: string) => {
      text = next;
      isHolding = false;
      await Promise.all(held.splice(0).map(answer));
    },
  };
}

/** How far the device has read the log without the edit of this text, as it keeps it. */
const keptOffset = (page: Page, text: string) =>
  page.evaluate(async (text) => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const all = await createOutboxStorage(getSignedInUser().id).taken.all();
    const taken = all.find(({ value }) => value.includes(text));
    return (taken ? JSON.parse(taken.value).sent[0].sentAt.offset : null) as string | null;
  }, text);

/** The changes that the device keeps to be sent. */
const queuedTexts = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const outbox = createOutboxStorage(getSignedInUser().id);
    const keys = (await outbox.keys()).filter((key) => key.startsWith('tx:'));
    return (await Promise.all(keys.map((key) => outbox.get(key)))) as (string | null)[];
  });

test('an edit shows after an offline restart though a slower tab read the log after a faster one', async ({
  page,
}) => {
  test.slow();
  const context = page.context();
  const slow = await slowReader(page);
  await signUp(page);
  await seedNotes(page, ['Shopping', 'Trip']);
  await waitForSyncedRow(page, 'Shopping');
  await waitForSyncedRow(page, 'Trip');
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  const ids = await page.evaluate(async () => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    const id = (text: string) =>
      [...notesCollection.values()].find((note) => JSON.stringify(note.content).includes(text)).id;
    return { shopping: id('Shopping') as string, trip: id('Trip') as string };
  });
  /** Another device changes a note. */
  const change = async (id: string, data: object) => {
    const headers = { Authorization: `Bearer ${token}` };
    const changed = await page.request.patch(`/api/notes/${id}`, { headers, data });
    expect(changed.ok()).toBe(true);
  };

  // Something for the request that is under way, which otherwise waits up to 20 seconds for it.
  const holding = slow.hold();
  await change(ids.shopping, { isPinned: true });
  await holding;
  // Another device edits the note twice, and then this one does.
  await change(ids.trip, { content: heading('Theirs, first') });
  await change(ids.trip, { content: heading('Theirs, second') });
  await page.evaluate(
    async ({ id, content }) => {
      const { updateNote } = await import('/src/lib/notes.ts');
      updateNote(id, { content });
    },
    { id: ids.trip, content: heading('Mine') },
  );
  await expect
    .poll(() => keptOffset(page, 'Mine'), { timeout: APP_LOAD_TIMEOUT })
    .toEqual(expect.any(String));
  const before = await keptOffset(page, 'Mine');

  // A tab that opens now follows the edit too, and has read both of the others.
  const second = await context.newPage();
  const fast = await slowReader(second);
  await fast.readUntil('Mine');
  await openApp(second, '/');
  await fast.isWaiting();
  await expect
    .poll(() => keptOffset(second, 'Mine'), { timeout: APP_LOAD_TIMEOUT })
    .not.toBe(before);
  const further = await keptOffset(second, 'Mine');

  // The first tab only now reads the first of them.
  await slow.readUntil('Theirs, second');
  await slow.isWaiting();
  // Nothing says when it has kept its place, if it does.
  await page.waitForTimeout(1000);
  // Soft, so that a failure also says what the next page shows.
  expect.soft(await keptOffset(page, 'Mine')).toBe(further);

  const reopened = await context.newPage();
  await reopened.route('**/api/**', (route) => route.abort());
  await Promise.all([page.close(), second.close()]);
  await openApp(reopened, '/');
  await expect(card(reopened, 'Mine')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(reopened, 'Theirs, second')).toHaveCount(0);
});

test('a change made while another tab compares its places is kept through a reload', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What the device stores does not depend on the layout; the edit above does.');
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  // It has no outbox, as the first tab keeps that.
  const other = await page.context().newPage();
  await openApp(other, '/');
  await cutOffServer(page.context());

  let hold = (_: Route) => {};
  const busy = new Promise<Route>((resolve) => {
    hold = resolve;
  });
  await other.route('**/busy', (route) => hold(route));

  // The other tab asks what is kept of a change, and is too busy to hear it until the test says so.
  // Not awaited before that: with a trace, Playwright ends a step only once it has a picture of its
  // page.
  const asked = other.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const { taken } = createOutboxStorage(getSignedInUser().id);
    await taken.take('compared', 'made up');
    const { get } = IDBObjectStore.prototype;
    await new Promise<void>((resolve) => {
      IDBObjectStore.prototype.get = function (key) {
        if (key === 'taken:compared') {
          IDBObjectStore.prototype.get = get;
          setTimeout(() => {
            // Nothing else runs in the tab until this is answered.
            const request = new XMLHttpRequest();
            request.open('GET', '/busy', false);
            request.send();
          });
          resolve();
        }
        return get.call(this, key);
      };
      (window as unknown as Comparing).comparison = taken
        .revise('compared', (value: string) => value)
        .then(() => Date.now());
    });
  });
  const held = await busy;
  await page.evaluate(async () => {
    const { updateNote } = await import('/src/lib/notes.ts');
    const { notesCollection } = await import('/src/lib/collections.ts');
    const content = [{ type: 'heading', props: { level: 3 }, content: 'Bake rye' }];
    updateNote([...notesCollection.keys()][0], { content });
  });
  await page.reload({ waitUntil: 'commit' });
  const left = await page.evaluate(() => performance.timeOrigin);
  await held.fulfill({ body: '' });
  await asked;
  // Not the card: the other tab is in line for the outbox, and may have it by now. This one would
  // not show what waits there then.
  expect(await queuedTexts(page)).toContainEqual(expect.stringContaining('Bake rye'));
  // The other tab was still at it as the first one left the page. Otherwise this shows nothing.
  const compared = await other.evaluate(() => (window as unknown as Comparing).comparison);
  expect(compared).toBeGreaterThan(left);
});
