import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { chmodSync, statSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"
import {
  createTranscriptWriter,
  sessionEventsPath,
  sessionTranscriptDir,
  setDefaultSessionsBaseDir,
  defaultTranscriptBaseDir,
  boundSentText,
  SENT_MESSAGE_TEXT_MAX,
  type TranscriptWriter,
} from "../transcript-writer.js"
import type { GenerationUsage } from "../../accounts/usage.js"

/** `recordUsageGeneration` is optional on SessionObserver — an observer that
 *  does not count generations may omit it. The writer does implement it, so
 *  this fails loudly rather than letting `?.` swallow a regression. */
function recordUsage(
  writer: TranscriptWriter,
  sessionId: string,
  generations: readonly GenerationUsage[],
): void {
  const record = writer.recordUsageGeneration
  if (!record) throw new Error("createTranscriptWriter must implement recordUsageGeneration")
  record.call(writer, sessionId, generations)
}

describe("default sessions base dir (sessions.eventsDir)", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "transcript-basedir-"))
  })

  afterEach(() => {
    // Always restore the hardcoded default — this is process-global state.
    setDefaultSessionsBaseDir(undefined)
    rmSync(tmp, { recursive: true, force: true })
  })

  it("defaults to ~/.agentproto/sessions when unset", () => {
    expect(defaultTranscriptBaseDir()).toBe(join(homedir(), ".agentproto", "sessions"))
  })

  it("sessionEventsPath without baseDir follows the configured root, explicit baseDir still wins", () => {
    setDefaultSessionsBaseDir(tmp)
    expect(sessionTranscriptDir("sess_x")).toBe(join(tmp, "sess_x"))
    expect(sessionEventsPath("sess_x")).toBe(join(tmp, "sess_x", "events.jsonl"))
    expect(sessionEventsPath("sess_x", join(tmp, "other"))).toBe(join(tmp, "other", "sess_x", "events.jsonl"))
  })

  it("resolves a relative configured root against the home directory", () => {
    setDefaultSessionsBaseDir("ap-sessions-root")
    expect(defaultTranscriptBaseDir()).toBe(join(homedir(), "ap-sessions-root"))
  })
})

describe("createTranscriptWriter", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "transcript-writer-"))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  function readLines(sessionId: string): Array<Record<string, unknown>> {
    const path = sessionEventsPath(sessionId, tmp)
    if (!existsSync(path)) return []
    const out: Array<Record<string, unknown>> = []
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        out.push(JSON.parse(trimmed) as Record<string, unknown>)
      } catch {
        // Tolerate a deliberately-malformed line (torn-write regression test).
      }
    }
    return out
  }

  it("records the sent message body on session-message-sent", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordSessionMessageSent("sess_s", {
      messageId: "msg_1",
      to: "cc:abc",
      kind: "question",
      urgency: "next-turn",
      text: "what is the status?",
    })
    writer.recordSessionMessageSent("sess_s", {
      messageId: "msg_2",
      to: "cc:abc",
      kind: "question",
      urgency: "next-turn",
    })
    await writer.close("sess_s")
    const [withText, without] = readLines("sess_s")
    expect(withText).toMatchObject({ kind: "session-message-sent", messageId: "msg_1", text: "what is the status?" })
    expect(withText).not.toHaveProperty("textTruncated")
    expect(without).not.toHaveProperty("text")
  })

  it("bounds a long sent body and never splits a surrogate pair", () => {
    expect(boundSentText(undefined)).toEqual({})
    expect(boundSentText("")).toEqual({})
    expect(boundSentText("x".repeat(SENT_MESSAGE_TEXT_MAX))).toEqual({ text: "x".repeat(SENT_MESSAGE_TEXT_MAX) })
    const cut = boundSentText("x".repeat(SENT_MESSAGE_TEXT_MAX + 50))
    expect(cut.text).toHaveLength(SENT_MESSAGE_TEXT_MAX)
    expect(cut.textTruncated).toBe(true)
    const emoji = "x".repeat(SENT_MESSAGE_TEXT_MAX - 1) + "😀tail"
    const cutEmoji = boundSentText(emoji)
    expect(cutEmoji.text).toBe("x".repeat(SENT_MESSAGE_TEXT_MAX - 1))
    expect(cutEmoji.textTruncated).toBe(true)
  })

  it("writes a user-prompt record for recordPrompt", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", "hello there")
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ kind: "user-prompt", text: "hello there", seq: 1 })
    expect(typeof lines[0]?.ts).toBe("string")
  })

  it("records a spawned child's role preamble as a SYSTEM system-prompt record ahead of the caller's user-prompt, stripping the preamble from the user text", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    const preamble = "You are the executor. Do the task yourself.\nKeep it short."
    writer.recordPrompt("sess_1", `${preamble}\n\nfix the bug`, { system: preamble })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    // The synthesized preamble is its own SYSTEM record FIRST…
    expect(lines[0]).toMatchObject({ kind: "system-prompt", text: preamble })
    // …and the user-prompt that follows carries ONLY the caller's ask —
    // the daemon-composed preamble is not duplicated into the user bubble.
    expect(lines[1]).toMatchObject({ kind: "user-prompt", text: "fix the bug" })
    expect(lines).toHaveLength(2)
  })

  it("a system slice that is NOT a prefix of the composed text falls back to recording the FULL text, never a bad slice", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const writer = createTranscriptWriter({ baseDir: tmp })
      // Composition invariant violated on purpose: `system` doesn't actually
      // prefix `message` (as if a future refactor of composedPreamble/
      // effectivePrompt broke the "<system>\n\n<user>" join this code relies
      // on). The guard must not blindly slice — it must keep the full text.
      writer.recordPrompt("sess_1", "the real composed text", { system: "not a real prefix" })
      await writer.close("sess_1")

      const lines = readLines("sess_1")
      // The system record is still written (it's the caller's own claim)…
      expect(lines[0]).toMatchObject({ kind: "system-prompt", text: "not a real prefix" })
      // …but the user-prompt is the FULL, unsliced text — never corrupted.
      expect(lines[1]).toMatchObject({ kind: "user-prompt", text: "the real composed text" })
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("a prompt with no system slice is recorded as a single user-prompt, unchanged", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", "a human turn")
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ kind: "user-prompt", text: "a human turn" })
  })

  it("records prompt provenance — `opts.source` rides onto the user-prompt record", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", "status?", { source: "agent:sess_boss1" })
    writer.recordPrompt("sess_1", "a human turn")
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines[0]).toMatchObject({ kind: "user-prompt", text: "status?", source: "agent:sess_boss1" })
    // A source-less prompt stays source-less — no empty/undefined key leaks in.
    expect(lines[1]).toMatchObject({ kind: "user-prompt", text: "a human turn" })
    expect("source" in (lines[1] ?? {})).toBe(false)
  })

  it("extracts a single content block's text rather than JSON-stringifying it", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", { type: "text", text: "structured" })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines[0]?.text).toBe("structured")
  })

  it("coalesces consecutive text-delta chunks into one record per newline-terminated line", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "Hel" })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "lo wor" })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "ld\n" })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "second line\n" })
    await writer.close("sess_1")

    const textLines = readLines("sess_1").filter(l => l.kind === "text-delta")
    expect(textLines).toHaveLength(2)
    expect(textLines[0]?.text).toBe("Hello world\n")
    expect(textLines[1]?.text).toBe("second line\n")
  })

  it("represents a blank (paragraph-break) line as a bare newline, not an empty string", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "para one\n\npara two\n" })
    await writer.close("sess_1")

    const textLines = readLines("sess_1").filter(l => l.kind === "text-delta")
    expect(textLines.map(l => l.text)).toEqual(["para one\n", "\n", "para two\n"])
  })

  it("reproduces multi-line markdown (incl. blank lines) byte-for-byte when the emitted deltas are concatenated", async () => {
    const original =
      "## Heading\n\n- item one\n- item two\n\nSome prose that keeps going" +
      " across multiple word-sized chunks.\n\nFinal line, no trailing newline"

    // Feed it through in small, arbitrarily-sized chunks — mirrors a
    // real CLI streaming word-by-word rather than one flush per line.
    const writer = createTranscriptWriter({ baseDir: tmp })
    const CHUNK = 7
    for (let i = 0; i < original.length; i += CHUNK) {
      writer.recordEvent("sess_1", { kind: "text-delta", text: original.slice(i, i + CHUNK) })
    }
    await writer.close("sess_1")

    const reconstructed = readLines("sess_1")
      .filter(l => l.kind === "text-delta")
      .map(l => l.text as string)
      .join("")
    expect(reconstructed).toBe(original)
  })

  it("coalesces thought chunks independently of text-delta", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", { kind: "thought", text: "thinking a bit " })
    writer.recordEvent("sess_1", { kind: "thought", text: "more\n" })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ kind: "thought", text: "thinking a bit more\n" })
  })

  it("flushes a partial (no-newline) text buffer before a tool-call so on-disk order matches emission order", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "no newline yet" })
    writer.recordEvent("sess_1", {
      kind: "tool-call",
      toolCallId: "t1",
      toolName: "bash",
      arguments: { command: "ls" },
    })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ kind: "text-delta", text: "no newline yet" })
    expect(lines[1]).toMatchObject({ kind: "tool-call", toolCallId: "t1", toolName: "bash" })
    expect(lines[1]?.arguments).toEqual({ command: "ls" })
  })

  it("records tool-call then tool-result with the matching toolCallId", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", {
      kind: "tool-call",
      toolCallId: "t1",
      toolName: "bash",
      arguments: { command: "ls" },
    })
    writer.recordEvent("sess_1", {
      kind: "tool-result",
      toolCallId: "t1",
      result: "file1.txt",
      isError: false,
    })
    await writer.close("sess_1")

    // tool-call, tool-result, and the normalized tool-call-record the
    // tool-result handler derives from them (see "normalized ToolCallRecord"
    // describe block below).
    const lines = readLines("sess_1")
    expect(lines).toHaveLength(3)
    expect(lines[1]).toMatchObject({
      kind: "tool-result",
      toolCallId: "t1",
      result: "file1.txt",
      isError: false,
    })
  })

  it("marks a successful shell gh pr create's tool-call-record with the created PR (exact provenance)", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", {
      kind: "tool-call",
      toolCallId: "t1",
      toolName: "bash",
      arguments: { command: 'git push && gh pr create --title "t" --body "b" | tail -1' },
    })
    writer.recordEvent("sess_1", {
      kind: "tool-result",
      toolCallId: "t1",
      result: "Warning: 2 uncommitted changes\nhttps://github.com/o/r/pull/998",
      isError: false,
    })
    await writer.close("sess_1")

    const record = readLines("sess_1").find(l => l.kind === "tool-call-record")
    expect(record).toMatchObject({
      createdPrUrl: "https://github.com/o/r/pull/998",
      createdPrNumber: 998,
    })
  })

  it("does not mark a command that merely QUOTES gh pr create, nor a failed create", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", {
      kind: "tool-call",
      toolCallId: "t1",
      toolName: "bash",
      arguments: { command: 'grep -rn "gh pr create" src/' },
    })
    writer.recordEvent("sess_1", {
      kind: "tool-result",
      toolCallId: "t1",
      result: "src/x.ts: // see https://github.com/o/r/pull/42",
      isError: false,
    })
    writer.recordEvent("sess_1", {
      kind: "tool-call",
      toolCallId: "t2",
      toolName: "bash",
      arguments: { command: "gh pr create --title t" },
    })
    writer.recordEvent("sess_1", {
      kind: "tool-result",
      toolCallId: "t2",
      result: "a pull request for branch already exists: https://github.com/o/r/pull/43",
      isError: true,
    })
    await writer.close("sess_1")

    const records = readLines("sess_1").filter(l => l.kind === "tool-call-record")
    expect(records).toHaveLength(2)
    for (const record of records) {
      expect(record).not.toHaveProperty("createdPrUrl")
      expect(record).not.toHaveProperty("createdPrNumber")
    }
  })

  it("records an agent-prompt then its permission-resolved outcome, correlated by toolCallId", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", {
      kind: "agent-prompt",
      toolCallId: "perm1",
      options: [{ optionId: "allow_once", name: "Allow Once" }],
    })
    writer.recordEvent("sess_1", {
      kind: "permission-resolved",
      toolCallId: "perm1",
      decision: "approve",
      optionId: "allow_always",
    })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ kind: "agent-prompt", toolCallId: "perm1" })
    expect(lines[1]).toMatchObject({
      kind: "permission-resolved",
      toolCallId: "perm1",
      decision: "approve",
      optionId: "allow_always",
    })
  })

  it("records an AIP-45 mode-changed event", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", {
      kind: "mode-changed",
      modeId: "execute",
      previousModeId: "plan",
      cause: "agent",
      reason: "plan approved",
    })
    await writer.close("sess_1")

    expect(readLines("sess_1")).toEqual([
      expect.objectContaining({
        kind: "mode-changed",
        sessionId: "sess_1",
        modeId: "execute",
        previousModeId: "plan",
        cause: "agent",
        reason: "plan approved",
      }),
    ])
  })

  it("resolves independently across multiple pending permissions in one session", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", { kind: "agent-prompt", toolCallId: "perm1", options: [] })
    writer.recordEvent("sess_1", { kind: "agent-prompt", toolCallId: "perm2", options: [] })
    writer.recordEvent("sess_1", {
      kind: "permission-resolved",
      toolCallId: "perm2",
      decision: "deny",
    })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    const resolved = lines.filter(l => l.kind === "permission-resolved")
    expect(resolved).toHaveLength(1)
    expect(resolved[0]).toMatchObject({ toolCallId: "perm2", decision: "deny" })
  })

  it("flushes buffered text and writes a turn-end record at turn boundaries", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", { kind: "text-delta", text: "trailing fragment" })
    writer.recordEvent("sess_1", { kind: "turn-end", reason: "completed" })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ kind: "text-delta", text: "trailing fragment" })
    expect(lines[1]).toMatchObject({ kind: "turn-end", reason: "completed" })
  })

  it("records plan and usage_update events verbatim", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_1", {
      kind: "plan",
      entries: [
        { content: "step 1", priority: "high", status: "completed" },
        { content: "step 2", priority: "medium", status: "pending" },
      ],
    })
    writer.recordEvent("sess_1", {
      kind: "usage_update",
      size: 100_000,
      used: 4_200,
      cost: { amount: 0.12, currency: "USD" },
    })
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines[0]?.kind).toBe("plan")
    expect(lines[0]?.entries).toHaveLength(2)
    expect(lines[1]).toMatchObject({
      kind: "usage_update",
      size: 100_000,
      used: 4_200,
      cost: { amount: 0.12, currency: "USD" },
    })
  })

  it("assigns monotonically increasing seq numbers within a session", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", "one")
    writer.recordEvent("sess_1", { kind: "turn-end", reason: "completed" })
    await writer.close("sess_1")

    expect(readLines("sess_1").map(l => l.seq)).toEqual([1, 2])
  })

  it("keeps separate sessions in separate files", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_a", "for a")
    writer.recordPrompt("sess_b", "for b")
    await writer.close("sess_a")
    await writer.close("sess_b")

    expect(readLines("sess_a")).toHaveLength(1)
    expect(readLines("sess_b")).toHaveLength(1)
    expect(readLines("sess_a")[0]?.text).toBe("for a")
    expect(readLines("sess_b")[0]?.text).toBe("for b")
  })

  it("reopens and appends to an existing events.jsonl after a simulated daemon restart", async () => {
    const writerA = createTranscriptWriter({ baseDir: tmp })
    writerA.recordPrompt("sess_1", "before restart")
    await writerA.close("sess_1")

    // A fresh daemon process constructs a brand new writer instance —
    // in-memory seq/buffer state is gone, but the file itself survives.
    const writerB = createTranscriptWriter({ baseDir: tmp })
    writerB.recordPrompt("sess_1", "after restart")
    await writerB.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines).toHaveLength(2)
    expect(lines[0]?.text).toBe("before restart")
    expect(lines[1]?.text).toBe("after restart")
  })

  it("continues seq monotonically across a simulated daemon restart", async () => {
    const writerA = createTranscriptWriter({ baseDir: tmp })
    writerA.recordPrompt("sess_1", "one")
    writerA.recordEvent("sess_1", { kind: "turn-end", reason: "completed" })
    await writerA.close("sess_1")
    expect(readLines("sess_1").map(l => l.seq)).toEqual([1, 2])

    // Fresh writer instance opening the existing file must NOT restart at 1
    // — a duplicate seq would make a `since` cursor drop the post-restart
    // tail (see GET /sessions/:id/events).
    const writerB = createTranscriptWriter({ baseDir: tmp })
    writerB.recordPrompt("sess_1", "two")
    writerB.recordEvent("sess_1", { kind: "turn-end", reason: "completed" })
    await writerB.close("sess_1")

    const seqs = readLines("sess_1").map(l => l.seq)
    expect(seqs).toEqual([1, 2, 3, 4])
    // Strictly increasing with no repeats, the invariant a `since` reader relies on.
    expect(seqs).toEqual([...seqs].sort((a, b) => (a as number) - (b as number)))
    expect(new Set(seqs).size).toBe(seqs.length)
  })

  it("resumes seq from the max on disk, skipping an unparseable line", async () => {
    // A pre-existing file whose middle line is malformed (e.g. a torn write
    // from a prior crash). highestSeqOnDisk must scan every parseable line
    // and resume from the real max (2), not choke on the bad line.
    const dir = sessionTranscriptDir("sess_1", tmp)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      sessionEventsPath("sess_1", tmp),
      [
        JSON.stringify({ seq: 1, ts: "2026-01-01T00:00:00.000Z", kind: "user-prompt", text: "one" }),
        "not valid json {{{",
        JSON.stringify({ seq: 2, ts: "2026-01-01T00:00:00.000Z", kind: "turn-end" }),
      ].join("\n") + "\n",
    )

    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", "two")
    await writer.close("sess_1")

    const seqs = readLines("sess_1")
      .filter(l => typeof l.seq === "number")
      .map(l => l.seq)
    // 1 and 2 pre-existed; the appended record must be 3, never a repeat.
    expect(seqs).toContain(3)
    expect(Math.max(...(seqs as number[]))).toBe(3)
    expect(new Set(seqs).size).toBe(seqs.length)
  })

  it("close() is a safe no-op for a session that never wrote anything", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    await expect(writer.close("sess_never")).resolves.toBeUndefined()
  })

  it.skipIf(process.platform === "win32")("keeps new and existing event logs private on append", async () => {
    const path = sessionEventsPath("sess_private", tmp)
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_private", "first")
    await writer.close("sess_private")
    const firstMode = statSync(path).mode & 0o777

    chmodSync(path, 0o644)
    writer.recordPrompt("sess_private", "second")
    await writer.close("sess_private")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(firstMode).toBe(0o600)
    expect(readLines("sess_private").map(line => line.seq)).toEqual([1, 2])
  })

  it("closeAll() flushes and closes every open session", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_a", { kind: "text-delta", text: "partial a" })
    writer.recordEvent("sess_b", { kind: "thought", text: "partial b" })
    await writer.closeAll()

    expect(readLines("sess_a")[0]?.text).toBe("partial a")
    expect(readLines("sess_b")[0]?.text).toBe("partial b")
  })

  it("closeAll() seals the writer so a late turn write cannot recreate session dirs", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordEvent("sess_a", { kind: "turn-end", reason: "completed" })
    await writer.closeAll()
    rmSync(sessionTranscriptDir("sess_a", tmp), { recursive: true, force: true })

    writer.recordEvent("sess_a", { kind: "text-delta", text: "late" })
    writer.recordUsageSnapshot("sess_a", { source: "none" })
    await writer.closeAll()

    expect(existsSync(sessionTranscriptDir("sess_a", tmp))).toBe(false)
  })

  describe("tool-call enrichments coalesce", () => {
    /**
     * The real shape, captured off the wire from the claude-code bridge: it
     * announces the call with an empty input, then streams `rawInput` as the
     * model types it. Each frame is a superseding SNAPSHOT, not an increment.
     */
    const streamOneCall = (writer: ReturnType<typeof createTranscriptWriter>): void => {
      writer.recordEvent("s1", { kind: "tool-call", toolCallId: "t1", toolName: "Terminal", arguments: {} })
      for (const args of [
        { adapter: "claude-code" },
        { adapter: "claude-code", cwd: "/tmp" },
        { adapter: "claude-code", cwd: "/tmp", role: "executor" },
        { adapter: "claude-code", cwd: "/tmp", role: "executor", prompt: "go" },
      ]) {
        writer.recordEvent("s1", {
          kind: "tool-call",
          toolCallId: "t1",
          toolName: "wc -l f.txt",
          arguments: args,
          isUpdate: true,
        })
      }
    }

    it("writes ONE enrichment per call, carrying the final input", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      streamOneCall(writer)
      writer.recordEvent("s1", { kind: "tool-result", toolCallId: "t1", result: "ok" })
      await writer.close("s1")

      const calls = readLines("s1").filter(r => r.kind === "tool-call")
      // Announcement + one enrichment. Writing every frame put six records on
      // disk for one call, and only the last of them was true.
      expect(calls).toHaveLength(2)
      expect(calls[0]).toMatchObject({ toolName: "Terminal", arguments: {} })
      expect(calls[1]).toMatchObject({
        isUpdate: true,
        toolName: "wc -l f.txt",
        arguments: { adapter: "claude-code", cwd: "/tmp", role: "executor", prompt: "go" },
      })
    })

    it("puts the input on disk BEFORE the result it belongs to", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      streamOneCall(writer)
      writer.recordEvent("s1", { kind: "tool-result", toolCallId: "t1", result: "ok" })
      await writer.close("s1")

      expect(readLines("s1").map(r => r.kind)).toEqual([
        "tool-call",
        "tool-call",
        "tool-result",
        "tool-call-record",
      ])
    })

    it("never loses a held input when the call ends without a result", async () => {
      // A failing tool reports `error` and never a tool-result; a crashed
      // stream gets only the synthesized turn-end. Both must still flush.
      const writer = createTranscriptWriter({ baseDir: tmp })
      streamOneCall(writer)
      writer.recordEvent("s1", { kind: "turn-end", reason: "completed" })
      await writer.close("s1")

      const calls = readLines("s1").filter(r => r.kind === "tool-call")
      expect(calls).toHaveLength(2)
      expect(calls[1]).toMatchObject({ arguments: { prompt: "go" } })
      expect(readLines("s1").at(-1)?.kind).toBe("turn-end")
    })

    it("keeps calls apart — one enrichment each, in order", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      writer.recordEvent("s1", { kind: "tool-call", toolCallId: "a", toolName: "A", arguments: {} })
      writer.recordEvent("s1", { kind: "tool-call", toolCallId: "a", toolName: "A", arguments: { x: 1 }, isUpdate: true })
      // A second call's announcement forces the first's input out, in order.
      writer.recordEvent("s1", { kind: "tool-call", toolCallId: "b", toolName: "B", arguments: {} })
      writer.recordEvent("s1", { kind: "tool-call", toolCallId: "b", toolName: "B", arguments: { y: 2 }, isUpdate: true })
      writer.recordEvent("s1", { kind: "turn-end", reason: "completed" })
      await writer.close("s1")

      const calls = readLines("s1").filter(r => r.kind === "tool-call")
      expect(calls.map(r => [r.toolCallId, r.isUpdate ?? false])).toEqual([
        ["a", false],
        ["a", true],
        ["b", false],
        ["b", true],
      ])
    })

    it("flushes a held input on close, not only on a lifecycle event", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      streamOneCall(writer)
      await writer.closeAll()

      const calls = readLines("s1").filter(r => r.kind === "tool-call")
      expect(calls).toHaveLength(2)
      expect(calls[1]).toMatchObject({ arguments: { prompt: "go" } })
    })
  })

  describe("normalized ToolCallRecord (tool-result -> tool-call-record)", () => {
    it("emits a tool-call-record carrying the tool name, command/args, and isError", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      writer.recordEvent("sess_1", {
        kind: "tool-call",
        toolCallId: "t1",
        toolName: "Bash",
        arguments: { command: "ls -la", args: ["-la"] },
      })
      writer.recordEvent("sess_1", {
        kind: "tool-result",
        toolCallId: "t1",
        result: "file1.txt",
        isError: false,
      })
      await writer.close("sess_1")

      const records = readLines("sess_1").filter(r => r.kind === "tool-call-record")
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({
        sessionId: "sess_1",
        tool: "Bash",
        command: "ls -la",
        args: ["-la"],
        isError: false,
      })
      expect(typeof records[0]?.durationMs).toBe("number")
      expect(typeof records[0]?.ts).toBe("string")
    })

    it("uses the LATEST enrichment's arguments/toolName, not the bare announcement", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      writer.recordEvent("sess_1", { kind: "tool-call", toolCallId: "t1", toolName: "Terminal", arguments: {} })
      writer.recordEvent("sess_1", {
        kind: "tool-call",
        toolCallId: "t1",
        toolName: "wc -l f.txt",
        arguments: { command: "wc -l f.txt" },
        isUpdate: true,
      })
      writer.recordEvent("sess_1", { kind: "tool-result", toolCallId: "t1", result: "3", isError: false })
      await writer.close("sess_1")

      const record = readLines("sess_1").find(r => r.kind === "tool-call-record")
      expect(record).toMatchObject({ tool: "wc -l f.txt", command: "wc -l f.txt" })
    })

    it("omits command/args for a non-shell-shaped tool (e.g. Edit) instead of guessing", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      writer.recordEvent("sess_1", {
        kind: "tool-call",
        toolCallId: "t1",
        toolName: "Edit",
        arguments: { file_path: "/tmp/x.ts", old_string: "a", new_string: "b" },
      })
      writer.recordEvent("sess_1", { kind: "tool-result", toolCallId: "t1", result: "ok", isError: false })
      await writer.close("sess_1")

      const record = readLines("sess_1").find(r => r.kind === "tool-call-record")
      expect(record).toMatchObject({ tool: "Edit" })
      expect(record?.command).toBeUndefined()
      expect(record?.args).toBeUndefined()
    })

    it("marks isError true and still emits a record for a failed call", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      writer.recordEvent("sess_1", {
        kind: "tool-call",
        toolCallId: "t1",
        toolName: "Bash",
        arguments: { command: "false" },
      })
      writer.recordEvent("sess_1", {
        kind: "tool-result",
        toolCallId: "t1",
        result: "exit 1",
        isError: true,
      })
      await writer.close("sess_1")

      const record = readLines("sess_1").find(r => r.kind === "tool-call-record")
      expect(record).toMatchObject({ tool: "Bash", command: "false", isError: true })
    })

    it("emits one record per call when two calls finish in the same session", async () => {
      const writer = createTranscriptWriter({ baseDir: tmp })
      writer.recordEvent("sess_1", { kind: "tool-call", toolCallId: "a", toolName: "Bash", arguments: { command: "one" } })
      writer.recordEvent("sess_1", { kind: "tool-result", toolCallId: "a", result: "1", isError: false })
      writer.recordEvent("sess_1", { kind: "tool-call", toolCallId: "b", toolName: "Bash", arguments: { command: "two" } })
      writer.recordEvent("sess_1", { kind: "tool-result", toolCallId: "b", result: "2", isError: false })
      await writer.close("sess_1")

      const records = readLines("sess_1").filter(r => r.kind === "tool-call-record")
      expect(records.map(r => r.command)).toEqual(["one", "two"])
    })
  })
})

describe("recordPrompt — content-block attachments", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "transcript-writer-attach-"))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  function readLines(sessionId: string): Array<Record<string, unknown>> {
    const path = sessionEventsPath(sessionId, tmp)
    if (!existsSync(path)) return []
    const out: Array<Record<string, unknown>> = []
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      out.push(JSON.parse(trimmed) as Record<string, unknown>)
    }
    return out
  }

  it("joins text blocks into `.text` without JSON-stringifying the array", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    writer.recordPrompt("sess_1", [
      { type: "text", text: "look at this" },
      { type: "text", text: "and fix it" },
    ])
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    expect(lines[0]).toMatchObject({ kind: "user-prompt", text: "look at this\nand fix it" })
  })

  it("materializes an inline image block to a content-addressed file and references it, never inlining the bytes into events.jsonl", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    const data = Buffer.from("fake-png-bytes").toString("base64")
    writer.recordPrompt("sess_1", [
      { type: "text", text: "what's wrong here" },
      { type: "image", data, mimeType: "image/png" },
    ])
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    const record = lines[0]
    expect(record).toMatchObject({ kind: "user-prompt", text: "what's wrong here" })

    const sha256 = createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")
    const attachments = record?.attachments as Array<Record<string, unknown>>
    expect(attachments).toHaveLength(1)
    expect(attachments[0]).toMatchObject({
      sha256,
      size: Buffer.byteLength("fake-png-bytes"),
      contentType: "image/png",
      path: `attachments/${sha256}.png`,
    })

    const blocks = record?.blocks as Array<Record<string, unknown>>
    expect(blocks[1]).toMatchObject({
      type: "image",
      attachmentPath: `attachments/${sha256}.png`,
      mimeType: "image/png",
    })
    expect(blocks[1]?.data).toBeUndefined()

    // Never leaked the raw base64 bytes into events.jsonl.
    const raw = readFileSync(sessionEventsPath("sess_1", tmp), "utf8")
    expect(raw).not.toContain(data)

    // The file itself really is on disk with the right bytes.
    const bytesOnDisk = readFileSync(
      join(sessionTranscriptDir("sess_1", tmp), "attachments", `${sha256}.png`),
    )
    expect(bytesOnDisk.toString()).toBe("fake-png-bytes")
  })

  it("reuses the same content-addressed file for identical bytes sent twice", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    const data = Buffer.from("same-bytes").toString("base64")
    writer.recordPrompt("sess_1", [{ type: "image", data, mimeType: "image/png" }])
    writer.recordPrompt("sess_1", [{ type: "image", data, mimeType: "image/png" }])
    await writer.close("sess_1")

    const lines = readLines("sess_1")
    const path1 = (lines[0]?.attachments as Array<Record<string, unknown>>)[0]?.path
    const path2 = (lines[1]?.attachments as Array<Record<string, unknown>>)[0]?.path
    expect(path1).toBe(path2)
  })
})

describe("recordUsageGeneration", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "transcript-usage-generation-"))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  function readLines(sessionId: string): Array<Record<string, unknown>> {
    const path = sessionEventsPath(sessionId, tmp)
    if (!existsSync(path)) return []
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  it("writes one record per generation, once, however often a poller re-reports it unchanged", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    const first = {
      id: "gen_1",
      startedAtMs: 1_000,
      finishedAtMs: 3_000,
      tokensOut: 200,
      reasoningTokens: 50,
      outputIncludesReasoning: true,
      firstTextAtMs: 1_200,
      lastTextAtMs: 2_800,
    }
    recordUsage(writer, "sess_g", [first])
    // A reader polls its journal every few seconds and hands back everything
    // it has ever seen: the same generation must not land twice.
    recordUsage(writer, "sess_g", [first, { id: "gen_2", tokensOut: 10 }])
    await writer.close("sess_g")

    const records = readLines("sess_g")
    expect(records.map((r) => r.kind)).toEqual(["usage_generation", "usage_generation"])
    expect(records.map((r) => r.id)).toEqual(["gen_1", "gen_2"])
    // Fields the harness did not report are omitted, never zero-filled.
    expect(records[1]).not.toHaveProperty("startedAtMs")
    expect(records[1]).toMatchObject({ id: "gen_2", tokensOut: 10, sessionId: "sess_g" })
    expect(typeof records[1]?.seq).toBe("number")
  })

  it("appends a generation that changes after it opens, so the closed row lands", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    // A reader can see a generation open mid-stream and report it again once it
    // closed, with its boundaries and final tokens filled in. That row must
    // land: dedupe is on content, not on the id, and the reader of the log
    // keeps the last row per id.
    recordUsage(writer, "sess_c", [{ id: "gen_1", startedAtMs: 1_000, tokensOut: 40 }])
    recordUsage(writer, "sess_c", [{ id: "gen_1", startedAtMs: 1_000, tokensOut: 40 }])
    recordUsage(writer, "sess_c", [
      { id: "gen_1", startedAtMs: 1_000, finishedAtMs: 2_400, tokensOut: 190, reasoningTokens: 60 },
    ])
    await writer.close("sess_c")

    const records = readLines("sess_c").filter((r) => r.kind === "usage_generation")
    expect(records.map((r) => r.tokensOut)).toEqual([40, 190])
    expect(records[0]).not.toHaveProperty("finishedAtMs")
    expect(records[1]).toMatchObject({ id: "gen_1", finishedAtMs: 2_400, reasoningTokens: 60 })
  })

  it("writes nothing for an empty batch, and keeps sessions apart", async () => {
    const writer = createTranscriptWriter({ baseDir: tmp })
    recordUsage(writer, "sess_a", [])
    recordUsage(writer, "sess_a", [{ id: "gen_1", tokensOut: 5 }])
    recordUsage(writer, "sess_b", [{ id: "gen_1", tokensOut: 7 }])
    await writer.close("sess_a")
    await writer.close("sess_b")

    expect(readLines("sess_a").map((r) => r.tokensOut)).toEqual([5])
    expect(readLines("sess_b").map((r) => r.tokensOut)).toEqual([7])
  })
})
