import { expect, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
  openApp,
  openNote,
  reloadApp,
  seedNotes,
  signUp,
  waitForSyncedRow,
} from './helpers';
import { cutOffServer } from './serverConnection';

/**
 * Keeps the page busy from now on, as one that draws many notes on a slow phone. It then hears from
 * the browser late that a change is stored, and is gone by then if it reloads.
 */
function keepBusy() {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    const end = performance.now() + 40;
    while (performance.now() < end);
    port2.postMessage(null);
  };
  port2.postMessage(null);
}

test('changes made offline right before a reload are kept, however busy the page is', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What the device stores does not depend on the layout.');
  await signUp(page);
  await seedNotes(page, ['Bake bread']);
  await waitForSyncedRow(page, 'Bake bread');
  // What is shown after a reload was on the device.
  await cutOffServer(page);
  // The next step calls it at once. A production build runs no code from a string.
  await page.evaluate(`window.keepBusy = ${keepBusy}`);
  await page.evaluate(
    async ({ titles }) => {
      const { createNote, updateNote } = await import('/src/lib/notes.ts');
      const { notesCollection } = await import('/src/lib/collections.ts');
      const { getSignedInUser } = await import('/src/lib/auth.ts');
      const content = (title: string) => [{ type: 'heading', props: { level: 3 }, content: title }];
      const [bread] = [...notesCollection.values()];
      for (const title of titles)
        createNote({ userId: getSignedInUser().id, content: content(title) });
      updateNote(bread.id, { content: content('Bake rye') });
      (window as unknown as { keepBusy: () => void }).keepBusy();
    },
    { titles: ['First of three', 'Second of three', 'Third of three'] },
  );
  await reloadApp(page);
  for (const title of ['First of three', 'Second of three', 'Third of three', 'Bake rye'])
    await expect.soft(card(page, title)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByRole('button', { name: 'Offline, 4 changes waiting' })).toBeVisible();
});

test('text typed in a note right before a reload is kept', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, ['Shopping']);
  await waitForSyncedRow(page, 'Shopping');
  // What is shown after a reload was on the device.
  await cutOffServer(page);
  const dialog = await openNote(page, 'Shopping');
  await caretToEnd(dialog.getByText('Shopping'));
  await page.keyboard.type(' for two');
  await expect(dialog.getByText('Shopping for two')).toBeVisible();
  await page.evaluate(keepBusy);
  // Not `reloadApp`: the phone layout opens straight into the note, which is outside the app's root.
  await page.reload();
  await expect(page.getByText('Shopping for two').first()).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});

test('text typed in a vault note right before a reload is kept', async ({ page, isMobile }) => {
  test.skip(isMobile, 'What the device stores does not depend on the layout.');
  await signUp(page);
  await page.evaluate(async () => {
    const { createVault, enterVault } = await import('/src/lib/vault.ts');
    const { createNote } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    // Remembered, so that the reload opens it again by itself.
    await createVault('correct horse battery', true);
    enterVault();
    await createNote({
      userId: getSignedInUser().id,
      vault: true,
      content: [{ type: 'heading', props: { level: 3 }, content: 'Locker' }],
    }).transaction.isPersisted.promise;
  });
  // What is shown after a reload was on the device.
  await cutOffServer(page);
  const dialog = await openNote(page, 'Locker');
  await caretToEnd(dialog.getByText('Locker'));
  await page.keyboard.type(' by the stairs');
  await expect(dialog.getByText('Locker by the stairs')).toBeVisible();
  await page.evaluate(keepBusy);
  await reloadApp(page);
  await expect(page.getByText('Locker by the stairs').first()).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});

/** Whether this device still has a key that opens the vault by itself. */
const opensByItself = (page: Page) =>
  page.evaluate(async () => {
    const { loadVaultKey } = await import('/src/lib/vaultKeyStore.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    return (await loadVaultKey(getSignedInUser().id)) !== null;
  });

async function rememberedVault(page: Page) {
  await signUp(page);
  await page.evaluate(async () => {
    const { createVault } = await import('/src/lib/vault.ts');
    await createVault('correct horse battery', true);
  });
  await openApp(page, '/settings/vault');
  await expect(page.getByRole('button', { name: 'Lock now' })).toBeVisible();
  expect(await opensByItself(page)).toBe(true);
}

for (const { when, atOnce } of [
  { when: 'right before a reload', atOnce: false },
  // Before the device has even opened the database that the key is in.
  { when: 'in the same moment as a reload', atOnce: true },
])
  test(`a remembered vault locked ${when} stays locked`, async ({ page, isMobile }) => {
    test.skip(isMobile, 'What the device stores does not depend on the layout.');
    await rememberedVault(page);
    await page.evaluate(keepBusy);
    const reloaded = page.waitForEvent('load');
    await page
      .getByRole('button', { name: 'Lock now' })
      .evaluate((button: HTMLButtonElement, atOnce) => {
        button.click();
        if (atOnce) window.location.reload();
      }, atOnce);
    if (atOnce) await reloaded;
    else await reloadApp(page);
    await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect.poll(() => opensByItself(page)).toBe(false);
    // Only this visit's lock is undone by the password: the vault is not locked for good.
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    const gate = page.getByRole('dialog', { name: 'Vault' });
    await gate.getByLabel('Vault password').fill('correct horse battery');
    await gate.getByRole('switch', { name: 'Remember on this device' }).click();
    await gate.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Lock now' })).toBeVisible();
    await expect(gate).toBeHidden();
    await reloadApp(page);
    await expect(page.getByRole('button', { name: 'Lock now' })).toBeVisible();
  });

test('a vault key the device cannot delete is reported, and does not open the vault again', async ({
  page,
}) => {
  await rememberedVault(page);
  // As a failing device, across reloads, until the test has it work again.
  await page.addInitScript(() => {
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      if (this.transaction.db.name.startsWith('catch-vault-') && !('deviceWorks' in window))
        throw new DOMException('The device failed.', 'UnknownError');
      return remove.call(this, key);
    };
  });
  await reloadApp(page);
  await page.getByRole('button', { name: 'Lock now' }).click();
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();
  await expect(
    page.getByText('The vault is locked, but its key may still be on this device.'),
  ).toBeVisible();
  await expect(page.getByText('It may still be on this device', { exact: true })).toBeVisible();
  expect(await opensByItself(page)).toBe(true);
  // A try that fails again says so in a toast of its own, as the one it was asked from leaves.
  const toasts = page.locator('[data-sonner-toast]');
  await toasts.evaluate((toast) => toast.setAttribute('data-first-try', ''));
  await toasts.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('[data-sonner-toast]:not([data-first-try])')).toContainText(
    'Could not delete vault key',
  );
  await expect(page.locator('[data-first-try]')).toHaveCount(0);
  await expect(toasts).toHaveCount(1);

  // Neither this tab nor a new one opens the vault with the key that is left.
  await reloadApp(page);
  await expect(page.getByText('It may still be on this device', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();
  const other = await page.context().newPage();
  await openApp(other, '/settings/vault');
  await expect(other.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();
  await other.close();

  await page.evaluate(() => Object.assign(window, { deviceWorks: true }));
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Vault key deleted from this device')).toBeVisible();
  await expect(page.getByText('It may still be on this device', { exact: true })).toHaveCount(0);
  expect(await opensByItself(page)).toBe(false);
});

test('a lock in one tab is not undone by another that has the vault open', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What the device stores does not depend on the layout.');
  await rememberedVault(page);
  const other = await page.context().newPage();
  await openApp(other, '/settings/vault');
  await expect(other.getByRole('button', { name: 'Lock now' })).toBeVisible();
  await page.getByRole('button', { name: 'Lock now' }).click();
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();
  await expect.poll(() => opensByItself(page)).toBe(false);
  for (const tab of [other, page]) {
    await reloadApp(tab);
    await expect(tab.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();
  }
});
