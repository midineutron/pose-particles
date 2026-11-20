/**
 * Dev page for the particle sim + post: synthetic pose, fake audio sliders,
 * particle count / resolution switch, and every registered param.
 * Stepped by frame index (one step per animation frame), like live mode.
 */
import { Pane } from 'tweakpane';
import { NO_MUSICAL_TIME, ParamRegistry, makeFrameClock, type FeatureFrame } from '../src/core';
import { createRenderer } from '../src/particles/createRenderer';
import { PoseParticleSim, SyntheticPose, registerVisualParams } from '../src/particles';
import { fakeFeatures } from './particles.shared';

const FPS = 60;
const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
const stats = document.querySelector<HTMLDivElement>('#stats')!;

const registry = new ParamRegistry();
registerVisualParams(registry);
const params: Record<string, number> = registry.defaults();

const state = {
  count: 100_000,
  resolution: '1920x1080',
  seed: 1,
  autoAudio: true,
  low: 0, mid: 0, high: 0, onset: 0, loudness: 0,
  motion: 1,
  bodyPresent: true,
};

let renderer: Awaited<ReturnType<typeof createRenderer>> | null = null;
let sim: PoseParticleSim | null = null;
let gen = new SyntheticPose({ fps: FPS });
let frameIndex = 0;
let rebuilding: Promise<void> | null = null;

async function rebuild(): Promise<void> {
  sim?.dispose();
  renderer?.dispose();
  const [w, h] = state.resolution.split('x').map(Number) as [number, number];
  canvas.width = w;
  canvas.height = h;
  renderer = await createRenderer(canvas, w, h);
  sim = new PoseParticleSim();
  await sim.init({ renderer }, { count: state.count, width: w, height: h, seed: state.seed });
  gen = new SyntheticPose({ fps: FPS, motion: state.motion });
  frameIndex = 0;
}

function requestRebuild(): void {
  rebuilding = (rebuilding ?? Promise.resolve()).then(rebuild);
}

// Tweakpane 4's FolderApi types come from @tweakpane/core, which is not installed; describe what we use.
interface Folder {
  addFolder(o: { title: string; expanded?: boolean }): Folder;
  addBinding(obj: object, key: string, opts?: object): { on(ev: 'change', cb: () => void): void };
  addButton(o: { title: string }): { on(ev: 'click', cb: () => void): void };
}
const pane = new Pane({ title: 'particles dev' }) as unknown as Folder;
const engine = pane.addFolder({ title: 'Engine' });
engine.addBinding(state, 'count', { options: { '10k': 10_000, '100k': 100_000, '300k': 300_000, '1M': 1_000_000 } }).on('change', requestRebuild);
engine.addBinding(state, 'resolution', { options: { '1280x720': '1280x720', '1920x1080': '1920x1080', '1080x1920': '1080x1920', '3840x2160': '3840x2160' } }).on('change', requestRebuild);
engine.addBinding(state, 'seed', { step: 1, min: 0, max: 1000 }).on('change', requestRebuild);
const body = pane.addFolder({ title: 'Synthetic pose' });
body.addBinding(state, 'motion', { min: 0, max: 2 }).on('change', () => (gen.motion = state.motion));
body.addBinding(state, 'bodyPresent');
const audio = pane.addFolder({ title: 'Fake audio' });
audio.addBinding(state, 'autoAudio');
for (const k of ['low', 'mid', 'high', 'onset', 'loudness'] as const) audio.addBinding(state, k, { min: 0, max: 1 });
const groups = new Map<string, Folder>();
for (const d of registry.list()) {
  let f = groups.get(d.group);
  if (!f) groups.set(d.group, (f = pane.addFolder({ title: d.group, expanded: false })));
  const opts = d.kind === 'enum' && d.options
    ? { label: d.label, options: Object.fromEntries(d.options.map((o, i) => [o, i])) }
    : { label: d.label, min: d.min, max: d.max, ...(d.kind === 'int' ? { step: 1 } : {}) };
  f.addBinding(params, d.id, opts);
}
pane.addButton({ title: 'Copy params JSON' }).on('click', () => void navigator.clipboard.writeText(JSON.stringify(params, null, 2)));

let last = performance.now();
let emaMs = 16;
function tick(): void {
  requestAnimationFrame(tick);
  if (!sim || rebuilding === null) return;
  const clock = makeFrameClock(frameIndex, FPS);
  const features: FeatureFrame = state.autoAudio
    ? fakeFeatures(frameIndex, FPS)
    : { low: state.low, mid: state.mid, high: state.high, onset: state.onset, loudness: state.loudness };
  const pose = state.bodyPresent ? gen.at(frameIndex) : { ...gen.at(frameIndex), present: false, personCount: 0, mask: null };
  sim.step({ clock, features, pose, musical: NO_MUSICAL_TIME, params });
  sim.render();
  frameIndex++;
  const now = performance.now();
  emaMs = emaMs * 0.95 + (now - last) * 0.05;
  last = now;
  stats.textContent = `${state.count.toLocaleString()} particles  ${state.resolution}  frame ${frameIndex}  ${emaMs.toFixed(1)} ms/frame (rAF)`;
}

requestRebuild();
requestAnimationFrame(tick);
