// An edit the server took, whose answer was lost: the resend is answered `{ txid: null }`, the app
// keeps nothing of it, and an offline restart shows the text from before. The cases with
// "answer lost: true" fail until that is fixed.
//
//   ./scripts/dev.sh e2e lostAnswer.spec.ts --project desktop --retries 0

import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  card,
  caretToEnd,
  openNote,
  seedNotes,
  signUp,
  waitForSyncedRow,
} from './helpers';

test.beforeEach(() => test.slow());

const queued = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const { queuedWriteIds } = await import('/src/lib/localStore.ts');
    return getSyncStatus().pending + (await queuedWriteIds(getSignedInUser().id)).length;
  });

/** The server takes the first edit of a note, and its answer is lost. Resolves to later answers. */
async function loseAnswer(page: Page, path: RegExp) {
  const answers: string[] = [];
  let lost = false;
  await page.route(path, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const response = await route.fetch();
    answers.push(await response.text());
    if (lost) return route.fulfill({ response });
    lost = true;
    await route.abort();
  });
  return answers;
}

async function reopenOffline(page: Page) {
  const reopened = await page.context().newPage();
  await reopened.route('**/api/**', (route) => route.abort());
  await page.close();
  await reopened.goto('/');
  return reopened;
}

for (const loses of [false, true]) {
  test(`resent text, answer lost: ${loses}`, async ({ page }) => {
    await signUp(page);
    await seedNotes(page, [{ title: 'Trip', body: 'AAA' }]);
    await waitForSyncedRow(page, 'Trip');
    await expect.poll(() => queued(page)).toBe(0);
    await page.route('**/api/shapes/**', (route) => route.abort());
    const answers = loses ? await loseAnswer(page, /\/api\/notes\/[^/]+$/) : [];
    const before = await openNote(page, 'Trip');
    await caretToEnd(before.getByText('AAA'));
    await page.keyboard.type(' BBB');
    await expect(before.getByText('AAA BBB')).toBeVisible();
    await page.waitForTimeout(1500);
    await expect.poll(() => queued(page), { timeout: 80_000 }).toBe(0);
    console.log('ANSWERS', loses, answers.join(' then '));

    const reopened = await reopenOffline(page);
    const after = await openNote(reopened, 'Trip');
    const shown = await after.getByText('AAA').innerText();
    console.log('SHOWN', loses, shown);
    await caretToEnd(after.getByText('AAA'));
    await reopened.keyboard.type(' CCC');
    await expect.poll(() => queued(reopened)).toBeGreaterThan(0);
    const sent = reopened.waitForRequest(
      (request) => request.method() === 'PATCH' && (request.postData() ?? '').includes('CCC'),
      { timeout: 60_000 },
    );
    await reopened.unroute('**/api/**');
    await reopened.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await sent).postData()).toContain('AAA BBB CCC');
  });

  test(`resent vault note, answer lost: ${loses}`, async ({ page }) => {
    const password = 'correct horse battery';
    await signUp(page);
    await page.getByRole('button', { name: 'Open the vault' }).click();
    const gate = page.getByRole('dialog', { name: 'Vault' });
    await gate.getByLabel('Vault password').fill(password);
    await gate.getByLabel('Repeat it').fill(password);
    await gate.getByRole('button', { name: 'Create vault' }).click();
    await gate.getByRole('button', { name: 'I have saved it' }).click();
    await expect(page.getByRole('heading', { name: 'Vault', exact: true })).toBeVisible();
    const save = (title: string) =>
      page.evaluate(async (title) => {
        const { createNote, updateNote } = await import('/src/lib/notes.ts');
        const { vaultNotesCollection } = await import('/src/lib/collections.ts');
        const { getSignedInUser } = await import('/src/lib/auth.ts');
        const content = [{ type: 'heading', props: { level: 3 }, content: title }];
        const [id] = [...vaultNotesCollection.keys()];
        if (id) updateNote(id, { content });
        else
          await createNote({ userId: getSignedInUser().id, vault: true, content }).transaction
            .isPersisted.promise;
      }, title);
    await save('Sealed before');
    await expect(card(page, 'Sealed before')).toBeVisible();
    await expect.poll(() => queued(page)).toBe(0);
    await page.route('**/api/shapes/**', (route) => route.abort());
    const answers = loses ? await loseAnswer(page, /\/api\/vault\/notes\/[^/]+$/) : [];
    await save('Sealed after');
    await expect(card(page, 'Sealed after')).toBeVisible();
    await expect.poll(() => queued(page), { timeout: 80_000 }).toBe(0);
    console.log('ANSWERS vault', loses, answers.join(' then '));
    const reopened = await reopenOffline(page);
    await reopened
      .getByRole('button', { name: 'Open the vault' })
      .click({ timeout: APP_LOAD_TIMEOUT });
    const locked = reopened.getByRole('dialog', { name: 'Vault' });
    await locked.getByLabel('Vault password').fill(password);
    await locked.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(card(reopened, 'Sealed after')).toBeVisible();
  });
}
