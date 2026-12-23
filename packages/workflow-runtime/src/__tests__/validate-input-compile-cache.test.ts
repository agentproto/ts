/**
 * Ajv keeps every schema it compiles for the life of the instance. The
 * validators here are shared by a long-running daemon, so compiling again a
 * schema whose content is already known (a fresh object from
 * `normalizeWorkflowInputsSchema`, a re-read WORKFLOW.md) must not grow it.
 */

import Ajv from "ajv"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as validateInput from "../validate-input.js"
import { isCompilableJsonSchema, validateAgainstJsonSchema, validateWorkflowInput } from "../validate-input.js"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("compiled schema cache", () => {
  it("compiles a workflow's inputs once, however many runs validate against them", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile")
    const inputs = { topic: { type: "string", required: true }, depth: { type: "number", default: 2 } }
    for (let i = 0; i < 50; i++) {
      // A re-read manifest: same content, new objects every time.
      const reread = JSON.parse(JSON.stringify(inputs)) as typeof inputs
      expect(validateWorkflowInput(reread, { topic: `t${i}` })).toMatchObject({ valid: true })
    }
    expect(validateWorkflowInput(inputs, {})).toMatchObject({ valid: false, fields: ["topic"] })
    expect(compile).toHaveBeenCalledTimes(1)
  })

  it("shares one compiled validator between equal schemas passed as distinct objects", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile")
    const schema = () => ({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] })
    for (let i = 0; i < 20; i++) {
      expect(isCompilableJsonSchema(schema())).toBe(true)
      expect(validateAgainstJsonSchema(schema(), { answer: "yes" })).toEqual({ valid: true })
      expect(validateAgainstJsonSchema(schema(), {})).toMatchObject({ valid: false })
    }
    expect(compile).toHaveBeenCalledTimes(1)
  })

  it("bounds the number of distinct schemas it keeps compiled", () => {
    const max = (validateInput as { MAX_COMPILED_SCHEMAS?: number }).MAX_COMPILED_SCHEMAS
    const count = (validateInput as { compiledSchemaCount?: () => number }).compiledSchemaCount
    expect(max).toBeGreaterThan(0)
    for (let i = 0; i < max! + 10; i++) {
      expect(validateAgainstJsonSchema({ type: "object", properties: { [`f${i}`]: { type: "string" } } }, {})).toEqual({ valid: true })
    }
    expect(count!()).toBeLessThanOrEqual(max!)
    // Still validating correctly after the instance was replaced.
    expect(validateAgainstJsonSchema({ type: "string" }, 3)).toMatchObject({ valid: false })
  })
})
