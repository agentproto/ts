/**
 * `agent_start.secrets.envTemplate`: a dotenv template whose values may hold
 * `$$SECRET[NAME]$$` (or `$$SECRET[NAME.part]$$`) references.
 *
 * The template holds no value. The daemon parses it, asks the broker's agent lane
 * for the session's FAKE token behind each reference, and renders the variables the
 * agent receives. The semantics mirror the broker CLI's `run --env-template`:
 * dotenv syntax, one error per problem naming a line and a key, never a reference
 * (it may be a pasted value) and never a value.
 */

/** Template size ceiling, in bytes (same as the broker's own). */
export const MAX_ENV_TEMPLATE_BYTES = 256 * 1024
/** Distinct references ceiling (same as the broker's own). */
export const MAX_ENV_TEMPLATE_REFS = 256

const REF_OPEN = "$$SECRET["
const REF_CLOSE = "]$$"

/** A template problem. The message carries a line number and a variable name only. */
export class EnvTemplateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EnvTemplateError"
  }
}

interface Segment {
  text: string
  ref: boolean
}

export interface EnvTemplateEntry {
  key: string
  line: number
  segments: Segment[]
}

export interface ParsedEnvTemplate {
  entries: EnvTemplateEntry[]
  /** Distinct references, sorted. This is what is sent to the broker. */
  refs: string[]
}

const RESERVED_KEYS = new Set([
  "PATH", "HOME", "ENV", "IFS", "TMPDIR", "USER", "SHELL", "PWD", "OLDPWD", "CDPATH", "PS4", "PROMPT_COMMAND",
  "EDITOR", "VISUAL", "PAGER", "BASH_ENV", "ZDOTDIR", "CLASSPATH", "LD_PRELOAD", "NODE_OPTIONS", "NODE_PATH",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PYTHONUSERBASE", "PERL5OPT", "PERL5LIB", "PERLLIB", "RUBYOPT",
  "RUBYLIB", "GOFLAGS", "GOROOT", "GOPROXY", "RUSTC_WRAPPER", "LESSOPEN", "KUBECONFIG", "DOCKER_HOST",
  "SSH_AUTH_SOCK", "SSH_ASKPASS", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "DENO_CERT", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy",
])
const RESERVED_PREFIXES = [
  "LD_", "DYLD_", "BASH_FUNC_", "GIT_", "SSL_", "NODE_EXTRA_", "NODE_TLS_", "JAVA_TOOL_", "_JAVA_", "CONSIGNE_",
  "NPM_CONFIG_", "XDG_",
]

/** A key that would change how the child loads code or reaches the network. */
export function isReservedTemplateKey(key: string): boolean {
  if (RESERVED_KEYS.has(key)) return true
  if (RESERVED_PREFIXES.some(p => key.startsWith(p))) return true
  return key.toUpperCase().endsWith("_PROXY")
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

/** `NAME` or `NAME.part`: syntax only, never existence. */
function validRef(ref: string): boolean {
  if (ref === "" || ref.length > 160 || ref.startsWith("/") || ref.endsWith("/") || ref.includes("//")) return false
  return /^[A-Za-z0-9_\-.@+/]+$/.test(ref)
}

/** Accepts what follows a closing quote only if it is blank or a ` #` comment. */
function onlyComment(rest: string): void {
  const r = rest.trim()
  if (r === "" || (r.startsWith("#") && (rest[0] === " " || rest[0] === "\t"))) return
  throw new Error("unexpected text after the closing quote")
}

/** Unquotes a value. Double quotes understand \n \t \r \" \\ \$; single quotes are literal. */
function dotenvValue(v: string): string {
  if (v === "") return ""
  if (v[0] === "'") {
    const end = v.indexOf("'", 1)
    if (end < 0) throw new Error("unterminated quote")
    onlyComment(v.slice(end + 1))
    return v.slice(1, end)
  }
  if (v[0] === '"') {
    let out = ""
    for (let i = 1; i < v.length; i++) {
      const c = v[i]!
      if (c === '"') {
        onlyComment(v.slice(i + 1))
        return out
      }
      if (c === "\\" && i + 1 < v.length) {
        i++
        const n = v[i]!
        if (n === "n") out += "\n"
        else if (n === "t") out += "\t"
        else if (n === "r") out += "\r"
        else if (n === '"' || n === "\\" || n === "$") out += n
        else out += "\\" + n
      } else out += c
    }
    throw new Error("unterminated quote")
  }
  const i = v.indexOf(" #")
  return (i >= 0 ? v.slice(0, i) : v).trim()
}

/** Every `$$SECRET[` must open a well-formed reference; there is no escape for the marker. */
function splitRefs(v: string): Segment[] {
  const segs: Segment[] = []
  let rest = v
  for (;;) {
    const i = rest.indexOf(REF_OPEN)
    if (i < 0) {
      if (rest !== "") segs.push({ text: rest, ref: false })
      return segs
    }
    if (i > 0) segs.push({ text: rest.slice(0, i), ref: false })
    const after = rest.slice(i + REF_OPEN.length)
    const j = after.indexOf(REF_CLOSE)
    if (j < 0) throw new Error("malformed secret reference (missing ]$$)")
    const ref = after.slice(0, j)
    if (!validRef(ref)) throw new Error("malformed secret reference (never echoed: it may be a pasted value)")
    segs.push({ text: ref, ref: true })
    rest = after.slice(j + REF_CLOSE.length)
  }
}

/**
 * Parses a template. Throws `EnvTemplateError` (line and variable name only) on a
 * malformed line, a duplicate or reserved key, a malformed reference, a template over
 * the size ceiling or one with too many distinct references.
 */
export function parseEnvTemplate(text: string): ParsedEnvTemplate {
  if (Buffer.byteLength(text, "utf8") > MAX_ENV_TEMPLATE_BYTES) {
    throw new EnvTemplateError(`envTemplate: larger than ${MAX_ENV_TEMPLATE_BYTES} bytes`)
  }
  const entries: EnvTemplateEntry[] = []
  const seen = new Map<string, number>()
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1
    let line = lines[i]!.replace(/\r+$/, "").trim()
    if (line === "" || line.startsWith("#")) continue
    if (line.startsWith("export ")) line = line.slice("export ".length).trim()
    const eq = line.indexOf("=")
    const key = eq < 0 ? "" : line.slice(0, eq).trim()
    if (eq < 0 || !ENV_KEY.test(key)) throw new EnvTemplateError(`envTemplate line ${n}: expected KEY=VALUE`)
    const first = seen.get(key)
    if (first !== undefined) throw new EnvTemplateError(`envTemplate line ${n}: ${key} already defined on line ${first}`)
    seen.set(key, n)
    if (isReservedTemplateKey(key)) {
      throw new EnvTemplateError(`envTemplate line ${n}: variable ${key} is reserved (loader, interpreter, path, proxy or certificate setting)`)
    }
    try {
      entries.push({ key, line: n, segments: splitRefs(dotenvValue(line.slice(eq + 1).trim())) })
    } catch (err) {
      throw new EnvTemplateError(`envTemplate line ${n} (${key}): ${err instanceof Error ? err.message : "invalid value"}`)
    }
  }
  const refs = [...new Set(entries.flatMap(e => e.segments.filter(s => s.ref).map(s => s.text)))].sort()
  if (refs.length > MAX_ENV_TEMPLATE_REFS) {
    throw new EnvTemplateError(`envTemplate: more than ${MAX_ENV_TEMPLATE_REFS} distinct references`)
  }
  return { entries, refs }
}

/** A fake token used as an environment value: printable ASCII without spaces, bounded. */
export function isValidFakeToken(t: unknown): t is string {
  return typeof t === "string" && t.length > 0 && t.length <= 512 && /^[\x21-\x7e]+$/.test(t)
}

/** Renders the variables with each reference replaced by its fake token; a missing token is an error naming the line. */
export function renderEnvTemplate(t: ParsedEnvTemplate, tokens: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of t.entries) {
    let value = ""
    for (const s of e.segments) {
      if (!s.ref) {
        value += s.text
        continue
      }
      const tok = Object.prototype.hasOwnProperty.call(tokens, s.text) ? tokens[s.text] : undefined
      if (!isValidFakeToken(tok)) {
        throw new EnvTemplateError(`envTemplate line ${e.line} (${e.key}): reference unknown or outside the session scope`)
      }
      value += tok
    }
    out[e.key] = value
  }
  return out
}
