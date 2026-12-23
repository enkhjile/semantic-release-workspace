import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { fixture, roots } from './fixtures/repository.js';

vi.setConfig({ testTimeout: 120_000 });
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function workspace() {
  const repo = fixture();
  writeFileSync(
    join(repo.cwd, 'package.json'),
    JSON.stringify({ private: true, workspaces: ['packages/*'] }),
  );
  for (const name of ['lib', 'app']) {
    mkdirSync(join(repo.cwd, `packages/${name}`), { recursive: true });
    writeFileSync(
      join(repo.cwd, `packages/${name}/package.json`),
      JSON.stringify({
        name,
        version: '1.0.0',
        ...(name === 'app' ? { dependencies: { lib: '1.0.0' } } : {}),
      }),
    );
    writeFileSync(
      join(repo.cwd, `packages/${name}/index.js`),
      'export const value = 1;',
    );
  }
  mkdirSync(join(repo.cwd, 'crates/core/src'), { recursive: true });
  writeFileSync(
    join(repo.cwd, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/core"]\nresolver = "3"\n',
  );
  writeFileSync(
    join(repo.cwd, 'crates/core/Cargo.toml'),
    '[package]\nname = "core"\nversion = "1.0.0"\nedition = "2024"\n',
  );
  writeFileSync(
    join(repo.cwd, 'crates/core/src/lib.rs'),
    'pub fn value() -> u8 { 1 }',
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('chore: add workspaces');
  return repo;
}
function change(
  repo: ReturnType<typeof workspace>,
  path: string,
  message: string,
) {
  writeFileSync(join(repo.cwd, path), `${Date.now()}\n`);
  repo.git(repo.cwd, 'add', '.');
  return repo.commit(message);
}
function notes(result: ReturnType<ReturnType<typeof fixture>['run']>) {
  expect(result.ok, result.logs).toBe(true);
  if (!result.result) throw new Error('Expected a release');
  const release = result.result as {
    nextRelease?: { notes: string };
    releases?: { notes: string }[];
  };
  const text = release.nextRelease?.notes ?? release.releases?.[0]?.notes;
  if (!text) throw new Error('Expected release notes');
  return text;
}
test('real semantic-release emits isolated notes only for changed npm and Cargo packages', () => {
  const repo = workspace();
  change(repo, 'packages/lib/index.js', 'feat: add library search');
  change(
    repo,
    'crates/core/src/lib.rs',
    'feat: change Rust API\n\nBREAKING CHANGE: replace old Rust API',
  );
  const text = notes(repo.run({ dryRun: true }));
  expect(text).toContain('# Workspace release');
  expect(text).toContain('Branch: `main`');
  expect(text).toContain('npm channel: `latest`');
  expect(text).toContain('Cargo uses SemVer');
  const lib = text.split('## `npm:lib@1.1.0`')[1]?.split('\n## ')[0];
  const cargo = text.split('## `cargo:core@2.0.0`')[1]?.split('\n## ')[0];
  expect(lib).toContain('add library search');
  expect(lib).not.toContain('replace old Rust API');
  expect(text).not.toContain('## `npm:app@');
  expect(cargo).toContain('BREAKING CHANGES');
  expect(cargo).toContain('replace old Rust API');
  // The plan stays in the journal: release bodies have a size limit.
  expect(text).toContain('- npm:lib: 1.0.0 → 1.1.0 (minor)');
  expect(text).toContain(
    'Planning only; manifests and registries are unchanged.',
  );
  expect(text).not.toContain('```json');
  expect(text).not.toContain('"dependencyUpdates"');
});

test('pending package notes are retained across a fresh clone and no-change runs create no new output', () => {
  const repo = workspace();
  change(repo, 'packages/lib/index.js', 'feat: readable library feature');
  expect(repo.run({ failure: 'publish' }).ok).toBe(false);
  const frozen = repo.state().planning.releaseNotes;
  expect(
    frozen.packages.find((pkg: { id: string }) => pkg.id === 'npm:lib').notes,
  ).toContain('readable library feature');
  const clone = repo.clone();
  const text = notes(repo.run({}, clone));
  expect(text).toContain('readable library feature');
  expect(repo.state().planning.releaseNotes).toEqual(frozen);
  const refs = repo.refs();
  const noChange = repo.run({}, clone);
  expect(noChange.ok, noChange.logs).toBe(true);
  expect(noChange.result).toBe(false);
  expect(repo.refs()).toBe(refs);
});

test('channel promotion summarizes retained notes for unchanged package versions without new release entries', () => {
  const repo = workspace();
  const branches = ['main', 'next'];
  writeFileSync(
    join(repo.cwd, 'packages/app/package.json'),
    JSON.stringify({
      name: 'app',
      version: '1.0.0',
      dependencies: { lib: '*' },
    }),
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('chore: support library versions');
  change(repo, 'packages/lib/index.js', 'feat: first library feature');
  notes(repo.run({ branches }));
  repo.git(repo.cwd, 'checkout', '-b', 'next');
  repo.git(repo.cwd, 'push', '-u', 'origin', 'next');
  change(repo, 'packages/app/index.js', 'feat: new application');
  notes(repo.run({ branches }));
  change(
    repo,
    'packages/lib/index.js',
    'feat: next library feature\n\nBREAKING CHANGE: adopt new library API',
  );
  notes(repo.run({ branches }));
  repo.git(repo.cwd, 'checkout', 'main');
  repo.git(repo.cwd, 'merge', '--ff-only', 'next');
  repo.git(repo.cwd, 'push', 'origin', 'main');
  const text = notes(repo.run({ branches, dryRun: true }));
  expect(text).toContain('# Workspace channel promotion');
  expect(text).toContain('npm channel: `latest`');
  expect(text).toContain('new application');
  expect(text).toContain('adopt new library API');
  expect(text).toContain('No new changelog entries');
  expect(text).not.toContain('```json');
});

test.each(['yes', 0, {}])(
  'invalid changelog option %j fails before writing release state',
  (changelog) => {
    const repo = workspace();
    change(repo, 'packages/lib/index.js', 'feat: invalid option');
    const refs = repo.refs();
    const result = repo.run({ pluginConfig: { changelog } });
    expect(result.ok).toBe(false);
    expect(result.codes).toContain('EWORKSPACECONFIG');
    expect(repo.refs()).toBe(refs);
  },
);

test('package notes use the same breaking-note parser options as version analysis', () => {
  const repo = workspace();
  change(
    repo,
    'packages/lib/index.js',
    'feat: migrate library\n\nMIGRATION: replace the old library API',
  );
  const text = notes(
    repo.run({
      dryRun: true,
      pluginConfig: { parserOpts: { noteKeywords: ['MIGRATION'] } },
    }),
  );
  expect(text).toContain('## `npm:lib@2.0.0`');
  expect(text).toContain('BREAKING CHANGES');
  expect(text).toContain('replace the old library API');
});

test('summaries use the source commit date and actual npm tag without inventing private-package channels', () => {
  const repo = workspace();
  const file = join(repo.cwd, 'packages/app/package.json');
  writeFileSync(
    file,
    JSON.stringify({
      name: 'app',
      version: '1.0.0',
      private: true,
      dependencies: { lib: '1.0.0' },
    }),
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('chore: private application');
  change(repo, 'packages/app/index.js', 'fix: private application update');
  change(repo, 'packages/lib/index.js', 'feat: publish library preview');
  execFileSync(
    'git',
    ['commit', '--amend', '--no-edit', '--date=2001-02-03T12:00:00Z'],
    {
      cwd: repo.cwd,
      env: { ...repo.env, GIT_COMMITTER_DATE: '2001-02-03T12:00:00Z' },
      stdio: 'ignore',
    },
  );
  repo.git(repo.cwd, 'push', '--force', 'origin', 'main');
  const text = notes(
    repo.run({
      dryRun: true,
      pluginConfig: {
        publish: true,
        npm: { registry: 'http://127.0.0.1:1', tag: 'preview' },
      },
    }),
  );
  expect(text).toContain('Source date: 2001-02-03');
  expect(text).toContain('npm channel: `preview`\n');
  expect(text).toContain('## `npm:app@1.0.1` (private)');
});

test('relative root presets resolve consistently for version analysis and package notes', () => {
  const repo = workspace();
  writeFileSync(
    join(repo.cwd, 'notes-preset.cjs'),
    "module.exports = () => ({ parser: { noteKeywords: ['MIGRATION'] } });\n",
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('chore: configure root preset');
  change(
    repo,
    'packages/lib/index.js',
    'feat: apply root preset\n\nMIGRATION: root configured migration',
  );
  const text = notes(
    repo.run({ dryRun: true, pluginConfig: { config: './notes-preset.cjs' } }),
  );
  expect(text).toContain('## `npm:lib@2.0.0`');
  expect(text).toContain('root configured migration');
});

test('an existing release heading stays attached to its notes below the newly generated version', () => {
  const repo = workspace();
  writeFileSync(
    join(repo.cwd, 'CHANGELOG.md'),
    '## 0.9.0\n\nOld release notes.\n',
  );
  repo.git(repo.cwd, 'add', '.');
  repo.commit('chore: previous release notes without a title');
  change(repo, 'packages/lib/index.js', 'feat: current release notes');
  const result = repo.run({ pluginConfig: { changelog: true } });
  expect(result.ok, result.logs).toBe(true);
  const text = repo
    .state()
    .planning.releaseNotes.changelogs.find(
      (change: { path: string }) => change.path === 'CHANGELOG.md',
    ).after;
  expect(text.indexOf('## `npm:lib@1.1.0`')).toBeLessThan(
    text.indexOf('## 0.9.0'),
  );
  expect(text).toContain('## 0.9.0\n\nOld release notes.');
});

test('changelog:true remains retryable when discovery finds no packages', () => {
  const repo = fixture();
  repo.commit('feat: repository lifecycle without packages');
  const settings = { pluginConfig: { changelog: true } };
  const first = repo.run({ ...settings, failure: 'publish' });
  expect(first.codes).toContain('EINJECTED');
  expect(repo.state().status).toBe('pending');
  const retry = repo.run(settings, repo.clone());
  expect(retry.ok, retry.logs).toBe(true);
  expect(repo.state().status).toBe('complete');
});

// An `app` crate with a versionless path dependency on `core`.
function addCrates(
  repo: ReturnType<typeof fixture>,
  appPrivate: boolean,
  corePrivate: boolean,
) {
  const crate = (name: string, isPrivate: boolean, extra = '') =>
    `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2024"\n${isPrivate ? 'publish = false\n' : ''}${extra}`;
  const files: Record<string, string> = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nresolver = "3"\n',
    'crates/core/Cargo.toml': crate('core', corePrivate),
    'crates/core/src/lib.rs': 'pub fn value() -> u8 { 1 }\n',
    'crates/app/Cargo.toml': crate(
      'app',
      appPrivate,
      '\n[dependencies]\ncore = { path = "../core" }\n',
    ),
    'crates/app/src/lib.rs': 'pub fn value() -> u8 { core::value() }\n',
  };
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(join(repo.cwd, file, '..'), { recursive: true });
    writeFileSync(join(repo.cwd, file), contents);
  }
  repo.git(repo.cwd, 'add', '.');
  repo.commit('chore: add crates');
}

test.each([
  ['public', 'public', {}, '', ' (published: 1.1.0)'],
  ['private', 'private', {}, ' (private)', ''],
  ['tag-only', 'private', { tagOnly: ['cargo:app'] }, ' (tag-only)', ''],
  ['private', 'public', {}, ' (private)', ''],
])(
  'a versionless Cargo path dependency from a %s crate to a %s crate is listed with its previous version in the notes',
  (_app, core, pluginConfig, label, published) => {
    const repo = fixture();
    addCrates(repo, label !== '', core === 'private');
    change(repo, 'crates/core/src/lib.rs', 'feat: extend core');
    change(repo, 'crates/app/src/lib.rs', 'fix: adopt core');
    const text = notes(repo.run({ dryRun: true, pluginConfig }));
    expect(text).toContain(`## \`cargo:app@1.0.1\`${label}`);
    // Only a published crate's registry manifest carries the published range.
    expect(text).toContain(`- cargo:core: 1.0.0 → 1.1.0${published}.`);
    if (!published) expect(text).not.toContain('(published');
    expect(text).not.toContain('unspecified');
  },
);

test('a versionless Cargo path dependency is listed from its last release, not the source manifest', () => {
  const repo = fixture();
  addCrates(repo, true, true);
  const pluginConfig = { tagOnly: ['cargo:app'] };
  change(repo, 'crates/core/src/lib.rs', 'feat: extend core');
  change(repo, 'crates/app/src/lib.rs', 'fix: adopt core');
  expect(notes(repo.run({ pluginConfig }))).toContain(
    '- cargo:core: 1.0.0 → 1.1.0.',
  );
  // The source branch keeps version 1.0.0 in both manifests.
  change(repo, 'crates/core/src/lib.rs', 'fix: correct core');
  change(repo, 'crates/app/src/lib.rs', 'fix: adopt corrected core');
  expect(notes(repo.run({ dryRun: true, pluginConfig }))).toContain(
    '- cargo:core: 1.1.0 → 1.1.1.',
  );
});
