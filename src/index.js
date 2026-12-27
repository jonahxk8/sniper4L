import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Collection, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import { config, storageReport } from './store.js';
import { UserRest } from './rest.js';
import { applyTag } from './tag.js';
import { startHealthServer } from './health.js';
import { runningGuildIds, stopSniper } from './sniper.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN missing from environment');
if (!OWNER_ID) throw new Error('OWNER_ID missing from environment');

const store = storageReport();
console.log(`[boot] storage=${store.dir} persistent=${store.persistent}`);
if (!store.persistent) console.warn('[boot] DATA_DIR unset — token will not survive a redeploy');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.commands = new Collection();
client.userRest = new UserRest(() => config.token);

let ready = false;
let shuttingDown = false;

for (const file of fs.readdirSync(path.join(here, 'commands'))) {
  if (!file.endsWith('.js')) continue;
  const mod = await import(pathToFileURL(path.join(here, 'commands', file)).href);
  client.commands.set(mod.data.name, mod);
}

let autoTimer = null;
client.restartAuto = () => {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (!config.autoEnabled || !config.token || !config.guildId) return;
  const ms = Math.max(60, config.autoIntervalSec) * 1000;
  autoTimer = setInterval(() => {
    applyTag(client, config.guildId).then(({ errs }) => {
      if (errs.length) console.warn('[auto]', errs.join('; '));
    }).catch((e) => console.warn('[auto]', e.message));
  }, ms);
  console.log(`[auto] re-applying tag every ${ms / 1000}s`);
};

client.once(Events.ClientReady, async (c) => {
  ready = true;
  console.log(`[boot] logged in as ${c.user.tag}`);
  const body = [...client.commands.values()].map((command) => command.data.toJSON());
  const rest = new REST().setToken(BOT_TOKEN);
  try {
    if (process.env.GUILD_ID) await rest.put(Routes.applicationGuildCommands(c.user.id, process.env.GUILD_ID), { body });
    else await rest.put(Routes.applicationCommands(c.user.id), { body });
    console.log(`[boot] registered ${body.length} commands`);
  } catch (e) {
    console.error('[boot] command registration failed:', e.message);
  }
  client.restartAuto();
  if (config.autoEnabled && config.token && config.guildId) applyTag(client, config.guildId).catch(() => {});
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const isOwner = interaction.user.id === OWNER_ID || (interaction.guild && interaction.guild.ownerId === interaction.user.id);
  if (!isOwner) {
    await interaction.reply({ content: 'Owner only, ignored.', ephemeral: true }).catch(() => {});
    return;
  }
  const command = client.commands.get(interaction.commandName);
  if (!command) return;
  try {
    await command.execute(interaction, client);
  } catch (e) {
    console.error('[command]', interaction.commandName, e);
    const payload = { content: `Error: ${e.message}`, ephemeral: true };
    if (interaction.deferred || interaction.replied) await interaction.editReply(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

const health = startHealthServer(() => ready && !shuttingDown);

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  console.log(`[shutdown] ${signal}`);
  if (autoTimer) clearInterval(autoTimer);
  for (const guildId of runningGuildIds()) stopSniper(guildId);
  health?.close();
  await client.destroy().catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
process.on('uncaughtException', (e) => console.error('[uncaught]', e));

client.login(BOT_TOKEN);
