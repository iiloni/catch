# 0019: Several accounts on one device

Status: accepted (2026-10-05)

## Context

A device held one session. Someone with two accounts on a server (their own and a shared
household one, say) had to sign out to reach the other, and signing out deletes that
account's copy of its notes and any change that has not synced (ADR 0007).

## Decisions

**The device keeps a list of sessions.** `lib/auth.ts` stores every signed-in
account's user and bearer token under `catch-accounts`. The session in use stays under the
keys it always had (`catch-auth-token`, `catch-user`), so a session from an older build is
simply the list's first entry, and an older build still finds its session after a downgrade.
Signing in adds to the list and makes the new account the one in use; signing in again as a
listed account replaces its token. The server is not involved: each account has an ordinary
session, and no request, response or shape changes.

**Switching is a full page load.** Collections open one user's database when the module
loads (ADR 0007), so `switchAccount` changes the session in use and loads the app again, as
signing in does. Each account already had its own database, outbox, attachment files and
per-user settings; the other accounts' stay on the device untouched.

**A tab shows one account, and tabs can show different ones.** A tab remembers its account
in `sessionStorage` (`catch-tab-account`), so it keeps it across reloads while another tab
switches. The session in use on the device is only where a new tab starts: the account last
switched to or signed in. Each account already has its own database, outbox leader lock and
files, so two tabs on two accounts sync side by side, and two tabs on one account share its
database as before (ADR 0007). The Android app is one tab.

**The address says whose page it is.** While several accounts are signed in, a browser's
addresses start with the account's number on the device: `/u/2/archive`,
`/u/2/?note=<id>`. So a bookmark, a copied address or a link opened in a new tab leads to
the same account's page, whatever the tab or the device was last showing. `lib/auth.ts`
reads the number when the page loads, before anything asks whose page it is, and the
router takes any number off the addresses it reads and puts the page's on those it writes
(`routerRewrite`), so routes and links never mention it. Only a full page load to another
account has to: `accountPath` builds its address, and `pagePath` that of a plain link within
this one.

- Numbers are per device, given in the order accounts first signed in here
  (`catch-account-numbers`). A number is kept after a sign-out, and an account that signs
  in again has the number its bookmarks name and its old place in the list. The user's id
  would be the same on every device, but makes an address nobody can read or type.
- The accounts can be put in order (`reorderAccounts`), by dragging them in the switcher's
  list or with the arrow keys there. The order is the list's and the swipe's, and it
  renumbers the addresses: the first account is `/u/1`, the next `/u/2`. Otherwise the order
  in which accounts happened to sign in would fix their numbers for good. A signed-out
  account keeps its number unless one signed in has taken it, and then gets one nobody has,
  so a number never names two accounts at once. A reorder is the one time a number passes
  from one account to another, and bookmarks follow the number, not the account.
- An open tab follows its account to the new number without loading again
  (`followAccountNumber`, on the storage event in other tabs). Only the address bar
  changes. The router reads past any number, so going back to an entry the tab made
  before the reorder still works within the page; loading such an entry from scratch, or
  an address saved elsewhere, opens whoever has its number now.
- An address with no number means the tab's account, or for a new tab the one last used.
  It gains the number when the page loads if several accounts are signed in. With one
  account, addresses stay as they were: there is nobody to tell apart, and an existing
  bookmark or the installed app's start address needs no number.
- The link capture bookmarklet is one such address, built once for the server and opened
  in a new window, so it starts as the account last used. With several signed in, the
  capture page shows that account and offers the others; choosing one loads the page again
  as it (`switchAccountTo`), carrying the draft in the fragment.
- An address whose number belongs to nobody signed in goes to the sign-in page, keeping the
  page asked for. Whoever signs in is taken to that page as themselves.
- The Android app has no address bar and keeps its addresses without numbers.

**A page belongs to the account it loaded for.** `getAuthToken` and `getSignedInUser` answer
for that account until the page loads again, whatever the tab or the device has since
moved to: another signing in from "Add account", a switch, or the next account after a
sign-out. Otherwise a page would send one account's queued writes with another's token in
the moment before it reloads. A page whose account has signed out has no session at all. A
tab that sees its account signed out in another tab leaves for another account or the
sign-in page (`followAccountChanges`), waiting first for an open note or composer to close.
It also deletes the account's database if the tab that signed it out could not, because
this one had it open.

**An older build's sign-out is noticed.** A build from before the list changes only the
session keys. `catch-active-account` records whose session this build last put in use; when
the keys no longer hold it, that account is dropped from the list rather than left there
with a session that has ended.

**Only accounts open in a tab sync.** Their outboxes send and their shapes stream. An account
open in no tab keeps its queued changes on the device until it is switched to.

**Every signed-in account's reminders ring.** Notifications are turned on for the device,
not for an account: on for one is on for all, including one added later.

- *Browsers.* A browser has one push subscription, so its endpoint can now belong to
  several users: `push_subscriptions` is keyed by endpoint and user. At launch the app
  saves the subscription for every signed-in account with that account's token
  (`syncPush`). The device records which accounts it has registered on the subscription;
  if one of them is no longer signed in here and the server was not told (a session that
  ended, an older build's sign-out, a sign-out offline), the subscription is replaced with
  a new one, so the old endpoint stops ringing for anyone. The server cannot do this
  itself: only the account can remove its own row.
- *The Android app* keeps a token and a list of alarms for each account
  (`ReminderAlarms.java`). The web app replaces the list of the account in use while it
  runs; the hourly background check asks the server for each account with its own token,
  which is how the other accounts' lists stay current. What has rung, and snoozes, are
  kept by note, since note ids are unique across accounts.
- *A notification says whose note it is.* The server adds the user's id to the push
  message, and the phone to its intent. Tapped, the app switches to that account and opens
  the note: an open app is told and calls `switchAccount`; with several tabs open the
  service worker first asks which of them shows that account; a cold start loads
  `/?note=<id>&account=<user id>`, since the service worker cannot read the device's
  numbers, and `lib/auth.ts` makes that account the page's before anything reads it,
  replacing the parameter with the account's number. On Android the notification also shows the account's name when
  the phone rings for more than one. A snooze taken from a notification is written to the
  server when its account is next in use.

**Signing out removes one account.** For the account in use it is what it was, then the
device carries on as the next account, or goes to sign-in when none is left. For another
account, `signOutAccount` ends its session with its own token and deletes its database,
outbox, files and per-user settings without opening them. Both warn first about changes that
have not synced. The count is read from the outbox's store, since the account may be in use in
no tab, or another tab may keep its outbox. A store that cannot be read is a reason to ask too,
and the question then says so instead of giving a number.

**They are counted again once that is confirmed**, since another tab may have saved more while the
question was open. If there are more than the user was told of, or they cannot be counted within five
seconds, nothing has happened to the account and the same dialog asks again (`SignOutDialog`), also
where nothing had to be asked before. Cancel leaves everything to be sent.

- Every tab holds its changes meanwhile (`countHeld` in `lib/signOutMark.ts`), by another value of the
  mark that says an account is signing out. Those already on their way to the outbox are still stored,
  and those made since wait, on the screen, until the account leaves or stays.
- Each tab holds a shared Web Lock for as long as it may store a change, and lets go of it once it has
  heard of the mark and stored what it had. The count waits for that, a second at most.
- Two tabs do not count at once: one would take the other's mark away. A tab that is told to sign out
  an account which another tab is already signing out joins it without a count.
- Widgets are cleared after the count, so an account that stays keeps them.

What can still be lost without being asked about: what a tab saves that did not hear of the mark within
that second, or any tab without Web Locks; a change that a tab without the outbox has on its way to the
server after that second; what was typed in another tab in the last half second, and a file it was still
copying to the device; a link or share that was received but not saved as a note; and a change that took
the place of one sent since, as they are counted and not told apart. If the tab closes while it counts,
the account's other tabs hold their changes for about a second more, or 20 without Web Locks.

The server gets five seconds in all to stop the account's reminders and end its session. The device
then removes the account's data all the same, and the request to end the session goes on in the
background. If it never arrives, as when signing out offline, the session stays valid on that server
until it expires. A push subscription the server was not told about in time is dropped by the
browser, which gets one second more. One that another tab has renewed meanwhile for the accounts that
stay is left alone: right before it unsubscribes, the sign-out reads in the device's record of the
subscription's owners whether it still rings for the account that leaves. It deletes that record only
if no other tab has written a new one since.

A database that does not close holds a sign-out up for five seconds at most. The account then leaves
all the same, `catch-unfinished-sign-outs` remembers it, and the pages that load after it delete the
rest (`finishSignOuts`), unless it has signed in again. The same goes for data that could not be
deleted for another reason, such as another tab having it open. The browser lets go of a closed tab's
files only a moment after the tab, so a file in use is tried again after 0.1, 0.4 and 1.5 seconds, also
once another account was signed out from the list, where no page loads. While the database file itself is
in use its journals stay, since an account that signs in again may need them to open it.

A sign-out whose tab closes midway is dropped, not finished: the account is still signed in, and
nobody is there to be asked about changes the server does not have. The tab signing out holds a Web
Lock (`lib/signOutLock.ts`), which the browser frees with the tab. `signOutSettled` waits for that
and is the one place that decides how it ended, by whether the account is still listed. Until then,
and after a sign-out that finished, `catch-account-removed:<user id>` marks the account, so that no
tab stores anything for it: a deleted outbox would be made anew.

- *What waits to be sent.* The user agreed to lose it, so none of it is sent from then on, also what
  was due for a second try or waited for the compatibility check. One place holds it, whatever woke the
  outbox: `sendUnlessHeld` in `collections.ts`, and right before a request leaves `refuseHeld` in
  `compatibleFetch`. A change is held, not failed, so if the account stays all of it goes at once and in
  order, without a reload. A request that has left cannot be called back, but the next one of the same
  change is held, such as a file after its row. What the sign-out itself asks the server goes through
  `unheldFetch`.
- *Changes.* A new change made in another tab meanwhile waits for that decision, up to 30 seconds. It
  is stored if the sign-out was cut short and refused if it finished. No tab opens the outbox of an
  account that is leaving, or one that takes it over would make an empty one. The sign-out may have deleted
  the outbox before it was cut short, so the tab that keeps the outbox then stores what it has queued
  again (`resumeOutbox`). A page that opens with a mark left on its account drops it before it reads
  and sends the outbox.
- *Notifications.* By then the browser may have stopped ringing for the account, or a phone with no
  other account have turned reminders off. So `leavePush` marks it as leaving
  (`catch-push:<user id>`) instead of forgetting that notifications were on, and a page of that
  account turns them on again (`resumePush`). While a tab is signing the account out, no tab saves
  the subscription for it. A sign-out that finishes, or turning notifications off, removes the mark.
- *The phone's reminders.* The phone holds the account's reminders back while it signs out, and forgets
  them as the last step. After a sign-out that was cut short, the next page of any account releases them
  (`followAccountChanges`), since only the phone and the server have those of an account not in use.
- *Without Web Locks*, as over plain HTTP, the time the sign-out began stands in for the lock, for 20
  seconds.

An account can sign in again in one tab while another is still signing it out. The new session has the
same user id, so that sign-out would delete its data, its unsent changes and the session itself.

- *The sign-in waits.* The server has let the user in by then, but the device stores the new session
  only once no tab holds the account's sign-out lock (`afterSignOut`). The button says “Finishing
  sign-out…” meanwhile. It holds the lock itself while it stores, so a sign-out that begins then waits
  for it, finds another session than the one it was asked to end, and does nothing. Whoever waited
  behind a sign-in first gives the new session a second to show in local storage. The sign-in page
  takes no update meanwhile, which would lose the session.
- *Not for a stuck tab.* After 20 seconds, longer than a sign-out takes, the sign-in goes ahead. It
  removes the mark, which a sign-out looks for before each step after its wait for the server
  (`goesOn`). A sign-out that has taken that long first gives other tabs' changes to local storage a
  second to arrive. Without its mark it deletes nothing more and leaves the account signed in.
  The phone forgets the account only after the last look.
- *Nor for one that wakes late.* A timer that is overdue as a tab wakes can run before the tab hears what
  others did, so after that second it could still read the old mark. It now asks the browser for a Web
  Lock first (`hearOthers` in `lib/signOutMark.ts`), which adds no timer. In Chromium the answer came
  after what other tabs did each time it was measured, though no standard promises that. A sign-out asks
  before a look once it has taken those 20 seconds or is over, and before that if its last look is a
  second old: a sign-in that had waited since before the sign-out began can go ahead sooner.
  `finishSignOuts` looks in the same way before each try. A sign-out that waited behind a sign-in asks
  too, and so does one before it marks the account and at the end of a count. A sign-in that waited asks
  as well, or it could write an old list of accounts over a newer one.
- *Its rows on the device.* A tab that has closed its database gives up its turn to save (`inTurn` in
  `lib/localStore.ts`), also in the middle of a read or a save, which then never ends. The new session
  would otherwise wait for that collection's rows until the stuck tab is closed. Its database can save
  nothing more by then. If it has not closed after five seconds the sign-out goes on, but the turn is kept
  until it has.
- *Its notifications too.* What takes the account off the browser's notifications (`leavePush` and
  `dropPushSubscription` in `lib/push.ts`) can still be at it once nobody waits for it, and the
  subscription can be the new session's by then. So it looks for the mark before each step as well,
  and waits that second first once the sign-out is over.
- *Other tabs of the account* hold the same lock while they delete what the sign-out could not, and
  so does a later page that finishes one (`finishSignOuts`). A tab that finds its account back deletes
  nothing and loads again as it, once its note or composer is closed and what was written there is
  stored. Its database may be gone. What it still had queued goes to the new session, though the
  sign-out deleted that from the outbox: it cannot be told from what was written since, and sending a
  change that its user had given up is better than losing one they had not.
- Comparing the session's token after the wait was the other way. It would not have been enough by
  itself: deleting takes several steps, and a sign-in between two of them would have found some of its
  data gone and lost what it wrote. A changed password also gives a new token, and must not call a
  sign-out off.
- A tab still open on a build from before this neither waits nor looks.
- What is left: a step that a stuck tab had already begun cannot be called back. One that is stuck while
  it changes the browser's notifications keeps other tabs from changing them until it is closed (`inTurn`
  in `lib/push.ts`). A tab that is frozen between asking and the answer, or right after it looked,
  can still go by the old mark. So can one that wakes late without Web Locks, as it cannot ask.

A tab lets go of the outbox when another one deletes it. Otherwise a tab kept open by a note or
composer would hold the deletion up, and signing in again would wait for it and never load.

**The avatar in the Gallery header is the switcher.** A tap opens the list of accounts, with
sign-out for each and "Add account", which goes to the sign-in page. A swipe across the
avatar in any direction changes to the next or previous account. A switch is refused while a
note or composer is open, since the load would drop what it has not saved. Avatars take a
hue from the account's id so accounts with the same initials can be told apart.

## Compatibility

No request or shape changes shape, and the API protocol is unchanged. The push message gains
an optional `userId`, which an older service worker ignores. A new client against an older
server saves the subscription for each account in turn, the one in use last; that server
keeps one user per endpoint, so only the account in use rings, as before. An older web
client against a new server no longer takes an endpoint over from a previous user whose
session ended without a sign-out, so that user's reminders could reach the browser until
the new client loads and replaces the subscription; web clients update with the server, so
this lasts until the new build is running. The Android app's native code and web code ship
together. Migration `0010` only changes the table's key.

## Consequences

- Preferences that were per device stay per device: theme, gallery layout, recent searches.
- The session cookie Better Auth leaves in a browser is the last account to sign in, so nothing
  goes by it. The server reads a session only from the bearer token (`hooks.before` in its
  `auth.ts`), and a request without a token takes no cookies along (`credentialsFor` in
  `lib/compatibility.ts`, `onRequest` in `lib/auth.ts`), since an older server answers for the
  cookie's account. Beside a token cookies are still sent, for a proxy with a sign-in page of its
  own. Reading a shared note sends them without a token too: its link is all it takes.
- A web notification does not say which account it is for; the Android one does.
- A bookmark saved while one account was signed in has no number, and opens whichever
  account was last used once there are several. A numbered address means a different
  account, or nobody, on another device.
- Code that reads `window.location.pathname` sees the number. Compare `currentPath()`
  instead, and build an absolute link outside the router with `pagePath`.
- The ids of accounts that signed out stay on the device with their numbers.
- After a reorder, bookmarks, addresses copied before it and history entries loaded from
  scratch name accounts by their old numbers, which may now be someone else's.
- An account whose session has ended stays in the device's list until it signs in again or
  is signed out. Until then it keeps ringing: the server still has its subscription, and
  the phone keeps the alarms it had without refreshing them.
- The phone's background check leaves an account alone while that account has changes
  waiting on the device (ADR 0018), and an account's changes only send while it is in
  use. So an account left with unsent changes is not refreshed until it is switched back
  to.
- On upgrade every browser with notifications on replaces its subscription once, having no
  record yet of whose it was. This has not been tried on an installed iOS web app.
