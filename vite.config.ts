import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * VITE_TEST_HOOKS=1 makes a test build: window.__pp test hooks in the app
 * (src/app/testHooks.ts) and the determinism harness page. Without it the
 * production build contains neither.
 */
const TEST_BUILD = process.env.VITE_TEST_HOOKS === '1';

export default defineConfig({
  // GitHub Pages serves this repo from a subpath (/<repo>/), not the domain root.
  // Vite rewrites the root-absolute entry points in index.html/harness.html with this
  // base at build time. Locally (and for `vite preview`) the default '/' still applies
  // unless VITE_BASE is set, so dev is unaffected.
  base: process.env.VITE_BASE ?? '/',
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        ...(TEST_BUILD ? { harness: resolve(__dirname, 'harness.html') } : {}),
      },
    },
  },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@mediapipe/tasks-vision'] },
});
