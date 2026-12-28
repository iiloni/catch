import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { type APIResponse, expect, type Locator, type Page, test } from './fixtures';

// Signing in reloads the page to open that user's local database. The dev server sends the
// app unbundled, so on a busy machine that load far outlasts the default five seconds.
export const APP_LOAD_TIMEOUT = 30_000;

/**
 * Waits until the app has drawn a page: its heading, or the note it opens straight into. That one is
 * outside `#root`, and can cover the heading at once.
 */
async function appDrawn(page: Page) {
  await expect(
    page.locator('#root :is(main, h1), [role="dialog"]').filter({ visible: true }).first(),
  ).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
}

/**
 * Opens a page of the app with a full load. `goto` returns at the browser's load event, when the
 * app has yet to open its database and fetch the page's own code, one import after another: the
 * page is blank until then. Waiting that out here leaves a test's own waits their five seconds
 * for what the app does.
 */
export async function openApp(page: Page, url: string) {
  await page.goto(url);
  await appDrawn(page);
}

/** Reloads the app, and waits for its page as `openApp` does. */
export async function reloadApp(page: Page) {
  await page.reload();
  await appDrawn(page);
}

const signUpResponse = z.object({
  user: z.object({ id: z.string(), name: z.string(), email: z.string() }),
});

/**
 * The bearer token of the session a sign-in or sign-up response opened. The `token` in its
 * body is the bare session token, which the API does not take: only this signed one.
 */
export function bearerToken(response: APIResponse) {
  const token = response.headers()['set-auth-token'];
  expect(token).toBeTruthy();
  return token as string;
}

/**
 * Tests report an on-screen keyboard by setting `keyboardHeight`, which holds in Chromium
 * because its VirtualKeyboard API never fires there. Firefox lacks that API, so the app
 * measures the visual viewport instead and puts the height back to zero at the next focus
 * change. A keyboard that never moves, in the API's place, lets the reported height stand.
 */
async function keepReportedKeyboard(page: Page) {
  await page.addInitScript(() => {
    if ('virtualKeyboard' in navigator) return;
    const keyboard = Object.assign(new EventTarget(), {
      overlaysContent: false,
      boundingRect: new DOMRect(),
    });
    Object.defineProperty(navigator, 'virtualKeyboard', { value: keyboard });
  });
}

/**
 * Signs up a fresh user, so each test starts with no notes. The account is made through the
 * API and its session stored as the app stores one, which takes one page load where the form
 * takes two. `auth.spec.ts` covers the form.
 */
export async function signUp(page: Page) {
  const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const origin = new URL(test.info().project.use.baseURL ?? '').origin;
  const response = await page.request.post('/api/auth/sign-up/email', {
    headers: { Origin: origin },
    data: { email, name: '', password: 'password123' },
  });
  expect(response.ok()).toBeTruthy();
  const { user } = signUpResponse.parse(await response.json());
  const context = page.context();
  await context.setStorageState({
    // The form's request leaves the session cookie in the browser too.
    cookies: await context.cookies(),
    origins: [
      {
        origin,
        localStorage: [
          { name: 'catch-auth-token', value: bearerToken(response) },
          { name: 'catch-user', value: JSON.stringify(user) },
        ],
      },
    ],
  });
  if (context.browser()?.browserType().name() === 'firefox') await keepReportedKeyboard(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  return email;
}

/** Signs in as a user `signUp` created, as on another device. */
export async function signIn(page: Page, email: string) {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login(?:\?|$)/, { timeout: APP_LOAD_TIMEOUT });
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
}

/** Creates a note through the quick-note window above the dock. */
export async function createNote(page: Page, title: string, body?: string) {
  await page.getByRole('button', { name: 'New note' }).click();
  // The previous editor can still be animating closed while this one loads. The first one a page
  // opens may still have to fetch the editor's code.
  await expect(
    page.getByRole('region', { name: 'New note', exact: true }).getByRole('textbox'),
  ).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  await page.keyboard.type(title);
  if (body) {
    await page.keyboard.press('Enter');
    await page.keyboard.type(body);
  }
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(card(page, title)).toBeVisible();
}

/**
 * Adds notes without typing them, for tests that are about something other than writing a
 * note. Each lands first, as a typed note does, so the last one listed leads the page.
 * `status` puts them in that deck column instead of the gallery.
 */
export async function seedNotes(
  page: Page,
  notes: readonly (string | { title: string; body: string })[],
  status?: string,
) {
  await page.evaluate(
    async ({ notes, status }) => {
      const { createNotes } = await import('/src/lib/notes.ts');
      const { getSignedInUser } = await import('/src/lib/auth.ts');
      const userId = getSignedInUser().id;
      const inputs = notes.map((note) => {
        const { title, body } = typeof note === 'string' ? { title: note, body: null } : note;
        return {
          userId,
          status,
          content: [
            { type: 'heading', props: { level: 3 }, content: title },
            ...(body === null ? [] : [{ type: 'paragraph', content: body }]),
          ],
        };
      });
      await createNotes(inputs)?.isPersisted.promise;
    },
    { notes, status },
  );
}

/**
 * Waits until the note titled `title` has synced into the device's database. That happens a
 * moment after its write is confirmed, and a page that loses the server and reloads before then
 * finds the note in neither the outbox nor the database.
 */
export async function waitForSyncedRow(page: Page, title: string) {
  await expect
    .poll(() =>
      page.evaluate(async (title) => {
        const { notesCollection } = await import('/src/lib/collections.ts');
        const ids = [...notesCollection.values()]
          .filter((note) => JSON.stringify(note.content).includes(title))
          .map((note) => note.id);
        // Only synced rows are written there; optimistic ones live in the outbox.
        const rows = (await notesCollection.config.persistence.adapter.scanRows?.('notes')) ?? [];
        return rows.some((row) => ids.includes(String(row.key)));
      }, title),
    )
    .toBe(true);
}

/**
 * Waits until the device's database has these rows, which the server or another device made. They are
 * on screen before that, and a page that loses the server and reloads in between is without them until
 * it is back. A change that went through the outbox needs no wait: the device keeps it there.
 */
export async function waitForSavedRows(
  page: Page,
  collectionId: 'tags' | 'board-columns' | 'vault',
  ids: readonly string[],
) {
  await expect
    .poll(
      () =>
        page.evaluate(async (collectionId) => {
          const { boardColumnsCollection, tagsCollection, vaultCollection } = await import(
            '/src/lib/collections.ts'
          );
          const { adapter } = {
            tags: tagsCollection,
            'board-columns': boardColumnsCollection,
            vault: vaultCollection,
          }[collectionId].config.persistence;
          const rows = (await adapter.scanRows?.(collectionId)) ?? [];
          return rows.map((row) => String(row.key));
        }, collectionId),
      { message: `The device has not saved its ${collectionId}.`, timeout: APP_LOAD_TIMEOUT },
    )
    .toEqual(expect.arrayContaining([...ids]));
}

/** As `waitForSavedRows`, for the vault itself: without it a page offline has nothing to unlock. */
export async function waitForSavedVault(page: Page) {
  const userId = await page.evaluate(async () => {
    const { getSignedInUser } = await import('/src/lib/auth.ts');
    return String(getSignedInUser().id);
  });
  await waitForSavedRows(page, 'vault', [userId]);
}

/** Opens Reminders, Archive or Trash from the switcher floating above the dock. */
export async function openGalleryPage(page: Page, name: 'Reminders' | 'Archive' | 'Trash') {
  await page.getByRole('link', { name: 'Gallery' }).click();
  await page
    .getByRole('navigation', { name: 'Gallery pages' })
    .getByRole('button', { name })
    .click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

export async function backToGallery(page: Page) {
  await page.getByRole('button', { name: 'Back to Gallery' }).click();
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
}

export function card(page: Page, title: string) {
  return page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });
}

/** Opens a note in the editor and returns it. */
export async function openNote(page: Page, title: string) {
  await card(page, title).getByRole('button', { name: 'Open note' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // The editor grows out of the card and swaps in BlockNote once the transition settles.
  await expect(dialog.getByRole('textbox')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  return dialog;
}

/** The open note's toolbar, which the dock turns into while the editor is open. */
export function noteToolbar(page: Page) {
  return page.getByRole('toolbar', { name: 'Note actions' });
}

/** Runs a note action from the editor (its header) or the dock's note toolbar. */
export async function noteAction(page: Page, title: string, action: string) {
  const dialog = await openNote(page, title);
  await dialog.or(noteToolbar(page)).getByRole('button', { name: action, exact: true }).click();
  return dialog;
}

/**
 * Waits for a page slide to finish. While it runs, the transition's snapshots cover the
 * page and take pointer input, or the main pages are still moving side by side; raw mouse
 * gestures (unlike clicks) do not retry.
 */
export async function waitForPageTransition(page: Page) {
  await page.waitForFunction(
    () =>
      !document.documentElement.matches(':active-view-transition') &&
      document.querySelectorAll('[data-pager-page]').length <= 1,
  );
}

/**
 * Where an element rests once it has stopped moving. Something that animates in is visible
 * before it arrives, and a raw pointer gesture aimed at it then lands on whatever is there.
 */
export async function settledBox(locator: Locator) {
  let box = await locator.boundingBox();
  await expect
    .poll(async () => {
      const previous = box;
      // Two reads in one animation frame can look settled while the element is still arriving.
      await locator.page().waitForTimeout(100);
      box = await locator.boundingBox();
      return (
        previous !== null &&
        box !== null &&
        previous.x === box.x &&
        previous.y === box.y &&
        previous.width === box.width &&
        previous.height === box.height
      );
    })
    .toBe(true);
  if (!box) throw new Error('Missing layout');
  return box;
}

/**
 * Records every fade that starts on elements matching `selector` from now on, and returns a
 * function that reads them. A fade is over in a fraction of a second, so on a busy machine a test
 * that samples opacity can look too late, or no frame may be drawn halfway. What was started, and
 * whether it ran to its end, can be asked at any time.
 */
export async function recordFades(page: Page, selector: string) {
  const recorded = await page.evaluateHandle((selector) => {
    const fades: { from: number; to: number; duration: number; finished: boolean }[] = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      const { effect } = animation;
      if (this.matches(selector) && effect instanceof KeyframeEffect) {
        const steps = effect.getKeyframes().flatMap(({ opacity }) => opacity ?? []);
        if (steps.length) {
          const fade = {
            from: Number(steps[0]),
            to: Number(steps.at(-1)),
            duration: Number(effect.getTiming().duration),
            finished: false,
          };
          fades.push(fade);
          animation.finished.then(
            () => {
              fade.finished = true;
            },
            () => {},
          );
        }
      }
      return animation;
    };
    return fades;
  }, selector);
  return () => recorded.jsonValue();
}

/**
 * Clicks an editor block's text and moves the caret to its end, returning once the editor has
 * taken that caret. When a click focuses the editor, ProseMirror settles its selection about
 * 20 ms later (see `clickFocus.ts`), and on a busy machine it can still hold the clicked
 * position when an End sent at once has moved the page's. It happens once per focus, so End is
 * sent again until ProseMirror reports the caret at the end.
 *
 * End stops at the end of a visual line. For a note's last block when its text wraps, pass
 * `Control+End`, which goes to the end of the note.
 */
export async function caretToEnd(text: Locator, key: 'End' | 'Control+End' = 'End') {
  await text.click();
  await expect(async () => {
    await text.page().keyboard.press(key);
    const atEnd = await text.evaluate((element) => {
      type View = {
        state: {
          selection: {
            empty: boolean;
            head: number;
            $head: { parentOffset: number; parent: { content: { size: number } } };
          };
        };
        domAtPos(pos: number): { node: Node };
      };
      const root = element.closest<HTMLElement & { editor?: { view: View } }>('.ProseMirror');
      const view = root?.editor?.view;
      if (!view) return false;
      const { empty, head, $head } = view.state.selection;
      return (
        empty &&
        $head.parentOffset === $head.parent.content.size &&
        element.contains(view.domAtPos(head).node)
      );
    });
    expect(atEnd).toBe(true);
  }).toPass();
}

/** The text ProseMirror holds as selected in the editor around `element`, and all of its text. */
function editorText(element: Locator) {
  return element.evaluate((node) => {
    type View = {
      state: {
        selection: { from: number; to: number };
        doc: { content: { size: number }; textBetween(from: number, to: number): string };
      };
    };
    const root = node.closest<HTMLElement & { editor?: { view: View } }>('.ProseMirror');
    const state = root?.editor?.view.state;
    if (!state) return null;
    const { doc, selection } = state;
    return {
      selected: doc.textBetween(selection.from, selection.to),
      all: doc.textBetween(0, doc.content.size),
    };
  });
}

/**
 * Selects the whole note in a focused editor, returning once the editor has taken that selection.
 * The browser makes the selection, and ProseMirror reads it a moment later.
 *
 * Until then it can be lost. Two timers run 20 ms after a click focuses the editor: the app's
 * has ProseMirror read the clicked caret (see `clickFocus.ts`), then ProseMirror's own puts back
 * the last selection it read if the page shows another. A Select All that lands between the two,
 * as a test's can on a busy machine, is undone, and typing adds to the note instead of
 * replacing it. It happens once per focus, so this selects again until ProseMirror has it all.
 */
export async function selectAll(editor: Locator) {
  await expect(async () => {
    await editor.page().keyboard.press('ControlOrMeta+A');
    const text = await editorText(editor);
    expect(text?.all).toBeTruthy();
    expect(text?.selected).toBe(text?.all);
  }).toPass();
}

/** Selects an element's text in a focused editor, as `selectAll` does the whole note's. */
export async function selectTextOf(element: Locator) {
  await expect(async () => {
    await element.selectText();
    const text = await element.textContent();
    expect(text).toBeTruthy();
    expect((await editorText(element))?.selected).toBe(text);
  }).toPass();
}

/**
 * Drops the selection in a focused editor, as undo can bring one back, leaving the caret where it
 * started. Returns once the editor has taken that caret: an ArrowLeft that lands between the two
 * timers `selectAll` describes is undone too, and the selection and its toolbar would stay.
 */
export async function dropSelection(editor: Locator) {
  await expect(async () => {
    await editor.page().keyboard.press('ArrowLeft');
    expect((await editorText(editor))?.selected).toBe('');
  }).toPass();
}

/**
 * Holds a touch on a card until it is selected (and picked up), then lifts it. Returns once
 * the page takes clicks again. Lifting sends a click of its own a moment later, which the app
 * swallows, and dnd-kit stops every click until a timer at least 50 ms after the lift, later
 * on a busy page. A click or tap sent sooner is dropped, so the next card is never selected.
 */
export async function longPress(page: Page, locator: Locator) {
  const box = await settledBox(locator);
  // A card under a page slide's snapshots has settled, but the touch would land on them:
  // the press never reaches the card, and the click that ends it opens the note.
  await waitForPageTransition(page);
  const released = page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.addEventListener('click', () => resolve(), { capture: true, once: true });
      }),
  );
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  await page.waitForTimeout(400);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  // Probing before the lift's click would use up the app's swallow, and that click would
  // then toggle the card back off.
  await released;
  await page.waitForFunction(() => {
    const probe = document.createElement('span');
    let reached = false;
    probe.addEventListener('click', () => {
      reached = true;
    });
    document.body.append(probe);
    probe.click();
    probe.remove();
    return reached;
  });
  await cdp.detach();
}

/** Opens the Deck and waits for it to slide in, so a raw pointer gesture can follow. */
export async function openDeck(page: Page) {
  await page.getByRole('link', { name: 'Deck' }).click();
  // The slide starts once the page has rendered; any sooner there is nothing to wait for.
  await expect(page.getByRole('heading', { name: 'Deck' })).toBeVisible();
  await waitForPageTransition(page);
}

/** Opens the note's move picker and chooses a deck column or Gallery. */
export async function moveNote(page: Page, title: string, destination = 'New Default') {
  const dialog = await noteAction(page, title, 'Move note');
  await page
    .getByRole('group', { name: 'Move note', exact: true })
    .getByRole('button', { name: destination, exact: true })
    .click();
  return dialog;
}

/** How far (px) a finger moves before Chrome takes its touch for a drag. */
const TOUCH_SLOP = 15;

/**
 * A touch drag from a point, moved in steps. Android uses real touch input; desktop browsers
 * dispatch the same touch events to the element under the point.
 *
 * Chrome keeps real touch moves from the page until they leave its slop, and takes a frame or
 * more to reply to each. A swipe that waited for those replies on a busy machine passed for a
 * finger held still, and picked up the card under it (`LONG_PRESS_MS`) instead of scrolling. So
 * steps within the slop wait only for their own time. The later ones wait for the reply too, or
 * Chrome merges them. None goes out before its time: Chrome scrolls short on a move from the
 * future.
 */
export async function beginSwipe(page: Page, isMobile: boolean, x = 260, y = 60) {
  await waitForPageTransition(page);
  const touch = isMobile ? await page.context().newCDPSession(page) : null;
  const target = touch
    ? null
    : await page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), { x, y });
  let timestamp = Date.now() / 1000;
  let offset = { x: 0, y: 0 };
  async function send(type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel') {
    const ended = type === 'touchEnd' || type === 'touchCancel';
    const point = { x: x + offset.x, y: y + offset.y };
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: ended ? [] : [{ ...point, id: 1 }],
        timestamp,
      });
    } else if (target) {
      await target.evaluate(
        (element, { type, ended, point, time }) => {
          if (!element) throw new Error('Missing swipe target');
          const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true });
          Object.defineProperties(event, {
            touches: {
              value: ended ? [] : [{ identifier: 0, clientX: point.x, clientY: point.y }],
            },
            timeStamp: { value: time },
          });
          element.dispatchEvent(event);
        },
        { type, ended, point, time: timestamp * 1000 },
      );
    }
  }
  await send('touchStart');
  return {
    async move(dx: number, dy = 0) {
      const from = offset;
      const withinSlop: Promise<void>[] = [];
      for (const fraction of [0.03, 0.06, 0.1, 0.2, 0.4, 0.6, 0.8, 1]) {
        timestamp += 0.016;
        offset = { x: from.x + (dx - from.x) * fraction, y: from.y + (dy - from.y) * fraction };
        if (touch) await sleep(Math.max(0, timestamp * 1000 - Date.now()));
        const step = send('touchMove');
        if (touch && Math.hypot(offset.x, offset.y) <= TOUCH_SLOP) withinSlop.push(step);
        else await step;
      }
      await Promise.all(withinSlop);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    },
    async end(cancel = false) {
      // A touch lifted in motion is a fling to Chrome, which drops the next tap's click.
      await page.waitForTimeout(110);
      timestamp += 0.11;
      await send(cancel ? 'touchCancel' : 'touchEnd');
      await touch?.detach();
      await target?.dispose();
    },
  };
}
