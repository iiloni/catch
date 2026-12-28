import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, openApp, reloadApp, signUp } from './helpers';

// A device that cannot take a change out of its outbox though the server has it (ADR 0007). The next
// page sends such a change again, and must not leave it over a newer one.

/** Makes a tag, and returns its id once the server and this page both have it. */
async function createTag(page: Page, name: string) {
  const id = await page.evaluate(async (name) => {
    const { tagsCollection, write } = await import('/src/lib/collections.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const id = `019bd4c0-0000-7000-8000-${crypto.randomUUID().slice(-12)}`;
    const base = { userId: getSignedInUser().id, parentId: null, icon: null, color: null };
    await write(() => tagsCollection.insert({ ...base, id, name })).isPersisted.promise;
    return id;
  }, name);
  await expect.poll(() => stored(page)).toBe(0);
  return id;
}

const rename = (page: Page, id: string, name: string) =>
  page.evaluate(
    async ({ id, name }) => {
      const { tagsCollection, write } = await import('/src/lib/collections.ts');
      write(() =>
        tagsCollection.update(id, (draft) => {
          draft.name = name;
        }),
      );
    },
    { id, name },
  );

const nameOf = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { tagsCollection } = await import('/src/lib/collections.ts');
    // Nothing on the page may use the tags yet.
    tagsCollection.startSyncImmediate();
    return tagsCollection.get(id)?.name;
  }, id);

const pending = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
    return Number(getSyncStatus().pending);
  });

/** How many changes the device has in its outbox, also those that are done. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import('/src/lib/localStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const keys: string[] = await createOutboxStorage(getSignedInUser().id).keys();
    return keys.filter((key) => key.startsWith('tx:')).length;
  });

/** How many changes signing out would say it deletes. */
const unsent = (page: Page) =>
  page.evaluate(async () => {
    const { unsyncedChanges } = await import('/src/lib/accounts.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    return Number(await unsyncedChanges({ user: getSignedInUser() }));
  });

/** From now on this page's storage undoes every removal, until `letGo` or a reload. */
const refuseRemovals = (page: Page) =>
  page.evaluate(() => {
    const { delete: remove } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.delete = function (key) {
      const request = remove.call(this, key);
      this.transaction.abort();
      return request;
    };
    Object.assign(window, {
      letGo: () => {
        IDBObjectStore.prototype.delete = remove;
      },
    });
  });
const letGo = (page: Page) =>
  page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());

/** The names this account's tabs send from here on, in order. `before` runs before one goes out. */
async function watchNames(page: Page, before: (name: string) => Promise<void> = async () => {}) {
  const names: string[] = [];
  await page.context().route('**/api/tags/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const { name } = route.request().postDataJSON();
    await before(name);
    names.push(name);
    await route.continue();
  });
  return names;
}

test.beforeEach(() => test.slow());

test('a name that could not be removed at first does not come back over a newer one', async ({
  page,
}) => {
  await signUp(page);
  const id = await createTag(page, 'Old');
  // The device has room again just as the second name goes out.
  const names = await watchNames(page, async (name) => {
    if (name === 'Second') await letGo(page);
  });
  await refuseRemovals(page);
  await rename(page, id, 'First');
  await rename(page, id, 'Second');
  await expect.poll(() => names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['First', 'Second']);
  await expect.poll(() => pending(page)).toBe(0);
  await expect.poll(() => stored(page)).toBe(0);

  await reloadApp(page);
  await expect.poll(() => nameOf(page, id), { timeout: APP_LOAD_TIMEOUT }).toBe('Second');
  await expect.poll(() => stored(page)).toBe(0);
  // A later change is sent after whatever the page found in its outbox.
  await rename(page, id, 'Third');
  await expect.poll(() => names).toEqual(['First', 'Second', 'Third']);
});

test('names that could not be removed are not unsent, and go again in order', async ({
  page,
  isMobile,
}) => {
  test.skip(
    isMobile,
    'What the device stores does not depend on the layout; the test above runs on both.',
  );
  await signUp(page);
  const id = await createTag(page, 'Old');
  const other = await page.context().newPage();
  await openApp(other, '/');
  await expect.poll(() => nameOf(other, id), { timeout: APP_LOAD_TIMEOUT }).toBe('Old');
  const names = await watchNames(page);
  await refuseRemovals(page);
  await rename(page, id, 'First');
  await rename(page, id, 'Second');
  await expect.poll(() => names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['First', 'Second']);
  await expect.poll(() => pending(page)).toBe(0);
  expect(await stored(page)).toBe(2);
  await expect.poll(() => unsent(page)).toBe(0);
  await expect.poll(() => unsent(other)).toBe(0);

  await reloadApp(page);
  await expect
    .poll(() => names, { timeout: APP_LOAD_TIMEOUT })
    .toEqual(['First', 'Second', 'First', 'Second']);
  await expect.poll(() => stored(page)).toBe(0);
  await expect.poll(() => nameOf(page, id)).toBe('Second');
  await expect.poll(() => nameOf(other, id)).toBe('Second');
});
