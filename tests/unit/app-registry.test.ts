import { describe, expect, it } from 'vitest';
import { createAppRegistry } from '../../src/app/registry';
import { BUILTIN_PRESETS } from '../../src/mapping';

describe('app registry', () => {
  it('registers the real module params once (no placeholders, no duplicates)', () => {
    const r = createAppRegistry();
    const ids = r.list().map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('particles.spring');
    expect(ids).toContain('post.bloomStrength');
    expect(ids).toContain('pose.smoothing.minCutoff');
  });

  it('builtin presets only reference registered params, within range', () => {
    const r = createAppRegistry();
    for (const p of BUILTIN_PRESETS) {
      for (const [id, v] of Object.entries(p.params)) {
        const d = r.get(id);
        expect(d, `${p.name}: ${id}`).toBeDefined();
        expect(v).toBeGreaterThanOrEqual(d!.min);
        expect(v).toBeLessThanOrEqual(d!.max);
      }
      for (const m of p.mappings) expect(r.get(m.target), `${p.name}: mapping -> ${m.target}`).toBeDefined();
    }
  });
});
