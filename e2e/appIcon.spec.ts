import { expect, test } from './fixtures';
import { openApp, reloadApp, signUp } from './helpers';

test('dev builds offer all icon choices on preview servers and leave Update branding alone', async ({
  page,
}) => {
  let channel = 'preview';
  await page.route('**/api/updates', (route) =>
    route.fulfill({ json: { version: null, channel } }),
  );
  await signUp(page);
  await openApp(page, '/settings/general');
  const picker = page.getByRole('region', { name: 'App icon', exact: true });
  const stable = picker.getByRole('button', { name: 'Stable', exact: true });
  const preview = picker.getByRole('button', { name: 'Preview', exact: true });
  await expect(picker.getByRole('button', { name: 'Dev', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/dev/favicon-mark.svg',
  );
  await preview.click();
  await expect(preview).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/preview/favicon-mark.svg',
  );
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
    'href',
    '/preview/apple-touch-icon.png',
  );
  await reloadApp(page);
  await expect(preview).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/preview/favicon-mark.svg',
  );
  await stable.click();
  await expect(stable).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/favicon-mark.svg',
  );
  await openApp(page, '/settings/update');
  await expect(page.locator('img[alt="Catch"][src*="catch-lockup-stacked-"]')).toHaveAttribute(
    'src',
    /stacked-preview-/,
  );
  await page.goto('/settings/general');
  await preview.click();
  await expect(preview).toHaveAttribute('aria-pressed', 'true');
  channel = 'stable';
  await reloadApp(page);
  await expect(picker).toBeVisible();
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/preview/favicon-mark.svg',
  );
});

test('dev builds default to dev and preview the selected icon above three text-only choices', async ({
  page,
}) => {
  await signUp(page);
  await openApp(page, '/settings/general');
  const picker = page.getByRole('region', { name: 'App icon', exact: true });
  await expect(picker.getByRole('button', { name: 'Dev', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(picker.getByRole('img', { name: 'Dev app icon', exact: true })).toHaveAttribute(
    'src',
    '/dev/pwa-512x512.png',
  );
  await expect(picker.locator('button img')).toHaveCount(0);
  for (const [name, path] of [
    ['Stable', ''],
    ['Preview', '/preview'],
    ['Dev', '/dev'],
  ] as const) {
    await picker.getByRole('button', { name, exact: true }).click();
    await expect(
      picker.getByRole('img', { name: `${name} app icon`, exact: true }),
    ).toHaveAttribute('src', `${path}/pwa-512x512.png`);
    await expect(
      picker.getByRole('img', { name: `${name} app icon`, exact: true }),
    ).toHaveJSProperty('naturalWidth', 512);
    await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
      'href',
      `${path}/favicon-mark.svg`,
    );
    // Where the service worker, which the dev server lacks, reads the icon of a reminder.
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const cache = await caches.open('catch-notification-icon');
          return (await cache.match('/__catch/notification-icon'))?.text();
        }),
      )
      .toBe(name.toLowerCase());
  }
  await reloadApp(page);
  await expect(picker.getByRole('button', { name: 'Dev', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(picker.getByRole('img', { name: 'Dev app icon', exact: true })).toBeVisible();
});
