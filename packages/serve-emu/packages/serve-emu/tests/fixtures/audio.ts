/**
 * The strongest frequency in `samples` (48 kHz) between 100 Hz and 4 kHz, in 10 Hz steps.
 * A Goertzel scan is enough for a test tone and needs no FFT library.
 */
export function dominantFrequency(samples: ArrayLike<number>): number {
  let best = 0;
  let bestPower = -1;
  for (let frequency = 100; frequency <= 4_000; frequency += 10) {
    const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / 48_000);
    let previous = 0;
    let beforePrevious = 0;
    for (let index = 0; index < samples.length; index++) {
      const current = samples[index]! + coefficient * previous - beforePrevious;
      beforePrevious = previous;
      previous = current;
    }
    const power =
      previous * previous +
      beforePrevious * beforePrevious -
      coefficient * previous * beforePrevious;
    if (power > bestPower) {
      bestPower = power;
      best = frequency;
    }
  }
  return best;
}

/** One channel (0 left, 1 right) of interleaved stereo samples. */
export function stereoChannel(samples: Int16Array, channel: 0 | 1): Int16Array {
  return samples.filter((_, index) => index % 2 === channel);
}

/** The largest absolute sample in each window of `windowSamples`. */
export function windowPeaks(samples: ArrayLike<number>, windowSamples: number): number[] {
  const peaks: number[] = [];
  for (let start = 0; start < samples.length; start += windowSamples) {
    let peak = 0;
    const end = Math.min(samples.length, start + windowSamples);
    for (let index = start; index < end; index++) peak = Math.max(peak, Math.abs(samples[index]!));
    peaks.push(peak);
  }
  return peaks;
}
