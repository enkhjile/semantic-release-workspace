import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanupFixtures } from './fixtures/cleanup.js';
import { registry } from './fixtures/registry.js';
import { fixture } from './fixtures/repository.js';

vi.setConfig({ testTimeout: 120_000 });
afterEach(cleanupFixtures);

const write = (root: string, files: Record<string, string>) => {
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), contents);
  }
};

// A deployed binary, a private library it links by path only, and a crate
// published to a registry.
async function tagOnlyWorkspace() {
  const repo = fixture();
  const service = await registry();
  const manifests: Record<string, string> = {
    '.cargo/config.toml': `[registries.fixture]\nindex = "sparse+${service.url}/cargo/index/"\n`,
    '.gitignore': 'Cargo.lock\ntarget/\n',
    'Cargo.toml':
      '[workspace]\nmembers = ["apps/*", "crates/*"]\nresolver = "3"\n',
    'crates/core/Cargo.toml':
      '[package]\nname = "deploy-core"\nversion = "1.0.0"\nedition = "2024"\npublish = false\n',
    'crates/lib/Cargo.toml':
      '[package]\nname = "deploy-lib"\nversion = "1.0.0"\nedition = "2024"\npublish = ["fixture"]\nlicense = "MIT"\ndescription = "Published library"\n',
    'apps/server/Cargo.toml':
      '[package]\nname = "deploy-server"\nversion = "1.0.0"\nedition = "2024"\npublish = false\n\n[dependencies]\ndeploy-core = { path = "../../crates/core" }\n',
  };
  write(repo.cwd, {
    ...manifests,
    'crates/core/src/lib.rs': 'pub fn value() -> u8 { 1 }\n',
    'crates/lib/src/lib.rs': 'pub fn value() -> u8 { 2 }\n',
    'apps/server/src/main.rs': 'fn main() { deploy_core::value(); }\n',
  });
  repo.git(repo.cwd, 'add', '.');
  repo.commit('feat: add server and libraries');
  const settings = {
    env: service.env,
    pluginConfig: {
      publish: true,
      cargo: { registry: 'fixture' },
      tagOnly: ['cargo:deploy-server'],
      sharedFiles: ['crates/core/**'],
    },
  };
  const unchanged = () => {
    for (const [file, contents] of Object.entries(manifests))
      expect(readFileSync(join(repo.cwd, file), 'utf8'), file).toBe(contents);
    expect(repo.git(repo.cwd, 'status', '--porcelain')).toBe('');
  };
  return { repo, service, settings, unchanged };
}

const tagOnlyEntries = (repo: ReturnType<typeof fixture>) =>
  repo.state().execution.tagOnly;

test('tag-only packages are versioned and tagged on the prepared commit without packaging or upload', async () => {
  const { repo, service, settings, unchanged } = await tagOnlyWorkspace();

  const result = repo.run(settings);
  expect(result.ok, result.logs).toBe(true);
  expect(service.state().uploads).toEqual(['cargo:deploy-lib@1.1.0']);
  expect(service.state().cargo['deploy-server']).toBeUndefined();
  // Tag-only packages are tagged once, after every upload.
  const published = result.logs.indexOf('Published cargo:deploy-lib@1.1.0.');
  const tagged = result.logs.indexOf(
    'Tagged cargo:deploy-server@1.1.0 without publishing.',
  );
  expect(published).toBeGreaterThan(-1);
  expect(tagged).toBeGreaterThan(published);

  const tags = repo.tags();
  expect(tags).toContain('cargo/deploy-server@1.1.0');
  expect(tags).toContain('cargo/deploy-lib@1.1.0');
  expect(tags.some((tag) => tag.includes('deploy-core'))).toBe(false);

  const state = repo.state();
  expect(state.status).toBe('complete');
  const server = state.planning.plan.packages.find(
    (pkg: { id: string }) => pkg.id === 'cargo:deploy-server',
  );
  expect(server).toMatchObject({
    private: true,
    tagOnly: true,
    nextVersion: '1.1.0',
  });
  expect(tagOnlyEntries(repo)).toEqual([
    { id: 'cargo:deploy-server', tagged: true },
  ]);
  expect(
    state.execution.packages.map((entry: { id: string }) => entry.id),
  ).toEqual(['cargo:deploy-lib']);
  expect(
    repo.git(repo.remote, 'rev-parse', 'cargo/deploy-server@1.1.0^{commit}'),
  ).toBe(state.execution.prepared);
  expect(
    parse(
      repo.git(
        repo.remote,
        'show',
        'cargo/deploy-server@1.1.0:apps/server/Cargo.toml',
      ),
    ).package,
  ).toMatchObject({ name: 'deploy-server', version: '1.1.0' });
  if (!result.result) throw new Error('Expected a release');
  expect(result.result.nextRelease.notes).toContain(
    '## `cargo:deploy-server@1.1.0` (tag-only)',
  );
  expect(result.result.nextRelease.notes).toContain(
    'cargo:deploy-server: 1.0.0 → 1.1.0 (minor, tag-only)',
  );
  unchanged();

  // sharedFiles attributes the private crate's change to every package.
  writeFileSync(
    join(repo.cwd, 'crates/core/src/lib.rs'),
    'pub fn value() -> u8 { 3 }\n',
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('fix(core): correct value');
  const refsBeforeDryRun = repo.refs();
  const dry = repo.run({ ...settings, dryRun: true });
  expect(dry.ok, dry.logs).toBe(true);
  expect(JSON.stringify(dry.result)).toContain('1.1.1');
  expect(repo.refs()).toBe(refsBeforeDryRun);

  const fix = repo.run(settings);
  expect(fix.ok, fix.logs).toBe(true);
  expect(repo.tags()).toContain('cargo/deploy-server@1.1.1');
  expect(repo.tags()).toContain('cargo/deploy-lib@1.1.1');
  expect(service.state().uploads).toEqual([
    'cargo:deploy-lib@1.1.0',
    'cargo:deploy-lib@1.1.1',
  ]);
  unchanged();

  const tagsBeforeRerun = repo.tags();
  const rerun = repo.run(settings);
  expect(rerun.ok, rerun.logs).toBe(true);
  expect(rerun.result).toBe(false);
  expect(repo.tags()).toEqual(tagsBeforeRerun);
});

test('a tag-only tag survives an interrupted batch and a fresh-clone retry', async () => {
  const { repo, service, settings } = await tagOnlyWorkspace();

  const prepared = repo.run({ ...settings, failure: 'after-prepare' });
  expect(prepared.ok).toBe(false);
  expect(repo.state().status).toBe('pending');
  expect(tagOnlyEntries(repo)).toEqual([
    { id: 'cargo:deploy-server', tagged: false },
  ]);
  expect(repo.tags().some((tag) => tag.startsWith('cargo/'))).toBe(false);

  const interrupted = repo.run({ ...settings, failure: 'publish' });
  expect(interrupted.ok).toBe(false);
  expect(repo.state().status).toBe('pending');
  expect(tagOnlyEntries(repo)).toEqual([
    { id: 'cargo:deploy-server', tagged: true },
  ]);
  const tag = repo.git(
    repo.remote,
    'rev-parse',
    'cargo/deploy-server@1.1.0^{commit}',
  );

  const retry = repo.run(settings, repo.clone());
  expect(retry.ok, retry.logs).toBe(true);
  expect(repo.state().status).toBe('complete');
  expect(
    repo.git(repo.remote, 'rev-parse', 'cargo/deploy-server@1.1.0^{commit}'),
  ).toBe(tag);
  expect(service.state().uploads).toEqual(['cargo:deploy-lib@1.1.0']);
});

// The other invalid settings are unit-tested in tag-only-config.test.ts.
test('a public package in tagOnly is rejected before any release state is written', async () => {
  const { repo, settings } = await tagOnlyWorkspace();
  const refs = repo.refs();
  const result = repo.run({
    ...settings,
    pluginConfig: { ...settings.pluginConfig, tagOnly: ['cargo:deploy-lib'] },
  });
  expect(result.ok).toBe(false);
  expect(result.codes).toContain('EWORKSPACECONFIG');
  expect(result.logs).toContain(
    'tagOnly package cargo:deploy-lib must be private',
  );
  expect(repo.refs()).toBe(refs);
});

test('a published npm package cannot depend on a tag-only package', async () => {
  const repo = fixture();
  const service = await registry();
  write(repo.cwd, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
    }),
    'packages/web/package.json': JSON.stringify({
      name: 'web',
      version: '1.0.0',
      private: true,
    }),
    'packages/web/index.js': 'export const web = 1;\n',
    'packages/client/package.json': JSON.stringify({
      name: 'client',
      version: '1.0.0',
      dependencies: { web: 'workspace:*' },
    }),
    'packages/client/index.js': 'export const client = 1;\n',
  });
  repo.git(repo.cwd, 'add', '.');
  repo.commit('feat: add web and client');
  const result = repo.run({
    env: service.env,
    pluginConfig: {
      publish: true,
      npm: { registry: service.url },
      tagOnly: ['npm:web'],
    },
  });
  expect(result.ok).toBe(false);
  expect(result.codes).toContain('EWORKSPACEDEPENDENCY');
  expect(result.logs).toContain(
    'Published package npm:client cannot depend on tag-only package npm:web.',
  );
  expect(service.state().uploads).toEqual([]);
  expect(repo.tags()).toEqual([]);
});

test('a published crate cannot depend on a tag-only crate', async () => {
  const { repo, service, settings } = await tagOnlyWorkspace();
  const file = join(repo.cwd, 'crates/lib/Cargo.toml');
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}\n[dependencies]\ndeploy-core = { path = "../core", version = "1.0.0" }\n`,
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('fix(lib): use core');
  const refs = repo.refs();
  const result = repo.run({
    ...settings,
    pluginConfig: {
      ...settings.pluginConfig,
      tagOnly: ['cargo:deploy-server', 'cargo:deploy-core'],
    },
  });
  expect(result.ok).toBe(false);
  expect(result.codes).toContain('EWORKSPACEDEPENDENCY');
  expect(result.logs).toContain(
    'Published package cargo:deploy-lib cannot depend on tag-only package cargo:deploy-core.',
  );
  expect(service.state().uploads).toEqual([]);
  expect(repo.refs()).toBe(refs);
});

test('tag-only prereleases become stable versions when merged, and promotions leave them alone', async () => {
  const { repo, service, settings, unchanged } = await tagOnlyWorkspace();
  const branched = {
    ...settings,
    branches: ['main', 'next', { name: 'beta', prerelease: true }],
  };
  const changeServer = (message: string) => {
    writeFileSync(
      join(repo.cwd, 'apps/server/src/main.rs'),
      `fn main() { deploy_core::value(); /* ${message} */ }\n`,
    );
    repo.git(repo.cwd, 'add', '.');
    repo.commit(message);
  };
  const branch = (name: string) => {
    repo.git(repo.cwd, 'checkout', '-b', name);
    repo.git(repo.cwd, 'push', '-u', 'origin', name);
  };
  let result = repo.run(branched);
  expect(result.ok, result.logs).toBe(true);

  branch('beta');
  changeServer('feat(server): beta endpoint');
  result = repo.run(branched);
  expect(result.ok, result.logs).toBe(true);
  expect(repo.tags()).toContain('cargo/deploy-server@1.2.0-beta.1');
  expect(repo.state('beta').status).toBe('complete');

  repo.git(repo.cwd, 'checkout', 'main');
  repo.git(repo.cwd, 'merge', '--no-ff', 'beta', '-m', 'chore: promote beta');
  repo.git(repo.cwd, 'push', 'origin', 'main');
  result = repo.run(branched);
  expect(result.ok, result.logs).toBe(true);
  expect(repo.tags()).toContain('cargo/deploy-server@1.2.0');
  expect(repo.tags()).not.toContain('cargo/deploy-lib@1.1.1');
  unchanged();

  branch('next');
  changeServer('feat(server): next API\n\nBREAKING CHANGE: new API');
  result = repo.run(branched);
  expect(result.ok, result.logs).toBe(true);
  expect(repo.tags()).toContain('cargo/deploy-server@2.0.0');
  const packageTags = repo.tags().filter((tag) => tag.startsWith('cargo/'));
  const uploads = service.state().uploads;

  repo.git(repo.cwd, 'checkout', 'main');
  repo.git(repo.cwd, 'merge', '--ff-only', 'next');
  repo.git(repo.cwd, 'push', 'origin', 'main');
  result = repo.run(branched);
  expect(result.ok, result.logs).toBe(true);
  expect(repo.tags().filter((tag) => tag.startsWith('cargo/'))).toEqual(
    packageTags,
  );
  expect(service.state().uploads).toEqual(uploads);
  expect(uploads).toEqual(['cargo:deploy-lib@1.1.0']);
});

test('a uv application without a build system can be tag-only', async () => {
  const repo = fixture();
  write(repo.cwd, {
    'pyproject.toml': '[tool.uv.workspace]\nmembers = ["apps/*"]\n',
    'apps/api/pyproject.toml':
      '[project]\nname = "deploy-api"\nversion = "1.0.0"\nrequires-python = ">=3.12"\n',
    'apps/api/main.py': 'print("api")\n',
  });
  repo.git(repo.cwd, 'add', '.');
  repo.commit('feat(api): add service');
  const result = repo.run({
    pluginConfig: { publish: true, tagOnly: ['python:deploy-api'] },
  });
  expect(result.ok, result.logs).toBe(true);
  expect(repo.tags()).toContain('python/deploy-api@1.1.0');
  expect(
    parse(
      repo.git(
        repo.remote,
        'show',
        'python/deploy-api@1.1.0:apps/api/pyproject.toml',
      ),
    ).project,
  ).toMatchObject({ name: 'deploy-api', version: '1.1.0' });
  expect(repo.state().execution).toMatchObject({
    packages: [],
    tagOnly: [{ id: 'python:deploy-api', tagged: true }],
  });
});

test('the prepared commit keeps a tracked Cargo.lock in step for locked builds', () => {
  const repo = fixture();
  write(repo.cwd, {
    'Cargo.toml':
      '[workspace]\nmembers = ["apps/*", "crates/*"]\nresolver = "3"\n\n[workspace.dependencies]\ndeploy-core = { path = "crates/core" }\n',
    'crates/core/Cargo.toml':
      '[package]\nname = "deploy-core"\nversion = "0.0.0"\nedition = "2024"\npublish = false\n',
    'crates/core/src/lib.rs': 'pub fn value() -> u8 { 1 }\n',
    'apps/server/Cargo.toml':
      '[package]\nname = "deploy-server"\nversion = "0.0.0"\nedition = "2024"\npublish = false\n\n[dependencies]\ndeploy-core.workspace = true\n',
    'apps/server/src/main.rs': 'fn main() { deploy_core::value(); }\n',
    '.gitignore': 'target/\n',
  });
  execFileSync('cargo', ['generate-lockfile', '--offline'], { cwd: repo.cwd });
  repo.git(repo.cwd, 'add', '.');
  repo.commit('feat: add server and core');

  const settings = {
    pluginConfig: { publish: true, tagOnly: ['cargo:deploy-server'] },
  };
  // A retry restores the checkout from a prepared commit that has Cargo.lock.
  expect(repo.run({ ...settings, failure: 'after-prepare' }).ok).toBe(false);
  const result = repo.run(settings);
  expect(result.ok, result.logs).toBe(true);
  const tag = 'cargo/deploy-server@0.1.0';
  const lock = parse(repo.git(repo.remote, 'show', `${tag}:Cargo.lock`));
  expect(lock.package).toEqual([
    { name: 'deploy-core', version: '0.1.0' },
    { name: 'deploy-server', version: '0.1.0', dependencies: ['deploy-core'] },
  ]);
  expect(repo.git(repo.remote, 'show', `${tag}:Cargo.toml`)).toContain(
    'deploy-core = { path = "crates/core", version = "0.1.0" }',
  );
  const tagged = repo.clone(tag, 'tagged');
  execFileSync(
    'cargo',
    ['metadata', '--locked', '--offline', '--format-version', '1'],
    { cwd: tagged, stdio: 'ignore' },
  );
  expect(repo.git(repo.cwd, 'status', '--porcelain')).toBe('');
});
