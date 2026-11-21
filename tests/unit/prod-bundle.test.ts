import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

/** Test-only code (window.__pp hooks, synthetic songs / poses, the harness page) stays out of `npm run build`. */
describe('production bundle', () => {
  it('contains no test hooks', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'pp-dist-'));
    const prev = { hooks: process.env.VITE_TEST_HOOKS, node: process.env.NODE_ENV };
    delete process.env.VITE_TEST_HOOKS;
    // vitest sets NODE_ENV=test, which would make import.meta.env.DEV true in the build.
    process.env.NODE_ENV = 'production';
    try {
      await build({ configFile: 'vite.config.ts', mode: 'production', logLevel: 'silent', build: { outDir, emptyOutDir: true } });
      const files = readdirSync(outDir, { recursive: true }) as string[];
      expect(files.some((f) => f.endsWith('harness.html'))).toBe(false);
      const js = files.filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n');
      expect(js.length).toBeGreaterThan(100_000);
      for (const marker of ['__pp', '__app', 'injectMidiClock', 'synthetic-pose', 'simulateDeviceLost', 'usedJSHeapSize']) {
        expect(js.includes(marker), marker).toBe(false);
      }
    } finally {
      if (prev.hooks !== undefined) process.env.VITE_TEST_HOOKS = prev.hooks;
      process.env.NODE_ENV = prev.node;
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});
