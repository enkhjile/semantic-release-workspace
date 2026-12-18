# Migrate from shared repository tags

Use this guide when an existing semantic-release setup releases workspace
packages under one repository tag, such as `v2.4.0`, and you want independent
package versions. Keep your old tags, Git notes, and GitHub releases.

A shared tag is **not** a package baseline for this plugin. Declared manifest
versions supply a version number but do not mark historical commits as released.
Without package baselines, the first run can analyze old features and breaking
changes again.

## Tags versus notes

| State                                                   | Purpose during migration                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Existing shared tags and semantic-release channel notes | Preserve the old release/channel history unchanged.                                                                 |
| Seeded `npm/`, `cargo/` and `python/` package tags      | Establish each package's version and already-released commit boundary. No new notes are needed for these baselines. |
| New `workspace-v…` tags and coordinator channel notes   | Track future release batches and their channels; created automatically during releases.                             |
| Plugin journals in Git notes and retained artifact refs | Track pending/completed batches and recovery artifacts; created by the plugin, not imported from old channel notes. |

The `workspace-v${version}` tag format starts a separate coordinator history.
Package baselines are read directly from package tags and ancestry. Existing
channel notes, such as `{"channels":[null,"next"]}`, describe distribution channels;
they cannot substitute for a journal recording package uploads and retained bytes.
Do not manually create or copy old notes into the plugin's journal namespace.

Preserve **all** existing notes, including the legacy
`refs/notes/semantic-release` and newer per-tag `refs/notes/semantic-release-…`
refs. Ordinary `git clone` / `git fetch --tags` does not copy notes by itself;
semantic-release fetches its own notes during a run, and the plugin fetches its
journal notes. Repository backups need explicit notes
coverage; see [recovery and backups](reference.md#recovery-and-backups).

This is an intact-history migration, not force-push recovery. If release commits
were rewritten or their notes were lost, repair the old release history first.
The [official force-push troubleshooting guide](https://semantic-release.org/support/troubleshooting/)
covers restoring tags and channel notes. Do not delete or force-push notes as a
normal migration step. After adopting this plugin, channel notes alone cannot
reconstruct its journals and retained artifacts.

## 1. Establish the last completed release

Pause the old release workflow and finish any pending publication. Start from a
completed stable release, with full Git history and tags available.

For each already-published workspace member, identify:
- Its exact package name and ecosystem.
- Its last published version, verified against its registry.
- The reachable source commit that produced that version.

Also list every private member that is not tag-only, such as an internal
library, and already has commits at that release. These members were never
published, but their history still counts; step 2 seeds them too.

The commands below assume both `@acme/core` and `@acme/app` were published at
`2.4.0` from `v2.4.0`. If versions or release commits differ, use each package's
actual version and commit. Do not infer publication merely from the shared tag.

JavaScript packages must be workspace members: the root JavaScript package is
not published by this plugin. If your old setup publishes only the root package,
keep ordinary semantic-release or move that package into a workspace first.
Cargo root crates are supported.

## 2. Seed package baseline tags

Create additional tags at the **old release commit**, not the migration commit
or current HEAD:

```sh
git fetch origin --tags

git tag 'npm/@acme/core@2.4.0' 'v2.4.0^{commit}'
git tag 'npm/@acme/app@2.4.0' 'v2.4.0^{commit}'

git push origin \
  'refs/tags/npm/@acme/core@2.4.0' \
  'refs/tags/npm/@acme/app@2.4.0'
```

For Cargo, the equivalent is:

```sh
git tag 'cargo/my-crate@2.4.0' 'v2.4.0^{commit}'
git push origin 'refs/tags/cargo/my-crate@2.4.0'
```

For uv projects, use the normalized project name (lowercase, with runs of `.`,
`_` and `-` replaced by `-`) and the PEP 440 version:

```sh
git tag 'python/my-project@2.4.0' 'v2.4.0^{commit}'
git push origin 'refs/tags/python/my-project@2.4.0'
```

Repeat for every already-published package, including unchanged members.
For a [tag-only](reference.md#tag-only-packages) package, such as a deployed
application, seed the version it last shipped as.

Seed private members that are not tag-only at the same commit, using the version
their manifest declares there. They are never published or tagged by a release,
so without this tag their whole history counts as unreleased: the first run
gives them a new version from every past `feat:`, `fix:` or breaking change,
creates a release batch tag whose release notes cover that history, and
prepares a commit bumping their manifests. For a crate declaring
`version = "0.0.0"`:

```sh
git tag 'cargo/my-internal-crate@0.0.0' 'v2.4.0^{commit}'
git push origin 'refs/tags/cargo/my-internal-crate@0.0.0'
```

Do not overwrite existing package tags, and do not seed a published package at
a version that was never published. Members added after the old release
commit need no migration tag:
[`sharedFiles`](reference.md#package-versions-and-dependencies) changes count
for a package only once its manifest exists. Plugin versions before
1.3.2 also counted earlier shared changes; with those versions and
`sharedFiles` set, tag a new member's declared version at the commit that
added it. Releases up to 1.4.0 also counted changes in a new member's
directory from before its manifest existed; the same tag excludes them.

These tags set both the package's version baseline and the boundary of already
released commits. They do not upload packages, rewrite old tags, or import
retained artifacts/journals from the old system.

## 3. Replace the release configuration

Install compatible release tools in the repository root:

```sh
npm install --save-dev 'semantic-release@^26.0.1' semantic-release-workspace
```

For pnpm use `pnpm add -Dw`; for Yarn use `yarn add -D` (Yarn classic also needs
`-W`), with the same package names and version requirement.
Use the [supported Node runtime](../README.md#quick-start); on Node.js 24, install
`'semantic-release@^25.0.9'` instead. Keep your workspace
definitions, source-controlled dependency requirements, and package-manager
lockfile. Commit installation and configuration changes as `chore:` changes.

For a repository releasing from `main`, use `release.config.mjs`:

```js
export default {
  branches: ['main'],
  tagFormat: 'workspace-v${version}',
  plugins: [
    ['semantic-release-workspace', { changelog: true }],
    // Optional, if installed:
    // [
    //   '@semantic-release/github',
    //   {
    //     successCommentCondition: false,
    //     failCommentCondition: false,
    //     releasedLabels: false,
    //     addReleases: false,
    //   },
    // ],
  ],
};
```

Use your actual stable branch name. The exact coordinator `tagFormat` is
required; it intentionally leaves your old `v…` tag namespace intact.

Remove separate root commit-analysis, notes-generation, and npm-publishing
plugins. This plugin owns those steps. Replace root changelog/git commit plugins
with the optional `changelog` setting if appropriate: versioned manifests and the
root changelog live in prepared commits referenced by package tags, **not commits
pushed to your source branch**.

The optional GitHub plugin goes after the workspace plugin and creates one
aggregate release per coordinator batch, with package sections. The options
above stop it from commenting on and labelling issues and pull requests with the
coordinator version, which is not a package version. It does not convert or
delete your historical GitHub releases.

## 4. Verify the cutover

On a clean checkout of the configured release branch:

```sh
npm exec -- semantic-release --dry-run
```

With all baselines seeded and no unreleased package changes, expect **no release**.
Any package changes after its baseline remain eligible and should appear in the
preview. Investigate unexpected packages or version jumps before publishing.
Use `--dry-run`, not `publish: false`, which records planning history.

For example, after both packages were released at `2.4.0`, a new
`fix(core): repair an API` touching only core should produce:

| Item                            | Result                                 |
| ------------------------------- | -------------------------------------- |
| core                            | `2.4.1`, tagged `npm/@acme/core@2.4.1` |
| app                             | Remains `2.4.0`; no upload             |
| app's explicit core requirement | Unchanged                              |
| First coordinator batch         | `workspace-v1.0.0`                     |

The batch version is independent of the package versions. Choose dependency
upgrades yourself and commit the dependent package's manifest change with a
release signal. See [version and dependency rules](reference.md#package-versions-and-dependencies).

## 5. Enable the new workflow

Use one serialized release job for the whole repository. Install/build package
dependencies, fetch full history, and allow pushes of tags, Git notes, and
`refs/semantic-release-workspace/*`. Configure registry credentials or a trusted
publisher for each package/crate; update trust settings if the workflow filename
or environment changes. See the [CI example](examples.md#github-actions-with-oidc).

After publication, a fresh-clone rerun at the same source should publish nothing
new. Preserve release state and follow [recovery instructions](reference.md#recovery-and-backups)
if a new batch fails.

This recipe covers a stable-branch cutover. For existing prerelease or maintenance
branches, check package baselines and ancestry on each branch before enabling
releases; do not apply one stable tag blindly to every branch. Seeded historical
tags do not reconstruct the artifacts needed to recover or promote old
publications through the new plugin.
