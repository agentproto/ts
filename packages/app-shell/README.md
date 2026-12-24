# @agentproto/app-shell

A framework-free shell for agent apps: design tokens, component styles, kit
persistence and the sidebar/topbar/tab bar markup. Plain ESM and CSS, no runtime
dependency, no build step. It works from a single-file HTML build (inline the
CSS, import the ESM) and from a React or Vite app (React renders its own markup
against the same class vocabulary).

```sh
pnpm add @agentproto/app-shell
```

## What is in the box

| Export | What |
| --- | --- |
| `@agentproto/app-shell/tokens.css` | `--color-*`, typography, spacing, radii and elevation variables, plus the built-in kits |
| `@agentproto/app-shell/components.css` | shell, panels, badges, buttons, tables, widgets and responsive rules, written against the tokens |
| `@agentproto/app-shell` | `KITS`, `applyKit`, `initialKit`, `renderShell`, `renderTopbar`, `renderTabbar`, `navCount`, `escapeHtml`, with types |

```css
@import "@agentproto/app-shell/tokens.css";
@import "@agentproto/app-shell/components.css";
```

## Rendering the shell

`brand` and `logo` are required. Every user-facing label is a parameter with a
neutral English default, so a localised app passes its own strings.

```js
import { applyKit, initialKit, renderShell, renderTopbar } from "@agentproto/app-shell"

const STORAGE_KEY = "my-app.kit" // required: namespace it per app

document.body.innerHTML = renderShell("inbox", { inbox: 3 }, {
  brand: "Acme Desk",
  logo: "AD",
  home: "inbox",
  navItems: [
    { route: "inbox", label: "Inbox", count: "inbox" },
    { label: "Reports" }, // no route: rendered as a "soon" placeholder
  ],
  navLabel: "Main navigation",
  live: true,
  liveCaption: "Local data, read only",
})

document.getElementById("topbar").innerHTML = renderTopbar({
  title: "Inbox",
  demoLabel: "", // text of the optional demo chip; omitted when empty
  kitLabel: "Kit",
  kitAriaLabel: "Visual kit",
})

applyKit(initialKit(location.search, STORAGE_KEY), STORAGE_KEY)
```

| Option | Default |
| --- | --- |
| `renderShell` `brand`, `logo` | required, throws when missing |
| `renderShell` `home` | `""` (the brand links to `#/`) |
| `renderShell` `navLabel` | `"Main navigation"` |
| `renderShell` `liveCaption` / `idleCaption` | `""` / `""` (sidebar footer when `live` is true / false) |
| `renderTopbar` `demoLabel` | `""` (chip omitted) |
| `renderTopbar` `kitLabel` / `kitAriaLabel` | `"Kit"` / `"Visual kit"` |
| `renderTopbar` `kits` | the built-in `KITS` |

`applyKit(value, storageKey)` and `initialKit(search, storageKey)` take the
storage key explicitly; there is no default, so two apps on one origin never
share a preference. `initialKit` reads `?kit=<name>&mode=<light|dark>` first,
then the stored value, then `prefers-color-scheme`.

## Bottom tab bar

`renderTabbar(activeRoute, counts, { items, label })` returns a `<nav
class="as-tabbar">`. The bar is hidden by CSS except on a phone (width up to
639px); render it next to the shell and keep at most five items. An item with a
`route` is a link to `#/<route>`, the active one carries `aria-current="page"`.
An item without a `route` is a button carrying `data-action`, for something like
a "more" sheet. `icon` is raw decorative HTML (inline SVG); `count` is a number
or a key into `counts`, rendered as a `.as-pip` badge when non-zero, and
`countLabel` is the visually hidden text read instead of the bare number.

```js
import { renderTabbar } from "@agentproto/app-shell"

document.getElementById("tabbar").outerHTML = renderTabbar("inbox", { pending: 2 }, {
  label: "Main navigation",
  items: [
    { route: "inbox", label: "Inbox", icon: inboxSvg, count: "pending", countLabel: "2 pending" },
    { route: "sent", label: "Sent", icon: sentSvg },
    { label: "More", icon: moreSvg, action: "more" },
  ],
})
```

## List and detail pair

Put `class="as-app"` on the page root and set `data-view="list"` or
`data-view="detail"` on it. Markup (all classes come from `components.css`):

```html
<div class="as-app" data-view="list">
  <main class="as-page">
    <div class="as-workbench">
      <section class="as-list-pane">…</section>
      <article class="as-detail">
        <div class="as-detail-nav">
          <span class="as-detail-kind">Message</span>
          <button type="button" class="as-back" data-as-back>Back</button>
          <button type="button" class="as-icon-btn as-detail-close" data-as-back aria-label="Close">×</button>
        </div>
        <div class="as-detail-head">…</div>
        <div class="as-section">…<div class="as-actions"><button class="btn primary">Approve</button></div></div>
      </article>
    </div>
  </main>
  <div class="as-overlay" data-as-back></div>
</div>
```

| Width | Behaviour |
| --- | --- |
| 961px and up | list and detail side by side, the detail stays in view |
| 640 to 960px | the detail opens as a drawer on the right, over `.as-overlay` |
| up to 639px | list, then the detail as a full page with a back button; the primary action (`.btn.primary` inside `.as-actions`) docks to the bottom |

Your script flips `data-view`; the package only styles it. Back and overlay
elements are marked `data-as-back` so one handler can close the detail.

## Banner and loading rows

`.as-health` is a banner row (use a `<button>` or `<a>` to make it actionable)
holding an `.as-health-icon`, a `.as-copy` block (`<strong>` title, `<small>`
detail) and optionally a `.badge`. `.as-issue` is an inline alert (add
`as-issue--warn` or `as-issue--calm`) and may contain an `.as-actions` row.
For loading, render `.as-skeleton` with `.as-sk-row` children (an `.as-sk`
avatar plus a `<div>` of `.as-sk` lines) and mark it `role="status"
aria-busy="true"` with an `aria-label`; the pulse stops under
`prefers-reduced-motion`.

## Built-in kits

A kit value is `<kit>-<mode>`. Two kits ship. Their public names are neutral;
the stylesheet keeps its original `data-kit` attribute values so existing
selectors do not change.

| `KITS` value | Label | `data-kit` attribute | Radii (sm/md/lg) |
| --- | --- | --- | --- |
| `paper-light` | Paper light | `workshop` | 4 / 8 / 14 px |
| `paper-dark` | Paper dark | `workshop` (`data-mode="dark"`) | 4 / 8 / 14 px |
| `graphite-light` | Graphite light | `forge` (`data-mode="light"`) | 3 / 6 / 10 px |
| `graphite-dark` | Graphite dark | `forge` | 3 / 6 / 10 px |

`paper` is a warm light palette, `graphite` a cool dark one. `applyKit` maps
the public name to the attribute (`paper-dark` sets `data-kit="workshop"`
`data-mode="dark"`). In your own CSS, target the attribute values.

## Adding an app's own kit

1. Define the palette and radii under a new `data-kit` value, after the
   `tokens.css` import. Override only what differs; the components follow the
   variables.

   ```css
   :root[data-kit="acme"] {
     --rounded-sm: 2px; --rounded-md: 4px; --rounded-lg: 8px;
     --color-background: #fbfbff; --color-surface: #ffffff;
     --color-ink: #1b1b2f; --color-ink-muted: #5c5c7a;
     --color-accent: #3a3af0; --color-accent-fg: #ffffff;
   }
   :root[data-kit="acme"][data-mode="dark"] {
     --color-background: #12121f; --color-surface: #1b1b2f;
     --color-ink: #f2f2ff; --color-ink-muted: #a3a3c2;
     --color-accent: #8c8cff; --color-accent-fg: #12121f;
   }
   ```

2. Pass the options to the switcher. A name that is not built in is used as the
   `data-kit` value unchanged, so `acme-dark` sets `data-kit="acme"`
   `data-mode="dark"`.

   ```js
   const MY_KITS = [
     { value: "acme-light", label: "Acme light" },
     { value: "acme-dark", label: "Acme dark" },
   ]
   renderTopbar({ title: "Inbox", kits: MY_KITS })
   applyKit("acme-dark", STORAGE_KEY)
   ```

## Stylesheet contract

`components.css` owns the shell, panels, badges, buttons, tables, widgets and
responsive rules. App-specific classes (documents, queues, decisions, demo
chat) belong in the app's own stylesheet. Selector order is part of the
contract: generic rules come first so an app's rules cascade over them.
