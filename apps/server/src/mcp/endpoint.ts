import { createMcpHandler } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { addressKey, rateLimit } from '../lib/rateLimit';
import { RESOURCE_METADATA } from '../oauth/public';
import { grantOf, issuer, type McpGrant, SCOPE } from '../oauth/tokens';
import { catchMcpServer } from './server';

/** Enough for a tool that will take a long note. */
const MAX_BODY_BYTES = 1024 * 1024;

const rpcError = (code: number, message: string) => ({
  jsonrpc: '2.0',
  id: null,
  error: { code, message },
});

/**
 * The address that AI apps call (ADR 0026). Each message is answered by itself, with no session
 * and nothing left open afterwards.
 */
export function mcpRoutes(clientAddress: (c: Context) => string | null) {
  const perAddress = rateLimit(300);
  const perGrant = rateLimit(120);

  const tooMany = (c: Context, wait: number) => {
    c.header('Retry-After', String(wait));
    return c.json({ error: 'Too many requests' }, 429);
  };

  return new Hono<{ Variables: { grant: McpGrant } }>()
    .use('/api/mcp', async (c, next) => {
      await next();
      c.header('Cache-Control', 'no-store');
    })
    .use('/api/mcp', async (c, next) => {
      // A page on another site must not reach a server in its visitor's own network through them.
      // Apps that run in a browser would need this, but those that Catch is for do not.
      const origin = c.req.header('origin');
      if (origin !== undefined && origin !== issuer)
        return c.json({ error: 'Another site cannot use Catch’s MCP server' }, 403);
      const authorization = c.req.header('authorization');
      const grant = await grantOf(authorization);
      if (!grant) {
        // For strangers alone: no number of them may keep out an app that was let in.
        const wait = perAddress(addressKey(clientAddress(c)));
        if (wait !== null) return tooMany(c, wait);
        const challenge = [
          `resource_metadata="${issuer}${RESOURCE_METADATA}"`,
          `scope="${SCOPE}"`,
          ...(authorization ? ['error="invalid_token"'] : []),
        ];
        c.header('WWW-Authenticate', `Bearer ${challenge.join(', ')}`);
        return c.json({ error: 'Sign in to Catch first' }, 401);
      }
      const grantWait = perGrant(grant.id);
      if (grantWait !== null) return tooMany(c, grantWait);
      c.set('grant', grant);
      await next();
    })
    .post(
      '/api/mcp',
      bodyLimit({
        maxSize: MAX_BODY_BYTES,
        onError: (c) => c.json(rpcError(-32600, 'The message is too large'), 413),
      }),
      async (c) => {
        const message: unknown = await c.req.json().catch(() => undefined);
        if (message === undefined) return c.json(rpcError(-32700, 'This is not JSON'), 400);
        // Several at once would count as one against the limit.
        if (Array.isArray(message))
          return c.json(rpcError(-32600, 'Send one message at a time'), 400);
        const grant = c.get('grant');
        const handler = createMcpHandler(() => catchMcpServer(grant), {
          // Nothing here changes while an app is connected, so there is no stream to keep open.
          maxSubscriptions: 0,
        });
        return handler.fetch(c.req.raw, { parsedBody: message });
      },
    )
    .all('/api/mcp', (c) => {
      c.header('Allow', 'POST');
      return c.json({ error: 'Send each message with POST' }, 405);
    })
    .onError((error, c) => {
      // A failed query's message holds what was sent with it, and that is not for a log.
      console.error(`The MCP server failed (${error.name})`);
      return c.json(rpcError(-32603, 'Catch could not answer. Try again in a moment.'), 500);
    });
}
