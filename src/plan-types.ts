export type ReleaseType = 'major' | 'minor' | 'patch';
export interface Commit {
  hash: string;
  message: string;
}
export interface PackageVersion {
  id: string;
  version: string;
  head: string;
}
export interface DependencyUpdate {
  dependency: string;
  manifestPath: string;
  field: string[];
  from: string | null;
  to: string;
  publishedRange: string;
}
export interface PackagePlan {
  id: string;
  ecosystem: 'npm' | 'cargo' | 'python';
  name: string;
  path: string;
  private: boolean;
  tagOnly?: true;
  currentVersion: string | null;
  nextVersion: string | null;
  type: ReleaseType | null;
  commits: Commit[];
  dependencyUpdates: DependencyUpdate[];
}
// Public packages and tag-only packages receive package tags; other private ones do not.
export function receivesTag(
  pkg: Pick<PackagePlan, 'private' | 'tagOnly'>,
): boolean {
  return !pkg.private || pkg.tagOnly === true;
}
export function visibility(
  pkg: Pick<PackagePlan, 'private' | 'tagOnly'>,
): 'tag-only' | 'private' | null {
  return pkg.tagOnly ? 'tag-only' : pkg.private ? 'private' : null;
}
// Package tags are `<ecosystem>/<name>@<version>`.
export const tagPrefix = (ecosystem: string, name: string) =>
  `${ecosystem}/${name}@`;
export function tagName(id: string, version: string): string {
  return `${id.replace(':', '/')}@${version}`;
}
export interface ReleasePlan {
  release?: {
    branch: string;
    type: string;
    channel: string | null;
    prerelease?: string;
  };
  schemaVersion: 1;
  head: string;
  baseHead: string | null;
  packages: PackagePlan[];
  groups: string[][];
  dependencyPolicy?: 'independent' | 'synchronize';
  stagingDependencies?: DependencyUpdate[];
}

export interface ChangelogChange {
  path: string;
  before: string | null;
  after: string;
}
interface PackageNotes {
  id: string;
  version: string;
  channel: string | null;
  notes: string;
}
export interface ReleaseNotes {
  changelog: boolean;
  date: string;
  packages: PackageNotes[];
  changelogs: ChangelogChange[];
}
export interface PlanningState {
  releaseNotes?: ReleaseNotes;
  plan: ReleasePlan;
  versions: PackageVersion[];
  dependencyRanges: DependencyUpdate[];
}
