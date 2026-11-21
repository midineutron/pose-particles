/**
 * Fixed-size ring of recent samples (ms). Percentiles sort a copy of the
 * window once and reuse it until the next push, so the readout's p50 + p99
 * every 250 ms cost one native typed-array sort instead of two comparator sorts.
 */
export class SampleRing {
  private readonly buf: Float64Array;
  private n = 0;
  private i = 0;
  private sorted: Float64Array | null = null;
  constructor(size: number) {
    this.buf = new Float64Array(size);
  }
  push(v: number): void {
    this.buf[this.i] = v;
    this.i = (this.i + 1) % this.buf.length;
    this.n = Math.min(this.n + 1, this.buf.length);
    this.sorted = null;
  }
  values(): number[] {
    return Array.from(this.window());
  }
  clear(): void {
    this.n = this.i = 0;
    this.sorted = null;
  }
  /** Percentile (0..100) of the stored samples, NaN when empty. */
  percentile(p: number): number {
    if (this.n === 0) return NaN;
    const v = (this.sorted ??= this.window().slice().sort());
    return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))]!;
  }
  private window(): Float64Array {
    return this.n < this.buf.length ? this.buf.subarray(0, this.n) : this.buf;
  }
}
