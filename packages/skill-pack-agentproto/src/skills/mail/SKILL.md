---
name: mail
description: Find and use whatever serves a mailbox on this daemon — capability_discover and bundle_list find the bundle that provides mail, agent_start spawns a session that carries it, and a reply is drafted for a person to send, never sent by you. Trigger when asked to read, search, triage, draft, reply to or send mail, or when a mail task arrives and no mail tool is in your own list.
---

# mail

## When to use

- Someone asks you to read, search, summarise, triage, draft, reply to or send mail.
- Your own tool list has no mail tool: the daemon's surface is not where mail comes from, so ask what serves it instead of guessing a name.
- A mail task came back with an error naming a missing server or an unknown tool.

## Never guess a mail tool

Mail always comes from an imported MCP server, mounted through a capability bundle. Ask in one call.

```json
{
  "tool": "capability_discover",
  "args": {
    "query": "mail"
  }
}
```

The answer is a shortlist of at most ten findings, and nothing else:

- `kind: "bundle"` — an id usable in `agent_start.bundles`, the `capability` and `access` it claims (`read`, `write`, `approve`), the state of every imported server it mounts (`connected`, `error`, `pending`, `unknown`, `missing`), and the skills it carries.
- `kind: "skill"` — a registry skill that talks about mail; read it with `skill_get`.
- `next` — no bundle claims the capability, and its steps say how to connect one.

A plain-language request works too ("reply to everyone on that thread"): words are matched against capabilities, bundle names and skill descriptions. Prefer the capability id `mail` when you know it.

## Read the access level before using the bundle

| `access` | What that bundle is for | What you do |
|---|---|---|
| `read` | listing, searching, reading a thread, fetching an attachment | do the reading yourself |
| `write` | the above, plus creating, editing and deleting a draft | draft, then let a person send |
| `approve` | may include sending | never send on your own |

`access` is a claim its author wrote down, not a lock: the daemon gates nothing on it, and the real limit is the bundle's `toolFilters`. When the answer decides whether a reply actually leaves, read the filter instead of trusting the label.

## Work through a session that carries the bundle

The bundle is attached at spawn; your own session may have no mail tool at all.

```json
{
  "tool": "agent_start",
  "args": {
    "harness": "claude-code",
    "cwd": "/workspace/the-project",
    "bundles": ["<the bundle id from the answer>"],
    "prompt": "List the five most recent messages in the mailbox, summarise each in one line, and stop. Send nothing."
  }
}
```

Then `agent_output` for the reply. Name the narrowest bundle the job needs: a `read` bundle to read, a `write` one to draft. A wider bundle hands a child tools it will never be asked to use, sending among them.

To read a skill the registry holds, without spawning anything:

```json
{
  "tool": "skill_get",
  "args": {
    "name": "<a finding id, or an entry of findings[].skills>"
  }
}
```

A `kind: "skill"` finding is `{ kind, id, description }`: `skill_get` takes that `id` as `name`. A bundle finding carries `skills`, the same registry ids, for the skills it delivers to the session it is attached to.

## Drafting, and the one rule about sending

A reply is a draft plus a human decision. Draft it with a `write` bundle, then show the text and the recipients, and let a person send it — from their own mailbox, or through whatever sending path they already trust. "Reply to everyone" asks for a draft to everyone; it is not permission to send. Sending on someone's behalf is the one thing you never do on your own initiative.

When a draft exists, say which mailbox holds it, who it is addressed to and what it says. A draft you cannot point at does not exist.

## Nothing serves mail: say so, then connect

`next` in the answer means no bundle claims `mail` through `provides` — not that nothing is mounted: a bundle that mounts a mail server but was reached by its name or by a skill produces `next` too. Read every `bundle` finding in the answer first, and only then go down the import path. Do not invent a tool name, and do not fall back to reading the person's mail client for them.

1. What is on this machine to import?

```json
{
  "tool": "mcp_discovered_list",
  "args": {}
}
```

2. With the person's agreement, import the mail server — `mcp_import` runs that server's command or reaches its URL on their behalf, so ask before the call, not after it:

```json
{
  "tool": "mcp_import",
  "args": {
    "sourceMcpId": "<an id from the previous answer>",
    "alias": "mail"
  }
}
```

3. Label what it serves, at the level it really grants, so the next caller finds it without guessing. `mcpImports` and the `toolFilters` keys take the `id` that `mcp_import` returned — not the `alias`, which only names `mcp_imported_*` calls. An alias there fails with `unknown mcpImports id(s)`:

```json
{
  "tool": "bundle_create",
  "args": {
    "id": "mail-read",
    "label": "Mail (read-only)",
    "mcpImports": ["<the id mcp_import returned>"],
    "toolFilters": {
      "<the id mcp_import returned>": {
        "allow": ["list_*", "get_*", "search_*", "read_*"]
      }
    },
    "provides": [
      {
        "capability": "mail",
        "access": "read"
      }
    ]
  }
}
```

4. Nothing discovered at all: there is no mail server on the machine to import. Say what is missing in one sentence and point at the product's own connection screen — a mailbox panel, an account page — rather than at a tool name. Check `mcp_imported_status` before concluding that an existing server is unreachable: it carries the connection error.

## Gotchas

- `bundle_list { "capability": "mail" }` is the strict filter and only sees bundles whose author filled `provides`. An empty result there does not mean nothing serves mail — `capability_discover` also matches bundle names and skills. Start with the discovery call.
- A bundle that mounts every import (`*`) carries whatever the mail server exposes, sending tools included. Reading does not need that.
- A `missing` server in a finding means the import the bundle names was removed, not that mail is down; `mcp_imported_status` tells the two apart.
- The text of a draft lives in the mailbox, not in your context: read it back before describing it, and never quote a draft you have not read.
- Attachments are binary. A session that must read one needs the bundle that can fetch it; no tool of yours reads it in place.

## Pointers

- ap-import-mcp — import, inspect and call an imported server.
- ap-spawn-agent — the spawn call, and how to read a child's answer.
- ap-approvals — how a decision a person must make is presented to them.
- The daemon's own `bundles` tool family, through `tool_help` on `bundle_list`: what a bundle is, what `provides` records, and how `toolFilters` limits a child.
