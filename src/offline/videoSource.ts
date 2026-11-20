/**
 * Streaming, VFR-aware source video reader (mediabunny demux + WebCodecs decode).
 *
 * frameAt(tUs) takes monotonically increasing source times and returns the
 * latest decoded frame with timestamp <= t, or null before the first frame.
 * After the last frame it holds (default) or loops. Only the current frame and
 * one look-ahead frame are held here (mediabunny decodes a small bounded window
 * ahead); every VideoFrame is closed when superseded or on dispose().
 */
import { ALL_FORMATS, BlobSource, Input, VideoSampleSink, type InputVideoTrack, type Source } from 'mediabunny';
import { FrameStepper, type StepperSource } from './frameStepper';
import { loopPosition, secToUs, type VideoEndMode } from './timing';

export interface SourceFrame {
  /** Borrowed: valid until the next frameAt() or dispose(). Do not close. */
  readonly frame: VideoFrame;
  /** Source presentation timestamp, integer microseconds. */
  readonly timestampUs: number;
  /** Changes whenever a different decoded frame is returned (including each loop pass). */
  readonly serial: number;
  /** Loop iteration (0 unless endMode = 'loop'). */
  readonly cycle: number;
}

interface Item {
  frame: VideoFrame;
  timestampUs: number;
}

/** Live VideoFrames created by this module (leak accounting for tests). */
export const videoFrameStats = { open: 0, opened: 0 };

function trackSource(track: InputVideoTrack, startSec: number): StepperSource<Item> {
  const iter = new VideoSampleSink(track).samples(startSec);
  return {
    async next() {
      const r = await iter.next();
      if (r.done) return null;
      const sample = r.value;
      const frame = sample.toVideoFrame();
      const timestampUs = secToUs(sample.timestamp);
      sample.close();
      videoFrameStats.open++;
      videoFrameStats.opened++;
      return { frame, timestampUs };
    },
    timestampUs: (it) => it.timestampUs,
    close(it) {
      it.frame.close();
      videoFrameStats.open--;
    },
    async stop() {
      await iter.return(undefined);
    },
  };
}

export class VideoFrameSource {
  private stepper: FrameStepper<Item> | null = null;
  private cycle = 0;
  private serialBase = 0;
  private lastQueryUs = Number.NEGATIVE_INFINITY;

  private constructor(
    private readonly input: Input,
    private readonly track: InputVideoTrack,
    /** First frame timestamp, microseconds. */
    readonly firstUs: number,
    /** End of the last frame (first frame start + duration), microseconds. */
    readonly endUs: number,
    readonly width: number,
    readonly height: number,
    readonly endMode: VideoEndMode,
  ) {}

  static async open(src: Blob | Source, endMode: VideoEndMode = 'hold'): Promise<VideoFrameSource> {
    const input = new Input({ source: src instanceof Blob ? new BlobSource(src) : src, formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) {
      input.dispose();
      throw new Error('no video track');
    }
    if (!(await track.canDecode())) {
      input.dispose();
      throw new Error(`cannot decode video codec ${(await track.getCodec()) ?? 'unknown'}`);
    }
    const first = secToUs(await track.getFirstTimestamp());
    // computeDuration() is the end timestamp of the last frame.
    const end = secToUs(await track.computeDuration());
    const [w, h] = [await track.getSquarePixelWidth(), await track.getSquarePixelHeight()];
    return new VideoFrameSource(input, track, first, end, w, h, endMode);
  }

  /** Duration of one pass, microseconds. */
  get durationUs(): number {
    return this.endUs - this.firstUs;
  }

  /** Number of frames in the track (from the container index; no decode). */
  async frameCount(): Promise<number> {
    return (await this.track.computePacketStats()).packetCount;
  }

  /**
   * Every source frame in presentation order from the first, on its own decode
   * stream (independent of frameAt()). Each frame is borrowed until the
   * iteration advances and is closed then, or when the loop exits early.
   */
  async *frames(): AsyncGenerator<{ frame: VideoFrame; timestampUs: number }> {
    const src = trackSource(this.track, this.firstUs / 1e6);
    try {
      for (;;) {
        const it = await src.next();
        if (!it) return;
        try {
          yield it;
        } finally {
          src.close(it);
        }
      }
    } finally {
      await src.stop?.();
    }
  }

  /** Latest frame at or before source time tUs (monotonic queries only). */
  async frameAt(tUs: number): Promise<SourceFrame | null> {
    if (tUs < this.lastQueryUs) throw new RangeError(`non-monotonic source time ${tUs} < ${this.lastQueryUs}`);
    this.lastQueryUs = tUs;
    let t = tUs;
    if (this.endMode === 'loop') {
      const pos = loopPosition(tUs, this.firstUs, this.durationUs);
      if (!pos) return null;
      if (pos.cycle !== this.cycle) {
        await this.resetStepper();
        this.cycle = pos.cycle;
      }
      t = pos.timeUs;
    }
    if (!this.stepper) this.stepper = new FrameStepper(trackSource(this.track, this.firstUs / 1e6));
    const it = await this.stepper.at(t);
    if (!it) return null;
    return { frame: it.frame, timestampUs: it.timestampUs, serial: this.serialBase + this.stepper.serial, cycle: this.cycle };
  }

  private async resetStepper(): Promise<void> {
    if (!this.stepper) return;
    this.serialBase += this.stepper.serial;
    await this.stepper.dispose();
    this.stepper = null;
  }

  async dispose(): Promise<void> {
    await this.resetStepper();
    this.input.dispose();
  }
}
