import { createServer, type RequestListener, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { isStreamedUpload } from '../app';
import { closeSlowRequests } from './slowRequests';

let server: Server;
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

async function listen(handler: RequestListener) {
  server = createServer(handler);
  closeSlowRequests(server, { except: isStreamedUpload, ms: 100 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}

/** Sends half a body, and the rest after a while. */
const send = (path: string, method = 'POST') =>
  new Promise<number | string>((resolve) => {
    const { port } = server.address() as AddressInfo;
    const sent = request({ port, path, method, host: '127.0.0.1' }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    });
    sent.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    if (method === 'GET') return void sent.end();
    sent.write('half');
    setTimeout(() => sent.destroyed || sent.end('rest'), 300);
  });

it('closes a request that takes too long to arrive, but not a file', async () => {
  await listen((incoming, response) => {
    incoming.resume().on('end', () => response.end());
  });
  expect(await send('/api/notes')).toBe('ECONNRESET');
  expect(await send('/api/admin/backups/upload?part=1')).toBe(200);
  expect(await send('/api/attachments/0199a0a0-0000-7000-8000-00000000000b/content', 'PUT')).toBe(
    200,
  );
});

it('leaves alone a request that arrived and waits for its answer, as a sync poll does', async () => {
  await listen((_incoming, response) => {
    setTimeout(() => response.end(), 300);
  });
  expect(await send('/api/shapes/notes', 'GET')).toBe(200);
});
