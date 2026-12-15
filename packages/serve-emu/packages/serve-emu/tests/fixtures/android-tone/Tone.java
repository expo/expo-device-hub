import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;

/** Plays a 48 kHz stereo sine (args: Hz, ms, right Hz) as app media audio, with app_process. */
public final class Tone {
  public static void main(String[] args) throws Exception {
    int frequency = Integer.parseInt(args[0]);
    int millis = Integer.parseInt(args[1]);
    int right = args.length > 2 ? Integer.parseInt(args[2]) : frequency;
    int rate = 48000;
    int frames = rate * millis / 1000;
    short[] pcm = new short[frames * 2];
    for (int i = 0; i < frames; i++) {
      pcm[2 * i] = (short) Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * frequency * i / rate));
      pcm[2 * i + 1] = (short) Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * right * i / rate));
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
