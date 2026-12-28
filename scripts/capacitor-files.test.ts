import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Capacitor writes pnpm's folder names, versions included, into this committed file. When it is
// stale, every Android build changes it, and then the worktree cannot be removed.
test('the generated Android project names the locked Capacitor versions', () => {
  const settings = read('apps/web/android/capacitor.settings.gradle');
  const folders = [...settings.matchAll(/\.pnpm\/([^/]+)\//g)].map((match) => match[1]);
  assert.ok(folders.length > 0, 'No pnpm folders found in capacitor.settings.gradle.');

  // pnpm names the folder of `@a/b@1(@c/d@2)` `@a+b@1_@c+d@2`.
  const locked = [...read('pnpm-lock.yaml').matchAll(/^ {2}'?(@[^':]+)'?:/gm)].map((match) =>
    match[1]?.replaceAll('/', '+').replaceAll('(', '_').replaceAll(')', ''),
  );
  assert.deepEqual(
    folders.filter((folder) => !locked.includes(folder)),
    [],
    'capacitor.settings.gradle is out of date. Run `pnpm install` and ' +
      '`pnpm --filter @catch/web android:sync` on the host, and commit what changed.',
  );
});
