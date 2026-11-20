import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_AAC_PRIMING, clampAacPriming } from '../../src/offline/aacPriming';

describe('AAC priming calibration', () => {
  it('clamps the measured delay to [0, 4096] samples', () => {
    expect(clampAacPriming(2112)).toBe(2112);
    expect(clampAacPriming(-5)).toBe(0);
    expect(clampAacPriming(9000)).toBe(MAX_AAC_PRIMING);
    expect(MAX_AAC_PRIMING).toBe(4096);
  });
});

describe('production render path', () => {
  it('the Math.random teeth probe in renderProject is gated behind import.meta.env.DEV', () => {
    const src = readFileSync('src/app/offlineProject.ts', 'utf8');
    const uses = src.split('\n').filter((l) => /\bMath\.random\s*\(/.test(l));
    expect(uses).toHaveLength(1);
    // The only use sits in the true branch of `import.meta.env.DEV && o.probeRandom ? ... : ...`,
    // which vite constant-folds away in production builds.
    expect(src).toMatch(/import\.meta\.env\.DEV\s*&&\s*o\.probeRandom\s*\?[\s\S]{0,200}?Math\.random/);
  });
});
