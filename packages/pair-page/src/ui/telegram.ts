/** The Telegram webview notice shared by the pair page and the status page. */

import type { Lang } from "../lib/lang"
import { statusText } from "../lib/status-text"
import { openExternally, type TelegramEnv } from "../lib/telegram"
import { button, externalLink, h, p, type Child } from "./dom"

export function telegramNotice(url: string, extra: Child[] = [], lang: Lang = "en"): HTMLElement {
  const win = window as unknown as TelegramEnv["win"]
  const text = statusText(lang).telegram
  return h(
    "div",
    { class: "telegram-notice" },
    p(text.warning),
    button(text.openInBrowser, () => {
      if (openExternally(url, win) === "anchor") window.open(url, "_blank", "noopener,noreferrer")
    }),
    externalLink(text.orOpenAsLink, url),
    ...extra,
  )
}

export function telegramEnv(): TelegramEnv {
  return {
    userAgent: navigator.userAgent,
    hash: window.location.hash,
    win: window as unknown as TelegramEnv["win"],
  }
}
