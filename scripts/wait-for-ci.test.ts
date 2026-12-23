import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ciToReuse, passedCi, waitForCi } from './wait-for-ci.ts';

const sha = 'a'.repeat(40);
const run = {
  id: 1,
  head_sha: sha,
  head_branch: 'main',
  path: '.github/workflows/ci.yml',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  html_url: 'https://github.com/example/catch/actions/runs/1',
};
const jobs = ['check', 'e2e (desktop)', 'e2e (android)'].map((name) => ({
  name,
  status: 'completed',
  conclusion: 'success',
}));

test('a release waits for CI to appear and finish, then reuses all three successful jobs', async () => {
  let time = 0;
  let calls = 0;
  let inspected = 0;
  const url = await waitForCi(sha, {
    runs: async () => ({
      workflow_runs:
        calls++ === 0 ? [] : [{ ...run, status: calls < 4 ? 'in_progress' : 'completed' }],
    }),
    jobs: async (id) => {
      assert.equal(id, run.id);
      inspected++;
      return { jobs };
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  });
  assert.equal(url, run.html_url);
  assert.equal(calls, 4);
  assert.equal(inspected, 1);
});

test('other commits, branches, events and workflows cannot satisfy release CI', async () => {
  for (const other of [
    { head_sha: 'b'.repeat(40) },
    { head_branch: 'feature' },
    { event: 'pull_request' },
    { path: '.github/workflows/release.yml' },
  ]) {
    let time = 0;
    await assert.rejects(
      waitForCi(sha, {
        runs: async () => ({ workflow_runs: [{ ...run, ...other }] }),
        jobs: async () => {
          assert.fail('Unrelated CI must not be inspected');
        },
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
        timeoutMs: 1,
      }),
      /Timed out waiting for CI/,
    );
  }
});

test('failed, cancelled or skipped CI without a previous pass blocks a release', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    await assert.rejects(
      waitForCi(sha, {
        runs: async () => ({ workflow_runs: [{ ...run, conclusion }] }),
        jobs: async () => {
          assert.fail('Unsuccessful CI must not be reused');
        },
      }),
      /CI did not pass/,
    );
  }
});

test('an untested commit requests CI once on its tag after allowing push CI to appear', async () => {
  let time = 0;
  let requests = 0;
  const url = await waitForCi(sha, {
    runs: async () => ({
      workflow_runs:
        time < 90_000
          ? []
          : [{ ...run, event: 'workflow_dispatch', head_branch: 'v0.2.2-preview' }],
    }),
    jobs: async () => ({ jobs }),
    start: async () => {
      assert.equal(time, 60_000);
      requests++;
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  });
  assert.equal(url, run.html_url);
  assert.equal(requests, 1);
});

test('CI reuse finds the actual tested run behind duplicate requests with skipped jobs', async () => {
  const input = {
    workflow_runs: [
      { ...run, id: 2, event: 'workflow_dispatch', head_branch: 'v0.2.2-preview' },
      run,
    ],
  };
  const readJobs = async (id: number) => ({ jobs: id === 1 ? jobs : [] });
  assert.equal(await passedCi(sha, input, readJobs), run.html_url);
  assert.equal(await waitForCi(sha, { runs: async () => input, jobs: readJobs }), run.html_url);
});

test('an existing push CI run is awaited without requesting another one', async () => {
  let time = 0;
  assert.equal(
    await waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [{ ...run, status: time < 90_000 ? 'in_progress' : 'completed' }],
      }),
      jobs: async () => ({ jobs }),
      start: async () => {
        assert.fail('Existing CI must not be dispatched again');
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }),
    run.html_url,
  );
});

test('an overall green run must include successful checks and both E2E projects', async () => {
  for (const required of jobs) {
    for (const invalid of [
      jobs.filter((job) => job !== required),
      jobs.map((job) => (job === required ? { ...job, conclusion: 'skipped' } : job)),
      jobs.map((job) => (job === required ? { ...job, status: 'in_progress' } : job)),
    ]) {
      await assert.rejects(
        waitForCi(sha, {
          runs: async () => ({ workflow_runs: [run] }),
          jobs: async () => ({ jobs: invalid }),
        }),
        /CI did not pass/,
      );
    }
  }
});

test('an E2E-exempt push that skipped E2E is tested on the release tag', async () => {
  let time = 0;
  let requests = 0;
  const tagged = { ...run, id: 2, event: 'workflow_dispatch', head_branch: 'v0.2.2-preview' };
  const url = await waitForCi(sha, {
    runs: async () => ({
      workflow_runs: [
        ...(requests && time >= 30_000
          ? [{ ...tagged, status: time < 90_000 ? 'in_progress' : 'completed' }]
          : []),
        run,
      ],
    }),
    jobs: async (id) => ({ jobs: id === tagged.id ? jobs : jobs.slice(0, 1) }),
    start: async () => {
      assert.equal(time, 0);
      requests++;
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  });
  assert.equal(url, tagged.html_url);
  assert.equal(requests, 1);
});

test('a requested run that fails blocks the release instead of being requested again', async () => {
  let time = 0;
  let requests = 0;
  await assert.rejects(
    waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [
          ...(requests
            ? [{ ...run, id: 2, event: 'workflow_dispatch', conclusion: 'failure' }]
            : []),
          run,
        ],
      }),
      jobs: async () => ({ jobs: jobs.slice(0, 1) }),
      start: async () => {
        requests++;
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }),
    /CI did not pass/,
  );
  assert.equal(requests, 1);
});

test('CI that never finishes times out without starting replacement checks', async () => {
  let time = 0;
  await assert.rejects(
    waitForCi(sha, {
      runs: async () => ({ workflow_runs: [{ ...run, status: 'in_progress', conclusion: null }] }),
      jobs: async () => {
        assert.fail('Running CI must not be reused');
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      timeoutMs: 10,
    }),
    /Timed out waiting for CI/,
  );
});

test('a queued duplicate does not retry failed CI, but an explicit rerun can', async () => {
  const input = {
    workflow_runs: [
      { ...run, conclusion: 'failure' },
      { ...run, id: 2, status: 'in_progress', conclusion: null },
    ],
  };
  const readJobs = async () => {
    assert.fail('There is no successful run to inspect');
  };
  await assert.rejects(ciToReuse(sha, input, readJobs, 2, 1), /Rerun the failed CI explicitly/);
  assert.equal(await ciToReuse(sha, input, readJobs, 2, 2), null);
});

test('a green tree reuse without a verified full PR run dispatches full CI once', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const pr = { ...run, id: 2, event: 'pull_request' };
  const release = { ...run, id: 3, event: 'workflow_dispatch', head_branch: 'v1.0.0' };
  const reused = [
    ...jobs.map((job) => ({ ...job, conclusion: 'skipped' })),
    { name: 'validation', status: 'completed', conclusion: 'success' },
  ];
  let dispatched = 0;
  const input = { workflow_runs: [pr, run] };
  const read = async (id: number) => ({ jobs: id === run.id ? reused : jobs });
  assert.equal(await ciToReuse(sha, input, read, 3, 1), null);
  assert.equal(
    await waitForCi(sha, {
      runs: async () => (dispatched ? { workflow_runs: [release, pr, run] } : input),
      jobs: read,
      verifyPr: async () => {
        throw new Error('PR lookup unavailable');
      },
      start: async () => {
        dispatched++;
      },
      sleep: async () => {},
    }),
    release.html_url,
  );
  assert.equal(dispatched, 1);
  assert.match(String(log.mock.calls[0].arguments[0]), /PR lookup unavailable/);
});

test('a verified PR run replaces neither pending nor failed CI on the commit', async () => {
  const retry = { ...run, id: 2, event: 'workflow_dispatch', html_url: 'https://example.com/2' };
  for (const conclusion of ['failure', 'cancelled', 'success']) {
    let polls = 0;
    const waiting = waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [
          run,
          polls++ === 0
            ? { ...retry, status: 'in_progress', conclusion: null }
            : { ...retry, conclusion },
        ],
      }),
      jobs: async (id) => ({ jobs: id === retry.id ? jobs : [] }),
      verifyPr: async () => assert.fail('CI on the commit itself comes first'),
      start: async () => assert.fail('Failed CI is never requested again'),
      sleep: async () => {},
    });
    if (conclusion === 'success') assert.equal(await waiting, retry.html_url);
    else await assert.rejects(waiting, /CI did not pass/);
    assert.equal(polls, 2);
  }
});

test('a release accepts the tagged squash’s PR only with full CI on its base and tree', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'catch-release-ci-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-qm', 'base', '--allow-empty');
  const parent = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'file'), '');
  git('add', 'file');
  git('commit', '-qm', 'squash');
  const commit = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const head = 'b'.repeat(40);
  const merge = 'c'.repeat(40);
  const pr = {
    number: 7,
    base: { ref: 'main' },
    head: { sha: head },
    merged_at: 'today',
    merge_commit_sha: commit,
  };
  const approval = { ...run, id: 2, event: 'pull_request', head_sha: head };
  // Main's own run was green with skipped jobs, having reused the PR's result.
  writeFileSync(
    join(cwd, 'gh'),
    `#!/bin/sh
case "$*" in
  *"runs?head_sha=${commit}"*) echo '[{"workflow_runs":[${JSON.stringify({ ...run, head_sha: commit })}]}]' ;;
  *runs/1/jobs*) echo '[{"jobs":[]}]' ;;
  *commits/${commit}/pulls) echo '[${JSON.stringify(pr)}]' ;;
  *"runs?event=pull_request&head_sha=${head}"*) echo '{"workflow_runs":[${JSON.stringify(approval)}]}' ;;
  *runs/2/jobs*) cat jobs.json ;;
  *"POST repos/example/catch/actions/workflows/ci.yml/dispatches -f ref=$GITHUB_REF_NAME") echo 'Requested full CI' >&2; exit 1 ;;
  *) echo "Unexpected request $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const passed = (name: string) => ({ name, status: 'completed', conclusion: 'success' });
  const release = (tag: string, scope: string, base = parent, e2e = jobs.slice(1)) => {
    const marker = `Validated PR 7 on ${base} with tree ${tree} using ${scope} at ${merge}`;
    const gate = { ...passed('validation'), steps: [passed(marker)] };
    const check = { ...passed('check'), steps: [passed(`Full CI for PR 7 at ${merge}`)] };
    writeFileSync(join(cwd, 'jobs.json'), JSON.stringify({ jobs: [gate, check, ...e2e] }));
    return spawnSync(process.execPath, [new URL('./wait-for-ci.ts', import.meta.url).pathname], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'example/catch',
        GITHUB_REF_NAME: tag,
        GITHUB_SHA: commit,
      },
    });
  };
  for (const tag of ['v1.2.3', 'v1.2.3-preview']) {
    const accepted = release(tag, 'full');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /github\.com\/example\/catch\/actions\/runs\/2/);
  }
  // The stub stops at the request for full CI on the tag.
  for (const scope of ['web', 'server', 'site', 'specs']) {
    assert.match(release('v1.2.3', scope).stderr, /Requested full CI/, scope);
  }
  assert.match(release('v1.2.3', 'full', head).stderr, /Requested full CI/, 'another base');
  const skipped = [jobs[1], { ...jobs[2], conclusion: 'skipped' }];
  assert.match(release('v1.2.3', 'full', parent, skipped).stderr, /Requested full CI/);
});
