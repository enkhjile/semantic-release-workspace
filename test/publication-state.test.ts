import { expect, test } from 'vitest';
import { validExecution } from '../src/publication-state.js';

const prepared = 'a'.repeat(40);
const tagOnly = [{ id: 'cargo:server', tagged: true }];

test('tag-only packages are a separate list of ids and tag progress', () => {
  expect(validExecution({ prepared, packages: [], tagOnly })).toBe(true);
  expect(
    validExecution({
      prepared,
      packages: [],
      tagOnly: [
        { id: 'npm:web', tagged: false },
        { id: 'python:worker', tagged: true },
      ],
    }),
  ).toBe(true);
  expect(validExecution({ prepared, packages: [] })).toBe(true);
});

test.each([
  ['an empty list', []],
  ['a non-list', { id: 'cargo:server', tagged: true }],
  ['a duplicate id', [...tagOnly, ...tagOnly]],
  ['a missing tag flag', [{ id: 'cargo:server' }]],
  ['upload fields', [{ ...tagOnly[0], published: true }]],
  ['a non-string id', [{ id: 1, tagged: true }]],
])('a tag-only list with %s is invalid', (_, value) => {
  expect(validExecution({ prepared, packages: [], tagOnly: value })).toBe(
    false,
  );
});

test('a package cannot be both uploaded and tag-only', () => {
  expect(
    validExecution({
      prepared,
      packages: [
        {
          id: 'cargo:server',
          destination: { ecosystem: 'cargo', registry: 'crates-io' },
          intent: false,
          published: false,
          tagged: false,
        },
      ],
      tagOnly: [{ id: 'cargo:server', tagged: false }],
    }),
  ).toBe(false);
});

test('completed receipts written before 1.0.0 remain valid history', () => {
  const sha = 'b'.repeat(40);
  const entry = {
    id: 'npm:core',
    destination: { ecosystem: 'npm', registry: 'https://registry.npmjs.org/' },
    intent: true,
    published: true,
    tagged: true,
    artifact: {
      commit: sha,
      ref: `refs/semantic-release-workspace/artifacts/${sha}/${'c'.repeat(64)}`,
      sha256: 'd'.repeat(64),
      integrity: `sha512-${'e'.repeat(86)}==`,
    },
  };
  expect(validExecution({ prepared, packages: [entry] })).toBe(true);
  // Prereleases up to 1.0.0-rc.1 also recorded an `acknowledged` flag.
  expect(
    validExecution({ prepared, packages: [{ ...entry, acknowledged: true }] }),
  ).toBe(true);
});
