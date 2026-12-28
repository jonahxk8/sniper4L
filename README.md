# Server Bot

## Local
1. Create an app at https://discord.com/developers/applications, add a bot, copy the token to `BOT_TOKEN`.
2. Enable the **Server Members**, **Presence**, and **Message Content** privileged intents in the Developer Portal (Bot tab). Message Content is required for the `,fg` prefix commands and FG message counting — if it is off, Discord will refuse the login. Slash commands (`/fg`, `/config`, etc.) work either way once the bot is online.
3. Invite it with `bot`, `applications.commands`, and the permissions described below.
4. Put your user ID in `OWNER_ID`.
5. `npm install && npm start`

## Railway
1. Add a volume mounted at `/data`.
2. Variables: `BOT_TOKEN`, `OWNER_ID`, `DATA_DIR=/data`.
3. Generate a domain so `/health` resolves.
4. Deploy, then run `/setup` in your server.

## Server Tags

Run `/tag config` as a whitelisted member (see Phase 4 below). The bot can detect members wearing this server's Guild Tag, grant a configured reward role, send adoption messages, and log adopt/drop events. The **announcement channel** (public adoption/thank-you messages) and the **log channel** (adopt/drop logs) are separate settings in `/config` > Server Tag, `/tag config`, and `/setup`; if no announcement channel is picked, announcements fall back to the log channel.

The bot cannot create or change a server's tag and cannot force anyone to wear one. Tag changes in Server Settings must be re-adopted by members. Owners need 3 Server Boosts in the Server Tags perk. Extra badge packs require additional boosts: Pet 3, Plant 3, Creepy Crawlies 2, and Flex 5. Legacy badge types remain visible for members who have them.

Use `/tag status [member]` to inspect identity state and `/tag sync` to reconcile the whole guild. Unknown or missing `primary_guild` data is not treated as a removed tag.

## Rep roles and voice Top 10

Each guild has independent settings. Run `/rep setup` to create the `Vanity VC`, Server Tag `Rep`, and `Top 10 VC` roles. `/rep config` controls the vanity-status reward, Rep role grants, daily and weekly awards, and the abuse threshold/window. Set `vanity_code` and enable `vanity_vc` to award the Vanity VC role to members whose Custom Status contains `/<code>`. `/rep role vanity-vc`, `/rep role rep`, and `/rep role top10` customize the roles' names, colors, hoist, and mentionability.

Vanity-status and Server Tag rewards are separate: each adoption sends its own thank-you embed (below), using the configured vanity channel, or the Server Tag announcement channel (then log channel) as a fallback. Tag wearers receive the Rep role when they adopt this server's tag. On a confirmed drop, bot-granted Rep/reward/milestone roles are removed **instantly** (see Repping system below); only FG roles get a grace period. The bot tracks which roles it granted and will not remove a role that was already held manually. Disabling vanity rewards immediately removes tracked bot-granted Vanity VC roles.

Daily Top 10 ranks connected voice time during the previous Pacific calendar day. Weekly Top 10 ranks the previous Monday-Sunday period. Bots are excluded; AFK channel time counts (per server policy); daily and weekly winners share one role, so its membership can be the union of both lists. The role is explicitly allowed to join voice channels and moderate mute/deafen/move actions, including channels with server-wide locked access. User-specific channel denies may still override the role.

The voice abuse guard watches audit-log actions by Top 10 and Vanity VC reward holders. When a user reaches the configured action threshold in the rolling window, the bot removes the implicated reward roles if it granted them and attempts to restore audited mute/deafen changes. Manually assigned roles are preserved. Discord does not let the bot undo a disconnect or restore a user's previous voice connection.

## Rep thank-yous and perks

Tag wearers and vanity-status reppers get **separate** thank-yous. When a member adopts the server tag (confirmed transition only — unknown tag data never triggers it), the bot posts the tag-wearer embed ("Thanks for wearing the tag, …", tag text and badge shown) in the **announcement channel** (falling back to the log channel), bleed-boost style: thanks by display name, one short line, then **Tag wearer perks** — exactly what they earned, computed live from config and tier, never hardcoded. Perks listed only when actually enabled: the Rep role (and any tag reward role), FG role creation with `,fg create`, share slots at their tier, hoist/icon/mentionable unlocks their tier and admin settings allow, next milestone progress, and the streak leaderboard note. **Tier-ups** (Bronze/Silver/Gold/Diamond) and **milestones** (7/30/90 days, combined into one message when both land together) are tag-side embeds in the same style. Vanity-status rep gets its own distinct embed ("Thanks for repping, …", voice-perm perks) routed to the vanity channel (then announcement, then log). A member qualifying for both at once receives both embeds.

Each kind has independent settings — on/off, DM copy, show-perks, cooldown, custom message template, and preview. Defaults (both kinds): announcements **on**, DM copy **off** (the announcement is the main surface), perks list **on**, **24h cooldown** per member per kind so drop/re-adopt farming cannot spam thank-yous; cooldowns dedupe only within their own kind. Tag controls live in `/config` > Server Tag (Tag Thank-You / DM / Show Perks / Cooldown / Message / Preview); vanity controls live in `/config` > Voice Rewards (Vanity Thank-You / DM / Show Perks / Cooldown / Message / Preview). Each **Preview** button renders that kind's exact embed with your live perks. Custom messages (placeholders `{user.mention}` `{user.name}` `{tag}` `{badge}` `{server}`) replace the short line; the perks list still appends. Existing guilds keep their previous shared settings for both kinds until one is changed independently. Everything is recorded in the bot logs (`/logs`).

## Guard (two layers: antinuke baseline + protected roles)

The guard has two independent layers, ported/integrated from the guard repo (Wild). **Layer 1, antinuke baseline**, protects server settings. **Layer 2, protected roles**, protects specific roles from being handed out by the wrong people. Either works without the other: protected roles do not need `/guard setup`, and `/guard disable` only disables the antinuke layer.

### Layer 1: antinuke baseline

Run `/guard setup` separately in every server (server owner, configured `OWNER_ID`, or staff admin only), or use `/config` → Guard. Setup saves a baseline of: server settings (name, icon, vanity URL, description, banner/splash, AFK/system/rules/updates channels, verification level, content filter, notification default, locale), channels/categories (names, topics, positions, permission overwrites), roles (name, color, hoist, mentionable, permissions, position, icon/emoji, saved members), emojis, stickers, and webhooks.

Only the **server owner**, the configured `OWNER_ID`, **staff admins**, and allowlisted users (`/guard whitelist add user`, or `/config` → Guard) may change guarded settings; their accepted edits update the baseline. Everyone else's guarded changes are reverted. If the bot cannot verify who made a change after audit-log retries, it **reverts the change automatically** and DMs `OWNER_ID`. The bot never reverts its own actions (rep/personal role grants, icon cycler, guard restores) and never fights the server owner. Reverts are deduped/cooled down so they cannot loop.

Limits, honestly: deleted message history cannot be recovered; recreated channels/roles/emojis/stickers get new IDs; managed/integration roles cannot be recreated; a deleted webhook's original token/URL cannot be restored (the owner is alerted with the webhook name/channel); webhook and role avatars/icons are restored only where Discord accepts the saved image. Member moderation (bans, kicks, timeouts) and message deletions are **not** reverted by this layer — manual role assignments are layer 2's job. Needs View Audit Log, Manage Server, Manage Channels, Manage Roles, Manage Expressions, and Manage Webhooks. Disable and set up again (or Refresh baseline in `/config`) to intentionally capture a new baseline.

### Layer 2: protected roles + blacklist

- `/protect @role` (whitelisted) toggles protection for a role. The prefix form is **`,guard @role`** — not `,protect`, because **Greed owns `,protect`** (and `,setup`); this bot never parses those names, so both bots can run side by side. Administrator roles can never be protected. FG roles are **not** auto-protected (unlike Wild); protect an FG role manually if you want it guarded, and then its FG owner / authorised sharers may assign it silently.
- When a protected role is added to a member, the bot checks the audit log for who assigned it:
  - **Server owner / `OWNER_ID` / staff admin / FG owner or authorised sharer (their FG role):** silent, role stays.
  - **Whitelisted assigner** (allowlist / trusted role): role stays, logged as "Authorized role assignment", no DM.
  - **Anyone else:** role removed immediately, assigner DMed a minimal explanation, logged, offence counted. **3+ offences = repeat offender**, flagged in the log and `/guard status`.
  - **Unverifiable assigner** (no audit entry, ambiguous matches, unreadable audit log, or another bot's grant with no requester in the reason): **fail closed** — role removed, log says plainly why. A giver who left the server is reverted and named in the log, but never DMed and never counted. Bulk role updates only act on the roles that were **added**.
  - The bot's own grants (rep/FG/vanity/top10/milestone/tag systems) are never reverted.
- `/blacklist add|remove|list` (whitelisted; prefix `,blacklist …`) blocks a member from a protected role: if they are given it, it is removed instantly **whoever gave it** — whitelisted assigners and even this bot included. The only exceptions are server-owner / `OWNER_ID` / staff-admin grants, which are never reverted; unverifiable grants are removed. The role must already be protected ("Protect that role first with /protect @role"). Unprotecting a role keeps its blacklist entries dormant; they apply again if the role is re-protected. The list pages 10 per page with Prev/Next (5-minute expiry, invoker-only, permission re-checked on press).
- `/guard status` and `/config` → Guard show protected roles, blacklist count, repeat offenders (3+), staff admin roles, and hierarchy warnings (protected/FG roles at or above the bot's highest role, missing Manage Roles / View Audit Log). Status works without an antinuke baseline.
- **Panic** suspends the allowlist, trusted bots/roles, **staff admins**, and FG owner/sharer bypass on both layers: panic = server owner / `OWNER_ID` / bot only. **Dry run** covers both layers: it logs what would have been removed/reverted and changes nothing (no removal, DM, or offence).
- Limits, honestly: the bot can only remove roles below its own highest role with Manage Roles; without View Audit Log every protected grant is unverifiable and removed. Audit-log lag is handled by retries (below), but a grant removed by hand before the bot checks produces no DM/offence, and grants made while the bot was down are only swept for the last 10 minutes on startup.

### Who is an admin: staff admin roles

Pick **staff admin roles** in `/config` → Guard (multi-role picker). Holders bypass both guard layers and have **full bot admin like the owner** (the owner gate includes staff admins; `/backup` stays `OWNER_ID`-only). The existing allowlist and trusted roles remain the whitelist. **Discord Administrator / Manage Server alone still grants nothing.** Staff admins are suspended during panic (above). No staff role ID is baked into the bot — it is per-server config.

### Bleed/Greed coexistence

When another bot is the audit executor, the human requester is parsed from the audit reason: Bleed `added role by <user>` / `added role(s) by <user>` and its antinuke formats, Greed `Role update by <name> (<id>)`, and Wild FG `FG role created/added by <id> for <target>` (`FG role accepted by …` never parses as a giver). IDs are authoritative; usernames must match exactly one member. **Trusted bots** (`/guard trusted add`) are accepted as themselves — if Bleed/Greed are trusted, their grants stand (subject to the blacklist); if they are not trusted, their grants are attributed to the human in the reason. A reason naming a bot attributes to nobody — a bot is never DMed or counted as an offender — and a bot grant with no requester fails closed rather than guessing (no FG-owner fallback attribution).

### How audit logs are read (shared by both layers)

One reader (`src/auditLog.js`), ported from the guard repo and merged with this bot's antinuke attribution, keeping whichever behavior is stricter:

- **Event-first:** `GuildAuditLogEntryCreate` hands the guard the entry itself (executor, target, `$add`/`$remove` changes, reason). Live entries are also cached (2 minutes), so a fast gateway event beats slow REST audit-log visibility for the antinuke layer.
- **Corroboration (protected layer):** the entry is checked against `fetchAuditLogs` (50 entries): match by entry ID, else best fuzzy match — same target, overlapping added roles, timestamp within ±60 seconds — scored exact added-set first, then most overlap, then closest time. Two equally good matches naming different executors are **ambiguous: fall back to the entry's own executor, never guess** (a guessed executor can DM/punish the wrong person). A candidate executed by this bot is never corroboration. If the entry is missing from the first page (audit lag), it re-reads once after 500ms; if the read fails, the entry's own executor is used and the log says the audit log could not be read.
- **Antinuke actor resolution:** cache first, then REST pages per action type retrying at 0 / 0.8 / 2 / 4 / 8 seconds, matching action + target (or extra channel) in a tight [event −10s, now] window. A tied match naming different executors never guesses — it keeps retrying, then the actor is unverified and the change reverts (fail closed). Stale entries outside the window never match.
- **Rate limits:** a 429 from `fetchAuditLogs` backs off for Discord's retry-after (capped at 2s so a grant is not left standing) and retries the read; other fetch failures fail the read and callers fail closed.
- **Dedupe:** handled entry IDs are remembered (capped FIFO set), and grant processing is serialized per member, so the member-update and audit-entry triggers cannot double-process one grant. On startup, the last 10 minutes of role grants are swept (50/page, up to 3 pages) for grants made while the bot was down.

### Silent ignore + prefix hygiene

Unauthorized use of an admin command gets **no reply at all** (guard-repo behavior): slash commands briefly show "thinking" then the deferred reply is deleted; prefix commands stay silent and the command message is still deleted. This covers authorization failures on `/protect`, `/blacklist`, guard admin, `/config`, `/setup`, `/doctor`, `/logs`, `/icon`, rep admin, tag config/sync, `/roles`, `/backup`, and FG admin subcommands (base/add/list/cleanup/vc/board/repair/create-for-other), including panel buttons/modals. **Functional errors still reply** (bad input, not found, the bot missing a Discord permission), member commands you qualify for still work, and help is unchanged — it only shows what you can use, and a can't-use lookup still gets "You can't use that command." Silent attempts leave only a quiet DB log record, no log-channel post.

Prefix replies are public, so they clean up after themselves: error replies auto-delete after **10 seconds**, other public replies after **90 seconds**, interactive replies (buttons) stay until the buttons expire, and the invoking command message is deleted. Unknown `,commands` are silent and their message is **not** deleted — it may belong to another bot (Greed's `,protect` / `,setup`).

### Webhook logs

Guard alerts (and every other log-channel post, since they share one pipeline) go through a webhook in the log channel named **`<bot name> Logs`** (e.g. `rnk Logs`), Bleed-style, instead of posting as the bot. The bot creates it when it has **Manage Webhooks** and caches the webhook ID/token per guild in the database — never in guild settings, so config exports cannot carry the token, and the token is never logged. Without the permission, or if the webhook was deleted or a send fails, delivery falls back to a normal bot message and the webhook is recreated on a later post; a log is never lost because the webhook failed. `/doctor` reports the webhook state.

## Multi-server support

Application commands are registered globally. Tag settings, Rep settings, Guard snapshots/allowlists, and voice sessions are keyed by guild ID, so each server is configured independently. Install the same bot in each server and run that server's setup commands there.

## Notes
- Mount `/data` on Railway or another persistent volume. SQLite, icons, and backups are stored there.
- SQLite runs through a WebAssembly build, so Railway install does not require Python or a native compiler.
- A bot cannot set/change Server Tags or make members wear them. Vanity Guard can restore a saved vanity URL when supported by Discord's API and the bot's permissions.
- Required gateway intents: Guilds, Server Members, Guild Voice States, Guild Moderation, Guild Presences, Guild Messages, Message Content, Guild Expressions, and Guild Webhooks. Server Members, Guild Presences, and Message Content are privileged and must be enabled in the Developer Portal before deploying, or Discord refuses the login.
- Required permissions depend on enabled features: Manage Server, Manage Roles, Manage Channels, View Audit Log, Manage Expressions, Manage Webhooks, and Mute/Deafen/Move Members for voice rewards and abuse rollback.

## Simple setup

Run **`/setup`** first (pick a log channel, tap Done), then **`/config`** and pick a category — Server Tag, FG Roles, Voice Rewards, Guard, Icon Cycler, Logs. `/doctor` checks permissions, hierarchy, audit-log access, storage, and config, and tells you exactly what to fix. Each panel shows the current state with buttons/selects/modals and a Back button; only the whitelisted member who opened it can use it, and permission is re-checked on every press. The older slash commands (`/tag config`, `/rep setup|config|role`, `/guard ...`) keep working exactly as before.

## FG roles (`,fg` / `/fg`)

FG roles are Bleed booster-role style personal roles, ported from the guard repo. **Eligibility:** you must be repping the server tag **or** have earned a VC perm role (Top 10 VC / Vanity VC granted by the bot — manual assignment does not count; toggle in `/config` → FG Roles, default on). Members who are neither cannot create, accept a share, or be authorised to share. Whitelisted members can override with `/fg create @member` and `/fg add @role @member`. Losing both qualifications starts the FG grace (default **3 hours**, warning DM sent immediately); re-qualifying cancels it. Rep/reward/milestone/vanity roles revoke instantly with no grace. There is no `,rr`/`/rr` anymore — existing personal rep roles and their holders migrated into FG roles automatically.

One **owned** FG role per member; you may hold several shared ones. Your **main** FG role is the crew your activity counts toward (first role auto-mains; accepting a share offers a switch; `/fg main <name>` / `,main <name>` switches later — points never move).

- `,fg view` / `/fg view` — view your FG role (bare `,fg` opens FG help)
- `,fg create [name]` / `/fg create` — create it (color from your profile picture)
- `/fg base @role` (whitelisted) — FG roles sit just under the base role
- `,fg color <hex> [hex]` — one color solid, two gradient; also `random`, `holographic`, `dominant`. Gradients/holographic need the Enhanced Role Styles perk (3 boosts); without it the role goes solid in the first color and the bot says so
- `,fg rename <name>`, `,fg icon <emoji|image url|clear>`, `,fg hoist on|off`, `,fg mentionable on|off`
- `,fg share <name>` — offer embed that pings them with **Approve/Decline** (5 minutes; eligibility re-checked at click)
- `,fg kick <name>`, `,fg drop`, `,fg members`, `,fg remove` (Yes/No confirm), `,fg reset`
- `,fg auth add|remove|list <name>` — authorised sharers, max 5, owner can't be removed; an FG owner can only share their own role
- `/fg add @role @member`, `/fg list`, `/fg cleanup` (whitelisted)

Prefix commands need the Message Content intent. Slash `/fg` commands do not.

## FG leaderboard, board, voice channels

- `/fg top [1d|7d|14d|30d]` / `,fg top` — Bleed-style crew leaderboard with page buttons (daily/weekly/monthly are aliases for 1d/7d/30d). Pages are rolling last-N calendar days in the configured timezone (default Pacific, `/config` → FG Roles). Score: 1 pt per message, 2 pts per VC minute. `/tag leaderboard` has the same 1d/7d/14d/30d pages for rep streaks.
- `/fg me [@user]` — activity card with 1d/7d/14d/30d pages and all-time rank in crew.
- `/fg board setup [#channel] [page]` / `off` / `emotes` (whitelisted) — public board message refreshing every 30s, editing only when content changed, backing off on rate limits, reposting if deleted, clean-disabling if the channel is gone. Custom rank emotes via modal.
- `/fg vc setup [#category]` / `rotate` / `off` (whitelisted) — weekly voice channels for the top 7 crews by last-7-days score: everyone can see, only holders + admins can join.

**Counting policy:** everything human counts — spam messages, AFK channel time, muted/deafened/solo voice. Only bots and duplicate gateway events are excluded. Message **counts only** are stored, never content. Deleted messages decrement if they were counted (within 30 days); edits never recount.

## Tracking design

One tracking layer for text, voice, and repping:

- **Append-only event log** (`fg_activity`, `tag_events`) with idempotency keys (message ID, voice-session segment, tag transition) + **materialized daily aggregates** (`fg_daily`, guild-timezone day keys) written in the same transaction. Leaderboards read aggregates + provisional open-voice time, so 1d/7d/14d/30d pages stay fast.
- **Voice** reuses the existing session tracker: durable sessions with 60s heartbeat, restart reconciliation against actual voice states (closed at last heartbeat — no phantom time, no double-count), channel moves split intervals, stream/video seconds tracked separately. Top 10 VC reads the same sessions (AFK included).
- **Repping:** confirmed transitions only — unknown/null tag data never breaks a streak. Adoption/drop events are logged append-only and backfilled from existing state without resetting anyone; streaks can be recomputed from the log. A fast sweep re-checks known reppers every ~90 seconds and the 15-minute reconciliation sweep self-heals missed events.
- **Health/repair:** `/doctor` checks stale open sessions, aggregate drift, and tag-log drift. `/fg repair confirm:true` (whitelisted) rebuilds daily aggregates from the event log. Raw events compact after 400 days; daily aggregates are permanent (dedupe keys live on raw rows, bounding dedupe memory).

Limits, honestly: voice time is accurate to the heartbeat (~1 minute) across restarts; a session crossing midnight is split at timezone midnights when credited; message counting needs the Message Content intent; activity only counts from when tracking started.

## Guard granularity: presets, sub-toggles, exemptions

`/config` → Guard decides exactly what is guarded so the guard isn't a bother:

- **Presets (one tap):** Light (server name/vanity/dangerous roles + deletes only), Standard (everything except emoji/sticker/webhook edits and minor server settings), Strict (everything — the original default). The panel shows the current preset or Custom. Existing servers keep their exact current behavior on upgrade (they read as Strict/Custom, never silently weakened).
- **Sub-toggles per module:** channels (create/delete/edit/permission overwrites), roles (create/delete/edit/dangerous grants), server settings (name/icon/vanity/banner/description/other), emojis, stickers, webhooks (create/delete/edit). Partial edits revert only the guarded part.
- **Exemptions:** ignored channels, ignored categories (e.g. ignore your **ticket category** so ticket channel creates/edits are never reverted), ignored roles, and trusted roles (anyone with the role counts as allowlisted; panic still suspends them). Pickers + counts + View lists in the panel.
- Unguarded actions are never reverted and never DM anyone; optionally they leave a quiet DB-only log entry (toggle, default off). Guarded behavior is unchanged: owner/allowlist/trusted pass, everyone else and unverified actors revert.
- Backups export/import carry preset/sub-toggles/exemptions (IDs that don't exist in the target server are dropped; the baseline is never exported/imported). `/doctor` reports preset, exemption counts, and stale IDs. `/guard status` shows the full scope.

## Embed style

All embeds follow the guard/FG repo style: no color/accent bar, no author, no footer, no timestamp, plain title, one field per item; small replies are description-only. Activity boards are the one exception (author/thumbnail/window footer + rank badges are the Bleed look). Config panels keep the Antinuke layout.

## Voice roles are separate

`Top 10 VC` and `Vanity VC` are two separate roles with separate permissions (Top 10: view/connect/mute/deafen/move; Vanity VC: mute/deafen), created separately by `/rep setup` or `/config` → Voice Rewards → Create/repair roles. Existing role IDs and settings are preserved.

## Server icon cycler

Whitelisted members save images/GIFs and the bot cycles them as the server icon:

- `/icon add` with an attachment or https URL (PNG/JPG/GIF/WebP, 8MB max, 50 icons max)
- `/icon list`, `/icon remove <id>`, `/icon clear`
- `/icon interval <minutes>` — hard minimum **5 minutes**
- `/icon start`, `/icon stop`, `/icon next`, `/icon status` (also in `/config` → Icon Cycler)

Files are stored byte-for-byte under `DATA_DIR/icons/` — never re-encoded — so animated and transparent GIFs stay animated and transparent. The schedule (next run time) is stored in the database and survives restarts; Discord rate limits/errors back off instead of crash-looping. Animated server icons need a level-1 boosted server; without it Discord may reject GIF icons. The guard baseline follows the cycler, so the guard never reverts the bot's own icon changes.


## Phase 2: setup, doctor, backups, help
- `/setup` — one wizard: log channel, toggles for Tag / FG / Voice / Guard / Icon, Done. Guard baseline is only saved after an explicit confirm. Safe to re-run.
- `/doctor` — whitelisted health check (also a button in `/config`): missing permissions by name, role hierarchy, audit-log access actually tested, DB/`DATA_DIR` persistence, config completeness, icon files, guard baseline. Message Content intent cannot be detected directly — if `,fg` replies, it is on.
- `/backup create|list|restore|export|import` — `OWNER_ID`-only (staff admins do not get backup access). Config export/import carries protected roles, blacklist entries, and staff admin roles (IDs missing in the target server are dropped); guard offences, the log-webhook token, and the antinuke baseline are never in a config export. Full database backups include every table, offences and webhook cache included. Daily scheduled backups under `DATA_DIR/backups` (keeps 10) with DB + icons + config; restore takes a pre-restore snapshot first and asks to confirm. Export is a JSON file with no secrets; import validates it, confirms, and only keeps role/channel IDs that exist in the target server, so setups clone cleanly.
- `/help` and `,help` — guard-style paged help (see Phase 4). You only ever see commands you can actually use.
- User arguments everywhere accept @mention, user ID, username, display name, or server nickname (case-insensitive); ambiguous names get a pick-list instead of a guess. People are shown as **Display Name** (@username), never a raw ID alone.

## Guard: trusted bots, dry run, panic, bleed alerts
Guard DMs and log messages use the guard-repo embed style (plain title, no color/footer/timestamp) naming the server, actor, target, and exactly what the bot did, plus how to allowlist if it was legit. Bursts are deduped/aggregated into one embed instead of a DM per channel.
- **Trusted bots** (`/guard trusted add <bot>`, or `/config` → Guard; server owner / `OWNER_ID` / staff admin only): ticket bots and similar apps whose channel/role changes are accepted and update the baseline instead of being reverted, and whose protected-role grants are accepted as themselves (subject to the blacklist).
- **Dry run** (`/guard dry-run`, server owner / `OWNER_ID` / staff admin only): logs what *would* have been reverted/removed on both guard layers, changes nothing, baseline untouched, nobody DMed, no offence counted.
- **Panic** (`/guard panic`, `/guard panic-off`; server owner / `OWNER_ID` / staff admin only): snapshots current state, restores the baseline now, and for 60 minutes only the server owner + configured `OWNER_ID` may change guarded settings or assign protected roles (allowlist, trusted bots/roles, staff admins, and FG owner/sharer bypass are all suspended). Reversible with panic-off.
- Unverified actors: see "How audit logs are read" above; if still unverified, the change is reverted/removed and the alert says plainly why nobody could be established.

## Logs — everything is logged
Every subsystem logs through one central logger: guard detections/reverts/dry-run, allowlist/trusted-bot changes, config changes (who changed what), setup/doctor/backup/restore/import/export, tag adopt/drop/sync, FG role create/edit/share/accept/kick/drop/remove/expire/cleanup, board/VC rotation, tracking repair, milestone/tier grants, voice Top 10/Vanity grants/removals/abuse suspensions, icon add/remove/cycle/pause/errors, admin command usage (toggleable), errors with error IDs, startup/shutdown/reconnect, and permission failures.
- **Audit trail:** every event is stored in the `bot_logs` DB table (guild, category, action, actor, target, details, timestamp) even if no log channel is set or a channel send fails. View it with `/logs view [category] [page]` (whitelisted, paginated, category filter).
- **Log channel:** `/config` → Logs (Antinuke-style panel): pick the channel, toggle categories — guard, roles, icon, milestones, backup, doctor, tag, config, setup, voice, errors, system, commands — all on by default. Toggles control channel posting; the DB audit trail keeps everything. Bursts dedupe/aggregate; transient send failures retry.
- Actors/targets show as **Display Name** (@username); server name is bold; the action taken is stated plainly. Secrets, tokens, message content, and DMs are never logged (secret-looking values are redacted). DB logs prune after a configurable retention (default 90 days) in the cleanup sweep. `/doctor` and `/config` surface it when no log channel is set.

## Streaks, tiers, milestones
Tag wearing time is tracked (current streak + total days). `/tag leaderboard` shows rep streaks with 1d/7d/14d/30d pages. Milestone roles at 7/30/90 days (auto-created or admin-assigned, `/config` → Rep toggles). Rep tiers by streak — Bronze (0d), Silver (7d), Gold (30d), Diamond (90d) — gate FG role hoist/icon/holder slots; existing FG role owners are grandfathered and keep every perk they had. Dropping the tag sends one revoke DM (toggle in `/config` → Server Tag): Rep role removed instantly, FG role drops after its grace unless re-added.
FG role anti-abuse: staff-impersonating names blocked (plus a configurable blocklist), mentionable off by default, cooldowns on rename/color/share edits. Orphan cleanup runs on a schedule and on member-leave: FG roles of members who left or whose retention expired, stale shares, and deleted-role rows are cleaned — only roles the bot created/tracks are ever deleted.

## Removed: user token
`/token` and all user-token storage were removed. Any legacy `token.txt` is deleted on boot and token tables are dropped; other data is untouched. The bot only ever uses its own bot token.

## CI
`.github/workflows/ci.yml` runs `npm ci`, lint, and tests on push/PR (takes effect once pushed). Direct dependencies are pinned exactly; `dotenv` is on v18.

## Phase 4: guard-style help and whitelist gating

**Whitelist definition:** the server owner, the configured `OWNER_ID`, **staff admin role holders** (`/config` → Guard → Staff Admin Roles; full bot admin like the owner, except `/backup`), users on the guard allowlist (`/guard whitelist add <user>` — @mention, username, display name, nickname, or user ID all work), and members holding a guard trusted role (`/config` → Guard → Exemptions → Trusted Roles). That is the whole list. **Discord Administrator / Manage Server alone grants nothing** — a non-whitelisted admin sees and can use exactly what a plain member can. The server owner and `OWNER_ID` always have full access, so nobody can lock the owner out.

**Help (`/help`, `,help`)** works exactly like the guard repo: paged colorless embeds, one field per command, plain text, no emojis, **Prev / Next / Back** buttons. The main page lists the categories you can use with per-user command counts; category pages hold 7 commands (`Help - FG (1/3)`); a single command page has **Syntax / What it does / Example**. Help only ever shows commands you can actually use right now, computed live (owner, whitelist, FG owner/holder/authed sharer, tag wearer, VC-perm earner). `/help` shows slash syntax, `,help` shows prefix syntax — commands with no prefix form (everything except `,fg`, `,help`, `,main`, `,roles`, `,guard`, `,blacklist`) appear only in slash help. Help has Guard and Blacklist categories: `/protect` (`,guard`), `/blacklist …`, and `/guard status` are whitelisted; guard admin (`/guard setup|disable|dry-run|panic|whitelist|trusted`) is owner/staff-admin. `/help <category>`, `/help <category> <command>` (e.g. `/help fg create`), and the `,help` equivalents work; asking for a command you can't use (or an unknown one) gets a short "You can't use that command." and never reveals syntax. Bare `,fg` (and bare `,fg auth` / `,fg vc` / `,fg board`) opens help instead of a usage wall. A member with no FG role sees the FG category with a note on how to get one (wear the tag, earn VC perms, or ask the owner/a whitelisted member). Buttons only work for whoever opened the menu, capability is re-checked on every press, and they disable after 5 minutes. The invoking `,help` message is deleted, like guard.

**Execution gating matches help** (one shared capability computation in `src/capabilities.js`):

- **Whitelisted:** `/config`, `/setup`, `/doctor`, `/logs`, `/roles deleted|restore`, `/icon …`, `/rep …`, `/tag config|sync`, `/guard status`, `/protect`, `/blacklist …`, FG admin (`/fg base|add|list|cleanup|vc|board|repair`, creating an FG role for someone else), and every config/setup/tag/logs panel button, select, and modal (re-checked per press/submit).
- **Server owner, `OWNER_ID`, or staff admin only** (stricter, preserved from before): `/guard setup|disable|dry-run|panic|panic-off`, `/guard whitelist …`, `/guard trusted …`, guard settings in `/config`, and the `/setup` guard-baseline confirm. These used to be `OWNER_ID`-only; the server owner is now included so a server owner is never locked out of their own guard. Whitelist management is owner-only — whitelisted members cannot whitelist others.
- **`OWNER_ID` only** (unchanged): `/backup …`, because backups contain the whole bot database for every guild.
- **Members keep what they qualified for:** FG create/claim for tag wearers and VC-perm earners, FG owner/holder/authed-sharer commands as before, `/fg top|me`, `/tag status|leaderboard`, and `/help` for everyone. Only admin surfaces tightened: Manage Server / Administrator no longer opens them.

## Phase 7: instant repping + deleted-role cache

**Repping system (bleed/greed-style).** The moment a **confirmed** tag drop is detected (guildMemberUpdate / userUpdate events, throttled presence backstop, ~90-second fast sweep of known reppers, 15-minute full sweep), bot-granted **Rep, tag reward, and milestone roles are removed instantly**. A confirmed vanity-status removal (online presence whose custom status no longer contains `/<code>`) removes **Vanity VC instantly** the same way. Unknown/null tag data **never** revokes — missing `primary_guild` is not a drop, and ambiguous event data is re-checked before anything is removed. (Vanity offline handling changed in Phase 8 below.) Manually assigned roles the bot did not grant are never removed. Re-repping re-grants everything; thank-you cooldowns prevent announcement spam. Every revocation/restore is logged, and a revoke DM is sent by default (toggle in `/config` → Server Tag).

**FG grace (the exception).** FG roles do **not** drop instantly: losing both qualifications (tag + earned VC perms) starts a **3-hour grace** (configurable 0–168h in `/config` → Server Tag → FG Grace; 0 = instant). The owner and affected holders immediately get a bleed-style **warning DM** with the exact deadline (relative + absolute Discord timestamps). Re-repping or re-qualifying via VC perms within grace cancels the drop and sends a short "your FG role is safe" DM. At expiry the role is stripped from owner and holders, a dropped DM explains how to get it back, and the FG config + share/auth lists are **retained 30 days** so re-repping restores the role exactly as it was (holders only return if they still qualify). After retention the role object is deleted through the deleted-role cache. Holders who stop repping get the same grace/warning for their shared access; VC-qualified members keep FG access throughout. Existing guilds migrate to instant Rep revocation on deploy — any pending old 3-hour Rep grace becomes due immediately, while FG grace stays 3 hours. `/doctor` reports presence-intent state, fast-sweep health, and drift (members holding rep roles while confirmed not repping).

**Deleted-role cache.** Every role deletion is snapshotted to the database: name, color/gradient/holographic style, hoist, mentionable, icon (bytes or emoji), permissions, position, member list, FG ownership/share/auth metadata, configured-role mappings (Rep/Vanity/Top 10/tag reward/FG base/milestones), deleted-by from the audit log when available, and timestamp. Retention defaults to **90 days**, cap **200 per guild** (both in `/config` → Server Tag). Whitelisted members bring roles back with **`/roles deleted [page]`** and **`/roles restore <cache-id|exact-name>`** (also `,roles …`): the role is recreated with saved settings/position (clamped below the bot), saved members still in the server are reassigned, FG ownership/shares/auth and configured mappings are re-linked, and partial failures (members left, icon/gradient needs boosts) are reported honestly. If the guard auto-reverts a role deletion, the cache entry is marked restored-by-guard and cannot be restored again. Roles intentionally deleted via bot commands (e.g. `,fg remove`) are cached but **never auto-restored** — explicit restore still works. FG roles deleted by grace/retention cleanup go through the cache, and re-repping **auto-restores** them from cache (name/color/icon/shares) instead of starting blank (toggle in config, default on). Full database backups include the cache including icon bytes; config exports include cache metadata without icon bytes. `/doctor` shows cache size/health.

## Phase 8: vanity offline removal + pic/link perms

**Vanity role comes off when you go offline.** Going offline/invisible hides your custom status, so you are not repping the vanity: bot-granted **Vanity VC is removed after a 25-second anti-flap debounce** (configurable 0–300s, toggle + debounce in `/config` → Voice Rewards → Remove Vanity When Offline, default **on**). Coming back online within the debounce cancels everything — no role churn, no DM, no log spam. Coming back online with the vanity still in your status re-grants Vanity VC instantly (thank-you cooldown still prevents announcement spam); coming back without it leaves it removed. The ~90-second sweep and a boot sweep reconcile missed events, including members who were offline when the bot restarted. Manually assigned Vanity VC roles are never removed. Going offline **never touches tag Rep or FG roles** (the tag is account-level). Turning the toggle off restores the old behavior (offline keeps the role; only a confirmed online status removal revokes). `/doctor` reports offline members still holding Vanity VC.

**Pic/link perms.** The **Rep** (tag) role and the **Vanity VC** role both get **Attach Files + Embed Links** (pic + link perms), default **on** per role (`/config` → Server Tag → Rep Pic/Link Perms; `/config` → Voice Rewards → Vanity Pic/Link Perms). Existing roles are updated additively on boot, on config change, and on the fast sweep — other permissions admins set are never stripped, and turning a toggle off stops adding but removes nothing. New roles are created with them. If a role sits above the bot or Manage Roles is missing, the bot logs the exact fix once (no crash/loop) and `/doctor` shows a Pic/link perms check. Thank-you perk lists mention pic/link perms when enabled, and deleted-role cache restore preserves them.

## Phase 9: minimal combined revoke DMs

Every revocation/warning DM is now **one small embed**: title, one short line, a compact **Perks lost** bullet list (computed live from what the member actually had — Rep role + pic/link perms, reward/milestone roles, FG role, share slots, streak, vanity voice perms), and one line on how to get it back. No Server/Rep role/Tag field stack, no empty fields, no footer. Instant losses and the **FG 3-hour warning ride in the same DM** (the FG line carries the exact deadline; if grace was already running or VC perms keep the FG role, the DM says that instead of omitting it). Holders still get their own FG warning; FG dropped/safe DMs get the same minimal treatment. (Phase 11: offline vanity removal sends no DM at all.) DMs are deduped with a rolling 5-minute idempotency claim per guild/user/kind, so a tag flap or event+sweep double-fire never sends the same DM twice. Logs stay detailed; only DMs shrank.

## Phase 10: config panel component-limit fix

Opening the Guard config panel failed with a generic "Something went wrong": the panel was **42 components** (Server Tag was 44), and Discord caps a message at **40 components total**, counting every nested component (container, text displays, separators, sections, rows, buttons, selects). Panels are now built compactly (title+description share one text display, no separator between rows), text is budgeted under Discord's **4000-character** TextDisplay cap, long allowlist/exemption name lists truncate with "+N more", and every button customId is unique. All config/setup/logs/help panels are validated against Discord's limits in tests with max-size data. Panel errors now log the panel name, Discord error code, structured validation errors, and stack, so a quoted error ID is diagnosable; the user-facing message stays clean.

## Phase 11: vanity DM cap + offline silence

**Max 1 vanity DM per member per 24 hours** (rolling window, per guild; `/config` → Voice Rewards → Vanity DM Cap, default 24h, 0 = no cap). All vanity DMs share the one cap — the online status-removal revoke DM and the vanity thank-you DM combined — persisted in the database so restarts don't reset it. Role changes and logs still happen every time; only the DM is suppressed, and suppression is logged DB-only. Tag/FG DMs are unaffected.

**Offline removal never DMs.** The bot distinguishes *taking the vanity off while online* from *being offline without the vanity* with an explicit presence state machine, re-checked at DM decision time (cached presence wins over a stale event; ambiguous/unknown presence defaults to silent):

- **Online** (online/idle/dnd) with the vanity absent from status, confirmed → they took it off: Vanity VC revoked instantly + DM (subject to the cap).
- **Offline/invisible/no cached presence** → status is unknowable: Vanity VC removed silently after the debounce, **no DM, cap untouched**. Coming back online with the vanity still in status restores it silently — no offline/online DM pair.
- **Offline → returns online without the vanity** → now confirmed they took it off: one DM (subject to the cap), FG qualification handled like an online removal.
- **Unknown presence** (unreadable activities/status) → never DM on uncertainty.

## Phase 12: protected roles, staff admins, silent ignore, webhook logs, shared audit reader

Ported from the guard repo (Wild) and integrated alongside the antinuke guard — see "Guard (two layers…)" above for the full behavior. In short: `/protect @role` (prefix `,guard @role`, since Greed owns `,protect`) guards who may assign a role, with a per-role `/blacklist`, repeat-offender tracking at 3+, Bleed/Greed audit-reason attribution, and fail-closed unverifiable grants; **staff admin roles** (`/config` → Guard) give full bot admin like the owner (backup stays `OWNER_ID`-only, Discord Administrator alone still grants nothing, panic suspends staff admins too); unauthorized admin-command use is **silently ignored** (slash defer+delete, prefix silent with the command message deleted) while functional errors still reply; prefix error replies auto-delete in 10s and other public replies in 90s; log-channel posts go through a **`<bot name> Logs`** webhook with bot-message fallback; and both guard layers share one **audit-log reader** (event-first, corroboration by ID else fuzzy ±60s, ambiguity never guesses, antinuke retry ladder 0/0.8/2/4/8s, 429 backoff, handled-entry dedupe, 10-minute startup sweep). Adaptations from Wild: FG roles are not auto-protected (protect them manually), the protected layer works without an antinuke baseline and survives `/guard disable`, dry-run and panic cover both layers, blacklisted members lose the role even from this bot/trusted bots (owner/staff exempt), and a bot grant with no requester in the reason fails closed instead of falling back to the FG owner. `/guard status`, the `/config` Guard panel, and `/doctor` surface protected roles, blacklist count, repeat offenders, staff roles, hierarchy warnings, and webhook state.

## Phase 13: JARVIS module

Just say the bot's name — `rnk weather in Los Angeles`, `rnk, what time is it`, bare `rnk` for the capability list — **no prefix needed** (`jarvis ...` works as a wake word too; only at message start, bots/webhooks never trigger, silent when off). `/jarvis` (slash) and `,jarvis <ask>` (prefix) also work — **everyone** can use it, no whitelist needed. Ask in plain words (`rnk who is Ada Lovelace`, `/jarvis ask weather in Los Angeles`) or use the dedicated subcommands (`todo-add/list/done/remove/clear`, `remind`, `reminders`, `persona`, `help`). Admins turn the whole module and the wake word on/off and pick the default greeting persona in `/config` → Jarvis (stored in guild settings under `jarvis`; defaults: module **on**, wake word **on**, persona **JARVIS**). When the module is off, slash/prefix reply with one minimal "Jarvis is off" embed and the wake word stays silent. Personal results (todo, reminders, persona, help) are ephemeral on slash; lookups are public; prefix replies follow the usual auto-delete hygiene. Rate limit: 12 asks/minute/member. Ask text is **never logged or stored** — the `jarvis` log category records the intent name only, DB-only. Todo/reminder text is stored per guild+member because the member saved it; persona is stored per user and follows them across servers. Reminders deliver by DM with a channel-ping fallback, are restart-safe (due rows in the DB, swept every 30s and at startup), and give up after 5 failed delivery attempts.

Capabilities are a clean-room, Discord-native reimplementation of the feature set of [GauravSingh9356/J.A.R.V.I.S](https://github.com/GauravSingh9356/J.A.R.V.I.S) — no code copied, no Python run, no new dependencies, and no API keys (Open-Meteo, Wikipedia REST, dictionaryapi.dev + Datamuse, public RSS, official-joke-api; responses cached with timeouts):

| Original feature | Here |
| --- | --- |
| Time | `rnk what time is it in London` — city aliases, IANA zones, geocode fallback; default `America/Los_Angeles` |
| Weather | `rnk weather in Los Angeles` — Open-Meteo geocode + forecast, °C/°F, high/low |
| Wikipedia | `rnk who is Ada Lovelace` — REST summary with search fallback |
| Dictionary + spell suggestion | `rnk define serendipity` — dictionaryapi.dev; on a miss, Datamuse suggests ("did you mean receive?") and defines the suggestion |
| News | `rnk news` / `rnk news about space` — BBC RSS top 5, Google News RSS for topics |
| Jokes | `rnk joke` — official-joke-api with a local fallback set |
| Todo / "remember" | `rnk remember to buy milk`, `todo list [page]`, `todo done/remove/clear [all]` — 10 per page, max 100 open |
| Reminders | `rnk remind me in 10m/2h/1d/1h30m to stretch` — DM + channel fallback, list/cancel |
| YouTube search | `rnk youtube lofi beats` — search-results link |
| Maps search | `rnk maps Eiffel Tower` / `directions to …` — Google Maps link |
| Open website | `rnk open example.com` — validated link (http/https only; `javascript:`/`data:`/`file:` and credential URLs rejected, bare domains get `https://`) |
| JARVIS/FRIDAY switch | `rnk switch to friday` / `/jarvis persona` — greeting only ("At your service, Sir." / "All yours, Boss."), saved per user |

Not carried over, on purpose: **music playback** (needs a voice/music stack this bot deliberately doesn't have — YouTube search links instead), **email** (no mailbox credentials in a community bot), **face recognition** and **OCR** (desktop camera/image pipelines; not appropriate or useful as chat commands), and **opening local apps/files** (the bot runs on a server, not your desktop — validated web links instead). Voice input/output is likewise out: Discord text in, minimal guard-style embeds out.
