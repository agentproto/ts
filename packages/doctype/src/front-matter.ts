/**
 * Parse front matter as YAML only.
 *
 * The single reader and writer of Markdown front matter for the workspace.
 * It wraps `gray-matter` but accepts a YAML header (`---` or `---yaml`) and
 * nothing else: a header that names another language is refused with an error,
 * and the `js` / `javascript` engines are replaced by a function that throws,
 * so no input can reach them. A file with no header reads as before: empty
 * `data`, the whole text as `content`.
 *
 * Options are always passed to `gray-matter`, so its per-input parse cache is
 * never used: every call returns a fresh `data` object.
 */

import matter from "gray-matter"

/** What the reader returns: the `gray-matter` file (`data`, `content`, `matter`, `isEmpty`, `orig`). */
export type FrontMatterFile = matter.GrayMatterFile<string>

/** Thrown for a header that is not YAML. */
export class FrontMatterLanguageError extends Error {
  constructor(language: string) {
    super(`front matter must be YAML; the header names "${language}"`)
    this.name = "FrontMatterLanguageError"
  }
}

function refuseEngine(): never {
  throw new FrontMatterLanguageError("js")
}

/** Passed on every call: the two script engines cannot run, whatever the header says. */
const OPTIONS = { engines: { js: refuseEngine, javascript: refuseEngine } } as const

const YAML_LANGUAGE = /^ya?ml$/i

/** The language a header names after its opening `---`, or "" for plain YAML or no header. */
function headerLanguage(text: string): string {
  // gray-matter drops a leading byte order mark before it looks for the header.
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (!body.startsWith("---") || body.charAt(3) === "-") return ""
  return matter.language(body).name
}

/** Read the front matter of `text` as YAML. Throws `FrontMatterLanguageError` for any other language. */
export function readFrontMatter(text: string): FrontMatterFile {
  const language = headerLanguage(text)
  if (language !== "" && !YAML_LANGUAGE.test(language)) throw new FrontMatterLanguageError(language)
  return matter(text, OPTIONS)
}

/**
 * `body` under a YAML header made of `data`. The body is written as given and
 * never read as front matter, so a body that itself starts with a header is
 * kept as text.
 */
export function writeFrontMatter(body: string, data: Record<string, unknown>): string {
  return matter.stringify({ content: body }, data, OPTIONS)
}

/** Parse a whole YAML document (not front matter), with the same YAML engine. */
export function parseYamlDocument(text: string): unknown {
  const engines: unknown = Reflect.get(matter, "engines")
  const yaml: unknown = typeof engines === "object" && engines !== null ? Reflect.get(engines, "yaml") : undefined
  const parse: unknown = typeof yaml === "object" && yaml !== null ? Reflect.get(yaml, "parse") : undefined
  if (typeof parse !== "function") throw new Error("front matter: the YAML engine is not available")
  return parse.call(yaml, text)
}
