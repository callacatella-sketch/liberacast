package com.liberacast.cam;

import android.content.Context;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.MediaCodec;
import android.os.Build;
import android.util.Range;
import android.util.Rational;
import android.util.Size;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.lang.reflect.Constructor;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/** CameraManager creation, camera description (hello message) and session planning. */
final class Cameras {
    private Cameras() {
    }

    /** A CameraManager bound to our FakeContext (package com.android.shell). */
    static CameraManager createManager() throws ReflectiveOperationException {
        Context ctx = FakeContext.get();
        for (Constructor<?> c : CameraManager.class.getDeclaredConstructors()) {
            Class<?>[] p = c.getParameterTypes();
            if (p.length == 1 && p[0] == Context.class) {
                c.setAccessible(true);
                return (CameraManager) c.newInstance(ctx);
            }
        }
        throw new NoSuchMethodException("CameraManager(Context)");
    }

    static String facing(CameraCharacteristics ch) {
        Integer f = ch.get(CameraCharacteristics.LENS_FACING);
        if (f == null) {
            return "external";
        }
        switch (f) {
            case CameraMetadata.LENS_FACING_FRONT:
                return "front";
            case CameraMetadata.LENS_FACING_BACK:
                return "back";
            default:
                return "external";
        }
    }

    static int sensorOrientation(CameraCharacteristics ch) {
        Integer o = ch.get(CameraCharacteristics.SENSOR_ORIENTATION);
        return o == null ? 0 : o;
    }

    static boolean hasFlash(CameraCharacteristics ch) {
        Boolean b = ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
        return b != null && b;
    }

    static Range<Float> zoomRange(CameraCharacteristics ch) {
        return ch.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
    }

    static boolean hasCapability(CameraCharacteristics ch, int cap) {
        int[] caps = ch.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES);
        if (caps != null) {
            for (int c : caps) {
                if (c == cap) {
                    return true;
                }
            }
        }
        return false;
    }

    static JSONObject hello(CameraManager manager) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("type", "hello");
        o.put("version", Server.PROTOCOL_VERSION);
        o.put("model", Build.MODEL);
        o.put("manufacturer", Build.MANUFACTURER);
        o.put("sdk", Build.VERSION.SDK_INT);
        o.put("release", Build.VERSION.RELEASE);
        JSONArray cams = new JSONArray();
        try {
            for (String id : manager.getCameraIdList()) {
                try {
                    cams.put(describe(id, manager.getCameraCharacteristics(id)));
                } catch (Exception e) {
                    Ln.w("cannot describe camera " + id, e);
                }
            }
        } catch (Exception e) {
            Ln.w("cannot list cameras", e);
            o.put("cameraError", String.valueOf(e.getMessage()));
        }
        o.put("cameras", cams);
        try {
            o.put("encoders", VideoEncoder.listEncoders());
        } catch (Exception e) {
            Ln.w("cannot list encoders", e);
        }
        return o;
    }

    static JSONObject describe(String id, CameraCharacteristics ch) throws JSONException {
        JSONObject c = new JSONObject();
        c.put("id", id);
        c.put("facing", facing(ch));
        c.put("sensorOrientation", sensorOrientation(ch));
        c.put("torch", hasFlash(ch));

        JSONArray fps = new JSONArray();
        Range<Integer>[] ranges = ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
        if (ranges != null) {
            for (Range<Integer> r : ranges) {
                fps.put(new JSONArray().put(r.getLower()).put(r.getUpper()));
            }
        }
        c.put("fpsRanges", fps);

        JSONArray hs = new JSONArray();
        JSONArray sizes = new JSONArray();
        StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        if (map != null) {
            Size[] hsSizes = map.getHighSpeedVideoSizes();
            if (hsSizes != null) {
                for (Size s : sortedDesc(hsSizes)) {
                    for (Range<Integer> r : map.getHighSpeedVideoFpsRangesFor(s)) {
                        hs.put(new JSONObject().put("w", s.getWidth()).put("h", s.getHeight())
                                .put("fpsMin", r.getLower()).put("fpsMax", r.getUpper()));
                    }
                }
            }
            Size[] out = map.getOutputSizes(MediaCodec.class);
            if (out != null) {
                Size prev = null;
                for (Size s : sortedDesc(out)) {
                    if (!s.equals(prev)) {
                        sizes.put(new JSONArray().put(s.getWidth()).put(s.getHeight()));
                    }
                    prev = s;
                }
            }
        }
        c.put("highSpeed", hs);
        c.put("sizes", sizes);

        Range<Float> zoom = zoomRange(ch);
        if (zoom != null) {
            c.put("zoom", new JSONArray().put(round2(zoom.getLower())).put(round2(zoom.getUpper())));
        } else {
            Float maxDigital = ch.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
            c.put("zoom", maxDigital != null ? new JSONArray().put(1).put(round2(maxDigital)) : JSONObject.NULL);
        }

        Range<Integer> ev = ch.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
        Rational step = ch.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP);
        if (ev != null && step != null && step.getDenominator() != 0) {
            double st = step.doubleValue();
            c.put("ev", new JSONArray().put(round2(ev.getLower() * st)).put(round2(ev.getUpper() * st)));
            c.put("evStep", Math.round(st * 10000) / 10000.0);
        }
        float[] focal = ch.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
        if (focal != null && focal.length > 0) {
            c.put("focalLength", round2(focal[0]));
        }
        c.put("logical", hasCapability(ch, CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA));
        return c;
    }

    static double round2(double v) {
        return Math.round(v * 100) / 100.0;
    }

    static Size[] sortedDesc(Size[] sizes) {
        Size[] copy = Arrays.copyOf(sizes, sizes.length);
        Arrays.sort(copy, new Comparator<Size>() {
            @Override
            public int compare(Size a, Size b) {
                long d = (long) b.getWidth() * b.getHeight() - (long) a.getWidth() * a.getHeight();
                return d < 0 ? -1 : d > 0 ? 1 : b.getWidth() - a.getWidth();
            }
        });
        return copy;
    }

    // ---- planning ---------------------------------------------------------------------------

    /** What will actually be configured for a start command. */
    static final class Plan {
        String cameraId;
        String facing;
        int sensorOrientation;
        int width;
        int height;
        Range<Integer> fpsRange;
        int outFps;
        boolean highSpeed;
        float maxFpsToEncoder;
        int bitrate;
        String bitrateMode = "cbr";
        final List<String> notes = new ArrayList<>();
    }

    static Plan plan(String id, CameraCharacteristics ch, int reqW, int reqH, int reqFps, int bitrate,
            boolean allowHighSpeed) {
        Plan p = new Plan();
        p.cameraId = id;
        p.facing = facing(ch);
        p.sensorOrientation = sensorOrientation(ch);
        p.bitrate = bitrate;
        StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        if (map == null) {
            throw new IllegalStateException("camera " + id + " has no stream configuration map");
        }

        Size[] normalSizes = map.getOutputSizes(MediaCodec.class);
        if (normalSizes == null || normalSizes.length == 0) {
            throw new IllegalStateException("camera " + id + " cannot output to an encoder");
        }
        Size normalSize = chooseSize(normalSizes, reqW, reqH);
        Range<Integer>[] aeRanges = ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
        long minDuration = map.getOutputMinFrameDuration(MediaCodec.class, normalSize);
        double maxFpsForSize = minDuration > 0 ? 1e9 / minDuration : 1000;
        Range<Integer> normalRange = chooseNormalRange(aeRanges, reqFps, maxFpsForSize);

        boolean normalReachesTarget = normalRange != null && normalRange.getUpper() >= reqFps;
        if (!normalReachesTarget && allowHighSpeed) {
            Size hsSize = exactSize(map.getHighSpeedVideoSizes(), reqW, reqH);
            if (hsSize != null) {
                Range<Integer> hsRange = chooseHighSpeedRange(map.getHighSpeedVideoFpsRangesFor(hsSize), reqFps);
                if (hsRange != null) {
                    p.highSpeed = true;
                    p.width = hsSize.getWidth();
                    p.height = hsSize.getHeight();
                    p.fpsRange = hsRange;
                    p.outFps = Math.min(reqFps, hsRange.getUpper());
                    p.maxFpsToEncoder = hsRange.getUpper() > p.outFps ? p.outFps : 0;
                    return p;
                }
            }
            p.notes.add(reqFps + " fps is not available at " + reqW + "x" + reqH + " on camera " + id
                    + " (no normal or high-speed configuration)");
        }

        p.highSpeed = false;
        p.width = normalSize.getWidth();
        p.height = normalSize.getHeight();
        if (normalRange == null) {
            normalRange = new Range<>(Math.min(reqFps, 30), Math.min(reqFps, 30));
        }
        p.fpsRange = normalRange;
        p.outFps = Math.min(reqFps, normalRange.getUpper());
        p.maxFpsToEncoder = normalRange.getUpper() > p.outFps ? p.outFps : 0;
        if (p.width != reqW || p.height != reqH) {
            p.notes.add(reqW + "x" + reqH + " is not available on camera " + id + ", using " + p.width + "x"
                    + p.height);
        }
        return p;
    }

    static Size exactSize(Size[] sizes, int w, int h) {
        if (sizes != null) {
            for (Size s : sizes) {
                if (s.getWidth() == w && s.getHeight() == h) {
                    return s;
                }
            }
        }
        return null;
    }

    /** Exact match, else the closest area among sizes with (about) the same aspect ratio. */
    static Size chooseSize(Size[] sizes, int w, int h) {
        Size exact = exactSize(sizes, w, h);
        if (exact != null) {
            return exact;
        }
        double ratio = (double) w / h;
        long area = (long) w * h;
        Size best = null;
        double bestScore = Double.MAX_VALUE;
        for (Size s : sizes) {
            double r = (double) s.getWidth() / s.getHeight();
            boolean sameAspect = Math.abs(r - ratio) / ratio < 0.02;
            double score = Math.abs((double) s.getWidth() * s.getHeight() - area) / area + (sameAspect ? 0 : 10);
            if (score < bestScore) {
                bestScore = score;
                best = s;
            }
        }
        return best;
    }

    /**
     * Preference: fixed [target,target]; else upper == target with the highest lower; else the
     * highest upper below target (fixed preferred); else the lowest upper above target.
     */
    static Range<Integer> chooseNormalRange(Range<Integer>[] ranges, int target, double maxFpsForSize) {
        if (ranges == null) {
            return null;
        }
        Range<Integer> best = null;
        for (Range<Integer> r : ranges) {
            if (r.getUpper() > maxFpsForSize + 0.5) {
                continue;
            }
            if (best == null || compareNormal(r, best, target) < 0) {
                best = r;
            }
        }
        return best;
    }

    private static int group(Range<Integer> r, int target) {
        int u = r.getUpper();
        return u == target ? 0 : u < target ? 1 : 2;
    }

    /** Negative if a is better than b. */
    private static int compareNormal(Range<Integer> a, Range<Integer> b, int target) {
        int ga = group(a, target);
        int gb = group(b, target);
        if (ga != gb) {
            return ga - gb;
        }
        if (!a.getUpper().equals(b.getUpper())) {
            return ga == 2 ? a.getUpper() - b.getUpper() : b.getUpper() - a.getUpper();
        }
        return b.getLower() - a.getLower();
    }

    /** Smallest fixed range >= target; else smallest-upper variable range >= target. */
    static Range<Integer> chooseHighSpeedRange(Range<Integer>[] ranges, int target) {
        if (ranges == null) {
            return null;
        }
        Range<Integer> best = null;
        for (Range<Integer> r : ranges) {
            if (r.getUpper() < target) {
                continue;
            }
            if (best == null) {
                best = r;
                continue;
            }
            boolean rFixed = r.getLower().equals(r.getUpper());
            boolean bFixed = best.getLower().equals(best.getUpper());
            if (rFixed != bFixed) {
                if (rFixed) {
                    best = r;
                }
            } else if (r.getUpper() < best.getUpper()
                    || (r.getUpper().equals(best.getUpper()) && r.getLower() > best.getLower())) {
                best = r;
            }
        }
        return best;
    }
}
