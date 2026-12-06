import { describe, expect, it } from 'vitest';
import { compareVersions } from '../src/version.ts';

/** In order of precedence, the specification's own example included. */
const ORDERED = [
  '0.9.0',
  '1.0.0-0',
  '1.0.0-9',
  '1.0.0-10',
  '1.0.0-alpha',
  '1.0.0-alpha.1',
  '1.0.0-alpha.beta',
  '1.0.0-beta',
  '1.0.0-beta.2',
  '1.0.0-beta.11',
  '1.0.0-rc.1',
  '1.0.0',
  '1.0.1',
  '1.2.0',
  '1.10.0',
  '2.0.0-rc.1',
  '10.0.0',
  '90071992547409910.0.0',
  '90071992547409911.0.0',
];

describe('compareVersions', () => {
  it('orders every pair by semver precedence', () => {
    for (const [i, a] of ORDERED.entries()) {
      for (const [j, b] of ORDERED.entries()) {
        expect(compareVersions(a, b), `${a} and ${b}`).toBe(Math.sign(i - j));
      }
    }
  });

  it('ignores build metadata', () => {
    expect(compareVersions('1.0.0+one', '1.0.0+two')).toBe(0);
    expect(compareVersions('1.0.0-rc.1+one', '1.0.0')).toBe(-1);
  });

  it.each(['', '1', '1.0', 'v1.0.0', '1.0.0.0', '01.0.0', '1.0.0-', '1.0.0-01', '1.0.0-a..b', 'main', 'dev-3f2a'])(
    'does not order "%s"',
    (version) => {
      expect(compareVersions(version, '1.0.0')).toBeNull();
      expect(compareVersions('1.0.0', version)).toBeNull();
    },
  );
});
