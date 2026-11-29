package com.liberacast.cam;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Bundle;
import android.view.Surface;

import org.json.JSONArray;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;

/** H.264 hardware encoder fed by an input Surface, drained on a dedicated thread. */
final class VideoEncoder {
    static final String MIME = MediaFormat.MIMETYPE_VIDEO_AVC;

    interface Sink {
        void onConfig(byte[] annexB);

        /** Returns false if the packet was dropped (a keyframe will be requested). */
        boolean onPacket(long ptsUs, boolean keyframe, ByteBuffer data);

        void onEncoderError(String message);
    }

    final String name;
    final boolean hardware;
    final boolean lowLatencyAdvertised;
    String bitrateMode = "default";
    private final MediaCodec codec;
    private final Surface surface;
    private final Sink sink;
    private Thread drainThread;
    private volatile boolean running;
    private boolean configSent;
    private byte[] formatCsd;

    private VideoEncoder(MediaCodec codec, String name, boolean hardware, boolean lowLatencyAdvertised,
            Surface surface, Sink sink) {
        this.codec = codec;
        this.name = name;
        this.hardware = hardware;
        this.lowLatencyAdvertised = lowLatencyAdvertised;
        this.surface = surface;
        this.sink = sink;
    }

    /** Lists the AVC encoders on the device (for the hello message). */
    static JSONArray listEncoders() {
        JSONArray arr = new JSONArray();
        for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (info.isEncoder() && supports(info, MIME)) {
                arr.put(info.getName() + (isHardware(info) ? "" : " (sw)"));
            }
        }
        return arr;
    }

    private static boolean supports(MediaCodecInfo info, String mime) {
        for (String t : info.getSupportedTypes()) {
            if (t.equalsIgnoreCase(mime)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isHardware(MediaCodecInfo info) {
        return info.isHardwareAccelerated() && !info.isSoftwareOnly();
    }

    static MediaCodecInfo pick(int w, int h, double fps) {
        MediaCodecInfo fallback = null;
        for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (!info.isEncoder() || info.isAlias() || !supports(info, MIME)) {
                continue;
            }
            MediaCodecInfo.VideoCapabilities vc;
            try {
                vc = info.getCapabilitiesForType(MIME).getVideoCapabilities();
            } catch (IllegalArgumentException e) {
                continue;
            }
            boolean sizeOk = vc == null || vc.isSizeSupported(w, h);
            if (!sizeOk) {
                continue;
            }
            if (isHardware(info)) {
                return info;
            }
            if (fallback == null) {
                fallback = info;
            }
        }
        return fallback;
    }

    /**
     * Creates and configures (but does not start) an encoder.
     *
     * @param fps             KEY_FRAME_RATE (output frame rate)
     * @param maxFpsToEncoder if > 0, KEY_MAX_FPS_TO_ENCODER (frames above that rate are dropped
     *                        before encoding, used when the camera runs faster than the output)
     */
    static VideoEncoder create(int w, int h, int fps, float maxFpsToEncoder, int bitrate, String bitrateMode, Sink sink)
            throws IOException {
        MediaCodecInfo info = pick(w, h, fps);
        MediaCodec codec;
        boolean hw;
        boolean lowLatency = false;
        boolean highProfile = false;
        int mode = -1;
        int wantedMode = "cbr".equalsIgnoreCase(bitrateMode) ? MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR
                : MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR;
        if (info != null) {
            codec = MediaCodec.createByCodecName(info.getName());
            hw = isHardware(info);
            MediaCodecInfo.CodecCapabilities caps = info.getCapabilitiesForType(MIME);
            lowLatency = caps.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency);
            MediaCodecInfo.EncoderCapabilities ec = caps.getEncoderCapabilities();
            if (ec != null && ec.isBitrateModeSupported(wantedMode)) {
                mode = wantedMode;
            }
            for (MediaCodecInfo.CodecProfileLevel pl : caps.profileLevels) {
                if (pl.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh) {
                    highProfile = true;
                }
            }
        } else {
            codec = MediaCodec.createEncoderByType(MIME);
            hw = false;
        }
        String name = codec.getName();

        MediaFormat format = baseFormat(w, h, fps, maxFpsToEncoder, bitrate);
        format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        if (mode >= 0) {
            format.setInteger(MediaFormat.KEY_BITRATE_MODE, mode);
        }
        if (highProfile) {
            format.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileHigh);
        }
        try {
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        } catch (RuntimeException e) {
            Ln.w("encoder rejected the full format, retrying with a minimal one", e);
            codec.reset();
            codec.configure(baseFormat(w, h, fps, maxFpsToEncoder, bitrate), null, null,
                    MediaCodec.CONFIGURE_FLAG_ENCODE);
            mode = -1;
        }
        Surface surface = codec.createInputSurface();
        String modeName = mode == MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR ? "cbr"
                : mode == MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR ? "vbr" : "default";
        Ln.i("encoder " + name + (hw ? " (hw)" : " (sw)") + " " + w + "x" + h + " @" + fps
                + (maxFpsToEncoder > 0 ? " max-fps-to-encoder=" + maxFpsToEncoder : "")
                + " bitrate=" + bitrate + " " + modeName + (highProfile ? " High" : "")
                + " lowLatencyFeature=" + lowLatency);
        VideoEncoder enc = new VideoEncoder(codec, name, hw, lowLatency, surface, sink);
        enc.bitrateMode = modeName;
        return enc;
    }

    private static MediaFormat baseFormat(int w, int h, int fps, float maxFpsToEncoder, int bitrate) {
        MediaFormat f = MediaFormat.createVideoFormat(MIME, w, h);
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        f.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
        f.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        if (maxFpsToEncoder > 0) {
            f.setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, maxFpsToEncoder);
        }
        f.setInteger(MediaFormat.KEY_PRIORITY, 0); // realtime
        f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000L); // us
        return f;
    }

    Surface surface() {
        return surface;
    }

    void start() {
        codec.start();
        running = true;
        drainThread = new Thread(new Runnable() {
            @Override
            public void run() {
                drainLoop();
            }
        }, "encoder-drain");
        drainThread.start();
    }

    void requestKeyframe() {
        try {
            Bundle b = new Bundle();
            b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
            codec.setParameters(b);
        } catch (IllegalStateException e) {
            // codec not running
        }
    }

    private void drainLoop() {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        try {
            while (running) {
                int index = codec.dequeueOutputBuffer(info, 100_000);
                if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    formatCsd = csdFromFormat(codec.getOutputFormat());
                    continue;
                }
                if (index < 0) {
                    continue;
                }
                ByteBuffer buf = codec.getOutputBuffer(index);
                boolean eos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if (buf != null && info.size > 0) {
                    buf.position(info.offset);
                    buf.limit(info.offset + info.size);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                        byte[] cfg = new byte[info.size];
                        buf.get(cfg);
                        configSent = true;
                        sink.onConfig(cfg);
                    } else {
                        if (!configSent && formatCsd != null) {
                            // encoder did not emit a CODEC_CONFIG buffer: use csd-0/csd-1
                            configSent = true;
                            sink.onConfig(formatCsd);
                        }
                        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                        if (!sink.onPacket(info.presentationTimeUs, key, buf)) {
                            requestKeyframe(); // client too slow: packets are dropped until a keyframe
                        }
                    }
                }
                codec.releaseOutputBuffer(index, false);
                if (eos) {
                    break;
                }
            }
        } catch (IllegalStateException e) {
            if (running) {
                Ln.w("encoder drain failed", e);
                sink.onEncoderError("encoder failed: " + e.getMessage());
            }
        }
    }

    private static byte[] csdFromFormat(MediaFormat format) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (String key : new String[] {"csd-0", "csd-1"}) {
            ByteBuffer b = format.getByteBuffer(key);
            if (b != null) {
                byte[] a = new byte[b.remaining()];
                b.duplicate().get(a);
                out.write(a, 0, a.length);
            }
        }
        return out.size() > 0 ? out.toByteArray() : null;
    }

    void release() {
        running = false;
        if (drainThread != null) {
            try {
                drainThread.join(1000);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        try {
            codec.stop();
        } catch (RuntimeException e) {
            Ln.d("codec.stop: " + e);
        }
        codec.release();
        surface.release();
    }
}
