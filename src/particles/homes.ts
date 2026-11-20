import type { PoseMask } from '../core';

/** Max candidate cells uploaded per mask. Bounds CPU scan and upload size regardless of mask resolution. */
export const MAX_CANDIDATES = 1 << 16;

export interface MaskCandidates {
  /** Cell grid size; each cell is `stride` x `stride` mask pixels. */
  readonly gridW: number;
  readonly gridH: number;
  readonly stride: number;
  /** Cell size in mask uv units. */
  readonly cellU: number;
  readonly cellV: number;
  /** Foreground cells packed as x | (y << 16); first `count` entries are valid. */
  readonly cells: Uint32Array;
  readonly count: number;
  /** Downsampled mask (gridW * gridH, 0..255), one center sample per cell. Used for in-mask tests on GPU. */
  readonly grid: Uint8Array;
}

/**
 * Compact a segmentation mask into a list of foreground cells, in row-major
 * scan order (deterministic). The GPU picks a cell per particle with a seeded
 * hash and jitters inside it, so home sampling is exact (no rejection, no
 * atomics) and costs O(grid) on the CPU.
 */
export function buildCandidates(mask: PoseMask, threshold = 128, maxCells = MAX_CANDIDATES, out?: Uint32Array): MaskCandidates {
  const { width: w, height: h, data } = mask;
  const stride = Math.max(1, Math.ceil(Math.sqrt((w * h) / maxCells)));
  const gridW = Math.ceil(w / stride);
  const gridH = Math.ceil(h / stride);
  const cells = out && out.length >= gridW * gridH ? out : new Uint32Array(gridW * gridH);
  const grid = new Uint8Array(gridW * gridH);
  const half = stride >> 1;
  let count = 0;
  for (let cy = 0; cy < gridH; cy++) {
    const py = Math.min(h - 1, cy * stride + half);
    for (let cx = 0; cx < gridW; cx++) {
      const px = Math.min(w - 1, cx * stride + half);
      const v = data[py * w + px]!;
      grid[cy * gridW + cx] = v;
      if (v >= threshold) cells[count++] = cx | (cy << 16);
    }
  }
  return { gridW, gridH, stride, cellU: stride / w, cellV: stride / h, cells, count, grid };
}
