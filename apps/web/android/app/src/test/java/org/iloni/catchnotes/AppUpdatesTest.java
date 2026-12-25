package org.iloni.catchnotes;

import static org.junit.Assert.*;

import android.content.pm.Signature;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class AppUpdatesTest {

    @Test
    public void takesNoAnswerAboutTheSignerForARefusal() {
        Signature[] ours = {new Signature("30")};
        assertTrue(AppUpdatesPlugin.sameSigner(ours, new Signature[] {new Signature("30")}));
        assertFalse(AppUpdatesPlugin.sameSigner(ours, new Signature[] {new Signature("31")}));
        assertFalse(AppUpdatesPlugin.sameSigner(ours, null));
        assertFalse(AppUpdatesPlugin.sameSigner(null, null));
        assertFalse(AppUpdatesPlugin.sameSigner(new Signature[0], new Signature[0]));
    }
}
