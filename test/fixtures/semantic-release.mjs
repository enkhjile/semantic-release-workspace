import { createRequire } from 'node:module';
import { satisfies } from 'semver';

// Run the newest supported semantic-release major this Node accepts:
// semantic-release 26 needs Node 26.13+, so Node 24 runs semantic-release 25.
const require = createRequire(import.meta.url);
const { engines } = require('semantic-release/package.json');
// Include prereleases: CI's node@latest can resolve to a Node prerelease.
const name = satisfies(process.version, engines.node, {
  includePrerelease: true,
})
  ? 'semantic-release'
  : 'semantic-release-25';

export const { default: semanticRelease } = await import(name);
export const semanticReleaseVersion = require(`${name}/package.json`).version;
