import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

/**
 * Real Chrome with WebGPU. Uses the installed Google Chrome when present
 * (the product target), else Playwright's bundled Chromium.
 * PW_HEADED=1 forces a headed window (fallback if headless WebGPU breaks).
 */
const hasChrome = existsSync('/Applications/Google Chrome.app');
const PORT = Number(process.env.PW_PORT ?? 5199);

export default defineConfig({
  testDir: 'tests/browser',
  timeout: 120_000,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    headless: process.env.PW_HEADED !== '1',
    ...(hasChrome ? { channel: 'chrome' } : {}),
    launchOptions: {
      args: ['--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist'],
    },
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/harness.html`,
    // Opt-in only: reusing a server on a shared port can silently test another worktree.
    reuseExistingServer: process.env.PW_REUSE === '1',
  },
});
