import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  type CompatibilityIssue,
  protocolCompatibility,
  protocolErrorSchema,
  protocolRangeSchema,
} from '@catch/shared';
import { getAuthToken } from './auth';
import { catchUp } from './catchUp';
import { refuseHeld } from './heldChanges';
import { getServerUrl } from './serverUrl';
import { tryAgainSoon } from './shapeRetry';
import { getSyncStatus, subscribeToSyncStatus, updateSyncStatus } from './syncStatus';

export class CompatibilityError extends Error {
  constructor(readonly issue: CompatibilityIssue) {
    super(issue === 'client-too-old' ? 'Waiting for an app update' : 'Waiting for a server update');
  }
}

/**
 * Whether the server marks its answers, going by whether that of the last check arrived marked. A
 * server from before the mark does not, and a proxy may take it off.
 */
let marksAnswers = false;

/** Whether Catch's server may have given this answer, rather than something in front of it. */
export function mayBeOwnAnswer(response: Response) {
  return !marksAnswers || response.headers.has(API_PROTOCOL_HEADER);
}

/**
 * The tables whose last request a proxy answered with a 401, by path, and the signal of that request.
 * The proxy can let the check through and nothing else, so only the tables themselves say that the
 * server can be reached again.
 */
const refusedTables = new Map<string, AbortSignal | null | undefined>();
/**
 * How long a table's request may go unanswered before it counts as let through. A proxy refuses one at
 * once, and the server holds a live one for some 20 seconds while nothing changes.
 */
const LET_THROUGH_MS = 2000;

/** Whether a proxy turns tables away with a 401. */
export function areTablesTurnedAway() {
  return refusedTables.size > 0;
}

let checkedUntil = 0;
let checking: Promise<void> | null = null;
/** The last check got no answer it could use. */
let unreachable = false;
/**
 * The tables whose last request failed, by path, unless the server has come back since. With each, the
 * number of that request, and how many changes had left when it got through after that, if this came too
 * soon to be told of.
 */
const awayTables = new Map<string, { failed: number; sentBefore?: number }>();
/** How many requests for tables have left, which numbers them. */
let tableRequests = 0;
/**
 * The least between two returns that tables tell of, and between two that the check does. A change
 * that cannot get through would otherwise be sent again each time that a server which comes and goes
 * is back, or that one of the many tables loses a request.
 */
const RETURNS_APART_MS = 30_000;
/** When each last told of one while changes waited. Without any, nothing was sent again. */
let tableReturnedAt = Number.NEGATIVE_INFINITY;
let checkReturnedAt = Number.NEGATIVE_INFINITY;
/** Tells of a return by the check that came too soon after the last. */
let heldBack: ReturnType<typeof setTimeout> | undefined;
/** The same for a return that a table told of too soon. */
let tableHeldBack: ReturnType<typeof setTimeout> | undefined;
/** The requests that may change something and have left, past the check before them. */
let writesSent = 0;
/** How many of them had left when the server was last back, also if that is yet to be told of. */
let sentBeforeBack = 0;
const backListeners = new Set<() => void>();

/**
 * Calls `listener` once the server is back: it answers the check after it had not, or else a table
 * gets through that had failed, unless a change is blocked. One that synced all along says nothing
 * new, or it would keep saying so for as long as another fails.
 */
export function onServerBack(listener: () => void) {
  backListeners.add(listener);
  return () => void backListeners.delete(listener);
}

/**
 * Tells whether a change has left since, and whether one had before the server was last back. Also one
 * that is answered by now.
 */
export function watchWritesSent() {
  const before = writesSent;
  return { now: () => writesSent > before, beforeBack: () => sentBeforeBack > before };
}

/**
 * The outbox is done with a change and sends the next at once, so no return is left to tell of, and
 * the next one is told of at once.
 */
export function noteWriteDone() {
  clearTimeout(heldBack);
  clearTimeout(tableHeldBack);
  for (const [table, { sentBefore }] of awayTables)
    if (sentBefore !== undefined) awayTables.delete(table);
  gotThrough.clear();
  tableReturnedAt = checkReturnedAt = Number.NEGATIVE_INFINITY;
}

/**
 * A table that had failed gets through. The check can work while the database is away, so it does not
 * always tell. A blocked change was refused by something that answers, and tables that fail now and
 * then must not hurry it.
 */
function tableIsBack(table: string) {
  const isBlocked = getSyncStatus().blocked !== null;
  if (canTellOfReturn(table))
    gotThrough.set(table, { at: performance.now(), whileBlocked: isBlocked });
  if (isBlocked) awayTables.delete(table);
  const away = awayTables.get(table);
  if (!away) return;
  away.sentBefore ??= writesSent;
  clearTimeout(tableHeldBack);
  const wait = tableReturnedAt + RETURNS_APART_MS - performance.now();
  if (wait <= 0) return tellOfTables();
  // Still counted as away, and told of once the time is over: its next request can be held for long.
  const madeBefore = tableRequests;
  tableHeldBack = setTimeout(() => {
    // If any is away again, the next return tells. Only a request made since then can say so: the server
    // can hold that of a table that failed before, for it asks with `live` (`canTellOfReturn`).
    const tables = [...awayTables.values()];
    const isAway = unreachable || tables.some(({ failed }) => failed > madeBefore);
    // Unless the check has told of it meanwhile.
    const isUntold = tables.some(({ sentBefore }) => sentBefore !== undefined);
    if (!isAway && isUntold && !getSyncStatus().blocked) tellOfTables();
  }, wait);
}

function tellOfTables() {
  if (getSyncStatus().pending > 0) tableReturnedAt = performance.now();
  for (const { sentBefore } of awayTables.values())
    sentBeforeBack = Math.max(sentBeforeBack, sentBefore ?? 0);
  awayTables.clear();
  serverIsBack();
}

/**
 * When each table last got through after a failure, by path, since the outbox last went on, and whether
 * a change was blocked then.
 */
const gotThrough = new Map<string, { at: number; whileBlocked: boolean }>();

/**
 * Whether the next answer to a table can tell of a return: its last request failed, and it has not just
 * been back. Otherwise one whose live requests alone fail would be asked for its rows over and over.
 * What it said while a change was blocked told the outbox nothing, so it no longer counts once none is.
 */
export function canTellOfReturn(table: string) {
  if (!awayTables.has(table)) return false;
  const last = gotThrough.get(table);
  if (!last || (last.whileBlocked && !getSyncStatus().blocked)) return true;
  return performance.now() >= last.at + RETURNS_APART_MS;
}

const answerListeners = new Set<() => void>();

/**
 * Calls `listener` each time the server gives a table's rows, or says that there are none. Unlike the
 * check, that takes its database, as a change does.
 */
export function onTableAnswer(listener: () => void) {
  answerListeners.add(listener);
  return () => void answerListeners.delete(listener);
}

/** The check works after it had not. It may never fail again, so one too soon is told of later. */
function checkIsBack() {
  clearTimeout(heldBack);
  sentBeforeBack = writesSent;
  const tell = () => {
    if (getSyncStatus().pending > 0) checkReturnedAt = performance.now();
    serverIsBack();
  };
  const wait = checkReturnedAt + RETURNS_APART_MS - performance.now();
  if (wait <= 0) return tell();
  heldBack = setTimeout(() => {
    // Away again, the next return tells.
    if (!unreachable) tell();
  }, wait);
}

function serverIsBack() {
  for (const listener of backListeners) listener();
}

/** The server answers. A change still waiting says so itself once it has been tried. */
function noteReached() {
  if (getSyncStatus().pending === 0) updateSyncStatus({ offline: false });
}

/** The bootstrap endpoint is stable and public, including when data requests are blocked. */
export function checkCompatibility(force = false): Promise<void> {
  if (!force && Date.now() < checkedUntil) return Promise.resolve();
  checking ??= (async () => {
    // Not one that fails while this is asked: the server can answer before its database is back.
    const awayBefore = [...awayTables.keys()];
    const response = await fetch(`${getServerUrl()}/api/compatibility`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    // Every server since protocol 1 has this route. Without it, this is a proxy whose server is
    // restarting, or a server from before. Nothing is sent to either, and it is asked again.
    if (!response.ok) throw new Error('Could not check API compatibility');
    // A malformed bootstrap response, or a proxy's sign-in page, is retryable. It is neither a Zod
    // write-validation failure nor an answer to the write that is waiting for this.
    const range = protocolRangeSchema.safeParse(await response.json().catch(() => null));
    if (!range.success) throw new Error('Could not verify API compatibility');
    marksAnswers = response.headers.has(API_PROTOCOL_HEADER);
    updateSyncStatus({
      incompatibility: protocolCompatibility(API_PROTOCOL_VERSION, range.data),
    });
    checkedUntil = Date.now() + 60_000;
    if (!areTablesTurnedAway()) noteReached();
    // The check is answered at once, a live shape request only when something changes.
    if (unreachable) {
      unreachable = false;
      for (const table of awayBefore) awayTables.delete(table);
      tryAgainSoon();
      checkIsBack();
    }
  })()
    .catch((error: unknown) => {
      unreachable = true;
      checkedUntil = 0;
      updateSyncStatus({ offline: true });
      throw error;
    })
    .finally(() => {
      checking = null;
    });
  return checking;
}

/**
 * Whether Catch's server answers now. To ask once something else has answered a change: a hotel's
 * sign-in page, or a proxy whose server restarts, answers this one too.
 */
export const isServerThere = () =>
  checkCompatibility(true).then(
    () => true,
    () => false,
  );

/**
 * Asks whether the server still answers after a shape request failed. Writes cannot tell while
 * the one ahead of them waits for this stream to bring it back (`pushWrites`), and the stream's
 * next request cannot either: a live one is only answered once something changes. `request` is the
 * number of the one that failed.
 */
function recheckServer(table: string, request: number) {
  // Otherwise a check has just failed or is on its way, or the next request makes one.
  if (Date.now() < checkedUntil) {
    checkedUntil = 0;
    checkCompatibility().catch(() => {});
  }
  // After that check has begun, so that its answer does not count for this table.
  awayTables.set(table, { failed: request });
}

export async function ensureCompatible() {
  await checkCompatibility();
  const { incompatibility } = getSyncStatus();
  if (incompatibility) throw new CompatibilityError(incompatibility);
}

export const protocolHeaders = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };

/** Also handles a server upgrade between the bootstrap check and an actual request. */
export async function observeProtocolResponse(response: Response) {
  if (response.status !== 426) return;
  const error = protocolErrorSchema.safeParse(await response.clone().json());
  if (!error.success) throw new Error('Could not verify API compatibility');
  const issue = protocolCompatibility(API_PROTOCOL_VERSION, error.data.protocol);
  if (!issue) throw new Error('The server rejected a supported API protocol');
  updateSyncStatus({ incompatibility: issue });
  checkedUntil = Date.now() + 60_000;
  throw new CompatibilityError(issue);
}

/**
 * The browser's session cookie is whichever account signed in last. An older server answers for
 * that one when a request has no token, as on a page whose account another tab signed out, so
 * such a request takes no cookies along. Beside a token they are harmless, and a proxy with a
 * sign-in of its own needs them (ADR 0019).
 */
export function credentialsFor(headers: Headers): RequestCredentials {
  return /^Bearer \S/.test(headers.get('Authorization') ?? '') ? 'same-origin' : 'omit';
}

/**
 * Something in front of the server asked for a sign-in, so the request never reached it. Reads as the
 * browser's own error does, since some pages show it.
 */
class ProxySignInError extends TypeError {
  constructor() {
    super('Failed to fetch');
  }
}

/** The sessions that the server is being asked about, by the credential of each. */
const sessionQuestions = new Map<string | null, Promise<boolean>>();
/** The last credential that was not said to have ended, and when that was. */
let lastStanding: { authorization: string | null; at: number } | null = null;

/**
 * Whether the server says that a session has ended. It answers this question with a 200 either way,
 * so a proxy that puts a page of its own in place of the server's 401s lets the answer through.
 * An answer counts for every request that had left by then, however late the proxy refuses it.
 */
function hasSessionEnded(authorization: string | null, sentAt: number) {
  if (lastStanding?.authorization === authorization && sentAt < lastStanding.at)
    return Promise.resolve(false);
  let question = sessionQuestions.get(authorization);
  if (!question) {
    const headers = new Headers(authorization ? { Authorization: authorization } : undefined);
    question = fetch(`${getServerUrl()}/api/auth/get-session`, {
      cache: 'no-store',
      credentials: credentialsFor(headers),
      headers,
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (response) => response.ok && (await response.json()) === null)
      .catch(() => false)
      .then((hasEnded) => {
        if (!hasEnded) lastStanding = { authorization, at: performance.now() };
        return hasEnded;
      })
      .finally(() => sessionQuestions.delete(authorization));
    sessionQuestions.set(authorization, question);
  }
  return question;
}

/** Settles as the question does, or rejects once the request that waits for it is called off. */
function unlessAborted<T>(question: Promise<T>, signal?: AbortSignal | null) {
  if (!signal) return question;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    question.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Notices that this page's session has ended, by the 401 to a request that left at `sentAt` with
 * these headers. Something in front of the server can answer one too, which says nothing about the
 * session (ADR 0013): that rejects as `fetch` does when the server cannot be reached.
 */
export async function observeSignedOut(
  response: Response,
  headers: Headers,
  sentAt: number,
  signal?: AbortSignal | null,
) {
  if (response.status !== 401) return;
  const hasEnded = () =>
    unlessAborted(hasSessionEnded(headers.get('Authorization'), sentAt), signal);
  if (!mayBeOwnAnswer(response) && !(await hasEnded())) {
    // The next request asks first whether the server is there.
    checkedUntil = 0;
    // Unread, it could keep its connection from the requests that follow.
    await response.body?.cancel();
    throw new ProxySignInError();
  }
  updateSyncStatus({ signedOut: true });
}

export const compatibleFetch: typeof fetch = (input, init) =>
  gatedFetch(input, init, { ownSession: true, beforeChange: refuseHeld });

/** Also while the account signs out, for what the sign-out itself has the server change. */
export const unheldFetch: typeof fetch = (input, init) =>
  gatedFetch(input, init, { ownSession: true });

/**
 * A request sent with the token of an account that is signed in on this device but is not
 * the one this page uses (ADR 0019). Its session ending says nothing about this page's.
 */
export const compatibleFetchAsOther: typeof fetch = (input, init) =>
  gatedFetch(input, init, { ownSession: false });

async function gatedFetch(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  {
    ownSession,
    beforeChange,
    send = (...request) => fetch(...request),
  }: {
    ownSession: boolean;
    /** Runs as a request that may change something is about to leave. */
    beforeChange?: () => void;
    send?: typeof fetch;
  },
) {
  await ensureCompatible();
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => {
    headers.set(key, value);
  });
  headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION));
  const credentials = init?.credentials ?? credentialsFor(headers);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (method !== 'GET' && method !== 'HEAD') {
    beforeChange?.();
    writesSent += 1;
  }
  const sentAt = performance.now();
  const response = await send(input, { ...init, credentials, headers });
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (ownSession) await observeSignedOut(response, headers, sentAt, signal);
  await observeProtocolResponse(response);
  return response;
}

function waitForSync(ready: () => boolean, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      unsubscribe();
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const abort = () => finish();
    const unsubscribe = subscribeToSyncStatus(() => {
      if (ready()) finish();
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (ready() || signal?.aborted) finish();
  });
}

/** The server answers a table's request, or holds it, so no proxy refuses that table any more. */
function noteLetThrough(table: string) {
  if (!areTablesTurnedAway()) return;
  refusedTables.delete(table);
  // One whose request was called off may never be asked for again, and would count for good.
  for (const [other, signal] of refusedTables) if (signal?.aborted) refusedTables.delete(other);
  if (!areTablesTurnedAway()) noteReached();
}

/** Sends a table's request, which is let through if it is held after the last was refused. */
const tableFetch = (table: string, input: RequestInfo | URL, init?: RequestInit) =>
  gatedFetch(input, init, {
    ownSession: true,
    send: async (...request) => {
      catchUp.sent(input);
      if (!refusedTables.has(table)) return fetch(...request);
      // For the request alone: once it is refused, the server can be slow to say whether the session
      // stands.
      const timer = setTimeout(() => noteLetThrough(table), LET_THROUGH_MS);
      try {
        return await fetch(...request);
      } finally {
        clearTimeout(timer);
      }
    },
  });

/** Keep Electric's stream alive but idle; its default handling terminates on a 426. */
export const compatibleShapeFetch: typeof fetch = async (input, init) => {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const table = new URL(input instanceof Request ? input.url : input, location.href).pathname;
  for (;;) {
    signal?.throwIfAborted();
    await waitForSync(() => !getSyncStatus().signedOut, signal);
    let request = tableRequests;
    try {
      await ensureCompatible();
      // Only now, as another table can get through while this one waits for the check.
      tableRequests += 1;
      request = tableRequests;
      const response = await tableFetch(table, input, init);
      // Electric makes a 401 terminal. Keep its local collection alive until reauthentication.
      if (response.status === 401) continue;
      // A proxy in front of a server that is down, or only Electric being down.
      if (response.status >= 500) recheckServer(table, request);
      // Electric's client ends the stream for good over an answer that is not Electric's, such as a
      // captive portal's page or a proxy's 404, and `retryingShape` would take it for the server
      // being back. After an error the stream tries again.
      const isForeign = response.ok
        ? !response.headers.has('electric-handle')
        : response.status < 500 && response.status !== 429 && !mayBeOwnAnswer(response);
      if (isForeign) {
        // Unread, it could keep its connection from the requests that follow.
        await response.body?.cancel();
        throw new Error('Not an answer from Electric');
      }
      // The server's own, also one that says that Electric is down.
      if (mayBeOwnAnswer(response)) noteLetThrough(table);
      if (response.ok) {
        tableIsBack(table);
        for (const listener of answerListeners) listener();
      }
      return response;
    } catch (error) {
      if (!(error instanceof CompatibilityError)) {
        if (!signal?.aborted) {
          if (error instanceof ProxySignInError) {
            refusedTables.set(table, signal);
            updateSyncStatus({ offline: true });
          }
          recheckServer(table, request);
        }
        throw error;
      }
      await waitForSync(() => !getSyncStatus().incompatibility, signal);
    }
  }
};

/**
 * Whether the server would give this page the rows of a table now, for one whose own database is
 * silent. The check does not say so, as a proxy can let it through and refuse the tables. Nor do the
 * streams: a page that starts asks for no table before the device has said how far it has its rows.
 * So this asks for the table as a page without rows does, and leaves those unread.
 */
export async function serverGivesRows(shape: string) {
  try {
    await checkCompatibility(true);
    const { incompatibility, signedOut } = getSyncStatus();
    if (incompatibility || signedOut) return false;
    const response = await compatibleFetch(`${getServerUrl()}/api/shapes/${shape}?offset=-1`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${getAuthToken() ?? ''}` },
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.ok && response.headers.has('electric-handle');
  } catch {
    return false;
  }
}
