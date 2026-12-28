package org.iloni.catchnotes;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowNotificationManager;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class ReminderAlarmsTest {
    private static final String NOTE = "0199a000-0000-7000-8000-000000000001";
    private static final String ACCOUNT = "alice";

    private Context context;
    private ShadowNotificationManager notifications;

    @Before
    public void setup() {
        context = RuntimeEnvironment.getApplication();
        ReminderAlarms.clear(context, null, false);
        ReminderAlarms.preferences(context).edit().putBoolean("enabled", true).apply();
        notifications = Shadows.shadowOf(context.getSystemService(NotificationManager.class));
    }

    /** A wall clock time in UTC, some minutes from now (or ago, when negative). */
    private static String wall(int minutes) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(System.currentTimeMillis() + minutes * 60_000L);
    }

    private static JSONArray alarms(String... times) throws Exception {
        JSONArray list = new JSONArray();
        for (String time : times) list.put(time);
        return new JSONArray().put(new JSONObject()
                .put("noteId", NOTE)
                .put("title", "Call the bank")
                .put("body", "")
                .put("times", list)
                .put("timeZone", "UTC")
                .put("snoozedUntil", JSONObject.NULL));
    }

    private void sync(JSONArray alarms) throws Exception {
        ReminderAlarms.sync(context, ACCOUNT, new JSONObject().put("label", "Alice"), alarms);
        ReminderAlarms.schedule(context);
    }

    @Test
    public void ringsADueReminderOnce() throws Exception {
        sync(alarms(wall(-2)));
        assertEquals(1, notifications.size());
        ReminderAlarms.dismiss(context, NOTE);

        sync(alarms(wall(-2)));
        assertEquals(0, notifications.size());
    }

    @Test
    public void doesNotRingAgainWhenAnOlderCopyOfTheReminderComesBack() throws Exception {
        String time = wall(-2);
        sync(alarms(time));
        assertEquals(1, notifications.size());
        // Done on the notification.
        ReminderAlarms.dismiss(context, NOTE);

        // The server moved the reminder on, and the background check brought that.
        ReminderAlarms.store(context, ACCOUNT, new JSONArray());
        ReminderAlarms.schedule(context);

        // The app opens on the reminders it kept, from before the server moved it on.
        sync(alarms(time));
        assertEquals(0, notifications.size());
    }

    @Test
    public void stillRingsTheReminderSetAgainForLater() throws Exception {
        sync(alarms(wall(-2)));
        ReminderAlarms.dismiss(context, NOTE);
        ReminderAlarms.store(context, ACCOUNT, new JSONArray());
        ReminderAlarms.schedule(context);

        sync(alarms(wall(5)));
        assertEquals(0, notifications.size());
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
    }

    private void enable() {
        ReminderAlarms.preferences(context).edit().putBoolean("enabled", true).apply();
    }

    @Test
    public void doesNotRingAgainForAnAccountThatSignsInAgain() throws Exception {
        String time = wall(-2);
        sync(alarms(time));
        ReminderAlarms.dismiss(context, NOTE);

        ReminderAlarms.clear(context, ACCOUNT, true);
        assertFalse(ReminderAlarms.enabled(context));
        assertEquals(0, ReminderAlarms.accounts(context).length());
        enable();
        sync(alarms(time));
        assertEquals(0, notifications.size());
    }

    @Test
    public void forgetsWhatRangWithTheLastAccountThatSignsOut() throws Exception {
        sync(alarms(wall(-2)));
        ReminderAlarms.clear(context, ACCOUNT, false);
        assertFalse(ReminderAlarms.enabled(context));
        assertFalse(ReminderAlarms.preferences(context).contains("rung"));
        assertFalse(ReminderAlarms.preferences(context).contains("walls"));
    }

    @Test
    public void holdsBackAnAccountThatSignsOutUntilItIsReleased() throws Exception {
        ReminderAlarms.sync(context, "bob", new JSONObject().put("label", "Bob"), new JSONArray());
        sync(alarms(wall(5)));
        ReminderAlarms.hold(context, ACCOUNT, true);
        assertEquals(0, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());

        // Due meanwhile, as the background check or a restart finds out.
        ReminderAlarms.store(context, ACCOUNT, alarms(wall(-2)));
        ReminderAlarms.schedule(context);
        assertEquals(0, notifications.size());

        ReminderAlarms.hold(context, ACCOUNT, false);
        assertEquals(1, notifications.size());
        ReminderAlarms.dismiss(context, NOTE);
        ReminderAlarms.schedule(context);
        assertEquals(0, notifications.size());
    }

    @Test
    public void whatRangBeforeASignOutThatWasCutShortDoesNotRingAgain() throws Exception {
        sync(alarms(wall(-2)));
        ReminderAlarms.dismiss(context, NOTE);
        ReminderAlarms.hold(context, ACCOUNT, true);
        ReminderAlarms.hold(context, ACCOUNT, false);
        assertEquals(0, notifications.size());
    }

    @Test
    public void takesAwayTheNotificationsOfAnAccountThatSignsOut() throws Exception {
        String other = NOTE.replace("0001", "0002");
        JSONArray theirs = alarms(wall(-2));
        theirs.getJSONObject(0).put("noteId", other);
        ReminderAlarms.sync(context, "bob", new JSONObject().put("label", "Bob"), theirs);
        sync(alarms(wall(-2)));
        assertEquals(2, notifications.size());

        ReminderAlarms.clear(context, ACCOUNT, false);
        assertNull(notifications.getNotification(NOTE.hashCode()));
        assertNotNull(notifications.getNotification(other.hashCode()));

        // Signing in again, the reminder that is showing has rung and would not come back.
        ReminderAlarms.clear(context, "bob", true);
        assertEquals(1, notifications.size());
        ReminderAlarms.clear(context, null, false);
        assertEquals(0, notifications.size());
    }

    @Test
    public void keepsWhatRangForAnAccountThatIsBackAfterTheLastOneLeft() throws Exception {
        String time = wall(-2);
        ReminderAlarms.sync(context, "bob", new JSONObject().put("label", "Bob"), new JSONArray());
        sync(alarms(time));
        ReminderAlarms.clear(context, ACCOUNT, true);
        ReminderAlarms.clear(context, "bob", false);
        // Alice has yet to sign in again, and it is still shown.
        assertNotNull(notifications.getNotification(NOTE.hashCode()));
        ReminderAlarms.dismiss(context, NOTE);

        enable();
        sync(alarms(time));
        assertEquals(0, notifications.size());
        ReminderAlarms.clear(context, ACCOUNT, false);
        assertFalse(ReminderAlarms.preferences(context).contains("rung"));
    }

    @Test
    public void keepsASnoozeForAnAccountThatSignsInAgain() throws Exception {
        sync(alarms(wall(-2)));
        ReminderAlarms.snooze(context, ACCOUNT, NOTE, "Call the bank", "");
        ReminderAlarms.clear(context, ACCOUNT, true);
        enable();
        ReminderAlarms.sync(context, "bob", new JSONObject().put("label", "Bob"), new JSONArray());
        ReminderAlarms.schedule(context);
        assertEquals(0, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());

        sync(alarms(wall(-2)));
        assertEquals(0, notifications.size());
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
        ReminderAlarms.clear(context, ACCOUNT, false);
        assertEquals("[]", ReminderAlarms.preferences(context).getString("snoozes", null));
    }

    @Test
    public void takesAwayANotificationFromBeforeTheySaidWhoseTheyAre() throws Exception {
        ReminderAlarms.sync(context, "bob", new JSONObject().put("label", "Bob"), new JSONArray());
        sync(alarms(wall(5)));
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.notify(NOTE.hashCode(), new Notification());
        manager.notify(7, new Notification());
        ReminderAlarms.clear(context, ACCOUNT, false);
        assertNull(notifications.getNotification(NOTE.hashCode()));
        assertNotNull(notifications.getNotification(7));
    }

    @Test
    public void notificationsTakeTheColourOfTheChosenAppIcon() throws Exception {
        boolean dev = context.getResources().getBoolean(R.bool.default_dev_icon);
        ReminderAlarms.test(context);
        assertEquals(dev ? 0xFF69B3F4 : 0xFFFFC247, notifications.getAllNotifications().get(0).color);
        notifications.getAllNotifications().clear();
        context.getSystemService(NotificationManager.class).cancelAll();

        AppIcons.set(context, "preview");
        sync(alarms(wall(-2)));
        Notification posted = notifications.getNotification(NOTE.hashCode());
        assertEquals(0xFF6044CF, posted.color);
        assertEquals(R.drawable.ic_stat_catch, posted.getSmallIcon().getResId());

        AppIcons.set(context, "stable");
        ReminderAlarms.test(context);
        List<Notification> all = notifications.getAllNotifications();
        assertEquals(0xFFFFC247, all.get(all.size() - 1).color);
    }

    private static final String UNMARKED_401 = "401 Unauthorized\r\nContent-Length: 0\r\n";
    private static final String OWN_401 = UNMARKED_401 + "X-Catch-Protocol: 6\r\n";

    private static String ok(String body) {
        return "200 OK\r\nContent-Length: " + body.length() + "\r\n\r\n" + body;
    }

    /** Refreshes against a server that gives these answers, and tells whether it keeps the token. */
    private boolean keepsTheToken(String... answers) throws Exception {
        try (ServerSocket server = new ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))) {
            Thread answering = new Thread(() -> {
                for (String answer : answers) {
                    try (Socket socket = server.accept()) {
                        BufferedReader request = new BufferedReader(
                                new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
                        for (String line; (line = request.readLine()) != null && !line.isEmpty(); ) {}
                        String whole = answer.contains("\r\n\r\n") ? answer : answer + "\r\n";
                        socket.getOutputStream().write(
                                ("HTTP/1.1 " + whole.replaceFirst("\r\n", "\r\nConnection: close\r\n"))
                                        .getBytes(StandardCharsets.UTF_8));
                    } catch (IOException closed) {
                        return;
                    }
                }
                try {
                    // Anything more finds no server.
                    server.close();
                } catch (IOException ignored) {}
            });
            answering.start();
            JSONObject settings = new JSONObject().put("label", "Alice").put("token", "session")
                    .put("server", "http://127.0.0.1:" + server.getLocalPort()).put("protocol", "6");
            ReminderAlarms.sync(context, ACCOUNT, settings, alarms(wall(5)));
            ReminderAlarms.schedule(context);
            Robolectric.buildService(ReminderRefreshService.class).create().get().refresh();
            server.close();
            answering.join();
        }
        // Either way the alarms it has stay.
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
        return ReminderAlarms.accounts(context).getJSONObject(ACCOUNT).has("token");
    }

    @Test
    public void onlyTheServerItselfEndsTheSession() throws Exception {
        ReminderAlarms.sync(context, "bob", new JSONObject().put("label", "Bob"), new JSONArray());
        // A proxy's: the session stands, or nothing says otherwise.
        assertTrue(keepsTheToken(UNMARKED_401, ok("{\"user\":{\"id\":\"alice\"}}")));
        assertTrue(keepsTheToken(UNMARKED_401, UNMARKED_401));
        assertTrue(keepsTheToken(UNMARKED_401, ok("<html></html>")));
        assertTrue(keepsTheToken(UNMARKED_401));
        // The server's own, an older server's, or one that a proxy put its page over.
        assertFalse(keepsTheToken(OWN_401));
        assertFalse(keepsTheToken(UNMARKED_401, ok("null")));
    }
}
