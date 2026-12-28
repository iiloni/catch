import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { changeScope, e2eExempt, hasSchedule } from './change-scope.ts';

test('a change confined to documentation does not need E2E', () => {
  for (const paths of [
    ['README.md'],
    ['AGENTS.md', 'docs/ci.md', 'docs/decisions/0001-stack.md'],
    ['docs/screenshots/desktop-deck.png'],
    ['branding/dev/catch-dev-brand-spec.md'],
    ['.github/pull_request_template.md', 'LICENSE', '.gitignore', 'cubic.yaml'],
  ]) {
    assert.equal(e2eExempt(paths), true, paths.join(', '));
  }
});

test('publication and review workflows and their release test do not need E2E', () => {
  const paths = [
    '.github/workflows/release.yml',
    '.github/workflows/site.yml',
    '.github/workflows/tag-release.yml',
    '.github/workflows/promote-release.yml',
    '.github/workflows/ai-review.yml',
    'scripts/release-workflows.test.ts',
  ];
  for (const path of paths) assert.equal(e2eExempt([path]), true, path);
  assert.equal(e2eExempt(paths), true);
});

test('release/site workflows, their test and documentation can share an exempt change', () => {
  // The shape of PR #114, which previously required E2E.
  assert.equal(
    e2eExempt([
      '.github/workflows/release.yml',
      '.github/workflows/site.yml',
      'scripts/release-workflows.test.ts',
      'docs/releases.md',
      'docs/ci.md',
      'docs/decisions/0009-release-channels.md',
    ]),
    true,
  );
});

test('app, build, E2E and CI inputs stay outside the exemption', () => {
  for (const path of [
    'apps/web/src/routes/index.tsx',
    'apps/web/README.md',
    'apps/site/content/docs/index.mdx',
    'e2e/fixtures/keep/note.md',
    'packages/shared/src/protocol.ts',
    'scripts/dev.sh',
    'scripts/change-scope.ts',
    'scripts/change-scope.test.ts',
    'scripts/ci-validation.sh',
    'scripts/ci-validation.test.ts',
    'scripts/wait-for-ci.ts',
    'scripts/release.ts',
    'scripts/release.test.ts',
    'scripts/changelog.ts',
    'scripts/changelog.test.ts',
    'scripts/release.sh',
    'scripts/tag-release.ts',
    'scripts/tag-release.test.ts',
    'scripts/update.sh',
    'scripts/backup.sh',
    '.github/workflows/other.yml',
    '.github/workflows/release.yml.bak',
    '.github/workflows/nested/site.yml',
    'scripts/release-workflows.test.ts.bak',
    '.github/workflows/ci.yml',
    'branding/catch-icon-master.svg',
    'Dockerfile',
    'docker-compose.dev.yml',
    '.env.example',
    'package.json',
    'pnpm-lock.yaml',
    'docs',
    'docsite/index.ts',
    'LICENSE.txt',
    // Git quotes a path with unusual characters, which must not pass as documentation.
    '"docs/caf\\303\\251.md"',
  ]) {
    assert.equal(e2eExempt([path]), false, path);
    for (const exempt of [
      'docs/ci.md',
      '.github/workflows/release.yml',
      'scripts/release-workflows.test.ts',
    ]) {
      assert.equal(e2eExempt([exempt, path]), false, `${exempt}, ${path}`);
    }
  }
});

test('an empty or unreadable change list is treated as code', () => {
  assert.equal(e2eExempt([]), false);
});

function modified(...paths: string[]) {
  return paths.map((path) => `M\0${path}\0`).join('');
}

const web = 'apps/web/src/page.tsx';
const server = 'apps/server/src/app.ts';
const site = 'apps/site/src/app/page.tsx';
const spec = 'e2e/notes.spec.ts';

test('PR scopes include the entire diff and preserve mixed-in API spec changes', () => {
  for (const [scope, paths] of [
    ['docs', ['README.md']],
    [
      'docs',
      ['branding/dev/README.md', '.github/workflows/site.yml', 'scripts/release-workflows.test.ts'],
    ],
    ['site', [site, 'apps/site/content/docs/index.mdx', 'apps/site/public/hero.webp']],
    ['site', ['apps/site/content/docs/meta.json', 'README.md']],
    ['web', [web, 'docs/ci.md']],
    ['web', [web, spec]],
    ['server', [server, spec]],
    ['specs', ['AGENTS.md', spec]],
    ['full', [server, web]],
    ['full', [web, site]],
    ['full', [spec, site]],
  ] as const) {
    const diff = modified(...paths);
    const plan = changeScope(diff, 'pull_request', false);
    assert.equal(plan.scope, scope);
    assert.deepEqual(plan.specs, scope === 'full' ? [] : paths.filter((p) => p === spec));
    assert.equal(changeScope(diff, 'pull_request', true).scope, 'full');
    assert.equal(changeScope(diff, 'push', false).scope, scope === 'docs' ? 'docs' : 'full');
    for (const event of ['workflow_dispatch', 'workflow_call', 'merge_group', '']) {
      assert.equal(changeScope(diff, event, false).scope, 'full');
    }
  }
});

test('select only ordinary added or modified specs, including every changed file', () => {
  assert.deepEqual(
    changeScope(`${modified(spec)}A\0e2e/new-case.spec.ts\0`, 'pull_request', false),
    {
      scope: 'specs',
      specs: [spec, 'e2e/new-case.spec.ts'],
    },
  );
});

test('missing, malformed, deleted, renamed or unknown inputs fall back to full CI', () => {
  for (const diff of [
    '',
    'M\0',
    'M\0\0',
    'M\0README.md',
    'R100\0e2e/old.spec.ts\0e2e/new.spec.ts\0',
    modified('apps/site/package.json'),
    modified('apps/site/src/unknown.data'),
    modified('apps/web/android/app/src/main/AndroidManifest.xml'),
    'M\0docs/a\nb\0',
    `D\0${spec}\0`,
    `D\0docs/old.md\0A\0${spec}\0`,
    modified('package.json'),
    modified('docker-compose.dev.yml'),
    `D\0${spec}\0A\0e2e/new.spec.ts\0`,
    `T\0${web}\0`,
    ...[
      'e2e/helpers.ts',
      'e2e/a.*.spec.ts',
      'e2e/a b.spec.ts',
      'e2e/fixture.json',
      'packages/shared/src/index.ts',
      'apps/web/package.json',
      'apps/web/src/package.json',
      'apps/server/src/unknown.data',
      'apps/server/vitest.config.ts',
      'apps/web/android/build.gradle',
      'pnpm-lock.yaml',
      'tsconfig.base.json',
      'scripts/dev.sh',
      'playwright.config.ts',
      'Dockerfile',
      '.github/workflows/ci.yml',
      'new-app/src/index.ts',
    ].map((path) => modified(spec, path)),
  ]) {
    assert.deepEqual(changeScope(diff, 'pull_request', false), { scope: 'full', specs: [] }, diff);
  }
});

test('the checkout reports its tree and only a single squash is eligible for PR reuse', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-qm', 'base', '--allow-empty');
  const parent = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'e2e'));
  writeFileSync(join(cwd, spec), '');
  git('add', spec);
  git('commit', '-qm', 'new spec');
  const tree = git('rev-parse', 'HEAD^{tree}');
  function plan(event: string, before = parent) {
    const output = join(cwd, 'output');
    writeFileSync(output, '');
    execFileSync(process.execPath, [new URL('./change-scope.ts', import.meta.url).pathname], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: event,
        BEFORE: before,
      },
    });
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    );
  }
  assert.deepEqual(plan('pull_request'), {
    scope: 'specs',
    expected: 'specs',
    specs: spec,
    parent,
    tree,
    single_push: 'false',
  });
  assert.deepEqual(plan('push'), {
    scope: 'full',
    expected: 'specs',
    specs: '',
    parent,
    tree,
    single_push: 'true',
  });
  assert.equal(plan('push', 'a'.repeat(40)).single_push, 'false');
  assert.equal(plan('workflow_dispatch').single_push, 'false');

  // The PR was opened against parent, then main advanced before the label event.
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'advanced', parent);
  git('commit', '-qm', 'intervening change', '--allow-empty');
  const advanced = git('rev-parse', 'HEAD');
  git('merge', '-q', '--no-edit', head);
  const tested = plan('pull_request');
  assert.equal(tested.parent, advanced);
  assert.equal(tested.scope, 'specs');
  assert.notEqual(tested.parent, parent);
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /parent: \$\{\{ steps\.scope\.outputs\.parent \}\}/);
  assert.match(workflow, /on \$\{\{ needs\.reuse\.outputs\.parent \}\} with tree/);
  assert.match(workflow, /BASE: \$\{\{ needs\.reuse\.outputs\.parent \}\}/);
  assert.doesNotMatch(workflow, /github\.event\.pull_request\.base\.sha/);
});

const cron = "    - cron: '23 0/4 * * *'";

test('only a real schedule among the triggers switches an app over', () => {
  const on = ['on:', '  push:', '    branches: [main]', '  schedule:', cron, '', 'jobs:'];
  assert.equal(hasSchedule(on.join('\n')), true);
  assert.equal(hasSchedule(['on:', '  schedule:', '    # Late is fine.', cron].join('\n')), true);
  for (const off of [
    '',
    'on:\n  push:\njobs:\n',
    'on:\n  push:\n  # schedule:\n  #   - cron: x\njobs:\n',
    'on:\n  schedule:\njobs:\n',
    `on:\n  push:\njobs:\n  schedule:\n${cron}\n`,
    `jobs:\n  schedule:\n${cron}\n`,
  ]) {
    assert.equal(hasSchedule(off), false, off);
  }
});

test('the switch changes what a merge runs, and nothing else', () => {
  const diffs = [
    'M\0README.md\0',
    'M\0e2e/a.spec.ts\0',
    'M\0apps/web/src/a.tsx\0',
    'M\0apps/site/src/a.tsx\0',
    'M\0pnpm-lock.yaml\0',
    'D\0apps/web/src/a.tsx\0',
    'M\0docs/a\nb\0',
    '',
  ];
  for (const diff of diffs) {
    const docs = diff === diffs[0];
    const push = (scheduled?: boolean) => changeScope(diff, 'push', false, scheduled).scope;
    assert.equal(push(), docs ? 'docs' : 'full');
    assert.equal(push(true), docs ? 'docs' : 'merged');
    for (const event of ['pull_request', 'schedule', 'workflow_dispatch', 'merge_group', '']) {
      const plan = changeScope(diff, event, false, true);
      assert.deepEqual(plan, changeScope(diff, event, false));
      assert.notEqual(plan.scope, 'merged');
      if (event !== 'pull_request') assert.equal(plan.scope, 'full');
    }
    assert.equal(changeScope(diff, 'push', true, true).scope, 'full');
  }
});

test('the plan comes from the workflow in the checkout', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'catch-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-qm', 'base', '--allow-empty');
  const parent = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'e2e'));
  writeFileSync(join(cwd, 'e2e/a.spec.ts'), '');
  git('add', '.');
  git('commit', '-qm', 'squash');
  const plan = (event: string) => {
    writeFileSync(join(cwd, 'output'), '');
    const script = new URL('./change-scope.ts', import.meta.url).pathname;
    const env = { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, BEFORE: parent };
    execFileSync(process.execPath, [script], { cwd, env: { ...env, GITHUB_OUTPUT: 'output' } });
    const lines = readFileSync(join(cwd, 'output'), 'utf8').trim().split('\n');
    const { scope, expected } = Object.fromEntries(lines.map((line) => line.split('=')));
    return [scope, expected];
  };
  assert.deepEqual(plan('push'), ['full', 'specs']);
  mkdirSync(join(cwd, '.github/workflows'), { recursive: true });
  writeFileSync(join(cwd, '.github/workflows/ci.yml'), `on:\n  schedule:\n${cron}\n`);
  // A reused PR still has to have run what its change needed.
  assert.deepEqual(plan('push'), ['merged', 'specs']);
  assert.deepEqual(plan('schedule'), ['full', 'full']);
  assert.deepEqual(plan('pull_request'), ['specs', 'specs']);
});
