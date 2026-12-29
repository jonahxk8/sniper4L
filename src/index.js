import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Collection, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import { storageReport } from './store.js';
import { startHealthServer } from './health.js';
import { acknowledgeError } from './errors.js';
import { getGuardConfig, getTagConfig, flushDatabase } from './database.js';
import { colors, makeEmbed } from './ui.js';
import {
  reconcileGuild, reconcileGuildMember, reconcileKnownReppers, reconcileTagFromPresence,
} from './tagReconcile.js';
import {
  handleChannelCreate, handleChannelDelete, handleChannelUpdate, handleEmojiCreate,
  handleEmojiDelete, handleEmojiUpdate, handleGuildUpdate, handleRoleCreate, handleRoleDelete,
  handleRoleUpdate, handleStickerCreate, handleStickerDelete, handleStickerUpdate, handleWebhookUpdate, initializeGuard,
} from './vanityGuard.js';
import { handlePrefixMessage } from './prefixCommands.js';
import { startIconCyclerService } from './iconCycler.js';
import { handleOwnerLeft, handlePersonalRoleDeleted } from './personalRoles.js';
import { closeGuildVoiceSessions, closeVoiceSessionForMember, handleVoiceStateUpdate, startVoiceAwardServices, syncVoiceSessions } from './voiceAwards.js';
import { handleVoiceAuditEntry } from './voiceAbuse.js';
import {
  applyTop10VoicePermissions, applyVanityVoicePermissions, ensurePicLinkPerms,
  reconcileCachedVanityPresences, reconcileVanityPresence,
} from './repRewards.js';
import { recordAuditEntry } from './auditLog.js';
import {
  handleProtectedAuditEntry, handleProtectedMemberUpdate, sweepMissedProtectedGrants,
} from './protectedRoles.js';
import { startBackupService } from './backups.js';
import { startCleanupService } from './cleanup.js';
import { startStreakService } from './streaks.js';
import { flushPendingLogsAndDms, logEvent, logSettings } from './logs.js';
import { personLabel } from './bleed.js';
import { compactTracking, handleFgMessage, handleFgMessageDelete, startFgServices } from './fgActivity.js';
import { backfillTagEvents } from './streaks.js';
import { snapshotDeletedRole } from './deletedRoles.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN missing from environment');
if (!OWNER_ID) throw new Error('OWNER_ID missing from environment');

const store = storageReport();
console.log(`[boot] storage=${store.dir} persistent=${store.persistent}`);
if (!store.persistent) console.warn('[boot] DATA_DIR unset — data will not survive a redeploy');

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
    logEvent(client, guild, 'system', {
      title: 'Bot started',
      summary: `The bot started and connected in **${guild.name}**.`,
      action: 'startup',
    });
  }
  startBackupService(client);
  startCleanupService(client);
  startStreakService(client);
  startFgServices(client);
  compactTracking();
  for (const guild of client.guilds.cache.values()) {
    try { backfillTagEvents(guild.id); } catch { /* audit log backfill is best-effort */ }
  }
  for (const guild of client.guilds.cache.values()) {
    // Boot: pic/link perms on Rep/Vanity roles + vanity offline sweep
    // (members offline at restart lose Vanity VC after the debounce).
    await ensurePicLinkPerms(client, guild).catch((error) => {
      console.error('[rep-role]', { guildId: guild.id, action: 'pic-link-boot', outcome: 'failed', error: error.message });
    });
    await reconcileCachedVanityPresences(client, guild).catch((error) => {
      console.error('[vanity-reward]', { guildId: guild.id, action: 'boot-sweep', outcome: 'failed', error: error.message });
    });
  }
  for (const guild of client.guilds.cache.values()) {
    if (!getGuardConfig(guild.id)?.enabled) continue;
    await initializeGuard(guild).catch((error) => {
      console.error('[guard]', { guildId: guild.id, action: 'startup-snapshot', outcome: 'failed', error: error.message });
    });
    await guild.channels.fetch().catch((error) => {
      console.error('[vanity-guard]', { guildId: guild.id, action: 'startup-channel-fetch', outcome: 'failed', error: error.message });
    });
  }
  // Protected-role layer is independent of the antinuke baseline:
  // sweep grants made while the bot was down in every guild.
  for (const guild of client.guilds.cache.values()) {
    await sweepMissedProtectedGrants(client, guild).catch((error) => {
      console.error('[protected-guard]', { guildId: guild.id, action: 'startup-sweep', outcome: 'failed', error: error.message });
    });
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      const command = client.commands.get(interaction.commandName);
      if (!command) return;
      await command.execute(interaction, client);
      // Logged only after success: unauthorized admin use is silently
      // ignored (no reply, no log-channel post — see src/errors.js).
      const ADMIN_COMMANDS = ['config', 'setup', 'doctor', 'backup', 'guard', 'icon', 'rep', 'logs', 'protect', 'blacklist'];
      if (interaction.guild && ADMIN_COMMANDS.includes(interaction.commandName)
        && logSettings(interaction.guild.id).adminCommandLogging) {
        const sub = interaction.options.getSubcommand(false);
        logEvent(client, interaction.guild, 'commands', {
          title: 'Admin command',
          summary: `${personLabel(interaction.member ?? interaction.user)} ran **/${interaction.commandName}${sub ? ` ${sub}` : ''}** in **${interaction.guild.name}**.`,
          action: `/${interaction.commandName}${sub ? ` ${sub}` : ''}`,
          actor: interaction.member ?? interaction.user,
        });
      }
      return;
    }
    if (interaction.isRoleSelectMenu() || interaction.isChannelSelectMenu() || interaction.isButton()
      || interaction.isStringSelectMenu() || interaction.isUserSelectMenu()) {
      if (interaction.customId.startsWith('cfg:')) {
        const mod = await import('./commands/config.js');
        await mod.handleConfigComponent(interaction, client);
      } else if (interaction.customId.startsWith('fg:')) {
        const mod = await import('./commands/fg.js');
        await mod.handleFgComponent(interaction, client);
      } else if (interaction.customId.startsWith('tag:')) {
        const mod = await import('./commands/tag.js');
        await mod.handleTagComponent(interaction, client);
      } else if (interaction.customId.startsWith('setup:')) {
        const mod = await import('./commands/setup.js');
        await mod.handleSetupComponent(interaction, client);
      } else if (interaction.customId.startsWith('backup:')) {
        const mod = await import('./commands/backup.js');
        await mod.handleBackupComponent(interaction, client);
      } else if (interaction.customId.startsWith('help:')) {
        const mod = await import('./commands/help.js');
        await mod.handleHelpComponent(interaction, client);
      } else if (interaction.customId.startsWith('logs:')) {
        const mod = await import('./commands/logs.js');
        await mod.handleLogsComponent(interaction, client);
      } else if (interaction.customId.startsWith('blacklist:')) {
        const mod = await import('./commands/blacklist.js');
        await mod.handleBlacklistComponent(interaction, client);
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
      } else if (interaction.customId.startsWith('fg-modal:')) {
        const mod = await import('./commands/fg.js');
        await mod.handleFgModal(interaction, client);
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

client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  try {
    await handleProtectedMemberUpdate(client, oldMember, newMember);
  } catch (error) {
    console.error('[protected-guard]', {
      guildId: newMember.guild.id,
      userId: newMember.id,
      action: 'guildMemberUpdate',
      outcome: 'failed',
      error: error.message,
    });
  }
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

// Primary-guild (Server Tag) changes surface as user updates too.
client.on(Events.UserUpdate, async (_oldUser, newUser) => {
  for (const guild of client.guilds.cache.values()) {
    const member = guild.members.cache.get(newUser.id);
    if (!member || member.user?.bot) continue;
    try {
      await reconcileGuildMember(client, guild, member);
    } catch (error) {
      console.error('[tag-event]', {
        guildId: guild.id, userId: newUser.id,
        action: 'userUpdate', outcome: 'failed', error: error.message,
      });
    }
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
    await reconcileTagFromPresence(client, newPresence);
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
    recordAuditEntry(entry, guild);
  } catch (error) {
    console.error('[audit-log]', { guildId: guild.id, action: 'record-entry', outcome: 'failed', error: error.message });
  }
  try {
    await handleProtectedAuditEntry(client, entry, guild);
  } catch (error) {
    console.error('[protected-guard]', { guildId: guild.id, userId: entry.executorId ?? null, action: 'audit-entry', outcome: 'failed', error: error.message });
  }
  try {
    await handleVoiceAuditEntry(client, entry);
  } catch (error) {
    console.error('[voice-abuse]', { guildId: guild.id, userId: entry.executorId ?? null, action: 'audit-entry', outcome: 'failed', error: error.message });
  }
});

client.on(Events.MessageCreate, async (message) => {
  try {
    handleFgMessage(message);
  } catch (error) {
    console.error('[fg-activity]', { guildId: message.guildId, userId: message.author?.id, error: error.message });
  }
  try {
    await handlePrefixMessage(message, client);
  } catch (error) {
    console.error('[prefix]', { guildId: message.guildId, userId: message.author?.id, error: error.message });
  }
});

client.on(Events.MessageDelete, async (message) => {
  try {
    handleFgMessageDelete(message);
  } catch (error) {
    console.error('[fg-activity]', { guildId: message.guildId, action: 'delete', error: error.message });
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
    // Cache first (FG shares/auth still intact), then FG/guard handling.
    await snapshotDeletedRole(role.guild, role).catch((error) => {
      console.error('[deleted-roles]', { guildId: role.guild.id, roleId: role.id, action: 'snapshot', outcome: 'failed', error: error.message });
    });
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
client.on(Events.GuildDelete, (guild) => {
  // Bot removed / guild deleted: close open voice sessions at their
  // last heartbeat instead of orphaning them forever. (Outages fire
  // GuildUnavailable, not this, and sync skips unavailable guilds.)
  try { closeGuildVoiceSessions(guild); } catch (error) {
    console.error('[voice-session]', { guildId: guild.id, action: 'guild-delete', error: error.message });
  }
});

client.on(Events.GuildMemberRemove, async (member) => {
  // Close any open voice session now instead of waiting for the
  // heartbeat to notice (which would end it at the last heartbeat).
  try { closeVoiceSessionForMember(member.guild, member.id); } catch (error) {
    console.error('[voice-session]', { guildId: member.guild.id, userId: member.id, action: 'member-remove', error: error.message });
  }
  try { await handleOwnerLeft(member.guild, member.id); } catch (error) {
    console.error('[personal-role]', { guildId: member.guild.id, userId: member.id, action: 'member-remove', error: error.message });
  }
});

// Fast repping sweep: known reppers/role holders every 90s so missed
// events still revoke quickly (full sweep below is the backstop).
const reppingSweepTimer = setInterval(() => {
  for (const guild of client.guilds.cache.values()) {
    reconcileKnownReppers(client, guild).catch((error) => {
      console.error('[repping-sweep]', { guildId: guild.id, action: 'sweep', outcome: 'failed', error: error.message });
    });
  }
}, 90 * 1000);
reppingSweepTimer.unref();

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
  for (const guild of client.guilds.cache.values()) {
    logEvent(client, guild, 'system', {
      title: 'Bot shutting down',
      summary: `The bot is shutting down in **${guild.name}** (${signal}).`,
      action: 'shutdown',
    });
  }
  flushPendingLogsAndDms();
  // Touch voice sessions so last-heartbeat/qualified counters are
  // current at redeploy instead of up to a heartbeat stale.
  for (const guild of client.guilds.cache.values()) {
    await syncVoiceSessions(guild).catch(() => {});
  }
  health?.close();
  await client.destroy().catch(() => {});
  flushDatabase();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
process.on('uncaughtException', (e) => console.error('[uncaught]', e));

client.on(Events.ShardReconnecting, () => {
  for (const guild of client.guilds.cache.values()) {
    logEvent(client, guild, 'system', {
      title: 'Bot reconnecting',
      summary: `The bot lost its gateway connection and is reconnecting in **${guild.name}**.`,
      action: 'reconnect',
      alert: true,
    });
  }
});
client.on(Events.ShardResume, () => {
  for (const guild of client.guilds.cache.values()) {
    // Reconcile voice sessions immediately after a gateway resume
    // instead of waiting for the next heartbeat.
    syncVoiceSessions(guild).catch((error) => {
      console.error('[voice-session]', { guildId: guild.id, action: 'shard-resume-sync', outcome: 'failed', error: error.message });
    });
    logEvent(client, guild, 'system', {
      title: 'Bot reconnected',
      summary: `The bot reconnected in **${guild.name}**.`,
      action: 'reconnected',
    });
  }
});

client.login(BOT_TOKEN);
