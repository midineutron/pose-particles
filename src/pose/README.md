# src/pose: pose detection, smoothing, cache

Pipeline: `video frame -> MediaPipePoseProvider (worker) -> CachedPoseProvider (IndexedDB) -> PoseSmoother (one-euro) -> sim`.

## Provider

`MediaPipePoseProvider` implements core `PoseProvider` with MediaPipe Pose Landmarker
(heavy, float16, v1; VIDEO mode; segmentation masks) in a module Web Worker (`pose.worker.ts`).

- Wasm and model load from the official CDNs (`config.ts`); pass `wasmBaseUrl` / `modelUrl` to self-host.
  The model binary is not in the repo. The worker uses the ES-module wasm build
  (`forVisionTasks(base, true)`) because module workers lack `importScripts`.
- Single person: MediaPipe returns up to `candidatePoses` (default 2); the most confident
  (mean landmark visibility; MediaPipe exposes no per-pose score) is kept, with its own mask.
- Timestamps: the worker maps caller timestamps to strictly increasing MediaPipe ms, adding an
  offset on repeated or rewound timestamps, so offline (output order) and live (real time) both work.
- Requests run one at a time. Live callers should skip frames while `provider.busy`.
- The caller keeps ownership of the input frame (it is structured-cloned, the worker closes its copy).

## Cache

Key: `(videoHash, modelId, sourceTimestampUs)`. `modelId` = `poseCacheModelId(config)`: model,
delegate, mask size and confidence thresholds (everything that changes raw output). Smoothing is
applied after the cache and is not part of the key, so retuning it never invalidates anything.

`hashVideo(file)` = SHA-256 of (size u64 LE, first 4 MiB, last 4 MiB).

`CachedPoseProvider` initializes the inner provider lazily on the first miss and counts
`inferenceCalls`; a fully cached render makes zero (criterion 6). `lookup(ts)` reads without a frame.

### Mask budget (6 min at 60 fps = 21,600 frames, budget 300 MB)

- Mask is area-downscaled to 256 on the long edge: 16:9 -> 256x144 = 36,864 B raw (uint8).
- Raw would be 21,600 x 36.9 KB = 796 MB, so masks are deflated (CompressionStream).
- Measured on a real detection (tests/browser/pose-worker.spec.ts): 1.95 KB mask + 528 B landmarks
  + 40 B header = ~2.5 KB/frame -> ~55 MB per 6 min at 60 fps.
- Headroom: the budget holds as long as deflate reaches 2.7:1 (soft masks with large
  0/255 regions compress 15-20:1). Uncompressed landmarks alone are 11.4 MB.

## Smoothing

`PoseSmoother` (one-euro per x/y/z of person 0). Params registered as `POSE_SMOOTHING_PARAMS`
(`pose.smoothing.*`). Deterministic: dt is the source timestamp delta (1/fps fallback), never wall clock.
Repeated source frames (VFR hold) do not advance the filter; a rewind or absent person resets it;
landmarks below the visibility threshold hold their last smoothed position and restart when visible.
Create a fresh smoother per render.

## Debug overlay

`npm run dev`, open `/dev/pose.html`, pick a video: Step / Run (seek + detect per frame, cached),
or Play (real time). Shows skeleton, mask, median inference ms and cache counters.

## Speed (M1 Max, Chrome headless, 960x540 input, includes mask readback + downscale)

GPU delegate ~43 ms/frame median (model load ~8 s first time), CPU delegate ~119 ms/frame.
