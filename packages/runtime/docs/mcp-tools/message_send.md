# message_send

Send a typed message to a tree neighbour — `to: "parent"` or a session id of
your parent or one of your direct children — or, while the operator leaves
`defaults.messaging.allowSameWorkspace` on (the default), to any session of
your own workspace, or to any session whose workspace sits in the same
`defaults.messaging.peerGroups` group as yours.

`to: "label:<label>"` addresses the single LIVE session carrying that
operator-assigned label (it survives a restart that changes the session id);
the same permission rules then apply to the session it resolves to.
`to: "title:<text>"` addresses one Claude Desktop conversation by title (an
ambiguous title is refused with the candidates).

A message you received may carry a declared `reply-address` (e.g. `cc:<id>`
from the shared Claude Desktop identity): answer it with `to` set to that
address and `replyTo` set to the message id — the reply is admitted for that
address only, delivered labelled unverified and capped at steer.

The daemon attests the sender (you) in the header the recipient sees; you never
set it. Not a delegation tool: it reaches only neighbours and grants no
control. If the recipient is blocked in `inbox_wait` it gets the message as that
call's result; otherwise it lands in its inbox and — unless `fyi` — arrives as
its own turn.
