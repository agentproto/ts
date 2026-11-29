/** The Telegram webview notice shared by the pair page and the status page. */

import { openExternally, type TelegramEnv } from "../lib/telegram"
import { button, externalLink, h, p, type Child } from "./dom"

export function telegramNotice(url: string, extra: Child[] = []): HTMLElement {
  const win = window as unknown as TelegramEnv["win"]
  return h(
    "div",
    { class: "telegram-notice" },
    p("This Telegram window does not keep the pairing: open this link in Chrome."),
    button("Open in browser", () => {
      if (openExternally(url, win) === "anchor") window.open(url, "_blank", "noopener,noreferrer")
    }),
    externalLink("Or open as a link", url),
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
