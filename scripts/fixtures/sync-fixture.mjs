#!/usr/bin/env node
/**
 * Sync fixture (acceptance criterion 3): a video whose only white frame starts
 * at exactly t = 5.000 s, and a WAV whose only click starts at exactly sample
 * 5.000 * sampleRate. Rendered with A/V offset 0, both must land on the same
 * output frame.
 *
 * Usage: node scripts/fixtures/sync-fixture.mjs [--out fixtures-out] [--fps 30] [--sr 48000]
 *        [--duration 10] [--at 5] [--size 640x360]
 * Requires ffmpeg on PATH for the video. The WAV is written directly (no ffmpeg).
 * Outputs: <out>/sync-flash-<fps>fps.mp4, <out>/sync-click-<sr>.wav, and the same click as
 * AAC in <out>/sync-click-<sr>.m4a (ffmpeg's encoder: priming trimmed by an edit list, like
 * iTunes files; decoders that ignore it hear the click ~1024 samples late).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    out: { type: 'string', default: 'fixtures-out' },
    fps: { type: 'string', default: '30' },
    sr: { type: 'string', default: '48000' },
    duration: { type: 'string', default: '10' },
    at: { type: 'string', default: '5' },
    size: { type: 'string', default: '640x360' },
  },
});
const fps = Number(values.fps);
const sr = Number(values.sr);
const duration = Number(values.duration);
const at = Number(values.at);
const out = values.out;

const flashFrame = at * fps;
const clickSample = at * sr;
if (!Number.isInteger(flashFrame) || !Number.isInteger(clickSample)) {
  throw new Error(`--at ${at} must land on an exact frame and sample (fps ${fps}, sr ${sr})`);
}
mkdirSync(out, { recursive: true });

/** Mono 16-bit PCM WAV: silence with a 1 ms full-scale click starting exactly at clickSample. */
export function clickWav(sampleRate, durationSec, clickAtSample, clickLen = Math.round(sampleRate / 1000)) {
  const n = Math.round(sampleRate * durationSec);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < clickLen && clickAtSample + i < n; i++) buf.writeInt16LE(32767, 44 + (clickAtSample + i) * 2);
  return buf;
}

const wavPath = join(out, `sync-click-${sr}.wav`);
writeFileSync(wavPath, clickWav(sr, duration, clickSample));

// Black CFR video; frame index flashFrame (pts = at seconds exactly) is solid white.
const videoPath = join(out, `sync-flash-${fps}fps.mp4`);
const [w, h] = values.size.split('x');
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:r=${fps}:d=${duration}`,
  '-vf', `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(n\\,${flashFrame})'`,
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', String(fps), '-bf', '0',
  '-video_track_timescale', String(fps * 1000),
  '-movflags', '+faststart',
  videoPath,
], { stdio: 'inherit' });

const m4aPath = join(out, `sync-click-${sr}.m4a`);
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-i', wavPath, '-c:a', 'aac', '-b:a', '192k', m4aPath,
], { stdio: 'inherit' });

console.log(`wrote ${videoPath} (white frame ${flashFrame} at ${at.toFixed(3)} s)`);
console.log(`wrote ${wavPath} (click at sample ${clickSample} = ${at.toFixed(3)} s)`);
console.log(`wrote ${m4aPath} (AAC, same click)`);
