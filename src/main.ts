/**
 * App entry: wires the app shell (Tweakpane, presets, mode switcher) to the
 * real modules in three modes.
 *
 * - Offline: song + video (Media panel), A/V offset scrub-and-play, frame-exact
 *   render to an MP4 file (src/app/offlineProject.ts).
 * - Live: camera -> async pose, live audio analyzer, MIDI clock; fixed 60 Hz
 *   engine with device-lost / camera-loss recovery (src/live).
 * - Preview: the uploaded files played in real time through the live engine,
 *   reading the offline pre-pass features by audio time.
 *
 * Dev/test builds only (import.meta.env.DEV or VITE_TEST_HOOKS=1): window.__app is
 * the AppShell and window.__pp exposes the controllers and the test hooks used by
 * tests/browser/app-*.spec.ts. Production builds expose neither.
 */
import { createAppRegistry } from './app/registry';
import { createApp } from './app/app';

const status = document.querySelector<HTMLDivElement>('#status')!;

createApp(createAppRegistry()).catch((e: unknown) => {
  status.textContent = `error: ${String(e)}`;
  console.error(e);
});
