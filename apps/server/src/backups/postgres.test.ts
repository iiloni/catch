import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { expect, it } from 'vitest';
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
