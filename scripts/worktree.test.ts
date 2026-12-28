import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'catch-worktree-')));
after(() => rmSync(base, { recursive: true, force: true }));

test('remove-all goes on past the worktrees it refuses to remove', () => {
  const primary = join(base, 'catch');
  mkdirSync(join(primary, 'scripts'), { recursive: true });
  for (const script of ['worktree.sh', 'worktree-processes.sh'])
    copyFileSync(join(import.meta.dirname, script), join(primary, 'scripts', script));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
  writeFileSync(join(primary, '.gitignore'), '.e2e\nkept\n');
  git(primary, 'init', '-q', '-b', 'main');
  git(primary, 'add', '.');
  git(primary, 'commit', '-q', '-m', 'init');
  const [dirty, ignored, unmerged, clean] = ['dirty', 'ignored', 'unmerged', 'clean'].map(
    (name) => {
      const path = join(base, `catch-${name}`);
      git(primary, 'worktree', 'add', '-q', path);
      return path;
    },
  ) as [string, string, string, string];
  writeFileSync(join(dirty, 'unsaved'), 'work');
  writeFileSync(join(ignored, 'kept'), 'work');
  // What a production stack for the browser tests leaves behind is no one's work.
  mkdirSync(join(clean, '.e2e'));
  for (const file of ['env', 'cert.pem', 'key.pem']) writeFileSync(join(clean, '.e2e', file), '');
  git(unmerged, 'commit', '-q', '--allow-empty', '-m', 'not in main');

  const { status, stderr } = spawnSync(
    'bash',
    [join(primary, 'scripts/worktree.sh'), 'remove-all', '-y', '--delete-branch'],
    { cwd: primary, encoding: 'utf8' },
  );
  assert.equal(status, 1);
  assert.match(stderr, new RegExp(`Not removed:\\n {2}${dirty}\\n {2}${ignored}\\n`));
  assert.ok(existsSync(join(dirty, 'unsaved')));
  assert.ok(existsSync(join(ignored, 'kept')));
  assert.ok(!existsSync(unmerged));
  assert.ok(!existsSync(clean));
  // Its commits are nowhere else, so the branch stays.
  const branches = git(primary, 'branch', '--format=%(refname:short)')
    .toString()
    .trim()
    .split('\n');
  assert.deepEqual(branches.sort(), ['catch-dirty', 'catch-ignored', 'catch-unmerged', 'main']);
});
