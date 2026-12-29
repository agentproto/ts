import { useEffect, useState } from "react"
import { useMcpConnection, useMcpTool, useMcpToolMutation } from "@agentproto/sdk/client/react"

interface AppRunError {
  agentId?: string
  error?: string
}

interface AppRunResult {
  appRunId: string
  sessions?: { sessionId: string }[]
  errors?: AppRunError[]
}

interface RunStatus {
  sessions?: { activity?: { state?: string } }[]
}

// `session_recap` carries the agent's final answer apart from the prompts it
// was given and the session's log, so the page shows the answer alone.
interface SessionRecap {
  lastOutputText?: string
}

export function DashboardRoute() {
  const connection = useMcpConnection()
  const [prompt, setPrompt] = useState("Say hello in one short sentence.")

  // The agent is whichever coding agent is installed and signed in on this
  // machine (see `model: auto` in its AGENT.md): no model or key to set here.
  const run = useMcpToolMutation<AppRunResult, Record<string, unknown>>("app_run")
  const started = run.data
  const sessionId = started?.sessions?.[0]?.sessionId
  // `app_status` says when the work is over; both polls stop then, after one
  // last read of the reply (the two polls are not in step).
  const [finished, setFinished] = useState(false)
  const runStatus = useMcpTool<RunStatus>(
    "app_status",
    { appRunId: started?.appRunId },
    { enabled: started?.appRunId !== undefined && !finished, refetchInterval: finished ? undefined : 2000 },
  )
  const state = runStatus.data?.sessions?.[0]?.activity?.state
  const reply = useMcpTool<SessionRecap>(
    "session_recap",
    { id: sessionId, last: 1 },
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
  const answer = reply.data?.lastOutputText?.trim() ?? ""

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
      {started?.errors?.map((failure, index) => (
        <p key={index} role="alert">{failure.error ?? JSON.stringify(failure)}</p>
      ))}
      {sessionId !== undefined && (
        <>
          <h3>Reply</h3>
          <pre>{answer !== "" ? answer : "Waiting for the agent…"}</pre>
        </>
      )}
    </section>
  )
}
