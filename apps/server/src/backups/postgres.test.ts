import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import { hasCatchData } from './postgres';

it('asks nothing of a connection that a pooler in front of Postgres refuses', async () => {
  // PgBouncer turns away a connection that starts with any setting but a few.
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const started = new Promise<string[]>((resolve) => {
    server.on('connection', (socket) => {
      socket.on('error', () => {});
      socket.once('data', (data) => {
        // The message's length and the protocol's version, then names and values in turn.
        const settings = data.subarray(8).toString().split('\0');
        resolve(settings.filter((name, index) => name && index % 2 === 0));
        const refusal = 'SFATAL\0C08P01\0Munsupported startup parameter\0\0';
        const header = Buffer.from('E....');
        header.writeInt32BE(refusal.length + 4, 1);
        socket.end(Buffer.concat([header, Buffer.from(refusal)]));
      });
    });
  });
  const { port } = server.address() as AddressInfo;
  await expect(hasCatchData(`postgres://catch:catch@127.0.0.1:${port}/catch`)).rejects.toThrow(
    /unsupported/,
  );
  const allowed = ['user', 'database', 'client_encoding', 'application_name'];
  expect((await started).filter((name) => !allowed.includes(name))).toEqual([]);
  server.close();
});

it.each(['a backup or restore', 'the server'])(
  'fails only the query when a new connection of %s is cut off at once',
  async (whose) => {
    // Lets each connection in, and drops it with the first query on it.
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        const signedIn = [0x52, 0, 0, 0, 8, 0, 0, 0, 0];
        const ready = [0x5a, 0, 0, 0, 5, 0x49];
        socket.write(Buffer.from([...signedIn, ...ready]));
        socket.once('data', () => {
          socket.destroy();
          server.close();
        });
      });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const url = `postgres://catch:catch@127.0.0.1:${port}/catch`;
    // Any that nobody catches ends the process.
    const uncaught: unknown[] = [];
    const listener = (error: unknown) => void uncaught.push(error);
    process.on('unhandledRejection', listener);
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', url);
    try {
      const query =
        whose === 'the server'
          ? import('../db/client').then(({ sql }) => sql`SELECT 1`)
          : hasCatchData(url);
      await expect(query).rejects.toThrow(/CONNECTION_CLOSED|ECONNREFUSED/);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  },
  // Giving up on a connection that was cut off takes five seconds.
  20_000,
);
