import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createGatewayTmpDirs } from "../gateway-tmp-dirs.js"

const roots: string[] = []
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "gateway-tmp-dirs-test-"))
  roots.push(d)
  return d
}
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("createGatewayTmpDirs", () => {
  it("keeps created dirs while alive, removes only those on dispose, leaves a neighbour intact", () => {
    const base = root()
    const neighbour = join(base, "agentproto-reach-neighbour")
    mkdirSync(neighbour)
    writeFileSync(join(neighbour, "keep.txt"), "x")
    const tmp = createGatewayTmpDirs(base)
    const a = tmp.make("agentproto-reach-")
    const b = tmp.make("agentproto-mrtr-")
    writeFileSync(join(a, "f.json"), "{}")
    expect(existsSync(a) && existsSync(b)).toBe(true)
    tmp.dispose()
    expect(existsSync(a)).toBe(false)
    expect(existsSync(b)).toBe(false)
    expect(existsSync(join(neighbour, "keep.txt"))).toBe(true)
    expect(() => tmp.dispose()).not.toThrow()
  })

  it("removes nothing when nothing was created", () => {
    const base = root()
    const neighbour = join(base, "agentproto-followups-neighbour")
    mkdirSync(neighbour)
    createGatewayTmpDirs(base).dispose()
    expect(existsSync(neighbour)).toBe(true)
  })
})
