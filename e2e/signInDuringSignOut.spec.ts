import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
  createNote,
  openApp,
  openNote,
  reloadApp,
  signUp,
  waitForSyncedRow,
} from './helpers';

// An account signs in again in one tab while another is still signing it out (ADR 0019).

const avatar = (page: Page, email: string) =>
  page.getByRole('button', { name: `Account: ${email}`, exact: true });

/** The session this device keeps for an account, if it does. */
const tokenOf = (page: Page, email: string) =>
  page.evaluate(async (email) => {
    const { getAccounts } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const accounts: { user: { email: string }; token: string }[] = getAccounts();
    return accounts.find(({ user }) => user.email === email)?.token ?? null;
  }, email);

/** Whether the server still takes a session. */
async function isValid(page: Page, token: string) {
  const answer = await page.request.get('/api/auth/get-session', {
    headers: { Authorization: `Bearer ${token}` },
  });
  return (await answer.json()) !== null;
}

/**
 * Opens a second tab whose sign-outs reach the server but never hear back, and which does not give
 * up on it either until `goOn`. Held in the page before it loads, since the auth client keeps `fetch`.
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
    window.addEventListener('test-go-on', () => {
      holding = false;
      for (const run of held) run();
    });
  });
  await openApp(tab, path);
  return tab;
}

const goOn = (tab: Page) => tab.evaluate(() => window.dispatchEvent(new Event('test-go-on')));

async function fillSignIn(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** Has another tab begin to sign the account out, as the one in use there or beside another. */
async function startSigningOut(page: Page, email: string, inUse: boolean) {
  const tab = await openSlowTab(page, inUse ? '/settings/account' : '/login');
  const asked = tab.waitForResponse('**/api/auth/sign-out');
  if (inUse) {
    await tab
      .getByRole('button', { name: 'Sign out', exact: true })
      .click({ timeout: APP_LOAD_TIMEOUT });
  } else {
    const staying = `e2e-added-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    const made = await page.request.post('/api/auth/sign-up/email', {
      headers: { Origin: new URL(page.url()).origin },
      data: { email: staying, name: '', password: 'password123' },
    });
    expect(made.ok()).toBeTruthy();
    await fillSignIn(tab, staying);
    await avatar(tab, staying).click({ timeout: APP_LOAD_TIMEOUT });
    await tab.getByRole('button', { name: `Sign out ${email}`, exact: true }).click();
    const confirm = tab.getByRole('dialog', { name: `Sign out ${email}?` });
    await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  }
  await asked;
  return tab;
}

/** Writes a note that only this device has. */
async function writeOffline(page: Page, title: string) {
  await page.route('**/api/notes**', (route) => route.abort());
  await createNote(page, title);
  await expect(page.getByRole('button', { name: /\d+ changes? waiting$/ })).toBeVisible();
}

/** The account is signed in, and the note that only the device had gets to the server. */
async function expectKept(page: Page, email: string, title: string) {
  await reloadApp(page);
  await expect(card(page, title)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.unroute('**/api/notes**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitForSyncedRow(page, title);
  // What had synced before the sign-out comes back from the server.
  await expect(card(page, 'Written before')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const token = await tokenOf(page, email);
  expect(token && (await isValid(page, token))).toBe(true);
}

for (const inUse of [true, false]) {
  const which = inUse ? 'the account in use' : 'another account';

  test(`signing in again waits until another tab has signed ${which} out`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile && !inUse, 'The one with the account in use runs on both layouts.');
    test.slow();
    const email = await signUp(page);
    await createNote(page, 'Written before');
    await waitForSyncedRow(page, 'Written before');
    const old = await tokenOf(page, email);
    const tab = await startSigningOut(page, email, inUse);

    await openApp(page, '/login');
    await fillSignIn(page, email);
    await expect(page.getByRole('button', { name: 'Finishing sign-out…' })).toBeDisabled();
    await goOn(tab);
    await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    if (inUse) await expect(tab).not.toHaveURL(/settings/, { timeout: APP_LOAD_TIMEOUT });
    // If its sign-in page opened after the new session was stored, that tab is the one with the outbox,
    // and the only one that saves changes offline.
    await tab.close();

    await writeOffline(page, 'Written after');
    await expectKept(page, email, 'Written after');
    expect(old && (await isValid(page, old))).toBe(false);
  });

  test(`a tab that is stuck signing ${which} out leaves its new session alone`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'Signing out does not depend on the layout.');
    test.slow();
    const email = await signUp(page);
    await createNote(page, 'Written before');
    await waitForSyncedRow(page, 'Written before');
    const old = await tokenOf(page, email);
    const tab = await startSigningOut(page, email, inUse);

    await openApp(page, '/login');
    await fillSignIn(page, email);
    // It waits for the other tab for 20 seconds, and no longer.
    await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT + 25_000 });
    await writeOffline(page, 'Written after');
    await goOn(tab);
    // Longer than the rest of a sign-out takes.
    await page.waitForTimeout(4000);
    await expectKept(page, email, 'Written after');
    expect(old && (await isValid(page, old))).toBe(false);
  });
}

test('a third tab goes on as the account that has signed in again', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const email = await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');
  const open = await page.context().newPage();
  await openApp(open, '/');
  await expect(card(open, 'Written before')).toBeVisible();
  const tab = await startSigningOut(page, email, true);

  await openApp(page, '/login');
  await fillSignIn(page, email);
  await expect(page.getByRole('button', { name: 'Finishing sign-out…' })).toBeVisible();
  await goOn(tab);
  await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(avatar(open, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await createNote(page, 'Written after');
  await expect(card(open, 'Written after')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await createNote(open, 'Written there');
  await expect(card(page, 'Written there')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

test('a tab with an open composer keeps its text, then loads again as the new session', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const email = await signUp(page);
  await createNote(page, 'Written before');
  await waitForSyncedRow(page, 'Written before');
  const open = await page.context().newPage();
  await openApp(open, '/');
  await open.getByRole('button', { name: 'New note' }).click();
  await expect(
    open.getByRole('region', { name: 'New note', exact: true }).getByRole('textbox'),
  ).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  const tab = await startSigningOut(page, email, true);

  await openApp(page, '/login');
  await fillSignIn(page, email);
  await goOn(tab);
  await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await open.keyboard.type('Finished later');
  const loaded = open.waitForEvent('load', { timeout: APP_LOAD_TIMEOUT });
  await open.getByRole('button', { name: 'Save note' }).click();
  await loaded;
  await expect(card(open, 'Finished later')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await waitForSyncedRow(open, 'Finished later');
  await expect(card(page, 'Finished later')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

for (const isVault of [false, true]) {
  const which = isVault ? 'an open vault note' : 'an open note';

  test(`a tab with ${which} keeps its text, then loads again as the new session`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'Signing out does not depend on the layout.');
    test.slow();
    const email = await signUp(page);
    await createNote(page, 'Written before');
    await waitForSyncedRow(page, 'Written before');
    const open = await page.context().newPage();
    await openApp(open, '/');
    if (isVault) {
      await openVault(open, 'Create vault');
      await createNote(open, 'Kept in the vault');
    }
    const title = isVault ? 'Kept in the vault' : 'Written before';
    const dialog = await openNote(open, title);
    const tab = await startSigningOut(page, email, true);

    await openApp(page, '/login');
    await fillSignIn(page, email);
    await goOn(tab);
    await expect(avatar(page, email)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await caretToEnd(dialog.getByText(title));
    await open.keyboard.type(' and more');
    const loaded = open.waitForEvent('load', { timeout: APP_LOAD_TIMEOUT });
    await dialog.getByRole('button', { name: 'Close' }).click();
    await loaded;
    if (isVault) {
      await openVault(open, 'Unlock');
      await openVault(page, 'Unlock');
    }
    for (const each of [open, page])
      await expect(card(each, `${title} and more`)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  });
}

/** Opens the vault from the header, which is made or unlocked first. */
async function openVault(page: Page, action: 'Create vault' | 'Unlock') {
  await page.getByRole('button', { name: 'Open the vault' }).click({ timeout: APP_LOAD_TIMEOUT });
  const gate = page.getByRole('dialog', { name: 'Vault' });
  await gate.getByLabel('Vault password').fill('correct horse battery');
  if (action === 'Create vault') await gate.getByLabel('Repeat it').fill('correct horse battery');
  await gate.getByRole('button', { name: action, exact: true }).click();
  if (action === 'Create vault')
    await gate.getByRole('button', { name: 'I have saved it' }).click();
  await expect(page.getByRole('heading', { name: 'Vault', exact: true })).toBeVisible();
}
