# @agentproto/approval-ui

Unbranded React components for an approval request. The package is **private for now**: nothing is published to npm from it yet.

It shows what the daemon already serves (`GET /approvals`, each record with its derived `view`, and the `preview.summary` / `preview.sections` convention). It derives nothing itself and reaches nothing: the app passes the data and the functions.

```tsx
import "@agentproto/approval-ui/styles.css"
import { ApprovalList, ApprovalPage, readApprovalList } from "@agentproto/approval-ui"

const approvals = readApprovalList(await (await fetch("/approvals?status=pending")).json())

<ApprovalList
  approvals={approvals}
  onOpen={a => navigate(a.id)}
  onDecide={async (approval, decision) => {
    // The app talks to the daemon and maps its own outcome.
    return { ok: true } // or { ok: false, reason: "forbidden" | "not-found" | "elsewhere" | "retry" }
  }}
  onRefresh={reload}
/>
```

## What is on screen

- One request component, two variants: a card (`ApprovalCard`, in lists and docks) and the full reading page (`ApprovalPage`, "View", also usable as a messenger mini-app page).
- The four facts stay apart: the subject, who can stop it (control), why it exists (reason) and its state. A fact the daemon did not give reads `unknown`.
- The origin says whether the daemon verified it. A request without a verified origin is never hidden by a list filter.
- A category, state, control, reason or origin type this version does not know is shown as it is; the request never disappears.
- The state is always words plus a glyph, never colour alone.

## What the app decides

- `onDecide` is the only way a decision leaves the package. One decision at a time: a second click while one is in flight, or after one was sent, sends nothing. A failure never retries by itself.
- No button exists for an action the app did not give (`onDecide`, `onOpen`, `onClose`, `extraActions`).
- The package holds no ticket, token or secret, writes nothing to the URL or to browser storage, and never re-reads a one-time ticket in the background.
- Text from the requester is rendered as text (never HTML); bidirectional controls and invisible characters are removed; very long text is cut; links are shown only when they are `https:`.

## Texts

English by default. Pass `labels` (a partial table keyed like `DEFAULT_LABELS`) to any component to replace any text; a missing key keeps its English text. Dates follow the `locale` prop.

## Theme

`styles.css` reads CSS variables and falls back to the `@agentproto/app-shell` tokens (`--color-*`, `--space-*`, `--rounded-*`), then to a built-in palette. Light by default, dark with `prefers-color-scheme` or `data-mode="dark"` on an ancestor. Override any `--apui-*` variable to restyle. Laid out to read at 320 px.

## `@agentproto/reach`

The preview is read with the same convention as `reachContentFromPreview`, re-implemented here because that package cannot be loaded in a browser as it is (its entry file imports `node:fs/promises` and ships as one bundle).
