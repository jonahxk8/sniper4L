import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Collection, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import { config, storageReport } from './store.js';
import { UserRest } from './rest.js';
import { startHealthServer } from './health.js';
import { runningGuildIds, stopSniper } from './sniper.js';
import { acknowledgeError } from './errors.js';
import { getTagConfig, flushDatabase } from './database.js';
import { colors, makeEmbed } from './ui.js';
import { reconcileGuild, reconcileGuildMember } from './tagReconcile.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN missing from environment');
if (!OWNER_ID) throw new Error('OWNER_ID missing from environment');

const store = storageReport();
console.log(`[boot] storage=${store.dir} persistent=${store.persistent}`);
if (!store.persistent) console.warn('[boot] DATA_DIR unset — token will not survive a redeploy');

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
client.commands = new Collection();
client.userRest = new UserRest(() => config.token);

let ready = false;
let shuttingDown = false;

for (const file of fs.readdirSync(path.join(here, 'commands'))) {
  if (!file.endsWith('.js')) continue;
  const mod = await import(pathToFileURL(path.join(here, 'commands', file)).href);
  client.commands.set(mod.data.name, mod);
}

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
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      const isOwner = interaction.user.id === OWNER_ID || (interaction.guild && interaction.guild.ownerId === interaction.user.id);
      if (!isOwner && interaction.commandName === 'token') {
        await interaction.reply({
          embeds: [makeEmbed(client, { title: 'Owner only', description: 'This command is restricted to the configured owner or server owner.', accent: colors.error })],
          ephemeral: true,
        }).catch(() => {});
        return;
      }
      const command = client.commands.get(interaction.commandName);
      if (!command) return;
      await command.execute(interaction, client);
      return;
    }
    if (interaction.isRoleSelectMenu() || interaction.isChannelSelectMenu() || interaction.isButton()) {
      if (interaction.customId.startsWith('tag:')) {
        const mod = await import('./commands/tag.js');
        await mod.handleTagComponent(interaction, client);
      }
      return;
    }
    if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('tag-modal:')) {
        const mod = await import('./commands/tag.js');
        await mod.handleTagModal(interaction, client);
      }
    }
  } catch (error) {
    await acknowledgeError(interaction, client, error, {
      guildId: interaction.guildId,
      userId: interaction.user?.id,
      action: interaction.commandName ?? interaction.customId ?? 'interaction',
    });
  }
});

client.on(Events.GuildMemberUpdate, async (_oldMember, newMember) => {
  try {
    await reconcileGuildMember(client, newMember.guild, newMember);
  } catch (error) {
    console.error('[tag-event]', {
      guildId: newMember.guild.id,
      userId: newMember.id,
      action: 'guildMemberUpdate',
      outcome: 'failed',
      error: error.message,
    });
  }
});

const reconciliationTimer = setInterval(() => {
  for (const guild of client.guilds.cache.values()) {
    if (!getTagConfig(guild.id)?.enabled) continue;
    reconcileGuild(client, guild).catch((error) => {
      console.error('[tag-sweep]', { guildId: guild.id, action: 'reconcile', outcome: 'failed', error: error.message });
    });
  }
}, 15 * 60 * 1000);
reconciliationTimer.unref();

const health = startHealthServer(() => ready && !shuttingDown);

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  console.log(`[shutdown] ${signal}`);
  for (const guildId of runningGuildIds()) stopSniper(guildId);
  health?.close();
  await client.destroy().catch(() => {});
  flushDatabase();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
process.on('uncaughtException', (e) => console.error('[uncaught]', e));

client.login(BOT_TOKEN);
