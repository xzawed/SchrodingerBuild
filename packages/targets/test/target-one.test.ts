import { describe, expect, test } from 'vitest';
import { parseTarget, parseTargets, targetFilePath, TargetSelectError, TargetsConfigError } from '../src/index.js';

// `api` is valid; `web` would fail parseTargets twice over (a bad network value, an unknown key).
const TWO = `targets:
  api:
    dir: services/api
    build:
      dockerfile: build.Dockerfile
      command: [cargo, build]
      artifacts: [target/release/api]
      caches: [/cache/cargo]
    run:
      dockerfile: run.Dockerfile
      command: [./api]
  web:
    build:
      dockerfile: build.Dockerfile
      command: [npm, run, build]
      artifacts: [dist]
      network: maybe
      future: 1
    run:
      dockerfile: run.Dockerfile
      command: [node, dist/main.js]
`;

/** What `TWO` would be with `web` fixed, so parseTargets can parse it for comparison. */
const TWO_FIXED = TWO.replace('      network: maybe\n      future: 1\n', '');

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a throw');
}

describe('parseTarget', () => {
  test('parseTarget checks only the chosen target', () => {
    expect(() => parseTargets(TWO)).toThrow(TargetsConfigError);
    expect(parseTarget(TWO, 'api')).toEqual(parseTargets(TWO_FIXED).get('api'));
  });

  test('parseTarget refuses an unknown key inside the chosen target', () => {
    const text = TWO.replace('      caches: [/cache/cargo]\n', '      caches: [/cache/cargo]\n      future: 1\n');
    const err = caught(() => parseTarget(text, 'api'));
    expect(err).toBeInstanceOf(TargetsConfigError);
    expect((err as TargetsConfigError).item).toBe('targets.api.build.future');
    expect((err as TargetsConfigError).problem).toBe('unknown key');
  });

  test('parseTarget names no target when the name is missing', () => {
    const err = caught(() => parseTarget(TWO, 'nope'));
    expect(err).toBeInstanceOf(TargetSelectError);
    expect((err as TargetSelectError).kind).toBe('unknown');
    expect((err as TargetSelectError).names).toEqual([]);
    expect((err as Error).message).not.toContain('api');
  });

  test('parseTarget without targets', () => {
    const missing = caught(() => parseTarget('devImage: rust\n', 'api'));
    expect(missing).toBeInstanceOf(TargetsConfigError);
    expect((missing as TargetsConfigError).item).toBe('targets');
    expect((missing as TargetsConfigError).problem).toBe('missing');
    const list = caught(() => parseTarget('targets: []\n', 'api'));
    expect(list).toBeInstanceOf(TargetsConfigError);
    expect((list as TargetsConfigError).item).toBe('targets');
  });

  test('targetFilePath joins dir', () => {
    expect(targetFilePath({ dir: '' }, 'build.Dockerfile')).toBe('build.Dockerfile');
    expect(targetFilePath({ dir: 'services/api' }, 'build.Dockerfile')).toBe('services/api/build.Dockerfile');
  });
});
