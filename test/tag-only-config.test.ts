import { expect, test } from 'vitest';
import { tagOnlyIds } from '../src/discovery.js';
import type {
  WorkspaceInventory,
  WorkspacePackage,
} from '../src/workspace-types.js';

const member = (name: string, isPrivate: boolean): WorkspacePackage => ({
  ecosystem: 'cargo',
  name,
  directory: `/repo/${name}`,
  path: name,
  manifestPath: `/repo/${name}/Cargo.toml`,
  private: isPrivate,
  manifest: {},
});
const inventory: WorkspaceInventory = {
  root: '/repo',
  source: 'Cargo.toml',
  packages: [member('server', true), member('lib', false)],
};

test('tagOnly returns the listed private package ids', () => {
  expect(tagOnlyIds(inventory, undefined)).toEqual(new Set());
  expect(tagOnlyIds(inventory, ['cargo:server'])).toEqual(
    new Set(['cargo:server']),
  );
});

test.each([
  [['cargo:missing'], 'tagOnly names no workspace package: cargo:missing.'],
  [['cargo:lib'], 'tagOnly package cargo:lib must be private'],
  ['cargo:server', 'tagOnly must be a list of unique package ids'],
  [['cargo:server', 'cargo:server'], 'tagOnly must be a list of unique'],
  [[1], 'tagOnly must be a list of unique package ids'],
])('tagOnly %j is rejected', (value, message) => {
  expect(() => tagOnlyIds(inventory, value)).toThrow(
    expect.objectContaining({
      code: 'EWORKSPACECONFIG',
      message: expect.stringContaining(message),
    }),
  );
});
