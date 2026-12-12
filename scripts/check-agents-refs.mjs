#!/usr/bin/env node
// Checks the code references cited in AGENTS.md and docs/contributing/agent-recipes.md.
//
// A reference is a backticked token that starts with a repo root (packages/,
// adapters/, scripts/, docs/, specs/, .github/), optionally followed by
// `#Symbol`. It fails when:
//   - the path does not exist;
//   - the token carries a line number (`path:12`, `path:12-30`): line numbers
//     rot on the next edit, cite a symbol instead;
//   - a `#Symbol` is not found in the file's text.
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOTS = ["packages/", "adapters/", "scripts/", "docs/", "specs/", ".github/"]
const DEFAULT_DOCS = ["AGENTS.md", "docs/contributing/agent-recipes.md"]

export function extractRefs(text) {
  const refs = []
  const re = /`([^`\n]+)`/g
  let m
  while ((m = re.exec(text))) {
    const token = m[1]
    if (!ROOTS.some((r) => token.startsWith(r))) continue
    const line = text.slice(0, m.index).split("\n").length
    const hash = token.indexOf("#")
    const path = hash === -1 ? token : token.slice(0, hash)
    const symbol = hash === -1 ? null : token.slice(hash + 1)
    refs.push({ token, path, symbol, line })
  }
  return refs
}

export function checkText(rawText, root, docName = "doc") {
  // The turbo-managed block is rewritten by turbo itself and cites its own docs.
  const text = rawText.replace(/<!-- BEGIN:turborepo-agent-rules -->[\s\S]*?<!-- END:turborepo-agent-rules -->/, (b) => b.replace(/[^\n]/g, " "))
  const errors = []
  for (const { token, path, symbol, line } of extractRefs(text)) {
    const where = `${docName}:${line}`
    if (/:\d+(-\d+)?(,\d+(-\d+)?)*$/.test(path)) {
      errors.push(`${where}: line-number reference \`${token}\`; cite a symbol (path#Symbol)`)
      continue
    }
    if (/[*{}<>]/.test(path) || path.endsWith("/")) continue // globs and directories
    const abs = join(root, path)
    if (!existsSync(abs)) {
      errors.push(`${where}: path not found \`${path}\``)
      continue
    }
    if (symbol && !readFileSync(abs, "utf8").includes(symbol)) {
      errors.push(`${where}: symbol \`${symbol}\` not found in ${path}`)
    }
  }
  return errors
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const docs = process.argv.slice(2)
  const errors = []
  for (const d of docs.length ? docs : DEFAULT_DOCS) {
    errors.push(...checkText(readFileSync(join(root, d), "utf8"), root, d))
  }
  if (errors.length) {
    console.error(errors.join("\n"))
    process.exit(1)
  }
  console.log("check-agents-refs: ok")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
