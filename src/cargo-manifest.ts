import { record } from './workspace-files.js';

// Each section with its accepted spellings; the first one present wins.
export const cargoDependencySections: readonly (readonly string[])[] = [
  ['dependencies'],
  ['build-dependencies', 'build_dependencies'],
  ['dev-dependencies', 'dev_dependencies'],
];

export interface CargoDependency {
  table: Record<string, unknown>;
  dependencies: Record<string, unknown>;
  // Manifest path to the entry, e.g. ['target', cfg, 'dependencies', name].
  field: string[];
  section: string;
  name: string;
  value: unknown;
}

// Walks the manifest's own tables, then `workspace` when asked, then each `target.<cfg>`.
export function* cargoDependencies(
  data: Record<string, unknown>,
  {
    workspace = false,
    sections = cargoDependencySections,
    invalid,
  }: {
    workspace?: boolean;
    sections?: readonly (readonly string[])[];
    // Called for a section that is not a table; without it the section is skipped.
    invalid?: (section: string) => never;
  } = {},
): Generator<CargoDependency> {
  const tables: { table: Record<string, unknown>; field: string[] }[] = [
    { table: data, field: [] },
  ];
  if (workspace && record(data.workspace))
    tables.push({ table: data.workspace, field: ['workspace'] });
  if (record(data.target))
    for (const [name, table] of Object.entries(data.target))
      if (record(table)) tables.push({ table, field: ['target', name] });
  for (const { table, field } of tables) {
    for (const aliases of sections) {
      const section = aliases.find((key) => table[key] !== undefined);
      if (section === undefined) continue;
      const dependencies = table[section];
      if (!record(dependencies)) {
        invalid?.(section);
        continue;
      }
      for (const [name, value] of Object.entries(dependencies))
        yield {
          table,
          dependencies,
          field: [...field, section, name],
          section,
          name,
          value,
        };
    }
  }
}

// The `workspace.dependencies` entry that a `workspace = true` dependency inherits.
export function workspaceDependency(
  workspace: Record<string, unknown>,
  name: string,
): unknown {
  return record(workspace.dependencies)
    ? workspace.dependencies[name]
    : undefined;
}
