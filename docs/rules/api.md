---
paths:
  - "packages/shared/src/**"
  - "apps/server/src/**"
  - "apps/web/src/lib/**"
---

# API contracts and authentication

## Compatibility

- Read [ADR 0013](../decisions/0013-api-compatibility.md) when changing API requests,
  responses, synced shapes, note encoding or write/replay behavior. Review old client → new
  server **and** new client → old server; shared TypeScript types only check one build.
- Keep `API_PROTOCOL_VERSION` and `SUPPORTED_API_PROTOCOLS` in
  `packages/shared/src/protocol.ts` unchanged for UI changes, compatible fixes and additions
  with working fallbacks. No bump is required per push or release. A new client depending on
  an added endpoint/field without a fallback also changes compatibility.
- For an incompatible contract, increment the client protocol and server maximum. Raise the
  minimum when old clients cannot work; keep it lower only with implemented, tested support
  for every protocol in the range. Add boundary/mixed-version tests, document the decision
  and upgrade order, and use a breaking Conventional Commit. Do not infer compatibility
  from SemVer, a Git hash or the database migration number.
- Shape column changes also require the collection's `schemaVersion` bump. Changes to queued
  write formats or persisted note content need a lossless device migration/adapter; the
  protocol gate and schemaVersion do not migrate the outbox. Never clear local data or
  classify protocol rejection as a permanent write failure to resolve incompatibility.
- Only the server's own 401 ends a session (ADR 0013). `compatibleFetch` sees to that and rejects over a
  proxy's as `fetch` does without a connection. A request made any other way goes by
  `observeSignedOut`, not by the status.
- New data routes are gated by default. Use `compatibleFetch` for client REST/attachment
  requests and `compatibleShapeFetch` for Electric; only `serverGivesRows` asks for a table once with the
  former, as it is no stream. Keep bootstrap/auth/update metadata and
  GET/HEAD byte-download contracts backward compatible; do not add mutation exemptions.

## Authentication

- The Android app runs on `https://localhost`, a different origin than the server, so all
  clients authenticate with Better Auth bearer tokens (`set-auth-token` header), not cookies.
  Only the signed token from `set-auth-token` works as a bearer token.
- The server ignores the session cookie, which can be another account's. A request that is answered
  for an account sends no cookies when it has no token: `compatibleFetch` sees to that, and one made
  any other way does it itself (ADR 0019).
