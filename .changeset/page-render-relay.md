---
"@agentproto/runtime": minor
---

`page_render` renders a page to a PNG or a PDF outside the agent's sandbox: the daemon launches its own `chrome-headless-shell`, with a throwaway profile it deletes when the call ends, and moves the file into the calling session's working directory. A sandboxed agent therefore needs neither a browser path nor a flag — the launch that used to abort inside its own sandbox and make the user's machine show a crash dialog is no longer the way to take a screenshot.

The tool takes a source (an HTML file in the session's working directory, or an http(s) URL), a format, and an output file name. It refuses rather than guesses, with named errors: a path outside the working directory, a credential folder, a file the caller's node scope hides, a page that is not HTML, a page over 5 MB, an address that is local or private, credentials in a URL, a port 22/23/6379, a URL a session confined without a network would reach, an existing output file, a rendered file over 20 MB, a timeout. The daemon resolves every name itself and follows the page's HTTP redirects before the browser starts, refusing a chain that lands on a private address, and pins the addresses it cleared for the launch.

One render at a time per session (a second waits, then `render:busy`) and ten per minute (`render:rate_limited`). Two operator settings, in `defaults.render`: `allowPrivateUrls` (false) to render pages a development server on this machine serves, and `disabled` (false) to leave the tool out entirely.
