import { expect, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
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
