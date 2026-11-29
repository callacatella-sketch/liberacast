package com.liberacast.cam;

import android.app.Application;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.pm.ApplicationInfo;
import android.os.Looper;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;

/**
 * Makes the framework usable from a bare app_process (no APK, no Application, no ActivityThread).
 *
 * The technique (a hand-made ActivityThread, a system Context, a fake bound application and a
 * ConfigurationController for Samsung builds) follows the approach used by scrcpy-server
 * (Genymobile/scrcpy, Apache-2.0). See NOTICE.
 */
final class Workarounds {
    private static Class<?> activityThreadClass;
    private static Object activityThread;
    private static Context systemContext;
    private static boolean applied;

    private Workarounds() {
    }

    /** Some framework classes create Handlers on construction and need a (main) Looper. */
    static void prepareMainLooper() {
        if (Looper.getMainLooper() == null) {
            Looper.prepareMainLooper();
        }
    }

    static synchronized void apply() {
        if (applied) {
            return;
        }
        applied = true;
        try {
            activityThreadClass = Class.forName("android.app.ActivityThread");
            Constructor<?> ctor = activityThreadClass.getDeclaredConstructor();
            ctor.setAccessible(true);
            activityThread = ctor.newInstance();

            Field current = activityThreadClass.getDeclaredField("sCurrentActivityThread");
            current.setAccessible(true);
            current.set(null, activityThread);

            Field systemThread = activityThreadClass.getDeclaredField("mSystemThread");
            systemThread.setAccessible(true);
            systemThread.setBoolean(activityThread, true);
        } catch (Throwable t) {
            Ln.w("could not create an ActivityThread", t);
            return;
        }
        // Samsung builds call ActivityThread.currentActivityThread().getConfiguration() from
        // framework code (DisplayManagerGlobal), which needs a non-null ConfigurationController.
        // Must happen before the system context is created.
        installConfigurationController();
        installBoundApplication();
        installInitialApplication();
    }

    private static void installConfigurationController() {
        try {
            Class<?> controllerClass = Class.forName("android.app.ConfigurationController");
            Class<?> internalClass = Class.forName("android.app.ActivityThreadInternal");
            Constructor<?> ctor = controllerClass.getDeclaredConstructor(internalClass);
            ctor.setAccessible(true);
            Object controller = ctor.newInstance(activityThread);
            Field field = activityThreadClass.getDeclaredField("mConfigurationController");
            field.setAccessible(true);
            field.set(activityThread, controller);
        } catch (Throwable t) {
            Ln.d("no ConfigurationController workaround: " + t);
        }
    }

    private static void installBoundApplication() {
        try {
            Class<?> bindDataClass = Class.forName("android.app.ActivityThread$AppBindData");
            Constructor<?> ctor = bindDataClass.getDeclaredConstructor();
            ctor.setAccessible(true);
            Object bindData = ctor.newInstance();

            ApplicationInfo appInfo = new ApplicationInfo();
            appInfo.packageName = FakeContext.PACKAGE_NAME;
            Field appInfoField = bindDataClass.getDeclaredField("appInfo");
            appInfoField.setAccessible(true);
            appInfoField.set(bindData, appInfo);

            Field bound = activityThreadClass.getDeclaredField("mBoundApplication");
            bound.setAccessible(true);
            bound.set(activityThread, bindData);
        } catch (Throwable t) {
            Ln.d("no AppBindData workaround: " + t);
        }
    }

    private static void installInitialApplication() {
        try {
            Application app = new Application();
            Field base = ContextWrapper.class.getDeclaredField("mBase");
            base.setAccessible(true);
            base.set(app, FakeContext.get());
            Field initial = activityThreadClass.getDeclaredField("mInitialApplication");
            initial.setAccessible(true);
            initial.set(activityThread, app);
        } catch (Throwable t) {
            Ln.d("no initial Application workaround: " + t);
        }
    }

    static synchronized Context systemContext() {
        if (systemContext == null && activityThread != null) {
            try {
                Method m = activityThreadClass.getDeclaredMethod("getSystemContext");
                systemContext = (Context) m.invoke(activityThread);
            } catch (Throwable t) {
                Ln.w("could not get the system context", t);
            }
        }
        return systemContext;
    }
}
