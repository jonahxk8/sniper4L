# Tag bot

## Local
1. Create an app at https://discord.com/developers/applications, add a bot, copy the token to `BOT_TOKEN`.
2. Invite it with `bot` and `applications.commands`, granting Manage Server.
3. Put your user ID in `OWNER_ID`.
4. `npm install && npm start`
5. `/token set` with a token from the web client.

## Railway
1. Add a volume mounted at `/data`.
2. Variables: `BOT_TOKEN`, `OWNER_ID`, `DATA_DIR=/data`. Optional `GUILD_ID`, `USER_TOKEN`.
3. Generate a domain so `/health` resolves.
4. Deploy, then run `/token set` once.

## Notes
- Without the volume, token and config are lost every deploy.
- Tag icon and color need the tag feature unlocked (boost tier).
- Vanity claiming needs a vanity slot and Manage Server.
- User tokens die on password change or logging out all devices.
