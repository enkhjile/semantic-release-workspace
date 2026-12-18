import { expect, test } from 'vitest';
import { sharedFileEntries } from '../src/discovery.js';
import type {
  WorkspaceInventory,
  WorkspacePackage,
} from '../src/workspace-types.js';

const member = (name: string): WorkspacePackage => ({
  ecosystem: 'cargo',
  name,
  directory: `/repo/${name}`,
  path: name,
  manifestPath: `/repo/${name}/Cargo.toml`,
  private: true,
  manifest: {},
});
const inventory: WorkspaceInventory = {
  root: '/repo',
  source: 'Cargo.toml',
  packages: [member('server'), member('lib')],
};

test('sharedFiles entries resolve their package ids', () => {
  expect(sharedFileEntries(inventory, undefined)).toEqual([]);
  expect(
    sharedFileEntries(inventory, [
      './Cargo.lock',
      { files: ['Dockerfile'], packages: ['cargo:server'] },
    ]),
  ).toEqual([
    {
      patterns: ['Cargo.lock'],
      packages: new Set(['cargo:server', 'cargo:lib']),
    },
    { patterns: ['Dockerfile'], packages: new Set(['cargo:server']) },
  ]);
});

test.each([
  [
    [{ files: ['Dockerfile'], packages: ['cargo:missing'] }],
    'sharedFiles names no workspace package: cargo:missing.',
  ],
  ['Dockerfile', 'sharedFiles must contain'],
  [['../escape'], 'sharedFiles must contain'],
  [[{ files: ['Dockerfile'], packages: [] }], 'sharedFiles must contain'],
  [
    [{ files: ['Dockerfile'], packages: ['cargo:lib', 'cargo:lib'] }],
    'sharedFiles must contain',
  ],
  [
    [{ files: ['../Dockerfile'], packages: ['cargo:lib'] }],
    'sharedFiles must contain',
  ],
  [[{ files: [], packages: ['cargo:lib'] }], 'sharedFiles must contain'],
  [
    [{ files: ['Dockerfile'], packages: ['cargo:lib'], extra: true }],
    'sharedFiles must contain',
  ],
])('sharedFiles %j is rejected', (value, message) => {
  expect(() => sharedFileEntries(inventory, value)).toThrow(
    expect.objectContaining({
      code: 'EWORKSPACECONFIG',
      message: expect.stringContaining(message),
    }),
  );
});
