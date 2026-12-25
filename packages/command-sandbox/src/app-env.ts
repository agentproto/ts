/**
 * What a process running for an app gets of the host's environment.
 *
 * The host is usually started from the user's shell, so its environment holds
 * their API keys and their SSH agent. An app's process gets a closed list of
 * names instead: what a program needs to run and to reach the network. Anything
 * else it needs is set by whoever starts it, on top of this. A name missing
 * from the list is not a bug to fix by adding the user's secret here.
 */

const POSIX = ["HOME", "LANG", "LANGUAGE", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "TZ", "USER", "__CF_USER_TEXT_ENCODING"]

const OUTPUT = ["COLORTERM", "FORCE_COLOR", "NO_COLOR"]

const NETWORK = [
  "ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "NODE_USE_SYSTEM_CA",
  "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "SSL_CERT_DIR", "SSL_CERT_FILE",
]

const WINDOWS = [
  "ALLUSERSPROFILE", "APPDATA", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "COMPUTERNAME", "COMSPEC",
  "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "OS", "PATHEXT", "PROCESSOR_ARCHITECTURE", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PUBLIC", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERDOMAIN", "USERNAME",
  "USERPROFILE", "WINDIR",
]

/** Where the host keeps its files: a path. */
const HOST = ["AGENTPROTO_HOME"]

const ALLOWED: ReadonlySet<string> = new Set([...POSIX, ...OUTPUT, ...NETWORK, ...HOST])
const ALLOWED_ON_WINDOWS: ReadonlySet<string> = new Set([...ALLOWED, ...WINDOWS])
/** Tools read the proxy variables in both cases. */
const LOWERCASE: ReadonlySet<string> = new Set(["all_proxy", "http_proxy", "https_proxy", "no_proxy"])

function isAllowed(name: string, platform: NodeJS.Platform): boolean {
  if (/^LC_[A-Z]+$/.test(name) || LOWERCASE.has(name)) return true
  // Windows names have no case: `Path`, `SystemRoot`.
  return platform === "win32" ? ALLOWED_ON_WINDOWS.has(name.toUpperCase()) : ALLOWED.has(name)
}

/** The part of `env` an app's process gets, plus the names in `keep`. */
export function appProcessEnv(
  env: Readonly<Record<string, string | undefined>>,
  opts: { keep?: Iterable<string>; platform?: NodeJS.Platform } = {},
): Record<string, string> {
  const keep = new Set(opts.keep ?? [])
  const platform = opts.platform ?? process.platform
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (keep.has(name) || isAllowed(name, platform))) out[name] = value
  }
  return out
}
