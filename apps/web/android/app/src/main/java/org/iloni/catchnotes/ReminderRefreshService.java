package org.iloni.catchnotes;

import android.app.job.JobParameters;
import android.app.job.JobService;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Asks the server for the user's reminders now and then, so one set on another device rings
 * on a phone whose app has not been opened since. The server answers with the same alarms
 * the web app hands over when it runs (GET /api/reminders/alarms).
 */
public class ReminderRefreshService extends JobService {
    private static final int TIMEOUT_MS = 20_000;
    private static final String PROTOCOL_HEADER = "X-Catch-Protocol";

    @Override
    public boolean onStartJob(JobParameters parameters) {
        new Thread(() -> {
            refresh();
            jobFinished(parameters, false);
        }).start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters parameters) {
        // Nothing is half-written by stopping; the next period tries again.
        return false;
    }

    /** Each account signed in on the phone is asked for with its own token. */
    void refresh() {
        if (!ReminderAlarms.enabled(this)) return;
        JSONObject accounts = ReminderAlarms.accounts(this);
        for (java.util.Iterator<String> ids = accounts.keys(); ids.hasNext(); ) {
            String account = ids.next();
            JSONObject entry = accounts.optJSONObject(account);
            if (entry != null && !entry.optBoolean(ReminderAlarms.HELD)) refresh(account, entry);
        }
    }

    /** What the phone holds for the account now, which may have changed while a request was out. */
    private JSONObject current(String account) {
        return ReminderAlarms.accounts(this).optJSONObject(account);
    }

    private static String token(JSONObject entry) {
        return entry == null || entry.isNull("token") ? "" : entry.optString("token");
    }

    private static HttpURLConnection open(String address, JSONObject entry) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
        connection.setConnectTimeout(TIMEOUT_MS);
        connection.setReadTimeout(TIMEOUT_MS);
        connection.setRequestProperty("Authorization", "Bearer " + token(entry));
        connection.setRequestProperty(PROTOCOL_HEADER, entry.optString("protocol"));
        return connection;
    }

    private static String read(HttpURLConnection connection) throws Exception {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        try (InputStream stream = connection.getInputStream()) {
            byte[] buffer = new byte[8192];
            for (int read; (read = stream.read(buffer)) > 0; ) body.write(buffer, 0, read);
        }
        return new String(body.toByteArray(), StandardCharsets.UTF_8);
    }

    /**
     * Whether a 401 means that the session has ended. The server marks its own (ADR 0013). One
     * without the mark can be a proxy's or an older server's, so the server is asked: it answers
     * null for a session that has ended.
     */
    private static boolean hasEnded(String server, JSONObject entry, HttpURLConnection refused)
            throws Exception {
        if (refused.getHeaderField(PROTOCOL_HEADER) != null) return true;
        HttpURLConnection connection = open(server + "/api/auth/get-session", entry);
        try {
            return connection.getResponseCode() == 200 && read(connection).trim().equals("null");
        } finally {
            connection.disconnect();
        }
    }

    private void refresh(String account, JSONObject entry) {
        String server = entry.isNull("server") ? "" : entry.optString("server");
        String token = token(entry);
        if (server.isEmpty() || token.isEmpty()) return;
        // The app closed with changes it had not sent. The server's list is older than the
        // phone's until the app runs again and sends them, and must not replace it.
        if (entry.optBoolean("unsent")) return;
        HttpURLConnection connection = null;
        try {
            connection = open(server + "/api/reminders/alarms", entry);
            int status = connection.getResponseCode();
            if (status == 401 && hasEnded(server, entry, connection)) {
                // The session has ended. The token is of no more use, here or to anyone else.
                synchronized (ReminderAlarms.class) {
                    JSONObject accounts = ReminderAlarms.accounts(this);
                    JSONObject now = accounts.optJSONObject(account);
                    if (now != null && token.equals(token(now))) {
                        now.remove("token");
                        ReminderAlarms.saveAccounts(this, accounts);
                    }
                }
                ReminderAlarms.schedule(this);
                return;
            }
            // An older server, one being restored, a proxy's sign-in: what the phone has stands.
            if (status != 200) return;
            JSONObject answer = new JSONObject(read(connection));
            // The account may have been signed out of while the request was in the air, or the
            // web app may have handed over a newer list. Checked and stored as one step.
            synchronized (ReminderAlarms.class) {
                JSONObject now = current(account);
                if (now == null || !token.equals(token(now)) || now.optBoolean("unsent")) return;
                ReminderAlarms.store(this, account, answer.getJSONArray("alarms"));
            }
            ReminderAlarms.schedule(this);
        } catch (Exception offline) {
            // No network, or an answer that is not the server's. The next period tries again.
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}
