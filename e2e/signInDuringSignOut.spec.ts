import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  createNote,
  openApp,
  reloadApp,
  signUp,
  waitForSyncedRow,
} from './helpers';

// An account signs in again in one tab while another is still signing it out (ADR 0019).

const avatar = (page: Page, email: string) =>
  page.getByRole('button', { name: `Account: ${email}`, exact: true });

/**
 * Opens a second tab whose sign-outs reach the server but never hear back, and do not give up on
 * it either until `giveUp`. Held in the page before it loads, since the auth client keeps `fetch`.
 */
async function openSlowTab(page: Page, path: string) {
  const tab = await page.context().newPage();
  await tab.addInitScript(() => {
    const start = window.setTimeout;
    const held: (() => void)[] = [];
    let holding = true;
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (!holding || ms !== 5000) return start(run, ms, ...rest);
      held.push(run);
      return 0;
    }) as typeof window.setTimeout;
    const send = window.fetch;
    window.fetch = (input, init) => {
      const answer = send(input, init);
      const url = input instanceof Request ? input.url : String(input);
      return url.endsWith('/api/auth/sign-out') ? new Promise(() => {}) : answer;
    };
    Object.assign(window, {
      giveUpOnServer: () => {
        holding = false;
        for (const run of held) run();
      },
    });
  });
  await openApp(tab, path);
  return tab;
}

const giveUp = (tab: Page) =>
  tab.evaluate(() => (window as unknown as { giveUpOnServer: () => void }).giveUpOnServer());

/** Signs in on a page that shows the form, as far as the server's answer. */
async function answerSignIn(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('password123');
  const answer = page.waitForResponse('**/api/auth/sign-in/email');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  expect((await answer).ok()).toBeTruthy();
}

const isEnded = (answer: { status: () => number }) => answer.status() === 401;

test('REPRO the account in use', async ({ page }) => {
  test.slow();
  const email = await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');

  const tab = await openSlowTab(page, '/settings/account');
  const asked = tab.waitForRequest('**/api/auth/sign-out');
  await tab.getByRole('button', { name: 'Sign out', exact: true }).click();
  await asked;

  await openApp(page, '/login');
  await answerSignIn(page, email);
  await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.route('**/api/notes**', (route) => route.abort());
  await createNote(page, 'Written after');
  await giveUp(tab);
  await tab.waitForTimeout(4000);
  console.log('A url', page.url(), 'B url', tab.url());
  console.log(
    await page.evaluate(async () => ({
      token: Boolean(localStorage.getItem('catch-auth-token')),
      accounts: localStorage.getItem('catch-accounts') !== null,
      dbs: (await indexedDB.databases()).map(({ name }) => name?.replace(/-[0-9a-zA-Z]{20,}$/, '')),
    })),
  );
  await page.unroute('**/api/notes**');
  await reloadApp(page);
  await expect(card(page, 'Written after')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

test('REPRO another account', async ({ page }) => {
  test.slow();
  const leaving = await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');
  const staying = `e2e-added-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const made = await page.request.post('/api/auth/sign-up/email', {
    headers: { Origin: new URL(page.url()).origin },
    data: { email: staying, name: '', password: 'password123' },
  });
  expect(made.ok()).toBeTruthy();
  const tab = await openSlowTab(page, '/login');
  await answerSignIn(tab, staying);
  await avatar(tab, staying).click({ timeout: APP_LOAD_TIMEOUT });
  const asked = tab.waitForRequest('**/api/auth/sign-out');
  await tab.getByRole('button', { name: `Sign out ${leaving}`, exact: true }).click();
  const confirm = tab.getByRole('dialog', { name: `Sign out ${leaving}?` });
  await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  await asked;

  await openApp(page, '/login');
  await answerSignIn(page, leaving);
  await expect(avatar(page, leaving)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.route('**/api/notes**', (route) => route.abort());
  await createNote(page, 'Written after');
  const state = () => page.evaluate(async (leaving) => {
    const accounts = JSON.parse(localStorage.getItem('catch-accounts') ?? '[]') as { user: { id: string; email: string } }[];
    return { listed: accounts.map(({ user }) => user.email === leaving ? 'X' : 'other'), marks: Object.keys(localStorage).filter((k) => k.includes('removed')).length,
      locks: (await navigator.locks.query()).held?.map(({ name }) => name?.slice(0, 20)),
      dbs: (await indexedDB.databases()).map(({ name }) => name) };
  }, leaving);
  console.log('before', JSON.stringify(await state()));
  await giveUp(tab);
  for (const ms of [500, 3000, 6000]) { await tab.waitForTimeout(ms); console.log(ms, page.url(), JSON.stringify(await state())); }
  await page.reload();
  for (const ms of [500, 3000, 6000]) { await tab.waitForTimeout(ms); console.log('reloaded', ms, page.url(), JSON.stringify(await state().catch(String))); }
  await expect(card(page, 'Written after')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(avatar(page, leaving)).toBeVisible();
});
void isEnded;
