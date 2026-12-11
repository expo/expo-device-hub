package dev.expo.serveemu;

import android.content.Context;
import android.graphics.Rect;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Range;
import android.view.Display;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Minimal event-driven on-device watcher launched by serve-emu via {@code app_process}.
 *
 * <p>Bootstraps a system {@link Context} via {@code ActivityThread.systemMain().getSystemContext()}
 * as shell UID 2000 (no root and no extra permissions required on Play Store {@code user} builds),
 * then streams single-line NDJSON events on stdout:
 *
 * <ul>
 *   <li>{@code ready}: initial {@link CameraCharacteristics} snapshot, display mode/rotation,
 *       currently in-use camera IDs (captured from initial {@link CameraManager.AvailabilityCallback}
 *       events before {@code ready}), and initial accelerometer {@code physicalRotation}.
 *   <li>{@code camera}: instant cross-app {@code onCameraUnavailable} / {@code onCameraAvailable}
 *       transitions.
 *   <li>{@code rotation}: 4 Hz {@link Sensor#TYPE_ACCELEROMETER} physical rotation quadrant
 *       ({@code 0 | 1 | 2 | 3}) with a 15-degree hysteresis deadband around 45-degree boundaries.
 *       In default {@code auto} sensor mode, the accelerometer listener is active only while a
 *       camera is in use (plus one-shot samples at startup and on display change) to keep idle CPU
 *       near zero.
 *   <li>{@code display}: {@link DisplayManager.DisplayListener} updates for display size or UI
 *       rotation changes.
 * </ul>
 *
 * <p>Protocol on stdin: {@code STOP} or EOF exits cleanly; {@code SENSOR ON}, {@code SENSOR AUTO},
 * and {@code SENSOR OFF} adjust accelerometer gating at runtime.
 */
public final class CameraWatcher {
  private static final int SENSOR_MODE_AUTO = 0;
  private static final int SENSOR_MODE_ON = 1;
  private static final int SENSOR_MODE_OFF = 2;

  private static final int ACCEL_SAMPLING_PERIOD_US = 250_000; // 4 Hz
  private static final long INITIAL_SENSOR_TIMEOUT_MS = 120L;
  private static final long ONE_SHOT_SENSOR_TIMEOUT_MS = 300L;

  // 45 deg nominal half-quadrant + 7.5 deg hysteresis => 15 deg deadband centered on 45 deg bounds.
  private static final double HYSTERESIS_KEEP_RADIUS_DEG = 52.5;
  private static final float MIN_XY_MAG_SQ = 4.0f;

  private static final Object STDOUT_LOCK = new Object();

  private final Handler mainHandler;
  private final CameraManager cameraManager;
  private final SensorManager sensorManager;
  private final Sensor accelerometer;
  private final DisplayManager displayManager;

  private final Set<String> inUseIds = new LinkedHashSet<>();
  private final AtomicBoolean shuttingDown = new AtomicBoolean(false);

  private int sensorMode;
  private boolean sensorRegistered = false;
  private boolean oneShotSensorPending = false;
  private boolean availabilitySettled = false;
  private boolean initialSensorDone = false;
  private boolean readyEmitted = false;

  private int physicalRotation = -1;
  private int displayWidth = -1;
  private int displayHeight = -1;
  private int displayRotation = -1;
  private String initialCamerasJson = "[]";

  private final Runnable oneShotTimeoutRunnable =
      new Runnable() {
        @Override
        public void run() {
          if (oneShotSensorPending) {
            oneShotSensorPending = false;
            updateSensorRegistration();
          }
        }
      };

  private final CameraManager.AvailabilityCallback availabilityCallback =
      new CameraManager.AvailabilityCallback() {
        @Override
        public void onCameraAvailable(String cameraId) {
          if (cameraId == null) return;
          boolean removed = inUseIds.remove(cameraId);
          if (readyEmitted && removed) {
            emitCameraEvent(cameraId, true);
          }
          if (readyEmitted) {
            updateSensorRegistration();
          }
        }

        @Override
        public void onCameraUnavailable(String cameraId) {
          if (cameraId == null) return;
          boolean added = inUseIds.add(cameraId);
          if (readyEmitted && added) {
            emitCameraEvent(cameraId, false);
          }
          if (readyEmitted) {
            updateSensorRegistration();
          }
        }
      };

  private final SensorEventListener sensorListener =
      new SensorEventListener() {
        @Override
        public void onSensorChanged(SensorEvent event) {
          if (event == null || event.values == null || event.values.length < 3) return;
          int next =
              classifyPhysicalRotation(
                  event.values[0], event.values[1], event.values[2], physicalRotation);
          boolean changed = next != physicalRotation && next >= 0;
          if (changed) {
            physicalRotation = next;
          }
          if (!readyEmitted) {
            oneShotSensorPending = false;
            initialSensorDone = true;
            maybeEmitReady();
            return;
          }
          if (changed) {
            emitRotationEvent(physicalRotation);
          }
          if (oneShotSensorPending) {
            oneShotSensorPending = false;
            mainHandler.removeCallbacks(oneShotTimeoutRunnable);
            updateSensorRegistration();
          }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
      };

  private final DisplayManager.DisplayListener displayListener =
      new DisplayManager.DisplayListener() {
        @Override
        public void onDisplayAdded(int displayId) {
          if (displayId == Display.DEFAULT_DISPLAY) {
            refreshDisplay(true);
          }
        }

        @Override
        public void onDisplayRemoved(int displayId) {}

        @Override
        public void onDisplayChanged(int displayId) {
          if (displayId == Display.DEFAULT_DISPLAY) {
            refreshDisplay(true);
          }
        }
      };

  private CameraWatcher(Context context, Handler mainHandler, int initialSensorMode) {
    this.mainHandler = mainHandler;
    this.sensorMode = initialSensorMode;
    this.cameraManager = (CameraManager) context.getSystemService(Context.CAMERA_SERVICE);
    this.sensorManager = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
    this.accelerometer =
        this.sensorManager != null
            ? this.sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
            : null;
    this.displayManager = (DisplayManager) context.getSystemService(Context.DISPLAY_SERVICE);
  }

  public static void main(String[] args) {
    int initialSensorMode = SENSOR_MODE_AUTO;
    for (String arg : args) {
      if ("--sensor=on".equalsIgnoreCase(arg)) {
        initialSensorMode = SENSOR_MODE_ON;
      } else if ("--sensor=off".equalsIgnoreCase(arg)) {
        initialSensorMode = SENSOR_MODE_OFF;
      } else if ("--sensor=auto".equalsIgnoreCase(arg)) {
        initialSensorMode = SENSOR_MODE_AUTO;
      }
    }

    try {
      Looper.prepareMainLooper();
      Context context = obtainSystemContext();
      if (context == null) {
        System.err.println("ERROR: failed to obtain Android system context");
        System.err.flush();
        System.exit(2);
        return;
      }
      Handler mainHandler = new Handler(Looper.getMainLooper());
      CameraWatcher watcher = new CameraWatcher(context, mainHandler, initialSensorMode);
      watcher.start();
      Looper.loop();
    } catch (Throwable t) {
      System.err.println("ERROR: camera watcher failed: " + t);
      System.err.flush();
      System.exit(3);
    }
  }

  private static Context obtainSystemContext() throws Exception {
    Class<?> activityThreadClass = Class.forName("android.app.ActivityThread");
    Method systemMain = activityThreadClass.getDeclaredMethod("systemMain");
    Object activityThread = systemMain.invoke(null);
    Method getSystemContext = activityThreadClass.getDeclaredMethod("getSystemContext");
    return (Context) getSystemContext.invoke(activityThread);
  }

  /**
   * Map accelerometer (ax, ay, az) in m/s^2 to Android physical rotation quarter turns (0..3) with
   * a 15-degree hysteresis deadband around 45-degree quadrant boundaries.
   *
   * <p>Matches {@code Surface.ROTATION_*} and emulator {@code ImageFormat.rotation}: (0, +9.81, 0)
   * -> 0, (+9.81, 0, 0) -> 1, (0, -9.81, 0) -> 2, (-9.81, 0, 0) -> 3.
   */
  static int classifyPhysicalRotation(float ax, float ay, float az, int currentRotation) {
    float xySq = ax * ax + ay * ay;
    if (xySq < MIN_XY_MAG_SQ || xySq * 4.0f < az * az) {
      return currentRotation;
    }
    double angleDeg = Math.toDegrees(Math.atan2(ax, ay));
    if (angleDeg < 0.0) {
      angleDeg += 360.0;
    }
    if (currentRotation >= 0 && currentRotation <= 3) {
      double centerDeg = currentRotation * 90.0;
      double diff = Math.abs(angleDeg - centerDeg);
      if (diff > 180.0) {
        diff = 360.0 - diff;
      }
      if (diff <= HYSTERESIS_KEEP_RADIUS_DEG) {
        return currentRotation;
      }
    }
    return ((int) Math.floor((angleDeg + 45.0) / 90.0)) & 3;
  }

  private void start() {
    if (cameraManager == null) {
      System.err.println("ERROR: CameraManager unavailable");
      System.err.flush();
      System.exit(4);
      return;
    }

    startStdinWatchdog();
    initialCamerasJson = buildCamerasJson();
    refreshDisplay(false);

    if (displayManager != null) {
      displayManager.registerDisplayListener(displayListener, mainHandler);
    }

    // registerAvailabilityCallback enqueues initial camera states onto mainHandler synchronously.
    cameraManager.registerAvailabilityCallback(availabilityCallback, mainHandler);
    mainHandler.post(
        new Runnable() {
          @Override
          public void run() {
            availabilitySettled = true;
            maybeEmitReady();
          }
        });

    if (sensorMode != SENSOR_MODE_OFF && accelerometer != null) {
      oneShotSensorPending = true;
      updateSensorRegistration();
      mainHandler.postDelayed(
          new Runnable() {
            @Override
            public void run() {
              if (!initialSensorDone) {
                oneShotSensorPending = false;
                initialSensorDone = true;
                maybeEmitReady();
              }
            }
          },
          INITIAL_SENSOR_TIMEOUT_MS);
    } else {
      initialSensorDone = true;
      maybeEmitReady();
    }
  }

  private void maybeEmitReady() {
    if (readyEmitted || !availabilitySettled || !initialSensorDone) {
      return;
    }
    readyEmitted = true;

    StringBuilder sb = new StringBuilder(256);
    sb.append("{\"type\":\"ready\",\"monoMs\":");
    sb.append(SystemClock.elapsedRealtime());
    sb.append(",\"cameras\":");
    sb.append(initialCamerasJson);
    sb.append(",\"display\":");
    if (displayWidth > 0 && displayHeight > 0 && displayRotation >= 0) {
      sb.append("{\"width\":")
          .append(displayWidth)
          .append(",\"height\":")
          .append(displayHeight)
          .append(",\"rotation\":")
          .append(displayRotation)
          .append('}');
    } else {
      sb.append("null");
    }
    sb.append(",\"inUseIds\":[");
    boolean first = true;
    for (String id : inUseIds) {
      if (!first) sb.append(',');
      first = false;
      appendJsonString(sb, id);
    }
    sb.append("],\"physicalRotation\":");
    if (physicalRotation >= 0) {
      sb.append(physicalRotation);
    } else {
      sb.append("null");
    }
    sb.append('}');
    emitLine(sb.toString());

    updateSensorRegistration();
  }

  private void updateSensorRegistration() {
    if (sensorManager == null || accelerometer == null) return;
    boolean wantRegistered =
        sensorMode == SENSOR_MODE_ON
            || (sensorMode == SENSOR_MODE_AUTO && (!inUseIds.isEmpty() || oneShotSensorPending));
    if (wantRegistered == sensorRegistered) return;
    if (wantRegistered) {
      sensorRegistered =
          sensorManager.registerListener(
              sensorListener, accelerometer, ACCEL_SAMPLING_PERIOD_US, mainHandler);
    } else {
      sensorManager.unregisterListener(sensorListener);
      sensorRegistered = false;
    }
  }

  private void triggerOneShotSensorSample() {
    if (sensorManager == null || accelerometer == null) return;
    if (sensorMode != SENSOR_MODE_AUTO || !inUseIds.isEmpty() || sensorRegistered) return;
    oneShotSensorPending = true;
    updateSensorRegistration();
    mainHandler.removeCallbacks(oneShotTimeoutRunnable);
    mainHandler.postDelayed(oneShotTimeoutRunnable, ONE_SHOT_SENSOR_TIMEOUT_MS);
  }

  private void refreshDisplay(boolean emitIfChanged) {
    if (displayManager == null) return;
    Display display = displayManager.getDisplay(Display.DEFAULT_DISPLAY);
    if (display == null) return;
    Display.Mode mode = display.getMode();
    int w = mode != null ? mode.getPhysicalWidth() : -1;
    int h = mode != null ? mode.getPhysicalHeight() : -1;
    int rot = display.getRotation();
    if (rot < 0 || rot > 3) rot = 0;

    boolean changed = w != displayWidth || h != displayHeight || rot != displayRotation;
    if (!changed) return;

    displayWidth = w;
    displayHeight = h;
    displayRotation = rot;
    if (emitIfChanged && readyEmitted && w > 0 && h > 0) {
      StringBuilder sb = new StringBuilder(96);
      sb.append("{\"type\":\"display\",\"width\":")
          .append(w)
          .append(",\"height\":")
          .append(h)
          .append(",\"rotation\":")
          .append(rot)
          .append(",\"monoMs\":")
          .append(SystemClock.elapsedRealtime())
          .append('}');
      emitLine(sb.toString());
      triggerOneShotSensorSample();
    }
  }

  private String buildCamerasJson() {
    StringBuilder sb = new StringBuilder(256);
    sb.append('[');
    try {
      String[] ids = cameraManager.getCameraIdList();
      boolean first = true;
      for (String id : ids) {
        if (id == null) continue;
        if (!first) sb.append(',');
        first = false;
        appendCameraMetadata(sb, id);
      }
    } catch (Throwable ignored) {
      // Leave empty camera list if enumeration fails transiently.
    }
    sb.append(']');
    return sb.toString();
  }

  private void appendCameraMetadata(StringBuilder sb, String id) {
    String facing = "unknown";
    Integer sensorOrientation = null;
    Rect activeArray = null;
    Range<Integer>[] fpsRanges = null;
    try {
      CameraCharacteristics chars = cameraManager.getCameraCharacteristics(id);
      Integer lensFacing = chars.get(CameraCharacteristics.LENS_FACING);
      if (lensFacing != null) {
        if (lensFacing == CameraCharacteristics.LENS_FACING_BACK) {
          facing = "back";
        } else if (lensFacing == CameraCharacteristics.LENS_FACING_FRONT) {
          facing = "front";
        } else if (lensFacing == CameraCharacteristics.LENS_FACING_EXTERNAL) {
          facing = "external";
        }
      }
      sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION);
      activeArray = chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
      fpsRanges = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
    } catch (Throwable ignored) {
      // Keep partial metadata if characteristics query fails.
    }

    sb.append("{\"id\":");
    appendJsonString(sb, id);
    sb.append(",\"facing\":");
    appendJsonString(sb, facing);
    sb.append(",\"sensorOrientation\":");
    sb.append(sensorOrientation != null ? sensorOrientation.intValue() : "null");
    sb.append(",\"activeArray\":");
    if (activeArray != null && activeArray.width() > 0 && activeArray.height() > 0) {
      sb.append("{\"width\":")
          .append(activeArray.width())
          .append(",\"height\":")
          .append(activeArray.height())
          .append('}');
    } else {
      sb.append("null");
    }
    sb.append(",\"fpsRanges\":[");
    if (fpsRanges != null) {
      boolean firstRange = true;
      for (Range<Integer> range : fpsRanges) {
        if (range == null) continue;
        if (!firstRange) sb.append(',');
        firstRange = false;
        sb.append('[')
            .append(range.getLower().intValue())
            .append(',')
            .append(range.getUpper().intValue())
            .append(']');
      }
    }
    sb.append("]}");
  }

  private void emitCameraEvent(String cameraId, boolean available) {
    StringBuilder sb = new StringBuilder(80);
    sb.append("{\"type\":\"camera\",\"id\":");
    appendJsonString(sb, cameraId);
    sb.append(",\"available\":")
        .append(available ? "true" : "false")
        .append(",\"monoMs\":")
        .append(SystemClock.elapsedRealtime())
        .append('}');
    emitLine(sb.toString());
  }

  private void emitRotationEvent(int rotation) {
    StringBuilder sb = new StringBuilder(64);
    sb.append("{\"type\":\"rotation\",\"physicalRotation\":")
        .append(rotation)
        .append(",\"monoMs\":")
        .append(SystemClock.elapsedRealtime())
        .append('}');
    emitLine(sb.toString());
  }

  private void emitLine(String jsonLine) {
    synchronized (STDOUT_LOCK) {
      System.out.println(jsonLine);
      System.out.flush();
      if (System.out.checkError()) {
        shutdown(0);
      }
    }
  }

  private void startStdinWatchdog() {
    Thread stdinThread =
        new Thread(
            new Runnable() {
              @Override
              public void run() {
                try (BufferedReader reader =
                    new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                  String line;
                  while ((line = reader.readLine()) != null) {
                    String cmd = line.trim();
                    if (cmd.isEmpty()) continue;
                    if ("STOP".equalsIgnoreCase(cmd)) {
                      shutdown(0);
                      return;
                    }
                    if ("SENSOR ON".equalsIgnoreCase(cmd)) {
                      setSensorModeAsync(SENSOR_MODE_ON);
                    } else if ("SENSOR AUTO".equalsIgnoreCase(cmd)) {
                      setSensorModeAsync(SENSOR_MODE_AUTO);
                    } else if ("SENSOR OFF".equalsIgnoreCase(cmd)) {
                      setSensorModeAsync(SENSOR_MODE_OFF);
                    }
                  }
                } catch (IOException ignored) {
                  // Treat stdin error like EOF and exit cleanly.
                }
                shutdown(0);
              }
            },
            "camera-watcher-stdin");
    stdinThread.setDaemon(true);
    stdinThread.start();
  }

  private void setSensorModeAsync(final int nextMode) {
    mainHandler.post(
        new Runnable() {
          @Override
          public void run() {
            sensorMode = nextMode;
            oneShotSensorPending = false;
            mainHandler.removeCallbacks(oneShotTimeoutRunnable);
            updateSensorRegistration();
          }
        });
  }

  private void shutdown(int exitCode) {
    if (!shuttingDown.compareAndSet(false, true)) return;
    try {
      if (sensorManager != null && sensorRegistered) {
        sensorManager.unregisterListener(sensorListener);
      }
    } catch (Throwable ignored) {
    }
    try {
      if (cameraManager != null) {
        cameraManager.unregisterAvailabilityCallback(availabilityCallback);
      }
    } catch (Throwable ignored) {
    }
    try {
      if (displayManager != null) {
        displayManager.unregisterDisplayListener(displayListener);
      }
    } catch (Throwable ignored) {
    }
    System.exit(exitCode);
  }

  private static void appendJsonString(StringBuilder sb, String value) {
    sb.append('"');
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      switch (c) {
        case '"':
          sb.append("\\\"");
          break;
        case '\\':
          sb.append("\\\\");
          break;
        case '\b':
          sb.append("\\b");
          break;
        case '\f':
          sb.append("\\f");
          break;
        case '\n':
          sb.append("\\n");
          break;
        case '\r':
          sb.append("\\r");
          break;
        case '\t':
          sb.append("\\t");
          break;
        default:
          if (c < 0x20) {
            sb.append(String.format("\\u%04x", (int) c));
          } else {
            sb.append(c);
          }
          break;
      }
    }
    sb.append('"');
  }
}
