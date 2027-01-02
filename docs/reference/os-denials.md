# macOS privacy denials

On macOS, agents started by the daemon run without a window, so the system
refuses most protected accesses without asking anyone. The agent only sees
`EPERM` / "Operation not permitted".

The daemon watches for the refusals that really block an agent's work and
tells that agent and asks the owner. It never grants anything: only the owner
can change a macOS privacy setting, on the Mac itself.

## How it works

- One read-only `log stream` child, filtered by the system log to the privacy
  daemon's request lines. No permission is asked and nothing is written.
- A request is kept only when it was a real access (not a pre-flight check)
  and was refused.
- Updaters of other products, system background jobs and services with no
  visible effect are counted in one digest line a day in the daemon log.
- The program is traced to an agent session from the process tree
  (the adapter's pid, or the session marker in its environment). No session:
  digest only.
- The session must also show a new "not permitted" tool result within 10
  seconds. The log names the program, never the file, so the failing tool is
  the proof that work was blocked.
- The tail of every live session is read the moment the denial arrives, before
  the session is identified, and a failure counts when it appears more times
  than before (so an identical repeat counts too). A tool result that landed
  before the log line reached the daemon cannot be matched.
- One notice per (session, service, program) per 24 hours, the program being
  told apart by the full paths of the accessing and responsible programs, so two
  programs of the same name never hide each other. A program whose path the log
  does not give is never held back. This survives a daemon restart, in one
  private file (`os-denials.json` under the daemon home) that holds hashed keys
  only.
- A job started with `launchctl submit` hangs off launchd and carries no
  session marker: it is traced by its label (`sh.agentproto.<session>.` in
  front of it, or the one live session whose own output shows that label in a
  `launchctl` command).
- At start the last 5 minutes of the log are read once, for the daily digest
  only. An old denial can no longer be matched with a tool result.
- The notice shows a fixed label for the service and a file name only (no
  directory), reduced to a safe alphabet and bounded.

## The owner's card

A refusal that reaches an agent also opens an approval request of the kind
`os-permission`, delivered by whatever channels the host enabled for approvals.

- The daemon writes it. It shows who is blocked (the session id and a listed
  adapter name, never a label), the service and the program. A program or
  adapter name is printed only when it is on a closed list in the code; any
  other program reads "an unrecognised program". Unrecognised programs are told
  apart by a fingerprint of their path, which is never printed.
  The kind is reserved: the approval tools and `POST /approvals` cannot open it.
- It is `personal`: only the owner, on a channel that verifies who answers, can
  decide it. Without such a channel (see `approvals.humanTelegramIds` and
  [approvals](./approvals-aip7.md)) no card is opened, and the daemon log says
  why once. No session can answer, consume or cancel it as its own.
- One card per (program, service), the program being the one macOS holds
  responsible. Every agent blocked by the same couple waits on that card and
  hears the answer.
- **Approve** opens the matching System Settings pane on the Mac and tells the
  waiting agents. Nothing is ticked: the switch is turned on by hand.
- **Refuse** tells them to find another way. So does a card that expires or is
  cancelled with no answer.
- Once answered, the same couple is not asked again for 24 hours; an agent
  blocked meanwhile is told the answer. Refused
  twice, not for 30 days. Both survive a restart.
- New cards are bounded: at most 3 pending per session that raised them, and
  10 in 24 hours for the whole host. Past that no card is sent and the agent is
  told to take another way.
- The pane anchors are Apple's and undocumented; an unknown one opens Privacy &
  Security at its top.

## Settings

`AGENTPROTO_OS_DENIALS=off` (also `0`, `false`, `no`) turns it off. On any
other platform it does nothing.

If sessions run but the log reader has been silent for 24 hours, the daemon
log says so: the log format is Apple's and undocumented.
