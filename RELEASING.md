# Releasing

This monorepo publishes four public packages:

- **`expo-device-hub`** — the DevTools plugin.
- **`@expo/hub-client`** — the device-client hooks and the `DeviceScreen` component.
- **`@expo/serve-sim`** — the iOS simulator server in `packages/serve-sim/packages/serve-sim`.
- **`expo-emulator-capture`** — the experimental emulator capture agent for macOS and Linux,
  which the Hub installs when its emulator capture is on.

Every other workspace package is marked `private` and is skipped by the release tooling.

Releases are driven by [changesets](https://github.com/changesets/changesets): the version
bump and changelog for each package are computed from the `.changeset/*.md` entries that have
accumulated since the last release. The **Release** GitHub Actions workflow
(`.github/workflows/release.yml`) is dispatched manually for real releases, runs automatically
as a canary release on every push to `main`, and publishes to npm using **OIDC Trusted
Publishing** (no long-lived `NPM_TOKEN`).

## Cutting a release

### 1. During development — add a changeset to your PR

Any change that should ship needs a changeset. From the repo root:

```sh
bun changeset
```

Select the package(s) you changed (`expo-device-hub`, `@expo/hub-client`, `@expo/serve-sim`,
`expo-emulator-capture`), choose the bump level (`patch` / `minor` / `major`), and write a
summary. Changes to private workspace packages that ship inside `expo-device-hub` belong in the
`expo-device-hub` changeset. A changeset that releases `expo-emulator-capture` must also release
`expo-device-hub`, because the Hub installs the agent version of its own release. Commit the
generated `.changeset/*.md` file with your PR. Multiple PRs accumulate multiple changesets — the
release folds them together, and each package's final bump is the largest one requested for it.

### 2. When ready to publish — run the workflow

Go to **Actions → Release → Run workflow**. The only input is **canary**:

- **off** (default) → real release. The workflow versions packages, builds and tests them,
  pushes the release commit, and publishes changed versions under the **`next`** npm dist-tag.
  After every release tarball is available, it promotes those versions to **`latest`**, pushes
  Git tags, and creates GitHub releases.
- **on** → canary release. The workflow versions packages, then rewrites each published
  package's version into a prerelease, builds and tests, and publishes under the **`canary`** npm
  dist-tag — without committing the version bump, pushing tags, or creating GitHub releases.
  The job waits for every canary tarball to become available. Install it with `npm install expo-device-hub@canary`, and `latest` stays untouched.

Both paths use the [EAS CLI availability check](https://github.com/expo/eas-cli/blob/b78cda16a5eea09480faa27fd6489dfceda967c1/.github/workflows/release.yml#L97-L123)
to look up each exact version with `npm view --prefer-online`, then download its tarball.
The verification step retries after 10 seconds and times out after 30 minutes.

Both paths build all packages after the final version changes so bundled version metadata and
vendored artifacts match the versions being published. Build or test failures stop the workflow
before it commits the version bump or publishes packages.

The release job runs on Ubuntu, but `@expo/serve-sim` and `expo-emulator-capture` build native
macOS binaries. So the
workflow first dispatches `.eas/workflows/build-release-cache.yml` on EAS for the same commit
and waits for it. That macOS job applies the same version steps, runs `bun run build --force`, and
writes the Turborepo remote cache (`turbo.exp.host`, team `expo-device-hub`) with the `TURBO_TOKEN` from the
production EAS environment. The release job then reads the cache with the public `readonly`
token, so its build is a cache hit. Both jobs use one canary id (`CANARY_ID`), because package
versions are Turborepo inputs. If the serve-sim build is not a cache hit, the release fails at
**Build packages**. The `expo-emulator-capture` build only warns on Linux, so a cache miss there
leaves it without its agent; **Check the capture agents** then fails the release before the
version commit. Its `prepublishOnly` check alone would not be enough: `changeset publish`
starts all publishes at once, so the Hub would still publish. The Hub bundles the
`expo-emulator-capture` version of the same release, and installs that version when its
emulator capture is on. So a changeset that releases `expo-emulator-capture` must also release
`expo-device-hub`; **Verify pending changesets** fails otherwise. The dispatch uses the
`EXPO_CI_ROBOT_ACCESS_TOKEN` repository secret.

`expo-emulator-capture` also ships Linux x264 and NVIDIA agents. The build needs the x264 build 165 header from
Ubuntu 26.04 (`libx264-dev`), plus g++, clang, make, pkg-config and git, so the same EAS workflow has a second job, on an Ubuntu 26.04
image, that applies the same version steps and runs only the package's own
`build:linux-x64` task with `--force`. That task has its own Turborepo cache entry
(`expo-emulator-capture#build:linux-x64` in `turbo.json`), separate from the generic `build`
task, which builds the macOS agent. The release job restores it at **Build the Linux capture
agent**; a miss builds it on the release runner, which fails without these tools. The NVIDIA
build downloads pinned FFmpeg, nv-codec-headers and NVRTC build dependencies; no GPU is needed.
**Check the capture agents** requires the macOS agent, both Linux agents and the matching
FFmpeg source archive before any package is published.

The native release build is pinned to `macos-tahoe-26.5-xcode-26.6`. The EAS
builder uses `--force` to rebuild and write fresh cache entries on that image.
The Ubuntu reader uses the cache without `--force`.
On a PR that is ready for review, or a draft with the `ci-ready` label, the serve-sim
workflow tests one Xcode 26 build on the Xcode 26 and 27 images. A second workflow builds serve-sim with Xcode 27 and tests
that build on the Xcode 27 image, for users who build from source. It runs every night
and on a PR with the `xcode-27` label, and it does not publish its build. LLP 0014
states which Xcode versions serve-sim supports.

Every push to `main` also runs the workflow as a canary release, so `@canary` always tracks the
latest commit on `main`.

Canary versions are `<release-version>-canary-<YYYYMMDD>-<short-sha>`. When a pending changeset
bumps a package, the canary uses that version directly (e.g. `0.3.0` with a minor changeset becomes
`0.4.0-canary-...`). Otherwise it uses the next minor version (e.g. `0.1.1` becomes
`0.2.0-canary-...`). The suffix contains the build date and released commit's short hash (e.g.
`expo-device-hub@0.2.0-canary-20260429-a5e59cf`). Unlike a real release, a canary does not require
a pending changeset, so you can publish one from any commit.

Real releases only version and publish the packages that have a changeset; the others stay put.
Canary releases assign every public package a canary version so they can also run without
pending changesets.

### Canary from a branch

To test a branch before it merges, run the workflow on that branch with **canary** on. In
**Actions → Release → Run workflow**, select the branch under **Use workflow from**. Or use the
GitHub CLI:

```sh
gh workflow run release.yml --ref <branch> -f canary=true
```

The run publishes a canary of every public package from the branch's latest commit. To find
the version, search for the commit's short hash:

```sh
npm view expo-device-hub versions --json | grep <short-sha>
```

The canary publishes under the `canary` dist-tag, so `@canary` points to your branch until the
next push to `main` publishes a new canary. Use the exact version, not the tag.

To run a branch canary in an EAS web preview, pass the exact version as `--package-version`.
EAS runs `@expo/serve-sim@<version>` for iOS and `expo-device-hub@<version>` for Android:

```sh
npx --yes eas-cli@latest simulator:start --platform android --type web-preview-only \
  --name "branch preview" \
  --package-version <canary-version>
```

The serve-sim and serve-emu READMEs describe the EAS preview options for each platform. They
also describe how to preview a PR with a package from CI, which is not published to npm.

## Recover a stable release after verification or promotion fails

The version commit has already consumed the changesets. Recover by releasing a fresh patch
through CI, which holds the trusted publishing permissions.

1. Check the failed run’s publish and promotion logs to identify which packages still need
   promotion. If the failure was a configuration issue, fix it before retrying.
2. From `main`, open a PR containing just a new changeset. Run `bun changeset`, select each
   affected package, and choose **patch** for each. A summary such as “Republish the previous
   release after npm promotion failed” is enough. No package code changes are needed.
3. Merge the PR, then go to **Actions → Release → Run workflow**, select `main`, and leave
   **canary** off. CI publishes a new patch version under `next`, verifies the tarballs, and
   promotes the verified versions to `latest`.

## One-time setup for a new public package

The workflow publishes with npm Trusted Publishing, so npm must know the package before its
first release. For every package that is not `private`:

1. Make sure the package exists on npm under the `@expo` scope (or is unscoped) and that the
   Expo org owns it.
2. On npmjs.com, open the package's **Settings → Trusted Publisher** and add a GitHub Actions
   publisher for the repository `expo/expo-device-hub`, the workflow file `release.yml`, and the
   environment `npm-publish`. Enable both **Allow npm publish** and **Allow npm dist-tag**.
   Existing packages also need dist-tag permission before their first release under this workflow.
   See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
3. Keep `repository.url` in the package's `package.json` set to
   `https://github.com/expo/expo-device-hub.git`. npm rejects a provenance-signed publish when
   the URL does not match the repository that runs the workflow.
4. Add a changeset for the package so the next real release versions and publishes it.

`changeset publish` publishes every public package in the same run. If one of them fails to
publish, the workflow stops before it pushes tags or creates GitHub releases, even though the
version commit is already on `main`.
