import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static determinism guard: simulation-path directories may not read the wall
 * clock or unseeded randomness. Live/IO modules (live/, time/, pose/, offline/,
 * ui/) legitimately use timestamps and are not scanned.
 */
const SIM_DIRS = ['src/core', 'src/particles', 'src/post', 'src/mapping'];
const FORBIDDEN = [/\bMath\.random\s*\(/, /\bDate\.now\s*\(/, /\bperformance\.now\s*\(/, /\bnew Date\s*\(/];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(ts|js)$/.test(p) && !/\.test\.ts$/.test(p) ? [p] : [];
  });
}

describe('determinism guard', () => {
  it.each(SIM_DIRS)('%s has no wall clock or Math.random', (dir) => {
    const hits: string[] = [];
    for (const file of walk(dir)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (FORBIDDEN.some((re) => re.test(line))) hits.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
