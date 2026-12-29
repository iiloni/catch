import { z } from 'zod';
import { expect, type Page, test } from './fixtures';
import {
  backToGallery,
  bearerToken,
  card,
  caretToEnd,
  createNote,
  longPress,
  noteAction,
  noteToolbar,
  openDeck,
  openGalleryPage,
  openNote,
  reloadApp,
  seedNotes,
  settledBox,
  signUp,
} from './helpers';
import { answerEverySecond } from './serverConnection';

test('notes are created, edited, and synced across tabs', async ({ page, context }) => {
  // Two copies of the app share the runner's CPU, and a second tab syncs through the first
  // tab's device database. Each hand-over takes about 2s on a fast machine and grows with load.
  const crossTab = { timeout: 15_000 };
  await signUp(page);
  await createNote(page, 'Groceries', 'Oat milk');

  const otherTab = await context.newPage();
  await otherTab.goto('/');
  await expect(card(otherTab, 'Groceries')).toContainText('Oat milk', crossTab);

  const dialog = await openNote(otherTab, 'Groceries');
  await caretToEnd(dialog.getByText('Oat milk'));
  await otherTab.keyboard.type(' and eggs');
  await expect(dialog.getByText('Synced', { exact: true })).toBeVisible(crossTab);
  await dialog.getByRole('button', { name: 'Close' }).click();

  await expect(card(page, 'Groceries')).toContainText('Oat milk and eggs', crossTab);
  await page.reload();
  await expect(card(page, 'Groceries')).toContainText('Oat milk and eggs', crossTab);
});

test('a reload shows an edit that two tabs were saving at the same time', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'The device database works the same in every layout.');
  test.setTimeout(120_000);
  const crossTab = { timeout: 20_000 };
  const shape = /\/api\/shapes\/notes\?/;
  // Tabs number their writes to the shared database, and a busy one learns of the other's
  // too late. Here neither hears of them at all.
  await context.addInitScript(() => {
    const post = BroadcastChannel.prototype.postMessage;
    BroadcastChannel.prototype.postMessage = function (message) {
      if (message?.payload?.type !== 'tx:committed') post.call(this, message);
    };
  });
  await answerEverySecond(context, shape);
  /** Holds a tab's reads of the notes until it is released. */
  async function hold(tab: Page) {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    await tab.route(shape, async (route) => {
      held = true;
      await released;
      await route.fallback();
    });
    await expect.poll(() => held, crossTab).toBe(true);
    return release;
  }
  function countReads(tab: Page) {
    let reads = 0;
    tab.on('response', (response) => {
      if (shape.test(response.url())) reads++;
    });
    return () => reads;
  }

  await signUp(page);
  await createNote(page, 'Groceries', 'Oat milk');
  const otherTab = await context.newPage();
  await otherTab.goto('/');
  await expect(card(otherTab, 'Groceries')).toContainText('Oat milk', crossTab);
  const dialog = await openNote(otherTab, 'Groceries');

  // The first tab saves its position a few times, so its numbers run ahead.
  const releaseOther = await hold(otherTab);
  const firstReads = countReads(page);
  await expect.poll(firstReads, crossTab).toBeGreaterThan(3);
  await hold(page);

  const accepted = otherTab.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.ok(),
    crossTab,
  );
  await dialog.getByText('Oat milk').click();
  await otherTab.keyboard.type(' and eggs');
  await accepted;

  // The other tab saves the edit under a number the first one took, then positions after it.
  const otherReads = countReads(otherTab);
  releaseOther();
  await expect.poll(otherReads, crossTab).toBeGreaterThan(firstReads() + 5);
  await otherTab.close();

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.reload();
  await expect(card(page, 'Groceries')).toContainText('and eggs', crossTab);
});

test('a note made elsewhere opens by its address just after an earlier start', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What a page knows of its notes as it starts does not depend on the layout.');
  test.slow();
  const shapes = (url: string) => new URL(url).pathname === '/api/shapes/notes';
  await signUp(page);
  // A start that goes on from the place the device saved, as the next one does.
  let resumed = '';
  await expect(async () => {
    const asked = page.waitForRequest((request) => shapes(request.url()), { timeout: 10_000 });
    await page.reload();
    const request = await asked;
    expect(new URL(request.url()).searchParams.get('offset')).toBe('0_inf');
    const answer = await request.response();
    expect(answer?.headers()).toHaveProperty('electric-up-to-date');
    resumed = request.url();
  }).toPass();

  const token = await page.evaluate(() => localStorage.getItem('catch-auth-token'));
  const id = crypto.randomUUID().replace(/^(.{14})./, '$17');
  const headers = { Authorization: `Bearer ${token}` };
  const made = await page.request.post('/api/notes', {
    headers,
    data: { id, content: [{ type: 'paragraph', content: 'From the phone' }] },
  });
  expect(made.ok()).toBe(true);
  // Asked for outside the page, so its cache has no part in this.
  await expect
    .poll(async () => (await page.request.get(resumed, { headers })).text())
    .toContain(id);

  await page.goto(`/?note=${id}`);
  const editor = page.getByRole('dialog', { name: 'Edit note' });
  await expect(editor.getByRole('textbox')).toContainText('From the phone', { timeout: 15_000 });
});

test('swiping the quick-note handle up expands after the release threshold', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'Checks the touch gesture.');
  await signUp(page);
  await page.getByRole('button', { name: 'New note' }).click();
  await expect(page.getByRole('textbox').and(page.locator('[contenteditable]'))).toBeFocused();
  await page.keyboard.type('Swipe to expand');

  const window = page.getByRole('region', { name: 'New note' });
  const handle = page.getByTestId('quick-note-handle');
  const touch = await page.context().newCDPSession(page);
  async function pullUp(distance: number, checkCap = false) {
    const box = await handle.boundingBox();
    if (!box) throw new Error('Missing quick-note handle');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y, id: 1 }],
    });
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y - distance, id: 1 }],
    });
    if (checkCap) {
      await expect
        .poll(async () => {
          const moved = await handle.boundingBox();
          return moved ? box.y - moved.y : 0;
        })
        .toBeGreaterThan(40);
      const moved = await handle.boundingBox();
      if (!moved) throw new Error('Missing dragged quick-note handle');
      expect(box.y - moved.y).toBeLessThanOrEqual(60);
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return box.y;
  }

  const restingY = await pullUp(50);
  await expect(window).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(async () => {
      const box = await handle.boundingBox();
      return box ? Math.abs(box.y - restingY) : Number.POSITIVE_INFINITY;
    })
    .toBeLessThan(2);

  await pullUp(240, true);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Swipe to expand');
  await expect(window).toBeHidden();
});

test('an empty quick note folds the gallery switcher away and creates nothing', async ({
  page,
}) => {
  await signUp(page);
  const switcher = page.getByRole('navigation', { name: 'Gallery pages' });
  await page.getByRole('link', { name: 'Gallery' }).click();
  await expect(switcher).toBeVisible();
  await page.getByRole('button', { name: 'New note' }).click();
  await expect(page.getByRole('region', { name: 'New note' })).toBeVisible();
  await expect(switcher).toBeHidden();
  await page.getByRole('button', { name: 'Close new note' }).click();
  await expect(page.getByRole('region', { name: 'New note' })).toBeHidden();
  await expect(switcher).toBeHidden();
  await expect(page.getByRole('article')).toHaveCount(0);
});

for (const keyboard of [0, 300]) {
  test(`a saved quick note lands as its card, with no empty window in between${keyboard ? ', while the keyboard closes' : ''}`, async ({
    page,
  }) => {
    await signUp(page);
    await seedNotes(page, ['Already here']);
    await page.getByRole('button', { name: 'New note' }).click();
    await expect(page.getByRole('textbox').and(page.locator('[contenteditable]'))).toBeFocused();
    await page.keyboard.type('Landing note');
    if (keyboard) {
      await page.evaluate(async (height) => {
        const { keyboardHeight } = await import('/src/lib/keyboard.ts');
        keyboardHeight.jump(height);
      }, keyboard);
    }
    // Every frame of the window's exit: what it shows, and where its card face is. A phone's
    // keyboard closes as the flight starts, and the window resting above it moves down.
    const frames = page.evaluate(async (keyboard) => {
      const { keyboardHeight } = await import('/src/lib/keyboard.ts');
      return new Promise<
        { face: number; handle: number; body: number; left: number; top: number }[]
      >((resolve) => {
        const samples: {
          face: number;
          handle: number;
          body: number;
          left: number;
          top: number;
        }[] = [];
        const opacity = (element: Element | null) =>
          element ? Number(getComputedStyle(element).opacity) : 0;
        const sample = () => {
          const popup = document.querySelector('section[aria-label="New note"]');
          if (!popup) {
            resolve(samples);
            return;
          }
          const face = popup.querySelector('[data-quick-note-face]');
          if (face && keyboardHeight.get() > 0) {
            keyboardHeight.set(Math.max(0, keyboardHeight.get() - keyboard / 12));
          }
          const box = face?.getBoundingClientRect();
          samples.push({
            face: opacity(face),
            handle: opacity(popup.querySelector('[data-testid="quick-note-handle"]')),
            body: opacity(popup.querySelector('[data-quick-note-body]')),
            left: box?.left ?? Number.NaN,
            top: box?.top ?? Number.NaN,
          });
          requestAnimationFrame(sample);
        };
        sample();
      });
    }, keyboard);
    await page.getByRole('button', { name: 'Save note' }).click();
    const samples = await frames;
    const landed = samples.at(-1);
    if (!landed) throw new Error('The quick-note window was never sampled');
    expect(landed).toMatchObject({ face: 1, handle: 0, body: 0 });
    // The window is never left blank: its own contents or the card's face are always showing.
    for (const sample of samples) expect(Math.max(sample.body, sample.face)).toBeGreaterThan(0);

    const box = await card(page, 'Landing note').boundingBox();
    if (!box) throw new Error('Missing the saved note card');
    expect(Math.abs(landed.left - box.x)).toBeLessThan(1);
    expect(Math.abs(landed.top - box.y)).toBeLessThan(1);
  });
}

test('a quick note can go straight to the deck', async ({ page }) => {
  await signUp(page);
  await page.getByRole('button', { name: 'New note' }).click();
  await expect(page.getByRole('textbox').and(page.locator('[contenteditable]'))).toBeFocused();
  await page.keyboard.type('Refactor sync');
  await page.getByRole('button', { name: 'Save to Gallery' }).click();
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(card(page, 'Refactor sync')).toBeHidden();
  await page.getByRole('link', { name: 'Deck' }).click();
  await expect(card(page, 'Refactor sync')).toBeVisible();
});

test('the quick note formats text without leaving the editor', async ({ page }) => {
  await signUp(page);
  await page.getByRole('button', { name: 'New note' }).click();
  const editor = page.getByRole('textbox').and(page.locator('[contenteditable]'));
  await expect(editor).toBeFocused();
  await page.keyboard.type('Plan');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Checklist', exact: true }).click();
  await page.getByRole('button', { name: 'Bold' }).click();
  await expect(editor).toBeFocused();
  await page.keyboard.type('Book flights');
  await expect(editor.locator('[data-content-type="checkListItem"] strong')).toHaveText(
    'Book flights',
  );
  await expect(page.getByRole('button', { name: 'Checklist', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('holding a formatting button on Android shows its label', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Requires a touch pointer.');
  await signUp(page);
  await page.getByRole('button', { name: 'New note' }).click();
  const bold = page.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', {
    name: 'Bold',
  });
  await expect(bold).toBeEnabled();
  const box = await bold.boundingBox();
  if (!box) throw new Error('Missing formatting button layout');
  const touch = await page.context().newCDPSession(page);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ ...point, id: 1 }],
  });
  await expect(page.getByRole('tooltip')).toHaveText('Bold');
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.getByRole('tooltip')).toBeHidden();
  await expect(bold).toHaveAttribute('aria-pressed', 'false');
});

test('the editor dock keeps held labels above its edge', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Checks the touch toolbar layout.');
  await signUp(page);
  await seedNotes(page, [{ title: 'Groceries', body: 'Oat milk' }]);
  await openNote(page, 'Groceries');
  // Chromium emulation has no on-screen keyboard; report its height as Android does.
  await page.evaluate(async () => {
    const { keyboardHeight } = await import('/src/lib/keyboard.ts');
    keyboardHeight.jump(320);
  });
  const dock = page.locator('[data-dock] .glass').first();
  const bar = page.getByRole('toolbar', { name: 'Formatting' });
  const bold = bar.getByRole('button', { name: 'Bold' });
  await expect(bold).toBeVisible();
  const dockBox = await dock.boundingBox();
  const firstBox = await bar.getByRole('button').first().boundingBox();
  // The row scrolls on a phone, so its last tool is measured at the end of the row.
  await bar.evaluate((row) => row.scrollTo({ left: row.scrollWidth, behavior: 'instant' }));
  const lastBox = await bar.getByRole('button').last().boundingBox();
  await bar.evaluate((row) => row.scrollTo({ left: 0, behavior: 'instant' }));
  const boldBox = await bold.boundingBox();
  if (!dockBox || !firstBox || !lastBox || !boldBox) throw new Error('Missing dock layout');
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing viewport');
  expect(dockBox.x).toBeLessThan(6);
  expect(viewport.width - dockBox.x - dockBox.width).toBeLessThan(6);
  expect(firstBox.x + firstBox.width / 2 - dockBox.x).toBeGreaterThan(24);
  expect(dockBox.x + dockBox.width - lastBox.x - lastBox.width / 2).toBeGreaterThan(24);

  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: boldBox.x + boldBox.width / 2, y: boldBox.y + boldBox.height / 2, id: 1 }],
  });
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toHaveText('Bold');
  const tipBox = await tooltip.boundingBox();
  if (!tipBox) throw new Error('Missing tooltip layout');
  expect(tipBox.y + tipBox.height).toBeLessThanOrEqual(dockBox.y);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
});

test('the formatting dock follows the iOS visual viewport while editing', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(!isMobile, 'Checks the touch keyboard layout.');
  // Chromium cannot open an iOS keyboard. Exercise Safari's API path and viewport geometry.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'virtualKeyboard', { value: undefined, configurable: true });
    Object.defineProperty(window, 'visualViewport', {
      value: Object.assign(new EventTarget(), { height: innerHeight, offsetTop: 0, scale: 1 }),
      configurable: true,
    });
  });
  await signUp(page);
  await seedNotes(page, [{ title: 'iOS toolbar', body: 'Keyboard stays open' }]);
  const dialog = await openNote(page, 'iOS toolbar');
  const editor = dialog.getByRole('textbox');
  await editor.click();
  await expect(editor).toBeFocused();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { value: innerHeight - 320, configurable: true });
    viewport.dispatchEvent(new Event('resize'));
  });

  const bar = page.getByRole('toolbar', { name: 'Formatting' });
  const bold = bar.getByRole('button', { name: 'Bold' });
  await expect(bold).toBeVisible();
  const expectAboveKeyboard = async () => {
    await expect
      .poll(() =>
        bar.evaluate((element) => {
          const viewport = window.visualViewport!;
          return viewport.height + viewport.offsetTop - element.getBoundingClientRect().bottom;
        }),
      )
      .toBeGreaterThanOrEqual(4);
  };
  await expectAboveKeyboard();
  await bold.click();
  await expect(editor).toBeFocused();
  await page.keyboard.type(' formatted');
  await expect(editor.locator('strong')).toContainText('formatted');

  // Safari can pan its visual viewport to bring the caret into view without resizing it.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'offsetTop', { value: 60, configurable: true });
    viewport.dispatchEvent(new Event('scroll'));
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--keyboard')))
    .toBe('260px');
  await expectAboveKeyboard();
  await expect(editor).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('ios-formatting-keyboard.png') });

  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, {
      height: { value: innerHeight, configurable: true },
      offsetTop: { value: 0, configurable: true },
    });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect(bar).toBeHidden();
  await expect(noteToolbar(page)).toBeVisible();
});

test('tapping blank space below a short note focuses its last block', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'Checks the touch editing surface.');
  await signUp(page);
  await seedNotes(page, [{ title: 'Groceries', body: 'Oat milk' }]);
  const dialog = await openNote(page, 'Groceries');
  const lastBlock = dialog.locator('[data-content-type="paragraph"]').last();
  const box = await lastBlock.boundingBox();
  if (!box) throw new Error('Missing last block layout');
  await page.touchscreen.tap(box.x + 40, box.y + box.height + 100);
  await expect(dialog.locator('[contenteditable]')).toBeFocused();
  await page.keyboard.type('!');
  await expect(lastBlock).toContainText('Oat milk!');
});

test('search finds notes by any word, including archived ones', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, [
    { title: 'Groceries', body: 'Oat milk' },
    { title: 'Old receipts', body: 'Milk crate' },
  ]);
  await noteAction(page, 'Old receipts', 'Archive');

  await page.getByRole('link', { name: 'Search' }).click();
  // Focused within the tap, so a phone raises its keyboard straight away.
  await expect(page.getByRole('textbox', { name: 'Search notes' })).toBeFocused();
  await page.getByRole('textbox', { name: 'Search notes' }).click();
  await expect(page).toHaveURL(/\/search$/);
  await page.getByRole('textbox', { name: 'Search notes' }).fill('milk');
  const results = page.getByRole('region', { name: 'Results' });
  await expect(results.getByRole('article')).toHaveCount(2);
  await expect(results.getByText('Archived')).toBeVisible();

  await page.getByRole('textbox', { name: 'Search notes' }).fill('oat milk');
  await expect(results.getByRole('article')).toHaveCount(1);
  await page.getByRole('button', { name: 'Close search' }).click();
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
});

test('users only see and change their own notes', { tag: '@api' }, async ({
  playwright,
  baseURL,
  extraHTTPHeaders,
}) => {
  // A context each, so neither account's session cookie rides along with the other's token.
  async function account() {
    const context = await playwright.request.newContext({ baseURL, extraHTTPHeaders });
    const response = await context.post('/api/auth/sign-up/email', {
      headers: { Origin: 'https://localhost' },
      data: {
        email: `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
        name: '',
        password: 'password123',
      },
    });
    expect(response.ok()).toBeTruthy();
    const token = bearerToken(response);
    const headers = { Authorization: `Bearer ${token}` };
    /** The ids of the notes this account's shape syncs. */
    async function noteIds() {
      const shape = await context.get('/api/shapes/notes?offset=-1', { headers });
      expect(shape.ok()).toBeTruthy();
      const rows = z.array(z.object({ value: z.object({ id: z.string() }).optional() }));
      return rows.parse(await shape.json()).flatMap((row) => (row.value ? [row.value.id] : []));
    }
    return { context, headers, noteIds };
  }
  const alice = await account();
  const bob = await account();
  const id = crypto.randomUUID().replace(/^(.{14})./, '$17');
  const created = await alice.context.post('/api/notes', {
    headers: alice.headers,
    data: { id, content: [{ type: 'paragraph', content: 'Alice secret' }] },
  });
  expect(created.status()).toBe(201);

  expect(await alice.noteIds()).toEqual([id]);
  expect(await bob.noteIds()).toEqual([]);
  const edit = await bob.context.patch(`/api/notes/${id}`, {
    headers: bob.headers,
    data: { isArchived: true },
  });
  expect(edit.status()).toBe(404);
  // Deleting answers as a replayed write would, and removes nothing.
  const removal = await bob.context.delete(`/api/notes/${id}`, { headers: bob.headers });
  expect(await removal.json()).toEqual({ txid: null });
  expect(await alice.noteIds()).toEqual([id]);
  await alice.context.dispose();
  await bob.context.dispose();
});

test('trash with undo, restore, and delete forever', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, ['Dentist']);

  await noteAction(page, 'Dentist', 'Move to trash');
  await expect(card(page, 'Dentist')).toBeHidden();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(card(page, 'Dentist')).toBeVisible();

  await noteAction(page, 'Dentist', 'Move to trash');
  await openGalleryPage(page, 'Trash');
  await noteAction(page, 'Dentist', 'Restore');
  await expect(card(page, 'Dentist')).toBeHidden();
  await backToGallery(page);
  await expect(card(page, 'Dentist')).toBeVisible();

  await noteAction(page, 'Dentist', 'Move to trash');
  await openGalleryPage(page, 'Trash');
  await page.getByRole('button', { name: 'Empty trash' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Empty trash' }).click();
  await expect(page.getByText('No notes in the trash.')).toBeVisible();
});

test('toasts close from their button, or with a swipe by touch or mouse', async ({
  page,
  isMobile,
}) => {
  await signUp(page);
  await seedNotes(page, ['Dentist', 'Plumber']);
  const toast = page.locator('[data-sonner-toast]');
  // Well inside the four seconds after which a toast closes by itself.
  const dismissed = { timeout: 1000 };

  await noteAction(page, 'Dentist', 'Move to trash');
  await toast.getByRole('button', { name: 'Close toast' }).click();
  await expect(toast).toHaveCount(0, dismissed);

  await noteAction(page, 'Plumber', 'Move to trash');
  const message = toast.getByText('Moved to trash');
  // Toasts slide in; measure where this one settles.
  await message.hover({ trial: true });
  const bounds = await message.boundingBox();
  if (!bounds) throw new Error('Missing toast');
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  if (isMobile) {
    // The header is not pills at the top of the page, so the toast sits in its row.
    const header = await page.locator('[data-page-header]').boundingBox();
    if (!header) throw new Error('Missing header');
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(header.y + header.height);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const dy of [10, 30, 60]) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y - dy }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 80, y, { steps: 5 });
    await page.mouse.up();
  }
  await expect(toast).toHaveCount(0, dismissed);
});

test('a toast sits below the header once it is pills', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Wide headers leave their middle free, so toasts never move');
  await signUp(page);
  await seedNotes(
    page,
    Array.from({ length: 30 }, (_, index) => `Note ${index + 1}`),
  );
  await page.evaluate(() => window.scrollTo({ top: 200, behavior: 'instant' }));
  await expect(page.getByRole('button', { name: 'Scroll to top' })).toBeEnabled();

  await noteAction(page, 'Note 20', 'Move to trash');
  const message = page.locator('[data-sonner-toast]').getByText('Moved to trash');
  await message.hover({ trial: true });
  const bounds = await message.boundingBox();
  const header = await page.locator('[data-page-header]').boundingBox();
  if (!bounds || !header) throw new Error('Missing toast or header');
  expect(bounds.y).toBeGreaterThanOrEqual(header.y + header.height);
});

test('archive from the note header, undo restoring the pin, and unarchive', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, ['Old receipts']);

  // Pin and archive sit in the header; the dock holds the actions that grow a panel out of it.
  const opened = await openNote(page, 'Old receipts');
  const toolbar = noteToolbar(page);
  await expect(toolbar.getByRole('button')).toHaveCount(5);
  await expect(toolbar.getByRole('button').nth(1)).toHaveAccessibleName('Tags');
  await expect(toolbar.getByRole('button').nth(2)).toHaveAccessibleName('Attach files');
  await expect(toolbar.getByRole('button').nth(4)).toHaveAccessibleName('Reminder');
  await expect(toolbar.getByRole('button').last()).toHaveAccessibleName('Reminder');
  await opened.getByRole('button', { name: 'Pin', exact: true }).click();
  await opened.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(opened).toBeHidden();
  await expect(card(page, 'Old receipts')).toBeHidden();
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Note archived' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(card(page, 'Old receipts')).toBeVisible();
  await page.reload();
  const restored = await openNote(page, 'Old receipts');
  await expect(restored.getByRole('button', { name: 'Unpin' })).toBeVisible();
  await restored.getByRole('button', { name: 'Close' }).click();
  await expect(page).not.toHaveURL(/note=/);

  // Reopened while it is still closing, the editor has to close again.
  const reopened = await noteAction(page, 'Old receipts', 'Archive');
  await expect(reopened).toBeHidden();
  await expect(card(page, 'Old receipts')).toBeHidden();
  await openGalleryPage(page, 'Archive');
  const dialog = await openNote(page, 'Old receipts');
  await dialog.getByRole('button', { name: 'Unarchive', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await backToGallery(page);
  await expect(card(page, 'Old receipts')).toBeVisible();
});

test('a sideways touch archives a gallery card', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Gallery swipe is a touch gesture.');
  await signUp(page);
  await seedNotes(page, ['Swipe me']);

  const bounds = await card(page, 'Swipe me').boundingBox();
  if (!bounds) throw new Error('Missing gallery card');
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  const surface = page.locator('[data-swipe-archive]').filter({ has: card(page, 'Swipe me') });
  const cue = surface.locator('[data-swipe-archive-cue]');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y }],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: x + 40, y }],
  });
  await expect(cue).toHaveCSS('opacity', '0');
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: x + 200, y }],
  });
  await expect(cue).toHaveCSS('opacity', '1');
  await expect
    .poll(async () => (await card(page, 'Swipe me').boundingBox())?.x ?? 0)
    .toBeGreaterThan(bounds.x + 75);
  const dragged = await card(page, 'Swipe me').boundingBox();
  if (!dragged) throw new Error('Missing dragged card');
  expect(dragged.x - bounds.x).toBeLessThanOrEqual(100);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: x + 40, y }],
  });
  await expect(cue).toHaveCSS('opacity', '0');
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: x + 200, y }],
  });
  await expect(cue).toHaveCSS('opacity', '1');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await expect(card(page, 'Swipe me')).toBeHidden();
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Note archived' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(card(page, 'Swipe me')).toBeVisible();
  await openGalleryPage(page, 'Archive');
  await expect(card(page, 'Swipe me')).toBeHidden();
});

for (const direction of [-1, 1]) {
  for (const reducedMotion of [false, true]) {
    test(`archive confirmation reuses the ${direction === 1 ? 'left' : 'right'} cue icon${reducedMotion ? ' with reduced motion' : ''}`, async ({
      page,
      isMobile,
      browserName,
    }, testInfo) => {
      test.skip(
        !isMobile && browserName !== 'firefox',
        'Touch layout and Firefox rendering coverage.',
      );
      await page.emulateMedia({
        reducedMotion: reducedMotion ? 'reduce' : 'no-preference',
        colorScheme: direction === 1 ? 'light' : 'dark',
      });
      // Motion keeps the requestAnimationFrame it finds when the app loads. Installed later,
      // the fake clock would only move its animations on the browser's next real frame,
      // which can paint after a measurement; installed first, `runFor` paints each frame.
      await page.clock.install();
      await signUp(page);
      // Cover both a closing masonry gap and the last card yielding to the empty state.
      const peerTitles =
        direction === 1 ? ['Remaining one', 'Remaining two', 'Remaining three'] : [];
      await seedNotes(page, [
        ...peerTitles,
        {
          title: 'Archive confirmation',
          body: 'Keep the confirmation centered on a tall note. '.repeat(12),
        },
      ]);
      const noteCard = card(page, 'Archive confirmation');
      const bounds = await settledBox(noteCard);
      const peerBounds = await Promise.all(
        peerTitles.map((title) => settledBox(card(page, title))),
      );
      const noteId = await noteCard.getAttribute('data-note-card');
      // Exiting cards are inert, so role locators intentionally stop finding them.
      const surface = page.locator(`[data-note-cell="${noteId}"] [data-swipe-archive]`);
      const icon = surface.locator('[data-swipe-archive-icon]');
      const originalIcon = await icon.elementHandle();
      await expect(icon.locator('svg')).toHaveCount(1);

      await page.clock.pauseAt(new Date(Date.now() + 1000));
      // Firefox has no CDP touch input. Drive the touch pointer handlers directly here;
      // the preceding test covers the browser's native touch recognition in Chromium.
      await surface.evaluate((element, dx) => {
        const pointer = { bubbles: true, pointerId: 1, pointerType: 'touch', clientY: 50 };
        const capture = element.setPointerCapture;
        element.setPointerCapture = () => {};
        element.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, clientX: 100 }));
        element.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: 100 + dx }));
        element.setPointerCapture = capture;
      }, direction * 80);
      await page.clock.runFor(160);
      const edge = await icon.boundingBox();
      if (!edge) throw new Error('Missing swipe icon');
      expect(edge.x + edge.width / 2).toBeCloseTo(
        direction === 1 ? bounds.x + 30 : bounds.x + bounds.width - 30,
        0,
      );
      await testInfo.attach('swipe-cue', {
        body: await page.screenshot({ clip: bounds, path: testInfo.outputPath('swipe-cue.png') }),
        contentType: 'image/png',
      });
      await surface.dispatchEvent('pointerup', {
        pointerId: 1,
        pointerType: 'touch',
        clientX: 100 + direction * 80,
        clientY: 50,
      });
      await page.clock.runFor(reducedMotion ? 32 : 300);
      expect(await icon.evaluate((element, original) => element === original, originalIcon)).toBe(
        true,
      );
      const centered = await icon.boundingBox();
      if (!centered) throw new Error('Missing confirmation icon');
      expect(centered.x + centered.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0);
      expect(centered.y + centered.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
      await testInfo.attach('archive-confirmation', {
        body: await page.screenshot({
          clip: bounds,
          path: testInfo.outputPath('archive-confirmation.png'),
        }),
        contentType: 'image/png',
      });
      if (!reducedMotion) {
        await page.clock.runFor(80);
        await expect(surface).toHaveAttribute('inert', '');
        await page.clock.runFor(80);
        // The archive has committed and the grid is moving, but its confirmation remains.
        const opacity = await surface.evaluate((element) =>
          Number(getComputedStyle(element).opacity),
        );
        expect(opacity).toBeGreaterThan(0);
        expect(opacity).toBeLessThan(1);
        const fading = await icon.boundingBox();
        if (!fading) throw new Error('Missing fading confirmation');
        expect(fading.x + fading.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0);
        expect(fading.y + fading.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
        if (peerTitles.length) {
          const moving = await Promise.all(
            peerTitles.map((title) => card(page, title).boundingBox()),
          );
          expect(
            moving.some(
              (box, index) =>
                box && (box.x !== peerBounds[index]?.x || box.y !== peerBounds[index]?.y),
            ),
          ).toBe(true);
        } else {
          await expect(page.getByText('Catch your first note', { exact: true })).toBeVisible();
        }
        await testInfo.attach('confirmation-during-grid-reflow', {
          body: await page.screenshot({
            path: testInfo.outputPath('confirmation-during-grid-reflow.png'),
          }),
          contentType: 'image/png',
        });
        if (peerTitles.length) {
          // An immediate Undo revives the fading card rather than leaving its face offscreen.
          await page
            .locator('[data-sonner-toast]')
            .getByRole('button', { name: 'Undo' })
            .evaluate((button) => button.click());
          await page.clock.runFor(32);
          await expect(surface).not.toHaveAttribute('inert', '');
          expect(
            await icon.evaluate((element, original) => element === original, originalIcon),
          ).toBe(true);
          await page.clock.runFor(400);
          const restored = await noteCard.boundingBox();
          expect(restored?.x).toBeCloseTo(bounds.x, 0);
          await page.clock.resume();
          await noteCard.getByRole('button', { name: 'Open note' }).click();
          await expect(page.getByRole('dialog')).toBeVisible();
          return;
        }
      }
      await page.clock.runFor(400);
      await expect(noteCard).toBeHidden();
      await expect(
        page.locator('[data-sonner-toast]').filter({ hasText: 'Note archived' }),
      ).toBeVisible();
      await page.clock.resume();
    });
  }
}

test('swiping the open note down or up closes it', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'The editor swipe is a touch gesture.');
  await signUp(page);
  await seedNotes(page, ['Swipe to close']);
  const cdp = await page.context().newCDPSession(page);

  for (const direction of [1, -1]) {
    const dialog = await openNote(page, 'Swipe to close');
    const scroll = dialog.locator('[data-note-scroll]');
    await scroll.evaluate((element, toward) => {
      element.scrollTop = toward > 0 ? 0 : element.scrollHeight;
    }, direction);
    const bounds = await scroll.boundingBox();
    if (!bounds) throw new Error('Missing note scroll area');
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y + direction * 300 }],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(dialog).toBeHidden();
  }
});

test('opening and closing a note leaves the page where it was scrolled', async ({ page }) => {
  // Short enough that a few notes scroll, and narrow enough for the full-screen editor.
  await page.setViewportSize({ width: 400, height: 360 });
  await signUp(page);
  const body = 'Wraps over a few lines of a narrow card to make it tall';
  await seedNotes(
    page,
    ['Last', 'Third', 'Second', 'First'].map((title) => ({ title, body })),
  );
  await expect(card(page, 'First')).toBeVisible();

  // Entry motion changes the card's bounds; establish the scroll baseline after it lands.
  await settledBox(card(page, 'Last'));
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await card(page, 'Last').scrollIntoViewIfNeeded();
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);

  const dialog = await openNote(page, 'Last');
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  await page.goBack();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
});

test('color and pin', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, ['First', 'Second']);

  const dialog = await openNote(page, 'First');
  // The palette grows out of the dock rather than opening a popup.
  await noteToolbar(page).getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Teal' }).click();
  await dialog.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Unpin' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await expect(card(page, 'First')).toHaveAttribute('data-note-color', 'teal');
  // Pinned notes come first, ahead of the newer note.
  await expect(page.getByRole('article').first()).toContainText('First');
});

test('deck board moves notes between columns and back to the gallery', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Board drag uses a mouse; touch dragging is covered manually.');
  await signUp(page);
  await seedNotes(page, ['Ship it'], 'new');

  await openDeck(page);
  const newColumn = page.getByRole('region', { name: 'New column' });
  const holdColumn = page.getByRole('region', { name: 'On hold column' });
  await expect(newColumn.getByText('Ship it')).toBeVisible();

  async function drag(from: typeof newColumn, to: typeof newColumn) {
    const source = await from.getByRole('article').first().boundingBox();
    if (!source) throw new Error('Missing layout');
    await page.mouse.move(source.x + source.width / 2, source.y + 20);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 20, source.y + 40, { steps: 5 });
    // The "Send to gallery" target only appears once a drag starts.
    await expect(to).toBeVisible();
    const target = await to.boundingBox();
    if (!target) throw new Error('Missing layout');
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {
      steps: 15,
    });
    await page.mouse.up();
    // The gallery target leaves when the drag ends; wait for that before the next drag.
    await expect(page.getByRole('region', { name: 'Send to gallery' })).toBeHidden();
  }

  await boardCell(page, 'Ship it').hover();
  await boardCell(page, 'Ship it').getByRole('button', { name: 'Select note' }).click();
  await expect(page.getByLabel('1 selected')).toBeVisible();
  await drag(newColumn, holdColumn);
  await expect(holdColumn.getByText('Ship it')).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toBeHidden();

  await boardCell(page, 'Ship it').hover();
  await boardCell(page, 'Ship it').getByRole('button', { name: 'Select note' }).click();
  await expect(page.getByLabel('1 selected')).toBeVisible();
  await drag(holdColumn, page.getByRole('region', { name: 'Send to gallery' }));
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toBeHidden();
  await expect(newColumn.getByText('Drop notes here')).toBeVisible();
  await page.getByRole('link', { name: 'Gallery' }).click();
  await expect(card(page, 'Ship it')).toBeVisible();
});

test('deck drag reorders within a column and places notes in another', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Board drag uses a mouse; touch dragging is covered manually.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three'], 'new');
  await openDeck(page);
  const newColumn = page.getByRole('region', { name: 'New column' });
  const progressColumn = page.getByRole('region', { name: 'In progress column' });
  const order = async (column: typeof newColumn) =>
    column.getByRole('article').getByRole('heading').allTextContents();
  await expect.poll(() => order(newColumn)).toEqual(['Three', 'Two', 'One']);

  async function dragAbove(title: string, destination: typeof newColumn, above?: string) {
    const source = await newColumn.getByRole('article').filter({ hasText: title }).boundingBox();
    if (!source) throw new Error('Missing source card');
    await page.mouse.move(source.x + source.width / 2, source.y + 20);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 20, source.y + 40, { steps: 5 });
    await expect.poll(() => page.getByRole('article').filter({ hasText: title }).count()).toBe(2);
    const overlay = await page.getByRole('article').filter({ hasText: title }).last().boundingBox();
    if (!overlay) throw new Error('Missing dragged card');
    expect(Math.abs(overlay.width - source.width)).toBeLessThan(1);
    expect(Math.abs(overlay.height - source.height)).toBeLessThan(1);
    const held = page.getByRole('article').filter({ hasText: title }).last();
    const actionsOpacity = () =>
      held
        .getByRole('button', { name: 'Move note' })
        .evaluate(
          (button) => getComputedStyle(button.parentElement?.parentElement as HTMLElement).opacity,
        );
    await expect.poll(actionsOpacity).toBe('1');
    expect(
      await held
        .getByRole('button', { name: 'Pin' })
        .evaluate((button) => getComputedStyle(button).opacity),
    ).toBe('1');
    const box = above
      ? await destination.getByRole('article').filter({ hasText: above }).boundingBox()
      : await destination.boundingBox();
    if (!box) throw new Error('Missing destination');
    await page.mouse.move(box.x + box.width / 2, box.y + (above ? 8 : 80), { steps: 15 });
    const heldShadow = await held.evaluate((article) => getComputedStyle(article).boxShadow);
    await expect
      .poll(() =>
        newColumn
          .locator('[data-board-card] article')
          .filter({ hasText: title })
          .evaluate((article) => getComputedStyle(article).boxShadow),
      )
      .toBe(heldShadow);
    await page.mouse.up();
    const placed = page.locator('[data-board-card] article').filter({ hasText: title });
    await expect
      .poll(() =>
        placed
          .getByRole('button', { name: 'Move note' })
          .evaluate(
            (button) =>
              getComputedStyle(button.parentElement?.parentElement as HTMLElement).opacity,
          ),
      )
      .toBe('1');
    await expect
      .poll(() => placed.evaluate((article) => getComputedStyle(article).boxShadow))
      .toBe(heldShadow);
    await expect(page.getByRole('region', { name: 'Send to gallery' })).toBeHidden();
  }

  await dragAbove('One', newColumn, 'Three');
  await expect.poll(() => order(newColumn)).toEqual(['One', 'Three', 'Two']);
  await dragAbove('Two', progressColumn);
  await expect.poll(() => order(progressColumn)).toEqual(['Two']);
  await dragAbove('One', progressColumn, 'Two');
  await expect.poll(() => order(progressColumn)).toEqual(['One', 'Two']);
  await reloadApp(page);
  await expect.poll(() => order(newColumn)).toEqual(['Three']);
  await expect.poll(() => order(progressColumn)).toEqual(['One', 'Two']);
});

test('pinned deck notes lead their column and unpinning restores their position', async ({
  page,
}) => {
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three'], 'new');
  await openDeck(page);
  const column = page.getByRole('region', { name: 'New column' });
  const order = () => column.getByRole('article').getByRole('heading').allTextContents();
  await expect.poll(order).toEqual(['Three', 'Two', 'One']);

  const dialog = await noteAction(page, 'One', 'Pin');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(order).toEqual(['One', 'Three', 'Two']);
  await reloadApp(page);
  await expect.poll(order).toEqual(['One', 'Three', 'Two']);

  const unpin = await noteAction(page, 'One', 'Unpin');
  await unpin.getByRole('button', { name: 'Close' }).click();
  await expect.poll(order).toEqual(['Three', 'Two', 'One']);
});

test('deck drags keep pinned notes first within and across columns, including mixed stacks', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Mouse drags; pin ordering and touch reordering have separate coverage.');
  await signUp(page);
  await seedNotes(page, ['Pin one', 'Plain one', 'Pin two', 'Plain two'], 'new');
  await seedNotes(page, ['Dest pin', 'Dest plain'], 'in_progress');
  await openDeck(page);
  for (const title of ['Pin one', 'Pin two', 'Dest pin']) {
    await boardCell(page, title).hover();
    await boardCell(page, title).getByRole('button', { name: 'Pin', exact: true }).click();
  }
  const column = page.getByRole('region', { name: 'New column' });
  const destination = page.getByRole('region', { name: 'In progress column' });
  const order = (region: typeof column) =>
    region.locator('[data-board-card]:visible article').getByRole('heading').allTextContents();
  await expect.poll(() => order(column)).toEqual(['Pin two', 'Pin one', 'Plain two', 'Plain one']);
  await expect.poll(() => order(destination)).toEqual(['Dest pin', 'Dest plain']);

  async function drag(title: string, to: typeof column, above?: string) {
    const source = await settledBox(boardCell(page, title));
    await page.mouse.move(source.x + source.width / 2, source.y + 20);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 20, source.y + 40, { steps: 5 });
    await expect(page.getByRole('region', { name: 'Cancel move' })).toBeVisible();
    const box = await settledBox(
      above
        ? to.getByRole('article').filter({ hasText: above })
        : to.locator('[data-board-card]').last(),
    );
    await page.mouse.move(box.x + box.width / 2, above ? box.y + 8 : box.y + box.height - 10, {
      steps: 15,
    });
    await page.mouse.up();
    await expect(page.getByRole('region', { name: 'Cancel move' })).toBeHidden();
  }

  await drag('Pin one', column, 'Pin two');
  await expect.poll(() => order(column)).toEqual(['Pin one', 'Pin two', 'Plain two', 'Plain one']);
  // Dropping an unpinned note over a pin clamps it to the start of the unpinned group.
  await drag('Plain one', column, 'Pin one');
  await expect.poll(() => order(column)).toEqual(['Pin one', 'Pin two', 'Plain one', 'Plain two']);
  // Dropping a pin at the bottom still places it above every unpinned destination note.
  await drag('Pin two', destination);
  await expect.poll(() => order(destination)).toEqual(['Dest pin', 'Pin two', 'Dest plain']);

  for (const title of ['Pin one', 'Plain two']) {
    await boardCell(page, title).hover();
    await boardCell(page, title).getByRole('button', { name: 'Select note' }).click();
  }
  await drag('Plain two', destination, 'Dest pin');
  await expect.poll(() => order(column)).toEqual(['Plain one']);
  await expect
    .poll(() => order(destination))
    .toEqual(['Dest pin', 'Pin two', 'Pin one', 'Plain two', 'Dest plain']);
  await reloadApp(page);
  await expect
    .poll(() => order(destination))
    .toEqual(['Dest pin', 'Pin two', 'Pin one', 'Plain two', 'Dest plain']);
});

test('a long press reorders deck notes on touch', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Long press is a touch gesture.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three'], 'new');
  await openDeck(page);
  const column = page.getByRole('region', { name: 'New column' });
  const order = () => column.getByRole('article').getByRole('heading').allTextContents();
  await expect.poll(order).toEqual(['Three', 'Two', 'One']);
  const source = await column.getByRole('article').filter({ hasText: 'One' }).boundingBox();
  const destination = await column.getByRole('article').filter({ hasText: 'Three' }).boundingBox();
  if (!source || !destination) throw new Error('Missing cards');
  const from = { x: source.x + source.width / 2, y: source.y + 20 };
  const to = { x: destination.x + destination.width / 2, y: destination.y + 8 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await page.waitForTimeout(400);
  await expect(page.getByLabel('1 selected')).toBeVisible();
  for (let step = 1; step <= 10; step++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: from.x + ((to.x - from.x) * step) / 10, y: from.y + ((to.y - from.y) * step) / 10 },
      ],
    });
  }
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toBeHidden();
  await page.waitForTimeout(100);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(order).toEqual(['One', 'Three', 'Two']);
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toBeHidden();
  await reloadApp(page);
  await expect.poll(order).toEqual(['One', 'Three', 'Two']);
});

test('holding a deck card above the drop targets scrolls a tall column', async ({
  page,
  isMobile,
}) => {
  await signUp(page);
  const body = 'Wraps over a few lines of a card so the column runs past the screen';
  const titles = Array.from({ length: 12 }, (_, index) => `Note ${index + 1}`);
  await seedNotes(
    page,
    titles.map((title) => ({ title, body })),
    'new',
  );
  await openDeck(page);
  const column = page.getByRole('region', { name: 'New column' });
  const order = () => column.getByRole('article').getByRole('heading').allTextContents();
  await expect.poll(order).toEqual(titles.toReversed());

  // Mouse on desktop; a long press and touch moves on a phone.
  const cdp = isMobile ? await page.context().newCDPSession(page) : null;
  let at = { x: 0, y: 0 };
  async function press(point: typeof at) {
    at = point;
    if (!cdp) {
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      return;
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await page.waitForTimeout(400);
  }
  async function moveTo(point: typeof at) {
    const from = at;
    at = point;
    for (let step = 1; step <= 10; step++) {
      const x = from.x + ((point.x - from.x) * step) / 10;
      const y = from.y + ((point.y - from.y) * step) / 10;
      if (cdp) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y }],
        });
      } else await page.mouse.move(x, y);
    }
  }
  async function release() {
    await page.waitForTimeout(100);
    if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    else await page.mouse.up();
    await expect(page.getByRole('region', { name: 'Cancel move' })).toBeHidden();
  }
  const scrollY = () => page.evaluate(() => window.scrollY);

  const source = await settledBox(column.getByRole('article').filter({ hasText: 'Note 12' }));
  await press({ x: source.x + source.width / 2, y: source.y + 20 });
  await moveTo({ x: at.x + 10, y: at.y + 30 });
  const cancel = page.getByRole('region', { name: 'Cancel move' });
  const gallery = page.getByRole('region', { name: 'Send to gallery' });
  const cancelBox = await settledBox(cancel);
  const galleryBox = await settledBox(gallery);
  // The targets share one row, Cancel first.
  expect(Math.abs(cancelBox.y - galleryBox.y)).toBeLessThan(1);
  expect(cancelBox.x).toBeLessThan(galleryBox.x);

  // Passing the band on the way may scroll a little; resting on a target does not.
  await moveTo({ x: cancelBox.x + cancelBox.width / 2, y: cancelBox.y + cancelBox.height / 2 });
  const resting = await scrollY();
  await page.waitForTimeout(300);
  expect(await scrollY()).toBe(resting);
  await release();
  await expect.poll(order).toEqual(titles.toReversed());

  // Just above the targets, the page scrolls on down the column.
  const again = await settledBox(column.getByRole('article').filter({ hasText: 'Note 12' }));
  await press({ x: again.x + again.width / 2, y: again.y + 20 });
  await moveTo({ x: at.x, y: cancelBox.y - 24 });
  await expect.poll(scrollY).toBeGreaterThan(200);
  // The dock stays while a card is held, so the targets do not drop away from it.
  await expect(page.locator('[data-dock]')).toHaveAttribute('data-scroll-hidden', 'false');
  expect((await settledBox(cancel)).y).toBeCloseTo(cancelBox.y, 0);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing viewport');
  await moveTo({ x: at.x, y: viewport.height / 2 });
  const stopped = await scrollY();
  await page.waitForTimeout(300);
  expect(await scrollY()).toBe(stopped);
  await release();
  await expect.poll(async () => (await order()).indexOf('Note 12')).toBeGreaterThan(2);

  // With the dock scrolled away, the targets come down into its place.
  const dock = await settledBox(page.locator('[data-dock]'));
  // Scroll events arrive once a frame; let the one at the top land first, or both moves
  // coalesce into a single upward step from where the drag left the page.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(scrollY).toBe(0);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await page.evaluate(() => window.scrollBy(0, 300));
  await expect(page.locator('[data-dock]')).toHaveAttribute('data-scroll-hidden', 'true');
  const next = await settledBox(column.getByRole('article').filter({ hasText: 'Note 9' }));
  await press({ x: next.x + next.width / 2, y: next.y + 20 });
  await moveTo({ x: at.x + 10, y: at.y - 30 });
  const lowered = await settledBox(cancel);
  expect(lowered.y + lowered.height).toBeCloseTo(dock.y + dock.height, 0);
  await moveTo({ x: lowered.x + lowered.width / 2, y: lowered.y + lowered.height / 2 });
  await release();
});

/** Gallery card titles in reading order: top to bottom, then left to right. */
async function galleryOrder(page: Page) {
  const cards = await page.getByRole('article').all();
  const placed = await Promise.all(
    cards.map(async (element) => ({
      title: (await element.getByRole('heading').first().textContent()) ?? '',
      box: await element.boundingBox(),
    })),
  );
  return placed
    .sort((a, b) => (a.box?.y ?? 0) - (b.box?.y ?? 0) || (a.box?.x ?? 0) - (b.box?.x ?? 0))
    .map((entry) => entry.title);
}

async function centerOf(page: Page, title: string) {
  const box = await card(page, title).boundingBox();
  if (!box) throw new Error(`Missing card ${title}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('gallery notes are rearranged by dragging', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The touch version is below.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three']);
  // New notes go first.
  await expect.poll(() => galleryOrder(page)).toEqual(['Three', 'Two', 'One']);

  const from = await centerOf(page, 'One');
  const to = await centerOf(page, 'Three');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  // The other cards make room while the note is still held.
  await expect.poll(async () => (await centerOf(page, 'Three')).x).toBeGreaterThan(to.x + 50);
  await page.mouse.up();

  await expect.poll(() => galleryOrder(page)).toEqual(['One', 'Three', 'Two']);
  // Letting go does not open the note.
  await expect(page.getByRole('dialog')).toBeHidden();
  await reloadApp(page);
  await expect.poll(() => galleryOrder(page)).toEqual(['One', 'Three', 'Two']);
});

test('a long press picks up a gallery note to move it', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Long press is a touch gesture.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three']);
  await expect.poll(() => galleryOrder(page)).toEqual(['Three', 'Two', 'One']);

  const from = await centerOf(page, 'One');
  const to = await centerOf(page, 'Three');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await page.waitForTimeout(400);
  await expect(page.getByLabel('1 selected')).toBeVisible();
  for (let step = 1; step <= 10; step++) {
    const point = {
      x: from.x + ((to.x - from.x) * step) / 10,
      y: from.y + ((to.y - from.y) * step) / 10,
    };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
  }
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toBeHidden();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await expect.poll(() => galleryOrder(page)).toEqual(['One', 'Three', 'Two']);
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toBeHidden();
  await reloadApp(page);
  await expect.poll(() => galleryOrder(page)).toEqual(['One', 'Three', 'Two']);
});

/** A card's grid cell, which also holds the check that selects it. */
function cell(page: Page, title: string) {
  return page
    .locator('[data-note-cell]')
    .filter({ has: page.getByRole('heading', { name: title }) });
}

for (const view of ['Gallery', 'Deck'] as const) {
  test(`a long press drag in ${view} keeps a selection from an earlier press`, async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, 'Long press is a touch gesture.');
    await signUp(page);
    await seedNotes(page, ['One', 'Two'], view === 'Deck' ? 'new' : undefined);
    if (view === 'Deck') await openDeck(page);
    await longPress(page, card(page, 'One'));
    await expect(page.getByLabel('1 selected')).toBeVisible();
    const from = await centerOf(page, 'One');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    await page.waitForTimeout(400);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: from.x + 30, y: from.y }],
    });
    await expect(page.getByLabel('1 selected')).toBeVisible();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(page.getByLabel('1 selected')).toBeVisible();
    await expect(page.getByRole('dialog')).toBeHidden();
  });
}

/** Selects a note with the check that appears when hovering its card. */
async function hoverSelect(page: Page, title: string) {
  await cell(page, title).hover();
  await cell(page, title).getByRole('button', { name: 'Select note' }).click();
}

test('a long press starts selecting notes, and taps add more', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Long press is a touch gesture.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three']);

  const point = await centerOf(page, 'One');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.waitForTimeout(400);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  await expect(toolbar).toBeVisible();
  await expect(page.getByLabel('1 selected')).toBeVisible();
  // Letting go does not open the note.
  await expect(page.getByRole('dialog')).toBeHidden();

  const two = card(page, 'Two').getByRole('button', { name: 'Select note' });
  await two.tap();
  await expect(two).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('2 selected')).toBeVisible();

  await toolbar.getByRole('button', { name: 'Make a copy' }).tap();
  await expect(toolbar).toBeHidden();
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible();
  await expect(card(page, 'One')).toHaveCount(2);
  await expect(card(page, 'Two')).toHaveCount(2);
  await expect(card(page, 'Three')).toHaveCount(1);
});

test('a right click selects a note instead of opening a menu', async ({ page, isMobile }) => {
  test.skip(isMobile, 'A right click is a mouse gesture.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two']);

  await card(page, 'One').click({ button: 'right' });
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  await expect(toolbar).toBeVisible();
  await expect(page.getByLabel('1 selected')).toBeVisible();
  await expect(page.getByRole('dialog')).toBeHidden();

  await card(page, 'Two').click({ button: 'right' });
  await expect(page.getByLabel('2 selected')).toBeVisible();
  // It adds to the selection, and never takes a note back out of it.
  await card(page, 'One').click({ button: 'right' });
  await expect(page.getByLabel('2 selected')).toBeVisible();
});

test('search results are selected and archived together', async ({ page, isMobile }) => {
  await signUp(page);
  await seedNotes(page, ['Milk one', 'Milk two', 'Milk three']);

  await page.getByRole('link', { name: 'Search' }).click();
  await page.getByRole('textbox', { name: 'Search notes' }).fill('milk');
  const results = page.getByRole('region', { name: 'Results' });
  await expect(results.getByRole('article')).toHaveCount(3);
  const result = (title: string) => results.getByRole('article').filter({ hasText: title });

  if (isMobile) await longPress(page, result('Milk one'));
  else await result('Milk one').click({ button: 'right' });
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  await expect(toolbar).toBeVisible();
  await expect(page.getByLabel('1 selected')).toBeVisible();
  await expect(page.getByRole('dialog')).toBeHidden();

  // While selecting, a result is added to the selection instead of opened.
  const two = result('Milk two').getByRole('button', { name: 'Select note' });
  await two.click();
  await expect(two).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('2 selected')).toBeVisible();

  await toolbar.getByRole('button', { name: 'Archive' }).click();
  await expect(toolbar).toBeHidden();
  await expect(results.getByText('Archived')).toHaveCount(2);
  await expect(result('Milk three').getByRole('button', { name: 'Open note' })).toBeVisible();
});

test('selected notes move between the gallery and deck columns through a picker', async ({
  page,
  isMobile,
}, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 780 });
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three']);
  if (isMobile) {
    await longPress(page, card(page, 'One'));
    await card(page, 'Two').tap();
  } else {
    await hoverSelect(page, 'One');
    await hoverSelect(page, 'Two');
  }
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  const move = toolbar.getByRole('button', { name: 'Move', exact: true });
  await expect(page.getByLabel('2 selected')).toBeVisible();
  const closeBox = await settledBox(page.getByRole('button', { name: 'Clear selection' }));
  const toolbarBox = await settledBox(toolbar);
  expect(toolbarBox.x).toBeGreaterThan(closeBox.x + closeBox.width);
  await move.click();
  const picker = page.getByRole('group', { name: 'Move selected notes' });
  await expect(picker.getByRole('button', { name: 'Send to gallery' })).toHaveAttribute(
    'aria-current',
    'location',
  );
  const popup = page.locator('[data-slot="popover-content"]').filter({ has: picker });
  const box = await settledBox(popup);
  if (isMobile) {
    expect(box.x).toBeCloseTo(12, 0);
    expect(box.width).toBeCloseTo((page.viewportSize()?.width ?? 0) - 24, 0);
  }
  await testInfo.attach('selection-move-picker', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
  // Dismissing the picker keeps the selection; Escape closes the popup first.
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(page.getByLabel('2 selected')).toBeVisible();
  await expect(move).toBeFocused();
  await move.click();
  await picker.getByRole('button', { name: 'In progress', exact: true }).click();
  await expect(toolbar).toBeHidden();
  await expect(card(page, 'One')).toBeHidden();
  await expect(card(page, 'Two')).toBeHidden();
  await expect(card(page, 'Three')).toBeVisible();

  await openDeck(page);
  const progress = page.getByRole('region', { name: 'In progress column' });
  if (isMobile) await page.getByRole('tab', { name: 'In progress 2' }).click();
  await expect(progress.getByText('One', { exact: true })).toBeVisible();
  await expect(progress.getByText('Two', { exact: true })).toBeVisible();
  if (isMobile) {
    await longPress(page, boardCell(page, 'One'));
    await boardCell(page, 'Two').tap();
  } else {
    await boardCell(page, 'One').hover();
    await boardCell(page, 'One').getByRole('button', { name: 'Select note' }).click();
    await boardCell(page, 'Two').getByRole('button', { name: 'Select note' }).click();
  }
  await move.click();
  await expect(picker.getByRole('button', { name: 'In progress' })).toHaveAttribute(
    'aria-current',
    'location',
  );
  await picker.getByRole('button', { name: 'New Default' }).click();
  await expect(toolbar).toBeHidden();
  if (isMobile) await page.getByRole('tab', { name: 'New 2' }).click();
  const newColumn = page.getByRole('region', { name: 'New column' });
  await expect(newColumn.getByText('One', { exact: true })).toBeVisible();
  await expect(newColumn.getByText('Two', { exact: true })).toBeVisible();
  if (isMobile) {
    await longPress(page, boardCell(page, 'One'));
    await boardCell(page, 'Two').tap();
  } else {
    await boardCell(page, 'One').hover();
    await boardCell(page, 'One').getByRole('button', { name: 'Select note' }).click();
    await boardCell(page, 'Two').getByRole('button', { name: 'Select note' }).click();
  }
  await move.click();
  await picker.getByRole('button', { name: 'Send to gallery' }).click();
  await expect(toolbar).toBeHidden();
  await page.getByRole('link', { name: 'Gallery' }).click();
  await expect(card(page, 'One')).toBeVisible();
  await expect(card(page, 'Two')).toBeVisible();
  await reloadApp(page);
  await expect(card(page, 'One')).toBeVisible();
  await expect(card(page, 'Two')).toBeVisible();
});

test('selected notes are recolored, archived and trashed together', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The check that starts selecting appears on hover.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three']);

  await hoverSelect(page, 'One');
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  await expect(toolbar).toBeVisible();
  await card(page, 'Two').getByRole('button', { name: 'Select note' }).click();
  await expect(page.getByLabel('2 selected')).toBeVisible();

  await toolbar.getByRole('button', { name: 'Background color' }).click();
  await page.getByRole('button', { name: 'Red' }).click();
  await expect(card(page, 'One')).toHaveAttribute('data-note-color', 'red');
  await expect(card(page, 'Two')).toHaveAttribute('data-note-color', 'red');
  await expect(card(page, 'Three')).toHaveAttribute('data-note-color', 'default');
  // Escape closes the palette first, and only then ends selecting.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Red' })).toBeHidden();
  await expect(page.getByLabel('2 selected')).toBeVisible();

  await toolbar.getByRole('button', { name: 'Archive' }).click();
  await expect(card(page, 'One')).toBeHidden();
  await expect(card(page, 'Two')).toBeHidden();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(card(page, 'One')).toBeVisible();
  await expect(card(page, 'Two')).toBeVisible();

  await hoverSelect(page, 'Three');
  await expect(page.getByLabel('1 selected')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeHidden();

  await hoverSelect(page, 'Three');
  await toolbar.getByRole('button', { name: 'Move to trash' }).click();
  await expect(card(page, 'Three')).toBeHidden();
  await openGalleryPage(page, 'Trash');
  await expect(card(page, 'Three')).toBeVisible();
});

test('archived and trashed notes are selected, unarchived, restored and deleted', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The check that starts selecting appears on hover.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three']);
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  for (const title of ['One', 'Two']) await hoverSelect(page, title);
  await toolbar.getByRole('button', { name: 'Archive' }).click();
  await hoverSelect(page, 'Three');
  await toolbar.getByRole('button', { name: 'Move to trash' }).click();

  await openGalleryPage(page, 'Archive');
  await hoverSelect(page, 'One');
  // Selecting swaps the back button for the count, and grows a toolbar at the top right.
  await expect(page.getByRole('button', { name: 'Back to Gallery' })).toBeHidden();
  await toolbar.getByRole('button', { name: 'Unarchive' }).click();
  await expect(card(page, 'One')).toBeHidden();
  await expect(toolbar).toBeHidden();
  await hoverSelect(page, 'Two');
  await toolbar.getByRole('button', { name: 'Move to trash' }).click();
  await expect(card(page, 'Two')).toBeHidden();

  await backToGallery(page);
  await expect(card(page, 'One')).toBeVisible();
  await openGalleryPage(page, 'Trash');
  await hoverSelect(page, 'Two');
  await expect(page.getByRole('button', { name: 'Empty trash' })).toBeHidden();
  await toolbar.getByRole('button', { name: 'Restore' }).click();
  await expect(card(page, 'Two')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Empty trash' })).toBeVisible();

  await hoverSelect(page, 'Three');
  await toolbar.getByRole('button', { name: 'Delete forever' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete forever' }).click();
  await expect(card(page, 'Three')).toBeHidden();
  await expect(page.getByText('No notes in the trash.')).toBeVisible();

  // Restoring put the archived note back in the archive.
  await backToGallery(page);
  await openGalleryPage(page, 'Archive');
  await expect(card(page, 'Two')).toBeVisible();
});

/** A deck card's draggable cell, which also holds the check that selects it. */
function boardCell(page: Page, title: string) {
  return page
    .locator('[data-board-card]')
    .filter({ has: page.getByRole('heading', { name: title }) });
}

test('selected deck notes move together as a stack, or stay put when cancelled', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Board drag uses a mouse; the touch version is below.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two', 'Three'], 'new');
  await openDeck(page);
  const newColumn = page.getByRole('region', { name: 'New column' });
  const holdColumn = page.getByRole('region', { name: 'On hold column' });
  const order = (column: typeof newColumn) =>
    column.locator('[data-board-card]:visible article').getByRole('heading').allTextContents();
  await expect.poll(() => order(newColumn)).toEqual(['Three', 'Two', 'One']);

  for (const title of ['Three', 'One']) {
    await boardCell(page, title).hover();
    await boardCell(page, title).getByRole('button', { name: 'Select note' }).click();
  }
  const toolbar = page.getByRole('toolbar', { name: 'Selected notes' });
  await expect(page.getByLabel('2 selected')).toBeVisible();

  async function dragStack(to: () => Promise<{ x: number; y: number }>) {
    const source = await boardCell(page, 'One').boundingBox();
    if (!source) throw new Error('Missing source card');
    await page.mouse.move(source.x + source.width / 2, source.y + 20);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 20, source.y + 40, { steps: 5 });
    await expect(page.getByLabel('2 notes', { exact: true })).toBeVisible();
    // The rest of the selection leaves its column for the stack.
    await expect.poll(() => order(newColumn)).toEqual(['Two']);
    const point = await to();
    await page.mouse.move(point.x, point.y, { steps: 15 });
    await page.mouse.up();
    await expect(page.getByRole('region', { name: 'Cancel move' })).toBeHidden();
  }

  const cancel = page.getByRole('region', { name: 'Cancel move' });
  await dragStack(async () => {
    const box = await cancel.boundingBox();
    if (!box) throw new Error('Missing cancel target');
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await expect.poll(() => order(newColumn)).toEqual(['Three', 'Two', 'One']);
  await expect(page.getByLabel('2 selected')).toBeVisible();

  await dragStack(async () => {
    const box = await holdColumn.boundingBox();
    if (!box) throw new Error('Missing destination');
    return { x: box.x + box.width / 2, y: box.y + 80 };
  });
  await expect.poll(() => order(holdColumn)).toEqual(['Three', 'One']);
  await expect.poll(() => order(newColumn)).toEqual(['Two']);
  await expect(toolbar).toBeVisible();
  await expect(page.getByLabel('2 selected')).toBeVisible();
  for (const title of ['Three', 'One']) {
    await expect(
      boardCell(page, title).getByRole('button', { name: 'Select note' }),
    ).toHaveAttribute('aria-pressed', 'true');
  }
  await reloadApp(page);
  await expect.poll(() => order(holdColumn)).toEqual(['Three', 'One']);

  await boardCell(page, 'Three').hover();
  await boardCell(page, 'Three').getByRole('button', { name: 'Select note' }).click();
  await toolbar.getByRole('button', { name: 'Move', exact: true }).click();
  await page
    .getByRole('group', { name: 'Move selected notes' })
    .getByRole('button', { name: 'Send to gallery' })
    .click();
  await expect.poll(() => order(holdColumn)).toEqual(['One']);
  await page.getByRole('link', { name: 'Gallery' }).click();
  await expect(card(page, 'Three')).toBeVisible();
});

test('a long press selects deck notes, and taps add more', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Long press is a touch gesture.');
  await signUp(page);
  await seedNotes(page, ['One', 'Two'], 'new');
  await openDeck(page);

  const box = await boardCell(page, 'One').boundingBox();
  if (!box) throw new Error('Missing card');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + 20 }],
  });
  await page.waitForTimeout(400);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await expect(page.getByLabel('1 selected')).toBeVisible();
  await expect(page.getByRole('dialog')).toBeHidden();
  const two = card(page, 'Two').getByRole('button', { name: 'Select note' });
  await two.tap();
  await expect(two).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('2 selected')).toBeVisible();
});

test('a note is handed to Google Calendar with a link back to it', async ({ page }) => {
  await signUp(page);
  await seedNotes(page, ['Call the dentist']);
  await openNote(page, 'Call the dentist');
  // Google's form is another site: record where the button would go instead of going there.
  await page.evaluate(() => {
    window.open = (url) => {
      document.body.dataset.opened = String(url);
      return null;
    };
  });
  // The button sits with the reminder, the note's other tie to a day and time.
  await noteToolbar(page).getByRole('button', { name: 'Reminder' }).click();
  await page.getByRole('button', { name: 'Add to Google Calendar' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-opened', /calendar\.google\.com/);

  const opened = new URL((await page.locator('body').getAttribute('data-opened')) ?? '');
  expect(opened.searchParams.get('text')).toBe('Call the dentist');
  const link = new URL(opened.searchParams.get('details') ?? '');
  expect(link.origin).toBe(new URL(page.url()).origin);
  // The link opens the same note.
  expect(link.searchParams.get('note')).toBe(new URL(page.url()).searchParams.get('note'));
  await expect(page.getByRole('dialog')).toBeVisible();
});
