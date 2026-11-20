import { test } from '@playwright/test';

test('smoke: harness runs and prints luma', async ({ page }) => {
  const logs: string[] = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  await page.goto(`/dev/particles.harness.html?frames=40&count=20000&width=320&height=180&seed=7&${process.env.Q ?? ''}`);
  await page.waitForFunction(() => (window as any).__particles !== undefined, null, { timeout: 90_000 });
  const r = await page.evaluate(() => (window as any).__particles);
  console.log(r.error ?? '', r.luma.map((x: number) => x.toFixed(1)).join(' '), logs.filter((l) => !l.includes('vite')).slice(0, 10).join('\n'));
  await page.screenshot({ path: '/private/tmp/claude-501/-Users-rsuzuki-Documents-github/735ec97e-b088-4bf1-94a3-5e006efce1e6/scratchpad/smoke.png' });
});
