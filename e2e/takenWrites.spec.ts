import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
  createNote,
  openNote,
  seedNotes,
  signUp,
  waitForSavedVault,
  waitForSyncedRow,
} from './helpers';

// Changes the server has taken, and whose rows the device has not saved yet (ADR 0007).

const pinnedHeading = (page: Page) => page.getByRole('heading', { name: 'Pinned', exact: true });

/** The account's only note, as the server has it. */
const noteId = (page: Page) =>
  page.evaluate(async () => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    return String([...notesCollection.keys()][0]);
  });

const setPinned = (page: Page, isPinned: boolean) =>
  page.evaluate(async (isPinned) => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    const { setNotePinned } = await import('/src/lib/notes.ts');
    setNotePinned([...notesCollection.keys()][0], isPinned);
  }, isPinned);

const accepted = (page: Page, text: string) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      response.ok() &&
      (response.request().postData() ?? '').includes(text),
  );

/** Whether this tab, of those open for its account, is the one that keeps the queue. */
const keepsQueue = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
    return !getSyncStatus().sharedTab;
  });

/**
 * Waits until this tab has no change left to send, and none in the queue it may keep. Each one
 * holds up the next for 30 seconds when its stream does not bring it back.
 */
const waitForQueue = (page: Page, timeout = 15_000) =>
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
      { timeout },
    )
    .toBe(0);

/**
 * Waits until the device keeps the edit with this text as taken, which takes it out of the queue in
 * the same step. Not for an empty queue: the history of a note's first edit comes right behind it.
 */
const waitForTaken = (page: Page, text: string) =>
  expect
    .poll(() =>
      page.evaluate(async (text) => {
        const { createOutboxStorage } = await import('/src/lib/localStore.ts');
        const { getSignedInUser } = await import('/src/lib/auth.ts');
        const taken = await createOutboxStorage(getSignedInUser().id).taken.all();
        return taken.some(({ value }) => value.includes(text));
      }, text),
    )
    .toBe(true);

const takenCount = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    return (await createOutboxStorage(getSignedInUser().id).taken.all()).length;
  });

/** Has the device's database take this long for each statement, from the next load on. */
const slowDatabase = (page: Page, ms: number) =>
  page.addInitScript((ms) => {
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (this: Worker, ...message: unknown[]) {
      setTimeout(() => Reflect.apply(postMessage, this, message), ms);
    };
  }, ms);

/** The app closes, and opens again without a connection. */
async function reopenOffline(page: Page, statementMs = 0) {
  const reopened = await page.context().newPage();
  if (statementMs) await slowDatabase(reopened, statementMs);
  await reopened.route('**/api/**', (route) => route.abort());
  await page.close();
  await reopened.goto('/');
  return reopened;
}

/** The requests that change a note, from every tab from here on. */
function watchWrites(page: Page) {
  const sent: string[] = [];
  page.context().on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/notes/'))
      sent.push(request.postData() ?? '');
  });
  return sent;
}

const VAULT_PASSWORD = 'correct horse battery';

async function createVault(page: Page) {
  await page.getByRole('button', { name: 'Open the vault' }).click();
  const gate = page.getByRole('dialog', { name: 'Vault' });
  await gate.getByLabel('Vault password').fill(VAULT_PASSWORD);
  await gate.getByLabel('Repeat it').fill(VAULT_PASSWORD);
  await gate.getByRole('button', { name: 'Create vault' }).click();
  await gate.getByRole('button', { name: 'I have saved it' }).click();
  await expect(page.getByRole('heading', { name: 'Vault', exact: true })).toBeVisible();
  await waitForSavedVault(page);
}

async function unlockVault(page: Page) {
  await page.getByRole('button', { name: 'Open the vault' }).click({ timeout: APP_LOAD_TIMEOUT });
  const locked = page.getByRole('dialog', { name: 'Vault' });
  await locked.getByLabel('Vault password').fill(VAULT_PASSWORD);
  await locked.getByRole('button', { name: 'Unlock', exact: true }).click();
}

const NOT_LAYOUT =
  'What the device keeps does not depend on the layout; the edit below runs on both.';

test.beforeEach(() => test.slow());

test('a change the server took is not sent again over a newer one after a restart', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Pinned here']);
  await waitForSyncedRow(page, 'Pinned here');
  const id = await noteId(page);
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));

  // The server takes the pin, whose stream does not bring it back.
  await page.context().route('**/api/shapes/**', (route) => route.abort());
  const taken = accepted(page, 'isPinned');
  await setPinned(page, true);
  await taken;
  await waitForQueue(page);
  const reopened = await page.context().newPage();
  await page.close();

  // Another device takes the pin off again.
  const unpinned = await reopened.request.patch(`/api/notes/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { isPinned: false },
  });
  expect(unpinned.ok()).toBe(true);

  const sent = watchWrites(reopened);
  await reopened.context().unroute('**/api/shapes/**');
  await reopened.goto('/');
  await expect(card(reopened, 'Pinned here')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(pinnedHeading(reopened)).toBeHidden({ timeout: 15_000 });
  await reopened.waitForTimeout(2000);
  expect(sent).toEqual([]);
  await expect(pinnedHeading(reopened)).toBeHidden();
});

test('a write whose connection drops halfway is not sent again from its start', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Second', 'First']);
  await waitForSyncedRow(page, 'First');
  await waitForSyncedRow(page, 'Second');
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  const context = page.context();

  // The server takes the first change of the two, and the second does not reach it.
  const { first, second } = await page.evaluate(async () => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    const id = (text: string) =>
      [...notesCollection.values()].find((note) => JSON.stringify(note.content).includes(text)).id;
    return { first: id('First'), second: id('Second') };
  });
  await context.route(`**/api/notes/${second}`, (route) => route.abort());
  const dropped = page.waitForEvent('requestfailed', (request) => request.url().includes(second));
  await page.evaluate(
    async (ids) => {
      const { notesCollection, write } = await import('/src/lib/collections.ts');
      write(() => {
        for (const id of ids)
          notesCollection.update(id, (note) => {
            note.isPinned = true;
          });
      });
    },
    [first, second],
  );
  await dropped;
  // What failed is stored for the next try.
  await page.waitForTimeout(500);
  const reopened = await context.newPage();
  await page.close();

  // Another device takes the first pin off again.
  const unpinned = await reopened.request.patch(`/api/notes/${first}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { isPinned: false },
  });
  expect(unpinned.ok()).toBe(true);

  await context.unroute(`**/api/notes/${second}`);
  const urls: string[] = [];
  context.on('request', (request) => {
    if (request.method() === 'PATCH') urls.push(request.url());
  });
  await reopened.goto('/');
  await expect(card(reopened, 'Second')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await waitForQueue(reopened, 40_000);
  expect(urls.map((url) => url.split('/').at(-1))).toEqual([second]);
  await expect
    .poll(() =>
      reopened.evaluate(
        async (ids) => {
          const { notesCollection } = await import('/src/lib/collections.ts');
          return ids.map((id) => notesCollection.get(id).isPinned);
        },
        [first, second],
      ),
    )
    .toEqual([false, true]);
});

for (const [device, statementMs] of [
  ['', 0],
  // The page used to open before the device had said how old its rows were.
  [' on a device whose database is slow', 150],
] as const)
  test(`an edit the server has is kept when the note is next edited offline${device}`, async ({
    page,
  }) => {
    await signUp(page);
    await seedNotes(page, [{ title: 'Trip', body: 'AAA' }]);
    await waitForSyncedRow(page, 'Trip');

    // The server takes the edit, whose stream does not bring it back.
    await page.route('**/api/shapes/**', (route) => route.abort());
    const before = await openNote(page, 'Trip');
    await caretToEnd(before.getByText('AAA'));
    const saved = accepted(page, 'BBB');
    await page.keyboard.type(' BBB');
    await saved;
    await waitForTaken(page, 'AAA BBB');

    const reopened = await reopenOffline(page, statementMs);
    const after = await openNote(reopened, 'Trip');
    await caretToEnd(after.getByText('AAA'));
    await reopened.keyboard.type(' CCC');
    await expect(after.getByText('Saved on this device')).toBeVisible();
    // The edit is in the queue by then, not only typed.
    await expect
      .poll(() =>
        reopened.evaluate(async () => {
          const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
          return getSyncStatus().pending;
        }),
      )
      .toBeGreaterThan(0);

    const sent = reopened.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        response.ok() &&
        (response.request().postData() ?? '').includes('CCC'),
      { timeout: 60_000 },
    );
    await reopened.unroute('**/api/**');
    await reopened.evaluate(() => window.dispatchEvent(new Event('online')));
    // The whole note is sent, so what it lacks is gone from the server's copy.
    expect((await sent).request().postData()).toContain('AAA BBB CCC');
  });

test('a note made before the first sync is there after a restart offline', async ({ page }) => {
  // Nothing has streamed when the server takes the note, nor does it afterwards.
  await page.route('**/api/shapes/**', (route) => route.abort());
  await signUp(page);
  await createNote(page, 'Made at once');
  await waitForTaken(page, 'Made at once');

  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Made at once')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // It is still there on the page after that, and gives way to the server's row in the end.
  await reopened.reload();
  await expect(card(reopened, 'Made at once')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await reopened.unroute('**/api/**');
  await reopened.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitForSyncedRow(reopened, 'Made at once');
  await expect(card(reopened, 'Made at once')).toHaveCount(1);
  await expect.poll(() => takenCount(reopened)).toBe(0);
});

test('a tag, a column and an edit made before the first sync show after a restart offline', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await page.route('**/api/shapes/**', (route) => route.abort());
  await signUp(page);
  await page.evaluate(async () => {
    const collections = await import('/src/lib/collections.ts');
    const { createNote } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const userId = getSignedInUser().id;
    const heading = (text: string) => [
      { type: 'heading', props: { level: 3 }, content: [{ type: 'text', text, styles: {} }] },
    ];
    const { id } = createNote({ userId, content: heading('First text') });
    // Ids are UUIDv7, as the note's is.
    const tagId = `${id.slice(0, -4)}aaaa`;
    collections.write(() => {
      collections.notesCollection.update(id, (note) => {
        note.content = heading('Second text');
      });
      const tag = { id: tagId, userId, name: 'Health', color: null, icon: null, parentId: null };
      collections.tagsCollection.insert(tag);
      const assignment = { id, userId, primaryTagId: tagId, secondaryTagIds: [] };
      collections.noteTagsCollection.insert(assignment);
      const column = { id: `${id.slice(0, -4)}bbbb`, userId, name: 'Later', color: 'blue' };
      collections.boardColumnsCollection.insert({ ...column, position: 'a0' });
    });
  });
  // Each write waits half a minute for its stream.
  await waitForQueue(page, 120_000);

  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Second text')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(reopened, 'Second text').getByText('Health')).toBeVisible();
  const columns = await reopened.evaluate(async () => {
    const { boardColumnsCollection } = await import('/src/lib/collections.ts');
    return [...boardColumnsCollection.values()].map(({ name }) => name);
  });
  expect(columns).toEqual(['Later']);
});

test('a change the server has is not sent again when its tab closes and another takes over', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Pinned and unpinned']);
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(card(tab, 'Pinned and unpinned')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  // The server takes the first tab's change, whose stream does not bring it back.
  await page.route('**/api/shapes/**', (route) => route.abort());
  await setPinned(page, true);
  await expect(pinnedHeading(tab)).toBeVisible({ timeout: 15_000 });
  await setPinned(tab, false);
  await expect(pinnedHeading(tab)).toBeHidden();
  await waitForQueue(tab);

  const sent = watchWrites(tab);
  await page.close();
  // The other tab takes over the queue, and by then would have sent what it found in it.
  await expect.poll(() => keepsQueue(tab), { timeout: 20_000 }).toBe(true);
  await waitForQueue(tab);
  expect(sent).toEqual([]);
  await expect(pinnedHeading(tab)).toBeHidden();
});

test('a tag and a reminder the server has show after a restart offline', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Dentist']);
  await waitForSyncedRow(page, 'Dentist');
  await page.evaluate(async () => {
    const { createTag } = await import('/src/lib/tags.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const tag = { name: 'Health', color: null, icon: null, parentId: null };
    await createTag(getSignedInUser().id, tag).transaction.isPersisted.promise;
    const { notesCollection } = await import('/src/lib/collections.ts');
    const { setReminder } = await import('/src/lib/reminders.ts');
    const [note] = [...notesCollection.values()];
    const later = { startsAt: '2036-05-05T09:30', timeZone: 'Europe/Helsinki' };
    await setReminder(note, { ...later, floating: false, recurrence: null }).isPersisted.promise;
  });
  await page.route('**/api/shapes/**', (route) => route.abort());
  const startsAt = await page.evaluate(async () => {
    const { notesCollection, tagsCollection } = await import('/src/lib/collections.ts');
    const { setPrimaryTags } = await import('/src/lib/tags.ts');
    const { setReminder } = await import('/src/lib/reminders.ts');
    const [note] = [...notesCollection.values()];
    setPrimaryTags([note.id], [...tagsCollection.keys()][0]);
    const startsAt = '2036-05-04T09:30';
    const timeZone = 'Europe/Helsinki';
    setReminder(note, { startsAt, timeZone, floating: false, recurrence: null });
    return startsAt;
  });
  await waitForQueue(page, 80_000);

  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Dentist')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // What the page has as it opens: the phone's alarms are set from it.
  const state = await reopened.evaluate(async () => {
    const { notesCollection, noteTagsCollection, remindersCollection } = await import(
      '/src/lib/collections.ts'
    );
    const { unsyncedChanges } = await import('/src/lib/accounts.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const [id] = [...notesCollection.keys()];
    return {
      tagId: noteTagsCollection.get(id)?.primaryTagId,
      startsAt: remindersCollection.get(id)?.startsAt,
      // What it rings by, which the server works out.
      nextAt: remindersCollection.get(id)?.nextAt,
      // Signing out would lose nothing.
      unsynced: await unsyncedChanges({ user: getSignedInUser() }),
    };
  });
  expect(state).toEqual({ tagId: expect.any(String), startsAt, nextAt: startsAt, unsynced: 0 });
  // The tag is an ordinary saved row, which can come in after the note's.
  await expect
    .poll(() =>
      reopened.evaluate(async (id) => {
        const { tagsCollection } = await import('/src/lib/collections.ts');
        return tagsCollection.get(id)?.name;
      }, state.tagId),
    )
    .toBe('Health');
});

test('a color takes the main tag off for good, and leaves one chosen later alone', async ({
  page,
  request,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await seedNotes(page, ['Dentist']);
  await waitForSyncedRow(page, 'Dentist');
  const id = await noteId(page);
  const [health, ideas] = await page.evaluate(async () => {
    const { createTag } = await import('/src/lib/tags.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const made: string[] = [];
    for (const name of ['Health', 'Ideas']) {
      const tag = { name, color: null, icon: null, parentId: null };
      const { id, transaction } = createTag(getSignedInUser().id, tag);
      await transaction.isPersisted.promise;
      made.push(id);
    }
    return made;
  });
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  /** Another device chooses the note's main tag. */
  const chooseElsewhere = async (primaryTagId: string | undefined) => {
    const headers = { Authorization: `Bearer ${token}` };
    const data = { primaryTagId };
    const response = await request.patch(`/api/note-tags/${id}`, { headers, data });
    expect(response.status()).toBe(200);
  };
  const setColor = (color: string) =>
    page.evaluate(
      async ({ id, color }) => {
        const { setNoteColor } = await import('/src/lib/notes.ts');
        setNoteColor(id, color);
      },
      { id, color },
    );
  const tagOn = (page: Page, name: string) =>
    card(page, 'Dentist').getByRole('button', { name, exact: true });

  // “No color” leaves the note's own color as it is, so the tag's request is all that is sent.
  await chooseElsewhere(health);
  await expect(tagOn(page, 'Health')).toBeVisible();
  await setColor('default');
  await expect(tagOn(page, 'Health')).toHaveCount(0);
  await waitForQueue(page);
  await page.reload();
  await expect(card(page, 'Dentist')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const fromServer = () =>
    page.evaluate(async (id) => {
      const { noteTagsCollection } = await import('/src/lib/collections.ts');
      await noteTagsCollection.stateWhenReady();
      return noteTagsCollection._state.syncedData.get(id)?.primaryTagId;
    }, id);
  await expect.poll(fromServer).toBeNull();
  await expect(tagOn(page, 'Health')).toHaveCount(0);

  // A plain color. What another device chooses right after shows at once, although this one
  // sends nothing more, and still does on the next page.
  await chooseElsewhere(health);
  await expect(tagOn(page, 'Health')).toBeVisible();
  await setColor('red');
  await expect(tagOn(page, 'Health')).toHaveCount(0);
  await waitForQueue(page);
  await chooseElsewhere(ideas);
  await expect(tagOn(page, 'Ideas')).toBeVisible();
  await page.reload();
  await expect(tagOn(page, 'Ideas')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  // The app closes after the server took a color, before that streams back.
  await page.route('**/api/shapes/**', (route) => route.abort());
  await setColor('green');
  await waitForQueue(page, 80_000);
  const reopened = await reopenOffline(page);
  await expect(card(reopened, 'Dentist')).toHaveAttribute('data-note-color', 'green', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(tagOn(reopened, 'Ideas')).toHaveCount(0);
});

test('a vault note’s edit is kept sealed, and shows once unlocked after a restart offline', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await signUp(page);
  await createVault(page);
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
  await page.route('**/api/shapes/**', (route) => route.abort());
  await save('Sealed after');
  await expect(card(page, 'Sealed after')).toBeVisible();
  await waitForQueue(page, 80_000);

  // What the device keeps of it cannot be read.
  const kept = await page.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    return JSON.stringify(await createOutboxStorage(getSignedInUser().id).taken.all());
  });
  expect(kept).toContain('vaultNotes');
  expect(kept).not.toContain('Sealed');

  const reopened = await reopenOffline(page);
  await unlockVault(reopened);
  await expect(card(reopened, 'Sealed after')).toBeVisible();
  await expect(card(reopened, 'Sealed before')).toBeHidden();
});

test('a vault note made before the first sync shows once unlocked after a restart offline', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  await page.route('**/api/shapes/vault-notes**', (route) => route.abort());
  await signUp(page);
  await createVault(page);
  await page.evaluate(async () => {
    const { createNote } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const content = [{ type: 'heading', props: { level: 3 }, content: 'Sealed at once' }];
    createNote({ userId: getSignedInUser().id, vault: true, content });
  });
  await expect(card(page, 'Sealed at once')).toBeVisible();
  await waitForQueue(page, 80_000);
  await expect.poll(() => takenCount(page)).toBeGreaterThan(0);

  const reopened = await reopenOffline(page);
  await unlockVault(reopened);
  await expect(card(reopened, 'Sealed at once')).toBeVisible();
});
