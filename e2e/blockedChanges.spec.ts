import { API_PROTOCOL_HEADER } from '../packages/shared/src/protocol';
import { expect, type Page, type Route, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  openNote,
  reloadApp,
  seedNotes,
  signUp,
  waitForSyncedRow,
} from './helpers';

// Something in front of the server can refuse a change that the server never saw (ADR 0007).

const NOT_LAYOUT = 'The outbox does not depend on the layout; the tests below run on both.';

const uuid = () =>
  `019bd4c0-0000-7000-8000-${Math.floor(Math.random() * 16 ** 12)
    .toString(16)
    .padStart(12, '0')}`;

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
      );
    },
    { before, title },
  );

const pending = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
    return Number(getSyncStatus().pending);
  });

const allSent = (page: Page) =>
  expect.poll(() => pending(page), { timeout: APP_LOAD_TIMEOUT }).toBe(0);

/**
 * Has the outbox try again now, as returning to the app does, rather than after its wait. While a try
 * is under way it has one more follow if that fails, however often this is called.
 */
const retry = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));

/**
 * How many tries of the change first in line have failed. A refused one ends only once the device has
 * asked whether the server is there.
 */
const failedTries = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const outbox = createOutboxStorage(getSignedInUser().id);
    const writes = await Promise.all((await outbox.keys()).map((key) => outbox.get(key)));
    return Math.max(0, ...writes.map((write) => JSON.parse(write ?? '{}').retryCount ?? 0));
  });

const unsaved = (page: Page) => page.getByText('A change could not be saved');
const blocked = (page: Page) => page.getByRole('button', { name: /^Blocked/ });
const details = (page: Page) => page.getByRole('dialog', { name: 'Blocked change' });

const page403 = {
  status: 403,
  contentType: 'text/html',
  body: '<html><h1>Request blocked</h1></html>',
};

/** Has a proxy refuse the changes with this method to these paths, until it is let go. */
async function refuse(page: Page, method: string, url: string, answer: object = page403) {
  const handler = (route: Route) =>
    route.request().method() === method ? route.fulfill(answer) : route.fallback();
  await page.route(url, handler);
  return () => page.unroute(url, handler);
}

async function discard(page: Page, lost: string) {
  await details(page).getByRole('button', { name: 'Discard change…' }).click();
  await expect(details(page)).toContainText(lost);
  await expect(details(page)).toContainText('It cannot be brought back.');
  await details(page).getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(details(page)).toBeHidden();
  await expect(blocked(page)).toBeHidden();
}

/** Has a rule refuse the text of one note, which looks like an attack to it, with another note behind. */
async function blockOneOfTwo(page: Page) {
  await signUp(page);
  await seedNotes(page, ['Simmer stock', 'Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  await page.route('**/api/notes/*', (route) =>
    route.request().postData()?.includes('<script>') ? route.fulfill(page403) : route.fallback(),
  );
  await retitle(page, 'Bake bread', 'Bake <script>');
  await retitle(page, 'Simmer stock', 'Simmer broth');
  await expect(blocked(page)).toHaveAccessibleName('Blocked, 2 changes waiting');
}

/** Presses Discard while the blocked change is on its way once more. Returns how to end that. */
async function discardWhileSending(page: Page) {
  await blocked(page).click();
  await details(page).getByRole('button', { name: 'Discard change…' }).click();
  const sent = Promise.withResolvers<Route>();
  await page.route('**/api/notes/*', (route) => sent.resolve(route), { times: 1 });
  await retry(page);
  const route = await sent.promise;
  await details(page).getByRole('button', { name: 'Discard', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { createOutboxStorage } = await import('/src/lib/localStore.ts');
        const { getSignedInUser } = await import('/src/lib/auth.ts');
        const outbox = createOutboxStorage(getSignedInUser().id);
        const writes = await Promise.all((await outbox.keys()).map((key) => outbox.get(key)));
        return writes.filter((write) => write?.includes('"discarded":')).length;
      }),
    )
    .toBe(1);
  return route;
}

const proxyAnswers = [400, 403, 404, 413].flatMap((status) => [
  { status, contentType: 'text/html', body: `<html><h1>${status}</h1>nginx</html>` },
  { status, contentType: 'application/json', body: '{"message":"Request blocked"}' },
  // Only the missing mark tells this one from a refusal of the server's.
  { status, contentType: 'application/json', body: '{"error":"Request blocked"}' },
]);

test.beforeEach(() => test.slow());

test('a change that a proxy refuses is kept, and sent once it lets it through', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  let answered = 0;
  await page.route('**/api/notes/*', (route) => {
    const answer = proxyAnswers[answered];
    if (!answer) return route.continue();
    answered += 1;
    return route.fulfill(answer);
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  for (let count = 1; count <= proxyAnswers.length; count += 1) {
    await expect.poll(() => answered).toBeGreaterThanOrEqual(count);
    await expect.poll(() => failedTries(page)).toBeGreaterThanOrEqual(count);
    await expect(card(page, 'Bake rye')).toBeVisible();
    expect(await pending(page)).toBe(1);
    await retry(page);
  }
  await waitForSyncedRow(page, 'Bake rye');
  await allSent(page);
  await expect(blocked(page)).toBeHidden();
  await expect(unsaved(page)).toBeHidden();
});

for (const [end, sign] of [
  ['refused', 'online'],
  ['refused', 'visibilitychange'],
  ['lost', 'online'],
] as const)
  test(`a change goes at once if ${sign} comes while a try is being ${end}`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, NOT_LAYOUT);
    await signUp(page);
    await seedNotes(page, ['Bake bread']);
    await waitForSyncedRow(page, 'Bake bread');
    const FAILURES = 5;
    let tries = 0;
    let endedAt = 0;
    let nextAt = 0;
    await page.route('**/api/notes/*', async (route) => {
      tries += 1;
      if (tries < FAILURES) return route.fulfill(page403);
      if (tries > FAILURES) {
        nextAt ||= Date.now();
        return route.continue();
      }
      // The request has left and has no answer yet.
      await page.evaluate((sign) => {
        const target = sign === 'online' ? window : document;
        target.dispatchEvent(new Event(sign));
      }, sign);
      endedAt = Date.now();
      return end === 'refused' ? route.fulfill(page403) : route.abort('connectionreset');
    });
    await retitle(page, 'Bake bread', 'Bake rye');
    for (let count = 1; count < FAILURES; count += 1) {
      await expect.poll(() => failedTries(page)).toBeGreaterThanOrEqual(count);
      await retry(page);
    }
    // By itself the outbox would wait another 16 seconds or more.
    await expect.poll(() => nextAt, { timeout: 12_000 }).toBeGreaterThan(0);
    expect(nextAt - endedAt).toBeLessThan(5000);
    await waitForSyncedRow(page, 'Bake rye');
    await allSent(page);
    expect(tries).toBe(FAILURES + 1);
    await expect(blocked(page)).toBeHidden();
    await expect(unsaved(page)).toBeHidden();
  });

for (const [name, answer] of [
  ['a sign-in page', { status: 200, contentType: 'text/html', body: '<h1>Welcome</h1>' }],
  ['a sign-in page that refuses', { ...page403, body: '<h1>Welcome</h1>' }],
  [
    'a proxy whose server restarts',
    { status: 404, contentType: 'text/plain', body: '404 page not found' },
  ],
] as const)
  test(`${name} in place of the server reads as offline, never as blocked`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, NOT_LAYOUT);
    await signUp(page);
    await seedNotes(page, ['Bake bread']);
    await waitForSyncedRow(page, 'Bake bread');
    await page.evaluate(async () => {
      const { getSyncStatus, subscribeToSyncStatus } = await import('/src/lib/syncStatus.ts');
      const seen: string[] = [];
      Object.assign(window, { blockedSeen: seen });
      subscribeToSyncStatus(() => {
        const { blocked } = getSyncStatus();
        if (blocked) seen.push(blocked.label);
      });
    });
    // From the moment the change is on its way: the app had just found the server there.
    let isAway = true;
    let refused = 0;
    await page.route('**/api/**', (route) => {
      if (isAway && route.request().method() === 'PATCH') refused += 1;
      return isAway && refused > 0 ? route.fulfill(answer) : route.fallback();
    });
    await retitle(page, 'Bake bread', 'Bake rye');
    const offline = page.getByRole('button', { name: 'Offline, 1 change waiting' });
    await expect(offline).toBeVisible();
    const check = page.waitForResponse('**/api/compatibility');
    await retry(page);
    await check;
    await expect(offline).toBeVisible();
    await expect(card(page, 'Bake rye')).toBeVisible();

    isAway = false;
    await retry(page);
    await waitForSyncedRow(page, 'Bake rye');
    await allSent(page);
    expect(
      await page.evaluate(() => (window as unknown as { blockedSeen: string[] }).blockedSeen),
    ).toEqual([]);
    await expect(unsaved(page)).toBeHidden();
  });

test('a released server that does not mark its answers can still refuse a change', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await page.route(/\/api\/(compatibility|notes|tags)/, async (route) => {
    const response = await route.fetch();
    const { [API_PROTOCOL_HEADER.toLowerCase()]: mark, ...headers } = response.headers();
    expect(mark).toBeTruthy();
    await route.fulfill({ response, headers });
  });
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  // What a proxy says without a reason is no refusal here either.
  let answered = 0;
  await page.route('**/api/notes/*', (route) => {
    answered += 1;
    return answered > 1 ? route.fallback() : route.fulfill(page403);
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect.poll(() => answered).toBeGreaterThan(1);
  await waitForSyncedRow(page, 'Bake rye');
  await expect(unsaved(page)).toBeHidden();

  // The server's own refusal, of a tag under one that nobody has, does not hold up the next change.
  await page.evaluate(
    async ([id, parentId]) => {
      const { tagsCollection, write } = await import('/src/lib/collections.ts');
      const { getSignedInUser } = await import('/src/lib/auth.ts');
      const tag = { id, parentId, name: 'Lost', icon: null, color: null };
      write(() => {
        tagsCollection.insert({ ...tag, userId: getSignedInUser().id });
      }).isPersisted.promise.catch(() => {});
    },
    [uuid(), uuid()],
  );
  await retitle(page, 'Bake rye', 'Bake a loaf');
  await expect(unsaved(page)).toBeVisible();
  await waitForSyncedRow(page, 'Bake a loaf');
  await allSent(page);
});

test('a blocked change says so, also after a reload, and can be discarded to send the ones after it', async ({
  page,
}) => {
  await signUp(page);
  await seedNotes(page, ['Simmer stock', 'Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  // Only the text of the one note: a rule that takes it for an attack.
  await page.route('**/api/notes/*', (route) =>
    route.request().postData()?.includes('<script>') ? route.fulfill(page403) : route.fallback(),
  );
  await retitle(page, 'Bake bread', 'Bake <script>');
  await retitle(page, 'Simmer stock', 'Simmer broth');
  await expect(blocked(page)).toHaveAccessibleName('Blocked, 2 changes waiting');
  await page.reload();
  await expect(blocked(page)).toHaveAccessibleName('Blocked, 2 changes waiting', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(card(page, 'Bake <script>')).toBeVisible();

  await blocked(page).click();
  await expect(details(page)).toContainText('Note “Bake <script>”');
  await discard(page, 'This change is undone.');
  await expect(card(page, 'Bake bread')).toBeVisible();
  await waitForSyncedRow(page, 'Simmer broth');
  await allSent(page);
  await expect(unsaved(page)).toBeHidden();
});

test('a discard is not forgotten when the page reloads right after it', async ({ page }) => {
  await blockOneOfTwo(page);
  await discardWhileSending(page);
  // Sent again, it would get through now. The routes stay: without them the one on its way would too.
  const again: string[] = [];
  await page.route('**/api/notes/*', (route) => {
    if (route.request().postData()?.includes('<script>')) again.push(route.request().url());
    return route.continue();
  });
  await reloadApp(page);
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(page, 'Simmer broth');
  await allSent(page);
  await expect(card(page, 'Bake <script>')).toBeHidden();
  await waitForSyncedRow(page, 'Bake bread');
  expect(again).toEqual([]);
  await expect(unsaved(page)).toBeHidden();
});

test('a discard holds when the connection goes right after it', async ({ page, context }) => {
  await blockOneOfTwo(page);
  const sending = await discardWhileSending(page);
  await context.setOffline(true);
  await sending.abort('internetdisconnected');
  await expect(card(page, 'Bake bread')).toBeVisible();
  await expect(card(page, 'Simmer broth')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Offline, 1 change waiting' })).toBeVisible();
  await context.setOffline(false);
  await waitForSyncedRow(page, 'Simmer broth');
  await allSent(page);
  await waitForSyncedRow(page, 'Bake bread');
  await expect(unsaved(page)).toBeHidden();
});

test('a change that gets through before it is discarded stays, and a notice says so', async ({
  page,
}) => {
  await blockOneOfTwo(page);
  const sending = await discardWhileSending(page);
  await sending.continue();
  await expect(page.getByText('The change was saved')).toBeVisible();
  await expect(page.getByText('It got through before it was discarded.')).toBeVisible();
  await expect(card(page, 'Bake <script>')).toBeVisible();
  await waitForSyncedRow(page, 'Bake <script>');
  await waitForSyncedRow(page, 'Simmer broth');
  await allSent(page);
});

test('discarding a new note takes what was done to it since', async ({ page, isMobile }) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Simmer stock']);
  await waitForSyncedRow(page, 'Simmer stock');
  await refuse(page, 'POST', '**/api/notes');
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && !request.url().endsWith('/api/notes'))
      sent.push(request.url());
  });
  await page.evaluate(async () => {
    const { createNote, setNotePinned } = await import('/src/lib/notes.ts');
    const { createTag, setPrimaryTag } = await import('/src/lib/tags.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const userId = getSignedInUser().id;
    const content = [{ type: 'heading', props: { level: 3 }, content: 'Bake bread' }];
    const { id, transaction } = createNote({ userId, content });
    transaction.isPersisted.promise.catch(() => {});
    setNotePinned(id, true);
    const tag = createTag(userId, { name: 'Kitchen', parentId: null, icon: null, color: null });
    setPrimaryTag(id, tag.id);
  });
  await retitle(page, 'Bake bread', 'Bake rye');
  await retitle(page, 'Simmer stock', 'Simmer broth');
  await blocked(page).click();
  await expect(details(page)).toContainText('Note “Bake bread”');
  await discard(page, 'so all of it is deleted');
  await expect(card(page, 'Bake rye')).toBeHidden();
  await waitForSyncedRow(page, 'Simmer broth');
  await allSent(page);
  await expect(unsaved(page)).toBeHidden();
  // The tag, which stands by itself, and the other note.
  expect(sent.filter((url) => /\/api\/(notes|tags|note-tags)/.test(url))).toHaveLength(2);
});

test('a file over a proxy’s limit is kept, and leaves its note when it is discarded', async ({
  page,
}) => {
  await signUp(page);
  await seedNotes(page, ['Receipts']);
  await waitForSyncedRow(page, 'Receipts');
  await refuse(page, 'PUT', '**/api/attachments/*/content', {
    status: 413,
    contentType: 'text/html',
    body: '<html><h1>413 Request Entity Too Large</h1>nginx</html>',
  });
  await openNote(page, 'Receipts');
  await page.getByRole('button', { name: 'Attach files', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Add attachment' });
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    picker.getByRole('button', { name: 'Files', exact: true }).click(),
  ]);
  await chooser.setFiles({ name: 'scan.txt', mimeType: 'text/plain', buffer: Buffer.from('scan') });
  const files = page.getByRole('region', { name: 'Media' }).locator('[data-attachment]');
  await expect(files).toHaveCount(1);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();

  await blocked(page).click();
  await expect(details(page)).toContainText('File “scan.txt”');
  await discard(page, 'it is deleted and leaves its note');
  await allSent(page);
  await expect(unsaved(page)).toBeHidden();
  await expect(page.getByText('could not be uploaded')).toBeHidden();
  // Neither this device nor the server, which had been told of the file, has it any more.
  await page.reload();
  await expect(card(page, 'Receipts')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await openNote(page, 'Receipts');
  await expect(files).toHaveCount(0);
  await expect(page.locator('.note-editor')).not.toContainText('scan.txt');
});

test('a blocked vault note is not named', async ({ page }) => {
  await signUp(page);
  await page.evaluate(async () => {
    const { createVault, enterVault } = await import('/src/lib/vault.ts');
    await createVault('correct horse battery', false);
    enterVault();
  });
  await expect(page.getByRole('heading', { level: 1, name: 'Vault', exact: true })).toBeVisible();
  await refuse(page, 'POST', '**/api/vault/notes');
  const logged: string[] = [];
  page.on('console', (message) => logged.push(message.text()));
  await page.evaluate(async () => {
    const { createNote } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const content = [{ type: 'heading', props: { level: 3 }, content: 'Passport number' }];
    createNote({
      userId: getSignedInUser().id,
      vault: true,
      content,
    }).transaction.isPersisted.promise.catch(() => {});
  });
  await expect(card(page, 'Passport number')).toBeVisible();
  await blocked(page).click();
  await expect(details(page)).toContainText('A vault note');
  await expect(details(page)).not.toContainText('Passport');
  await discard(page, 'so all of it is deleted');
  await expect(card(page, 'Passport number')).toBeHidden();
  await allSent(page);
  await expect(unsaved(page)).toBeHidden();
  expect(logged.filter((text) => text.includes('Passport'))).toEqual([]);
});

test('a second tab undoes a change it cannot keep, and does not claim the first tab’s', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'A phone shows one tab at a time.');
  await signUp(page);
  await seedNotes(page, ['Simmer stock', 'Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  const tab = await context.newPage();
  await tab.goto('/');
  await expect(card(tab, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await refuse(page, 'PATCH', '**/api/notes/*');
  await refuse(tab, 'PATCH', '**/api/notes/*');
  await retitle(page, 'Bake bread', 'Bake rye');
  await expect(blocked(page)).toBeVisible();

  await retitle(tab, 'Simmer stock', 'Simmer broth');
  await expect(
    tab.getByText('Something between this device and your server refused it.'),
  ).toBeVisible();
  await expect(card(tab, 'Simmer stock')).toBeVisible();
  await expect(blocked(tab)).toBeHidden();
  await expect(blocked(page)).toBeVisible();
});
