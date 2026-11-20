/**
 * AAC encoder delay ("priming") measurement. WebCodecs AAC encoders emit
 * priming samples (2112 on macOS AudioToolbox) but label the first packet
 * timestamp 0, so muxing the chunks as-is shifts the song late by ~44 ms and
 * pads its end. We measure the delay once per config by encoding an impulse
 * and decoding it back, then mux with timestamps (k * 1024 - priming) / sr; the
 * negative first timestamp makes mediabunny write an edit list that trims it.
 */
const cache = new Map<string, Promise<number>>();

export const AAC_FRAME = 1024;
/** Largest plausible AAC encoder delay (2112 on macOS, 1024 for ffmpeg/FDK). */
export const MAX_AAC_PRIMING = 4096;

/** Sanity clamp for a measured priming: a decoder that adds its own delay would otherwise shift the song. */
export function clampAacPriming(samples: number): number {
  return Math.min(MAX_AAC_PRIMING, Math.max(0, Math.round(samples)));
}

export function measureAacPriming(config: AudioEncoderConfig): Promise<number> {
  const key = `${config.codec}/${config.sampleRate}/${config.numberOfChannels}/${config.bitrate ?? ''}`;
  let p = cache.get(key);
  if (!p) {
    p = measure(config);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

async function measure(config: AudioEncoderConfig): Promise<number> {
  const { sampleRate, numberOfChannels } = config;
  const n = 16 * AAC_FRAME;
  const at = 8 * AAC_FRAME;
  const chunks: EncodedAudioChunk[] = [];
  let decoderConfig: AudioDecoderConfig | undefined;
  let err: unknown = null;
  const enc = new AudioEncoder({
    output: (c, m) => {
      chunks.push(c);
      if (m?.decoderConfig) decoderConfig = m.decoderConfig;
    },
    error: (e) => (err = e),
  });
  enc.configure(config);
  const data = new Float32Array(n * numberOfChannels);
  for (let ch = 0; ch < numberOfChannels; ch++) data[ch * n + at] = 1;
  const ad = new AudioData({ format: 'f32-planar', sampleRate, numberOfFrames: n, numberOfChannels, timestamp: 0, data });
  enc.encode(ad);
  ad.close();
  await enc.flush();
  enc.close();
  if (err) throw err;
  if (!decoderConfig) throw new Error('AAC encoder produced no decoder config');

  let pos = 0;
  let best = -1;
  let bestAbs = 0;
  const dec = new AudioDecoder({
    output: (a) => {
      const f = new Float32Array(a.numberOfFrames);
      a.copyTo(f, { planeIndex: 0, format: 'f32-planar' });
      for (let i = 0; i < f.length; i++) {
        const v = Math.abs(f[i]!);
        if (v > bestAbs) [bestAbs, best] = [v, pos + i];
      }
      pos += a.numberOfFrames;
      a.close();
    },
    error: (e) => (err = e),
  });
  dec.configure(decoderConfig);
  for (const c of chunks) dec.decode(c);
  await dec.flush();
  dec.close();
  if (err) throw err;
  if (best < 0) throw new Error('AAC priming calibration failed (no decoded output)');
  // Raw value; the caller clamps it to [0, MAX_AAC_PRIMING] and reports both.
  return best - at;
}
