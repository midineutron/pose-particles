/**
 * App shell placeholder: WebGPU renderer + orthographic test scene stepped by
 * frameIndex (one step per animation frame, never by elapsed time). The mode
 * switch is a stub until offline/, live/ and ui/ land.
 */
import { NO_MUSICAL_TIME, ZERO_FEATURES, emptyPose, makeFrameClock } from './core';
import { createRenderer } from './dev/createRenderer';
import { TestScene } from './dev/testScene';

type Mode = 'offline' | 'live' | 'preview';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 60;

const status = document.querySelector<HTMLDivElement>('#status')!;
let mode: Mode = 'preview';

function setMode(next: Mode): void {
  mode = next;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#modes button')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  }
}

async function main(): Promise<void> {
  for (const b of document.querySelectorAll<HTMLButtonElement>('#modes button')) {
    b.addEventListener('click', () => setMode(b.dataset.mode as Mode));
  }
  setMode(mode);

  const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
  const renderer = await createRenderer(canvas, WIDTH, HEIGHT);
  const sim = new TestScene();
  await sim.init({ renderer }, { count: 100_000, width: WIDTH, height: HEIGHT, seed: 1 });

  let frameIndex = 0;
  const tick = (): void => {
    const clock = makeFrameClock(frameIndex, FPS);
    sim.step({ clock, features: ZERO_FEATURES, pose: emptyPose(), musical: NO_MUSICAL_TIME, params: {} });
    sim.render();
    status.textContent = `mode: ${mode} (stub)  frame: ${frameIndex}`;
    frameIndex++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  status.textContent = `error: ${String(e)}`;
  console.error(e);
});
