/**
 * The shared brick of a page shown inside a messaging client's chat window (a Telegram Mini App), as plain script source:
 *
 *   - fullscreen (`web_app_request_fullscreen`), asked at opening on a client that has it (8.0 and up) and never on an older one, with
 *     `fullscreen_changed` and `fullscreen_failed` followed into `AgentprotoWindow.fullscreen` and a `data-tg-fullscreen` attribute;
 *   - safe areas: `web_app_request_safe_area` and `web_app_request_content_safe_area` asked on the same clients, with
 *     `safe_area_changed` and `content_safe_area_changed` turned into the `--tg-safe-area-inset-*` and `--tg-content-safe-area-inset-*`
 *     variables on `<html>`, so a page reads the insets in CSS and moves nothing itself;
 *   - `window.AgentprotoWindow.backButton = { show(), hide(), onPress(fn) }`, on client 6.1 and up, built on the history the page bridge
 *     already keeps: while a step back exists the bridge takes the press, and the app's own `fn` runs only when none is left.
 *
 * It is used twice, from this one source. `STANDALONE_REST_BRIDGE_SCRIPT` splices `WINDOW_BRICK_SOURCE` before the owner-opening part of its
 * bridge, which starts it (`start`), tells it about a history step (`step`) and hands it the press; and `WINDOW_SCRIPT_SOURCE` is served as a
 * file at `/apps/<appId>/open/telegram/window.js`, for a page the daemon does not rewrite — a page opened by a link — that includes it with
 * `<script src>`. There it starts itself and takes its events from the client directly, since no bridge runs on that page.
 *
 * Display only, and never a right. The client version it judges is the page's own word — a launch key of its own address, or the query of
 * its own `<script src>` — so a page that declares a version gets a request it could have sent itself, and nothing else: no origin, version or
 * start parameter here is read as an authorization, and the file served at `window.js` is public, carries no key, no token, no account and no
 * address of the daemon (the only hosts it names are the public web client origins a frame may post to).
 */

/** What `window.AgentprotoWindow` is: the whole surface this brick adds, and nothing behind it. */
export const WINDOW_BRICK_SOURCE = String.raw`(function () {
  if (window.AgentprotoWindow) return;
  var ORIGINS = ["https://web.telegram.org", "https://webk.telegram.org", "https://webz.telegram.org"];
  var VERSION = /^\d{1,3}(\.\d{1,3}){0,2}$/;
  var safePrefix = "--tg-safe-area-inset-", contentPrefix = "--tg-content-safe-area-inset-";
  var version = "", fullscreen = "off", shown = false, wanted = false, hasStep = false, stepBack = null, handler = null;
  var started = false, attached = false, recent = null;

  // The version, before anything touches the address: a launch key the page carries (the bridge's own page gets one per move, and a client
  // opened from a chat writes it too), else the query of the script's own address. Both are the page's words: display only.
  var declared = (function () {
    var from = function (raw) { return VERSION.test(raw || "") ? raw : ""; };
    var found = "";
    try {
      var frag = String(location.hash || "").replace(/^#/, "").split("&");
      for (var i = 0; i < frag.length; i++) {
        var at = frag[i].indexOf("="), k = at < 0 ? frag[i] : frag[i].slice(0, at);
        if (k !== "tgWebAppVersion" && k !== "tgVersion") continue;
        var raw = at < 0 ? "" : frag[i].slice(at + 1);
        try { raw = decodeURIComponent(raw); } catch (e) {}
        if (found === "") found = from(raw);
      }
    } catch (e) {}
    if (found !== "") return found;
    try {
      var src = document.currentScript && document.currentScript.src;
      if (src) found = from(new URL(src, location.href).searchParams.get("tgVersion"));
    } catch (e) {}
    return found;
  })();

  // The same channels the client's own script uses, and nothing else: an event a client takes, or none at all.
  function send(type, data) {
    var d = data === undefined ? "" : data;
    try {
      if (window.TelegramWebviewProxy && typeof window.TelegramWebviewProxy.postEvent === "function") window.TelegramWebviewProxy.postEvent(type, JSON.stringify(d));
      else if (window.external && typeof window.external.notify === "function") window.external.notify(JSON.stringify({ eventType: type, eventData: d }));
      else if (window.parent && window.parent !== window) ORIGINS.forEach(function (o) { window.parent.postMessage(JSON.stringify({ eventType: type, eventData: d }), o); });
      else return false;
      return true;
    } catch (e) { return false; }
  }
  function atLeast(v) {
    if (!VERSION.test(version)) return false;
    var a = version.split(".").map(Number), b = v.split(".").map(Number);
    for (var i = 0; i < 3; i++) { var x = a[i] || 0, y = b[i] || 0; if (x !== y) return x > y; }
    return true;
  }
  function root() { return document.documentElement; }
  // A state a page may read or style on, never a thing that acts.
  function mark() {
    api.fullscreen = fullscreen;
    try { if (root() && root().setAttribute) root().setAttribute("data-tg-fullscreen", fullscreen); } catch (e) {}
  }
  function pixels(n) { return typeof n === "number" && n >= 0 && n <= 10000 ? Math.round(n) + "px" : ""; }
  function insets(prefix, box) {
    if (!box || typeof box !== "object") return undefined;
    var out = {}, style = root() && root().style;
    ["top", "bottom", "left", "right"].forEach(function (side) {
      var value = pixels(box[side]);
      if (value === "") return;
      out[side] = Math.round(box[side]);
      try { if (style && typeof style.setProperty === "function") style.setProperty(prefix + side, value); } catch (e) {}
    });
    return out;
  }
  // The button is visible when the page asked for it or when the bridge has a step back; the bridge keeps the press while it has one.
  function sync() {
    var want = wanted || hasStep;
    if (want === shown) return;
    shown = want;
    if (atLeast("6.1")) send("web_app_setup_back_button", { is_visible: want });
  }
  function press() {
    if (hasStep && stepBack) { try { stepBack(); } catch (e) {} return; }
    if (handler) { try { handler(); } catch (e) {} }
  }
  function handle(type, data) {
    if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) { data = null; } }
    if (type === "back_button_pressed") { press(); return true; }
    if (type === "fullscreen_changed") { fullscreen = data && data.is_fullscreen === true ? "on" : "off"; mark(); return true; }
    if (type === "fullscreen_failed") { fullscreen = "failed"; mark(); return true; }
    if (type === "safe_area_changed") { api.safeArea = insets(safePrefix, data && data.safeAreaInset); return true; }
    if (type === "content_safe_area_changed") { api.contentSafeArea = insets(contentPrefix, data && data.contentSafeAreaInset); return true; }
    return false;
  }

  var api = {
    version: "",
    fullscreen: "off",
    safeArea: null,
    contentSafeArea: null,
    backButton: {
      show: function () { wanted = true; sync(); return api.backButton; },
      hide: function () { wanted = false; sync(); return api.backButton; },
      // One handler at a time: the newest call wins, and the returned function takes it away if it is still the one.
      onPress: function (fn) {
        handler = typeof fn === "function" ? fn : null;
        return function () { if (handler === fn) handler = null; };
      }
    },
    send: send,
    handle: handle,
    // The history the page bridge keeps, and the step back it takes itself: while it reports one, a press is its own and never the app's.
    step: function (has) { hasStep = has === true; sync(); },
    bind: function (back) { stepBack = typeof back === "function" ? back : null; },
    start: function (options) {
      options = options || {};
      if (started) return api;
      started = true;
      version = VERSION.test(options.version || "") ? options.version : declared;
      api.version = version;
      // A page with no bridge (one opened by a link) takes its events from the client here; a page that has one is fed by it instead, so
      // one event is never handled twice.
      if (options.attach === true) attach();
      if (options.announce === true) { send("web_app_ready"); send("web_app_expand"); }
      if (atLeast("8.0")) {
        fullscreen = "pending";
        mark();
        send("web_app_request_fullscreen", {});
        send("web_app_request_safe_area", {});
        send("web_app_request_content_safe_area", {});
      }
      return api;
    }
  };
  window.AgentprotoWindow = api;

  // The receivers the client's own script registers (Telegram.WebView.receiveEvent, TelegramGameProxy.receiveEvent,
  // TelegramGameProxy_receiveEvent) and the frame's own messages. A receiver the page sets later, or an object it swaps in, is kept.
  function attach() {
    if (attached) return;
    attached = true;
    var ours = function (type, data) {
      var key = type + "\u0000" + (typeof data === "string" ? data : JSON.stringify(data));
      if (recent === key) return;
      recent = key;
      try { setTimeout(function () { recent = null; }, 0); } catch (e) { recent = null; }
      try { handle(type, data); } catch (e) {}
    };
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
    try {
      if (typeof window.addEventListener === "function") window.addEventListener("message", function (ev) {
        if (!ev || ev.source !== window.parent || ORIGINS.indexOf(ev.origin) < 0 || typeof ev.data !== "string") return;
        try { var m = JSON.parse(ev.data); if (m && typeof m.eventType === "string") ours(m.eventType, m.eventData); } catch (e) {}
      });
    } catch (e) {}
  }
})();
`

/** The file served at `/apps/<appId>/open/telegram/window.js`: the brick, started by itself, in one request a page may include as it is. */
export const WINDOW_SCRIPT_SOURCE = `${WINDOW_BRICK_SOURCE}\nwindow.AgentprotoWindow.start({ announce: true, attach: true });\n`
