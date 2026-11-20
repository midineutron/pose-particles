# pose-particles

Browser tool that turns a person in video into a 2D GPU particle cloud built around their skeleton and silhouette, driven by audio band energy. Offline frame-exact MP4 render and live (webcam + MIDI clock) mode share one deterministic core.

Target: Chrome on MacBook Pro M1 Max.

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

### Layout

`src/core` holds the shared contracts and determinism rules: read `src/core/README.md` first.
Feature modules: `time/ pose/ audio/ particles/ post/ mapping/ offline/ live/ ui/`. `src/dev` holds
the placeholder test scene and harness page.
