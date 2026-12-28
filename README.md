# Server Bot

## Local
1. Create an app at https://discord.com/developers/applications, add a bot, copy the token to `BOT_TOKEN`.
2. Enable the Server Members Intent for member reconciliation.
3. Invite it with `bot`, `applications.commands`, and the permissions described below.
4. Put your user ID in `OWNER_ID`.
5. `npm install && npm start`
6. `/token set` only if you use the existing read-only user REST checks.

## Railway
1. Add a volume mounted at `/data`.
2. Variables: `BOT_TOKEN`, `OWNER_ID`, `DATA_DIR=/data`. Optional `USER_TOKEN`.
3. Generate a domain so `/health` resolves.
4. Deploy, then run `/token set` once.

## Server Tags

Run `/tag config` as a server administrator. The bot can detect members wearing this server's Guild Tag, grant a configured reward role, send adoption messages, and log adopt/drop events.

The bot cannot create or change a server's tag and cannot force anyone to wear one. Tag changes in Server Settings must be re-adopted by members. Owners need 3 Server Boosts in the Server Tags perk. Extra badge packs require additional boosts: Pet 3, Plant 3, Creepy Crawlies 2, and Flex 5. Legacy badge types remain visible for members who have them.

Use `/tag status [member]` to inspect identity state and `/tag sync` to reconcile the whole guild. Unknown or missing `primary_guild` data is not treated as a removed tag.

## Rep roles and voice Top 10

Each guild has independent settings. Run `/rep setup` to create the `Vanity VC`, Server Tag `Rep`, and `Top 10 VC` roles. `/rep config` controls the vanity-status reward, Rep role grants, daily and weekly awards, and the abuse threshold/window. Set `vanity_code` and enable `vanity_vc` to award the Vanity VC role to members whose Custom Status contains `/<code>`. `/rep role vanity-vc`, `/rep role rep`, and `/rep role top10` customize the roles' names, colors, hoist, and mentionability.

Vanity-status and Server Tag rewards are separate: each adoption sends its own thank-you message, using the configured vanity channel or the Server Tag log channel as a fallback. Tag wearers receive the Rep role when they adopt this server's tag. On a confirmed drop, a bot-granted Rep role is kept for three hours; re-adoption cancels that expiry. The bot tracks which roles it granted and will not remove a role that was already held manually. Disabling vanity rewards immediately removes tracked bot-granted Vanity VC roles.

Daily Top 10 ranks connected voice time during the previous Pacific calendar day. Weekly Top 10 ranks the previous Monday-Sunday period. Bots and AFK channels are excluded; daily and weekly winners share one role, so its membership can be the union of both lists. The role is explicitly allowed to join voice channels and moderate mute/deafen/move actions, including channels with server-wide locked access. User-specific channel denies may still override the role.

The voice abuse guard watches audit-log actions by Top 10 and Vanity VC reward holders. When a user reaches the configured action threshold in the rolling window, the bot removes the implicated reward roles if it granted them and attempts to restore audited mute/deafen changes. Manually assigned roles are preserved. Discord does not let the bot undo a disconnect or restore a user's previous voice connection.

## Vanity Guard

Run `/guard setup` separately in every server to save a baseline and enable restoration. Only the configured `OWNER_ID` can set it up, disable it, or change its allowlist. It monitors the server name, vanity URL, channel/category creation and deletion, names, types, topics, and permission overwrites. `/guard whitelist add user` and `/guard whitelist remove user` configure a per-server allowlist; the configured `OWNER_ID` is always allowed. Accepted owner/allowlisted edits update that server's baseline. Disable and set up again to intentionally capture a new baseline. The guard DMs `OWNER_ID` when it restores or cannot verify a change.

The bot cannot prevent privileged users from attempting changes; it can only restore the monitored settings after a verifiable audit-log event. It needs View Audit Log, Manage Server, and Manage Channels. If audit attribution is unavailable, the bot alerts the owner and does not make an automatic change. Deleted message history cannot be recovered, and recreated channels receive new IDs. Backups are stored in the persistent SQLite database under `DATA_DIR`.

## Multi-server support

Application commands are registered globally. Tag settings, Rep settings, Guard snapshots/allowlists, and voice sessions are keyed by guild ID, so each server is configured independently. Install the same bot in each server and run that server's setup commands there.

## Notes
- Mount `/data` on Railway or another persistent volume. SQLite and legacy token/config files are stored there.
- SQLite runs through a WebAssembly build, so Railway install does not require Python or a native compiler.
- A bot cannot set/change Server Tags or make members wear them. Vanity Guard can restore a saved vanity URL when supported by Discord's API and the bot's permissions.
- Required gateway intents: Server Members, Guild Voice States, Guild Moderation, and Guild Presences. Server Members and Guild Presences must also be enabled in the Developer Portal.
- Required permissions depend on enabled features: Manage Server, Manage Roles, Manage Channels, View Audit Log, and Mute/Deafen/Move Members for voice rewards and abuse rollback.
- The optional `USER_TOKEN` is retained only for existing read-only REST checks; it is not used to change vanity URLs, tags, or server settings.
