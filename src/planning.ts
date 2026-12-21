import { join } from 'node:path';
import { analyzeCommits as analyzeConventionalCommits } from '@semantic-release/commit-analyzer';
import SemanticReleaseError from '@semantic-release/error';
import type { VerifyConditionsContext } from 'semantic-release';
import { gt, prerelease, valid } from 'semver';
import { parse } from 'smol-toml';
import { attributeCommits, packageId } from './attribution.js';
import {
  checkPackageBranches,
  nextPackageVersion,
  ownSeries,
  releaseRoute,
} from './branches.js';
import { coordinateDependencies } from './dependencies.js';
import {
  discoverWorkspaces,
  sharedFileEntries,
  tagOnlyIds,
} from './discovery.js';
import {
  baseline,
  type GitContext,
  git,
  readCommits,
  snapshot,
} from './journal.js';
import {
  type PackagePlan,
  type PackageVersion,
  type ReleasePlan,
  receivesTag,
  tagPrefix,
  visibility,
} from './plan-types.js';
import { comparableVersion, validPackageVersion } from './python-versions.js';
import { record, text } from './workspace-files.js';
import type { WorkspacePackage } from './workspace-types.js';

function stable(value: unknown, label: string): string | null {
  if (value === undefined) return null;
  if (typeof value === 'string' && valid(value) === value) return value;
  throw new SemanticReleaseError(
    `A semantic version is required for ${label}.`,
    'EWORKSPACEVERSION',
  );
}
function declaredVersion(
  pkg: WorkspacePackage,
  workspace: Record<string, unknown>,
): string | null {
  if (pkg.ecosystem === 'python' && record(pkg.manifest.project))
    return String(pkg.manifest.project.version);
  const data = pkg.ecosystem === 'npm' ? pkg.manifest : pkg.manifest.package;
  if (!record(data)) return null;
  let version = data.version;
  if (record(version) && version.workspace === true)
    version = record(workspace.package) ? workspace.package.version : undefined;
  if (record(data.version) && version === undefined)
    throw new SemanticReleaseError(
      `Unresolved inherited version for ${pkg.name}.`,
      'EWORKSPACEVERSION',
    );
  return stable(version, packageId(pkg));
}
export async function createVersionPlan(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
) {
  const current = await snapshot(context);
  const inventory = await discoverWorkspaces(context.cwd ?? process.cwd());
  const tagOnly = tagOnlyIds(inventory, config.tagOnly);
  const rawCargo = inventory.packages.some((pkg) => pkg.ecosystem === 'cargo')
    ? await text(inventory.root, join(inventory.root, 'Cargo.toml'))
    : undefined;
  const cargo = rawCargo === undefined ? {} : parse(rawCargo);
  const workspace = record(cargo.workspace) ? cargo.workspace : {};
  const eligible = (version: string) =>
    !prerelease(version) || ownSeries(context, version);
  const completed = current.history;
  const ancestors = new Set(
    (await git(context, 'rev-list', '--topo-order', current.head)).split('\n'),
  );
  const allTags = await readTags(context);
  // A frozen pending batch replans against its recorded baselines.
  const tags =
    current.journal?.status === 'pending' && current.journal.planning
      ? new Map<string, string>()
      : releasedTags(allTags, ancestors, current.prepared);
  const versions = new Map<string, PackageVersion>();
  for (const entry of completed) {
    if (!ancestors.has(entry.head)) continue;
    for (const version of entry.planning?.versions ?? []) {
      if (!eligible(comparableVersion(version.id, version.version))) continue;
      const previous = versions.get(version.id);
      if (
        !previous ||
        gt(
          comparableVersion(version.id, version.version),
          comparableVersion(previous.id, previous.version),
        )
      )
        versions.set(version.id, version);
    }
  }
  if (current.journal?.status === 'pending') {
    versions.clear();
    for (const version of current.journal.planning?.versions ?? [])
      versions.set(version.id, version);
  }
  const packages: PackagePlan[] = [];
  const baselines: {
    pkg: WorkspacePackage;
    version: string | null;
    covered: Set<string>;
  }[] = [];
  const coveredByHead = new Map<string, Set<string>>();
  for (const pkg of inventory.packages) {
    const id = packageId(pkg);
    const declared = declaredVersion(pkg, workspace);
    const previous = versions.get(id);
    let version = previous?.version ?? declared;
    let taggedVersion = previous?.version;
    let tagHead = previous?.head;
    const prefix = tagPrefix(pkg.ecosystem, pkg.name);
    for (const [tag, source] of tags) {
      if (!tag.startsWith(prefix)) continue;
      const candidate = tag.slice(prefix.length);
      if (
        !validPackageVersion(id, candidate) ||
        !eligible(comparableVersion(id, candidate))
      )
        continue;
      if (
        taggedVersion === undefined ||
        gt(
          comparableVersion(id, candidate),
          comparableVersion(id, taggedVersion),
        )
      ) {
        taggedVersion = candidate;
        tagHead = source;
      }
    }
    if (taggedVersion && tagHead) {
      version = taggedVersion;
      versions.set(id, { id, version, head: tagHead });
    }
    // Packages released together share a tag head and its history.
    const covered = tagHead
      ? (coveredByHead.get(tagHead) ??
        new Set((await git(context, 'rev-list', tagHead)).split('\n')))
      : new Set<string>();
    if (tagHead) coveredByHead.set(tagHead, covered);
    baselines.push({ pkg, version, covered });
  }
  const history = baselines.length
    ? await readCommits(context, current.head)
    : [];
  // Only diff commits that remain unreleased for at least one package.
  const needed = history.filter((commit) =>
    baselines.some(({ covered }) => !covered.has(commit.hash)),
  );
  const attributed = await attributeCommits(
    context,
    inventory.packages,
    needed,
    sharedFileEntries(inventory, config.sharedFiles),
  );
  for (const { pkg, version, covered } of baselines) {
    const id = packageId(pkg);
    const selected = (attributed.get(id) ?? []).filter(
      (commit) => !covered.has(commit.hash),
    );
    const type = await analyzeConventionalCommits(config, {
      ...context,
      commits: selected,
    });
    packages.push({
      id,
      ecosystem: pkg.ecosystem,
      name: pkg.name,
      path: pkg.path,
      private: pkg.private,
      ...(tagOnly.has(id) ? { tagOnly: true as const } : {}),
      currentVersion: version,
      nextVersion: type
        ? nextPackageVersion(context, version, type, pkg.ecosystem)
        : null,
      type,
      commits: selected,
      dependencyUpdates: [],
    });
  }
  const coordinated = coordinateDependencies(inventory, packages, workspace);
  checkPackageBranches(
    context,
    packages,
    current.history,
    current.reservations,
    ancestors,
  );
  const prepared =
    current.journal?.status === 'pending'
      ? current.journal.execution?.prepared
      : undefined;
  for (const pkg of packages) {
    if (!pkg.nextVersion || !receivesTag(pkg)) continue;
    const prefix = tagPrefix(pkg.ecosystem, pkg.name);
    const expectedTag = `${prefix}${pkg.nextVersion}`;
    let tags = allTags.has(expectedTag) ? [expectedTag] : [];
    if (pkg.ecosystem === 'python') {
      const nextVersion = comparableVersion(pkg.id, pkg.nextVersion);
      tags = [...allTags.keys()].filter((tag) => {
        if (!tag.startsWith(prefix)) return false;
        const version = tag.slice(prefix.length);
        return (
          validPackageVersion(pkg.id, version) &&
          comparableVersion(pkg.id, version) === nextVersion
        );
      });
    }
    for (const tag of tags) {
      if (!prepared || allTags.get(tag)?.commit !== prepared)
        throw new SemanticReleaseError(
          `Package tag already allocates ${pkg.id}@${pkg.nextVersion}.`,
          'EWORKSPACETAG',
        );
    }
  }

  const route = releaseRoute(context);
  const plan: ReleasePlan = {
    ...(route ? { release: route } : {}),
    schemaVersion: 1,
    head: current.head,
    baseHead: baseline(current),
    packages,
    groups: coordinated.groups,
    dependencyPolicy: 'independent',
  };
  if (
    current.journal?.status === 'pending' &&
    current.journal.planning &&
    JSON.stringify(plan) !== JSON.stringify(current.journal.planning.plan)
  )
    throw new SemanticReleaseError(
      'The pending workspace plan changed. Restore its source and configuration before retrying.',
      'EWORKSPACEPLAN',
    );
  return {
    current,
    inventory,
    ...(current.journal?.status === 'pending' &&
    current.journal.planning?.releaseNotes
      ? { releaseNotes: current.journal.planning.releaseNotes }
      : {}),
    plan,
    versions: [...versions.values()],
    dependencyRanges: [],
  };
}

interface TagTarget {
  commit: string | undefined;
  parent: string | undefined;
}

// Lists every tag with the commit it peels to and that commit's first parent.
async function readTags(context: GitContext): Promise<Map<string, TagTarget>> {
  const tags = new Map<string, TagTarget>();
  const refs = await git(
    context,
    'for-each-ref',
    '--format=%(refname:strip=2)%09%(objecttype)%09%(objectname)%09%(parent)%09%(*objecttype)%09%(*objectname)%09%(*parent)',
    'refs/tags',
  );
  for (const line of refs.split('\n').filter(Boolean)) {
    const [tag = '', type, object, parents, peeledType, peeled, peeledParents] =
      line.split('\t');
    const direct = type === 'commit';
    tags.set(tag, {
      commit: direct ? object : peeledType === 'commit' ? peeled : undefined,
      parent: (direct ? parents : peeledParents)?.split(' ')[0] || undefined,
    });
  }
  return tags;
}

// Maps each tag released from this branch's history to its source commit.
// Seeded baselines tag a source commit; plugin package tags point at a
// recorded prepared commit whose first parent is the source.
function releasedTags(
  tags: Map<string, TagTarget>,
  ancestors: Set<string>,
  prepared: Set<string>,
): Map<string, string> {
  const released = new Map<string, string>();
  for (const [tag, { commit, parent }] of tags) {
    if (commit && ancestors.has(commit)) released.set(tag, commit);
    else if (commit && prepared.has(commit) && parent && ancestors.has(parent))
      released.set(tag, parent);
  }
  return released;
}

export function planNotes(plan: ReleasePlan, publish = false): string {
  return [
    '# Workspace version plan',
    '',
    ...plan.packages
      .filter((pkg) => pkg.type)
      .map(
        (pkg) =>
          `- ${pkg.id}: ${pkg.currentVersion ?? 'unreleased'} → ${pkg.nextVersion} (${[pkg.type, visibility(pkg)].filter(Boolean).join(', ')})`,
      ),
    '',
    publish
      ? 'Package versions, manifest edits and dependency-first publication order are frozen for this batch.'
      : 'Planning only; manifests and registries are unchanged.',
  ].join('\n');
}

// The full plan is retained in the journal, not in release bodies, which have a
// size limit; dry runs log it for inspection.
export function planJson(plan: ReleasePlan): string {
  return [
    'Workspace version plan:',
    '```json',
    JSON.stringify(plan, null, 2),
    '```',
  ].join('\n');
}
