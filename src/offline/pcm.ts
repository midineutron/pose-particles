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

/**
 * Decode a song file at its native sample rate via mediabunny (WAV, MP3, AAC, FLAC, ...).
 * Decoded chunks are placed by their timestamps on a [0, track duration) grid:
 * AAC priming packets come out with negative timestamps (mediabunny applies the
 * MP4 edit list), so samples before t = 0 are dropped, and the trailing padding
 * past the (edit-list) duration is cut. That matches what HTMLAudioElement plays
 * in preview, so an A/V offset calibrated there holds in the render.
 */
export async function decodeSong(file: Blob): Promise<SongPcm> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('no audio track');
    const durationSec = await track.computeDuration();
    let channels: Float32Array[] | null = null;
    let sampleRate = 0;
    let total = 0;
    for await (const s of new AudioSampleSink(track).samples()) {
      try {
        if (!channels) {
          sampleRate = s.sampleRate;
          total = Math.round(durationSec * sampleRate);
          channels = Array.from({ length: s.numberOfChannels }, () => new Float32Array(total));
        }
        const start = Math.round(s.timestamp * sampleRate);
        const from = Math.max(0, -start);
        const to = Math.min(s.numberOfFrames, total - start);
        if (to <= from) continue;
        const plane = new Float32Array(s.numberOfFrames);
        for (let ch = 0; ch < channels.length; ch++) {
          s.copyTo(plane, { planeIndex: Math.min(ch, s.numberOfChannels - 1), format: 'f32-planar' });
          channels[ch]!.set(plane.subarray(from, to), start + from);
        }
      } finally {
        s.close();
      }
    }
    if (!channels) throw new Error('no audio samples decoded');
    return pcmFromChannels(channels, sampleRate);
  } finally {
    input.dispose();
  }
}
