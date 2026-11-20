/**
 * App entry: app shell (mode switcher, Tweakpane controls, presets) over the
 * placeholder test scene. The scene is stepped by frameIndex (one step per
 * animation frame, never by elapsed time). Integration replaces the scene,
 * the synthetic features and the shell params below with the real modules.
 */
import { ParamRegistry, emptyPose, makeFrameClock, musicalTimeFromBeat, type FeatureFrame, type FrameClock } from './core';
import { createRenderer } from './dev/createRenderer';
import { TestScene } from './dev/testScene';
import { AppShell, type MusicalSettings } from './ui';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 60;

/** Placeholder params so the UI has something to show until modules register theirs. */
function shellRegistry(): ParamRegistry {
  const r = new ParamRegistry();
  r.register(
    { id: 'particles.spring', label: 'spring', min: 0, max: 1, default: 0.5, group: 'Particles' },
    { id: 'particles.curl', label: 'curl', min: 0, max: 1, default: 0.3, group: 'Particles' },
    { id: 'particles.audioDisplace', label: 'audio displace', min: 0, max: 2, default: 0, group: 'Particles' },
    { id: 'particles.ejection', label: 'ejection', min: 0, max: 2, default: 0, group: 'Particles' },
    { id: 'particles.pointSize', label: 'point size', min: 0.1, max: 4, default: 1, group: 'Particles' },
    { id: 'post.bloom', label: 'bloom', min: 0, max: 2, default: 0.3, group: 'Post' },
    { id: 'post.trails', label: 'trails', min: 0, max: 0.99, default: 0.2, group: 'Post' },
  );
  return r;
}

/** Synthetic deterministic features (placeholder for audio/). */
function fakeFeatures(clock: FrameClock): FeatureFrame {
  const t = clock.timeSec;
  const s = (f: number, p = 0) => 0.5 + 0.5 * Math.sin(2 * Math.PI * f * t + p);
  return { low: s(0.5), mid: s(0.31, 1), high: s(1.7, 2), onset: Math.max(0, 1 - ((t * 2) % 1) * 4), loudness: s(0.1, 3) };
}

/** Manual-BPM musical time from the offline fields (placeholder for time/'s offline source). */
function manualMusical(clock: FrameClock, m: MusicalSettings) {
  const beat = ((clock.timeSec * 1000 - m.downbeatOffsetMs) / 60_000) * m.bpm;
  return musicalTimeFromBeat(beat, m.bpm, m.beatsPerBar);
}

const status = document.querySelector<HTMLDivElement>('#status')!;

async function main(): Promise<void> {
  const shell = new AppShell({ registry: shellRegistry() });
  (window as unknown as { __app?: AppShell }).__app = shell;

  const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
  const renderer = await createRenderer(canvas, WIDTH, HEIGHT);
  const sim = new TestScene();
  await sim.init({ renderer }, { count: 100_000, width: WIDTH, height: HEIGHT, seed: shell.store.preset.seed });

  let frameIndex = 0;
  const tick = (): void => {
    const clock = makeFrameClock(frameIndex, FPS);
    const inputs = { features: fakeFeatures(clock), musical: manualMusical(clock, shell.store.musical) };
    const params = shell.resolve(inputs);
    shell.updateMeters(inputs);
    sim.step({ clock, pose: emptyPose(), params, ...inputs });
    sim.render();
    status.textContent = `mode: ${shell.mode} (placeholder)  frame: ${frameIndex}`;
    frameIndex++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  status.textContent = `error: ${String(e)}`;
  console.error(e);
});
