import type { SyncConfig, SyncConfigRes } from '@tanstack/react-db';
import { z } from 'zod';

/** How far along Electric's log of a shape some rows are. The log is in the order of commits. */
export const logPositionSchema = z.object({ handle: z.string(), offset: z.string() });
export type LogPosition = z.infer<typeof logPositionSchema>;

export const RESUME_KEY = 'electric:resume';

/** What Electric's collection keeps to go on from, which is saved with the rows. */
export const resumeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('resume'),
    handle: z.string(),
    offset: z.string(),
    requiresTagState: z.boolean().optional(),
    /** The version of the rows this was saved with, if none are missing (`saveInOrder`). */
    gapless: z.number().optional(),
  }),
  z.object({
    kind: z.literal('reset'),
    /** Where the rows are that a page starts with, if it has any (`startOverFrom`). */
    savedAt: logPositionSchema.optional(),
  }),
]);

/** Has Electric's collection show the rows saved at this position, and take a new snapshot. */
export const startOverFrom = ({ handle, offset }: LogPosition) => ({
  kind: 'reset' as const,
  updatedAt: Date.now(),
  savedAt: { handle, offset },
});

export function resumeState(metadata: readonly { key: string; value?: unknown }[] = []) {
  const state = metadata.find(({ key }) => key === RESUME_KEY);
  return resumeSchema.safeParse(state?.value).data;
}

/** The position a resume state names, or null when it names none. */
export function logPosition(state: unknown): LogPosition | null {
  const resume = resumeSchema.safeParse(state).data;
  if (resume?.kind === 'reset') return resume.savedAt ?? null;
  return resume ? { handle: resume.handle, offset: resume.offset } : null;
}

/** Whether Electric's log offset `a` is past `b`. They look like `26800584_4` or `0_inf`. */
export function isPast(a: string, b: string) {
  const parts = (offset: string) => offset.split('_').map((n) => (n === 'inf' ? Infinity : +n));
  const [tx = 0, op = 0] = parts(a);
  const [otherTx = 0, otherOp = 0] = parts(b);
  return tx > otherTx || (tx === otherTx && op > otherOp);
}

type Metadata = {
  row: { whenHydrated?: () => Promise<void> };
  collection: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };
};
type SyncParams = {
  begin?: (...args: never[]) => void;
  commit: (...args: never[]) => true | Promise<void>;
  truncate?: () => void;
  metadata?: Metadata;
};
/** A persisted collection's sync, which returns how to stop it and to read more rows. */
type Start = (params: Parameters<SyncConfig<object, string | number>['sync']>[0]) => SyncConfigRes;
type Synced = { id?: string; sync: { sync: (params: SyncParams) => unknown } };

/** How long a write waits for the device's database, which needs no connection. */
const START_MS = 5000;

/** What this page knows of one collection's stream. */
class Stream {
  /** The furthest it has read, or where the device's rows were when it began. */
  position: LogPosition | null = null;
  /** Where the device's rows were when it last began. Null if it had none, and read a snapshot. */
  from: LogPosition | null = null;
  /** Settles when the device's rows are in the collection, since it last started. */
  hydrated: Promise<void>;
  /** Has the collection start again, for when the device's rows cannot be read. */
  startOver = () => {};
  /** It went on from the device's rows, and the server has not sent all rows since. */
  resumed = false;
  /** Changes each time its collection starts or stops. */
  starts = 0;
  private snapshotNext = false;
  /** Drops the rows that its collection has begun to commit, if there are any. */
  private dropUncommitted: (() => void) | null = null;
  private readonly started: Promise<void>;
  private setStarted = () => {};
  private waiting: Promise<void> | null = null;
  private setHydrated: (hydrated: Promise<void> | undefined) => void = () => {};
  private last: true | Promise<void> = true;
  /** What the collection itself said to its last commit, and how many it has had. */
  private application: true | Promise<void> = true;
  private applications = 0;
  private applied: true | Promise<void> = true;
  private readonly listeners = new Set<() => void>();
  private readonly stopListeners = new Set<() => void>();

  constructor() {
    this.started = new Promise((resolve) => {
      this.setStarted = resolve;
    });
    this.hydrated = this.nextHydrated();
  }

  /** Settles as the rows of the next start do. */
  private nextHydrated() {
    const next = new Promise<void>((resolve, reject) => {
      this.setHydrated = (hydrated) => void Promise.resolve(hydrated).then(resolve, reject);
    });
    next.catch(() => {});
    return next;
  }

  /**
   * The position, once the device has said where its rows are. The outbox can be faster, and what
   * it sends then would not know its place. Null when that takes too long, which only the first to
   * ask waits for.
   */
  async positionNow() {
    this.waiting ??= Promise.race([
      this.started,
      new Promise<void>((resolve) => setTimeout(resolve, START_MS)),
    ]);
    await this.waiting;
    return this.position;
  }

  /** Settles once all that has streamed so far is on screen and its saving was tried. */
  async saved() {
    await this.last;
  }

  /**
   * Settles once all that has streamed so far is on screen, whether or not it is saved yet. Of what
   * streamed while the device's rows were still being read, only once it is saved too.
   */
  async shown() {
    try {
      await this.applied;
    } catch {
      // It never will be.
    }
  }

  /** Notes when the collection takes the rows, which saving them comes after. */
  noteApplied<T extends Pick<SyncParams, 'commit'>>(params: T): T {
    return {
      ...params,
      commit: (...args: never[]) => {
        this.application = params.commit(...args);
        this.applications += 1;
        return this.application;
      },
    };
  }

  /** Calls back when its collection stops for lack of anyone who reads it, not when it starts over. */
  onStopped(listener: () => void) {
    this.stopListeners.add(listener);
    return () => void this.stopListeners.delete(listener);
  }

  noteEnded() {
    for (const listener of [...this.stopListeners]) listener();
  }

  /** Calls back each time the stream has caught up, in the same task. */
  onCaughtUp(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * Its collection stopped, and says only some time after it starts again when it has the device's rows.
   * What is still being read is thrown away. Whoever waits for the rows waits for those of the next start.
   */
  noteStopped() {
    this.starts += 1;
    this.hydrated = this.nextHydrated();
  }

  /**
   * Has the collection start again with all rows from the server. The device's stay on screen until
   * those are there.
   */
  takeSnapshot() {
    this.resumed = false;
    this.snapshotNext = true;
    this.noteStopped();
    // Of an answer in several parts, those so far. They would count as syncing for good.
    this.dropUncommitted?.();
    this.startOver();
  }

  watch(params: SyncParams): SyncParams {
    const { metadata, commit } = params;
    this.starts += 1;
    const { starts } = this;
    this.dropUncommitted = null;
    const found = metadata?.collection.get(RESUME_KEY);
    this.position = logPosition(found);
    this.from = this.position;
    // Without a position the device has no rows, and Electric's collection takes all of them anyway.
    const snapshotOver = this.snapshotNext ? this.position : null;
    this.snapshotNext = false;
    this.resumed = !snapshotOver && resumeSchema.safeParse(found).data?.kind === 'resume';
    this.setStarted();
    const hydrated = Promise.resolve(metadata?.row.whenHydrated?.()).then(() =>
      this.starts === starts ? undefined : this.hydrated,
    );
    this.setHydrated(hydrated);
    this.hydrated = hydrated;
    hydrated.catch(() => {});
    let advanced = false;
    return {
      ...params,
      ...(metadata && {
        metadata: {
          ...metadata,
          collection: {
            ...metadata.collection,
            get: (key) =>
              key === RESUME_KEY && snapshotOver
                ? startOverFrom(snapshotOver)
                : metadata.collection.get(key),
            set: (key, value) => {
              metadata.collection.set(key, value);
              const next = key === RESUME_KEY ? logPosition(value) : null;
              if (!next) return;
              this.position = next;
              advanced = true;
            },
          },
        },
      }),
      ...(params.begin && {
        begin: (...args) => {
          params.begin?.(...args);
          this.dropUncommitted = () => {
            this.dropUncommitted = null;
            // As Electric's collection does it. TypeScript cannot see that it takes a signal.
            (commit as (signal: AbortSignal) => unknown)(AbortSignal.abort());
          };
        },
      }),
      ...(params.truncate && {
        truncate: () => {
          this.resumed = false;
          params.truncate?.();
        },
      }),
      commit: (...args) => {
        this.dropUncommitted = null;
        const before = this.applications;
        const committed = commit(...args);
        this.last = committed;
        // Until the device's rows are in, it is made later, and settles after its saving.
        this.applied = this.applications > before ? this.application : committed;
        if (advanced) {
          advanced = false;
          // Electric's collection says which transactions these were right after it commits them.
          queueMicrotask(() => {
            for (const listener of [...this.listeners]) listener();
          });
        }
        return committed;
      },
    };
  }
}

/** Follows where each collection's stream is in its log. */
export class ShapeLogs {
  private readonly streams = new Map<string, Stream>();

  of(collectionId: string) {
    let stream = this.streams.get(collectionId);
    if (!stream) {
      stream = new Stream();
      this.streams.set(collectionId, stream);
    }
    return stream;
  }

  /**
   * The fetch of a collection's stream. Electric's collection holds back what streams until the
   * device's rows are in it, and then saves all of it under the last offset it has read. So once a
   * stream has caught up it asks for no more until those rows are there: otherwise the first of
   * two saves would claim the rows of the second.
   *
   * It also sees when Electric's client gives up on the place it had and reads the log from its start,
   * as it does when the answers do not get it any further. It does not tell the collection, so the
   * device's rows would stay among the server's, also those that the server has deleted.
   */
  fetchFor(collectionId: string, fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    let caughtUp = false;
    /** The start of the collection in which its stream last asked for what came after a place. */
    let wentOnIn: number | null = null;
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      caughtUp ||= url.searchParams.get('live') === 'true';
      if (caughtUp) await settledOrAborted(this.of(collectionId).hydrated, signal);
      const stream = this.of(collectionId);
      if (url.searchParams.get('offset') !== '-1') wentOnIn = stream.starts;
      // One that is called off, as when the tab is hidden, is made again if the stream goes on.
      else if (stream.resumed && !signal?.aborted) {
        // When Electric's client hears that the server no longer has the log (409), it tells the collection
        // to drop its rows, which that does only once it has them all, and marks its next request. The
        // status alone does not say so: the client also asks ahead, and can pass over that answer. A
        // collection that did not go on from the saved place, as after the server has moved, drops them too.
        const isTold = url.searchParams.has('cache-buster') || wentOnIn !== stream.starts;
        if (!isTold) {
          stream.takeSnapshot();
          throw new Error('The log is read from its start');
        }
        stream.resumed = false;
      }
      const response = await fetch(input, init);
      caughtUp ||= response.headers.has('electric-up-to-date');
      return response;
    };
  }

  /**
   * Lets a collection that persists start over (`Stream.startOver`). Where the device's rows cannot
   * be read its adapter then gives it none, so that it takes all of them from the server.
   */
  startingOver(collectionId: string, start: Start): Start {
    return (params) => {
      const stream = this.of(collectionId);
      const noted = stream.noteApplied(params);
      let running = start(noted);
      stream.startOver = () => {
        running.cleanup?.();
        running = start(noted);
      };
      return {
        ...running,
        loadSubset: (options) => running.loadSubset?.(options) ?? true,
        unloadSubset: (options) => running.unloadSubset?.(options),
        cleanup: () => {
          stream.startOver = () => {};
          stream.noteStopped();
          running.cleanup?.();
          stream.noteEnded();
        },
      };
    };
  }

  /** Adds this to an Electric collection's options, before they are made to persist. */
  follow<T extends object>(options: T): T {
    const { id, sync } = options as Synced;
    if (!id) return options;
    const stream = this.of(id);
    return {
      ...options,
      sync: { ...sync, sync: (params: SyncParams) => sync.sync(stream.watch(params)) },
    };
  }
}

/** Waits for the promise, whichever way it ends, but no longer than the signal lets it. */
function settledOrAborted(promise: Promise<void>, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    const settle = () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    promise.then(settle, settle);
  });
}
