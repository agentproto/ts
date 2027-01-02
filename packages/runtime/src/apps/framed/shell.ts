/**
 * A framed app screen (`apps.framed`): the page at the app's usual address is written by the daemon, and the app's own HTML runs inside
 * it in a sandboxed frame with an opaque origin (`srcdoc`, no `allow-same-origin`), under its own CSP.
 *
 * The frame speaks the MCP Apps protocol to the shell over `postMessage`, the same bridge a `ui://` resource uses. The shell answers a
 * closed list of methods: `tools/call` goes to THIS app's `tool-call` route (which judges it as for any screen), `ui/open-link` shows the
 * full address of an http(s) page of another site, for the person to open or not. It takes no app id, address or header from the frame.
 *
 * A `srcdoc` document takes its base address from its parent: the shell drops the query and the fragment of its own address before it
 * creates the frame.
 */

import { buildCspPolicy } from "@agentproto/mcp-app-host/csp"
import { injectMcpAppBridge } from "../ui-apps.js"

/** The same tokens a restricted MCP App view gets (`MCP_APP_SANDBOX` in `@agentproto/mcp-app-host`): never `allow-same-origin`. */
export const FRAMED_SANDBOX = "allow-scripts allow-forms"

/** The directive the shell adds to its own response: the frame cannot be navigated to another address. It does not stop the `srcdoc`
 *  frame itself, which has no address to check: `app-framed-browser.test.ts` runs the app under it in a real Chromium, in CI too. */
export const FRAMED_SHELL_CSP = "frame-src 'none'"

/** Served for a worker script or update request of a framed app (`Service-Worker: script`): a worker the app registered before it was
 *  framed replaces itself with this one, which unregisters and reloads its pages. It answers no fetch. */
export const FRAMED_RETIRE_WORKER = `self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim().then(function () { return self.clients.matchAll({ type: "window" }); }).then(function (pages) {
    return self.registration.unregister().then(function () {
      return Promise.all(pages.map(function (page) { return page.navigate(page.url).catch(function () {}); }));
    });
  }));
});
`

export interface FramedCsp {
  connectDomains?: readonly string[]
  resourceDomains?: readonly string[]
}

const LOCAL_HOST_RE = /^(localhost|.*\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:[0-9a-f.:]+\])$/

/** A source the app declared is kept only when it names a remote host over TLS: never this daemon, a loopback name or a bare scheme. */
export function isRemoteSource(source: string, daemonHosts: readonly string[]): boolean {
  const m = /^(?:https|wss):\/\/(\[[0-9a-fA-F:.]+\]|(?:\*\.)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?::(?:\d+|\*))?(?:\/[^\s;,'"]*)?$/i.exec(source)
  if (!m) return false
  const host = m[1]!.toLowerCase()
  if (LOCAL_HOST_RE.test(host)) return false
  return !daemonHosts.some((h) => {
    const name = h.toLowerCase().replace(/:\d+$/, "")
    return name !== "" && (host === name || (host.startsWith("*.") && name.endsWith(host.slice(1))))
  })
}

const escapeAttr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** The document the frame runs: the policy comes first, before any byte of the app, then the app's HTML with the postMessage bridge.
 *  `webrtc 'block'` is for the browsers that enforce it; a CSP does not stop every way out for data. */
export function buildFramedDocument(appHtml: string, opts: { csp?: FramedCsp; daemonHosts: readonly string[] }): string {
  const keep = (list: readonly string[] | undefined): string[] => (list ?? []).filter((s) => isRemoteSource(s, opts.daemonHosts))
  const policy = `${buildCspPolicy({ connectDomains: keep(opts.csp?.connectDomains), resourceDomains: keep(opts.csp?.resourceDomains) })}; webrtc 'block'`
  return (
    `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttr(policy)}">` +
    injectMcpAppBridge(appHtml.replace(/^\uFEFF/, ""))
  )
}

/** The shell's script. It reads the frame document from `#doc`, cleans the address, then creates the frame. Exported for the tests, which run it against a fake window. */
export function framedShellScript(toolTarget: string): string {
  return `(function () {
  var source = JSON.parse(document.getElementById("doc").textContent);
  function scrub() { history.replaceState(null, "", location.origin + location.pathname); }
  scrub();
  window.addEventListener("hashchange", scrub);
  var frame = document.createElement("iframe");
  var loads = 0, closed = false, asking = null;
  var toolTarget = ${JSON.stringify(toolTarget).replace(/</g, "\\u003c")};
  function send(message) { if (!closed && frame.contentWindow) frame.contentWindow.postMessage(message, "*"); }
  function ok(id, result) { send({ jsonrpc: "2.0", id: id, result: result }); }
  function fail(id, code, message) { send({ jsonrpc: "2.0", id: id, error: { code: code, message: message } }); }
  function requestId() {
    var bytes = new Uint8Array(16), id = "";
    window.crypto.getRandomValues(bytes);
    for (var i = 0; i < bytes.length; i++) id += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return id;
  }
  function callTool(id, params) {
    var name = params.name, args = params.arguments === undefined ? {} : params.arguments;
    if (typeof name !== "string" || !name || args === null || typeof args !== "object" || Array.isArray(args)) return fail(id, -32602, "tools/call: a tool name and an arguments object are required");
    fetch(toolTarget, { method: "POST", headers: { "content-type": "application/json" }, redirect: "error", body: JSON.stringify({ tool: name, args: args, requestId: requestId() }) })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (body) {
          if (!res.ok || body === null) return fail(id, -32000, (body && (body.message || body.error)) || ("tool-call failed: HTTP " + res.status));
          ok(id, body);
        });
      })
      .catch(function () { fail(id, -32000, "tool-call failed: the daemon could not be reached"); });
  }
  function openLink(id, params) {
    var url;
    try { url = new URL(String(params.url)); } catch (_) { url = null; }
    var local = url && /^(localhost|.*\\.localhost|127\\.[0-9.]+|0\\.0\\.0\\.0|\\[.*\\])$/i.test(url.hostname);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.host === location.host || local) return fail(id, -32602, "ui/open-link: only a link to another site");
    if (asking) return fail(id, -32000, "ui/open-link: another link is waiting for an answer");
    ask(url.href);
    ok(id, {});
  }
  // The person opens it, by their own click on the address in full.
  function ask(href) {
    var bar = document.createElement("div"), text = document.createElement("p"), link = document.createElement("a"), cancel = document.createElement("button");
    function close() { bar.remove(); asking = null; }
    bar.id = "ask";
    text.textContent = "This app asks to open: " + href;
    link.textContent = "Open";
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.addEventListener("click", function () { setTimeout(close, 0); });
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", close);
    bar.appendChild(text);
    bar.appendChild(link);
    bar.appendChild(cancel);
    document.body.appendChild(bar);
    asking = bar;
  }
  window.addEventListener("message", function (event) {
    if (closed || event.source !== frame.contentWindow || event.origin !== "null") return;
    var m = event.data;
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return;
    if (m.id === undefined || m.id === null) return;
    var params = m.params && typeof m.params === "object" ? m.params : {};
    if (m.method === "ui/initialize") return ok(m.id, { protocolVersion: "2026-01-26", hostInfo: { name: "agentproto-framed", version: "1.0" }, hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] } });
    if (m.method === "ping") return ok(m.id, {});
    if (m.method === "tools/call") return callTool(m.id, params);
    if (m.method === "ui/open-link") return openLink(m.id, params);
    fail(m.id, -32601, m.method + " is not available on a framed screen");
  });
  // The frame loads once. A second load is another document: it gets no bridge.
  frame.addEventListener("load", function () {
    if (++loads < 2) return;
    closed = true;
    asking = null;
    frame.remove();
    document.body.textContent = "This app left its frame. Reload the page to open it again.";
  });
  frame.id = "app";
  frame.title = document.title;
  frame.setAttribute("sandbox", ${JSON.stringify(FRAMED_SANDBOX)});
  frame.srcdoc = source;
  document.body.appendChild(frame);
})();`
}

/** The page served at the app's address. `headTags` are the daemon's own install tags (manifest, icons). The frame document is data here:
 *  with every `<` escaped it cannot close its element. */
export function buildFramedShell(opts: { title: string; headTags: string; frameDocument: string; toolTarget: string }): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${opts.headTags}` +
    `<title>${escapeAttr(opts.title)}</title><style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}` +
    `#ask{position:fixed;left:0;right:0;bottom:0;padding:12px 16px;background:#fff;color:#000;border-top:2px solid #000;font:14px system-ui,sans-serif;overflow-wrap:anywhere}` +
    `#ask a,#ask button{margin-right:16px;font:inherit}</style></head><body>` +
    `<script type="application/json" id="doc">${JSON.stringify(opts.frameDocument).replace(/</g, "\\u003c")}</script>` +
    `<script>${framedShellScript(opts.toolTarget)}</script></body></html>`
  )
}
