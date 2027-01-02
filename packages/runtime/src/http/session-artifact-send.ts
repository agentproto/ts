/**
 * `GET /sessions/:id/artifacts/:key/raw`: what is sent for one artifact file.
 *
 * A document load with a credential in the address gets a small page that removes it, then shows the artifact in a sandboxed frame.
 * Every other request gets the file as it is.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { ARTIFACT_FRAME_SANDBOX, artifactHeaders } from "./session-file-headers.js"

const CREDENTIAL_PARAMS = ["token", "et"]
const SCRIPTABLE_RE = /^(text\/html|text\/xml|application\/xml|[\w.-]+\/[\w.-]+\+xml)\s*(;|$)/i
const DOCUMENT_DESTINATIONS = new Set(["document", "iframe", "frame", "object", "embed"])

/** `sec-fetch-dest` says it when sent; it is not sent to every address, and then a navigation names `text/html` in `accept`. */
function isDocumentLoad(req: IncomingMessage): boolean {
  const destination = req.headers["sec-fetch-dest"]
  if (destination !== undefined) return DOCUMENT_DESTINATIONS.has(String(destination))
  return /\btext\/html\b/i.test(req.headers.accept ?? "")
}

function carriesCredential(req: IncomingMessage): boolean {
  const params = new URL(req.url ?? "/", "http://daemon").searchParams
  return CREDENTIAL_PARAMS.some((name) => params.has(name))
}

/** The artifact as text, in the encoding its type declares; UTF-8 when it declares none, or one that is not known. */
function decodeArtifact(contentType: string, bytes: Buffer): string {
  const charset = /;\s*charset=([\w.-]+)/i.exec(contentType)?.[1] ?? "utf-8"
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return bytes.toString("utf8")
  }
}

/** The page's script runs before any byte of the artifact: if the address cannot be rewritten, it throws and shows nothing. */
export function buildArtifactWrapper(document: string): string {
  const data = JSON.stringify(document).replaceAll("<", "\\u003c")
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Artifact</title>
<style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style></head><body>
<script type="application/json" id="doc">${data}</script>
<script>
(function () {
  var address = new URL(location.href)
  ${CREDENTIAL_PARAMS.map((name) => `address.searchParams.delete("${name}")`).join("\n  ")}
  var fragment = /[#&](${[...CREDENTIAL_PARAMS, "link"].join("|")})=/.test(address.hash) ? "" : address.hash
  history.replaceState(null, "", address.pathname + address.search + fragment)
  var frame = document.createElement("iframe")
  frame.setAttribute("sandbox", "${ARTIFACT_FRAME_SANDBOX}")
  frame.srcdoc = JSON.parse(document.getElementById("doc").textContent)
  document.body.appendChild(frame)
})()
</script></body></html>
`
}

export function sendArtifact(req: IncomingMessage, res: ServerResponse, contentType: string, bytes: Buffer): void {
  const headers = artifactHeaders(contentType)
  if (SCRIPTABLE_RE.test(headers["content-type"]!) && carriesCredential(req) && isDocumentLoad(req)) {
    const page = Buffer.from(buildArtifactWrapper(decodeArtifact(headers["content-type"]!, bytes)), "utf8")
    // `...headers` keeps the CSP `sandbox` on the wrapper on purpose: this response never runs on the daemon's origin. Keep it: it does
    // not block the wrapper's `history.replaceState`, which changes only query and fragment (the URL rewrite rule compares URL parts, not
    // origins). session-artifact-browser.test.ts proves it under these headers, in the real Chrome CI runs.
    res.writeHead(200, {
      ...headers,
      "content-type": "text/html; charset=utf-8",
      "content-length": String(page.length),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      vary: "accept, sec-fetch-dest",
    })
    res.end(page)
    return
  }
  res.writeHead(200, {
    ...headers,
    "content-length": String(bytes.length),
    "cache-control": carriesCredential(req) ? "no-store" : "public, max-age=31536000, immutable",
  })
  res.end(bytes)
}
