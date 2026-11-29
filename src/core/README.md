# src/core: shared contracts

Types and tiny helpers every module depends on. Owned by the foundation; other
modules treat it as read-only and request changes through the lead.

## Determinism rules

Offline renders must produce identical pre-encode frames (same machine, same
Chrome) for the same inputs. Therefore simulation code (`core/`, `particles/`,
`post/`, `mapping/`) may read only:

- `frameIndex`, `fps`, the seed, and the per-frame `SimInput`
  (FeatureFrame, PoseFrame, MusicalTime, ResolvedParams).

It must never use `Math.random`, `Date.now`, `performance.now`, `new Date`, or
elapsed wall time. `tests/unit/no-wallclock.test.ts` greps those directories.
Use `Rng` (CPU) or a TSL hash of `(seed, instanceIndex)` (GPU). Advance state
by exactly one fixed step (`1 / fps`) per `step()`, never by measured delta.
Live/IO modules (`live/`, `time/`, `pose/`, `offline/`, `ui/`) may read clocks,
but must convert to these types before data reaches the sim.

The browser gate is `npm run test:browser` (Playwright, real Chrome + WebGPU):
it renders the harness twice and compares per-frame SHA-256 hashes.

## Contracts

| File | Contents |
| --- | --- |
| `clock.ts` | `FrameClock` (frameIndex, fps, timeSec). Exact integer frame/sample conversion: `frameToSample`, `sampleToFrame`, `frameCountForSamples` (= ceil(duration * fps), criterion 2), `frameToTimestampUs`. fps is an integer. |
| `musical.ts` | `MusicalTime` (bpm, beat, bar, beatPhase, barPhase, beatsPerBar, status) and `MusicalTimeSource.at(clock)`. Offline manual BPM and live MIDI both implement it. `beat` must never go backwards except on downbeat reset. |
| `features.ts` | `FeatureFrame` (low, mid, high, onset, loudness; all 0..1) and `FeatureSource.at(clock)`. Offline = pure lookup; live = latest causal value. |
| `pose.ts` | `PoseFrame`: flat `Float32Array` of [x, y, z, visibility] per landmark, `personCount` people (v1: 0 or 1), `PoseMask` (Uint8 0..255), `sourceTimestampUs`. `PoseProvider` (init / detect / dispose). BlazePose indices (`PoseLandmark`) and `POSE_BONES` (bone id = index). |
| `params.ts` | `ParamDef` (id, label, min, max, default, group, kind), `ParamRegistry`, `ResolvedParams`. `REFERENCE_PARTICLE_COUNT`: presets are authored at this density; the sim rescales. |
| `preset.ts` | `Preset` JSON (version, name, seed, params, mappings), `Mapping` (source -> target param, in/out range, curve, mode), `validatePreset`, `migratePreset` stub. |
| `sim.ts` | `SimInput` (optional `video` background image), `VideoImage`, `SimConfig` ({count, width, height, seed}), `RenderContext`, `ParticleSim` (init, step, render, resize, readPixels, dispose), `FramePixels`. |
| `sink.ts` | `FrameSink` (begin, writeFrame with backpressure, end, abort): offline encoder vs screen. |
| `rng.ts` | `Rng` (mulberry32: nextU32, next, range, int, fork, state) and `deriveSeed`. |
| `hash.ts` | `sha256Hex` for frame hashing and cache keys. |

## Frame loop (all modes)

```ts
await sim.init({ renderer }, { count, width, height, seed: preset.seed });
for (let f = 0; f < frameCountForSamples(samples, fps, sr); f++) {
  const clock = makeFrameClock(f, fps);
  sim.step({ clock, features: features.at(clock), pose, musical: musical.at(clock), params });
  sim.render();
  await sink.writeFrame({ frameIndex: f, timestampUs: frameToTimestampUs(f, fps), canvas });
}
```

Never hardcode resolution or particle count; both come from `SimConfig`.
