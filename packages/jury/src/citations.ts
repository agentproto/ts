import type { Criterion, QuoteCheck, SubjectPart } from "./types.js"

function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

/** The text a quotation must come from: the inline text parts of the subject. */
export function subjectText(parts: readonly SubjectPart[]): string {
  return parts
    .filter((p) => p.kind === "text")
    .map((p) => p.text ?? "")
    .join("\n")
}

export function quoteFound(quote: string, haystack: string): boolean {
  const q = normalize(quote)
  return q.length > 0 && normalize(haystack).includes(q)
}

/** Checks a ballot entry's evidence against the subject. */
export function checkEvidence(
  evidence: Criterion["evidence"],
  quotes: readonly string[],
  haystack: string
): QuoteCheck {
  if (evidence === "region") return "region"
  if (evidence === "none" && quotes.length === 0) return "none"
  if (quotes.length === 0) return "none"
  return quotes.every((q) => quoteFound(q, haystack)) ? "verified" : "not-found"
}

export function evidenceMark(check: QuoteCheck): string {
  switch (check) {
    case "verified":
      return "[quote verified]"
    case "not-found":
      return "[quote not found]"
    case "region":
      return "[region claimed]"
    default:
      return "[no evidence required]"
  }
}
