# @agentproto/app-shell

## 0.3.0

### Minor Changes

- 9c0cc4e: Add `renderTabbar` and the phone bottom tab bar, the list/detail pair (`.as-detail-nav`, `.as-workbench`), greyed loading rows and the action banner to the shell stylesheet.

## 0.2.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.2.0

### Minor Changes

- 72a870c: New package: a public, framework-free shell for agent apps. It ships the `tokens.css` and `components.css` stylesheets, `KITS`/`applyKit`/`initialKit` (the storage key is explicit, no default), and `renderShell`/`renderTopbar` markup helpers. `brand` and `logo` are required and every user-facing label is a parameter with a neutral default. The two built-in kits are exposed as `paper` and `graphite`. Plain ESM and CSS, no runtime dependency.
