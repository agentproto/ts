import { describe, it, expect } from "vitest"
import { composeSpawn } from "../manifest/compose.js"
import type { AgentCliHandle } from "../types.js"

const handle = {
  name: "x",
  id: "x",
  description: "test",
  version: "0.1.0",
  bin: "x",
  bin_args: ["base"],
  protocol: "acp" as const,
  models: { apply: "arg", bin_args_template: ["--model", "{model} {model}"] },
  options: [
    { id: "before", type: "string" as const, bin_args_prepend: ["--before", "{value}"] },
    { id: "after", type: "string" as const, bin_args_template: ["--after", "{value}"] },
    { id: "env", type: "string" as const, env: { SEEN: "<{value}>" } },
    { id: "model", type: "string" as const },
  ],
} as unknown as AgentCliHandle

const VALUES = ["a$$b", "a$&b", "a$`b", "a$'b", "plain"]

describe("composeSpawn keeps inserted values as they are", () => {
  for (const v of VALUES) {
    it(`${JSON.stringify(v)} in an argument before, an argument after, the environment and the model`, () => {
      expect(composeSpawn(handle, { options: { before: v } }).binArgs).toEqual(["--before", v, "base"])
      expect(composeSpawn(handle, { options: { after: v } }).binArgs).toEqual(["base", "--after", v])
      expect(composeSpawn(handle, { options: { env: v } }).env).toEqual({ SEEN: `<${v}>` })
      // `{model}` keeps its single replacement: only the first tag is filled.
      expect(composeSpawn(handle, { options: { model: v } }).binArgs).toEqual(["base", "--model", `${v} {model}`])
    })
  }
})
