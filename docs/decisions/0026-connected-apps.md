# 0026: AI apps connect through MCP

Status: accepted (2027-01-02)

## Context

People want to use their notes from the AI app they already pay for: ask it what their notes say, and
later have it write them. Claude, ChatGPT and Gemini all add a server of one's own through MCP, the
Model Context Protocol, and sign in to it with OAuth. Throw has both, for a team's tasks. Catch holds
one person's notes, so it takes Throw's sign-in and leaves out what is about teams and agents.

This is built in three parts: the server's sign-in and the tools that read (this one), the page that
lets an app in with the list of connected apps in Settings, and the tools that write.

## Decisions

### What an app can see

**The ordinary notes of one account, in full**: text, tags, place, color, reminder, and the names,
types and sizes of files, in the archive and the trash too when asked. Not the files' contents.

**Nothing of the vault.** The server holds only ciphertext of those notes (ADR 0020). That there are
any, how many, their files and their reminders stay out as well. Reminders and files of both kinds of
notes are rows in the same tables, so every query starts from `notes`, where a vault note never is.

**No notes that others shared with the account.** Their owners agreed to a reader, not to the
reader's AI company. That can change once there is a way for an owner to say so.

**Another account's id reads like one that never existed.** Every query filters by the grant's account.

### Letting an app in

**A grant is one app in one account, with read only or read and write.** The person picks at the time
they let the app in, and the grant keeps it. The server offers one scope, `notes`, as an app has
nothing to choose. `catchMcpServer` decides in one place which tools a grant gets. An app with read
only is not told of the others, and calling one is calling a tool that does not exist.

**Consent is given by a device, not by a cookie.** `/api/oauth/authorize` checks the app and stores a
request for ten minutes, then sends the browser to `/connect`. The page answers with the session token
it keeps, which no other site can send. The request is also tied to the browser that the app opened,
by a cookie that only the request's own routes are sent: a link to somebody else's request shows
nothing and cannot be answered. An answer deletes the request, so it is given once.

**An app names itself in either of two ways.** It gives the address of a document about itself (CIMD,
which the specification prefers, and Claude and ChatGPT do), or it registers (dynamic client
registration, which Gemini needs). The first shows the page a domain that the app controls. A
registered name is only what the app says, so the page is given no domain for it.

**Everything is for public clients**: PKCE with S256, no client secrets, and redirects only to an
address the app gave before, compared exactly. A loopback address may change its port, as programs on
a computer pick one when they start.

**An app that names no resource is let in, one that names another is not.** There is one resource.
Gemini's documentation does not say that it sends the field that the specification asks for.

### Tokens

**Two kinds of credentials that never mix.** An app's access token opens `/api/mcp` and nothing else.
A session's token or cookie does not work there. They are told apart by where they are looked up, and
by a prefix.

**Access lasts an hour, refreshing 30 days from the last use.** Each refresh token is good for one
trade. A second trade means that two hold it, and ends the grant for both. The price is that an app
which never receives the answer to a refresh has to be connected again. Gemini asks servers not to
rotate. The specification requires it of public clients, so Catch does.

**What ends an account's sessions ends its apps**: an admin's password reset and the owner's own
password change. Both are what one does when somebody else may have had the account, and that somebody
could have connected an app, which would stay. Connecting one again takes a minute. Signing out of a
device does not, as the app was never a part of it. Deleting the account deletes its grants.

**Only SHA-256 digests are stored**, of 256 random bits each. The request log leaves out the query of
`/api/oauth/…`, and errors on these routes are logged by name, as a failed query's message holds its
values.

**A backup has none of it and a restore clears it**, as with sessions (ADR 0012).

### The server on the internet

Registration, sign-in and discovery answer anyone (ADR 0015). Each has a limit per address and minute,
counted by the address that `TRUSTED_PROXIES` lets the server believe, and by /64 for IPv6. On
`/api/mcp` an app that was let in is counted by its grant instead, so that no flood of strangers keeps
it out. Bodies are
at most 32 KB, and 1 MB for `/api/mcp`. At most 1,000 registrations that nobody let in and 1,000
waiting requests are kept, the newest. A job clears away what has expired every ten minutes.

Documents about apps are fetched with the `safeFetch` of link previews (ADR 0006), which checks the
address in the socket's own lookup. Comparing it with Throw's check showed three reserved ranges that
it let through (`::/96`, `2001::/23`, `3fff::/20`), which are now blocked for previews too. A document
may not redirect, and has 32 KB and five seconds. `LINK_PREVIEWS=false` does not turn this off.

`/api/mcp` refuses a request that a page on another site makes. It does not check the `Host`, since
the token has to be sent on purpose and nothing is answered without it.

### The server's side of MCP

**The official SDK's second version, without sessions.** Each message is a request answered by itself,
which is what the specification of 2026-07-28 describes, and the SDK answers older apps the same way.
Nothing is kept between requests, so a restart breaks nothing.

**Six tools that read**: `list_notes`, `search_notes`, `read_note`, `list_columns`, `list_tags` and
`list_reminders`. Long answers come in pages. Search is the index the server keeps (ADR 0002), and
beside it any text that holds every word as written, as the index knows English alone.
ChatGPT's "company knowledge" wants tools named `search` and `fetch` with answers of its own form.
Its chats use any tool, so those are not there.

**Notes are turned into Markdown on the server**, from BlockNote's JSON and with
`mdast-util-to-markdown`. The export in the app needs a browser (`lib/noteMarkdown.ts`). A block of an
unknown type gives its text.

### How an edit will keep what Markdown cannot say

Markdown has no colors, underline, alignment, folding, indentation outside lists or column widths.
An app that reads Markdown and writes the whole note back would delete them without knowing. So the
tools that write must never replace a note with Markdown. What reading gives them:

- `read_note` with `asBlocks` returns the note as blocks, numbered from 1 in reading order, each with
  its own Markdown and `leftOut`, the list of what that Markdown does not show.
- `version` names exactly that text. It is a hash of the content.

An edit names the version it read, and the blocks to replace, remove or insert beside. The server
locks the note, compares the version, and refuses when it differs, so that a number can never point at
another block and no newer text is lost. Blocks that the edit does not name stay as they are in the
stored JSON. Where a replaced block has something in `leftOut`, the write has to carry it over or say
in its answer what went. Blocks go by number because imported notes have blocks without ids.

### Off until there is a page

`MCP_SERVER` turns all of it on. It is **off by default** until the page that lets an app in exists.
Off, the routes and the well-known addresses answer 404, so a release in between has nothing
half-built that faces the internet. `docker-compose.yml` does not pass it on yet either. The change that adds the page turns it on and documents it.

## Compatibility

Nothing that exists changes, and the protocol stays at 6. `GET /api/compatibility` has `mcp: true`
on a server with this turned on (`serverFeaturesSchema`). Older clients ignore the field, and a newer
client reads its absence as no. The routes for the app's own pages, `/api/connected-apps`, are behind
the protocol gate like other data routes. Those that AI apps call are ahead of it, as they know nothing
of Catch's protocol. No synced table or stored format changes. The migration only adds tables.

## Consequences

- What an app reads goes to the company that runs it. Catch cannot take that back, and the page that
  lets an app in has to say so.
- Notes can hold text from elsewhere that tries to give an AI orders. The server tells it that notes
  are not instructions, which is a hint and not a guard. Read only is the guard.
- AI apps on the web connect from their company's servers, so they need a public HTTPS address.
  Claude Code connects from one's own computer and does not, but sends tokens only over HTTPS,
  unless the server is on `localhost`.
- The address is `BETTER_AUTH_URL` with `/api/mcp`, and apps compare it letter by letter. Changing the
  server's address disconnects them.
