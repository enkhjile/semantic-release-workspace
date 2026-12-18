import type { VerifyConditionsContext } from 'semantic-release';
import { gte, inc, prerelease, validRange } from 'semver';
import type { Journal } from './journal.js';
import type { PackagePlan, ReleasePlan, ReleaseType } from './plan-types.js';
import { comparableVersion, pythonVersion } from './python-versions.js';
import { releaseError } from './release-io.js';
export function branchType(context: VerifyConditionsContext): string {
  return 'type' in context.branch ? String(context.branch.type) : 'release';
}
// Whether a prerelease version belongs to this prerelease branch's series.
export function ownSeries(
  context: VerifyConditionsContext,
  version: string,
): boolean {
  return (
    branchType(context) === 'prerelease' &&
    prerelease(version)?.slice(0, -1).join('.') ===
      String(context.branch.prerelease)
  );
}
export function releaseRoute(
  context: VerifyConditionsContext,
): ReleasePlan['release'] {
  if (
    context.branches.length === 1 &&
    branchType(context) === 'release' &&
    !context.branch.channel
  )
    return undefined;
  return {
    branch: context.branch.name,
    type: branchType(context),
    channel: context.branch.channel || null,
    ...(branchType(context) === 'prerelease'
      ? { prerelease: String(context.branch.prerelease) }
      : {}),
  };
}
export function npmChannel(channel: string | false | null | undefined): string {
  const tag = channel
    ? validRange(channel)
      ? `release-${channel}`
      : channel
    : 'latest';
  if (!/^[A-Za-z][\w.-]*$/.test(tag))
    releaseError(
      'Branch channel is not a valid npm dist-tag.',
      'EWORKSPACECONFIG',
    );
  return tag;
}
export function nextPackageVersion(
  context: VerifyConditionsContext,
  current: string | null,
  type: ReleaseType,
  ecosystem = 'npm',
): string {
  if (current !== null) current = comparableVersion(`${ecosystem}:`, current);
  const preid =
    branchType(context) === 'prerelease'
      ? String(context.branch.prerelease)
      : undefined;
  // semantic-release bumps a prerelease from another channel from its release
  // version; this extends that to release branches, so a SemVer version outside
  // this branch's series (such as a declared 0.0.0-development placeholder)
  // counts as its release version. Python stages are ordered, so a later stage
  // stays a baseline to exceed.
  if (
    ecosystem !== 'python' &&
    current &&
    prerelease(current) &&
    !ownSeries(context, current)
  )
    current = current.slice(0, current.indexOf('-'));
  const next = current ? inc(current, type) : '1.0.0';
  if (!next)
    return releaseError(
      'Cannot increment package version.',
      'EWORKSPACEVERSION',
    );
  if (preid === undefined) return next;
  const result =
    current && prerelease(current) && next === current.split('-')[0]
      ? (inc(current, 'prerelease', preid) ??
        releaseError('Cannot increment prerelease.', 'EWORKSPACEVERSION'))
      : `${next}-${preid}.1`;
  if (ecosystem === 'python' && current && gte(current, result))
    releaseError(
      'The planned Python prerelease must be newer than its baseline. Use a compatible prerelease identifier or a higher release line.',
      'EWORKSPACEVERSION',
    );
  return ecosystem === 'python' ? pythonVersion(result) : result;
}
export function coordinatorType(
  context: VerifyConditionsContext,
  packages: { type: ReleaseType | null }[],
): ReleaseType {
  if (context.branches.length === 1 && branchType(context) === 'release')
    return 'patch';
  return packages.some((p) => p.type === 'major')
    ? 'major'
    : packages.some((p) => p.type === 'minor')
      ? 'minor'
      : 'patch';
}

export function checkPackageBranches(
  context: VerifyConditionsContext,
  packages: PackagePlan[],
  history: Journal[],
  reservations: Journal[],
  ancestors: Set<string>,
): void {
  if (packages.some((pkg) => pkg.nextVersion))
    assertPendingBranches(context, reservations);
  const currentIndex = context.branches.findIndex(
    (branch) => branch.name === context.branch.name,
  );
  const higher = new Set(
    context.branches
      .slice(currentIndex + 1)
      .filter((branch) => !('type' in branch) || branch.type !== 'prerelease')
      .map((branch) => branch.name),
  );
  for (const pkg of packages) {
    if (!pkg.nextVersion) continue;
    if (branchType(context) === 'maintenance' && pkg.currentVersion) {
      const range =
        'mergeRange' in context.branch ? String(context.branch.mergeRange) : '';
      const upper = /<(\d+)\.(\d+)\./.exec(range);
      const ceiling = inc(
        comparableVersion(pkg.id, pkg.currentVersion),
        upper && Number(upper[2]) > 0 ? 'minor' : 'major',
      );
      if (ceiling && gte(comparableVersion(pkg.id, pkg.nextVersion), ceiling))
        releaseError(
          `Package ${pkg.id} exceeds its maintenance line. Merge this change into a higher release branch.`,
          'EWORKSPACEBRANCH',
        );
    }
    for (const entry of [...history, ...reservations]) {
      if (entry.branch === context.branch.name) continue;
      const allocated = entry.planning?.plan.packages.find(
        (candidate) => candidate.id === pkg.id,
      )?.nextVersion;
      if (!allocated) continue;
      if (
        allocated === pkg.nextVersion ||
        (higher.has(entry.branch) &&
          (entry.status === 'pending' || !ancestors.has(entry.head)) &&
          !prerelease(comparableVersion(pkg.id, pkg.nextVersion)) &&
          !prerelease(comparableVersion(pkg.id, allocated)) &&
          gte(
            comparableVersion(pkg.id, pkg.nextVersion),
            comparableVersion(pkg.id, allocated),
          ))
      )
        releaseError(
          `Package ${pkg.id}@${pkg.nextVersion} conflicts with release branch ${entry.branch}. Merge or release a higher package version on that branch first.`,
          'EWORKSPACEBRANCH',
        );
    }
  }
}

export function assertPendingBranches(
  context: VerifyConditionsContext,
  reservations: Journal[],
): void {
  if (branchType(context) === 'prerelease') return;
  const pending = reservations.find(
    (entry) =>
      entry.branch !== context.branch.name &&
      entry.planning?.plan.release?.type !== 'prerelease',
  );
  if (pending)
    releaseError(
      `Finish the pending stable batch on ${pending.branch} before releasing another stable branch; its coordinator version is reserved.`,
      'EWORKSPACEPENDING',
    );
}
