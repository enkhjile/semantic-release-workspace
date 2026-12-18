import type {
  WorkspaceInventory,
  WorkspacePackage,
} from './workspace-types.js';

export const npmDependencySections = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
] as const;

export interface NpmLocalSpec {
  protocol: 'workspace' | 'local';
  // Text after `workspace:`, `file:` or `link:`.
  ref: string;
  // `file:`, `link:` and relative `workspace:` specs name a directory.
  path: boolean;
  // The `<name>@<range>` split of a non-path ref; a path never names an alias.
  alias: { name: string; range: string } | undefined;
  // The package the spec selects by name.
  targetName: string;
  // The alias range, else ref.
  range: string;
}

// Parses the local protocols; registry ranges, `npm:` aliases, URLs and git references return undefined.
export function parseNpmSpec(
  spec: string,
  name: string,
): NpmLocalSpec | undefined {
  const protocol = spec.startsWith('workspace:')
    ? 'workspace'
    : /^(?:file:|link:)/.test(spec)
      ? 'local'
      : undefined;
  if (!protocol) return undefined;
  const ref = spec.slice(spec.indexOf(':') + 1);
  const path = protocol === 'local' || ref.startsWith('.');
  const match = path ? null : /^(@[^/]+\/[^@]+|[^@]+)@(.+)$/.exec(ref);
  const alias = match
    ? { name: match[1] ?? name, range: match[2] ?? '*' }
    : undefined;
  return {
    protocol,
    ref,
    path,
    alias,
    targetName: alias?.name ?? name,
    range: alias?.range ?? ref,
  };
}

// The npm workspace package at a directory, or by name when there is none.
export function npmTarget(
  inventory: WorkspaceInventory,
  directory: string | undefined,
  name: string,
): WorkspacePackage | undefined {
  return inventory.packages.find(
    (candidate) =>
      candidate.ecosystem === 'npm' &&
      (directory ? candidate.directory === directory : candidate.name === name),
  );
}

// A dependency key that differs from the package it installs needs an `npm:` alias.
export function npmAliasRange(
  name: string,
  targetName: string,
  alias: boolean,
  range: string,
): string {
  return (alias || name !== targetName) && !range.startsWith('npm:')
    ? `npm:${targetName}@${range}`
    : range;
}
