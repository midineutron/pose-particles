/**
 * VFR-aware frame stepper: for monotonically increasing query times, returns
 * the latest source item with timestamp <= t. Pulls from a streaming source and
 * holds at most two items (current + one look-ahead); every item it drops is
 * closed exactly once. After the source ends, the last item is held.
 */
export interface StepperSource<T> {
  /** Next item in presentation order, or null at end of stream. */
  next(): Promise<T | null>;
  timestampUs(item: T): number;
  /** Release the item (VideoFrame.close()). */
  close(item: T): void;
  /** Stop the underlying stream (optional). */
  stop?(): Promise<void> | void;
}

export class FrameStepper<T> {
  private current: T | null = null;
  private lookahead: T | null = null;
  private exhausted = false;
  private lastQueryUs = Number.NEGATIVE_INFINITY;
  private disposed = false;
  /** Increments every time `current` changes; lets callers skip work on held frames. */
  serial = 0;

  constructor(private readonly src: StepperSource<T>) {}

  /** True once the source has ended and no look-ahead item remains. */
  get ended(): boolean {
    return this.exhausted && this.lookahead === null;
  }

  /** Latest item with timestamp <= tUs, or null if none yet. The item is borrowed: valid until the next call. */
  async at(tUs: number): Promise<T | null> {
    if (this.disposed) throw new Error('FrameStepper disposed');
    if (tUs < this.lastQueryUs) throw new RangeError(`non-monotonic query ${tUs} < ${this.lastQueryUs}`);
    this.lastQueryUs = tUs;
    for (;;) {
      if (this.lookahead === null && !this.exhausted) {
        this.lookahead = await this.src.next();
        if (this.lookahead === null) this.exhausted = true;
      }
      if (this.lookahead !== null && this.src.timestampUs(this.lookahead) <= tUs) {
        if (this.current !== null) this.src.close(this.current);
        this.current = this.lookahead;
        this.lookahead = null;
        this.serial++;
        continue;
      }
      return this.current;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.current !== null) this.src.close(this.current);
    if (this.lookahead !== null) this.src.close(this.lookahead);
    this.current = this.lookahead = null;
    await this.src.stop?.();
  }
}
