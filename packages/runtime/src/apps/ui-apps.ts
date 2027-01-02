import { APP_OPERATOR_HEADER, appOperatorUrl } from "./app-operator.js"
import { OWNER_BRIDGE_SOURCE } from "./owner-opening/bridge-script.js"
import { WINDOW_BRICK_SOURCE } from "./owner-opening/window-brick.js"
/**
 * Dynamic MCP-app panels for installed `@agentproto/app` apps that ship
 * a `ui` block (`defineApp({ ui: { html, title?, tools?, csp? } })`,
 * `app-tools.ts`'s `performInstall`). Bridges `AppRegistry` → `McpPanelApp[]`
 * so `registerMcpApps` (mcp/apps-adapter.ts) can mount them next to the
 * built-in panels (agentproto_sessions, agents_overview, ...).
 *
 * `mcpServerFactory` (index.ts) rebuilds a fresh McpServer per `/mcp`
 * request, `ping` and `tools/call` included, so listing the panels does no
 * disk work: the `ui.build` staleness check (a stat of every source file) and
 * the bundle read happen in each app's `html()`, on `resources/read`. For the
 * same reason this module never throws — a bad app record must not take
 * down every other request. A collided tool id is still skipped with a
 * `console.warn` (there's nowhere else for a second panel to live). Every
 * OTHER failure — a removed app dir, a missing/unreadable `ui.path`, a
 * failed or in-flight `ui.build` — still mounts the panel, serving a
 * readable HTML placeholder/error page in place of the real bundle
 * (app-ui-placeholder.ts) instead of skipping it outright: a `ui://`
 * resource that silently doesn't exist just shows as a JSON-RPC "resource
 * not found" in a host, which is what motivated this file's placeholder
 * page in the first place — a HOST-VISIBLE page, even a stand-in one, beats
 * a resource the host has to explain away as missing.
 */

import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { z } from "zod"
import { RUNNER_SELECT_SCRIPT } from "@agentproto/app-client/runner-select"
import { DISPLAY_MODE_SCRIPT } from "@agentproto/app-client/display-mode"
import type { AppRegistry, InstalledApp } from "./registry.js"
import { resolveAppUiBuildState } from "./ui-build.js"
import { renderAppUiBuildingHtml, renderAppUiErrorHtml } from "./ui-placeholder.js"
import type { McpPanelApp } from "../mcp/apps-adapter.js"

/** Derive the MCP tool id for an installed app's UI panel — strips the
 *  `@owner/` scope (if any) and maps every non `[a-z0-9]` character to `_`. */
export function appUiToolId(appId: string): string {
  const slug = appId.replace(/^@[^/]+\//, "").replace(/[^a-z0-9]/g, "_")
  return `app_ui_${slug}`
}

interface UiHtmlCache {
  /** Bridge-injected html for `path`, with `baseUrl`'s public-base script
   *  applied when given. The same string is returned to every caller that
   *  asks for the same (path, stamp, baseUrl). */
  get(path: string, version: string, baseUrl?: string): Promise<string>
}

/**
 * The MCP Apps wire (spec `2026-01-26`) over `postMessage` JSON-RPC, exposed
 * as `window.McpApp.connect() -> Promise<{ callTool, sendMessage,
 * updateModelContext, openLink, onTeardown }>`. No host in this stack injects
 * an SDK global into the app iframe, so every UI panel that talks through
 * `window.McpApp` (all of them — see each app's `ui.ts` under
 * `packages/apps/src`) would otherwise throw `Cannot read properties of
 * undefined (reading 'connect')` at boot. Injected here, at serve time, so
 * every installed app's panel is covered without each app shipping its own
 * copy of the bridge.
 *
 * Bridge surface:
 * - `callTool(name, args)` — JSON-RPC `tools/call`
 * - `sendMessage(content | {content, _meta?})` — JSON-RPC `ui/message`;
 *   `_meta` is forwarded as-is (host extensions such as draft-not-send).
 * - `getHostCapabilities()` — `hostCapabilities` from the `ui/initialize`
 *   result (`null` before connect; `{}` standalone).
 * - `updateModelContext({content?, structuredContent?})` — JSON-RPC
 *   `ui/update-model-context`; each call replaces the previous context.
 * - `openLink(url)` — JSON-RPC `ui/open-link` {url}
 * - `onTeardown(cb)` — register a cleanup callback invoked on
 *   `ui/resource-teardown` from the host, at which point the bridge also
 *   replies `{result:{}}` automatically.
 * - `getHostContext()` / `onHostContext(cb)` — the host context captured
 *   from the `ui/initialize` result and merged on every
 *   `ui/notifications/host-context-changed` (the notification carries only
 *   the changed keys, per the ext-apps spec).
 * - `getToolInput()` / `onToolInput(cb)` — the arguments the panel's own tool
 *   (`app_ui_<slug>`) was invoked with, from `ui/notifications/tool-input`,
 *   falling back to the tool's own result (`ui/notifications/tool-result`,
 *   which `registerMcpApps` fills with `execute()`'s return value) for a host
 *   that forwards results but not inputs. A late subscriber is replayed the
 *   last value, same as `onHostContext`. Lets an MCP-hosted panel resolve a
 *   deep link (e.g. `{view: "wallets/my-profile"}`) the way the browser-served
 *   panel resolves `location.hash`.
 * - `displayMode` — `{get, available, request, onChange, mountToggle}`, the
 *   shared controller from `@agentproto/app-client/display-mode` (also
 *   published as `window.McpApp.displayMode` once connected). It is what
 *   mounts the floating ⤢ toggle; an app that wants the control in its own
 *   header opts the floating one out (`<meta name="agentproto-display-toggle"
 *   content="none">`, or `connect({displayToggle: "none"})`) and calls
 *   `displayMode.mountToggle(el)` instead.
 */
export const MCP_APP_BRIDGE_SCRIPT = `<script>
(function () {
  window.__AGENTPROTO_UI_TRANSPORT__ = "mcp";
  if (window.McpApp) return;
  var nextId = 1, pending = {}, teardownCbs = [];
  var hostContext = null, hostContextCbs = [], hostCapabilities = null;
  var toolInput = null, toolInputCbs = [];
  function post(m) { window.parent.postMessage(m, "*"); }
  function getHostContext() { return hostContext; }
  function onHostContext(cb) {
    hostContextCbs.push(cb);
    // Replay the last context so a late subscriber isn't stuck blind.
    if (hostContext) { try { cb(hostContext); } catch (_) {} }
  }
  function setHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    // host-context-changed carries only the changed keys — merge, matching
    // the official ext-apps App behaviour.
    hostContext = Object.assign({}, hostContext || {}, ctx);
    for (var i = 0; i < hostContextCbs.length; i++) {
      try { hostContextCbs[i](hostContext); } catch (_) {}
    }
  }
  function getToolInput() { return toolInput; }
  function onToolInput(cb) {
    toolInputCbs.push(cb);
    // Replay the last known input so a late subscriber isn't stuck blind —
    // same convention as onHostContext.
    if (toolInput) { try { cb(toolInput); } catch (_) {} }
  }
  function setToolInput(input) {
    if (!input || typeof input !== "object") return;
    toolInput = input;
    for (var i = 0; i < toolInputCbs.length; i++) {
      try { toolInputCbs[i](toolInput); } catch (_) {}
    }
  }
  // A ui/notifications/tool-result carries the full CallToolResult of the
  // tool call that opened this view (spec 2026-01-26) — the same envelope
  // registerMcpApps wraps execute()'s return value in (JSON text content, or
  // structuredContent). Read as a fallback source of the tool's arguments
  // for a host that forwards results but not tool-input.
  function extractToolResultInput(result) {
    try {
      if (result && result.structuredContent && typeof result.structuredContent === "object") {
        return result.structuredContent;
      }
      var c = result && Array.isArray(result.content) ? result.content[0] : null;
      if (c && c.type === "text" && typeof c.text === "string") return JSON.parse(c.text);
    } catch (_) {}
    return null;
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (typeof m === "string") { try { m = JSON.parse(m); } catch (_) { return; } }
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === "ui/resource-teardown") {
      for (var i = 0; i < teardownCbs.length; i++) teardownCbs[i]();
      post({ jsonrpc: "2.0", id: m.id, result: {} });
      return;
    }
    if (m.method === "ui/notifications/host-context-changed") { setHostContext(m.params || {}); return; }
    if (m.method === "ui/notifications/tool-input") { setToolInput((m.params || {}).arguments); return; }
    if (m.method === "ui/notifications/tool-result") { setToolInput(extractToolResultInput(m.params)); return; }
    if (m.id != null && pending[m.id]) { var cb = pending[m.id]; delete pending[m.id]; cb(m.result, m.error); }
  });
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = function (r, err) { if (err) reject(new Error((err && err.message) || String(err))); else resolve(r); };
      post({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }
  function requestDisplayMode(mode) { return request("ui/request-display-mode", { mode: mode }); }
  // The shared toggle (@agentproto/app-client/display-mode), injected right
  // after this script. Absent only when the app ships its own
  // window.AgentprotoUI namespace, which suppresses that injection — the
  // fallback keeps window.McpApp.displayMode callable either way.
  function installDisplayMode(opts) {
    var api = { getHostContext: getHostContext, onHostContext: onHostContext, requestDisplayMode: requestDisplayMode };
    if (window.AgentprotoUI && window.AgentprotoUI.installDisplayMode) {
      return window.AgentprotoUI.installDisplayMode(api, opts);
    }
    return {
      get: function () { return (hostContext && hostContext.displayMode) || "inline"; },
      available: function () { return (hostContext && hostContext.availableDisplayModes) || []; },
      request: requestDisplayMode,
      onChange: function (cb) { onHostContext(function (c) { cb((c && c.displayMode) || "inline", c); }); return function () {}; },
      mountToggle: function () { return null; }
    };
  }
  window.McpApp = {
    connect: function (opts) {
      if (window.parent === window) return Promise.reject(new Error("no host (standalone)"));
      return request("ui/initialize", {
        appInfo: { name: "agentproto-app", version: "1.0" },
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
        protocolVersion: "2026-01-26"
      }).then(function (result) {
        // The initialize result carries the initial hostContext (displayMode,
        // availableDisplayModes, theme, safeAreaInsets) — capture it before
        // notifying the host, so the toggle renders in the right place on
        // its first paint rather than after a host-context-changed.
        if (result && result.hostContext) setHostContext(result.hostContext);
        hostCapabilities = (result && result.hostCapabilities) || null;
        post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
        var displayMode = installDisplayMode((opts && opts.displayToggle) ? { toggle: opts.displayToggle } : null);
        window.McpApp.displayMode = displayMode;
        return {
          callTool: function (name, args) { return request("tools/call", { name: name, arguments: args || {} }); },
          callAppTool: function () { return Promise.reject(new Error("callAppTool: a cross-app call is only available on a screen the daemon serves at /apps/:appId/ui, where the daemon checks the declaration; this host cannot, so nothing is sent.")); },
          callModuleRole: function () { return Promise.reject(new Error("callModuleRole: a role call is only available on a screen the daemon serves at /apps/:appId/ui, where the daemon checks the binding; this host cannot, so nothing is sent.")); },
          sendMessage: function (p) {
            var params = typeof p === "string" ? { content: p } : (p || {});
            var content = typeof params.content === "string" ? [{ type: "text", text: params.content }] : (params.content || []);
            var msg = { role: "user", content: content };
            // Host extensions ride in _meta (e.g. the draft-not-send flag).
            if (params._meta && typeof params._meta === "object") msg._meta = params._meta;
            return request("ui/message", msg);
          },
          updateModelContext: function (p) { return request("ui/update-model-context", p || {}); },
          openLink: function (url) { return request("ui/open-link", { url: url }); },
          onTeardown: function (cb) { teardownCbs.push(cb); },
          getHostContext: getHostContext,
          getHostCapabilities: function () { return hostCapabilities; },
          onHostContext: onHostContext,
          getToolInput: getToolInput,
          onToolInput: onToolInput,
          displayMode: displayMode
        };
      });
    }
  };
})();
</script>
`

/** Insert `script` right after the earliest structural opening tag the
 *  document has (`<head>`, else `<body>`, else `<html>`, else prepend), so
 *  the injected bridge is defined before any app script runs.
 *
 *  The tag name must be followed by a space or `>`: a bare `<${tag}[^>]*>`
 *  also matches `<header>` for `head` (and any `<head…>`-prefixed element or
 *  `<header>` string inside an inline script), which lands the bridge inside
 *  that element — or inside a JS string literal when the page has no real
 *  `<head>`, breaking the script and spilling its source into the page. A
 *  trailing `/` is still accepted (`<head/>`): HTML ignores it on a non-void
 *  element, so it opens a real head. */
function injectAfterStructuralTag(html: string, script: string): string {
  for (const tag of ["head", "body", "html"]) {
    const match = html.match(new RegExp(`<${tag}(?:\\s[^>]*)?/?>`, "i"))
    if (match?.index !== undefined) {
      const insertAt = match.index + match[0].length
      return html.slice(0, insertAt) + script + html.slice(insertAt)
    }
  }
  return script + html
}

/** `window.__AGENTPROTO_BASEURL__` assignment for the public base this page was
 *  reached at (origin plus any `/d/<id>` prefix), so an app builds absolute
 *  links against it instead of `location` or 127.0.0.1. `<` is escaped so the
 *  value cannot close the script. */
function publicBaseScript(baseUrl: string): string {
  return `<script>window.__AGENTPROTO_BASEURL__=${JSON.stringify(baseUrl).replace(/</g, "\\u003c")};</script>`
}

/** Apply the public base to already bridge-injected html (the cached form);
 *  a no-op when this exact assignment is already present. */
export function injectPublicBaseUrl(html: string, baseUrl: string): string {
  const script = publicBaseScript(baseUrl)
  return html.includes(script) ? html : injectAfterStructuralTag(html, script)
}

/** Inject `MCP_APP_BRIDGE_SCRIPT` followed by the two
 *  `window.AgentprotoUI` scripts (`DISPLAY_MODE_SCRIPT`, then
 *  `RUNNER_SELECT_SCRIPT`) — every installed app UI gets the shared
 *  display-mode toggle and `mountRunnerSelect` for free, same as it gets
 *  `window.McpApp` (see `injectAfterStructuralTag` for the placement rule).
 *  The halves are independently idempotent, so a single
 *  `injectAfterStructuralTag` call inserts only whichever ones the document
 *  doesn't already define — inserting them one call each would place the
 *  second BEFORE the first (all target "right after the same structural
 *  tag"), which is why they're concatenated first instead. `window.
 *  AgentprotoUI` gates BOTH of its scripts as one unit: a document that
 *  already defines that namespace brings its own, and the bridge's
 *  `installDisplayMode` falls back to a controller with no button rather
 *  than fighting it. The bridge guard matches an assignment only — every
 *  app panel CONSUMES `window.McpApp.connect()`, so matching any mention
 *  would skip injection for exactly the documents that need it, leaving
 *  `window.McpApp` undefined in the host iframe. */
export function injectMcpAppBridge(html: string, baseUrl?: string): string {
  const hasBridge = /window\.McpApp\s*=/.test(html)
  const hasUiNamespace = /window\.AgentprotoUI\s*=/.test(html)
  const baseScript = baseUrl && !html.includes(publicBaseScript(baseUrl)) ? publicBaseScript(baseUrl) : ""
  if (hasBridge && hasUiNamespace && !baseScript) return html
  const script =
    baseScript +
    (hasBridge ? "" : MCP_APP_BRIDGE_SCRIPT) +
    (hasUiNamespace ? "" : DISPLAY_MODE_SCRIPT + RUNNER_SELECT_SCRIPT)
  return injectAfterStructuralTag(html, script)
}

/**
 * The standalone-browser-tab twin of `MCP_APP_BRIDGE_SCRIPT` — same
 * `window.McpApp.connect() -> Promise<{ callTool, sendMessage,
 * updateModelContext, openLink, onTeardown }>` surface, but `callTool` POSTs
 * to the sibling `./tool-call` route (http-server.ts's `POST
 * /apps/:appId/tool-call`) instead of JSON-RPC over `postMessage`, so
 * `GET /apps/:appId/ui` renders a working app with no host iframe at all.
 * `callTool` resolves with the route's body — the same MCP result envelope a
 * postMessage host's `tools/call` reply carries — so an app's unwrapping code
 * (see media-viewer's `unwrapText`) behaves identically in both modes. There
 * is no chat host to receive `ui/message`, so `sendMessage` rejects; there is
 * no context host either, so `updateModelContext` rejects; `openLink` opens a
 * new tab via `window.open`; `onTeardown` is a no-op.
 *
 * `displayMode` is the same shared controller the postMessage bridge builds
 * (`@agentproto/app-client/display-mode`), wired to a host context of
 * `{displayMode:"inline", availableDisplayModes:[]}` — an empty list is what
 * keeps the toggle hidden in a plain browser tab, where there is no host to
 * grant fullscreen, while leaving the API callable so an app doesn't have to
 * branch on which bridge it got.
 *
 * Injected INSTEAD OF (not on top of) the postMessage bridge: that bridge's
 * `connect()` rejects when `window.parent === window`, which is exactly the
 * standalone case this one exists for.
 */
export const STANDALONE_REST_BRIDGE_SCRIPT = `<script>
(function () {
  window.__AGENTPROTO_UI_TRANSPORT__ = "http";
  if (window.McpApp) return;
  var toolTarget = "./tool-call";
  var operatorEnabled = /* app operator */ false;
  ${WINDOW_BRICK_SOURCE}
  ${OWNER_BRIDGE_SOURCE}
  var operatorToken = null, operatorTarget = null;
  function operatorHeaders() {
    var headers = { "content-type": "application/json" };
    if (operatorToken) headers[${JSON.stringify(APP_OPERATOR_HEADER)}] = operatorToken;
    return headers;
  }
  // An app served on its own origin (a <label>.localhost host) never tries an operator session: that host has none, whatever the page was told.
  function onOwnOrigin() { return /\\.localhost$/i.test(location.hostname); }
  function connectOperator() {
    if (!operatorEnabled || onOwnOrigin() || location.protocol !== "http:" || ["127.0.0.1", "localhost"].indexOf(location.hostname) < 0) return Promise.resolve(false);
    var fragment = new URLSearchParams(location.hash.slice(1));
    var token = fragment.get("operator");
    if (!token) return Promise.resolve(false);
    fragment.delete("operator");
    history.replaceState(history.state, "", location.pathname + location.search + (fragment.size ? "#" + fragment.toString() : ""));
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return Promise.resolve(false);
    var target = new URL(toolTarget, location.href);
    if (target.origin !== location.origin) return Promise.resolve(false);
    operatorToken = token;
    operatorTarget = target.href;
    target.pathname = target.pathname.replace(/tool-call$/, "operator-session");
    return fetch(target, { method: "POST", headers: operatorHeaders(), redirect: "error", cache: "no-store" })
      .then(function (res) { return res.ok ? res.json() : {}; })
      .then(function (data) {
        if (data.authenticated === true) return true;
        operatorToken = null;
        return false;
      }).catch(function () { operatorToken = null; return false; });
  }
  // An owner code in the address means the key route, never an operator session, and never as a fallback.
  var operatorSession = OW ? Promise.resolve(false) : connectOperator();
  // One id per callTool, minted once before the send: a resend by the browser after a dropped connection carries the same one (the daemon runs the call once), a second click mints another.
  function newRequestId() {
    var id = "";
    try {
      var bytes = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(bytes);
      for (var i = 0; i < bytes.length; i++) id += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    } catch (_) { id = ""; }
    // A page with no crypto still gets an id, unique enough for one caller's retries.
    while (id.length < 32) id += Math.floor(Math.random() * 16).toString(16);
    return id;
  }
  function readReply(res) {
    return res.json().catch(function () {
      throw new Error("tool-call failed: HTTP " + res.status);
    }).then(function (body) {
      if (!res.ok) ownerHint(res.status);
      if (!res.ok) throw new Error((body && (body.message || body.error)) || ("tool-call failed: HTTP " + res.status));
      return body;
    });
  }
  // No host in a standalone tab: inline, nothing else on offer. Fed to the
  // shared display-mode controller so its toggle stays hidden here.
  var hostContext = { displayMode: "inline", availableDisplayModes: [] };
  function installDisplayMode(opts) {
    var api = {
      getHostContext: function () { return hostContext; },
      onHostContext: function (cb) { try { cb(hostContext); } catch (_) {} },
      requestDisplayMode: function () {
        return Promise.reject(new Error("requestDisplayMode: no host (standalone mode)"));
      }
    };
    if (window.AgentprotoUI && window.AgentprotoUI.installDisplayMode) {
      return window.AgentprotoUI.installDisplayMode(api, opts);
    }
    return {
      get: function () { return "inline"; },
      available: function () { return []; },
      request: api.requestDisplayMode,
      onChange: function (cb) { try { cb("inline", hostContext); } catch (_) {} return function () {}; },
      mountToggle: function () { return null; }
    };
  }
  window.McpApp = {
    // True on a page the owner opened from a chat: only this bridge carries the owner key, so a page that posts its own calls must not here.
    ownerOpening: OW !== null,
    connect: function (opts) {
      var displayMode = installDisplayMode((opts && opts.displayToggle) ? { toggle: opts.displayToggle } : null);
      window.McpApp.displayMode = displayMode;
      return operatorSession.then(function (authenticated) { return {
        operatorSession: authenticated,
        // Only on an owner opening: what its key may do, for the page to show or grey out. Never an authorization.
        capabilities: function () {
          return OW ? OW.capabilities() : Promise.reject(new Error("capabilities: not an owner opening"));
        },
        // Only on a page opened by the owner from a chat: the link-session token of one agent session (see owner-opening/bridge-script.ts).
        openSession: function (sessionId) {
          return OW ? OW.session(String(sessionId)) : Promise.reject(new Error("openSession: not an owner opening"));
        },
        callTool: function (name, args) {
          if (OW) return OW.call(toolTarget, name, args);
          return fetch(operatorToken ? operatorTarget : toolTarget, {
            method: "POST",
            headers: operatorHeaders(),
            redirect: operatorToken ? "error" : "follow",
            body: JSON.stringify({ tool: name, args: args || {}, requestId: newRequestId() })
          }).then(readReply);
        },
        // A tool of ANOTHER app, named by its id: posted to this app's own route
        // with the target in the query. The daemon decides from ui.crossApp and
        // the target's own gates; nothing is checked here. No operator header is
        // sent: this app's operator grant is not the target's.
        callAppTool: function (appId, name, args) {
          if (typeof appId !== "string" || !appId || typeof name !== "string" || !name) {
            return Promise.reject(new Error("callAppTool(appId, tool, args): appId and tool are required."));
          }
          if (OW) return OW.call(toolTarget, name, args, appId);
          var url = new URL(toolTarget, location.href);
          url.searchParams.set("crossApp", appId);
          return fetch(url.href, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ tool: name, args: args || {}, requestId: newRequestId() })
          }).then(readReply);
        },
        // A role of a module bound to THIS app's slot, by slot and role name: never a tool or workflow id. The daemon
        // re-evaluates the binding on each call. options.module names the module when several are bound to the slot.
        // No operator header is sent: this app's operator grant is not the module's.
        callModuleRole: function (slot, role, args, options) {
          if (typeof slot !== "string" || !slot || typeof role !== "string" || !role) {
            return Promise.reject(new Error("callModuleRole(slot, role, args): slot and role are required."));
          }
          var moduleRole = { slot: slot, role: role };
          if (options && typeof options.module === "string" && options.module) moduleRole.module = options.module;
          return fetch(new URL(toolTarget, location.href).href, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ moduleRole: moduleRole, args: args || {}, requestId: newRequestId() })
          }).then(readReply);
        },
        sendMessage: function () {
          return Promise.reject(new Error("sendMessage: no chat host (standalone mode)"));
        },
        updateModelContext: function () {
          return Promise.reject(new Error("updateModelContext: no host (standalone mode)"));
        },
        openLink: function (url) {
          if (OW) {
            var target;
            try { target = new URL(url, location.href); } catch (_) { target = null; }
            if (!target || !/^https?:$/.test(target.protocol)) return Promise.reject(new Error("openLink: only http(s) links"));
            if (!OW.open(target.href)) { if (target.origin === location.origin) location.assign(target.href); else window.open(target.href, "_blank", "noopener"); }
            return Promise.resolve({});
          }
          window.open(url, "_blank");
          return Promise.resolve({});
        },
        // Another page of THIS app (same origin, below its own /ui path). With an owner key the handover code goes in the fragment.
        navigate: function (url) { return ownerNavigate(url); },
        onTeardown: function () {},
        getHostContext: function () { return hostContext; },
        getHostCapabilities: function () { return {}; },
        onHostContext: function (cb) { try { cb(hostContext); } catch (_) {} },
        // No host to notify tool input in standalone mode — a browser tab
        // navigates via location.hash instead (see @agentproto/config's ui.ts).
        getToolInput: function () { return null; },
        onToolInput: function () {},
        displayMode: displayMode
      }; });
    }
  };
})();
</script>
`

/** Inject the standalone REST bridge followed by (idempotently)
 *  `DISPLAY_MODE_SCRIPT` + `RUNNER_SELECT_SCRIPT` — same pairing
 *  `injectMcpAppBridge` does, gated as one unit on the same
 *  `window.AgentprotoUI` guard, in one
 *  `injectAfterStructuralTag` call for the same reason (see its doc: two
 *  separate calls targeting the same tag would place the second script
 *  BEFORE the first). Meant for raw `ui.path` html — the bridge script
 *  itself is always (re-)injected, unguarded at the html level, same as
 *  before this change; the script's own `if (window.McpApp) return;` guard
 *  is the runtime-level idempotency, not this function. */
export function injectStandaloneAppBridge(
  html: string,
  baseUrl?: string,
  options?: { toolTarget?: string; operatorEnabled?: boolean },
): string {
  const bridge = STANDALONE_REST_BRIDGE_SCRIPT
    .replace('var toolTarget = "./tool-call";', () => `var toolTarget = ${JSON.stringify(options?.toolTarget ?? "./tool-call")};`)
    .replace("/* app operator */ false", String(options?.operatorEnabled === true))
  const hasUiNamespace = /window\.AgentprotoUI\s*=/.test(html)
  const baseUrlScript = baseUrl ? publicBaseScript(baseUrl) : ""
  const script =
    baseUrlScript +
    bridge +
    (hasUiNamespace ? "" : DISPLAY_MODE_SCRIPT + RUNNER_SELECT_SCRIPT)
  return injectAfterStructuralTag(html, script)
}

/** Per-path HTML cache keyed on the file's own identity — re-reading an
 *  installed app's `ui.path` off disk and re-injecting the bridge each time
 *  its panel is opened would be wasteful when nothing changed. The
 *  cache lives at gateway scope (created once in index.ts, outside
 *  `mcpServerFactory`) so it actually persists across requests.
 *
 *  The `version` argument (the app's `updatedAt`) alone is NOT enough: it
 *  only changes on `app_install`, not when the committed `ui/index.html`
 *  bundle is rebuilt in place (e.g. a merged PR) — keying on it alone served
 *  stale html until the app was reinstalled or the daemon restarted. Each
 *  `get` additionally `stat`s the file and folds `mtimeMs:size` into the
 *  cache key, so an in-place rewrite invalidates immediately with no
 *  reinstall needed; `version` stays in the key too since a stat is already
 *  paid for and it still catches the reinstall case for free. A stat per
 *  read is cheap compared to the read + bridge injection it usually
 *  saves. The cached value is post-bridge-injection, so injection only runs
 *  once per (path, stamp) rather than on every served request.
 *
 *  The public-base variant is cached too, per (path, stamp, baseUrl): every
 *  read for the same base gets the SAME string. Injecting it per
 *  build gave each live server a private copy of every installed panel
 *  (~110 MB of duplicated html measured on a daemon with 17 servers). The
 *  bases a daemon is reached at are few (loopback, a tunnel, a relay
 *  prefix), but each `/d/<id>` relay prefix is its own base, so the variants
 *  per file are capped (`maxBaseVariants`, least recently used out). A
 *  concurrent miss shares one in-flight read instead of reading per caller. */
/** `<dir>/index.html` -> `<dir>/index.mcp.html`: a single-file build of the
 *  same UI for the `ui://` resource. A host renders that resource in a sandbox
 *  with no way to fetch sibling files, so an app whose web page is a small shell
 *  plus hashed assets ships this self-contained copy next to it; the web page
 *  (`GET /apps/:id/ui`) keeps serving `ui.path`. */
export function mcpUiSibling(uiPath: string): string {
  return uiPath.replace(/(\.html?)$/i, ".mcp$1")
}

export function createUiHtmlCache(
  opts: { injectBase?: (html: string, baseUrl: string) => string; maxBaseVariants?: number } = {},
): UiHtmlCache {
  const injectBase = opts.injectBase ?? injectPublicBaseUrl
  const maxBaseVariants = Math.max(1, opts.maxBaseVariants ?? 16)
  const cache = new Map<string, { stamp: string; html: Promise<string>; variants: Map<string, string> }>()
  return {
    async get(path, version, baseUrl) {
      const mcpPath = mcpUiSibling(path)
      const source = mcpPath !== path && existsSync(mcpPath) ? mcpPath : path
      const st = await stat(source)
      const stamp = `${version}:${source}:${st.mtimeMs}:${st.size}`
      let entry = cache.get(path)
      if (!entry || entry.stamp !== stamp) {
        const html = readFile(source, "utf8").then(raw => injectMcpAppBridge(raw))
        const fresh = { stamp, html, variants: new Map<string, string>() }
        entry = fresh
        cache.set(path, fresh)
        // A failed read must not stick: the next request retries it.
        html.catch(() => {
          if (cache.get(path) === fresh) cache.delete(path)
        })
      }
      const html = await entry.html
      if (!baseUrl) return html
      const hit = entry.variants.get(baseUrl)
      if (hit !== undefined) {
        entry.variants.delete(baseUrl)
        entry.variants.set(baseUrl, hit)
        return hit
      }
      const withBase = injectBase(html, baseUrl)
      entry.variants.set(baseUrl, withBase)
      if (entry.variants.size > maxBaseVariants) {
        const oldest = entry.variants.keys().next().value
        if (oldest !== undefined) entry.variants.delete(oldest)
      }
      return withBase
    },
  }
}

/** A panel mounted for an installed app: `html()` resolves the build state and
 *  reads the bundle when the panel is opened, never before. */
export type InstalledAppPanel = Omit<McpPanelApp, "html"> & { html: () => Promise<string> }

/** The page an installed app's panel shows right now: its bundle (rebuilding it
 *  first, or in the background, when its sources moved), or a building/error
 *  page. */
async function renderInstalledAppPanel(
  app: InstalledApp,
  ui: NonNullable<InstalledApp["ui"]>,
  cache: UiHtmlCache,
  baseUrl: string | undefined,
): Promise<string> {
  const appName = app.name ?? app.appId
  if (!existsSync(app.dir)) {
    return renderAppUiErrorHtml({
      appName,
      message: `The app's directory "${app.dir}" no longer exists.`,
      detailPath: app.dir,
      fix: `Reinstall with \`app_install <dir>\`, or remove the stale install.`,
    })
  }
  const state = await resolveAppUiBuildState({ dir: app.dir, uiPath: ui.path, build: ui.build })
  if (state.kind === "building") {
    return renderAppUiBuildingHtml({ appName, startedAt: state.startedAt, logTail: state.logTail })
  }
  if (state.kind === "error") {
    return renderAppUiErrorHtml({
      appName,
      message: state.message,
      detailPath: state.logPath,
      logTail: state.logTail,
    })
  }
  try {
    return await cache.get(ui.path, app.updatedAt, baseUrl)
  } catch (err) {
    return renderAppUiErrorHtml({
      appName,
      message: `Could not read the built ui html at "${ui.path}".`,
      detailPath: ui.path,
      logTail: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Collisions already logged by this process, keyed by app, tool id and
 *  holder: the warning comes back only when one of the three changes. */
const warnedPanelCollisions = new Set<string>()

function warnPanelCollisionOnce(appId: string, toolId: string, holder: string | undefined): void {
  const key = `${appId}\u0000${toolId}\u0000${holder ?? ""}`
  if (warnedPanelCollisions.has(key)) return
  warnedPanelCollisions.add(key)
  const taken = holder !== undefined
    ? `already taken by installed app "${holder}" (uninstall one of the two)`
    : "already taken by a built-in tool"
  console.warn(
    `[app-ui-apps] skipping UI panel for app "${appId}": tool id "${toolId}" collides, ${taken}. ` +
      "Logged once per daemon process.",
  )
}

/**
 * Build one panel per installed app that has a `ui` block. The only
 * case still SKIPPED (with a `console.warn`) is a derived tool id colliding
 * with `existingToolNames` (built-in panels) or an earlier installed app in
 * this same pass — there's nowhere else for a second panel with the same id
 * to live. Every other failure (removed app dir, missing/unreadable
 * `ui.path`, a failed or still-running `ui.build`) still mounts the panel,
 * with its `html()` answering a placeholder/error page — see the module
 * doc's rationale and app-ui-placeholder.ts.
 *
 * The daemon calls this on every `/mcp` request, so a lasting collision (two
 * installs whose ids differ only by scope, like `@old/x` and `@new/x`) is
 * logged once per process, not once per request: see
 * `warnedPanelCollisions`.
 */
export function makeInstalledAppUiApps(
  appRegistry: AppRegistry,
  cache: UiHtmlCache,
  existingToolNames: Set<string>,
  /** Public base of the request building this server (see `resolvePublicBase`);
   *  baked into each app's html. Absent: the html is served without one. */
  baseUrl?: string,
  createAppOperatorUrl?: (appId: string) => string | undefined,
): InstalledAppPanel[] {
  const apps: InstalledAppPanel[] = []
  // tool id -> the installed app that took it in this pass (built-in ids
  // have no app).
  const owners = new Map<string, string | undefined>(
    [...existingToolNames].map(name => [name, undefined]),
  )

  for (const app of appRegistry.listApps()) {
    const ui = app.ui
    if (!ui) continue
    // `ui.hidden`: kept out of the launcher only; the app stays installed and
    // reachable by every other path.
    if (ui.hidden === true) continue

    const toolId = appUiToolId(app.appId)
    if (owners.has(toolId)) {
      warnPanelCollisionOnce(app.appId, toolId, owners.get(toolId))
      continue
    }

    owners.set(toolId, app.appId)
    apps.push({
      id: toolId,
      title: ui.title ?? app.name ?? app.appId,
      ...(ui.description ? { description: ui.description } : {}),
      inputSchema: z.object({
        view: z
          .string()
          .max(200)
          .optional()
          .describe(
            "Deep-link fragment to open the panel at (e.g. \"wallets/my-profile\"), for an " +
              "MCP host that cannot express a URL hash. Ignored by the browser-served panel, " +
              "which reads location.hash instead.",
          ),
      }),
      execute: async (args) => {
        const operatorUrl = args?.view === "operator"
          ? createAppOperatorUrl?.(app.appId)
          : undefined
        return { appId: app.appId, tools: ui.tools ?? [], view: args?.view, ...(operatorUrl ? { operatorUrl } : {}) }
      },
      html: () => renderInstalledAppPanel(app, ui, cache, baseUrl),
      ...(ui.csp
        ? {
            csp: {
              ...(ui.csp.connectDomains ? { connectDomains: [...ui.csp.connectDomains] } : {}),
              ...(ui.csp.resourceDomains ? { resourceDomains: [...ui.csp.resourceDomains] } : {}),
              ...(ui.csp.frameDomains ? { frameDomains: [...ui.csp.frameDomains] } : {}),
            },
          }
        : {}),
    })
  }

  return apps
}

/** Load installed app panels and optionally issue local operator links for a
 * running session with a verified credential. The runtime keeps these
 * separate from built-in panels so collisions are checked first. */
export function makeSessionAppUiApps(
  appRegistry: AppRegistry,
  cache: UiHtmlCache,
  existingToolNames: Set<string>,
  baseUrl: string | undefined,
  session: {
    callerId: string | undefined
    credentialId: string | undefined
    running: boolean
    allowTools: ReadonlySet<string> | undefined
    denyTools: ReadonlySet<string> | undefined
  },
) {
  const { callerId, credentialId, running, allowTools, denyTools } = session
  const operatorUrl = callerId && callerId === credentialId && running
    ? (appId: string) => appOperatorUrl(appId, baseUrl, callerId, allowTools, denyTools)
    : undefined
  return makeInstalledAppUiApps(appRegistry, cache, existingToolNames, baseUrl, operatorUrl)
}
