import { useEffect, useState } from "react"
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

/**
 * What a tool answers. When the page is served by the daemon, the answer of an
 * app tool arrives as an MCP result inside another one (the text of the first
 * holds the second as JSON), and the client unwraps only the outer layer: open
 * the inner ones until the data itself is left.
 */
function unwrap<T>(answer: unknown): T | undefined {
  let value = answer
  for (let depth = 0; depth < 4; depth++) {
    const text = (value as { content?: { text?: unknown }[] } | undefined)?.content?.[0]?.text
    if (typeof text !== "string") break
    try {
      value = JSON.parse(text)
    } catch {
      return undefined
    }
  }
  return value as T | undefined
}

export function DashboardRoute() {
  const connection = useMcpConnection()
  const [prompt, setPrompt] = useState("Say hello in one short sentence.")

  // The agent is whichever coding agent is installed and signed in on this
  // machine (see `model: auto` in its AGENT.md): no model or key to set here.
  const run = useMcpToolMutation<unknown, Record<string, unknown>>("app_run")
  const started = unwrap<AppRunResult>(run.data)
  const sessionId = started?.sessions?.[0]?.sessionId
  // `app_status` says when the work is over; both polls stop then, after one
  // last read of the reply (the two polls are not in step).
  const [finished, setFinished] = useState(false)
  const runStatus = useMcpTool<unknown>(
    "app_status",
    { appRunId: started?.appRunId },
    { enabled: started?.appRunId !== undefined && !finished, refetchInterval: finished ? undefined : 2000 },
  )
  const state = unwrap<RunStatus>(runStatus.data)?.sessions?.[0]?.activity?.state
  const reply = useMcpTool<unknown>(
    "agent_output",
    { sessionId, lastN: 200, clean: true },
    { enabled: sessionId !== undefined, refetchInterval: finished ? undefined : 2000 },
  )
  const refetchReply = reply.refetch
  useEffect(() => {
    if (state === "succeeded" || state === "error") {
      setFinished(true)
      void refetchReply()
    }
  }, [state, refetchReply])
  // A new run starts a new wait.
  useEffect(() => {
    if (started?.appRunId !== undefined) setFinished(false)
  }, [started?.appRunId])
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
