/**
 * Content hash of a video file for cache keys: SHA-256 over
 * (size as u64 LE, first `edgeBytes`, last `edgeBytes`). Reads at most
 * 2 * edgeBytes, so hashing a multi-GB file is instant. Two files that differ
 * only in the middle collide; with containers that store the sample index at
 * one end (mp4 moov, webm cues) plus the size, that is acceptable.
 */
import { sha256Hex } from '../core';

export const VIDEO_HASH_EDGE_BYTES = 4 * 1024 * 1024;

export async function hashVideo(file: Blob, edgeBytes = VIDEO_HASH_EDGE_BYTES): Promise<string> {
  const size = file.size;
  const header = new Uint8Array(8);
  new DataView(header.buffer).setBigUint64(0, BigInt(size), true);
  const parts: Uint8Array[] = [header];
  if (size <= edgeBytes * 2) {
    parts.push(new Uint8Array(await file.arrayBuffer()));
  } else {
    parts.push(new Uint8Array(await file.slice(0, edgeBytes).arrayBuffer()));
    parts.push(new Uint8Array(await file.slice(size - edgeBytes, size).arrayBuffer()));
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.length;
  }
  return `v1-${await sha256Hex(buf)}`;
}
