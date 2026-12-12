// npm registry URL helpers shared by the release and maintainer scripts.

/** The registry base URL: NPM_CONFIG_REGISTRY when set, else the public one. No trailing slash. */
export function registryBase(env = process.env) {
  return env.NPM_CONFIG_REGISTRY?.replace(/\/$/, '') || 'https://registry.npmjs.org'
}

/** A package name made safe as one URL path segment (`@scope/x` -> `@scope%2fx`). */
export function escapeName(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : name
}

/** `<registry>/<name>[/<suffix>]`. */
export function packageUrl(name, suffix = '', env = process.env) {
  return `${registryBase(env)}/${escapeName(name)}${suffix ? `/${suffix}` : ''}`
}
