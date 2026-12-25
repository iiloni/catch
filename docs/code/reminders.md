# Reminders: where the code is

A map of reminders on the server, in browsers and on Android. [The index](README.md) says how paths
are shortened.

Decisions: ADR 0018, and ADR 0019 for several accounts.

A note's reminder is a row in the `reminders` collection keyed by the note's id.
`packages/shared/src/reminders.ts` has the schema, the recurrence and the helpers that turn a wall
clock time into an instant, for every client and the server.

## Setting one

The actions are in `lib/reminders.ts`. `ReminderPanel/` opens from the note's dock and from a card's
toolbar, with `DatePicker/`, `TimePicker/` and `TimeZonePicker/`. `ReminderChip/` shows the time.
`lib/clock.ts` picks 12 or 24 hours, and `lib/snooze.ts` keeps the snooze length.

## Ringing in a browser

The server's scheduler (`reminders/scheduler.ts`) rings due reminders over Web Push
(`push/index.ts`, `push/webPush.ts`), and `sw.ts` shows them. Reminders ring for every signed-in
account: `lib/push.ts` saves the browser's one subscription for each of them.

## Ringing on Android

The Android app has no Web Push and rings them itself. `lib/nativeReminders.ts` hands the phone each
reminder's coming times and `ReminderAlarms.java` sets alarms for them, so `lib/push.ts` answers for
both and callers need not know which they are on. The phone keeps alarms and a token per account.
`ReminderTimes.java` reads the times, `ReminderReceiver.java` rings, and
`ReminderRefreshService.java` asks the server hourly.
