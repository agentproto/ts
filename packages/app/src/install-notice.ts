/**
 * Shared install notice (AIP trust notice): shown before an app is installed.
 * The sentence is identical across CLI, the app_install approval card, the
 * store panel, and any other install path so the person sees the same words.
 */

export const APP_INSTALL_NOTICE_EN =
  "This app runs programs on this computer with your permissions. Install it only if you trust where it comes from."

export const APP_INSTALL_NOTICE_FR =
  "Cette application exécute des programmes sur cet ordinateur avec vos autorisations. Installez-la uniquement si vous faites confiance à sa provenance."

export type InstallSourceKind = "git" | "package" | "file"

/** The source label shown after the notice. Publisher is declared, not verified. */
export function formatInstallSourceLine(input: {
  kind: InstallSourceKind
  ref: string
  publisher?: string
  locale?: "en" | "fr"
}): string {
  const locale = input.locale ?? "en"
  const publisher = input.publisher?.trim()
  const publisherPart = publisher
    ? locale === "fr"
      ? `Éditeur : ${publisher} (déclaré, non vérifié).`
      : `Publisher: ${publisher} (declared, not verified).`
    : locale === "fr"
      ? "Éditeur : inconnu (déclaré, non vérifié)."
      : "Publisher: unknown (declared, not verified)."
  const kindLabel =
    locale === "fr"
      ? { git: "adresse git", package: "paquet", file: "fichier" }[input.kind]
      : { git: "git address", package: "package", file: "file" }[input.kind]
  const sourceLabel = locale === "fr" ? "Source" : "Source"
  return `${publisherPart} ${sourceLabel}: ${input.ref} (${kindLabel}).`
}

export function formatInstallNotice(input: {
  kind: InstallSourceKind
  ref: string
  publisher?: string
  locale?: "en" | "fr"
}): string {
  const locale = input.locale ?? "en"
  const sentence = locale === "fr" ? APP_INSTALL_NOTICE_FR : APP_INSTALL_NOTICE_EN
  return `${sentence}\n${formatInstallSourceLine(input)}`
}
