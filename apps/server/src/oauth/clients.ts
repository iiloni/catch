import { connectedAppNameSchema } from '@catch/shared';
import { z } from 'zod';
import { safeFetch } from '../linkPreviews/safeFetch';

/**
 * An app says who it is in one of two ways. It registers itself (RFC 7591), which proves nothing,
 * or its id is the address of a document about it, which the site there vouches for.
 */

const MAX_URL = 2048;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** Where an app may ask for its answer: a site over HTTPS, or a program on the same computer. */
const redirectSchema = z
  .string()
  .max(MAX_URL)
  .refine((value) => {
    if (!URL.canParse(value) || value.includes('#')) return false;
    const url = new URL(value);
    if (url.username || url.password) return false;
    return (
      url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname))
    );
  }, 'Use an https address, or http on this computer');

export const registrationSchema = z.object({
  client_name: connectedAppNameSchema.optional(),
  redirect_uris: z.array(redirectSchema).min(1).max(16),
});

const documentSchema = z
  .object({
    client_id: z.string(),
    client_name: connectedAppNameSchema,
    redirect_uris: registrationSchema.shape.redirect_uris,
    token_endpoint_auth_method: z.string().default('none'),
    /** Not in any standard, but ChatGPT names the ones it can use here. */
    token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  })
  .refine(
    (client) =>
      (
        client.token_endpoint_auth_methods_supported ?? [client.token_endpoint_auth_method]
      ).includes('none'),
    'Only apps without a secret can sign in',
  );

export type OauthClient = { name: string; redirects: string[] };

const loopbackPort = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?(?=[/?]|$)/;

/**
 * Whether an app may have its answer sent to `value`. Only an address it named before will do,
 * but a program on the same computer listens on whichever port is free (RFC 8252), and Claude
 * Code names `localhost` for that.
 */
export function isRegisteredRedirect(value: string, registered: readonly string[]) {
  if (registered.includes(value)) return true;
  if (!loopbackPort.test(value) || !redirectSchema.safeParse(value).success) return false;
  const anyPort = value.replace(loopbackPort, '$1');
  return registered.some(
    (uri) => loopbackPort.test(uri) && uri.replace(loopbackPort, '$1') === anyPort,
  );
}

/** Whether a client id is the address of its document: one written way, and nothing extra in it. */
export function isDocumentId(id: string) {
  if (!id.startsWith('https://') || id.length > MAX_URL || !URL.canParse(id)) return false;
  const url = new URL(id);
  return (
    url.href === id &&
    url.pathname !== '/' &&
    !url.username &&
    !url.password &&
    !id.includes('?') &&
    !id.includes('#')
  );
}

/** The site behind a client id, or null for one that only registered itself. */
export const clientDomain = (id: string) => (isDocumentId(id) ? new URL(id).host : null);

const MAX_CACHED = 256;
const MAX_CACHE_SECONDS = 300;
const MAX_FETCHES = 8;

const cache = new Map<string, { until: number; client: OauthClient }>();
let fetching = 0;

function cacheSeconds(cacheControl: string) {
  const directives = cacheControl.split(',').map((directive) => directive.trim());
  if (directives.some((name) => ['no-store', 'no-cache', 'private'].includes(name))) return 0;
  const age = directives.map((name) => /^max-age=(\d+)$/.exec(name)?.[1]).find(Boolean);
  return Math.min(age === undefined ? 60 : Number(age), MAX_CACHE_SECONDS);
}

/** Reads what an app's site says about it. Throws when that is not a sound answer. */
export async function fetchClient(id: string): Promise<OauthClient> {
  if (!isDocumentId(id)) throw new Error('Not the address of a client document');
  const cached = cache.get(id);
  if (cached && cached.until > Date.now()) return cached.client;
  // Anyone can name any address, so this must not become a way to send requests by the thousand.
  if (fetching >= MAX_FETCHES) throw new Error('Too many client documents at once');
  fetching += 1;
  try {
    const { body, cacheControl } = await safeFetch(id, {
      accept: ['application/json'],
      maxBytes: 32 * 1024,
      timeoutMs: 5000,
      // The site in the id is the one that vouches, not one that it sends the server on to.
      maxRedirects: 0,
    });
    const document = documentSchema.parse(JSON.parse(body.toString('utf8')));
    if (document.client_id !== id) throw new Error('The document is about another client');
    const client = { name: document.client_name, redirects: document.redirect_uris };
    const seconds = cacheSeconds(cacheControl);
    cache.delete(id);
    if (seconds > 0) {
      const [oldest] = cache.keys();
      if (cache.size >= MAX_CACHED && oldest !== undefined) cache.delete(oldest);
      cache.set(id, { client, until: Date.now() + seconds * 1000 });
    }
    return client;
  } finally {
    fetching -= 1;
  }
}
