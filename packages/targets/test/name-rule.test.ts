import { DEV_TARGET_NAME } from '@sbuild/ext-protocol';
import { describe, expect, it } from 'vitest';
import { TARGET_NAME } from '../src/rules.js';

describe('target name rule', () => {
  // ext-protocol carries its own copy so the container bundle never takes @sbuild/targets (M13 design 5.1, 5.2).
  it("the editor's dev.target rule is the target name rule", () => {
    expect(DEV_TARGET_NAME.source).toBe(TARGET_NAME.source);
    expect(DEV_TARGET_NAME.flags).toBe(TARGET_NAME.flags);
  });
});
