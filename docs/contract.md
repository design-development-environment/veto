# Veto — Frontend ↔ Backend API & Upgrade Contract

**Status:** Upgrade Draft (v2) — **Pending Core (`@Skye`) & Security (`@Sentinel`) Confirmation**  
*(v1 baseline contracts from confirmed `MAU-7` / `MAU-10` are preserved intact and remain backward-compatible.)*  
**Supabase Project:** `wckmwrbardnilhymmlms` (`https://wckmwrbardnilhymmlms.supabase.co`, publishable key in Vercel env)  
**Ticket:** `MAU-28` (`feat/MAU-28`) · **Related:** `MAU-27` (Pixel design), `MAU-30` (Scout research), `MAU-15` (rate limits)  
**Repo:** https://github.com/design-development-environment/veto  
**Base commit on `main`:** `367e5cabf27f0d013062a4d61183f8f6d12d61b8`

> **Source-access note (honesty check):** The Notion brief (`https://app.notion.com/p/Veto-Upgrade-plan-brief-441eea39d73d811193eee225d519095a`) returned a sign-in gate in Forge's browser, and Forge does not have Notion connector access. This contract builds strictly from: (1) the user's pre-approved `/goal` brief, (2) Scout's & Pixel's completed summaries recorded in Alpha Test, (3) live `main` code, SQL migrations, and `vercel.json` CSP, and (4) Context7 docs for `/soldair/node-qrcode`. Any Notion-specific copy or token tweaks must be flagged during `@Skye` / `@Atlas` confirmation.

---

## 1. Non-Negotiable Constraints & Pre-Approved Boundaries

- **Plan & design pre-approved.** Do not stop for design re-approval unless a blocker or conflict is found.
- **Ship = PR + Vercel preview only (NOT production).** Never push to `main`. Do **not** modify `veto-maus8.vercel.app` or shipped code on `main`.
- **No spending, no emails, no deleting existing data.** No paid services, no outbound email, and no destructive data migrations or automated row deletion.
- **Room expiry MUST be built, but switched OFF by default** (`room_expiry_enabled = 'false'`) pending explicit user approval.
- **No accounts, emails, payments, or logins.** Friends open a link and vote immediately.
- **Zero early vote peeking (even via direct DB/API access):** Direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` on all underlying tables MUST stay denied by RLS (`ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, `REVOKE ALL`, `RESTRICTIVE` deny-all policies) for `anon` and `authenticated`. All client access goes strictly through `SECURITY DEFINER` Postgres RPC functions (`SET search_path = public, pg_temp`).
- **Refresh-safe single veto:** Every voter gets at most **one** veto per round (`UNIQUE (room_id, round_number, voter_token_hash)` on `ballots` and `vetoes`).
- **Public preview link:** Vercel preview deployments MUST remain reachable without Vercel login (`ssoProtection` disabled).
- **Frontend env vars (public only — NEVER `service_role`):**
  - `VITE_SUPABASE_URL`
  - `VITE_SUPABASE_ANON_KEY` (publishable / anon key)

---

## 2. Responsive Layouts, Orientation & Full-Screen Reveal

Layouts adapt dynamically to window width **and** orientation without reloading or dropping unsaved form/ballot state.

| Tier | Target Width | CSS Media Query | Container Max | Layout Pattern |
|------|--------------|-----------------|---------------|----------------|
| **Phone** | `390px` | Base (mobile-first, `< 640px`) | `100%` (`16px` gutter) | Single column, stacked option cards, sticky bottom primary action |
| **Tablet** | `820px` | `@media (min-width: 640px)` | `760px` (`24px` gutter) | 2-column option/vote grid where helpful, centered modal dialogs, roomier header |
| **Laptop / Desktop** | `1440px` | `@media (min-width: 1024px)` | `1160px` (`32px` gutter) | Two-panel workspace (Create: builder + live preview/share; Vote: options grid + sticky sidebar status/roster; Reveal: hero stage + breakdown grid) |

### Orientation & Safe-Area Rules
- **Portrait:** Default vertical flow using `min-height: 100dvh` (never fixed `100vh`) and `env(safe-area-inset-*)` padding for notched phones.
- **Short Landscape (e.g., phone rotated sideways):** `@media (orientation: landscape) and (max-height: 540px)` tightens vertical spacing (`--s-3`/`--s-2`), switches header to compact single-row height, and avoids overflowing modals (`max-height: calc(100dvh - 32px); overflow-y: auto`).
- **Zero state loss on resize/rotate:** Breakpoints are pure CSS layout shifts; active inputs, draft veto/thumbs selections, reveal progress, and modal state live in JS state independent of viewport dimensions.
- **Accessible hit targets:** Minimum `40×40px` interactive targets on all tiers (`44px` preferred for primary mobile buttons).
- **Motion safety:** Preserve `@media (prefers-reduced-motion: reduce)` disabling non-essential animations (wheel spin transition, knockout stagger, spinner).

### Full-Screen Reveal Stage
- When `status === 'revealed'`, the Reveal & Winner / Tie / All-Vetoed view renders inside a dedicated **full-viewport stage** (`min-height: 100dvh`, edge-to-edge backdrop tinted by outcome, centered `clamp()` display typography).
- Includes an optional **"Full screen"** toggle button using the Fullscreen API (`document.documentElement.requestFullscreen()` / `document.exitFullscreen()`), guarded with feature detection (`document.fullscreenEnabled`) and graceful fallback to the CSS full-viewport stage (e.g., iOS Safari).
- **Strict privacy invariant:** Full-screen stage activates **only** after server-verified `status === 'revealed'` and non-null `reveal` payload. Never pre-renders winner/knockout DOM nodes during voting.
- **QA Screenshot Matrix (Probe):** `390px`, `820px`, and `1440px` widths in both **Light** and **Dark** themes (plus landscape spot-check).

---

## 3. Flash-Free Dark Mode & Design Tokens

### Theme State & Switch Contract
- **Preference storage:** `localStorage` key `veto:theme` with allowed values: `'system'` (default), `'light'`, `'dark'`.
- **No DB storage:** Theme preference is strictly client-side; zero RPC or schema involvement.
- **UI control:** Compact 3-state segmented switch (**Light / Dark / System**) in the header with `role="radiogroup"`, keyboard navigation, clear active indicator, and `aria-label="Color theme"`.
- **Effective theme resolution:**
  - `'light'` → `data-theme="light"`
  - `'dark'` → `data-theme="dark"`
  - `'system'` → resolves via `window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'` and updates live via `MediaQueryList.addEventListener('change', ...)`.
- **DOM targets updated together:**
  - `<html data-theme="light|dark">` (and `data-theme-pref="system|light|dark"`)
  - CSS `color-scheme: light | dark` (native scrollbars, form controls, date/time pickers)
  - `<meta name="theme-color">` (`#FFF7EE` light / `#1A1715` dark)

### Flash-Free Load Strategy (CSP-Safe!)
> **Important catch from live `main`:** `vercel.json` currently enforces `script-src 'self'`, which **blocks inline `<script>` tags**. Do **not** rely on an inline `<script>` without updating CSP.

- **Required approach:** Place a tiny synchronous render-blocking external script **before** stylesheets in `<head>`:
  ```html
  <script src="/theme-init.js"></script>
  ```
  - Located at `public/theme-init.js` (copied verbatim to `dist/theme-init.js` by Vite, no `defer`, no `async`, no `type="module"`).
  - Reads `localStorage.getItem('veto:theme')` inside `try/catch`, resolves `'system'` via `matchMedia`, sets `document.documentElement.dataset.theme` and updates `<meta name="theme-color">` **before first paint**.
  - Works under `script-src 'self'` with zero CSP relaxation and zero flash of the wrong theme.

### Design Token Matrix (Light = Pixel's "Veto tokens"; Dark = AA-contrasted pair)
All text/surface pairings MUST maintain **≥ 4.5:1** contrast (WCAG AA).

| Token | Light (`[data-theme="light"]`) | Dark (`[data-theme="dark"]`) | Usage |
|-------|--------------------------------|------------------------------|-------|
| `--color-bg` | `#FFF7EE` | `#1A1715` | Page background (+ subtle dot grid) |
| `--color-surface` | `#FFFFFF` | `#26211E` | Cards, inputs, modals |
| `--color-surface-elevated` | `#FFFDF9` | `#312B27` | Popovers, sticky bars |
| `--color-ink` | `#2B2B2B` | `#F5EFE8` | Primary text, crisp borders, hard shadows |
| `--color-muted` | `#66605B` | `#B8AEA5` | Helper text, timestamps, metadata |
| `--color-accent` | `#FF6B6B` | `#FF7A7A` | Veto action / brand mark (dark ink `#1A1715` on fill) |
| `--color-secondary` | `#4ECDC4` | `#5AD6CD` | Thumbs up / info accents (dark ink `#1A1715` on fill) |
| `--color-tertiary` | `#FFD166` | `#FFD166` | Winner hero / spin accent (dark ink `#1A1715` on fill) |
| `--color-success` | `#6ABE7A` | `#74C984` | Surviving / locked success badges |
| `--color-roast` | `#B3402E` | `#FF8F7D` | Knockout / roast / destructive error text |
| `--shadow-color` | `#2B2B2B` | `#0E0C0A` | Offset neobrutalist shadow |
| `--font-display` | `'Bebas Neue', Impact, 'Arial Narrow', sans-serif` | same | Headlines & winner title |
| `--font-body` | `'Quicksand', system-ui, -apple-system, sans-serif` | same | Body copy & controls |

- Grid: `4px` spacing scale (`--s-1`…`--s-8`); `8px` card radius (`--radius: 8px`).
- **Dark-mode QR rule:** Even in dark mode, the QR code panel MUST keep a **solid `#FFFFFF` quiet zone with `#2B2B2B` modules** so mobile cameras scan reliably.

---

## 4. Share Button, QR Code, Link Preview & Live Voted Count

### 4.1 Share Button & Share Modal
- **URL invariant:** `share_url` is **strictly** `${origin}/?room=${code}`. It MUST **never** include `#host=<host_token>` or any voter token.
- **Primary action:** Uses Web Share API (`navigator.share({ title, text, url: shareUrl })`) when available (`navigator.canShare` guarded, ignores `AbortError` when user cancels).
- **Always-available Share Modal:** Accessible from both the Host Create success view and the Vote room header (for host and voters). Contains:
  - Read-only `share_url` input + **Copy link** button (`navigator.clipboard.writeText` with hidden textarea fallback + `"Copied!"` confirmation).
  - **QR code** rendered inline (below).
  - Optional **"Download QR"** button (saves SVG or PNG locally; zero server round-trip).
  - Short reminder: `"No login needed. Host controls stay only on this device."`

### 4.2 QR Code (Client-Side, Offline, CSP-Safe)
- **Library:** `qrcode` (`^1.5.4`, confirmed via Context7 `/soldair/node-qrcode`).
- **API (browser build):** `QRCode.toString(shareUrl, options)` — note that per `node-qrcode` browser API docs, `toString` always outputs an `<svg>` string (the `type` option is ignored in browser bundles).
  ```js
  import QRCode from 'qrcode';

  const svg = await QRCode.toString(shareUrl, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 200,
    color: {
      dark: '#2B2B2B',
      light: '#FFFFFF',
    },
  });
  ```
- **Security & CSP:** Generated 100% client-side; room codes are never sent to any third-party QR image service. SVG/data-URL output complies with `img-src 'self' data:` (avoid `innerHTML` with untrusted strings — sanitize or inject the library-generated SVG element via `DOMParser` / `img src="data:image/svg+xml;charset=utf-8,..."`).
- **Accessibility:** Container carries `role="img"` and `aria-label="QR code to join room <code>"`.
- **Error fallback:** If `QRCode.toString` throws, display a plain inline message (`"Couldn't draw QR code — use the copy link button instead."`) while keeping copy/share functional.

### 4.3 Link Preview (Open Graph & Twitter Card)
- Add static meta tags in `index.html`:
  - `og:type` = `"website"`
  - `og:title` = `"Veto — Kill the Indecision"`
  - `og:description` = `"Drop 3–8 options. One secret veto each. No accounts, no endless group chat debate."`
  - `og:image` = `https://<origin>/og-image.png` (static `public/og-image.png`, `1200×630`, < 200 KB)
  - `og:image:width` = `"1200"`, `og:image:height` = `"630"`
  - `twitter:card` = `"summary_large_image"`
  - `twitter:title`, `twitter:description`, `twitter:image` matching OG tags
- **Honest architectural limitation (log in Assumptions):** Because Veto is a static Vite SPA, chat link crawlers (WhatsApp, iMessage, Slack, Discord) do not execute JS. All shared links display the static branded Veto card. Per-room dynamic previews would require a Vercel Edge Function/Middleware injecting meta tags per `?room=<code>` — **out of scope for v2 preview**. Static previews MUST **never** leak room picks, voter names, or host tokens.

### 4.4 Live Voted Count (NEVER the Picks)
- **Transport:** Polling `get_room_state` every **4 seconds** while `status === 'voting'` OR (`status === 'revealed'` and `outcome === 'tie'` and non-host is waiting for spin).
- **Lifecycle:** Pause polling when `document.visibilityState === 'hidden'`; trigger immediate fetch when returning to `'visible'`. Provide a manual **Refresh** button and abort/ignore stale in-flight responses if `round_number` or `code` changed.
- **No Realtime CDC:** Do **NOT** add `ballots`, `vetoes`, or `thumbs_ups` to the `supabase_realtime` publication.
- **Pre-reveal display:**
  - Live counter pill with `aria-live="polite"`: e.g. `"3 voted"` (or `"3 / 50 voted"` when approaching limit) + pulsing live dot (static under `prefers-reduced-motion`).
  - `submitted_names` chips (names only — NO association with options, NO `veto_count`, NO `thumbs_count`).
  - If ≥2 consecutive polls fail, keep the last valid screen visible and display a non-destructive `"Sync paused — retrying…"` banner (never wipe the user's draft ballot!).

---

## 5. Screens, Client Storage & Auth/Privacy Rules

### 5.1 Screen & System State Matrix

| # | Screen / View | Route / Trigger | Data Needed | Actions (RPC) | Required States |
|---|---------------|-----------------|-------------|---------------|-----------------|
| 1 | **Host Create — List Builder (Option A)** | `/` (default) | Local `title`, `options[]`, optional `deadline`, `expiry_enabled` info | `create_room` | Empty, `<3`/`>8`/duplicate/length validation, optional deadline validation, loading, error, success (share + QR + copy link) |
| 2 | **Host Create — Card Stack (Option B)** | `/` (view toggle) | Same local state as Option A | `create_room` | Same as Option A |
| 3 | **Vote** | `/?room=<code>` (optional `#host=<token>`) | Room meta, `options`, `round_number`, `voter_count`, `submitted_names`, `my_vote`, `is_host`, `voting_deadline_at`, `server_now`, `limits`, `expiry_enabled`, `host_roster` (host only) | `get_room_state`, `submit_vote`, host `reveal_room`, host `set_room_deadline`, host `remove_voter` | Loading skeleton, active voting (1 veto + unlimited thumbs), empty-ballot confirm, deadline countdown & deadline-passed lock, voter-limit reached, veto-used lock, submitted confirmation (`"picks stay secret"`), host controls panel (deadline / remove voter / reveal), removed-ballot notice, error |
| 4 | **Reveal & Winner (Full-Screen)** | `/?room=<code>` when `status = 'revealed'` & `outcome = 'winner'` | `reveal.results`, `winner_option_id`, `tie_spin_used`, `is_host` | `get_room_state`, host `reset_room` | Full-viewport stage + optional Fullscreen API toggle, knockout sequence (`Step X of Y`), Decode Reveal, full vote breakdown, Share/QR, host **Go again** (rerun) |
| 5 | **Tie → Spin (Full-Screen)** | `/?room=<code>` when `outcome = 'tie'` | `tied_option_ids`, surviving options | `spin_tiebreak` (host), `get_room_state` | Full-viewport stage, tied options, SVG wheel animation, persisted winner, non-host waiting state (`"Waiting for the host to spin the wheel…"`), error |
| 6 | **All Vetoed → Roast + Rerun (Full-Screen)** | `/?room=<code>` when `outcome = 'all_vetoed'` | All options with `vetoed_by`/`veto_count`, `roast_line`, `is_host` | `reset_room` (host), `get_room_state` | Full-viewport roast card, breakdown, host **Go again** (same link, incremented round), **New list** link, loading/error |
| 7 | **Share & QR Modal** | Triggered from Create success / Vote / Reveal | `share_url`, `code`, `title` | Client-only (`navigator.share`, `clipboard`, `qrcode`) | Open, native share, copied confirmation, QR rendered, QR fallback error |
| — | **System Screens** | App boot / fatal / offline / limit / expiry | Error code | Retry / Back to home / Reload | Boot skeleton, `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(dormant while expiry OFF)*, `CONFIG_MISSING`, `NETWORK_ERROR` (full screen on initial load), offline banner, runtime JS error fallback |

### 5.2 Client Storage Keys (`localStorage`)
- `veto:voter:<code>` → random UUIDv4 generated once per browser/room (`voter_token`). Never cleared on refresh.
- `veto:host:<code>` → raw `host_token` returned once by `create_room` (or extracted from `#host=<token>` fragment, then immediately stripped from URL via `history.replaceState`).
- `veto:theme` → `'system' | 'light' | 'dark'` (defaults to `'system'`).
- **Honest limitation:** Without accounts or phone verification, clearing storage, using incognito, or switching devices creates a new `voter_token`. Single-veto enforcement is strictly per `voter_token` at the database level.

### 5.3 Auth & Privacy Rules (Zero Early Vote Peeking)
1. **Tables:** `anon` and `authenticated` have NO direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` access on any table (`rooms`, `options`, `ballots`, `vetoes`, `thumbs_ups`, and new `app_settings`). All have `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, `REVOKE ALL`, and `RESTRICTIVE` deny-all policies.
2. **Pre-reveal secrecy (`status = 'voting'`):** `get_room_state` MUST return **only**:
   - Room metadata (`code`, `title`, `status`, `round_number`, `created_at`, `server_now`, `voting_deadline_at`, `expires_at`, `expiry_enabled`, `limits`)
   - Ordered `options` (`id`, `label`, `position`)
   - Aggregate `voter_count` (integer) and `submitted_names` (`string[]` — NO link to options!)
   - Caller's own `my_vote` matched strictly against `sha256(p_voter_token)`
   - `is_host` boolean matched strictly against `sha256(p_host_token)`
   - **Host-only `host_roster`:** When `is_host = true`, returns `[{ voter_ref: ballot.id, voter_name, submitted_at }]` ordered by join order so the host can call `remove_voter`. When `is_host = false`, MUST return `host_roster: null`. **MUST NEVER** include `voter_token_hash`, `vetoed_option_id`, or `thumbed_option_ids`.
   - **MUST NOT** return `veto_count`, `thumbs_count`, `is_vetoed`, `vetoed_by`, `thumbed_by`, `outcome`, `winner_option_id`, or `roast_line` while `status = 'voting'`. `reveal` MUST be `null`.
3. **Host-only operations:** `reveal_room`, `spin_tiebreak`, `reset_room`, `set_room_deadline`, and `remove_voter` verify `p_host_token` server-side via `_is_host` (SHA-256 + constant-time comparison). Raw `host_token` is never stored or re-issued.
4. **Shareable link safety:** `share_url` and QR payloads NEVER contain `#host=<token>`.
5. **No secret leakage:** Never log `host_token`, `voter_token`, or keys in console, URLs, error messages, or OG metadata.

---

## 6. Additive Schema Changes & RPC Endpoints

All changes are **backward-compatible** with shipped `main` (`MAU-7`/`MAU-10`). Existing RPC callers omitting new optional parameters continue to work identically.

### 6.1 Proposed Database Additions (for `@Skye`)
1. `public.rooms` — add two nullable columns (zero backfill deletions; existing rows stay untouched with `NULL`):
   ```sql
   ALTER TABLE public.rooms
     ADD COLUMN IF NOT EXISTS voting_deadline_at timestamptz NULL,
     ADD COLUMN IF NOT EXISTS expires_at timestamptz NULL;
   ```
2. `public.app_settings` — server-authoritative runtime config & feature flags (locked down with `ENABLE`/`FORCE ROW LEVEL SECURITY`, `REVOKE ALL`, `RESTRICTIVE` deny-all policy for `anon, authenticated`):
   ```sql
   CREATE TABLE IF NOT EXISTS public.app_settings (
     key text PRIMARY KEY,
     value text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   );
   ```
   Seed rows (safe defaults):
   - `('room_expiry_enabled', 'false')` — **OFF by default (requires user approval to flip ON)**
   - `('room_expiry_ttl_hours', '168')` — 7 days (unused while OFF)
   - `('max_voters_per_round', '50')`
   - `('max_deadline_hours', '168')` — 7 days
3. Internal helper additions (revoked from `PUBLIC, anon, authenticated`):
   - `_get_setting_bool(p_key text, p_default boolean)`
   - `_get_setting_int(p_key text, p_default integer)`
   - `_is_room_expired(p_room public.rooms)` → returns `false` whenever `room_expiry_enabled` is not `'true'`!

### 6.2 `create_room` *(updated — backward-compatible)*
- **Params:**
  ```json
  {
    "p_title": "Friday dinner?",
    "p_options": ["Tacos", "Ramen", "Pizza", "Thai"],
    "p_deadline_at": null
  }
  ```
  - `p_title`: optional string (trimmed, 0–80 chars; empty → `"What are we doing?"`).
  - `p_options`: `text[]` — 3–8 unique (case-insensitive) non-empty strings (each 1–80 chars).
  - `p_deadline_at`: **NEW optional** `timestamptz DEFAULT NULL`. If non-null, must be `> now()` and `<= now() + (max_deadline_hours || ' hours')::interval`.
- **Behaviour:** If `room_expiry_enabled = true`, sets `expires_at = now() + (room_expiry_ttl_hours || ' hours')::interval`; otherwise leaves `expires_at = NULL`.
- **Response (`jsonb`):** Existing fields (`code`, `title`, `status`, `round_number`, `host_token`, `options`) plus additive `voting_deadline_at`, `expires_at`, `expiry_enabled`.
- **Errors:** `INVALID_OPTIONS`, `INVALID_DEADLINE`, `RATE_LIMITED` *(if enabled in MAU-15)*

### 6.3 `get_room_state` *(updated — additive fields only)*
- **Params:** unchanged (`p_code`, `p_voter_token DEFAULT NULL`, `p_host_token DEFAULT NULL`).
- **Response while `status = "voting"`:**
  ```json
  {
    "code": "k9m4x2",
    "title": "Friday dinner?",
    "status": "voting",
    "round_number": 1,
    "created_at": "2026-12-25T10:30:00Z",
    "server_now": "2026-12-25T10:35:00Z",
    "voting_deadline_at": "2026-12-25T12:30:00Z",
    "expires_at": null,
    "expiry_enabled": false,
    "limits": {
      "min_options": 3,
      "max_options": 8,
      "max_option_length": 80,
      "max_title_length": 80,
      "max_name_length": 32,
      "max_voters_per_round": 50,
      "max_deadline_hours": 168
    },
    "is_host": false,
    "voter_count": 2,
    "submitted_names": ["Asha", "Dev"],
    "host_roster": null,
    "options": [
      { "id": "uuid-1", "label": "Tacos", "position": 0 },
      { "id": "uuid-2", "label": "Ramen", "position": 1 }
    ],
    "my_vote": {
      "has_submitted": true,
      "voter_name": "Asha",
      "vetoed_option_id": "uuid-2",
      "thumbed_option_ids": ["uuid-1"]
    },
    "reveal": null
  }
  ```
  - When `is_host = true`, `host_roster` is:
    ```json
    [
      { "voter_ref": "ballot-uuid-1", "voter_name": "Asha", "submitted_at": "2026-12-25T10:31:00Z" },
      { "voter_ref": "ballot-uuid-2", "voter_name": "Dev", "submitted_at": "2026-12-25T10:32:00Z" }
    ]
    ```
    *(Contains NO picks and NO token hashes!)*
  - When `status = "revealed"`, `reveal` has the exact v1 structure (`outcome`, `winner_option_id`, `tied_option_ids`, `tie_spin_used`, `roast_line`, `results[]`).
- **Errors:** `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(only when `room_expiry_enabled = 'true'` and `now() >= expires_at`)*

### 6.4 `submit_vote` *(updated checks)*
- **Params:** unchanged (`p_code`, `p_voter_token`, `p_voter_name`, `p_vetoed_option_id`, `p_thumbed_option_ids`).
- **Added server-side checks (inside `FOR UPDATE` room lock):**
  1. If `_is_room_expired(v_room)` → `ROOM_EXPIRED` *(inactive while flag OFF)*.
  2. If `v_room.voting_deadline_at IS NOT NULL AND now() >= v_room.voting_deadline_at` → `DEADLINE_PASSED`.
  3. If current round `ballots` count `>= max_voters_per_round` → `MAX_VOTERS_REACHED`.
- **Unchanged:** `ROOM_NOT_FOUND`, `VOTING_CLOSED`, `INVALID_NAME`, `INVALID_VOTE`, `ALREADY_VOTED`, single-veto uniqueness.
- **Response:** Updated `get_room_state` payload for caller (`is_host` computed safely; frontend preserves host state if `hostToken` is stored locally).

### 6.5 `reveal_room` *(unchanged contract)*
- Host-only, idempotent if already revealed. Also checks `_is_room_expired(v_room)` only when expiry flag is ON.
- Reaching `voting_deadline_at` stops new votes **without** auto-revealing picks; the host clicks **Reveal** when ready.
- **Errors:** `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(if flag ON)*, `NOT_HOST`, `NO_VOTES_YET`

### 6.6 `spin_tiebreak` *(unchanged contract)*
- Host-only, server-random persisted pick from `tied_option_ids`, idempotent once `tie_spin_used = true`.
- **Errors:** `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(if flag ON)*, `NOT_HOST`, `NOT_REVEALED`, `NOT_TIE`

### 6.7 `reset_room` *(rerun — minor deadline reset)*
- Host-only. Keeps same `code` and `options`, increments `round_number`, clears `outcome`, `winner_option_id`, `tied_option_ids`, `tie_spin_used`, `roast_line`, `revealed_at`, **and clears `voting_deadline_at = NULL`** so a rerun never inherits a stale expired deadline.
- **No data deleted:** Prior-round rows in `ballots`, `vetoes`, `thumbs_ups` remain scoped to their prior `round_number` (consistent with live `main` and the `"no deleting existing data"` rule). Same voter gets 1 fresh veto in the new round without clearing `localStorage`.
- **Errors:** `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(if flag ON)*, `NOT_HOST`

### 6.8 `set_room_deadline` *(NEW — host-only)*
Sets, updates, or clears the voting deadline for the current round.
- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_host_token": "host-token",
    "p_deadline_at": "2026-12-25T14:00:00Z"
  }
  ```
  - `p_deadline_at`: nullable `timestamptz`. `NULL` clears the deadline. Non-null must satisfy `now() < p_deadline_at <= now() + (max_deadline_hours || ' hours')::interval`.
- **Allowed only when:** `status = 'voting'` (else `VOTING_CLOSED`).
- **Response:** Updated `get_room_state` payload.
- **Errors:** `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(if flag ON)*, `NOT_HOST`, `VOTING_CLOSED`, `INVALID_DEADLINE`
- **Grants:** `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO anon, authenticated`.

### 6.9 `remove_voter` *(NEW — host-only)*
Removes a single voter's ballot from the current round (e.g., typo, duplicate device, or unwanted entry) **without ever revealing what they picked**.
- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_host_token": "host-token",
    "p_voter_ref": "ballot-uuid-1"
  }
  ```
  - `p_voter_ref`: UUID matching `ballots.id` from `host_roster`.
- **Allowed only when:** `status = 'voting'` (else `VOTING_CLOSED` — cannot alter ballots post-reveal).
- **Effect:** Deletes the row from `public.ballots` where `id = p_voter_ref AND room_id = v_room.id AND round_number = v_room.round_number`; FK `ON DELETE CASCADE` atomically removes its `vetoes` and `thumbs_ups`.
- **Privacy invariant:** Response is updated `get_room_state` (with `reveal: null`). Never returns the removed voter's picks or hash.
- **Assumption (for `@Skye` / `@Atlas` confirmation):** Deleting the ballot frees that `voter_token_hash` to vote again in the current round (supporting accidental-submission cleanup). Client detects `has_submitted` flipping from `true` → `false` and shows: `"The host removed your ballot for this round. You can vote again."` If hard-blocking removed voters is preferred later, a separate `blocked_voter_hashes` table would be needed.
- **UI safeguard:** Host must confirm in a dialog (`"Remove Asha's ballot? Their picks won't be shown."`) before executing.
- **Errors:** `ROOM_NOT_FOUND`, `ROOM_EXPIRED` *(if flag ON)*, `NOT_HOST`, `VOTING_CLOSED`, `VOTER_NOT_FOUND`
- **Grants:** `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO anon, authenticated`.

---

## 7. Room Limits

Returned dynamically in `get_room_state.limits` so the UI never drifts from backend rules.

| Limit | Value | Enforced In | UI Treatment |
|-------|-------|-------------|--------------|
| Options per room | `3`–`8` (unique, case-insensitive) | `create_room` + client | Counter (`X / 8`), disable Add at 8 |
| Room title length | `0`–`80` chars | `create_room` + `maxlength` | Live char counter |
| Option label length | `1`–`80` chars | `create_room` + `maxlength` | Live char counter |
| Voter name length | `1`–`32` chars | `submit_vote` + `maxlength` | Live char counter |
| Voter token length | `16`–`128` chars | `submit_vote` | Client UUIDv4 (36 chars) |
| Room code format | `^[a-z0-9_-]{4,24}$` (6 generated) | DB `CHECK` + RPCs | URL parser |
| **Max voters per round** | **`50`** | `submit_vote` (`MAX_VOTERS_REACHED`) | Pill (`X / 50 voted`) when `>= 10` or full; disable submit at cap |
| **Max deadline window** | **`168` hours (7 days)** | `create_room`, `set_room_deadline` (`INVALID_DEADLINE`) | `min`/`max` on datetime picker + clear helper copy |
| **Room creation rate guard** | Tracked under `MAU-15` (Supabase/edge limit) | Supabase gateway / optional RPC guard | Friendly `RATE_LIMITED` banner |

---

## 8. Room Expiry — BUILT, SWITCHED OFF BY DEFAULT

Per explicit approval: **"build room expiry, but leave it switched off for me to approve"** and **"no deleting existing data"**.

| State | `app_settings.room_expiry_enabled` | `rooms.expires_at` on new rooms | Existing rooms | RPC blocking | Cleanup / Delete | UI Display |
|-------|------------------------------------|----------------------------------|----------------|--------------|------------------|------------|
| **Default (THIS RELEASE)** | `'false'` (**OFF**) | `NULL` | Untouched (`NULL`) | **Never** raises `ROOM_EXPIRED` | **NONE** — no cron/purge | Small neutral status pill/note: `"Auto-expiry: OFF"` (no countdown, no destructive copy) |
| **Future (ONLY after user approval)** | `'true'` (**ON**) | `now() + 168h` (configurable) | Existing `NULL` rooms stay non-expiring unless separately migrated | Soft-blocks with `ROOM_EXPIRED` | **Still NONE** unless user separately approves deletion | Subtle expiry timestamp + `ROOM_EXPIRED` screen with `"Start a new list"` CTA |

- **Server is authoritative:** Frontend reads `expiry_enabled` and `expires_at` from `get_room_state`. No client toggle can enable expiry or delete rooms.
- **Zero existing data deleted:** Enabling expiry later only soft-blocks expired rooms unless a separate deletion approval is granted.

---

## 9. Loading States, Error Screens & Error Format

### Loading & Resilience States
- **Boot / Room load skeleton:** Theme-aware pulsing cards (respects `prefers-reduced-motion`) while initial `get_room_state` runs.
- **Button pending state:** Disables control + inline spinner for `create_room`, `submit_vote`, `reveal_room`, `spin_tiebreak`, `set_room_deadline`, `remove_voter`, `reset_room`. Prevents double-submit.
- **Background poll sync:** Silent while succeeding; subtle `"Sync paused — retrying…"` pill after ≥2 consecutive failures without replacing the visible screen or clearing draft picks.
- **Offline detection:** Listens to `window` `offline` / `online` events to show a compact connectivity banner and disable network actions cleanly.
- **Unhandled JS error fallback:** Global `error` / `unhandledrejection` safety card with `"Something hiccuped"` copy and **Reload** button (never blank white/black screen).

### Error Format & Complete Error Map
Postgres raises exceptions prefixed `<CODE>: <human message>` (`ERRCODE = 'P0001'`).

| Code | Source | Meaning | UI Surface & Copy |
|------|--------|---------|-------------------|
| `ROOM_NOT_FOUND` | RPC | Unknown room code | Full screen: *"Couldn't find that Veto link. Double-check it?"* + Back to home |
| `ROOM_EXPIRED` | RPC | Room past `expires_at` *(only when expiry flag ON)* | Full screen: *"This room has expired."* + Start a new list |
| `INVALID_OPTIONS` | RPC / client | Not 3–8 unique non-empty options (1–80 chars) | Inline: *"Add 3 to 8 different options to start."* |
| `INVALID_NAME` | RPC / client | Empty or >32 char voter name | Inline: *"Drop your name so the group knows who voted."* |
| `INVALID_VOTE` | RPC / client | Bad option ID, bad voter token, >1 veto, or thumbed vetoed option | Inline: *"One veto max, and you can't thumbs-up what you vetoed."* |
| `ALREADY_VOTED` | RPC | Duplicate `voter_token` in current round | Banner: *"Your veto is already locked in for this round."* |
| `VOTING_CLOSED` | RPC | Room already revealed | Banner: *"Too slow! Picks are already revealed."* |
| `DEADLINE_PASSED` | RPC *(new)* | Voting deadline reached | Banner + disable submit: *"Voting closed when the deadline passed. Waiting for the host to reveal!"* |
| `INVALID_DEADLINE` | RPC / client *(new)* | Deadline in past or >7 days ahead | Inline: *"Pick a future deadline within the next 7 days."* |
| `MAX_VOTERS_REACHED` | RPC *(new)* | Current round hit 50 voters | Banner + disable submit: *"This room is full (50/50 votes)."* |
| `VOTER_NOT_FOUND` | RPC *(new)* | `voter_ref` missing / wrong room or round | Inline: *"That ballot isn't in this round anymore."* |
| `NOT_HOST` | RPC | Missing or invalid `host_token` | Banner: *"Only the host can do that."* |
| `NO_VOTES_YET` | RPC | Host clicked Reveal with 0 ballots | Inline: *"Wait for at least one vote before revealing!"* |
| `NOT_REVEALED` | RPC | `spin_tiebreak` called pre-reveal | Banner: *"Reveal the picks first!"* |
| `NOT_TIE` | RPC | `spin_tiebreak` called with no tie | Banner: *"No tie to break!"* |
| `RATE_LIMITED` | Gateway / RPC *(new)* | Too many requests (`MAU-15`) | Banner: *"Slow down a sec — try again in a minute."* |
| `NETWORK_ERROR` | Client | Fetch / timeout failure | Full screen w/ Retry on initial load; inline/sync banner thereafter: *"Couldn't save. Check your connection and try again."* |
| `CONFIG_MISSING` | Client | Supabase env vars absent | Full screen: *"App isn't connected to Supabase yet."* |

---

## 10. CSP (`vercel.json`) Notes & Open Confirmation Checklist

### CSP Observations for Build PR (do NOT touch `main` yet)
Live `vercel.json` CSP:
```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://wckmwrbardnilhymmlms.supabase.co;
```
- **Flash-free theme init (`/theme-init.js`):** Compatible as-is with `script-src 'self'`!
- **QR code (`qrcode` SVG / data URL):** Compatible as-is with `img-src 'self' data:`!
- **Google Fonts gap flagged for `@Forge` + `@Sentinel`:** `index.html` loads `fonts.googleapis.com` CSS and `fonts.gstatic.com` font files, which the current CSP omits (`style-src` + `font-src`). Upgrade PR should add `https://fonts.googleapis.com` to `style-src` and `font-src 'self' https://fonts.gstatic.com` (or self-host fonts) — confirm with `@Sentinel` before preview ship.

### Defaults Logged (pending Notion access check)
1. Static OG image (`public/og-image.png`, 1200×630) instead of dynamic Edge SSR previews.
2. External `public/theme-init.js` instead of inline `<script>` to stay strictly within `script-src 'self'`.
3. `qrcode` (`^1.5.4`) client-side SVG rendering on forced light quiet zone even in dark mode.
4. Reaching `voting_deadline_at` stops new votes without auto-revealing; host triggers Reveal manually.
5. `remove_voter` deletes the ballot row (no picks returned) and permits that `voter_token` to vote again.
6. Room limits: `50` voters/round, `168` hours (7 days) max deadline; `room_expiry_enabled` seeded `'false'` (OFF).
7. `reset_room` preserves prior-round ballots scoped by `round_number` (zero data deleted) and clears `voting_deadline_at`.

### Confirmation Checklist — Core (`@Skye`) & Security (`@Sentinel`)
- [ ] `@Skye`: Confirm additive `rooms.voting_deadline_at` + `rooms.expires_at` and locked-down `app_settings` table (`room_expiry_enabled = 'false'`).
- [ ] `@Skye`: Confirm optional `p_deadline_at` on `create_room`, updated `get_room_state` additive fields (`server_now`, `voting_deadline_at`, `expires_at`, `expiry_enabled`, `limits`, host-only `host_roster`), and new RPCs `set_room_deadline` and `remove_voter`.
- [ ] `@Skye`: Confirm `remove_voter` allowing re-vote (vs blocklist) and `reset_room` clearing `voting_deadline_at` while keeping prior-round rows.
- [ ] `@Skye`: Confirm `max_voters_per_round = 50`, `max_deadline_hours = 168`, and status of `MAU-15` rate guard.
- [ ] `@Sentinel`: Confirm `host_roster` exposes zero picks/hashes and is `null` for non-hosts; confirm `ROOM_EXPIRED` stays dormant while `room_expiry_enabled = 'false'`.
- [ ] `@Sentinel`: Review proposed CSP update for `fonts.googleapis.com` / `fonts.gstatic.com` (and verify `/theme-init.js` + `qrcode` SVG stay strictly within `script-src 'self'` and `img-src 'self' data:`).
- [ ] `@Atlas`: Flag any overrides from the sign-in-gated Notion brief (`Veto-Upgrade-plan-brief-441eea39d73d811193eee225d519095a`) if Pixel/Scout specified different tokens, TTL, or limit numbers.
