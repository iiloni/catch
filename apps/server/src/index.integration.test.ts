import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@catch/shared';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const serverUrl = process.env.BACKUP_TEST_DATABASE_URL ?? '';
const packageDir = join(import.meta.dirname, '..');

/** What the production image runs, from the sources. Without its `exec`, the shell gets the signal. */
async function startCommand() {
  const dockerfile = await readFile(join(packageDir, '../../Dockerfile'), 'utf8');
  const command = JSON.parse(dockerfile.match(/^CMD (\[.*index\.mjs.*\])$/m)?.[1] ?? '[]');
  return (command as string[]).map((part) =>
    part.replaceAll(/node dist\/(\S+)\.mjs/g, 'node --import tsx src/$1.ts'),
  );
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

describe.skipIf(!serverUrl)('stopping the server as Docker does', () => {
  const name = `catch_stop_${randomBytes(6).toString('hex')}`;
  let admin: postgres.Sql;
  let database: postgres.Sql;
  let electric: Server;
  let backups: string;
  const url = new URL(serverUrl || 'postgres://localhost');
  url.pathname = `/${name}`;

  beforeAll(async () => {
    admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    database = postgres(url.toString(), { max: 2, fetch_types: false, onnotice: () => {} });
    backups = await mkdtemp(join(tmpdir(), 'catch-stop-'));
    // Has no changes to answer with.
    electric = createServer(() => {}).listen(0, '127.0.0.1');
    await once(electric, 'listening');
  }, 60_000);

  afterAll(async () => {
    electric?.closeAllConnections();
    electric?.close();
    await database?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
    if (backups) await rm(backups, { recursive: true, force: true });
  }, 60_000);

  it('saves and answers a write, cuts off what waits for changes, and exits cleanly', async () => {
    const port = await freePort();
    const base = `http://localhost:${port}`;
    const [shell, ...args] = await startCommand();
    const server = spawn(shell as string, args, {
      cwd: packageDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        DATABASE_URL: url.toString(),
        ELECTRIC_URL: `http://127.0.0.1:${(electric.address() as AddressInfo).port}`,
        BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
        BETTER_AUTH_URL: base,
        BACKUPS_DIR: backups,
        WEB_DIST_DIR: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      // A group of its own, so that nothing is left behind when only the shell stopped.
      detached: true,
    });
    let output = '';
    for (const stream of [server.stdout, server.stderr])
      stream.on('data', (data: Buffer) => {
        output += data;
      });
    const exited = once(server, 'exit');
    try {
      await expect
        .poll(
          () =>
            fetch(`${base}/api/health`).then(
              (response) => response.ok,
              () => false,
            ),
          {
            timeout: 40_000,
          },
        )
        .toBe(true);
      // Or the server closes an idle connection just as a proxy sends a request on it. Caddy keeps one
      // for 120 seconds.
      const kept = (await fetch(`${base}/api/health`)).headers.get('keep-alive');
      expect(Number(kept?.match(/^timeout=(\d+)/)?.[1])).toBeGreaterThan(120);
      const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'owner@example.com', name: '', password: 'password123' }),
      });
      const headers = {
        Authorization: `Bearer ${signUp.headers.get('set-auth-token')}`,
        'Content-Type': 'application/json',
        [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
      };

      const asked = once(electric, 'request');
      const poll = fetch(`${base}/api/shapes/tags?offset=0_0&handle=1&live=true`, { headers }).then(
        (response) => response.status,
        () => 'cut off',
      );
      await asked;
      const silent = connect(port, 'localhost').on('error', () => {});
      await once(silent, 'connect');

      const tag = { id: uuidv7(), name: 'Kitchen', parentId: null, icon: null, color: null };
      let write: Promise<number> | undefined;
      await database.begin(async (tx) => {
        await tx`LOCK TABLE tags IN ACCESS EXCLUSIVE MODE`;
        write = fetch(`${base}/api/tags`, {
          method: 'POST',
          headers,
          body: JSON.stringify(tag),
        }).then((response) => response.status);
        write.catch(() => {});
        await expect
          .poll(
            async () =>
              (
                await admin`
            SELECT FROM pg_stat_activity
            WHERE datname = ${name} AND wait_event_type = 'Lock'`
              ).length,
            { timeout: 10_000 },
          )
          .toBeGreaterThan(0);
        server.kill('SIGTERM');
        const late = setTimeout(5000, 'still open', { ref: false });
        // Not held up by the write, which has yet to finish.
        expect(await Promise.race([poll, late])).toBe('cut off');
      });
      const released = Date.now();
      expect(await write).toBe(200);
      expect(await exited, output).toEqual([0, null]);
      expect(Date.now() - released).toBeLessThan(2000);
      expect(await database`SELECT name FROM tags`).toEqual([{ name: 'Kitchen' }]);
      silent.destroy();
    } finally {
      try {
        process.kill(-(server.pid as number), 'SIGKILL');
      } catch {
        // All of it has ended.
      }
    }
  }, 90_000);
});
