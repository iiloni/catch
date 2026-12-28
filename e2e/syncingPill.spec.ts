import { expect, type Locator, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
  openApp,
  openNote,
  reloadApp,
  seedNotes,
  settledBox,
  signUp,
  waitForSyncedRow,
} from './helpers';

/** The pill over a page. */
const pagePill = (page: Page) => page.locator('[data-syncing] [data-sync-pill]');
/** The pill in the open note's header. */
const notePill = (page: Page) => page.getByRole('dialog').locator('[data-sync-pill]');

/** Holds back what the server answers about a table, until it is let go. */
async function hold(page: Page, shape: string) {
  const held = Promise.withResolvers<void>();
  const url = new RegExp(`/api/shapes/${shape}\\?`);
  await page.route(url, async (route) => {
    await held.promise;
    await route.fallback().catch(() => {});
  });
  return async () => {
    held.resolve();
    await page.unroute(url);
  };
}

/** What another device does to a note. */
async function change(page: Page, title: string, next: string) {
  const { id, token } = await page.evaluate(async (title) => {
    const { notesCollection } = await import('/src/lib/collections.ts');
    const { getAuthToken } = await import('/src/lib/auth.ts');
    const note = [...notesCollection.values()].find(({ content }) =>
      JSON.stringify(content).includes(title),
    );
    return { id: String(note?.id), token: String(getAuthToken()) };
  }, title);
  return async () => {
    const response = await page.request.patch(`/api/notes/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { content: [{ type: 'heading', props: { level: 3 }, content: next }] },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
  };
}

/** Takes the page to the background or brings it back, as Electric's client is told of it. */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

/** Whether nothing covers it. It lets touches through, so for the check it takes them. */
const isUncovered = (pill: Locator) =>
  pill.evaluate((pill: HTMLElement) => {
    pill.style.pointerEvents = 'auto';
    const { x, y, width, height } = pill.getBoundingClientRect();
    const top = document.elementFromPoint(x + width / 2, y + height / 2);
    pill.style.pointerEvents = '';
    return width > 0 && !!top && pill.contains(top);
  });

test('says that changes may still arrive after a reload and after a return', async ({ page }) => {
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');

  let letGo = await hold(page, 'notes');
  await (await change(page, 'Bake bread', 'Bake rye'))();
  await reloadApp(page);
  // The device's own rows show at once.
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(pagePill(page)).toHaveText('Syncing…');
  const before = await settledBox(card(page, 'Bake bread'));
  await letGo();
  await expect(pagePill(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  // Without a wait: it goes only once the change is on screen.
  expect(await card(page, 'Bake rye').count()).toBe(1);
  // Nothing moved for it.
  expect(await settledBox(card(page, 'Bake rye'))).toEqual(before);

  // A change that reaches an open app says nothing.
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.querySelector('[data-sync-pill]')) document.body.dataset.mentioned = '';
    }).observe(document.body, { childList: true, subtree: true });
  });
  await (await change(page, 'Bake rye', 'Bake buns'))();
  await expect(card(page, 'Bake buns')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(page.locator('body[data-mentioned]')).toHaveCount(0);

  const roll = await change(page, 'Bake buns', 'Bake rolls');
  await setHidden(page, true);
  await roll();
  letGo = await hold(page, 'notes');
  await setHidden(page, false);
  await expect(pagePill(page)).toBeVisible();
  await expect(card(page, 'Bake buns')).toBeVisible();
  await letGo();
  await expect(pagePill(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  expect(await card(page, 'Bake rolls').count()).toBe(1);
});

test('an open note says it in its own pill, and Synced only once nothing is on its way', async ({
  page,
}) => {
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  const letGo = await hold(page, 'tags');
  await reloadApp(page);
  await expect(pagePill(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const dialog = await openNote(page, 'Shopping');
  await expect(notePill(page)).toHaveText('Syncing…');
  await expect(pagePill(page)).toBeHidden();

  // Watched all along, as it would show for two seconds only.
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.querySelector('[data-sync-pill]')?.textContent?.includes('Synced'))
        document.body.dataset.synced = '';
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const saved = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && /\/api\/notes\//.test(response.url()),
  );
  await caretToEnd(dialog.getByText('Shopping'));
  await page.keyboard.type(' for two');
  expect((await saved).ok()).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
        return getSyncStatus().pending;
      }),
    )
    .toBe(0);
  await expect(notePill(page)).toHaveText('Syncing…');
  await expect(page.locator('body[data-synced]')).toHaveCount(0);
  await letGo();
  await expect(notePill(page)).toHaveText('Synced', { timeout: APP_LOAD_TIMEOUT });
  await expect(notePill(page)).toBeHidden();
});

test('says it while an opened note has yet to arrive', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  const letGo = await hold(page, 'notes');
  // The id of a note that no device has made, as far as this one knows.
  await openApp(page, '/?note=01900000-0000-7000-8000-000000000000');
  await expect(pagePill(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByRole('dialog')).toBeHidden();
  await letGo();
  await expect(pagePill(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
});

test('can be seen on every page, and lets touches through', async ({ page }) => {
  test.slow();
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  await hold(page, 'notes');
  for (const path of ['/deck', '/search', '/archive', '/settings', '/']) {
    await openApp(page, path);
    await expect(pagePill(page), path).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(pagePill(page)).toHaveCSS('pointer-events', 'none');
    await expect.poll(() => isUncovered(pagePill(page)), { message: path }).toBe(true);
  }
});

test('gives way to being offline', async ({ page, isMobile }) => {
  test.skip(isMobile, 'What takes precedence does not depend on the layout.');
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  await hold(page, 'notes');
  await reloadApp(page);
  await expect(pagePill(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.context().setOffline(true);
  await expect(page.getByRole('button', { name: 'Offline', exact: true })).toBeVisible();
  await expect(pagePill(page)).toBeHidden();
  await page.context().setOffline(false);
  await expect(page.getByRole('button', { name: 'Offline', exact: true })).toBeHidden({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(pagePill(page)).toBeVisible();
});
