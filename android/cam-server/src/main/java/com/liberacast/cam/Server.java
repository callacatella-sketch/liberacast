package com.liberacast.cam;

import android.hardware.camera2.CameraManager;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Looper;
import android.os.Process;
import android.system.Os;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.EOFException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * LiberaCast Cam native USB server. Started by the PC with:
 *
 * <pre>
 * adb shell CLASSPATH=/data/local/tmp/liberacast-cam.jar app_process / com.liberacast.cam.Server [options]
 * </pre>
 *
 * Options: {@code socket=NAME} (abstract socket name, default liberacast-cam),
 * {@code timeout=MS} (accept timeout, default 15000), {@code debug}, {@code list} (print the
 * hello JSON to stdout and exit).
 *
 * Prints {@code LIBERACAST_CAM_READY <socket>} on stdout once listening.
 */
public final class Server {
    static final int PROTOCOL_VERSION = 1;
    static final String DEFAULT_SOCKET = "liberacast-cam";
    static final String READY_LINE = "LIBERACAST_CAM_READY";

    private final CameraManager manager;
    private final LocalServerSocket serverSocket;
    private final Options options;
    private final ExecutorService control = Executors.newSingleThreadExecutor(named("control", false));
    private final ScheduledExecutorService statusTimer = Executors.newSingleThreadScheduledExecutor(named("status", true));
    private final AtomicBoolean shuttingDown = new AtomicBoolean();
    private volatile boolean connected;
    private volatile Connection conn;
    private volatile CameraStreamer streamer;

    private Server(CameraManager manager, LocalServerSocket serverSocket, Options options) {
        this.manager = manager;
        this.serverSocket = serverSocket;
        this.options = options;
    }

    public static void main(String[] args) {
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread t, Throwable e) {
                Ln.e("uncaught exception on thread " + t.getName(), e);
                System.exit(2);
            }
        });
        try {
            run(Options.parse(args));
        } catch (Throwable t) {
            Ln.e("fatal error", t);
            System.exit(1);
        }
    }

    private static void run(Options options) throws Exception {
        Ln.debug = options.debug;
        if (Process.myUid() == 0) {
            try {
                Os.setuid(FakeContext.SHELL_UID);
            } catch (Exception e) {
                Ln.w("could not drop root privileges", e);
            }
        }
        Workarounds.prepareMainLooper();
        Workarounds.apply();
        CameraManager manager = Cameras.createManager();

        if (options.list) {
            System.out.println(Cameras.hello(manager).toString(2));
            System.out.flush();
            System.exit(0);
            return;
        }

        LocalServerSocket serverSocket;
        try {
            serverSocket = new LocalServerSocket(options.socket);
        } catch (IOException e) {
            System.out.println("LIBERACAST_CAM_ERROR cannot listen on @" + options.socket
                    + " (another instance running?): " + e.getMessage());
            System.out.flush();
            System.exit(3);
            return;
        }
        new Server(manager, serverSocket, options).serve();
        Looper.loop(); // keep a looping main thread for framework code that posts to it
    }

    private void serve() {
        Thread watchdog = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Thread.sleep(options.timeoutMs);
                } catch (InterruptedException e) {
                    return;
                }
                if (!connected) {
                    Ln.i("no client connected within " + options.timeoutMs + " ms, exiting");
                    System.exit(0);
                }
            }
        }, "accept-timeout");
        watchdog.setDaemon(true);
        watchdog.start();

        Thread client = new Thread(new Runnable() {
            @Override
            public void run() {
                clientLoop();
            }
        }, "client");
        client.start();

        System.out.println(READY_LINE + " " + options.socket);
        System.out.flush();
    }

    private void clientLoop() {
        LocalSocket socket;
        try {
            socket = serverSocket.accept();
        } catch (IOException e) {
            Ln.e("accept failed", e);
            System.exit(1);
            return;
        }
        connected = true;
        try {
            serverSocket.close(); // one client per process
        } catch (IOException ignored) {
            // ignore
        }
        Ln.i("client connected");
        try {
            conn = new Connection(socket, new Connection.CloseListener() {
                @Override
                public void onClosed(String reason) {
                    shutdown(reason);
                }
            });
        } catch (IOException e) {
            Ln.e("cannot set up the connection", e);
            System.exit(1);
            return;
        }
        streamer = new CameraStreamer(manager, conn, control);
        try {
            conn.sendJson(Cameras.hello(manager));
        } catch (JSONException e) {
            sendError("cannot build hello: " + e.getMessage());
        }
        statusTimer.scheduleAtFixedRate(new Runnable() {
            @Override
            public void run() {
                CameraStreamer s = streamer;
                if (s != null && s.isRunning()) {
                    try {
                        conn.sendJson(s.status());
                    } catch (RuntimeException e) {
                        Ln.w("status failed", e);
                    }
                }
            }
        }, 1000, 1000, TimeUnit.MILLISECONDS);

        try {
            while (true) {
                Connection.Message m = conn.read();
                if (m.type != Connection.TYPE_JSON) {
                    Ln.w("ignoring message of type " + m.type);
                    continue;
                }
                JSONObject cmd;
                try {
                    cmd = new JSONObject(new String(m.payload, StandardCharsets.UTF_8));
                } catch (JSONException e) {
                    sendError("invalid JSON: " + e.getMessage());
                    continue;
                }
                handle(cmd);
            }
        } catch (EOFException e) {
            shutdown("client disconnected");
        } catch (IOException e) {
            shutdown("read failed: " + e.getMessage());
        }
    }

    private void handle(final JSONObject cmd) {
        final String name = cmd.optString("cmd", "");
        Ln.d("command " + cmd);
        switch (name) {
            case "start": {
                final String camera = cmd.optString("camera", "0");
                final int w = cmd.optInt("w", 1920);
                final int h = cmd.optInt("h", 1080);
                final int fps = cmd.optInt("fps", 30);
                final int bitrate = cmd.optInt("bitrate", 10_000_000);
                final String bitrateMode = cmd.optString("bitrateMode", "cbr");
                if (w <= 0 || h <= 0 || fps <= 0 || bitrate <= 0) {
                    sendError("invalid start parameters");
                    return;
                }
                post(new Runnable() {
                    @Override
                    public void run() {
                        streamer.start(camera, w, h, fps, bitrate, bitrateMode);
                    }
                });
                break;
            }
            case "stop":
                post(new Runnable() {
                    @Override
                    public void run() {
                        streamer.stop();
                    }
                });
                break;
            case "keyframe":
                post(new Runnable() {
                    @Override
                    public void run() {
                        streamer.requestKeyframe();
                    }
                });
                break;
            case "torch": {
                final boolean on = cmd.optBoolean("on", false);
                post(new Runnable() {
                    @Override
                    public void run() {
                        streamer.setTorch(on);
                    }
                });
                break;
            }
            case "ev": {
                final double value = cmd.optDouble("value", 0);
                post(new Runnable() {
                    @Override
                    public void run() {
                        streamer.setEv(Double.isNaN(value) ? 0 : value);
                    }
                });
                break;
            }
            case "zoom": {
                final double ratio = cmd.optDouble("ratio", 1);
                post(new Runnable() {
                    @Override
                    public void run() {
                        streamer.setZoom(Double.isNaN(ratio) ? 1 : ratio);
                    }
                });
                break;
            }
            case "ping":
                try {
                    conn.sendJson(new JSONObject().put("type", "pong").put("t", cmd.opt("t")));
                } catch (JSONException e) {
                    // ignore
                }
                break;
            default:
                sendError("unknown command: " + name);
        }
    }

    private void post(final Runnable r) {
        control.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    r.run();
                } catch (Throwable t) {
                    Ln.e("command failed", t);
                    sendError("command failed: " + t);
                }
            }
        });
    }

    private void sendError(String message) {
        Connection c = conn;
        if (c != null) {
            try {
                c.sendJson(new JSONObject().put("type", "error").put("message", message).put("fatal", false));
            } catch (JSONException e) {
                // ignore
            }
        }
    }

    private void shutdown(String reason) {
        if (!shuttingDown.compareAndSet(false, true)) {
            return;
        }
        Ln.i("shutting down: " + reason);
        statusTimer.shutdownNow();
        final CameraStreamer s = streamer;
        if (s != null) {
            Future<?> f = control.submit(new Runnable() {
                @Override
                public void run() {
                    s.releaseAll();
                }
            });
            try {
                f.get(4, TimeUnit.SECONDS);
            } catch (Exception e) {
                Ln.w("release did not complete cleanly: " + e);
            }
        }
        Connection c = conn;
        if (c != null) {
            c.close(reason);
        }
        System.exit(0);
    }

    private static ThreadFactory named(final String name, final boolean daemon) {
        return new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, name);
                t.setDaemon(daemon);
                return t;
            }
        };
    }

    static final class Options {
        String socket = DEFAULT_SOCKET;
        long timeoutMs = 15000;
        boolean debug;
        boolean list;

        static Options parse(String[] args) {
            Options o = new Options();
            for (String a : args) {
                if (a.equals("list")) {
                    o.list = true;
                } else if (a.equals("debug") || a.equals("-v")) {
                    o.debug = true;
                } else if (a.startsWith("socket=")) {
                    o.socket = a.substring(7);
                } else if (a.startsWith("timeout=")) {
                    o.timeoutMs = Long.parseLong(a.substring(8));
                } else {
                    Ln.w("ignoring unknown argument " + a);
                }
            }
            return o;
        }
    }
}
