import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaPipePoseProvider } from '../../src/pose';

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  terminated = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(msg: { type: string; id?: number }): void {
    if (msg.type === 'init') setTimeout(() => this.onmessage?.({ data: { type: 'ready', id: msg.id } }), 0);
  }
  terminate(): void {
    this.terminated = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWorker.all = [];
});

describe('MediaPipePoseProvider.dispose', () => {
  it('terminates the worker so a wedged GL context cannot outlive the provider', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const p = new MediaPipePoseProvider();
    await p.init({ maxPeople: 1, segmentation: true });
    expect(FakeWorker.all).toHaveLength(1);
    p.dispose();
    expect(FakeWorker.all[0]!.terminated).toBe(true);
  });
});
