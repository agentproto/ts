import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { ControlContext } from "../controls.js"
import { Control } from "../schema.js"

export const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), "../../examples/bill-split")

/** A scratch copy of the example course, removed by `cleanup`. */
export function scratchCourse(): { dir: string; edit(path: string, fn: (text: string) => string): void; write(path: string, text: string): void; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "course-test-"))
  cpSync(FIXTURE, dir, { recursive: true })
  return {
    dir,
    edit: (path, fn) => writeFileSync(join(dir, path), fn(readFileSync(join(dir, path), "utf8"))),
    write: (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

export const ctx = (over: Partial<ControlContext> = {}): ControlContext => ({
  courseId: "demo",
  stepId: "s1",
  attempts: 0,
  resolveRef: () => {
    throw new Error("no refs in this test")
  },
  blocks: [],
  priorCode: () => undefined,
  acceptedNonces: new Map(),
  writtenText: () => undefined,
  ...over,
})

/** Parses a control through the real schema so defaults apply. */
export const control = (c: unknown) => Control.parse(c)
