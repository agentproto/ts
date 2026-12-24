import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { APP_ROUTES } from "../apps/isolated/routes.js"

const src = join(dirname(fileURLToPath(import.meta.url)), "..")
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap(n => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? (n === "__tests__" ? [] : walk(p)) : p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : []
  })

/** The route patterns that name an app, as the server's sources write them: parameters are written `*`. */
function scan(): Map<string, Set<string>> {
  const files = [...walk(join(src, "http")), ...readdirSync(join(src, "messaging")).filter(n => /^a2a-.*-http\.ts$/.test(n)).map(n => join(src, "messaging", n)), join(src, "devices/access-http.ts"), join(src, "approvals/app-calls/proof.ts")]
  const found = new Map<string, Set<string>>()
  const pat = /(?:["'`]|\^|\\\/)(\\?\/(?:apps|a2a\\?\/apps|scopes|workflows|cron|routines|routine-defs|activities|approvals|policies)(?:\\?\/[^"'`\s;]*)?)/g
  for (const file of files) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const t = line.trim()
      if (/^(\/\/|\*|\/\*|import|export \* from)/.test(t) || t.includes(' from "')) continue
      for (const m of line.matchAll(pat)) {
        let r = m[1]!.replaceAll("\\/", "/")
        r = r.replace(/\(\.\+\??\)|\(\[\^\/\]\+\)|\$\{[^}]*\}|<[^>]*>|:[A-Za-z]+/g, "*")
        r = r.split(/[$)\s,]/)[0]!
        if (r.endsWith(".js")) continue
        const set = found.get(r) ?? new Set<string>()
        set.add(relative(src, file))
        found.set(r, set)
      }
    }
  }
  return found
}

describe("every HTTP route that names an app is classified", () => {
  it("the sources hold no route pattern that apps/isolated/routes.ts does not know, and it names none that is gone", () => {
    const found = scan()
    const unknown = [...found.keys()].filter(k => !(k in APP_ROUTES)).map(k => `${k}  (${[...found.get(k)!].join(", ")})`)
    expect(unknown, "classify these in apps/isolated/routes.ts: edge, reach, or public with the reason").toEqual([])
    expect(Object.keys(APP_ROUTES).filter(k => !found.has(k)), "a classified pattern the sources no longer hold").toEqual([])
    for (const [k, v] of Object.entries(APP_ROUTES)) expect(v.note.length, k).toBeGreaterThan(10)
  })
})
