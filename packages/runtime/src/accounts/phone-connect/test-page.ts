/**
 * The trial page of the phone-connect door.
 *
 * It proves one thing: that a phone can reach this machine through the door's
 * address and from there open the real official sign-in pages in its system
 * browser. It collects nothing: no form, no input, no code, no access. Its
 * links come from a request prepared locally ({@link prepareTestRequest}),
 * never from the request that loads the page.
 *
 * Opening: inside Telegram the page asks the client to open the link in the
 * system browser (`Telegram.WebApp.openLink(url, { try_browser: true })`).
 * A client may keep its own in-app browser, and the page cannot read where the
 * link opened, so after each tap it checks whether the page was left. If not,
 * it shows an explicit action (open again, copy the address) instead of
 * pretending it worked.
 *
 * The one third-party script is Telegram's own client library, which is what
 * provides `Telegram.WebApp`. The page works without it (plain links).
 */

import { randomBytes } from "node:crypto"

export type PageLanguage = "en" | "fr"

export interface TestLink {
  readonly id: string
  readonly label: string
  readonly url: string
}

export interface TestRequest {
  /** A short, non-secret marker shown on the page so a person can tell it is the same attempt after a reload. */
  readonly resumeMarker: string
  readonly language: PageLanguage
  readonly links: readonly TestLink[]
}

/** The hosts an official sign-in link of the trial may point to. Anything else is refused. */
export const OFFICIAL_HOSTS: readonly string[] = [
  "claude.ai",
  "claude.com",
  "platform.claude.com",
  "chatgpt.com",
  "auth.openai.com",
  "openai.com",
]

export const TELEGRAM_SCRIPT_URL = "https://telegram.org/js/telegram-web-app.js"

/** The sign-in pages the trial opens by default. The exact links and labels are confirmed with the real pages. */
export const DEFAULT_LINKS: readonly { id: string; url: string; label: Record<PageLanguage, string> }[] = [
  { id: "claude", url: "https://claude.ai/login", label: { en: "Open Claude", fr: "Ouvrir Claude" } },
  { id: "openai", url: "https://chatgpt.com/auth/login", label: { en: "Open OpenAI", fr: "Ouvrir OpenAI" } },
]

export function isOfficialLink(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  return u.protocol === "https:" && u.username === "" && u.password === "" && u.port === "" && OFFICIAL_HOSTS.includes(u.hostname)
}

export interface PrepareTestRequestOptions {
  readonly language?: PageLanguage
  /** Replace the default links (still checked against {@link OFFICIAL_HOSTS}). */
  readonly links?: readonly { id: string; url: string; label?: string }[]
}

/** Prepares the trial request on this machine. Throws when a link is not an official https link. */
export function prepareTestRequest(opts: PrepareTestRequestOptions = {}): TestRequest {
  const language = opts.language ?? "en"
  const source = opts.links ?? DEFAULT_LINKS.map(l => ({ id: l.id, url: l.url, label: l.label[language] }))
  const links = source.map(l => {
    if (!isOfficialLink(l.url)) throw new Error(`phone-connect: "${l.id}" is not an official https link`)
    return { id: l.id, label: l.label ?? l.id, url: l.url }
  })
  if (links.length === 0) throw new Error("phone-connect: a trial request needs at least one link")
  const marker = randomBytes(3).toString("hex").toUpperCase()
  return { resumeMarker: `T-${marker}`, language, links }
}

interface Texts {
  title: string
  intro: string
  marker: string
  keep: string
  nothing: string
  notOpened: string
  again: string
  copy: string
  copied: string
}

const TEXTS: Record<PageLanguage, Texts> = {
  en: {
    title: "Connection check",
    intro: "This page checks that your phone can reach your computer and open the official sign-in pages.",
    marker: "Reference",
    keep: "If you reload or come back later, look for the same reference.",
    nothing: "Nothing to type here. This page never asks for a code or a password.",
    notOpened: "Did the page open in your browser? If not:",
    again: "Open in my browser",
    copy: "Copy the address",
    copied: "Address copied.",
  },
  fr: {
    title: "Vérification de la connexion",
    intro: "Cette page vérifie que ton téléphone joint ton ordinateur et ouvre les pages officielles de connexion.",
    marker: "Repère",
    keep: "Si tu recharges ou reviens plus tard, cherche le même repère.",
    nothing: "Rien à saisir ici. Cette page ne demande jamais de code ni de mot de passe.",
    notOpened: "La page s’est-elle ouverte dans ton navigateur ? Sinon :",
    again: "Ouvrir dans mon navigateur",
    copy: "Copier l’adresse",
    copied: "Adresse copiée.",
  },
}

const esc = (v: string): string =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")

export interface RenderOptions {
  readonly nonce: string
  /** Load Telegram's client library. Default true. */
  readonly telegramScript?: boolean
}

/** The Content-Security-Policy of the page: this origin only, plus Telegram's library when it is loaded. */
export function pageCsp(nonce: string, telegramScript = true): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'${telegramScript ? " https://telegram.org" : ""}`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'none'",
    "img-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors https://web.telegram.org https://*.telegram.org",
  ].join("; ")
}

export function renderTestPage(request: TestRequest, opts: RenderOptions): string {
  const t = TEXTS[request.language]
  const nonce = esc(opts.nonce)
  const links = request.links
    .map(l => `<li><a class="go" data-link="${esc(l.id)}" href="${esc(l.url)}" rel="noopener noreferrer">${esc(l.label)}</a></li>`)
    .join("")
  return `<!doctype html>
<html lang="${request.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(t.title)}</title>
<style nonce="${nonce}">
body{font:18px/1.5 system-ui,sans-serif;margin:0;padding:1.25rem;max-width:34rem}
h1{font-size:1.4rem}
.marker{font:700 1.3rem ui-monospace,monospace;letter-spacing:.05em}
ul{list-style:none;padding:0}li{margin:.75rem 0}
a.go,button{display:block;box-sizing:border-box;width:100%;padding:.9rem 1rem;font:inherit;text-align:center;border:2px solid currentColor;border-radius:.6rem;background:none;color:inherit;text-decoration:none}
#fallback{display:none;margin-top:1.25rem}
</style>
${opts.telegramScript === false ? "" : `<script nonce="${nonce}" src="${TELEGRAM_SCRIPT_URL}"></script>`}
</head>
<body>
<h1>${esc(t.title)}</h1>
<p>${esc(t.intro)}</p>
<p>${esc(t.marker)}: <span class="marker" id="marker">${esc(request.resumeMarker)}</span></p>
<p>${esc(t.keep)}</p>
<ul>${links}</ul>
<p>${esc(t.nothing)}</p>
<div id="fallback" role="status" aria-live="polite">
<p>${esc(t.notOpened)}</p>
<a class="go" id="again" target="_blank" rel="noopener noreferrer" href="#">${esc(t.again)}</a>
<p></p>
<button type="button" id="copy">${esc(t.copy)}</button>
<p id="copied" hidden>${esc(t.copied)}</p>
</div>
<script nonce="${nonce}">
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  if (tg && tg.ready) { try { tg.ready(); } catch (e) {} }
  var left = false, last = null, timer = null;
  function gone() { left = true; }
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") gone(); });
  window.addEventListener("pagehide", gone);
  if (tg && tg.onEvent) { try { tg.onEvent("deactivated", gone); } catch (e) {} }
  function showFallback() {
    if (left || !last) return;
    var box = document.getElementById("fallback");
    document.getElementById("again").setAttribute("href", last);
    box.style.display = "block";
  }
  var links = document.querySelectorAll("a[data-link]");
  for (var i = 0; i < links.length; i++) {
    links[i].addEventListener("click", function (ev) {
      var url = this.getAttribute("href");
      last = url; left = false;
      if (tg && tg.openLink) {
        ev.preventDefault();
        try { tg.openLink(url, { try_browser: true }); } catch (e) { window.open(url, "_blank", "noopener,noreferrer"); }
        if (timer) clearTimeout(timer);
        timer = setTimeout(showFallback, 1800);
      }
    });
  }
  document.getElementById("copy").addEventListener("click", function () {
    if (!last) return;
    var done = function () { document.getElementById("copied").hidden = false; };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(last).then(done, function () {});
  });
})();
</script>
</body>
</html>
`
}
