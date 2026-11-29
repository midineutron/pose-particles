/**
 * Built-in starter presets. Every param id and mapping target is registered
 * by the app registry (tests/unit/app-registry.test.ts checks this).
 */
import { PRESET_VERSION, type Preset } from '../core';

export const BUILTIN_PRESETS: readonly Preset[] = [
  {
    version: PRESET_VERSION,
    name: 'Pulse (builtin)',
    seed: 1,
    // Emitter: the body streams off the skeleton, pulsing faster on kicks, with a slight aura past the edge.
    params: {
      'particles.spring': 80, 'particles.noiseAmp': 0.6, 'particles.size': 3, 'post.bloomStrength': 0.6, 'post.trailHalfLife': 0.06,
      'particles.emission': 0.9, 'particles.alpha': 0.18, 'particles.emitSpeed': 0.4, 'particles.emitLife': 1, 'particles.emitReach': 1.2,
    },
    mappings: [
      { source: 'feature.low', target: 'particles.audioLow', inMin: 0.1, inMax: 0.9, outMin: 0, outMax: 0.6, curve: 'exp', mode: 'add' },
      { source: 'feature.onset', target: 'post.bloomStrength', inMin: 0, inMax: 1, outMin: 0, outMax: 0.8, curve: 'easeOut', mode: 'add' },
      { source: 'musical.beatPhase', target: 'particles.size', inMin: 0, inMax: 1, outMin: 0.8, outMax: 1.3, curve: 'sine', mode: 'multiply', amount: 0.5 },
    ],
  },
  {
    version: PRESET_VERSION,
    name: 'Drift (builtin)',
    seed: 7,
    // Emitter: slow smoke rising off the bones and drifting past the body edge.
    params: {
      'particles.spring': 25, 'particles.noiseAmp': 2, 'particles.noiseSpeed': 0.5, 'particles.size': 2.5, 'post.bloomStrength': 0.4, 'post.trailHalfLife': 0.4,
      'particles.emission': 1, 'particles.alpha': 0.18, 'particles.emitSpeed': 0.2, 'particles.emitLife': 2.5, 'particles.emitReach': 1.8, 'particles.emitJoints': 0.35,
    },
    mappings: [
      { source: 'feature.mid', target: 'particles.noiseAmp', inMin: 0, inMax: 1, outMin: 1, outMax: 4, curve: 'smoothstep', mode: 'replace' },
      { source: 'feature.loudness', target: 'post.trailHalfLife', inMin: 0, inMax: 1, outMin: 0, outMax: 0.3, curve: 'log', mode: 'add' },
      { source: 'musical.barPhase', target: 'particles.hue', inMin: 0, inMax: 1, outMin: 0.5, outMax: 0.7, curve: 'sine', mode: 'replace' },
    ],
  },
  {
    version: PRESET_VERSION,
    name: 'Shatter (builtin)',
    seed: 42,
    // Fill: the solid sprung body (joint-velocity ejection needs homes to snap back to).
    params: { 'particles.spring': 120, 'particles.noiseAmp': 0.4, 'particles.ejectRate': 6, 'particles.size': 3.5, 'post.bloomStrength': 0.9, 'particles.emission': 0 },
    mappings: [
      { source: 'feature.onset', target: 'particles.ejectGain', inMin: 0.2, inMax: 1, outMin: 0, outMax: 2, curve: 'step', mode: 'add' },
      { source: 'feature.high', target: 'particles.audioHigh', inMin: 0, inMax: 1, outMin: 0, outMax: 0.03, curve: 'easeIn', mode: 'add' },
      { source: 'feature.low', target: 'particles.spring', inMin: 0, inMax: 1, outMin: 1, outMax: 0.5, curve: 'linear', mode: 'multiply', amount: 0.8 },
    ],
  },
];
