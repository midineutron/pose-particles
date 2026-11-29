# pose-particles

Browser tool that turns a person in video into a 2D GPU particle cloud built around their skeleton and silhouette, driven by audio band energy. Offline frame-exact MP4 render and live (webcam + MIDI clock) mode share one deterministic core.

Target: Chrome on MacBook Pro M1 Max.

## Using the app

```sh
npm install && npm run dev      # open http://localhost:5173 in Chrome
# or a static build:
npm run build && npm run preview
```

Chrome only (WebGPU, WebCodecs, File System Access, Web MIDI). Pose detection loads the
MediaPipe wasm and model from Google's CDNs on first use (internet needed; a few seconds).

The top-left buttons switch modes; the right-hand pane holds the visual params, the mapping
editor (any audio feature or beat/bar phase -> any param, with range and curve), the preset
library (save / load / import / export JSON) and the manual BPM for offline and preview.

### Offline (frame-exact MP4)

1. **Media**: pick a song (it sets the length) and a video with one person in it.
2. Line up the video with the music: Play, scrub, and adjust **A/V offset** (ms; > 0 delays the
   video; nudge buttons). Before the video starts there is no body; after it ends the last frame
   holds, or it loops (**Video end**).
3. Set the BPM / downbeat (only tempo-synced mappings use them), pick a preset.
4. Choose **Output** (1920x1080 or 1080x1920, 30 or 60 fps) and **Particles** (default 1M), then
   **Render to file...** and pick where to save. Progress, speed and ETA are shown; **Cancel**
   removes the partial file.

The first render of a video runs pose detection once per source frame and caches it in IndexedDB
(about 2.5 KB per frame); later renders of the same video (any preset, any output) reuse it and
are several times faster. **Clear pose cache** drops it for the current video. The same song,
video, offset and preset always produce the same frames.

### Live

Press **Start live** (Chrome asks for camera and microphone access), then pick the camera, the
audio input (or the test oscillator) and, after **Enable MIDI**, the MIDI input that sends clock.
Choices persist. The readout shows camera / audio / MIDI status, BPM, pose rate and frame times.

- Pose runs in a worker at the camera's pace (~25-35 Hz); the 60 Hz engine always uses the latest pose.
- MIDI clock (24 PPQN) drives tempo-synced effects only. If the clock stops, the last BPM is held
  and the readout shows a warning.
- GPU device lost: the renderer rebuilds itself and continues (typically well under a second).
  Camera unplugged or stalled: the last pose holds, audio keeps driving the particles, and the
  camera reconnects when it comes back.

### Preview

Plays the Media song + video in real time through the live engine, reading the offline audio
analysis by playback position and the manual BPM. Use it to try presets and mappings; it is not
frame-exact (render in Offline for that).

### Video background

By default the particles are drawn on black. The **Video** folder at the top of the Params tab
mixes the source video in underneath:

- **Video opacity** (0..1, default 0): 0 = particles on black, 1 = the full video behind them.
- **Video blend**: normal (particles over the video), screen (lighter, softer), add (brightest).
- **Video saturation** (0..1): 0 = black-and-white video.

All three are ordinary params, so presets save them and mappings can drive them from audio or
MIDI. The video is the same image the pose comes from, placed exactly where the particles put the
body (same contain / cover **Fit**, letterboxed when the aspect differs, not mirrored): the camera
in Live, the playing video in Preview, and in Offline the decoded source frame for each output
frame (A/V offset, hold and loop included; black before the video starts). It is composited under
the finished particle image, so it does not smear into the trails, bloom or exposure. Offline
renders stay deterministic at any opacity; at opacity 0 the frames are identical to a render
without the layer.

### Keys

| Key | Action |
| --- | --- |
| F | Fullscreen output (controls are not shown in fullscreen) |
| H | Hide / show all controls |
| Space | Offline / Preview: play / pause. Live: downbeat (bar phase 0 on the next frame) |
| B | Live: downbeat |
| [ / ] | Live: video opacity down / up by 0.1 |
| V | Live: video opacity 0 <-> last value (black background on / off) |

### Known limitations

- Chrome on an M1 Max class Mac is the target; other GPUs work but are untested. No WebGL fallback.
- One person. Pose quality depends on the video: small, occluded or cut-off bodies give ragged masks.
- A first (uncached) render is dominated by pose detection: about 60 ms per 1080p source frame,
  so a 4-minute 30 fps video adds about 7 minutes on top of the render itself.
- A failed or cancelled render starts over (no resume). Output streams to disk; memory stays flat.
- Preview and Live are not deterministic (real-time input); only Offline is frame-exact.
- Audio loudness is RMS (not K-weighted). Live audio features use rolling auto-gain, so quiet
  passages are boosted after a few seconds.
- The video layer, bone-capsule blend, masked video, WebGL2 and 4K output are not in this version.

## Development

Requirements:

- Node 22+ (tested on 22.0.0). npm 10.5.x (bundled with Node 22.0.0) crashes on install with
  `Cannot read properties of null (reading 'edgesOut')`; use npm >= 10.9
  (`npx -y npm@10.9 install`) or a newer Node. Vite is pinned to 6.x because Vite 7/8 need Node >= 22.12.
- Google Chrome with WebGPU (Chrome 113+ on macOS; tested on 157). The app refuses to run on the WebGL fallback.
- ffmpeg on PATH, only for generating test fixtures.

```sh
npm install              # see npm note above
npm run dev              # http://localhost:5173 (app), /harness.html (determinism harness)
npm run typecheck
npm test                 # vitest unit tests
npm run test:browser     # Playwright determinism gate in real Chrome + WebGPU
npm run build
npm run fixtures         # sync fixture -> fixtures-out/ (see scripts/fixtures/sync-fixture.mjs for flags)
```

### Browser tests

`npm run test:browser` launches the installed Google Chrome (falls back to Playwright's bundled
Chromium; install it with `npx playwright install chromium`) and starts Vite on port 5199. It runs the
harness twice in fresh contexts and asserts identical per-frame SHA-256 hashes, plus a negative
control that injects `Math.random` and must produce different hashes.

- Headless WebGPU works on macOS (Apple Metal adapter) with Chrome's default new headless mode.
- `PW_HEADED=1 npm run test:browser` runs headed if headless WebGPU ever regresses.
- `HARNESS_QUERY='frames=300&count=1000000&width=1920&height=1080&seed=7' npx playwright test -g identical`
  runs a heavier pass.

### End-to-end tests (real app pipeline)

These drive the app (`index.html`, `window.__pp` hooks) with the real modules. They need network
access for the MediaPipe CDN and download a public MediaPipe sample photo to build a person clip.

| Spec | What it proves |
| --- | --- |
| `app-offline.spec.ts` | Criteria 1, 6, 7 (identical hashes, zero inference on re-render, preset save -> reload -> load), 2, 3, 8 (sync fixture, ffprobe) |
| `app-live.spec.ts` | Fake camera (person) + oscillator + synthetic MIDI at 1080p / 100k: frame time p50/p99, device-lost recovery, camera loss, downbeat, clock dropout |
| `app-preview.spec.ts` | Preview reads the offline features by audio time; no body before the offset video start |
| `app-build.spec.ts` | AudioWorklet and pose worker load from the production bundle (`PW_PREVIEW=1`) |
| `app-perf.spec.ts` | Criterion 5 measurement (`PERF=1`) |
| `app-memory.spec.ts` | Criterion 4 through the app pipeline (`APP_MEMORY=1`): 6-min 1080p60, 1M, synthetic poses behind the real cache, heap growth + render speed per minute |
| `video-layer.spec.ts` | Video background: opacity 0 leaves hashes unchanged, 0.5 deterministic, opacity 1 shows the source frame for each output frame placed where the sim places the image (16:9 and letterboxed 9:16), A/V offset black, preview `<video>`, live fake camera + [ ] V keys. Self-contained (ffmpeg test pattern, synthetic poses, no network) |
| `particles-orientation.spec.ts` | Builtin presets look the same at 1920x1080 and 1080x1920 (no portrait overexposure) |

```sh
PW_PREVIEW=1 npx playwright test app-build       # against vite build + preview
LIVE_SECONDS=300 npx playwright test app-live    # criterion 9: 5-minute live run
PERF=1 PERF_SECONDS=30 npx playwright test app-perf   # criterion 5: 1080p60, 1M, extrapolated to 4 min
APP_MEMORY=1 npx playwright test app-memory      # criterion 4: 6-min render (APP_MEMORY_MINUTES, APP_MEMORY_COUNT)
```

### Layout

`src/core` holds the shared contracts and determinism rules: read `src/core/README.md` first.
Feature modules: `time/ pose/ audio/ particles/ post/ mapping/ offline/ live/ ui/`; `src/app` wires
them into the app (offline render pipeline, media, mode switching). `src/dev` holds the placeholder
test scene and harness page; `dev/*.html` are per-module debug pages.
