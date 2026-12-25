/**
 * Bundle owners: which PUBLIC packages ship the code of each PRIVATE workspace
 * package.
 *
 * A private package is never published on its own. Its code reaches users only
 * when a public package bundles it (tsup `noExternal`, the way
 * `@agentproto/cli` bundles `@agentproto/runtime`). So a change to a private
 * package is released by bumping its bundle owners, and every changeset gate
 * (coverage, presence, push gate, auto-changeset, catalog-sync writer) has to
 * ask "which public packages carry this?" instead of skipping private packages
 * the way it did while almost every package was public.
 *
 * The graph rule, from each public package P:
 *   - P's own `dependencies`, `optionalDependencies`, `peerDependencies` AND
 *     `devDependencies` are candidates: a published package can only bundle a
 *     private one through `devDependencies` (a private name in `dependencies`
 *     would publish an uninstallable range, which check-public-deps rejects),
 *     so devDependencies are where bundled code is declared;
 *   - the walk goes through private packages only, following their runtime
 *     edges (`dependencies`, `optionalDependencies`, `peerDependencies`; a
 *     private package's devDependencies are its own test tooling, not code it
 *     ships);
 *   - for the question "who owns this PRIVATE package" it stops at a public
 *     package: that package's own release carries the private code below it. `updateInternalDependencies` does NOT help
 *     here: it only follows `dependencies`, `peerDependencies` and
 *     `optionalDependencies`, never `devDependencies`. A public package that
 *     bundles another public package (the SDK) is a different question, handled at version time by
 *     `scripts/lib/bundled-release.mjs`, which keeps walking through the public
 *     packages a bundler inlines.
 * `@agentproto/tooling` (build config only) is never an edge.
 *
 * This over-approximates for P's test-only devDependencies on a private
 * package: such a change asks for one extra bump. That trade is deliberate: a
 * missed bump strands a fix (the #470 `@agentproto/auth` incident), an extra
 * one costs a patch release.
 *
 * Pure: takes the parsed package.json list, never reads disk.
 */

/** Build-only packages that never carry runtime code into a bundle. */
export const NON_BUNDLED = new Set(['@agentproto/tooling'])

const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']

function names(pkg, fields) {
  const out = []
  for (const f of fields) for (const n of Object.keys(pkg?.[f] ?? {})) out.push(n)
  return out
}

/**
 * `Map<privateName, string[]>`: each private workspace package reached from at
 * least one public package, with its owners sorted. Private packages no public
 * package reaches are absent (nothing publishes them).
 *
 * @param {Array<{ name?: string, private?: boolean, dependencies?: object,
 *   optionalDependencies?: object, peerDependencies?: object,
 *   devDependencies?: object }>} pkgs every workspace package.json
 */
export function computeBundleOwners(pkgs) {
  const byName = new Map()
  for (const pkg of pkgs) if (pkg?.name) byName.set(pkg.name, pkg)
  const isPrivate = (n) => byName.get(n)?.private === true
  const owners = new Map()

  for (const root of byName.values()) {
    if (root.private === true) continue
    const seen = new Set()
    const stack = names(root, [...RUNTIME_FIELDS, 'devDependencies'])
    while (stack.length) {
      const n = stack.pop()
      if (seen.has(n) || NON_BUNDLED.has(n) || !byName.has(n) || !isPrivate(n)) continue
      seen.add(n)
      if (!owners.has(n)) owners.set(n, new Set())
      owners.get(n).add(root.name)
      stack.push(...names(byName.get(n), RUNTIME_FIELDS))
    }
  }

  return new Map([...owners].map(([n, set]) => [n, [...set].sort()]))
}

/**
 * Public packages that list a private workspace package as something npm
 * installs (`dependencies`, `optionalDependencies`, `peerDependencies`).
 * Publishing such a package ships a range nobody can install. Returns
 * `[{ name, field, dep }]`, empty when the workspace is clean.
 */
export function publicDependsOnPrivate(pkgs) {
  const priv = new Set(pkgs.filter((p) => p?.name && p.private === true).map((p) => p.name))
  const out = []
  for (const pkg of pkgs) {
    if (!pkg?.name || pkg.private === true) continue
    for (const field of RUNTIME_FIELDS) {
      for (const dep of Object.keys(pkg[field] ?? {})) if (priv.has(dep)) out.push({ name: pkg.name, field, dep })
    }
  }
  return out
}
