/**
 * Binary encoding of a PoseFrame for the cache. Landmarks are stored raw
 * (float32); the mask is deflate-compressed (CompressionStream), which shrinks
 * a 256x144 person mask from 36 KB to a few KB (mostly 0 / 255 runs).
 *
 * Layout (little-endian): magic u32, version u32, sourceTimestampUs f64,
 * personCount u32, landmarkFloats u32, maskW u32, maskH u32, maskBytes u32,
 * sourceWidth u32, sourceHeight u32, then landmarks, then compressed mask.
 *
 * Bump VERSION whenever the layout or PoseFrame shape changes: old entries
 * then fail the version check and CachedPoseProvider treats them as misses.
 */
import type { PoseFrame, PoseMask } from '../core';

const MAGIC = 0x31465050; // 'PPF1'
const VERSION = 2;
const HEADER = 48;

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

export async function encodePoseFrame(f: PoseFrame): Promise<ArrayBuffer> {
  const mask = f.mask ? await pipe(f.mask.data, new CompressionStream('deflate')) : new Uint8Array(0);
  const lmBytes = f.landmarks.length * 4;
  const buf = new ArrayBuffer(HEADER + lmBytes + mask.length);
  const v = new DataView(buf);
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, VERSION, true);
  v.setFloat64(8, f.sourceTimestampUs, true);
  v.setUint32(16, f.personCount, true);
  v.setUint32(20, f.landmarks.length, true);
  v.setUint32(24, f.mask?.width ?? 0, true);
  v.setUint32(28, f.mask?.height ?? 0, true);
  v.setUint32(32, mask.length, true);
  v.setUint32(36, f.sourceWidth, true);
  v.setUint32(40, f.sourceHeight, true);
  new Float32Array(buf, HEADER, f.landmarks.length).set(f.landmarks);
  new Uint8Array(buf, HEADER + lmBytes).set(mask);
  return buf;
}

/** True when `buf` is a frame in the current encoding (false for older cache versions). */
export function isCurrentPoseEncoding(buf: ArrayBuffer): boolean {
  if (buf.byteLength < HEADER) return false;
  const v = new DataView(buf);
  return v.getUint32(0, true) === MAGIC && v.getUint32(4, true) === VERSION;
}

export async function decodePoseFrame(buf: ArrayBuffer): Promise<PoseFrame> {
  const v = new DataView(buf);
  if (!isCurrentPoseEncoding(buf)) throw new Error('pose cache: bad frame encoding');
  const sourceTimestampUs = v.getFloat64(8, true);
  const personCount = v.getUint32(16, true);
  const n = v.getUint32(20, true);
  const width = v.getUint32(24, true);
  const height = v.getUint32(28, true);
  const maskBytes = v.getUint32(32, true);
  const sourceWidth = v.getUint32(36, true);
  const sourceHeight = v.getUint32(40, true);
  const landmarks = new Float32Array(buf.slice(HEADER, HEADER + n * 4));
  let mask: PoseMask | null = null;
  if (width > 0 && height > 0) {
    const start = HEADER + n * 4;
    const data = await pipe(new Uint8Array(buf, start, maskBytes), new DecompressionStream('deflate'));
    if (data.length !== width * height) throw new Error('pose cache: mask size mismatch');
    mask = { width, height, data };
  }
  return { present: personCount > 0, personCount, landmarks, mask, sourceTimestampUs, sourceWidth, sourceHeight };
}
