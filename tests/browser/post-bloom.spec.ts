import { expect, test } from '@playwright/test';

/**
 * BloomNode defaults to a FRAME update, which three runs whenever its own rAF
 * loop advances the frame id (wall clock). PostChain disables that and drives
 * bloom explicitly, so bloom runs exactly once per PostChain.render().
 */
test('bloom runs exactly once per PostChain.render(), independent of display frames', async ({ page }) => {
  await page.goto('/harness.html?frames=0&count=1000&width=64&height=64');
  await page.waitForFunction(() => window.__harness !== undefined, null, { timeout: 60_000 });
  const r = (await page.evaluate(`(async () => {
    const { createRenderer } = await import('/src/particles/createRenderer.ts');
    const { PostChain } = await import('/src/post/postChain.ts');
    const canvas = document.createElement('canvas');
    const renderer = await createRenderer(canvas, 64, 36);
    const post = new PostChain(renderer, 64, 36);
    const bloom = post.bloomNode;
    let runs = 0;
    const orig = bloom.updateBefore.bind(bloom);
    bloom.updateBefore = (f) => (runs++, orig(f));
    const raf = () => new Promise((res) => requestAnimationFrame(() => res()));
    const counts = [];
    for (let i = 0; i < 5; i++) {
      post.render();
      counts.push(runs);
      // Let three's animation loop advance its frame id between renders.
      await raf();
      await raf();
    }
    // Several renders inside one display frame.
    post.render();
    post.render();
    counts.push(runs);
    post.dispose();
    await renderer.dispose();
    return counts;
  })()`)) as number[];
  expect(r).toEqual([1, 2, 3, 4, 5, 7]);
});
