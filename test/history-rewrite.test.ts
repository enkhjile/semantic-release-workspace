import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compare, inc } from 'semver';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanupFixtures } from './fixtures/cleanup.js';
import { registry } from './fixtures/registry.js';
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
      expect(result.logs).toContain('Workspace release history was rewritten');
      expect(repo.refs()).toBe(before);
    }
  },
);

// The documented rebuild for history that cannot be restored, such as a secret
// purge: rewrite every release ref, archive plugin notes, then record a
// baseline journal at the latest coordinator tag.
test.each(['kept', 'rewritten'])(
  'release state can be rebuilt after an unrecoverable history rewrite (root %s)',
  async (root) => {
    const repo = fixture();
    const service = await registry();
    const settings = {
      env: service.env,
      pluginConfig: { publish: true, npm: { registry: service.url } },
    };
    writeFileSync(
      join(repo.cwd, 'package.json'),
      JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    );
    for (const name of ['lib', 'app']) {
      mkdirSync(join(repo.cwd, `packages/${name}`), { recursive: true });
      writeFileSync(
        join(repo.cwd, `packages/${name}/package.json`),
        JSON.stringify({ name, version: '1.0.0' }),
      );
    }
    writeFileSync(join(repo.cwd, 'secret.txt'), 'leaked token\n');
    repo.git(repo.cwd, 'add', '.');
    repo.commit('feat: add packages');
    let result = repo.run(settings);
    expect(result.ok, result.logs).toBe(true);
    writeFileSync(join(repo.cwd, 'packages/lib/index.js'), 'export {};\n');
    repo.git(repo.cwd, 'add', '.');
    repo.commit('fix: improve library');
    result = repo.run(settings);
    expect(result.ok, result.logs).toBe(true);
    const latest = (name: string) =>
      repo
        .tags()
        .filter((tag) => tag.startsWith(`npm/${name}@`))
        .map((tag) => tag.slice(`npm/${name}@`.length))
        .sort(compare)
        .at(-1) as string;
    const lib = latest('lib');
    const app = latest('app');
    const coordinator = repo
      .tags()
      .filter((tag) => tag.startsWith('workspace-v'));

    // Purge the secret from every branch, tag and retained release ref.
    const mirror = join(dirname(repo.remote), 'mirror.git');
    repo.git(dirname(repo.remote), 'clone', '--mirror', repo.remote, mirror);
    execFileSync(
      'git',
      [
        'filter-branch',
        '--force',
        '--index-filter',
        'git rm --cached --ignore-unmatch secret.txt',
        ...(root === 'rewritten'
          ? [
              '--env-filter',
              'GIT_COMMITTER_DATE="1700000000 +0000"; export GIT_COMMITTER_DATE',
            ]
          : []),
        '--tag-name-filter',
        'cat',
        '--',
        '--branches',
        '--tags',
        '--glob=refs/semantic-release-workspace/*',
      ],
      {
        cwd: mirror,
        env: { ...repo.env, FILTER_BRANCH_SQUELCH_WARNING: '1' },
        stdio: 'ignore',
      },
    );
    for (const ref of repo
      .git(mirror, 'for-each-ref', '--format=%(refname)', 'refs/original')
      .split('\n')
      .filter(Boolean))
      repo.git(mirror, 'update-ref', '-d', ref);
    repo.git(
      mirror,
      'push',
      '--force',
      repo.remote,
      'refs/heads/*:refs/heads/*',
      'refs/tags/*:refs/tags/*',
      'refs/semantic-release-workspace/*:refs/semantic-release-workspace/*',
    );
    const work = repo.clone('main', 'rebuild');
    expect(repo.git(work, 'ls-files')).not.toContain('secret.txt');
    result = repo.run({ ...settings, dryRun: true }, work);
    expect(result.codes, result.logs).toContain('EWORKSPACEHISTORY');
    expect(result.logs).toContain('Workspace release history was rewritten');

    // Rebuild: archive plugin notes, then record the latest coordinator tag.
    const stamp = 'refs/workspace-release-archive/rebuild';
    repo.git(work, 'fetch', 'origin', '+refs/notes/*:refs/notes/*');
    for (const ref of repo
      .git(
        work,
        'for-each-ref',
        '--format=%(refname)',
        'refs/notes/semantic-release-workspace',
        'refs/notes/semantic-release-0-workspace',
        'refs/notes/workspace-release-branches',
        'refs/notes/workspace-release-history',
        'refs/notes/workspace-release-channels',
      )
      .split('\n')
      .filter(Boolean)) {
      repo.git(work, 'push', 'origin', `${ref}:${stamp}/${ref.slice(5)}`);
      repo.git(work, 'push', 'origin', `:${ref}`);
      repo.git(work, 'update-ref', '-d', ref);
    }
    const tag = repo
      .git(
        work,
        'tag',
        '--merged',
        'HEAD',
        '--list',
        'workspace-v*',
        '--sort=-v:refname',
      )
      .split('\n')[0] as string;
    expect(tag).toBe(coordinator.at(-1));
    const head = repo.git(work, 'rev-parse', `${tag}^{commit}`);
    const first = repo.git(work, 'rev-list', '--max-parents=0', 'HEAD');
    const note = (ref: string, object: string, value: unknown) =>
      execFileSync(
        'git',
        ['notes', `--ref=${ref}`, 'add', '-f', '-F', '-', object],
        { cwd: work, env: repo.env, input: JSON.stringify(value) },
      );
    note('refs/notes/semantic-release-workspace', first, {
      schemaVersion: 1,
      branch: 'main',
      status: 'complete',
      head,
      baseHead: null,
      batchTag: tag,
    });
    note('refs/notes/semantic-release-0-workspace', head, { channels: [null] });
    repo.git(
      work,
      'push',
      'origin',
      'refs/notes/semantic-release-workspace',
      'refs/notes/semantic-release-0-workspace',
    );

    const uploads = service.state().uploads.length;
    writeFileSync(join(work, 'packages/lib/index.js'), 'export const a = 1;\n');
    repo.git(work, 'add', '.');
    repo.git(work, 'commit', '-m', 'fix: library after purge');
    repo.git(work, 'push', 'origin', 'HEAD');
    result = repo.run(settings, work);
    expect(result.ok, result.logs).toBe(true);
    expect(repo.tags()).toContain(`npm/lib@${inc(lib, 'patch')}`);
    expect(latest('app')).toBe(app);
    expect(service.state().uploads.length).toBe(uploads + 1);
    expect(
      repo.tags().filter((tag) => tag.startsWith('workspace-v')).length,
    ).toBe(coordinator.length + 1);
  },
);
