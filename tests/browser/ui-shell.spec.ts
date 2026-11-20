import { expect, test, type Page } from '@playwright/test';
import type { AppShell } from '../../src/ui';

type Win = Window & { __app?: AppShell };

async function open(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/');
  await page.waitForFunction(() => (window as Win).__app !== undefined);
  return errors;
}

test('controls are generated from the registry and mode switcher toggles panels', async ({ page }) => {
  const errors = await open(page);
  const controls = page.locator('#controls');
  await expect(controls.getByText('Particles', { exact: true })).toBeVisible();
  await expect(controls.getByText('Musical time (offline)')).toBeVisible();
  await expect(controls.getByText('BPM')).toBeVisible();

  for (const mode of ['offline', 'live', 'preview'] as const) {
    await page.click(`#modes button[data-mode="${mode}"]`);
    await expect(page.locator(`#mode-panels [data-mode="${mode}"]`)).toBeVisible();
    await expect(page.locator('#mode-panels section[data-mode]:visible')).toHaveCount(1);
    expect(await page.evaluate(() => (window as Win).__app!.mode)).toBe(mode);
  }

  // The output stage lives outside the controls; hiding the UI leaves the stage.
  await page.keyboard.press('h');
  await expect(controls).toBeHidden();
  await expect(page.locator('#mode-panels')).toBeHidden();
  await expect(page.locator('#stage')).toBeVisible();
  await page.keyboard.press('h');
  await expect(controls).toBeVisible();
  await expect(page.locator('#status')).toContainText('frame:');
  expect(errors).toEqual([]);
});

test('mapping editor adds and removes mappings and drives the meter', async ({ page }) => {
  await open(page);
  await page.locator('#controls').getByText('Mappings', { exact: true }).first().click();
  const count = () => page.evaluate(() => (window as Win).__app!.store.preset.mappings.length);
  const before = await count();
  await page.getByRole('button', { name: 'Add mapping' }).click();
  expect(await count()).toBe(before + 1);
  // The new mapping's meter follows the features it is fed.
  const meterFor = (v: number) =>
    page.evaluate((v) => {
      const app = (window as Win).__app!;
      app.updateMeters({
        features: { low: v, mid: v, high: v, onset: v, loudness: v },
        musical: { bpm: 120, beat: v, bar: 0, beatPhase: v, barPhase: v / 4, beatsPerBar: 4, status: 'ok' },
      });
      return app.mappingEditor.meterValues().at(-1)!.input;
    }, v);
  expect(await meterFor(0.2)).not.toBe(await meterFor(0.8));
  await page.getByRole('button', { name: 'Remove' }).last().click();
  expect(await count()).toBe(before);

  // Resolved params respond to features through the preset's mappings.
  const a = await page.evaluate(() => JSON.stringify((window as Win).__app!.resolve({
    features: { low: 0, mid: 0, high: 0, onset: 0, loudness: 0 },
    musical: { bpm: 120, beat: 0, bar: 0, beatPhase: 0, barPhase: 0, beatsPerBar: 4, status: 'ok' },
  })));
  const b = await page.evaluate(() => JSON.stringify((window as Win).__app!.resolve({
    features: { low: 1, mid: 1, high: 1, onset: 1, loudness: 1 },
    musical: { bpm: 120, beat: 0.5, bar: 0, beatPhase: 0.5, barPhase: 0.125, beatsPerBar: 4, status: 'ok' },
  })));
  expect(a).not.toBe(b);
});

test('preset save to library survives a reload and loads back identically', async ({ page }) => {
  await open(page);
  await page.evaluate(() => localStorage.clear());
  const saved = await page.evaluate(() => {
    const app = (window as Win).__app!;
    app.store.preset.name = 'e2e';
    app.store.preset.params['later.module.param'] = 0.123;
    const snap = app.store.snapshot();
    app.library.save(snap);
    return snap;
  });
  await page.reload();
  await page.waitForFunction(() => (window as Win).__app !== undefined);
  const loaded = await page.evaluate(() => {
    const app = (window as Win).__app!;
    const r = app.library.load('e2e');
    if (!r.ok) throw new Error(r.errors.join());
    app.presetPanel.load(r.preset);
    return app.store.snapshot();
  });
  expect(loaded).toEqual(saved);
  await expect(page.locator('#controls').getByText('Unregistered')).toHaveCount(1);
});
