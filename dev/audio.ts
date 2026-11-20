/** Dev page: plot offline pre-pass features for a song; live mic meters. Exposes window.audioSelfTest for Playwright. */
import { RAW_FEATURE_COUNT, RAW_ONSET } from '../src/audio/dsp';
import { LiveAudioAnalyzer } from '../src/audio/live';
import { analyzeAudioBuffer, decodeAudioFile } from '../src/audio/offline';
import type { OfflineFeatureData } from '../src/audio/offline';
import { FEATURE_KEYS } from '../src/core/features';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const COLORS = ['#e44', '#4c4', '#48f', '#fff', '#fc3'];
let current: OfflineFeatureData | null = null;

function draw(): void {
  const c = $<HTMLCanvasElement>('plot');
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, c.width, c.height);
  const d = current;
  if (!d) return;
  const zoom = Number($<HTMLInputElement>('zoom').value);
  const visible = Math.max(2, Math.floor(d.frameCount / zoom));
  const first = Math.floor((Number($<HTMLInputElement>('scroll').value) / 1000) * (d.frameCount - visible));
  const lane = c.height / RAW_FEATURE_COUNT;
  for (let ch = 0; ch < RAW_FEATURE_COUNT; ch++) {
    g.strokeStyle = COLORS[ch]!;
    g.beginPath();
    for (let x = 0; x < c.width; x++) {
      const f = first + Math.floor((x / c.width) * visible);
      // Max over the frames under this pixel so onsets are never skipped.
      const f1 = Math.max(f + 1, first + Math.floor(((x + 1) / c.width) * visible));
      let v = 0;
      for (let k = f; k < f1 && k < d.frameCount; k++) v = Math.max(v, d.values[k * RAW_FEATURE_COUNT + ch]!);
      const y = (ch + 1) * lane - v * (lane - 4);
      if (x === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
  }
  g.fillStyle = '#888';
  g.fillText(`frames ${first}..${first + visible} @ ${d.fps} fps (${(first / d.fps).toFixed(2)} s)`, 4, 12);
}

async function analyzeFile(file: File): Promise<void> {
  const fps = Number($<HTMLSelectElement>('fps').value);
  const sr = Number($<HTMLSelectElement>('sr').value);
  const t0 = performance.now();
  const buf = await decodeAudioFile(await file.arrayBuffer(), sr);
  const t1 = performance.now();
  current = analyzeAudioBuffer(buf, fps);
  const t2 = performance.now();
  $('info').textContent =
    `${buf.duration.toFixed(2)} s, ${current.frameCount} frames; decode ${(t1 - t0).toFixed(0)} ms, pre-pass ${(t2 - t1).toFixed(0)} ms`;
  draw();
}

$<HTMLInputElement>('file').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) void analyzeFile(f);
};
$('zoom').oninput = draw;
$('scroll').oninput = draw;

$('mic').onclick = async () => {
  const ctx = new AudioContext();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const a = await LiveAudioAnalyzer.create(ctx);
  ctx.createMediaStreamSource(stream).connect(a.input);
  $('mode').textContent = `${a.mode}, ${ctx.sampleRate} Hz`;
  const meters = $('meters');
  meters.innerHTML = FEATURE_KEYS.map((k, i) => `<div title="${k}"><i style="background:${COLORS[i]}"></i></div>`).join('');
  const bars = Array.from(meters.querySelectorAll('i'));
  const tick = () => {
    const f = a.source.at();
    FEATURE_KEYS.forEach((k, i) => (bars[i]!.style.width = `${(f[k] * 100).toFixed(1)}%`));
    requestAnimationFrame(tick);
  };
  tick();
};

/** Mono 16-bit WAV with a 1 ms full-scale click at `atSample` (same as scripts/fixtures/sync-fixture.mjs). */
function clickWav(sr: number, durSec: number, atSample: number): ArrayBuffer {
  const n = sr * durSec;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < sr / 1000; i++) v.setInt16(44 + (atSample + i) * 2, 32767, true);
  return buf;
}

declare global {
  interface Window {
    audioSelfTest: () => Promise<Record<string, unknown>>;
  }
}

window.audioSelfTest = async () => {
  const result: Record<string, unknown> = {};
  // Offline: browser decode -> pre-pass -> onset peak frame.
  for (const fps of [30, 60]) {
    const buf = await decodeAudioFile(clickWav(48000, 10, 240000), 48000);
    const d = analyzeAudioBuffer(buf, fps);
    let best = 0;
    for (let f = 1; f < d.frameCount; f++) {
      if (d.values[f * RAW_FEATURE_COUNT + RAW_ONSET]! > d.values[best * RAW_FEATURE_COUNT + RAW_ONSET]!) best = f;
    }
    result[`peak${fps}`] = best;
    result[`frames${fps}`] = d.frameCount;
  }
  // Live: worklet inside an OfflineAudioContext, fed noise.
  const sr = 48000;
  const ctx = new OfflineAudioContext(1, sr * 2, sr);
  const a = await LiveAudioAnalyzer.create(ctx);
  const noise = ctx.createBuffer(1, sr * 2, sr);
  const ch = noise.getChannelData(0);
  let s = 1;
  for (let i = 0; i < ch.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    ch[i] = (s / 2 ** 32 - 0.5) * 0.5;
  }
  const src = ctx.createBufferSource();
  src.buffer = noise;
  src.connect(a.input);
  src.start();
  await ctx.startRendering();
  await new Promise((r) => setTimeout(r, 300));
  result.liveMode = a.mode;
  result.liveHops = a.source.hopCount;
  result.liveLoudness = a.source.at().loudness;
  return result;
};
