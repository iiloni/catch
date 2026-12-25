---
paths:
  - "apps/web/src/components/Reminder*/**"
  - "apps/web/src/components/NotificationSettings/**"
  - "apps/web/src/lib/nativeReminders.ts"
  - "apps/web/src/lib/push.ts"
  - "apps/web/src/lib/reminders.ts"
  - "apps/web/src/lib/snooze.ts"
  - "apps/web/src/sw.ts"
  - "apps/web/android/app/src/main/java/org/iloni/catchnotes/Reminder*.java"
  - "apps/server/src/push/**"
  - "apps/server/src/reminders/**"
  - "apps/server/src/routes/push.ts"
  - "apps/server/src/routes/reminders.ts"
  - "packages/shared/src/reminders.ts"
---

# Reminders and notifications

- Set and remove a reminder with the actions in `lib/reminders.ts`.
- Its times are wall clock strings, not instants; turn one into an instant with the helpers in
  `packages/shared/src/reminders.ts` (`reminderZone`, `reminderFireTime`), never
  `new Date(string)`.
- `ReminderTimes.java` must read a wall clock time as the shared helpers do.
- `fire_at` is the server's and is not synced.
- Reminders ring for every signed-in account. A notification carries its user's id, and opening
  it switches to that account.
- A subscription's endpoint must pass `isPushEndpoint` before the server posts to it.
- Push needs a service worker, which the dev server lacks: try it in a production build.

Map of the code: `docs/code/reminders.md`. Decision: ADR 0018, and ADR 0019 for several accounts.
