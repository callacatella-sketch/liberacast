package com.liberacast.cam;

import android.graphics.Rect;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraConstrainedHighSpeedCaptureSession;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureFailure;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.OutputConfiguration;
import android.hardware.camera2.params.SessionConfiguration;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Range;
import android.util.Rational;
import android.view.Surface;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Camera2 capture into the encoder input surface.
 *
 * Threading: every public method runs on the single "control" thread (it may block waiting for
 * camera callbacks); camera callbacks run on the "camera" HandlerThread and only update counters
 * or post work back to the control thread; encoder output is drained on the encoder thread and
 * handed to the Connection queue (never blocks).
 */
final class CameraStreamer implements VideoEncoder.Sink {
    private final CameraManager manager;
    private final Connection conn;
    private final ExecutorService control;
    private final HandlerThread cameraThread;
    private final Handler cameraHandler;
    private final Executor cameraExecutor;

    // pipeline state (control thread only)
    private CameraDevice device;
    private String deviceId;
    private CountDownLatch deviceClosed;
    private CameraCaptureSession session;
    private CountDownLatch sessionClosed;
    private VideoEncoder encoder;
    private CaptureRequest.Builder builder;
    private Cameras.Plan plan;
    private CameraCharacteristics chars;

    // user controls (persist across restarts within a connection)
    private volatile boolean torch;
    private double evRequested;
    private float zoomRequested = 1f;
    private volatile double evApplied;
    private volatile float zoomApplied = 1f;

    // stats
    private volatile boolean running;
    private volatile int bitrate;
    private final AtomicLong framesOut = new AtomicLong();
    private final AtomicLong bytesOut = new AtomicLong();
    private final AtomicLong captureResults = new AtomicLong();
    private final AtomicLong captureFailures = new AtomicLong();
    private volatile long lastFrameNumber = -1;
    private long statLastFrameNumber = -1;
    private final AtomicLong buffersLost = new AtomicLong();
    private volatile Integer resFlashState;
    private volatile Integer resFlashMode;
    private volatile Long resExposureNs;
    private volatile Integer resIso;
    private volatile Long resFrameDurationNs;
    private long statLastNs;
    private long statLastFrames;
    private long statLastBytes;
    private long statLastCaptures;

    CameraStreamer(CameraManager manager, Connection conn, ExecutorService control) {
        this.manager = manager;
        this.conn = conn;
        this.control = control;
        cameraThread = new HandlerThread("camera");
        cameraThread.start();
        cameraHandler = new Handler(cameraThread.getLooper());
        cameraExecutor = new Executor() {
            @Override
            public void execute(Runnable r) {
                cameraHandler.post(r);
            }
        };
    }

    boolean isRunning() {
        return running;
    }

    // ---- commands (control thread) -----------------------------------------------------------

    void start(String id, int w, int h, int fps, int bitrateBps, String bitrateMode) {
        long t0 = System.nanoTime();
        stopPipeline(false);
        CameraCharacteristics ch;
        try {
            ch = manager.getCameraCharacteristics(id);
        } catch (IllegalArgumentException | CameraAccessException e) {
            fatal("unknown or unavailable camera " + id + ": " + e.getMessage());
            return;
        }
        if (deviceId != null && !deviceId.equals(id)) {
            closeDevice();
        }
        Cameras.Plan p;
        try {
            p = Cameras.plan(id, ch, w, h, fps, bitrateBps, true);
        } catch (RuntimeException e) {
            fatal(e.getMessage());
            return;
        }
        p.bitrateMode = bitrateMode;
        for (String note : p.notes) {
            error(note);
        }
        try {
            startPipeline(ch, p, t0);
        } catch (Exception e) {
            if (!p.highSpeed) {
                fail("cannot start camera " + id, e);
                return;
            }
            error("high-speed session failed on camera " + id + " (" + describe(e)
                    + "), falling back to a normal session");
            stopPipeline(false);
            try {
                Cameras.Plan fallback = Cameras.plan(id, ch, w, h, fps, bitrateBps, false);
                fallback.bitrateMode = bitrateMode;
                startPipeline(ch, fallback, t0);
            } catch (Exception e2) {
                fail("cannot start camera " + id, e2);
            }
        }
    }

    void stop() {
        stopPipeline(true);
        send(new JSONObjectBuilder().put("type", "stopped").build());
    }

    void requestKeyframe() {
        if (encoder != null) {
            encoder.requestKeyframe();
        }
    }

    void setTorch(boolean on) {
        if (on && chars != null && !Cameras.hasFlash(chars)) {
            torch = false;
            error("camera " + plan.cameraId + " has no flash unit");
            return;
        }
        torch = on;
        resubmit();
    }

    void setEv(double value) {
        evRequested = value;
        resubmit();
    }

    void setZoom(double ratio) {
        zoomRequested = (float) ratio;
        resubmit();
    }

    /** Releases everything (client gone). */
    void releaseAll() {
        stopPipeline(true);
        cameraThread.quitSafely();
    }

    // ---- pipeline ---------------------------------------------------------------------------

    private void startPipeline(CameraCharacteristics ch, Cameras.Plan p, long t0) throws Exception {
        plan = p;
        chars = ch;
        if (!Cameras.hasFlash(ch)) {
            torch = false;
        }
        bitrate = p.bitrate;
        conn.setVideoQueueBudget(p.bitrate);
        Ln.i("starting camera " + p.cameraId + " " + p.width + "x" + p.height + " range " + p.fpsRange
                + " out " + p.outFps + " fps" + (p.highSpeed ? " (high speed)" : ""));

        encoder = VideoEncoder.create(p.width, p.height, p.outFps, p.maxFpsToEncoder, p.bitrate, p.bitrateMode, this);
        encoder.start();

        if (device == null) {
            device = openCamera(p.cameraId);
            deviceId = p.cameraId;
        }

        builder = device.createCaptureRequest(CameraDevice.TEMPLATE_RECORD);
        applyControls(builder);
        CaptureRequest sessionParams = builder.build();
        builder.addTarget(encoder.surface());

        session = createSession(device, encoder.surface(), p.highSpeed, sessionParams);
        resetStats();
        submit();
        running = true;

        JSONObject o = new JSONObjectBuilder()
                .put("type", "started")
                .put("camera", p.cameraId)
                .put("facing", p.facing)
                .put("w", p.width)
                .put("h", p.height)
                .put("fps", p.outFps)
                .put("highSpeed", p.highSpeed)
                .put("sensorOrientation", p.sensorOrientation)
                .put("fpsRange", new JSONArray().put(p.fpsRange.getLower()).put(p.fpsRange.getUpper()))
                .put("captureFps", p.fpsRange.getUpper())
                .put("bitrate", p.bitrate)
                .put("bitrateMode", encoder.bitrateMode)
                .put("encoder", encoder.name)
                .put("torch", torch)
                .put("startMs", (System.nanoTime() - t0) / 1_000_000)
                .build();
        send(o);
    }

    private void stopPipeline(boolean closeCamera) {
        running = false;
        if (session != null) {
            try {
                session.stopRepeating();
            } catch (CameraAccessException | IllegalStateException e) {
                Ln.d("stopRepeating: " + e);
            }
            session.close();
            await(sessionClosed, 1000);
            session = null;
        }
        if (encoder != null) {
            encoder.release();
            encoder = null;
        }
        builder = null;
        if (closeCamera) {
            closeDevice();
        }
    }

    private void closeDevice() {
        if (device != null) {
            device.close();
            await(deviceClosed, 1500);
            device = null;
            deviceId = null;
        }
    }

    private void fail(String what, Exception e) {
        Ln.w(what, e);
        stopPipeline(true);
        fatal(what + ": " + describe(e));
    }

    private static String describe(Throwable e) {
        if (e instanceof ExecutionException && e.getCause() != null) {
            e = e.getCause();
        }
        if (e instanceof TimeoutException) {
            return "timeout";
        }
        String m = e.getMessage();
        return e.getClass().getSimpleName() + (m != null ? ": " + m : "");
    }

    private static void await(CountDownLatch latch, long ms) {
        if (latch == null) {
            return;
        }
        try {
            latch.await(ms, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private CameraDevice openCamera(final String id) throws Exception {
        final CompletableFuture<CameraDevice> future = new CompletableFuture<>();
        final CountDownLatch closed = new CountDownLatch(1);
        deviceClosed = closed;
        manager.openCamera(id, new CameraDevice.StateCallback() {
            @Override
            public void onOpened(CameraDevice camera) {
                Ln.i("camera " + id + " opened");
                if (!future.complete(camera)) {
                    camera.close();
                }
            }

            @Override
            public void onDisconnected(CameraDevice camera) {
                Ln.w("camera " + id + " disconnected");
                if (!future.completeExceptionally(new IOException("camera " + id
                        + " disconnected (in use by another app?)"))) {
                    onCameraLost(camera, "disconnected (taken by another app?)");
                } else {
                    camera.close();
                }
            }

            @Override
            public void onError(CameraDevice camera, int error) {
                String msg = cameraErrorName(error);
                Ln.w("camera " + id + " error " + msg);
                if (!future.completeExceptionally(new IOException("camera " + id + " error: " + msg))) {
                    onCameraLost(camera, "error: " + msg);
                } else {
                    camera.close();
                }
            }

            @Override
            public void onClosed(CameraDevice camera) {
                closed.countDown();
            }
        }, cameraHandler);
        try {
            return future.get(6, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            Throwable c = e.getCause();
            throw c instanceof Exception ? (Exception) c : e;
        }
    }

    static String cameraErrorName(int error) {
        switch (error) {
            case CameraDevice.StateCallback.ERROR_CAMERA_IN_USE:
                return "camera in use";
            case CameraDevice.StateCallback.ERROR_MAX_CAMERAS_IN_USE:
                return "too many cameras in use";
            case CameraDevice.StateCallback.ERROR_CAMERA_DISABLED:
                return "camera disabled by policy";
            case CameraDevice.StateCallback.ERROR_CAMERA_DEVICE:
                return "fatal camera device error";
            case CameraDevice.StateCallback.ERROR_CAMERA_SERVICE:
                return "fatal camera service error";
            default:
                return "error " + error;
        }
    }

    /** Camera callback thread: the open device was lost (evicted, error). */
    private void onCameraLost(final CameraDevice camera, final String why) {
        control.execute(new Runnable() {
            @Override
            public void run() {
                if (camera != device) {
                    camera.close();
                    return;
                }
                boolean wasRunning = running;
                String id = deviceId;
                stopPipeline(false);
                camera.close();
                device = null;
                deviceId = null;
                fatal("camera " + id + " " + why);
                if (wasRunning) {
                    send(new JSONObjectBuilder().put("type", "stopped").put("reason", "camera-lost").build());
                }
            }
        });
    }

    private CameraCaptureSession createSession(CameraDevice camera, Surface surface, boolean highSpeed,
            CaptureRequest sessionParams) throws Exception {
        final CompletableFuture<CameraCaptureSession> future = new CompletableFuture<>();
        final CountDownLatch closed = new CountDownLatch(1);
        sessionClosed = closed;
        List<OutputConfiguration> outputs = Collections.singletonList(new OutputConfiguration(surface));
        SessionConfiguration config = new SessionConfiguration(
                highSpeed ? SessionConfiguration.SESSION_HIGH_SPEED : SessionConfiguration.SESSION_REGULAR,
                outputs, cameraExecutor, new CameraCaptureSession.StateCallback() {
                    @Override
                    public void onConfigured(CameraCaptureSession s) {
                        future.complete(s);
                    }

                    @Override
                    public void onConfigureFailed(CameraCaptureSession s) {
                        future.completeExceptionally(new IOException("session configuration failed"));
                    }

                    @Override
                    public void onClosed(CameraCaptureSession s) {
                        closed.countDown();
                    }
                });
        config.setSessionParameters(sessionParams);
        camera.createCaptureSession(config);
        try {
            return future.get(5, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            Throwable c = e.getCause();
            throw c instanceof Exception ? (Exception) c : e;
        }
    }

    private void submit() throws CameraAccessException {
        CaptureRequest request = builder.build();
        if (plan.highSpeed) {
            CameraConstrainedHighSpeedCaptureSession hs = (CameraConstrainedHighSpeedCaptureSession) session;
            List<CaptureRequest> burst = hs.createHighSpeedRequestList(request);
            hs.setRepeatingBurst(burst, captureCallback, cameraHandler);
        } else {
            session.setRepeatingRequest(request, captureCallback, cameraHandler);
        }
    }

    private void resubmit() {
        if (!running || builder == null || session == null) {
            return;
        }
        applyControls(builder);
        try {
            submit();
        } catch (CameraAccessException | RuntimeException e) {
            error("cannot apply camera controls: " + describe(e));
        }
    }

    private void applyControls(CaptureRequest.Builder b) {
        b.set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO);
        b.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON);
        b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, plan.fpsRange);
        int[] afModes = chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
        if (contains(afModes, CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO)) {
            b.set(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
        }
        if (Cameras.hasFlash(chars)) {
            b.set(CaptureRequest.FLASH_MODE, torch ? CameraMetadata.FLASH_MODE_TORCH : CameraMetadata.FLASH_MODE_OFF);
        }

        Range<Integer> evRange = chars.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
        Rational step = chars.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP);
        if (evRange != null && step != null && step.getNumerator() != 0) {
            int steps = (int) Math.round(evRequested / step.doubleValue());
            steps = Math.max(evRange.getLower(), Math.min(evRange.getUpper(), steps));
            b.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, steps);
            evApplied = steps * step.doubleValue();
        }

        Range<Float> zr = Cameras.zoomRange(chars);
        if (zr != null) {
            float z = Math.max(zr.getLower(), Math.min(zr.getUpper(), zoomRequested));
            b.set(CaptureRequest.CONTROL_ZOOM_RATIO, z);
            zoomApplied = z;
        } else {
            Float maxDigital = chars.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
            Rect active = chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
            if (maxDigital != null && active != null) {
                float z = Math.max(1f, Math.min(maxDigital, zoomRequested));
                int cw = Math.round(active.width() / z);
                int chh = Math.round(active.height() / z);
                int left = (active.width() - cw) / 2;
                int top = (active.height() - chh) / 2;
                b.set(CaptureRequest.SCALER_CROP_REGION, new Rect(left, top, left + cw, top + chh));
                zoomApplied = z;
            }
        }
    }

    private static boolean contains(int[] arr, int v) {
        if (arr != null) {
            for (int x : arr) {
                if (x == v) {
                    return true;
                }
            }
        }
        return false;
    }

    private final CameraCaptureSession.CaptureCallback captureCallback = new CameraCaptureSession.CaptureCallback() {
        @Override
        public void onCaptureCompleted(CameraCaptureSession s, CaptureRequest request, TotalCaptureResult result) {
            long n = captureResults.incrementAndGet();
            long fn = result.getFrameNumber();
            if (fn > lastFrameNumber) {
                lastFrameNumber = fn;
            }
            if ((n & 7) == 1) {
                resFlashState = result.get(CaptureResult.FLASH_STATE);
                resFlashMode = result.get(CaptureResult.FLASH_MODE);
                resExposureNs = result.get(CaptureResult.SENSOR_EXPOSURE_TIME);
                resIso = result.get(CaptureResult.SENSOR_SENSITIVITY);
                resFrameDurationNs = result.get(CaptureResult.SENSOR_FRAME_DURATION);
            }
        }

        @Override
        public void onCaptureStarted(CameraCaptureSession s, CaptureRequest request, long timestamp, long frameNumber) {
            if (frameNumber > lastFrameNumber) {
                lastFrameNumber = frameNumber;
            }
        }

        @Override
        public void onCaptureFailed(CameraCaptureSession s, CaptureRequest request, CaptureFailure failure) {
            captureFailures.incrementAndGet();
        }

        @Override
        public void onCaptureBufferLost(CameraCaptureSession s, CaptureRequest request, Surface target, long frameNumber) {
            buffersLost.incrementAndGet();
        }
    };

    // ---- encoder sink (encoder thread) ------------------------------------------------------

    @Override
    public void onConfig(byte[] annexB) {
        conn.sendConfig(annexB);
    }

    @Override
    public boolean onPacket(long ptsUs, boolean keyframe, ByteBuffer data) {
        int size = data.remaining();
        boolean ok = conn.sendVideo(ptsUs, keyframe, data);
        if (ok) {
            framesOut.incrementAndGet();
            bytesOut.addAndGet(size);
        }
        return ok;
    }

    @Override
    public void onEncoderError(final String message) {
        control.execute(new Runnable() {
            @Override
            public void run() {
                boolean wasRunning = running;
                stopPipeline(false);
                fatal(message);
                if (wasRunning) {
                    send(new JSONObjectBuilder().put("type", "stopped").put("reason", "encoder-error").build());
                }
            }
        });
    }

    // ---- status ------------------------------------------------------------------------------

    private synchronized void resetStats() {
        statLastNs = System.nanoTime();
        statLastFrames = framesOut.get();
        statLastBytes = bytesOut.get();
        statLastCaptures = captureResults.get();
        statLastFrameNumber = -1;
        lastFrameNumber = -1;
        resFlashState = null;
        resFlashMode = null;
        resExposureNs = null;
        resIso = null;
        resFrameDurationNs = null;
    }

    /** Called about once per second from the status thread. */
    synchronized JSONObject status() {
        long now = System.nanoTime();
        double dt = (now - statLastNs) / 1e9;
        if (dt <= 0) {
            dt = 1;
        }
        long f = framesOut.get();
        long b = bytesOut.get();
        long c = captureResults.get();
        double fpsOut = (f - statLastFrames) / dt;
        // High-speed sessions on some HALs (e.g. Samsung, batch size 2) report one shutter/result per
        // batch, so count frames by frame number rather than by callbacks.
        long fnNow = lastFrameNumber;
        double fpsCamera = statLastFrameNumber >= 0 && fnNow >= statLastFrameNumber
                ? (fnNow - statLastFrameNumber) / dt
                : (c - statLastCaptures) / dt;
        double fpsCallbacks = (c - statLastCaptures) / dt;
        statLastFrameNumber = fnNow;
        long bitrateOut = Math.round((b - statLastBytes) * 8 / dt);
        statLastNs = now;
        statLastFrames = f;
        statLastBytes = b;
        statLastCaptures = c;

        JSONObjectBuilder o = new JSONObjectBuilder()
                .put("type", "status")
                .put("fpsOut", round1(fpsOut))
                .put("fpsCamera", c > 0 ? (Object) round1(fpsCamera) : JSONObject.NULL)
                .put("torch", torch)
                .put("bitrate", bitrate)
                .put("bitrateOut", bitrateOut)
                .put("dropped", conn.droppedFrames())
                .put("queuedBytes", conn.queuedBytes())
                .put("fpsResults", round1(fpsCallbacks))
                .put("captureFailures", captureFailures.get())
                .put("buffersLost", buffersLost.get())
                .put("ev", Cameras.round2(evApplied))
                .put("zoom", Cameras.round2(zoomApplied));
        Integer fs = resFlashState;
        if (fs != null) {
            o.put("torchState", flashStateName(fs));
        }
        Integer fm = resFlashMode;
        if (fm != null) {
            o.put("flashModeResult", fm == CameraMetadata.FLASH_MODE_TORCH ? "torch"
                    : fm == CameraMetadata.FLASH_MODE_SINGLE ? "single" : "off");
        }
        Long exp = resExposureNs;
        if (exp != null) {
            o.put("exposureMs", round1(exp / 1e6));
        }
        Integer iso = resIso;
        if (iso != null) {
            o.put("iso", iso);
        }
        Long fd = resFrameDurationNs;
        if (fd != null && fd > 0) {
            o.put("frameDurationMs", round1(fd / 1e6));
        }
        return o.build();
    }

    static String flashStateName(int s) {
        switch (s) {
            case CameraMetadata.FLASH_STATE_UNAVAILABLE:
                return "unavailable";
            case CameraMetadata.FLASH_STATE_CHARGING:
                return "charging";
            case CameraMetadata.FLASH_STATE_READY:
                return "ready";
            case CameraMetadata.FLASH_STATE_FIRED:
                return "fired";
            case CameraMetadata.FLASH_STATE_PARTIAL:
                return "partial";
            default:
                return String.valueOf(s);
        }
    }

    static double round1(double v) {
        return Math.round(v * 10) / 10.0;
    }

    // ---- helpers ------------------------------------------------------------------------------

    /** Non-fatal: capture continues (or a fallback is used). */
    private void error(String message) {
        Ln.w(message);
        send(new JSONObjectBuilder().put("type", "error").put("message", message).put("fatal", false).build());
    }

    /** Fatal for the current start: capture is not running after this. */
    private void fatal(String message) {
        Ln.w(message);
        send(new JSONObjectBuilder().put("type", "error").put("message", message).put("fatal", true).build());
    }

    private void send(JSONObject o) {
        conn.sendJson(o);
    }

    /** JSONObject with unchecked put (keys are never null here). */
    static final class JSONObjectBuilder {
        private final JSONObject o = new JSONObject();

        JSONObjectBuilder put(String k, Object v) {
            try {
                o.put(k, v);
            } catch (JSONException e) {
                throw new IllegalArgumentException(e);
            }
            return this;
        }

        JSONObjectBuilder put(String k, double v) {
            try {
                o.put(k, v);
            } catch (JSONException e) {
                throw new IllegalArgumentException(e);
            }
            return this;
        }

        JSONObjectBuilder put(String k, long v) {
            try {
                o.put(k, v);
            } catch (JSONException e) {
                throw new IllegalArgumentException(e);
            }
            return this;
        }

        JSONObjectBuilder put(String k, int v) {
            try {
                o.put(k, v);
            } catch (JSONException e) {
                throw new IllegalArgumentException(e);
            }
            return this;
        }

        JSONObjectBuilder put(String k, boolean v) {
            try {
                o.put(k, v);
            } catch (JSONException e) {
                throw new IllegalArgumentException(e);
            }
            return this;
        }

        JSONObject build() {
            return o;
        }
    }
}
