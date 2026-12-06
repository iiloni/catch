import { expect, type Page, test } from '@playwright/test';
import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  SUPPORTED_API_PROTOCOLS,
} from '../packages/shared/src/protocol';
import { card, createNote, signIn, signUp } from './helpers';

test('the server refuses unsupported writes and shapes while recovery stays reachable', {
  tag: '@api',
}, async ({ request }) => {
  for (const [path, method] of [
    ['/api/notes', 'POST'],
    ['/api/shapes/notes', 'GET'],
  ] as const) {
    const response = await request.fetch(path, { method, headers: { [API_PROTOCOL_HEADER]: '' } });
    expect(response.status()).toBe(426);
    expect(await response.json()).toMatchObject({
      code: 'INCOMPATIBLE_PROTOCOL',
      protocol: SUPPORTED_API_PROTOCOLS,
    });
  }
  const response = await request.get('/api/compatibility', {
    headers: { [API_PROTOCOL_HEADER]: '' },
  });
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual(SUPPORTED_API_PROTOCOLS);
});

test('an incompatible server pauses sync, retains queued edits through reload, and resumes', async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'Pausing sync does not depend on the layout; the test below runs on both.');
  test.setTimeout(90_000);
  const email = await signUp(page);
  const firstSave = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/notes' &&
      response.request().method() === 'POST' &&
      response.ok(),
  );
  await createNote(page, 'Before upgrade');
  await firstSave;
  // The server answering is not enough: the outbox lets go of the write once Electric streams
  // it back, and the row reaches the device's database a moment later. Sync pauses below, so
  // a reload before then would find the note in neither place.
  await waitForSyncedRow(page, 'Before upgrade');

  const protocol = { min: API_PROTOCOL_VERSION + 1, max: API_PROTOCOL_VERSION + 1 };
  let rejectedWrites = 0;
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/compatibility')
      return route.fulfill({ json: rejectedWrites ? protocol : SUPPORTED_API_PROTOCOLS });
    // Exercise write rejection first; a background shape must not win this race.
    if (path.startsWith('/api/shapes/') && !rejectedWrites) return route.continue();
    if (path.startsWith('/api/auth/') || path.startsWith('/api/updates') || path === '/api/health')
      return route.continue();
    if (route.request().method() === 'POST') rejectedWrites++;
    // A shape poll that met the upgrade first would pause sync before the write is sent.
    else if (rejectedWrites === 0) return route.continue();
    return route.fulfill({
      status: 426,
      json: { code: 'INCOMPATIBLE_PROTOCOL', error: 'Update required', protocol },
    });
  });

  // The initial bootstrap is still cached: rejection of this write tests the upgrade race.
  const updatePrompt = page.getByRole('dialog', { name: 'Update required to sync' });
  await Promise.all([
    createNote(page, 'Queued during upgrade'),
    (async () => {
      await expect(updatePrompt).toBeVisible();
      await updatePrompt.getByRole('button', { name: 'Keep working offline' }).click();
    })(),
  ]);
  const paused = page.getByRole('button', { name: /^App update required/ });
  await expect(paused).toBeVisible();
  await expect(card(page, 'Queued during upgrade')).toBeVisible();
  expect(rejectedWrites).toBeGreaterThan(0);
  await paused.click();
  await expect(page.getByText(/local notes and queued changes are kept/)).toBeVisible();
  await page.getByRole('link', { name: 'View updates' }).click();
  await expect(updatePrompt).toBeVisible();
  await updatePrompt.getByRole('button', { name: 'Keep working offline' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'This app needs an update' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check for updates' })).toBeEnabled();

  await waitForPendingWritesStored(page);
  await page.goto('/');
  await expect(updatePrompt).toBeVisible();
  await updatePrompt.getByRole('button', { name: 'Keep working offline' }).click();
  await expect(card(page, 'Before upgrade')).toBeVisible();
  await expect(card(page, 'Queued during upgrade')).toBeVisible();
  await createNote(page, 'Another queued note');
  await waitForPendingWritesStored(page);
  await page.reload();
  await expect(updatePrompt).toBeVisible();
  await updatePrompt.getByRole('button', { name: 'Keep working offline' }).click();
  await expect(card(page, 'Queued during upgrade')).toBeVisible();
  await expect(card(page, 'Another queued note')).toBeVisible();
  await expect(paused).toBeVisible();

  await page.unroute('**/api/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(paused).toBeHidden();
  const device = await browser.newContext();
  try {
    const fresh = await device.newPage();
    await signIn(fresh, email);
    for (const title of ['Before upgrade', 'Queued during upgrade', 'Another queued note']) {
      await expect(card(fresh, title)).toBeVisible({ timeout: 15_000 });
    }
  } finally {
    await device.close();
  }
});

/** Waits until the note titled `title` has synced into the device's database. */
async function waitForSyncedRow(page: Page, title: string) {
  await expect
    .poll(() =>
      page.evaluate(async (title) => {
        const { notesCollection } = await import('/src/lib/collections.ts');
        const ids = [...notesCollection.values()]
          .filter((note) => JSON.stringify(note.content).includes(title))
          .map((note) => note.id);
        // Only synced rows are written there; optimistic ones live in the outbox.
        const rows = (await notesCollection.config.persistence.adapter.scanRows?.('notes')) ?? [];
        return rows.some((row) => ids.includes(String(row.key)));
      }, title),
    )
    .toBe(true);
}

/** Queued writes must reach the outbox on the device before the page goes away. */
async function waitForPendingWritesStored(page: Page) {
  await page.evaluate(async () => {
    const { waitForPendingWritesStored } = await import('/src/lib/collections.ts');
    await waitForPendingWritesStored();
  });
}

test('a pre-protocol server asks for a server update without blocking settings', async ({
  page,
}) => {
  await signUp(page);
  await createNote(page, 'Local note');
  await page.route('**/api/compatibility', (route) =>
    route.fulfill({ status: 404, body: 'Not found' }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('button', { name: /^Server update required/ })).toBeVisible();
  await page.goto('/settings/update');
  await expect(
    page.getByRole('alert').filter({ hasText: 'Your server needs an update' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
});
