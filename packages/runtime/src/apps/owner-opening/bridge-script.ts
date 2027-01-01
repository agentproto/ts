/**
 * The owner-opening part of the page bridge (AIP-53, "Owner opening from a messaging client"): plain script source that
 * `STANDALONE_REST_BRIDGE_SCRIPT` splices in. Inert unless the page address carries an `ownerCode`; a page without one only gets the
 * dormant helpers (the notice, the hint after a reload inside a chat window).
 *
 * With a code: it leaves the address at once, is exchanged for a session key held in a closure only, and every tool call waits for that and
 * carries the key in `OWNER_KEY_HEADER`. It also speaks the chat window's own interface (no remote script is loaded).
 * Moving to another page of the SAME app (`navigate(url)` and the browser's `navigation` event): asks the host for a single-use handover
 * code with the key in the header, then assigns the page with the code and the Telegram facts in the fragment (the app's own fragment is
 * kept). The key itself never goes in a URL, storage, history state or log. Without a key (paired browser, computer) it is a plain assign.
 * Expects `toolTarget`, `newRequestId` and `fr` from the enclosing bridge and defines `OW` (null without a code), `ownerNotice` and `ownerHint`.
 * With `window.AgentprotoWindow` in the page (the brick of `window-brick.ts`, which `STANDALONE_REST_BRIDGE_SCRIPT` splices in ahead of this
 * source) the chat window hands that brick its history and the press it does not take itself, and the brick follows fullscreen and the safe
 * areas for it.
 */
import { OWNER_KEY_HEADER } from "./header.js"
import type { OwnerRefusalWhere } from "./closed-set.js"
import type { OwnerRefusalSurface } from "./failure-reason.js"
import { UI_SUBPATH_RULES } from "../ui-page-path.js"

const CALL_MESSAGES = {
  en: {
    approval_required: "Confirm in the chat, then try again if needed.",
    approval_card: "Answer on the approval card in the chat.",
    approval_timed_out: "The approval card expired. A yes given now will not run this call: do it again to get a new card.",
    paired_browser: "Use the paired browser or the computer for this action.",
    reopen_menu: "Open the app again from the menu.",
    terminal_restart: "A terminal is started in the paired browser or on the computer.",
    compaction_reserved: "This session reserves its compaction to the operator, and this call was not accepted as theirs.",
    access_withdrawn: "This account no longer has access.",
    call_timeout: "The call took too long.",
    result_too_large: "The answer is too large.",
    too_many_calls: "Too many requests. Try again in a moment.",
    call_failed: "The call could not be completed.",
    sign_in: "The engine has no account signed in on this machine: sign in to it, then try again.",
    daemon_package: "The engine's package is not installed or outdated on this machine: install or update it, then try again.",
    choose_account: "This account cannot run the call as asked: pick another account, then try again.",
    choose_model: "This model is not available on this account: pick another model, then try again.",
  },
  fr: {
    approval_required: "Confirme dans la discussion, puis recommence si besoin.",
    approval_card: "Réponds sur la carte d’approbation dans la discussion.",
    approval_timed_out: "La carte d’approbation a expiré. Un oui donné maintenant ne lancera pas cet appel : refais-le pour avoir une nouvelle carte.",
    paired_browser: "Fais cette action dans le navigateur associé ou sur l’ordinateur.",
    reopen_menu: "Rouvre l’app depuis le menu.",
    terminal_restart: "Un terminal se lance dans le navigateur associé ou sur l’ordinateur.",
    compaction_reserved: "Cette session réserve sa compaction à l’opérateur, et cet appel n’a pas été accepté comme le sien.",
    access_withdrawn: "Ce compte n’a plus accès.",
    call_timeout: "L’appel a pris trop de temps.",
    result_too_large: "La réponse est trop volumineuse.",
    too_many_calls: "Trop de requêtes. Réessaie dans un instant.",
    call_failed: "L’appel n’a pas pu aboutir.",
    sign_in: "Le moteur n’a aucun compte connecté sur cet ordinateur : connecte-le, puis réessaie.",
    daemon_package: "Le paquet du moteur n’est pas installé ou n’est pas à jour sur cet ordinateur : installe-le ou mets-le à jour, puis réessaie.",
    choose_account: "Ce compte ne peut pas faire cet appel ainsi : choisis un autre compte, puis réessaie.",
    choose_model: "Ce modèle n’est pas disponible sur ce compte : choisis un autre modèle, puis réessaie.",
  },
}

export function ownerCallMessage(code: string, where: OwnerRefusalWhere | undefined, french = false, action?: OwnerRefusalSurface): string {
  const messages = CALL_MESSAGES[french ? "fr" : "en"]
  if (code === "approval_required" && where === "paired-browser") return messages.paired_browser
  // A failed call whose answer told the surface: that sentence, instead of the one every failure shares.
  if (code === "call_failed" && action !== undefined) return messages[action]
  if (Object.hasOwn(messages, code)) return messages[code as keyof typeof messages]
  if (where === "approval-card") return messages.approval_card
  if (where === "paired-browser") return messages.paired_browser
  if (where === "reopen") return messages.reopen_menu
  return messages.call_failed
}

/** The one tool-name shape that may be retried once after a 429: a read. A write is never sent twice. */
const READ_NAME = String.raw`^(?!.*(?:^|[_.:-])(?:and|or|then|update|replace|write|create|set|delete|remove|add|put|patch|save|send|post|insert|upsert|run|start|stop|cancel|apply|submit|publish|trigger|pin|mark|ack|move|rename|reset|clear)(?:[_.:-]|$))(?:(?:get|list|read|search|find|status|show|view|fetch|count|query)(?:[_.:-]|$)|.*[_.:-](?:get|list|read|status|search)$)`

export const OWNER_BRIDGE_SOURCE = String.raw`
  var fr = false, NOTES = null;
  function notes() {
    if (NOTES) return NOTES;
    fr = /^fr/i.test(navigator.language || "");
    var callMessages = ${JSON.stringify(CALL_MESSAGES)};
    return NOTES = Object.assign(fr ? {
    host_only: "Cette action se fait sur ton ordinateur.",
    reopen: "Rouvre l'app depuis la discussion.",
    withdrawn: "Ce compte n'a plus accès.",
    target: "Cette app n'a pas accès à l'autre app.",
    busy: "Trop de requêtes. Réessaie dans un instant.",
    down: "L'hôte ne répond pas. Réessaie dans un instant."
    } : {
    host_only: "This action is done on your computer.",
    reopen: "Open the app again from the chat.",
    withdrawn: "This account no longer has access.",
    target: "This app cannot read the other app.",
    busy: "Too many requests. Try again in a moment.",
    down: "The host is not answering. Try again in a moment."
    }, callMessages[fr ? "fr" : "en"]);
  }
  var tapAt = 0, shownSinceTap = false, noteHost = null, noteTimer = 0;
  // One small notice in a shadow root, never two at once. host_only only for a call made within 3 s of a tap or key press; the other
  // kinds then too, or else at most once until the next tap or key press (a page that polls does not nag). madeAt: when the call was made.
  function ownerNotice(kind, madeAt) {
    var text = notes()[kind], recent = tapAt > 0 && madeAt - tapAt <= 3000;
    if (!text || noteHost || (kind === "host_only" ? !recent : !recent && shownSinceTap)) return;
    shownSinceTap = true;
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
  var ORIGINS = ["https://web.telegram.org", "https://webk.telegram.org", "https://webz.telegram.org"];
  // Inside a frame only when the direct parent is a Telegram web client (and only where the browser says who that is).
  var inChat = function () {
    if (window.TelegramWebviewProxy || (window.external && typeof window.external.notify === "function")) return true;
    var ao = window.parent && window.parent !== window ? location.ancestorOrigins : null;
    return !!(ao && ORIGINS.indexOf(ao[0]) >= 0);
  };
  // A page reloaded inside a chat window has no key by design: a refused call there says how to get back in.
  function ownerHint(status) { if ((status === 401 || status === 403) && inChat()) ownerNotice("reopen", Date.now()); }

  var OW = null;
  // This app's own UI base, derived from its tool-call route (any mount prefix and sub-path hops already applied by the host). Read once, at
  // load: the page may change its own address later, and the base never follows it.
  var ownerUiBase = (function () {
    var u;
    try { u = new URL(toolTarget, location.href); } catch (e) { return null; }
    if (u.origin !== location.origin || !/\/tool-call$/.test(u.pathname)) return null;
    return u.pathname.replace(/\/tool-call$/, "/ui");
  })();
  // The page grammar of the server (ui-page-path.ts): a file such as /ui/assets/x is not a page, so no code is made for it.
  var UI_SEGMENT = new RegExp(${JSON.stringify(UI_SUBPATH_RULES.segment)}), UI_RESERVED = ${JSON.stringify(UI_SUBPATH_RULES.reserved)};
  function ownerPagePath(sub) {
    if (sub === "" || sub === "/") return true;
    // An app whose own name is "ui" is served at its root only.
    if (ownerUiBase.split("/").slice(-3, -1).indexOf("ui") >= 0) return false;
    var parts = sub.replace(/^\//, "").replace(/\/$/, "").split("/");
    return parts.length <= ${UI_SUBPATH_RULES.max} && parts.every(function (s) {
      var low = s.toLowerCase();
      return UI_SEGMENT.test(s) && !/^\.+$/.test(s) && UI_RESERVED.indexOf(low) < 0 && low.indexOf("manifest") !== 0 && low.indexOf("icon") !== 0;
    });
  }
  // Only a same-origin URL of one of this app's own pages: no other origin, app, scheme, credentials, dot segment or encoded escape.
  function ownerNavTarget(raw) {
    var base = ownerUiBase;
    if (!base) return null;
    var text = typeof raw === "string" ? raw : String(raw);
    var u;
    try { u = new URL(text, location.href); } catch (e) { return null; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.origin !== location.origin || u.username || u.password) return null;
    var p = u.pathname;
    if (p !== base && p.indexOf(base + "/") !== 0) return null;
    if (!ownerPagePath(p.slice(base.length))) return null;
    var rawPath = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:[^/]*/, "").replace(/^\/\/[^/]*/, "");
    var cut = rawPath.search(/[?#]/);
    if (cut >= 0) rawPath = rawPath.slice(0, cut);
    // The app id may be spelled "@scope%2Fname": only what follows this app's own base is judged.
    if (rawPath.indexOf(base) === 0) rawPath = rawPath.slice(base.length);
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath) || /%(?:2e|2f|5c)/i.test(rawPath) || rawPath.indexOf("\\") >= 0) return null;
    return u;
  }
  function ownerNavHasCode(u) { return /(?:^|[#&])ownerCode=/.test(u.hash.slice(1)); }
  function ownerFactsQuery() {
    var launch = "";
    var keys = ["tgPlatform", "tgVersion", "tgBg", "tgHeader"];
    for (var i = 0; i < keys.length; i++) {
      var v = facts[keys[i]];
      if (typeof v === "string" && v) launch += "&" + keys[i] + "=" + encodeURIComponent(v);
    }
    return launch;
  }
  // The pages of this app left behind in this opening, oldest first: path and query only, never a fragment. Read from the address, so each
  // one is checked again as a target when used.
  function ownerTrailEntry(p) {
    var u = typeof p === "string" && p.length <= 512 && p.charAt(0) === "/" ? ownerNavTarget(p) : null;
    return !!u && u.pathname + u.search === p;
  }
  function ownerTrail() {
    var raw = facts.ownerTrail || "[]";
    if (raw.length > 4200) return [];
    try { var t = JSON.parse(raw); return Array.isArray(t) ? t.filter(ownerTrailEntry).slice(-8) : []; } catch (e) { return []; }
  }
  // The trail the next page gets: one page longer for a move forward, one shorter for a move to the page just left, the same otherwise.
  function ownerTrailAfter(target, replace) {
    var t = ownerTrail(), to = target.pathname + target.search, here = location.pathname + location.search;
    if (t[t.length - 1] === to) t.pop();
    else if (!replace && to !== here && ownerTrailEntry(here)) t.push(here);
    return t.slice(-8);
  }
  // Exactly the opening's fragment: the code, the Telegram facts, and whatever fragment the target page already had.
  function ownerNavHref(target, code, trail) {
    var href = target.href, at = href.indexOf("#"), head = at < 0 ? href : href.slice(0, at), frag = at < 0 ? "" : href.slice(at + 1);
    var add = "ownerCode=" + encodeURIComponent(code) + ownerFactsQuery() + (trail.length ? "&ownerTrail=" + encodeURIComponent(JSON.stringify(trail)) : "");
    return head + "#" + (frag ? frag + "&" + add : add);
  }
  function ownerNavigate(raw, replace) {
    var target = ownerNavTarget(raw);
    if (!target) {
      var e = new Error("navigate: refused");
      e.code = "bad_target";
      return Promise.reject(e);
    }
    if (!OW) { location.assign(target.href); return Promise.resolve({}); }
    return OW.handover().then(function (code) {
      var href = ownerNavHref(target, code, ownerTrailAfter(target, replace));
      // The page already open: a new fragment alone would not load it again.
      if (target.pathname === location.pathname && target.search === location.search) { history.replaceState(null, "", href); location.reload(); }
      else if (replace) location.replace(href);
      else location.assign(href);
      return {};
    });
  }
  var ownerParts = typeof location !== "undefined" && location.hash && location.hash.length > 1 ? location.hash.slice(1).split("&") : [];
  var ownerCode = null, facts = {};
  var FACT_KEYS = { ownerCode: 1, ownerTrail: 1, tgPlatform: 1, tgVersion: 1, tgBg: 1, tgHeader: 1 };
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
    ["pointerdown", "keydown", "touchstart"].forEach(function (n) { addEventListener(n, function () { tapAt = Date.now(); shownSinceTap = false; }, { capture: true, passive: true }); });
    var fail = function (slug, message, status, where) { var e = new Error(message || slug); e.code = slug; if (status) e.status = status; if (where) e.where = where; return e; };
    // A refusal surface the host could name on a failed call (see failure-reason.ts): its sentence is in the same table, above.
    var kindOf = function (slug, status) {
      // An unknown string never reaches the notice table: only a ground the host sent, when it read one (see REFUSAL_SURFACES).
      if (slug === "sign_in" || slug === "daemon_package" || slug === "choose_account" || slug === "choose_model") return slug;
      if (slug === "host_only" || slug === "approval_required") return "host_only";
      if (slug === "owner_button_required") return "reopen_menu";
      if (slug === "bad_target") return "target";
      // A result too large or a body too large is the app's own to report; a call that failed is not: the page's only sign of it is the
      // app's own sentence, which is the same for every failure.
      if (slug === "result_too_large" || slug === "payload_too_large") return "";
      if (slug === "call_failed") return "call_failed";
      if (slug === "owner_access_withdrawn" || slug === "access_withdrawn") return "withdrawn";
      if (slug === "owner_key_expired" || slug === "owner_key_wrong_app" || slug === "code_invalid") return "reopen";
      if (status === 429) return "busy";
      return status >= 500 ? "down" : "";
    };
    var keyUrl = null, handoverUrl = null;
    try {
      var ku = new URL(toolTarget, location.href);
      if (ku.origin === location.origin && /tool-call$/.test(ku.pathname)) {
        ku.pathname = ku.pathname.replace(/tool-call$/, "open/telegram/key");
        ku.search = ""; ku.hash = "";
        keyUrl = ku.href;
        var hu = new URL(keyUrl);
        hu.pathname = hu.pathname.replace(/\/open\/telegram\/key$/, "/open\/telegram\/handover");
        handoverUrl = hu.href;
      }
    } catch (e) {}
    if (!keyUrl) { failure = "bad_target"; ownerNotice("reopen", Date.now()); }
    // No wait is endless: after ms the request is aborted and the promise rejects, so its place is freed. Covers the body read too.
    var timed = function (ms, run) {
      var c = typeof AbortController === "function" ? new AbortController() : null;
      return new Promise(function (ok, no) {
        var t = setTimeout(function () { if (c) { try { c.abort(); } catch (e) {} } no(new Error("timeout")); }, ms);
        run(c ? c.signal : undefined).then(function (v) { clearTimeout(t); ok(v); }, function (e) { clearTimeout(t); no(e); });
      });
    };
    var ready = (keyUrl ? timed(15000, function (signal) {
      return fetch(keyUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code }), redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer", signal: signal })
        .then(function (r) { return r.json().then(function (b) { return { s: r.status, b: b || {} }; }, function () { return { s: r.status, b: {} }; }); });
    })
      .then(function (o) {
        if (o.s === 200 && typeof o.b.key === "string") { key = o.b.key; return; }
        var slug = o.b.error === "access_withdrawn" ? "owner_access_withdrawn" : o.s === 429 ? "rate_limited" : o.s >= 500 ? "host_unreachable" : "owner_key_expired";
        failure = slug;
        ownerNotice(kindOf(slug, o.s) || "reopen", Date.now());
      }) : Promise.resolve()).catch(function () { failure = "host_unreachable"; ownerNotice("down", Date.now()); });
    code = null;
    var pause = function (ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); };
    function call(base, name, args, cross) {
      var id = newRequestId(), read = READ.test(String(name)), madeAt = Date.now();
      var send = function (again) {
        return ready.then(function () {
          if (key === null) throw fail(failure);
          var u = new URL(base, location.href);
          if (cross) u.searchParams.set("crossApp", cross);
          if (u.origin !== location.origin) throw fail("bad_target");
          var h = { "content-type": "application/json" };
          h[${JSON.stringify(OWNER_KEY_HEADER)}] = key;
          // The host answers at 60 s; an aborted call is never retried.
          return timed(65000, function (signal) {
            return fetch(u.href, { method: "POST", headers: h, redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer", body: JSON.stringify({ tool: name, args: args || {}, requestId: id }), signal: signal })
              .then(function (res) { return res.json().then(function (b) { return { res: res, b: b }; }, function () { return { res: res, b: null }; }); });
          });
        }).then(function (o) {
          var res = o.res;
          return Promise.resolve(o.b).then(function (b) {
            if (res.ok) {
              // A call that ran and failed, or needs a yes on the host, is a 200 with an error result: it resolves as any tool error does.
              var inner = null;
              try { inner = b && b.isError && b.content && JSON.parse(b.content[0].text); } catch (e) {}
              if (inner && inner.error === "approval_required") ownerNotice(inner.timedOut ? "approval_timed_out" : inner.where === "approval-card" ? "approval_required" : inner.where === "paired-browser" ? "paired_browser" : "host_only", madeAt);
              else if (inner && inner.error === "call_failed" && typeof inner.action === "string") { var surface = kindOf(inner.action, res.status); if (surface) ownerNotice(surface, madeAt); }
              else if (inner && typeof inner.error === "string") { var kind = kindOf(inner.error, res.status); if (kind) ownerNotice(kind, madeAt); }
              return b;
            }
            var slug = b && typeof b.error === "string" ? b.error : "http_" + res.status;
            if (res.status === 429 && read && !again) {
              var ra = Number(res.headers && res.headers.get && res.headers.get("retry-after"));
              return pause(Math.min(5000, ra > 0 ? ra * 1000 : 1500)).then(function () { return send(true); });
            }
            var where = b && b.where;
            var kind = where === "approval-card" ? "approval_card" : where === "paired-browser" ? "paired_browser" : kindOf(slug, res.status);
            if (kind) ownerNotice(kind, madeAt);
            throw fail(slug, b && (b.message || (where ? notes()[kind] : undefined) || b.error), res.status, where);
          });
        }, function (e) {
          if (e && e.code) throw e;
          ownerNotice("down", madeAt);
          throw fail("host_unreachable", "tool-call failed: host unreachable");
        });
      };
      return inFlight(function () { return send(false); });
    }
    // At most 6 calls in flight (the host refuses the 9th at once); the rest wait their turn, in order, and a settled call frees its place.
    var active = 0, queue = [];
    function inFlight(run) {
      return new Promise(function (ok, no) {
        var go = function () {
          active++;
          run().then(ok, no).then(function () { active--; var next = queue.shift(); if (next) next(); });
        };
        if (active < 6) go(); else queue.push(go);
      });
    }
    // The link-session token of ONE agent session, traded for the key held here (the key itself is never handed to the page). The page calls it
    // again before the token ends. Answers { token, exp, sessionId }, or rejects with the host's code (for instance "session_not_found").
    var sessionUrl = null;
    try { var su = new URL(toolTarget, location.href); if (su.origin === location.origin && /tool-call$/.test(su.pathname)) { su.pathname = su.pathname.replace(/tool-call$/, "open/telegram/session-link"); su.search = ""; sessionUrl = su.href; } } catch (e) {}
    function session(id) {
      if (!sessionUrl) return Promise.reject(fail("bad_target"));
      return ready.then(function () {
        if (key === null) throw fail(failure);
        var h = { "content-type": "application/json" };
        h[${JSON.stringify(OWNER_KEY_HEADER)}] = key;
        return timed(15000, function (signal) {
          return fetch(sessionUrl, { method: "POST", headers: h, redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer", body: JSON.stringify({ sessionId: id }), signal: signal })
            .then(function (res) { return res.json().then(function (b) { return { res: res, b: b }; }, function () { return { res: res, b: null }; }); });
        });
      }).then(function (o) {
        var b = o.b;
        // The two lists are the host's, for display: what the key may do, and what this token may do.
        if (o.res.ok && b && typeof b.token === "string") return { token: b.token, exp: b.exp, sessionId: b.sessionId, capabilities: b.capabilities, tokenCapabilities: b.tokenCapabilities };
        var slug = b && typeof b.error === "string" ? b.error : "http_" + o.res.status;
        // No notice here: the session app says itself why the session did not open, and two messages at once contradict each other.
        throw fail(slug, b && (b.message || b.error), o.res.status);
      }, function (e) {
        if (e && e.code) throw e;
        throw fail("host_unreachable", "session link failed: host unreachable");
      });
    }
    // A single-use code for another page of this app, the key only in the header; the failure notice is shown here, never navigated.
    function handover() {
      if (!handoverUrl) { ownerNotice("reopen", Date.now()); return Promise.reject(fail("bad_target")); }
      return ready.then(function () {
        if (key === null) throw fail(failure);
        var h = { "content-type": "application/json" };
        h[${JSON.stringify(OWNER_KEY_HEADER)}] = key;
        return timed(15000, function (signal) {
          return fetch(handoverUrl, { method: "POST", headers: h, redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer", body: "{}", signal: signal })
            .then(function (r) { return r.json().then(function (b) { return { s: r.status, b: b || {} }; }, function () { return { s: r.status, b: {} }; }); });
        });
      }).then(function (o) {
        if (o.s === 200 && typeof o.b.code === "string") return o.b.code;
        var slug = o.b.error === "access_withdrawn" || o.b.error === "owner_access_withdrawn" ? "owner_access_withdrawn" : o.s === 429 ? "rate_limited" : o.s >= 500 ? "host_unreachable" : "owner_key_expired";
        ownerNotice(kindOf(slug, o.s) || "reopen", Date.now());
        throw fail(slug, o.b.message || o.b.error, o.s);
      }, function (e) {
        if (e && e.code) throw e;
        ownerNotice("down", Date.now());
        throw fail("host_unreachable", "handover failed: host unreachable");
      });
    }
    // What the key may do now, as the host says it: for display only. Read again at each call, so a withdrawal shows.
    var listUrl = keyUrl ? keyUrl.replace(/\/open\/telegram\/key$/, "/open/telegram/capabilities") : null;
    function capabilities() {
      if (!listUrl) return Promise.reject(fail("bad_target"));
      return ready.then(function () {
        if (key === null) throw fail(failure);
        var h = { "content-type": "application/json" };
        h[${JSON.stringify(OWNER_KEY_HEADER)}] = key;
        return timed(15000, function (signal) {
          return fetch(listUrl, { method: "POST", headers: h, redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer", body: "{}", signal: signal })
            .then(function (r) { return r.json().then(function (b) { return { s: r.status, b: b || {} }; }, function () { return { s: r.status, b: {} }; }); });
        });
      }).then(function (o) {
        if (o.s === 200 && o.b.capabilities) return o.b.capabilities;
        var slug = typeof o.b.error === "string" ? o.b.error : "http_" + o.s;
        // No notice: a list the page could not read changes nothing it may do.
        throw fail(slug, o.b.message || o.b.error, o.s);
      }, function (e) {
        if (e && e.code) throw e;
        throw fail("host_unreachable", "capability list failed: host unreachable");
      });
    }
    return { call: call, session: session, open: chatWindow(facts), handover: handover, capabilities: capabilities };
  }

  // Cross-document navigations the browser lets us intercept: to this app's own pages only (a reload too), not a download or a step back.
  // The navigation that already carries a code is let through: no loop, whether we sent it or the app did.
  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    window.navigation.addEventListener("navigate", function (ev) {
      try {
        // No owner key (paired browser, computer) or a form being posted: the browser's own navigation, untouched.
        if (!OW || !ev || ev.cancelable !== true || ev.defaultPrevented || ev.formData) return;
        if (ev.downloadRequest !== undefined && ev.downloadRequest !== null) return;
        var dest = ev.destination;
        if (!dest || dest.sameDocument === true || dest.download) return;
        // A step back by the browser itself is left alone (answering it with a new page would trap the reader): the page says how to get back in.
        if (ev.navigationType === "traverse") return;
        if (typeof dest.url !== "string") return;
        var target = ownerNavTarget(dest.url);
        if (!target || ownerNavHasCode(target)) return;
        if (typeof ev.preventDefault !== "function") return;
        ev.preventDefault();
        ownerNavigate(target.href, ev.navigationType !== "push").catch(function () {});
      } catch (e) {}
    });
  }

  // The chat window: its native interface only, no remote script. The brick of window-brick.ts is spliced in ahead of this bridge and
  // holds the back button, fullscreen and the safe areas (AW below); this side keeps the history it reports and the rest of the window's
  // interface.
  function chatWindow(f) {
    var version = /^\d{1,3}(\.\d{1,3}){0,2}$/.test(f.tgVersion || "") ? f.tgVersion : "";
    var AW = window.AgentprotoWindow || null;
    var colour = function (c) { return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : ""; };
    var atLeast = function (v) {
      if (!version) return false;
      var a = version.split(".").map(Number), b = v.split(".").map(Number);
      for (var i = 0; i < 3; i++) { var x = a[i] || 0, y = b[i] || 0; if (x !== y) return x > y; }
      return true;
    };
    var send = function (type, data) {
      // Same shape as the client's own script: an event with no data carries an empty string.
      // True when a channel took the event.
      var d = data === undefined ? "" : data;
      try {
        if (window.TelegramWebviewProxy && typeof window.TelegramWebviewProxy.postEvent === "function") window.TelegramWebviewProxy.postEvent(type, JSON.stringify(d));
        else if (window.external && typeof window.external.notify === "function") window.external.notify(JSON.stringify({ eventType: type, eventData: d }));
        else if (window.parent && window.parent !== window) ORIGINS.forEach(function (o) { window.parent.postMessage(JSON.stringify({ eventType: type, eventData: d }), o); });
        else return false;
        return true;
      } catch (e) { return false; }
    };
    var root = document.documentElement;
    // A data attribute an app MAY use; nothing is repainted and no color-scheme is set.
    var theme = function (bg, header) {
      bg = colour(bg); header = colour(header);
      if (bg) {
        var n = parseInt(bg.slice(1), 16);
        root.setAttribute("data-color-scheme", (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 < 0.5 ? "dark" : "light");
        if (atLeast("6.1")) send("web_app_set_background_color", { color: bg });
      }
      if ((header || bg) && atLeast("6.1")) send("web_app_set_header_color", { color: header || bg });
    };
    // Back: shown only once the page has moved inside the app, one step per press, never past the first page. At the start of a page reached
    // from another one, a press opens that one again, with a code, in place of this one.
    var trail = ownerTrail(), leaving = false;
    var pos = 0, shown = false, hist = window.history, nav = window.navigation;
    // The brick owns the button (an app may ask for it with backButton.show()); the bridge only says whether a step back exists, and keeps
    // the press while one does: the app's own handler runs only when none is left.
    if (AW && typeof AW.bind === "function") AW.bind(function () {
      if (pos > 0) hist.back();
      else if (trail.length && !leaving) {
        leaving = true;
        ownerNavigate(trail[trail.length - 1], true).catch(function () { leaving = false; });
      }
    });
    var showBack = function () {
      var want = pos > 0 || trail.length > 0;
      if (AW && typeof AW.step === "function") { AW.step(want); return; }
      if (want !== shown && atLeast("6.1")) { shown = want; send("web_app_setup_back_button", { is_visible: want }); }
    };
    if (nav && nav.currentEntry && typeof nav.currentEntry.index === "number" && typeof nav.addEventListener === "function") {
      // The entry index against the one at load, and nothing else: a replace never moves it.
      var idx0 = nav.currentEntry.index;
      nav.addEventListener("currententrychange", function () { pos = Math.max(0, nav.currentEntry.index - idx0); showBack(); });
    } else {
      // No navigation API: a step is a new history entry, so a replace is not one. A back step is told from a forward one by the flag
      // it sets, cleared by the next hashchange or after 100 ms.
      var settled = false, delta = 0, len = hist.length, push = hist.pushState, back = hist.back, go = hist.go;
      var settle = function () { settled = true; setTimeout(function () { settled = false; }, 100); };
      var arm = function (d) { delta = d; setTimeout(function () { delta = 0; }, 400); };
      hist.pushState = function () { pos++; len = hist.length + 1; showBack(); return push.apply(hist, arguments); };
      hist.back = function () { arm(-1); return back.apply(hist, arguments); };
      hist.go = function (n) { arm(Number(n) || 0); return go.apply(hist, arguments); };
      addEventListener("popstate", function () { if (delta) { pos = Math.max(0, pos + delta); delta = 0; settle(); showBack(); } });
      addEventListener("hashchange", function () {
        var grew = hist.length > len;
        len = hist.length;
        if (settled) { settled = false; return; }
        if (grew) { pos++; showBack(); }
      });
    }
    var recent = null;
    var onEvent = function (type, data) {
      if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) { data = null; } }
      // One event may arrive through more than one receiver in the same task: it counts once.
      var k = type + "\0" + JSON.stringify(data);
      if (recent === k) return;
      recent = k;
      setTimeout(function () { recent = null; }, 0);
      // The brick takes the press, fullscreen and the two safe areas; what it takes never goes on to the cases below.
      if (AW && typeof AW.handle === "function" && AW.handle(type, data)) return;
      if (type === "back_button_pressed") {
        if (pos > 0) hist.back();
        else if (trail.length && !leaving) {
          leaving = true;
          ownerNavigate(trail[trail.length - 1], true).catch(function () { leaving = false; });
        }
      }
      else if (type === "theme_changed" && data && data.theme_params) theme(data.theme_params.bg_color, data.theme_params.header_bg_color);
    };
    // The receivers the client's own script registers (Telegram.WebView.receiveEvent, TelegramGameProxy.receiveEvent,
    // TelegramGameProxy_receiveEvent). A receiver an app sets later, or an object it swaps in, is kept and still called.
    var ours = function (t, d) { try { onEvent(t, d); } catch (e) {} };
    var hookReceiver = function (o, name) {
      var prev = o[name];
      Object.defineProperty(o, name, { configurable: true, enumerable: true, get: function () { var p = prev; return function () { ours.apply(this, arguments); if (typeof p === "function") return p.apply(this, arguments); }; }, set: function (fn) { prev = fn; } });
    };
    var holder = function (o, prop, name) {
      var cur = o[prop] && typeof o[prop] === "object" ? o[prop] : (o[prop] = {});
      hookReceiver(cur, name);
      Object.defineProperty(o, prop, { configurable: true, enumerable: true, get: function () { return cur; }, set: function (v) { cur = v; if (v && typeof v === "object") { try { hookReceiver(v, name); } catch (e) {} } } });
    };
    try {
      window.Telegram = window.Telegram || {};
      holder(window.Telegram, "WebView", "receiveEvent");
      holder(window, "TelegramGameProxy", "receiveEvent");
      hookReceiver(window, "TelegramGameProxy_receiveEvent");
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
      // Only when the client knows the event and a channel took it; otherwise the browser does what it does.
      if (!atLeast("6.1")) return false;
      return u.protocol === "https:" && u.host === "t.me" ? send("web_app_open_tg_link", { path_full: u.pathname + u.search }) : send("web_app_open_link", { url: u.href });
    };
    document.addEventListener("click", function (ev) {
      if (ev.defaultPrevented || ev.button > 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
      var n = ev.target;
      // a[href] and area[href], HTML or SVG (an SVG anchor's href is an SVGAnimatedString).
      while (n && n.nodeType === 1 && !(/^(a|area)$/i.test(n.tagName) && n.hasAttribute("href"))) n = n.parentNode;
      var href = n && n.nodeType === 1 ? n.href : null;
      if (href && typeof href === "object") href = href.baseVal;
      if (typeof href === "string" && outside(href)) ev.preventDefault();
    });
    send("web_app_ready");
    send("web_app_expand");
    if (atLeast("7.7")) send("web_app_setup_swipe_behavior", { allow_vertical_swipe: false });
    // The brick follows it from here: on a client that has it (8.0 and up) it asks for fullscreen and the safe areas once the page has
    // announced itself, and on an older one it asks for nothing.
    if (AW && typeof AW.start === "function") AW.start({ version: version, announce: false });
    theme(f.tgBg, f.tgHeader);
    showBack();
    return outside;
  }
`
