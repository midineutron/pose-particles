/**
 * Binary encoding of a PoseFrame for the cache. Landmarks are stored raw
 * (float32); the mask is deflate-compressed (CompressionStream), which shrinks
 * a 256x144 person mask from 36 KB to a few KB (mostly 0 / 255 runs).
 *
 * Layout (little-endian): magic u32, version u32, sourceTimestampUs f64,
 * personCount u32, landmarkFloats u32, maskW u32, maskH u32, maskBytes u32,
 * then landmarks, then compressed mask.
 */
import type { PoseFrame, PoseMask } from '../core';

const MAGIC = 0x31465050; // 'PPF1'
const VERSION = 1;
const HEADER = 40;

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
  new Float32Array(buf, HEADER, f.landmarks.length).set(f.landmarks);
  new Uint8Array(buf, HEADER + lmBytes).set(mask);
  return buf;
}

export async function decodePoseFrame(buf: ArrayBuffer): Promise<PoseFrame> {
  const v = new DataView(buf);
  if (v.getUint32(0, true) !== MAGIC || v.getUint32(4, true) !== VERSION) throw new Error('pose cache: bad frame encoding');
  const sourceTimestampUs = v.getFloat64(8, true);
  const personCount = v.getUint32(16, true);
  const n = v.getUint32(20, true);
  const width = v.getUint32(24, true);
  const height = v.getUint32(28, true);
  const maskBytes = v.getUint32(32, true);
  const landmarks = new Float32Array(buf.slice(HEADER, HEADER + n * 4));
  let mask: PoseMask | null = null;
  if (width > 0 && height > 0) {
    const start = HEADER + n * 4;
    const data = await pipe(new Uint8Array(buf, start, maskBytes), new DecompressionStream('deflate'));
    if (data.length !== width * height) throw new Error('pose cache: mask size mismatch');
    mask = { width, height, data };
  }
  return { present: personCount > 0, personCount, landmarks, mask, sourceTimestampUs };
}
