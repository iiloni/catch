import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@catch/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ token: null as string | null }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => auth.token,
  getSignedInUser: () => null,
}));
const fetcher = vi.fn();
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
/** Rows as Electric answers with them. */
const rows = () => new Response('[]', { headers: { 'electric-handle': '1' } });
const compatible = { min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION };
const newer = { min: API_PROTOCOL_VERSION + 1, max: API_PROTOCOL_VERSION + 1 };
beforeEach(() => {
  vi.resetModules();
  fetcher.mockReset();
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('client compatibility transport', () => {
  it.each([
    ['answers', async () => json(compatible), true],
    ['answers that it is newer', async () => json(newer), true],
    ['is behind a proxy without it', async () => new Response('404', { status: 404 }), false],
    ['is behind a sign-in page', async () => new Response('<h1>Sign in</h1>'), false],
    ['is out of reach', () => Promise.reject(new TypeError('Failed to fetch')), false],
  ] as const)('asks afresh whether the server is there, which %s', async (_, answer, isThere) => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockImplementation(answer);
    const { checkCompatibility, compatibleFetch, isServerThere } = await import('./compatibility');
    await checkCompatibility();
    expect(await isServerThere()).toBe(isThere);
    expect(fetcher).toHaveBeenCalledTimes(2);
    if (isThere) return;
    // Nothing is sent before it answers again.
    await compatibleFetch('https://catch.example/api/tags', { method: 'POST' }).catch(() => {});
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(String(fetcher.mock.lastCall?.[0])).toMatch(/\/compatibility$/);
  });

  it('says that a table’s request leaves only once the server has been checked', async () => {
    const check = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(check.promise).mockResolvedValueOnce(rows());
    const { catchUp } = await import('./catchUp');
    const sent = vi.spyOn(catchUp, 'sent');
    const { compatibleShapeFetch } = await import('./compatibility');
    const url = 'https://catch.example/api/shapes/notes';
    const pending = compatibleShapeFetch(url);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(sent).not.toHaveBeenCalled();
    check.resolve(json(compatible));
    await pending;
    expect(sent).toHaveBeenCalledWith(url);
  });

  it('does not take another account’s ended session for this page’s', async () => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValue(json({}, 401));
    const { compatibleFetch, compatibleFetchAsOther } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    await compatibleFetchAsOther('https://catch.example/api/push/subscriptions');
    expect(getSyncStatus().signedOut).toBe(false);
    await compatibleFetch('https://catch.example/api/push/subscriptions');
    expect(getSyncStatus().signedOut).toBe(true);
  });

  it('sends no change while they are held, but what a sign-out asks for', async () => {
    const check = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(check.promise).mockImplementation(async () => json({}));
    const { ChangeHeldError, holdChangesWhile } = await import('./heldChanges');
    const { compatibleFetch, unheldFetch } = await import('./compatibility');
    const url = 'https://catch.example/api/tags';
    let isHeld = false;
    holdChangesWhile(() => isHeld);
    // Held by the time the check before it has ended.
    const change = compatibleFetch(url, { method: 'POST' });
    const refused = expect(change).rejects.toBeInstanceOf(ChangeHeldError);
    isHeld = true;
    check.resolve(json(compatible));
    await refused;
    expect(fetcher).toHaveBeenCalledOnce();
    await compatibleFetch(url);
    await unheldFetch(url, { method: 'DELETE' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  describe('on a page whose account was signed out in another tab', () => {
    beforeEach(() => {
      auth.token = null;
      fetcher.mockImplementation(async (url: string | URL) =>
        String(url).endsWith('/compatibility') ? json(compatible) : rows(),
      );
    });
    /** What the browser was asked to send along with the one request `ask` makes. */
    async function sentWith(ask: () => Promise<unknown>) {
      await ask().catch(() => {});
      const calls = fetcher.mock.calls.filter(([url]) => !String(url).endsWith('/compatibility'));
      expect(calls).toHaveLength(1);
      return calls[0]?.[1].credentials;
    }
    const ID = '0199a0a0-0000-7000-8000-000000000102';
    const requests: [string, () => Promise<unknown>][] = [
      ['a write', async () => (await import('./api')).api.deleteNote(ID)],
      ['the server’s version', async () => (await import('./api')).api.versionInfo()],
      ['adding a shared note', async () => (await import('./api')).api.acceptShare('token')],
      ['an admin’s action', async () => (await import('./api')).api.resetUserPassword('user')],
      ['backups', async () => (await import('./serverBackups')).serverBackups.overview()],
      [
        'a shape',
        async () =>
          (await import('./compatibility')).compatibleShapeFetch('https://catch.example/api/x', {
            headers: { Authorization: `Bearer ${auth.token ?? ''}` },
          }),
      ],
    ];

    it.each(requests)('sends no cookie, another account’s session, with %s', async (_, ask) => {
      expect(await sentWith(ask)).toBe('omit');
    });

    it.each(requests)('sends cookies beside a token, for a proxy, with %s', async (_, ask) => {
      auth.token = 'token';
      expect(await sentWith(ask)).toBe('same-origin');
    });

    it('reads a shared note with cookies, for a proxy, but only as a guest', async () => {
      const { api } = await import('./api');
      expect(await sentWith(() => api.sharedNote('token'))).toBe('same-origin');
      fetcher.mockImplementation(async () => json({ viewer: 'owner' }));
      expect(await api.sharedNote('token')).toEqual({ viewer: 'guest' });
      auth.token = 'token';
      expect(await api.sharedNote('token')).toEqual({ viewer: 'owner' });
    });

    it('uploads no backup', async () => {
      const opened = vi.fn();
      vi.stubGlobal('XMLHttpRequest', opened);
      const { serverBackups } = await import('./serverBackups');
      await expect(serverBackups.upload(new Blob(), () => {})).rejects.toMatchObject({
        status: 401,
      });
      expect(opened).not.toHaveBeenCalled();
    });
  });

  it('pauses a refused shape, preserves pending writes, and resumes after sign-in', async () => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({}, 401));
    const { compatibleShapeFetch } = await import('./compatibility');
    const { addPendingWrite, getSyncStatus, updateSyncStatus } = await import('./syncStatus');
    addPendingWrite('queued');
    const pending = compatibleShapeFetch('https://catch.example/api/shapes/notes');
    await vi.waitFor(() => expect(getSyncStatus().signedOut).toBe(true));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(getSyncStatus().pending).toBe(1);
    fetcher.mockResolvedValueOnce(rows());
    updateSyncStatus({ signedOut: false });
    expect((await pending).status).toBe(200);
    expect(getSyncStatus().pending).toBe(1);
  });

  it('aborts a refused shape while waiting for sign-in', async () => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({}, 401));
    const { compatibleShapeFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    const controller = new AbortController();
    const pending = compatibleShapeFetch('https://catch.example/api/shapes/notes', {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(getSyncStatus().signedOut).toBe(true));
    controller.abort();
    await assertion;
  });

  describe('says that the server is back', () => {
    const NOTES = 'https://catch.example/api/shapes/notes';
    const TAGS = 'https://catch.example/api/shapes/tags';
    type Answer = () => Promise<Response>;
    const noAnswer: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
    const serverError: Answer = async () => json({ error: 'No database' }, 500);
    const works: Answer = async () => rows();
    const checked: Answer = async () => json(compatible);

    /** What answers the check and each table's requests from now on, and who hears of a return. */
    async function listen() {
      const { compatibleShapeFetch, onServerBack } = await import('./compatibility');
      const answers: Record<'check' | 'notes' | 'tags', Answer> = {
        check: checked,
        notes: works,
        tags: works,
      };
      fetcher.mockImplementation((url: string) => {
        if (url.endsWith('/compatibility')) return answers.check();
        return url.startsWith(NOTES) ? answers.notes() : answers.tags();
      });
      const back = vi.fn();
      const stop = onServerBack(back);
      const ask = (url: string) => compatibleShapeFetch(url).catch(() => {});
      return { answers, back, stop, ask };
    }

    it('once it answers the check, though it holds the tables’ requests', async () => {
      const { answers, back, stop, ask } = await listen();
      await ask(NOTES);
      expect(back).not.toHaveBeenCalled();
      Object.assign(answers, { check: noAnswer, notes: noAnswer, tags: noAnswer });
      for (let tries = 0; tries < 3; tries += 1) await Promise.all([ask(NOTES), ask(TAGS)]);
      expect(back).not.toHaveBeenCalled();

      answers.check = checked;
      let answer = (_: Response) => {};
      answers.notes = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      const held = ask(NOTES);
      await vi.waitFor(() => expect(back).toHaveBeenCalledOnce());
      // Not again for each table that gets through after that.
      answer(rows());
      await held;
      answers.tags = works;
      await ask(TAGS);
      expect(back).toHaveBeenCalledOnce();

      stop();
      Object.assign(answers, { check: noAnswer, notes: noAnswer });
      await ask(NOTES);
      Object.assign(answers, { check: checked, notes: works });
      await ask(NOTES);
      expect(back).toHaveBeenCalledOnce();
    });

    it.each([
      ['no answer', noAnswer],
      ['an error of the server', serverError],
      ['an answer of a proxy', async () => new Response('Bad gateway', { status: 502 })],
      ['a sign-in page', async () => new Response('<h1>Sign in</h1>')],
    ])('once a table gets through after %s, though the check worked', async (_, failure) => {
      const { answers, back, ask } = await listen();
      Object.assign(answers, { notes: failure, tags: failure });
      // Each request of a table has another place in its log.
      for (let tries = 0; tries < 3; tries += 1)
        await Promise.all([ask(`${NOTES}?offset=${tries}_0`), ask(TAGS)]);
      expect(back).not.toHaveBeenCalled();
      Object.assign(answers, { notes: works, tags: works });
      await Promise.all([ask(`${NOTES}?offset=3_0`), ask(TAGS)]);
      await ask(NOTES);
      expect(back).toHaveBeenCalledOnce();
    });

    it('once its database is back, though it holds the tables’ live requests', async () => {
      const { back } = await listen();
      const { shapeFetch } = await import('./shapeFetch');
      const live = `${NOTES}?cursor=7&handle=1&live=true&offset=0_1`;
      let isAway = true;
      const asked: string[] = [];
      fetcher.mockImplementation(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/compatibility')) return json(compatible);
        if (isAway) return json({ error: 'No database' }, 500);
        asked.push(url.search);
        return url.searchParams.has('live') ? new Promise<Response>(() => {}) : rows();
      });
      await shapeFetch(live);
      await shapeFetch(live);
      expect(back).not.toHaveBeenCalled();
      isAway = false;
      const answer = shapeFetch(live);
      await vi.waitFor(() => expect(back).toHaveBeenCalledOnce());
      // Electric's client takes no answer to a live request without it.
      expect((await answer).headers.get('electric-cursor')).toBe('7');
      // What follows is held again, or a table would ask without end.
      void shapeFetch(live);
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(asked).toEqual(['?cursor=7&handle=1&offset=0_1', new URL(live).search]);
      expect(back).toHaveBeenCalledOnce();
    });

    it('without asking over and over for a table whose live requests alone fail', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const { back } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { shapeFetch } = await import('./shapeFetch');
      const { retryingShape } = await import('./shapeRetry');
      const asked = { live: 0, now: 0 };
      fetcher.mockImplementation(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/compatibility')) return json(compatible);
        const isLive = url.searchParams.has('live');
        asked[isLive ? 'live' : 'now'] += 1;
        return isLive ? json({ error: 'Too many' }, 500) : rows();
      });
      const stopped = new AbortController();
      const table = retryingShape(shapeFetch);
      // As Electric's client does, which asks again after each answer.
      const stream = (async () => {
        for (;;) await table(`${NOTES}?live=true`, { signal: stopped.signal });
      })().catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      stopped.abort();
      await stream;
      expect(asked.now).toBe(2);
      expect(asked.live).toBeLessThan(25);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('again when a table that failed as the check returned gets through', async () => {
      const { answers, back, ask } = await listen();
      answers.check = noAnswer;
      await ask(NOTES);
      // The server answers before its database does.
      Object.assign(answers, { check: checked, notes: serverError });
      await ask(NOTES);
      expect(back).toHaveBeenCalledOnce();
      answers.notes = works;
      await ask(NOTES);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('again when a table that failed while the check was asked gets through', async () => {
      const { answers, back, ask } = await listen();
      const { checkCompatibility } = await import('./compatibility');
      let lose = () => {};
      answers.notes = () =>
        new Promise((_, reject) => {
          lose = () => reject(new TypeError('Failed to fetch'));
        });
      const held = ask(NOTES);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      answers.check = noAnswer;
      await checkCompatibility(true).catch(() => {});
      let answer = () => {};
      answers.check = () =>
        new Promise((resolve) => {
          answer = () => resolve(json(compatible));
        });
      const check = checkCompatibility(true);
      lose();
      await held;
      answer();
      await check;
      expect(back).toHaveBeenCalledOnce();
      answers.notes = works;
      await ask(NOTES);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('at most every 30 seconds over tables that fail now and then, but in the end', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      for (let second = 0; second < 60; second += 1) {
        answers.notes = second % 2 === 0 ? serverError : works;
        answers.tags = second % 2 === 0 ? works : serverError;
        await Promise.all([ask(NOTES), ask(TAGS)]);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(back).toHaveBeenCalledTimes(2);
      Object.assign(answers, { notes: works, tags: works });
      await Promise.all([ask(NOTES), ask(TAGS)]);
      expect(back).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      for (let tries = 0; tries < 3; tries += 1) await Promise.all([ask(NOTES), ask(TAGS)]);
      expect(back).toHaveBeenCalledTimes(3);
    });

    it('once 30 seconds are over when a table was back too soon and is held since', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const comeBack = async () => {
        answers.notes = serverError;
        await ask(NOTES);
        answers.notes = works;
        await ask(NOTES);
      };
      await comeBack();
      await vi.advanceTimersByTimeAsync(8000);
      await comeBack();
      expect(back).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(21_000);
      expect(back).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1000);
      expect(back).toHaveBeenCalledTimes(2);

      // Not while a table is away again, be it another, or the server.
      await comeBack();
      answers.tags = serverError;
      await ask(TAGS);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(2);
      answers.tags = works;
      await ask(TAGS);
      expect(back).toHaveBeenCalledTimes(3);
      await comeBack();
      answers.check = noAnswer;
      const { checkCompatibility } = await import('./compatibility');
      await checkCompatibility(true).catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(3);
    });

    describe('a second time within 30 seconds', () => {
      /** Like `listen`, on a clock of its own and with a change that waits. */
      async function listenLonger() {
        vi.useFakeTimers();
        const listened = await listen();
        const { updateSyncStatus, addPendingWrite } = await import('./syncStatus');
        const { canTellOfReturn } = await import('./compatibility');
        addPendingWrite('queued');
        const { answers, ask } = listened;
        /** Ends the request that the server holds for the table of notes. */
        let answer = (_: Response) => {};
        const held: Answer = () =>
          new Promise((resolve) => {
            answer = resolve;
          });
        const fail = async () => {
          Object.assign(answers, { notes: serverError, tags: serverError });
          await Promise.all([ask(NOTES), ask(TAGS)]);
        };
        /** The table of notes tells of a first return, and is held after the second. */
        const comeBackTwice = async () => {
          await fail();
          Object.assign(answers, { notes: works, tags: works });
          await Promise.all([ask(NOTES), ask(TAGS)]);
          await vi.advanceTimersByTimeAsync(10_000);
          await fail();
          await vi.advanceTimersByTimeAsync(5000);
          Object.assign(answers, { notes: held, tags: works });
        };
        const block = (isBlocked: boolean) =>
          updateSyncStatus({ blocked: isBlocked ? { id: 'queued', label: '', lost: '' } : null });
        return {
          ...listened,
          answerNotes: (response: Response) => answer(response),
          held,
          fail,
          comeBackTwice,
          block,
          canTell: () => canTellOfReturn(new URL(NOTES).pathname),
        };
      }

      it('once those are over, though it holds the request of a table that had failed', async () => {
        const { answerNotes, back, ask, comeBackTwice } = await listenLonger();
        await comeBackTwice();
        const notes = ask(NOTES);
        await ask(TAGS);
        await vi.advanceTimersByTimeAsync(14_000);
        expect(back).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1000);
        expect(back).toHaveBeenCalledTimes(2);
        // The answer that it held says nothing new.
        answerNotes(rows());
        await notes;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(back).toHaveBeenCalledTimes(2);
      });

      it('also if a request from before the return fails only after it', async () => {
        const { answers, answerNotes, held, back, ask, comeBackTwice } = await listenLonger();
        await comeBackTwice();
        const late = ask(NOTES);
        await ask(TAGS);
        // The server can take many seconds to say that it had no database.
        answerNotes(json({ error: 'No database' }, 500));
        await late;
        answers.notes = held;
        void ask(NOTES);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(back).toHaveBeenCalledTimes(2);
      });

      it('but not if a table has failed since', async () => {
        const { answers, back, ask, comeBackTwice } = await listenLonger();
        await comeBackTwice();
        await ask(TAGS);
        answers.notes = serverError;
        await ask(NOTES);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(back).toHaveBeenCalledOnce();
        answers.notes = works;
        await ask(NOTES);
        expect(back).toHaveBeenCalledTimes(2);
      });

      it('but not if one has that had waited for the check as the other got through', async () => {
        const { answers, answerNotes, back, ask, comeBackTwice } = await listenLonger();
        const { checkCompatibility } = await import('./compatibility');
        await comeBackTwice();
        const notes = ask(NOTES);
        let answer = () => {};
        answers.check = () =>
          new Promise((resolve) => {
            answer = () => resolve(json(compatible));
          });
        answers.tags = serverError;
        await vi.advanceTimersByTimeAsync(0);
        const check = checkCompatibility(true);
        // Every request waits for the check once the last one is old.
        vi.setSystemTime(Date.now() + 60_000);
        const tags = ask(TAGS);
        answerNotes(rows());
        await notes;
        answer();
        await Promise.all([check, tags]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(back).toHaveBeenCalledOnce();
      });

      it('also if one that failed since was back while a change was blocked', async () => {
        const { answers, back, ask, block, comeBackTwice } = await listenLonger();
        await comeBackTwice();
        answers.notes = works;
        await ask(NOTES);
        answers.tags = serverError;
        await ask(TAGS);
        block(true);
        answers.tags = works;
        await ask(TAGS);
        block(false);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(back).toHaveBeenCalledTimes(2);
      });

      it('and only once if the check has told of it meanwhile', async () => {
        const { answers, answerNotes, back, ask, comeBackTwice } = await listenLonger();
        const { checkCompatibility } = await import('./compatibility');
        await comeBackTwice();
        const late = ask(NOTES);
        await ask(TAGS);
        answers.check = noAnswer;
        await checkCompatibility(true).catch(() => {});
        answers.check = checked;
        await checkCompatibility(true);
        expect(back).toHaveBeenCalledTimes(2);
        answerNotes(json({ error: 'No database' }, 500));
        await late;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(back).toHaveBeenCalledTimes(2);
      });

      it('at once if the first was while a change was blocked, which is not told of', async () => {
        const { answers, back, ask, fail, block, canTell } = await listenLonger();
        block(true);
        await fail();
        // Asked without `live` all the same, or "Syncing…" could stay longer.
        expect(canTell()).toBe(true);
        answers.notes = works;
        await ask(NOTES);
        expect(back).not.toHaveBeenCalled();
        // While it is blocked, one whose live requests alone fail is not asked without end.
        await fail();
        expect(canTell()).toBe(false);
        // The change is no longer refused, and has yet to get through.
        block(false);
        expect(canTell()).toBe(true);
        answers.notes = works;
        await ask(NOTES);
        expect(back).toHaveBeenCalledOnce();
        // From here on, that one is not either.
        await fail();
        expect(canTell()).toBe(false);
      });
    });

    it('with the changes that had left by the last of the tables that were back too soon', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { compatibleFetch, watchWritesSent } = await import('./compatibility');
      const comeBack = async (table: 'notes' | 'tags') => {
        const url = table === 'notes' ? NOTES : TAGS;
        answers[table] = serverError;
        await ask(url);
        answers[table] = works;
        await ask(url);
      };
      await comeBack('notes');
      await comeBack('notes');
      const sent = watchWritesSent();
      await compatibleFetch(TAGS, { method: 'POST' });
      await comeBack('tags');
      expect(sent.beforeBack()).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(back).toHaveBeenCalledTimes(2);
      expect(sent.beforeBack()).toBe(true);
    });

    it('at most every 30 seconds over a check that fails now and then, but in the end', async () => {
      vi.useFakeTimers();
      const { answers, back } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { checkCompatibility } = await import('./compatibility');
      const comeAndGo = async (seconds: number) => {
        for (let second = 0; second < seconds; second += 1) {
          answers.check = second % 2 === 0 ? noAnswer : checked;
          await checkCompatibility(true).catch(() => {});
          await vi.advanceTimersByTimeAsync(1000);
        }
      };
      await comeAndGo(2);
      expect(back).toHaveBeenCalledOnce();
      await comeAndGo(20);
      expect(back).toHaveBeenCalledOnce();
      // The last return, which nothing else would tell of.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(back).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(2);

      // One held back is not told of while the server is away again.
      await comeAndGo(4);
      expect(back).toHaveBeenCalledTimes(3);
      await comeAndGo(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(3);
      answers.check = checked;
      await checkCompatibility(true);
      expect(back).toHaveBeenCalledTimes(4);
    });

    it('never over a table that was back before a change got through', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { noteWriteDone } = await import('./compatibility');
      for (let times = 0; times < 2; times += 1) {
        answers.notes = serverError;
        await ask(NOTES);
        answers.notes = works;
        await ask(NOTES);
      }
      expect(back).toHaveBeenCalledOnce();
      answers.tags = serverError;
      await ask(TAGS);
      noteWriteDone();
      await ask(NOTES);
      expect(back).toHaveBeenCalledOnce();
      // One that is still away tells once it is back.
      answers.tags = works;
      await ask(TAGS);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('never over a table that syncs while another keeps failing', async () => {
      const { answers, back, ask } = await listen();
      answers.tags = noAnswer;
      for (let tries = 0; tries < 5; tries += 1) {
        await ask(TAGS);
        await ask(NOTES);
      }
      expect(back).not.toHaveBeenCalled();
    });

    it('never over a request that Electric called off', async () => {
      const { answers, back, ask } = await listen();
      const { compatibleShapeFetch } = await import('./compatibility');
      const controller = new AbortController();
      answers.notes = async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      };
      await compatibleShapeFetch(NOTES, { signal: controller.signal }).catch(() => {});
      answers.notes = works;
      await ask(NOTES);
      expect(back).not.toHaveBeenCalled();
    });
  });

  it('coalesces bootstrap checks and declares its protocol without losing auth headers', async () => {
    fetcher.mockImplementation(async (url: string) =>
      json(url.endsWith('/compatibility') ? compatible : {}),
    );
    const { compatibleFetch } = await import('./compatibility');
    await Promise.all([
      compatibleFetch('https://catch.example/api/notes', {
        headers: { Authorization: 'Bearer token' },
      }),
      compatibleFetch('https://catch.example/api/shapes/notes'),
    ]);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).endsWith('/compatibility')),
    ).toHaveLength(1);
    const headers = fetcher.mock.calls.find(([url]) => String(url).endsWith('/notes'))?.[1]
      .headers as Headers;
    expect(headers.get(API_PROTOCOL_HEADER)).toBe(String(API_PROTOCOL_VERSION));
    expect(headers.get('Authorization')).toBe('Bearer token');
  });

  it.each([
    ['client-too-old', newer],
    ['server-too-old', { min: 1, max: 1 }],
    ['server-too-old', { min: 2, max: 5 }],
  ] as const)('blocks %s before sending data', async (issue, range) => {
    fetcher.mockResolvedValueOnce(json(range));
    const { compatibleFetch, CompatibilityError } = await import('./compatibility');
    await expect(
      compatibleFetch('https://catch.example/api/notes', { method: 'POST' }),
    ).rejects.toBeInstanceOf(CompatibilityError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const { getSyncStatus } = await import('./syncStatus');
    expect(getSyncStatus().incompatibility).toBe(issue);
  });

  it('detects an upgrade that races a successful bootstrap check', async () => {
    fetcher
      .mockResolvedValueOnce(json(compatible))
      .mockResolvedValueOnce(
        json({ code: 'INCOMPATIBLE_PROTOCOL', error: 'Update', protocol: newer }, 426),
      );
    const { compatibleFetch, CompatibilityError } = await import('./compatibility');
    await expect(compatibleFetch('https://catch.example/api/notes')).rejects.toBeInstanceOf(
      CompatibilityError,
    );
    const { getSyncStatus } = await import('./syncStatus');
    expect(getSyncStatus().incompatibility).toBe('client-too-old');
  });

  it('preserves pending counts and resumes a paused shape after compatibility returns', async () => {
    fetcher.mockResolvedValueOnce(json(newer));
    const { compatibleShapeFetch, checkCompatibility } = await import('./compatibility');
    const { addPendingWrite, getSyncStatus } = await import('./syncStatus');
    addPendingWrite('queued');
    const pending = compatibleShapeFetch('https://catch.example/api/shapes/notes');
    await vi.waitFor(() => expect(getSyncStatus().incompatibility).toBe('client-too-old'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getSyncStatus().pending).toBe(1);
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(rows());
    await checkCompatibility(true);
    expect((await pending).status).toBe(200);
    expect(getSyncStatus().incompatibility).toBeNull();
    expect(getSyncStatus().pending).toBe(1);
  });

  it('aborts paused shapes without waiting for an update', async () => {
    fetcher.mockResolvedValueOnce(json(newer));
    const { compatibleShapeFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    const controller = new AbortController();
    const pending = compatibleShapeFetch('https://catch.example/api/shapes/notes', {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(getSyncStatus().incompatibility).toBe('client-too-old'));
    controller.abort();
    await assertion;
  });

  it('sends nothing after a 404, which a proxy answers while the server restarts', async () => {
    fetcher.mockResolvedValueOnce(new Response('404 page not found', { status: 404 }));
    const { compatibleFetch } = await import('./compatibility');
    const { addPendingWrite, getSyncStatus } = await import('./syncStatus');
    addPendingWrite('queued');
    const send = () => compatibleFetch('https://catch.example/api/notes', { method: 'POST' });
    await expect(send()).rejects.toThrow('Could not check API compatibility');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getSyncStatus()).toMatchObject({ incompatibility: null, offline: true, pending: 1 });
    // The next try finds the server, with no minute to wait out.
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({}));
    expect((await send()).ok).toBe(true);
  });

  it('takes a sign-in page in place of the server for being offline, not for a refused write', async () => {
    const page = () => new Response('<html>Sign in</html>', { status: 200 });
    fetcher.mockImplementation(async () => page());
    const { compatibleFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    // An error from reading the page would count as an answer to the write, which was never sent.
    await expect(
      compatibleFetch('https://catch.example/api/notes', { method: 'POST' }),
    ).rejects.toThrow('Could not verify API compatibility');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getSyncStatus().offline).toBe(true);
  });

  it.each([new Error('Offline'), json({ min: 2, max: 1 }), json({}, 503)])(
    'keeps unavailable or malformed bootstrap responses retryable',
    async (response) => {
      if (response instanceof Error) fetcher.mockRejectedValueOnce(response);
      else fetcher.mockResolvedValueOnce(response);
      const { ensureCompatible } = await import('./compatibility');
      await expect(ensureCompatible()).rejects.not.toHaveProperty('name', 'ZodError');
      fetcher.mockResolvedValueOnce(json(compatible));
      await expect(ensureCompatible()).resolves.toBeUndefined();
    },
  );

  describe('when the stream fails', () => {
    const shape = 'https://catch.example/api/shapes/notes';
    const start = async () => {
      const { compatibleShapeFetch } = await import('./compatibility');
      const status = await import('./syncStatus');
      return { compatibleShapeFetch, ...status };
    };

    it('says the server is unreachable, although no write has been tried', async () => {
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockRejectedValue(new TypeError('Failed to fetch'));
      const { compatibleShapeFetch, addPendingWrite, getSyncStatus } = await start();
      // It waits for the write ahead of it, which waits for this stream.
      addPendingWrite('queued');
      await expect(compatibleShapeFetch(shape)).rejects.toThrow('Failed to fetch');
      await vi.waitFor(() => expect(getSyncStatus().offline).toBe(true));
      expect(getSyncStatus().pending).toBe(1);
    });

    it('says so for a proxy that answers in place of a server that is down', async () => {
      fetcher.mockResolvedValueOnce(json(compatible)).mockImplementation(async () => json({}, 502));
      const { compatibleShapeFetch, getSyncStatus } = await start();
      // Left to Electric, which tries again.
      expect((await compatibleShapeFetch(shape)).status).toBe(502);
      await vi.waitFor(() => expect(getSyncStatus().offline).toBe(true));
    });

    it('is not offline over one lost request, or while only Electric is down', async () => {
      const lost = [Promise.reject(new TypeError('Lost')), json({}, 500)];
      fetcher.mockImplementation(async (url: string) =>
        String(url).endsWith('/compatibility') ? json(compatible) : lost.shift(),
      );
      const { compatibleShapeFetch, getSyncStatus, subscribeToSyncStatus } = await start();
      const wasOffline = vi.fn();
      subscribeToSyncStatus(() => getSyncStatus().offline && wasOffline());
      await expect(compatibleShapeFetch(shape)).rejects.toThrow('Lost');
      await compatibleShapeFetch(shape);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(wasOffline).not.toHaveBeenCalled();
    });

    it('is back online before a live request is answered', async () => {
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { compatibleShapeFetch, getSyncStatus } = await start();
      await expect(compatibleShapeFetch(shape)).rejects.toThrow();
      await vi.waitFor(() => expect(getSyncStatus().offline).toBe(true));
      // Electric tries again, and the server holds a live request until something changes.
      fetcher.mockResolvedValueOnce(json(compatible)).mockReturnValueOnce(new Promise(() => {}));
      void compatibleShapeFetch(shape);
      await vi.waitFor(() => expect(getSyncStatus().offline).toBe(false));
    });

    it('leaves a write that has not got through to say when it has', async () => {
      const { addPendingWrite, getSyncStatus, updateSyncStatus } = await start();
      const { checkCompatibility } = await import('./compatibility');
      addPendingWrite('queued');
      updateSyncStatus({ offline: true });
      fetcher.mockResolvedValueOnce(json(compatible));
      await checkCompatibility(true);
      expect(getSyncStatus().offline).toBe(true);
    });

    it('goes on once a captive portal stops answering in its place', async () => {
      const { ShapeStream } = await import('@electric-sql/client');
      const portal = () => new Response('<h1>Sign in to the Wi-Fi</h1>');
      let through = false;
      fetcher.mockImplementation(async (url: string | URL) => {
        if (!through) return String(url).endsWith('/compatibility') ? json(compatible) : portal();
        if (String(url).endsWith('/compatibility')) return json(compatible);
        if (String(url).includes('live=true')) return new Promise<Response>(() => {});
        return new Response('[{"headers":{"control":"up-to-date"}}]', {
          headers: {
            'electric-handle': '1',
            'electric-offset': '0_0',
            'electric-schema': '{}',
            'electric-up-to-date': '',
          },
        });
      });
      const { compatibleShapeFetch } = await start();
      const controller = new AbortController();
      const ended = vi.fn();
      const stream = new ShapeStream({
        url: shape,
        fetchClient: compatibleShapeFetch,
        signal: controller.signal,
        backoffOptions: { initialDelay: 5, maxDelay: 5, multiplier: 1 },
        onError: ended,
      });
      const synced = vi.fn();
      stream.subscribe(synced, () => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(synced).not.toHaveBeenCalled();
      through = true;
      await vi.waitFor(() => expect(synced).toHaveBeenCalled());
      expect(ended).not.toHaveBeenCalled();
      controller.abort();
    });

    it('is offline while a captive portal answers for the server', async () => {
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockImplementation(async () => new Response('<h1>Sign in to the Wi-Fi</h1>'));
      const { compatibleShapeFetch, getSyncStatus } = await start();
      await expect(compatibleShapeFetch(shape)).rejects.toThrow('Not an answer from Electric');
      await vi.waitFor(() => expect(getSyncStatus().offline).toBe(true));
    });

    it.each([
      ['gets no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['is answered for by a proxy', async () => new Response('Bad gateway', { status: 502 })],
    ])(
      'has the other streams try again once a server that %s is back, before a held request is answered',
      async (_, fail) => {
        vi.useFakeTimers();
        const random = vi.spyOn(Math, 'random').mockReturnValue(1);
        try {
          let reachable = false;
          fetcher.mockImplementation((url: string) => {
            if (!reachable) return fail();
            // As the server holds a live request while there are no new rows.
            if (url.endsWith('/tags')) return new Promise(() => {});
            return Promise.resolve(url.endsWith('/compatibility') ? json(compatible) : rows());
          });
          const { compatibleShapeFetch } = await start();
          const { retryingShape } = await import('./shapeRetry');
          const notes = retryingShape(compatibleShapeFetch)(shape);
          // The notes are a second into a wait of eight.
          await vi.advanceTimersByTimeAsync(8000);
          void retryingShape(compatibleShapeFetch)('https://catch.example/api/shapes/tags');
          await vi.advanceTimersByTimeAsync(10);
          reachable = true;
          await vi.advanceTimersByTimeAsync(1010);
          expect((await notes).status).toBe(200);
        } finally {
          random.mockRestore();
        }
      },
    );

    it('does not have the other streams try again while the check works and one table syncs', async () => {
      vi.useFakeTimers();
      const random = vi.spyOn(Math, 'random').mockReturnValue(1);
      try {
        const asked = { notes: 0, tags: 0 };
        fetcher.mockImplementation(async (url: string) => {
          if (url.endsWith('/compatibility')) return json(compatible);
          asked[url.endsWith('/tags') ? 'tags' : 'notes'] += 1;
          return url.endsWith('/tags') ? rows() : json({}, 502);
        });
        const { compatibleShapeFetch } = await start();
        const { retryingShape } = await import('./shapeRetry');
        const controller = new AbortController();
        const notes = retryingShape(compatibleShapeFetch)(shape, { signal: controller.signal });
        const ended = expect(notes).rejects.toMatchObject({ name: 'AbortError' });
        const tags = retryingShape(compatibleShapeFetch);
        for (let second = 0; second < 14; second++) {
          await tags('https://catch.example/api/shapes/tags');
          await vi.advanceTimersByTimeAsync(1000);
        }
        // At 0, 1, 3 and 7 seconds, and next at 15.
        expect(asked).toEqual({ notes: 4, tags: 14 });
        controller.abort();
        await ended;
      } finally {
        random.mockRestore();
      }
    });

    it('takes a refusal by a proxy neither for the server being back nor for the stream’s end', async () => {
      const marked = (response: Response) => {
        response.headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION));
        return response;
      };
      let answer = () => json({ error: 'Blocked' }, 403);
      fetcher.mockImplementation(async (url: string) =>
        url.endsWith('/compatibility') ? marked(json(compatible)) : answer(),
      );
      const { compatibleShapeFetch, getSyncStatus } = await start();
      await expect(compatibleShapeFetch(shape)).rejects.toThrow('Not an answer from Electric');
      expect(getSyncStatus().offline).toBe(false);
      // Electric's own, over which its client starts the shape again.
      answer = () => marked(json([{ headers: { control: 'must-refetch' } }], 409));
      expect((await compatibleShapeFetch(shape)).status).toBe(409);
    });

    it('is not offline over a request Electric called off', async () => {
      const controller = new AbortController();
      fetcher.mockResolvedValueOnce(json(compatible)).mockImplementationOnce(async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      const { compatibleShapeFetch, getSyncStatus } = await start();
      await expect(
        compatibleShapeFetch(shape, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(getSyncStatus().offline).toBe(false);
    });
  });
});
