import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/e2e.yml', import.meta.url), 'utf8');

test('the workflow only starts by hand, reads only, and writes no cache', () => {
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n {4}inputs:\n/m);
  assert.doesNotMatch(workflow, /^ {2}(push|pull_request|schedule|workflow_call|workflow_run)\b/m);
  assert.deepEqual(workflow.match(/^ *permissions:\n.*\n/gm), ['permissions:\n  contents: read\n']);
  assert.doesNotMatch(workflow, /secrets\.|cache-to:|^ *cache:|actions\/cache@/m);
  assert.match(workflow, /cache-binary: false/);
});

test('inputs only reach the shell through the environment', () => {
  const lines = workflow.split('\n').filter((line) => line.includes('inputs.'));
  for (const line of lines) assert.match(line, /^(run-name| {2}[A-Z_\d]+): /, line);
});

test('a machine runs as many tests at once as a CI shard', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const shard = ci.match(/dev\.sh e2e --project=\$PROJECT --shard=.* --workers=(\d+)\b/m)?.[1];
  assert.ok(shard);
  assert.equal(workflow.match(/^ {2}WORKERS: (\d+)$/m)?.[1], shard);
});

test('no job takes a name that CI, a release or branch protection looks for', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const jobs = (text: string) => {
    const body = text.slice(text.indexOf('\njobs:'));
    return [...body.matchAll(/^ {2}([\w-]+):$|^ {4}name: (.+)$/gm)].map((m) => m[1] ?? m[2]);
  };
  const taken = jobs(ci);
  assert.ok(taken.includes('check') && taken.includes('e2e (desktop)'));
  assert.ok(jobs(workflow).length >= 6);
  for (const name of jobs(workflow)) {
    assert.ok(!taken.includes(name), name);
    assert.doesNotMatch(name, /validation|checks/);
  }
});

// The build is a command, so the test above, which looks for the input of an action, misses it.
test('the build of chosen E2E tests writes no cache', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(ci, /--cache-to\b/);
  assert.match(workflow, /--cache-from\b/);
  assert.doesNotMatch(workflow, /--cache-to\b/);
});

const ciWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const ciSteps = ciWorkflow.split(/\n {6}- /);

test('CI and chosen tests build the app once and start that build on every machine', () => {
  for (const text of [ciWorkflow, workflow])
    assert.equal(text.match(/--build-arg E2E_SOURCE=1 --tag catch:e2e/g)?.length, 1);
  assert.match(ciWorkflow, /\n {10}CATCH_E2E_IMAGE: catch:e2e\n/);
  assert.match(workflow, /CATCH_E2E_IMAGE: \$\{\{ .*'catch:e2e'/);
  // Without the build, a job that tests it would be skipped, which `validation` does not accept.
  for (const job of ['e2e-desktop', 'e2e-android', 'e2e-selected']) {
    assert.match(
      ciWorkflow,
      new RegExp(`\\n {2}${job}:\\n {4}name: .+\\n {4}needs: \\[reuse, e2e-build\\]\\n`),
    );
  }
});

test('every browser step in CI says which build it tests', () => {
  const steps = ciSteps.filter((step) => /dev\.sh e2e |repeat-failures\.ts/.test(step));
  assert.equal(steps.length, 5);
  for (const step of steps) {
    const stack = step.includes('desktop-development') ? 'development' : 'production';
    assert.match(step, new RegExp(`\\n {10}CATCH_STACK: ${stack}\\n`), step);
  }
});

test('tests that need the development server run in CI, and both layouts wait for them', () => {
  const steps = ciSteps.filter((step) => step.includes('--project=desktop-development'));
  assert.equal(steps.length, 1);
  assert.match(steps[0], / --project=android-development /);
  // Failed integration tests on the same machine don't hide them.
  assert.match(
    steps[0],
    /^if: \$\{\{ !cancelled\(\) && steps\.development\.outcome == 'success' && /,
  );
  assert.match(ciWorkflow, /\n {12}development\) development=true production=false ;;\n/);
  for (const layout of ['desktop', 'android']) {
    assert.match(
      ciWorkflow,
      new RegExp(`needs: \\[reuse, e2e-${layout}, e2e-development\\]\\n {4}if: always\\(\\)`),
    );
    assert.ok(
      ciWorkflow.includes(
        `"\${{ needs.e2e-${layout}.result }} \${{ needs.e2e-development.result }}" = 'success success'`,
      ),
    );
  }
});

test('a release never gets the files that only tests need', () => {
  const release = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(release, /E2E_SOURCE|e2e-image|catch:e2e/);
});
