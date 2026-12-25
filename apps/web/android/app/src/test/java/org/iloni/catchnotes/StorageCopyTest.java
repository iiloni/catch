package org.iloni.catchnotes;

import static org.junit.Assert.*;

import android.content.Context;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class StorageCopyTest {

    @Test
    public void keepsTheLastCopyOfEachOrigin() {
        Context context = RuntimeEnvironment.getApplication();
        StorageCopyPlugin.Copy copy = new StorageCopyPlugin.Copy(context);
        assertNull(copy.read("https://localhost"));
        assertTrue(copy.write("https://localhost", "{\"mark\":1}"));
        assertTrue(copy.write("https://localhost", "{\"mark\":2}"));
        assertTrue(copy.write("http://localhost:13000", "{}"));
        // As the next process finds them.
        StorageCopyPlugin.Copy again = new StorageCopyPlugin.Copy(context);
        assertEquals("{\"mark\":2}", again.read("https://localhost"));
        assertEquals("{}", again.read("http://localhost:13000"));
    }
}
