/** Rendered output destination: offline encoder (WebCodecs + MP4 to disk) or screen (live / preview). */

export interface SinkInfo {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  /** Known total frame count (offline), or null (live). */
  readonly totalFrames: number | null;
}

export interface SinkFrame {
  readonly frameIndex: number;
  /** frameToTimestampUs(frameIndex, fps). */
  readonly timestampUs: number;
  /** The canvas holding the finished frame. Read synchronously or copy before resolving. */
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
}

export interface FrameSink {
  begin(info: SinkInfo): Promise<void>;
  /** Resolve when the sink can accept the next frame (backpressure for the encoder). */
  writeFrame(frame: SinkFrame): Promise<void>;
  /** Flush and finalize (e.g. finish the MP4). */
  end(): Promise<void>;
  /** Cancel and release resources; partial output may be discarded. */
  abort(reason?: unknown): Promise<void>;
}
