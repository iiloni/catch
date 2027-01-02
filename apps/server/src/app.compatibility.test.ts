import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  SUPPORTED_API_PROTOCOLS,
  serverFeaturesSchema,
} from '@catch/shared';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from './app';
import { env } from './env';

vi.mock('./auth', () => ({
  auth: {
    handler: () => new Response('{}', { status: 200 }),
    api: { getSession: vi.fn().mockResolvedValue(null) },
  },
}));
afterEach(() => vi.unstubAllGlobals());

const app = createApp();
const supportedHeaders = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };

describe('API compatibility gate', () => {
  it('advertises its range without a session or protocol header', async () => {
    const response = await app.request('/api/compatibility');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(SUPPORTED_API_PROTOCOLS);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it.each([
    ['the check a device learns it from', '/api/compatibility', 200],
    ['a refused protocol', '/api/shapes/notes?offset=-1', 426],
    ['a sign-in', '/api/auth/get-session', 200],
    ['a route it does not have', '/api/not-yet', 426],
  ])('marks %s as its own answer, readable from the Android app', async (_name, path, status) => {
    const response = await app.request(path, { headers: { Origin: 'https://localhost' } });
    expect(response.status).toBe(status);
    expect(response.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain(API_PROTOCOL_HEADER);
  });

  // Only by the mark does a device tell an ended session from a 401 of a proxy's.
  it.each([
    ['GET', '/api/shapes/notes?offset=-1'],
    ['PATCH', '/api/notes/id'],
    ['POST', '/api/attachments'],
    ['PUT', '/api/attachments/id/content'],
    ['POST', '/api/note-history/id/captures'],
    ['GET', '/api/reminders/alarms'],
    ['POST', '/api/push/subscriptions'],
    ['GET', '/api/admin/users'],
    ['POST', '/api/admin/backups/upload'],
  ])('marks its 401 to %s %s, readable from the Android app', async (method, path) => {
    const response = await app.request(path, {
      method,
      headers: { ...supportedHeaders, Origin: 'https://localhost' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain(API_PROTOCOL_HEADER);
  });

  it.each([
    undefined,
    '',
    '0',
    '1',
    '1.0',
    '01',
    '-1',
    'garbage',
    '9007199254740992',
    String(SUPPORTED_API_PROTOCOLS.max + 1),
  ])(
    'rejects missing, malformed or unsupported protocol %s before a write or shape fetch',
    async (version) => {
      const fetcher = vi.fn();
      vi.stubGlobal('fetch', fetcher);
      for (const [path, method] of [
        ['/api/notes', 'POST'],
        ['/api/tags', 'POST'],
        ['/api/note-tags/id', 'PATCH'],
        ['/api/shapes/tags', 'GET'],
        ['/api/shapes/note-tags', 'GET'],
        ['/api/shapes/notes', 'GET'],
        ['/api/shapes/note-history', 'GET'],
        ['/api/note-history/id', 'GET'],
        ['/api/note-history/id/captures', 'POST'],
        ['/api/note-history/id/restore', 'POST'],
        ['/api/note-history/id/clear', 'POST'],
        ['/api/attachments/id/content', 'PUT'],
        ['/api/admin/backups/upload', 'POST'],
      ] as const) {
        const response = await app.request(path, {
          method,
          headers: version === undefined ? {} : { [API_PROTOCOL_HEADER]: version },
        });
        expect(response.status).toBe(426);
        expect(await response.json()).toMatchObject({
          code: 'INCOMPATIBLE_PROTOCOL',
          protocol: SUPPORTED_API_PROTOCOLS,
        });
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('allows a compatible request through to the authentication guard', async () => {
    expect(
      (await app.request('/api/notes', { method: 'POST', headers: supportedHeaders })).status,
    ).toBe(401);
    expect((await app.request('/api/shapes/notes', { headers: supportedHeaders })).status).toBe(
      401,
    );
  });

  it('keeps health, authentication, updates and byte downloads outside the gate', async () => {
    expect((await app.request('/api/health')).status).toBe(200);
    expect((await app.request('/api/auth/get-session')).status).toBe(200);
    for (const path of [
      '/api/updates',
      '/api/updates/releases',
      '/api/attachments/invalid/content',
      '/api/shares/invalid/attachments/invalid/content',
      '/api/admin/backups/example.zip/download',
      '/api/link-previews/assets/invalid',
    ]) {
      expect((await app.request(path)).status).not.toBe(426);
    }
    expect((await app.request('/api/updates', { method: 'POST' })).status).toBe(426);
  });

  it.each([2, 3, 4, 5])(
    'still serves protocol %s clients without history envelopes (ADR 0022)',
    async (protocol) => {
      expect(SUPPORTED_API_PROTOCOLS).toEqual({ min: 2, max: 6 });
      const older = { [API_PROTOCOL_HEADER]: String(protocol) };
      expect((await app.request('/api/notes', { method: 'POST', headers: older })).status).toBe(
        401,
      );
      expect((await app.request('/api/shapes/notes', { headers: older })).status).toBe(401);
    },
  );

  it('gates the reminder and push routes like every other data route', async () => {
    const id = '0199a0a0-0000-7000-8000-000000000000';
    for (const [path, method] of [
      [`/api/reminders/${id}`, 'PUT'],
      [`/api/reminders/${id}`, 'DELETE'],
      ['/api/reminders/time-zone', 'PUT'],
      ['/api/reminders/settings', 'GET'],
      ['/api/reminders/alarms', 'GET'],
      ['/api/reminders/settings', 'PUT'],
      ['/api/shapes/reminders', 'GET'],
      ['/api/push/key', 'GET'],
      ['/api/push/subscriptions', 'POST'],
      ['/api/push/subscriptions', 'DELETE'],
      ['/api/push/test', 'POST'],
    ] as const) {
      expect((await app.request(path, { method })).status).toBe(426);
      expect((await app.request(path, { method, headers: supportedHeaders })).status).toBe(401);
    }
  });

  it('gates the sharing routes, and lets a share link be read without an account', async () => {
    const id = '0199a0a0-0000-7000-8000-000000000000';
    const token = 'a'.repeat(43);
    for (const [path, method] of [
      [`/api/note-shares/${id}`, 'PUT'],
      [`/api/note-shares/${id}`, 'DELETE'],
      [`/api/shared-notes/${id}`, 'PATCH'],
      [`/api/shared-notes/${id}`, 'DELETE'],
      [`/api/shares/${token}/accept`, 'POST'],
      ['/api/shapes/note-shares', 'GET'],
      ['/api/shapes/shared-notes', 'GET'],
    ] as const) {
      expect((await app.request(path, { method })).status).toBe(426);
      expect((await app.request(path, { method, headers: supportedHeaders })).status).toBe(401);
    }
    expect((await app.request(`/api/shares/${token}`)).status).toBe(426);
    // A token of the wrong shape never reaches the database.
    expect((await app.request('/api/shares/short', { headers: supportedHeaders })).status).toBe(
      400,
    );
  });

  it('has nothing of connected apps while they are turned off (ADR 0026)', async () => {
    const id = '0199a0a0-0000-7000-8000-000000000000';
    for (const [path, method] of [
      ['/.well-known/oauth-protected-resource', 'GET'],
      ['/.well-known/oauth-protected-resource/api/mcp', 'GET'],
      ['/.well-known/oauth-authorization-server', 'GET'],
      ['/api/oauth/register', 'POST'],
      ['/api/oauth/authorize', 'GET'],
      ['/api/oauth/token', 'POST'],
      ['/api/oauth/revoke', 'POST'],
      ['/api/mcp', 'POST'],
      ['/api/mcp', 'GET'],
      ['/api/connected-apps', 'GET'],
      [`/api/connected-apps/${id}`, 'DELETE'],
      [`/api/connected-apps/requests/${id}`, 'GET'],
      [`/api/connected-apps/requests/${id}/approve`, 'POST'],
      [`/api/connected-apps/requests/${id}/deny`, 'POST'],
    ] as const) {
      const response = await app.request(path, { method, headers: supportedHeaders });
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found' });
    }
  });

  it('tells devices once apps can connect, and gates only what is for devices', async () => {
    env.MCP_SERVER = true;
    onTestFinished(() => {
      env.MCP_SERVER = false;
    });
    const compatibility = await app.request('/api/compatibility');
    const answer: unknown = await compatibility.json();
    expect(answer).toEqual({ ...SUPPORTED_API_PROTOCOLS, mcp: true });
    expect(serverFeaturesSchema.parse(answer)).toEqual({ mcp: true });
    // What a server from before this says.
    expect(serverFeaturesSchema.parse(SUPPORTED_API_PROTOCOLS)).toEqual({ mcp: false });

    expect((await app.request('/api/connected-apps')).status).toBe(426);
    expect((await app.request('/api/connected-apps', { headers: supportedHeaders })).status).toBe(
      401,
    );
    expect((await app.request('/.well-known/oauth-authorization-server')).status).toBe(200);
    expect((await app.request('/api/mcp', { method: 'POST' })).status).toBe(401);
  });

  it('allows Android CORS preflights to declare the protocol', async () => {
    const response = await app.request('/api/notes', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': API_PROTOCOL_HEADER,
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain(
      API_PROTOCOL_HEADER.toLowerCase(),
    );
  });

  it('lets the Android app read when a failed answer says to come back', async () => {
    const response = await app.request('/api/compatibility', {
      headers: { Origin: 'https://localhost' },
    });
    expect(response.headers.get('Access-Control-Expose-Headers')?.toLowerCase()).toContain(
      'retry-after',
    );
  });
});
