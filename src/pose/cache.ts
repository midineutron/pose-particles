/**
 * Per-frame pose cache keyed by (video content hash, model id, source frame
 * timestamp). Stores raw detections (smoothing happens after the cache).
 * CachedPoseProvider wraps any PoseProvider: hits never touch the inner
 * provider (it is not even initialized until the first miss), so a second
 * render of the same video makes zero inference calls (criterion 6).
 *
 * Offline renders fill the cache with runPosePrepass() first: one tracker pass
 * over the source frames in order from the first, so every entry is a function
 * of (video, model) only, never of which frames an earlier (cancelled, other
 * fps, other offset) render happened to visit. MediaPipe VIDEO mode tracks
 * across frames, so a frame detected after a gap differs from the same frame
 * detected in sequence. The render then reads with a read-only provider.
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
  /** Drop every entry for one (video, model), including its pre-pass marker. */
  clear(videoHash: string, modelId: string): Promise<void>;
  /**
   * Pre-pass marker: every source frame with timestamp <= the returned value
   * (Infinity = the whole video) was detected in one in-order pass. Undefined
   * when no pre-pass finished since the last clear().
   */
  getPrepass(videoHash: string, modelId: string): Promise<number | undefined>;
  setPrepass(videoHash: string, modelId: string, coveredUntilUs: number): Promise<void>;
}

const keyString = (k: PoseCacheKey) => `${k.videoHash}\u0000${k.modelId}\u0000${k.timestampUs}`;

export class MemoryPoseCacheStore implements PoseCacheStore {
  readonly map = new Map<string, { key: PoseCacheKey; value: ArrayBuffer }>();
  readonly prepass = new Map<string, number>();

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
    this.prepass.delete(`${videoHash}\u0000${modelId}`);
  }

  async getPrepass(videoHash: string, modelId: string): Promise<number | undefined> {
    return this.prepass.get(`${videoHash}\u0000${modelId}`);
  }

  async setPrepass(videoHash: string, modelId: string, coveredUntilUs: number): Promise<void> {
    this.prepass.set(`${videoHash}\u0000${modelId}`, coveredUntilUs);
  }
}

const DB_NAME = 'pose-particles-pose-cache';
const STORE = 'frames';
/** Pre-pass markers, key [videoHash, modelId] (added in DB version 2). */
const PREPASS = 'prepass';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** IndexedDB backend. Key path is the array [videoHash, modelId, timestampUs]. */
export class IdbPoseCacheStore implements PoseCacheStore {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name = DB_NAME): Promise<IdbPoseCacheStore> {
    const open = indexedDB.open(name, 2);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(PREPASS)) db.createObjectStore(PREPASS);
    };
    return new IdbPoseCacheStore(await req(open));
  }

  private store(mode: IDBTransactionMode, name = STORE): IDBObjectStore {
    return this.db.transaction(name, mode).objectStore(name);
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
    await done(tx);
  }

  async stats(videoHash: string, modelId: string): Promise<{ frames: number; bytes: number }> {
    const values = (await req(this.store('readonly').getAll(IdbPoseCacheStore.range(videoHash, modelId)))) as ArrayBuffer[];
    return { frames: values.length, bytes: values.reduce((n, v) => n + v.byteLength, 0) };
  }

  async clear(videoHash: string, modelId: string): Promise<void> {
    // Marker first, in the same transaction: a cleared set is never marked complete.
    const tx = this.db.transaction([PREPASS, STORE], 'readwrite');
    tx.objectStore(PREPASS).delete([videoHash, modelId]);
    tx.objectStore(STORE).delete(IdbPoseCacheStore.range(videoHash, modelId));
    await done(tx);
  }

  async getPrepass(videoHash: string, modelId: string): Promise<number | undefined> {
    return (await req(this.store('readonly', PREPASS).get([videoHash, modelId]))) as number | undefined;
  }

  async setPrepass(videoHash: string, modelId: string, coveredUntilUs: number): Promise<void> {
    const tx = this.db.transaction(PREPASS, 'readwrite');
    tx.objectStore(PREPASS).put(coveredUntilUs, [videoHash, modelId]);
    await done(tx);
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
    /** Throw on a miss instead of running the inner provider (offline renders after runPosePrepass). */
    private readonly readOnly = false,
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
    if (this.readOnly) throw new Error(`pose cache miss at ${timestampUs} us after the pre-pass`);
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

export interface PosePrepassFrame {
  readonly frame: PoseInputFrame;
  readonly timestampUs: number;
}

export interface PosePrepassOptions {
  readonly store: PoseCacheStore;
  readonly videoHash: string;
  readonly modelId: string;
  /** Uninitialized provider; its tracker state starts at the first source frame. Not disposed here. */
  readonly provider: PoseProvider;
  readonly options: PoseProviderOptions;
  /**
   * Source frames in presentation order from the first frame. Created lazily
   * (no decode when the cache already covers the range); frames are owned by
   * the iterable and only borrowed for one detect().
   */
  readonly frames: () => AsyncIterable<PosePrepassFrame>;
  /** Detect every frame with timestamp <= this (Infinity = the whole video). */
  readonly untilUs: number;
  readonly signal?: AbortSignal;
  /** Called after each detected frame with the number done so far. */
  readonly onFrame?: (done: number) => void;
}

export interface PosePrepassResult {
  /** False when the cache already held a finished pre-pass covering untilUs. */
  readonly ran: boolean;
  /** Frames detected (= inference calls) by this call. */
  readonly detections: number;
}

/**
 * Fill the cache for (video, model) with one in-order tracker pass. A finished
 * pass covering untilUs is reused as is. Anything else (no marker, a shorter
 * pass, a cancelled or failed one) clears the entries and restarts at the first
 * frame: never resumes mid-sequence, because a tracker started mid-video gives
 * different detections. The marker is written last, so an interrupted pass is
 * never mistaken for a finished one.
 */
export async function runPosePrepass(o: PosePrepassOptions): Promise<PosePrepassResult> {
  const { store, videoHash, modelId } = o;
  const covered = await store.getPrepass(videoHash, modelId);
  if (covered !== undefined && covered >= o.untilUs) return { ran: false, detections: 0 };
  await store.clear(videoHash, modelId);
  await o.provider.init(o.options);
  let detections = 0;
  let reachedEnd = true;
  for await (const { frame, timestampUs } of o.frames()) {
    if (o.signal?.aborted) throw o.signal.reason ?? new DOMException('Pose pre-pass cancelled', 'AbortError');
    if (timestampUs > o.untilUs) {
      reachedEnd = false;
      break;
    }
    const result = await o.provider.detect(frame, timestampUs);
    await store.put({ videoHash, modelId, timestampUs }, await encodePoseFrame(result));
    detections++;
    o.onFrame?.(detections);
  }
  if (o.signal?.aborted) throw o.signal.reason ?? new DOMException('Pose pre-pass cancelled', 'AbortError');
  await store.setPrepass(videoHash, modelId, reachedEnd ? Infinity : o.untilUs);
  return { ran: true, detections };
}
