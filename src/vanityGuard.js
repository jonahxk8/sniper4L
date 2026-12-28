import { AuditLogEvent, PermissionFlagsBits } from 'discord.js';
import { getGuardConfig, upsertGuardConfig } from './database.js';

const OWNER_ID = process.env.OWNER_ID;
const GUARD_LOCKS = new Set();
const CHANNEL_TYPES = new Set([0, 2, 4, 5, 13, 15, 16]);

function log(guildId, action, outcome, details = {}) {
  console[ outcome === 'failed' ? 'error' : 'warn' ]('[vanity-guard]', {
    guildId,
    action,
    outcome,
    ...details,
  });
}

function serializeChannel(channel) {
  if (!CHANNEL_TYPES.has(channel.type)) return null;
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    parentId: channel.parentId ?? null,
    position: channel.position,
    topic: channel.topic ?? null,
    nsfw: Boolean(channel.nsfw),
    rateLimitPerUser: channel.rateLimitPerUser ?? null,
    bitrate: channel.bitrate ?? null,
    userLimit: channel.userLimit ?? null,
    rtcRegion: channel.rtcRegion ?? null,
    videoQualityMode: channel.videoQualityMode ?? null,
    permissionOverwrites: [...channel.permissionOverwrites.cache.values()]
      .map((overwrite) => ({
        id: overwrite.id,
        type: overwrite.type,
        allow: overwrite.allow.bitfield.toString(),
        deny: overwrite.deny.bitfield.toString(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function channelSnapshot(guild) {
  return [...guild.channels.cache.values()]
    .map(serializeChannel)
    .filter(Boolean)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

async function vanityCode(guild) {
  if (!guild.features.includes('VANITY_URL')) return null;
  try {
    return (await guild.fetchVanityData()).code ?? null;
  } catch (error) {
    log(guild.id, 'read-vanity', 'failed', { error: error.message });
    return guild.vanityURLCode ?? null;
  }
}

export async function initializeGuard(guild) {
  await guild.channels.fetch();
  const config = getGuardConfig(guild.id);
  if (config?.enabled && config.server_name && config.channel_snapshot?.channels?.length) return config;
  return upsertGuardConfig(guild.id, {
    enabled: true,
    server_name: guild.name,
    vanity_code: await vanityCode(guild),
    channel_snapshot: {
      channels: channelSnapshot(guild),
      categoryMap: {},
      channelMap: {},
    },
  });
}

export function guardConfigStatus(guildId) {
  return getGuardConfig(guildId);
}

function isAllowed(config, userId) {
  return userId === OWNER_ID || config.allowlist.includes(userId);
}

export function isGuardActorAllowed(guildId, userId) {
  const config = getGuardConfig(guildId);
  return Boolean(config && isAllowed(config, userId));
}

async function notifyOwner(client, guild, text) {
  if (!OWNER_ID) return;
  const owner = await client.users.fetch(OWNER_ID).catch((error) => {
    log(guild.id, 'notify-owner', 'failed', { error: error.message });
    return null;
  });
  if (owner) await owner.send(`[${guild.name}] ${text}`).catch((error) => {
    log(guild.id, 'notify-owner', 'failed', { error: error.message });
  });
}

async function auditActor(guild, actions, targetId) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
    return null;
  }
  await new Promise((resolve) => setTimeout(resolve, 1200));
  for (const action of Array.isArray(actions) ? actions : [actions]) {
    const logs = await guild.fetchAuditLogs({ type: action, limit: 8 });
    const entry = logs.entries
      .filter((candidate) =>
        (candidate.targetId === targetId || candidate.extra?.channel?.id === targetId)
        && Date.now() - candidate.createdTimestamp < 15_000)
      .sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
    if (entry?.executor?.id) return entry.executor.id;
  }
  return null;
}

function updateChannelSnapshot(config, channelId, value) {
  const snapshot = config.channel_snapshot ?? { channels: [], categoryMap: {} };
  const current = snapshot.channels.filter((item) => item.id !== channelId);
  if (value) current.push(value);
  return { ...snapshot, channels: current.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)) };
}

function getSnapshotForChannel(config, channelId) {
  const snapshot = config.channel_snapshot ?? { channels: [], categoryMap: {} };
  const mapped = Object.entries(snapshot.channelMap ?? {}).find(([, currentId]) => currentId === channelId)?.[0]
    ?? Object.entries(snapshot.categoryMap ?? {}).find(([, currentId]) => currentId === channelId)?.[0];
  return snapshot.channels.find((item) => item.id === channelId || item.id === mapped) ?? null;
}

function mappedParent(snapshot, parentId) {
  if (!parentId) return null;
  return snapshot.categoryMap?.[parentId] ?? parentId;
}

function addChannelTypeProperties(data, saved) {
  const isTextLike = [0, 5, 15, 16].includes(saved.type);
  const isVoice = [2, 13].includes(saved.type);
  if (isTextLike) {
    data.nsfw = saved.nsfw;
    if (saved.topic !== null) data.topic = saved.topic;
    if (saved.rateLimitPerUser !== null) data.rateLimitPerUser = saved.rateLimitPerUser;
  }
  if (isVoice) {
    data.nsfw = saved.nsfw;
    if (saved.type === 13 && saved.topic !== null) data.topic = saved.topic;
    if (saved.bitrate !== null) data.bitrate = saved.bitrate;
    if (saved.userLimit !== null) data.userLimit = saved.userLimit;
    if (saved.rtcRegion !== null) data.rtcRegion = saved.rtcRegion;
    if (saved.videoQualityMode !== null) data.videoQualityMode = saved.videoQualityMode;
  }
  return data;
}

function editableChannelData(saved, snapshot) {
  return addChannelTypeProperties({
    name: saved.name,
    parent: mappedParent(snapshot, saved.parentId),
    position: saved.position,
    permissionOverwrites: saved.permissionOverwrites.map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: BigInt(overwrite.allow),
      deny: BigInt(overwrite.deny),
    })),
  }, saved);
}

async function restoreChannel(client, guild, config, channel, saved) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error('Missing permission: Manage Channels.');
  }
  const snapshot = config.channel_snapshot ?? { channels: [], categoryMap: {} };
  if (channel) {
    await channel.edit(editableChannelData(saved, snapshot), { reason: 'Vanity Guard restoring saved channel settings' });
    return;
  }
  const parentId = mappedParent(snapshot, saved.parentId);
  if (saved.parentId && !guild.channels.cache.has(parentId)) {
    throw new Error(`Saved parent category ${saved.parentId} is not available.`);
  }
  const options = addChannelTypeProperties({
    name: saved.name,
    type: saved.type,
    parent: parentId,
    position: saved.position,
    permissionOverwrites: saved.permissionOverwrites.map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: BigInt(overwrite.allow),
      deny: BigInt(overwrite.deny),
    })),
  }, saved);
  options.reason = 'Vanity Guard restoring a deleted channel';
  const created = await guild.channels.create(options);
  const latestSnapshot = getGuardConfig(guild.id)?.channel_snapshot ?? snapshot;
  const nextSnapshot = {
    ...latestSnapshot,
    channelMap: { ...latestSnapshot.channelMap, [saved.id]: created.id },
    categoryMap: saved.type === 4 ? { ...latestSnapshot.categoryMap, [saved.id]: created.id } : latestSnapshot.categoryMap,
  };
  upsertGuardConfig(guild.id, { channel_snapshot: nextSnapshot });
  await notifyOwner(client, guild, `Recreated deleted channel **${saved.name}** as <#${created.id}>. Discord assigns a new channel ID; deleted message history cannot be restored.`);
}

async function handleChannel(client, channel, action) {
  const guild = channel.guild;
  if (!guild || !guardRecognizesChannelType(channel.type)) return;
  const config = getGuardConfig(guild.id);
  if (!config?.enabled) return;
  const lockKey = `${guild.id}:${action}:${channel.id}`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  try {
    const auditAction = action === 'create'
      ? AuditLogEvent.ChannelCreate
      : action === 'delete'
        ? AuditLogEvent.ChannelDelete
        : [
          AuditLogEvent.ChannelUpdate,
          AuditLogEvent.ChannelOverwriteCreate,
          AuditLogEvent.ChannelOverwriteUpdate,
          AuditLogEvent.ChannelOverwriteDelete,
        ];
    const actorId = await auditActor(guild, auditAction, channel.id).catch((error) => {
      log(guild.id, `audit-${action}`, 'failed', { channelId: channel.id, error: error.message });
      return null;
    });
    if (!actorId) {
      await notifyOwner(client, guild, `A channel ${action} was detected for **${channel.name}**, but the actor could not be verified from audit logs. No automatic change was made.`);
      return;
    }
    const latestConfig = getGuardConfig(guild.id);
    if (!latestConfig?.enabled) return;
    const saved = getSnapshotForChannel(latestConfig, channel.id);
    if (actorId === client.user.id) {
      if (action === 'update' && saved) {
        const current = serializeChannel(channel);
        const baselineEntry = { ...current, id: saved.id, parentId: saved.parentId };
        upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latestConfig, saved.id, baselineEntry) });
      }
      return;
    }

    if (isAllowed(latestConfig, actorId)) {
      const current = action === 'delete' ? null : serializeChannel(channel);
      const baselineId = saved?.id ?? channel.id;
      const baselineEntry = current ? { ...current, id: baselineId, parentId: saved?.parentId ?? current.parentId } : null;
      upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latestConfig, baselineId, baselineEntry) });
      return;
    }

    if (action === 'create') {
      if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
        throw new Error('Missing permission: Manage Channels.');
      }
      await channel.delete('Vanity Guard removing an unauthorized channel');
      await notifyOwner(client, guild, `Removed channel **${channel.name}** created by <@${actorId}>.`);
      return;
    }
    if (action === 'delete') {
      if (!saved) {
        await notifyOwner(client, guild, `A channel deletion by <@${actorId}> was detected, but no saved copy exists.`);
        return;
      }
      await restoreChannel(client, guild, latestConfig, null, saved);
      return;
    }
    if (saved) {
      await restoreChannel(client, guild, latestConfig, channel, saved);
      await notifyOwner(client, guild, `Restored channel **${saved.name}** after an edit by <@${actorId}>.`);
    }
  } catch (error) {
    log(guild.id, `restore-${action}`, 'failed', { channelId: channel.id, error: error.message });
    await notifyOwner(client, guild, `Could not restore a channel ${action} for **${channel.name}**: ${error.message}`);
  } finally {
    GUARD_LOCKS.delete(lockKey);
  }
}

export function handleChannelCreate(client, channel) {
  return handleChannel(client, channel, 'create');
}

export function handleChannelDelete(client, channel) {
  return handleChannel(client, channel, 'delete');
}

export function handleChannelUpdate(client, _oldChannel, newChannel) {
  return handleChannel(client, newChannel, 'update');
}

export async function handleGuildUpdate(client, oldGuild, newGuild) {
  const config = getGuardConfig(newGuild.id);
  if (!config?.enabled) return;
  if (oldGuild.name === newGuild.name && oldGuild.vanityURLCode === newGuild.vanityURLCode) return;
  const currentVanity = await vanityCode(newGuild);
  const lockKey = `${newGuild.id}:guild-update`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  try {
    const actorId = await auditActor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id).catch((error) => {
      log(newGuild.id, 'audit-guild-update', 'failed', { error: error.message });
      return null;
    });
    if (!actorId) {
      await notifyOwner(client, newGuild, 'A server name or vanity URL change was detected, but the actor could not be verified. No automatic change was made.');
      return;
    }
    const latestConfig = getGuardConfig(newGuild.id);
    if (!latestConfig?.enabled) return;
    const nameChanged = newGuild.name !== latestConfig.server_name;
    const vanityChanged = currentVanity !== latestConfig.vanity_code;
    if (!nameChanged && !vanityChanged) return;
    if (actorId === client.user.id) {
      upsertGuardConfig(newGuild.id, {
        server_name: newGuild.name,
        vanity_code: currentVanity,
      });
      return;
    }
    if (isAllowed(latestConfig, actorId)) {
      upsertGuardConfig(newGuild.id, {
        server_name: newGuild.name,
        vanity_code: currentVanity,
      });
      return;
    }

    const changes = [];
    if (nameChanged && latestConfig.server_name) {
      if (!newGuild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
        throw new Error('Missing permission: Manage Server.');
      }
      await newGuild.edit({ name: latestConfig.server_name, reason: 'Vanity Guard restoring saved server name' });
      changes.push('server name');
    }
    if (vanityChanged) {
      if (!newGuild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
        throw new Error('Missing permission: Manage Server.');
      }
      await client.rest.patch(`/guilds/${newGuild.id}/vanity-url`, {
        body: { code: latestConfig.vanity_code },
        reason: 'Vanity Guard restoring saved vanity URL',
      });
      changes.push('vanity URL');
    }
    await notifyOwner(client, newGuild, `Restored ${changes.join(' and ')} after a change by <@${actorId}>.`);
  } catch (error) {
    log(newGuild.id, 'restore-guild-update', 'failed', { error: error.message });
    await notifyOwner(client, newGuild, `Could not restore a server setting: ${error.message}`);
  } finally {
    GUARD_LOCKS.delete(lockKey);
  }
}

export function addGuardAllowlistUser(guildId, userId) {
  const config = getGuardConfig(guildId);
  if (!config) throw new Error('Run /guard setup before editing the allowlist.');
  if (config.allowlist.includes(userId)) return config;
  return upsertGuardConfig(guildId, { allowlist: [...config.allowlist, userId] });
}

export function removeGuardAllowlistUser(guildId, userId) {
  const config = getGuardConfig(guildId);
  if (!config) throw new Error('Run /guard setup before editing the allowlist.');
  return upsertGuardConfig(guildId, { allowlist: config.allowlist.filter((id) => id !== userId) });
}

export function guardRecognizesChannelType(type) {
  return CHANNEL_TYPES.has(type);
}
