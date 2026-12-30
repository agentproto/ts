/** What the writer does when the disk does not take what it is given. */

import * as nodeFs from "node:fs"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type * as DurableFile from "../../durable-file.js"
import { MACHINE_SUBJECT } from "../evaluated.js"
import { accessJournalPath, appendAccessJournal, readAccessJournal } from "../journal.js"
import { accessRegistryPath } from "../read.js"
import { withAccessLock, type RegistryChange } from "../write.js"
import { binding, identity, person } from "./fixtures.js"

const fault = vi.hoisted(() => ({ registry: false, chunk: undefined as number | undefined }))

vi.mock("../../durable-file.js", async original => {
  const real = await original<typeof DurableFile>()
  return {
    ...real,
    writeFileDurable: (path: string, data: string, opts?: DurableFile.WriteFileDurableOptions) =>
      real.writeFileDurable(path, fault.registry && path.endsWith("registry.json") ? data.replace('"Ada"', '"Eve"') : data, opts),
  }
})

vi.mock("node:fs", async original => {
  const real = await original<typeof nodeFs>()
  const writeSync = (fd: number, buffer: Buffer, offset: number, length: number): number =>
    fault.chunk === undefined ? real.writeSync(fd, buffer, offset, length) : fault.chunk === 0 ? 0 : real.writeSync(fd, buffer, offset, Math.min(length, fault.chunk))
  return { ...real, writeSync, default: { ...real, writeSync } }
})

let previousHome: string | undefined
let home: string

beforeEach(() => {
  previousHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "access-faults-"))
  process.env.AGENTPROTO_HOME = home
})

afterEach(() => {
  fault.registry = false
  fault.chunk = undefined
  if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const first: RegistryChange = current => ({
  ...current,
  persons: [person("ada", { name: "Ada", identities: [identity(MACHINE_SUBJECT, { provider: "machine" })] })],
  bindings: [binding("own")],
})
const line = { at: "2026-01-02T03:04:05Z", act: "test", ids: ["own"], from: null, to: 1, via: "machine" }

describe("a write the disk does not keep as given", () => {
  it("is reported when the registry reads back otherwise", async () => {
    fault.registry = true
    await expect(withAccessLock(a => a.create(first, { act: "test", via: "machine" }), { replaceDirectory: true })).rejects.toThrow(/does not read back as written/)
    expect(readFileSync(accessRegistryPath(), "utf8")).toContain("Eve")
  })

  it("completes a journal line written in pieces", () => {
    fault.chunk = 3
    appendAccessJournal(line)
    expect(readAccessJournal().entries).toEqual([line])
  })

  it("fails on a journal that takes nothing", () => {
    fault.chunk = 0
    expect(() => appendAccessJournal(line)).toThrow(/only part of a line/)
    expect(nodeFs.readFileSync(accessJournalPath(), "utf8")).toBe("")
  })
})
