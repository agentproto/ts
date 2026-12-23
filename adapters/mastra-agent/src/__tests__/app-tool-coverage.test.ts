/**
 * Proves that every tool id `@agentproto/apps`' media-viewer app declares on
 * its agents (`agent.tools`) resolves against this adapter's workspace
 * toolset. That's the pluggable-registry contract: an app built for this
 * adapter shouldn't silently drop tools (see
 * `packages/bridge/src/build-agent.ts` drop/throw behavior when a tool ref
 * doesn't resolve).
 *
 * media-viewer's `cataloger` agent is the app that shipped the original bug
 * this test guards against: its AGENT.md mixes both tool-id vocabularies
 * (`list_dir`/`read_file` alongside `file_info`), and `file_info` had no
 * matching workspace tool — it silently dropped, so the model never saw it
 * even though AGENT.md declared it.
 *
 * mail-triage's `mailbox_*` tool ids are a known, deliberate gap — a mailbox
 * integration this adapter has no tools for — so that app is excluded here
 * rather than faked. (A declared-but-unresolved tool no longer silently
 * drops, though — see `default-agent.ts`'s `resolveTool` and
 * `makeUnwiredToolStub`: it still resolves, to a stub that fails fast and
 * clearly instead of hanging.)
 */
import { mediaViewer } from "@agentproto/apps/media-viewer"
import { refKey } from "@agentproto/app"
import { describe, expect, it } from "vitest"
import { makeWorkspaceTools } from "../workspace-tools.js"

describe("media-viewer tool ids resolve against the mastra-agent workspace toolset", () => {
  it("every agent tool has a matching workspace tool (regression: file_info used to silently drop)", () => {
    const tools = makeWorkspaceTools({ cwd: process.cwd(), allowExec: true })

    const declaredIds = new Set(
      mediaViewer.agents.flatMap((entry) => (entry.agent.tools ?? []).map((ref) => refKey(ref))),
    )
    expect(declaredIds.size).toBeGreaterThan(0)
    expect(declaredIds.has("file_info")).toBe(true)
    for (const id of declaredIds) {
      expect(tools[id], `tool '${id}' should resolve in the mastra-agent workspace toolset`).toBeDefined()
    }
  })
})
