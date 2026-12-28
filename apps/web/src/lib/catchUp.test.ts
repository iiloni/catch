import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCatchUp,
  GIVE_UP_MS,
  LINGER_MS,
  MIN_SHOWN_MS,
  SHOW_AFTER_MS,
  SILENCE_MS,
} from './catchUp';
import { updateSyncStatus } from './syncStatus';

let hidden = false;
let catchUp: ReturnType<typeof createCatchUp>;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  catchUp = createCatchUp();
});
afterEach(() => {
  updateSyncStatus({ offline: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const upToDate = () => new Response('[]', { headers: { 'electric-up-to-date': '' } });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A stream whose requests are answered, and whose rows are drawn, when the test says so. */
function stream(shape: string, { expected = true } = {}) {
  let caughtUp = () => {};
  let stop = () => {};
  let draw = () => {};
  let drawn = Promise.resolve();
  let settle: PromiseWithResolvers<Response>;
  const log = {
    onCaughtUp: (listener: () => void) => {
      caughtUp = listener;
    },
    onStopped: (listener: () => void) => {
      stop = listener;
    },
    shown: () => drawn,
  };
  catchUp.watch(shape, log, expected);
  let leaves = true;
  const fetch = catchUp.follow((input) => {
    if (leaves) catchUp.sent(input);
    settle = Promise.withResolvers();
    return settle.promise;
  });
  return {
    ask({ live = false, signal }: { live?: boolean; signal?: AbortSignal } = {}) {
      const query = live ? 'offset=1_0&live=true' : 'offset=1_0';
      fetch(`https://catch.example/api/shapes/${shape}?${query}`, { signal }).catch(() => {});
    },
    /** Has the requests wait before they leave, as for the compatibility check. */
    keepIn() {
      leaves = false;
    },
    leave: () => catchUp.sent(`https://catch.example/api/shapes/${shape}`),
    /** The server's answer. */
    async answer(response = upToDate()) {
      settle.resolve(response);
      await pass(0);
    },
    async fail() {
      settle.reject(new TypeError('Failed to fetch'));
      await pass(0);
    },
    holdRows() {
      drawn = new Promise((resolve) => {
        draw = resolve;
      });
    },
    async drawRows() {
      draw();
      await pass(0);
    },
    /** Electric's collection has committed the answer. */
    async commit() {
      caughtUp();
      await pass(0);
    },
    /** Nothing reads the collection any more. */
    async end() {
      stop();
      settle.reject(new DOMException('Aborted', 'AbortError'));
      await pass(0);
    },
    async catchUp() {
      await this.answer();
      await this.commit();
      this.ask({ live: true });
    },
  };
}

function setHidden(next: boolean) {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

/** A page that has everything, with one request held for changes. */
async function current(shape: string) {
  const tasks = stream(shape);
  tasks.ask();
  await tasks.catchUp();
  await pass(SHOW_AFTER_MS + GIVE_UP_MS);
  expect(catchUp.isShown()).toBe(false);
  return tasks;
}

it('shows on a cold start or reload until every stream has caught up, slow ones too', async () => {
  const [tasks, comments] = [stream('tasks'), stream('comments')];
  await pass(SHOW_AFTER_MS - 1);
  expect(catchUp.isShown()).toBe(false);
  await pass(1);
  expect(catchUp.isShown()).toBe(true);
  tasks.ask();
  comments.ask();
  await tasks.catchUp();
  await pass(10_000);
  expect(catchUp.isShown()).toBe(true);
  await comments.catchUp();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('shows nothing when everything arrives quickly', async () => {
  const seen = vi.fn();
  const tasks = stream('tasks');
  tasks.ask();
  await pass(SHOW_AFTER_MS - 100);
  await tasks.catchUp();
  for (let passed = 0; passed < 3000; passed += 50) {
    await pass(50);
    if (catchUp.isShown()) seen();
  }
  expect(seen).not.toHaveBeenCalled();
});

it('does not flash when the last answer comes just after it shows', async () => {
  const tasks = stream('tasks');
  tasks.ask();
  await pass(SHOW_AFTER_MS + 10);
  await tasks.catchUp();
  await pass(MIN_SHOWN_MS - 20);
  expect(catchUp.isShown()).toBe(true);
  await pass(20);
  expect(catchUp.isShown()).toBe(false);
});

it('waits for the rows to be on screen, and for all parts of a long answer', async () => {
  const tasks = stream('tasks');
  tasks.ask();
  await tasks.answer(new Response('[]'));
  tasks.ask();
  tasks.holdRows();
  await tasks.catchUp();
  await pass(5000);
  expect(catchUp.isShown()).toBe(true);
  await tasks.drawRows();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('stays quiet for changes that arrive later and for a renewed request', async () => {
  const tasks = await current('tasks');
  for (let round = 0; round < 3; round++) {
    await pass(20_000);
    await tasks.answer();
    await tasks.commit();
    tasks.ask({ live: true });
    expect(catchUp.isShown()).toBe(false);
  }
  // One request that is lost while the server can be reached is only sent again.
  await tasks.fail();
  tasks.ask({ live: true });
  await pass(SHOW_AFTER_MS + 1);
  expect(catchUp.isShown()).toBe(false);
});

it('shows after a return from the background', async () => {
  const tasks = await current('tasks');
  const pause = new AbortController();
  tasks.ask({ live: true, signal: pause.signal });
  setHidden(true);
  pause.abort();
  await tasks.fail();
  await pass(3_600_000);
  setHidden(false);
  tasks.ask();
  await pass(SHOW_AFTER_MS - 1);
  expect(catchUp.isShown()).toBe(false);
  await pass(1);
  expect(catchUp.isShown()).toBe(true);
  await tasks.catchUp();
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('leaves a lost connection to its own state, and shows after it until the server is silent', async () => {
  const tasks = await current('tasks');
  updateSyncStatus({ offline: true });
  await tasks.fail();
  await pass(30_000);
  expect(catchUp.isShown()).toBe(false);
  tasks.ask({ live: true });
  updateSyncStatus({ offline: false });
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  // It has a change, and brings it at once.
  await tasks.answer();
  await pass(SILENCE_MS + LINGER_MS);
  expect(catchUp.isShown()).toBe(true);
  await tasks.commit();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);

  tasks.ask({ live: true });
  updateSyncStatus({ offline: true });
  updateSyncStatus({ offline: false });
  await pass(SILENCE_MS - 1);
  expect(catchUp.isShown()).toBe(true);
  await pass(1 + LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('does not take a request that has yet to leave for a silent server', async () => {
  const notes = await current('notes');
  updateSyncStatus({ offline: true });
  notes.keepIn();
  notes.ask({ live: true });
  updateSyncStatus({ offline: false });
  await pass(SILENCE_MS * 2);
  expect(catchUp.getMissing()).toBe('arriving');
  notes.leave();
  await pass(SILENCE_MS - 1);
  expect(catchUp.getMissing()).toBe('arriving');
  await pass(1);
  expect(catchUp.getMissing()).toBe('nothing');
});

it('shows after a return while the request from before it has yet to end', async () => {
  const notes = await current('notes');
  const pause = new AbortController();
  notes.ask({ live: true, signal: pause.signal });
  setHidden(true);
  pause.abort();
  // It waits for something that does not heed the signal.
  setHidden(false);
  notes.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await notes.catchUp();
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('gives each table its own minute', async () => {
  const notes = stream('notes');
  notes.ask();
  await pass(GIVE_UP_MS - 1000);
  const reminders = stream('reminders', { expected: false });
  reminders.ask();
  await pass(2000);
  expect(catchUp.getMissing()).toBe('arriving');
  await reminders.catchUp();
  expect(catchUp.getMissing()).toBe('unknown');
});

it('is unsure once Electric calls off a held request that nobody answered', async () => {
  const tasks = await current('tasks');
  const lost = new AbortController();
  tasks.ask({ live: true, signal: lost.signal });
  await pass(45_000);
  lost.abort();
  await tasks.fail();
  tasks.ask({ live: true });
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await pass(SILENCE_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('shows while a stream starts over', async () => {
  const tasks = await current('tasks');
  await tasks.answer(new Response('[]', { status: 409 }));
  tasks.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await tasks.catchUp();
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('ignores rows of an earlier answer once the stream asks anew', async () => {
  const tasks = stream('tasks');
  tasks.ask();
  tasks.holdRows();
  await tasks.answer();
  await tasks.commit();
  tasks.ask();
  await tasks.drawRows();
  await pass(5000);
  expect(catchUp.isShown()).toBe(true);
});

describe('a stream that ended while Electric had asked for its next part', () => {
  /** That part, which nobody waits for. Returns how to answer it. */
  function askPart(shape: string) {
    const part = Promise.withResolvers<Response>();
    void catchUp.follow(() => part.promise)(
      `https://catch.example/api/shapes/${shape}?offset=5_0&handle=ended`,
    );
    return async (response: Response) => {
      part.resolve(response);
      await pass(0);
    };
  }
  const notAll = () => new Response('[]');

  it('does not count once the new one is in sync', async () => {
    await current('tasks');
    const answer = askPart('tasks');
    await pass(SHOW_AFTER_MS);
    expect(catchUp.isShown()).toBe(false);
    await answer(notAll());
    await pass(SHOW_AFTER_MS);
    expect(catchUp.isShown()).toBe(false);
  });

  it('neither ends nor prolongs the wait for the new one', async () => {
    const tasks = stream('tasks');
    const answer = askPart('tasks');
    tasks.ask();
    await answer(upToDate());
    await pass(SHOW_AFTER_MS + LINGER_MS);
    expect(catchUp.isShown()).toBe(true);
    await tasks.answer();
    // Asked for between the new one's answer and its rows.
    const answerNext = askPart('tasks');
    await answerNext(notAll());
    await tasks.commit();
    expect(catchUp.isShown()).toBe(true);
    tasks.ask({ live: true });
    await pass(MIN_SHOWN_MS);
    expect(catchUp.isShown()).toBe(false);
  });
});

it('gives up on a stream that keeps failing, and mentions it again after a return', async () => {
  const tasks = stream('tasks');
  for (let tried = 0; tried < GIVE_UP_MS / 5000; tried++) {
    tasks.ask();
    await pass(5000);
    await tasks.answer(new Response(null, { status: 500 }));
  }
  await pass(LINGER_MS);
  tasks.ask();
  await pass(30_000);
  expect(catchUp.isShown()).toBe(false);
  setHidden(true);
  setHidden(false);
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
});

it('counts a stream an older server may lack only once it asks', async () => {
  const reminders = stream('reminders', { expected: false });
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(false);
  reminders.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
});

it('waits for no stream that the server refuses, such as an older one that lacks its shape', async () => {
  const tasks = await current('tasks');
  const reads = stream('comment-reads', { expected: false });
  reads.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await reads.answer(new Response(null, { status: 404 }));
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
  expect(catchUp.getMissing()).toBe('nothing');

  tasks.ask({ live: true });
  updateSyncStatus({ offline: true });
  updateSyncStatus({ offline: false });
  await pass(SILENCE_MS + LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('waits for no stream that nothing reads any more, until it asks again', async () => {
  await current('notes');
  const tags = stream('tags', { expected: false });
  tags.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await tags.end();
  expect(catchUp.getMissing()).toBe('nothing');
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
  // Away for a while it says nothing about a lost connection either.
  updateSyncStatus({ offline: true });
  updateSyncStatus({ offline: false });
  expect(catchUp.getMissing()).toBe('arriving');
  await pass(SHOW_AFTER_MS + GIVE_UP_MS);
  tags.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
});

it('does not add up the short waits of tables that start one after another', async () => {
  await current('notes');
  for (const shape of ['tags', 'reminders', 'attachments', 'board-columns']) {
    const late = stream(shape, { expected: false });
    late.ask();
    await pass(SHOW_AFTER_MS / 2);
    expect(catchUp.isShown()).toBe(false);
    await late.catchUp();
    expect(catchUp.getMissing()).toBe('nothing');
    await pass(100);
  }
  expect(catchUp.isShown()).toBe(false);
});

it('knows what is missing before it is mentioned, and after it was given up on', async () => {
  const notes = stream('notes');
  expect(catchUp.getMissing()).toBe('arriving');
  await pass(GIVE_UP_MS + LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
  expect(catchUp.getMissing()).toBe('unknown');
  notes.ask();
  await notes.catchUp();
  expect(catchUp.getMissing()).toBe('nothing');
});

it('shows nothing without a collection, and passes other requests on', async () => {
  const response = new Response('[]');
  const fetch = catchUp.follow(async () => response);
  expect(await fetch('https://catch.example/api/shapes/tasks?offset=-1')).toBe(response);
  await pass(GIVE_UP_MS);
  expect(catchUp.isShown()).toBe(false);
});
