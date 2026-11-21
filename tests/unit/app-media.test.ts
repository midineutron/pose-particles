import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaController } from '../../src/app/media';

function fakeElement() {
  return {
    paused: true,
    currentTime: 0,
    duration: 10,
    src: '',
    muted: false,
    playsInline: false,
    preload: '',
    async play() {
      this.paused = false;
    },
    pause() {
      this.paused = true;
    },
    addEventListener() {},
    removeAttribute(k: string) {
      if (k === 'src') this.src = '';
    },
  };
}

let created: string[];
let revoked: string[];
beforeEach(() => {
  created = [];
  revoked = [];
  vi.stubGlobal('document', { createElement: fakeElement });
  vi.stubGlobal('URL', {
    createObjectURL: () => {
      const u = `blob:${created.length}`;
      created.push(u);
      return u;
    },
    revokeObjectURL: (u: string) => revoked.push(u),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('MediaController', () => {
  it('songTime is the heard position: currentTime minus output latency while playing', async () => {
    const m = new MediaController();
    m.outputLatency = () => 0.2;
    m.setSong(new Blob(['x']), 'a.wav');
    (m.audio as unknown as { currentTime: number }).currentTime = 3;
    expect(m.songTime).toBe(3); // paused: what is heard has caught up
    await m.play();
    expect(m.songTime).toBeCloseTo(2.8, 9);
    (m.audio as unknown as { currentTime: number }).currentTime = 0.1;
    expect(m.songTime).toBe(0);
  });

  it('revokes the previous object URL when a song or video is replaced', () => {
    const m = new MediaController();
    m.setSong(new Blob(['a']), 'a');
    m.setSong(new Blob(['b']), 'b');
    m.setVideo(new Blob(['v']), 'v');
    m.setVideo(null);
    expect(created).toEqual(['blob:0', 'blob:1', 'blob:2']);
    expect(revoked).toEqual(['blob:0', 'blob:2']);
  });
});
