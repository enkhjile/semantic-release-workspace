import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanupFixtures } from './fixtures/cleanup.js';
import { fixture } from './fixtures/repository.js';

vi.setConfig({ testTimeout: 120_000 });
afterEach(cleanupFixtures);

function released() {
  const repo = fixture();
  writeFileSync(
    join(repo.cwd, 'package.json'),
    JSON.stringify({ private: true, workspaces: ['packages/*'] }),
  );
  mkdirSync(join(repo.cwd, 'packages/lib'), { recursive: true });
  writeFileSync(
    join(repo.cwd, 'packages/lib/package.json'),
    JSON.stringify({ name: 'lib', version: '1.0.0' }),
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('feat: add library');
  const result = repo.run();
  expect(result.ok, result.logs).toBe(true);
  return repo;
}

// A history rewrite, such as a secret purge, gives released commits new SHAs.
// Release state recorded against the old SHAs must stop the next release
// instead of replanning from manifest versions.
test.each([
  { root: 'kept', tags: 'moved' },
  { root: 'kept', tags: 'left' },
  { root: 'rewritten', tags: 'moved' },
  { root: 'rewritten', tags: 'left' },
])(
  'a rewritten release history fails before side effects (root $root, tags $tags)',
  ({ root, tags }) => {
    const repo = released();
    const old = repo.git(repo.cwd, 'rev-parse', 'HEAD');
    const rewritten =
      root === 'kept'
        ? repo.git(
            repo.cwd,
            'commit-tree',
            'HEAD^{tree}',
            '-p',
            'HEAD^',
            '-m',
            'feat: add library (rewritten)',
          )
        : repo.git(
            repo.cwd,
            'commit-tree',
            'HEAD^{tree}',
            '-m',
            'feat: add library (rewritten)',
          );
    repo.git(repo.cwd, 'reset', '--hard', rewritten);
    repo.git(repo.cwd, 'push', '--force', 'origin', 'main');
    if (tags === 'moved')
      for (const tag of repo
        .git(repo.cwd, 'tag', '--points-at', old)
        .split('\n')
        .filter(Boolean)) {
        repo.git(repo.cwd, 'tag', '-f', tag, rewritten);
        repo.git(repo.cwd, 'push', '--force', 'origin', `refs/tags/${tag}`);
      }
    const before = repo.refs();
    const clone = repo.clone();
    for (const dryRun of [true, false]) {
      const result = repo.run({ dryRun }, clone);
      expect(result.ok, result.logs).toBe(false);
      expect(result.codes, result.logs).toContain('EWORKSPACEHISTORY');
      expect(repo.refs()).toBe(before);
    }
  },
);
