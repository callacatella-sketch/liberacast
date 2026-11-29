package com.liberacast.cam;

import android.util.Log;

/** Minimal logger: everything goes to stderr (visible through adb shell) and to logcat. */
final class Ln {
    private static final String TAG = "LiberaCastCam";
    static volatile boolean debug = false;

    private Ln() {
    }

    static void d(String msg) {
        if (debug) {
            System.err.println("D/" + TAG + ": " + msg);
            Log.d(TAG, msg);
        }
    }

    static void i(String msg) {
        System.err.println("I/" + TAG + ": " + msg);
        Log.i(TAG, msg);
    }

    static void w(String msg) {
        System.err.println("W/" + TAG + ": " + msg);
        Log.w(TAG, msg);
    }

    static void w(String msg, Throwable t) {
        System.err.println("W/" + TAG + ": " + msg + ": " + t);
        Log.w(TAG, msg, t);
    }

    static void e(String msg, Throwable t) {
        System.err.println("E/" + TAG + ": " + msg);
        if (t != null) {
            t.printStackTrace();
        }
        Log.e(TAG, msg, t);
    }
}
