import { Hono } from 'hono';
import type { AppEnv } from '../context';
import { env } from '../env';
import { requireUser } from '../lib/requireUser';

/**
 * The rows of a shape that a user gets. `db/replicaIdentity.ts` reads the synced tables from this
 * and `SHAPES`.
 */
export const SHAPE_FILTER = 'user_id = $1';

/** Columns clients may sync. Server-only columns (search vectors) stay out. */
export const SHAPES: Record<string, { table: string; columns: string[] }> = {
  'note-history': {
    table: 'note_history',
    columns: [
      'id',
      'user_id',
      'kind',
      'epoch',
      'content_token',
      'latest_capture_id',
      'version_count',
      'updated_at',
    ],
  },
  tags: { table: 'tags', columns: ['id', 'user_id', 'name', 'parent_id', 'icon', 'color'] },
  'note-tags': {
    table: 'note_tags',
    columns: ['id', 'user_id', 'primary_tag_id', 'secondary_tag_ids'],
  },
  attachments: {
    table: 'attachments',
    columns: [
      'id',
      'user_id',
      'note_id',
      'name',
      'mime_type',
      'size',
      'kind',
      'status',
      'source_id',
      'created_at',
      'deleted_at',
    ],
  },
  notes: {
    table: 'notes',
    columns: [
      'id',
      'user_id',
      'content',
      'color',
      'status',
      'is_pinned',
      'is_archived',
      'position',
      'hidden_links',
      'gallery_preview_url',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  },
  'board-columns': {
    table: 'board_columns',
    columns: ['id', 'user_id', 'name', 'color', 'position'],
  },
  reminders: {
    table: 'reminders',
    columns: [
      'note_id',
      'user_id',
      'kind',
      'starts_at',
      'time_zone',
      'floating',
      'recurrence',
      'next_at',
      'snoozed_until',
      'fired_at',
    ],
  },
  'note-shares': {
    table: 'note_shares',
    columns: ['note_id', 'user_id', 'token', 'created_at'],
  },
  'shared-notes': {
    table: 'shared_notes',
    columns: [
      'user_id',
      'note_id',
      'token',
      'owner_id',
      'owner_name',
      'content',
      'color',
      'attachments',
      'is_available',
      'is_pinned',
      'is_archived',
      'position',
      'gallery_preview_url',
      'created_at',
      'updated_at',
    ],
  },
  vault: {
    table: 'vaults',
    columns: ['user_id', 'salt', 'iterations', 'password_key', 'recovery_key', 'updated_at'],
  },
  'vault-notes': {
    table: 'vault_notes',
    columns: ['id', 'user_id', 'data', 'created_at', 'updated_at'],
  },
  'link-previews': {
    table: 'link_previews',
    columns: [
      'user_id',
      'url',
      'status',
      'title',
      'description',
      'site_name',
      'image_hash',
      'image_width',
      'image_height',
      'icon_hash',
      'hue',
      'fetched_at',
    ],
  },
};

/**
 * What a client may ask of its shape: where to resume it and how to wait for changes.
 * Electric's other parameters choose rows (`where`, `subset__*`), which is the server's call.
 */
const CLIENT_PARAMS = [
  'offset',
  'handle',
  'cursor',
  'live',
  'live_sse',
  'experimental_live_sse',
  'expired_handle',
  'log',
  'cache-buster',
];

/** What a pooled keep-alive socket that Electric already closed fails with. */
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

function isStaleSocket(error: unknown) {
  // `fetch failed` keeps the socket's error in its cause, sometimes one level down.
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; depth++) {
    if ('code' in cause && STALE_SOCKET_CODES.has(String(cause.code))) return true;
    cause = cause.cause;
  }
  return false;
}

/**
 * Reads a shape from Electric, once more if the pooled connection it went out on had been
 * closed: Electric closes idle ones on its own schedule, and a read sent as it does fails at
 * once. A shape read only reads, so it is safe to send again.
 */
export async function fetchShape(url: URL, fetcher: typeof fetch = fetch) {
  try {
    return await fetcher(url);
  } catch (error) {
    if (!isStaleSocket(error)) throw error;
    return fetcher(url);
  }
}

/**
 * Auth proxy in front of Electric. Clients never talk to Electric directly;
 * the server decides which table and rows each user can sync.
 */
export const shapeRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    await next();
    // Electric answers as if for a CDN, and a browser would keep its answers too. A page that
    // starts again from the same place would get the old one, which says "up to date" without the
    // rows added since. They are one user's rows besides, and devices keep their own copy.
    c.res.headers.set('cache-control', 'no-store');
    // For a cache in front of the server that is set to ignore `no-store`.
    c.res.headers.set('vary', 'cookie, authorization');
  })
  .use(requireUser)
  .get('/:shape', async (c) => {
    const shape = Object.hasOwn(SHAPES, c.req.param('shape')) ? SHAPES[c.req.param('shape')] : null;
    if (!shape) return c.json({ error: 'Shape not found' }, 404);
    const user = c.get('user')!;
    const incoming = new URL(c.req.url);
    const upstream = new URL('/v1/shape', env.ELECTRIC_URL);

    for (const [key, value] of incoming.searchParams) {
      if (CLIENT_PARAMS.includes(key)) upstream.searchParams.set(key, value);
    }
    upstream.searchParams.set('table', shape.table);
    upstream.searchParams.set('columns', shape.columns.join(','));
    upstream.searchParams.set('where', SHAPE_FILTER);
    upstream.searchParams.set('params[1]', user.id);
    if (env.ELECTRIC_SECRET) upstream.searchParams.set('secret', env.ELECTRIC_SECRET);

    const response = await fetchShape(upstream);
    // Electric refuses the server, not the user, whose device would take its 401 for the end of
    // the session.
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      console.error(
        `Electric refused the server with ${response.status}. Is ELECTRIC_SECRET its own?`,
      );
      return c.json({ error: 'The server cannot read from Electric' }, 502);
    }
    const headers = new Headers(response.headers);
    // fetch already decoded the body, so these no longer describe it.
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(response.body, { status: response.status, headers });
  });
