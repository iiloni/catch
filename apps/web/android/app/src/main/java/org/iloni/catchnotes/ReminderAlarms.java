package org.iloni.catchnotes;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;
import androidx.core.app.AlarmManagerCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Reminders on the phone (ADR 0018). The app has no Web Push, so it rings them itself: it
 * keeps each reminder's coming times, as the web app or the server last gave them, and sets
 * an alarm for the soonest of each. That works offline and with the app closed.
 */
final class ReminderAlarms {
    static final String ACTION_RING = "org.iloni.catchnotes.REMINDER_RING";
    static final String ACTION_SNOOZE = "org.iloni.catchnotes.REMINDER_SNOOZE";
    static final String ACTION_DONE = "org.iloni.catchnotes.REMINDER_DONE";
    static final String ACTION_OPEN = "org.iloni.catchnotes.OPEN_NOTE";
    static final String NOTE = "noteId";
    /** Whose reminder it is: the phone rings for every account signed in on it (ADR 0019). */
    static final String ACCOUNT = "account";
    /** The one account of an install from before the phone kept several, until it next syncs. */
    private static final String LEGACY = "";

    /** Set on an account that is signing out: it keeps what it has, and nothing of it rings. */
    static final String HELD = "held";

    /** The accounts whose session ended and that are expected back: what rang for them is kept. */
    private static final String RETURNING = "returning";

    private static final String PREFERENCES = "reminders";
    private static final String CHANNEL = "reminders";
    private static final int SNOOZE_MINUTES = 30;
    private static final int REFRESH_JOB = 0x0ca7c4;
    private static final long REFRESH_MS = 60L * 60 * 1000;
    private static final int TEST_NOTIFICATION = 1;

    private ReminderAlarms() {}

    static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return preferences(context).getBoolean("enabled", false);
    }

    private static JSONArray array(Context context, String key) {
        try {
            return new JSONArray(preferences(context).getString(key, "[]"));
        } catch (JSONException error) {
            return new JSONArray();
        }
    }

    private static JSONObject object(Context context, String key) {
        try {
            return new JSONObject(preferences(context).getString(key, "{}"));
        } catch (JSONException error) {
            return new JSONObject();
        }
    }

    /**
     * What the phone keeps for each account, by user id: its alarms, and the server and token
     * to ask for more with. An install from before accounts were kept apart has one unnamed
     * account in the old keys, which rings on until the web app next syncs.
     */
    static synchronized JSONObject accounts(Context context) {
        SharedPreferences preferences = preferences(context);
        if (preferences.contains("accounts")) return object(context, "accounts");
        JSONObject accounts = new JSONObject();
        if (!preferences.contains("alarms") && !preferences.contains("token")) return accounts;
        try {
            accounts.put(LEGACY, new JSONObject()
                    .put("alarms", array(context, "alarms"))
                    .put("server", preferences.getString("server", null))
                    .put("token", preferences.getString("token", null))
                    .put("protocol", preferences.getString("protocol", ""))
                    .put("unsent", preferences.getBoolean("unsent", false)));
        } catch (JSONException ignored) {
            // Text and numbers cannot fail to be put.
        }
        return accounts;
    }

    static synchronized void saveAccounts(Context context, JSONObject accounts) {
        preferences(context).edit().putString("accounts", accounts.toString())
                .remove("alarms").remove("token").remove("server").remove("protocol").remove("unsent").apply();
    }

    /** One account's settings as the web app gave them, replacing what the phone had. */
    static synchronized void sync(Context context, String account, JSONObject settings, JSONArray alarms) {
        JSONObject accounts = accounts(context);
        // The unnamed account is this one or one that has since signed out: either way the
        // web app now speaks for it.
        accounts.remove(LEGACY);
        try {
            accounts.put(account, settings);
        } catch (JSONException ignored) {
            // An object cannot fail to be put.
        }
        saveAccounts(context, accounts);
        setReturning(context, account, false);
        store(context, account, alarms);
    }

    private static Set<String> returning(Context context) {
        return new HashSet<>(preferences(context).getStringSet(RETURNING, new HashSet<>()));
    }

    private static void setReturning(Context context, String account, boolean returns) {
        Set<String> accounts = returning(context);
        if (returns ? accounts.add(account) : accounts.remove(account)) {
            preferences(context).edit().putStringSet(RETURNING, accounts).apply();
        }
    }

    /**
     * Replaces the reminders the phone knows for an account. A snooze taken from a
     * notification the web app has not heard of yet is laid over them: neither it nor the
     * server knows to keep it.
     */
    static synchronized void store(Context context, String account, JSONArray alarms) {
        JSONObject accounts = accounts(context);
        JSONObject entry = accounts.optJSONObject(account);
        // Signed out while its reminders were being fetched.
        if (entry == null) return;
        JSONArray snoozes = array(context, "snoozes");
        long now = System.currentTimeMillis();
        for (int each = 0; each < snoozes.length(); each++) {
            JSONObject snooze = snoozes.optJSONObject(each);
            if (snooze == null || snooze.optLong("until") <= now) continue;
            // A snooze from before accounts were kept apart belongs to whoever syncs first.
            String owner = snooze.optString(ACCOUNT);
            if (!owner.isEmpty() && !owner.equals(account)) continue;
            try {
                JSONObject alarm = null;
                for (int index = 0; index < alarms.length() && alarm == null; index++) {
                    JSONObject candidate = alarms.optJSONObject(index);
                    if (candidate != null && candidate.optString(NOTE).equals(snooze.optString(NOTE))) alarm = candidate;
                }
                if (alarm == null) {
                    // A reminder that rang its last time has no alarm left to carry the snooze.
                    alarm = new JSONObject()
                            .put(NOTE, snooze.optString(NOTE))
                            .put("title", snooze.optString("title", "Reminder"))
                            .put("body", snooze.optString("body"))
                            .put("times", new JSONArray())
                            .put("timeZone", JSONObject.NULL);
                    alarms.put(alarm);
                }
                alarm.put("snoozedUntil", snooze.optLong("until"));
            } catch (JSONException ignored) {
                // Text and numbers cannot fail to be put.
            }
        }
        try {
            entry.put("alarms", alarms);
        } catch (JSONException ignored) {
            // An array cannot fail to be put.
        }
        saveAccounts(context, accounts);
    }

    private static PendingIntent broadcast(Context context, String action, String noteId, int flags) {
        Intent intent = new Intent(context, ReminderReceiver.class)
                .setAction(action)
                // The data makes each note's intent its own; extras alone would share one.
                .setData(Uri.parse("catch://reminder/" + noteId))
                .putExtra(NOTE, noteId);
        return PendingIntent.getBroadcast(context, 0, intent, flags | PendingIntent.FLAG_IMMUTABLE);
    }

    private static List<String> times(JSONObject alarm) {
        List<String> times = new ArrayList<>();
        JSONArray array = alarm.optJSONArray("times");
        for (int index = 0; array != null && index < array.length(); index++) times.add(array.optString(index));
        return times;
    }

    private static TimeZone zone(JSONObject alarm) {
        String zone = alarm.isNull("timeZone") ? "" : alarm.optString("timeZone");
        // A reminder that follows the user is read in whichever zone the phone is in now.
        return zone.isEmpty() ? TimeZone.getDefault() : TimeZone.getTimeZone(zone);
    }

    /**
     * Rings what has come due and sets an alarm for what each reminder waits for next. Run
     * whenever anything changes: the reminders, the clock, the zone, a restart, an alarm.
     */
    static synchronized void schedule(Context context) {
        AlarmManager manager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        SharedPreferences preferences = preferences(context);
        for (String noteId : preferences.getStringSet("scheduled", new HashSet<>())) {
            PendingIntent pending = broadcast(context, ACTION_RING, noteId, PendingIntent.FLAG_NO_CREATE);
            if (pending != null) manager.cancel(pending);
        }
        Set<String> scheduled = new HashSet<>();
        boolean enabled = enabled(context);
        JSONObject accounts = accounts(context);
        boolean asks = false;
        if (enabled) {
            // Every account's reminders, each remembering whose it is. Note ids are unique
            // across accounts, so what has rung is kept by note alone.
            JSONArray alarms = new JSONArray();
            List<String> owners = new ArrayList<>();
            for (java.util.Iterator<String> ids = accounts.keys(); ids.hasNext(); ) {
                String id = ids.next();
                JSONObject entry = accounts.optJSONObject(id);
                if (entry == null || entry.optBoolean(HELD)) continue;
                if (!entry.isNull("token") && !entry.optString("token").isEmpty()) asks = true;
                JSONArray own = entry.optJSONArray("alarms");
                for (int index = 0; own != null && index < own.length(); index++) {
                    alarms.put(own.opt(index));
                    owners.add(id);
                }
            }
            JSONObject rung = object(context, "rung");
            JSONObject kept = new JSONObject();
            JSONObject walls = object(context, "walls");
            JSONObject keptWalls = new JSONObject();
            long now = System.currentTimeMillis();
            for (int index = 0; index < alarms.length(); index++) {
                JSONObject alarm = alarms.optJSONObject(index);
                if (alarm == null) continue;
                String noteId = alarm.optString(NOTE);
                long snoozedUntil = alarm.isNull("snoozedUntil") ? 0 : alarm.optLong("snoozedUntil");
                long after = Math.max(rung.optLong(noteId), now - ReminderTimes.LATE_MS);
                List<String> times = times(alarm);
                // The wall clock time that last rang holds for the list it rang from: the
                // same list read in a zone further west would bring that time round again.
                // A list that has changed since is a reminder set anew, and starts clean.
                String list = String.valueOf(alarm.optJSONArray("times"));
                JSONObject wall = walls.optJSONObject(noteId);
                String rungWall = wall != null && list.equals(wall.optString("times")) ? wall.optString("wall") : "";
                long next = ReminderTimes.next(times, snoozedUntil, zone(alarm), after, rungWall);
                if (next >= 0 && next <= now) {
                    String owner = owners.get(index);
                    JSONObject entry = accounts.optJSONObject(owner);
                    // Says whose it is only when the phone rings for more than one.
                    String label = accounts.length() > 1 && entry != null ? entry.optString("label") : "";
                    ring(context, owner, label, alarm);
                    String due = ReminderTimes.due(times, zone(alarm), after, now, rungWall);
                    if (!due.isEmpty()) rungWall = due;
                    after = now;
                    next = ReminderTimes.next(times, snoozedUntil, zone(alarm), after, rungWall);
                }
                try {
                    // Only what is still a reminder is remembered, so the records cannot grow.
                    if (after > now - ReminderTimes.LATE_MS) kept.put(noteId, after);
                    if (!rungWall.isEmpty()) keptWalls.put(noteId, new JSONObject().put("wall", rungWall).put("times", list));
                } catch (JSONException ignored) {
                    // Text and numbers cannot fail to be put.
                }
                if (next < 0) continue;
                PendingIntent pending = broadcast(context, ACTION_RING, noteId, PendingIntent.FLAG_UPDATE_CURRENT);
                // Exact where the system allows it; otherwise it may ring some minutes late.
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || manager.canScheduleExactAlarms()) {
                    AlarmManagerCompat.setExactAndAllowWhileIdle(manager, AlarmManager.RTC_WAKEUP, next, pending);
                } else {
                    manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, pending);
                }
                scheduled.add(noteId);
            }
            // A reminder that rang is soon gone from the list (the server moves it on and the
            // background check brings that), but an app opening on its older copy of the
            // reminders hands it back for a moment. Remembered for the day it could ring late
            // in, so it does not ring again then.
            for (java.util.Iterator<String> ids = rung.keys(); ids.hasNext(); ) {
                String noteId = ids.next();
                long at = rung.optLong(noteId);
                if (kept.has(noteId) || at <= now - ReminderTimes.LATE_MS) continue;
                try {
                    kept.put(noteId, at);
                    JSONObject wall = walls.optJSONObject(noteId);
                    if (wall != null && !keptWalls.has(noteId)) keptWalls.put(noteId, wall);
                } catch (JSONException ignored) {
                    // Numbers and objects cannot fail to be put.
                }
            }
            preferences.edit().putString("rung", kept.toString()).putString("walls", keptWalls.toString()).apply();
        }
        preferences.edit().putStringSet("scheduled", scheduled).apply();
        refreshInBackground(context, enabled && asks);
    }

    /** Reminders set on another device reach a phone whose app stays closed this way. */
    private static void refreshInBackground(Context context, boolean wanted) {
        JobScheduler jobs = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (!wanted) {
            jobs.cancel(REFRESH_JOB);
            return;
        }
        // Scheduling it again would start its hour over each time the reminders change.
        if (jobs.getPendingJob(REFRESH_JOB) != null) return;
        jobs.schedule(new JobInfo.Builder(REFRESH_JOB, new ComponentName(context, ReminderRefreshService.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(REFRESH_MS)
                .setPersisted(true)
                .build());
    }

    private static void channel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel =
                new NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Reminders set on notes");
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    private static PendingIntent open(Context context, String account, String noteId) {
        Intent intent = new Intent(context, MainActivity.class)
                .setAction(ACTION_OPEN)
                .setData(Uri.parse("catch://reminder/" + noteId))
                .putExtra(NOTE, noteId)
                // The app may be showing another account when the notification is tapped.
                .putExtra(ACCOUNT, account)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
                context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void post(Context context, int id, NotificationCompat.Builder builder) {
        channel(context);
        try {
            NotificationManagerCompat.from(context).notify(id, builder.build());
        } catch (SecurityException denied) {
            // Notifications were turned off for the app since it last asked.
        }
    }

    private static NotificationCompat.Builder notification(Context context, String title, String body) {
        return new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_catch)
                // The mark is the same on every channel, so the chosen app icon shows in its
                // colour. A shade that draws app icons instead takes the APK's own, which no app
                // can change: Stable's on stable and preview builds, Dev's on dev.
                .setColor(AppIcons.accentColor(context))
                .setContentTitle(title)
                .setContentText(body.isEmpty() ? null : body)
                .setStyle(body.isEmpty() ? null : new NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setAutoCancel(true);
    }

    private static void ring(Context context, String account, String label, JSONObject alarm) {
        String noteId = alarm.optString(NOTE);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        String title = alarm.optString("title", "Reminder");
        String body = alarm.optString("body");
        Intent snooze = new Intent(context, ReminderReceiver.class)
                .setAction(ACTION_SNOOZE)
                .setData(Uri.parse("catch://reminder/" + noteId))
                .putExtra(NOTE, noteId)
                .putExtra(ACCOUNT, account)
                .putExtra("title", title)
                .putExtra("body", body);
        // Tells whose it is when that account signs out.
        Bundle owner = new Bundle();
        owner.putString(ACCOUNT, account);
        post(context, noteId.hashCode(), notification(context, title, body)
                .setSubText(label.isEmpty() ? null : label)
                .addExtras(owner)
                .setContentIntent(open(context, account, noteId))
                .addAction(0, "Snooze", PendingIntent.getBroadcast(context, 0, snooze, flags | PendingIntent.FLAG_IMMUTABLE))
                .addAction(0, "Done", broadcast(context, ACTION_DONE, noteId, flags)));
    }

    static void test(Context context) {
        post(context, TEST_NOTIFICATION, notification(context, "Catch notifications are on", "Reminders will show up here."));
    }

    static void dismiss(Context context, String noteId) {
        NotificationManagerCompat.from(context).cancel(noteId.hashCode());
    }

    /**
     * Whose reminder a notification's button is for. One posted before the phone kept
     * accounts apart does not say, and is found by its note among the alarms.
     */
    private static String owner(Context context, String given, String noteId) {
        JSONObject accounts = accounts(context);
        if (!given.isEmpty() || accounts.has(LEGACY)) return given;
        for (java.util.Iterator<String> ids = accounts.keys(); ids.hasNext(); ) {
            String id = ids.next();
            JSONObject entry = accounts.optJSONObject(id);
            JSONArray alarms = entry == null ? null : entry.optJSONArray("alarms");
            for (int index = 0; alarms != null && index < alarms.length(); index++) {
                JSONObject alarm = alarms.optJSONObject(index);
                if (alarm != null && noteId.equals(alarm.optString(NOTE))) return id;
            }
        }
        return given;
    }

    /**
     * Puts a reminder off from its notification. The phone rings it again itself; the web app
     * is told when it next runs, and passes it on to the server and the user's other devices.
     */
    static synchronized void snooze(Context context, String given, String noteId, String title, String body) {
        String account = owner(context, given, noteId);
        // The length is the one chosen in Settings, as the web app last told it.
        long until = System.currentTimeMillis() + preferences(context).getInt("snoozeMinutes", SNOOZE_MINUTES) * 60_000L;
        try {
            JSONArray snoozes = new JSONArray();
            JSONArray before = array(context, "snoozes");
            for (int index = 0; index < before.length(); index++) {
                JSONObject snooze = before.optJSONObject(index);
                if (snooze != null && !snooze.optString(NOTE).equals(noteId)) snoozes.put(snooze);
            }
            snoozes.put(new JSONObject().put(NOTE, noteId).put(ACCOUNT, account)
                    .put("until", until).put("title", title).put("body", body));
            preferences(context).edit().putString("snoozes", snoozes.toString()).apply();
        } catch (JSONException ignored) {
            // Text and a number cannot fail to be put.
        }
        // Laid over the alarms of the account it belongs to.
        JSONObject entry = accounts(context).optJSONObject(account);
        JSONArray alarms = entry == null ? null : entry.optJSONArray("alarms");
        store(context, account, alarms == null ? new JSONArray() : alarms);
        dismiss(context, noteId);
        schedule(context);
    }

    /**
     * The snoozes taken from notifications that the web app has not yet said it wrote. They
     * are kept until it does or until they ring: asked at launch, it may not have loaded the
     * reminders they belong to, and one handed over then would be lost.
     */
    static synchronized JSONArray pendingSnoozes(Context context) {
        JSONArray pending = new JSONArray();
        JSONArray snoozes = array(context, "snoozes");
        long now = System.currentTimeMillis();
        for (int index = 0; index < snoozes.length(); index++) {
            JSONObject snooze = snoozes.optJSONObject(index);
            if (snooze != null && snooze.optLong("until") > now) pending.put(snooze);
        }
        preferences(context).edit().putString("snoozes", pending.toString()).apply();
        return pending;
    }

    /** The web app has written these as their reminders' snoozes, so they come with the alarms now. */
    static synchronized void ackSnoozes(Context context, Set<String> noteIds) {
        JSONArray left = new JSONArray();
        JSONArray snoozes = array(context, "snoozes");
        for (int index = 0; index < snoozes.length(); index++) {
            JSONObject snooze = snoozes.optJSONObject(index);
            if (snooze != null && !noteIds.contains(snooze.optString(NOTE))) left.put(snooze);
        }
        preferences(context).edit().putString("snoozes", left.toString()).apply();
    }

    /**
     * Holds an account's reminders back while it signs out, or lets them ring again after a
     * sign-out that was cut short. What came due meanwhile then rings if it is under a day late.
     */
    static synchronized void hold(Context context, String account, boolean held) {
        JSONObject accounts = accounts(context);
        JSONObject entry = account == null ? null : accounts.optJSONObject(account);
        if (entry == null || entry.optBoolean(HELD) == held) return;
        try {
            entry.put(HELD, held);
        } catch (JSONException ignored) {
            // A boolean cannot fail to be put.
        }
        saveAccounts(context, accounts);
        schedule(context);
    }

    /**
     * Signed out: nothing of the account is left to ring or to ask the server with. The
     * other accounts ring on. With nobody left, notifications are off for whoever is next. An
     * account that is `returning` signs in again: the phone still knows what has rung, or a
     * reminder from before would ring twice, keeps the snoozes the web app has not written, and
     * leaves the notifications it shows.
     */
    static synchronized void clear(Context context, String account, boolean returning) {
        JSONObject accounts = accounts(context);
        Set<Integer> shown = notificationIds(accounts.optJSONObject(account == null ? LEGACY : account));
        shown.addAll(notificationIds(accounts.optJSONObject(LEGACY)));
        if (account == null) {
            accounts = new JSONObject();
            preferences(context).edit().remove(RETURNING).apply();
        } else {
            accounts.remove(account);
            setReturning(context, account, returning);
        }
        // The unnamed account of an older install is whoever is signing out now.
        accounts.remove(LEGACY);
        JSONArray snoozes = new JSONArray();
        JSONArray before = array(context, "snoozes");
        for (int index = 0; account != null && index < before.length(); index++) {
            JSONObject snooze = before.optJSONObject(index);
            String owner = snooze == null ? "" : snooze.optString(ACCOUNT);
            if (snooze != null && !owner.isEmpty() && (returning || !owner.equals(account))) snoozes.put(snooze);
        }
        saveAccounts(context, accounts);
        SharedPreferences.Editor editor = preferences(context).edit().putString("snoozes", snoozes.toString());
        if (accounts.length() == 0) {
            editor.putBoolean("enabled", false);
            // Kept by note, so it is all or nothing.
            if (returning(context).isEmpty()) editor.remove("rung").remove("walls");
        }
        // On disk before the web app forgets the account: after that, nobody would clear it again.
        editor.commit();
        if (!returning) dismissAll(context, account, shown);
        schedule(context);
    }

    private static Set<Integer> notificationIds(JSONObject entry) {
        Set<Integer> shown = new HashSet<>();
        JSONArray alarms = entry == null ? null : entry.optJSONArray("alarms");
        for (int index = 0; alarms != null && index < alarms.length(); index++) {
            JSONObject alarm = alarms.optJSONObject(index);
            if (alarm != null) shown.add(alarm.optString(NOTE).hashCode());
        }
        return shown;
    }

    /**
     * Takes away the notifications of an account, or all of them for none. One posted before
     * they said whose they are is known by its note, among those the account had alarms for.
     */
    private static void dismissAll(Context context, String account, Set<Integer> ids) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (account == null) {
            manager.cancelAll();
            return;
        }
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            String owner = shown.getNotification().extras.getString(ACCOUNT, "");
            if (owner.isEmpty() ? ids.contains(shown.getId()) : owner.equals(account)) manager.cancel(shown.getId());
        }
    }
}
