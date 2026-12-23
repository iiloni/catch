import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { changeScope } from './change-scope.ts';

const passing = {
  EVENT_NAME: 'pull_request',
  E2E_REQUESTED: 'true',
  SCOPE: 'full',
  MERGE_APPROVED: 'true',
  PR_APPROVED_NOW: 'true',
  REUSE_RESULT: 'success',
  RUN_CHECKS: 'true',
  CHECK_RESULT: 'success',
  DESKTOP_RESULT: 'success',
  ANDROID_RESULT: 'success',
};

function validate(overrides: Record<string, string> = {}) {
  const result = spawnSync('bash', [new URL('./ci-validation.sh', import.meta.url).pathname], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...passing, ...overrides },
  });
  assert.ifError(result.error);
  return result;
}

test('an unlabeled PR cannot pass validation, even with successful dependencies', () => {
  const result = validate({ E2E_REQUESTED: 'false', MERGE_APPROVED: 'false' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Apply "run e2e" for testing/);
});

test('E2E without merge approval cannot pass validation, even after all tests pass', () => {
  for (const MERGE_APPROVED of ['false', '']) {
    const result = validate({ MERGE_APPROVED });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /Checks and both E2E projects passed, but merge approval is still required/,
    );
  }
  const failed = validate({ MERGE_APPROVED: 'false', DESKTOP_RESULT: 'failure' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /Desktop E2E must pass/);
});

test('a merge-approved PR passes only when every prerequisite succeeds', () => {
  assert.equal(validate().status, 0);
  for (const key of ['REUSE_RESULT', 'CHECK_RESULT', 'DESKTOP_RESULT', 'ANDROID_RESULT']) {
    for (const value of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(validate({ [key]: value }).status, 1, `${key}=${value} must block merging`);
    }
  }
});

test('main, manual dispatch and merge queue run full validation without a PR label', () => {
  for (const EVENT_NAME of ['push', 'workflow_dispatch', 'merge_group']) {
    assert.equal(validate({ EVENT_NAME, MERGE_APPROVED: 'false' }).status, 0);
    assert.equal(validate({ EVENT_NAME, ANDROID_RESULT: 'skipped' }).status, 1);
  }
});

test('main/tag CI can reuse an independently verified full pass', () => {
  const skipped = {
    RUN_CHECKS: 'false',
    CHECK_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  for (const EVENT_NAME of ['push', 'workflow_dispatch']) {
    assert.equal(validate({ ...skipped, EVENT_NAME }).status, 0);
    assert.equal(validate({ ...skipped, EVENT_NAME, REUSE_RESULT: 'failure' }).status, 1);
  }
  for (const EVENT_NAME of ['pull_request', 'merge_group', '']) {
    assert.equal(validate({ ...skipped, EVENT_NAME }).status, 1);
  }
});

test('a PR label change can reuse full CI only with verified current approval', () => {
  const reused = {
    EVENT_ACTION: 'labeled',
    RUN_CHECKS: 'false',
    PR_CI_SOURCE: '12345',
    PR_APPROVED_NOW: 'true',
    CHECK_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  const result = validate(reused);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Full CI already passed for this merge commit in run 12345/);
  assert.equal(validate({ ...reused, EVENT_ACTION: 'unlabeled' }).status, 1);
  assert.match(
    validate({ ...reused, MERGE_APPROVED: 'false' }).stdout,
    /but merge approval is still required/,
  );
  for (const [key, value] of [
    ['REUSE_RESULT', 'failure'],
    ['EVENT_ACTION', 'synchronize'],
    ['EVENT_NAME', 'merge_group'],
    ['SCOPE', 'docs'],
    ['E2E_REQUESTED', 'false'],
    ['PR_CI_SOURCE', ''],
    ['PR_CI_SOURCE', 'unknown'],
    ['MERGE_APPROVED', 'false'],
    ['PR_APPROVED_NOW', ''],
    ['PR_APPROVED_NOW', 'false'],
  ]) {
    assert.equal(validate({ ...reused, [key]: value }).status, 1, `${key}=${value}`);
  }
});

test('an E2E-exempt PR or main push passes on checks alone', () => {
  const docs = {
    SCOPE: 'docs',
    E2E_REQUESTED: 'false',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  for (const EVENT_NAME of ['pull_request', 'push']) {
    const result = validate({ ...docs, EVENT_NAME });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /E2E is not required for an E2E-exempt change/);
    for (const CHECK_RESULT of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(validate({ ...docs, EVENT_NAME, CHECK_RESULT }).status, 1);
    }
    assert.equal(validate({ ...docs, EVENT_NAME, REUSE_RESULT: 'failure' }).status, 1);
  }
  // Skipped E2E stays a failure wherever the change was not read, or was read as code.
  for (const EVENT_NAME of ['workflow_dispatch', 'merge_group', '']) {
    assert.equal(validate({ ...docs, EVENT_NAME }).status, 1);
  }
  for (const SCOPE of ['full', '']) {
    assert.equal(validate({ ...docs, SCOPE }).status, 1);
    assert.equal(validate({ ...docs, SCOPE, EVENT_NAME: 'push' }).status, 1);
  }
});

test('classified workflow changes skip E2E validation only when every path is exempt', () => {
  const workflowPaths = [
    '.github/workflows/release.yml',
    '.github/workflows/site.yml',
    'scripts/release-workflows.test.ts',
    'docs/ci.md',
  ];
  for (const paths of [
    workflowPaths,
    [...workflowPaths, '.github/workflows/ci.yml'],
    [...workflowPaths, 'apps/web/src/routes/index.tsx'],
  ]) {
    const diff = paths.map((path) => `M\0${path}\0`).join('');
    for (const EVENT_NAME of ['pull_request', 'push']) {
      assert.equal(
        validate({
          EVENT_NAME,
          SCOPE: changeScope(diff, EVENT_NAME, false).scope,
          E2E_REQUESTED: 'false',
          DESKTOP_RESULT: 'skipped',
          ANDROID_RESULT: 'skipped',
        }).status,
        paths === workflowPaths ? 0 : 1,
        paths.join(', '),
      );
    }
  }
});

test('an E2E-exempt PR still needs merge approval, and tests when asked to', () => {
  const unapproved = validate({
    SCOPE: 'docs',
    E2E_REQUESTED: 'false',
    MERGE_APPROVED: 'false',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  });
  assert.equal(unapproved.status, 1);
  assert.match(unapproved.stdout, /E2E-exempt change, but merge approval is still required/);
  // `run e2e` requested the suite, so its result counts again.
  assert.equal(validate({ FORCE_FULL: 'true' }).status, 0);
  assert.equal(validate({ FORCE_FULL: 'true', ANDROID_RESULT: 'failure' }).status, 1);
  assert.equal(validate({ FORCE_FULL: 'true', DESKTOP_RESULT: 'skipped' }).status, 1);
});

test('missing test-plan outputs cannot turn skipped jobs into successful validation', () => {
  assert.equal(validate({ RUN_CHECKS: '' }).status, 1);
  assert.equal(validate({ E2E_REQUESTED: '' }).status, 1);
});

test('a scoped result requires its promised jobs, approval and the right event', () => {
  const skipped = {
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
    SELECTED_RESULT: 'skipped',
  };
  const plans = {
    server: {},
    web: {},
    specs: { ...skipped, SELECTED_RESULT: 'success' },
    site: {},
  };
  for (const [SCOPE, results] of Object.entries(plans)) {
    const plan = { SCOPE, ...results };
    assert.equal(validate(plan).status, 0, SCOPE);
    for (const [key, value] of [
      ['MERGE_APPROVED', 'false'],
      ['PR_APPROVED_NOW', 'false'],
      ['FORCE_FULL', 'true'],
      ['EVENT_NAME', 'push'],
      ['EVENT_NAME', 'workflow_dispatch'],
      ['CHECK_RESULT', 'skipped'],
    ]) {
      assert.equal(validate({ ...plan, [key]: value }).status, 1);
    }
    for (const value of ['skipped', 'failure', 'cancelled', '']) {
      for (const key of ['DESKTOP_RESULT', 'ANDROID_RESULT', 'SELECTED_RESULT']) {
        if (
          ({ SELECTED_RESULT: 'skipped', ...passing, ...plan } as Record<string, string>)[key] ===
          'success'
        ) {
          assert.equal(validate({ ...plan, [key]: value }).status, 1, `${SCOPE} ${key}=${value}`);
        }
      }
    }
  }
  for (const SCOPE of ['', 'other']) assert.equal(validate({ SCOPE }).status, 1);
});

test('only main can accept tree evidence and it never authorizes a release dispatch', () => {
  const plan = { RUN_CHECKS: 'false', PR_CI_SOURCE: '123', CHECK_RESULT: 'skipped' };
  assert.equal(validate({ ...plan, EVENT_NAME: 'push' }).status, 0);
  assert.equal(validate({ ...plan, EVENT_NAME: 'push', PR_CI_SOURCE: 'bad' }).status, 1);
  assert.equal(validate({ ...plan, EVENT_NAME: 'workflow_dispatch' }).status, 1);
});

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

test('unrelated labels cannot cancel tests or issue a passing validation check', () => {
  assert.match(workflow, /types: \[opened, synchronize, reopened, labeled, unlabeled\]/);
  const group = workflow.match(/group: ci-\$\{\{ (.+) \}\}/)?.[1];
  const guard = workflow.match(/reuse:\n {4}if: \$\{\{ (.+) \}\}/)?.[1];
  const name = workflow.match(/name: \$\{\{ (.+\|\| 'validation') \}\}/)?.[1];
  assert.ok(group && guard && name);
  for (const label of ['', 'maintenance', 'ai review', 'run e2e', 'merge on pass']) {
    const relevant = !label || label === 'run e2e' || label === 'merge on pass';
    const context = {
      github: {
        event_name: 'pull_request',
        event: { label: label ? { name: label } : undefined, pull_request: { number: 7 } },
        run_id: 100,
      },
      format: (_pattern: string, n: number) => `pr-${n}`,
      needs: { reuse: { result: relevant ? 'success' : 'skipped' } },
    };
    assert.equal(runInNewContext(group, context), relevant ? 'pr-7' : 100);
    assert.equal(runInNewContext(guard, context), relevant);
    assert.equal(runInNewContext(name, context) === 'validation', relevant);
  }
});

test('a stale approval cannot validate a changed head, withdrawn label or later full request', async () => {
  const script = workflow.match(/id: approval[\s\S]*?script: \|\n([\s\S]*?)\n {6}- name:/)?.[1];
  assert.ok(script);
  const pr = {
    number: 7,
    state: 'open',
    base: { ref: 'main' },
    head: { sha: 'tested' },
    labels: [{ name: 'merge on pass' }],
  };
  const full = { ...pr, labels: [...pr.labels, { name: 'run e2e' }] };
  async function approved(current: typeof pr, event = pr) {
    let output: boolean | undefined;
    await runInNewContext(`(async () => { ${script} })()`, {
      context: { payload: { pull_request: event } },
      github: { rest: { pulls: { get: async () => ({ data: current }) } } },
      core: {
        setOutput: (key: string, value: boolean) => {
          assert.equal(key, 'current');
          output = value;
        },
      },
    });
    return output;
  }
  assert.equal(await approved(pr), true);
  assert.equal(await approved(full, full), true);
  for (const current of [
    full,
    { ...pr, state: 'closed' },
    { ...pr, labels: [] },
    { ...pr, base: { ref: 'other' } },
    { ...pr, head: { sha: 'new' } },
  ])
    assert.equal(await approved(current), false);
});

test('only approval or a full test request starts PR E2E', () => {
  const expression = workflow.match(/^\s+E2E_REQUESTED: \$\{\{ (steps\..+) \}\}$/m)?.[1];
  assert.ok(expression);
  assert.match(
    workflow,
    /FORCE_FULL: \$\{\{ contains\(github.event.pull_request.labels.\*.name, 'run e2e'\) \}\}/,
  );
  assert.match(
    workflow,
    /MERGE_APPROVED: \$\{\{ contains\(github.event.pull_request.labels.\*.name, 'merge on pass'\) \}\}/,
  );
  for (const event of ['pull_request', 'push', 'workflow_dispatch', 'merge_group']) {
    for (const labels of [
      [],
      ['maintenance'],
      ['run e2e'],
      ['merge on pass'],
      ['run e2e', 'merge on pass'],
    ]) {
      for (const scope of ['full', 'docs', 'web', 'site', 'server', 'specs']) {
        const requested = runInNewContext(
          expression.replaceAll('github.event.pull_request.labels.*.name', 'labels'),
          {
            github: { event_name: event },
            steps: { scope: { outputs: { scope } } },
            labels,
            contains: (values: string[], value: string) => values.includes(value),
          },
        );
        assert.equal(
          requested,
          scope !== 'docs' &&
            (event !== 'pull_request' ||
              labels.includes('run e2e') ||
              labels.includes('merge on pass')),
        );
      }
    }
  }
});

test('Docker runs server integrations once and includes API tests for mixed web and spec changes', () => {
  assert.doesNotMatch(workflow, /dev\.sh test\s*$/m);
  const integrations = workflow.match(/- if: (.+)\n +run: \.\/scripts\/dev\.sh test --integration/);
  const api = workflow.match(/- if: (.+)\n +run: \.\/scripts\/dev\.sh e2e --project=api/);
  assert.ok(integrations && api);
  for (const scope of ['web', 'server', 'site', 'full', 'specs']) {
    for (const specs of ['', 'e2e/notes.spec.ts']) {
      for (const PROJECT of ['desktop', 'android', 'selected']) {
        for (const shard of [1, 2, 3]) {
          const context = {
            env: { PROJECT },
            matrix: { shard },
            needs: { reuse: { outputs: { scope, specs } } },
          };
          const last = PROJECT === 'android' && shard === 3;
          assert.equal(
            runInNewContext(integrations[1].replace('strategy.job-total', '3'), context),
            last && ['server', 'full'].includes(scope),
          );
          assert.equal(
            runInNewContext(api[1].replace('strategy.job-total', '3'), context),
            last && (scope !== 'web' || !!specs),
          );
        }
      }
    }
  }
});

test('the check runner only tests and builds affected packages', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'ci-check-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  for (const program of ['pnpm', 'node', 'python3']) {
    writeFileSync(join(path, program), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  }
  const run = (scope: string) =>
    spawnSync('bash', [new URL('./ci-check.sh', import.meta.url).pathname, scope], {
      cwd: path,
      encoding: 'utf8',
      env: { PATH: `${path}:${process.env.PATH}` },
    });
  const branding = [
    'branding/preview/derive-preview-icons.py --check',
    'branding/dev/derive-dev-icons.py --check',
    'branding/wordmark/compose-catch-lockups.py --icons-json branding/wordmark/wordmark-icon-inputs.json --output-dir apps/web/public/wordmark --check',
  ];
  const common = ['lint', 'typecheck', '--test scripts/*.test.ts'];
  for (const scope of ['full', 'docs', 'web', 'server', 'specs', 'site']) {
    const result = run(scope);
    assert.equal(result.status, 0);
    const [shared, ...commands] = result.stdout.trim().split('\n');
    assert.equal(shared, 'scripts/foundation.ts check --remote');
    if (scope === 'full' || scope === 'docs') assert.deepEqual(commands, [...branding, 'check']);
    else if (scope === 'specs') assert.deepEqual(commands, common);
    else
      assert.deepEqual(commands, [
        ...(scope === 'server' ? [] : branding),
        ...common,
        `--filter @catch/${scope} test`,
        `--filter @catch/${scope} build`,
      ]);
  }
  assert.equal(run('unknown').status, 1);
});

test('all Postgres and FFmpeg suites are included by the Docker filter', () => {
  const paths = globSync('apps/server/src/**/*.test.ts');
  assert.ok(paths.length > 0);
  for (const path of paths) {
    if (/BACKUP_TEST_DATABASE_URL|spawnSync\('ffmpeg'/.test(readFileSync(path, 'utf8'))) {
      assert.ok(path.endsWith('.integration.test.ts'), path);
    }
  }
});
