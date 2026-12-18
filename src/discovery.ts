import { realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import SemanticReleaseError from '@semantic-release/error';
import { packageId } from './attribution.js';
import { discoverCargoWorkspaces } from './cargo-discovery.js';
import { discoverJavaScriptWorkspaces } from './javascript-discovery.js';
import { discoverPythonWorkspaces } from './python-discovery.js';
import { record } from './workspace-files.js';
import type { SharedFiles, WorkspaceInventory } from './workspace-types.js';

export async function discoverWorkspaces(
  directory: string,
): Promise<WorkspaceInventory> {
  const root = await realpath(directory);
  const javascript = await discoverJavaScriptWorkspaces(root);
  const cargo = await discoverCargoWorkspaces(root);
  const python = await discoverPythonWorkspaces(root);
  if (!javascript && !cargo && !python)
    throw new SemanticReleaseError(
      'A root package.json, Cargo.toml or pyproject.toml is required.',
      'EWORKSPACEMANIFEST',
    );
  const packages = [
    ...(javascript?.packages ?? []),
    ...(cargo?.packages ?? []),
    ...(python?.packages ?? []),
  ].sort((a, b) =>
    a.path < b.path
      ? -1
      : a.path > b.path
        ? 1
        : a.ecosystem.localeCompare(b.ecosystem),
  );
  const names = new Map<string, string>();
  for (const pkg of packages) {
    const key = `${pkg.ecosystem}:${pkg.name}`;
    const previous = names.get(key);
    if (previous !== undefined)
      throw new SemanticReleaseError(
        `Duplicate ${pkg.ecosystem} package name ${pkg.name}: ${previous} and ${pkg.path}`,
        'EWORKSPACEDUPLICATE',
      );
    names.set(key, pkg.path);
  }
  const sources = [javascript?.source, cargo?.source, python?.source].filter(
    (source) => source != null,
  );
  return {
    root,
    source: sources.length > 1 ? 'mixed' : (sources[0] ?? null),
    packages,
  };
}

// Validates the `tagOnly` package ids. Listed packages must already be private in
// their manifests, so registry paths skip them; planning still versions and tags them.
// A setting's unique workspace package ids; undefined when not such a list.
function packageIdList(
  inventory: WorkspaceInventory,
  value: unknown,
  setting: string,
): string[] | undefined {
  if (
    !Array.isArray(value) ||
    !value.every((item): item is string => typeof item === 'string') ||
    new Set(value).size !== value.length
  )
    return undefined;
  for (const id of value)
    if (!inventory.packages.some((pkg) => packageId(pkg) === id))
      throw new SemanticReleaseError(
        `${setting} names no workspace package: ${id}.`,
        'EWORKSPACECONFIG',
      );
  return value;
}
export function tagOnlyIds(
  inventory: WorkspaceInventory,
  value: unknown,
): Set<string> {
  if (value === undefined) return new Set();
  const ids = packageIdList(inventory, value, 'tagOnly');
  if (!ids)
    throw new SemanticReleaseError(
      'tagOnly must be a list of unique package ids such as cargo:my-app.',
      'EWORKSPACECONFIG',
    );
  for (const id of ids)
    if (!inventory.packages.find((pkg) => packageId(pkg) === id)?.private)
      throw new SemanticReleaseError(
        `tagOnly package ${id} must be private in its manifest: "private": true for npm, publish = false for Cargo, or no build system or tool.uv.package = false for uv.`,
        'EWORKSPACECONFIG',
      );
  return new Set(ids);
}
const globPattern = (item: unknown): item is string =>
  typeof item === 'string' &&
  item.length > 0 &&
  !/^(?:!|\/|[a-z]:)/i.test(item) &&
  !item.includes('\\') &&
  !item.split('/').includes('..');
export function sharedFileEntries(
  inventory: WorkspaceInventory,
  value: unknown,
): SharedFiles[] {
  if (value === undefined) return [];
  const invalid = (): never => {
    throw new SemanticReleaseError(
      'sharedFiles must contain repository-relative glob patterns or { files, packages } entries listing unique package ids such as cargo:my-app.',
      'EWORKSPACECONFIG',
    );
  };
  if (!Array.isArray(value)) return invalid();
  const all = new Set(inventory.packages.map(packageId));
  return value.map((entry: unknown) => {
    if (globPattern(entry))
      return { patterns: [posix.normalize(entry)], packages: all };
    if (
      !record(entry) ||
      Object.keys(entry).some((key) => key !== 'files' && key !== 'packages') ||
      !Array.isArray(entry.files) ||
      !entry.files.length ||
      !entry.files.every(globPattern)
    )
      return invalid();
    const ids = packageIdList(inventory, entry.packages, 'sharedFiles');
    if (!ids?.length) return invalid();
    return {
      patterns: entry.files.map((pattern) => posix.normalize(pattern)),
      packages: new Set(ids),
    };
  });
}
