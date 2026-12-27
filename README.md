# Server Bot

## Local
1. Create an app at https://discord.com/developers/applications, add a bot, copy the token to `BOT_TOKEN`.
2. Enable the Server Members Intent for member reconciliation.
3. Invite it with `bot`, `applications.commands`, and `Manage Roles`/`Manage Server` permissions.
4. Put your user ID in `OWNER_ID`.
5. `npm install && npm start`
6. `/token set` with a token from the web client for vanity URL operations.

## Railway
1. Add a volume mounted at `/data`.
2. Variables: `BOT_TOKEN`, `OWNER_ID`, `DATA_DIR=/data`. Optional `GUILD_ID`, `USER_TOKEN`.
3. Generate a domain so `/health` resolves.
4. Deploy, then run `/token set` once.

## Server Tags

Run `/tag config` as a server administrator. The bot can detect members wearing this server's Guild Tag, grant a configured reward role, send adoption messages, and log adopt/drop events.

The bot cannot create or change a server's tag and cannot force anyone to wear one. Tag changes in Server Settings must be re-adopted by members. Owners need 3 Server Boosts in the Server Tags perk. Extra badge packs require additional boosts: Pet 3, Plant 3, Creepy Crawlies 2, and Flex 5. Legacy badge types remain visible for members who have them.

Use `/tag status [member]` to inspect identity state and `/tag sync` to reconcile the whole guild. Unknown or missing `primary_guild` data is not treated as a removed tag.

## Vanity sniper

`/vanity start` watches a code with a minimum 60-second interval. If Discord reports that no active invite exists for it, the bot makes one update attempt using its bot credentials and stops. Discord.js handles 429 responses using Discord's retry guidance; the watcher does not repeatedly submit claims. `/vanity status` and `/vanity stop` manage it.

## Notes
- Mount `/data` on Railway or another persistent volume. SQLite and legacy token/config files are stored there.
- SQLite runs through a WebAssembly build, so Railway install does not require Python or a native compiler.
- A bot account cannot set tags or vanity URLs; vanity claims require the configured user token and server feature support.
- Required intent: Server Members for reconciliation.
- Required permissions: Manage Server for configuration and vanity operations, Manage Roles for reward-role changes.
- User tokens die on password change or logging out all devices.
