/**
 * The owner-opening part of the page bridge (AIP-53, "Owner opening from a messaging client"): plain script source that
 * `STANDALONE_REST_BRIDGE_SCRIPT` splices in. Inert unless the page address carries an `ownerCode`; a page without one only gets the
 * dormant helpers (the notice, the hint after a reload inside a chat window).
 *
 * With a code: it leaves the address at once, is exchanged for a session key held in a closure only, and every tool call waits for that and
 * carries the key in `OWNER_KEY_HEADER`. It also speaks the chat window's own interface (no remote script is loaded).
 * Expects `toolTarget`, `newRequestId` and `fr` from the enclosing bridge and defines `OW` (null without a code), `ownerNotice` and `ownerHint`.
 */
import { OWNER_KEY_HEADER } from "./header.js"

/** The one tool-name shape that may be retried once after a 429: a read. A write is never sent twice. */
const READ_NAME = String.raw`^(get|list|read|search|find|status|show|view|fetch|count|query)([_.:-]|$)|[_.:-](get|list|read|status|search)$`

export const OWNER_BRIDGE_SOURCE = String.raw`
  var fr = false, NOTES = null;
  function notes() {
    if (NOTES) return NOTES;
    fr = /^fr/i.test(navigator.language || "");
    return NOTES = fr ? {
    host_only: "Cette action se fait sur ton ordinateur.",
    reopen: "Rouvre l'app depuis la discussion.",
    withdrawn: "Ce compte n'a plus accès.",
    busy: "Trop de requêtes. Réessaie dans un instant.",
    down: "L'hôte ne répond pas. Réessaie dans un instant."
    } : {
    host_only: "This action is done on your computer.",
    reopen: "Open the app again from the chat.",
    withdrawn: "This account no longer has access.",
    busy: "Too many requests. Try again in a moment.",
    down: "The host is not answering. Try again in a moment."
    };
  }
  var touched = false, noteHost = null, noteTimer = 0;
  // One small notice in a shadow root, never two at once; a refusal made before any tap or key press stays silent.
  function ownerNotice(kind) {
    var text = notes()[kind];
    if (!text || noteHost || (kind === "host_only" && !touched)) return;
    try {
      var host = document.createElement("div"), box = document.createElement("div"), msg = document.createElement("span"), x = document.createElement("button");
      var close = function () { clearTimeout(noteTimer); if (host.parentNode) host.parentNode.removeChild(host); noteHost = null; };
      host.setAttribute("data-agentproto-notice", "");
      box.setAttribute("role", "status");
      box.style.cssText = "position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:2147483647;display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 14px;border-radius:10px;background:#222;color:#fff;font:14px/1.4 system-ui,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.35)";
      msg.textContent = text;
      x.type = "button";
      x.setAttribute("aria-label", fr ? "Fermer" : "Dismiss");
      x.textContent = "\u00d7";
      x.style.cssText = "background:none;border:0;color:inherit;font:inherit;font-size:20px;line-height:1;cursor:pointer;padding:0 4px";
      x.onclick = close;
      box.appendChild(msg);
      box.appendChild(x);
      host.attachShadow({ mode: "closed" }).appendChild(box);
      (document.body || document.documentElement).appendChild(host);
      noteHost = host;
      noteTimer = setTimeout(close, 8000);
    } catch (e) { noteHost = null; }
  }
  var inChat = function () { return !!(window.TelegramWebviewProxy || (window.external && typeof window.external.notify === "function")); };
  // A page reloaded inside a chat window has no key by design: a refused call there says how to get back in.
  function ownerHint(status) { if ((status === 401 || status === 403) && inChat()) ownerNotice("reopen"); }

  var OW = null;
  var ownerParts = typeof location !== "undefined" && location.hash && location.hash.length > 1 ? location.hash.slice(1).split("&") : [];
  var ownerCode = null, facts = {};
  var FACT_KEYS = { ownerCode: 1, tgPlatform: 1, tgVersion: 1, tgBg: 1, tgHeader: 1, tgText: 1 };
  ownerParts.forEach(function (p) {
    var i = p.indexOf("="), k = i < 0 ? p : p.slice(0, i);
    if (!Object.prototype.hasOwnProperty.call(FACT_KEYS, k) || i < 0) return;
    try { facts[k] = decodeURIComponent(p.slice(i + 1)); } catch (e) {}
  });
  if (typeof facts.ownerCode === "string") {
    ownerCode = facts.ownerCode;
    // Gone from the address before anything else runs; what belongs to the app stays.
    var rest = ownerParts.filter(function (p) { var i = p.indexOf("="), k = i < 0 ? p : p.slice(0, i); return !Object.prototype.hasOwnProperty.call(FACT_KEYS, k); }).join("&");
    try { history.replaceState(history.state, "", location.pathname + location.search + (rest ? "#" + rest : "")); } catch (e) {}
    OW = ownerStart();
  }
  ownerParts = null;

  function ownerStart() {
    var key = null, failure = "owner_key_expired", code = ownerCode, READ = /${READ_NAME}/;
    ownerCode = null;
    ["pointerdown", "keydown", "touchstart"].forEach(function (n) { addEventListener(n, function () { touched = true; }, { capture: true, passive: true }); });
    var fail = function (slug, message, status) { var e = new Error(message || slug); e.code = slug; if (status) e.status = status; return e; };
    var kindOf = function (slug, status) {
      if (slug === "host_only") return "host_only";
      if (slug === "owner_access_withdrawn" || slug === "access_withdrawn") return "withdrawn";
      if (slug === "owner_key_expired" || slug === "owner_key_wrong_app" || slug === "code_invalid") return "reopen";
      if (status === 429) return "busy";
      return status >= 500 ? "down" : "";
    };
    var keyUrl = null;
    try { var ku = new URL(toolTarget, location.href); if (ku.origin === location.origin && /tool-call$/.test(ku.pathname)) { ku.pathname = ku.pathname.replace(/tool-call$/, "open/telegram/key"); keyUrl = ku.href; } } catch (e) {}
    var ready = (keyUrl ? fetch(keyUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code }), redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" })
      .then(function (r) { return r.json().then(function (b) { return { s: r.status, b: b || {} }; }, function () { return { s: r.status, b: {} }; }); })
      .then(function (o) {
        if (o.s === 200 && typeof o.b.key === "string") { key = o.b.key; return; }
        var slug = o.b.error === "access_withdrawn" ? "owner_access_withdrawn" : o.s === 429 ? "rate_limited" : o.s >= 500 ? "host_unreachable" : "owner_key_expired";
        failure = slug;
        ownerNotice(kindOf(slug, o.s) || "reopen");
      }) : Promise.resolve()).catch(function () { failure = "host_unreachable"; ownerNotice("down"); });
    code = null;
    var pause = function (ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); };
    function call(base, name, args, cross) {
      var id = newRequestId(), read = READ.test(String(name));
      var send = function (again) {
        return ready.then(function () {
          if (key === null) throw fail(failure);
          var u = new URL(base, location.href);
          if (cross) u.searchParams.set("crossApp", cross);
          if (u.origin !== location.origin) throw fail("bad_target");
          var h = { "content-type": "application/json" };
          h[${JSON.stringify(OWNER_KEY_HEADER)}] = key;
          return fetch(u.href, { method: "POST", headers: h, redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer", body: JSON.stringify({ tool: name, args: args || {}, requestId: id }) });
        }).then(function (res) {
          return res.json().then(function (b) { return b; }, function () { return null; }).then(function (b) {
            if (res.ok) return b;
            var slug = b && typeof b.error === "string" ? b.error : "http_" + res.status;
            if (res.status === 429 && read && !again) {
              var ra = Number(res.headers && res.headers.get && res.headers.get("retry-after"));
              return pause(Math.min(5000, ra > 0 ? ra * 1000 : 1500)).then(function () { return send(true); });
            }
            var kind = kindOf(slug, res.status);
            if (kind) ownerNotice(kind);
            throw fail(slug, b && (b.message || b.error), res.status);
          });
        }, function (e) {
          if (e && e.code) throw e;
          ownerNotice("down");
          throw fail("host_unreachable", "tool-call failed: host unreachable");
        });
      };
      return send(false);
    }
    return { call: call, open: chatWindow(facts) };
  }

  // The chat window: its native interface only, no remote script.
  function chatWindow(f) {
    var ORIGINS = ["https://web.telegram.org", "https://webk.telegram.org", "https://webz.telegram.org"];
    var platform = /^[a-z][a-z0-9_]{1,15}$/.test(f.tgPlatform || "") ? f.tgPlatform : "";
    var version = /^\d{1,3}(\.\d{1,3}){0,2}$/.test(f.tgVersion || "") ? f.tgVersion : "";
    var colour = function (c) { return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : ""; };
    var atLeast = function (v) {
      if (!version) return false;
      var a = version.split(".").map(Number), b = v.split(".").map(Number);
      for (var i = 0; i < 3; i++) { var x = a[i] || 0, y = b[i] || 0; if (x !== y) return x > y; }
      return true;
    };
    var send = function (type, data) {
      var body = data === undefined ? "" : JSON.stringify(data);
      try {
        if (window.TelegramWebviewProxy && typeof window.TelegramWebviewProxy.postEvent === "function") window.TelegramWebviewProxy.postEvent(type, body);
        else if (window.external && typeof window.external.notify === "function") window.external.notify(JSON.stringify({ eventType: type, eventData: data === undefined ? null : data }));
        else if (window.parent && window.parent !== window) ORIGINS.forEach(function (o) { window.parent.postMessage(JSON.stringify({ eventType: type, eventData: data === undefined ? null : data }), o); });
      } catch (e) {}
    };
    var root = document.documentElement;
    var scheme = function (bg) {
      var n = parseInt(bg.slice(1), 16), l = (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
      var s = l < 0.5 ? "dark" : "light";
      root.style.colorScheme = s;
      root.setAttribute("data-color-scheme", s);
    };
    var theme = function (bg, header) {
      bg = colour(bg); header = colour(header);
      if (bg) { scheme(bg); if (atLeast("6.1")) send("web_app_set_background_color", { color: bg }); }
      if (header || bg) { if (atLeast("6.1")) send("web_app_set_header_color", { color: header || bg }); }
    };
    var inset = function (prefix, d) {
      if (!d || typeof d !== "object") return;
      ["top", "right", "bottom", "left"].forEach(function (s) {
        var v = Number(d[s]);
        root.style.setProperty("--tg-" + prefix + "-" + s, (isFinite(v) && v >= 0 ? Math.min(v, 200) : 0) + "px");
      });
    };
    ["top", "right", "bottom", "left"].forEach(function (s) {
      root.style.setProperty("--tg-safe-area-inset-" + s, "0px");
      root.style.setProperty("--tg-content-safe-area-inset-" + s, "0px");
      root.style["padding" + s.charAt(0).toUpperCase() + s.slice(1)] = "calc(var(--tg-safe-area-inset-" + s + ") + var(--tg-content-safe-area-inset-" + s + "))";
    });
    // Back: shown only once the page has moved inside the app, one step per press, never past the first page.
    var pos = 0, delta = 0, settled = false, shown = false;
    var showBack = function () { var want = pos > 0; if (want !== shown && atLeast("6.1")) { shown = want; send("web_app_setup_back_button", { is_visible: want }); } };
    var settle = function () { settled = true; setTimeout(function () { settled = false; }, 0); };
    var hist = window.history, push = hist.pushState, back = hist.back, go = hist.go;
    hist.pushState = function () { pos++; showBack(); return push.apply(hist, arguments); };
    hist.back = function () { delta = -1; setTimeout(function () { delta = 0; }, 400); return back.apply(hist, arguments); };
    hist.go = function (n) { delta = Number(n) || 0; setTimeout(function () { delta = 0; }, 400); return go.apply(hist, arguments); };
    addEventListener("popstate", function () { if (delta) { pos = Math.max(0, pos + delta); delta = 0; settle(); showBack(); } });
    addEventListener("hashchange", function () { if (!settled) { pos++; showBack(); } });
    var onEvent = function (type, data) {
      if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) { data = null; } }
      if (type === "back_button_pressed") { if (pos > 0) hist.back(); }
      else if (type === "theme_changed" && data && data.theme_params) theme(data.theme_params.bg_color, data.theme_params.header_bg_color);
      else if (type === "safe_area_changed") inset("safe-area-inset", data);
      else if (type === "content_safe_area_changed") inset("content-safe-area-inset", data);
      else if (type === "fullscreen_failed") send("web_app_expand");
    };
    // The client's documented receiver; one an app sets later is kept and still called.
    try {
      var tg = window.Telegram = window.Telegram || {}, wv = tg.WebView = tg.WebView || {}, prev = wv.receiveEvent;
      var ours = function (t, d) { try { onEvent(t, d); } catch (e) {} if (typeof prev === "function") return prev.apply(this, arguments); };
      Object.defineProperty(wv, "receiveEvent", { configurable: true, get: function () { return ours; }, set: function (fn) { prev = fn; } });
    } catch (e) {}
    addEventListener("message", function (ev) {
      if (ev.source !== window.parent || ORIGINS.indexOf(ev.origin) < 0 || typeof ev.data !== "string") return;
      try { var m = JSON.parse(ev.data); if (m && typeof m.eventType === "string") onEvent(m.eventType, m.eventData); } catch (e) {}
    });
    // Links to another origin leave the page through the client; the page's own handler wins, other schemes are never forwarded.
    var outside = function (raw) {
      var u;
      try { u = new URL(raw, location.href); } catch (e) { return false; }
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin === location.origin) return false;
      if (u.protocol === "https:" && u.hostname === "t.me") send("web_app_open_tg_link", { path_full: u.pathname + u.search });
      else send("web_app_open_link", { url: u.href });
      return true;
    };
    document.addEventListener("click", function (ev) {
      if (ev.defaultPrevented || ev.button > 0) return;
      var n = ev.target;
      while (n && n.nodeType === 1 && !(n.tagName === "A" && n.hasAttribute("href"))) n = n.parentNode;
      if (n && n.nodeType === 1 && outside(n.href)) ev.preventDefault();
    });
    send("web_app_ready");
    send("web_app_expand");
    if (/^(ios|android|android_x)$/.test(platform) && atLeast("8.0")) send("web_app_request_fullscreen");
    if (atLeast("7.7")) send("web_app_setup_swipe_behavior", { allow_vertical_swipe: false });
    if (atLeast("8.0")) { send("web_app_request_safe_area"); send("web_app_request_content_safe_area"); }
    theme(f.tgBg, f.tgHeader);
    return outside;
  }
`
