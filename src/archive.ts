import { entries } from 'tar';
import { releaseError } from './release-io.js';

// Inspect a regular member without extracting archive paths onto the filesystem.
export async function archiveFile(
  bytes: Buffer,
  path: string,
): Promise<string> {
  let found: string | undefined;
  for await (const entry of entries(bytes, { strict: true })) {
    if (entry.path !== path) continue;
    if (
      found !== undefined ||
      entry.type !== 'File' ||
      entry.size > 1024 * 1024
    )
      releaseError('Invalid package archive member.', 'EWORKSPACEARTIFACT');
    found = Buffer.from(await entry.bytes()).toString('utf8');
  }
  if (found === undefined)
    return releaseError(
      'Package archive is missing its manifest.',
      'EWORKSPACEARTIFACT',
    );
  return found;
}
