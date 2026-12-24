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

## The unified list

`readInbox(body)` reads `GET /approvals/inbox` (approvals, held harness permissions and questions in one list) into `InboxPage`: each entry keeps the answer route the daemon named, its reason and state, and an approval is given back as an `ApprovalItem` (`approvalsOfInbox`) for the list component. An entry of a source it does not know is kept and `decidedBy` is read as the object the daemon sends (`kind`, optional `operator` and `channel`). Nothing here throws, and an unreadable list is never shown as an empty one: a body that is not a list gives `malformed: true`, entries that could not be read are counted in `unreadable`, and options without an id are added to `moreOptions` (each field is absent when all read well). An entry that is listed but whose content could not be read (an approval, or the held prompt of a permission or a question) stays in `items` with `unreadableContent: true`, so a page shows it as unreadable and not as empty; it is not counted in `unreadable`, which counts only entries absent from `items`. A held prompt is read for `harness-permission` and `question` only; an entry of any other source keeps its common fields and no prompt. `inboxUnavailable(status)` tells a daemon too old to have the list (404) from a refusal (403). It reads only; nothing here decides.

### Without React, and a request whose content is withheld

`@agentproto/approval-ui/read` is an entry with no React: the readers (`readInbox`, `readApproval`, `inboxUnavailable`), the labels and the text cleaners, for a page that renders by itself. An `ApprovalItem` keeps `appId` (the app the request names) and `withheld` (any text; the daemon writes `app_isolated`) when the daemon listed a request but left its content out for this reader, because the app is served on its own address: the title, preview and requester are then absent, and a page says to open the request in the app and never shows an empty title.

## What is on screen

- One request component, two variants: a card (`ApprovalCard`, in lists and docks) and the full reading page (`ApprovalPage`, "View", also usable as a messenger mini-app page).
- The four facts stay apart: the subject, who can stop it (control), why it exists (reason) and its state. A fact the daemon did not give reads `unknown`.
- The origin says whether the daemon verified it. A request without a verified origin is never hidden by a list filter.
- A category, state, control, reason or origin type this version does not know is shown as it is; the request never disappears.
- The state is always words plus a glyph, never colour alone.

## What the app decides

- `onDecide` is the only way a decision leaves the package. One decision at a time: a second click while one is in flight, or after one was sent, sends nothing. A failure never retries by itself.
- `denyReason` (off by default) adds an optional "Reason for denying" text field. `onDecide(approval, decision, { reason })` then gets the third argument for a deny only, when the text is not empty after cleaning; otherwise it is called with two arguments, exactly as without the prop. An approve never carries a reason, whatever was typed. The text is one clean line (hidden characters removed, whitespace folded) of at most 500 characters, the same bound as the other reasons the daemon records; it is rendered as text only and never logged. It is cleared when the card is reused for another request and kept after a failure that can be retried. Escape in the field does not close the page, and Enter sends nothing. The reason only arrives if the app has a path that carries it: today the daemon's HTTP decision routes (`POST /approvals/:id/decision` and the channel routes) read only `decision`, so an app that goes through them must leave `denyReason` off, or the typed text is lost without any message.
- No button exists for an action the app did not give (`onDecide`, `onOpen`, `onClose`, `extraActions`).
- The package holds no ticket, token or secret, writes nothing to the URL or to browser storage, and never re-reads a one-time ticket in the background.
- Text from the requester is rendered as text (never HTML); bidirectional controls and invisible characters are removed; very long text is cut; links are shown only when they are `https:`.

## Texts

English by default. Pass `labels` (a partial table keyed like `DEFAULT_LABELS`) to any component to replace any text; a missing key keeps its English text. Dates follow the `locale` prop.

## Theme

`styles.css` reads CSS variables and falls back to the `@agentproto/app-shell` tokens (`--color-*`, `--space-*`, `--rounded-*`), then to a built-in palette. Light by default, dark with `prefers-color-scheme` or `data-mode="dark"` on an ancestor. Override any `--apui-*` variable to restyle. Laid out to read at 320 px.

## What a card shows, and what it withholds

- The facts the daemon states (what, who asked, who can stop it, why, state) come first. What the requester wrote (summary, sections, links, files) sits below, in its own region, "Details from the request", so a section titled "Control" cannot pass for the daemon's control.
- A card with an `onOpen` shows a bounded preview and counts what it leaves out (sections, shortened texts, links, files). The compact bounds fit a card the daemon wrote at its own caps (20 sections of about 600 characters). Keys of the preview that the convention does not read are counted on the full page only, since no page shows them. When anything is left out it offers Deny and View but **no Approve**: Approve is offered on the full page. A card with no `onOpen` shows everything it can and keeps Approve.
- A shortened text says so in words ("(shortened)").
- The origin filter has an "Unverified origin" option that lists only the requests without a verified origin. Any other filter keeps them on the list.

## `@agentproto/reach`

The preview is parsed by `@agentproto/reach/preview`, the browser-safe sub-path of the one parser every channel uses. This package then applies its own, stricter display rules (https links with no credentials, bounded text).
