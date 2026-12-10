# Muse Control dashboard

Muse Control is the web administration layer for the multi-worker music fleet.

## Authentication

The dashboard uses Discord OAuth2 Authorization Code Grant with exactly these scopes:

- `identify`
- `guilds`

The browser never receives the Discord OAuth access token. The access token is stored only in the dashboard process memory for the lifetime of the server-side session.

The dashboard authorizes a guild only when the authenticated Discord user is:

- the guild owner;
- an Administrator; or
- granted Manage Guild.

Permissions are rechecked against Discord before every configuration mutation. The guild list is paginated (`after` cursor, 200 per page, at most 10 pages).

The callback verifies that the granted token includes both `identify` and `guilds`. A cancelled or failed login (Discord `error` parameter, invalid/expired/replayed state, missing scopes, Discord errors) redirects to `MUSE_DASHBOARD_PUBLIC_URL/<lang>/dashboard?login=failed`, where the page shows a short message. A successful login redirects to `MUSE_DASHBOARD_PUBLIC_URL/<lang>/dashboard`; `POST /auth/logout?lang=<lang>` also returns to `/<lang>/dashboard` (login view). `<lang>` is the UI language carried through the login (see [Languages](#languages)). Every redirect target is built with `new URL(path, MUSE_DASHBOARD_PUBLIC_URL)`, which must stay a bare origin.

### Blocked users

After loading the Discord user, the callback asks the orchestrator `GET /v1/blocks/users/:userId` (see [SUPER_CONSOLE.md](SUPER_CONSOLE.md)):

- `{blocked: true}`: the OAuth token is revoked, no session is created and the browser goes to `/<lang>/dashboard?login=blocked` ("Accesso non consentito." / "Access denied.").
- orchestrator error, timeout or malformed answer: **fail closed**. The token is revoked, no session is created and the browser goes to `/<lang>/dashboard?login=failed`. Signing in therefore needs the orchestrator to be reachable; existing sessions keep working.
- the configured super admin is never checked (no self-lockout, and the super console stays reachable while the orchestrator is degraded).

## Discord application setup

Use a dedicated Discord application for the dashboard when possible.

In the Discord Developer Portal:

1. Create or select the OAuth application.
2. Copy its Application ID to `MUSE_DASHBOARD_DISCORD_CLIENT_ID`.
3. Put its OAuth client secret in `/srv/docker/muse/secrets/dashboard_discord_client_secret`.
4. Add this exact redirect URI:

```text
https://<dashboard-host>/auth/discord/callback
```

5. Set `MUSE_DASHBOARD_PUBLIC_URL` to the same HTTPS origin, without a path.

The dashboard does not require a bot user on this OAuth application.

## Super admin

`MUSE_SUPER_ADMIN_USER_ID` (optional) is the Discord user ID of the Muse owner. It must be a 17-20 digit snowflake; any other non-empty value stops the dashboard at startup. Empty or unset means **no super admin**: the super console and the bot invite links are disabled for everyone (fail closed).

In production it comes from `deploy/.env` (`MUSE_SUPER_ADMIN_USER_ID: ${MUSE_SUPER_ADMIN_USER_ID:-}` in `docker-compose.prod.yml`).

`GET /api/session` returns `superAdmin: true` only for that user. The browser uses it to show the "Super console" link; the server enforces the check on every super-admin route independently.

### Bot invite links

```text
GET /invite/:workerId[?lang=it|en]        workerId = muse-NN
```

The language is `?lang=` when valid, otherwise the `Accept-Language` preference (the dashboard links always pass it).

- no session: `302 /auth/discord?lang=<lang>` (the login starts; afterwards the user lands on `/<lang>/dashboard`);
- signed in but not the super admin: `302 /<lang>/access` (closed access, see below);
- super admin: the worker is looked up in the orchestrator `GET /v1/workers`; unknown or malformed ids give `404`, an offline worker (no bot identity) gives `503`, otherwise `302` to
  `https://discord.com/oauth2/authorize?client_id=<bot id>&scope=bot+applications.commands&permissions=70339712`
  (View Channels, Send Messages, Embed Links, Read Message History, Connect, Speak, Change Nickname for the Brand plan, View Audit Log so the install gate knows who added the bot).

Servers that added the bots before Change Nickname / View Audit Log were part of the invite must grant them by hand (Brand plan, installer detection).

### Closed access

This instance does not accept new servers: Muse stays a self-hosted project (the music sources' terms, such as YouTube's, do not allow a public hosted service). `/<lang>/access` (noindex) explains why, links the self-hosting guide and shows the public contacts (see "Legal pages and owner data"). The bots enforce it too: with `MUSE_INSTALL_GATE=true` (production default) a bot added to a server asks the orchestrator `POST /v1/worker/install-check`; an unauthorized server gets a DM to whoever added the bot (or the owner, else the system channel) with the same explanation and contacts, the bot leaves and the status channel shows "Installazione rifiutata". The check fails closed. Authorized servers: those the bots were in when the gate was first enabled, servers that already have a Muse bot, servers the super admin adds the bots to, and servers authorized in the super console ("Server autorizzati"). Also turn off **Public Bot** for each bot in the Discord Developer Portal.

### "Aggiungi a Discord" / "Add to Discord" (`/add`)

```text
GET /add[?lang=it|en]
```

Target of the "Add to Discord" buttons on the public home pages (they pass `?lang=`; without it the `Accept-Language` preference is used):

- super admin: `302 /<lang>/dashboard#nuovo-server` (the "Nuovo server · Aggiungi i bot" / "New server · Add the bots" card with one invite per bot);
- anybody else: `302 /<lang>/access`.

The old `/<lang>/development` notice answers `302 /<lang>/access`.

### Brand plan: bot names and banner

```text
PUT /api/guilds/:guildId/branding   {workerId, nickname?: string|null, banner?: data URI|null}
                                     -> orchestrator PUT /v1/guilds/:guildId/branding
                                     -> worker POST /v1/guilds/:guildId/branding {nick?, banner?}
                                     -> Discord PATCH /guilds/:guildId/members/@me
```

Same checks as every guild mutation (session, CSRF, Origin, Manage Server, mutation budget, `dashboard_mutation` audit line with action `branding.update`). The body limit is 96 KB; the browser crops the banner to 600×240 and re-encodes it as JPEG under 60 000 characters. `null` restores Discord's default. The orchestrator answers `403 PLAN_REQUIRED` below Level 3 · Brand, `404 WORKER_NOT_IN_GUILD`, `422 BRANDING_MISSING_PERMISSION` (no Change Nickname) or `422 BRANDING_FAILED` (other Discord refusals), and otherwise `{guildId, bot, branding}`. It stores only the nickname and whether a banner is set (`plans.json`, `branding`), never the image. When a plan change or the expiry sweep leaves the server without the Brand plan, every bot's name and banner are reset and an audit entry `branding.reset` is written.

### Super console API

All routes need a session (`401 {code: "UNAUTHORIZED"}`) and the super admin (`403 {code: "SUPER_ADMIN_REQUIRED"}`). Mutations additionally need the exact Origin and the `x-csrf-token` header, share the per-session mutation budget and write the usual `dashboard_mutation` audit line (actions `super.guild.leave`, `super.block.put`, `super.block.delete`, `super.status_channel.put`, `super.status_channel.test`, with `subjectKind`/`subjectId`).

```text
GET    /api/super/overview                     -> orchestrator GET    /v1/super/overview
GET    /api/super/bots                         -> orchestrator GET    /v1/workers (id, ready, bot id/name)
POST   /api/super/guilds/:guildId/leave        -> orchestrator POST   /v1/super/guilds/:guildId/leave
PUT    /api/super/blocks/:kind/:subjectId      -> orchestrator PUT    /v1/super/blocks/:kind/:subjectId
DELETE /api/super/blocks/:kind/:subjectId      -> orchestrator DELETE /v1/super/blocks/:kind/:subjectId
GET    /api/super/status-channel               -> orchestrator GET    /v1/super/status-channel
PUT    /api/super/status-channel               -> orchestrator PUT    /v1/super/status-channel   (body {guildId, channelId: string | null, mentionRoleIds?: string[]}; guildId required unless channelId is null)
GET    /api/super/guilds/:guildId/meta         -> orchestrator GET    /v1/super/guilds/:guildId/meta (channel and role pickers)
POST   /api/super/status-channel/test          -> orchestrator POST   /v1/super/status-channel/test
```

The dashboard validates parameters before proxying: `kind` is `GUILD` or `USER`, ids (including the status `channelId`, or `null` to disable it, and the optional `mentionRoleIds`, at most 10, deduplicated) are 17-20 digit snowflakes, `reason` is an optional string of at most 500 characters (trimmed, empty dropped), `workerIds` is an optional array of `muse-NN` ids (deduplicated, at most 32). Requests to the orchestrator carry the orchestrator token plus `x-muse-actor-id` (session user id) and `x-muse-actor-name` (Discord username, control characters dropped, percent-encoded, at most 64 characters). Orchestrator 4xx responses keep their status and short message as for the other routes.

## Session security

Muse Control uses:

- stateless OAuth `state`: HMAC-SHA256 signed (random per-process key) with a 10 minute expiry, matched against the state cookie and accepted once (a bounded used-nonce set evicts the oldest entries, so unauthenticated `/auth/discord` traffic cannot exhaust a server-side pool);
- server-side sessions, capped at 5000 in total and 5 per Discord user (oldest evicted), cleaned up every minute; signing in again deletes the session carried by the request;
- `HttpOnly` cookies;
- `Secure` cookies in production, named `__Host-muse_session`, `__Secure-muse_oauth_state` and `__Secure-muse_oauth_lang` (plain `muse_session` / `muse_oauth_state` / `muse_oauth_lang` over local http); the state and language cookies live 10 minutes, are scoped to `/auth/discord/callback` and are cleared by the callback;
- `SameSite=Lax`;
- per-session CSRF tokens;
- strict Origin validation on mutations;
- CSP and clickjacking protection;
- no CORS exposure;
- no browser storage for OAuth tokens.

Mutations are checked in this order: session, Origin + CSRF, mutation budget (30 per 60 s per session), then a forced Discord permission refresh. A Discord `429` is returned to the browser as `429` with `Retry-After`; a Discord `401` deletes the session and returns `401`.

Every `/api/*` and `/auth/*` request also counts against a rate limit: 120 requests per minute (fixed window) per signed-in session, or per socket address for anonymous requests. Over the limit the answer is `429 {"error": "too many requests", "code": "RATE_LIMITED"}` with `Retry-After`. Static assets and HTML views are not limited. The address is the TCP peer's: forwarded headers are not trusted, and behind `dashboard-edge` the peer is the edge, so anonymous visitors share one budget there. The limiter keeps at most 10,000 windows in memory and evicts the oldest when full.

Orchestrator `400`/`404`/`409`/`413`/`422` responses keep their status with the orchestrator's short JSON `error` message (generic text if longer than 200 characters or not printable); other orchestrator failures become `502`. Server errors are logged with the error name and upstream HTTP status only.

Every mutation attempt by an authenticated user writes one JSON line to stdout (`event: "dashboard_mutation"`, timestamp, userId, guildId, action, groupId, workerIds and count, outcome). Tokens, cookies and CSRF values are never logged.

Sessions currently live in process memory and last at most 8 hours by default. A dashboard restart signs all users out. This is intentional for the first production version and avoids adding Redis solely for sessions.

## Authorization boundary

The dashboard is not trusted to administer the host.

It has:

- no Docker socket;
- no Discord bot tokens;
- no worker control tokens;
- no access to Sentinel or unrelated Docker networks.

It receives only:

- the dashboard OAuth client secret;
- the orchestrator API token.

The public `dashboard-edge` receives no secrets at all.

## Network path

```text
Internet
   |
Cloudflare / NPM
   |
muse-edge             internal, shared only with NPM
   |
dashboard-edge        no secrets
   |
dashboard-web         internal
   |
dashboard             OAuth session + orchestrator token
   |  \
   |   dashboard-egress  intended for Discord OAuth/API (private ranges blocked; no domain allowlist)
   |
dashboard-control     internal
   |
orchestrator
   |
control-01 ... control-05
   |
muse-01 ... muse-05
```

Only `dashboard-edge` joins `muse-edge`, an internal network that Nginx Proxy Manager is connected to (`docker network connect muse-edge <npm-container>`). No Muse service joins `proxy_net`. See [DEPLOYMENT.md](DEPLOYMENT.md).

## Dashboard API

Browser-facing endpoints:

```text
GET  /                                302 to /it or /en (Accept-Language, Vary: accept-language)
GET  /it, /en                         public home page (indexable)
GET  /:lang/dashboard                 app: login view or server list
GET  /:lang/server/:guildId           app: guild view
GET  /:lang/super                     app: super console
GET  /:lang/development               302 to /add?lang=<lang> (old notice)
GET  /dashboard, /super, /server/:guildId, /development
                                      302 to the same path under /<lang> (query kept)
GET  /add                             (see "Add to Discord")

GET  /auth/discord[?lang=it|en]
GET  /auth/discord/callback
POST /auth/logout[?lang=it|en]

GET  /invite/:workerId                 (see "Bot invite links")

GET  /assets/i18n/it.json, /assets/i18n/en.json   app dictionaries

GET   /api/session
GET   /api/guilds/:guildId
PATCH  /api/guilds/:guildId
POST   /api/guilds/:guildId/groups
PATCH  /api/guilds/:guildId/groups/:groupId
DELETE /api/guilds/:guildId/groups/:groupId

GET    /api/guilds/:guildId/export                 server data export (see "Data rights")
DELETE /api/guilds/:guildId/privacy/user/:userId   remove one member's saved favorites here
DELETE /api/me/data                                remove the signed-in user's saved favorites
```

The dashboard also exposes persistent worker groups scoped to the selected Discord server. An administrator can create any combination, edit membership, delete a group, or select a group and then apply a settings patch to its currently available workers.

Groups may overlap and are intentionally not global. A `Principali = 1+2+3` group in Server A has no effect on Server B.

The PATCH settings endpoint accepts a subset of workers plus a settings patch.

Example:

```json
{
  "workerIds": ["muse-01", "muse-02", "muse-03"],
  "settings": {
    "locale": "it",
    "defaultVolume": 65,
    "leaveIfNoListeners": true
  }
}
```

`locale` is the bot language (`"en"` or `"it"`, English by default); it is the first field of the settings form ("Lingua del bot" / "Bot language") and is patched like every other field.

The orchestrator and each worker validate the request again before persistence.

Super-admin endpoints are listed under "Super console API" above.

## Data rights

- **Server export** (`GET /api/guilds/:guildId/export`, Manage Server): a JSON attachment named `muse-<guildId>-<date>.json`. It holds `exportedAt`, the server `guild` (id, name), `workers` (each bot present in the server: its settings row, or `null`, and its saved favorites with name, query, author id and creation time), `unavailableWorkers` (bots present that did not answer), `groups`, `plan` (tier, billing, expiry) and `branding` flags (per bot: nickname set and banner set; no images). Plan notes and coupons are never included. It uses the same access check as the guild view and is audited as `guild.export`.
- **Member removal** (`DELETE /api/guilds/:guildId/privacy/user/:userId`, Manage Server): deletes that user's saved favorites in this server on every bot present in it. Settings are untouched. Audited as `privacy.user.delete`.
- **Self-service** (`DELETE /api/me/data`): deletes the signed-in user's saved favorites in every server on every bot, including servers the bots have left and are still within the retention period. It needs the session, Origin, CSRF and the mutation budget, and is audited as `me.data.delete`. The dashboard session itself lives in memory only: it ends at sign-out, at expiry or on restart, so nothing else is stored for the user.
- **Retention**: a bot's settings and favorites are purged 30 days after it left a server (see [ORCHESTRATOR.md](ORCHESTRATOR.md), "Data retention").

The server page offers the export and member removal under "Export and member data"; the server list offers "Delete my data".

## User interface

The UI is a public home page (`dashboard/home.html` + a tiny `home.js` that only closes the mobile menu) and a small vanilla JavaScript single page app (`dashboard/index.html`, `dashboard.js`), both styled by `dashboard.css`. They share the visual language of Sentinel: Geist and Geist Mono, sticky blurred header, uppercase mono "kicker" labels, hairline metric rows, pills and switches, an "IT | EN" language switcher.

The palette is violet throughout (dark only): violet-tinted darks (`--bg #0b0913`, surfaces `#151120` / `#1b1629` / `#231c34`, lines `#2a2240` / `#382e52`), text `#f1ecfb` / `#c3b8dc`, muted `#9387ad` (5.6:1 on surfaces, WCAG AA), accent `#a78bfa` with `#170b36` ink (6.8:1), violet/indigo glows and a sparing fuchsia `#d946ef` in the hero headline gradient and the call-to-action glow. `--ok`, `--info`, `--danger` and the amber `--warn` keep their own hues. `--faint` is decorative only.

### Languages

The web UI is bilingual (Italian and English), following Sentinel:

- every HTML view lives under `/it` or `/en`; `<html lang>`, the `Content-Language` header and all copy follow the prefix;
- `/` and the old unprefixed paths (`/dashboard`, `/super`, `/server/:guildId`, `/development`) answer `302` to the prefixed path. The language is Italian when `Accept-Language` prefers `it` over `en` (highest quality wins), English otherwise; redirects carry `Vary: accept-language`;
- the HTML files in `dashboard/` are templates rendered once per language at startup by `src/dashboard/i18n.ts`: `{{key}}` is replaced with the HTML-escaped string from the typed Italian/English dictionaries (English must have exactly the Italian keys, enforced by TypeScript and tests), `{{{key}}}` with server-generated markup (only the language switcher). Unknown keys fail at startup, so no JavaScript is needed to read the home page;
- the home pages declare `rel="canonical"` and `hreflang` alternates (`it`, `en`, `x-default` = `/`);
- the language switcher links to the same page in the other language (`aria-current="page"` on the active one); inside the app `dashboard.js` keeps its links pointed at the current view;
- the app reads its language from `<html lang>` and loads its strings from `/assets/i18n/<lang>.json` (`dashboard/i18n/it.json`, `en.json`, same keys); elements carry `data-i18n` keys and every internal link is built with the language prefix;
- the login keeps the language: `/auth/discord?lang=it|en` stores it in a short-lived cookie (see "Session security") and the callback returns to `/<lang>/dashboard` (also on failure and block). Without a valid cookie the callback uses `Accept-Language`;
- `/api/*` responses are not localized (orchestrator messages are shown as-is).

| Path | View |
| --- | --- |
| `/it`, `/en` | Public home page (`home.html`): hero with an illustrative session console, stat strip, features, "How it works", self-hosting steps, security, call to action. "Sign in" links to `/<lang>/dashboard`, "Add to Discord" to `/add?lang=<lang>` |
| `/<lang>/dashboard` | Login (two cards: "Accedi con Discord" and "Nuovo server") or, when signed in, the server list: user card, guild tiles and a "Nuovo server · Aggiungi i bot" card (`#nuovo-server`) with one invite per bot |
| `/<lang>/server/:guildId` | Guild app shell: 248 px sidebar (server, sections, access level, user, language, logout) and three sections: **Overview** (bots in the server with ready/voice state), **Settings** (bot selection, one switch per field including the bot language, mixed values shown as "Mixed values", only enabled fields are patched) and **Groups** (create, edit, select, delete, keep or drop unavailable members) |
| `/<lang>/super` | Super console (super admin only): KPI row, worker status with invite buttons, bot status channel (server, channel and role menus; save, disable, test with per-bot results), linked servers with "Fai uscire" / "Blocca ed espelli", blacklist forms and rows, super-admin audit log |

The app views (`/<lang>/dashboard`, `/<lang>/server/:guildId`, `/<lang>/super`) are served with `X-Robots-Tag: noindex, nofollow` and a `robots` meta tag; only the public home pages `/it` and `/en` are indexable. All HTML responses carry the same security headers and CSP. Navigation between views uses the History API; unknown paths are `404`. Responses that arrive after the user switched server are ignored.

The CSP stays strict: `script-src 'self'`, `style-src 'self'`, `font-src 'self'`, `img-src 'self' https://cdn.discordapp.com data:`, no inline scripts, styles or event handlers (the home page's `application/ld+json` block is data, never executed). Every Discord-provided value is rendered with `textContent`; images are only loaded from `https://cdn.discordapp.com/`.

### Pricing page

`/it/pricing` and `/en/pricing` (indexable, in the sitemap) mirror Sentinel's pricing page: the four plans from `src/plans/plans.ts` with a monthly/yearly toggle (`/assets/pricing.js`), live public coupons as promotion banners, a full comparison table, "Want to activate a plan?" with the public contacts of the legal data file (GitHub issues is always listed) and a FAQ, plus JSON-LD offers. Promotions come from the orchestrator (`GET /v1/public/info`, cached 30 seconds); when it does not answer the page still renders the plans with a notice. Paid plans have no checkout: "Contact me" leads to the contacts, and the super admin assigns the plan by hand.

### Legal pages and owner data

The footer, the public contacts (pricing and access pages) and the legal pages `/<lang>/privacy` (privacy and cookie policy), `/<lang>/terms` and `/<lang>/legal` are built from a public JSON file the owner keeps for all their sites: `MUSE_LEGAL_DATA_URL`, default `https://haxurus.com/piva.json`, empty to disable (`src/dashboard/legal-data.ts`, `src/dashboard/legal-pages.ts`).

- The dashboard reads it server side (no request from the visitor's browser, CSP unchanged): cached 1 hour, 4-second timeout, at most 16 KB, every field validated (emails, https URLs, bounded single-line strings, `schemaVersion: 1`). A failed or invalid read keeps the last good copy and is retried after 10 minutes. Before the first good read (the container has no persistent storage) the pages show only the public nickname and the legal pages point to the contacts instead of naming a data controller: personal data is not kept in this public repository.
- `brand` is the public identity (footer "Made by", contacts); `owner.legalName` and `privacy.email` appear only in the legal pages. VAT number, address and PEC appear (legal pages and footer) only when they are not null. Nothing outside the file is added.
- Each legal page shows the date of its text; when the file names a different data controller (`owner.legalName` + `privacy.email`) the date becomes the file's `updatedAt`. After editing the texts, update `TEXTS_UPDATED_AT` and `TEXTS_CONTROLLER` in `legal-pages.ts`.
- The bots' closed-access DM uses the orchestrator's contacts, and the orchestrator has no internet access: after each good read the dashboard copies the brand contacts there (`PUT /v1/super/config`, only when they differ, audited as the super admin with the name `piva.json`). Without `MUSE_SUPER_ADMIN_USER_ID` nothing is copied. The super console no longer has a contacts form.

### Search engines and link previews

The home pages (`/en`, `/it`) are the only indexable views; English is the default (`/` redirects by `Accept-Language`, anything but Italian goes to `/en`, and `x-default` points at `/`). They carry:

- a keyword title and description per language (Discord music bot, multiple voice channels, YouTube / Spotify / SoundCloud), canonical and `hreflang` alternates;
- Open Graph and Twitter card tags with `dashboard/og-image.png` (1200x630) and the language as `og:locale`;
- JSON-LD (`src/dashboard/seo.ts`): `WebSite`, `SoftwareApplication` and a `FAQPage` built from the same dictionary entries as the visible FAQ section;
- favicons: `/favicon.ico`, `/favicon.svg`, `/apple-touch-icon.png`.

`/robots.txt` allows everything except `/api/`, `/auth/`, `/add` and `/invite/` and points at `/sitemap.xml`, which lists both home pages with their `hreflang` alternates. Both are generated from `MUSE_DASHBOARD_PUBLIC_URL` at startup. App views stay `noindex` through `X-Robots-Tag`. After a deploy, submit `https://<public host>/sitemap.xml` in Google Search Console and Bing Webmaster Tools.

### Fonts

Geist and Geist Mono (variable woff2 from the `geist` npm package 1.7.2) are self-hosted in `dashboard/fonts/` with their SIL Open Font License (`OFL.txt`) and loaded with `font-display: swap`. They are served from a fixed allowlist as `font/woff2` (`Cache-Control: public, max-age=604800`); no request leaves the dashboard origin. The Docker image already copies the whole `dashboard/` directory.

## Nginx Proxy Manager

Create one Proxy Host for the dashboard hostname.

Forward to:

```text
muse-dashboard:8080
```

Use HTTP between NPM and the edge container. TLS terminates at NPM/Cloudflare according to the VPS01 proxy design.

Do not proxy the dashboard container, orchestrator, or worker control ports directly.

The edge streams requests and responses with `stream.pipeline`, aborts the upstream request when the client disconnects, destroys the response if an error happens after headers were sent, strips hop-by-hop headers (including `proxy-connection` and any header listed in `Connection`), overwrites `X-Forwarded-For` with the value set by NPM (or the peer address) and shuts down gracefully on `SIGTERM`/`SIGINT`.
