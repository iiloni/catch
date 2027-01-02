# Connected apps (MCP): where the code is

A map of how AI apps sign in and use notes. [The index](README.md) says how paths are shortened. All
of it is in `apps/server/src`, except the schemas.

Decision: ADR 0026. Rules: [`docs/rules/mcp.md`](../rules/mcp.md).

**The way in**, in order:

1. An app calls `/api/mcp` without a token. `mcp/endpoint.ts` answers 401 with the address of the
   documents that `oauth/public.ts` serves under `/.well-known/`.
2. It names itself: `/api/oauth/register`, or the address of a document that `oauth/clients.ts`
   fetches and checks.
3. It opens `/api/oauth/authorize` in the browser, which stores a row in `oauth_requests`, sets a cookie
   and goes on to `/connect?request=<id>`, a page of the web app. That page does not exist yet.
4. The page reads the request and approves or denies it through `routes/connectedApps.ts`, with the
   device's session token and the cookie. It gets a `callbackUrl` and sends the browser there.
5. The app trades the code for tokens, and later one refresh token for the next (`oauth/tokens.ts`).

**The tables** (`db/schema.ts`): `mcp_grants` is an app in an account; deleting the row ends it.
`oauth_tickets` holds the digests of a grant's codes and tokens. `oauth_clients` are registrations and
`oauth_requests` wait for an answer. None is synced. `oauth/prune.ts`
clears away what is over.

**For the app's pages**, `packages/shared/src/connectedApps.ts` has the schemas of
`/api/connected-apps`: `GET /` lists apps with the address to give a new one, `DELETE /:id`
disconnects, and `/requests/:id` with `/approve` and `/deny` are for `/connect`.
`serverFeaturesSchema` (`protocol.ts` there) tells whether the server has any of this.

**The tools**: `mcp/endpoint.ts` checks the request and its limits, `mcp/server.ts` picks the tools that
the grant allows and answers failures, `mcp/tool.ts` is what a tool is, and `mcp/notes.ts` has those
that read. `mcp/markdown.ts` turns blocks into Markdown and numbers them. To add a tool that writes,
put it in a file beside `notes.ts` with `access: 'write'` and add it to `tools` in `server.ts`.
It compares `contentVersion` before it changes a note (ADR 0026 has how).

**The tests** run the whole sign-in against a real database with `mcp/testServer.ts`:
`oauth/signIn.integration.test.ts` and `mcp/tools.integration.test.ts`. To try it with an app, run
`./scripts/dev.sh up`. A dev stack has `MCP_SERVER` on, but Claude Code wants HTTPS or `localhost`.
