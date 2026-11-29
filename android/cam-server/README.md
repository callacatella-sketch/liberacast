# LiberaCast Cam native USB server

A small Java program that LiberaCast pushes to an Android phone over adb and runs with
`app_process` (no APK, nothing installed), like scrcpy-server. It captures a camera with Camera2,
encodes H.264 with the hardware `MediaCodec` encoder and streams it to the PC through an
adb-forwarded abstract socket.

- Android 12+ (API 31), USB debugging enabled. Runs as the `shell` user.
- Prebuilt: `vendor/liberacast-cam/liberacast-cam.jar` (a jar holding `classes.dex`), so users do
  not need the Android SDK.
- Source: `src/main/java/com/liberacast/cam/` (`Server` entry point, `CameraStreamer` capture,
  `VideoEncoder`, `Connection` framing, `Cameras` description/planning, `FakeContext` and
  `Workarounds` for running without an app).

## Build

```sh
node scripts/build-native-cam.mjs            # writes vendor/liberacast-cam/liberacast-cam.jar
```

Needs a JDK 11+ (`JAVA_HOME`, else `%LOCALAPPDATA%\Programs\jdk-*`, else `javac` on PATH) and an
Android SDK (`ANDROID_HOME`/`ANDROID_SDK_ROOT`, else `%LOCALAPPDATA%\Android\Sdk`) with
build-tools (`lib/d8.jar`) and a platform (`android.jar`); the newest of each is used. No Gradle:
`javac -source 8 -target 8 -bootclasspath android.jar`, then `d8 --release --min-api 31`.
The script prints the jar size and sha256. Do not use lambdas or method references in the sources:
the `LambdaMetafactory` in `android.jar` is a stub, so javac rejects them with this classpath.

## Run

```sh
adb push vendor/liberacast-cam/liberacast-cam.jar /data/local/tmp/liberacast-cam.jar
adb shell CLASSPATH=/data/local/tmp/liberacast-cam.jar app_process / com.liberacast.cam.Server [options]
adb forward tcp:<port> localabstract:liberacast-cam      # tcp:0 picks a free port and prints it
```

Options (all optional): `socket=NAME` (default `liberacast-cam`), `timeout=MS` (accept timeout,
default 15000), `debug` (verbose log), `list` (print the hello JSON on stdout and exit, no socket).

When it is listening it prints `LIBERACAST_CAM_READY <socket>` on stdout (about 0.4 s after the
`adb shell`); wait for that line before connecting, because connecting to an `adb forward` port
succeeds even when nothing listens on the phone (adb then closes the connection). If the socket
name is taken it prints `LIBERACAST_CAM_ERROR ...` and exits with code 3. Logs go to stderr and
logcat (tag `LiberaCastCam`). To kill a stray instance: `adb shell pkill -f com.liberacast.cam.Server`.

The process exits (camera and encoder released) when no client connects within the timeout, or
when the client disconnects. One client per process: the listening socket is closed after accept.

## Protocol (version 1)

Framing, both directions: `[1 byte type][4 bytes big-endian payload length][payload]`.

| type | direction | payload |
|------|-----------|---------|
| 0x01 | both | JSON object, UTF-8 |
| 0x02 | phone → PC | codec config: H.264 SPS + PPS, Annex-B with start codes. Sent whenever the encoder emits `BUFFER_FLAG_CODEC_CONFIG` (once per start in practice) |
| 0x03 | phone → PC | `[8 bytes BE presentationTimeUs][1 byte flags: bit0 = keyframe][Annex-B H.264 access unit]` |

### Phone → PC JSON

- On connect, `hello`:
  `{"type":"hello","version":1,"model":"SM-F741B","manufacturer":"samsung","sdk":37,"release":"17","cameras":[...],"encoders":["c2.qti.avc.encoder",...]}`
  Each camera: `{"id":"0","facing":"back"|"front"|"external","sensorOrientation":90,"torch":true,"fpsRanges":[[15,30],[30,30]],"highSpeed":[{"w":1920,"h":1080,"fpsMin":120,"fpsMax":120}],"sizes":[[1920,1080],...],"zoom":[0.6,10],"ev":[-2,2],"evStep":0.1,"focalLength":5.4,"logical":true}`.
  `sizes` = `getOutputSizes(MediaCodec.class)`, largest first, deduplicated. `zoom` =
  `CONTROL_ZOOM_RATIO_RANGE` (else `[1, maxDigitalZoom]`, else null). `ev`, `evStep`,
  `focalLength` (mm, useful to label wide/ultrawide lenses) and `logical` are additions.
- After a start, `started`:
  `{"type":"started","camera":"0","facing":"back","w":1920,"h":1080,"fps":60,"highSpeed":true,"sensorOrientation":90,"fpsRange":[120,120],"captureFps":120,"bitrate":10000000,"bitrateMode":"cbr","encoder":"c2.qti.avc.encoder","torch":false,"startMs":374}`.
  `w`/`h`/`fps` are what is actually produced (they can differ from the request, see below).
  `fpsRange`, `captureFps`, `bitrate`, `bitrateMode`, `encoder`, `torch`, `startMs` are additions.
- About every second while capturing, `status`:
  `{"type":"status","fpsOut":59.9,"fpsCamera":118.0,"torch":false,"bitrate":10000000,"bitrateOut":9060000,"dropped":0,"queuedBytes":0,"fpsResults":59,"captureFailures":0,"buffersLost":0,"ev":0,"zoom":1,"torchState":"ready","flashModeResult":"off","exposureMs":8.3,"iso":2534,"frameDurationMs":8.4}`.
  `fpsOut` = encoded frames/s actually queued to the socket. `fpsCamera` = camera frames/s,
  measured from the advance of capture frame numbers (not from callbacks: in high-speed
  sessions Samsung reports one result per 2-frame batch, so `fpsResults`, the raw callback rate,
  is half the real rate there). `bitrate` = configured; the rest are additions: `bitrateOut`
  (measured bits/s), `dropped` (video packets dropped because the PC did not keep up),
  `queuedBytes` (socket backlog), `torchState`/`flashModeResult` (`FLASH_STATE`/`FLASH_MODE`
  from capture results: `fired`/`torch` means the HAL really applied the torch), `ev`/`zoom`
  (applied values), `exposureMs`/`iso`/`frameDurationMs` (from capture results; a long exposure
  explains a low `fpsCamera` in the dark).
- `{"type":"error","message":"...","fatal":false}`. `fatal` (addition): `true` means the current
  start failed or capture stopped (camera unknown or busy, camera lost, encoder failure); `false`
  is a notice and capture continues (fallback to a normal session, a size/fps not available, torch
  on a camera without flash, unknown command, invalid JSON).
- `{"type":"stopped"}` after a stop command. Also sent with `"reason":"camera-lost"` or
  `"reason":"encoder-error"` (addition) when capture stops by itself, after a fatal error.
- `{"type":"pong","t":...}` in reply to `ping` (addition).

### PC → phone JSON commands

- `{"cmd":"start","camera":"0","w":1920,"h":1080,"fps":30|60,"bitrate":10000000}`
  (defaults: camera "0", 1920x1080, 30 fps, 10 Mbps). Optional `"bitrateMode":"cbr"|"vbr"`
  (addition, default `cbr`). (Re)starts capture; a running capture is stopped first (camera kept
  open when the id does not change: about 0.5 s; switching camera about 0.9 s).
  - Size: exact match among `sizes`, else the closest size with the same aspect ratio.
  - If a normal session reaches the requested fps for that size, it is used, with AE target
    `[fps,fps]` if available, else the range whose upper bound is `fps` with the highest lower
    bound, else the highest range below `fps`.
  - Otherwise (e.g. fps 60 on this phone), a constrained high-speed session is used if the exact
    size is in `highSpeed`: the smallest fixed range >= fps (`[120,120]`), created with
    `createHighSpeedRequestList` + `setRepeatingBurst`, and the encoder is limited to the requested
    fps with `KEY_MAX_FPS_TO_ENCODER`. If the size has no high-speed config, or the high-speed
    session fails, a normal session is used (`"highSpeed":false` in `started`, plus a non-fatal
    error explaining why).
- `{"cmd":"stop"}`: stops capture, closes the camera (so other apps can use it), replies `stopped`.
- `{"cmd":"keyframe"}`: `PARAMETER_KEY_REQUEST_SYNC_FRAME` (the next frame is an IDR).
- `{"cmd":"torch","on":true|false}`: `FLASH_MODE_TORCH`/`OFF`. On a camera without a flash, a
  non-fatal error and the torch stays off.
- `{"cmd":"ev","value":-1.0}`: `CONTROL_AE_EXPOSURE_COMPENSATION` = round(value / step), clamped.
- `{"cmd":"zoom","ratio":2.0}`: `CONTROL_ZOOM_RATIO`, clamped to the range (on a logical camera
  below 1.0 switches to the ultrawide lens); falls back to `SCALER_CROP_REGION` if there is no
  zoom ratio range.
- `{"cmd":"ping","t":...}` (addition).

torch/ev/zoom are applied by rebuilding the repeating request (or the high-speed request list).
They are kept for the whole connection, also across restarts and camera switches (the torch is
reset to off when a camera without flash is started). Commands run in order on one control thread.

### Stream details

- H.264 High profile (level 4.0 at 1080p30, 4.2 at 1080p60), no B-frames
  (`max_num_reorder_frames=0`), IDR every 2 s, CBR by default. SPS VUI: full range
  (`video_full_range_flag=1`), BT.601 colour (primaries 5, transfer 6, matrix 5), no timing info,
  so a raw `.h264` file has no frame rate: use the PTS.
- `presentationTimeUs` are camera sensor timestamps (monotonic, not zero-based). Frames stay in
  sensor orientation (1920x1080 landscape): rotate on the PC using `sensorOrientation` (90 for the
  back cameras, 270 for the front ones on the Z Flip 6) and mirror the front camera if wanted.
- Encoder: first hardware AVC encoder supporting the size (`c2.qti.avc.encoder` on Snapdragon),
  surface input, `KEY_FRAME_RATE` = output fps, `KEY_I_FRAME_INTERVAL` 2,
  `KEY_MAX_FPS_TO_ENCODER` when the camera runs faster than the output, `KEY_PRIORITY` 0,
  `KEY_REPEAT_PREVIOUS_FRAME_AFTER` 100 ms, `KEY_LOW_LATENCY` 1 (the Qualcomm encoder does not
  advertise `FEATURE_LowLatency`; the key is set anyway and ignored if unsupported),
  `KEY_MAX_B_FRAMES` 0. If the encoder rejects that format, a minimal one is used.
- Threads: camera callbacks on a `camera` HandlerThread, encoder output drained on its own thread,
  socket writes on a writer thread fed by a queue, so nothing blocks the camera. If the PC falls
  behind by more than about 1 s of video (1–8 MB), video packets are dropped until the next
  keyframe and a keyframe is requested.

## Camera priority (important)

The camera service does not know this process (it is not an app), so it gets the lowest priority
(oom score 1001). Consequences:

- It cannot open a camera while an app holds one and the total cost exceeds the limit (on the
  Z Flip 6 any two cameras: 51 + 66 > 100). The start fails with a fatal error such as
  `camera 0 error: too many cameras in use` (or `camera in use`). The LiberaCast Cam page in the
  browser must release its camera (stop its tracks) before native mode starts.
- Any app that opens a camera evicts it: capture stops with
  `error ... disconnected (taken by another app?)` (fatal) and `stopped` with reason
  `camera-lost`; the process stays connected and a new `start` can retry.

## Measured on a Galaxy Z Flip 6 (SM-F741B, Android 17 / SDK 37, dim room)

| camera | request | session | fpsCamera | fpsOut (PTS) | bitrate (10 Mbps CBR) | first frame |
|--------|---------|---------|-----------|--------------|-----------------------|-------------|
| 0 back | 1920x1080@60 | high speed [120,120] | ~118 | 59.9 | 8.5–10 | ~0.5–0.65 s |
| 0 back | 1920x1080@30 | normal [30,30] | 30 | 29.8–29.9 | 9.3 | ~0.55 s |
| 1 front (inner) | 1920x1080@30 | normal [30,30] | 30 | 29.8 | 9.3 | ~0.58 s |
| 1 front (inner) | 1920x1080@60 | high speed [120,120] | ~119 | 60.0 | 10.0 | ~0.61 s |
| 2 back ultrawide | 1920x1080@60 | high speed [120,120] | ~118 | 59.9 | 8.8 | ~0.65 s |

- All four cameras (0 back main, logical with zoom 0.6–10; 1 inner front; 2 back ultrawide;
  3 cover front) expose high-speed 1920x1080 and 1280x720 at [120,120] (camera 0 also 240);
  normal sessions top out at [30,30] everywhere.
- Torch (camera 0 only): works in both the normal and the high-speed session (result
  `FLASH_MODE=torch`, `FLASH_STATE=fired`, AE drops ISO from ~2500 to 25–150, frame luma 24 → 130).
- With VBR the Qualcomm encoder overshoots in dark, noisy scenes (12–16 Mbps for 10 requested),
  hence CBR by default.
- No Samsung-specific code was needed beyond the ConfigurationController workaround (applied on
  every device, harmless elsewhere).

## Test harness

```sh
node scripts/test-native-cam.mjs --list                        # hello only
node scripts/test-native-cam.mjs --camera 0 --fps 60 --seconds 10 --torch --ffprobe
```

Pushes the jar, starts the server, forwards a free port, prints the hello summary, starts capture,
writes the raw Annex-B stream to a temp `.h264` file and prints frames, fps (PTS and wall clock),
frame intervals, keyframes, bitrate, first-frame delay and the status messages; `--torch` turns
the torch on at 1/3 and off at 2/3 of the run. It then stops, kills the server and removes the
forward. `--help` lists all options.

Credits: the technique for running without an app comes from scrcpy (Apache-2.0), see `NOTICE`.
