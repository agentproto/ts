# permissions_respond

Resolve a permission request parked by a permission-hold session (see
`permissions_list`).

- `decision:"approve"` selects an allow option (allow-always when
  `scope:"always"` is offered, else allow-once).
- `decision:"deny"` selects a reject option, or cancels the request when none
  is offered.
- An explicit `optionId` overrides the decision→option mapping.

The agent's turn unblocks with the chosen outcome. Errors clearly on an
unknown/already-resolved id.

A harness question with `question.fields` (radio/checkbox/free text, possibly
several questions) is answered with `answers`, keyed by field id:
`{ selected: [...] }` for single/multi choice (plus `text` for the free-text
"Other"), `{ text }` for a text field, `{ value }` for boolean/number.
`decision:"deny"` skips it.
