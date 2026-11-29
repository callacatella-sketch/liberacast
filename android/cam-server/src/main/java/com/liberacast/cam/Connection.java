package com.liberacast.cam;

import android.net.LocalSocket;

import org.json.JSONObject;

import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;

/**
 * One client connection. Framing (both directions): [1 byte type][4 bytes BE length][payload].
 *
 * All writes go through a queue drained by a dedicated writer thread, so producers (camera
 * callbacks, encoder drain thread, control thread) never block on the socket. If the client
 * cannot keep up, video packets are dropped until the next keyframe (JSON and codec config are
 * never dropped).
 */
final class Connection {
    static final int TYPE_JSON = 0x01;
    static final int TYPE_CONFIG = 0x02;
    static final int TYPE_VIDEO = 0x03;

    private static final int MAX_INCOMING = 1 << 20;

    interface CloseListener {
        void onClosed(String reason);
    }

    private final LocalSocket socket;
    private final DataInputStream in;
    private final OutputStream out;
    private final CloseListener closeListener;
    private final Thread writer;

    private final Object lock = new Object();
    private final ArrayDeque<byte[]> queue = new ArrayDeque<>();
    private long queuedBytes;
    private long maxQueuedVideoBytes = 2L << 20;
    private boolean droppingVideo;
    private boolean closed;
    private long droppedFrames;

    Connection(LocalSocket socket, CloseListener closeListener) throws IOException {
        this.socket = socket;
        this.in = new DataInputStream(socket.getInputStream());
        this.out = socket.getOutputStream();
        this.closeListener = closeListener;
        this.writer = new Thread(new Runnable() {
            @Override
            public void run() {
                writeLoop();
            }
        }, "socket-writer");
        this.writer.start();
    }

    /** Byte budget for queued video before frames are dropped (about 1 s of video). */
    void setVideoQueueBudget(int bitrate) {
        long perSecond = Math.max(bitrate, 1_000_000) / 8L;
        synchronized (lock) {
            maxQueuedVideoBytes = Math.min(Math.max(perSecond, 1L << 20), 8L << 20);
        }
    }

    long droppedFrames() {
        synchronized (lock) {
            return droppedFrames;
        }
    }

    long queuedBytes() {
        synchronized (lock) {
            return queuedBytes;
        }
    }

    // ---- outgoing ---------------------------------------------------------------------------

    void sendJson(JSONObject obj) {
        byte[] payload = obj.toString().getBytes(StandardCharsets.UTF_8);
        byte[] frame = new byte[5 + payload.length];
        header(frame, TYPE_JSON, payload.length);
        System.arraycopy(payload, 0, frame, 5, payload.length);
        enqueue(frame, false, false);
    }

    void sendConfig(ByteBuffer data) {
        int len = data.remaining();
        byte[] frame = new byte[5 + len];
        header(frame, TYPE_CONFIG, len);
        data.get(frame, 5, len);
        enqueue(frame, false, false);
    }

    void sendConfig(byte[] data) {
        sendConfig(ByteBuffer.wrap(data));
    }

    /**
     * Queues a video packet. Returns false if it was dropped (client too slow); in that case
     * the caller should request a keyframe, packets are dropped until a keyframe arrives.
     */
    boolean sendVideo(long ptsUs, boolean keyframe, ByteBuffer data) {
        int len = data.remaining();
        int payloadLen = 9 + len;
        byte[] frame = new byte[5 + payloadLen];
        header(frame, TYPE_VIDEO, payloadLen);
        for (int i = 0; i < 8; i++) {
            frame[5 + i] = (byte) (ptsUs >>> (56 - 8 * i));
        }
        frame[13] = (byte) (keyframe ? 1 : 0);
        data.get(frame, 14, len);
        return enqueue(frame, true, keyframe);
    }

    private static void header(byte[] frame, int type, int len) {
        frame[0] = (byte) type;
        frame[1] = (byte) (len >>> 24);
        frame[2] = (byte) (len >>> 16);
        frame[3] = (byte) (len >>> 8);
        frame[4] = (byte) len;
    }

    private boolean enqueue(byte[] frame, boolean video, boolean keyframe) {
        synchronized (lock) {
            if (closed) {
                return true;
            }
            if (video) {
                if (droppingVideo && !keyframe) {
                    droppedFrames++;
                    return false;
                }
                if (queuedBytes + frame.length > maxQueuedVideoBytes) {
                    droppingVideo = true;
                    droppedFrames++;
                    return false;
                }
                droppingVideo = false;
            }
            queue.addLast(frame);
            queuedBytes += frame.length;
            lock.notifyAll();
            return true;
        }
    }

    private void writeLoop() {
        try {
            while (true) {
                byte[] frame;
                synchronized (lock) {
                    while (queue.isEmpty() && !closed) {
                        lock.wait();
                    }
                    if (closed) {
                        return;
                    }
                    frame = queue.pollFirst();
                }
                out.write(frame);
                synchronized (lock) {
                    if (!closed) {
                        queuedBytes -= frame.length;
                    }
                }
            }
        } catch (IOException e) {
            close("write failed: " + e.getMessage());
        } catch (InterruptedException e) {
            // closing
        }
    }

    // ---- incoming ---------------------------------------------------------------------------

    static final class Message {
        final int type;
        final byte[] payload;

        Message(int type, byte[] payload) {
            this.type = type;
            this.payload = payload;
        }
    }

    /** Blocks until a full message is read. Throws EOFException when the client disconnects. */
    Message read() throws IOException {
        int type = in.read();
        if (type < 0) {
            throw new EOFException("client disconnected");
        }
        int len = in.readInt();
        if (len < 0 || len > MAX_INCOMING) {
            throw new IOException("invalid message length " + len);
        }
        byte[] payload = new byte[len];
        in.readFully(payload);
        return new Message(type, payload);
    }

    void close(String reason) {
        synchronized (lock) {
            if (closed) {
                return;
            }
            closed = true;
            queue.clear();
            queuedBytes = 0;
            lock.notifyAll();
        }
        try {
            socket.shutdownInput();
        } catch (IOException ignored) {
            // already closed
        }
        try {
            socket.close();
        } catch (IOException ignored) {
            // already closed
        }
        if (closeListener != null) {
            closeListener.onClosed(reason);
        }
    }
}
