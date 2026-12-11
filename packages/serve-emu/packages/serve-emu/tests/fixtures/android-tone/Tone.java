import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;

/**
 * Plays a 48 kHz stereo sine as app media audio. The e2e tests run it with app_process, so no
 * APK is installed: adb shell CLASSPATH=/data/local/tmp/serve-emu-tone.dex app_process / Tone 1000 1500
 */
public final class Tone {
  public static void main(String[] args) throws Exception {
    int frequency = Integer.parseInt(args[0]);
    int millis = Integer.parseInt(args[1]);
    int rate = 48000;
    int frames = rate * millis / 1000;
    short[] pcm = new short[frames * 2];
    for (int i = 0; i < frames; i++) {
      short value = (short) Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * frequency * i / rate));
      pcm[2 * i] = value;
      pcm[2 * i + 1] = value;
    }
    AudioTrack track = new AudioTrack.Builder()
        .setAudioAttributes(new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build())
        .setAudioFormat(new AudioFormat.Builder()
            .setSampleRate(rate)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
            .build())
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setBufferSizeInBytes(pcm.length * 2)
        .build();
    track.write(pcm, 0, pcm.length);
    track.play();
    Thread.sleep(millis + 200);
    track.release();
    System.out.println("tone done");
    // AudioTrack leaves a non-daemon thread behind; app_process would never exit without this.
    System.exit(0);
  }
}
