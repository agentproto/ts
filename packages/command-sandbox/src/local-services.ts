/** Which settings send a program to an address of this machine. With `SandboxZones.localPorts` such an address does not answer it. */

/** `url` names this machine. */
export function isOnThisMachine(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
  return host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(host) || host === "0.0.0.0" || host === "::" || host === "::1" || host.startsWith("::ffff:7f")
}

const urlOf = (value: string): URL | undefined => {
  try { return new URL(value) } catch { return undefined }
}

/** Values often written without a scheme (`127.0.0.1:8080`): a proxy, and the local model server. */
const PROXY_OR_HOST = /^(?!NO_PROXY$).*_PROXY$|^OLLAMA_HOST$/i
/** The one of them that may also be written without a port, or with a port alone. */
const MODEL_HOST = /^OLLAMA_HOST$/i
const MODEL_ADDRESS = /_(?:BASE_?URL|API_BASE|API_URL|API_HOST)$|^(?!OTEL_).*_ENDPOINT$/i

/**
 * The names, never a value, of the variables in `env` that give a proxy or the address of a model on this machine. Other variables
 * are left alone: a local address in one of them does not keep an agent from working.
 */
export function localServiceSettings(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(env).filter(([name, value]) => {
    if (!value) return false
    const bare = PROXY_OR_HOST.test(name)
    if (!bare && !MODEL_ADDRESS.test(name)) return false
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    if (MODEL_HOST.test(name) && /^:\d+\/?$/.test(value)) return true
    if (!hasScheme && !MODEL_HOST.test(name) && !(bare && /:\d+\/?$/.test(value))) return false
    // Read as http: `URL` leaves the host of an unknown scheme as it is written.
    const url = urlOf(`http://${value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")}`)
    return url !== undefined && isOnThisMachine(url)
  }).map(([name]) => name)
}
