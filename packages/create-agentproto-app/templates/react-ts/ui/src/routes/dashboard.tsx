import { useEffect, useRef, useState } from "react"
import { useMcpConnection, useMcpTool, useMcpToolMutation } from "@agentproto/sdk/client/react"

interface AppRunError {
  agentId?: string
  error?: string
}

interface AppRunResult {
  appRunId: string
  model?: string
  sessions?: { sessionId: string; agentId?: string }[]
  errors?: AppRunError[]
}

interface RunStatus {
  error?: string
  activity?: { state: string; message?: string; reason?: string }
  sessions?: { activity?: { state: string; message?: string; reason?: string } }[]
}

interface SessionRecap {
  lastOutputText?: string
  model?: string
}

const exampleQuestions = [
  "What can you do?",
  "Explain APIs in plain English.",
  "Suggest a small app.",
]

export function DashboardRoute() {
  const connection = useMcpConnection()
  const [prompt, setPrompt] = useState("")
  const [finished, setFinished] = useState(false)
  const question = useRef<HTMLTextAreaElement>(null)
  const answerCard = useRef<HTMLElement>(null)
  const run = useMcpToolMutation<AppRunResult, Record<string, unknown>>("app_run")
  const started = run.data
  const session = started?.sessions?.[0]
  const runStatus = useMcpTool<RunStatus>(
    "app_status",
    { appRunId: started?.appRunId },
    { enabled: session !== undefined && !finished, refetchInterval: finished ? undefined : 2000 },
  )
  const activity = runStatus.data?.activity ?? runStatus.data?.sessions?.[0]?.activity
  const turnFinished = activity?.state === "succeeded"
  const turnFailed = activity?.state === "error"

  useEffect(() => {
    if (turnFinished || turnFailed) setFinished(true)
  }, [turnFinished, turnFailed])

  // Read the final answer once the turn ends, without polling the transcript.
  const reply = useMcpTool<SessionRecap>(
    "session_recap",
    { id: session?.sessionId, last: 1 },
    { enabled: session !== undefined && turnFinished },
  )
  const startedError = started?.errors?.map(({ error }) => error).filter(Boolean).join("\n") || undefined
  const statusError = runStatus.error?.message
    ?? (turnFailed ? activity.message ?? runStatus.data?.error ?? activity.reason : undefined)
    ?? reply.error?.message
  const error = run.error?.message ?? startedError ?? statusError
  const thinking = run.isPending || (session !== undefined && !error && (!finished || (turnFinished && reply.isPending)))
  const canAsk = connection !== null && prompt.trim() !== "" && !thinking
  const showReply = reply.isSuccess && !thinking
  const answer = reply.data?.lastOutputText?.trim()
  const author = [session?.agentId, reply.data?.model ?? started?.model].filter(Boolean).join(" · ")

  useEffect(() => {
    if (showReply && document.activeElement !== question.current) answerCard.current?.focus()
  }, [showReply])

  return (
    <main className="app-shell">
      <header className="intro">
        <p className="app-name"><span aria-hidden="true">✦</span> __APP_NAME__</p>
        <h1>Ask your agent</h1>
        <p>Your signed-in agent answers using your own subscription.</p>
      </header>

      <form className="card composer" onSubmit={(event) => {
        event.preventDefault()
        if (!canAsk) return
        setFinished(false)
        run.mutate({ appId: "__APP_ID__", prompt }, {
          onSuccess: ({ sessions }) => {
            if (sessions?.length) setPrompt((draft) => draft === prompt ? "" : draft)
          },
        })
      }}>
        <label htmlFor="question">Your question</label>
        <textarea
          id="question"
          ref={question}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder="What would you like to know?"
          rows={3}
        />
        <button className="ask" type="submit" aria-disabled={!canAsk}>
          Ask the agent <span aria-hidden="true">↑</span>
        </button>
      </form>

      {run.isIdle && (
        <section className="examples" aria-labelledby="example-title">
          <h2 id="example-title">Try a question</h2>
          <div className="example-list">
            {exampleQuestions.map((example) => (
              <button type="button" key={example} onClick={() => {
                setPrompt(example)
                question.current?.focus()
              }}>
                {example} <span aria-hidden="true">↗</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div role="status">
        {thinking && (
          <p className="thinking"><span aria-hidden="true" /> Your agent is thinking…</p>
        )}
      </div>
      {showReply && (
        <section className="card answer" aria-labelledby="answer-title" tabIndex={-1} ref={answerCard}>
          <h2 id="answer-title">Agent reply</h2>
          {author && <p className="author">{author}</p>}
          <p className="message">{answer || "No reply was returned."}</p>
        </section>
      )}
      {run.isError && <p role="alert" className="error message">{run.error.message}</p>}
      {started?.errors?.map((failure, index) => (
        <p key={index} role="alert" className="error message">{failure.error ?? JSON.stringify(failure)}</p>
      ))}
      {statusError && <p role="alert" className="error message">{statusError}</p>}
    </main>
  )
}
