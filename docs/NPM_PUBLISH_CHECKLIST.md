# npmjs Publish Checklist

This checklist is the controlled path for making the public install command
real:

```bash
npm install -g codex-claude-companion
```

The current release target is `1.3.0` (stable).
Publishing 1.3.0 on npm requires the owner's explicit instruction.
Historically, Kennedy approved the `1.2.0-rc.1` npmjs prerelease on 2026-07-19.
That approval does not authorize this stable release.

## Historical registry check for 1.2.0

Checked on 2026-10-18 during release preparation:

- `npm view codex-claude-companion dist-tags --json --registry=https://registry.npmjs.org`
  returned `1.2.0-rc.1` for both `latest` and `next`. A `latest` tag pointing to
  a prerelease does not make that version stable.
- `npm view codex-claude-companion@1.2.0 version --registry=https://registry.npmjs.org`
  returned `E404`: the stable target was not published at check time.
- The repo is configured for npmjs publishing through `publishConfig.registry`
  and `.github/workflows/release.yml`.

Registry state can change. Re-run the checks immediately before publishing.

## Maintainer Setup

1. Log in to npmjs on a trusted machine:

   ```bash
   npm login --registry=https://registry.npmjs.org
   npm whoami --registry=https://registry.npmjs.org
   ```

2. In the npm package settings, add an npm trusted publisher for GitHub Actions
   with owner `KenmegeTheEducatingGP`, repository `codex-claude-companion`, workflow filename
   `release.yml`, and allowed action `npm publish`. Leave the environment blank
   unless the workflow is updated to use that exact GitHub environment.

3. Confirm `.github/workflows/release.yml` grants `id-token: write` and publishes
   with provenance. GitHub OIDC exchanges the workflow identity for short-lived
   npm publishing access; do not configure a long-lived npm publishing secret.

4. Enable the publish gate only when the next tag should publish:

   ```bash
   gh variable set NPMJS_PUBLISH_ENABLED --body true --repo KenmegeTheEducatingGP/codex-claude-companion
   ```

## Pre-Publish Verification

Before tagging 1.3.0, check the exact release files.

- [ ] Confirm the package identity, trusted publisher and owner’s instruction.
- [ ] Check lint, tests, coverage, Windows smoke, package contents and independent review on the final revision.
- [ ] Exercise both v2 directions, live and detached delivery, opposite-family verification and v1 recovery. Inspect the results and receipts.
- [ ] Preserve upstream attribution and the 1.2.0 release history.

Run locally and record the current dist-tags before publication.

```bash
npm run check
npm run pack:check
npm view codex-claude-companion dist-tags --json --registry=https://registry.npmjs.org
npm view codex-claude-companion --registry=https://registry.npmjs.org
npm view codex-claude-companion@<version> version --registry=https://registry.npmjs.org
```

Expected before publishing a new version:

- `npm run check` passes.
- `npm run pack:check` shows only intended package files.
- `npm view codex-claude-companion` returns the currently published version.
- `npm view codex-claude-companion@<version>` returns `E404`, proving the immutable
  target version has not already been published.

In addition to the dry run, create and inspect a real tarball in a throwaway
directory. Install that tarball, then check both `codex-claude` and `codex-claude-review`.
Confirm the bridge broker runs and the packaged Codex delivery adapter imports.
Run `codex-claude bridge-doctor --json` from the packed install and confirm no
broker, worker or `ccb-*` tmux session remains after the smoke test.

## Publish

1. Confirm `package.json`, `package-lock.json`, and `.codex-plugin/plugin.json`
   versions match.
2. For stable `1.3.0`, confirm the workflow selects npm dist-tag `latest`.
   Prerelease versions select `next`. A stable publication does not move `next`
   automatically; verify both tags against their recorded pre-publish state.
3. Push a semver tag matching the package version exactly:

   ```bash
   VERSION="$(node -p "require('./package.json').version")"
   git tag "v${VERSION}"
   git push origin "v${VERSION}"
   ```

4. Watch the release workflow:

   ```bash
   gh run list --workflow release.yml --limit 1
   gh run watch <run-id>
   ```

If the tag-triggered run must be recovered manually, dispatch the workflow from
the tag itself and pass the same tag as the input:

```bash
gh workflow run release.yml --ref "v${VERSION}" -f release_tag="v${VERSION}"
```

Do not dispatch a release recovery from `main`. GitHub's OIDC identity records
the ref that triggered the workflow; checking out a different ref later does not
change that identity. The workflow rejects any dispatch whose triggering ref is
not the requested release tag.

## Post-Publish Smoke

Use a throwaway workspace:

```bash
tmpdir="$(mktemp -d)"
cd "$tmpdir"
npm install codex-claude-companion@<version> --registry=https://registry.npmjs.org
./node_modules/.bin/codex-claude --version
./node_modules/.bin/codex-claude --help
./node_modules/.bin/codex-claude doctor --json
./node_modules/.bin/codex-claude bridge-doctor --json
node --check node_modules/codex-claude-companion/scripts/bridge-broker.mjs
node --check node_modules/codex-claude-companion/plugins/codex/scripts/app-server-broker.mjs
```

For `1.3.0`, verify the version and dist-tags explicitly:

```bash
npm view codex-claude-companion version --registry=https://registry.npmjs.org
npm view codex-claude-companion dist-tags --json --registry=https://registry.npmjs.org
npm view codex-claude-companion@next version --registry=https://registry.npmjs.org
```

After stable publication, the default version and `latest` must be `1.3.0`.
Compare `next` with its recorded pre-publish value. It should be unchanged
unless the owner separately instructed a change.

Then verify the global install path:

```bash
npm install -g codex-claude-companion@<version> --registry=https://registry.npmjs.org
codex-claude --version
codex-claude doctor
```

## Rollback

npm package versions cannot be overwritten. If a bad version is published:

1. Deprecate the version with a clear message:

   ```bash
   npm deprecate codex-claude-companion@<bad-version> "Use <fixed-version>; this version has a release issue."
   ```

2. Publish a fixed patch version.
3. Edit the GitHub Release notes to point users to the fixed version.
