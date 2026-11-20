import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Production modules may not import from src/dev (dev pages and harnesses only). */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return p === join('src', 'dev') ? [] : walk(p);
    return /\.ts$/.test(p) && !/\.test\.ts$/.test(p) ? [p] : [];
  });
}

describe('module layout', () => {
  it('nothing outside src/dev imports from src/dev', () => {
    const hits = walk('src').filter((f) => /from\s+'(\.\.\/)+dev\//.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});
