import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resource, startTestServer, type TestServer, testPostgres } from './testServer';

const paragraph = (text: string, id?: string) => ({
  ...(id && { id }),
  type: 'paragraph',
  props: {},
  content: [{ type: 'text', text, styles: {} }],
  children: [],
});

type FoundNote = { id: string; title: string; excerpt: string; place: string };
type Found = { notes: FoundNote[]; nextCursor: string | null };

describe.skipIf(!testPostgres)('the tools that read', { timeout: 30_000 }, () => {
  let server: TestServer;
  let schema: typeof import('../db/schema');
  let owner: Awaited<ReturnType<TestServer['account']>>;
  let other: typeof owner;
  let token: string;
  const open: Client[] = [];

  /** Connects as an app does, with the same library, over this server's own routes. */
  async function connect(access: string, mode: 'auto' | 'legacy' = 'auto') {
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      fetch: async (url, init) => server.request(new URL(url).pathname, init),
      requestInit: { headers: { Authorization: `Bearer ${access}` } },
    });
    await client.connect(transport);
    open.push(client);
    return client;
  }

  async function call<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    client?: Client,
  ) {
    const result = await (client ?? (await connect(token))).callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const [text] = z.array(z.object({ text: z.string() })).parse(result.content);
    expect(JSON.parse(text!.text)).toEqual(result.structuredContent);
    return result.structuredContent as T;
  }
  async function refusal(name: string, args: Record<string, unknown>) {
    const result = await (await connect(token)).callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    return z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;
  }

  async function note(
    text: string,
    values: Partial<typeof import('../db/schema').notes.$inferInsert> = {},
  ) {
    const id = uuidv7();
    await server.db.insert(schema.notes).values({
      id,
      userId: owner.id,
      content: text.split('\n').map((line) => paragraph(line)),
      searchText: text,
      position: 'a0',
      ...values,
    });
    return id;
  }
  const ids = (found: Found) => found.notes.map(({ id }) => id);

  beforeAll(async () => {
    server = await startTestServer();
    schema = await import('../db/schema');
    owner = await server.account();
    other = await server.account();
    token = (await server.connect(owner.session)).access;
  }, 60_000);
  afterAll(async () => {
    await Promise.all(open.map((client) => client.close()));
    await server?.stop();
  }, 60_000);
  beforeEach(async () => {
    server.restart();
    await server.sql`DELETE FROM notes`;
    await server.sql`DELETE FROM reminders`;
    await server.sql`DELETE FROM attachments`;
    await server.sql`DELETE FROM tags`;
    await server.sql`DELETE FROM vaults`;
  });

  it.each(['auto', 'legacy'] as const)('serve apps of the %s protocol', async (mode) => {
    const id = await note('Hello');
    const client = await connect(token, mode);
    expect(client.getInstructions()).toContain('search_notes');
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual([
      'list_notes',
      'search_notes',
      'read_note',
      'list_columns',
      'list_tags',
      'list_reminders',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(tool.outputSchema).toBeDefined();
    }
    expect(await call('read_note', { id }, client)).toMatchObject({ markdown: 'Hello' });
  });

  it('answer one message at a time, sent with POST, from no other site', async () => {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
    };
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const get = await server.request('/api/mcp', { headers });
    expect([get.status, get.headers.get('allow')]).toEqual([405, 'POST']);
    const send = (body: unknown, more = {}) =>
      server.request('/api/mcp', server.json(body, { ...headers, ...more }));
    const answer = await send(message);
    expect([answer.status, answer.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect((await send([message, message])).status).toBe(400);
    expect((await send({ ...message, more: 'x'.repeat(1024 * 1024) })).status).toBe(413);
    expect((await send(message, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await send(message, { Origin: new URL(resource).origin })).status).toBe(200);
  });

  it('give an app that may only read nothing that writes', async () => {
    const { catchMcpServer } = await import('./server');
    const { tool } = await import('./tool');
    const { createMcpHandler } = await import('@modelcontextprotocol/server');
    const run = vi.fn(async () => ({ done: true }));
    const define = (access: 'read' | 'write') =>
      tool({
        name: `${access}_it`,
        title: access,
        description: access,
        access,
        input: z.object({}),
        output: z.object({ done: z.boolean() }),
        run,
      });
    for (const access of ['read', 'write'] as const) {
      const grant = { id: 'grant', userId: owner.id, name: 'App', clientId: 'app', access };
      const handler = createMcpHandler(() =>
        catchMcpServer(grant, [define('read'), define('write')]),
      );
      const client = new Client({ name: 'test', version: '1.0.0' });
      open.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(resource), {
          fetch: (url, init) => handler.fetch(new Request(url, init)),
        }),
      );
      const { tools } = await client.listTools();
      expect(tools.map(({ name, annotations }) => [name, annotations?.readOnlyHint])).toEqual(
        access === 'read'
          ? [['read_it', true]]
          : [
              ['read_it', true],
              ['write_it', false],
            ],
      );
      const write = client.callTool({ name: 'write_it', arguments: {} });
      if (access === 'read') {
        await expect(write).rejects.toThrow('not found');
        expect(run).not.toHaveBeenCalled();
      } else expect((await write).structuredContent).toEqual({ done: true });
    }
  });

  it('read a note with all that goes with it', async () => {
    const [work, ideas] = [uuidv7(), uuidv7()];
    await server.db.insert(schema.tags).values([
      { id: work, userId: owner.id, name: 'Work' },
      { id: ideas, userId: owner.id, name: 'Ideas', parentId: work },
    ]);
    const file = uuidv7();
    const id = await note('Trip\nPack a bag', {
      status: 'in_progress',
      isPinned: true,
      color: 'blue',
      content: [
        paragraph('Trip'),
        paragraph('Pack a bag'),
        { type: 'file', props: { url: `attachment:${file}`, name: 'old.pdf' } },
      ],
    });
    await server.db
      .insert(schema.noteTags)
      .values({ id, userId: owner.id, primaryTagId: ideas, secondaryTagIds: [work] });
    await server.db.insert(schema.attachments).values([
      {
        id: file,
        userId: owner.id,
        noteId: id,
        name: 'plan.pdf',
        mimeType: 'application/pdf',
        size: 9,
        kind: 'file',
      },
      {
        id: uuidv7(),
        userId: owner.id,
        noteId: id,
        name: 'gone.pdf',
        mimeType: 'application/pdf',
        size: 9,
        kind: 'file',
        deletedAt: new Date(),
      },
    ]);
    await server.db.insert(schema.reminders).values({
      noteId: id,
      userId: owner.id,
      startsAt: '2031-07-01T09:00',
      nextAt: '2031-07-01T09:00',
      timeZone: 'Europe/Oslo',
      floating: false,
      fireAt: new Date('2031-07-01T07:00:00Z'),
    });
    const read = await call('read_note', { id });
    expect(read).toMatchObject({
      id,
      title: 'Trip',
      place: 'board',
      column: { id: 'in_progress', name: 'In progress' },
      tags: [
        { id: ideas, path: 'Work / Ideas' },
        { id: work, path: 'Work' },
      ],
      isPinned: true,
      color: 'blue',
      url: `http://localhost:3000/?note=${id}`,
      reminder: {
        at: '2031-07-01T09:00',
        timeZone: 'Europe/Oslo',
        instant: '2031-07-01T07:00:00.000Z',
        repeats: null,
      },
      files: [{ id: file, name: 'plan.pdf', kind: 'file', mimeType: 'application/pdf', bytes: 9 }],
      markdown: `Trip\n\nPack a bag\n\n[file: plan.pdf](attachment:${file})`,
      blocks: null,
      nextBlock: null,
    });

    const blocks = await call('read_note', { id, asBlocks: true, fromBlock: 2 });
    expect(blocks).toMatchObject({
      markdown: null,
      version: read.version,
      blocks: [{ number: 2, depth: 0, type: 'paragraph', markdown: 'Pack a bag' }, { number: 3 }],
    });
    // Moving it is not an edit of its text. Changing a letter is.
    await server.sql`UPDATE notes SET status = NULL, updated_at = now() WHERE id = ${id}`;
    expect((await call('read_note', { id })).version).toBe(read.version);
    await server.db.update(schema.notes).set({ content: [paragraph('Trip!')] });
    expect((await call('read_note', { id })).version).not.toBe(read.version);
  });

  it('list notes by where they are', async () => {
    const at = (day: number) => ({ updatedAt: new Date(Date.UTC(2026, 0, day)) });
    const gallery = await note('In the gallery', at(1));
    const board = await note('On hold', { status: 'hold', isPinned: true, ...at(2) });
    const archived = await note('Archived', { isArchived: true, status: 'hold', ...at(3) });
    const trashed = await note('Trashed', { deletedAt: new Date(), ...at(4) });
    const list = async (args: Record<string, unknown> = {}) =>
      ids(await call<Found>('list_notes', args));
    expect(await list()).toEqual([board, gallery]);
    expect(await list({ place: 'gallery' })).toEqual([gallery]);
    expect(await list({ place: 'board' })).toEqual([board]);
    expect(await list({ place: 'archive' })).toEqual([archived]);
    expect(await list({ place: 'trash' })).toEqual([trashed]);
    expect(await list({ place: 'all but trash' })).toEqual([archived, board, gallery]);
    expect(await list({ columnId: 'hold' })).toEqual([board]);
    expect(await list({ columnId: 'new' })).toEqual([]);
    expect(await list({ pinned: true })).toEqual([board]);
    expect(await list({ pinned: false })).toEqual([gallery]);
    expect(await refusal('list_notes', { columnId: 'nowhere' })).toContain('list_columns');

    expect(await call('list_columns')).toEqual({
      columns: [
        { id: 'new', name: 'New', color: 'amber', notes: 0 },
        { id: 'in_progress', name: 'In progress', color: 'blue', notes: 0 },
        { id: 'hold', name: 'On hold', color: 'violet', notes: 1 },
      ],
    });
  });

  it('list notes by tag, with the tags inside it', async () => {
    const [root, child, apart] = [uuidv7(), uuidv7(), uuidv7()];
    await server.db.insert(schema.tags).values([
      { id: root, userId: owner.id, name: 'Work' },
      { id: child, userId: owner.id, name: 'Ideas', parentId: root },
      { id: apart, userId: owner.id, name: 'Home' },
    ]);
    const [first, second, third] = [await note('1'), await note('2'), await note('3')];
    await server.db.insert(schema.noteTags).values([
      { id: first, userId: owner.id, primaryTagId: root },
      { id: second, userId: owner.id, secondaryTagIds: [apart, child] },
      { id: third, userId: owner.id, primaryTagId: apart },
    ]);
    const list = async (tagId: string) => ids(await call<Found>('list_notes', { tagId })).sort();
    expect(await list(root)).toEqual([first, second].sort());
    expect(await list(child)).toEqual([second]);
    expect(await refusal('list_notes', { tagId: uuidv7() })).toContain('list_tags');

    const page = await call<{ nextCursor: string }>('list_tags', { limit: 2 });
    expect(page).toMatchObject({
      tags: [
        { id: apart, path: 'Home', parentId: null },
        { id: root, path: 'Work' },
      ],
    });
    expect(await call('list_tags', { limit: 2, cursor: page.nextCursor })).toEqual({
      tags: [{ id: child, name: 'Ideas', path: 'Work / Ideas', parentId: root }],
      nextCursor: null,
    });
  });

  it('search words in any form and language, the best match first', async () => {
    const weak = await note(`Shopping\n${'filler '.repeat(80)}\nbread once`);
    const strong = await note('Bread\nBaking breads: the bread flour, bread tin');
    const archived = await note('Old bread recipe', { isArchived: true });
    await note('Bread in the bin', { deletedAt: new Date() });
    const danish = await note('Rugbrødsopskrift\n100% fuldkorn');
    const search = (query: string, more: Record<string, unknown> = {}) =>
      call<Found>('search_notes', { query, ...more });
    const found = await search('bread');
    expect(ids(found)[0]).toBe(strong);
    expect(ids(found).sort()).toEqual([weak, strong, archived].sort());
    expect(found.notes.find(({ id }) => id === weak)!.excerpt).toContain('bread once');
    // English has stems, and every other text is found by its letters.
    expect(ids(await search('baked'))).toEqual([strong]);
    expect(ids(await search('brødsop'))).toEqual([danish]);
    expect(ids(await search('100%'))).toEqual([danish]);
    expect(ids(await search('r_gbr'))).toEqual([]);
    expect(ids(await search('the'))).toEqual([strong]);
    expect(ids(await search('"bread tin" OR fuldkorn')).sort()).toEqual([strong, danish].sort());
    expect(ids(await search('bread flour'))).toEqual([strong]);
    expect(ids(await search('bread', { place: 'archive' }))).toEqual([archived]);
    // What would be an error in a stricter syntax is only text here.
    await search('((" & !:* \\');
  });

  it('give every note once, a page at a time', async () => {
    const made: string[] = [];
    // All at the same microsecond, and all matching as well as each other.
    for (let i = 0; i < 7; i += 1) made.push(await note('Same words'));
    await server.sql`UPDATE notes SET updated_at = '2026-01-01T00:00:00.123456Z'`;
    for (const [name, args] of [
      ['list_notes', {}],
      ['search_notes', { query: 'words' }],
    ] as const) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Found = await call<Found>(name, {
          ...args,
          limit: 3,
          ...(cursor && { cursor }),
        });
        expect(page.notes.length).toBeLessThanOrEqual(3);
        seen.push(...ids(page));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(7);
      expect(seen.sort()).toEqual(made.sort());
    }
    expect(await refusal('list_notes', { cursor: 'made-up' })).toContain('without a cursor');
    expect((await refusal('list_notes', { limit: 51 })).toLowerCase()).toContain('limit');
  });

  it('list the reminders still to come', async () => {
    const remind = async (text: string, day: number, more = {}) => {
      const noteId = await note(text, more);
      await server.db.insert(schema.reminders).values({
        noteId,
        userId: owner.id,
        startsAt: `2031-01-0${day}T09:00`,
        nextAt: `2031-01-0${day}T09:00`,
        timeZone: 'UTC',
        floating: true,
        fireAt: new Date(`2031-01-0${day}T08:00:00Z`),
        recurrence: {
          frequency: 'weekly',
          interval: 1,
          weekdays: [1],
          weekdayOfMonth: null,
          until: null,
          count: null,
        },
      });
      return noteId;
    };
    await server.sql`INSERT INTO reminder_settings (user_id, time_zone) VALUES (${owner.id}, 'Europe/Oslo')`;
    const later = await remind('Later', 2);
    const sooner = await remind('Sooner', 1);
    await remind('In the trash', 1, { deletedAt: new Date() });
    const over = await remind('Over', 1);
    await server.sql`UPDATE reminders SET fire_at = NULL, next_at = NULL WHERE note_id = ${over}`;
    const first = await call<{ nextCursor: string }>('list_reminders', { limit: 1 });
    expect(first).toMatchObject({
      timeZone: 'Europe/Oslo',
      reminders: [
        {
          noteId: sooner,
          title: 'Sooner',
          at: '2031-01-01T09:00',
          timeZone: 'Europe/Oslo',
          instant: '2031-01-01T08:00:00.000Z',
          repeats: { frequency: 'weekly' },
        },
      ],
    });
    expect(await call('list_reminders', { cursor: first.nextCursor })).toMatchObject({
      reminders: [{ noteId: later }],
      nextCursor: null,
    });
  });

  it('never show a vault note, its reminder, its files or that it is there', async () => {
    const id = uuidv7();
    const file = uuidv7();
    await server.sql`INSERT INTO vaults (user_id, salt, iterations, password_key, recovery_key) VALUES (${owner.id}, '', 1, '', '')`;
    await server.db.insert(schema.vaultNotes).values({ id, userId: owner.id, data: 'sealed-data' });
    await server.db.insert(schema.attachments).values({
      id: file,
      userId: owner.id,
      noteId: id,
      name: 'Vault file',
      mimeType: 'application/octet-stream',
      size: 1,
      kind: 'file',
    });
    await server.db.insert(schema.reminders).values({
      noteId: id,
      userId: owner.id,
      startsAt: '2031-01-01T09:00',
      nextAt: '2031-01-01T09:00',
      timeZone: 'UTC',
      fireAt: new Date('2031-01-01T09:00:00Z'),
    });
    const client = await connect(token);
    const answers: unknown[] = [];
    for (const place of ['gallery', 'board', 'archive', 'trash', 'all but trash'])
      answers.push(await call('list_notes', { place }, client));
    for (const query of ['sealed', 'Vault', id, file])
      answers.push(await call('search_notes', { query }, client));
    for (const name of ['list_columns', 'list_tags', 'list_reminders'])
      answers.push(await call(name, {}, client));
    expect(answers.at(-1)).toMatchObject({ reminders: [], nextCursor: null });
    const said = JSON.stringify(answers);
    for (const trace of [id, file, 'sealed-data', 'Vault file']) expect(said).not.toContain(trace);
    // An ordinary note cannot be made to name the file either.
    const pointing = await note('x', {
      content: [{ type: 'file', props: { url: `attachment:${file}`, name: 'guess' } }],
    });
    expect(JSON.stringify(await call('read_note', { id: pointing }, client))).not.toContain(
      'Vault file',
    );
    // The same words as for an id that nobody has.
    expect(await refusal('read_note', { id })).toBe(await refusal('read_note', { id: uuidv7() }));
  });

  it('never show what is another account’s, or shared by one', async () => {
    const theirs = await note('Their secret', { userId: other.id });
    const shared = await note('Their shared secret', { userId: other.id });
    const tag = uuidv7();
    await server.db.insert(schema.tags).values({ id: tag, userId: other.id, name: 'Their tag' });
    await server.db.insert(schema.boardColumns).values({
      id: 'theirs',
      userId: other.id,
      name: 'Their column',
      color: 'red',
      position: 'b',
    });
    await server.db
      .insert(schema.noteShares)
      .values({ noteId: shared, userId: other.id, token: 't' });
    await server.db.insert(schema.sharedNotes).values({
      userId: owner.id,
      noteId: shared,
      token: 't',
      ownerId: other.id,
      ownerName: 'Other',
      content: [paragraph('Their shared secret')],
      position: 'a0',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await server.db.insert(schema.reminders).values({
      noteId: theirs,
      userId: other.id,
      startsAt: '2031-01-01T09:00',
      nextAt: '2031-01-01T09:00',
      timeZone: 'UTC',
      fireAt: new Date('2031-01-01T09:00:00Z'),
    });
    // Rows that name this account's note, or this account another's, are nobody's.
    const mine = await note('Mine');
    await server.db.insert(schema.attachments).values({
      id: uuidv7(),
      userId: other.id,
      noteId: mine,
      name: 'Their file',
      mimeType: 'text/plain',
      size: 1,
      kind: 'file',
    });
    const answers = [
      await call('list_notes', { place: 'all but trash' }),
      await call('search_notes', { query: 'secret' }),
      await call('read_note', { id: mine }),
      await call('list_columns'),
      await call('list_tags'),
      await call('list_reminders'),
    ];
    expect(ids(answers[0] as Found)).toEqual([mine]);
    expect(JSON.stringify(answers)).not.toMatch(/Their|theirs/);
    const unknown = await refusal('read_note', { id: uuidv7() });
    for (const id of [theirs, shared]) expect(await refusal('read_note', { id })).toBe(unknown);
    expect(await refusal('list_notes', { tagId: tag })).toBe(
      await refusal('list_notes', { tagId: uuidv7() }),
    );
    expect(await refusal('list_notes', { columnId: 'theirs' })).toBe(
      await refusal('list_notes', { columnId: 'nobody’s' }),
    );
    await server.sql`DELETE FROM board_columns WHERE id = 'theirs'`;
  });

  it('say nothing of what went wrong inside, to the app or the log', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await note('A secret plan');
    vi.spyOn(server.db, 'select').mockImplementation(() => {
      throw new Error('Failed query: select … params: secret plan');
    });
    const { catchMcpServer } = await import('./server');
    const { createMcpHandler } = await import('@modelcontextprotocol/server');
    const grant = {
      id: 'g',
      userId: owner.id,
      name: 'App',
      clientId: 'a',
      access: 'read' as const,
    };
    const handler = createMcpHandler(() => catchMcpServer(grant));
    try {
      const client = new Client({ name: 'test', version: '1.0.0' });
      open.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(resource), {
          fetch: (url, init) => handler.fetch(new Request(url, init)),
        }),
      );
      const result = await client.callTool({
        name: 'search_notes',
        arguments: { query: 'secret plan' },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(JSON.stringify(logged.mock.calls)).toContain('search_notes');
      expect(JSON.stringify(logged.mock.calls)).not.toContain('secret');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
