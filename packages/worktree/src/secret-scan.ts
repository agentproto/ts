/**
 * Conservative secret detector for work a maintenance run is about to commit
 * or push with nobody watching. It favours false positives: a hit never
 * deletes or rewrites anything, it hands the item to a human. Findings name
 * the rule and the place, never the matched value.
 */
import { basename } from "node:path"

export interface SecretFinding {
  rule: string
  /** File path, when the scan knows it. */
  path?: string
}

const TEMPLATE_ENV = /\.(example|sample|template|dist|defaults?)$/i
const SECRET_NAMES: ReadonlyArray<readonly [string, RegExp]> = [
  ["env-file", /^\.env(\..+)?$|^\.envrc$|\.env(\.local)?$|\.env(\..*)?\.bak/i],
  ["key-file", /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i],
  ["ssh-key", /^id_(rsa|dsa|ecdsa|ed25519)$/i],
  ["credentials-file", /^(credentials?|secrets?|service[-_]?account.*|client_secret.*|\.netrc|\.npmrc|\.pgpass|\.htpasswd)(\.(json|ya?ml|toml|ini|txt))?$/i],
]

const SECRET_CONTENT: ReadonlyArray<readonly [string, RegExp]> = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY/],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ["slack-token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["provider-key", /\b(?:sk|rk|pk)[-_](?:live|test|ant|proj|or)[-_][A-Za-z0-9_-]{16,}|\bsk-[A-Za-z0-9]{32,}/],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["url-credentials", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`<>{}$]+:[^\s:/@'"`<>{}$]{6,}@/i],
  [
    "assigned-secret",
    /(?:secret|token|passw(?:or)?d|api[-_]?key|access[-_]?key|private[-_]?key)["']?\s*[:=]\s*["']?(?=[A-Za-z0-9+/_=-]*\d)(?=[A-Za-z0-9+/_=-]*[A-Za-z])[A-Za-z0-9+/_=-]{20,}/i,
  ],
]

/** Does this path name a file that usually holds secrets? Templates (`.env.example`) do not count. */
export function secretPathFinding(path: string): SecretFinding | null {
  const name = basename(path)
  if (TEMPLATE_ENV.test(name)) return null
  const hit = SECRET_NAMES.find(([, re]) => re.test(name))
  return hit ? { rule: hit[0], path } : null
}

/** The first secret-looking value in `text`, or null. */
export function secretTextFinding(text: string, path?: string): SecretFinding | null {
  const hit = SECRET_CONTENT.find(([, re]) => re.test(text))
  return hit ? { rule: hit[0], ...(path !== undefined ? { path } : {}) } : null
}

/** Scan only the added lines of a unified (or combined) diff, tracking the file each belongs to. */
export function secretDiffFinding(diff: string): SecretFinding | null {
  let path: string | undefined
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --")) {
      inHunk = false
      path = undefined
      continue
    }
    if (!inHunk && line.startsWith("+++ ")) {
      path = line.slice(4).replace(/^b\//, "")
      continue
    }
    if (line.startsWith("@@")) {
      inHunk = true
      continue
    }
    if (!inHunk || !/^ ?\+/.test(line)) continue
    const hit = secretTextFinding(line, path)
    if (hit) return hit
  }
  return null
}

export function describeSecretFinding(f: SecretFinding): string {
  return `possible secret (${f.rule})${f.path ? ` in ${f.path}` : ""}`
}
