import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { attributeCommits } from '../src/attribution.js';
import { discoverWorkspaces, sharedFileEntries } from '../src/discovery.js';
import { fixture, roots } from './fixtures/repository.js';

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function repo() {
  const f = fixture();
  function file(path: string, content: string) {
    mkdirSync(join(f.cwd, path, '..'), { recursive: true });
    writeFileSync(join(f.cwd, path), content);
  }
  file('package.json', '{"name":"root","workspaces":["packages/**"]}');
  for (const name of ['a', 'b'])
    file(`packages/${name}/package.json`, JSON.stringify({ name }));
  f.git(f.cwd, 'add', '.');
  f.commit('chore: setup');
  function change(message: string) {
    f.git(f.cwd, 'add', '.');
    return { hash: f.commit(message), message };
  }
  return { ...f, file, change };
}

test('first-parent merge attribution excludes changes already on the main branch', async () => {
  const f = repo();
  f.git(f.cwd, 'checkout', '-b', 'topic');
  f.file('packages/a/topic.js', 'topic');
  f.git(f.cwd, 'add', '.');
  f.git(f.cwd, 'commit', '-m', 'feat: topic');
  f.git(f.cwd, 'checkout', 'main');
  f.file('packages/b/main.js', 'main');
  f.git(f.cwd, 'add', '.');
  f.commit('fix: main');
  f.git(f.cwd, 'merge', '--no-ff', 'topic', '-m', 'feat: merge topic');
  const hash = f.git(f.cwd, 'rev-parse', 'HEAD');
  const inventory = await discoverWorkspaces(f.cwd);
  const owners = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [{ hash, message: 'feat: merge topic' }],
    [],
  );
  expect(owners.get('npm:a')).toEqual([{ hash, message: 'feat: merge topic' }]);
  expect(owners.get('npm:b')).toEqual([]);
});

test('NUL-delimited file names retain whitespace and both co-located ecosystems own files', async () => {
  const f = repo();
  f.file('Cargo.toml', '[workspace]\nmembers=["packages/a"]');
  f.file('packages/a/Cargo.toml', '[package]\nname="a"');
  f.file('packages/a/ space\nname ', 'value');
  f.git(f.cwd, 'add', '.');
  const hash = f.commit('fix: unusual file');
  const inventory = await discoverWorkspaces(f.cwd);
  const owners = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [{ hash, message: 'fix: unusual file' }],
    [],
  );
  expect(owners.get('npm:a')?.[0]?.hash).toBe(hash);
  expect(owners.get('cargo:a')?.[0]?.hash).toBe(hash);
  expect(owners.get('npm:b')).toEqual([]);
});

test('initial root commits and shared glob overrides retain their owners', async () => {
  const f = repo();
  f.file('Cargo.toml', '[package]\nname="root-crate"');
  f.git(f.cwd, 'add', '.');
  // A parentless commit whose tree already has the root manifest.
  const message = 'chore: initialize root crate';
  const initial = {
    hash: f.git(
      f.cwd,
      'commit-tree',
      f.git(f.cwd, 'write-tree'),
      '-m',
      message,
    ),
    message,
  };
  const inventory = await discoverWorkspaces(f.cwd);
  const root = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [initial],
    [],
  );
  expect(root.get('cargo:root-crate')).toEqual([initial]);
  f.change('chore: add root crate');
  f.file('package.json', '{"name":"root","workspaces":["packages/*"]}');
  const shared = f.change('fix: shared root');
  const all = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [shared],
    sharedFileEntries(inventory, ['package.json']),
  );
  expect([...all.values()].every((commits) => commits.length === 1)).toBe(true);
});

test('changes in a directory before its manifest existed belong to the enclosing package', async () => {
  const f = repo();
  f.file('Cargo.toml', '[package]\nname="root-crate"');
  f.change('chore: add root crate');
  f.file('packages/c/index.js', 'draft');
  const before = f.change('feat: draft code in packages/c');
  f.file('packages/c/package.json', JSON.stringify({ name: 'c' }));
  const created = f.change('fix(c): add c');
  f.file('packages/c/index.js', 'final');
  const after = f.change('fix(c): finish c');
  const inventory = await discoverWorkspaces(f.cwd);
  const owners = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [after, created, before],
    [],
  );
  expect(owners.get('npm:c')).toEqual([after, created]);
  expect(owners.get('cargo:root-crate')).toEqual([before]);
});

test('shared changes skip packages whose manifest does not exist at that commit', async () => {
  const f = repo();
  f.file('shared.config', 'before');
  const before = f.change('fix: shared before c');
  f.file('packages/c/package.json', JSON.stringify({ name: 'c' }));
  const created = f.change('test(c): add c');
  f.file('shared.config', 'after');
  const after = f.change('fix: shared after c');
  const inventory = await discoverWorkspaces(f.cwd);
  const owners = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [after, created, before],
    sharedFileEntries(inventory, ['shared.config']),
  );
  expect(owners.get('npm:a')).toEqual([after, before]);
  expect(owners.get('npm:c')).toEqual([after, created]);
});

test('a shared entry with packages counts only for those packages and keeps path owners', async () => {
  const f = repo();
  f.file('Dockerfile', 'FROM scratch');
  f.file('packages/b/index.js', 'b');
  const commit = f.change('fix: rebuild image');
  const inventory = await discoverWorkspaces(f.cwd);
  const attribute = (sharedFiles: unknown) =>
    attributeCommits(
      { cwd: f.cwd, env: process.env },
      inventory.packages,
      [commit],
      sharedFileEntries(inventory, sharedFiles),
    );
  const owners = await attribute([
    { files: ['Dockerfile'], packages: ['npm:a'] },
  ]);
  expect(owners.get('npm:a')).toEqual([commit]);
  expect(owners.get('npm:b')).toEqual([commit]);
  const only = await attribute([
    { files: ['packages/b/**'], packages: ['npm:a'] },
  ]);
  expect(only.get('npm:b')).toEqual([commit]);
});

test('shared ! patterns skip excluded files per list or entry and keep path owners', async () => {
  const f = repo();
  f.file('shared/test-support/helper.js', 'helper');
  const support = f.change('fix: test helper');
  f.file('shared/README.md', 'docs');
  const docs = f.change('fix: shared docs');
  f.file('shared/NOTES.md', 'more docs');
  f.file('shared/lib.js', 'lib');
  const mixed = f.change('fix: shared library');
  f.file('packages/b/index.js', 'b');
  const owned = f.change('fix: b');
  const inventory = await discoverWorkspaces(f.cwd);
  const owners = await attributeCommits(
    { cwd: f.cwd, env: process.env },
    inventory.packages,
    [owned, mixed, docs, support],
    sharedFileEntries(inventory, [
      'shared/**',
      '!shared/test-support/**',
      '!**/*.md',
      { files: ['packages/**', '!packages/b/**'], packages: ['npm:a'] },
    ]),
  );
  // A file counts when it matches a glob and none of its ! patterns.
  expect(owners.get('npm:a')).toEqual([mixed]);
  // An exclusion narrows only shared matching, never the owning package.
  expect(owners.get('npm:b')).toEqual([owned, mixed]);
});
