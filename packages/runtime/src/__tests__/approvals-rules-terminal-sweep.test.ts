/**
 * Who can decide by the terminal channel is a short list, and it is held here: a new caller of `decideByChannel`, or a new place that builds the terminal mark,
 * is a change this test makes someone look at. It reads the source, not the behaviour; the behaviour is in `approvals-rules-terminal.test.ts`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..")

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) { if (name !== "__tests__" && name !== "node_modules") sources(path, out) }
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(path)
  }
  return out
}
const filesWith = (needle: string): string[] => sources(SRC).filter(p => readFileSync(p, "utf8").includes(needle)).map(p => relative(SRC, p).split("\\").join("/")).sort()

describe("who can decide by the terminal", () => {
  it("only the confirmation route builds the mark (and the module that defines it)", () => {
    expect(filesWith("mintTerminalMark")).toEqual(["approvals/rules-change/confirm-route.ts", "approvals/rules-change/terminal-mark.ts"])
  })

  it("the mark is not exported by the barrels", () => {
    for (const barrel of ["approvals/index.ts", "approvals/rules-change/index.ts", "approvals/rules/index.ts", "index.ts"]) {
      expect(readFileSync(join(SRC, barrel), "utf8"), barrel).not.toMatch(/terminal-mark/)
    }
  })

  it("the callers of `decideByChannel` are the ones known: each names its own channel, none takes one from a request", () => {
    expect(filesWith("decideByChannel(")).toEqual(["approvals/card-tool.ts", "approvals/engine.ts", "approvals/http.ts", "approvals/rules-change/confirm-route.ts", "reach/answer.ts"])
    // The HTTP twin that takes a channel from its path refuses the terminal before it reads a secret, a body or a surface.
    const http = readFileSync(join(SRC, "approvals/http.ts"), "utf8")
    expect(http.indexOf("channel === OPERATOR_TERMINAL_CHANNEL")).toBeGreaterThan(-1)
    expect(http.indexOf("channel === OPERATOR_TERMINAL_CHANNEL")).toBeLessThan(http.indexOf("const surface = (auth.adapterSurfaces"))
  })

  it("the channel name is written out in one declaration and one comment (the glue, the mark); everything else uses the constant, and no configuration, rule or route table names it", () => {
    expect(filesWith("operator_terminal")).toEqual(["approvals/rules-change/engine-glue.ts", "approvals/rules-change/terminal-mark.ts"].sort())
  })

  it("engine.ts stays under its ceiling", () => {
    expect(readFileSync(join(SRC, "approvals/engine.ts"), "utf8").split("\n").length).toBeLessThanOrEqual(1500)
  })
})
