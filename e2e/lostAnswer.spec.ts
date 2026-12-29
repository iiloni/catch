import { expect, type Page, test } from './fixtures';
import {
  card,
  caretToEnd,
  openApp,
  openNote,
  seedNotes,
  signUp,
  waitForSavedVault,
  waitForSyncedRow,
} from './helpers';
import { cutOffServer } from './serverConnection';

// Changes that reached the server while its answer was lost. They are sent again, and the server
// says that it has them (ADR 0007).

const NOT_LAYOUT =
  'What the device keeps does not depend on the layout; the edit below runs on both.';

test.beforeEach(() => test.slow());

/** The server gets the first such request, and its answer is lost. Lists what it answers to all. */
async function loseAnswer(page: Page, method: string, path: RegExp) {
  const answers: { txid: number | null }[] = [];
  await page.route(path, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    const response = await route.fetch();
    answers.push(await response.json());
    if (answers.length > 1) return route.fulfill({ response });
    await route.abort();
  });
  return answers;
}

const blockShapes = (page: Page) => cutOffServer(page, '**/api/shapes/**');

/** Waits until no change with this text is left to send. */
const waitForSent = (page: Page, text: string) =>
  expect
    .poll(
      () =>
        page.evaluate(async (text) => {
          const { createOutboxStorage } = await import('/src/lib/localStore.ts');
          const { getSignedInUser } = await import('/src/lib/auth.ts');
          const outbox = createOutboxStorage(getSignedInUser().id);
          const queued = (await outbox.keys()).filter((key) => key.startsWith('tx:'));
          const values = await Promise.all(queued.map((key) => outbox.get(key)));
          return values.some((value) => value?.includes(text));
        }, text),
      { timeout: 30_000 },
    )
    .toBe(false);

/** The app closes, and opens again without a connection. */
async function reopenOffline(page: Page) {
  const reopened = await page.context().newPage();
  await reopened.route('**/api/**', (route) => route.abort());
  await page.close();
  await openApp(reopened, '/');
  return reopened;
}

async function goOnline(page: Page) {
  await page.unroute('**/api/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
}

const pending = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
    return getSyncStatus().pending;
  });

/** Types at the end of the note's paragraph, and waits until the change is queued. */
async function typeOffline(page: Page, text: string) {
  const note = await openNote(page, 'Trip');
  await caretToEnd(note.getByText('AAA'));
  await page.keyboard.type(text);
  await expect(note.getByText('Saved on this device')).toBeVisible();
  await expect.poll(() => pending(page)).toBeGreaterThan(0);
}

/** The next edit that gets through with this text, as it was sent. */
const nextEdit = async (page: Page, text: string) => {
  const response = await page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      response.ok() &&
      (response.request().postData() ?? '').includes(text),
    { timeout: 60_000 },
  );
  return response.request().postData();
};

async function openTrip(page: Page) {
  await signUp(page);
  await seedNotes(page, [{ title: 'Trip', body: 'AAA' }]);
  await waitForSyncedRow(page, 'Trip');
}

test('an edit whose answer was lost is there after a restart offline, and in the next edit', async ({
  page,
}) => {
  await openTrip(page);
  await blockShapes(page);
  const answers = await loseAnswer(page, 'PATCH', /\/api\/notes\/[^/]+$/);
  const before = await openNote(page, 'Trip');
  await caretToEnd(before.getByText('AAA'));
  await page.keyboard.type(' BBB');
  await expect.poll(() => answers.length, { timeout: 30_000 }).toBeGreaterThan(1);
  await waitForSent(page, 'BBB');
  // The same change, not one that the server made again.
  expect(answers[0]?.txid).toEqual(expect.any(Number));
  expect(answers[1]?.txid).toBeNull();

  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Trip')).toContainText('AAA BBB');
  await typeOffline(reopened, ' CCC');
  const sent = nextEdit(reopened, 'CCC');
  await goOnline(reopened);
  // The whole note is sent, so what it lacks is gone from the server's copy.
  expect(await sent).toContain('AAA BBB CCC');
});

test('an edit made offline is there although its answer was lost after a restart', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await openTrip(page);
  const offline = await reopenOffline(page);
  await expect(card(offline, 'Trip')).toBeVisible();
  await typeOffline(offline, ' BBB');

  // The next page finds the edit in the queue and sends it.
  const online = await offline.context().newPage();
  await offline.close();
  await blockShapes(online);
  const answers = await loseAnswer(online, 'PATCH', /\/api\/notes\/[^/]+$/);
  await openApp(online, '/');
  await expect.poll(() => answers.length, { timeout: 30_000 }).toBeGreaterThan(1);
  await waitForSent(online, 'BBB');

  const reopened = await reopenOffline(online);
  await expect(card(reopened, 'Trip')).toContainText('AAA BBB');
});

test('an edit whose answer was lost is kept by the tab that sends it once its own is closed', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await openTrip(page);
  const other = await page.context().newPage();
  await openApp(other, '/');
  await expect(card(other, 'Trip')).toBeVisible();
  await blockShapes(page);
  await blockShapes(other);
  const answers = await loseAnswer(other, 'PATCH', /\/api\/notes\/[^/]+$/);
  // The server gets it from the first tab, which never hears so.
  let reached = 0;
  await page.route(/\/api\/notes\/[^/]+$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    if ((await route.fetch()).ok()) reached += 1;
    await route.abort();
  });
  const note = await openNote(page, 'Trip');
  await caretToEnd(note.getByText('AAA'));
  await page.keyboard.type(' BBB');
  await expect.poll(() => reached, { timeout: 30_000 }).toBeGreaterThan(0);
  await page.close();

  await expect.poll(() => answers.length, { timeout: 30_000 }).toBeGreaterThan(1);
  await waitForSent(other, 'BBB');
  expect(answers.map(({ txid }) => txid)).toEqual(answers.map(() => null));
  const reopened = await reopenOffline(other);
  await expect(card(reopened, 'Trip')).toContainText('AAA BBB');
});

test('an edit whose answer was lost makes way for a newer one of another device', async ({
  page,
  request,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await openTrip(page);
  const { id, token } = await page.evaluate(async () => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    return {
      id: String([...notesCollection.keys()][0]),
      token: localStorage.getItem('catch-auth-token'),
    };
  });
  await blockShapes(page);
  await loseAnswer(page, 'PATCH', /\/api\/notes\/[^/]+$/);
  const edit = (text: string) =>
    page.evaluate(
      async ({ id, text }) => {
        const { updateNote } = await import('/src/lib/notes.ts');
        const content = [
          { type: 'heading', props: { level: 3 }, content: 'Trip' },
          { type: 'paragraph', content: text },
        ];
        await updateNote(id, { content }).isPersisted.promise;
      },
      { id, text },
    );
  await edit('Mine');
  await expect(card(page, 'Trip')).toContainText('Mine');
  const newer = await request.patch(`/api/notes/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { content: [{ type: 'heading', props: { level: 3 }, content: 'Trip, theirs' }] },
  });
  expect(newer.ok()).toBe(true);

  const reopened = await page.context().newPage();
  await page.close();
  await openApp(reopened, '/');
  await expect(card(reopened, 'Trip, theirs')).toBeVisible();
  await expect(reopened.getByText('Mine', { exact: true })).toHaveCount(0);
  // Nothing puts it back.
  await reopened.waitForTimeout(2000);
  await expect(card(reopened, 'Trip, theirs')).toBeVisible();
});

test('a new note whose answer was lost is there after a restart offline', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await openTrip(page);
  await blockShapes(page);
  const answers = await loseAnswer(page, 'POST', /\/api\/notes$/);
  await seedNotes(page, ['Just made']);
  expect(answers.map(({ txid }) => txid)).toEqual([expect.any(Number), null]);

  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Just made')).toBeVisible();
});

test('a tag whose answer was lost stays when the next one is added', async ({ page, isMobile }) => {
  test.skip(isMobile, NOT_LAYOUT);
  await openTrip(page);
  await blockShapes(page);
  const tagAnswers = await loseAnswer(page, 'POST', /\/api\/tags$/);
  const answers = await loseAnswer(page, 'PATCH', /\/api\/note-tags\/[^/]+$/);
  const addTag = (page: Page, name: string) =>
    page.evaluate(async (name) => {
      const { createTag, setSecondaryTag } = await import('/src/lib/tags.ts');
      const { getSignedInUser } = await import('/src/lib/auth.ts');
      const { notesCollection } = await import('/src/lib/collections.ts');
      const tag = { name, color: null, icon: null, parentId: null };
      const { id, transaction } = createTag(getSignedInUser().id, tag);
      transaction.isPersisted.promise.catch(() => {});
      const [note] = [...notesCollection.keys()];
      return { id, note, added: Boolean(setSecondaryTag(String(note), id, true)) };
    }, name);
  const tagsOf = (page: Page, note: string) =>
    page.evaluate(async (note) => {
      const { noteTagsCollection, tagsCollection } = await import('/src/lib/collections.ts');
      const ids = noteTagsCollection.get(note)?.secondaryTagIds ?? [];
      return ids.map((id) => tagsCollection.get(id)?.name);
    }, note);

  const { note, id } = await addTag(page, 'Health');
  await expect.poll(() => answers.length, { timeout: 30_000 }).toBe(2);
  await waitForSent(page, id);
  expect(tagAnswers).toHaveLength(2);
  expect(await tagsOf(page, note)).toEqual(['Health']);

  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Trip')).toBeVisible();
  expect(await tagsOf(reopened, note)).toEqual(['Health']);
  const second = await addTag(reopened, 'Ideas');
  const sent = nextEdit(reopened, second.id);
  await goOnline(reopened);
  // The whole list is sent.
  expect(JSON.parse((await sent) ?? '')).toEqual({ secondaryTagIds: [id, second.id] });
});

test('a vault note’s edit whose answer was lost shows once unlocked after a restart offline', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  const password = 'correct horse battery';
  await signUp(page);
  await page.getByRole('button', { name: 'Open the vault' }).click();
  const gate = page.getByRole('dialog', { name: 'Vault' });
  await gate.getByLabel('Vault password').fill(password);
  await gate.getByLabel('Repeat it').fill(password);
  await gate.getByRole('button', { name: 'Create vault' }).click();
  await gate.getByRole('button', { name: 'I have saved it' }).click();
  await expect(page.getByRole('heading', { name: 'Vault', exact: true })).toBeVisible();
  await waitForSavedVault(page);
  const save = (title: string) =>
    page.evaluate(async (title) => {
      const { createNote, updateNote } = await import('/src/lib/notes.ts');
      const { vaultNotesCollection } = await import('/src/lib/collections.ts');
      const { getSignedInUser } = await import('/src/lib/auth.ts');
      const content = [{ type: 'heading', props: { level: 3 }, content: title }];
      const [id] = [...vaultNotesCollection.keys()];
      if (id) await updateNote(id, { content }).isPersisted.promise;
      else
        await createNote({ userId: getSignedInUser().id, vault: true, content }).transaction
          .isPersisted.promise;
    }, title);
  await save('Sealed before');
  await expect(card(page, 'Sealed before')).toBeVisible();
  await blockShapes(page);
  const answers = await loseAnswer(page, 'PATCH', /\/api\/vault\/notes\/[^/]+$/);
  await save('Sealed after');
  expect(answers.map(({ txid }) => txid)).toEqual([expect.any(Number), null]);

  // What the device keeps of it cannot be read.
  const kept = await page.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const outbox = createOutboxStorage(getSignedInUser().id);
    return JSON.stringify(await Promise.all((await outbox.keys()).map((key) => outbox.get(key))));
  });
  expect(kept).not.toContain('Sealed');

  const reopened = await reopenOffline(page);
  await reopened.getByRole('button', { name: 'Open the vault' }).click();
  const locked = reopened.getByRole('dialog', { name: 'Vault' });
  await locked.getByLabel('Vault password').fill(password);
  await locked.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(card(reopened, 'Sealed after')).toBeVisible();
  await expect(card(reopened, 'Sealed before')).toBeHidden();
});
