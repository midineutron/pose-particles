/**
 * FrameSink that encodes H.264 High (WebCodecs VideoEncoder) + AAC-LC
 * (AudioEncoder) and muxes MP4 with mediabunny into a RenderTarget.
 *
 * Audio is fed in lockstep with video: after frame i, PCM up to
 * frameToSample(i + 1) has been submitted, so the muxer interleaves without
 * buffering the whole song. end() submits the remaining samples so the full
 * song is encoded sample-exact. Every VideoFrame created here is closed right
 * after encode(); writeFrame() awaits encoder and muxer backpressure, so
 * memory stays flat regardless of song length.
 */
import { EncodedAudioPacketSource, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output } from 'mediabunny';
import { frameDurationUs, frameToSample, type FrameSink, type SinkFrame, type SinkInfo } from '../core';
import { AAC_FRAME, clampAacPriming, measureAacPriming } from './aacPriming';
import { avcCodecString, defaultVideoBitrate } from './codec';
import { planarSlice, type SongPcm } from './pcm';
import type { RenderTarget } from './targets';

export interface Mp4SinkOptions {
  readonly target: RenderTarget;
  /** Full song PCM, or null for a video-only file. */
  readonly audio: SongPcm | null;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
  /** Keyframe interval in seconds (default 2). */
  readonly keyframeIntervalSec?: number;
  /** Max queued frames per encoder before writeFrame() waits (default 4). */
  readonly maxQueue?: number;
  /** Max outstanding muxer writes before writeFrame() waits (default 16). */
  readonly maxPendingMux?: number;
  /**
   * Called synchronously with each captured VideoFrame, before it is encoded
   * and closed (tests: hash exactly the surface that gets encoded). Borrowed:
   * clone() it to keep it past the call.
   */
  readonly onCapture?: (frame: VideoFrame, frameIndex: number) => void;
}

const AAC_CODEC = 'mp4a.40.2';

function waitDequeue(enc: VideoEncoder | AudioEncoder): Promise<void> {
  return new Promise((resolve) => enc.addEventListener('dequeue', () => resolve(), { once: true }));
}

export class Mp4EncoderSink implements FrameSink {
  private output: Output | null = null;
  private video: VideoEncoder | null = null;
  private audio: AudioEncoder | null = null;
  private videoSrc: EncodedVideoPacketSource | null = null;
  private audioSrc: EncodedAudioPacketSource | null = null;
  private info: SinkInfo | null = null;
  private error: unknown = null;
  private muxChain: Promise<void> = Promise.resolve();
  private pendingMux = 0;
  private audioSamplesSent = 0;
  private finished = false;
  /** AAC encoder delay in samples (measured, clamped to [0, MAX_AAC_PRIMING]). */
  private priming = 0;
  /** AAC priming as measured and as applied (null until begin() configures audio). */
  aacPriming: { measured: number; applied: number } | null = null;
  /** Index of the next AAC packet in output order. */
  private audioPacketIndex = 0;
  /** Last audio packet, held back so its duration can be trimmed to the song end. */
  private heldAudio: { data: Uint8Array; start: number; meta: EncodedAudioChunkMetadata | undefined } | null = null;
  /** Codec string actually configured (for reporting). */
  videoCodec = '';
  /**
   * Wall-clock profile (reporting only): captureMs = VideoFrame from canvas +
   * encode() submit (includes waiting for the GPU frame), waitMs = encoder and
   * muxer backpressure.
   */
  readonly timing = { captureMs: 0, waitMs: 0 };

  constructor(private readonly opts: Mp4SinkOptions) {}

  async begin(info: SinkInfo): Promise<void> {
    this.info = info;
    const { width, height, fps } = info;
    const vConfig: VideoEncoderConfig = {
      codec: avcCodecString(width, height, fps),
      width,
      height,
      framerate: fps,
      bitrate: this.opts.videoBitrate ?? defaultVideoBitrate(width, height, fps),
      bitrateMode: 'variable',
      latencyMode: 'quality',
      avc: { format: 'avc' },
    };
    const vs = await VideoEncoder.isConfigSupported(vConfig);
    if (!vs.supported) throw new Error(`VideoEncoder does not support ${vConfig.codec} ${width}x${height}@${fps}`);
    this.videoCodec = vConfig.codec;

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: this.opts.target.target });
    this.output = output;
    this.videoSrc = new EncodedVideoPacketSource('avc');
    output.addVideoTrack(this.videoSrc, { frameRate: fps });

    const pcm = this.opts.audio;
    if (pcm) {
      const aConfig: AudioEncoderConfig = {
        codec: AAC_CODEC,
        sampleRate: pcm.sampleRate,
        numberOfChannels: pcm.channels.length,
        bitrate: this.opts.audioBitrate ?? 192_000,
      };
      const as = await AudioEncoder.isConfigSupported(aConfig);
      if (!as.supported) throw new Error(`AudioEncoder does not support AAC ${pcm.sampleRate} Hz x${pcm.channels.length}`);
      const measured = await measureAacPriming(aConfig);
      this.priming = clampAacPriming(measured);
      this.aacPriming = { measured, applied: this.priming };
      if (this.priming !== measured) console.warn(`AAC priming ${measured} samples is out of range; using ${this.priming}`);
      this.audioSrc = new EncodedAudioPacketSource('aac');
      output.addAudioTrack(this.audioSrc);
      this.audio = new AudioEncoder({
        output: (chunk, meta) => this.onAudioChunk(chunk, meta),
        error: (e) => (this.error ??= e),
      });
      this.audio.configure(aConfig);
    }

    this.video = new VideoEncoder({
      output: (chunk, meta) => this.mux(this.videoSrc!, EncodedPacket.fromEncodedChunk(chunk), meta),
      error: (e) => (this.error ??= e),
    });
    this.video.configure(vConfig);
    await output.start();
  }

  private mux(
    src: EncodedVideoPacketSource | EncodedAudioPacketSource,
    packet: EncodedPacket,
    meta: EncodedVideoChunkMetadata | EncodedAudioChunkMetadata | undefined,
  ): void {
    this.pendingMux++;
    this.muxChain = this.muxChain
      .then(() => (src as EncodedVideoPacketSource).add(packet, meta as EncodedVideoChunkMetadata | undefined))
      .catch((e: unknown) => {
        this.error ??= e;
      })
      .finally(() => this.pendingMux--);
  }

  /**
   * Re-time AAC packets sample-exactly: packet k covers song samples
   * [k * 1024 - priming, +1024). Packets entirely past the song end are
   * dropped; the last kept one is trimmed in end() so the track lasts exactly
   * sampleCount samples.
   */
  private onAudioChunk(chunk: EncodedAudioChunk, meta: EncodedAudioChunkMetadata | undefined): void {
    const pcm = this.opts.audio!;
    const start = this.audioPacketIndex++ * AAC_FRAME - this.priming;
    if (start >= pcm.sampleCount) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.flushHeldAudio(AAC_FRAME);
    this.heldAudio = { data, start, meta };
  }

  private flushHeldAudio(durationSamples: number): void {
    const h = this.heldAudio;
    if (!h) return;
    this.heldAudio = null;
    const sr = this.opts.audio!.sampleRate;
    this.mux(this.audioSrc!, new EncodedPacket(h.data, 'key', h.start / sr, durationSamples / sr), h.meta);
  }

  private check(): void {
    if (this.error) throw this.error instanceof Error ? this.error : new Error(String(this.error));
  }

  /** Submit PCM samples [audioSamplesSent, until) to the AudioEncoder. */
  private sendAudio(until: number): void {
    const pcm = this.opts.audio;
    if (!pcm || !this.audio) return;
    const end = Math.min(until, pcm.sampleCount);
    if (end <= this.audioSamplesSent) return;
    const start = this.audioSamplesSent;
    const data = new AudioData({
      format: 'f32-planar',
      sampleRate: pcm.sampleRate,
      numberOfFrames: end - start,
      numberOfChannels: pcm.channels.length,
      timestamp: Math.round((start * 1_000_000) / pcm.sampleRate),
      data: planarSlice(pcm, start, end),
    });
    this.audio.encode(data);
    data.close();
    this.audioSamplesSent = end;
  }

  async writeFrame(frame: SinkFrame): Promise<void> {
    this.check();
    const info = this.info;
    if (!info || !this.video) throw new Error('Mp4EncoderSink.writeFrame before begin');
    const t0 = performance.now();
    const vf = new VideoFrame(frame.canvas, { timestamp: frame.timestampUs, duration: frameDurationUs(info.fps) });
    try {
      this.opts.onCapture?.(vf, frame.frameIndex);
      const kfEvery = Math.max(1, Math.round((this.opts.keyframeIntervalSec ?? 2) * info.fps));
      this.video.encode(vf, { keyFrame: frame.frameIndex % kfEvery === 0 });
    } finally {
      vf.close();
    }
    if (this.opts.audio) this.sendAudio(frameToSample(frame.frameIndex + 1, info.fps, this.opts.audio.sampleRate));
    const t1 = performance.now();

    const maxQ = this.opts.maxQueue ?? 4;
    while (this.video.encodeQueueSize > maxQ) await waitDequeue(this.video);
    while (this.audio && this.audio.encodeQueueSize > maxQ) await waitDequeue(this.audio);
    if (this.pendingMux > (this.opts.maxPendingMux ?? 16)) await this.muxChain;
    this.timing.captureMs += t1 - t0;
    this.timing.waitMs += performance.now() - t1;
    this.check();
  }

  async end(): Promise<void> {
    if (!this.output || !this.video) throw new Error('Mp4EncoderSink.end before begin');
    if (this.opts.audio) this.sendAudio(this.opts.audio.sampleCount);
    await this.video.flush();
    if (this.audio) {
      await this.audio.flush();
      const h = this.heldAudio;
      if (h) this.flushHeldAudio(Math.min(AAC_FRAME, this.opts.audio!.sampleCount - h.start));
    }
    await this.muxChain;
    this.check();
    this.video.close();
    this.audio?.close();
    await this.output.finalize();
    this.finished = true;
  }

  async abort(_reason?: unknown): Promise<void> {
    if (this.finished) return;
    for (const enc of [this.video, this.audio]) {
      if (enc && enc.state !== 'closed') enc.close();
    }
    // Abort the byte stream first so nothing partial is committed, then release the muxer.
    await this.opts.target.discard();
    if (this.output && this.output.state !== 'canceled' && this.output.state !== 'finalized') {
      await this.output.cancel().catch(() => {});
    }
    this.finished = true;
  }
}
