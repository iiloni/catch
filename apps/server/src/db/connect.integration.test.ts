import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  type AddressInfo,
  createConnection,
  createServer,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION, txidResponseSchema } from '@catch/shared';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connect } from './connect';
import { migrationsFolder } from './migrations';

const base = process.env.CATCH_TEST_POSTGRES;
type Side = 'server' | 'postgres';
type At = (message: string, from: Side) => boolean;

describe.skipIf(!base)('the server when its connections to Postgres are cut', () => {
  const name = `catch_connect_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let relay: Server;
  let server: ChildProcess;
  let log = '';
  let token = '';
  const pairs = new Set<Socket[]>();
  let cutAt: At | null = null;
  let away = false;

  /** A way to Postgres that is shut, with all its connections, at the first message `cutAt` picks. */
  function pass(from: Socket, to: Socket, side: Side) {
    from
      .on('error', () => {})
      .on('close', () => to.destroy())
      .on('data', (data) => {
        if (away) return;
        if (!cutAt?.(data.toString('latin1'), side)) return void to.write(data);
        away = true;
        cutAt = null;
        closeAll();
      });
  }
  function closeAll() {
    for (const pair of pairs) for (const socket of pair) socket.destroySoon();
    pairs.clear();
  }

  /** Closes them, and waits until the server has closed its ends too, however busy it is. */
  async function renew() {
    const closed = [...pairs].map(async ([client]) => {
      if (client!.destroyed) return;
      // Not `once` of `node:events`: an answer that comes too late to be passed on would fail it.
      const gone = new Promise<void>((resolve) => client!.once('close', () => resolve()));
      client!.end();
      await gone;
    });
    pairs.clear();
    await Promise.all(closed);
  }

  const address = () => /listening on (http:\S+)/.exec(log)?.[1];
  const send = (path: string, body: object) =>
    fetch(`${address()}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: process.env.BETTER_AUTH_URL!,
        [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    });

  beforeAll(async () => {
    control = connect(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    const url = new URL(base!);
    url.pathname = name;
    sql = connect(url.href, { max: 1, onnotice: () => {} });
    await migrate(drizzle(sql), { migrationsFolder });
    dir = await mkdtemp(join(tmpdir(), 'catch-connect-'));

    relay = createServer((client) => {
      if (away) return void client.on('error', () => {}).destroy();
      const way = createConnection(Number(url.port || 5432), url.hostname);
      pairs.add([client, way]);
      pass(client, way, 'server');
      pass(way, client, 'postgres');
    }).listen(0, '127.0.0.1');
    await once(relay, 'listening');
    const through = new URL(url);
    through.hostname = '127.0.0.1';
    through.port = String((relay.address() as AddressInfo).port);
    server = spawn('node', ['--import', 'tsx', 'src/index.ts'], {
      env: {
        ...process.env,
        DATABASE_URL: through.href,
        // Any that is free, which it says as it starts.
        PORT: '0',
        WEB_DIST_DIR: '',
        BACKUPS_DIR: dir,
        ATTACHMENTS_DIR: dir,
        REGISTRATION: 'open',
        AUTH_RATE_LIMIT: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [server.stdout!, server.stderr!])
      stream.on('data', (chunk) => (log += chunk));
    await vi.waitFor(() => expect(address(), log).toBeDefined(), { timeout: 20_000 });
    const signedUp = await send('/api/auth/sign-up/email', {
      name: 'Ada',
      email: 'ada@example.com',
      password: 'made-up-password',
    });
    token = signedUp.headers.get('set-auth-token') ?? '';
    expect(token).not.toBe('');
  }, 60_000);

  afterAll(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGKILL');
      await once(server, 'exit');
    }
    relay?.close();
    closeAll();
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it.each<[string, At, boolean]>([
    [
      'before its transaction',
      (message, from) => from === 'server' && /begin/.test(message),
      false,
    ],
    ['as it begins', (message, from) => from === 'postgres' && /BEGIN/.test(message), false],
    ['as it writes', (message, from) => from === 'server' && /insert into/.test(message), false],
    ['before it is saved', (message, from) => from === 'server' && /commit/.test(message), false],
    ['once it was saved', (message, from) => from === 'postgres' && /COMMIT/.test(message), true],
  ])(
    'stays up, and takes a change again that was cut off %s',
    async (_, at, saved) => {
      const note = { id: uuidv7(), content: [], position: 'a0' };
      const rows = async () =>
        (
          await sql<{ txid: string }[]>`SELECT xmin::text AS txid FROM notes WHERE id = ${note.id}`
        ).map(({ txid }) => Number(txid));
      // On a new connection, where the text of each query is sent, and not only what it was named.
      await renew();
      cutAt = at;
      const failed = await send('/api/notes', note);
      // Not a refusal, over which a device would drop the change.
      expect(failed.status, `${log} ${await failed.clone().text()}`).toBe(500);
      expect(away).toBe(true);
      const [txid] = await rows();
      expect(txid !== undefined).toBe(saved);

      // With nobody there, each request fails, and the server goes on.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(server.exitCode, log).toBeNull();
      away = false;
      const again = await send('/api/notes', note);
      expect(again.ok, log).toBe(true);
      const answer = txidResponseSchema.parse(await again.json());
      if (saved) expect(answer).toEqual({ txid: null, appliedTxid: txid });
      expect(await rows()).toEqual([saved ? txid : answer.txid]);
      expect(server.exitCode, log).toBeNull();
    },
    60_000,
  );

  // The last, as it ends the server.
  it('answers a write that is cut off as the server is told to stop, and still stops cleanly', async () => {
    await renew();
    cutAt = (message, from) => {
      const now = from === 'server' && /insert into/.test(message);
      if (now) server.kill('SIGTERM');
      return now;
    };
    const exited = once(server, 'exit');
    const note = { id: uuidv7(), content: [], position: 'a0' };
    expect((await send('/api/notes', note)).status, log).toBe(500);
    expect(await exited, log).toEqual([0, null]);
    expect(log).not.toContain('Stopping took too long');
    expect(await sql`SELECT FROM notes WHERE id = ${note.id}`).toHaveLength(0);
  }, 30_000);
});
