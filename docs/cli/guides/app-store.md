# App Store

The App Store is an installable first-party app, not a daemon builtin:
`@agentproto/app-store`. `/store` redirects to its standalone UI at
`/apps/@agentproto/app-store/ui` once it is installed. When it is absent the
daemon serves a small install-required page (HTTP 404) and never installs,
re-points or resurrects the retired builtin store.

```bash
agentproto app install <app-store-dir>   # or install it from the catalog
agentproto serve                          # then open http://127.0.0.1:<port>/store
```

## What the shelf shows

- **Installed**: version, install source (local, git or `.agentapp`), and an
  `Update available` badge when `app_updates` reports one. Actions: **Open**
  (when the app has a UI), **Update** (`app_resync`), **Uninstall**
  (`app_uninstall`, with a confirmation).
- **Featured** and **Available**: uninstalled catalog entries grouped by
  category, with tier / placement / requires chips and an **Install** button
  that pins the entry's own sha (`sha256` for a bundle, `sha` for git).
- **Search and categories**: a search box (name, app id, description,
  publisher) and category chips filter every section. State lives in the URL
  as `?q=` and `?cat=`.
- **Icons**: cards show the catalog entry's `icon`, falling back to an
  initial-letter tile when the image is missing or blocked.
- **Install from URL**: paste a `.agentapp` URL or a git repo URL; git
  entries take an optional ref and subdir.
- **Sources**: warnings from unreachable catalog sources and offline state.
- **Builtin panels**: the daemon's own panels, collapsed.

## App detail view

Click a card's title or icon to open `?app=<appId>` (with a "Back to store"
link). It shows the icon, publisher, version and update badge, license, tier,
size, origin and catalog, requires, the pinned source, the install and data
dirs (with a warning when one is missing), the app's agents and workflows, and
its last 10 runs. Install (with the same confirmation below), Update,
Uninstall and Open are available from there. A Copy block gives the equivalent
CLI commands and the exact `app_install` MCP arguments (builtin panels show
their MCP tool id / resource URI instead).

## Install confirmation

Installing from the panel is always an explicit two-step confirmation: the
first call answers a preview (URL, the pinned sha, and whether a build
command would run) and installs nothing; the install only happens once you
confirm in the dialog. Direct MCP and CLI calls keep the single-call
behaviour; the confirmation applies only to installs driven from an app UI.

## Deep link

The App Store opens an app's detail view with `?app=<appId>`. Older links use
the retired builtin store's `?install=<appId>` form; the daemon's `/store`
(and the retired `/apps/@agentproto/store/ui/...` paths) translate it:
`install=<appId>` becomes `app=<appId>&view=detail`. An explicit `app=` wins
when both are present.

Related pages: [distribute an app](distribute-an-app.md),
[app verb reference](../verbs/app.md).
