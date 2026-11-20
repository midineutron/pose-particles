/** Song PCM: the full decoded song at its native sample rate (no resampling, sample-exact length). */
import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';

export interface SongPcm {
  readonly sampleRate: number;
  /** Planar float channels, all of length sampleCount. */
  readonly channels: readonly Float32Array[];
  readonly sampleCount: number;
}

export function pcmFromChannels(channels: readonly Float32Array[], sampleRate: number): SongPcm {
  if (channels.length === 0) throw new RangeError('at least one channel required');
  const n = channels[0]!.length;
  if (channels.some((c) => c.length !== n)) throw new RangeError('channel lengths differ');
  return { sampleRate, channels, sampleCount: n };
}

/** Planar copy of samples [start, end) laid out plane after plane (AudioData 'f32-planar'). */
export function planarSlice(pcm: SongPcm, start: number, end: number): Float32Array<ArrayBuffer> {
  const n = end - start;
  const out = new Float32Array(n * pcm.channels.length);
  pcm.channels.forEach((c, i) => out.set(c.subarray(start, end), i * n));
  return out;
}

/** Decode a song file at its native sample rate via mediabunny (WAV, MP3, AAC, FLAC, ...). */
export async function decodeSong(file: Blob): Promise<SongPcm> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('no audio track');
    const parts: Float32Array[][] = [];
    let total = 0;
    let sampleRate = 0;
    let numberOfChannels = 0;
    for await (const s of new AudioSampleSink(track).samples()) {
      sampleRate = s.sampleRate;
      numberOfChannels = s.numberOfChannels;
      const planes: Float32Array[] = [];
      for (let ch = 0; ch < s.numberOfChannels; ch++) {
        const p = new Float32Array(s.numberOfFrames);
        s.copyTo(p, { planeIndex: ch, format: 'f32-planar' });
        planes.push(p);
      }
      total += s.numberOfFrames;
      parts.push(planes);
      s.close();
    }
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(total));
    let at = 0;
    for (const planes of parts) {
      planes.forEach((p, ch) => channels[ch]!.set(p, at));
      at += planes[0]!.length;
    }
    return pcmFromChannels(channels, sampleRate);
  } finally {
    input.dispose();
  }
}
