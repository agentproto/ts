/**
 * Texts of the `/d/<id>` status page (and the few helpers it shares with the
 * pair page: the simple pairing instruction, the Telegram notice, the storage
 * warning). Kept free of DOM imports so both languages are unit-testable under
 * node. English is the default and stays the reference wording.
 */

import type { DeviceKind } from "./device"
import type { Lang } from "./lang"

export interface SimplePairingText {
  title: string
  /** Three short numbered steps. Phone/tablet and computer browser differ
   *  only in the first step (where agentproto runs). */
  phone: readonly [string, string, string]
  computer: readonly [string, string, string]
  /** Deep link: once done, the requested app opens by itself. */
  once: string
  /** No deep link: same instruction, minus the app sentence. */
  onceOnly: string
  connected: string
  /** Quiet link under the button for people without a screen on the computer. */
  otherWays: string
}

/** Existing public phone-pairing guide on the docs site. */
export const PAIRING_DOCS_URL = "https://agentproto.sh/docs/cli/guides/phone-pairing"

export interface OtherWaysLink {
  label: string
  href: string
  target: "_blank"
  rel: "noopener noreferrer"
}

/** The quiet docs link shared by the not-paired screen and the waiting screen. */
export function otherWaysLink(lang: Lang): OtherWaysLink {
  return {
    label: statusText(lang).simplePairing.otherWays,
    href: PAIRING_DOCS_URL,
    target: "_blank",
    rel: "noopener noreferrer",
  }
}

export interface StatusText {
  daemonFallback: string
  storageWarning: string
  simplePairing: SimplePairingText
  connecting: { eyebrow: string; title: (daemon: string) => string; body: string }
  open: { eyebrow: string; title: (daemon: string) => string; opening: string; openControlCenter: string }
  stuck: { eyebrow: string; title: (daemon: string) => string; body: string; openPage: string }
  offline: {
    eyebrow: string
    title: (daemon: string) => string
    bodyBefore: string
    bodyAfter: string
    retryNow: string
    unknownPairing: string
    pairAgain: string
    pairAgainIntro: string
    forgetComputer: string
    forgetConfirm: (daemon: string) => string
    forgetConfirmButton: string
    cancel: string
  }
  revoked: { eyebrow: string; title: (daemon: string) => string; body: string; forgetDaemon: string }
  outdated: { eyebrow: string; title: string; body: (daemon: string) => string; forgetOldPairing: string }
  error: { eyebrow: string; title: string; unknownError: string; noServiceWorkers: string }
  wrongAddress: { eyebrow: string; title: string; bodyBefore: string; bodyBetween: string; bodyAfter: string; openHost: (host: string) => string }
  telegram: { warning: string; openInBrowser: string; orOpenAsLink: string }
}

const EN: StatusText = {
  daemonFallback: "your daemon",
  storageWarning:
    "This browser may erase the pairing. Add this page to the home screen (browser menu, \"Add to Home screen\" or \"Install app\") and open it from there, so the pairing is kept.",
  simplePairing: {
    title: "Connect this browser to your computer",
    phone: [
      'On your computer, open the agentproto config app, go to the Remote tab, then click "Pair a phone".',
      "Copy the link it shows and open it here, in this browser.",
      "On the computer, confirm.",
    ],
    computer: [
      'On the computer running agentproto, open the agentproto config app, go to the Remote tab, then click "Pair a phone".',
      "Copy the link it shows and open it here, in this browser.",
      "On the computer, confirm.",
    ],
    once: "You only need to do this once. The app will open on its own afterwards.",
    onceOnly: "You only need to do this once.",
    connected: "I've connected it",
    otherWays: "Other ways to connect",
  },
  connecting: {
    eyebrow: "paired · connecting",
    title: daemon => `Connecting to ${daemon}…`,
    body: "Opening the end-to-end tunnel through the rendezvous. The Control Center loads from the daemon itself.",
  },
  open: {
    eyebrow: "connected",
    title: daemon => `Connected to ${daemon}`,
    opening: "Opening the Control Center…",
    openControlCenter: "Open the Control Center",
  },
  stuck: {
    eyebrow: "connected · page not opened",
    title: daemon => `Connected to ${daemon}`,
    body: "The pairing works, but this window did not open the page.",
    openPage: "Open the page",
  },
  offline: {
    eyebrow: "daemon offline · retrying",
    title: daemon => `${daemon} is unreachable`,
    bodyBefore: "Retrying on its own. Check that the computer is awake and the daemon is running (",
    bodyAfter: ").",
    retryNow: "Retry now",
    unknownPairing: "The computer may be off, or it may no longer know this pairing.",
    pairAgain: "Pair again",
    pairAgainIntro: "To pair again, get a fresh pairing link on the computer:",
    forgetComputer: "Forget this computer",
    forgetConfirm: daemon =>
      `Forget the pairing with ${daemon} in this browser? You will need a new pairing link to reconnect.`,
    forgetConfirmButton: "Forget this computer",
    cancel: "Cancel",
  },
  revoked: {
    eyebrow: "revoked",
    title: daemon => `This phone was unpaired from ${daemon}`,
    body: "The daemon revoked this device, so it can't reconnect. To use it again, follow these steps:",
    forgetDaemon: "Forget this daemon",
  },
  outdated: {
    eyebrow: "not paired · outdated pairing",
    title: "Pair this phone again",
    body: daemon =>
      `This phone was paired with ${daemon} using an older pairing protocol, which the daemon no longer accepts. Make sure agentproto is up to date on the computer, then follow these steps:`,
    forgetOldPairing: "Forget the old pairing",
  },
  error: {
    eyebrow: "error",
    title: "Couldn't start the Control Center",
    unknownError: "unknown error",
    noServiceWorkers: "This browser has no service workers.",
  },
  wrongAddress: {
    eyebrow: "wrong address",
    title: "This address serves another daemon",
    bodyBefore: "This address belongs to daemon ",
    bodyBetween: " only. Daemon ",
    bodyAfter: " has its own:",
    openHost: host => `Open ${host}`,
  },
  telegram: {
    warning: "This Telegram window won't keep the connection. Open this link in your browser.",
    openInBrowser: "Open in browser",
    orOpenAsLink: "Or open as a link",
  },
}

const FR: StatusText = {
  daemonFallback: "votre ordinateur",
  storageWarning:
    "Ce navigateur peut effacer l'appairage. Ajoute cette page à l'écran d'accueil (menu du navigateur, « Ajouter à l'écran d'accueil » ou « Installer l'application »), puis ouvre-la depuis là pour le conserver.",
  simplePairing: {
    title: "Relie ce navigateur à ton ordinateur",
    phone: [
      "Sur ton ordinateur, ouvre l'app agentproto config, onglet Remote, puis clique sur « Pair a phone ».",
      "Copie le lien affiché et ouvre-le ici, dans ce navigateur.",
      "Sur l'ordinateur, confirme.",
    ],
    computer: [
      "Sur l'ordinateur où tourne agentproto, ouvre l'app agentproto config, onglet Remote, puis clique sur « Pair a phone ».",
      "Copie le lien affiché et ouvre-le ici, dans ce navigateur.",
      "Sur l'ordinateur, confirme.",
    ],
    once: "C'est à faire une seule fois. L'app s'ouvrira ensuite toute seule.",
    onceOnly: "C'est à faire une seule fois.",
    connected: "J'ai relié ce navigateur",
    otherWays: "Autres façons de relier",
  },
  connecting: {
    eyebrow: "appairé · connexion",
    title: daemon => `Connexion à ${daemon}…`,
    body: "Ouverture du tunnel chiffré de bout en bout. Le Control Center se charge directement depuis l'ordinateur.",
  },
  open: {
    eyebrow: "connecté",
    title: daemon => `Connecté à ${daemon}`,
    opening: "Ouverture du Control Center…",
    openControlCenter: "Ouvrir le Control Center",
  },
  stuck: {
    eyebrow: "connecté · page non ouverte",
    title: daemon => `Connecté à ${daemon}`,
    body: "L'appairage fonctionne, mais cette fenêtre n'a pas ouvert la page.",
    openPage: "Ouvrir la page",
  },
  offline: {
    eyebrow: "ordinateur hors ligne · nouvelle tentative",
    title: daemon => `${daemon} ne répond pas`,
    bodyBefore: "Nouvelle tentative automatique. Vérifie que l'ordinateur est allumé et que le service tourne (",
    bodyAfter: ").",
    retryNow: "Réessayer maintenant",
    unknownPairing: "L'ordinateur est peut-être éteint, ou il ne reconnaît peut-être plus cet appairage.",
    pairAgain: "Relier à nouveau",
    pairAgainIntro: "Pour relier à nouveau, obtiens un nouveau lien d'appairage sur l'ordinateur :",
    forgetComputer: "Oublier cet ordinateur",
    forgetConfirm: daemon =>
      `Oublier l'appairage avec ${daemon} dans ce navigateur ? Il faudra un nouveau lien d'appairage pour te reconnecter.`,
    forgetConfirmButton: "Oublier cet ordinateur",
    cancel: "Annuler",
  },
  revoked: {
    eyebrow: "appairage révoqué",
    title: daemon => `Cet appareil a été dissocié de ${daemon}`,
    body: "L'ordinateur a retiré cet appareil : il ne peut plus se reconnecter. Pour l'utiliser à nouveau, suis ces étapes :",
    forgetDaemon: "Oublier cet ordinateur",
  },
  outdated: {
    eyebrow: "appareil non appairé · appairage obsolète",
    title: "Refais l'appairage de cet appareil",
    body: daemon =>
      `Cet appareil était appairé à ${daemon} avec une ancienne version du protocole d'appairage, que l'ordinateur n'accepte plus. Vérifie qu'agentproto est à jour sur l'ordinateur, puis suis ces étapes :`,
    forgetOldPairing: "Oublier l'ancien appairage",
  },
  error: {
    eyebrow: "erreur",
    title: "Impossible de démarrer le Control Center",
    unknownError: "erreur inconnue",
    noServiceWorkers: "Ce navigateur ne prend pas en charge les service workers.",
  },
  wrongAddress: {
    eyebrow: "mauvaise adresse",
    title: "Cette adresse correspond à un autre ordinateur",
    bodyBefore: "Cette adresse n'appartient qu'à l'ordinateur ",
    bodyBetween: ". L'ordinateur ",
    bodyAfter: " a la sienne :",
    openHost: host => `Ouvrir ${host}`,
  },
  telegram: {
    warning: "Cette fenêtre Telegram ne gardera pas la connexion. Ouvre ce lien dans ton navigateur.",
    openInBrowser: "Ouvrir dans le navigateur",
    orOpenAsLink: "Ou ouvrir comme lien",
  },
}

export function statusText(lang: Lang): StatusText {
  return lang === "fr" ? FR : EN
}

/** The three pairing steps for this device kind (revoked and outdated reuse
 *  them instead of the old terminal command). */
export function pairingSteps(lang: Lang, device: DeviceKind): readonly [string, string, string] {
  const simple = statusText(lang).simplePairing
  return device === "phone" ? simple.phone : simple.computer
}

export interface NotPairedCopy {
  /** Deliberately none: the simple screen has no "not paired" eyebrow. */
  eyebrow: null
  title: string
  steps: readonly [string, string, string]
  once: string
  button: string
  otherWays: string
}

/** Every visible string of the simple not_paired screen. */
export function notPairedCopy(lang: Lang, device: DeviceKind, deep: boolean): NotPairedCopy {
  const simple = statusText(lang).simplePairing
  return {
    eyebrow: null,
    title: simple.title,
    steps: device === "phone" ? simple.phone : simple.computer,
    once: deep ? simple.once : simple.onceOnly,
    button: simple.connected,
    otherWays: simple.otherWays,
  }
}
