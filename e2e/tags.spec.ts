import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Locator, type Page, test } from './fixtures';
import {
  card,
  createNote,
  longPress,
  noteToolbar,
  openApp,
  openNote,
  reloadApp,
  seedNotes,
  settledBox,
  signIn,
  signUp,
  waitForSavedRows,
} from './helpers';
import { cutOffServer, endOpenRequests } from './serverConnection';

test.setTimeout(90_000);

const id = () => {
  const value = randomUUID();
  return `${value.slice(0, 14)}7${value.slice(15)}`;
};
async function auth(page: Page) {
  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  return { Authorization: `Bearer ${token}` };
}
async function addTag(
  request: APIRequestContext,
  headers: Record<string, string>,
  name: string,
  parentId: string | null = null,
  color: string | null = null,
) {
  const tagId = id();
  const response = await request.post('/api/tags', {
    headers,
    data: { id: tagId, name, parentId, color, icon: parentId ? null : 'briefcase' },
  });
  expect(response.status()).toBe(200);
  return tagId;
}

test('selection actions pin notes and edit mixed tags on touch and desktop', async ({
  page,
  request,
  isMobile,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const ideas = await addTag(request, headers, 'Ideas');
  await seedNotes(page, ['One', 'Two', 'Unselected']);
  const firstId = await card(page, 'One').getAttribute('data-note-card');
  expect(
    (
      await request.patch(`/api/note-tags/${firstId}`, {
        headers,
        data: { primaryTagId: null, secondaryTagIds: [ideas] },
      })
    ).status(),
  ).toBe(200);
  await expect(card(page, 'One').getByRole('button', { name: 'Ideas', exact: true })).toBeVisible();

  if (isMobile) {
    await longPress(page, card(page, 'One').getByRole('button', { name: 'Open note' }));
  } else {
    const cell = page
      .locator('[data-note-cell]')
      .filter({ has: page.getByRole('heading', { name: 'One', exact: true }) });
    await cell.hover();
    await cell.getByRole('button', { name: 'Select note', exact: true }).click();
  }
  await expect(page.getByLabel('1 selected')).toBeVisible();
  await card(page, 'Two').getByRole('button', { name: 'Select note', exact: true }).click();
  await expect(page.getByLabel('2 selected')).toBeVisible();
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  await toolbar.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(toolbar.getByRole('button', { name: 'Unpin', exact: true })).toBeVisible();
  await toolbar.getByRole('button', { name: 'Unpin', exact: true }).click();
  await expect(toolbar.getByRole('button', { name: 'Pin', exact: true })).toBeVisible();
  await expect(page.getByLabel('2 selected')).toBeVisible();
  const countBox = await settledBox(page.getByLabel('2 selected'));
  const toolbarBox = await settledBox(toolbar);
  expect(toolbarBox.x).toBeGreaterThan(countBox.x + countBox.width);

  await toolbar.getByRole('button', { name: 'Tags', exact: true }).click();
  const checkbox = page
    .getByRole('region', { name: 'Secondary tags' })
    .getByRole('checkbox', { name: 'Ideas', exact: true });
  await expect(checkbox).toBeChecked({ indeterminate: true });
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await expect(card(page, 'Two').getByRole('button', { name: 'Ideas', exact: true })).toBeVisible();
  await expect(
    card(page, 'Unselected').getByRole('button', { name: 'Ideas', exact: true }),
  ).toHaveCount(0);
  await checkbox.click();
  await expect(checkbox).not.toBeChecked();
  for (const title of ['One', 'Two'])
    await expect(card(page, title).getByRole('button', { name: 'Ideas', exact: true })).toHaveCount(
      0,
    );
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('2 selected')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Secondary tags' })).toBeHidden();
  await toolbar.getByRole('button', { name: 'Tags', exact: true }).click();
  await checkbox.check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await reloadApp(page);
  for (const title of ['One', 'Two'])
    await expect(
      card(page, title).getByRole('button', { name: 'Ideas', exact: true }),
    ).toBeVisible();
});

test("opening the color picker does not show its tag badge's tooltip", async ({
  page,
  request,
  isMobile,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const home = await addTag(request, headers, 'Home', null, 'yellow');
  await seedNotes(page, ['One']);
  const noteId = await card(page, 'One').getAttribute('data-note-card');
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { primaryTagId: home, secondaryTagIds: [] },
      })
    ).status(),
  ).toBe(200);
  await expect(card(page, 'One')).toHaveAttribute('data-note-color', 'yellow');
  if (isMobile) {
    await longPress(page, card(page, 'One').getByRole('button', { name: 'Open note' }));
  } else {
    const cell = page
      .locator('[data-note-cell]')
      .filter({ has: page.getByRole('heading', { name: 'One', exact: true }) });
    await cell.hover();
    await cell.getByRole('button', { name: 'Select note', exact: true }).click();
  }
  await page
    .getByRole('toolbar', { name: 'Selected notes' })
    .getByRole('button', { name: 'Background color', exact: true })
    .click();
  const picker = page.locator('[data-slot="popover-content"]');
  await settledBox(picker);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  // The badge still explains itself when asked.
  await picker.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('tooltip')).toHaveText('Home');
});

test('selection pickers are cards as wide as a phone under the header', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'A wide screen hangs the pickers off their buttons.');
  await signUp(page);
  await seedNotes(page, ['One']);
  await longPress(page, card(page, 'One').getByRole('button', { name: 'Open note' }));
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  const width = page.viewportSize()?.width ?? 0;
  for (const name of ['Background color', 'Tags']) {
    await toolbar.getByRole('button', { name, exact: true }).click();
    const picker = await settledBox(page.locator('[data-slot="popover-content"]'));
    const buttons = await settledBox(toolbar);
    expect(picker.x).toBeCloseTo(12, 0);
    expect(picker.x + picker.width).toBeCloseTo(width - 12, 0);
    expect(picker.y).toBeGreaterThan(buttons.y + buttons.height);
    expect(picker.y).toBeLessThan(buttons.y + buttons.height + 16);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-slot="popover-content"]')).toBeHidden();
  }
});

test('desktop gallery cards assign secondary tags without opening the editor', async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, 'Card toolbar actions are desktop controls.');
  await signUp(page);
  await addTag(request, await auth(page), 'Ideas');
  await seedNotes(page, ['Card tags']);
  const noteCard = card(page, 'Card tags');
  await noteCard.hover();
  await noteCard.getByRole('button', { name: 'Tags', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  await picker.getByRole('checkbox', { name: 'Ideas', exact: true }).check();
  await expect(noteCard.getByRole('button', { name: 'Ideas', exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(/[?&]note=/);
  await page.screenshot({ path: testInfo.outputPath('card-tag-picker.png') });
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await reloadApp(page);
  await expect(
    card(page, 'Card tags').getByRole('button', { name: 'Ideas', exact: true }),
  ).toBeVisible();
});

test('pickers make a new tag and assign it without leaving the note', async ({
  page,
  request,
}, testInfo) => {
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  await addTag(request, headers, 'Projects', work);
  await createNote(page, 'Tagged here', 'A note to tag');
  const dialog = await openNote(page, 'Tagged here');
  const form = page.getByRole('dialog', { name: 'New tag' });
  const newTag = page.getByRole('button', { name: 'New tag', exact: true });

  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await newTag.click();
  await form.getByLabel('Name', { exact: true }).fill('Home');
  await form.getByRole('button', { name: 'Green', exact: true }).click();
  await form.getByRole('button', { name: 'Save tag', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(dialog.locator('[data-note-scroll]')).toHaveAttribute('data-note-color', 'green');
  // The picker stays open under the form, so the new tag can be changed straight away.
  await page.getByRole('button', { name: 'Blue: Work', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Back to parent tags' })).toBeVisible();
  await newTag.click();
  // The parent is picked from a searchable list, which opens over the form and the note.
  const parent = form.getByRole('button', { name: /^Parent tag/ });
  await expect(parent).toHaveText('Work');
  await parent.click();
  const parents = page.getByRole('dialog', { name: 'Parent tag' });
  await expect(parents.getByRole('option', { name: 'Work', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await parents.getByRole('combobox', { name: 'Search tags' }).fill('hom');
  await expect(parents.getByRole('option')).toHaveCount(1);
  await parents.getByRole('option', { name: 'Home', exact: true }).click();
  await expect(parents).toBeHidden();
  await expect(parent).toHaveText('Home');
  await parent.click();
  await parents.getByRole('combobox', { name: 'Search tags' }).fill('work');
  await page.keyboard.press('Enter');
  await expect(parent).toHaveText('Work');
  await expect(form).toBeVisible();
  await form.getByLabel('Name', { exact: true }).fill('Catch');
  await form.getByRole('button', { name: 'Save tag', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Work / Catch', exact: true })).toBeVisible();

  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  await picker.getByRole('button', { name: 'New tag', exact: true }).click();
  await form.getByLabel('Name', { exact: true }).fill('Dropped');
  await page.keyboard.press('Escape');
  await expect(form).toBeHidden();
  // Escape left the form only: the picker and the note are still there.
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: 'New tag', exact: true }).click();
  await form.getByLabel('Name', { exact: true }).fill('Errands');
  await form.getByRole('button', { name: 'Save tag', exact: true }).click();
  await expect(picker.getByRole('checkbox', { name: 'Errands', exact: true })).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath('tag-picker-new-tag.png') });
  await expect(picker.getByRole('checkbox', { name: 'Dropped', exact: true })).toHaveCount(0);
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await reloadApp(page);
  await expect(card(page, 'Tagged here')).toHaveAttribute('data-note-color', 'blue');
  await expect(
    card(page, 'Tagged here').getByRole('region', { name: 'Tags' }).getByRole('button'),
  ).toHaveCount(2);
});

test("a card's color picker makes a new primary tag without opening the note", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Card toolbar actions are desktop controls.');
  await signUp(page);
  await seedNotes(page, ['Card color']);
  const noteCard = card(page, 'Card color');
  await noteCard.hover();
  await noteCard.getByRole('button', { name: 'Background color', exact: true }).click();
  await page.getByRole('button', { name: 'New tag', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New tag' });
  await form.getByLabel('Name', { exact: true }).fill('Home');
  await form.getByRole('button', { name: 'Green', exact: true }).click();
  await form.getByRole('button', { name: 'Save tag', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(noteCard).toHaveAttribute('data-note-color', 'green');
  await expect(noteCard.getByRole('button', { name: 'Home', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Green: Home', exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(/[?&]note=/);
});

test('card actions and tag popovers stay inside narrow and short viewports', async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, 'Exercises desktop card controls at narrow viewport widths.');
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work');
  for (let index = 0; index < 16; index++) await addTag(request, headers, `Project ${index}`, root);
  await seedNotes(page, ['Viewport bounds']);
  const noteCard = card(page, 'Viewport bounds');
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  const popup = page.locator('[data-slot="popover-content"]').filter({ has: picker });
  const assertBounds = async (inset = 16) => {
    const box = await settledBox(popup);
    const viewport = page.viewportSize();
    expect(box.x).toBeGreaterThanOrEqual(inset - 1);
    expect(box.y).toBeGreaterThanOrEqual(inset - 1);
    expect(box.x + box.width).toBeLessThanOrEqual((viewport?.width ?? 0) - inset + 1);
    expect(box.y + box.height).toBeLessThanOrEqual((viewport?.height ?? 0) - inset + 1);
    await expect(picker.getByRole('textbox', { name: 'Find tags' })).toBeInViewport({ ratio: 1 });
    const scroll = picker.locator('[data-slot="scroll-area-viewport"]');
    expect(await scroll.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true,
    );
  };
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 480 });
    await noteCard.hover();
    const cardBox = await settledBox(noteCard);
    for (const label of [
      'Background color',
      'Tags',
      'Move note',
      'Reminder',
      'Archive',
      'Move to trash',
    ]) {
      const box = await settledBox(noteCard.getByRole('button', { name: label, exact: true }));
      expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
    }
    await noteCard.getByRole('button', { name: 'Tags', exact: true }).click();
    await expect(
      picker.getByRole('checkbox', { name: 'Work / Project 15', exact: true }),
    ).toHaveCount(1);
    await assertBounds();
    await page.setViewportSize({ width, height: 320 });
    await assertBounds();
    await picker.getByRole('textbox', { name: 'Find tags' }).fill('Project 15');
    await picker.getByRole('checkbox', { name: 'Work / Project 15', exact: true }).check();
    await page.screenshot({ path: testInfo.outputPath(`tag-picker-${width}.png`) });
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 375, height: 480 });
  await noteCard.hover();
  await page
    .locator('[data-note-cell]')
    .getByRole('button', { name: 'Select note', exact: true })
    .click();
  await page
    .getByRole('toolbar', { name: 'Selected notes' })
    .getByRole('button', { name: 'Tags', exact: true })
    .click();
  await assertBounds(12);
});

test('secondary tag search keeps focus and selection usable above the keyboard', async ({
  page,
  request,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  await addTag(request, headers, 'Projects', work);
  await addTag(request, headers, 'Ideas');
  for (let index = 0; index < 10; index++) await addTag(request, headers, `Other ${index}`, work);
  await createNote(page, 'Searchable tags');
  const dialog = await openNote(page, 'Searchable tags');
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  const search = picker.getByRole('textbox', { name: 'Find tags' });
  await search.click();
  await expect(search).toBeFocused();
  await expect(picker.locator('[data-slot="scroll-area-viewport"]')).toHaveCount(1);
  await expect(picker.locator('[data-slot="scroll-area-thumb"]')).toBeVisible();
  // Chromium emulation has no on-screen keyboard; report its height as Android does.
  await page.evaluate(async () => {
    const { keyboardHeight } = await import('/src/lib/keyboard.ts');
    keyboardHeight.jump(320);
  });
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();
  await page.keyboard.type('Projects');
  await expect(search).toHaveValue('Projects');
  await expect(picker.getByRole('checkbox', { name: 'Ideas', exact: true })).toHaveCount(0);
  await picker.getByRole('button', { name: 'Clear tag search' }).click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(picker.getByRole('checkbox', { name: 'Ideas', exact: true })).toBeVisible();
  await page.keyboard.type('Projects');
  await expect(picker.getByRole('checkbox', { name: 'Ideas', exact: true })).toHaveCount(0);
  const projects = picker.getByRole('checkbox', { name: 'Work / Projects', exact: true });
  await projects.check();
  await expect(projects).toBeChecked();
  await search.click();
  await expect(search).toBeFocused();
  await search.clear();
  await expect(picker.getByRole('checkbox', { name: 'Ideas', exact: true })).toBeVisible();
  const bounds = await picker.boundingBox();
  const keyboardTop = await page.evaluate(() => innerHeight - 320);
  expect(bounds).not.toBeNull();
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(keyboardTop);
  await picker.getByRole('button', { name: 'Collapse Work' }).click();
  await dialog.getByRole('heading', { name: 'Searchable tags' }).click();
  await expect(search).toHaveCount(0);
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
});

test('secondary branches move following rows smoothly on collapse, expansion and reversal', async ({
  page,
  request,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work', null, 'blue');
  const child = await addTag(request, headers, 'Projects', root);
  await addTag(request, headers, 'Catch', child);
  await addTag(request, headers, 'Zebra');
  await createNote(page, 'Animated tags');
  await openNote(page, 'Animated tags');
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  const selected = picker.getByRole('checkbox', { name: 'Work / Projects', exact: true });
  await selected.check();
  await expect
    .poll(() => picker.evaluate((section) => section.parentElement?.style.height))
    .toBe('auto');

  for (const action of ['Collapse Work', 'Expand Work']) {
    const samples = await picker.evaluate(async (section, label) => {
      const following = section.querySelector('input[aria-label="Zebra"]')?.closest('label');
      const button = section.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!following || !button) throw new Error('Missing tree controls');
      const position = () =>
        following.getBoundingClientRect().top - section.getBoundingClientRect().top;
      const values = [position()];
      button.click();
      const start = performance.now();
      while (performance.now() - start < 750) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        values.push(position());
      }
      return values;
    }, action);
    const start = samples[0];
    const end = samples[samples.length - 1];
    expect(Math.abs(end - start)).toBeGreaterThan(80);
    const intermediate = samples.filter(
      (value) => value > Math.min(start, end) + 2 && value < Math.max(start, end) - 2,
    );
    expect(intermediate.length).toBeGreaterThan(0);
    await settledBox(picker.getByRole('checkbox', { name: 'Zebra', exact: true }).locator('..'));
  }

  // Reopening during an exit must cancel it without duplicating rows or losing selection.
  await picker.evaluate(async (section) => {
    section.querySelector<HTMLButtonElement>('button[aria-label="Collapse Work"]')?.click();
    const start = performance.now();
    while (performance.now() - start < 60)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    section.querySelector<HTMLButtonElement>('button[aria-label="Expand Work"]')?.click();
  });
  await expect(selected).toHaveCount(1);
  await expect(selected).toBeChecked();
  await expect(picker.getByRole('checkbox', { name: 'Work / Projects / Catch' })).toBeVisible();
});

test('nested primary tags, secondary selection, recoloring and deletion work on touch and desktop', async ({
  page,
  request,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work', null, 'blue');
  let parent = root;
  for (const name of ['Projects', 'Software', 'Catch', 'Release'])
    parent = await addTag(request, headers, name, parent);
  await addTag(request, headers, 'Ideas');
  await createNote(page, 'Tagged note', 'A note with context');
  const dialog = await openNote(page, 'Tagged note');
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Blue: Work', exact: true }).click();
  // Closing on a parent keeps it, without choosing a leaf.
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await expect(dialog.locator('[data-note-scroll]')).toHaveAttribute('data-note-color', 'blue');
  await expect(dialog.getByRole('button', { name: 'Work', exact: true })).toBeVisible();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Blue: Work', exact: true }).click();
  for (const name of ['Projects', 'Software', 'Catch', 'Release'])
    await page.getByRole('button', { name, exact: true }).click();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Work / Projects / Software / Catch / Release' }),
  ).toBeVisible();

  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  await expect(
    picker.getByRole('checkbox', { name: 'Work / Projects / Software / Catch / Release' }),
  ).toBeDisabled();
  await picker.getByRole('checkbox', { name: 'Ideas', exact: true }).check();
  await picker.getByRole('checkbox', { name: 'Work / Projects', exact: true }).check();
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(
    card(page, 'Tagged note').getByRole('region', { name: 'Tags' }).getByRole('button'),
  ).toHaveCount(3);

  const recolor = await request.patch(`/api/tags/${root}`, { headers, data: { color: 'green' } });
  expect(recolor.status()).toBe(200);
  await expect(card(page, 'Tagged note')).toHaveAttribute('data-note-color', 'green');
  await openNote(page, 'Tagged note');
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Red', exact: true }).click();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await expect(dialog.locator('[data-note-scroll]')).toHaveAttribute('data-note-color', 'red');
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'No color', exact: true }).click();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await expect(dialog.locator('[data-note-scroll]')).toHaveAttribute('data-note-color', 'default');
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Tags without a color', exact: true }).click();
  await page
    .locator('[data-note-toolbar]')
    .getByRole('button', { name: 'Ideas', exact: true })
    .click();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await expect(dialog.locator('[data-note-scroll]')).toHaveAttribute('data-note-color', 'default');
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Ideas', exact: true })).toBeDisabled();
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  // Optimistic changes can appear before their outbox entry is durable. Forced page
  // loads must wait for storage so both the assignments and deletion survive them.
  const waitForStoredWrites = () =>
    page.evaluate(async () => {
      const { waitForPendingWritesStored } = await import('/src/lib/collections.ts');
      await waitForPendingWritesStored();
    });
  await waitForStoredWrites();
  await openApp(page, '/settings/tags');
  await expect(page.getByRole('button', { name: 'Manage Release', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Manage Work', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete Work', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete tag', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Manage Release', exact: true })).toHaveCount(0);
  await waitForStoredWrites();
  await openApp(page, '/');
  await expect(card(page, 'Tagged note')).toBeVisible();
  await expect(
    card(page, 'Tagged note').getByRole('region', { name: 'Tags' }).getByRole('button'),
  ).toHaveCount(1);
});

test('settings tag tree supports search, branch expansion and direct editing', async ({
  page,
  request,
}, testInfo) => {
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  const projects = await addTag(request, headers, 'Projects', work);
  await addTag(request, headers, 'Catch', projects);
  const life = await addTag(request, headers, 'Life', null, 'mint');
  const habits = await addTag(request, headers, 'Habits', life);
  await addTag(request, headers, 'Fitness and weekend adventures', habits);
  await addTag(request, headers, 'Ideas');
  await openApp(page, '/settings/tags');
  const settings = page.getByRole('region', { name: 'Tags', exact: true });
  await expect(settings.getByRole('button', { name: 'Manage Catch', exact: true })).toBeVisible();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({
      path: testInfo.outputPath(`tags-settings-${colorScheme}.png`),
      fullPage: true,
    });
  }
  await settings.getByRole('button', { name: 'Collapse Work' }).click();
  await expect(settings.getByRole('button', { name: 'Manage Projects' })).toHaveCount(0);
  const search = settings.getByRole('textbox', { name: 'Find tags' });
  await search.fill('Catch');
  await expect(settings.getByRole('button', { name: 'Edit Catch', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Edit Life', exact: true })).toHaveCount(0);
  await search.fill('Work');
  await expect(settings.getByRole('button', { name: 'Edit Projects', exact: true })).toBeVisible();
  await search.clear();
  await expect(settings.getByRole('button', { name: 'Edit Projects', exact: true })).toHaveCount(0);
  await settings.getByRole('button', { name: 'Expand Work' }).click();
  await settings.getByRole('button', { name: 'Edit Projects', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await settledBox(dialog);
  await expect(dialog.getByLabel('Name', { exact: true })).not.toBeFocused();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Projects');
  await dialog.getByLabel('Name', { exact: true }).fill('Personal projects');
  await dialog.getByRole('button', { name: 'Save tag', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Manage Personal projects' })).toBeVisible();
  await settings.getByRole('button', { name: 'Manage Personal projects', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Edit Personal projects', exact: true }).click();
  await settledBox(dialog);
  await expect(dialog.getByLabel('Name', { exact: true })).not.toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('settings tag tree lets the page scroll from its rows', async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  await page.setViewportSize({ width: 393, height: 700 });
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Scroll tree');
  for (let i = 0; i < 24; i++) {
    await addTag(request, headers, `Scroll tag ${String(i).padStart(2, '0')}`, root);
  }
  await openApp(page, '/settings/tags');
  const settings = page.getByRole('region', { name: 'Tags', exact: true });
  await expect(settings.getByRole('button', { name: 'Edit Scroll tag 23' })).toBeAttached();
  await settledBox(settings.getByRole('button', { name: 'Edit Scroll tag 00' }));
  const touch = isMobile ? await page.context().newCDPSession(page) : null;

  async function scrollFromRow(delta: number) {
    // By attribute, since a role locator in evaluateAll crashes Firefox before 163: the region has
    // aria-labelledby, which Playwright then reads from two JS worlds (Mozilla bug 2090055).
    const point = await page
      .locator('button[aria-label^="Edit Scroll tag"]')
      .evaluateAll((rows) => {
        const box = rows
          .map((row) => row.getBoundingClientRect())
          .find((box) => box.top > 300 && box.bottom < innerHeight - 150);
        return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
      });
    if (!point) throw new Error('No tag row in the swipe area');
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      for (let step = 1; step <= 8; step++) {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: point.x, y: point.y - (delta * step) / 8 }],
        });
      }
      // Stop the fling so the reverse gesture tests scrolling in the other direction.
      await page.waitForTimeout(200);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await page.mouse.move(point.x, point.y);
      await page.mouse.wheel(0, delta);
    }
  }

  await scrollFromRow(180);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(80);
  await page.screenshot({ path: testInfo.outputPath('tags-settings-scrolled.png') });
  const scrolled = await page.evaluate(() => window.scrollY);
  await scrollFromRow(-140);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(scrolled - 50);
  await expect(page).toHaveURL(/\/settings\/tags$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await touch?.detach();
});

test('tag forms follow the overlay keyboard on every animation frame', async ({
  page,
  request,
  isMobile,
}) => {
  test.skip(!isMobile, 'An overlay keyboard needs a touch device.');
  await page.setViewportSize({ width: 412, height: 839 });
  await signUp(page);
  await addTag(request, await auth(page), 'Work');
  await openApp(page, '/settings/tags');
  await expect(page.getByRole('button', { name: 'Manage Work', exact: true })).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--safe-area-inset-top', '24px');
    document.documentElement.style.setProperty('--safe-area-inset-bottom', '16px');
  });

  for (const form of ['root', 'child', 'edit'] as const) {
    if (form === 'root') {
      await page.getByRole('button', { name: 'New tag', exact: true }).click();
    } else if (form === 'child') {
      await page.getByRole('button', { name: 'Manage Work', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Add child to Work', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'Edit Work', exact: true }).click();
    }
    const dialog = page.getByRole('dialog');
    await settledBox(dialog);
    if (form === 'edit') {
      await expect(dialog.getByLabel('Name', { exact: true })).not.toBeFocused();
      await dialog.getByLabel('Name', { exact: true }).click();
    }
    await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused();
    const frames = await dialog.evaluate(async (dialog) => {
      const { keyboardHeight } = await import('/src/lib/keyboard.ts');
      const frames: { height: number; gap: number; top: number; visibleHeight: number }[] = [];
      // Include a reversal before fully opening, a height change while open, and dismissal.
      for (const target of [180, 60, 300, 340, 0]) {
        const from = keyboardHeight.get();
        for (let step = 1; step <= 12; step++) {
          const height = from + ((target - from) * step) / 12;
          keyboardHeight.set(height);
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          const rect = dialog.getBoundingClientRect();
          frames.push({
            height,
            gap: innerHeight - height - rect.bottom,
            top: rect.top,
            visibleHeight: rect.height,
          });
        }
      }
      return frames;
    });
    for (const frame of frames) {
      expect(frame.gap, `${form}: gap at keyboard height ${frame.height}`).toBeCloseTo(28, 0);
      expect(frame.top, `${form}: top at keyboard height ${frame.height}`).toBeGreaterThanOrEqual(
        35.5,
      );
    }
    // Root forms need to shrink as well as move; a short child form keeps its natural height.
    const heights = frames.map((frame) => frame.visibleHeight);
    if (form === 'child') expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1);
    else expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(40);
    await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
});

test('settings creates roots and children and reserves linked colors', async ({ page }) => {
  await signUp(page);
  await page.goto('/settings/tags');
  await page.getByRole('button', { name: 'New tag', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused();
  await dialog.getByLabel('Name', { exact: true }).fill('Travel');
  await dialog.getByRole('button', { name: 'Teal', exact: true }).click();
  await dialog.getByRole('button', { name: 'Travel', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save tag', exact: true }).click();
  await page.getByRole('button', { name: 'Manage Travel', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add child to Travel', exact: true }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused();
  await dialog.getByLabel('Name', { exact: true }).fill('Japan');
  await expect(dialog.getByRole('button', { name: 'Teal', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Save tag', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Manage Japan', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'New tag', exact: true }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Name', { exact: true })).toBeFocused();
  await dialog.getByLabel('Name', { exact: true }).fill('Other');
  await dialog.getByRole('button', { name: 'Teal: Travel', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('already linked');
});

test('tag API rejects cycles, cross-user references and reused colors, and safely replays writes', async ({
  page,
  request,
  browser,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work', null, 'blue');
  const child = await addTag(request, headers, 'Catch', root);
  expect(
    (
      await request.patch(`/api/tags/${root}`, {
        headers,
        data: { parentId: child, color: null, icon: null },
      })
    ).status(),
  ).toBe(409);
  expect(
    (
      await request.post('/api/tags', {
        headers,
        data: { id: id(), name: 'Duplicate', parentId: null, color: 'blue', icon: null },
      })
    ).status(),
  ).toBe(409);
  expect(
    await (
      await request.post('/api/tags', {
        headers,
        data: { id: root, name: 'Replay', parentId: null, color: 'blue', icon: null },
      })
    ).json(),
  ).toEqual({ txid: null, appliedTxid: expect.any(Number) });
  const otherContext = await browser.newContext();
  const other = await otherContext.newPage();
  try {
    await signUp(other);
    const otherHeaders = await auth(other);
    expect(
      (
        await request.patch(`/api/tags/${root}`, {
          headers: otherHeaders,
          data: { name: 'Stolen' },
        })
      ).status(),
    ).toBe(404);
    expect(
      (
        await request.post('/api/tags', {
          headers: otherHeaders,
          data: { id: id(), name: 'Foreign parent', parentId: root, color: null, icon: null },
        })
      ).status(),
    ).toBe(404);
    const noteId = id();
    expect(
      (
        await request.post('/api/notes', {
          headers: otherHeaders,
          data: { id: noteId, content: [] },
        })
      ).status(),
    ).toBe(201);
    expect(
      (
        await request.patch(`/api/note-tags/${noteId}`, {
          headers: otherHeaders,
          data: { primaryTagId: root },
        })
      ).status(),
    ).toBe(404);
    expect(
      (
        await request.patch(`/api/note-tags/${noteId}`, {
          headers,
          data: { secondaryTagIds: [root] },
        })
      ).status(),
    ).toBe(404);
  } finally {
    await otherContext.close();
  }
  expect((await request.delete(`/api/tags/${root}`, { headers })).status()).toBe(200);
  expect(await (await request.delete(`/api/tags/${root}`, { headers })).json()).toEqual({
    txid: null,
  });
});

test('offline primary and secondary assignments survive reload and sync after reconnecting', async ({
  page,
  request,
  browser,
}) => {
  const email = await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  const ideas = await addTag(request, headers, 'Ideas');
  await createNote(page, 'Offline tags', 'Keep my assignments');
  let dialog = await openNote(page, 'Offline tags');
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await expect(page.getByRole('button', { name: 'Blue: Work', exact: true })).toBeVisible();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  // Assignments only name their tags, so offline they show nothing without the tags themselves.
  await waitForSavedRows(page, 'tags', [work, ideas]);
  const server = await cutOffServer(page);
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Blue: Work', exact: true }).click();
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Ideas', exact: true }).check();
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  await page.reload();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2, {
    timeout: 15_000,
  });
  await expect(dialog.locator('[data-note-scroll]')).toHaveAttribute('data-note-color', 'blue');
  await server.up({ online: true });
  // A fresh device consumes the complete shape log, including changes after its snapshot.
  const device = await browser.newContext();
  try {
    const freshPage = await device.newPage();
    await signIn(freshPage, email);
    const freshNote = card(freshPage, 'Offline tags');
    await expect(freshNote).toHaveAttribute('data-note-color', 'blue', { timeout: 15_000 });
    await expect(freshNote.getByRole('button', { name: 'Work', exact: true })).toBeVisible();
    await expect(freshNote.getByRole('button', { name: 'Ideas', exact: true })).toBeVisible();
  } finally {
    await device.close();
  }
});

test('wide tag cards, copied assignments and color search follow the primary branch', async ({
  page,
  request,
  isMobile,
}) => {
  test.skip(isMobile, 'The wide pane needs a desktop viewport.');
  await page.setViewportSize({ width: 1920, height: 1080 });
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work', null, 'blue');
  const leaf = await addTag(request, headers, 'Catch', root);
  const secondary = await addTag(request, headers, 'Ideas');
  // The card shows before the server has the note, which the request below changes.
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/notes' && response.request().method() === 'POST',
  );
  await createNote(page, 'Wide tags', 'Keep these assignments when copying');
  await created;
  const noteId = await card(page, 'Wide tags').getAttribute('data-note-card');
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { primaryTagId: leaf, secondaryTagIds: [secondary] },
      })
    ).status(),
  ).toBe(200);
  await expect(card(page, 'Wide tags')).toHaveAttribute('data-note-color', 'blue');
  const dialog = await openNote(page, 'Wide tags');
  const sideTags = dialog.locator('aside').getByRole('region', { name: 'Tags' });
  await expect(sideTags).toBeVisible();
  await expect(sideTags.getByRole('button')).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await card(page, 'Wide tags').hover();
  await page.getByRole('button', { name: 'Select note', exact: true }).click();
  await page
    .getByRole('toolbar', { name: 'Selected notes' })
    .getByRole('button', { name: 'Make a copy', exact: true })
    .click();
  await expect(card(page, 'Wide tags')).toHaveCount(2);
  for (const copy of await card(page, 'Wide tags').all()) {
    await expect(copy).toHaveAttribute('data-note-color', 'blue');
    await expect(copy.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  }
  await page.goto('/search');
  await page.getByRole('button', { name: 'Filter notes', exact: true }).click();
  await page.getByRole('button', { name: 'Blue', exact: true }).click();
  const results = page.getByRole('region', { name: 'Results' }).getByRole('article');
  await expect(results).toHaveCount(2);
  expect(
    (await request.patch(`/api/tags/${root}`, { headers, data: { color: 'green' } })).status(),
  ).toBe(200);
  await expect(page.getByRole('button', { name: 'Green', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(results).toHaveCount(2);
  await page.getByRole('button', { name: 'Green', exact: true }).click();
  await expect(results).toHaveCount(0);
  await page.getByRole('button', { name: 'Green', exact: true }).click();
  await expect(results).toHaveCount(2);
});

test('secondary descendants replace ancestors, preserve siblings and keep the primary independent', async ({
  page,
  request,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work', null, 'blue');
  const parent = await addTag(request, headers, 'Projects', root);
  const leaf = await addTag(request, headers, 'Catch', parent);
  const sibling = await addTag(request, headers, 'Website', parent);
  await createNote(page, 'Specific tags');
  const noteId = await card(page, 'Specific tags').getAttribute('data-note-card');
  const dialog = await openNote(page, 'Specific tags');
  await noteToolbar(page).getByRole('button', { name: 'Tags', exact: true }).click();
  const picker = page.getByRole('region', { name: 'Secondary tags' });
  await picker.getByRole('checkbox', { name: 'Work', exact: true }).check();
  await picker.getByRole('checkbox', { name: 'Work / Projects', exact: true }).check();
  await expect(picker.getByRole('checkbox', { name: 'Work', exact: true })).not.toBeChecked();
  await picker.getByRole('checkbox', { name: 'Work / Projects / Catch' }).check();
  await picker.getByRole('checkbox', { name: 'Work / Projects / Website' }).check();
  await expect(
    picker.getByRole('checkbox', { name: 'Work / Projects', exact: true }),
  ).not.toBeChecked();
  await expect(picker.getByRole('checkbox', { name: 'Work', exact: true })).toBeDisabled();
  await expect(
    picker.getByRole('checkbox', { name: 'Work / Projects', exact: true }),
  ).toBeDisabled();
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
  await picker.getByRole('checkbox', { name: 'Work / Projects / Catch' }).uncheck();
  await expect(picker.getByRole('checkbox', { name: 'Work', exact: true })).toBeDisabled();
  await picker.getByRole('checkbox', { name: 'Work / Projects / Website' }).uncheck();
  await expect(picker.getByRole('checkbox', { name: 'Work', exact: true })).toBeEnabled();
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const { getSyncStatus } = await import('/src/lib/syncStatus.ts');
          return getSyncStatus().pending;
        }),
      { timeout: 15_000 },
    )
    .toBe(0);
  // The same normalization runs server-side, including replayed or previously queued arrays.
  const assignment = { primaryTagId: root, secondaryTagIds: [root, parent, leaf, sibling, leaf] };
  for (let replay = 0; replay < 2; replay++) {
    expect(
      (await request.patch(`/api/note-tags/${noteId}`, { headers, data: assignment })).status(),
    ).toBe(200);
    await expect(picker.getByRole('checkbox', { name: 'Work / Projects / Catch' })).toBeChecked();
    await expect(picker.getByRole('checkbox', { name: 'Work / Projects / Website' })).toBeChecked();
    await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(3);
  }
  await expect(picker.getByRole('checkbox', { name: 'Work', exact: true })).toBeChecked();
  await expect(
    picker.getByRole('checkbox', { name: 'Work / Projects', exact: true }),
  ).not.toBeChecked();
  // Moving a selected sibling under another also removes the now-redundant ancestor.
  expect(
    (await request.patch(`/api/tags/${sibling}`, { headers, data: { parentId: leaf } })).status(),
  ).toBe(200);
  await expect(
    picker.getByRole('checkbox', { name: 'Work / Projects / Catch', exact: true }),
  ).not.toBeChecked();
  await expect(
    picker.getByRole('checkbox', { name: 'Work / Projects / Catch / Website' }),
  ).toBeChecked();
  await expect(dialog.getByRole('region', { name: 'Tags' }).getByRole('button')).toHaveCount(2);
});

test('search combines descendant tags, any and all matching, text, colors and untagged notes', async ({
  page,
  request,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const root = await addTag(request, headers, 'Work', null, 'blue');
  const projects = await addTag(request, headers, 'Projects', root);
  const leaf = await addTag(request, headers, 'Catch', projects);
  const ideas = await addTag(request, headers, 'Ideas');
  const rows = [
    {
      title: 'Release checklist',
      primaryTagId: leaf,
      secondaryTagIds: [ideas],
      isArchived: false,
      color: 'default',
    },
    {
      title: 'Archived roadmap',
      primaryTagId: null,
      secondaryTagIds: [leaf],
      isArchived: true,
      color: 'green',
    },
    {
      title: 'Design sketches',
      primaryTagId: null,
      secondaryTagIds: [ideas],
      isArchived: false,
      color: 'default',
    },
    {
      title: 'Plain blue note',
      primaryTagId: null,
      secondaryTagIds: [],
      isArchived: false,
      color: 'blue',
    },
    {
      title: 'Loose thought',
      primaryTagId: null,
      secondaryTagIds: [],
      isArchived: false,
      color: 'default',
    },
    {
      title: 'Deleted release',
      primaryTagId: leaf,
      secondaryTagIds: [],
      isArchived: false,
      color: 'default',
      deletedAt: new Date().toISOString(),
    },
  ];
  await seedNotes(
    page,
    rows.map((row) => row.title),
  );
  for (const row of rows) {
    const noteId = await card(page, row.title).getAttribute('data-note-card');
    expect(noteId).toBeTruthy();
    expect(
      (
        await request.patch(`/api/notes/${noteId}`, {
          headers,
          data: {
            color: row.color,
            isArchived: row.isArchived,
            deletedAt: row.deletedAt,
          },
        })
      ).status(),
    ).toBe(200);
    if (row.primaryTagId || row.secondaryTagIds.length)
      expect(
        (
          await request.patch(`/api/note-tags/${noteId}`, {
            headers,
            data: { primaryTagId: row.primaryTagId, secondaryTagIds: row.secondaryTagIds },
          })
        ).status(),
      ).toBe(200);
  }
  await page.getByRole('link', { name: 'Search', exact: true }).click();
  const browse = page.getByRole('region', { name: 'Browse tags' });
  await expect(browse.getByRole('button', { name: 'Browse Work', exact: true })).toContainText('2');
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await page.getByRole('button', { name: 'Blue', exact: true }).click();
  await page.getByRole('button', { name: 'Filter notes' }).click();
  const results = page.getByRole('region', { name: 'Results' });
  const notes = results.getByRole('article');
  await expect(notes).toHaveCount(2);
  await expect(results).toContainText('Archived roadmap');
  await expect(results).not.toContainText('Deleted release');
  await expect(results).not.toContainText('Plain blue note');
  await expect(page.getByRole('button', { name: 'Remove color filter' })).toHaveCount(0);
  await expect(
    notes
      .filter({ hasText: 'Release checklist' })
      .getByRole('region', { name: 'Tags' })
      .getByRole('button'),
  ).toHaveCount(2);
  const filters = page.getByRole('region', { name: 'Search filters' });
  await page.getByRole('button', { name: 'Filter notes' }).click();
  const showArchived = filters.getByRole('switch', { name: 'Show archived notes' });
  await showArchived.click();
  await expect(notes).toHaveCount(1);
  await expect(results).not.toContainText('Archived roadmap');
  await showArchived.click();
  await expect(notes).toHaveCount(2);
  await filters.getByRole('tab', { name: 'Tags', exact: true }).click();
  await filters.getByRole('textbox', { name: 'Find tags' }).fill('Ideas');
  await filters.getByRole('checkbox', { name: 'Ideas', exact: true }).check();
  await expect(notes).toHaveCount(3);
  await filters.getByRole('button', { name: 'All tags', exact: true }).click();
  await expect(notes).toHaveCount(1);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await page.getByRole('textbox', { name: 'Search notes' }).fill('release');
  await expect(notes).toHaveCount(1);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await filters.getByRole('tab', { name: 'Colors', exact: true }).click();
  await expect(filters.getByRole('button', { name: 'Blue', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(notes).toHaveCount(1);
  await filters.getByRole('button', { name: 'Green', exact: true }).click();
  await expect(notes).toHaveCount(0);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await page.getByRole('button', { name: 'Remove color filter' }).click();
  await expect(notes).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Search notes' }).clear();
  await page.getByRole('button', { name: 'Remove Work filter' }).click();
  await expect(notes).toHaveCount(2);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await filters.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await browse.getByRole('button', { name: 'Browse Untagged' }).click();
  await expect(notes).toHaveCount(2);
  await expect(results).toContainText('Loose thought');
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await expect(filters.getByRole('heading', { name: 'Colors' })).toBeVisible();
  await filters.getByRole('button', { name: 'No color', exact: true }).click();
  await expect(notes).toHaveCount(1);
  // Filtering remains local while the API is unavailable.
  await cutOffServer(page);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await page.getByRole('button', { name: 'Remove Untagged filter' }).click();
  await expect(notes).toHaveCount(2);
  await page.getByRole('textbox', { name: 'Search notes' }).fill('sketches');
  await expect(notes).toHaveCount(1);
});

test('search filter glass stays above the keyboard and closes before leaving search', async ({
  page,
  request,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.clock.install();
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  await addTag(request, headers, 'Projects', work);
  for (let index = 0; index < 10; index++) await addTag(request, headers, `Other ${index}`, work);
  await page.getByRole('link', { name: 'Search', exact: true }).click();
  // The dock exposes filters before the Search route and its synced tags are ready.
  await expect(page.getByRole('button', { name: 'Browse Work', exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Search notes' });
  const button = page.getByRole('button', { name: 'Filter notes' });
  await expect(page.getByRole('search').getByRole('button', { name: 'Filter notes' })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'New note', exact: true })).toHaveCount(0);
  // Advance each frame explicitly so a busy runner cannot skip the spring's middle.
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  for (const opening of [true, false]) {
    await button.evaluate((button) => button.click());
    const heights: number[] = [];
    for (let frame = 0; frame < 40; frame++) {
      await page.clock.runFor(16);
      heights.push(
        await page.evaluate(
          () =>
            document.getElementById('search-filter-panel')?.parentElement?.getBoundingClientRect()
              .height ?? 0,
        ),
      );
    }
    const maximum = Math.max(...heights);
    expect(
      heights.some((height) => height > maximum * 0.15 && height < maximum * 0.85),
      `${opening ? 'Opening' : 'Closing'} filter heights: ${JSON.stringify(heights)}`,
    ).toBe(true);
    if (opening) expect(heights.at(-1)!).toBeGreaterThan(maximum * 0.9);
    else expect(heights.at(-1)!).toBeLessThan(maximum * 0.1);
  }
  await page.clock.resume();
  await button.click();
  await expect(input).toBeFocused();
  const panel = page.getByRole('region', { name: 'Search filters' });
  await expect(panel.getByRole('heading', { name: 'Colors', exact: true })).toBeVisible();
  await expect(panel).toHaveClass(/glass/);
  await expect(panel.getByRole('button', { name: 'Close filters' })).toHaveCount(0);
  await expect(panel.getByRole('heading', { name: 'Filters', exact: true })).toHaveCount(0);
  await expect(
    panel.getByText('Includes primary tags, secondary tags and descendants.'),
  ).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Blue', exact: true }).locator('svg')).toHaveCount(
    1,
  );
  await settledBox(panel.locator('..'));
  await page.screenshot({ path: testInfo.outputPath('search-filter-colors.png') });
  for (const name of ['Tags', 'Colors', 'Tags']) {
    const samples = await panel.getByRole('tab', { name, exact: true }).evaluate(async (button) => {
      button.click();
      const samples: {
        height: number;
        x: number;
        bottom: number;
        outgoingBottom: number | null;
        activeBottom: number;
        overflowX: string;
      }[] = [];
      for (let frame = 0; frame < 40; frame++) {
        await new Promise(requestAnimationFrame);
        const panel = document.getElementById('search-filter-panel');
        const active = panel?.querySelector<HTMLElement>(
          '[role="tabpanel"]:not([aria-hidden="true"])',
        );
        if (panel && active)
          samples.push({
            height: panel.getBoundingClientRect().height,
            x: new DOMMatrix(getComputedStyle(active).transform).m41,
            bottom: panel.querySelector('[role="tablist"]')!.getBoundingClientRect().bottom,
            outgoingBottom:
              panel.querySelector('[role="tabpanel"][aria-hidden="true"]')?.getBoundingClientRect()
                .bottom ?? null,
            activeBottom: active.getBoundingClientRect().bottom,
            overflowX: getComputedStyle(active).overflowX,
          });
      }
      return samples;
    });
    const minimum = Math.min(...samples.map((sample) => sample.height));
    const maximum = Math.max(...samples.map((sample) => sample.height));
    expect(maximum - minimum).toBeGreaterThan(20);
    expect(samples.some(({ height }) => height > minimum + 5 && height < maximum - 5)).toBe(true);
    expect(samples.some(({ x }) => Math.abs(x) > 2)).toBe(true);
    expect(samples.every(({ overflowX }) => overflowX === 'hidden')).toBe(true);
    expect(
      samples
        .filter(({ outgoingBottom }) => outgoingBottom !== null)
        .every(({ outgoingBottom, activeBottom }) => Math.abs(outgoingBottom! - activeBottom) < 1),
    ).toBe(true);
    expect(
      Math.max(...samples.map(({ bottom }) => bottom)) -
        Math.min(...samples.map(({ bottom }) => bottom)),
    ).toBeLessThan(1);
  }
  await settledBox(panel.locator('..'));
  await expect(panel.locator('[data-slot="scroll-area-viewport"]')).toHaveCount(1);
  await expect(panel.locator('[data-slot="scroll-area-thumb"]')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('search-filters.png') });
  const search = panel.getByRole('textbox', { name: 'Find tags' });
  await search.click();
  await page.evaluate(async () => {
    const { keyboardHeight } = await import('/src/lib/keyboard.ts');
    keyboardHeight.jump(320);
  });
  await expect(search).toBeFocused();
  await page.keyboard.type('Projects');
  await panel.getByRole('checkbox', { name: 'Work / Projects' }).check();
  await panel.getByRole('tab', { name: 'Colors', exact: true }).click();
  await panel.getByRole('button', { name: 'Blue', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Blue', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await panel.getByRole('tab', { name: 'Tags', exact: true }).click();
  await search.click();
  await search.clear();
  await panel.getByRole('button', { name: 'Collapse Work' }).click();
  await expect(panel.getByRole('checkbox', { name: 'Work / Projects' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Expand Work' }).click();
  await expect(panel.getByRole('checkbox', { name: 'Work / Projects' })).toBeChecked();
  await search.click();
  const bounds = await panel.boundingBox();
  const keyboardTop = await page.evaluate(() => innerHeight - 320);
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(keyboardTop);
  await page.screenshot({ path: testInfo.outputPath('search-filters-keyboard.png') });
  await search.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(page).toHaveURL(/\/search$/);
  await expect(page.getByRole('button', { name: 'Remove Work / Projects filter' })).toBeVisible();
  await button.click();
  await input.click();
  await expect(panel).toHaveCount(0);
  await button.click();
  await page.getByRole('button', { name: 'Close search' }).click();
  await expect(page).not.toHaveURL(/\/search$/);
  await expect(panel).toHaveCount(0);
  await page.getByRole('link', { name: 'Search', exact: true }).click();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  await expect(panel.getByRole('tab', { name: 'Tags', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.reload();
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await expect(panel.getByRole('tab', { name: 'Tags', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});

test('first and last search filters animate browsing, results and no matches', async ({
  page,
  request,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  await addTag(request, headers, 'Empty');
  await seedNotes(page, ['Tagged task', 'Unrelated task']);
  const noteId = await card(page, 'Tagged task').getAttribute('data-note-card');
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { primaryTagId: work, secondaryTagIds: [] },
      })
    ).status(),
  ).toBe(200);
  await page.getByRole('link', { name: 'Search', exact: true }).click();
  const browse = page.getByRole('region', { name: 'Browse tags' });
  await expect(browse.getByRole('button', { name: 'Browse Work', exact: true })).toContainText('1');

  async function transition(button: Locator, from: string, to: string) {
    const samples = await button.evaluate(
      async (button, { from, to }) => {
        button.click();
        const samples: { opacity: number; y: number; outgoing: boolean; inert: boolean }[] = [];
        for (let frame = 0; frame < 40; frame++) {
          await new Promise(requestAnimationFrame);
          const incoming = document.querySelector<HTMLElement>(
            `[data-search-view="${to}"]:not([aria-hidden="true"])`,
          );
          const outgoing = document.querySelector<HTMLElement>(`[data-search-view="${from}"]`);
          if (incoming) {
            const style = getComputedStyle(incoming);
            samples.push({
              opacity: Number(style.opacity),
              y: new DOMMatrix(style.transform).m42,
              outgoing: !!outgoing,
              inert: !!outgoing?.inert && outgoing.getAttribute('aria-hidden') === 'true',
            });
          }
        }
        return samples;
      },
      { from, to },
    );
    expect(samples.some(({ opacity }) => opacity > 0.1 && opacity < 0.9)).toBe(true);
    expect(samples.some(({ y }) => Math.abs(y) > 1)).toBe(true);
    expect(samples.some(({ outgoing }) => outgoing)).toBe(true);
    expect(samples.filter(({ outgoing }) => outgoing).every(({ inert }) => inert)).toBe(true);
    await expect(page.locator(`[data-search-view="${from}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-search-view="${to}"]`)).toHaveCSS('opacity', '1');
  }

  await transition(
    browse.getByRole('button', { name: 'Browse Work', exact: true }),
    'browse',
    'results',
  );
  const results = page.getByRole('region', { name: 'Results' });
  await expect(results.getByRole('article')).toHaveCount(1);
  await expect(results).toContainText('Tagged task');
  await transition(page.getByRole('button', { name: 'Remove Work filter' }), 'results', 'browse');

  await page.getByRole('button', { name: 'Filter notes' }).click();
  const panel = page.getByRole('region', { name: 'Search filters' });
  const blue = panel.getByRole('button', { name: 'Blue', exact: true });
  await transition(blue, 'browse', 'results');
  await transition(blue, 'results', 'browse');
  await page.getByRole('button', { name: 'Filter notes' }).click();

  await transition(
    browse.getByRole('button', { name: 'Browse Empty', exact: true }),
    'browse',
    'empty',
  );
  await expect(page.getByText('No matching notes', { exact: true })).toBeVisible();
  await transition(page.getByRole('button', { name: 'Remove Empty filter' }), 'empty', 'browse');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await browse.getByRole('button', { name: 'Browse Work', exact: true }).click();
  await expect(results).toBeVisible();
  await expect(page.locator('[data-search-view="browse"]')).toHaveCount(0);
  await expect(page.locator('[data-search-view="results"]')).toHaveCSS('transform', 'none');
  await page.getByRole('button', { name: 'Remove Work filter' }).click();
  await expect(browse).toBeVisible();
  await expect(page.locator('[data-search-view="results"]')).toHaveCount(0);
});

test('filter badges stay steady through empty results and spring into place after removal', async ({
  page,
  request,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  const ideas = await addTag(request, headers, 'Ideas', null, 'amber');
  await seedNotes(page, ['Work task', 'Idea task']);
  for (const [title, tagId] of [
    ['Work task', work],
    ['Idea task', ideas],
  ]) {
    const noteId = await card(page, title).getAttribute('data-note-card');
    expect(
      (
        await request.patch(`/api/note-tags/${noteId}`, {
          headers,
          data: { primaryTagId: tagId, secondaryTagIds: [] },
        })
      ).status(),
    ).toBe(200);
  }
  await page.getByRole('link', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Browse Work', exact: true })).toContainText('1');
  await page.getByRole('button', { name: 'Filter notes' }).click();
  const panel = page.getByRole('region', { name: 'Search filters' });
  await panel.getByRole('tab', { name: 'Tags', exact: true }).click();
  await panel.getByRole('checkbox', { name: 'Work', exact: true }).check();
  // A second tag makes the match control grow beside the search field.
  const widths = await panel
    .getByRole('checkbox', { name: 'Ideas', exact: true })
    .evaluate(async (checkbox) => {
      checkbox.click();
      const widths: number[] = [];
      for (let frame = 0; frame < 40; frame++) {
        await new Promise(requestAnimationFrame);
        const legend = [...document.querySelectorAll('legend')].find(
          (legend) => legend.textContent === 'Match tags',
        );
        widths.push(legend?.parentElement?.parentElement?.getBoundingClientRect().width ?? 0);
      }
      return widths;
    });
  expect(widths.some((width) => width > 15 && width < 90)).toBe(true);
  expect(widths.at(-1)!).toBeGreaterThan(100);
  const group = page.getByRole('group', { name: 'Active filters' });
  await settledBox(group);
  const results = page.getByRole('region', { name: 'Results' });
  await expect(results.getByRole('article')).toHaveCount(2);
  await group.getByRole('button', { name: 'Remove Work filter' }).hover();
  await page.screenshot({
    path: testInfo.outputPath('compact-match-and-filter-badges.png'),
    animations: 'disabled',
  });
  for (const name of ['All tags', 'Any tag']) {
    const samples = await panel
      .getByRole('button', { name, exact: true })
      .evaluate(async (button) => {
        const group = document.querySelector('fieldset[aria-label="Active filters"]')!;
        const badges = [...group.querySelectorAll<HTMLElement>('.glass-badge')];
        const initial = badges.map((badge) => badge.getBoundingClientRect());
        button.click();
        const samples: { retained: boolean; opacity: number; movement: number }[] = [];
        for (let frame = 0; frame < 40; frame++) {
          await new Promise(requestAnimationFrame);
          for (const [index, badge] of badges.entries()) {
            let opacity = 1;
            for (
              let ancestor: HTMLElement | null = badge;
              ancestor;
              ancestor = ancestor.parentElement
            )
              opacity *= Number(getComputedStyle(ancestor).opacity);
            const box = badge.getBoundingClientRect();
            samples.push({
              retained: badge.isConnected,
              opacity,
              movement: Math.hypot(box.x - initial[index].x, box.y - initial[index].y),
            });
          }
        }
        return samples;
      });
    expect(
      samples.every(
        ({ retained, opacity, movement }) => retained && opacity > 0.99 && movement < 0.5,
      ),
    ).toBe(true);
    if (name === 'All tags')
      await expect(page.getByText('No matching notes', { exact: true })).toBeVisible();
    else await expect(results.getByRole('article')).toHaveCount(2);
  }
  const search = panel.getByRole('textbox', { name: 'Find tags' });
  for (const focused of [true, false]) {
    const widths = await search.evaluate(async (input, focused) => {
      const before = input.getBoundingClientRect().width;
      if (focused) input.focus();
      else input.blur();
      const values: number[] = [];
      for (let frame = 0; frame < 40; frame++) {
        await new Promise(requestAnimationFrame);
        values.push(input.getBoundingClientRect().width);
      }
      return { before, values, full: input.parentElement!.getBoundingClientRect().width };
    }, focused);
    const final = widths.values.at(-1)!;
    expect(Math.abs(final - widths.before)).toBeGreaterThan(100);
    expect(
      widths.values.some(
        (width) =>
          width > Math.min(final, widths.before) + 15 &&
          width < Math.max(final, widths.before) - 15,
      ),
    ).toBe(true);
    if (focused) {
      expect(Math.abs(final - widths.full)).toBeLessThan(1);
      await expect(search).toBeFocused();
      await expect(panel.getByRole('group', { name: 'Match tags' })).toHaveCount(0);
      await search.fill('Work');
      await expect(panel.getByRole('checkbox', { name: 'Work', exact: true })).toBeChecked();
      await search.clear();
      await page.screenshot({ path: testInfo.outputPath('expanded-tag-search.png') });
    } else
      await expect(panel.getByRole('button', { name: 'Any tag' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
  }
  const collapse = await panel
    .getByRole('checkbox', { name: 'Ideas', exact: true })
    .evaluate(async (checkbox) => {
      checkbox.click();
      const widths: number[] = [];
      for (let frame = 0; frame < 40; frame++) {
        await new Promise(requestAnimationFrame);
        const legend = [...document.querySelectorAll('legend')].find(
          (legend) => legend.textContent === 'Match tags',
        );
        widths.push(legend?.parentElement?.parentElement?.getBoundingClientRect().width ?? 0);
      }
      return widths;
    });
  expect(collapse.some((width) => width > 15 && width < 90)).toBe(true);
  expect(collapse.at(-1)!).toBeLessThan(1);
  await panel.getByRole('checkbox', { name: 'Ideas', exact: true }).check();
  await settledBox(group);
  await expect(panel.getByRole('group', { name: 'Match tags' })).toBeVisible();
  await page.getByRole('button', { name: 'Filter notes' }).click();
  const removal = await page
    .getByRole('button', { name: 'Remove Work filter' })
    .evaluate(async (button) => {
      const group = button.closest('fieldset')!;
      const remaining = group
        .querySelector<HTMLButtonElement>('button[aria-label="Remove Ideas filter"]')!
        .closest('.glass-badge')!;
      const before = remaining.getBoundingClientRect();
      const badge = button.closest('.glass-badge')!;
      const contained = button.getBoundingClientRect().right <= badge.getBoundingClientRect().right;
      button.click();
      const positions: number[] = [];
      for (let frame = 0; frame < 40; frame++) {
        await new Promise(requestAnimationFrame);
        const box = remaining.getBoundingClientRect();
        positions.push(Math.hypot(box.x - before.x, box.y - before.y));
      }
      return { contained, positions };
    });
  expect(removal.contained).toBe(true);
  const distance = removal.positions.at(-1)!;
  expect(distance).toBeGreaterThan(40);
  expect(
    removal.positions.some((position) => position > distance * 0.15 && position < distance * 0.85),
  ).toBe(true);
  await expect(group.getByRole('button', { name: 'Remove Work filter' })).toHaveCount(0);
  await expect(group.getByRole('button', { name: 'Remove Ideas filter' })).toBeVisible();
  await expect(results.getByRole('article')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('remaining-filter-badge.png') });
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await expect(panel.getByRole('group', { name: 'Match tags' })).toHaveCount(0);
});

test('queued plain color changes replace a primary and preserve secondary assignments', async ({
  page,
  request,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work', null, 'blue');
  const other = await addTag(request, headers, 'Other');
  await seedNotes(page, ['Queued color']);
  const noteCard = card(page, 'Queued color');
  const noteId = await noteCard.getAttribute('data-note-card');
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { primaryTagId: work, secondaryTagIds: [other] },
      })
    ).status(),
  ).toBe(200);
  await expect(noteCard.getByRole('button', { name: 'Work', exact: true })).toBeVisible();
  await expect(noteCard.getByRole('heading', { name: 'Tags', exact: true })).toHaveCSS(
    'cursor',
    'pointer',
  );
  await noteCard.getByRole('heading', { name: 'Tags', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // This is the unchanged PATCH payload restored from a pre-tag outbox.
  expect(
    (
      await request.patch(`/api/notes/${noteId}`, {
        headers,
        data: { color: 'red', updatedAt: new Date().toISOString() },
      })
    ).status(),
  ).toBe(200);
  await expect(noteCard).toHaveAttribute('data-note-color', 'red');
  await expect(noteCard.getByRole('button', { name: 'Work', exact: true })).toHaveCount(0);
  await expect(noteCard.getByRole('button', { name: 'Other', exact: true })).toBeVisible();
});

test('offline subtree deletion preserves a sibling assigned by another device', async ({
  page,
  request,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const removed = await addTag(request, headers, 'Remove me');
  const sibling = await addTag(request, headers, 'Other device');
  await seedNotes(page, ['Concurrent tags']);
  const noteCard = card(page, 'Concurrent tags');
  const noteId = await noteCard.getAttribute('data-note-card');
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { secondaryTagIds: [removed] },
      })
    ).status(),
  ).toBe(200);
  await expect(noteCard.getByRole('button', { name: 'Remove me', exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (sibling) => {
        const { tagsCollection } = await import('/src/lib/collections.ts');
        return tagsCollection.has(sibling);
      }, sibling),
    )
    .toBe(true);
  // No code can load offline.
  await page.evaluate(async () => {
    await import('/src/lib/tags.ts');
  });
  await page.context().setOffline(true);
  await endOpenRequests(page);
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { secondaryTagIds: [removed, sibling] },
      })
    ).status(),
  ).toBe(200);
  await page.evaluate(async (removed) => {
    const { deleteTag } = await import('/src/lib/tags.ts');
    const { waitForPendingWritesStored } = await import('/src/lib/collections.ts');
    deleteTag(removed);
    await waitForPendingWritesStored();
  }, removed);
  await expect(noteCard.getByRole('button', { name: 'Remove me', exact: true })).toHaveCount(0);
  const assignmentWrites: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/note-tags/'))
      assignmentWrites.push(request.url());
  });
  await page.context().setOffline(false);
  await expect(noteCard.getByRole('button', { name: 'Other device', exact: true })).toBeVisible();
  expect(assignmentWrites).toEqual([]);
});

async function linkedNoteState(page: Page, noteId: string) {
  return page.evaluate(async (noteId) => {
    const { notesCollection, noteTagsCollection } = await import('/src/lib/collections.ts');
    const note = notesCollection.get(noteId);
    const assignment = noteTagsCollection.get(noteId);
    return {
      color: note?.color,
      updatedAt: note?.updatedAt.toISOString(),
      primaryTagId: assignment?.primaryTagId ?? null,
      secondaryTagIds: assignment?.secondaryTagIds ?? [],
    };
  }, noteId);
}

test('linking and changing a tag color adopts existing notes without losing assignments', async ({
  page,
  request,
  browser,
}) => {
  await signUp(page);
  const headers = await auth(page);
  const work = await addTag(request, headers, 'Work');
  const child = await addTag(request, headers, 'Projects', work);
  const other = await addTag(request, headers, 'Other', null, 'amber');
  const updatedAt = '2026-01-01T00:00:00.000Z';
  const blueNotes = [id(), id(), id()];
  const green = id();
  for (const [index, noteId] of [...blueNotes, green].entries()) {
    expect(
      (
        await request.post('/api/notes', {
          headers,
          data: {
            id: noteId,
            content: [{ type: 'heading', props: { level: 3 }, content: `Color note ${index}` }],
            color: index === 3 ? 'green' : 'blue',
            updatedAt,
            isArchived: index === 1,
            deletedAt: index === 2 ? updatedAt : null,
          },
        })
      ).status(),
    ).toBe(201);
  }
  expect(
    (
      await request.patch(`/api/note-tags/${blueNotes[0]}`, {
        headers,
        data: { secondaryTagIds: [work, other] },
      })
    ).status(),
  ).toBe(200);
  // A descendant primary already belongs to the branch and must remain the primary.
  const tagged = id();
  expect(
    (
      await request.post('/api/notes', {
        headers,
        data: { id: tagged, content: [], color: 'blue', updatedAt },
      })
    ).status(),
  ).toBe(201);
  expect(
    (
      await request.patch(`/api/note-tags/${tagged}`, {
        headers,
        data: { primaryTagId: child, secondaryTagIds: [other] },
      })
    ).status(),
  ).toBe(200);

  const foreignContext = await browser.newContext();
  const foreign = await foreignContext.newPage();
  try {
    await signUp(foreign);
    const foreignHeaders = await auth(foreign);
    const foreignNote = id();
    expect(
      (
        await request.post('/api/notes', {
          headers: foreignHeaders,
          data: { id: foreignNote, content: [], color: 'blue' },
        })
      ).status(),
    ).toBe(201);
    await expect
      .poll(() => linkedNoteState(page, blueNotes[0]!))
      .toMatchObject({
        color: 'blue',
        secondaryTagIds: [work, other],
      });
    await page.goto('/settings/tags');
    await page.getByRole('button', { name: 'Edit Work', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Blue', exact: true }).click();
    // The page shows the change before the server has it, and the last write to arrive wins.
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/tags/${work}` &&
        response.request().method() === 'PATCH',
    );
    await dialog.getByRole('button', { name: 'Save tag', exact: true }).click();
    await saved;
    for (const noteId of blueNotes) {
      await expect
        .poll(() => linkedNoteState(page, noteId))
        .toEqual({
          color: 'default',
          updatedAt,
          primaryTagId: work,
          secondaryTagIds: noteId === blueNotes[0] ? [other] : [],
        });
    }
    await expect
      .poll(() => linkedNoteState(page, tagged))
      .toMatchObject({
        primaryTagId: child,
        secondaryTagIds: [other],
      });
    await expect
      .poll(() => linkedNoteState(foreign, foreignNote))
      .toMatchObject({
        color: 'blue',
        primaryTagId: null,
      });

    expect(
      (
        await request.patch(`/api/tags/${work}`, {
          headers,
          data: { color: 'green' },
        })
      ).status(),
    ).toBe(200);
    await expect
      .poll(() => linkedNoteState(page, green))
      .toEqual({
        color: 'default',
        updatedAt,
        primaryTagId: work,
        secondaryTagIds: [],
      });
    await openApp(page, '/');
    await expect(card(page, 'Color note 0')).toHaveAttribute('data-note-color', 'green');
    // A queued plain-color choice keeps its intent even if that color is linked.
    expect(
      (
        await request.patch(`/api/notes/${green}`, {
          headers,
          data: { color: 'green' },
        })
      ).status(),
    ).toBe(200);
    await expect
      .poll(() => linkedNoteState(page, green))
      .toMatchObject({
        color: 'green',
        primaryTagId: null,
      });
    const editedAt = (await linkedNoteState(page, green)).updatedAt;
    expect(
      (
        await request.patch(`/api/tags/${work}`, {
          headers,
          data: { color: 'green', name: 'Work renamed' },
        })
      ).status(),
    ).toBe(200);
    await expect
      .poll(() => linkedNoteState(page, green))
      .toEqual({
        color: 'green',
        updatedAt: editedAt,
        primaryTagId: null,
        secondaryTagIds: [],
      });
    expect(
      (
        await request.patch(`/api/tags/${work}`, {
          headers,
          data: { color: null },
        })
      ).status(),
    ).toBe(200);
    await expect(card(page, 'Color note 0')).toHaveAttribute('data-note-color', 'default');
    await expect
      .poll(() => linkedNoteState(page, green))
      .toMatchObject({
        color: 'green',
        primaryTagId: null,
      });
  } finally {
    await foreignContext.close();
  }
});

test('creating a color-linked tag offline adopts notes and preserves other-device edits on replay', async ({
  page,
  request,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, 'Offline replay is independent of layout; linking is covered on both.');
  const email = await signUp(page);
  const headers = await auth(page);
  const other = await addTag(request, headers, 'Other device');
  const changed = await addTag(request, headers, 'New primary');
  await seedNotes(page, ['Adopt offline', 'Changed elsewhere']);
  const noteId = (await card(page, 'Adopt offline').getAttribute('data-note-card'))!;
  const changedId = (await card(page, 'Changed elsewhere').getAttribute('data-note-card'))!;
  for (const id of [noteId, changedId]) {
    expect(
      (
        await request.patch(`/api/notes/${id}`, {
          headers,
          data: { color: 'blue' },
        })
      ).status(),
    ).toBe(200);
    await expect.poll(() => linkedNoteState(page, id)).toMatchObject({ color: 'blue' });
  }
  await openApp(page, '/settings/tags');
  await expect(page.getByRole('button', { name: 'Edit New primary' })).toBeVisible();
  for (const id of [noteId, changedId]) {
    await expect
      .poll(() => linkedNoteState(page, id))
      .toMatchObject({
        color: 'blue',
        primaryTagId: null,
        secondaryTagIds: [],
      });
  }
  await page.context().setOffline(true);
  await endOpenRequests(page);
  // The request context represents another device while this browser is offline.
  expect(
    (
      await request.patch(`/api/note-tags/${noteId}`, {
        headers,
        data: { secondaryTagIds: [other] },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await request.patch(`/api/note-tags/${changedId}`, {
        headers,
        data: { primaryTagId: changed },
      })
    ).status(),
  ).toBe(200);
  const unseen = id();
  expect(
    (
      await request.post('/api/notes', {
        headers,
        data: { id: unseen, content: [], color: 'blue' },
      })
    ).status(),
  ).toBe(201);
  await page.getByRole('button', { name: 'New tag', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Offline work');
  await dialog.getByRole('button', { name: 'Blue', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save tag', exact: true }).click();
  const root = await page.evaluate(async () => {
    const { tagsCollection, waitForPendingWritesStored } = await import('/src/lib/collections.ts');
    await waitForPendingWritesStored();
    return [...tagsCollection.values()].find((tag) => tag.name === 'Offline work')!.id;
  });
  await expect
    .poll(() => linkedNoteState(page, noteId))
    .toMatchObject({
      color: 'default',
      primaryTagId: root,
    });
  await expect.poll(() => linkedNoteState(page, changedId)).toMatchObject({ primaryTagId: root });
  // Disconnect existing shape polls first; Vite must remain reachable for the reload.
  const server = await cutOffServer(page);
  await page.context().setOffline(false);
  await reloadApp(page);
  await expect
    .poll(() => linkedNoteState(page, noteId))
    .toMatchObject({
      color: 'default',
      primaryTagId: root,
    });
  const derivedRequests: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && /\/api\/(notes|note-tags)\//.test(request.url()))
      derivedRequests.push(request.url());
  });
  const replayed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/tags' &&
      response.request().method() === 'POST' &&
      response.request().postDataJSON().id === root &&
      response.ok(),
  );
  // This phase blocks only the API, so notify the outbox after restoring those requests.
  await server.up({ online: true });
  await replayed;
  const device = await browser.newContext();
  try {
    const fresh = await device.newPage();
    await signIn(fresh, email);
    await expect(
      card(fresh, 'Adopt offline').getByRole('button', { name: 'Offline work', exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => linkedNoteState(fresh, noteId))
      .toMatchObject({
        color: 'default',
        primaryTagId: root,
        secondaryTagIds: [other],
      });
    await expect
      .poll(() => linkedNoteState(fresh, changedId))
      .toMatchObject({
        primaryTagId: changed,
      });
    await expect.poll(() => linkedNoteState(fresh, unseen)).toMatchObject({ primaryTagId: root });
    expect(derivedRequests).toEqual([]);
    // A create replay cannot re-adopt a later explicit plain-color edit.
    expect(
      (
        await request.patch(`/api/notes/${noteId}`, {
          headers,
          data: { color: 'blue' },
        })
      ).status(),
    ).toBe(200);
    expect(
      await (
        await request.post('/api/tags', {
          headers,
          data: { id: root, name: 'Offline work', parentId: null, icon: null, color: 'blue' },
        })
      ).json(),
    ).toEqual({ txid: null, appliedTxid: expect.any(Number) });
    await expect
      .poll(() => linkedNoteState(fresh, noteId))
      .toMatchObject({
        color: 'blue',
        primaryTagId: null,
        secondaryTagIds: [other],
      });
  } finally {
    await device.close();
  }
});
