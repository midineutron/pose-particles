import { describe, expect, it } from 'vitest';
import { avcCodecString, avcLevelFor, OUTPUT_PRESETS } from '../../src/offline/codec';
import { loopPosition, offsetMsToUs, sourceTimeUs } from '../../src/offline/timing';

describe('sourceTimeUs', () => {
  it('maps output frames to source time with integer us', () => {
    expect(sourceTimeUs(0, 60, 0)).toBe(0);
    expect(sourceTimeUs(300, 60, 0)).toBe(5_000_000);
    expect(sourceTimeUs(312, 60, 200_000)).toBe(5_000_000);
    expect(sourceTimeUs(0, 30, 250_000)).toBe(-250_000);
    expect(sourceTimeUs(0, 30, -250_000)).toBe(250_000);
  });
  it('rejects fractional offsets', () => {
    expect(() => sourceTimeUs(0, 30, 0.5)).toThrow(RangeError);
  });
  it('converts ms to us', () => {
    expect(offsetMsToUs(-12.5)).toBe(-12_500);
  });
});

describe('loopPosition', () => {
  it('is null before the video start', () => {
    expect(loopPosition(-1, 0, 1_000_000)).toBeNull();
  });
  it('wraps into the video range', () => {
    expect(loopPosition(2_500_000, 0, 1_000_000)).toEqual({ cycle: 2, timeUs: 500_000 });
    expect(loopPosition(1_000_000, 0, 1_000_000)).toEqual({ cycle: 1, timeUs: 0 });
    expect(loopPosition(1_100_000, 100_000, 1_000_000)).toEqual({ cycle: 1, timeUs: 100_000 });
  });
});

describe('H.264 level selection', () => {
  it('fits every v1 preset in High profile', () => {
    for (const p of OUTPUT_PRESETS) expect(avcCodecString(p.width, p.height, p.fps)).toMatch(/^avc1\.6400[0-9a-f]{2}$/);
  });
  it('picks level 4.2 for 1080p60 in both orientations and 4.0 for 1080p30', () => {
    expect(avcLevelFor(1920, 1080, 60)).toBe(42);
    expect(avcLevelFor(1080, 1920, 60)).toBe(42);
    expect(avcLevelFor(1920, 1080, 30)).toBe(40);
    expect(avcCodecString(1920, 1080, 60)).toBe('avc1.64002a');
  });
  it('scales to 4K', () => {
    expect(avcLevelFor(3840, 2160, 30)).toBe(51);
    expect(avcLevelFor(3840, 2160, 60)).toBe(52);
  });
});
