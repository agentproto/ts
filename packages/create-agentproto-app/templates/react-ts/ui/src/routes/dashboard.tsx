import { useState } from "react"
import { useMcpConnection, useMcpTool, useMcpToolMutation } from "@agentproto/sdk/client/react"

interface AppRunResult {
  appRunId: string
  sessions?: { sessionId: string }[]
  errors?: unknown
}

interface RunStatus {
  sessions?: { activity?: { state?: string } }[]
}

interface AgentOutput {
  lines?: string[]
}

/** A tool answer is either the data itself or an MCP result whose first text part holds it as JSON. */
function unwrap<T>(answer: unknown): T | undefined {
  const text = (answer as { content?: { text?: unknown }[] } | undefined)?.content?.[0]?.text
  if (typeof text !== "string") return answer as T | undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

export function DashboardRoute() {
  const connection = useMcpConnection()
  const [prompt, setPrompt] = useState("Say hello in one short sentence.")

  // The agent is whichever coding agent is installed and signed in on this
  // machine (see `model: auto` in its AGENT.md): no model or key to set here.
  const run = useMcpToolMutation<unknown, Record<string, unknown>>("app_run")
  const started = unwrap<AppRunResult>(run.data)
  const sessionId = started?.sessions?.[0]?.sessionId
  // `app_status` says when the work is over; both polls stop then.
  const runStatus = useMcpTool<unknown>(
    "app_status",
    { appRunId: started?.appRunId },
    { enabled: started?.appRunId !== undefined, refetchInterval: 2000 },
  )
  const state = unwrap<RunStatus>(runStatus.data)?.sessions?.[0]?.activity?.state
  const finished = state === "succeeded" || state === "error"
  const reply = useMcpTool<unknown>(
    "agent_output",
    { sessionId, lastN: 200, clean: true },
    { enabled: sessionId !== undefined, refetchInterval: finished ? undefined : 2000 },
  )
  const lines = unwrap<AgentOutput>(reply.data)?.lines ?? []

  return (
    <section>
      <h1>__APP_NAME__</h1>
      <p>Connection mode: {connection?.mode ?? "connecting…"}</p>
      <h2>Ask the agent</h2>
      <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={3} aria-label="Prompt" />
      <p>
        <button
          type="button"
          disabled={run.isPending || prompt.trim() === ""}
          onClick={() => run.mutate({ appId: "__APP_ID__", prompt })}
        >
          {run.isPending ? "Starting…" : "Ask the agent"}
        </button>
      </p>
      {run.isError && <p role="alert">{run.error.message}</p>}
      {started?.errors !== undefined && <pre role="alert">{JSON.stringify(started.errors, null, 2)}</pre>}
      {sessionId !== undefined && (
        <>
          <h3>Reply</h3>
          <pre>{lines.length > 0 ? lines.join("\n") : "Waiting for the agent…"}</pre>
        </>
      )}
    </section>
  )
}
