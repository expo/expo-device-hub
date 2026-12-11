package dev.expo.serveemu;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Minimal on-device helper launched by serve-emu via {@code app_process} to prime the Android
 * emulator's virtual microphone before a user app records.
 *
 * <p>The emulator's gRPC {@code injectAudio} handler attaches its audio forwarder only to a
 * {@code virtio-snd} input voice that is actively recording when the first packet arrives (and
 * crashes if opened before the guest prepares a capture stream). Once attached, the forwarder
 * stays attached for every later recording while the gRPC stream remains open.
 *
 * <p>Protocol on stdio:
 * <ol>
 *   <li>Opens {@link AudioRecord} (44.1 kHz, mono, 16-bit PCM, {@code MIC}) and starts recording.
 *   <li>Performs blocking reads until the first positive frame count arrives, proving the guest
 *       capture path is active, then prints {@code READY} and flushes stdout.
 *   <li>Continues draining frames with non-blocking reads so the host can open {@code injectAudio}
 *       and send initial silence packets, until the host writes a newline / closes stdin (or the
 *       safety timeout expires).
 *   <li>Stops and releases {@link AudioRecord}, prints {@code DONE}, and exits 0.
 * </ol>
 */
public final class MicPrimer {
  private static final int SAMPLE_RATE = 44100;
  private static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
  private static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;
  private static final int CHUNK_BYTES = 1764; // 20 ms at 44.1 kHz mono 16-bit PCM
  private static final long DEFAULT_TIMEOUT_MS = 5000;
  private static final long MIN_TIMEOUT_MS = 500;
  private static final long MAX_TIMEOUT_MS = 30000;
  private static final long IDLE_SLEEP_MS = 10;

  private MicPrimer() {}

  public static void main(String[] args) {
    long timeoutMs = DEFAULT_TIMEOUT_MS;
    if (args.length > 0) {
      try {
        timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Long.parseLong(args[0])));
      } catch (NumberFormatException ignored) {
        // Keep the default timeout when an argument is unparseable.
      }
    }

    final long watchdogMs = timeoutMs;
    Thread watchdog = new Thread(() -> {
      try {
        Thread.sleep(watchdogMs);
      } catch (InterruptedException ignored) {
        return;
      }
      System.err.println("ERROR: mic primer timed out after " + watchdogMs + " ms");
      System.err.flush();
      System.exit(6);
    }, "mic-primer-watchdog");
    watchdog.setDaemon(true);
    watchdog.start();

    int exitCode = run(timeoutMs);
    if (exitCode == 0) {
      System.out.println("DONE");
      System.out.flush();
    }
    System.exit(exitCode);
  }

  private static int run(long timeoutMs) {
    int minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT);
    if (minBuf <= 0) {
      System.err.println("ERROR: getMinBufferSize failed: " + minBuf);
      return 2;
    }
    int bufSize = Math.max(minBuf * 2, CHUNK_BYTES * 2);

    AudioRecord record = null;
    try {
      record = new AudioRecord.Builder()
          .setAudioSource(MediaRecorder.AudioSource.MIC)
          .setAudioFormat(new AudioFormat.Builder()
              .setSampleRate(SAMPLE_RATE)
              .setChannelMask(CHANNEL_CONFIG)
              .setEncoding(AUDIO_FORMAT)
              .build())
          .setBufferSizeInBytes(bufSize)
          .build();

      if (record.getState() != AudioRecord.STATE_INITIALIZED) {
        System.err.println("ERROR: AudioRecord not initialized (state=" + record.getState() + ")");
        return 3;
      }

      AtomicBoolean stopRequested = new AtomicBoolean(false);
      Thread stdinWatcher = new Thread(() -> {
        try {
          int b;
          while ((b = System.in.read()) != -1) {
            if (b == '\n') {
              stopRequested.set(true);
              return;
            }
          }
        } catch (IOException ignored) {
          // Treat read errors like EOF and stop cleanly.
        }
        stopRequested.set(true);
      }, "mic-primer-stdin");
      stdinWatcher.setDaemon(true);
      stdinWatcher.start();

      record.startRecording();
      byte[] buf = new byte[Math.min(bufSize, CHUNK_BYTES)];
      long deadline = System.nanoTime() + timeoutMs * 1_000_000L;
      boolean ready = false;

      // Block until the guest capture stream produces at least one frame.
      while (!ready && !stopRequested.get() && System.nanoTime() < deadline) {
        int n = record.read(buf, 0, buf.length, AudioRecord.READ_BLOCKING);
        if (n < 0) {
          System.err.println("ERROR: AudioRecord.read failed: " + n);
          return 4;
        }
        if (n > 0) {
          ready = true;
          System.out.println("READY");
          System.out.flush();
        }
      }

      if (!ready) {
        System.err.println("ERROR: stopped or timed out before reading any frames");
        return 5;
      }

      // Keep the capture voice open and drain incoming silence until the host closes stdin,
      // using non-blocking reads so teardown completes promptly once STOP arrives.
      while (!stopRequested.get() && System.nanoTime() < deadline) {
        int n = record.read(buf, 0, buf.length, AudioRecord.READ_NON_BLOCKING);
        if (n < 0) {
          System.err.println("ERROR: AudioRecord.read failed: " + n);
          return 4;
        }
        if (n == 0) {
          try {
            Thread.sleep(IDLE_SLEEP_MS);
          } catch (InterruptedException ignored) {
            break;
          }
        }
      }

      if (!stopRequested.get()) {
        System.err.println("ERROR: mic primer timed out after " + timeoutMs + " ms");
        return 6;
      }

      return 0;
    } catch (Throwable t) {
      t.printStackTrace(System.err);
      return 1;
    } finally {
      if (record != null) {
        try {
          if (record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
            record.stop();
          }
        } catch (Throwable ignored) {
        }
        try {
          record.release();
        } catch (Throwable ignored) {
        }
      }
    }
  }
}
