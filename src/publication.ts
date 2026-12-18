import type { VerifyConditionsContext } from 'semantic-release';
import { parse } from 'smol-toml';
import { packageId } from './attribution.js';
import { createCargoIdentity, hasCargoIdentity } from './cargo-identity.js';
import { cargoPublicationDependencies } from './dependencies.js';
import { git, gitOutput, snapshot, writeJournal } from './journal.js';
import {
  applyManifests,
  type ManifestChange,
  manifestChanges,
  readReleaseFile,
  releaseFile,
} from './manifests.js';
import { hasIdentity } from './npm-identity.js';
import {
  validateProvenanceContext,
  verifyProvenance,
} from './npm-provenance.js';
import { type PackagePlan, type PlanningState, tagName } from './plan-types.js';
import type {
  Destination,
  Execution,
  PublicationPackage,
} from './publication-state.js';
import { hasPythonIdentity } from './python-identity.js';
import {
  completeCargoDestination,
  destination,
  pack,
  probe,
  upload,
  validateArtifact,
} from './registries.js';
import {
  type Artifact,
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
import type { WorkspaceInventory } from './workspace-types.js';

type Planning = PlanningState & {
  current: Awaited<ReturnType<typeof snapshot>>;
  // The workspace the plan was made from, in this lifecycle step.
  inventory: WorkspaceInventory;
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
// check-ref-format depends only on the name, so each tag is checked once per
// process.
const checkedTags = new Set<string>();
// check-ref-format rejects control characters, space and ~^:?*[\, which
// include every wildmatch character, so a valid tag is a literal pattern for
// ls-remote and tag --list.
const safeTag = (tag: string) =>
  [...tag].every(
    (char) => char > ' ' && char !== '\u007f' && !'~^:?*[\\'.includes(char),
  );

// Lists the remote object and local `<type> <object>` of each tag with one
// ls-remote and one tag --list.
async function listTags(context: VerifyConditionsContext, names: string[]) {
  const patterns = names.map((tag) => `refs/tags/${tag}`);
  const remote = new Map<string, string>();
  const advertised = await git(
    context,
    'ls-remote',
    '--refs',
    '--',
    context.options.repositoryUrl ?? '',
    ...patterns,
  );
  for (const line of advertised.split('\n').filter(Boolean)) {
    const [object = '', ref = ''] = line.split('\t');
    // ls-remote matches a pattern against the end of the ref name; the first
    // matching line decides, as it did with one pattern.
    for (const [index, pattern] of patterns.entries()) {
      const tag = names[index] as string;
      if (!remote.has(tag) && (ref === pattern || ref.endsWith(`/${pattern}`)))
        remote.set(tag, object);
    }
  }
  const local = new Map<string, string>();
  const listed = await git(
    context,
    'tag',
    '--list',
    '--format=%(objecttype) %(objectname) %(refname:strip=2)',
    ...names,
  );
  for (const line of listed.split('\n').filter(Boolean)) {
    const [type = '', object = '', tag = ''] = line.split(' ');
    local.set(tag, `${type} ${object}`);
  }
  return { remote, local };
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
  ].map(({ entry, ready }) => ({
    entry,
    ready,
    pkg: planning.plan.packages.find((pkg) => pkg.id === entry.id),
  }));
  const names = [
    ...new Set(
      entries.flatMap(({ pkg }) =>
        pkg?.nextVersion ? [tagName(pkg.id, pkg.nextVersion)] : [],
      ),
    ),
  ].filter(safeTag);
  // Listed where the first tag was looked up before.
  let listed: Awaited<ReturnType<typeof listTags>> | undefined;
  for (const { entry, ready, pkg } of entries) {
    if (!pkg?.nextVersion)
      return releaseError(
        'Publication state does not match its plan.',
        'EWORKSPACEJOURNAL',
      );
    const tag = tagName(pkg.id, pkg.nextVersion);
    if (!checkedTags.has(tag)) {
      await git(context, 'check-ref-format', `refs/tags/${tag}`);
      checkedTags.add(tag);
    }
    listed ??= await listTags(context, names);
    const remote = listed.remote.get(tag);
    const local = listed.local.get(tag);
    if (
      (remote !== undefined && remote !== state.prepared) ||
      (local !== undefined &&
        (local.startsWith('commit ')
          ? local.slice(7)
          : await git(context, 'rev-parse', `refs/tags/${tag}^{commit}`)) !==
          state.prepared)
    )
      return releaseError(
        `Package tag already points elsewhere: ${tag}.`,
        'EWORKSPACETAG',
      );
    if (remote === undefined && entry.tagged) entry.tagged = false;
    if (create !== 'none' && ready && !entry.tagged) {
      if (local === undefined) {
        await git(context, 'tag', tag, state.prepared);
        listed.local.set(tag, `commit ${state.prepared}`);
      }
      await git(
        context,
        'push',
        '--',
        context.options.repositoryUrl ?? '',
        `refs/tags/${tag}:refs/tags/${tag}`,
      );
      listed.remote.set(tag, state.prepared);
      entry.tagged = true;
    }
  }
}
export async function preflight(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
  planning: Planning,
): Promise<PublicationPackage[]> {
  return (await checkPublication(config, context, planning)).entries;
}
// Also returns the manifest changes it validated, unless publishing is off.
async function checkPublication(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
  planning: Planning,
): Promise<{ entries: PublicationPackage[]; changes?: ManifestChange[] }> {
  const pending = pendingExecution(planning);
  if (!publishing(config)) {
    if (pending)
      return releaseError(
        'Publication is pending; restore publish configuration before retrying.',
        'EWORKSPACEPLAN',
      );
    return { entries: [] };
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
  const changes = await manifestChanges(
    context.cwd ?? process.cwd(),
    planning.plan,
  );
  const { inventory } = planning;
  const result: PublicationPackage[] = [];
  // Packages with a retained artifact need no new identity or provenance.
  const unretained: PublicationPackage[] = [];
  for (const pkg of planning.plan.packages.filter(
    (entry) => entry.nextVersion && !entry.private,
  )) {
    const source = inventory.packages.find(
      (entry) => packageId(entry) === pkg.id,
    );
    if (!source)
      return releaseError('Discovered packages changed.', 'EWORKSPACEPLAN');
    const previous = pending?.packages.find((entry) => entry.id === pkg.id);
    const entry: PublicationPackage = {
      id: pkg.id,
      destination: await destination(
        context,
        config,
        source,
        previous?.destination,
      ),
      intent: false,
      published: false,
      tagged: false,
    };
    result.push(entry);
    if (!previous?.artifact) unretained.push(entry);
  }
  const env = context.env ?? process.env;
  for (const entry of unretained) {
    if (
      entry.destination.pythonAuth === 'oidc' &&
      !context.options.dryRun &&
      !hasPythonIdentity(env)
    )
      return releaseError(
        'Python trusted publishing requires GitHub Actions id-token permissions.',
        'EWORKSPACEOIDC',
      );
    if (entry.destination.npmAuth === 'oidc' && !hasIdentity(env))
      return releaseError(
        'npm trusted publishing requires a supported CI identity and id-token permissions.',
        'EWORKSPACEOIDC',
      );
    if (entry.destination.cargoAuth === 'oidc' && !hasCargoIdentity(env))
      return releaseError(
        'Cargo trusted publishing requires GitHub Actions identity permissions or a GitLab CRATES_IO_ID_TOKEN.',
        'EWORKSPACEOIDC',
      );
    if (entry.destination.ecosystem === 'npm')
      validateProvenanceContext(context, entry.destination, planning.plan.head);
  }
  return { entries: result, changes };
}
type RetainedArtifact = Awaited<ReturnType<typeof readArtifact>>;

// Reads a retained artifact, checks it was retained on top of `prepared` and
// validates its bytes and npm provenance. `beforeValidation` runs between.
export async function verifyRetained(
  context: VerifyConditionsContext,
  retained: {
    artifact: Artifact;
    prepared: string;
    destination: Destination;
    pkg: PackagePlan;
    head: string;
  },
  parentError: string,
  beforeValidation?: () => Promise<void>,
): Promise<RetainedArtifact> {
  const { artifact, prepared, destination, pkg, head } = retained;
  const contents = await readArtifact(context, artifact);
  if ((await git(context, 'rev-parse', `${artifact.commit}^`)) !== prepared)
    return releaseError(parentError, 'EWORKSPACEARTIFACT');
  await beforeValidation?.();
  await validateArtifact(destination, pkg, contents.bytes, contents.metadata);
  if (destination.ecosystem === 'npm')
    await verifyProvenance(
      context,
      destination,
      pkg,
      contents.bytes,
      contents.metadata,
      head,
    );
  return contents;
}

async function verifiedArtifact(
  context: VerifyConditionsContext,
  planning: Planning,
  execution: Execution,
  entry: PublicationPackage,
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
  return verifyRetained(
    context,
    {
      artifact: entry.artifact,
      prepared: execution.prepared,
      destination: entry.destination,
      pkg,
      head: planning.plan.head,
    },
    'Retained artifact parent does not match this release.',
  );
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

const pendingExecution = (planning: Planning) =>
  planning.current.journal?.status === 'pending'
    ? planning.current.journal.execution
    : undefined;

// npm proves a version by integrity, Cargo and Python by SHA-256.
export const expectedProof = (dest: Destination, artifact?: Artifact) =>
  dest.ecosystem === 'npm' ? artifact?.integrity : artifact?.sha256;

const registryConflict = (pkg: PackagePlan) =>
  releaseError(
    `Registry version conflicts with this batch: ${pkg.id}@${pkg.nextVersion}.`,
    'EWORKSPACECONFLICT',
  );

// Probes the registry and rejects a version this batch did not upload.
async function registryVersion(
  context: VerifyConditionsContext,
  entry: PublicationPackage,
  pkg: PackagePlan,
  metadata: unknown,
): Promise<string | null> {
  const found = await probe(
    context,
    entry.destination,
    pkg,
    // Python probes use retained file metadata only after an upload intent.
    entry.destination.ecosystem === 'python' && !entry.intent
      ? undefined
      : metadata,
  );
  if (
    found !== null &&
    (!entry.intent ||
      found !== expectedProof(entry.destination, entry.artifact))
  )
    return registryConflict(pkg);
  return found;
}

// Probes with exponential backoff until the registry reports a version; null
// when the timeout or attempt limit runs out first.
async function pollProbe(
  probe: () => Promise<string | null>,
  timeout: number,
  { attempts = Infinity, maxDelay = Infinity } = {},
): Promise<string | null> {
  const deadline = performance.now() + timeout;
  for (let attempt = 0; ; attempt++) {
    const found = await probe();
    if (found !== null) return found;
    const remaining = deadline - performance.now();
    if (attempt + 1 >= attempts || remaining <= 0) return null;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(250 * 2 ** attempt, maxDelay, remaining)),
    );
  }
}
export async function preparePublication(
  config: Record<string, unknown>,
  context: VerifyConditionsContext,
  planning: Planning,
  batchTag: string,
): Promise<void> {
  const checked = await checkPublication(config, context, planning);
  const entries = checked.entries;
  planning.releaseNotes = await notesForRelease(
    config,
    context,
    planning,
    entries,
  );
  const changes = [
    ...(checked.changes ??
      (await manifestChanges(context.cwd ?? process.cwd(), planning.plan))),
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
  const previous = pendingExecution(planning);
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
    if (entry.published) continue;
    const pkg = planning.plan.packages.find((pkg) => pkg.id === entry.id);
    if (!pkg)
      return releaseError(
        'Publication package is missing from its plan.',
        'EWORKSPACEJOURNAL',
      );
    await registryVersion(
      context,
      entry,
      pkg,
      retained.get(entry.id)?.metadata,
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
  const found = await pollProbe(
    () => probe(context, destination, pkg),
    300_000,
    { maxDelay: 10_000 },
  );
  if (found === null)
    return releaseError(
      'A published Cargo dependency is not yet visible. Retry this same batch.',
    );
  if (found !== checksum)
    return releaseError(
      'Dependency checksum conflicts with this batch.',
      'EWORKSPACECONFLICT',
    );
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
  const { inventory } = planning;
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
      // Artifacts retained before this run were verified above and are unchanged.
      const artifact =
        retained.get(id) ??
        (await verifiedArtifact(context, planning, execution, entry));
      if (!entry.published) {
        const found = await registryVersion(
          context,
          entry,
          pkg,
          artifact.metadata,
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
            const confirmed = await pollProbe(
              () => probe(context, entry.destination, pkg, artifact.metadata),
              entry.destination.ecosystem === 'npm'
                ? npmVisibilityTimeout(config)
                : Infinity,
              { attempts: 5 },
            );
            if (confirmed === null) throw error;
            if (confirmed !== expectedProof(entry.destination, entry.artifact))
              return registryConflict(pkg);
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
    if ((!releaseFile(path) && !changelog) || path.split('/').includes('..'))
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
