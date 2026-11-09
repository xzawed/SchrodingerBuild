import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { ProjectAccessDeniedError as FromAccess } from '../src/projects/access-error.js';
import { ProjectAccessDeniedError as FromProject } from '../src/projects/project-service.js';

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

test('edit sessions do not import the project service', () => {
  const text = readFileSync(join(src, 'edit-sessions/edit-session-service.ts'), 'utf8');
  expect(text.includes('projects/project-service.js')).toBe(false);
});

test('project access denial is the same class from both modules', () => {
  expect(FromProject).toBe(FromAccess);
  expect(new FromProject('no').name).toBe('ProjectAccessDeniedError');
});
