package com.liberacast.cam;

import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;

/**
 * A Context that identifies itself as the "com.android.shell" package (uid 2000), which is what
 * the camera service expects for a process started by adb shell. Based on the system context.
 *
 * Same idea as scrcpy-server's FakeContext (Genymobile/scrcpy, Apache-2.0). See NOTICE.
 */
final class FakeContext extends ContextWrapper {
    static final String PACKAGE_NAME = "com.android.shell";
    static final int SHELL_UID = 2000;

    private static FakeContext instance;

    static synchronized FakeContext get() {
        if (instance == null) {
            instance = new FakeContext(Workarounds.systemContext());
        }
        return instance;
    }

    private FakeContext(Context base) {
        super(base);
    }

    @Override
    public String getPackageName() {
        return PACKAGE_NAME;
    }

    @Override
    public String getOpPackageName() {
        return PACKAGE_NAME;
    }

    @Override
    public AttributionSource getAttributionSource() {
        return new AttributionSource.Builder(SHELL_UID).setPackageName(PACKAGE_NAME).build();
    }

    @Override
    public int getDeviceId() {
        return 0; // Context.DEVICE_ID_DEFAULT (the physical device, not a virtual one)
    }

    @Override
    public Context getApplicationContext() {
        return this;
    }

    @Override
    public Context createPackageContext(String packageName, int flags) {
        return this;
    }
}
