/**
 * Built-in starter presets. Param ids follow the module namespaces
 * (particles.*, post.*); ids not registered at load time are preserved and
 * take effect once their module registers them.
 */
import { PRESET_VERSION } from '../core';
import type { MappingPreset } from './preset';

export const BUILTIN_PRESETS: readonly MappingPreset[] = [
  {
    version: PRESET_VERSION,
    name: 'Pulse (builtin)',
    seed: 1,
    params: { 'particles.spring': 0.6, 'particles.curl': 0.2, 'particles.pointSize': 1.5, 'post.bloom': 0.4, 'post.trails': 0.2 },
    mappings: [
      { source: 'feature.low', target: 'particles.audioDisplace', inMin: 0.1, inMax: 0.9, outMin: 0, outMax: 1, curve: 'exp', mode: 'add' },
      { source: 'feature.onset', target: 'post.bloom', inMin: 0, inMax: 1, outMin: 0, outMax: 0.8, curve: 'easeOut', mode: 'add' },
      { source: 'musical.beatPhase', target: 'particles.pointSize', inMin: 0, inMax: 1, outMin: 0.8, outMax: 1.3, curve: 'sine', mode: 'multiply', amount: 0.5 },
    ],
  },
  {
    version: PRESET_VERSION,
    name: 'Drift (builtin)',
    seed: 7,
    params: { 'particles.spring': 0.2, 'particles.curl': 0.7, 'particles.pointSize': 1, 'post.bloom': 0.2, 'post.trails': 0.7 },
    mappings: [
      { source: 'feature.mid', target: 'particles.curl', inMin: 0, inMax: 1, outMin: 0.3, outMax: 1, curve: 'smoothstep', mode: 'replace' },
      { source: 'feature.loudness', target: 'post.trails', inMin: 0, inMax: 1, outMin: 0, outMax: 0.25, curve: 'log', mode: 'add' },
      { source: 'musical.barPhase', target: 'particles.curl', inMin: 0, inMax: 1, outMin: 0.9, outMax: 1.1, curve: 'sine', mode: 'multiply' },
    ],
  },
  {
    version: PRESET_VERSION,
    name: 'Shatter (builtin)',
    seed: 42,
    params: { 'particles.spring': 0.9, 'particles.curl': 0.1, 'particles.ejection': 0.5, 'particles.pointSize': 1.2, 'post.bloom': 0.6 },
    mappings: [
      { source: 'feature.onset', target: 'particles.ejection', inMin: 0.2, inMax: 1, outMin: 0, outMax: 1, curve: 'step', mode: 'add' },
      { source: 'feature.high', target: 'particles.audioDisplace', inMin: 0, inMax: 1, outMin: 0, outMax: 0.6, curve: 'easeIn', mode: 'add' },
      { source: 'feature.low', target: 'particles.spring', inMin: 0, inMax: 1, outMin: 1, outMax: 0.5, curve: 'linear', mode: 'multiply', amount: 0.8 },
    ],
  },
];
