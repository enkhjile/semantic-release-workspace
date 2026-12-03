import type { VerifyConditionsContext } from 'semantic-release';
import { parse } from 'smol-toml';
import { createCargoIdentity, hasCargoIdentity } from './cargo-identity.js';
import { cargoPublicationDependencies } from './dependencies.js';
import { discoverWorkspaces } from './discovery.js';
import { git, gitOutput, snapshot, writeJournal } from './journal.js';
import {
  applyManifests,
  type ManifestChange,
  manifestChanges,
  readReleaseFile,
} from './manifests.js';
import { hasIdentity } from './npm-identity.js';
import {
  validateProvenanceContext,
  verifyProvenance,
} from './npm-provenance.js';
import type { PackagePlan, PlanningState } from './plan-types.js';
import type {
  Destination,
  Execution,
  PublicationPackage,
} from './publication-state.js';
import {
  completeCargoDestination,
  destination,
  pack,
  probe,
  upload,
  validateArtifact,
} from './registries.js';
import {
  command,
  fetchRef,
  preparedCommit,
  readArtifact,
  readGitFile,
  refFor,
  releaseError,
  releaseScope,
  retainArtifact,
} from './release-io.js';
import { notesForRelease } from './release-notes.js';
import { record } from './workspace-files.js';

type Planning = PlanningState & {
  current: Awaited<ReturnType<typeof snapshot>>;
};
export function publishing(config: Record<string, unknown>): boolean {
  if (config.publish !== undefined && typeof config.publish !== 'boolean')
    return releaseError('publish must be a boolean.', 'EWORKSPACECONFIG');
  return config.publish !== false;
}
export function npmVisibilityTimeout(config: Record<string, unknown>): number {
  const options = config.npm;
  if (options !== undefined && !record(options))
    return releaseError('npm must be an object.', 'EWORKSPACECONFIG');
  const timeout =
    options?.visibilityTimeout === undefined
      ? 300_000
      : options.visibilityTimeout;
  if (
    !Number.isSafeInteger(timeout) ||
    typeof timeout !== 'number' ||
    timeout < 0
  )
    return releaseError(
      'npm.visibilityTimeout must be a nonnegative integer in milliseconds.',
      'EWORKSPACECONFIG',
    );
  return timeout;
}
function tagName(id: string, version: string): string {
  return `${id.replace(':', '/')}@${version}`;
}
async function tags(
  context: VerifyConditionsContext,
  state: Execution,
  planning: PlanningState,
  // 'published' tags uploaded packages once published; 'all' also tags tag-only ones,
  // which happens once after every upload.
  create: 'none' | 'published' | 'all' = 'none',
) {
  const entries = [
    ...state.packages.map((entry) => ({ entry, ready: entry.published })),
    ...(state.tagOnly ?? []).map((entry) => ({
      entry,
      ready: create === 'all',
    })),
  ];
  for (const { entry, ready } of entries) {
    const pkg = planning.plan.packages.find((pkg) => pkg.id === entry.id);
    if (!pkg?.nextVersion)
      return releaseError(
        'Publication state does not match its plan.',
        'EWORKSPACEJOURNAL',
      );
    const tag = tagName(pkg.id, pkg.nextVersion);
    await git(context, 'check-ref-format', `refs/tags/${tag}`);
    const remote = await git(
      context,
      'ls-remote',
      '--refs',
      '--',
      context.options.repositoryUrl ?? '',
      `refs/tags/${tag}`,
    );
    const local = await git(context, 'tag', '--list', tag);
    if (
      (remote && remote.split(/\s/)[0] !== state.prepared) ||
      (local &&
        (await git(context, 'rev-parse', `refs/tags/${tag}^{commit}`)) !==
          state.prepared)
    )
      return releaseError(
        `Package tag already points elsewhere: ${tag}.`,
        'EWORKSPACETAG',
      );
    if (!remote && entry.tagged) entry.tagged = false;
    if (create !== 'none' && ready && !entry.tagged) {
      if (!local) await git(context, 'tag', tag, state.prepared);
      await git(
        context,
        'push',
        '--',
        context.options.repositoryUrl ?? '',
        `refs/tags/${tag}:refs/tags/${tag}`,
      );
      entry.tagged = true;
    }
  }
}
export async function preflight(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
  planning: Planning,
): Promise<PublicationPackage[]> {
  if (!publishing(config)) {
    if (
      planning.current.journal?.status === 'pending' &&
      planning.current.journal.execution
    )
      return releaseError(
        'Publication is pending; restore publish configuration before retrying.',
        'EWORKSPACEPLAN',
      );
    return [];
  }
  if (
    planning.plan.groups.some(
      (group) =>
        group.length > 1 && group.some((id) => id.startsWith('cargo:')),
    )
  )
    return releaseError(
      'Cyclic Cargo releases cannot be published. Break the cycle before releasing.',
      'EWORKSPACEDEPENDENCY',
    );
  // Validate every staged manifest in dry-runs too, before preparing release refs.
  await manifestChanges(context.cwd ?? process.cwd(), planning.plan);
  const inventory = await discoverWorkspaces(context.cwd ?? process.cwd());
  const result: PublicationPackage[] = [];
  for (const pkg of planning.plan.packages.filter(
    (entry) => entry.nextVersion && !entry.private,
  )) {
    const source = inventory.packages.find(
      (entry) => `${entry.ecosystem}:${entry.name}` === pkg.id,
    );
    if (!source)
      return releaseError('Discovered packages changed.', 'EWORKSPACEPLAN');
    result.push({
      id: pkg.id,
      destination: await destination(
        context,
        config,
        source,
        planning.current.journal?.status === 'pending'
          ? planning.current.journal.execution?.packages.find(
              (entry) => entry.id === pkg.id,
            )?.destination
          : undefined,
      ),
      intent: false,
      published: false,
      tagged: false,
    });
  }
  for (const entry of result) {
    const retained =
      planning.current.journal?.status === 'pending' &&
      planning.current.journal.execution?.packages.find(
        (pkg) => pkg.id === entry.id,
      )?.artifact;
    if (retained) continue;
    if (entry.destination.pythonAuth === 'oidc' && !context.options.dryRun) {
      const env = context.env ?? process.env;
      if (
        env.GITHUB_ACTIONS !== 'true' ||
        !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
        !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
      )
        return releaseError(
          'Python trusted publishing requires GitHub Actions id-token permissions.',
          'EWORKSPACEOIDC',
        );
    }
    if (
      entry.destination.npmAuth === 'oidc' &&
      !hasIdentity(context.env ?? process.env)
    )
      return releaseError(
        'npm trusted publishing requires a supported CI identity and id-token permissions.',
        'EWORKSPACEOIDC',
      );
    if (
      entry.destination.cargoAuth === 'oidc' &&
      !hasCargoIdentity(context.env ?? process.env)
    )
      return releaseError(
        'Cargo trusted publishing requires GitHub Actions identity permissions or a GitLab CRATES_IO_ID_TOKEN.',
        'EWORKSPACEOIDC',
      );
    if (entry.destination.ecosystem === 'npm')
      validateProvenanceContext(context, entry.destination, planning.plan.head);
  }
  return result;
}
type RetainedArtifact = Awaited<ReturnType<typeof readArtifact>>;

async function verifiedArtifact(
  context: VerifyConditionsContext,
  planning: Planning,
  execution: Execution,
  entry: PublicationPackage,
  cached?: RetainedArtifact,
): Promise<RetainedArtifact> {
  const pkg = planning.plan.packages.find((pkg) => pkg.id === entry.id);
  if (
    !pkg ||
    !entry.artifact ||
    entry.artifact.ref !==
      refFor(planning.plan.head, entry.id, releaseScope(context))
  )
    return releaseError(
      'Retained artifact belongs to a different release.',
      'EWORKSPACEARTIFACT',
    );
  const artifact = cached ?? (await readArtifact(context, entry.artifact));
  if (
    (await git(context, 'rev-parse', `${entry.artifact.commit}^`)) !==
    execution.prepared
  )
    return releaseError(
      'Retained artifact parent does not match this release.',
      'EWORKSPACEARTIFACT',
    );
  await validateArtifact(
    entry.destination,
    pkg,
    artifact.bytes,
    artifact.metadata,
  );
  if (entry.destination.ecosystem === 'npm')
    await verifyProvenance(
      context,
      entry.destination,
      pkg,
      artifact.bytes,
      artifact.metadata,
      planning.plan.head,
    );
  return artifact;
}

async function retainedArtifacts(
  context: VerifyConditionsContext,
  planning: Planning,
  execution: Execution,
) {
  const retained = new Map<string, RetainedArtifact>();
  for (const entry of execution.packages) {
    if (!entry.artifact) continue;
    retained.set(
      entry.id,
      await verifiedArtifact(context, planning, execution, entry),
    );
  }
  return retained;
}
export async function preparePublication(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
  planning: Planning,
  batchTag: string,
): Promise<void> {
  const entries = await preflight(config, context, planning);
  planning.releaseNotes = await notesForRelease(
    config,
    context,
    planning,
    entries,
  );
  const changes = [
    ...(await manifestChanges(context.cwd ?? process.cwd(), planning.plan)),
    ...planning.releaseNotes.changelogs,
  ];
  const prepared = await preparedCommit(context, planning.plan.head, changes);
  for (const entry of entries)
    if (entry.destination.ecosystem === 'cargo')
      entry.destination = await completeCargoDestination(
        context,
        entry.destination,
      );
  const tagOnly = planning.plan.packages
    .filter((pkg) => pkg.nextVersion && pkg.tagOnly)
    .map((pkg) => ({ id: pkg.id, tagged: false }));
  let execution: Execution = {
    prepared,
    packages: entries,
    ...(tagOnly.length ? { tagOnly } : {}),
  };
  const previous =
    planning.current.journal?.status === 'pending'
      ? planning.current.journal.execution
      : undefined;
  if (previous) {
    if (
      previous.prepared !== prepared ||
      JSON.stringify(
        previous.packages.map(({ id, destination }) => ({ id, destination })),
      ) !==
        JSON.stringify(
          entries.map(({ id, destination }) => ({ id, destination })),
        )
    )
      return releaseError(
        'The pending publication destinations or prepared manifests changed.',
        'EWORKSPACEPLAN',
      );
    execution = previous;
  }
  await tags(context, execution, planning);
  const retained = await retainedArtifacts(context, planning, execution);
  // A foreign version should be rejected before starting an irreversible batch.
  for (const entry of execution.packages) {
    if (entry.published || entry.acknowledged) continue;
    const pkg = planning.plan.packages.find((pkg) => pkg.id === entry.id);
    if (!pkg)
      return releaseError(
        'Publication package is missing from its plan.',
        'EWORKSPACEJOURNAL',
      );
    const found = await probe(
      context,
      entry.destination,
      pkg,
      entry.destination.ecosystem === 'python' && !entry.intent
        ? undefined
        : retained.get(entry.id)?.metadata,
    );
    const expected =
      entry.destination.ecosystem === 'npm'
        ? entry.artifact?.integrity
        : entry.artifact?.sha256;
    if (found !== null && (!entry.intent || found !== expected))
      return releaseError(
        `Registry version conflicts with this batch: ${pkg.id}@${pkg.nextVersion}.`,
        'EWORKSPACECONFLICT',
      );
  }
  await writeJournal(
    context,
    planning.current,
    'pending',
    batchTag,
    planning,
    execution,
  );
}
async function waitForCargoDependency(
  context: VerifyConditionsContext,
  destination: Destination,
  pkg: PackagePlan,
  checksum: string,
): Promise<void> {
  const deadline = performance.now() + 300_000;
  let delay = 250;
  while (true) {
    const found = await probe(context, destination, pkg);
    if (found === checksum) return;
    if (found !== null)
      return releaseError(
        'Dependency checksum conflicts with this batch.',
        'EWORKSPACECONFLICT',
      );
    const remaining = deadline - performance.now();
    if (remaining <= 0)
      return releaseError(
        'A published Cargo dependency is not yet visible. Retry this same batch.',
      );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(delay, remaining)),
    );
    delay = Math.min(delay * 2, 10_000);
  }
}
export async function publishPackages(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
  planning: Planning,
  batchTag: string,
): Promise<void> {
  const execution = planning.current.journal?.execution;
  if (!execution || planning.current.journal?.status !== 'pending')
    return releaseError(
      'Missing pending publication state.',
      'EWORKSPACEJOURNAL',
    );
  const root = context.cwd ?? process.cwd();
  const inventory = await discoverWorkspaces(root);
  const changes = [
    ...(await manifestChanges(root, planning.plan)),
    ...(planning.releaseNotes?.changelogs ?? []),
  ];
  const persist = () =>
    writeJournal(
      context,
      planning.current,
      'pending',
      batchTag,
      planning,
      execution,
    );
  await tags(context, execution, planning);
  const retained = await retainedArtifacts(context, planning, execution);
  const cargoSource = inventory.packages.some(
    (pkg) => pkg.ecosystem === 'cargo',
  )
    ? await readGitFile(context, planning.plan.head, 'Cargo.toml')
    : null;
  const cargo = cargoSource === null ? {} : parse(cargoSource);
  const dependencies = cargoPublicationDependencies(
    inventory,
    planning.plan.packages,
    record(cargo.workspace) ? cargo.workspace : {},
  );
  const cargoIdentity = createCargoIdentity(context);
  try {
    await applyManifests(root, changes);
    for (const id of planning.plan.groups.flat()) {
      const entry = execution.packages.find((entry) => entry.id === id);
      const pkg = planning.plan.packages.find((entry) => entry.id === id);
      if (!entry || !pkg) continue;
      if (!entry.artifact) {
        // An artifact ref may have reached the remote just before a process crash.
        const ref = refFor(planning.plan.head, id, releaseScope(context));
        const orphan = await fetchRef(context, ref);
        if (orphan) {
          const bytes = await command(context, 'git', [
            'show',
            `${orphan}:artifact`,
          ]);
          const metadata: unknown = JSON.parse(
            (
              await command(context, 'git', ['show', `${orphan}:metadata.json`])
            ).toString(),
          );
          const created = await retainArtifact(
            context,
            planning.plan.head,
            id,
            execution.prepared,
            bytes,
            metadata,
          );
          if (created.commit !== orphan)
            return releaseError(
              'Artifact does not belong to the prepared release.',
              'EWORKSPACEARTIFACT',
            );
          entry.artifact = created;
        } else {
          // Native Cargo packaging resolves registry dependencies; retained artifacts do not.
          for (const dependency of dependencies.get(id) ?? []) {
            const target = execution.packages.find(
              (item) => item.id === dependency,
            );
            const targetPlan = planning.plan.packages.find(
              (item) => item.id === dependency,
            );
            if (!target?.published || !target.artifact || !targetPlan) continue;
            await waitForCargoDependency(
              context,
              target.destination,
              targetPlan,
              target.artifact.sha256,
            );
          }
          const artifact = await pack(
            context,
            entry.destination,
            pkg,
            planning.plan,
            inventory,
            config,
            execution.prepared,
          );
          entry.artifact = await retainArtifact(
            context,
            planning.plan.head,
            id,
            execution.prepared,
            artifact.bytes,
            artifact.metadata,
          );
        }
        await persist();
      }
      const artifact = await verifiedArtifact(
        context,
        planning,
        execution,
        entry,
        retained.get(id),
      );
      const expected =
        entry.destination.ecosystem === 'npm'
          ? entry.artifact.integrity
          : entry.artifact.sha256;
      if (!entry.published && !entry.acknowledged) {
        const found = await probe(
          context,
          entry.destination,
          pkg,
          entry.destination.ecosystem === 'python' && !entry.intent
            ? undefined
            : artifact.metadata,
        );
        if (found !== null && (!entry.intent || found !== expected))
          return releaseError(
            `Registry version conflicts with this batch: ${pkg.id}@${pkg.nextVersion}.`,
            'EWORKSPACECONFLICT',
          );
        if (found === null) {
          entry.intent = true;
          await persist();
          try {
            await upload(
              context,
              entry.destination,
              artifact.bytes,
              artifact.metadata,
              entry.destination.cargoAuth === 'oidc'
                ? await cargoIdentity.token(entry.destination)
                : undefined,
            );
          } catch (error) {
            if (record(error) && error.code === 'EWORKSPACEOIDC') throw error;
            // A lost response is uncertain: recover only with matching registry proof.
            const deadline =
              performance.now() +
              (entry.destination.ecosystem === 'npm'
                ? npmVisibilityTimeout(config)
                : Infinity);
            for (let attempt = 0; ; attempt++) {
              const confirmed = await probe(
                context,
                entry.destination,
                pkg,
                artifact.metadata,
              );
              if (confirmed === expected) break;
              if (confirmed !== null)
                return releaseError(
                  `Registry version conflicts with this batch: ${pkg.id}@${pkg.nextVersion}.`,
                  'EWORKSPACECONFLICT',
                );
              const remaining = deadline - performance.now();
              if (attempt === 4 || remaining <= 0) throw error;
              await new Promise((resolve) =>
                setTimeout(resolve, Math.min(250 * 2 ** attempt, remaining)),
              );
            }
          }
        }
      }
      // Persist the successful response (or recovered proof) before pushing tags.
      entry.published = true;
      await persist();
      await tags(context, execution, planning, 'published');
      await persist();
      context.logger.log('Published %s@%s.', pkg.id, pkg.nextVersion);
    }
    if (execution.tagOnly?.some((entry) => !entry.tagged)) {
      await tags(context, execution, planning, 'all');
      await persist();
      for (const entry of execution.tagOnly)
        context.logger.log(
          'Tagged %s@%s without publishing.',
          entry.id,
          planning.plan.packages.find((pkg) => pkg.id === entry.id)
            ?.nextVersion,
        );
    }
  } finally {
    try {
      await applyManifests(root, changes, true);
    } finally {
      await cargoIdentity.close();
    }
  }
}
export async function recoverManifests(
  context: VerifyConditionsContext,
): Promise<void> {
  const current = await snapshot(context);
  if (current.journal?.status !== 'pending' || !current.journal.execution)
    return;
  const prepared = current.journal.execution.prepared;
  if (
    (await fetchRef(
      context,
      refFor(current.head, undefined, releaseScope(context)),
    )) !== prepared ||
    (await git(context, 'rev-parse', `${prepared}^`)) !== current.head
  )
    return releaseError(
      'Prepared release commit is missing or corrupt.',
      'EWORKSPACEARTIFACT',
    );
  const paths = (
    await gitOutput(
      context,
      'diff',
      '--name-only',
      '-z',
      current.head,
      prepared,
    )
  )
    .split('\0')
    .filter(Boolean);
  const changes: ManifestChange[] = [];
  for (const path of paths) {
    const changelog = current.journal.planning?.releaseNotes?.changelogs.find(
      (change) => change.path === path,
    );
    if (
      (!/(?:^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml)$/.test(path) &&
        !changelog) ||
      path.split('/').includes('..')
    )
      return releaseError(
        'Prepared commit contains unexpected files.',
        'EWORKSPACEARTIFACT',
      );
    const before = await readGitFile(context, current.head, path);
    const after = await readGitFile(context, prepared, path);
    if (
      after === null ||
      (changelog && (before !== changelog.before || after !== changelog.after))
    )
      return releaseError(
        'Prepared changelog bytes differ from the frozen batch.',
        'EWORKSPACEARTIFACT',
      );
    const actual = await readReleaseFile(context.cwd ?? process.cwd(), path);
    if (actual !== before && actual !== after)
      return releaseError(
        'Checkout contains edits outside the prepared release.',
        'EWORKSPACEDIRTY',
      );
    changes.push({ path, before, after });
  }
  await applyManifests(context.cwd ?? process.cwd(), changes, true);
}
