# Server Bot

## Local
1. Create an app at https://discord.com/developers/applications, add a bot, copy the token to `BOT_TOKEN`.
2. Enable the **Server Members**, **Presence**, and **Message Content** privileged intents in the Developer Portal (Bot tab). Message Content is required for the `,rr` prefix commands — if it is off, Discord will refuse the login. Slash commands (`/rr`, `/config`, etc.) work either way once the bot is online.
3. Invite it with `bot`, `applications.commands`, and the permissions described below.
4. Put your user ID in `OWNER_ID`.
5. `npm install && npm start`

## Railway
1. Add a volume mounted at `/data`.
2. Variables: `BOT_TOKEN`, `OWNER_ID`, `DATA_DIR=/data`.
3. Generate a domain so `/health` resolves.
4. Deploy, then run `/setup` in your server.

## Server Tags

Run `/tag config` as a server administrator. The bot can detect members wearing this server's Guild Tag, grant a configured reward role, send adoption messages, and log adopt/drop events. The **announcement channel** (public adoption/thank-you messages) and the **log channel** (adopt/drop logs) are separate settings in `/config` > Server Tag, `/tag config`, and `/setup`; if no announcement channel is picked, announcements fall back to the log channel.

The bot cannot create or change a server's tag and cannot force anyone to wear one. Tag changes in Server Settings must be re-adopted by members. Owners need 3 Server Boosts in the Server Tags perk. Extra badge packs require additional boosts: Pet 3, Plant 3, Creepy Crawlies 2, and Flex 5. Legacy badge types remain visible for members who have them.

Use `/tag status [member]` to inspect identity state and `/tag sync` to reconcile the whole guild. Unknown or missing `primary_guild` data is not treated as a removed tag.

## Rep roles and voice Top 10

Each guild has independent settings. Run `/rep setup` to create the `Vanity VC`, Server Tag `Rep`, and `Top 10 VC` roles. `/rep config` controls the vanity-status reward, Rep role grants, daily and weekly awards, and the abuse threshold/window. Set `vanity_code` and enable `vanity_vc` to award the Vanity VC role to members whose Custom Status contains `/<code>`. `/rep role vanity-vc`, `/rep role rep`, and `/rep role top10` customize the roles' names, colors, hoist, and mentionability.

Vanity-status and Server Tag rewards are separate: each adoption sends its own thank-you message, using the configured vanity channel, or the Server Tag announcement channel (then log channel, then DM) as a fallback. Tag wearers receive the Rep role when they adopt this server's tag. On a confirmed drop, a bot-granted Rep role is kept for three hours; re-adoption cancels that expiry. The bot tracks which roles it granted and will not remove a role that was already held manually. Disabling vanity rewards immediately removes tracked bot-granted Vanity VC roles.

Daily Top 10 ranks connected voice time during the previous Pacific calendar day. Weekly Top 10 ranks the previous Monday-Sunday period. Bots and AFK channels are excluded; daily and weekly winners share one role, so its membership can be the union of both lists. The role is explicitly allowed to join voice channels and moderate mute/deafen/move actions, including channels with server-wide locked access. User-specific channel denies may still override the role.

The voice abuse guard watches audit-log actions by Top 10 and Vanity VC reward holders. When a user reaches the configured action threshold in the rolling window, the bot removes the implicated reward roles if it granted them and attempts to restore audited mute/deafen changes. Manually assigned roles are preserved. Discord does not let the bot undo a disconnect or restore a user's previous voice connection.

## Guard (audit-log protection)

Run `/guard setup` separately in every server (configured `OWNER_ID` only), or use `/config` → Guard. Setup saves a baseline of: server settings (name, icon, vanity URL, description, banner/splash, AFK/system/rules/updates channels, verification level, content filter, notification default, locale), channels/categories (names, topics, positions, permission overwrites), roles (name, color, hoist, mentionable, permissions, position, icon/emoji, saved members), emojis, stickers, and webhooks.

Only the **server owner**, the configured `OWNER_ID`, and allowlisted users (`/guard whitelist add user`, or `/config` → Guard) may change guarded settings; their accepted edits update the baseline. Everyone else's guarded changes are reverted. If the bot cannot verify who made a change after audit-log retries, it **reverts the change automatically** and DMs `OWNER_ID`. The bot never reverts its own actions (rep/personal role grants, icon cycler, guard restores) and never fights the server owner. Reverts are deduped/cooled down so they cannot loop.

Limits, honestly: deleted message history cannot be recovered; recreated channels/roles/emojis/stickers get new IDs; managed/integration roles cannot be recreated; a deleted webhook's original token/URL cannot be restored (the owner is alerted with the webhook name/channel); webhook and role avatars/icons are restored only where Discord accepts the saved image. Member moderation (bans, kicks, timeouts, manual role assignments) and message deletions are **not** reverted. Needs View Audit Log, Manage Server, Manage Channels, Manage Roles, Manage Expressions, and Manage Webhooks. Disable and set up again (or Refresh baseline in `/config`) to intentionally capture a new baseline.

## Multi-server support

Application commands are registered globally. Tag settings, Rep settings, Guard snapshots/allowlists, and voice sessions are keyed by guild ID, so each server is configured independently. Install the same bot in each server and run that server's setup commands there.

## Notes
- Mount `/data` on Railway or another persistent volume. SQLite, icons, and backups are stored there.
- SQLite runs through a WebAssembly build, so Railway install does not require Python or a native compiler.
- A bot cannot set/change Server Tags or make members wear them. Vanity Guard can restore a saved vanity URL when supported by Discord's API and the bot's permissions.
- Required gateway intents: Guilds, Server Members, Guild Voice States, Guild Moderation, Guild Presences, Guild Messages, Message Content, Guild Expressions, and Guild Webhooks. Server Members, Guild Presences, and Message Content are privileged and must be enabled in the Developer Portal before deploying, or Discord refuses the login.
- Required permissions depend on enabled features: Manage Server, Manage Roles, Manage Channels, View Audit Log, Manage Expressions, Manage Webhooks, and Mute/Deafen/Move Members for voice rewards and abuse rollback.

## Simple setup

Run **`/setup`** first (pick a log channel, tap Done), then **`/config`** and pick a category — Server Tag, Rep / Personal Roles, Voice Rewards, Guard, Icon Cycler, Logs. `/doctor` checks permissions, hierarchy, audit-log access, storage, and config, and tells you exactly what to fix. Each panel shows the current state with buttons/selects/modals and a Back button; only the admin who opened it can use it. The older slash commands (`/tag config`, `/rep setup|config|role`, `/guard ...`) keep working exactly as before.

## Personal rep roles (`,rr`)

Members wearing this server's tag can make their own personal role, bleed/greed booster-role style. Roles are created on demand (never mass-created); Discord caps a server at 250 roles, and creation fails with a clean message at the cap. Personal roles sit just below an admin-chosen anchor role (or below the bot's role) and have no permissions.

- `,rr` / `/rr view` — view your role and settings
- `,rr create [name]` / `/rr create` — create it
- `,rr name <name>`, `,rr color #RRGGBB`, `,rr hoist on|off`, `,rr mentionable on|off`
- `,rr icon <emoji|https image url|clear>` (or attach an image) — role icons need a level-2 boosted server; unicode emoji works without it
- `,rr share` / `/rr share` — post a bleed-style claim embed with Claim/Remove buttons
- `,rr unshare [@user]`, `,rr shares`, `,rr reset`, `,rr delete` (slash equivalents exist for all)

Sharing: anyone can claim a shared role up to the admin's max-shares limit. If the owner drops/switches the tag, the role and its shares are kept for the same 3-hour grace as the Rep role, then removed from the owner and all holders; saved settings stay, so re-adopting the tag restores the role and its holders. Deleting the role or leaving the server also removes it from holders. Admins control enable/anchor/hoist/mentionable/icon/max-shares in `/config` → Rep, or `/rr config`.

Prefix commands need the Message Content intent (see Local setup). Slash `/rr` commands do not.

## Voice roles are separate

`Top 10 VC` and `Vanity VC` are two separate roles with separate permissions (Top 10: view/connect/mute/deafen/move; Vanity VC: mute/deafen), created separately by `/rep setup` or `/config` → Voice Rewards → Create/repair roles. Existing role IDs and settings are preserved.

## Server icon cycler

Admins (Manage Server) save images/GIFs and the bot cycles them as the server icon:

- `/icon add` with an attachment or https URL (PNG/JPG/GIF/WebP, 8MB max, 50 icons max)
- `/icon list`, `/icon remove <id>`, `/icon clear`
- `/icon interval <minutes>` — hard minimum **5 minutes**
- `/icon start`, `/icon stop`, `/icon next`, `/icon status` (also in `/config` → Icon Cycler)

Files are stored byte-for-byte under `DATA_DIR/icons/` — never re-encoded — so animated and transparent GIFs stay animated and transparent. The schedule (next run time) is stored in the database and survives restarts; Discord rate limits/errors back off instead of crash-looping. Animated server icons need a level-1 boosted server; without it Discord may reject GIF icons. The guard baseline follows the cycler, so the guard never reverts the bot's own icon changes.


## Phase 2: setup, doctor, backups, help
- `/setup` — one wizard: log channel, toggles for Tag / Rep+Personal / Voice / Guard / Icon, Done. Guard baseline is only saved after an explicit confirm. Safe to re-run.
- `/doctor` — admin health check (also a button in `/config`): missing permissions by name, role hierarchy, audit-log access actually tested, DB/`DATA_DIR` persistence, config completeness, icon files, guard baseline. Message Content intent cannot be detected directly — if `,rr` replies, it is on.
- `/backup create|list|restore|export|import` — owner-only. Daily scheduled backups under `DATA_DIR/backups` (keeps 10) with DB + icons + config; restore takes a pre-restore snapshot first and asks to confirm. Export is a JSON file with no secrets; import validates it, confirms, and only keeps role/channel IDs that exist in the target server, so setups clone cleanly.
- `/help` and `,help` — bleed-style category menu. Admin categories only show to admins.
- User arguments everywhere accept @mention, user ID, username, display name, or server nickname (case-insensitive); ambiguous names get a pick-list instead of a guess. People are shown as **Display Name** (@username), never a raw ID alone.

## Guard: trusted bots, dry run, panic, bleed alerts
Guard DMs and log embeds are bleed-style: dark embed, ⚠️ title, divider, quoted summary naming the server, actor, target, and exactly what the bot did, plus how to allowlist if it was legit. Bursts are deduped/aggregated into one embed instead of a DM per channel.
- **Trusted bots** (`/guard trusted add <bot>`, or `/config` → Guard): ticket bots and similar apps whose channel/role changes are accepted and update the baseline instead of being reverted.
- **Dry run** (`/guard dry-run`): logs/DMs what *would* have been reverted, changes nothing, baseline untouched.
- **Panic** (`/guard panic`, `/guard panic-off`): snapshots current state, restores the baseline now, and for 60 minutes only the server owner + configured `OWNER_ID` may change guarded settings (allowlist and trusted bots are suspended). Reversible with panic-off.
- Unverified actors: audit entries are matched by target + action + tight time window with retries; if still unverified, the change is reverted and the alert says what was reverted.

## Logs — everything is logged
Every subsystem logs through one central logger: guard detections/reverts/dry-run, allowlist/trusted-bot changes, config changes (who changed what), setup/doctor/backup/restore/import/export, tag adopt/drop/sync, rep/personal role create/edit/share/claim/remove/expire/cleanup, milestone/tier grants, voice Top 10/Vanity grants/removals/abuse suspensions, icon add/remove/cycle/pause/errors, admin command usage (toggleable), errors with error IDs, startup/shutdown/reconnect, and permission failures.
- **Audit trail:** every event is stored in the `bot_logs` DB table (guild, category, action, actor, target, details, timestamp) even if no log channel is set or a channel send fails. View it with `/logs view [category] [page]` (admin/owner, paginated, category filter).
- **Log channel:** `/config` → Logs (Antinuke-style panel): pick the channel, toggle categories — guard, roles, icon, milestones, backup, doctor, tag, config, setup, voice, errors, system, commands — all on by default. Toggles control channel posting; the DB audit trail keeps everything. Bursts dedupe/aggregate; transient send failures retry.
- Actors/targets show as **Display Name** (@username); server name is bold; the action taken is stated plainly. Secrets, tokens, message content, and DMs are never logged (secret-looking values are redacted). DB logs prune after a configurable retention (default 90 days) in the cleanup sweep. `/doctor` and `/config` surface it when no log channel is set.

## Streaks, tiers, milestones
Tag wearing time is tracked (current streak + total days). `/tag leaderboard` shows current-streak and weekly top reppers. Milestone roles at 7/30/90 days (auto-created or admin-assigned, `/config` → Rep toggles). Rep tiers by streak — Bronze (0d), Silver (7d), Gold (30d), Diamond (90d) — gate personal-role hoist/icon/share slots; existing personal-role owners are grandfathered and keep every perk they had. Dropping the tag sends one welcome-back DM: the Rep/personal role expires in 3 hours and re-adding the tag keeps it (toggle/template in config settings).
Personal-role anti-abuse: staff-impersonating names blocked (plus a configurable blocklist), mentionable off by default, cooldowns on rename/color/share edits. Orphan cleanup runs on a schedule and on member-leave: personal roles of members who left or dropped past grace, stale shares, and deleted-role rows are cleaned — only roles the bot created/tracks are ever deleted.

## Removed: user token
`/token` and all user-token storage were removed. Any legacy `token.txt` is deleted on boot and token tables are dropped; other data is untouched. The bot only ever uses its own bot token.

## CI
`.github/workflows/ci.yml` runs `npm ci`, lint, and tests on push/PR (takes effect once pushed). Direct dependencies are pinned exactly; `dotenv` is on v18.
