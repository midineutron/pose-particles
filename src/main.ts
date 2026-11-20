/**
 * App entry (interim): app shell over the real particle sim with the real
 * module params. Inputs are wired per mode in later steps.
 */
import { ZERO_FEATURES, emptyPose, makeFrameClock } from './core';
import { createAppRegistry } from './app/registry';
import { createRenderer } from './dev/createRenderer';
import { PoseParticleSim } from './particles';
import { OfflineMusicalTimeSource } from './time';
import { AppShell } from './ui';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 60;

const status = document.querySelector<HTMLDivElement>('#status')!;

async function main(): Promise<void> {
  const shell = new AppShell({ registry: createAppRegistry() });
  (window as unknown as { __app?: AppShell }).__app = shell;

  const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
  const renderer = await createRenderer(canvas, WIDTH, HEIGHT);
  const sim = new PoseParticleSim();
  await sim.init({ renderer }, { count: 100_000, width: WIDTH, height: HEIGHT, seed: shell.store.preset.seed });

  let frameIndex = 0;
  const tick = (): void => {
    const clock = makeFrameClock(frameIndex, FPS);
    const m = shell.store.musical;
    const inputs = { features: ZERO_FEATURES, musical: new OfflineMusicalTimeSource(m.bpm, m.downbeatOffsetMs, m.beatsPerBar).at(clock) };
    const params = shell.resolve(inputs);
    shell.updateMeters(inputs);
    sim.step({ clock, pose: emptyPose(), params, ...inputs });
    sim.render();
    status.textContent = `mode: ${shell.mode}  frame: ${frameIndex}`;
    frameIndex++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  status.textContent = `error: ${String(e)}`;
  console.error(e);
});
