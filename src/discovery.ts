import { realpath } from 'node:fs/promises';
import SemanticReleaseError from '@semantic-release/error';
import { packageId } from './attribution.js';
import { discoverCargoWorkspaces } from './cargo-discovery.js';
import { discoverJavaScriptWorkspaces } from './javascript-discovery.js';
import { discoverPythonWorkspaces } from './python-discovery.js';
import type { WorkspaceInventory } from './workspace-types.js';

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
export function tagOnlyIds(
  inventory: WorkspaceInventory,
  value: unknown,
): Set<string> {
  if (value === undefined) return new Set();
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string') ||
    new Set(value).size !== value.length
  )
    throw new SemanticReleaseError(
      'tagOnly must be a list of unique package ids such as cargo:my-app.',
      'EWORKSPACECONFIG',
    );
  for (const id of value) {
    const pkg = inventory.packages.find((entry) => packageId(entry) === id);
    if (!pkg)
      throw new SemanticReleaseError(
        `tagOnly names no workspace package: ${id}.`,
        'EWORKSPACECONFIG',
      );
    if (!pkg.private)
      throw new SemanticReleaseError(
        `tagOnly package ${id} must be private in its manifest: "private": true for npm, publish = false for Cargo, or no build system or tool.uv.package = false for uv.`,
        'EWORKSPACECONFIG',
      );
  }
  return new Set(value);
}
