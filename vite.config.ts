import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * VITE_TEST_HOOKS=1 makes a test build: window.__pp test hooks in the app
 * (src/app/testHooks.ts) and the determinism harness page. Without it the
 * production build contains neither.
 */
const TEST_BUILD = process.env.VITE_TEST_HOOKS === '1';

export default defineConfig({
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
