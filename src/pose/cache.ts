/**
 * Per-frame pose cache keyed by (video content hash, model id, source frame
 * timestamp). Stores raw detections (smoothing happens after the cache).
 * CachedPoseProvider wraps any PoseProvider: hits never touch the inner
 * provider (it is not even initialized until the first miss), so a second
 * render of the same video makes zero inference calls (criterion 6).
 */
import type { PoseFrame, PoseInputFrame, PoseProvider, PoseProviderOptions } from '../core';
import { decodePoseFrame, encodePoseFrame, isCurrentPoseEncoding } from './codec';

export interface PoseCacheKey {
  readonly videoHash: string;
  readonly modelId: string;
  readonly timestampUs: number;
}

/** Storage backend. Values are encodePoseFrame() buffers. */
export interface PoseCacheStore {
  get(key: PoseCacheKey): Promise<ArrayBuffer | undefined>;
  put(key: PoseCacheKey, value: ArrayBuffer): Promise<void>;
  /** Total stored bytes and frame count for one (video, model). */
  stats(videoHash: string, modelId: string): Promise<{ frames: number; bytes: number }>;
  /** Drop every entry for one (video, model). */
  clear(videoHash: string, modelId: string): Promise<void>;
}

const keyString = (k: PoseCacheKey) => `${k.videoHash}\u0000${k.modelId}\u0000${k.timestampUs}`;

export class MemoryPoseCacheStore implements PoseCacheStore {
  readonly map = new Map<string, { key: PoseCacheKey; value: ArrayBuffer }>();

  async get(key: PoseCacheKey): Promise<ArrayBuffer | undefined> {
    return this.map.get(keyString(key))?.value;
  }

  async put(key: PoseCacheKey, value: ArrayBuffer): Promise<void> {
    this.map.set(keyString(key), { key, value });
  }

  async stats(videoHash: string, modelId: string): Promise<{ frames: number; bytes: number }> {
    let frames = 0;
    let bytes = 0;
    for (const { key, value } of this.map.values()) {
      if (key.videoHash === videoHash && key.modelId === modelId) {
        frames++;
        bytes += value.byteLength;
      }
    }
    return { frames, bytes };
  }

  async clear(videoHash: string, modelId: string): Promise<void> {
    for (const [s, { key }] of this.map) {
      if (key.videoHash === videoHash && key.modelId === modelId) this.map.delete(s);
    }
  }
}

const DB_NAME = 'pose-particles-pose-cache';
const STORE = 'frames';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** IndexedDB backend. Key path is the array [videoHash, modelId, timestampUs]. */
export class IdbPoseCacheStore implements PoseCacheStore {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name = DB_NAME): Promise<IdbPoseCacheStore> {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    return new IdbPoseCacheStore(await req(open));
  }

  private store(mode: IDBTransactionMode): IDBObjectStore {
    return this.db.transaction(STORE, mode).objectStore(STORE);
  }

  private static range(videoHash: string, modelId: string): IDBKeyRange {
    return IDBKeyRange.bound([videoHash, modelId, -Infinity], [videoHash, modelId, Infinity]);
  }

  async get(k: PoseCacheKey): Promise<ArrayBuffer | undefined> {
    return (await req(this.store('readonly').get([k.videoHash, k.modelId, k.timestampUs]))) as ArrayBuffer | undefined;
  }

  async put(k: PoseCacheKey, value: ArrayBuffer): Promise<void> {
    const tx = this.db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, [k.videoHash, k.modelId, k.timestampUs]);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async stats(videoHash: string, modelId: string): Promise<{ frames: number; bytes: number }> {
    const values = (await req(this.store('readonly').getAll(IdbPoseCacheStore.range(videoHash, modelId)))) as ArrayBuffer[];
    return { frames: values.length, bytes: values.reduce((n, v) => n + v.byteLength, 0) };
  }

  async clear(videoHash: string, modelId: string): Promise<void> {
    await req(this.store('readwrite').delete(IdbPoseCacheStore.range(videoHash, modelId)));
  }

  close(): void {
    this.db.close();
  }
}

export interface PoseCacheCounters {
  /** detect() calls forwarded to the inner provider (= model inferences). */
  inferenceCalls: number;
  hits: number;
  misses: number;
}

export class CachedPoseProvider implements PoseProvider {
  readonly counters: PoseCacheCounters = { inferenceCalls: 0, hits: 0, misses: 0 };
  private options: PoseProviderOptions | undefined;
  private innerReady: Promise<void> | undefined;

  constructor(
    private readonly inner: PoseProvider,
    private readonly store: PoseCacheStore,
    private readonly videoHash: string,
    private readonly modelId: string,
  ) {}

  /** Records options only; the inner provider initializes lazily on the first miss. */
  async init(options: PoseProviderOptions): Promise<void> {
    this.options = options;
  }

  private key(timestampUs: number): PoseCacheKey {
    return { videoHash: this.videoHash, modelId: this.modelId, timestampUs };
  }

  /**
   * Cached frame for a source timestamp, without decoding video or running the
   * model. Entries in an older encoding are misses (and get overwritten).
   */
  async lookup(timestampUs: number): Promise<PoseFrame | undefined> {
    const buf = await this.store.get(this.key(timestampUs));
    return buf && isCurrentPoseEncoding(buf) ? decodePoseFrame(buf) : undefined;
  }

  async detect(frame: PoseInputFrame, timestampUs: number): Promise<PoseFrame> {
    const hit = await this.lookup(timestampUs);
    if (hit) {
      this.counters.hits++;
      return hit;
    }
    this.counters.misses++;
    if (!this.options) throw new Error('CachedPoseProvider: init() not called');
    this.innerReady ??= this.inner.init(this.options);
    await this.innerReady;
    this.counters.inferenceCalls++;
    const result = await this.inner.detect(frame, timestampUs);
    await this.store.put(this.key(timestampUs), await encodePoseFrame(result));
    return result;
  }

  dispose(): void {
    if (this.innerReady) this.inner.dispose();
  }
}
