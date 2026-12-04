# Fern TickTick Sync (Beta)

Official two-way **TickTick Open API v1** synchronization plugin for [Fern](https://github.com/atabits/fern) with zero-secret-exposure **OAuth 2.0** (`SecretsVault`).

## Features
- **OAuth 2.0 Loopback Login:** Click **Sign In with TickTick** inside Fern; tokens are exchanged by Fern's Rust host and stored encrypted in `SecretsVault` (`${secret:access_token}` / `${secret:refresh_token}` — never visible to plugin JS). Transient network/5xx refresh failures preserve tokens without forcing re-login.
- **Checkpointed 3-Way Sync Engine:** Canonical task fingerprinting + `etag` fast-path prevents sync loops, echoes, and ping-pong overwrites, with atomic `fern.batch` imports, phase checkpoints (safe against mid-sync `HTTP 429`), compact state storage (scales past 10,000+ linked tasks), and safe concurrent dirty-queue merging.
- **Smart Initial Merge:** Matches existing active projects by name (preferring top-level Fern projects over nested subprojects, disambiguating duplicate TickTick project names, respecting transitively archived/completed project hierarchies, and skipping Note projects/items) and links matching `(title, dueDate)` tasks on first sync without creating duplicates or silently overwriting divergent fields.
- **Full Field Coverage:** Projects (including rename sync and nested Fern breadcrumb paths), Inbox, titles, notes & checklist descriptions (`kind: "CHECKLIST"` / `desc`), due/start dates & times (timezone/DST-safe all-day, multi-day spans, and single-day timed blocks), priorities (`0/1/3/5`), tags, checklists (`items` ordered by `sortOrder` preserving `items[].id`), subtasks (`parentId` with safe depth fallback), reminders, Won't Do (`status: -1`), and recurring rules (`RRULE`, `ERULE:NAME=FORGETTINGCURVE`, `ERULE:NAME=CUSTOM` ↔ `X-DATES`, `LUNAR`, `TT_SKIP`).
- **Safe Vanished Task Detection:** Probes disappeared TickTick tasks via `GET /project/{pid}/task/{tid}` and verifies disabled projects before moving anything to Trash, distinguishing completions (`status: 2`), Won't Do (`status: -1`), moves to disabled projects, and true deletions (`404`).
- **Global & China (Dida365 / 滴答清单) Support:** Switch between TickTick Global (`ticktick.com`) and Dida365 China (`dida365.com`) in **Plugin Settings → Account Region**.
- **Configurable & Localized (EN / RU / ZH):** Sync mode (`two_way` / `pull_only` / `push_only`), conflict policy (`Last-Write-Wins` / `Fern wins` / `TickTick wins`), remote delete policy (`Move to Trash` / `Unlink only`), per-project checkboxes, auto-sync interval, sync progress bar, persisted `429` cooldown banner, and live activity log.

## Setup (OAuth 2.0)
1. In Fern open **Settings → Plugins → TickTick Sync → Plugin Settings** and select your **Account Region** (`TickTick Global` or `Dida365 / 滴答清单`).
2. Open the corresponding Developer Portal ([TickTick](https://developer.ticktick.com/manage) or [Dida365](https://developer.dida365.com/manage)) and create an app.
3. Set **OAuth redirect URL** to `http://127.0.0.1:18481/callback`.
4. Paste your **Client ID** and **Client Secret** into **Plugin Settings** and save.
5. Click **Open** on the **TickTick Sync** card and click **Sign In with TickTick**.

> **Note on image attachments:** TickTick / Dida365 Open API v1 does not currently provide an endpoint to download binary image attachments. Image-only tasks with an empty title are labeled `[Image]` in Fern while preserving their original notes without sync loops.

## Development
```bash
npm test      # run unit & integration tests
npm run pack  # build dist/plugin.zip and print SHA-256
```

## License
MIT
