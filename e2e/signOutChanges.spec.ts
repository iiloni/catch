import { expect, type Page, type Request, test } from './fixtures';
import { APP_LOAD_TIMEOUT, card, createNote, openApp, signUp, waitForSyncedRow } from './helpers';

// Signing out deletes what has not reached the server (ADR 0019): none of it is sent once that is
// confirmed, and it is counted once more then, since another tab can have saved more.

const avatar = (page: Page, email: string) =>
  page.getByRole('button', { name: `Account: ${email}`, exact: true });
const waiting = (page: Page) =>
  page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ });

/** Holds back what this tab changes, as without a connection. The tab still knows the server. */
const goOffline = (page: Page) => page.route('**/api/notes**', (route) => route.abort());
async function goOnline(page: Page) {
  await page.unroute('**/api/notes**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
}

/** How often this page sends the note with each title. */
function countSent(page: Page) {
  const bodies: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/notes'))
      bodies.push(request.postData() ?? '');
  });
  return (title: string) => bodies.filter((body) => body.includes(title)).length;
}

/** How many changes the question says would be deleted. */
async function asked(question: ReturnType<Page['getByRole']>, start: string) {
  const text = question.getByText(
    new RegExp(
      `^${start}Signing out deletes \\d+ changes? that ha(s|ve) not reached the server\\.$`,
    ),
  );
  await expect(text).toBeVisible({ timeout: 15_000 });
  return Number(/\d+/.exec((await text.textContent()) ?? '')?.[0]);
}

/** The outboxes on the device. An empty one that is left behind counts too. */
const outboxes = (page: Page) =>
  page.evaluate(
    async () =>
      (await indexedDB.databases()).filter(({ name }) => name?.startsWith('catch-outbox-')).length,
  );

/** Whether the page's account is marked as signing out, which keeps its changes from being sent. */
const isLeaving = (page: Page) =>
  page.evaluate(() =>
    Object.entries(localStorage).some(
      ([key, mark]) => key.startsWith('catch-account-removed:') && mark === 'true',
    ),
  );

test('signing out asks again when another tab has saved more, and cancelling sends it all', async ({
  page,
}) => {
  test.slow();
  await signUp(page);
  await createNote(page, 'Before');
  await waitForSyncedRow(page, 'Before');
  const tab = await page.context().newPage();
  await openApp(tab, '/settings/account');

  const sent = countSent(page);
  await goOffline(page);
  await createNote(page, 'Told of');
  await expect(waiting(page)).toBeVisible();
  await tab.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  const question = tab.getByRole('dialog', { name: 'Sign out?' });
  const first = await asked(question, '');

  await createNote(page, 'Not told of');
  await question.getByRole('button', { name: 'Sign out', exact: true }).click();
  const second = await asked(question, 'There are new changes\\. ');
  expect(second).toBeGreaterThan(first);
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();

  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  const triesBefore = ['Told of', 'Not told of'].map(sent);
  await goOnline(page);
  await waitForSyncedRow(page, 'Told of');
  await waitForSyncedRow(page, 'Not told of');
  expect(['Told of', 'Not told of'].map(sent)).toEqual(triesBefore.map((tries) => tries + 1));
  await expect(card(page, 'Before')).toBeVisible();
});

test('another account asks again from the list, and leaves nothing once that is confirmed', async ({
  page,
}) => {
  test.slow();
  const leaving = await signUp(page);
  await createNote(page, 'Before');
  await waitForSyncedRow(page, 'Before');
  const email = `e2e-added-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const made = await page.request.post('/api/auth/sign-up/email', {
    headers: { Origin: new URL(page.url()).origin },
    data: { email, name: '', password: 'password123' },
  });
  expect(made.ok()).toBeTruthy();
  const tab = await page.context().newPage();
  await openApp(tab, '/login');
  await tab.getByLabel('Email').fill(email);
  await tab.getByLabel('Password').fill('password123');
  await tab.getByRole('button', { name: 'Sign in', exact: true }).click();
  await avatar(tab, email).click({ timeout: APP_LOAD_TIMEOUT });
  await tab.getByRole('button', { name: `Sign out ${leaving}`, exact: true }).click();
  const question = tab.getByRole('dialog', { name: `Sign out ${leaving}?` });
  await expect(question).toContainText('This removes the local notes.');

  await goOffline(page);
  await createNote(page, 'Not told of');
  await expect(waiting(page)).toBeVisible();
  await question.getByRole('button', { name: 'Sign out', exact: true }).click();
  await asked(question, 'There are new changes\\. ');
  // The account is as it was until that is confirmed.
  await expect(card(page, 'Not told of')).toBeVisible();
  await question.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(question).toBeHidden({ timeout: 15_000 });
  // The tab that showed it goes on as the one that is left.
  await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect.poll(() => outboxes(tab)).toBe(1);
});

test('what waits is not sent while another tab signs out, and is sent once if that is cut short', async ({
  page,
}) => {
  test.slow();
  await signUp(page);
  await createNote(page, 'Before');
  await waitForSyncedRow(page, 'Before');
  const tab = await page.context().newPage();
  // Its sign-out goes on until the tab closes: the server never answers.
  await tab.addInitScript(() => {
    const start = window.setTimeout;
    window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) =>
      ms === 5000 ? 0 : start(run, ms, ...rest)) as typeof window.setTimeout;
    const send = window.fetch;
    window.fetch = (input, init) =>
      (input instanceof Request ? input.url : String(input)).endsWith('/api/auth/sign-out')
        ? new Promise(() => {})
        : send(input, init);
  });
  await openApp(tab, '/settings/account');

  const sent = countSent(page);
  let letThrough = () => {};
  const held = new Promise<void>((resolve) => (letThrough = resolve));
  let answered = false;
  await page.route('**/api/notes', async (route) => {
    if (!route.request().postData()?.includes('On its way')) return route.fallback();
    await held;
    await route.fulfill({ response: await route.fetch() });
    answered = true;
  });
  await createNote(page, 'On its way');
  await expect.poll(() => sent('On its way')).toBe(1);
  await createNote(page, 'Next');
  await createNote(page, 'After that');

  await tab.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  const question = tab.getByRole('dialog', { name: 'Sign out?' });
  await question.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(question.getByRole('button', { name: 'Signing out…' })).toBeDisabled();
  await expect.poll(() => isLeaving(page)).toBe(true);
  letThrough();
  await expect.poll(() => answered).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  // Longer than the next change takes to leave.
  await page.waitForTimeout(2000);
  expect(['On its way', 'Next', 'After that'].map(sent)).toEqual([1, 0, 0]);

  // No reload: this page goes on by itself.
  await tab.close();
  // It looks once a second whether the tab is gone, and then gives it a second more (`settle` in
  // `signOutLock.ts`). So this takes up to two of the five seconds that each wait here has.
  await expect.poll(() => isLeaving(page)).toBe(false);
  // Then all of it goes at once and in order. Each change waits until the one before it has streamed
  // back, for which the development server is asked once a second (`shapeFetch.ts`). One wait for
  // the last of them would have to cover all of that.
  for (const title of ['Next', 'After that']) {
    await expect.poll(() => sent(title)).toBe(1);
    await waitForSyncedRow(page, title);
  }
  expect(['On its way', 'Next', 'After that'].map(sent)).toEqual([1, 1, 1]);
});
