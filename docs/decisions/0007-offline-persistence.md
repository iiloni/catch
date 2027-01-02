# 0007: Offline persistence

Status: accepted (2026-09-29)

## Context

Catch promises to work offline. Writes were already optimistic and IDs are made on the
client, but collections lived in memory and writes needed a connection: a reload without the
server showed no notes, and a change made offline was rolled back. ADR 0001 chose Electric
and TanStack DB over a hand-rolled IndexedDB queue, so offline support should come from
TanStack DB's own packages rather than a parallel store.

## Decisions

**Synced data lives in SQLite on the device.** Each synced collection is wrapped in
`persistedCollectionOptions` (`@tanstack/db-sqlite-persistence-core`). On the web the
database is wa-sqlite in the origin private file system, in a worker
(`@tanstack/browser-db-sqlite-persistence`), shared by tabs through its
`BrowserCollectionCoordinator`. In the Android app it is native SQLite through
`@capacitor-community/sqlite` (`@tanstack/capacitor-db-sqlite-persistence`). The Electric
collection keeps its shape handle and offset in the same database, so a reload shows the
device's copy at once and resumes the stream where it stopped instead of syncing everything
again. `lib/localStore.ts` opens the right database; `lib/collections.ts` wraps the
collections. If the database cannot open (no OPFS, for example), collections fall back to
memory and the app works online as before.

Tabs open their databases one at a time, whichever accounts they show. The SQLite worker
starts by deleting the temporary directories closed tabs left in the origin's file system,
and two workers deleting the same one made the slower tab fall back to memory. A Web Lock
(`catch-open-database`) covers the worker's start only, and no tab waits more than three
seconds for it.

The browser coordinator routes leader operations to the adapter registered for each
collection. Collections may have different schema versions; the persistence package's
default coordinator wiring selects the last-created adapter for every collection, which
can reset another collection's cached rows or race its table creation. Routing preserves
one coordinator and database-wide writer lock across tabs, while each collection uses
its own schema version for both reads and leader operations.
We patch the SQLite core's schema reset to delete that collection's sync metadata in the
same transaction as its cached rows. Otherwise Electric resumes after the removed rows
instead of fetching a new snapshot. Other collections and the outbox stay intact.

We patch the browser package's SQLite worker too. A tab that closed or reloaded halfway through a save
left a rollback journal that the other open tabs did not look for, so they read, and wrote on top of,
a half-written database. The worker now asks the journal file itself, and once it has the lock it
waits up to two seconds for the closed tab's file handles instead of failing the statement.
`e2e/shared-database.spec.ts` shows whether a newer version of the package still needs this.

**A tab keeps the database for a burst of statements.** One tab at a time has its files open, and the
package's file layer gave them up after the running statement when another tab asked. Tabs that opened
together then swapped after nearly every statement. That is slow in every browser, and in Firefox
before 162 each swap costs about 80 ms, since it records a call stack through SQLite's WebAssembly
code. Our patch keeps the files until the tab has asked nothing for 20 ms, or has had them for 100 ms
and no transaction is running. A longer limit does little more for the total, and makes a change in
another tab wait longer.

**Saved rows are those of the offset saved with them.** Every tab streams and saves by itself, and
the persistence package numbers saves per tab. Two tabs could number a save alike, and the second
was dropped, or a slow tab could put older rows back after a newer save; the offset saved next then
claimed rows the device did not have, and Electric never sent them again. `saveInOrder` in
`lib/localStore.ts` runs a collection's saves one at a time across tabs (a Web Lock), numbers them
itself, and takes only a save whose offset is past the saved one in the same log, or a snapshot at
that same offset when rows may be missing (below). A save that fails, or that does not follow the
saved rows, is not made, and that tab saves no more of the collection until it starts again or takes
a new snapshot: its screen stays right, and the next start streams the rest from the older offset.
This relies on collections syncing eagerly, since every full snapshot then truncates. Tabs do not relay rows to each other, because a relayed row could be older than the
one shown; schema resets stay with each collection's adapter.

Electric's collection holds back what streams until the device's rows are loaded, and then stamps
all of it with the last offset it read. `ShapeLogs.fetchFor` (`lib/shapeLog.ts`) therefore asks for
nothing more, once a stream has caught up, until those rows are there.

If the device's rows cannot be read, or its database has answered nothing for ten seconds while the
server would give its rows, the collection starts over without the device: that page takes all rows from
the server and saves none, and the next page tries the device again. Offline, behind a proxy that refuses
the table, or while sync is paused because the app and the server are too far apart or the session ended,
it waits on, since the device's rows are all there is. The compatibility check does not tell of such a
proxy, and a page that starts has asked for no table yet, so it asks for that collection's own
(`serverGivesRows` in `lib/compatibility.ts`). Every statement counts as an answer, whichever collection it is for (`onSilence`). A database
that is only slow is therefore waited for: with a dozen collections in line, each would otherwise give up
on its own, and the page would download everything. A tab hears only its own
statements, so one that waits ten seconds for another tab's save still takes the database for silent.

**The notes are read first, and the tables set up once.** The database takes one statement at a time.
Collections that start together would share it evenly, and the notes would come after most of the
others. So the others wait until the notes' rows are there, or given up on (`readInTurn`). The package also sets up its tables again for each call that comes before it has done so
once, which was half of all statements at the start, so calls wait for the first one. On a phone that
needs 200 ms for a statement, the first makes up for not giving up: the notes come sooner than the
download did.

**In the Android app a page has one connection object, and clears up after the page before it.**
Native connections outlive a page load. One left in the middle of a save keeps its transaction open,
and closing it then would lock the database until the app's process ends, so `nativeConnections`
rolls back first. A second connection object would close the first one's databases.

**An offset is resumed from only when no row before it can be missing.** A device from before
`saveInOrder` can have an offset past an edit it lacks. It shows the old text until the note changes
again, and typing there replaces the newer text on the server. A tab still open on such a build can do
that to a repaired device at any time, so repairing once is not enough. `saveInOrder` therefore marks
the offset it saves (`gapless`) with the version of the collection's rows, which every save of every
build raises. A build that does not know the mark drops it as it saves its own offset, and one that
saves rows alone leaves the mark behind the version.

A collection whose offset has no mark, or an earlier one, starts as Electric's does after a reset: it
takes a full snapshot, and the saved rows show until that has arrived whole and takes their place, in
one SQLite transaction with its marked offset. Offline, or if the page closes or a save fails before
then, the rows and the unmarked offset stay as they were and the next start tries again. An open tab
goes on saving to such rows, without a mark. The outbox is another database and is not touched. Taken
writes still find where the saved rows are in the log, as the reset names it (`savedAt`). The
reset that Electric's collection saves when a log is given up on names it too.

**A log that Electric's client reads from its start again by itself is a new snapshot too.** It does that
when a few answers in a row get it no further, as with a proxy that repeats an old one, and it does not
tell its collection. When the server says that the log is gone (409) the collection hears of it and drops
its rows, but here the device's stayed among the server's, and a note deleted for good on another device
came back until the next full snapshot. `fetchFor` therefore looks for a request from the start in a page
that went on from saved rows, without the mark (`cache-buster`) that the client adds once it has told the
collection of a 409. The 409 alone does not say so: the client also asks ahead, and can go back to the
start without having used that answer. `fetchFor` has the collection take a full snapshot as above
(`takeSnapshot` in `lib/shapeLog.ts`), so the saved rows show until all of the server's are there. A
collection that does not use the saved place, as after the server has moved, takes one by itself.

The mark is one more field of Electric's resume state, which older builds and Electric ignore, so no
`schemaVersion` changes and going back to an older build works. Coming back from one downloads again
what it saved to. The Android app does all of this too, although with one page it can hardly have had
the fault: it cannot tell.

**Shape reads skip the browser's cache.** Electric answers as if for a CDN, for up to a week. A page
that started again from the same offset got the answer an earlier start had, "up to date" without
the rows added since. Its collections were ready too early: a note opened by its address closed
again, and its card appeared with the next live read. The proxy sends `no-store` and
`lib/shapeFetch.ts` asks for it, so each also works with an older version of the other. A page with
no saved rows downloads its snapshot again.

**Streams that failed come back together.** Electric's client has each stream wait by itself, for up to
32 seconds, so one table could stay behind long after the others were syncing again. `retryingShape`
(`lib/shapeRetry.ts`) tries again in its place and waits 10 seconds at most. All that wait try again, no
sooner than a second after their last try, when one of them gets through, when the server answers
`/api/compatibility` after it had not, or when the device has a connection or the app is returned to. A
table that syncs all along brings nothing forward, or it would keep hurrying one that keeps failing. A
shape request answered with a 429, or an error with a `Retry-After`, is left to Electric's client, which waits at least as long as the
server asks. A 4xx without the server's mark (ADR 0013) is a proxy's: it neither ends the stream nor
says that the server is back.

A stream that is up to date asks with `live`, which the server holds for some 20 seconds while nothing
changes. Tried again like that, it would hear of the return only then, and so would the outbox (below)
when the check had worked all along. So the first request after a failure asks for what is there now,
without `live`, until one gets through (`canTellOfReturn`, `lib/shapeFetch.ts`). The next is held as usual,
and for 30 seconds, or until the outbox is done with a change, a new failure does not lead to another such
request: if only the live ones failed, each answer would end the wait between tries. What a table said
while a change was blocked (below) told the outbox nothing, so its 30 seconds end once none is. A request
without an answer does not count as a return: while its database is away, the server too can take some 20
seconds to say so.

`fetchFor` stays around all of this, so a stream that is held until its rows are there sends nothing,
whoever comes back. The outbox has its own waits, which `tryAgainSoon` does not shorten. A server that is
back does (below).

**HTTP development uses short polls.** With six or more collections, live long polls occupy all six
HTTP/1.1 browser connections to the dev server. Lazy pages, HMR and writes then wait for a
20-second sync timeout. `lib/shapeFetch.ts` makes live requests to an HTTP development
server as non-live reads from the same handle and offset, waiting one second on the device
between requests and bypassing caches for those reads. The adapter supplies the opaque
cache cursor that Electric's live-request validator requires on successful responses;
the server's shape handle, offset, schema, transaction metadata and body pass through.
Initial sync and catch-up requests
run immediately. Cancellation and protocol gating still apply; persisted data and queued
writes keep their existing formats. HTTPS and production builds keep Electric's normal
long polling; production reverse proxies must offer HTTP/2. This compatible transport fix
does not change the API protocol or collection schema versions.

Incoming-note creation explicitly awaits the persistence wrapper's cached-row loader for
notes, attachments, columns, tags and assignments. TanStack DB's collection-level subset
loader does nothing for Electric's eager collections; awaiting it does not wait for cached
rows. Keeping the wrapper's loader allows captures to resolve their choices and existing
receipts before saving without requiring an online Electric snapshot.

**One database per user.** Electric identifies a shape by URL alone, and every user syncs the
same URLs, so a shared database would resume one user's stream for another. The database and
outbox are named after the user id. The app remembers the signed-in user next to the token
(`getSignedInUser`), since offline there is no session to fetch. Signing in does a full page
load so the collections open that user's database; signing out deletes the database and the
outbox after warning about changes that have not synced. Several accounts can be signed in
at once (ADR 0019); each keeps its own database and outbox, and only the one in use syncs.

**Writes go through an outbox.** `@tanstack/offline-transactions` stores every write in
IndexedDB before it is applied, then sends the queue in order, retrying with backoff until
the server has it. Components still call the actions in `lib/notes.ts` and
`lib/boardColumns.ts`; those wrap their collection changes in `write()` from
`collections.ts`, and the collections have no mutation handlers of their own, so a direct
`collection.update` fails loudly. One function (`pushWrites`) sends a queued transaction's
mutations to the REST API and waits for Electric to stream their txids back. On startup the
outbox restores the optimistic state of writes left by an earlier visit and merges queued
content saves of the same note (`mergeQueuedWrites`), since autosave queues the whole note
every time typing pauses.

**A change is on the device as soon as it is on the screen.** `write()` asks IndexedDB to store the
change in the same browser task in which the page shows it. Left to itself, the browser commits it only
once the page has heard that this worked, after every earlier transaction on the outbox, and undoes it
if the page goes away first. A page that is busy drawing hears late, so a reload, a closed tab or the
end of the app just after a change could lose it. Every transaction on the outbox is therefore
committed as it is made (`commitNow` in `lib/localStore.ts`). So are the reads, since changes wait
behind them, also those of another tab. So none may write what depends on its own read: it would stay
open until its page has heard the answer. What needs that (`revise`, below) uses two transactions and a
Web Lock.

The editor saves half a second after the last key, so what was typed since is stored only as the page
goes. A write asked for as a reload hides the page can still be dropped, however it is committed: the
next page can start some 10 ms later. So `useNoteAutosave` saves on `beforeunload`, for which the browser
waits before it leaves. Hiding the page saves too, since a phone that puts the app away gives no
other sign. There are exceptions:

- What was typed in the last half second goes if the browser or the app is killed without either event.
- A tab without the outbox stores nothing, and one that is just reading or taking it over stores a
  change only once it has read what was left there.
- A change made while the account signs out in another tab waits until that is settled.
- If the browser has closed the outbox's connection, as under storage pressure, the next change waits
  until it is open again.
- A webview from before 2019 has no `commit()`, and works as before.

**A write the server has taken leaves the queue, and shows until its rows are saved.** Kept in the
outbox until it streamed back, it was sent again by the next start over anything newer. Dropped
instead, a page that opened offline showed the rows from before it, and the next edit of a note's
content, which is saved whole, put the older text over the newer. So `pushWrites` moves it, in one
IndexedDB transaction, from its `tx:` key to a record of its own under `taken:` in the same store
(`lib/takenWrites.ts`). A write of several changes that fails after the server has taken some of
them is split: that part moves, and only the rest is tried again or undone. Pages show it over the synced rows and under every write that is still
queued, and never send it.

It must not cover anything newer than itself. Electric's log is in the order of commits, so all that
the device had read of it before it sent the write is older. The record holds that place
(`sentAt`), the further of what this tab had streamed and what any tab had saved, which moves along with the stream until the write's own transaction arrives. A page
shows a write that an earlier one left only when its saved rows are in the same log and no further
along than that. The app does not open before that is decided, however slow the device's database is, since an
edit of the older text would replace the newer on the server. The place is read together with the rows,
so that they show for a moment at most without the write. A database that has answered nothing for ten
seconds ends the wait. The page then opens without rows, and the write shows as soon as they come. One
that fails leaves it for the next page. Electric does not stream a
transaction that changed nothing, so such a write never arrives: it ends when a later write to the same
row does, and otherwise 30 seconds after the stream has caught up. Shown are the fields the request
set, not the whole row. A vault note is one sealed field, so there it is the whole note, and the
record holds only what is sealed. A change the server makes along with another, such as a deleted
tag leaving its notes, may not happen there, so it shows only until the stream goes on.

Tabs that follow the same write share its record, and each reads the log at its own speed. So a tab
that has read on compares its place with the one that is kept, change by change (`revise` in
`lib/localStore.ts`), and a record that another tab has forgotten stays gone. The tabs take turns with a
Web Lock for each record, which no change waits for. Every place a tab has is right, so the choice cannot
put the write over something newer. It decides whether a page that opens offline can show the write.

- In one log the later place wins, as the saved rows may be that far along.
- Offsets of two logs cannot be compared. The place in the log of the saved rows wins, since a page can
  use no other. The tab asks the device which log that is and compares once more, and asks again if
  another tab has changed the record meanwhile. If it is neither, or the device does not say, what is
  kept stays. The rows are in another database, so another log's can be saved in between. Any tab that
  still reads the log then puts that right as it goes on.
- Any place wins over none.

A tab can lose track of a write without having seen it stream, as when it goes on from rows that another
tab saved. It then leaves a record in which another tab has kept a later place, or one in another log
(`isFurther`). That tab forgets it once the rows are saved, or else the next page that finds rows past it.

The place is not known (`sentAt` is null) for a write sent before the device has read anything, as
right after signing in. It is not held up for that. The first snapshot settles it: Electric says
which transactions a snapshot has, so the page forgets the write if it is in there, and otherwise
gives it the snapshot's place once that is saved, since it is newer. A log that starts again is read
the same way. A page that finds a record whose place among the saved rows is not known goes by the
row. One that is not there shows, so that a new note does not vanish before the first sync. One that is
there stands, since it may be newer than the write, and the record is dropped. That takes rows saved
in the meantime, by another tab or by a page that closed before it could note the place, and an edit
can then be off the screen until the device syncs. Had the row been deleted for good in those
moments, it would show until the stream has caught up without it. Earlier builds kept the same null and dropped the record as they opened. Those left on a device are
read by these rules, and an older build still reads what this one saves.

A queued write holds the whole row as its page had it, so it also gets the fields a taken one set,
on the device too. When the server refuses it, those are what its row goes back to. Taken
writes do not count as unsynced changes when signing out, which deletes them with the account's
outbox. Neither they nor queued writes are
stored once an account is signing out, since that could make its deleted outbox anew. If a sign-out is cut short after it deleted the rows, a record that is left is seen only by
the same user, whose first sync settles it.

**A change whose answer was lost is kept too.** It is sent again, and the server finds that it has it.
It names the transaction that made the change (`appliedTxid`), and the device keeps the change as
taken by that one. It has to know more than for a change that was just made: this page or an earlier
one may have streamed that transaction already, and newer ones after it. So each queued write holds how
far the logs had been read before its first try (`places` in its metadata), and shows only over rows
saved no further along than that. The place is taken as the write is made, and once more as this page
first sends it, since the writes before it can stream in between. That way the outbox has one also when
the page closes in the middle of the first try. Nothing waits for such a transaction to stream, which
would hold up the writes after it.

The transaction is the `xmin` of a row. For an edit of a note's or vault note's content it is the row in
`history_origins` that marks the operation as done, which nothing writes later. For a new note, vault
note, tag or column, for a note's tags and for a reminder it is the row itself, whose last writer may be
someone else by then. That one streams too, and the row has the change from then on.

- A row written inside a savepoint would have a number that never streams. No route uses one, and
  `replays.integration.test.ts` compares each answer with that of the first try.
- A row that was written without a change would too, so a request that sets what is there already leaves
  the row alone (`differs`), as does a color on a note without a main tag, or a main tag on a note
  without a color.
- So would a reminder that was only rescheduled for another time zone, since `fire_at` is not synced. That
  writes the reminder settings in the same transaction, so one that follows the user names none when the
  settings were written no earlier than it.
- Freezing a row keeps its `xmin`.
- A restored row has that of the restore, which empties the tables and so makes Electric start a new log.
  The first snapshot of that has the transaction, and settles the change.
- Should a transaction never stream all the same, the 30 seconds above end it.

**Failures are sorted, not all retried.** Network errors, 5xx, 408 and 429 are retried, and so
is a 401 of something in front of the server, which counts as being offline (ADR 0013). The server's own
waits for the user to sign in again (the indicator offers it; the device keeps its data and
queue, so signing in as the same user sends them). Any other refusal by Catch's own server, or a
change that fails the shared schema, can never succeed: it is dropped, rolled back and reported
with a toast. ADR 0013 says how the device knows the server's own answers.
The outbox itself gives up on errors whose message mentions some 4xx codes, so retried
errors get fixed messages.
Shape requests also pause on a 401 instead of putting the collection in a terminal error
state, so cached notes stay readable and editable while the sign-in indicator is shown.

**The outbox tries again once the server is back.** After each failed try it waits twice as long, up to
78 seconds. The connection returning or the app coming back ends the wait. So does the server, which can
be away while the device keeps its connection (`onServerBack` in `lib/compatibility.ts`). It is back when
it answers the compatibility check after it had not, or when a table that had failed gets through, as
after its database was away and the check still worked. The tables wait up to 10 seconds between tries, at
random, so devices do not all return at once. A server that is still away gets no extra request.

- The outbox is not woken by each table. One that synced all along does not wake it, or a blocked change
  (below) would be sent over and over while another table keeps failing. While a change is blocked only
  the check wakes it, since tables can also fail now and then. For a change that the server itself fails
  on, tables wake it every 30 seconds at most.
- Nor does the check wake it more often than that, for a server that comes and goes. A return too soon
  after the last, of the check or of a table, counts once the 30 seconds are over, if it still stands: the
  check's while the server answers, a table's while no request made for a table since has failed. One that
  the server only holds has not, nor does one from before the return say anything. Only a return while
  changes waited starts either limit, and the outbox being done with a change ends both, with a return
  that waits to count. Otherwise an earlier return could delay what is sent after the next outage.
- That does not make the other tables try again, for the same reason. The check does so itself, once.
- It does not say that the device is online: a change that gets through does.
- Only the tab with the outbox sends, in order. What a try has sent as the server comes back may have
  left before that, so if the try fails there is one more of the same change at once. One that left
  after the return gets no second try, also when that return counts only later. Nor does a change whose
  own check found the server back, which has not left yet.
- The same goes for the connection or the app coming back during a try, which includes the questions before
  the request and after a refusal whether the server is there. The outbox itself hears of those only
  between tries, and the change would wait up to 78 seconds. However often they come back during one try,
  there is one more, and none if the request left after the return. A table or the server alone does not
  count here, or a blocked change would be sent over and over.
- A device that is full, or whose storage fails, may be unable to store that a try failed. The change is
  tried again all the same, after the same wait (`keepTrying` in `lib/outboxLeader.ts`): the library
  would set no time for it, and it would hold up all that wait behind it. Nor does the outbox stop when a
  change that is done cannot be removed (below).
- While the account is signing out it may be woken, but sends nothing: see ADR 0019.

**A text edit that gets no answer is given up and sent again.** A server or a network that vanishes
without closing the connection leaves a request open for as long as the browser waits, and every change
behind it waits too. The outbox gives such a request up (`lib/unanswered.ts`), but the first copy may
still reach the server after its second try and a newer change. So this is only for a request that sets a
note's content and nothing else, and for an edit of a vault note. The server knows those by their
operation id, and ignores a copy that arrives late (`replays.integration.test.ts`). A late copy of any
request without one would undo the newer change: unpin a note, name a tag as before or bring back a
deleted note. Those are waited for, and hold up the changes behind them, until every request carries an
id. So is an edit that sets another field along with the content, and an upload is never cut off.

- It takes a time limit and an answer. 40 seconds are enough if the server has been away since the request
  left, or a table failed and got through again, and otherwise it takes two minutes. Then the server has
  to give a table's rows, and five seconds later the request is given up. A server that is away therefore
  gets nothing extra.
- Neither would do alone. A return shows nothing about an outage that nobody noticed, and would cut off a
  large note that is still being sent. A limit alone would send to a server that is away.
- Two minutes is past the one after which most proxies answer for a slow server themselves. A server that
  gives rows but takes longer than that for an edit gets the edit again.
- On top of that comes the time to send the note at 8 KB a second: some two minutes for each megabyte. The
  limit doubles each time the same request is given up, up to eight times as long, so one that is only slow
  gets through. That is past the five minutes after which the server ends a request still arriving.
- The check alone does not count as an answer, since it works while the database is away. A hidden tab asks
  for no tables, so it gives up only once it is seen again.
- The next try follows at once. It says neither that the device is offline nor that the change was
  refused. A tab without the outbox waits on, as it would have to undo the change.
- A change that the user discards meanwhile is waited for too. Its next try would drop it, and the first
  copy could then bring it back.

**Changes that are done leave the outbox in order.** A device that is full, or whose storage fails, may
keep a change that the server has. Only this page knows that it is done, so the next one sends it again.
If a newer change to the same row had left in the meantime, that would undo it on the server: a tag
went back to its name before, or a deleted one came back. `FinishedWrites` (`lib/finishedWrites.ts`)
therefore takes changes out in the order they were done, wherever that happens:

- While an older one that is done is still stored, no newer one is taken out, kept as taken or stored in
  part. The next page, or a tab that takes the outbox over, sends both in order, and the newer one
  stands. All go on being sent meanwhile.
- That includes a content save that a later one replaces (`mergeQueuedWrites`). It was never sent, so
  the server could not tell that it is old.
- A queued change that has changed itself, since the server took a part of it or refused an older one, is
  stored as it is now once that works again, and not before the part that the server has is kept.
- What is left is tried again before each later change to the outbox, and by a timer after 1 second, then
  2 and so on, up to a minute. The timer sends nothing. It ends when nothing is left, and changes nothing
  while the account is signing out. What could not be kept as taken is kept then, if possible: with the
  place in the log it has by then, and not if its rows are saved already. With its first place, a page
  that opens offline would take newer rows of others for its own. Left behind, it could bring back a
  deleted row once the log is made anew. So one that is given up goes at once: it is not on the device
  yet, so no other tab can have moved it along.
- What is done is not unsent. The page holds a Web Lock named after each one that is left, and
  `queuedWriteIds` leaves those out, for a sign-out in any tab. The browser lets go of them with the page,
  since the next one does send them. Without Web Locks another tab still counts them.
- If storage fails until the page closes, the next page sends all of them again. This device's own later
  changes follow in order, but they go over what another device, or a tab without the outbox, saved
  since, and a new row that another device deleted comes back. Edits of a note's text and of a vault
  note do not, as the server knows them again. Only a server that remembers every change could prevent
  the rest.

**A change that something in front of the server refuses is kept.** A proxy, firewall or tunnel can
answer 403, 404 or 413 to a request the server never saw: while the server restarts, or for good, when
a rule dislikes the text or a file is over the proxy's limit. The change stays first in the outbox and
is tried again, up to a minute apart. It is not skipped, since the ones after it may build on it. So
the header's cloud says “Blocked”, names the change and lets the user discard it, after saying what is
lost. Without that, one change that can never get through would hold up the outbox until the user
signs out, which deletes all of it. A vault note's change is called just that: its text and its files'
names stay in the vault. A tab without the outbox cannot keep the change: it undoes it and says why.

It says “Blocked” only if the server is there (`isServerThere`). A hotel's sign-in page and a proxy whose
server restarts refuse a change just the same, and there waiting helps. So right after each try that is
refused this way, the device asks `/api/compatibility` once, and says “Offline” if the server does not
answer. The change is kept in line either way. In the Android app the page cannot read an answer without
CORS headers, which a proxy's own does not have, so there a proxy's refusal mostly reads as “Offline”,
also when it is for good. It cannot be discarded then.

Discarding (`discardBlockedWrite` in `lib/collections.ts`) first tries whether the device can take that
one write out of the outbox, by removing it and putting it back at once, and then stores with it that it
is discarded. If either fails, if an older one that is done is still stored, or if a note could not be
stored without the file that goes, it stays blocked and the user is told: the next page would send it
again. Otherwise the discard holds, whatever the last try met:

- It is only for that one write, by its id. It waits for a try under way, which can still get the change
  through. Then the change stays, the outbox no longer says that it is discarded, and a notice says so.
- It needs no connection (`isDiscardNext`). The changes after it still do.
- If the page closes first, the next page discards it as the outbox is read, or the tab that takes the
  outbox over. The write says so in its `metadata.discarded`, with the rows the server had already taken,
  by id: those stay. It waits for the device's rows, which tell what else the server has.
- An app from before this ignores that field but keeps it. It sends the change again, and shows it as
  blocked if it is still refused. The field is in the account's own outbox, so a sign-out deletes it and
  another account never sees it.

The write is dropped as by a refusal, after the writes behind it are corrected. Should the device fail
just then, it is removed later like any change that is done. What was built on it
goes too, as the server would refuse it change by change (`withoutGone` in `lib/blockedWrites.ts`):
the later edits, reminder, tags, link, versions and files of a new note, and the copies of a file. A new
tag only comes off notes and other tags, which keep their other changes, and notes whose color made
way for it keep that. A later change to a note's first reminder, tags or version stands by itself,
since the server makes those rows with any change (`madeAnew`). If the server turns out to
have the row, nothing else goes. A file also leaves the text of its note, by a change queued after the
others that tells the server to delete the file's row, which it can have without its bytes. That change
is stored before the discarded one leaves.

What can still go wrong with a discard:

- If an earlier try did reach the server and only its answer was lost, the change shows again as it
  streams. What was built on it is gone, unless it had streamed before the discard.
- On a connection that hangs, it waits until the try under way ends.
- If the page closes before the change has left, the next page cannot take a file out of a vault note, as
  the vault is locked again, nor out of a note that the browser keeps no copy of. The file is gone, but its
  block stays in the text.

**Replays are safe.** A write can reach the server twice, when a response is lost or the
stream is slow to confirm it. Creating a note or column whose id the user already has, and
deleting one that is gone, return `{ txid: null }` (`txidResponseSchema`): already done,
nothing new to wait for, with the `appliedTxid` above where a row can tell it. A PATCH of a missing row stays a 404, which drops that change.
Creating a note with another user's id is a 409.

**Last write wins, per field.** An update sends only the fields it changed, so edits to
different fields of a note on two devices both survive. Edits to the same field, including
a note's content, are applied in the order they reach the server: an offline edit sent later
replaces what another device saved in the meantime. The server still stamps `updatedAt` when
it applies an update, so "Last edited" is the sync time for offline edits. A new note keeps
the dates it was made with on the device (ADR 0008), unless they are later than the server's
clock.

**Status.** `lib/syncStatus.ts` tracks pending writes, whether the device is offline (or the
server did not answer), and whether the session was refused. Writes alone cannot tell that the
server is gone: the outbox sends one at a time and holds the next until the last one streams
back. So a shape request that fails makes the device ask `/api/compatibility`, and no answer
there means offline (`lib/compatibility.ts`). So does a table that a proxy answers with a 401, until a
change or every such table gets through. `blocked` is the change that something in front of the
server refuses, known only to the tab with the outbox. The page headers show a cloud
button while changes cannot reach the server, with the number waiting; the editor says
"Saved on this device" instead of spinning. The device's rows can be older than the server's when a
page opens or comes back, which a "Syncing…" pill says until every table has caught up
(`lib/catchUp.ts`). It only watches the tables' own requests. Pages that waited for collections to be ready
stop waiting once the device's copy has something to show, or when offline
(`useAwaitingSync`): Electric only marks a collection ready once it reaches the server.

## Consequences

- Electric's client can also go back to a log's start without a 409 in a page that did not go on from saved
  rows, or that has taken all rows since. No snapshot is taken then. A row that was deleted between the two
  readings stays on the screen, and during a first download in several parts it is saved too. That takes
  answers that bring the client no further, as from a proxy that keeps old ones.
- A page in the background streams nothing, so it does not notice that the server is back. If it has the
  outbox, what waits there goes out at the outbox's own next try, or when the page is shown.
- Only one tab per user keeps the outbox (a Web Lock names the leader). Other tabs send
  their writes directly and need a connection; offline, the indicator says so, and their
  writes roll back with a toast. When the leader tab closes, the next in line for the lock
  takes over (`lib/outboxLeader.ts`; the library's own election asks for it only once). It
  waits 10 seconds first, so a leader that only reloads has its outbox back, and starts the
  wait over if that tab was back in between. A tab with a change of its own does not wait: it
  takes the outbox over at once and queues the change behind what was left, since sent straight
  away it would be undone by the older changes that follow. A leader that was only reloading
  then comes back without the outbox, and neither shows its unsent changes until the other tab
  has sent them nor saves new ones offline. Whoever takes over reads what the closed tab left
  before it sends anything of its own, shows it in the order it was made, and refuses writes
  while that cannot be read. A read that failed, also when the app opens, is tried again when the
  connection returns, when the app comes back and for a new write, but never once the queue is
  being sent, since that could send a change twice. A queued update carries the whole row as its page had it, so the
  fields an older change set are copied into the newer ones that left them alone, and taken out
  again, on the device too, if the server refuses that change. A vault note is sealed whole, so
  there the newer change replaces the older one (ADR 0020).
- Some cases are accepted. Postgres numbers transactions as they start, so of two that change a row
  at once, from two tabs, the lower can be committed last. Once the higher has streamed, the lower
  one's change is not shown until it streams too, a moment later. If the page closes between the server's answer and the move to `taken:`,
  the write is sent again, and one of several changes from its start if the page closes while they
  are being sent. One that is replayed and answered without an `appliedTxid` is not kept as taken, since
  nothing says where in the log it is: a deletion, a share link, a file, a version for the history, and
  every change on a server up to v0.8.8. Nor is an edit that was queued by an app up to v0.8.8, or one
  whose log another tab has saved more of since: the saved rows may have it, and something newer. All of
  them are right again once the device syncs. The same goes for a change that several tabs follow while
  one runs a build from before places were compared, as that one still sets the place back. It also goes
  for one that a page forgot between another tab's save of the rows and of its place, as it opened or
  went on from those rows: that tab does not bring the record back, since it cannot tell why it is
  gone. And it goes for one whose tab closes while another that is busy has its lock. An older build neither sends nor loses taken writes,
  but does not show them offline, and counts them as unsynced when signing out. A tab still open on
  an older build saves without regard to the order, and can leave the device's rows behind their
  offset. The next page to start repairs that with a full download, and while the older tab goes on
  saving, so does each one after it. An edit made on the old text before then still replaces the newer
  one; version history (ADR 0022) keeps that.
- Bump a collection's `schemaVersion` in `collections.ts` when the columns its shape syncs
  change. Devices then drop their copy of that collection and sync it again.
- The web app needs its service worker to start offline. Preview images are cached by it
  too (they never change), so previews keep their pictures offline.
- The dev server has no service worker, and the browser tests block it on a production build, so
  they cut off `/api` rather than the whole
  network, or warm the lazy editor before going offline. A fully offline start of a
  production build was checked by hand with `vite preview`: reload offline, write and edit,
  reload again, reconnect.
- The SQLite worker is 1.7 MB (its WASM is inlined), precached by the service worker, and
  excluded from Vite's dependency pre-bundling so it stays next to its module.
- The persistence packages are 0.2.x. Their use stays in `collections.ts` and `localStore.ts`.

Note history (ADR 0022) keeps account-scoped compressed/encrypted payloads and crash-recovery
drafts in IndexedDB, outside synced note rows. Immutable captures use separate outbox
transactions on the small `note-history` control collection, so coalescing a live content
save never removes a historical checkpoint. Startup, and a tab that takes the outbox over,
reconcile staged jobs with the outbox. Original restores are freshness-checked online requests,
not optimistic outbox mutations; cached versions can be copied offline. Sign-out deletes the
history store for that account.
