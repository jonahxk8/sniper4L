import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Collection, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import { config, storageReport } from './store.js';
import { UserRest } from './rest.js';
import { startHealthServer } from './health.js';
import { acknowledgeError } from './errors.js';
import { getGuardConfig, getTagConfig, flushDatabase } from './database.js';
import { colors, makeEmbed } from './ui.js';
import { reconcileGuild, reconcileGuildMember } from './tagReconcile.js';
import {
  handleChannelCreate, handleChannelDelete, handleChannelUpdate, handleEmojiCreate,
  handleEmojiDelete, handleEmojiUpdate, handleGuildUpdate, handleRoleCreate, handleRoleDelete,
  handleRoleUpdate, handleStickerCreate, handleStickerDelete, handleStickerUpdate, handleWebhookUpdate, initializeGuard,
} from './vanityGuard.js';
import { handlePrefixMessage } from './prefixCommands.js';
import { startIconCyclerService } from './iconCycler.js';
import { handleOwnerLeft, handlePersonalRoleDeleted } from './personalRoles.js';
import { handleVoiceStateUpdate, startVoiceAwardServices } from './voiceAwards.js';
import { handleVoiceAuditEntry } from './voiceAbuse.js';
import { applyTop10VoicePermissions, applyVanityVoicePermissions, reconcileVanityPresence } from './repRewards.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN missing from environment');
if (!OWNER_ID) throw new Error('OWNER_ID missing from environment');

const store = storageReport();
console.log(`[boot] storage=${store.dir} persistent=${store.persistent}`);
if (!store.persistent) console.warn('[boot] DATA_DIR unset — token will not survive a redeploy');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildExpressions,
    GatewayIntentBits.GuildWebhooks,
  ],
});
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
    if (process.env.GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(c.user.id, process.env.GUILD_ID), { body: [] });
    }
    await rest.put(Routes.applicationCommands(c.user.id), { body });
    console.log(`[boot] registered ${body.length} commands`);
  } catch (e) {
    console.error('[boot] command registration failed:', e.message);
  }
  startVoiceAwardServices(client);
  startIconCyclerService(client);
  for (const guild of client.guilds.cache.values()) {
    if (!getGuardConfig(guild.id)?.enabled) continue;
    await initializeGuard(guild).catch((error) => {
      console.error('[guard]', { guildId: guild.id, action: 'startup-snapshot', outcome: 'failed', error: error.message });
    });
    await guild.channels.fetch().catch((error) => {
      console.error('[vanity-guard]', { guildId: guild.id, action: 'startup-channel-fetch', outcome: 'failed', error: error.message });
    });
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      const isOwner = interaction.user.id === OWNER_ID;
      if (!isOwner && interaction.commandName === 'token') {
        await interaction.reply({
          embeds: [makeEmbed(client, { title: 'Owner only', description: 'This command is restricted to the configured bot owner.', accent: colors.error })],
          ephemeral: true,
        }).catch(() => {});
        return;
      }
      const command = client.commands.get(interaction.commandName);
      if (!command) return;
      await command.execute(interaction, client);
      return;
    }
    if (interaction.isRoleSelectMenu() || interaction.isChannelSelectMenu() || interaction.isButton()
      || interaction.isStringSelectMenu() || interaction.isUserSelectMenu()) {
      if (interaction.customId.startsWith('cfg:')) {
        const mod = await import('./commands/config.js');
        await mod.handleConfigComponent(interaction, client);
      } else if (interaction.customId.startsWith('rr:')) {
        const mod = await import('./commands/rr.js');
        await mod.handleShareButton(interaction, client);
      } else if (interaction.customId.startsWith('tag:')) {
        const mod = await import('./commands/tag.js');
        await mod.handleTagComponent(interaction, client);
      }
      return;
    }
    if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('cfg-modal:')) {
        const mod = await import('./commands/config.js');
        await mod.handleConfigModal(interaction, client);
      } else if (interaction.customId.startsWith('tag-modal:')) {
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

client.on(Events.GuildUpdate, async (oldGuild, newGuild) => {
  try {
    await handleGuildUpdate(client, oldGuild, newGuild);
  } catch (error) {
    console.error('[vanity-guard]', { guildId: newGuild.id, action: 'guild-update', outcome: 'failed', error: error.message });
  }
});

client.on(Events.ChannelCreate, async (channel) => {
  try {
    await handleChannelCreate(client, channel);
    if (channel.guild && channel.guild.channels.cache.has(channel.id)) {
      await applyTop10VoicePermissions(channel.guild, channel);
      await applyVanityVoicePermissions(channel.guild, channel);
    }
  } catch (error) {
    console.error('[vanity-guard]', { guildId: channel.guild?.id ?? null, action: 'channel-create', outcome: 'failed', error: error.message });
  }
});

client.on(Events.ChannelDelete, async (channel) => {
  try {
    await handleChannelDelete(client, channel);
  } catch (error) {
    console.error('[vanity-guard]', { guildId: channel.guild?.id ?? null, action: 'channel-delete', outcome: 'failed', error: error.message });
  }
});

client.on(Events.ChannelUpdate, async (oldChannel, newChannel) => {
  try {
    await handleChannelUpdate(client, oldChannel, newChannel);
  } catch (error) {
    console.error('[vanity-guard]', { guildId: newChannel.guild?.id ?? null, action: 'channel-update', outcome: 'failed', error: error.message });
  }
});

client.on(Events.PresenceUpdate, async (_oldPresence, newPresence) => {
  try {
    await reconcileVanityPresence(client, newPresence);
  } catch (error) {
    console.error('[vanity-reward]', {
      guildId: newPresence.guild?.id ?? null,
      userId: newPresence.userId ?? null,
      action: 'presence-update',
      outcome: 'failed',
      error: error.message,
    });
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  try {
    handleVoiceStateUpdate(oldState, newState);
  } catch (error) {
    console.error('[voice-session]', { guildId: newState.guild.id, userId: newState.id, action: 'voice-state-update', outcome: 'failed', error: error.message });
  }
});

client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
  try {
    await handleVoiceAuditEntry(client, entry);
  } catch (error) {
    console.error('[voice-abuse]', { guildId: guild.id, userId: entry.executorId ?? null, action: 'audit-entry', outcome: 'failed', error: error.message });
  }
});

client.on(Events.MessageCreate, async (message) => {
  try {
    await handlePrefixMessage(message, client);
  } catch (error) {
    console.error('[prefix]', { guildId: message.guildId, userId: message.author?.id, error: error.message });
  }
});

const guardEvent = (label, handler) => async (...args) => {
  try { await handler(client, ...args); } catch (error) {
    console.error('[guard]', { action: label, outcome: 'failed', error: error.message });
  }
};
client.on(Events.GuildRoleCreate, guardEvent('role-create', handleRoleCreate));
client.on(Events.GuildRoleDelete, async (role) => {
  try {
    const wasPersonal = await handlePersonalRoleDeleted(role.guild, role.id);
    if (!wasPersonal) await handleRoleDelete(client, role);
  } catch (error) {
    console.error('[guard]', { action: 'role-delete', outcome: 'failed', error: error.message });
  }
});
client.on(Events.GuildRoleUpdate, guardEvent('role-update', handleRoleUpdate));
client.on(Events.GuildEmojiCreate, guardEvent('emoji-create', handleEmojiCreate));
client.on(Events.GuildEmojiDelete, guardEvent('emoji-delete', handleEmojiDelete));
client.on(Events.GuildEmojiUpdate, guardEvent('emoji-update', handleEmojiUpdate));
client.on(Events.GuildStickerCreate, guardEvent('sticker-create', handleStickerCreate));
client.on(Events.GuildStickerDelete, guardEvent('sticker-delete', handleStickerDelete));
client.on(Events.GuildStickerUpdate, guardEvent('sticker-update', handleStickerUpdate));
client.on(Events.WebhooksUpdate, guardEvent('webhook-update', handleWebhookUpdate));
client.on(Events.GuildMemberRemove, async (member) => {
  try { await handleOwnerLeft(member.guild, member.id); } catch (error) {
    console.error('[personal-role]', { guildId: member.guild.id, userId: member.id, action: 'member-remove', error: error.message });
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
