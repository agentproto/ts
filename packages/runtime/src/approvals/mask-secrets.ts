/**
 * Hides the spans of a text that look like a credential, whatever name the text was given. One place, used wherever a person reads text a caller wrote:
 * the declared card of a workflow step, the command a rule read.
 */
import { REDACTED } from "./masked-preview.js"

/** What a token-shaped text looks like, whatever name it was given. The card hides these spans, in the card and in the preview. */
const SECRET_SHAPES: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:api[-_ ]?key|token|secret|passw(?:or)?d|credential)s?\s*[:=]\s*\S{6,}/gi,
]
export const maskSecrets = (text: string): string => SECRET_SHAPES.reduce((t, re) => t.replace(re, REDACTED), text)
