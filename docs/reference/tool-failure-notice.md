# Repeated tool failure notice

When a session reports the same tool failing repeatedly in one turn with the
same error class, the runtime emits one notice to the agent and records the
streak on the session state.

## Behavior

- Detection reads `tool-result` events where `isError: true`, matched to the
  earlier `tool-call` for the tool name.
- A streak counts consecutive failures of the same tool with the same classified
  error class (`auth`, `not-found`, `permission`, `rate-limit`, `timeout`,
  `network`, `unavailable`, `validation`, `unknown`).
- At the configured threshold (default `3`) the runtime:
  - emits a `session:tool-failure-streak` event with the tool name, error
    class, count, and threshold (no tool output or arguments);
  - sends one in-session notice telling the agent to stop retrying the same
    call, change approach, or report the failure.
- The streak resets on a successful result for that tool, on a different
  failure, on a new turn, or when the session is forgotten. After reset a
  `session:tool-failure-streak-cleared` event is emitted when a streak was
  active.
- Notify only: this never kills the session and never blocks a tool.

## Configuration

```json
{
  "sessions": {
    "toolFailureNotice": {
      "enabled": true,
      "threshold": 3
    }
  }
}
```

- `sessions.toolFailureNotice.enabled` (boolean, default `true`): enable or
  disable the notice.
- `sessions.toolFailureNotice.threshold` (positive integer, default `3`):
  consecutive same-tool, same-error-class failures before the notice.
