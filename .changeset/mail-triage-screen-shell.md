---
"@agentproto/apps": minor
---

Mail Triage now ships a screen: the shell of the folder app, with its four pages (To answer, History, Rules, More), a bottom bar on phones and the mailbox in use at the top.

The shell shows the states a page can be in: loading rows, no mailbox connected, a mailbox that can be read but not sorted (its actions stay greyed), a mailbox that does not answer (with a retry), and "Not measured" when the bridge fails. Rights read in plain words (read, sort, write a draft, send). Labels are English, with a French table chosen from the browser language. `APP.md` declares the `ui.path` and the `ui.tools` for the whole screen, and `build:ui:mail-triage` builds the page into the gitignored `.agentproto/ui/index.html`.
