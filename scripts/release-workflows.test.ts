import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { promotePreviewTag } from './release.ts';

function stepLines(file: string, name: string) {
  const lines = readFileSync(
    new URL(`../.github/workflows/${file}`, import.meta.url),
    'utf8',
  ).split('\n');
  const step = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(step, -1, `Missing step: ${name}`);
  const indent = lines[step].length - lines[step].trimStart().length;
  const end = lines.findIndex(
    (line, index) =>
      index > step &&
      line.trim() !== '' &&
      !line.trimStart().startsWith('#') &&
      !line.startsWith(' '.repeat(indent + 1)),
  );
  return lines.slice(step, end === -1 ? undefined : end);
}

function stepBody(file: string, name: string, key: 'run' | 'script') {
  const lines = stepLines(file, name);
  const body = lines.findIndex((line) => line.trim() === `${key}: |`);
  assert.notEqual(body, -1, `Missing ${key} body: ${name}`);
  const indent = lines[body].length - lines[body].trimStart().length + 2;
  const end = lines.findIndex(
    (line, index) => index > body && line.trim() !== '' && !line.startsWith(' '.repeat(indent)),
  );
  return lines
    .slice(body + 1, end === -1 ? undefined : end)
    .map((line) => line.slice(indent))
    .join('\n');
}

function stepValues(
  file: string,
  name: string,
  key: 'env' | 'with',
  bindings: Record<string, string>,
) {
  const lines = stepLines(file, name);
  const section = lines.findIndex((line) => line.trim() === `${key}:`);
  if (section === -1) return {};
  const indent = lines[section].length - lines[section].trimStart().length + 2;
  const values: Record<string, string> = {};
  for (const line of lines.slice(section + 1)) {
    if (!line.trim()) continue;
    if (!line.startsWith(' '.repeat(indent))) break;
    const field = /^([\w-]+): (.*)$/.exec(line.slice(indent));
    assert.ok(field, `Unsupported ${key} field: ${line}`);
    const expression = /^\$\{\{ (.+) \}\}$/.exec(field[2]);
    if (expression) {
      assert.ok(Object.hasOwn(bindings, expression[1]), `Missing binding: ${expression[1]}`);
    }
    values[field[1]] = expression ? bindings[expression[1]] : field[2];
  }
  return values;
}

test('Site deploys on releases, not pushes to main, and builds the latest stable tag', () => {
  const workflow = readFileSync(new URL('../.github/workflows/site.yml', import.meta.url), 'utf8');
  assert.match(workflow, /\n {2}workflow_dispatch:\n/);
  assert.doesNotMatch(workflow, /branches:/);
  assert.doesNotMatch(workflow, /paths:/);
  assert.match(workflow, /\n {2}push:\n(?: {4}#.*\n)* {4}tags: \['v\*'\]\n/);
  assert.match(workflow, /\n {2}release:\n {4}types: \[published\]\n/);
  assert.doesNotMatch(workflow, /\n {2}workflow_run:/);
  assert.match(workflow, /ref: main\n\s+fetch-depth: 0\n\s+fetch-tags: true\n/);
  const pick = /\n {10}tag=\$\((.+)\)\n/.exec(workflow)?.[1];
  assert.ok(pick, 'Missing stable tag selection');
  const repo = mkdtempSync(join(tmpdir(), 'catch-site-tag-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '--quiet');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'init',
    );
    // A text sort would put v0.9.1 above v0.10.0, and v0.10.1-preview above both.
    for (const tag of ['v0.9.0', 'v0.9.1', 'v0.10.0', 'v0.10.1-preview', 'v0.10.1-rc', 'v1.0'])
      git('tag', tag);
    const picked = execFileSync('bash', ['-o', 'pipefail', '-c', `tag=$(${pick}); echo "$tag"`], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    assert.equal(picked, 'v0.10.0');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  assert.match(workflow, /git checkout --quiet --detach "refs\/tags\/\$tag"\n/);
  assert.match(workflow, /SITE_CHANGELOG: required/);
  const condition = /\n {4}if: (.+)\n/.exec(workflow)?.[1];
  assert.ok(condition, 'Missing site deployment condition');
  for (const enabled of ['true', 'false', '']) {
    assert.equal(
      runInNewContext(condition, { vars: { CLOUDFLARE_SITE_ENABLED: enabled } }),
      enabled === 'true',
    );
  }
});

test('Release refreshes Site only after publication for enabled dispatched releases', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  const job = /\n {2}refresh-site:\n([\s\S]+?)(?=\n {2}\w|$)/.exec(workflow)?.[1];
  assert.ok(job, 'Missing changelog refresh job');
  assert.match(job, / {4}needs: publish\n/);
  assert.match(job, / {4}permissions:\n {6}actions: write\n/);
  assert.doesNotMatch(job, /contents: write|packages: write|actions\/checkout|pnpm/);
  assert.doesNotMatch(job, /always\(\)|continue-on-error/);
  const condition = /\n {4}if: (.+)\n/.exec(job)?.[1];
  assert.ok(condition, 'Missing changelog refresh condition');
  for (const enabled of ['true', 'false', '']) {
    for (const event of ['workflow_dispatch', 'push']) {
      assert.equal(
        runInNewContext(condition, {
          vars: { CLOUDFLARE_SITE_ENABLED: enabled },
          github: { event_name: event },
        }),
        enabled === 'true' && event === 'workflow_dispatch',
      );
    }
  }
});

test('Release dispatches Site on main and exposes dispatch failures for independent retry', async () => {
  for (const fails of [false, true]) {
    const calls: Record<string, unknown>[] = [];
    const summary: string[] = [];
    const core = {
      summary: {
        addRaw: (text: string) => {
          summary.push(text);
          return core.summary;
        },
        write: async () => {},
      },
    };
    const result = runInNewContext(
      `(async () => { ${stepBody('release.yml', 'Refresh published changelog', 'script')} })()`,
      {
        context: { ...context, ref: 'refs/tags/v0.7.0-preview' },
        core,
        github: {
          rest: {
            actions: {
              createWorkflowDispatch: async (input: Record<string, unknown>) => {
                calls.push(structuredClone(input));
                if (fails) throw new Error('GitHub dispatch unavailable');
              },
            },
          },
        },
      },
    ) as Promise<void>;
    if (fails) {
      await assert.rejects(result, /GitHub dispatch unavailable/);
      assert.deepEqual(summary, [], 'A failed dispatch must not report success');
    } else {
      await result;
      assert.match(summary.join(''), /Requested Site on main/);
      assert.match(summary.join(''), /release artifacts are already published/);
    }
    assert.deepEqual(calls, [{ ...context.repo, workflow_id: 'site.yml', ref: 'main' }]);
  }
});

// GitHub drops a job output that contains a secret's value, and the documented key alias
// is "catch", so these names must be built in the jobs that use them.
test('Release names the image and APK without passing them between jobs', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(workflow, /needs\.version\.outputs\.(image|apk)/);
  assert.match(workflow, /RELEASE_APK: catch-\$\{\{ needs\.version\.outputs\.version \}\}\.apk\n/);
  assert.match(workflow, /outputs: type=image,name=\$\{\{ env\.IMAGE \}\},push-by-digest=true/);
  assert.equal(workflow.split('- name: Name image\n').length - 1, 3);

  const directory = mkdtempSync(join(tmpdir(), 'catch-release-'));
  try {
    const GITHUB_ENV = join(directory, 'env');
    writeFileSync(GITHUB_ENV, '');
    const result = spawnSync('bash', ['-e', '-c', stepBody('release.yml', 'Name image', 'run')], {
      env: { PATH: process.env.PATH, GITHUB_ENV, GITHUB_REPOSITORY: 'Iiloni/Catch' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(GITHUB_ENV, 'utf8'), 'IMAGE=ghcr.io/iiloni/catch\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('APK builds retry transient downloads, preserve failure codes and stop after three attempts', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'catch-apk-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(
    join(directory, 'gradlew'),
    `#!/bin/bash
attempt=$(cat "$RUNNER_TEMP/attempt" 2>/dev/null || echo 0)
attempt=$((attempt + 1))
echo "$attempt" > "$RUNNER_TEMP/attempt"
printf '%s\\n' "$@" > "$RUNNER_TEMP/arguments"
if [[ "$MODE" == recover && "$attempt" == 2 ]]; then exit 0; fi
if [[ "$MODE" == permanent ]]; then echo 'Compilation failed'; else echo 'Read timed out'; fi
exit 17
`,
    { mode: 0o755 },
  );
  assert.match(stepLines('release.yml', 'Build signed APK').join('\n'), /shell: bash/);
  for (const [MODE, attempts, status] of [
    ['recover', 2, 0],
    ['timeout', 3, 17],
    ['permanent', 1, 17],
  ] as const) {
    rmSync(join(directory, 'attempt'), { force: true });
    const result = spawnSync(
      'bash',
      ['-e', '-o', 'pipefail', '-c', stepBody('release.yml', 'Build signed APK', 'run')],
      {
        cwd: directory,
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          RUNNER_TEMP: directory,
          MODE,
          RELEASE_TASK: 'assemblePreviewRelease',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(readFileSync(join(directory, 'attempt'), 'utf8').trim(), String(attempts));
    assert.equal(
      readFileSync(join(directory, 'arguments'), 'utf8'),
      'assemblePreviewRelease\n--no-daemon\n--no-configuration-cache\n',
    );
  }
});

test('native image builds use separate runners and caches and merge only after both succeed', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /arch: amd64\n +runner: ubuntu-24.04\n/);
  assert.match(workflow, /arch: arm64\n +runner: ubuntu-24.04-arm\n/);
  assert.match(workflow, /runs-on: \$\{\{ matrix.runner \}\}/);
  assert.doesNotMatch(workflow, /setup-qemu-action/);
  assert.match(workflow, /platforms: linux\/\$\{\{ matrix.arch \}\}/);
  assert.match(workflow, /cache-from: type=gha,scope=release-image-\$\{\{ matrix.arch \}\}/);
  assert.match(workflow, /cache-to: type=gha,scope=release-image-\$\{\{ matrix.arch \}\},mode=max/);
  assert.match(workflow, /image:\n +needs: \[version, image-build\]/);
  assert.match(workflow, /digest: \$\{\{ steps.merge.outputs.digest \}\}/);
  assert.match(workflow, /publish:\n +needs: \[version, android, image\]/);
});

test('Release repeats downloads from Docker Hub, and never a step that publishes', (t) => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  const repeated = workflow.split('\n').filter((line) => line.includes('retry-docker-hub.sh'));
  const inspect = './scripts/retry-docker-hub.sh docker buildx inspect --bootstrap release';
  assert.deepEqual(
    repeated.map((line) => line.trim()),
    [
      inspect,
      './scripts/retry-docker-hub.sh docker buildx build --platform "$PLATFORM" \\',
      inspect,
      inspect,
    ],
  );
  // Each builder is there before the action looks for it, and before the job signs in to push.
  const order =
    /Fetch the builder|setup-buildx-action@.*\n(?: +if: .*\n)? +with:\n +name: release\n|login-action@/g;
  assert.deepEqual(
    [...workflow.matchAll(order)].map(([match]) => match.split('@')[0]),
    Array(3).fill(['Fetch the builder', 'setup-buildx-action', 'login-action']).flat(),
  );

  const root = join(import.meta.dirname, '..');
  const directory = mkdtempSync(join(tmpdir(), 'catch-base-images-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, 'docker'),
    '#!/bin/sh\necho "$*" >> "$RUNNER_TEMP/calls"\n[ "$2" != "$FAILS" ]\n',
    {
      mode: 0o755,
    },
  );
  const step = 'Fetch the builder and the base images';
  const body = stepBody('release.yml', step, 'run');
  // Without `--norc`, bash can load a profile that puts the real `docker` first.
  const run = (FAILS: string) => {
    rmSync(join(directory, 'base-images'), { recursive: true, force: true });
    rmSync(join(directory, 'calls'), { force: true });
    return spawnSync('bash', ['--norc', '-e', '-c', body], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        RUNNER_TEMP: directory,
        PLATFORM: 'linux/arm64',
        FAILS,
      },
      encoding: 'utf8',
    });
  };
  // Without a builder there is no release. Without the base images, the build still gets its turn.
  assert.equal(run('inspect').status, 1);
  const unfetched = run('build');
  assert.equal(unfetched.status, 0, unfetched.stderr);
  assert.match(unfetched.stdout, /^::warning::The base images are not here yet/m);
  const result = run('');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /::warning::/);
  const calls = readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n');
  assert.equal(calls.length, 3);
  assert.match(calls[2], /--platform linux\/arm64 --output type=cacheonly \S+\/base-images$/);
  assert.doesNotMatch(calls.join('\n'), /push|--tag|cache-to/);

  // Whatever the Dockerfile builds on and doesn't build itself has to be fetched.
  const stages = new Set<string>();
  const images: string[] = [];
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  for (const [, image, name] of dockerfile.matchAll(
    /^(?:FROM (?:--\S+ )*|COPY .*--from=)(\S+)(?: AS (\S+))?/gm,
  )) {
    if (!stages.has(image)) images.push(image);
    if (name) stages.add(name);
  }
  assert.ok(images.length >= 2);
  assert.deepEqual(readFileSync(join(directory, 'base-images/Dockerfile'), 'utf8').split('\n'), [
    dockerfile.split('\n')[0],
    'FROM scratch',
    ...images.map((image) => `COPY --from=${image} /etc/os-release /${image}/`),
    '',
  ]);
  assert.match(dockerfile, /^# syntax=docker\/dockerfile:/);
});

test('image manifest combines both digests, returns its digest and refuses incomplete builds', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'catch-image-merge-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const digests = join(directory, 'image-digests');
  mkdirSync(digests);
  writeFileSync(
    join(directory, 'docker'),
    `#!/bin/bash
if [[ "$3" == create ]]; then printf '%s\\n' "$@" > "$RUNNER_TEMP/docker-arguments"; fi
if [[ "$3" == inspect ]]; then echo 'sha256:${'c'.repeat(64)}'; fi
`,
    { mode: 0o755 },
  );
  for (const count of [0, 1, 2]) {
    if (count) writeFileSync(join(digests, (count === 1 ? 'a' : 'b').repeat(64)), '');
    const result = spawnSync(
      'bash',
      [
        '-e',
        '-o',
        'pipefail',
        '-c',
        stepBody('release.yml', 'Publish exact multi-platform image', 'run'),
      ],
      {
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: join(directory, 'output'),
          IMAGE: 'ghcr.io/iiloni/catch',
          VERSION: '0.7.5-preview',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, count === 2 ? 0 : 1, result.stdout + result.stderr);
    if (count < 2) {
      assert.equal(existsSync(join(directory, 'docker-arguments')), false);
    }
  }
  assert.deepEqual(readFileSync(join(directory, 'docker-arguments'), 'utf8').trim().split('\n'), [
    'buildx',
    'imagetools',
    'create',
    '--tag',
    'ghcr.io/iiloni/catch:0.7.5-preview',
    `ghcr.io/iiloni/catch@sha256:${'a'.repeat(64)}`,
    `ghcr.io/iiloni/catch@sha256:${'b'.repeat(64)}`,
  ]);
  assert.equal(
    readFileSync(join(directory, 'output'), 'utf8'),
    `digest=sha256:${'c'.repeat(64)}\n`,
  );
});

test('Release rejects branch refs even when their name looks like a release tag', () => {
  const script = stepBody('release.yml', 'Require a release tag', 'run');
  for (const REF_TYPE of ['branch', '', 'tag']) {
    const result = spawnSync('bash', ['-e', '-c', script], {
      env: {
        PATH: process.env.PATH,
        ...stepValues('release.yml', 'Require a release tag', 'env', {
          'github.ref_type': REF_TYPE,
          'github.ref_name': 'v1.2.3',
        }),
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, REF_TYPE === 'tag' ? 0 : 1, result.stderr);
  }
});

test('preparation executes the trusted helper even when the target replaces release code', (t) => {
  const checkout = stepValues('tag-release.yml', 'Checkout trusted release helper', 'with', {
    'steps.trusted.outputs.sha': 'c'.repeat(40),
    'github.sha': 'd'.repeat(40),
  });
  assert.equal(checkout.ref, 'c'.repeat(40), 'Helper must come from the trusted commit');
  const cwd = mkdtempSync(join(tmpdir(), 'catch-release-target-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GITHUB_OUTPUT: undefined,
    GITHUB_WORKSPACE: fileURLToPath(new URL('../', import.meta.url)),
    ...stepValues('tag-release.yml', 'Create annotated release tag', 'env', {
      'inputs.channel': 'preview',
      'inputs.version_type': 'minor',
    }),
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.com');
  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'scripts/release.sh'), '#!/bin/bash\ntouch executed\nexit 1\n');
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"preinstall":"touch executed"}}');
  git('add', '.');
  git('-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Untrusted target');
  const head = git('rev-parse', 'HEAD');
  const result = spawnSync(
    'bash',
    ['-e', '-c', stepBody('tag-release.yml', 'Create annotated release tag', 'run')],
    {
      cwd,
      env,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(cwd, 'executed')), false);
  assert.equal(git('cat-file', '-t', 'v0.1.0-preview'), 'tag');
  assert.equal(git('rev-parse', 'v0.1.0-preview^{commit}'), head);
});

const context = {
  repo: { owner: 'iiloni', repo: 'catch' },
  sha: 'a'.repeat(40),
};

// Octokit's request errors carry the HTTP status and append a documentation link.
const httpError = (status: number, message: string) =>
  Object.assign(new Error(`${message} - https://docs.github.com/rest/git/refs`), { status });
const collision = () => httpError(422, 'Reference already exists');
const refused = () => httpError(403, 'Resource not accessible by integration');

function fakeSummary() {
  let buffer = '';
  const written: string[] = [];
  const summary = {
    addRaw: (text: string) => {
      buffer += text;
      return summary;
    },
    write: async () => {
      written.push(buffer);
      buffer = '';
    },
  };
  return { summary, written };
}

function assertManualFallback(written: string[], tag: string, commit: string) {
  assert.equal(written.length, 1);
  assert.match(written[0], /likely cause is that files in `\.github\/workflows` differ/);
  assert.match(written[0], /created no tag and started no release/);
  assert.match(written[0], /Rerunning it will not help while the workflow files still differ/);
  assert.equal(
    /\n```bash\n([\s\S]+?)\n```\n/.exec(written[0])?.[1],
    [
      'git fetch origin --tags',
      `git tag -a -m "Catch ${tag.slice(1)}" ${tag} ${commit}`,
      `git push origin ${tag}`,
    ].join('\n'),
  );
}

function publish(tag: string, refError?: Error) {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const { summary, written } = fakeSummary();
  const github = {
    rest: {
      git: {
        createTag: async (input: Record<string, unknown>) => {
          calls.push({ method: 'createTag', input: structuredClone(input) });
          return { data: { sha: 'b'.repeat(40) } };
        },
        createRef: async (input: Record<string, unknown>) => {
          calls.push({ method: 'createRef', input: structuredClone(input) });
          if (refError) throw refError;
        },
      },
    },
  };
  return {
    calls,
    written,
    result: runInNewContext(
      `(async () => { ${stepBody('tag-release.yml', 'Publish annotated release tag', 'script')} })()`,
      {
        github,
        core: { summary },
        context,
        process: {
          env: stepValues('tag-release.yml', 'Publish annotated release tag', 'env', {
            'needs.prepare.outputs.tag': tag,
            'github.ref_name': 'main',
          }),
        },
      },
    ) as Promise<void>,
  };
}

test('privileged publication annotates the dispatch commit and references the tag object', async () => {
  const { result, calls } = publish('v1.2.3-preview');
  await result;
  assert.deepEqual(calls, [
    {
      method: 'createTag',
      input: {
        ...context.repo,
        tag: 'v1.2.3-preview',
        message: 'Catch 1.2.3-preview',
        object: context.sha,
        type: 'commit',
        tagger: {
          name: 'github-actions[bot]',
          email: '41898282+github-actions[bot]@users.noreply.github.com',
        },
      },
    },
    {
      method: 'createRef',
      input: { ...context.repo, ref: 'refs/tags/v1.2.3-preview', sha: 'b'.repeat(40) },
    },
  ]);
});

test('invalid preparation output is rejected before any GitHub write', async () => {
  for (const tag of [
    '',
    'main',
    'v01.2.3',
    'v1.2.3-preview.1',
    'v1.2.3\n',
    `v${'1'.repeat(129)}.0.0`,
  ]) {
    const { result, calls } = publish(tag);
    await assert.rejects(result, /Invalid release tag/);
    assert.deepEqual(calls, []);
  }
});

test('a conflicting remote tag fails instead of overwriting the reference', async () => {
  const { result, calls, written } = publish('v1.2.3', collision());
  await assert.rejects(result, /Reference already exists/);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['createTag', 'createRef'],
  );
  assert.deepEqual(written, []);
});

test('a tag GitHub refuses to the workflow token fails with the manual fallback', async () => {
  for (const tag of ['v1.2.3', 'v1.2.3-preview']) {
    const { result, written } = publish(tag, refused());
    await assert.rejects(result, /refused to create v1\.2\.3.+No tag was created.+job summary/);
    assertManualFallback(written, tag, context.sha);
  }
});

test('Release is dispatched on the published tag rather than the selected branch', async () => {
  let dispatched: Record<string, unknown> | undefined;
  await runInNewContext(
    `(async () => { ${stepBody('tag-release.yml', 'Start release builds on the new tag', 'script')} })()`,
    {
      context,
      process: {
        env: stepValues('tag-release.yml', 'Start release builds on the new tag', 'env', {
          'needs.prepare.outputs.tag': 'v1.2.3',
          'github.ref_name': 'main',
        }),
      },
      github: {
        rest: {
          actions: {
            createWorkflowDispatch: async (input: Record<string, unknown>) => {
              dispatched = { ...input };
            },
          },
        },
      },
    },
  );
  assert.deepEqual(dispatched, { ...context.repo, workflow_id: 'release.yml', ref: 'v1.2.3' });
});

function promote(
  preview: string,
  options: {
    annotationDepth?: number;
    targetType?: string;
    missing?: boolean;
    refError?: Error;
    dispatchFailure?: boolean;
  } = {},
) {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const outputs: Record<string, string> = {};
  const commit = 'c'.repeat(40);
  let annotationDepth = options.annotationDepth ?? 0;
  const target = () => ({
    type: annotationDepth > 0 ? 'tag' : (options.targetType ?? 'commit'),
    sha: annotationDepth > 0 ? String(annotationDepth).padStart(40, '0') : commit,
  });
  const record = (method: string, input: Record<string, unknown>) => {
    calls.push({ method, input: structuredClone(input) });
  };
  const { summary, written } = fakeSummary();
  const github = {
    rest: {
      git: {
        getRef: async (input: Record<string, unknown>) => {
          record('getRef', input);
          if (options.missing) throw new Error('Reference not found');
          return { data: { object: target() } };
        },
        getTag: async (input: Record<string, unknown>) => {
          assert.equal(input.tag_sha, target().sha);
          record('getTag', input);
          annotationDepth--;
          return { data: { object: target() } };
        },
        createTag: async (input: Record<string, unknown>) => {
          record('createTag', input);
          return { data: { sha: 'b'.repeat(40) } };
        },
        createRef: async (input: Record<string, unknown>) => {
          record('createRef', input);
          if (options.refError) throw options.refError;
        },
      },
      actions: {
        createWorkflowDispatch: async (input: Record<string, unknown>) => {
          record('createWorkflowDispatch', input);
          if (options.dispatchFailure) throw new Error('Dispatch failed');
        },
      },
    },
  };
  const run = (name: string, env: Record<string, string>) =>
    runInNewContext(`(async () => { ${stepBody('promote-release.yml', name, 'script')} })()`, {
      context,
      github,
      core: {
        summary,
        setOutput: (key: string, value: string) => {
          outputs[key] = value;
        },
      },
      process: { env },
    }) as Promise<void>;
  const result = (async () => {
    await run(
      'Promote preview tag',
      stepValues('promote-release.yml', 'Promote preview tag', 'env', {
        'inputs.preview_tag': preview,
      }),
    );
    await run(
      'Start stable release builds',
      stepValues('promote-release.yml', 'Start stable release builds', 'env', {
        'steps.promotion.outputs.tag': outputs.tag,
      }),
    );
  })();
  return { calls, outputs, written, commit, result };
}

test('promotion preserves an earlier preview commit for lightweight and annotated tags', async () => {
  for (const annotationDepth of [0, 1, 2]) {
    const preview = 'v0.4.1-preview';
    const { result, calls, outputs, commit } = promote(preview, { annotationDepth });
    await result;
    const stable = promotePreviewTag(preview);
    assert.notEqual(commit, context.sha, 'Preview predates the workflow dispatch commit');
    assert.deepEqual(calls[0], {
      method: 'getRef',
      input: { ...context.repo, ref: `tags/${preview}` },
    });
    assert.equal(calls.filter(({ method }) => method === 'getTag').length, annotationDepth);
    assert.deepEqual(calls.slice(-3), [
      {
        method: 'createTag',
        input: {
          ...context.repo,
          tag: stable,
          message: 'Catch 0.4.1',
          object: commit,
          type: 'commit',
          tagger: {
            name: 'github-actions[bot]',
            email: '41898282+github-actions[bot]@users.noreply.github.com',
          },
        },
      },
      {
        method: 'createRef',
        input: { ...context.repo, ref: `refs/tags/${stable}`, sha: 'b'.repeat(40) },
      },
      {
        method: 'createWorkflowDispatch',
        input: { ...context.repo, workflow_id: 'release.yml', ref: stable },
      },
    ]);
    assert.deepEqual(outputs, { tag: stable });
  }
});

test('promotion rejects invalid preview inputs before accessing GitHub', async () => {
  for (const preview of [
    '',
    'main',
    'v1.2.3',
    'v01.2.3-preview',
    'v1.2.3-preview.1',
    'v1.2.3-preview+build',
    ' v1.2.3-preview',
    'v1.2.3-preview\n',
    'v1.2.3-preview;$(touch executed)',
    `v${'1'.repeat(129)}.0.0-preview`,
  ]) {
    const { result, calls } = promote(preview);
    await assert.rejects(result, /Enter a preview tag/);
    assert.deepEqual(calls, []);
  }
});

test('missing previews and tags pointing to non-commits cannot create a stable tag', async () => {
  for (const options of [{ missing: true }, { targetType: 'tree' }, { targetType: 'blob' }]) {
    const { result, calls, outputs } = promote('v1.2.3-preview', options);
    await assert.rejects(result, /Reference not found|must point to a commit/);
    assert.deepEqual(
      calls.map(({ method }) => method),
      ['getRef'],
    );
    assert.deepEqual(outputs, {});
  }
});

test('a stable tag collision stops promotion without dispatching or overwriting', async () => {
  const { result, calls, outputs, written } = promote('v1.2.3-preview', {
    refError: collision(),
  });
  await assert.rejects(result, /Reference already exists/);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['getRef', 'createTag', 'createRef'],
  );
  assert.deepEqual(outputs, {});
  assert.deepEqual(written, []);
});

test('a promotion GitHub refuses to the workflow token explains the manual fallback', async () => {
  const { result, calls, outputs, written, commit } = promote('v1.2.3-preview', {
    annotationDepth: 1,
    refError: refused(),
  });
  await assert.rejects(result, /refused to create v1\.2\.3,.+No tag was created.+job summary/);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['getRef', 'getTag', 'createTag', 'createRef'],
  );
  assert.deepEqual(outputs, {});
  assertManualFallback(written, 'v1.2.3', commit);
});

test('a 403 for another reason keeps its own message without the manual fallback', async () => {
  const limited = () => httpError(403, 'You have exceeded a secondary rate limit');
  for (const { result, written } of [
    promote('v1.2.3-preview', { refError: limited() }),
    publish('v1.2.3', limited()),
  ]) {
    await assert.rejects(result, /secondary rate limit/);
    assert.deepEqual(written, []);
  }
});

test('a failed release dispatch leaves the created stable tag available for recovery', async () => {
  const { result, calls, outputs } = promote('v1.2.3-preview', { dispatchFailure: true });
  await assert.rejects(result, /Dispatch failed/);
  assert.equal(calls.at(-1)?.method, 'createWorkflowDispatch');
  assert.deepEqual(outputs, { tag: 'v1.2.3' });
});

test('promotion requires the release switch before creating tags', () => {
  const script = stepBody('promote-release.yml', 'Require releases to be enabled', 'run');
  for (const ENABLED of ['false', '', 'true']) {
    const result = spawnSync('bash', ['-e', '-c', script], {
      env: { PATH: process.env.PATH, ENABLED },
      encoding: 'utf8',
    });
    assert.equal(result.status, ENABLED === 'true' ? 0 : 1, result.stderr);
  }
});

test('published notes list the changes ahead of the artifact details', (t) => {
  for (const name of ['Checkout version history', 'Checkout release history']) {
    const checkout = stepValues('release.yml', name, 'with', { 'github.sha': 'd'.repeat(40) });
    assert.equal(checkout['fetch-depth'], '0', `${name} must fetch tags and full history`);
    assert.equal(checkout['persist-credentials'], 'false');
  }
  const cwd = mkdtempSync(join(tmpdir(), 'catch-release-notes-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GITHUB_WORKSPACE: fileURLToPath(new URL('../', import.meta.url)),
    GITHUB_REPOSITORY: 'iiloni/catch',
    GITHUB_STEP_SUMMARY: join(cwd, 'summary.md'),
    RUNNER_TEMP: cwd,
    RELEASE_TAG: 'v0.2.0-preview',
    CHANNEL: 'preview',
    VERSION: '0.2.0-preview',
    VERSION_CODE: '12',
    IMAGE: 'ghcr.io/iiloni/catch',
    DIGEST: `sha256:${'e'.repeat(64)}`,
    GITHUB_SHA: 'd'.repeat(40),
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.com');
  for (const [subject, tag] of [
    ['feat: earlier work', 'v0.1.0-preview'],
    ['fix(notes): `$(touch executed)` stays text (#4)', 'v0.2.0-preview'],
  ]) {
    git('-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '-m', subject);
    git('tag', tag);
  }
  const run = (name: string) =>
    spawnSync('bash', ['-e', '-c', stepBody('release.yml', name, 'run')], {
      cwd,
      env,
      encoding: 'utf8',
    });
  // A retried publish job writes the same notes again for the existing draft.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run('Prepare release notes');
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(existsSync(join(cwd, 'executed')), false);
  assert.equal(
    readFileSync(join(cwd, 'release-notes.md'), 'utf8'),
    `Changes since [0.1.0-preview](https://github.com/iiloni/catch/releases/tag/v0.1.0-preview).

### Fixes

- **notes:** \`$(touch executed)\` stays text ([#4](https://github.com/iiloni/catch/pull/4))

**Full changelog:** https://github.com/iiloni/catch/compare/v0.1.0-preview...v0.2.0-preview

## Release details

Channel: preview

Docker image: \`ghcr.io/iiloni/catch:0.2.0-preview\`

Pinned Docker image: \`ghcr.io/iiloni/catch@sha256:${'e'.repeat(64)}\`

Source commit: \`${'d'.repeat(40)}\`

Android version code: 12

Download the signed APK and its SHA-256 checksum below. Stable and preview Android apps can be installed together.
`,
  );

  const preview = spawnSync(
    'bash',
    [
      '-e',
      '-c',
      stepLines('release.yml', 'Preview release notes')
        .at(-1)!
        .replace(/^\s*run: /, ''),
    ],
    { cwd, env, encoding: 'utf8' },
  );
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /^Changes since \[0\.1\.0-preview\]/);
  // A tag the checkout does not have stops the release before its builds.
  const missing = spawnSync(
    'bash',
    ['-e', '-c', stepBody('release.yml', 'Prepare release notes', 'run')],
    { cwd, env: { ...env, RELEASE_TAG: 'v0.3.0-preview' }, encoding: 'utf8' },
  );
  assert.equal(missing.status, 1);
});

test('Release waits long enough for the full run that a tag may need', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  const job = workflow.match(/^ {2}checks:\n(?: {4}.*\n|\n)+/m)?.[0] ?? '';
  const wait = Number(job.match(/^ +CI_WAIT_MINUTES: (\d+)$/m)?.[1]);
  // A full run has taken over an hour when GitHub had few machines free.
  assert.ok(wait >= 120, String(wait));
  assert.ok(Number(job.match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]) >= wait + 5);
  assert.match(job, /^ {8}run: node scripts\/wait-for-ci\.ts$/m);
});
