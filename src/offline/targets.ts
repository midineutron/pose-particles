/**
 * Output byte targets for the MP4 muxer. The real path streams to a file chosen
 * with showSaveFilePicker (File System Access API); OPFS uses the same code
 * path in tests; the memory target is for small tests only.
 */
import { BufferTarget, StreamTarget, type StreamTargetChunk, type Target } from 'mediabunny';

export interface RenderTarget {
  readonly target: Target;
  /** Bytes written so far (highest offset reached). */
  readonly bytesWritten: () => number;
  /**
   * Discard partial output: abort the stream (nothing committed). The file is
   * deleted only if it was new or empty when the target was created; an
   * existing file the user chose to overwrite keeps its previous content.
   * Idempotent.
   */
  discard(): Promise<void>;
}

/**
 * StreamTarget over a FileSystemWritableFileStream. mediabunny closes (commits)
 * the stream on finalize; on discard() the stream is aborted instead so Chrome
 * drops its swap file and the destination keeps what it had before. A file that
 * was empty when picked (new from the picker or OPFS) is then removed; a
 * non-empty one is left untouched.
 */
export async function fileHandleTarget(handle: FileSystemFileHandle): Promise<RenderTarget> {
  const wasEmpty = (await handle.getFile()).size === 0;
  const fsw = await handle.createWritable({ keepExistingData: false });
  let aborted = false;
  let discarded = false;
  let committed = false;
  let size = 0;
  const writable = new WritableStream<StreamTargetChunk>({
    async write(chunk) {
      if (aborted) return;
      size = Math.max(size, chunk.position + chunk.data.byteLength);
      await fsw.write({ type: 'write', position: chunk.position, data: chunk.data });
    },
    async close() {
      if (!aborted) {
        await fsw.close();
        committed = true;
      }
    },
    async abort() {
      if (!aborted) {
        aborted = true;
        await fsw.abort();
      }
    },
  });
  return {
    target: new StreamTarget(writable, { chunked: true, chunkSize: 8 * 2 ** 20 }),
    bytesWritten: () => size,
    async discard() {
      if (discarded || committed) return;
      discarded = true;
      if (!aborted) {
        aborted = true;
        await fsw.abort().catch(() => {});
      }
      if (!wasEmpty) return;
      const h = handle as FileSystemFileHandle & { remove?: () => Promise<void> };
      if (h.remove) await h.remove().catch(() => {});
      else await truncate(handle);
    },
  };
}

async function truncate(handle: FileSystemFileHandle): Promise<void> {
  const w = await handle.createWritable({ keepExistingData: false }).catch(() => null);
  await w?.close();
}

declare global {
  interface Window {
    showSaveFilePicker?: (options?: {
      suggestedName?: string;
      types?: { description?: string; accept: Record<string, string[]> }[];
    }) => Promise<FileSystemFileHandle>;
  }
}

/** Ask the user where to save the MP4 (must be called from a user gesture). */
export async function pickSaveFile(suggestedName = 'render.mp4'): Promise<FileSystemFileHandle> {
  if (!window.showSaveFilePicker) throw new Error('File System Access API (showSaveFilePicker) is not available');
  return window.showSaveFilePicker({ suggestedName, types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
}

/** A file in the origin private file system (tests, or a fallback when no picker is available). */
export async function opfsFile(name: string): Promise<FileSystemFileHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getFileHandle(name, { create: true });
}

/** In-memory target (tests only: holds the whole file in RAM). */
export function memoryTarget(): RenderTarget & { readonly buffer: () => ArrayBuffer | null } {
  const target = new BufferTarget();
  return {
    target,
    bytesWritten: () => target.buffer?.byteLength ?? 0,
    buffer: () => target.buffer,
    async discard() {},
  };
}
