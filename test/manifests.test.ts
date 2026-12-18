import { expect, test } from 'vitest';
import { editCargoLock, editManifest } from '../src/manifests.js';

test('Cargo edits preserve comments, quoted target keys and unrelated formatting', () => {
  const before =
    '# keep\n[package]\nname = "app"\nversion.workspace = true # inheritance\n[target.\'cfg(unix)\'.dependencies]\nrenamed = { package="lib", path="../lib" } # dependency\n';
  const result = editManifest('Cargo.toml', before, [
    { field: ['package', 'version'], value: '1.2.0' },
    {
      field: ['target', 'cfg(unix)', 'dependencies', 'renamed', 'version'],
      value: '^2.0.0',
    },
  ]);
  expect(result).toContain('# keep');
  expect(result).toContain('version = "1.2.0" # inheritance');
  expect(result).toContain('package="lib", path="../lib"');
  expect(result).toContain('version = "^2.0.0"');
  expect(result).toContain('# dependency');
});

test('JSON edits retain unknown fields and original indentation', () => {
  const result = editManifest(
    'package.json',
    '{\n\t"name": "app",\n\t"custom": {"keep": true}\n}\n',
    [{ field: ['version'], value: '1.2.0' }],
  );
  expect(JSON.parse(result)).toEqual({
    name: 'app',
    custom: { keep: true },
    version: '1.2.0',
  });
  expect(result).toContain('\t"version"');
});

test('Cargo explicit inheritance subtables become valid independent versions', () => {
  const before =
    '[package]\nname = "app"\n[package.version]\nworkspace = true # keep\n[dependencies]\n';
  const result = editManifest('Cargo.toml', before, [
    { field: ['package', 'version'], value: '1.2.0' },
  ]);
  expect(result).toContain('version = "1.2.0"');
  expect(result).not.toContain('[package.version]');
  expect(result).toContain('# keep');
});

test('Cargo inline table additions follow the last entry without a stray space', () => {
  const result = editManifest(
    'Cargo.toml',
    '[workspace.dependencies]\ncore = { path = "crates/core" } # keep\ntight = {path="crates/tight"}\n',
    [
      {
        field: ['workspace', 'dependencies', 'core', 'version'],
        value: '0.1.0',
      },
      {
        field: ['workspace', 'dependencies', 'tight', 'version'],
        value: '0.1.0',
      },
    ],
  );
  expect(result).toBe(
    '[workspace.dependencies]\ncore = { path = "crates/core", version = "0.1.0" } # keep\ntight = {path="crates/tight", version = "0.1.0"}\n',
  );
});

test('Cargo.lock edits change only workspace member versions', () => {
  const before = [
    'version = 4',
    '',
    '[[package]]',
    'name = "core"',
    'version = "0.0.0"',
    '',
    '[[package]]',
    'name = "core"',
    'version = "0.0.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    'checksum = "abc"',
    '',
    '[[package]]',
    'name = "app"',
    'version = "0.0.0"',
    'dependencies = [',
    ' "core 0.0.0",',
    ' "core 0.0.0 (registry+https://github.com/rust-lang/crates.io-index)",',
    ']',
    '',
  ].join('\n');
  const result = editCargoLock(
    before,
    new Map([
      ['core', '0.1.0'],
      ['app', '1.0.0'],
    ]),
  );
  expect(result).toBe(
    before
      .replace(
        'name = "core"\nversion = "0.0.0"\n\n',
        'name = "core"\nversion = "0.1.0"\n\n',
      )
      .replace(
        'name = "app"\nversion = "0.0.0"',
        'name = "app"\nversion = "1.0.0"',
      )
      .replace(' "core 0.0.0",', ' "core 0.1.0",'),
  );
  expect(editCargoLock(before, new Map([['core', '0.0.0']]))).toBe(before);
});
