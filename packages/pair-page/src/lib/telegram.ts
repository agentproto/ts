/**
 * Telegram mini-app webview detection and escape hatch. A Telegram webview
 * (notably on Android) can drop this origin's IndexedDB between launches, so a
 * pairing confirmed there works for a minute and is gone the next time a
 * button opens the page. Detecting it lets the pages say so and offer the
 * system browser instead. No DOM-only imports: the helpers take the pieces of
 * `window` they read, so they run under node in tests.
 */

export interface TelegramEnv {
  userAgent: string
  /** `location.hash`, with or without the leading `#`. */
  hash: string
  win?: {
    TelegramWebviewProxy?: { postEvent?: (eventType: string, eventData: string) => void }
    Telegram?: {
      WebApp?: {
        openLink?: (url: string, options?: { try_browser?: string }) => void
        initData?: string
        initDataUnsafe?: { user?: { language_code?: string } }
      }
    }
  }
}

/** The Telegram account's `language_code`, when the WebApp SDK exposes it. */
export function telegramLanguage(env: TelegramEnv): string | undefined {
  const webApp = env.win?.Telegram?.WebApp
  const direct = webApp?.initDataUnsafe?.user?.language_code
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim()
  const initData = webApp?.initData
  if (typeof initData !== "string" || initData === "") return undefined
  try {
    const user = new URLSearchParams(initData).get("user")
    if (!user) return undefined
    const language = (JSON.parse(user) as { language_code?: unknown }).language_code
    return typeof language === "string" && language.trim() !== "" ? language.trim() : undefined
  } catch {
    return undefined
  }
}

export function isTelegramWebview(env: TelegramEnv): boolean {
  const win = env.win ?? {}
  if (win.TelegramWebviewProxy || win.Telegram?.WebApp) return true
  if (/\bTelegram(?:-Android|Bot)?\b/i.test(env.userAgent)) return true
  return /(?:^#?|&)tgWebApp[A-Za-z]*=/.test(env.hash)
}

/** The fragment without the parameters Telegram adds (`tgWebAppData`, …). */
export function stripTelegramParams(fragment: string): string {
  const kept = fragment
    .replace(/^#/, "")
    .split("&")
    .filter(part => part !== "" && !part.startsWith("tgWebApp"))
  return kept.join("&")
}

export type OpenExternalMethod = "webapp" | "proxy" | "anchor"

/**
 * Ask Telegram to open `url` in the system browser: `WebApp.openLink` when the
 * SDK is present, else the `web_app_open_link` event through the webview
 * proxy. Returns the method used; `anchor` means neither is there and the
 * caller must fall back to a `target=_blank` link.
 */
export function openExternally(url: string, win: TelegramEnv["win"] = {}): OpenExternalMethod {
  const webApp = win.Telegram?.WebApp
  if (webApp?.openLink) {
    webApp.openLink(url, { try_browser: "chrome" })
    return "webapp"
  }
  if (win.TelegramWebviewProxy?.postEvent) {
    win.TelegramWebviewProxy.postEvent("web_app_open_link", JSON.stringify({ url, try_browser: "chrome" }))
    return "proxy"
  }
  return "anchor"
}
