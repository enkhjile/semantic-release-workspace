import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

type Fixture = ReturnType<typeof fixture>;

// A released workspace, then another repository's history merged in as the
// second parent: the merged history has a root of its own.
function mergedHistories(settings: Parameters<Fixture['run']>[0] = {}) {
  const repo = fixture();
  write(repo.cwd, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
    }),
    'packages/lib/package.json': JSON.stringify({
      name: 'lib',
      version: '1.0.0',
    }),
  });
  repo.git(repo.cwd, 'add', '.');
  repo.commit('feat: add library');
  const first = repo.run(settings);
  expect(first.ok, first.logs).toBe(true);

  repo.git(repo.cwd, 'checkout', '--orphan', 'imported');
  repo.git(repo.cwd, 'rm', '-r', '-q', '--cached', '.');
  repo.git(repo.cwd, 'clean', '-fdq');
  write(repo.cwd, {
    'packages/app/package.json': JSON.stringify({
      name: 'app',
      version: '1.0.0',
    }),
  });
  repo.git(repo.cwd, 'add', '.');
  repo.git(repo.cwd, 'commit', '-m', 'feat: add app');
  const imported = repo.git(repo.cwd, 'rev-parse', 'HEAD');
  repo.git(repo.cwd, 'checkout', '-q', 'main');
  repo.git(
    repo.cwd,
    'merge',
    '--allow-unrelated-histories',
    '-m',
    'chore: merge the app history',
    'imported',
  );
  repo.git(repo.cwd, 'push', 'origin', 'main');
  expect(
    repo
      .git(repo.cwd, 'rev-list', '--max-parents=0', 'HEAD')
      .split('\n')
      .sort(),
  ).toEqual([repo.anchor, imported].sort());
  return repo;
}

function fixLibrary(repo: Fixture) {
  write(repo.cwd, { 'packages/lib/index.js': 'export {};\n' });
  repo.git(repo.cwd, 'add', '.');
  return repo.commit('fix: repair library');
}

test('a history with several roots releases from its first-parent root', () => {
  const repo = mergedHistories();
  const before = repo.refs();
  const preview = repo.run({ dryRun: true });
  expect(preview.ok, preview.logs).toBe(true);
  expect(preview.result).toMatchObject({
    nextRelease: { gitTag: 'workspace-v1.0.1' },
  });
  expect(repo.refs()).toBe(before);

  const head = fixLibrary(repo);
  const released = repo.run();
  expect(released.ok, released.logs).toBe(true);
  expect(released.result).toMatchObject({
    nextRelease: { gitTag: 'workspace-v1.0.1' },
  });
  expect(repo.state()).toMatchObject({ status: 'complete', head });
  expect(repo.state().planning.versions).toMatchObject([
    { id: 'npm:app', version: '1.1.0' },
    { id: 'npm:lib', version: '1.1.1' },
  ]);
  expect(repo.run().result).toBe(false);
});

test('a pending batch in a history with several roots is retried from a fresh clone', () => {
  const repo = mergedHistories();
  const head = fixLibrary(repo);
  const failed = repo.run({ failure: 'publish' });
  expect(failed.ok).toBe(false);
  expect(repo.state()).toMatchObject({ status: 'pending', head });

  const clone = repo.clone();
  const before = repo.refs();
  const preview = repo.run({ dryRun: true }, clone);
  expect(preview.ok, preview.logs).toBe(true);
  expect(repo.refs()).toBe(before);
  const retried = repo.run({}, clone);
  expect(retried.ok, retried.logs).toBe(true);
  expect(repo.state()).toMatchObject({ status: 'complete', head });
  expect(repo.run({}, clone).result).toBe(false);
});

// Channel promotion intent attaches to the same first-parent root, so a
// failed promotion is found and finished from a fresh clone.
test('a channel promotion in a history with several roots resumes from a fresh clone', async () => {
  const service = await registry();
  const settings = {
    branches: ['main', 'next'],
    env: service.env,
    pluginConfig: { publish: true, npm: { registry: service.url } },
  };
  const repo = mergedHistories(settings);
  repo.git(repo.cwd, 'checkout', '-q', '-b', 'next');
  repo.git(repo.cwd, 'push', '-q', '-u', 'origin', 'next');
  fixLibrary(repo);
  let result = repo.run(settings);
  expect(result.ok, result.logs).toBe(true);
  const uploads = service.state().uploads;
  repo.git(repo.cwd, 'checkout', '-q', 'main');
  repo.git(repo.cwd, 'merge', '--ff-only', 'next');
  repo.git(repo.cwd, 'push', 'origin', 'main');

  service.control('reject');
  result = repo.run(settings);
  expect(result.ok, result.logs).toBe(false);
  const promotionRef = `refs/notes/workspace-release-channels/${createHash('sha256').update('main').digest('hex')}`;
  expect(
    JSON.parse(
      repo.git(
        repo.remote,
        'notes',
        `--ref=${promotionRef}`,
        'show',
        repo.anchor,
      ),
    ),
  ).toMatchObject({ status: 'pending' });

  service.control('');
  result = repo.run(settings, repo.clone());
  expect(result.ok, result.logs).toBe(true);
  expect(service.state().npmTags.lib).toMatchObject({ latest: '1.1.1' });
  expect(service.state().npmTags.app).toMatchObject({ latest: '1.1.0' });
  expect(service.state().uploads).toEqual(uploads);
});

// Putting the other history first moves the first-parent root away from the
// journals, which would otherwise make the branch look unreleased.
test('a changed first-parent root fails before side effects', () => {
  const repo = mergedHistories();
  repo.git(repo.cwd, 'checkout', '-q', '-B', 'flipped', 'imported');
  repo.git(
    repo.cwd,
    'merge',
    '--no-ff',
    '-m',
    'chore: merge the library history',
    'main',
  );
  repo.git(repo.cwd, 'push', 'origin', 'flipped:main');
  const before = repo.refs();
  const clone = repo.clone();
  for (const dryRun of [true, false]) {
    const result = repo.run({ dryRun }, clone);
    expect(result.ok, result.logs).toBe(false);
    expect(result.codes, result.logs).toContain('EWORKSPACEHISTORY');
    expect(repo.refs()).toBe(before);
  }
});
