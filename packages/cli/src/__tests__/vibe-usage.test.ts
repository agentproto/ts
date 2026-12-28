/**
 * Direct coverage for `registry/vibe-usage.ts`: the per-completion usage
 * Vibe's journal records, summed into the cumulative shape the daemon's
 * `readUsage` contract expects — plus the two things that make an incremental
 * reader over a rotating journal safe: only complete lines are consumed, and
 * tokens read from a file that is later rotated away are kept.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readVibeUsage, resetVibeUsageCache } from "../registry/vibe-usage.js"

const SESSION = "11111111-2222-3333-4444-555555555555"

let home: string
let journalDir: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vibe-usage-"))
  journalDir = join(home, "logs", "session", "unified", SESSION, "journal")
  mkdirSync(journalDir, { recursive: true })
  resetVibeUsageCache()
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  resetVibeUsageCache()
})

/** One `action_result` completion record, as the journal writes it. */
const completion = (usage: Record<string, number>, finishReason = "stop"): string =>
  JSON.stringify({
    type: "action_result",
    sequence: 1,
    payload: {
      action_id: "a1",
      state: "succeeded",
      result: {
        action_id: "a1",
        type: "completion_succeeded",
        result: { finish_reason: finishReason, parts: [{ type: "text", text: "hi" }], usage },
      },
    },
  })

const write = (name: string, lines: readonly string[]): string => {
  const path = join(journalDir, name)
  writeFileSync(path, lines.map(l => `${l}\n`).join(""))
  return path
}

const read = () => readVibeUsage(SESSION, { configDir: home })

describe("readVibeUsage", () => {
  it("sums one usage block per completion and splits the prompt at the cache boundary", async () => {
    write("0000000000000001.jsonl", [
      completion({
        input_tokens: 1_000,
        output_tokens: 100,
        reasoning_tokens: 40,
        cached_input_tokens: 800,
        cache_write_tokens: 50,
        total_tokens: 1_100,
      }),
      // A tool-calling completion: its arguments are output tokens too.
      completion(
        {
          input_tokens: 1_200,
          output_tokens: 50,
          reasoning_tokens: 10,
          cached_input_tokens: 900,
          cache_write_tokens: 100,
          total_tokens: 1_250,
        },
        "tool_call",
      ),
    ])
    expect(await read()).toEqual({
      // 2 200 prompt tokens sent, of which 1 700 were cache reads and 150 cache
      // writes: only the remaining 350 are uncached input, priced as such.
      tokensIn: 350,
      cacheReadTokens: 1_700,
      cacheWriteTokens: 150,
      tokensOut: 150,
      reasoningTokens: 50,
      outputIncludesReasoning: true,
    })
  })

  it("omits a side no completion reported instead of fabricating a 0", async () => {
    write("0000000000000001.jsonl", [completion({ input_tokens: 900, output_tokens: 20 })])
    // Only reasoning, then only output: neither side may appear as a 0 the
    // provider never measured.
    write("0000000000000009.jsonl", [
      completion({ reasoning_tokens: 5 }),
      completion({ output_tokens: 7 }),
    ])
    const usage = await read()
    expect(usage).toEqual({
      tokensIn: 900,
      tokensOut: 27,
      reasoningTokens: 5,
      outputIncludesReasoning: true,
    })
  })

  it("counts only completion_succeeded rows, not every action_result carrying usage", async () => {
    write("0000000000000001.jsonl", [
      // A different action_result variant with a usage object: not a
      // completion, so it must not read as tokens.
      JSON.stringify({
        type: "action_result",
        payload: { result: { type: "tool_succeeded", result: { usage: { input_tokens: 999 } } } },
      }),
      completion({ input_tokens: 10, output_tokens: 5 }),
    ])
    expect(await read()).toEqual({
      tokensIn: 10,
      tokensOut: 5,
      outputIncludesReasoning: true,
    })
  })

  it("does not double-count when two reads overlap on a journal already being followed", async () => {
    // Prime the cache first: the pre-fix reader built its state from
    // `previous ?? fresh`, so two calls that both started from "nothing seen
    // yet" each folded the file once and the double-fold could not show. The
    // race needs a cursor that EXISTS and a tail neither call has consumed.
    const path = write("0000000000000001.jsonl", [completion({ input_tokens: 100, output_tokens: 10 })])
    expect(await read()).toEqual({ tokensIn: 100, tokensOut: 10, outputIncludesReasoning: true })

    // One completion lands, then the daemon's live poller is still awaiting its
    // read when the turn-end refresh reads again from the same non-zero offset.
    appendFileSync(path, completion({ input_tokens: 50, output_tokens: 5 }) + "\n")
    const [first, second] = await Promise.all([read(), read()])

    // Exactly one completion's worth: 150 in, 15 out. Folding the tail twice
    // would read 200 / 20.
    expect(first).toEqual({ tokensIn: 150, tokensOut: 15, outputIncludesReasoning: true })
    expect(second).toEqual(first)
    // And a third read afterwards changes nothing — the cursor is committed.
    expect(await read()).toEqual(first)
  })

  it("omits the cache split entirely when the provider reported none", async () => {
    write("0000000000000001.jsonl", [completion({ input_tokens: 900, output_tokens: 20 })])
    expect(await read()).toEqual({
      tokensIn: 900,
      tokensOut: 20,
      outputIncludesReasoning: true,
    })
  })

  it("ignores records that are not completions, and an unrecognised usage shape", async () => {
    write("0000000000000001.jsonl", [
      JSON.stringify({ type: "projection_delta", payload: { delta: [] } }),
      JSON.stringify({ type: "core_input", payload: { input: {} } }),
      JSON.stringify({
        type: "action_result",
        payload: { result: { type: "tool_succeeded", result: { output: "x" } } },
      }),
      // A usage object with no token count at all must not read as zeros.
      JSON.stringify({
        type: "action_result",
        payload: { result: { type: "completion_succeeded", result: { usage: { provider: "x" } } } },
      }),
      completion({ input_tokens: 10, output_tokens: 5 }),
    ])
    expect(await read()).toEqual({ tokensIn: 10, tokensOut: 5, outputIncludesReasoning: true })
  })

  it("returns null — never an error, never zeros — without a journal", async () => {
    expect(await read()).toBeNull()
    write("0000000000000001.jsonl", [])
    expect(await read()).toBeNull()
  })

  it("returns null for a session whose journal has only state projections", async () => {
    write("0000000000000001.jsonl", [JSON.stringify({ type: "projection_delta", payload: {} })])
    expect(await read()).toBeNull()
  })

  it("keeps the tokens of a journal file that rotated away", async () => {
    write("0000000000000001.jsonl", [completion({ input_tokens: 100, output_tokens: 10 })])
    expect(await read()).toEqual({ tokensIn: 100, tokensOut: 10, outputIncludesReasoning: true })

    // Rotation: the old file is deleted, a new one starts. The session total
    // must not drop back to the new file's content.
    rmSync(join(journalDir, "0000000000000001.jsonl"))
    write("0000000000000009.jsonl", [completion({ input_tokens: 200, output_tokens: 20 })])
    expect(await read()).toEqual({ tokensIn: 300, tokensOut: 30, outputIncludesReasoning: true })
  })

  it("consumes only complete lines, so a partially written record is not lost", async () => {
    const path = write("0000000000000001.jsonl", [completion({ input_tokens: 100, output_tokens: 10 })])
    expect(await read()).toEqual({ tokensIn: 100, tokensOut: 10, outputIncludesReasoning: true })

    const record = completion({ input_tokens: 300, output_tokens: 30 })
    appendFileSync(path, record.slice(0, 40))
    // Still the first completion: the tail has no newline yet.
    expect(await read()).toEqual({ tokensIn: 100, tokensOut: 10, outputIncludesReasoning: true })

    appendFileSync(path, `${record.slice(40)}\n`)
    expect(await read()).toEqual({ tokensIn: 400, tokensOut: 40, outputIncludesReasoning: true })
  })

  it("is idempotent across polls with no new bytes", async () => {
    write("0000000000000001.jsonl", [completion({ input_tokens: 100, output_tokens: 10 })])
    const first = await read()
    const second = await read()
    expect(second).toEqual(first)
  })

  it("resolves the session's own directory only", async () => {
    const other = join(home, "logs", "session", "unified", "99999999-8888-7777-6666-555555555555", "journal")
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, "0000000000000001.jsonl"), `${completion({ input_tokens: 5, output_tokens: 1 })}\n`)
    expect(await read()).toBeNull()
  })
})
