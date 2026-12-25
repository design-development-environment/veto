# Veto — Frontend ↔ Backend API Contract

**Status:** Confirmed by Core (`@Skye`, MAU-10) — migration/RPCs pending apply in MAU-10
**Supabase Project:** `wckmwrbardnilhymmlms` (`https://wckmwrbardnilhymmlms.supabase.co`, publishable key in Vercel env)
**Ticket:** MAU-7 (`feat/MAU-7`) · Companion backend ticket: MAU-10
**Repo:** https://github.com/design-development-environment/veto
**Design Spec:** Veto design spec (Pixel, Notion) · 6 mobile-first screens

---

## 1. Non-Negotiable Constraints & Approvals

- **No accounts, emails, payments, or logins.** Friends open a link on their phones and vote immediately.
- **Zero early vote peeking (even via direct DB/API access):** Direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` on all underlying tables MUST be denied by RLS for `anon` and `authenticated`. All client access goes strictly through `SECURITY DEFINER` Postgres RPC functions (`SET search_path = public, pg_temp`).
- **Refresh-safe single veto:** Every voter gets at most **one** veto per round. Refreshing the page cannot grant a second veto.
- **Public preview link:** Vercel preview deployments for Veto MUST be reachable without Vercel login (`ssoProtection` disabled for the project in MAU-11).
- **Environment variables (frontend, public only — NEVER `service_role` key):**
  - `VITE_SUPABASE_URL`
  - `VITE_SUPABASE_ANON_KEY` (publishable / anon key)
- **PR / preview only:** Work on branch `feat/MAU-7`, open PR into `main`. Never push to `main`. No production deploy.

---

## 2. Screens & Data Requirements

| # | Screen | Route / Trigger | Data Needed | Actions (RPC) | States Required |
|---|--------|-----------------|-------------|---------------|-----------------|
| 1 | **Host Create — Option A (List Builder)** | `/` (default) | Local state: optional `title`, 3–8 option labels | `create_room` | Empty, <3 / >8 validation, loading, error, success (share + copy link) |
| 2 | **Host Create — Option B (Card Stack)** | `/` (view toggle) | Same local state as Option A | `create_room` | Same as Option A |
| 3 | **Vote** | `/?room=<code>` (with optional `#host=<host_token>` for host) | Room metadata, ordered `options`, `round_number`, `voter_count`, submitted voter names ONLY (no picks!), caller's own `my_vote`, `is_host` | `get_room_state`, `submit_vote`, host `reveal_room` | Loading, room not found, active voting (1 veto + unlimited thumbs), veto-used lock, submitted confirmation ("picks stay secret"), error |
| 4 | **Reveal & Winner** | `/?room=<code>` when `status = 'revealed'` | Per-option `is_vetoed`, `veto_count`, `thumbs_count`, `vetoed_by`, `thumbed_by`; `outcome`; `winner_option_id` | `get_room_state` | Knockout animation (one by one), "Decode Reveal" winner reveal, full vote breakdown, host "Go again" |
| 5 | **Tie → Spin** | `/?room=<code>` when `outcome = 'tie'` | `tied_option_ids` and surviving options with `thumbs_count` | `spin_tiebreak` (host), `get_room_state` | Tied options list, spinning wheel animation, persisted winner, non-host waiting state, error |
| 6 | **All Vetoed → Roast + Go Again** | `/?room=<code>` when `outcome = 'all_vetoed'` | All options with `vetoed_by` / `veto_count`, `roast_line` | `reset_room` (host), `get_room_state` | Roast card, breakdown, host "Go again" (same room link, incremented round), "New list" link, loading/error |

### Client Storage Keys (`localStorage`)
- `veto:voter:<code>` → random UUIDv4 generated once per browser/room (`voter_token`). Never cleared on refresh.
- `veto:host:<code>` → raw `host_token` returned once by `create_room` (or extracted from `#host=<token>` fragment, then stripped from URL via `history.replaceState` so hosts don't accidentally copy it into group chats!).
- **Honest limitation (to log in Assumptions):** Without accounts or phone verification, clearing browser storage, opening incognito, or switching devices creates a new `voter_token`. Single-veto enforcement is strictly enforced per `voter_token` at the database level so refreshing, back/forward navigation, or re-submitting cannot grant a second veto.

---

## 3. Auth & Privacy Rules

1. **Tables:** `anon` and `authenticated` roles have NO `SELECT`/`INSERT`/`UPDATE`/`DELETE` policies. RLS is enabled on every table.
2. **Pre-reveal secrecy:** While `status = 'voting'`, `get_room_state` MUST return **only**:
   - Room metadata (`code`, `title`, `status`, `round_number`, `created_at`)
   - Ordered `options` (`id`, `label`, `position`)
   - Aggregate `voter_count` (integer) and `submitted_names` (`string[]`, alphabetical or join order — NO link between names and options!)
   - Caller's own state (`has_submitted`, `voter_name`, `vetoed_option_id`, `thumbed_option_ids`) matched strictly against `sha256(p_voter_token)`
   - `is_host` boolean matched strictly against `sha256(p_host_token)`
   - **MUST NOT** return `veto_count`, `thumbs_count`, `is_vetoed`, `vetoed_by`, `thumbed_by`, `outcome`, or `winner_option_id` while `status = 'voting'`.
3. **Host-only operations:** `reveal_room`, `spin_tiebreak`, and `reset_room` verify `p_host_token` against `host_token_hash` server-side using constant-time or hash comparison. Raw `host_token` is never stored and never returned again after `create_room`.
4. **Live updates without leaking votes:** Frontend polls `get_room_state` every 4 seconds while `status = 'voting'` or waiting on `outcome = 'tie'`, pausing when tab is hidden (`document.visibilityState`). This avoids exposing Realtime CDC streams on private vote rows.
5. **Shareable link safety:** `share_url` is strictly `${origin}/?room=${code}` (no hash, no host token).

---

## 4. RPC Endpoints & Payloads

All calls use `@supabase/supabase-js` v2: `supabase.rpc('<name>', params)`.

### 4.1 `create_room`
Creates a new room and returns a one-time `host_token`.

- **Params:**
  ```json
  {
    "p_title": "Friday dinner?",
    "p_options": ["Tacos", "Ramen", "Pizza", "Thai"]
  }
  ```
  - `p_title`: optional string (trimmed, 0–80 chars; empty defaults to `"What are we doing?"` client-side or server-side).
  - `p_options`: `text[]` — 3 to 8 trimmed non-empty strings (each 1–80 chars), case-insensitively unique.
- **Response (`jsonb`):**
  ```json
  {
    "code": "k9m4x2",
    "title": "Friday dinner?",
    "status": "voting",
    "round_number": 1,
    "host_token": "64-hex-or-base64url-secret",
    "options": [
      { "id": "uuid", "label": "Tacos", "position": 0 },
      { "id": "uuid", "label": "Ramen", "position": 1 }
    ]
  }
  ```
- **Errors:** `INVALID_OPTIONS`

### 4.2 `get_room_state`
Returns the safe public view of a room, plus caller's own vote and `is_host`.

- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_voter_token": "uuid-from-localStorage-or-null",
    "p_host_token": "host-token-or-null"
  }
  ```
- **Response while `status = "voting"`:**
  ```json
  {
    "code": "k9m4x2",
    "title": "Friday dinner?",
    "status": "voting",
    "round_number": 1,
    "created_at": "2026-12-25T10:30:00Z",
    "is_host": false,
    "voter_count": 2,
    "submitted_names": ["Asha", "Dev"],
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
  (If caller hasn't voted: `my_vote: { "has_submitted": false, "voter_name": null, "vetoed_option_id": null, "thumbed_option_ids": [] }`.)
- **Response while `status = "revealed"`:**
  ```json
  {
    "code": "k9m4x2",
    "title": "Friday dinner?",
    "status": "revealed",
    "round_number": 1,
    "created_at": "2026-12-25T10:30:00Z",
    "is_host": true,
    "voter_count": 3,
    "submitted_names": ["Asha", "Dev", "Sam"],
    "options": [
      { "id": "uuid-1", "label": "Tacos", "position": 0 },
      { "id": "uuid-2", "label": "Ramen", "position": 1 },
      { "id": "uuid-3", "label": "Pizza", "position": 2 }
    ],
    "my_vote": { "...": "..." },
    "reveal": {
      "outcome": "winner",
      "winner_option_id": "uuid-1",
      "tied_option_ids": [],
      "tie_spin_used": false,
      "roast_line": null,
      "results": [
        {
          "option_id": "uuid-1",
          "label": "Tacos",
          "is_vetoed": false,
          "veto_count": 0,
          "thumbs_count": 2,
          "vetoed_by": [],
          "thumbed_by": ["Asha", "Sam"]
        },
        {
          "option_id": "uuid-2",
          "label": "Ramen",
          "is_vetoed": true,
          "veto_count": 1,
          "thumbs_count": 0,
          "vetoed_by": ["Asha"],
          "thumbed_by": []
        }
      ]
    }
  }
  ```
  - `outcome`: `"winner"` | `"tie"` | `"all_vetoed"`.
  - On `"tie"`: `winner_option_id: null`, `tied_option_ids: ["uuid-1", "uuid-3"]` (all non-vetoed options tied at highest `thumbs_count`).
  - On `"all_vetoed"`: `winner_option_id: null`, `tied_option_ids: []`, `roast_line: "string"`.
- **Errors:** `ROOM_NOT_FOUND`

### 4.3 `submit_vote`
Records one voter's single ballot for the current round. Atomic; rejects duplicates.

- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_voter_token": "uuid-from-localStorage",
    "p_voter_name": "Asha",
    "p_vetoed_option_id": "uuid-2",
    "p_thumbed_option_ids": ["uuid-1"]
  }
  ```
  - `p_voter_token`: non-empty string (16–128 chars).
  - `p_voter_name`: trimmed string (1–32 chars).
  - `p_vetoed_option_id`: nullable UUID (0 or 1 veto; must belong to the room).
  - `p_thumbed_option_ids`: `uuid[]` (0..N distinct UUIDs in this room; must NOT include `p_vetoed_option_id`).
- **Response:** Returns updated `get_room_state` payload for the caller.
- **Errors:** `ROOM_NOT_FOUND`, `VOTING_CLOSED`, `INVALID_NAME`, `INVALID_VOTE`, `ALREADY_VOTED`

### 4.4 `reveal_room`
Host-only. Transitions `status` from `voting` → `revealed`, computes knockout results and outcome. Idempotent if already revealed.

- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_host_token": "host-token"
  }
  ```
- **Outcome rules (server-side):**
  1. Options with `veto_count >= 1` are knocked out (`is_vetoed = true`).
  2. Surviving options = options with `veto_count = 0`.
  3. If `0` survivors → `outcome = "all_vetoed"`, set `roast_line`.
  4. If `1` survivor → `outcome = "winner"`, `winner_option_id = that option`.
  5. If `>= 2` survivors → find `max_thumbs` among survivors.
     - Single option at `max_thumbs` → `outcome = "winner"`.
     - `>= 2` options at `max_thumbs` → `outcome = "tie"`, `tied_option_ids = [...]`.
- **Response:** Returns updated `get_room_state` payload (now with `status = "revealed"` and populated `reveal`).
- **Errors:** `ROOM_NOT_FOUND`, `NOT_HOST`, `NO_VOTES_YET`

### 4.5 `spin_tiebreak`
Host-only. Resolves a tie with a persisted server-side random pick from `tied_option_ids`. Idempotent once `tie_spin_used = true`.

- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_host_token": "host-token"
  }
  ```
- **Response:** Returns updated `get_room_state` payload (`outcome = "winner"`, `winner_option_id` set, `tie_spin_used = true`).
- **Errors:** `ROOM_NOT_FOUND`, `NOT_HOST`, `NOT_REVEALED`, `NOT_TIE`

### 4.6 `reset_room`
Host-only. Starts a fresh round ("Go again") keeping the same `code` and `options` so the group chat link still works.

- **Params:**
  ```json
  {
    "p_code": "k9m4x2",
    "p_host_token": "host-token"
  }
  ```
- **Effect:** Increments `round_number`, deletes/archives votes for prior round (frontend handles new round cleanly by matching `round_number`), resets `status = 'voting'`, clears `winner_option_id`, `tied_option_ids`, `tie_spin_used`, `roast_line`.
  - **Note on client storage on reset:** Because `UNIQUE (room_id, round_number, voter_token_hash)` scopes one veto **per round**, the same friend's `voter_token` gets exactly 1 fresh veto in the new round without clearing `localStorage`!
- **Response:** Returns updated `get_room_state` payload (`status = "voting"`, `round_number` incremented).
- **Errors:** `ROOM_NOT_FOUND`, `NOT_HOST`

---

## 5. Error Format

Postgres raises exceptions with prefix `<CODE>: <human message>`, e.g.:
```sql
RAISE EXCEPTION 'ALREADY_VOTED: You already locked in your veto for this round.'
  USING ERRCODE = 'P0001';
```

| Code | Meaning | UI Copy |
|------|---------|---------|
| `ROOM_NOT_FOUND` | Unknown room code | "Couldn't find that Veto link. Double-check it?" |
| `INVALID_OPTIONS` | Not 3–8 unique non-empty options | "Add 3 to 8 different options to start." |
| `INVALID_NAME` | Empty or >32 char voter name | "Drop your name so the group knows who voted." |
| `INVALID_VOTE` | Bad option ID, >1 veto, or thumbed vetoed option | "Check your picks — one veto max, and you can't thumbs-up what you vetoed." |
| `ALREADY_VOTED` | Duplicate `voter_token` in current round | "Your veto is already locked in for this round." |
| `VOTING_CLOSED` | Room already revealed | "Too slow! Picks are already revealed." |
| `NOT_HOST` | Wrong or missing `host_token` | "Only the host can do that." |
| `NO_VOTES_YET` | Host clicked Reveal with 0 voters | "Wait for at least one vote before revealing!" |
| `NOT_REVEALED` | `spin_tiebreak` called before reveal | "Reveal the picks first!" |
| `NOT_TIE` | `spin_tiebreak` called with no tie | "No tie to break!" |
| `NETWORK_ERROR` | Client fetch/network failure | "Connection hiccup — try again." |
| `CONFIG_MISSING` | Supabase env vars absent | "App isn't connected to the database yet." |

---

## 6. Design Tokens (from Pixel's Stitch System "Veto tokens")

- Accent: `#FF6B6B` (Veto red-coral)
- Secondary: `#4ECDC4` (Teal / thumbs up)
- Tertiary: `#FFD166` (Winner gold / spin accent)
- Background: `#FFF7EE` (Warm cream)
- Ink: `#2B2B2B` (Charcoal)
- Success: `#6ABE7A`
- Roast: `#B3402E`
- Headlines: `Bebas Neue`
- Body: `Quicksand`
- Grid: 4px spacing scale; 8px rounded cards (`border-radius: 8px` / `ROUND_EIGHT`)
- Mobile-first (`max-width: 448px` centered, `min-height: 100dvh`), light mode only.

---

## 7. Open Confirmation Checklist far Core (`@Skye`)

- [x] Confirm RPC names & parameter names above (confirmed by `@Skye`).
- [x] Confirm `round_number`-scoped uniqueness (`UNIQUE (room_id, round_number, voter_token_hash)`).
- [x] Confirm RLS denies direct `SELECT` on all vote tables for `anon` / `authenticated`.
- [x] Confirm Vercel preview URL will have `ssoProtection` disabled (no Vercel login needed) in MAU-11.
- [x] Share `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (public anon/publishable key ONLY — never `service_role`).
