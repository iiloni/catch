import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '../packages/shared/src/protocol';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, seedNotes, signUp, waitForSyncedRow } from './helpers';
import { answerEverySecond, cutOffServer } from './serverConnection';

/**
 * Asks for the next change to the notes, which the server answers only once there is one, or after
 * 20 seconds. The app of a production build always has such a request open for every table. That of
 * the development server asks again and again instead (ADR 0007), so this makes one.
 */
const askForNextChange = (page: Page, headers: Record<string, string>) =>
  page.evaluate(async (headers) => {
    const query = new URLSearchParams({ offset: '-1' });
    const ask = () => fetch(`/api/shapes/notes?${query}`, { headers, cache: 'no-store' });
    for (let caughtUp = false; !caughtUp; ) {
      const response = await ask();
      await response.text();
      if (!response.ok) throw new Error(`The notes were answered with ${response.status}`);
      query.set('handle', response.headers.get('electric-handle') ?? '');
      query.set('offset', response.headers.get('electric-offset') ?? '');
      caughtUp = response.headers.has('electric-up-to-date');
    }
    query.set('live', 'true');
    const done = (nextChange: string) => Object.assign(window, { nextChange });
    done('waiting');
    ask()
      .then((response) => response.text())
      .then(done, (error: Error) => done(error.name));
  }, headers);

const nextChange = (page: Page) =>
  page.evaluate(() => (window as unknown as { nextChange: string }).nextChange);

async function start(page: Page) {
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  return {
    id: await card(page, 'Bake bread').getAttribute('data-note-card'),
    headers: {
      Authorization: `Bearer ${token}`,
      [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
    },
  };
}

const NOT_LAYOUT = 'The connection does not depend on the layout.';

test('nothing gets through once the server is cut off, not even over an open request', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  test.slow();
  const { id, headers } = await start(page);
  await askForNextChange(page, headers);
  await page.waitForTimeout(500);
  expect(await nextChange(page)).toBe('waiting');

  const server = await cutOffServer(page);
  await expect.poll(() => nextChange(page)).toBe('TypeError');
  // The browser has its connection, and another device goes on.
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  const renamed = await page.request.patch(`/api/notes/${id}`, {
    headers,
    data: { content: [{ type: 'heading', props: { level: 3 }, content: 'Bake rye' }] },
  });
  expect(renamed.ok()).toBe(true);
  // Longer than the app needs for a change while it has the server.
  await page.waitForTimeout(3000);
  await expect(card(page, 'Bake bread')).toBeVisible();

  await server.up();
  await expect(card(page, 'Bake rye')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

test('a table is read every second, and still brings what changes', async ({ page, isMobile }) => {
  test.skip(isMobile, NOT_LAYOUT);
  const notes = /\/api\/shapes\/notes\?/;
  await answerEverySecond(page, notes);
  let answers = 0;
  page.on('response', (response) => {
    if (notes.test(response.url()) && response.ok()) answers += 1;
  });
  const { id, headers } = await start(page);
  const before = answers;
  await expect.poll(() => answers, { timeout: 15_000 }).toBeGreaterThan(before + 3);
  const renamed = await page.request.patch(`/api/notes/${id}`, {
    headers,
    data: { content: [{ type: 'heading', props: { level: 3 }, content: 'Bake rye' }] },
  });
  expect(renamed.ok()).toBe(true);
  await expect(card(page, 'Bake rye')).toBeVisible({ timeout: 10_000 });
});
