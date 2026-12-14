import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { intersects, major, minVersion, satisfies } from 'semver';
import { expect, test } from 'vitest';

test.each(['semantic-release-25', 'tsdown'])(
  'the declared Node minimum supports %s',
  (dependency) => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    const required = createRequire(import.meta.url)(
      `${dependency}/package.json`,
    );
    const minimum = minVersion(manifest.engines.node);
    expect(satisfies(minimum ?? '', required.engines.node)).toBe(true);
  },
);

test.each(['semantic-release-25', 'semantic-release'])(
  'the semantic-release peer range covers %s on a supported Node',
  (dependency) => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    const required = createRequire(import.meta.url)(
      `${dependency}/package.json`,
    );
    expect(
      satisfies(
        required.version,
        manifest.peerDependencies['semantic-release'],
      ),
    ).toBe(true);
    expect(intersects(required.engines.node, manifest.engines.node)).toBe(true);
  },
);

test('the project runtime runs the semantic-release used for releases', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const required = createRequire(import.meta.url)(
    'semantic-release/package.json',
  );
  expect(
    satisfies(manifest.devEngines.runtime.version, required.engines.node),
  ).toBe(true);
});

test('release fixtures run the semantic-release major this Node supports', async () => {
  const { semanticReleaseVersion } = await import(
    new URL('./fixtures/semantic-release.mjs', import.meta.url).href
  );
  expect(major(semanticReleaseVersion)).toBe(
    major(process.version) >= 26 ? 26 : 25,
  );
});

test('the built package can be imported by Node through its public export', () => {
  expect(() =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "await import('semantic-release-workspace');",
      ],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        stdio: 'pipe',
      },
    ),
  ).not.toThrow();
});

// Keep the published support range above the security floors on each release line.
test.each([
  ['24.22.2', false],
  ['24.22.3', true],
  ['24.23.0', true],
  ['25.0.0', false],
  ['26.0.0', false],
  ['26.13.0', false],
  ['26.13.1', true],
  ['27.0.0', true],
])('Node %s support is %s', (version, supported) => {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  expect(satisfies(version, manifest.engines.node)).toBe(supported);
});

test('CI derives the exact minimum from the compound Node range', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const workflow = readFileSync(
    new URL('../.github/workflows/verify.yml', import.meta.url),
    'utf8',
  );
  const expressions = [...workflow.matchAll(/jq -r '([^']+)' package.json/g)];
  expect(expressions).toHaveLength(2);
  for (const [, expression] of expressions) {
    const minimum = execFileSync('jq', ['-r', expression ?? ''], {
      input: JSON.stringify(manifest),
      encoding: 'utf8',
    }).trim();
    expect(minimum).toBe(minVersion(manifest.engines.node)?.version);
    expect(
      satisfies(manifest.devEngines.runtime.version, manifest.engines.node),
    ).toBe(true);
  }
});
