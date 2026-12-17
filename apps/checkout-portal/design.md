# Design — YouPI PG Checkout Portal

A locked design system for the customer checkout portal (`/checkout/:id`).
Every change to `public/css/checkout.css`, `src/views/checkout.html` and
`src/views/partials/*` reads this file first. Extend or amend it here — do not
invent a parallel system per pass.

## Genre

Utilitarian / technical. This is a transactional payment surface, not a
marketing page: function carries every screen, copy states facts only.

## Macrostructure family

Single app screen with internal states (auth → methods → processing →
terminal). Mobile: top header + scrolling body + fixed action footer.
Desktop (≥768px): two-pane blueprint — ink brand rail left, light workspace
right. No marketing sections, no hero, no footer marketing.

## Theme — "Sharp Blueprint" (HostZens Core)

- `--hz-bg` `#040705` — ink page/rail ground
- `--hz-surface` `#0a0f0c` — raised dark surface
- `--hz-surface-2` `#111814`
- `--hz-surface-light` `#ffffff` — workspace cards
- `--hz-surface-light-2` `#f7f9f7` — page ground
- `--hz-text-dark` `#0b110d` / `--hz-text-light` `#eef4ef`
- `--hz-muted` `#5a665d` / `--hz-muted-light` `#94a399`
- `--hz-border-dark` `rgba(255,255,255,0.12)` / `--hz-border-light` `#dfe5e0`
- `--hz-accent` `#3ECF8E` (mark/fill only — 1.9:1 on white, never body text)
- `--hz-accent-ink` `#042416` — text on accent fills
- `--hz-accent-bg` `rgba(62,207,142,0.08)` — tint surfaces
- `--hz-accent-border` `rgba(62,207,142,0.22)` — tint hairlines/rings
- `--hz-accent-deep` `#0b7a55` — accent-coloured text (4.9:1 on white)
- Legacy `--ypg-*` tokens are re-pointed at this palette in `:root`; the
  high-contrast theme (`[data-theme="checkout-hc"]`) keeps its 7:1 mandate.

## Typography

- Sans: Inter (self-hosted woff2, weights 100–600) — all UI text.
- Mono: JetBrains Mono (self-hosted, 100–500) — every metric, spec label,
  order id, timer, price, OTP field. `font-variant-numeric: tabular-nums`.
- No italic headers. Headings are roman, weight 600–800, tight tracking.

## Geometry

- **Zero border-radius everywhere** — `* { border-radius: 0 !important }`.
- **Zero elevation** — `box-shadow: none !important`, no backdrop blur.
  Depth comes from hairlines and surface steps only.
- Hairlines are 1px; the accent top-rule on the price card is the one
  chromatic mark allowed per viewport cluster.
- Blueprint details: corner register ticks on the QR card, spec-row
  key/value pairs in the sidebar (`RAILS`, `CURRENCY`, `VERIFICATION`).

## Motion

- `--hz-ease: cubic-bezier(0.16, 1, 0.3, 1)`, 200ms, transform/opacity only.
- Global transition sweep lists allowed properties; `transition: all` is
  forbidden. `prefers-reduced-motion` collapses to opacity/visibility ≤100ms.

## CTA voice

- Primary: solid `--hz-accent` fill, `--hz-accent-ink` text, 1px accent
  border, weight 600. Hover `#35c186`, active `#2fae79`, disabled neutral.
- Secondary: card surface + `--hz-border-light` hairline, ink text.
  Destructive-adjacent actions (cancel payment) stay deliberately quiet.
- Touch: `touch-action: manipulation`; mobile inputs are 16px (no iOS zoom);
  footer respects `env(safe-area-inset-bottom)`.

## Honesty rules (gates that already fired)

- No invented metrics — the old "500+ orders" social proof was replaced with
  "Direct UPI settlement · 0% gateway fee" (a verifiable fact).
- No emoji as icons — line SVGs only (help, sign-out, alert, search,
  chat, flag).
- Secrets never reach the client; `data-youpi-key` publishable only.

## What must stay stable

- Every element `id` and every class the inline scripts toggle
  (`hidden`, `open`, `active`, `is-active`, `show`, `fade-out`, `copied`,
  `is-embedded`, `is-working|is-busy|is-issues`, view containers
  `viewUpiContent`…`viewDuplicateSessionContent`).
- Template tokens `{{…}}` in partials and the `include:partials/*` mechanism.
- The `/checkout/:id` API contract and postMessage/event names.
