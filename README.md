# HYROS Custom Dashboard

A per-account dashboard. It reads the account's data straight from the HYROS
customer API (`/api/v1.0`) in the browser, with a read-only credential that lives in memory for the
life of the page. Its one write is the status and daily budget of Meta ad sets
(`ctx.data.updateAdBudgetStatus`, `docs/RECIPES.md`). It gets that credential one of two ways:

- **Inside HYROS** (an iframe): HYROS hands it a short-lived token over
  `postMessage`.
- **At its own url**: the user signs in with their HYROS account through the
  MCP OAuth server, the same sign-in MCP clients such as Claude Code use.
  The dashboard asks for the `mcp:read` scope, so HYROS issues the same
  read-only credential it hands the iframe. No API key: the API takes that
  credential as a bearer, with read roles only.

## How it works

```
HYROS page ──iframe──> dashboard (static files)
     │                      │
     │  ready / token-request
     │ <────────────────────┤  postMessage, origins checked on both sides
     │  theme, token        │
     ├────────────────────> │
     │  theme-applied       │
     │ <────────────────────┤
                            │  GET https://api.hyros.com/v1/api/v1.0/...
                            │  Authorization: Bearer <token>
                            └────────────────────> HYROS API
                               no answer at all (ad blocker)? the same call
                               on the fallback host HYROS set on the Vercel
                               project

dashboard at its own url
     │  "Sign in with HYROS": register once (client id in localStorage),
     │  then authorize with PKCE and scope mcp:read
     ├──────────────────────────────> HYROS sign-in (MCP OAuth server)
     │ <──── redirect back with ?code
     │  POST /oauth2/token: code -> access + refresh token (in memory)
     │  GET /api/v1.0/... with the access token, refresh before it expires
```

- `src/core/`: config, auth (postMessage and the HYROS sign-in), the theme,
  the API client and its fallback hosts (`routes.js`), dates, time limits.
- `src/data/data.js`: the data API views get as `ctx.data`.
- `src/views/`: one folder per tab. `src/views/registry.js` lists the
  template's tabs and `src/views/custom.js` the account's own.
  `src/views/_template/` is the skeleton of a new one.
- `src/app.js`: boot, the connection gate, the menu on the left, header, tabs, Refresh.
- `styles.css` and `assets/`: the design system, the self-hosted fonts and
  the brand assets.

## Tabs

- **Performance Report**: spend, revenue and ROAS by traffic source, ad
  account, campaign, ad set or ad, for a range and an attribution model,
  with a drill from a number to the leads, sales or calls behind it.
- **CRM**: the leads, sales, calls and subscriptions of a range, with
  server-side filters, counts from the aggregation endpoints and one lead's
  journey.
- **Scale**: the marginal CAC curve of the chosen ad accounts (and of the
  top ad sets once the Report has loaded the last 30 days).
- **Account**: the account the dashboard is looking at.

Each tab's data and states are in its `SPEC.md`; the API paths behind them in
`docs/RECIPES.md`.

Tokens stay in memory. Both ways of getting one, and how the theme arrives,
are in `docs/PROTOCOL.md`;
the rules for adding views are in `AGENTS.md` and `VIEWS.md`.

## Design system

The look of the HYROS app: a white page with no outer box, the headline
numbers in one outlined frame, tables from edge to edge, Inter for every
word and figure with Geist Mono for small data, lavender lines, and one
purple accent that marks where you are and the one main button. Every color is
a token in `styles.css`; fonts and brand assets are self-hosted under
`assets/`. Read `UI-STYLE-GUIDE.md` before any visual change.

## The theme

HYROS has two themes, dark (its default) and white, and the dashboard follows
the one its user has. Inside HYROS the theme arrives with the token, before the
page shows, and again whenever the user switches it. At its own url the
dashboard starts white, and a sun/moon switch next to Refresh (and on the
sign-in screen) lets the user pick dark; the choice is kept in this browser's
`localStorage`. Inside HYROS the switch is hidden: HYROS decides.

- The theme is on `<html data-theme="dark">` or `<html data-theme="white">`.
- `styles.css` defines every color token twice: in `:root` (white) and in
  `:root[data-theme="dark"]`. Anything styled with tokens follows the theme on
  its own, including a view's `style.css`.
- A color written by hand does not follow it. Use a token, or add one to both
  blocks.
- Code that draws colors itself (a canvas chart, for example) reads
  `document.documentElement.dataset.theme`, or the token values with
  `getComputedStyle(document.documentElement).getPropertyValue('--brand')`,
  and draws again when `data-theme` changes (a `MutationObserver` on
  `<html>`).

## Run it locally

```bash
npm run dev
```

- `http://localhost:4321`: the dashboard. Opened directly it goes to the
  HYROS sign-in of production and reads the production API;
  `http://localhost:4321/?mcp=qa` signs in against QA and reads the QA API.
- `http://localhost:4323`: the harness, which plays HYROS. It frames the
  dashboard with the same sandbox HYROS uses, answers `ready` with the theme
  and the token you paste and `token-request` with the token, and logs every
  message (never the token). Pick `prod` or `qa` to choose the environment (`?mcp=qa`
  on the dashboard url). Switch the theme selector to see the dashboard follow
  it. Tick "send expiresAt" to exercise background renewal.

Use `localhost`, not `127.0.0.1`: the dashboard only accepts tokens from the
origins in `src/core/config.js`, and the sign-in sends you back to the exact
url you started from.

```bash
npm run check   # node:test, no dependencies
```

## Deploy

Static files on Vercel. HYROS sets `HYROS_MCP_URL` on the Vercel project when
it provisions the dashboard, and `npm run build` copies the site into
`public/` with that url baked into the page as
`<meta name="hyros-mcp-url">`, which wins over `?mcp=`. The build fails
without the variable. The data comes from the customer API of the same
environment (`api.hyros.com` for `mcp.hyros.com`, `api-staging.hyros.com`
for `mcp-qa.hyros.com`). An optional `HYROS_API_URL` is baked as
`<meta name="hyros-api-url">`. When both urls are on the direct hosts of the
same known environment, they only pick that environment and the page starts
on its direct hosts; `HYROS_API_URL` sets the API only when they do not, and
is required when `HYROS_MCP_URL` is no known environment (a local server, or
any host other than the direct ones).
An optional `HYROS_FALLBACK_API_URL` is the fallback host of the customer
API, with its `/v1/api/v1.0` path, baked as
`<meta name="hyros-fallback-api-url">`. An optional `HYROS_FALLBACK_AUTH_URL`
is the fallback origin of the sign-in server, baked as
`<meta name="hyros-fallback-auth-url">`. Each one is the only fallback of its
channel; without it the page has no fallback for that channel.
`?mcp=qa|prod` only matters for the local harness and
for manual deploys built without it.

`vercel.json` only sets headers:
`Content-Security-Policy: frame-ancestors https://app.hyros.com
https://ui-test.hyros.com https://localhost:8080`, `X-Content-Type-Options:
nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`.
`.vercelignore` leaves out `dev/`, `scripts/`, `tests/`, `docs/`, the
agent files (`.claude/`, `.cursor/`, `.githooks/`) and the `*.md` docs.

## Limits

- Ad blockers cut browser calls to `hyros.com` from another site
  (EasyList `||hyros.com^$third-party`). Every page load starts on the
  direct hosts (`api.hyros.com` and `mcp.hyros.com`, or their QA ones); a
  call whose fetch never gets an HTTP answer is retried on the next
  fallback host: the hosts HYROS sets on the Vercel project
  (`HYROS_FALLBACK_API_URL`, `HYROS_FALLBACK_AUTH_URL`), in front of the
  same API and sign-in. Without them the page has no fallback and a call
  that gets no answer fails at once. The first host that answers
  anything, an error status included, serves the rest of the page load;
  an HTTP status never moves to another host. When no host answers, the page says HYROS could not be
  reached and suggests allowing `hyros.com` in the ad blocker. The sign-in
  page itself always opens on the direct host (`mcp.hyros.com`), as a page
  of its own rather than a call from the dashboard. A local MCP url (no
  known environment) uses the configured urls only.
- A 429 is retried at most twice, after what `Retry-After` says (1 s, then
  2 s, when it is missing). A `Retry-After` longer than the time left fails
  the call at once, and the error card says how long to wait.
- No downloads and no native dialogs (`alert`, `confirm`, `prompt`): the HYROS
  iframe sandbox blocks them.
- Read paths only (`READ_PATHS` in `src/core/api.js`), and the credential is
  read-only on the server either way, with two exceptions: the report POST
  and the PUT that sets the status and daily budget of Meta ad sets.
- At its own url, every new page load signs in again: the tokens are not
  stored. With a live HYROS session that is just a redirect.
- No sign-out button yet. Revoking the session in HYROS cuts the dashboard
  off: the next call answers 401, the refresh is refused and the page asks
  to sign in again. When HYROS refuses the account or the login itself (not
  active, custom dashboards not enabled, no read permission), the page shows
  the reason HYROS gave instead.
