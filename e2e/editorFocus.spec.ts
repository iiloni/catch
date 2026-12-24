import { expect, test } from './fixtures';
import { openNote, seedNotes, signUp } from './helpers';

test('a click that focuses the editor keeps its caret when the browser reports it late', async ({
  page,
}) => {
  await signUp(page);
  await seedNotes(page, [{ title: 'Late caret', body: 'Last paragraph' }]);
  const dialog = await openNote(page, 'Late caret');
  const text = dialog.getByText('Last paragraph', { exact: true });
  // A busy Firefox moves the caret at once but sends `selectionchange` well after the focus
  // event. Hold the browser's own back, so the editor settles its focus before it hears of the click.
  await page.evaluate(() => {
    window.addEventListener(
      'selectionchange',
      (event) => {
        if (!event.isTrusted) return;
        event.stopImmediatePropagation();
        setTimeout(() => {
          document.dispatchEvent(new Event('selectionchange'));
          document.documentElement.dataset.lateCaret = 'reported';
        }, 100);
      },
      true,
    );
  });
  await text.click();
  await expect(dialog.getByRole('textbox')).toBeFocused();
  // By now ProseMirror's 20 ms focus timer has run too.
  await expect(page.locator('html')).toHaveAttribute('data-late-caret', 'reported');
  await page.keyboard.type('X');
  await expect(dialog.locator('.bn-inline-content').first()).toHaveText('Late caret');
  await expect(dialog.locator('[data-content-type="paragraph"]')).toHaveText(/^Last.*X.*graph$/);
});
