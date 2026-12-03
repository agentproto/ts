# session_tree

Return the orchestrator session hierarchy as a nested tree. Each root is a
session with no parent (or whose parent is outside the visible scope); its
`children` array holds direct sub-sessions, recursively. Each node carries
`id`, `label`, `status`, `depth`, `harness` (and the deprecated `adapterSlug`),
`parentSessionId`, `continuedFrom` (set when the node was spawned by
`session_continue_fresh` — a checkpoint-handoff edge distinct from tree
nesting: the node is the SOURCE session's sibling, not its child) and
`isOrchestrator`.

Review-lane / workflow-stage roots (`review:*`/`wf:*` labels, or origin
`review`/`workflow`) collapse under one synthetic parent per checkout
(`{ id: "reviews:<key>", synthetic: true, children: [...] }`); that node is NOT
a session — never focus/prompt/kill it.

A scoped orchestrator token sees only its own subtree; the root `/mcp` endpoint
sees the whole daemon tree.

## Navigation

Pass `nodeId` + `direction` together to fetch one slice instead of the whole
dump:

- `children` → `{ children: SessionTreeNode[] }`
- `parent` → `{ parent: SessionTreeNode | null }`
- `siblings` → `{ siblings: SessionTreeNode[] }`
- `ancestors` → `{ ancestors: SessionTreeNode[] }` (nearest first)
- `descendants` → `{ tree: SessionTreeNode[] }`

`depth` caps how many levels `children`/`ancestors`/`descendants` walk. Passing
only one of `nodeId`/`direction` is a validation error.
