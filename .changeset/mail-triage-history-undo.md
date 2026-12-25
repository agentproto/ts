---
"@agentproto/apps": minor
---

Mail Triage's History page now shows the totals for the day, the week and the month, the health of the triage (last successful pass, passes without a report, a banner after a day without one) and one line per pass with what was filed per family, what was left and what the guard held. A value that was not measured reads "Not measured", never 0. Each pass has a detail page listing the mails filed per family, a link to the session that ran it when one matches, and an "Undo this pass" action: after a confirmation it asks the mailbox for a plan on exactly the pass's mail identifiers, applies it, then calls the new bundled `mailtriage.run.undo.record` tool, which marks the pass undone in its file and in the index without erasing anything. The run index now keeps per family counts.
