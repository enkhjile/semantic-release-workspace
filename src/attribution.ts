import { basename, matchesGlob, posix } from 'node:path';
import { executeGit, type GitContext, gitOutput } from './journal.js';
import type { Commit } from './plan-types.js';
import type { SharedFiles, WorkspacePackage } from './workspace-types.js';

export function packageId(pkg: WorkspacePackage): string {
  return `${pkg.ecosystem}:${pkg.name}`;
}
// Output lines per Git process; missing objects echo their name.
const checkChunk = 10_000;
const depth = (pkg: WorkspacePackage) =>
  pkg.path === '.' ? 0 : pkg.path.split('/').length;
export async function attributeCommits(
  context: GitContext,
  packages: WorkspacePackage[],
  commits: Commit[],
  sharedFiles: SharedFiles[],
) {
  // A change counts for a package only if its manifest exists at that commit,
  // so a member added later inherits neither older shared history nor older
  // changes in its directory: until then a path belongs to the nearest
  // enclosing package that exists.
  const changes: {
    commit: Commit;
    shared: Set<string>;
    // Each path's packages, deepest first, deduplicated per commit.
    candidates: WorkspacePackage[][];
    present: Set<string>;
  }[] = [];
  const checks: { object: string; present: Set<string>; id: string }[] = [];
  const deepestFirst = [...packages].sort((a, b) => depth(b) - depth(a));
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
    const shared = new Set<string>();
    const candidates = new Map<string, WorkspacePackage[]>();
    for (const path of output.split('\0').filter(Boolean)) {
      // Once every package shares the commit, no glob can add another.
      if (shared.size < packages.length)
        for (const entry of sharedFiles)
          if (
            entry.patterns.some((pattern) => matchesGlob(path, pattern)) &&
            !entry.excludes.some((pattern) => matchesGlob(path, pattern))
          )
            for (const id of entry.packages) shared.add(id);
      const enclosing = deepestFirst.filter(
        (pkg) => pkg.path === '.' || path.startsWith(`${pkg.path}/`),
      );
      if (enclosing.length)
        candidates.set(enclosing.map(packageId).join('\0'), enclosing);
    }
    const involved = new Set([...candidates.values()].flat());
    const present = new Set<string>();
    for (const pkg of packages) {
      const id = packageId(pkg);
      if (!shared.has(id) && !involved.has(pkg)) continue;
      const manifest = posix.join(pkg.path, basename(pkg.manifestPath));
      checks.push({ object: `${commit.hash}:${manifest}`, present, id });
    }
    changes.push({
      commit,
      shared,
      candidates: [...candidates.values()],
      present,
    });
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
    for (const [index, { present, id }] of chunk.entries())
      if (types[index] === 'blob') present.add(id);
  }
  const attributed = new Map(
    packages.map((pkg) => [packageId(pkg), [] as Commit[]]),
  );
  for (const { commit, shared, candidates, present } of changes) {
    const owners = new Set([...shared].filter((id) => present.has(id)));
    for (const enclosing of candidates) {
      const existing = enclosing.filter((pkg) => present.has(packageId(pkg)));
      const nearest = existing[0];
      // Packages at the same path share it.
      for (const pkg of existing)
        if (nearest && depth(pkg) === depth(nearest))
          owners.add(packageId(pkg));
    }
    for (const id of owners) attributed.get(id)?.push(commit);
  }
  return attributed;
}
