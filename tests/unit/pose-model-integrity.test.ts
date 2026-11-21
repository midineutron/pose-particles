import { describe, expect, it } from 'vitest';
import { DEFAULT_POSE_CONFIG, verifyModelBytes } from '../../src/pose';
import { livePoseConfig } from '../../src/live/poseTracker';

describe('pose model integrity', () => {
  const bytes = new TextEncoder().encode('abc');
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

  it('accepts matching bytes and rejects anything else', async () => {
    await expect(verifyModelBytes(bytes, abc, 'm.task')).resolves.toBeUndefined();
    await expect(verifyModelBytes(bytes, abc.toUpperCase(), 'm.task')).resolves.toBeUndefined();
    await expect(verifyModelBytes(new TextEncoder().encode('abd'), abc, 'm.task')).rejects.toThrow(/integrity check failed for m\.task/);
  });

  it('every built-in model config pins a hash', () => {
    for (const c of [DEFAULT_POSE_CONFIG, livePoseConfig('full'), livePoseConfig('heavy')]) expect(c.modelSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(livePoseConfig('full').modelSha256).not.toBe(livePoseConfig('heavy').modelSha256);
  });
});
