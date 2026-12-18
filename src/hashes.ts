import { createHash } from 'node:crypto';

export const digest = (bytes: Buffer | string, algorithm = 'sha256') =>
  createHash(algorithm).update(bytes).digest('hex');
export const integrity = (bytes: Buffer | string) =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
