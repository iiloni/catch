import { createHash } from 'node:crypto';
import {
  type HistoryCapture,
  type HistoryState,
  historyArchiveSchema,
  historyCaptureResultSchema,
  historyListSchema,
  historyRestoreContextSchema,
  historyRestoreResultSchema,
} from '../packages/shared/src/history';
import {
  canonicalHistory,
  decodeHistory,
  encodeHistory,
} from '../packages/shared/src/historyCodec';
import { historyReading } from '../packages/shared/src/historyReading';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '../packages/shared/src/protocol';
import { type APIRequestContext, expect, type Locator, type Page, test } from './fixtures';
import {
  bearerToken,
  card,
  dropSelection,
  noteAction,
  openApp,
  openNote,
  reloadApp,
  seedNotes,
  selectAll,
  selectTextOf,
  settledBox,
  signUp,
} from './helpers';
import { cutOffServer } from './serverConnection';

/** The dock's row while versions are reviewed: their list on a phone, and the actions. */
const historyDock = (page: Page) => page.locator('[data-history-dock]');

/** Reads versions without their changes marked in them, as the switch off leaves it. */
const hideChanges = (page: Page) =>
  page.addInitScript(() => localStorage.setItem('catch-history-changes', 'false'));

/** Reads the earliest version, or the latest one labelled with how it came to be saved. */
async function chooseVersion(page: Page, which: 'earliest' | 'Before restore') {
  // The current note is listed first, and alone until the versions have loaded.
  const row = async (rows: Locator) => {
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    return (which === 'earliest' ? rows : rows.filter({ hasText: which })).last();
  };
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history).toBeVisible();
  const versions = history.getByRole('navigation', { name: 'Saved versions' });
  // Beside the reader when there is room; otherwise the dock grows into the list.
  if (await versions.isVisible()) {
    await (await row(versions.locator('button[aria-pressed]'))).click();
    return;
  }
  await historyDock(page).getByRole('button', { name: 'Choose a version' }).click();
  const list = historyDock(page).getByRole('listbox', { name: 'Choose a version' });
  await (await row(list.getByRole('option'))).click();
  await expect(list).toBeHidden();
}

let counter = 0;
const id = () => {
  const time = Date.now().toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${(++counter).toString(16).padStart(12, '0')}`;
};
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const state = (text: string): HistoryState => ({
  content: [{ id: 'body', type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }],
  files: [],
});
async function account(request: APIRequestContext) {
  const result = await request.post('/api/auth/sign-up/email', {
    headers: { Origin: new URL(test.info().project.use.baseURL ?? '').origin },
    data: { email: `history-${id()}@example.com`, password: 'password123', name: '' },
  });
  expect(result.ok(), await result.text()).toBeTruthy();
  return {
    Authorization: `Bearer ${bearerToken(result)}`,
    [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
  };
}
async function newNote(
  request: APIRequestContext,
  headers: Record<string, string>,
  content: HistoryState['content'],
) {
  const noteId = id();
  const response = await request.post('/api/notes', {
    headers,
    data: {
      id: noteId,
      content,
      color: 'blue',
      isPinned: true,
      isArchived: true,
      position: 'a0',
      hiddenLinks: [],
    },
  });
  expect(response.ok()).toBeTruthy();
  return noteId;
}
async function list(request: APIRequestContext, headers: Record<string, string>, noteId: string) {
  const response = await request.get(`/api/note-history/${noteId}`, { headers });
  expect(response.ok()).toBeTruthy();
  return historyListSchema.parse(await response.json());
}

test('a batch that repeats an id keeps history of the note that was stored', {
  tag: '@api',
}, async ({ request }) => {
  const headers = await account(request);
  const noteId = id();
  const note = (text: string) => ({
    id: noteId,
    content: state(text).content,
    color: 'default',
    isPinned: false,
    isArchived: false,
    position: 'a0',
    hiddenLinks: [],
  });
  const response = await request.post('/api/notes/batch', {
    headers,
    data: { notes: [note('Stored words'), note('Skipped words')] },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const { versions } = await list(request, headers, noteId);
  expect(versions).toHaveLength(1);
  expect(versions[0]?.contentKey).toBe(digest(canonicalHistory(state('Stored words'))));
});

test('the server names how a version reads, whatever its block ids and written-out defaults', {
  tag: '@api',
}, async ({ request }) => {
  const headers = await account(request);
  const typed = state('The same words').content;
  const rewritten = [
    {
      id: 'pasted',
      type: 'paragraph',
      props: { textColor: 'default', textAlignment: 'left' },
      content: [
        { type: 'text', text: 'The same ', styles: { bold: false } },
        { type: 'text', text: 'words', styles: {} },
      ],
      children: [],
    },
  ];
  const first = (await list(request, headers, await newNote(request, headers, typed))).versions[0];
  const second = (await list(request, headers, await newNote(request, headers, rewritten)))
    .versions[0];
  expect(first?.readingKey).toBe(digest(historyReading(typed)));
  expect(second?.readingKey).toBe(first?.readingKey);
  expect(second?.contentKey).not.toBe(first?.contentKey);
  const other = (
    await list(request, headers, await newNote(request, headers, state('Other words').content))
  ).versions[0];
  expect(other?.readingKey).not.toBe(first?.readingKey);
});

test('history restores atomically, preserves note settings, rejects newer edits and never replays an old write over a restore', {
  tag: '@api',
}, async ({ request }) => {
  const headers = await account(request);
  const other = await account(request);
  const original = state('Original content');
  const noteId = await newNote(request, headers, original.content);
  const previewUrl = 'https://example.com/preview';
  expect(
    (
      await request.patch(`/api/notes/${noteId}`, {
        headers: { ...headers, [API_PROTOCOL_HEADER]: '5' },
        data: { galleryPreviewUrl: previewUrl },
      })
    ).ok(),
  ).toBeTruthy();
  const baseline = (await list(request, headers, noteId)).versions[0]!;
  const originId = id();
  const operationId = id();
  const edit = {
    content: state('Content before restore').content,
    history: { originId, operationId },
  };
  expect((await request.patch(`/api/notes/${noteId}`, { headers, data: edit })).ok()).toBeTruthy();
  const contextResponse = await request.get(`/api/note-history/${noteId}/restore-context`, {
    headers,
  });
  const context = historyRestoreContextSchema.parse(await contextResponse.json());
  expect(
    (
      await request.patch(`/api/notes/${noteId}`, {
        headers: { ...headers, [API_PROTOCOL_HEADER]: '5' },
        data: { content: state('A newer edit').content },
      })
    ).ok(),
  ).toBeTruthy();
  const restore = {
    operationId: id(),
    versionId: baseline.id,
    epoch: context.summary.epoch,
    expectedToken: context.summary.contentToken,
  };
  const conflict = await request.post(`/api/note-history/${noteId}/restore`, {
    headers,
    data: restore,
  });
  expect(conflict.status()).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'HISTORY_RESTORE_STALE' });
  const fresh = historyRestoreContextSchema.parse(
    await (await request.get(`/api/note-history/${noteId}/restore-context`, { headers })).json(),
  );
  const accepted = { ...restore, operationId: id(), expectedToken: fresh.summary.contentToken };
  const response = await request.post(`/api/note-history/${noteId}/restore`, {
    headers,
    data: accepted,
  });
  expect(response.ok()).toBeTruthy();
  const restored = historyRestoreResultSchema.parse(await response.json());
  expect(restored.note?.content).toEqual(original.content);
  expect(restored.note).toMatchObject({
    color: 'blue',
    isPinned: true,
    isArchived: true,
    position: 'a0',
    galleryPreviewUrl: previewUrl,
  });
  const count = (await list(request, headers, noteId)).summary.versionCount;
  expect((await request.patch(`/api/notes/${noteId}`, { headers, data: edit })).ok()).toBeTruthy();
  expect(
    (await request.post(`/api/note-history/${noteId}/restore`, { headers, data: accepted })).ok(),
  ).toBeTruthy();
  expect((await list(request, headers, noteId)).summary.versionCount).toBe(count);
  const receipt = historyRestoreResultSchema.parse(
    await (
      await request.get(`/api/note-history/${noteId}/restores/${accepted.operationId}`, { headers })
    ).json(),
  );
  expect(receipt.note?.content).toEqual(original.content);
  for (const path of [
    `/api/note-history/${noteId}`,
    `/api/note-history/${noteId}/versions/${baseline.id}`,
    `/api/note-history/${noteId}/restore-context`,
    `/api/note-history/${noteId}/restores/${accepted.operationId}`,
  ])
    expect((await request.get(path, { headers: other })).status()).toBe(404);
  expect(
    (
      await request.post(`/api/note-history/${noteId}/restore`, { headers: other, data: accepted })
    ).status(),
  ).toBe(404);
});

test('retained deltas reconstruct exactly, expired captures cannot return, and clear rejects the old epoch without changing current content', {
  tag: '@api',
}, async ({ request }) => {
  test.setTimeout(90_000);
  const headers = await account(request);
  let previous = state('An unchanged long paragraph '.repeat(100));
  const noteId = await newNote(request, headers, previous.content);
  let timeline = await list(request, headers, noteId);
  let parent = timeline.versions[0]!;
  const originId = id();
  let expiredCapture: HistoryCapture | undefined;
  for (let index = 1; index <= 140; index++) {
    const next = state(`${'An unchanged long paragraph '.repeat(100)} ${index}`);
    const encoded = encodeHistory(next, { state: previous, depth: parent.depth });
    const capture: HistoryCapture = {
      id: id(),
      noteId,
      epoch: timeline.summary.epoch,
      kind: 'note',
      originId,
      capturedAt: new Date(),
      reason: 'edit',
      representation: encoded.representation,
      parentId: encoded.representation === 'delta' ? parent.id : null,
      depth: encoded.depth,
      contentKey: digest(canonicalHistory(next)),
      payloadKey: digest(encoded.data),
      sourceKey: null,
      format: 1,
      data: Buffer.from(encoded.data).toString('base64'),
    };
    if (index === 1) expiredCapture = capture;
    const result = await request.post(`/api/note-history/${noteId}/captures`, {
      headers,
      data: capture,
    });
    expect(result.ok(), await result.text()).toBeTruthy();
    previous = next;
    parent = {
      ...capture,
      sequence: index + 1,
      receivedAt: new Date(),
      representation: encoded.representation,
      reason: 'edit',
    };
  }
  timeline = await list(request, headers, noteId);
  expect(timeline.summary.versionCount).toBe(128);
  const archive = historyArchiveSchema.parse(
    await (
      await request.get(`/api/note-history/${noteId}/versions/${parent.id}`, { headers })
    ).json(),
  );
  expect(archive.versions.length).toBeLessThanOrEqual(32);
  let decoded: HistoryState | undefined;
  for (const row of archive.versions) {
    expect(row.representation).not.toBe('vault-note');
    decoded = decodeHistory(
      Buffer.from(row.data, 'base64'),
      row.representation as 'snapshot' | 'delta',
      decoded,
    );
  }
  expect(decoded).toEqual(previous);
  expect(
    (
      await request.post(`/api/note-history/${noteId}/captures`, { headers, data: expiredCapture })
    ).ok(),
  ).toBeTruthy();
  expect((await list(request, headers, noteId)).summary.versionCount).toBe(128);
  const context = historyRestoreContextSchema.parse(
    await (await request.get(`/api/note-history/${noteId}/restore-context`, { headers })).json(),
  );
  const cleared = await request.post(`/api/note-history/${noteId}/clear`, {
    headers,
    data: { epoch: context.summary.epoch, expectedToken: context.summary.contentToken },
  });
  expect(cleared.ok()).toBeTruthy();
  expect((await list(request, headers, noteId)).summary.versionCount).toBe(0);
  const rejected = await request.post(`/api/note-history/${noteId}/captures`, {
    headers,
    data: expiredCapture,
  });
  expect(rejected.status()).toBe(409);
  expect(await rejected.json()).toMatchObject({ code: 'HISTORY_EPOCH_CHANGED' });
  expect(
    historyRestoreContextSchema.parse(
      await (await request.get(`/api/note-history/${noteId}/restore-context`, { headers })).json(),
    ).note?.content,
  ).toEqual(context.note?.content);
});

test('a version that comes after a newer one of its tab is saved under an origin of its own, once', {
  tag: '@api',
}, async ({ request }) => {
  const headers = await account(request);
  const noteId = await newNote(request, headers, state('First words').content);
  const { summary } = await list(request, headers, noteId);
  const originId = id();
  const capture = (text: string) => {
    const encoded = encodeHistory(state(text));
    return {
      id: id(),
      noteId,
      epoch: summary.epoch,
      kind: 'note',
      originId,
      capturedAt: new Date(),
      reason: 'edit',
      representation: 'snapshot',
      parentId: null,
      depth: 0,
      contentKey: digest(canonicalHistory(state(text))),
      payloadKey: digest(encoded.data),
      sourceKey: null,
      format: 1,
      data: Buffer.from(encoded.data).toString('base64'),
    };
  };
  const send = async (data: object) => {
    const response = await request.post(`/api/note-history/${noteId}/captures`, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return historyCaptureResultSchema.parse(await response.json()).version?.id ?? null;
  };
  const late = capture('Late words');
  const newer = capture('Newer words');
  expect(await send(newer)).toBe(newer.id);
  expect(await send(late)).toBeNull();
  const own = { ...late, originId: late.id };
  expect(await send(own)).toBe(late.id);
  expect(await send(own)).toBeNull();
  expect((await list(request, headers, noteId)).versions.map((version) => version.id)).toEqual([
    late.id,
    newer.id,
    expect.any(String),
  ]);
});

test('closing offline preserves history across an immediate reload', async ({ page }) => {
  await hideChanges(page);
  await signUp(page);
  await seedNotes(page, ['Close history original']);
  const dialog = await openNote(page, 'Close history original');
  await cutOffServer(page);
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await selectAll(editor);
  await page.keyboard.type('Close history changed');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  const reopened = await openNote(page, 'Close history changed');
  await expect(reopened.getByRole('textbox')).toContainText('Close history changed');
  await page
    .getByRole('dialog', { name: 'Edit note' })
    .getByRole('button', { name: 'Version history', exact: true })
    .click();
  const history = page.getByRole('region', { name: 'Version history' });
  await chooseVersion(page, 'earliest');
  await expect(history.getByRole('region', { name: 'Version preview' })).toContainText(
    'Close history original',
  );
  await expect(historyDock(page).getByRole('button', { name: 'Restore original' })).toBeDisabled();
});

test('the newest version is listed as the current note, and new formatting is marked', async ({
  page,
}) => {
  await signUp(page);
  await seedNotes(page, [{ title: 'Formatting history', body: 'Words made bold' }]);
  const dialog = await openNote(page, 'Formatting history');
  const editor = dialog.getByRole('textbox').and(page.locator('[contenteditable]'));
  await editor.getByText('Words made bold').click();
  await expect(editor).toBeFocused();
  await selectTextOf(editor.getByText('Words made bold'));
  await page.keyboard.press('Control+b');
  await expect(dialog.locator('strong').filter({ hasText: 'Words made bold' })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await dialog.getByRole('button', { name: 'Version history', exact: true }).click();
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history).toBeVisible();
  // Opening history saved the bold note: that version is the current note, not a second row.
  const beside = history.getByRole('navigation', { name: 'Saved versions' });
  const wide = await beside.isVisible();
  if (!wide) await historyDock(page).getByRole('button', { name: 'Choose a version' }).click();
  const list = wide ? beside : historyDock(page).getByRole('listbox', { name: 'Choose a version' });
  // What the edit replaced is kept by the server and by this device: one snapshot, listed once.
  await expect(wide ? list.locator('button[aria-pressed]') : list.getByRole('option')).toHaveCount(
    2,
  );
  await expect(list.getByText(/^Saved [A-Z]/)).toHaveCount(1);
  if (!wide) await page.mouse.click(10, 300);
  // The current note is read against the version before it: the plain words are struck out
  // and the bold ones added.
  await expect(history.locator('del').filter({ hasText: 'Words made bold' })).toBeVisible();
  await expect(history.locator('ins').filter({ hasText: 'Words made bold' })).toHaveClass(/font-/);
});

test('history preview leaves the editor alone, restores online, and saves a cached version as a new note offline', async ({
  page,
}) => {
  await hideChanges(page);
  await signUp(page);
  const previewUrl = 'https://example.com/history-preview';
  await seedNotes(page, [{ title: 'Original title', body: previewUrl }]);
  const originalId = await card(page, 'Original title').getAttribute('data-note-card');
  const dialog = await openNote(page, 'Original title');
  const linkOptions = dialog
    .locator(`[data-link-card="${previewUrl}"]`)
    .getByRole('button', { name: 'Link options' });
  await linkOptions.click();
  await page.getByRole('menuitem', { name: 'Show as Gallery Preview' }).click();
  // The closing menu restores focus to its trigger. Let that finish
  // before focusing the editor, or Select All can select the page instead of the note.
  await expect(linkOptions).toBeFocused();
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await expect(editor).toBeFocused();
  await selectAll(editor);
  await page.keyboard.type('Changed title');
  await expect(editor).toHaveText('Changed title');
  await page
    .getByRole('dialog', { name: 'Edit note' })
    .getByRole('button', { name: 'Version history', exact: true })
    .click();
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history).toBeVisible();
  await expect(history.getByRole('status')).toHaveCount(0);
  await chooseVersion(page, 'earliest');
  await expect(history.getByRole('region', { name: 'Version preview' })).toContainText(
    'Original title',
  );
  await historyDock(page).getByRole('button', { name: 'Restore original' }).click();
  await historyDock(page).getByRole('button', { name: 'Confirm restore' }).click();
  await expect(history).toBeHidden();
  await expect(dialog.getByRole('textbox')).toContainText('Original title');
  await page
    .getByRole('dialog', { name: 'Edit note' })
    .getByRole('button', { name: 'Version history', exact: true })
    .click();
  await expect(history).toBeVisible();
  await expect(history.getByRole('status')).toHaveCount(0);
  // The note that was restored over is the version saved when history first opened.
  await chooseVersion(page, 'Before restore');
  await expect(history.getByRole('region', { name: 'Version preview' })).toContainText(
    'Changed title',
  );
  // No code can load offline.
  await page.evaluate(async () => {
    await import('/src/lib/collections.ts');
  });
  await page.context().setOffline(true);
  await expect(historyDock(page).getByRole('button', { name: 'Restore original' })).toBeDisabled();
  await historyDock(page).getByRole('button', { name: 'Save as new note' }).click();
  await history.getByRole('button', { name: 'Back to note' }).click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const restoredCard = page.locator(`[data-note-card="${originalId}"]`);
  await expect(restoredCard).toBeVisible();
  await expect(card(page, 'Changed title')).toBeVisible();
  await expect(restoredCard.locator('[data-gallery-preview]')).toHaveAttribute(
    'data-gallery-preview',
    previewUrl,
  );
  await expect(card(page, 'Changed title').locator('[data-gallery-preview]')).toHaveCount(0);
  const copyId = await card(page, 'Changed title').getAttribute('data-note-card');
  expect(
    await page.evaluate(async (id) => {
      const { notesCollection } = await import('/src/lib/collections.ts');
      return notesCollection.get(id!)?.galleryPreviewUrl;
    }, copyId),
  ).toBeNull();
  await page.context().setOffline(false);
});

test('history keeps the working editor and scroll position, and closes its picker before the reader', async ({
  page,
}) => {
  await hideChanges(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await signUp(page);
  await seedNotes(page, ['History navigation']);
  const dialog = await openNote(page, 'History navigation');
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await selectAll(editor);
  await page.keyboard.type(
    [
      'Changed navigation',
      ...Array.from(
        { length: 12 },
        (_, i) => `Paragraph ${i + 1}: keep the editor and its scroll position.`,
      ),
    ].join('\n'),
  );
  await editor.evaluate((element) => element.setAttribute('data-history-test', 'original-editor'));
  const entry = dialog.getByRole('button', { name: 'Version history', exact: true });
  await expect(
    page.locator('[data-note-toolbar]').getByRole('button', { name: 'Version history' }),
  ).toHaveCount(0);
  await entry.click();
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history).toBeVisible();
  const scrollTop = await dialog
    .locator('[data-note-scroll]')
    .evaluate((element) => element.scrollTop);
  await historyDock(page).getByRole('button', { name: 'Choose a version' }).click();
  const picker = historyDock(page).getByRole('listbox', { name: 'Choose a version' });
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(history).toBeVisible();
  await chooseVersion(page, 'earliest');
  await expect(history.getByRole('region', { name: 'Version preview' })).toContainText(
    'History navigation',
  );
  await historyDock(page).getByRole('button', { name: 'Restore original' }).click();
  await expect(historyDock(page).getByRole('region', { name: 'Confirm restore' })).toBeVisible();
  await page.waitForTimeout(700);
  await page.keyboard.press('Escape');
  await expect(historyDock(page).getByRole('region', { name: 'Confirm restore' })).toBeHidden();
  await expect(history.getByRole('region', { name: 'Version preview' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history.getByRole('region', { name: 'Version preview' })).toBeHidden();
  await expect(history).toBeVisible();
  expect(
    await dialog
      .locator('[data-history-test="original-editor"]')
      .evaluate((element) => element.closest('[inert]')?.getAttribute('aria-hidden')),
  ).toBe('true');
  expect(await history.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true,
  );
  await page.keyboard.press('Escape');
  await expect(history).toBeHidden();
  await expect(editor).toHaveAttribute('data-history-test', 'original-editor');
  expect(await dialog.locator('[data-note-scroll]').evaluate((element) => element.scrollTop)).toBe(
    scrollTop,
  );
  await expect(entry).toBeFocused();
  await expect(editor).toContainText('Changed navigation');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await entry.click();
  await expect(history).toBeVisible();
  await expect(history.locator('..')).toHaveCSS('opacity', '1');
  await history.getByRole('button', { name: 'Back to note' }).click();
  await expect(history).toBeHidden();
  await expect(entry).toBeFocused();
  await editor.click();
  await page.keyboard.press('ControlOrMeta+Z');
  await expect(editor).not.toContainText('Paragraph 12:');
  // Undo can bring back the selection it replaced, and at this width the formatting
  // toolbar of a selection covers the header.
  await dropSelection(editor);
  await expect(page.locator('.bn-formatting-toolbar')).toBeHidden();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
});

test('a phone reads versions from the dock, leaves by a pull and after clearing', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'the dock lists versions only where none fit beside the reader');
  await signUp(page);
  await seedNotes(page, ['Dock history original']);
  const dialog = await openNote(page, 'Dock history original');
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await selectAll(editor);
  await page.keyboard.type('Dock history changed');
  const entry = dialog.getByRole('button', { name: 'Version history', exact: true });
  await entry.click();
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history).toBeVisible();
  await expect(history.getByRole('status')).toHaveCount(0);
  const dock = historyDock(page);
  await expect(page.getByRole('toolbar', { name: 'Note actions' })).toBeHidden();
  const back = await settledBox(history.getByRole('button', { name: 'Back to note' }));
  expect(back.x).toBeLessThan(40);
  expect(back.y).toBeLessThan(80);

  const closed = await settledBox(dock);
  await dock.getByRole('button', { name: 'Choose a version' }).click();
  const list = dock.getByRole('listbox', { name: 'Choose a version' });
  await expect(list).toBeVisible();
  await expect(dock.getByRole('searchbox')).toHaveCount(0);
  await expect(dock.getByRole('textbox')).toHaveCount(0);
  // The dock grows upward from where it sits, as it does for a note's palette.
  const grown = await settledBox(dock);
  expect(grown.height).toBeGreaterThan(closed.height + 100);
  expect(Math.abs(grown.y + grown.height - (closed.y + closed.height))).toBeLessThan(2);
  const clear = dock.getByRole('button', { name: 'Clear history' });
  const clearBox = await settledBox(clear);
  expect(clearBox.x + clearBox.width / 2).toBeGreaterThan(grown.x + grown.width / 2);
  expect(clearBox.y).toBeLessThan((await settledBox(list)).y);

  // A pull down on the version being read leaves the reader and keeps the note open.
  await page.mouse.click(10, 300);
  await expect(list).toBeHidden();
  const preview = history.getByRole('region', { name: 'Current content' });
  // What changed from the version before is marked unless switched off, which this device
  // remembers.
  const removed = preview.locator('del', { hasText: 'original' });
  await expect(removed).toBeVisible();
  await expect(preview.locator('ins', { hasText: 'changed' })).toBeVisible();
  await expect(history.getByRole('tab')).toHaveCount(0);
  const changes = history.getByRole('switch', { name: 'Show changes' });
  await expect(changes).toBeChecked();
  expect((await settledBox(changes)).y).toBeGreaterThan((await settledBox(preview)).y + 200);
  // The words both share stay where they are when the marks go.
  // Measured as drawn text: the two views wrap it in different elements.
  const words = () =>
    preview.evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent?.indexOf('Dock history') ?? -1;
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 'Dock history'.length);
        const { x, y, width, height } = range.getBoundingClientRect();
        return { x, y, width, height };
      }
      return null;
    });
  await settledBox(removed);
  const marked = await words();
  await changes.click();
  await expect(removed).toHaveCount(0);
  await expect(preview).toContainText('Dock history changed');
  await settledBox(preview.getByText('Dock history changed'));
  const plain = await words();
  expect(marked).not.toBeNull();
  expect(Math.abs(plain!.x - marked!.x)).toBeLessThan(1);
  expect(Math.abs(plain!.y - marked!.y)).toBeLessThan(1);
  expect(Math.abs(plain!.height - marked!.height)).toBeLessThan(1);
  await history.getByRole('button', { name: 'Back to note' }).click();
  await entry.click();
  await expect(changes).not.toBeChecked();
  await expect(preview).toContainText('Dock history changed');
  await expect(removed).toHaveCount(0);
  await changes.click();
  await expect(removed).toBeVisible();
  // The earliest version has none before it to be read against. Holding the dock's
  // selector opens the list under the finger, and letting go on a version reads it.
  const selector = await settledBox(dock.getByRole('button', { name: 'Choose a version' }));
  const start = { x: selector.x + selector.width / 2, y: selector.y + selector.height / 2 };
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
  await expect(list).toBeVisible();
  const row = await settledBox(list.getByRole('option').last());
  const end = row.y + row.height / 2;
  for (let step = 1; step <= 6; step++)
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: start.x, y: start.y + ((end - start.y) * step) / 6 }],
    });
  // Rest before lifting: a touch lifted while moving is a fling, which drops the next tap.
  await page.waitForTimeout(200);
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: start.x, y: end }],
  });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(list).toBeHidden();
  const version = history.getByRole('region', { name: 'Version preview' });
  await expect(version).toContainText('Dock history original');
  await expect(history).toContainText('This is the earliest saved version.');
  await expect(version.locator('ins, del')).toHaveCount(0);
  const box = await settledBox(version);
  const x = box.x + box.width / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y: box.y + 20 }],
  });
  for (let step = 1; step <= 10; step++)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: box.y + 20 + step * 22 }],
    });
  // Rest before lifting: a touch lifted while moving is a fling, which drops the next tap.
  await page.waitForTimeout(150);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(history).toBeHidden();
  await expect(editor).toContainText('Dock history changed');
  await expect(page.getByRole('toolbar', { name: 'Note actions' })).toBeVisible();

  await entry.click();
  await expect(history).toBeVisible();
  await dock.getByRole('button', { name: 'Choose a version' }).click();
  await clear.click();
  const confirm = dock.getByRole('region', { name: 'Confirm clear history' });
  await expect(confirm).toBeVisible();
  await expect(list).toBeHidden();
  await confirm.getByRole('button', { name: 'Clear history' }).click();
  await expect(history).toBeHidden();
  await expect(editor).toContainText('Dock history changed');
  await entry.click();
  await expect(history).toContainText('0 saved versions');
});

for (const motion of ['full', 'reduced'] as const) {
  test(`history takes taps when reopened at any moment of its closing (${motion} motion)`, async ({
    page,
  }) => {
    if (motion === 'reduced') await page.emulateMedia({ reducedMotion: 'reduce' });
    await signUp(page);
    await seedNotes(page, ['Reopened history']);
    const dialog = await openNote(page, 'Reopened history');
    const entry = dialog.getByRole('button', { name: 'Version history', exact: true });
    await entry.click();
    const history = page.getByRole('region', { name: 'Version history' });
    // Reduced motion ends at once, so it has no moments on the way.
    const moments = motion === 'full' ? [0.9, 0.5, 0.05, 'ended'] : ['ended'];
    for (const moment of moments) {
      await expect(history.getByRole('status')).toHaveCount(0);
      await settledBox(history);
      // Reopened from inside the page: between the end of the animation and the removal of
      // the reader there is less than a frame, which a click from out here would miss.
      const noteTakesTaps = await history.evaluate(async (region, moment) => {
        const layer = region.parentElement as HTMLElement;
        const entry = document.querySelector<HTMLElement>('[data-note-history-entry]')!;
        const arrived = new Promise<void>((resolve) => {
          if (moment === 'ended') {
            const observer = new MutationObserver(() => {
              if (layer.isConnected && layer.style.opacity !== '0') return;
              observer.disconnect();
              resolve();
            });
            observer.observe(layer, { attributeFilter: ['style'] });
            observer.observe(layer.parentElement!, { childList: true });
            return;
          }
          const look = () => {
            if (Number(getComputedStyle(layer).opacity) <= Number(moment)) resolve();
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        });
        region.querySelector<HTMLElement>('button[aria-label="Back to note"]')!.click();
        await arrived;
        // The animation library reports the end in promises; React removes the reader in a task.
        for (let i = 0; i < 50; i++) await Promise.resolve();
        const { x, y, width, height } = entry.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        entry.click();
        return entry.contains(hit);
      }, moment);
      expect(noteTakesTaps, `the note takes taps while history closes (${moment})`).toBe(true);
      // A trial click checks that the button itself would receive the tap.
      await history
        .getByRole('button', { name: 'Refresh history' })
        .click({ trial: true, timeout: 5_000 });
    }
    await history.getByRole('button', { name: 'Back to note' }).click();
    await entry.click({ trial: true });
  });
}

test('beside the reader, versions keep the note’s toolbar and card where they were', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone has no room for the list; its dock holds it');
  await hideChanges(page);
  await signUp(page);
  await seedNotes(page, ['Aligned history original']);
  const dialog = await openNote(page, 'Aligned history original');
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await selectAll(editor);
  await page.keyboard.type('Aligned history changed');
  const close = await settledBox(dialog.getByRole('button', { name: 'Close', exact: true }));
  const card = await settledBox(
    dialog.locator('[data-slot="scroll-area"]:has(> [data-note-scroll])'),
  );
  await dialog.getByRole('button', { name: 'Version history', exact: true }).click();
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history.getByRole('status')).toHaveCount(0);
  expect(await settledBox(history.getByRole('button', { name: 'Back to note' }))).toEqual(close);
  expect(await settledBox(history.locator('[data-note-history-card]'))).toEqual(card);

  const versions = history.getByRole('navigation', { name: 'Saved versions' });
  const clear = versions.getByRole('button', { name: 'Clear history' });
  const rows = await settledBox(versions.getByRole('button').first());
  expect((await settledBox(clear)).y).toBeGreaterThan(rows.y + rows.height);
  await expect(clear).toHaveCSS(
    'color',
    await clear.evaluate(() => {
      const probe = document.createElement('span');
      probe.className = 'text-destructive';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }),
  );
  await expect(historyDock(page).getByRole('button', { name: 'Choose a version' })).toHaveCount(0);
  await clear.click();
  // The dock grows for the confirmation here too.
  await historyDock(page)
    .getByRole('region', { name: 'Confirm clear history' })
    .getByRole('button', { name: 'Clear history' })
    .click();
  await expect(history).toBeHidden();
  await expect(editor).toContainText('Aligned history changed');
});

test('vault history restores encrypted content and keeps cached history sealed across lock and reload', async ({
  page,
}) => {
  await hideChanges(page);
  test.setTimeout(90_000);
  await signUp(page);
  await page.getByRole('button', { name: 'Open the vault' }).click();
  const gate = page.getByRole('dialog', { name: 'Vault' });
  await gate.getByLabel('Vault password').fill('history vault password');
  await gate.getByLabel('Repeat it').fill('history vault password');
  await gate.getByRole('button', { name: 'Create vault' }).click();
  await gate.getByRole('button', { name: 'I have saved it' }).click();
  const secret = `Private history ${Date.now()}`;
  await page.evaluate(async (title) => {
    const { createNote } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const made = createNote({
      userId: getSignedInUser().id,
      vault: true,
      content: [{ type: 'heading', props: { level: 3 }, content: title }],
    });
    await made.transaction.isPersisted.promise;
  }, secret);
  const dialog = await openNote(page, secret);
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await selectAll(editor);
  await page.keyboard.type(`${secret} edited`);
  await page
    .getByRole('dialog', { name: 'Edit note' })
    .getByRole('button', { name: 'Version history', exact: true })
    .click();
  const history = page.getByRole('region', { name: 'Version history' });
  await expect(history).toBeVisible();
  await expect(history.getByRole('status')).toHaveCount(0);
  await chooseVersion(page, 'earliest');
  await expect(history.getByRole('region', { name: 'Version preview' })).toContainText(secret);
  await historyDock(page).getByRole('button', { name: 'Restore original' }).click();
  await historyDock(page).getByRole('button', { name: 'Confirm restore' }).click();
  await expect(history).toBeHidden();
  await expect(dialog.getByRole('textbox')).toHaveText(secret);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Leave the vault' }).click();
  const persisted = await page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const values: unknown[] = [];
    for (const info of databases.filter((row) => row.name?.startsWith('catch-history-'))) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(info.name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const name of db.objectStoreNames) {
        values.push(
          await new Promise<unknown>((resolve, reject) => {
            const request = db.transaction(name).objectStore(name).getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          }),
        );
      }
      db.close();
    }
    return JSON.stringify(values);
  });
  expect(persisted).not.toContain(secret);
  await page.reload();
  await page.getByRole('button', { name: 'Open the vault' }).click();
  await gate.getByLabel('Vault password').fill('history vault password');
  await gate.getByRole('button', { name: 'Unlock', exact: true }).click();
  const reopened = await openNote(page, secret);
  await page
    .getByRole('dialog', { name: 'Edit note' })
    .getByRole('button', { name: 'Version history', exact: true })
    .click();
  await expect(history).toBeVisible();
  await expect(history.getByRole('status')).toHaveCount(0);
  // The sealed note the restore replaced reads as the version saved when history opened.
  await chooseVersion(page, 'Before restore');
  await expect(history.getByRole('region', { name: 'Version preview' })).toContainText(
    `${secret} edited`,
  );
  await page.context().setOffline(true);
  await expect(historyDock(page).getByRole('button', { name: 'Restore original' })).toBeDisabled();
  await historyDock(page).getByRole('button', { name: 'Save as new note' }).click();
  await history.getByRole('button', { name: 'Back to note' }).click();
  await reopened.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(card(page, `${secret} edited`)).toBeVisible();
  await page.context().setOffline(false);
});

test('the unsent vault text of a closed tab can be restored after another tab’s pin', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
  test.setTimeout(120_000);
  await hideChanges(page);
  await signUp(page);
  await page.getByRole('button', { name: 'Open the vault' }).click();
  const gate = page.getByRole('dialog', { name: 'Vault' });
  await gate.getByLabel('Vault password').fill('history vault password');
  await gate.getByLabel('Repeat it').fill('history vault password');
  await gate.getByRole('button', { name: 'Create vault' }).click();
  await gate.getByRole('button', { name: 'I have saved it' }).click();
  const noteId = await page.evaluate(async () => {
    const { createNote } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    const made = createNote({
      userId: getSignedInUser().id,
      vault: true,
      content: [{ type: 'heading', props: { level: 3 }, content: 'Secret' }],
    });
    await made.transaction.isPersisted.promise;
    return made.id as string;
  });
  const tab = await page.context().newPage();
  await hideChanges(tab);
  await tab.goto('/');
  await tab.getByRole('button', { name: 'Open the vault' }).click();
  const tabGate = tab.getByRole('dialog', { name: 'Vault' });
  await tabGate.getByLabel('Vault password').fill('history vault password');
  await tabGate.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(card(tab, 'Secret')).toBeVisible({ timeout: 15_000 });

  // Only the first tab loses the server, so the two changes reach it one right after the other.
  await page.route('**/api/vault/notes/**', (route) => route.abort());
  const dialog = await openNote(page, 'Secret');
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await selectAll(editor);
  await page.keyboard.type('Secret, longer');
  await expect(dialog.getByText('Saved on this device')).toBeVisible();
  await page.close();
  const sent: string[] = [];
  tab.on('requestfinished', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/vault/notes/'))
      sent.push(request.url());
  });
  await tab.evaluate(async (id) => {
    const { setNotePinned } = await import('/src/lib/notes.ts');
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    // The browser takes a moment to notice that a tab closed. This tab is first in line.
    await navigator.locks.request(`catch-outbox-${getSignedInUser().id}`, () => {});
    setNotePinned(id, true);
  }, noteId);
  await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(2);

  // The note is sealed whole, so the pin brought the text its tab had.
  const reopened = await openNote(tab, 'Secret');
  await expect(reopened.getByRole('textbox')).toHaveText('Secret');
  await tab
    .getByRole('dialog', { name: 'Edit note' })
    .getByRole('button', { name: 'Version history', exact: true })
    .click();
  const history = tab.getByRole('region', { name: 'Version history' });
  const preview = history.getByRole('region', { name: 'Version preview' });
  const versions = history
    .getByRole('navigation', { name: 'Saved versions' })
    .locator('button[aria-pressed]');
  // The current note, the closed tab's text, and the note as it was made.
  await expect(versions).toHaveCount(3);
  await versions.nth(1).click();
  await expect(preview).toContainText('Secret, longer');
  await historyDock(tab).getByRole('button', { name: 'Restore original' }).click();
  await historyDock(tab).getByRole('button', { name: 'Confirm restore' }).click();
  await expect(history).toBeHidden();
  await expect(reopened.getByRole('textbox')).toHaveText('Secret, longer');
});

// Closed at the wrong moment, a tab leaves versions on the device that are not in the queue. The
// server has their text from the note's own changes by the time another tab finds them.
for (const kind of ['ordinary', 'vault'] as const)
  test(`the versions a closed tab left unqueued are not listed twice (${kind} note)`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
    test.setTimeout(120_000);
    const password = 'history vault password';
    const unlock = async (each: Page) => {
      if (kind === 'ordinary') return;
      await each.getByRole('button', { name: 'Open the vault' }).click();
      const gate = each.getByRole('dialog', { name: 'Vault' });
      await gate.getByLabel('Vault password').fill(password);
      await gate.getByRole('button', { name: 'Unlock', exact: true }).click();
    };
    await hideChanges(page);
    await signUp(page);
    await seedNotes(
      page,
      kind === 'ordinary' ? ['Something else', 'First words'] : ['Something else'],
    );
    if (kind === 'vault') {
      await page.getByRole('button', { name: 'Open the vault' }).click();
      const gate = page.getByRole('dialog', { name: 'Vault' });
      await gate.getByLabel('Vault password').fill(password);
      await gate.getByLabel('Repeat it').fill(password);
      await gate.getByRole('button', { name: 'Create vault' }).click();
      await gate.getByRole('button', { name: 'I have saved it' }).click();
      await page.evaluate(async () => {
        const { createNote } = await import('/src/lib/notes.ts');
        const { getSignedInUser } = await import('/src/lib/auth.ts');
        await createNote({
          userId: getSignedInUser().id,
          vault: true,
          content: [{ type: 'heading', props: { level: 3 }, content: 'First words' }],
        }).transaction.isPersisted.promise;
      });
    }
    const tab = await page.context().newPage();
    await hideChanges(tab);
    await openApp(tab, '/');
    await expect(card(tab, 'Something else')).toBeVisible({ timeout: 15_000 });
    const write = async (each: Page, from: string, text: string) => {
      const dialog = await openNote(each, from);
      const editor = dialog.getByRole('textbox');
      await editor.click();
      await selectAll(editor);
      await each.keyboard.type(text);
      return dialog;
    };
    const versionsOnDevice = (each: Page) =>
      each.evaluate(async () => {
        const { allHistoryRecords } = await import('/src/lib/historyStorage.ts');
        return (await allHistoryRecords()).map((row) => `${row.capture?.reason} ${row.pending}`);
      });

    await cutOffServer(page);
    const left = await write(page, 'First words', 'Closed tab words');
    await expect(left.getByText('Saved on this device')).toBeVisible();
    // The first version is queued, and the last one stored just too late for that.
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { queuedHistoryCaptureIds } = await import('/src/lib/collections.ts');
          return (await queuedHistoryCaptureIds()).size;
        }),
      )
      .toBe(1);
    await page.evaluate(() => {
      const { put } = IDBObjectStore.prototype;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args) {
        const queued =
          this.name === 'transactions' && JSON.stringify(args).includes('note-history');
        return queued ? (this.count() as IDBRequest) : put.apply(this, args);
      };
    });
    // As the browser does to a page it is about to close.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(() => versionsOnDevice(page)).toEqual(['baseline true', 'edit true']);
    await page.close();

    await tab.evaluate(async () => {
      const { getSignedInUser } = await import('/src/lib/auth.ts');
      // The browser takes a moment to notice that a tab closed. This tab is first in line.
      await navigator.locks.request(`catch-outbox-${getSignedInUser().id}`, () => {});
    });
    // Any change has it take over the queue, and send what the closed tab left there.
    await noteAction(tab, 'Something else', 'Pin');
    await tab.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(tab.getByRole('dialog')).toBeHidden();
    await unlock(tab);
    await expect(card(tab, 'Closed tab words')).toBeVisible({ timeout: 15_000 });
    const edited = await write(tab, 'Closed tab words', 'Other tab words');

    const history = tab.getByRole('region', { name: 'Version history' });
    const rows = history
      .getByRole('navigation', { name: 'Saved versions' })
      .locator('button[aria-pressed]');
    const expectEachOnce = async () => {
      await tab
        .getByRole('dialog', { name: 'Edit note' })
        .getByRole('button', { name: 'Version history', exact: true })
        .click();
      await expect.poll(() => rows.count()).toBeGreaterThan(1);
      // Everything this device has to send is with the server, and in the list.
      await expect
        .poll(async () => (await versionsOnDevice(tab)).filter((row) => row.endsWith('true')))
        .toEqual([]);
      await history.getByRole('button', { name: 'Refresh history' }).click();
      await expect(history.getByRole('status')).toHaveCount(0);
      await expect(rows).toHaveCount(3);
      const preview = history.getByRole('region', { name: 'Version preview' });
      for (const [index, text] of ['Closed tab words', 'First words'].entries()) {
        await rows.nth(index + 1).click();
        await expect(preview).toHaveText(text);
      }
    };
    await expectEachOnce();
    await history.getByRole('button', { name: 'Back to note' }).click();
    await edited.getByRole('button', { name: 'Close', exact: true }).click();
    // Closing goes back in the browser's history, which would abort a reload.
    await expect(edited).toBeHidden();
    if (kind === 'vault') await tab.getByRole('button', { name: 'Leave the vault' }).click();
    // What is still on the device is looked at again as the app starts.
    await reloadApp(tab);
    await unlock(tab);
    await openNote(tab, 'Other tab words');
    await expectEachOnce();
  });

// Only the tab with the outbox keeps what it cannot send. Another one leaves its versions on the
// device, and has a newer one to send by the time it is back online.
for (const kind of ['ordinary', 'vault'] as const)
  test(`a version made offline in a second tab is listed after a newer one was sent (${kind} note)`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The outbox and its tabs do not depend on the layout.');
    test.setTimeout(120_000);
    const password = 'history vault password';
    const unlock = async (each: Page) => {
      if (kind === 'ordinary') return;
      await each.getByRole('button', { name: 'Open the vault' }).click();
      const gate = each.getByRole('dialog', { name: 'Vault' });
      await gate.getByLabel('Vault password').fill(password);
      await gate.getByRole('button', { name: 'Unlock', exact: true }).click();
    };
    await signUp(page);
    if (kind === 'ordinary') await seedNotes(page, ['First words']);
    else {
      await page.getByRole('button', { name: 'Open the vault' }).click();
      const gate = page.getByRole('dialog', { name: 'Vault' });
      await gate.getByLabel('Vault password').fill(password);
      await gate.getByLabel('Repeat it').fill(password);
      await gate.getByRole('button', { name: 'Create vault' }).click();
      await gate.getByRole('button', { name: 'I have saved it' }).click();
      await page.evaluate(async () => {
        const { createNote } = await import('/src/lib/notes.ts');
        const { getSignedInUser } = await import('/src/lib/auth.ts');
        await createNote({
          userId: getSignedInUser().id,
          vault: true,
          content: [{ type: 'heading', props: { level: 3 }, content: 'First words' }],
        }).transaction.isPersisted.promise;
      });
    }
    const tab = await page.context().newPage();
    await hideChanges(tab);
    await openApp(tab, '/');
    await unlock(tab);
    await expect(card(tab, 'First words')).toBeVisible({ timeout: 15_000 });

    const versionsOnDevice = () =>
      tab.evaluate(async () => {
        const { allHistoryRecords } = await import('/src/lib/historyStorage.ts');
        return (await allHistoryRecords())
          .filter((row) => row.capture)
          .map((row) => `${row.capture?.reason} ${row.pending ? 'waiting' : 'sent'}`);
      });
    const dialog = await openNote(tab, 'First words');
    const write = async (text: string, tried: () => Promise<unknown>) => {
      const editor = dialog.getByRole('textbox');
      await editor.click();
      await selectAll(editor);
      await tab.keyboard.type(text);
      await tried();
      // A tab saves a version as it goes to the background.
      await tab.evaluate(() => {
        const state = (value: string) =>
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => value,
          });
        state('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        state('visible');
      });
    };
    await tab.route('**/api/**', (route) => route.abort());
    await write('Offline words', () => expect(dialog.getByText('Not saved')).toBeVisible());
    await expect.poll(versionsOnDevice).toEqual(['baseline waiting', 'edit waiting']);
    // Each is tried once. Back online before that, it would be sent before the note's next change.
    await expect
      .poll(() =>
        tab.evaluate(async () => {
          const { getPendingWriteIds } = await import('/src/lib/syncStatus.ts');
          return getPendingWriteIds().length;
        }),
      )
      .toBe(0);
    await tab.unroute('**/api/**');
    const saved = tab.waitForResponse(
      (response) => response.request().method() === 'PATCH' && response.ok(),
    );
    await write('Online words', () => saved);
    await expect.poll(versionsOnDevice).toEqual(['baseline sent', 'edit sent', 'edit sent']);

    const history = tab.getByRole('region', { name: 'Version history' });
    const rows = history
      .getByRole('navigation', { name: 'Saved versions' })
      .locator('button[aria-pressed]');
    const expectEachOnce = async () => {
      await tab
        .getByRole('dialog', { name: 'Edit note' })
        .getByRole('button', { name: 'Version history', exact: true })
        .click();
      await expect(rows).toHaveCount(3);
      await expect(history.getByText('On this device')).toHaveCount(0);
      const preview = history.getByRole('region', { name: 'Version preview' });
      for (const [index, text] of ['Offline words', 'First words'].entries()) {
        await rows.nth(index + 1).click();
        await expect(preview).toHaveText(text);
      }
      await history.getByRole('button', { name: 'Back to note' }).click();
      await expect(history).toBeHidden();
    };
    await expectEachOnce();
    // The tab with the outbox looks for versions that are not queued as it starts.
    await reloadApp(page);
    await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
    await expectEachOnce();
  });
