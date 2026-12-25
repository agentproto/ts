# Release process

## How releases work

This repo uses [Changesets](https://github.com/changesets/changesets) for
automated versioning and npm publishing.

### Automated flow (CI)

1. **Feature branch** — develop and test your changes.
2. **Add a changeset** before opening a PR:
   ```bash
   pnpm changeset
   # pick affected packages, bump type (patch/minor/major), write a description
   ```
   This creates a `.changeset/<random-slug>.md` file. Commit it with your code.
3. **Open a PR** — CI validates the changeset is present.
4. **Merge to `main`** — `release.yml` runs and does one of two things:
   - **Pending changesets exist** → opens/updates a "Version Packages" PR that
     bumps all affected package versions and updates CHANGELOGs.
   - **No pending changesets** (i.e. the "Version Packages" PR was just merged)
     → publishes every changed package to npm and creates GitHub releases.

## Private packages

Only a few packages are published (the CLI, the harnesses, the skill packs and
the SDK); the others are `"private": true` and bundled into them.
`.changeset/config.json` sets `privatePackages: { version: false, tag: false }`,
so a changeset must never name a private package: changesets would throw
"Found mixed changeset" next to a public one. Name the public packages that
bundle it instead. `scripts/check-changesets.mjs` reports a private name, and
`--fix` rewrites it to those bundle owners (`scripts/lib/bundle-owners.mjs`).
The coverage gates (`check-changeset-coverage.mjs`, `list-published-changes.mjs`,
the pre-push gate, `pnpm changeset:ai`) already ask for the owners when a
private package's `src/` or `package.json` changes.

### Public packages that bundle public packages

The SDK (and any package whose tsup `noExternal` names other public packages)
inlines them but lists them in `devDependencies`, which changesets does not
follow. So at version time `scripts/version-packages.mjs` adds
`.changeset/bundled-release-propagation.md` (`scripts/lib/bundled-release.mjs`):
every bundler of a package a pending changeset bumps, directly or through the
packages it inlines in turn (an over-approximation that may cost one extra
patch), gets a patch, or a minor when a bundled package gets a major. A bundler
that already has a changeset is only raised, never lowered. The file is merged
on a second run, never overwritten.
`create-agentproto-app` gets a patch when the SDK gets a minor or a major, as it
bakes `^<sdk version>` into its template. Only real bundling counts: a package
listed in `devDependencies` for its tests does not. Nothing to do in a PR; a
second run adds nothing.

New packages start private (`scripts/scaffold-aip.mjs`). Publishing a new name
is a deliberate step: the Release job flags names npm has never seen
(`list-unpublished-packages.mjs --new-names`), and the first version may have
to be staged and approved on npmjs.com.

## npm-side steps (maintainer, 2FA)

Two scripts prepare the npm actions CI cannot or must not do. Both are dry runs
unless given `--apply`, and both take `--otp <code>`:

- `node scripts/npm-trust-setup.mjs`: configures trusted publishing (OIDC) for
  every public package the Release workflow publishes, `create-agentproto-app`
  included (`npm trust github <pkg> --repo agentproto/ts --file release.yml
  --env npm-publish --allow-publish --allow-stage-publish`). Names not on npm
  yet are skipped until their first version exists, packages already trusted
  are skipped. It also warns about a `repository` field that an OIDC publish
  would reject. A new trusted publisher expires if no publish uses it within 2
  days: apply it right before a release that publishes those packages.
- `node scripts/npm-lock-tokens.mjs`: once a package publishes through trusted
  publishing, sets "Require two-factor authentication and disallow tokens"
  (`npm access set mfa=publish`) so no npm token can publish it. It only locks
  packages whose latest version was published through trusted publishing;
  `--unlock` rolls back.
- `node scripts/npm-deprecate-internal.mjs`: deprecates (never unpublishes)
  the packages that went private, and the `@agentproto/adapter-<slug>` names
  whose harness is now `@agentproto/harness-<slug>`. A second run only does
  what is left. `--skip` keeps out packages an outside consumer still installs.

## Secrets required

| Secret | Where | Notes |
|---|---|---|
| `NPM_TOKEN` | GitHub repo → Settings → Secrets | Granular access token for the `@agentproto` npm org. See note below on auth options. |
| `GITHUB_TOKEN` | Automatic | Provided by GitHub Actions; needs `contents: write` + `pull-requests: write` (set in `release.yml`). |

### NPM auth options (pick one)

**A. OIDC Trusted Publishing** — zero secrets, best security. Requires `id-token: write` permission in
`release.yml` and manually configuring a "Trusted Publisher" on npm.com for each published package
(Package settings → Access → Trusted Publishers → add the GitHub repo + workflow name). Not practical
with 50+ packages unless you script the npm API.

**B. Granular access token with "Bypass 2FA"** — what `release.yml` uses by default. "Bypass 2FA" is
npm's official CI publishing feature (not a security bypass): it lets a token perform write operations
without an OTP code, which is required for any unattended publish job. Create the token at
[npmjs.com/settings/agentiknet/tokens](https://www.npmjs.com/settings/agentiknet/tokens): choose
"Granular Access Token" → select the `@agentproto` packages → check "Bypass 2FA" → expiry ≤ 1 year.

If you later move to OIDC, remove `NODE_AUTH_TOKEN` from `release.yml` and add
`id-token: write` to the `permissions` block — provenance attestation is automatic.

## Bump type guide

| Bump | When |
|---|---|
| `patch` | Bug fix, docs, internal refactor — no API change. |
| `minor` | New export, new field, new optional method — backward-compatible. |
| `major` | Breaking change: removed export, changed signature, renamed type. |

During `0.x.y-alpha` pre-release, `minor` is appropriate for most new features.

## Adding a new package

1. Create the package under `packages/<name>/` with standard `package.json` + `tsup.config.ts`.
2. Add a changeset for its first release. The automated changeset flow publishes it like any
   other package.
