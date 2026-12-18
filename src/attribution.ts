import { basename, matchesGlob, posix } from 'node:path';
import SemanticReleaseError from '@semantic-release/error';
import { executeGit, type GitContext, gitOutput } from './journal.js';
import type { Commit } from './plan-types.js';
import { record } from './workspace-files.js';
import type { WorkspacePackage } from './workspace-types.js';

export function packageId(pkg: WorkspacePackage): string {
  return `${pkg.ecosystem}:${pkg.name}`;
}
// Shared globs and the package ids they count for; null means every package.
export interface SharedFiles {
  patterns: string[];
  packages: Set<string> | null;
}
const globPattern = (item: unknown): item is string =>
  typeof item === 'string' &&
  item.length > 0 &&
  !/^(?:!|\/|[a-z]:)/i.test(item) &&
  !item.includes('\\') &&
  !item.split('/').includes('..');
export function sharedPatterns(
  value: unknown,
  packages: WorkspacePackage[],
): SharedFiles[] {
  if (value === undefined) return [];
  const invalid = (): never => {
    throw new SemanticReleaseError(
      'sharedFiles must contain repository-relative glob patterns or { files, packages } entries listing unique package ids such as cargo:my-app.',
      'EWORKSPACECONFIG',
    );
  };
  if (!Array.isArray(value)) return invalid();
  const ids = new Set(packages.map(packageId));
  return value.map((entry: unknown) => {
    if (globPattern(entry))
      return { patterns: [posix.normalize(entry)], packages: null };
    if (
      !record(entry) ||
      Object.keys(entry).some((key) => key !== 'files' && key !== 'packages') ||
      !Array.isArray(entry.files) ||
      !entry.files.length ||
      !entry.files.every(globPattern) ||
      !Array.isArray(entry.packages) ||
      !entry.packages.length ||
      !entry.packages.every((id) => typeof id === 'string') ||
      new Set(entry.packages).size !== entry.packages.length
    )
      return invalid();
    for (const id of entry.packages as string[])
      if (!ids.has(id))
        throw new SemanticReleaseError(
          `sharedFiles names no workspace package: ${id}.`,
          'EWORKSPACECONFIG',
        );
    return {
      patterns: (entry.files as string[]).map((pattern) =>
        posix.normalize(pattern),
      ),
      packages: new Set(entry.packages as string[]),
    };
  });
}
// Output lines per Git process; missing objects echo their name.
const checkChunk = 10_000;
export async function attributeCommits(
  context: GitContext,
  packages: WorkspacePackage[],
  commits: Commit[],
  sharedFiles: SharedFiles[],
) {
  const changes: { commit: Commit; owners: Set<string> }[] = [];
  // A shared change counts only for packages whose manifest exists at that
  // commit, so a member added later does not inherit older shared history.
  const checks: { object: string; owners: Set<string>; id: string }[] = [];
  for (const commit of commits) {
    // No rename detection yields both source deletions and destination additions.
    // Select merge diff behavior explicitly; -m also compares other parents.
    const output = await gitOutput(
      context,
      'diff-tree',
      '--root',
      '--diff-merges=first-parent',
      '--no-commit-id',
      '--name-only',
      '--no-renames',
      '-r',
      '-z',
      commit.hash,
      '--',
    );
    const owners = new Set<string>();
    const shared = new Set<string>();
    for (const path of output.split('\0').filter(Boolean)) {
      for (const entry of sharedFiles)
        if (entry.patterns.some((pattern) => matchesGlob(path, pattern)))
          for (const pkg of packages)
            if (!entry.packages || entry.packages.has(packageId(pkg)))
              shared.add(packageId(pkg));
      const candidates = packages.filter(
        (pkg) => pkg.path === '.' || path.startsWith(`${pkg.path}/`),
      );
      const depth = Math.max(
        -1,
        ...candidates.map((pkg) =>
          pkg.path === '.' ? 0 : pkg.path.split('/').length,
        ),
      );
      for (const pkg of candidates) {
        if ((pkg.path === '.' ? 0 : pkg.path.split('/').length) === depth)
          owners.add(packageId(pkg));
      }
    }
    for (const pkg of packages) {
      const id = packageId(pkg);
      if (!shared.has(id) || owners.has(id)) continue;
      const manifest = posix.join(pkg.path, basename(pkg.manifestPath));
      checks.push({ object: `${commit.hash}:${manifest}`, owners, id });
    }
    changes.push({ commit, owners });
  }
  for (let start = 0; start < checks.length; start += checkChunk) {
    const chunk = checks.slice(start, start + checkChunk);
    const types = (
      await executeGit(
        context,
        ['cat-file', '--batch-check=%(objecttype)', '--buffer'],
        chunk.map(({ object }) => `${object}\n`).join(''),
      )
    ).split('\n');
    for (const [index, { owners, id }] of chunk.entries())
      if (types[index] === 'blob') owners.add(id);
  }
  const attributed = new Map(
    packages.map((pkg) => [packageId(pkg), [] as Commit[]]),
  );
  for (const { commit, owners } of changes)
    for (const id of owners) attributed.get(id)?.push(commit);
  return attributed;
}
