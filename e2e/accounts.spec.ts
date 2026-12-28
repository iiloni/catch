import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  createNote,
  openApp,
  reloadApp,
  seedNotes,
  settledBox,
  signUp,
} from './helpers';

const avatar = (page: Page, email: string) =>
  page.getByRole('button', { name: `Account: ${email}`, exact: true });

/** Signs a second account in from the account list, beside the one in use. */
async function addAccount(page: Page, current: string) {
  const email = `e2e-added-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const response = await page.request.post('/api/auth/sign-up/email', {
    headers: { Origin: new URL(page.url()).origin },
    data: { email, name: '', password: 'password123' },
  });
  expect(response.ok()).toBeTruthy();
  await avatar(page, current).click();
  await page.getByRole('link', { name: 'Add account' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(avatar(page, email)).toBeVisible({ timeout: 30_000 });
  return email;
}

test('accounts signed in together keep their own notes and switch by tap or swipe', async ({
  page,
}) => {
  const first = await signUp(page);
  await seedNotes(page, ['First account note']);
  await expect(card(page, 'First account note')).toBeVisible();

  const second = await addAccount(page, first);
  // With several signed in, the address says whose page it is.
  await expect(page).toHaveURL(/\/u\/2\/$/);
  await expect(card(page, 'First account note')).toBeHidden();
  await seedNotes(page, ['Second account note']);
  await expect(card(page, 'Second account note')).toBeVisible();

  await avatar(page, second).click();
  const accounts = page.getByRole('list', { name: 'Accounts' });
  await expect(accounts.getByRole('button', { name: second, exact: true })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await accounts.getByRole('button', { name: first, exact: true }).click();
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`Switched to ${first}`)).toBeVisible();
  // Raw pointer gestures do not wait for the toast covering the phone's avatar to leave.
  const switchedToast = page.locator('[data-sonner-toast]', { hasText: `Switched to ${first}` });
  await switchedToast.getByRole('button', { name: 'Close toast' }).click();
  await expect(switchedToast).toBeHidden();
  await expect(page).toHaveURL(/\/u\/1\/$/);
  await expect(card(page, 'First account note')).toBeVisible();
  await expect(card(page, 'Second account note')).toBeHidden();
  const noteId = await page
    .locator('[data-note-card]', { hasText: 'First account note' })
    .first()
    .getAttribute('data-note-card');
  // The server answers for the account in use, not for the last one to sign in.
  await seedNotes(page, ['Written after switching back']);

  const box = await settledBox(avatar(page, first));
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 12, { steps: 3 });
  // Stops inside the viewport: Firefox sends no pointerup for a mouse lifted above it.
  await page.mouse.move(x, y - 28, { steps: 3 });
  await page.mouse.up();
  await expect(avatar(page, second)).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'Second account note')).toBeVisible();
  await expect(card(page, 'Written after switching back')).toBeHidden();
  // A swipe is not a tap: the list stays closed.
  await expect(page.getByRole('list', { name: 'Accounts' })).toBeHidden();

  // A reminder's notification opens the app as the account it rang for.
  const firstId = await page.evaluate(
    (email) =>
      (
        JSON.parse(localStorage.getItem('catch-accounts') ?? '[]') as {
          user: { id: string; email: string };
        }[]
      ).find(({ user }) => user.email === email)?.user.id,
    first,
  );
  await page.goto(`/?note=${noteId}&account=${firstId}`);
  // Before the editor, which can take longer to load than the message stays.
  await expect(page.getByText(`Switched to ${first}`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('dialog').getByRole('textbox')).toContainText('First account note', {
    timeout: 30_000,
  });
  expect(page.url()).toBe(new URL(`/u/1/?note=${noteId}`, page.url()).href);
});

test('tabs show different accounts side by side, and signing one out leaves the rest', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Tabs and signing out do not depend on the layout.');
  const first = await signUp(page);
  await seedNotes(page, ['First account note']);
  const second = await addAccount(page, first);
  await seedNotes(page, ['Second account note']);

  // A new tab starts as the account last used.
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(avatar(tab, second)).toBeVisible({ timeout: 30_000 });
  await avatar(page, second).click();
  const accounts = page.getByRole('list', { name: 'Accounts' });
  await accounts.getByRole('button', { name: first, exact: true }).click();
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'First account note')).toBeVisible();

  // The other tab keeps the second account, through a reload and while writing.
  await tab.reload();
  await expect(avatar(tab, second)).toBeVisible({ timeout: 30_000 });
  await expect(card(tab, 'Second account note')).toBeVisible();
  await seedNotes(tab, ['Written in the second tab']);
  await seedNotes(page, ['Written in the first tab']);
  await expect(card(tab, 'Written in the second tab')).toBeVisible();
  await expect(card(tab, 'Written in the first tab')).toBeHidden();
  await expect(card(page, 'Written in the first tab')).toBeVisible();
  await expect(card(page, 'Written in the second tab')).toBeHidden();

  await avatar(page, first).click();
  await page.getByRole('button', { name: `Sign out ${second}`, exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Sign out ${second}?` });
  await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(confirm).toBeHidden();
  await avatar(page, first).click();
  await expect(accounts.getByRole('listitem')).toHaveCount(1);
  await page.keyboard.press('Escape');
  // The tab that was showing the signed-out account moves to the one that is left.
  await expect(avatar(tab, first)).toBeVisible({ timeout: 30_000 });
  await expect(card(tab, 'Written in the first tab')).toBeVisible();
  await tab.close();

  // Signing out the account in use goes to sign-in only when no other is left.
  await addAccount(page, first);
  await page.goto('/settings/account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'First account note')).toBeVisible();
  await page.goto('/settings/account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('button', { name: 'Back to your notes' })).toBeHidden();
});

test('signing out asks first about changes another tab has queued', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
  const email = await signUp(page);
  await seedNotes(page, ['Synced note']);
  // The first tab keeps the outbox. The second has nothing of its own waiting.
  const tab = await page.context().newPage();
  await tab.goto('/settings/account');
  await expect(tab.getByText(email).first()).toBeVisible({ timeout: 30_000 });
  await page.route('**/api/**', (route) => route.abort());
  await createNote(page, 'Queued in the first tab');
  await expect(page.getByRole('button', { name: /^Offline, \d+ changes? waiting$/ })).toBeVisible();

  await tab.getByRole('button', { name: 'Sign out', exact: true }).click();
  const confirm = tab.getByRole('dialog', { name: 'Sign out?' });
  await expect(confirm).toContainText(
    /Signing out deletes (1 change that has|\d+ changes that have) not reached the server/,
  );
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  // Nothing was deleted: the change still reaches the server.
  await page.unroute('**/api/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await tab.goto('/');
  await expect(card(tab, 'Queued in the first tab')).toBeVisible({ timeout: 30_000 });
});

test('a page kept open after its account signed out does not act as another', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Whose request it is does not depend on the layout.');
  test.slow();
  const first = await signUp(page);
  const tab = await page.context().newPage();
  await tab.goto('/');
  // An open composer keeps the first account's page from leaving.
  await tab.getByRole('button', { name: 'New note' }).click({ timeout: APP_LOAD_TIMEOUT });
  await expect(
    tab.getByRole('region', { name: 'New note', exact: true }).getByRole('textbox'),
  ).toBeFocused();
  // The browser's cookie is now the second account's.
  const second = await addAccount(page, first);
  await avatar(page, second).click();
  await page.getByRole('button', { name: `Sign out ${first}`, exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Sign out ${first}?` });
  await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(confirm).toBeHidden();
  const asked = () =>
    tab.evaluate(async () => {
      const { api } = await import(/* @vite-ignore */ '/src/lib/api.ts');
      const { authClient, getAuthToken } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
      const status = await api.reminderSettings().then(
        () => 200,
        (error: { status?: number }) => error.status,
      );
      return { token: getAuthToken(), status, session: (await authClient.getSession()).data };
    });
  await expect.poll(asked).toEqual({ token: null, status: 401, session: null });
  await tab.close();
});

test('signing out does not wait for a server that never answers', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  await signUp(page);
  await seedNotes(page, ['Synced note']);
  await page.goto('/settings/account');
  const stored = () =>
    page.evaluate(async () => ({
      token: localStorage.getItem('catch-auth-token'),
      unfinished: localStorage.getItem('catch-unfinished-sign-outs'),
      outboxes: (await indexedDB.databases()).filter(({ name }) => name?.includes('outbox')).length,
    }));
  let asked = 0;
  // Neither fulfilled nor continued: the request stays open.
  await page.route('**/api/auth/sign-out', () => {
    asked += 1;
  });
  await page
    .getByRole('button', { name: 'Sign out', exact: true })
    .click({ timeout: APP_LOAD_TIMEOUT });
  await expect(page).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  expect(asked).toBe(1);
  await expect.poll(stored).toEqual({ token: null, unfinished: null, outboxes: 0 });
});

test('changing a name belongs to the tab’s account while another is active on the device', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Account isolation across tabs does not depend on the layout.');
  const first = await signUp(page);
  const second = await addAccount(page, first);
  const tab = await page.context().newPage();
  await tab.goto('/u/2/settings/account');
  await avatar(page, second).click();
  await page
    .getByRole('list', { name: 'Accounts' })
    .getByRole('button', { name: first, exact: true })
    .click();
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await tab.getByRole('button', { name: 'Change name' }).click();
  const dialog = tab.getByRole('dialog', { name: 'Change name' });
  await dialog.getByLabel('Name', { exact: true }).fill('Second Account');
  await dialog.getByRole('button', { name: 'Save name' }).click();
  await expect(dialog).toBeHidden();
  await expect(tab.getByRole('region', { name: 'Signed in as' })).toContainText('Second Account');
  await page.reload();
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await avatar(page, first).click();
  await expect(page.getByRole('list', { name: 'Accounts' })).toContainText('Second Account');
  await openApp(page, '/u/1/settings/account');
  const summary = page.getByRole('region', { name: 'Signed in as' });
  await expect(summary).toContainText(first);
  await expect(summary).not.toContainText('Second Account');
  await reloadApp(tab);
  await expect(tab.getByRole('region', { name: 'Signed in as' })).toContainText('Second Account');
  await tab.close();
});

test('an address names its account, as a bookmark of it does', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Addresses do not depend on the layout.');
  const first = await signUp(page);
  await seedNotes(page, ['First account note']);
  // One account has nobody to be told apart from.
  await expect(page).toHaveURL(new URL('/', page.url()).href);
  const second = await addAccount(page, first);
  await seedNotes(page, ['Second account note']);

  // The tab shows the second account; the address asks for the first.
  await page.goto('/u/1/search');
  await expect(page).toHaveURL(/\/u\/1\/search$/);
  await page.goto('/u/1/');
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'First account note')).toBeVisible();
  // Moving about the app and opening a note stay at the account's addresses.
  await card(page, 'First account note').click();
  await expect(page).toHaveURL(/\/u\/1\/\?note=/);
  await page.reload();
  await expect(page.getByRole('dialog').getByRole('textbox')).toContainText('First account note', {
    timeout: 30_000,
  });
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/u\/1\/$/);

  // Another tab opens the other account's address beside it.
  const tab = await page.context().newPage();
  await tab.goto('/u/2/');
  await expect(avatar(tab, second)).toBeVisible({ timeout: 30_000 });
  await expect(card(tab, 'Second account note')).toBeVisible();
  await tab.close();
  await page.reload();
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });

  // An address of an account that signed out asks for it, then carries on to its page.
  await avatar(page, first).click();
  await page.getByRole('button', { name: `Sign out ${second}`, exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Sign out ${second}?` });
  await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(confirm).toBeHidden();
  await avatar(page, first).click();
  await expect(page.getByRole('list', { name: 'Accounts' }).getByRole('listitem')).toHaveCount(1);
  await openApp(page, '/u/2/search');
  await expect(page).toHaveURL(/\/login\?redirect=%2Fsearch$/);
  await page.getByLabel('Email').fill(second);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/u\/2\/search$/, { timeout: 30_000 });
  await page.goto('/u/2/');
  await expect(avatar(page, second)).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'Second account note')).toBeVisible();
});

test('putting the accounts in order renumbers their addresses, in every open tab', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Addresses do not depend on the layout.');
  const first = await signUp(page);
  await seedNotes(page, ['First account note']);
  const second = await addAccount(page, first);
  await seedNotes(page, ['Second account note']);
  await expect(page).toHaveURL(/\/u\/2\/$/);
  const tab = await page.context().newPage();
  await tab.goto('/u/1/');
  await expect(avatar(tab, first)).toBeVisible({ timeout: 30_000 });

  await avatar(page, second).click();
  const accounts = page.getByRole('list', { name: 'Accounts' });
  const rows = accounts.getByRole('listitem');
  await expect(rows).toHaveCount(2);
  const handle = await settledBox(page.getByRole('button', { name: `Move ${second}` }));
  const above = await settledBox(rows.first());
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - above.height / 2, { steps: 5 });
  await page.mouse.move(x, y - above.height - 4, { steps: 5 });
  await page.mouse.up();
  await expect(rows.first()).toContainText(second);

  // This tab and the other keep their accounts and take their new numbers, without loading.
  await expect(page).toHaveURL(/\/u\/1\/$/);
  await expect(tab).toHaveURL(/\/u\/2\/$/);
  await expect(avatar(tab, first)).toBeVisible();
  // Its links say so too.
  await expect(tab.getByRole('link', { name: 'Search' }).first()).toHaveAttribute(
    'href',
    '/u/2/search',
  );
  await page.keyboard.press('Escape');
  await expect(accounts).toBeHidden();
  await expect(page.getByRole('link', { name: 'Search' }).first()).toHaveAttribute(
    'href',
    '/u/1/search',
  );
  // The new numbers hold across loads.
  await page.goto('/u/1/');
  await expect(avatar(page, second)).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'Second account note')).toBeVisible();
  await tab.reload();
  await expect(avatar(tab, first)).toBeVisible({ timeout: 30_000 });
  await expect(tab).toHaveURL(/\/u\/2\/$/);
  await expect(card(tab, 'First account note')).toBeVisible();
  await tab.close();
});

test('a capture saves to the account picked on it, keeping what was typed', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Choosing the account does not depend on the layout.');
  const first = await signUp(page);
  const second = await addAccount(page, first);
  await seedNotes(page, ['Second account note']);
  await page.route('**/api/link-previews/intake', (route) =>
    route.fulfill({
      json: {
        title: 'Fetched title',
        description: 'Fetched description',
        siteName: 'Example',
        imageHash: null,
        imageWidth: null,
        imageHeight: null,
        iconHash: null,
        hue: null,
      },
    }),
  );

  // The bookmarklet's address names no account: it opens as the one last used.
  await openApp(
    page,
    `/capture#${new URLSearchParams({ url: 'https://example.com/read', title: 'Page', popup: 'true' })}`,
  );
  await expect(page).toHaveURL(/\/u\/2\/capture#/);
  const picker = page.getByRole('button', { name: `Account: ${second}`, exact: true });
  await expect(picker).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel('Description')).toHaveValue('Fetched description');
  await page.getByLabel('Title', { exact: true }).fill('My own title');
  await page.getByLabel('Your notes').fill('Read this later');

  await picker.click();
  await page
    .getByRole('list', { name: 'Accounts' })
    .getByRole('button', { name: first, exact: true })
    .click();
  await expect(page.getByRole('button', { name: `Account: ${first}`, exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page).toHaveURL(/\/u\/1\/capture#/);
  await expect(page.getByText(`Switched to ${first}`)).toBeVisible();
  // Fetched again for the new account, without replacing what was typed.
  await expect(page.getByLabel('Description')).toHaveValue('Fetched description');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('My own title');
  await expect(page.getByLabel('Your notes')).toHaveValue('Read this later');
  await page.getByRole('button', { name: 'Save link', exact: true }).click();
  await expect(page.getByText(`Your note is in Gallery for ${first}.`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close window' })).toBeVisible();

  // The account picked is the one the next capture, or a new tab, starts as.
  // Gallery shows a link note as its page's preview.
  const captured = page.locator('[data-note-card]', { hasText: 'example.com/read' });
  await page.goto('/');
  await expect(avatar(page, first)).toBeVisible({ timeout: 30_000 });
  await expect(captured).toBeVisible();
  await expect(card(page, 'Second account note')).toBeHidden();
  await page.goto('/u/2/');
  await expect(card(page, 'Second account note')).toBeVisible({ timeout: 30_000 });
  await expect(captured).toBeHidden();
});
