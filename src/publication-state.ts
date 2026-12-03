import { oid } from './plan-validation.js';
import type { Artifact } from './release-io.js';
import { record } from './workspace-files.js';

export interface Destination {
  ecosystem: 'npm' | 'cargo' | 'python';
  registry: string;
  access?: 'public' | 'restricted' | null;
  tag?: string;
  index?: string;
  api?: string;
  npmAuth?: 'oidc';
  cargoAuth?: 'oidc';
  pythonAuth?: 'oidc';
  provenance?: true | 'auto';
  sigstore?: {
    fulcioURL: string;
    rekorURL: string;
    tufMirrorURL: string;
    tufRootPath: string;
    tufRootDigest: string;
  };
}
export interface PublicationPackage {
  id: string;
  destination: Destination;
  artifact?: Artifact;
  intent: boolean;
  acknowledged?: boolean;
  published: boolean;
  tagged: boolean;
}
// A tag-only package has nothing to upload: tagging the prepared commit releases it.
export interface TagOnlyPackage {
  id: string;
  tagged: boolean;
}
export interface Execution {
  prepared: string;
  packages: PublicationPackage[];
  tagOnly?: TagOnlyPackage[];
}
function validTagOnly(value: unknown, packages: unknown[]): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || !value.length) return false;
  const ids = new Set(
    packages.map((entry: unknown) => (record(entry) ? entry.id : null)),
  );
  return value.every((entry: unknown) => {
    if (
      !record(entry) ||
      Object.keys(entry).sort().join() !== 'id,tagged' ||
      typeof entry.id !== 'string' ||
      typeof entry.tagged !== 'boolean' ||
      ids.has(entry.id)
    )
      return false;
    ids.add(entry.id);
    return true;
  });
}
export function validExecution(value: unknown): value is Execution {
  return (
    record(value) &&
    oid(value.prepared) &&
    Array.isArray(value.packages) &&
    validTagOnly(value.tagOnly, value.packages) &&
    Array.isArray(value.packages) &&
    new Set(
      value.packages.map((entry: unknown) => (record(entry) ? entry.id : null)),
    ).size === value.packages.length &&
    value.packages.every((entry: unknown) => {
      if (
        !record(entry) ||
        typeof entry.id !== 'string' ||
        !record(entry.destination) ||
        !['npm', 'cargo', 'python'].includes(
          String(entry.destination.ecosystem),
        ) ||
        typeof entry.destination.registry !== 'string' ||
        !['intent', 'published', 'tagged'].every(
          (key) => typeof entry[key] === 'boolean',
        )
      )
        return false;
      if (
        (entry.destination.ecosystem === 'python' &&
          (entry.destination.pythonAuth !== 'oidc' ||
            typeof entry.destination.index !== 'string')) ||
        (entry.destination.pythonAuth !== undefined &&
          entry.destination.ecosystem !== 'python') ||
        (entry.destination.cargoAuth !== undefined &&
          (entry.destination.ecosystem !== 'cargo' ||
            entry.destination.cargoAuth !== 'oidc')) ||
        (entry.destination.npmAuth !== undefined &&
          entry.destination.npmAuth !== 'oidc') ||
        (entry.destination.provenance !== undefined &&
          entry.destination.provenance !== true &&
          entry.destination.provenance !== 'auto')
      )
        return false;
      const sigstore = entry.destination.sigstore;
      if (
        sigstore !== undefined &&
        (!record(sigstore) ||
          ![
            'fulcioURL',
            'rekorURL',
            'tufMirrorURL',
            'tufRootPath',
            'tufRootDigest',
          ].every((key) => typeof sigstore[key] === 'string') ||
          !/^[a-f0-9]{64}$/.test(String(sigstore.tufRootDigest)))
      )
        return false;
      if (
        (entry.tagged && !entry.published) ||
        (entry.published && !entry.intent) ||
        (entry.intent && !entry.artifact) ||
        (entry.acknowledged !== undefined &&
          (typeof entry.acknowledged !== 'boolean' ||
            entry.destination.ecosystem !== 'npm' ||
            (entry.acknowledged && !entry.intent)))
      )
        return false;
      if (
        entry.artifact !== undefined &&
        (!record(entry.artifact) ||
          !oid(entry.artifact.commit) ||
          typeof entry.artifact.ref !== 'string' ||
          !/^refs\/semantic-release-workspace\/artifacts\/(?:[a-f0-9]{64}\/)?[a-f0-9]+\/[a-f0-9]{64}$/.test(
            entry.artifact.ref,
          ) ||
          typeof entry.artifact.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(entry.artifact.sha256) ||
          typeof entry.artifact.integrity !== 'string' ||
          !/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.artifact.integrity))
      )
        return false;
      return true;
    })
  );
}
