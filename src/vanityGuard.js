import { AuditLogEvent, PermissionFlagsBits } from 'discord.js';
import { getGuardConfig, getPersonalRoleByRoleId, getRepConfig, upsertGuardConfig } from './database.js';
import { isBotAction, markBotAction } from './botActions.js';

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

export async function initializeGuard(guild, { refresh = false } = {}) {
  await guild.channels.fetch();
  await Promise.allSettled([guild.roles.fetch(), guild.emojis.fetch(), guild.stickers.fetch()]);
  const config = getGuardConfig(guild.id);
  if (!refresh && config?.enabled && config.server_name && config.channel_snapshot?.channels?.length) {
    if (!config.snapshot) {
      return upsertGuardConfig(guild.id, { snapshot: await buildExtendedSnapshot(guild) });
    }
    return config;
  }
  return upsertGuardConfig(guild.id, {
    enabled: true,
    server_name: guild.name,
    vanity_code: await vanityCode(guild),
    channel_snapshot: {
      channels: channelSnapshot(guild),
      categoryMap: {},
      channelMap: {},
    },
    snapshot: await buildExtendedSnapshot(guild),
  });
}

export function guardConfigStatus(guildId) {
  return getGuardConfig(guildId);
}

function isAllowed(config, userId, guild = null) {
  return userId === OWNER_ID || userId === guild?.ownerId || config.allowlist.includes(userId);
}

// Pure guard decision. Unverified actors are reverted (Jiah's explicit rule),
// after audit-log retries in auditActor().
export function guardDecision({ actorId, botId, guildOwnerId, configuredOwnerId, allowlist = [], selfAction = false }) {
  if (selfAction || (actorId && actorId === botId)) return 'bot';
  if (!actorId) return 'revert-unverified';
  if (actorId === guildOwnerId || actorId === configuredOwnerId || allowlist.includes(actorId)) return 'allow';
  return 'revert';
}

function decide(guild, config, actorId, kind, targetId) {
  return guardDecision({
    actorId, botId: guild.members.me?.id, guildOwnerId: guild.ownerId,
    configuredOwnerId: OWNER_ID, allowlist: config.allowlist,
    selfAction: isBotAction(guild.id, kind, targetId) || isBotAction(guild.id, `${kind}-create`)
      || isBotAction(guild.id, `${kind}-delete`, targetId),
  });
}

const recentReverts = new Map();
function revertCooldown(guildId, kind, targetId) {
  const key = `${guildId}:${kind}:${targetId}`;
  const last = recentReverts.get(key) ?? 0;
  if (Date.now() - last < 10_000) return true;
  recentReverts.set(key, Date.now());
  if (recentReverts.size > 1000) recentReverts.clear();
  return false;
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

export async function auditActor(guild, actions, targetId, delays = [1200, 3000, 6000]) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
  for (const delay of delays) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    for (const action of Array.isArray(actions) ? actions : [actions]) {
      const logs = await guild.fetchAuditLogs({ type: action, limit: 10 }).catch(() => null);
      const entry = logs?.entries
        .filter((candidate) =>
          (candidate.targetId === targetId || candidate.extra?.channel?.id === targetId)
          && Date.now() - candidate.createdTimestamp < 60_000)
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
      if (entry?.executor?.id) return entry.executor.id;
    }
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
    markBotAction(guild.id, 'channel', channel.id);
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
  markBotAction(guild.id, 'channel-create');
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
    const decision = decide(guild, config, actorId, 'channel', channel.id);
    if (decision === 'bot') {
      const latest = getGuardConfig(guild.id);
      const savedBot = latest && getSnapshotForChannel(latest, channel.id);
      if (action === 'update' && savedBot) {
        const current = serializeChannel(channel);
        upsertGuardConfig(guild.id, {
          channel_snapshot: updateChannelSnapshot(latest, savedBot.id, { ...current, id: savedBot.id, parentId: savedBot.parentId }),
        });
      } else if (action === 'create' && latest && !getSnapshotForChannel(latest, channel.id)) {
        const current = serializeChannel(channel);
        if (current) upsertGuardConfig(guild.id, { channel_snapshot: updateChannelSnapshot(latest, channel.id, current) });
      }
      return;
    }
    if (!actorId && revertCooldown(guild.id, 'channel', channel.id)) return;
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

    if (isAllowed(latestConfig, actorId, guild)) {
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
      markBotAction(guild.id, 'channel-delete', channel.id);
      await channel.delete('Vanity Guard removing an unauthorized channel');
      await notifyOwner(client, guild, `Removed channel **${channel.name}** created by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
      return;
    }
    if (action === 'delete') {
      if (!saved) {
        await notifyOwner(client, guild, `A channel deletion by ${actorId ? `<@${actorId}>` : 'an unverified actor'} was detected, but no saved copy exists.`);
        return;
      }
      await restoreChannel(client, guild, latestConfig, null, saved);
      return;
    }
    if (saved) {
      await restoreChannel(client, guild, latestConfig, channel, saved);
      await notifyOwner(client, guild, `Restored channel **${saved.name}** after an edit by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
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
  const savedGuild = config.snapshot?.guild ?? null;
  const watched = ['name', 'icon', 'description', 'banner', 'splash', 'afkChannelId', 'afkTimeout',
    'systemChannelId', 'rulesChannelId', 'publicUpdatesChannelId', 'verificationLevel',
    'explicitContentFilter', 'defaultMessageNotifications', 'preferredLocale'];
  const changedVsOld = watched.some((f) => oldGuild[f] !== newGuild[f])
    || oldGuild.vanityURLCode !== newGuild.vanityURLCode;
  if (!changedVsOld) return;
  // Icon cycler / bot's own edit: accept and refresh baseline.
  if (isBotAction(newGuild.id, 'guild-update') || isBotAction(newGuild.id, 'guild-icon')) {
    upsertGuardConfig(newGuild.id, {
      server_name: newGuild.name,
      snapshot: config.snapshot ? { ...config.snapshot, guild: serializeGuild(newGuild) } : config.snapshot,
    });
    return;
  }
  const lockKey = `${newGuild.id}:guild-update`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  try {
    const currentVanity = await vanityCode(newGuild);
    const actorId = await auditActor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id).catch((error) => {
      log(newGuild.id, 'audit-guild-update', 'failed', { error: error.message });
      return null;
    });
    const latestConfig = getGuardConfig(newGuild.id);
    if (!latestConfig?.enabled) return;
    const decision = decide(newGuild, latestConfig, actorId, 'guild-update', newGuild.id);
    if (decision === 'bot' || decision === 'allow') {
      upsertGuardConfig(newGuild.id, {
        server_name: newGuild.name,
        vanity_code: currentVanity,
        snapshot: latestConfig.snapshot
          ? { ...latestConfig.snapshot, guild: serializeGuild(newGuild) } : latestConfig.snapshot,
      });
      return;
    }
    if (!actorId && revertCooldown(newGuild.id, 'guild', newGuild.id)) return;
    if (!newGuild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
      throw new Error('Missing permission: Manage Server.');
    }
    const changes = [];
    const edit = {};
    if (latestConfig.server_name && newGuild.name !== latestConfig.server_name) {
      edit.name = latestConfig.server_name; changes.push('server name');
    }
    if (savedGuild) {
      for (const field of ['description', 'afkChannelId', 'afkTimeout', 'systemChannelId',
        'rulesChannelId', 'publicUpdatesChannelId', 'verificationLevel',
        'explicitContentFilter', 'defaultMessageNotifications', 'preferredLocale']) {
        if (newGuild[field] !== savedGuild[field]) { edit[field] = savedGuild[field]; changes.push(field); }
      }
      if (newGuild.icon !== savedGuild.icon) {
        edit.icon = savedGuild.iconUrl ?? null; changes.push('server icon');
      }
      if (newGuild.banner !== savedGuild.banner) {
        edit.banner = savedGuild.bannerUrl ?? null; changes.push('server banner');
      }
      if (newGuild.splash !== savedGuild.splash) {
        edit.splash = savedGuild.splashUrl ?? null; changes.push('invite splash');
      }
    }
    if (Object.keys(edit).length) {
      markBotAction(newGuild.id, 'guild-update');
      await newGuild.edit({ ...edit, reason: 'Guard restoring saved server settings' });
    }
    if (currentVanity !== latestConfig.vanity_code) {
      markBotAction(newGuild.id, 'guild-update');
      await client.rest.patch(`/guilds/${newGuild.id}/vanity-url`, {
        body: { code: latestConfig.vanity_code },
        reason: 'Guard restoring saved vanity URL',
      });
      changes.push('vanity URL');
    }
    if (changes.length) {
      await notifyOwner(client, newGuild,
        `Restored ${changes.join(', ')} after a change by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    }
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

// --- Extended guard: guild settings, roles, emojis, stickers, webhooks ---
export function serializeGuild(guild) {
  return {
    name: guild.name, icon: guild.icon ?? null,
    iconUrl: guild.icon ? guild.iconURL({ extension: guild.icon.startsWith('a_') ? 'gif' : 'png', size: 1024 }) : null,
    description: guild.description ?? null,
    banner: guild.banner ?? null,
    bannerUrl: guild.banner ? guild.bannerURL({ extension: guild.banner.startsWith('a_') ? 'gif' : 'png', size: 1024 }) : null,
    splash: guild.splash ?? null,
    splashUrl: guild.splashURL ? guild.splashURL({ size: 1024 }) : null,
    afkChannelId: guild.afkChannelId ?? null, afkTimeout: guild.afkTimeout,
    systemChannelId: guild.systemChannelId ?? null,
    rulesChannelId: guild.rulesChannelId ?? null,
    publicUpdatesChannelId: guild.publicUpdatesChannelId ?? null,
    verificationLevel: guild.verificationLevel,
    explicitContentFilter: guild.explicitContentFilter,
    defaultMessageNotifications: guild.defaultMessageNotifications,
    preferredLocale: guild.preferredLocale,
  };
}

function serializeRole(role) {
  return {
    id: role.id, name: role.name, color: role.color, hoist: role.hoist,
    mentionable: role.mentionable, permissions: role.permissions.bitfield.toString(),
    position: role.position, managed: role.managed,
    iconUrl: role.icon ? role.iconURL({ size: 128 }) : null,
    unicodeEmoji: role.unicodeEmoji ?? null,
    memberIds: [...role.members.keys()].slice(0, 500),
  };
}
function serializeEmoji(emoji) {
  return {
    id: emoji.id, name: emoji.name, animated: emoji.animated,
    url: emoji.imageURL ? emoji.imageURL({ size: 128 }) : null,
    roleIds: [...(emoji.roles?.cache?.keys() ?? [])],
  };
}
function serializeSticker(sticker) {
  return {
    id: sticker.id, name: sticker.name, description: sticker.description ?? '',
    tags: sticker.tags ?? '', url: sticker.url ?? null, format: sticker.format,
  };
}

export async function buildExtendedSnapshot(guild) {
  let webhooks = [];
  try {
    const fetched = await guild.fetchWebhooks();
    webhooks = [...fetched.values()].map((w) => ({
      id: w.id, name: w.name, channelId: w.channelId, avatar: w.avatar ?? null,
    }));
  } catch { webhooks = []; }
  return {
    guild: serializeGuild(guild),
    roles: [...guild.roles.cache.values()].filter((r) => r.id !== guild.id).map(serializeRole),
    emojis: [...guild.emojis.cache.values()].map(serializeEmoji),
    stickers: [...guild.stickers.cache.values()].map(serializeSticker),
    webhooks,
    roleMap: {}, emojiMap: {}, stickerMap: {},
  };
}

function saveSnapshot(guildId, snapshot) {
  upsertGuardConfig(guildId, { snapshot });
}
function isBotManagedRole(guild, roleId) {
  if (getPersonalRoleByRoleId(guild.id, roleId)) return true;
  const rep = getRepConfig(guild.id);
  return Boolean(rep && [rep.rep_role_id, rep.vanity_vc_role_id, rep.top10_role_id].includes(roleId));
}

async function guardEntity(client, guild, kind, action, entity, auditActions, handlers) {
  const config = getGuardConfig(guild.id);
  if (!config?.enabled || !config.snapshot) return;
  const lockKey = `${guild.id}:${kind}:${action}:${entity.id}`;
  if (GUARD_LOCKS.has(lockKey)) return;
  GUARD_LOCKS.add(lockKey);
  try {
    if (kind === 'role' && isBotManagedRole(guild, entity.id)) {
      // Bot-managed personal/rep roles: bot and the role's owner may edit;
      // anyone else's edit is reverted to the saved settings.
      const personal = getPersonalRoleByRoleId(guild.id, entity.id);
      const actorId = await auditActor(guild, auditActions, entity.id).catch(() => null);
      const latest = getGuardConfig(guild.id);
      const decision = decide(guild, latest, actorId, kind, entity.id);
      const ownerEdit = personal && actorId === personal.user_id;
      if (decision === 'bot' || decision === 'allow' || ownerEdit || action === 'create') {
        if (action !== 'delete') {
          const snap = latest.snapshot;
          snap.roles = [...snap.roles.filter((r) => r.id !== entity.id), serializeRole(entity)];
          saveSnapshot(guild.id, snap);
        }
        return;
      }
      if (action === 'update' && personal) {
        markBotAction(guild.id, 'role', entity.id);
        await entity.edit({
          name: personal.name ?? entity.name,
          color: personal.color ?? '#5865F2',
          hoist: Boolean(personal.hoist), mentionable: Boolean(personal.mentionable),
          permissions: [],
          reason: 'Guard restoring personal rep role settings',
        }).catch(() => {});
        await notifyOwner(client, guild, `Restored personal role **${entity.name}** after an edit by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
      }
      return;
    }
    const actorId = await auditActor(guild, auditActions, entity.id).catch(() => null);
    const latest = getGuardConfig(guild.id);
    if (!latest?.enabled || !latest.snapshot) return;
    const decision = decide(guild, latest, actorId, kind, entity.id);
    if (decision === 'bot' || decision === 'allow') {
      await handlers.accept(latest.snapshot);
      return;
    }
    if (!actorId && revertCooldown(guild.id, kind, entity.id)) return;
    await handlers.revert(latest.snapshot, actorId);
  } catch (error) {
    log(guild.id, `${kind}-${action}`, 'failed', { targetId: entity.id, error: error.message });
    await notifyOwner(client, guild, `Could not restore a ${kind} ${action} (${entity.name ?? entity.id}): ${error.message}`);
  } finally {
    GUARD_LOCKS.delete(lockKey);
  }
}

export function handleRoleCreate(client, role) {
  return guardEntity(client, role.guild, 'role', 'create', role, AuditLogEvent.RoleCreate, {
    accept: async (snap) => { snap.roles = [...snap.roles.filter((r) => r.id !== role.id), serializeRole(role)]; saveSnapshot(role.guild.id, snap); },
    revert: async (_snap, actorId) => {
      if (role.managed) return;
      markBotAction(role.guild.id, 'role-delete', role.id);
      await role.delete('Guard removing an unauthorized role');
      await notifyOwner(client, role.guild, `Removed role **${role.name}** created by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    },
  });
}
export function handleRoleDelete(client, role) {
  return guardEntity(client, role.guild, 'role', 'delete', role, AuditLogEvent.RoleDelete, {
    accept: async (snap) => { snap.roles = snap.roles.filter((r) => r.id !== role.id); saveSnapshot(role.guild.id, snap); },
    revert: async (snap, actorId) => {
      const saved = snap.roles.find((r) => r.id === role.id);
      if (!saved || saved.managed) {
        await notifyOwner(client, role.guild, `Role **${role.name}** was deleted by ${actorId ? `<@${actorId}>` : 'an unverified actor'} and ${saved ? 'is a managed/integration role, so it cannot be recreated by the bot' : 'has no saved copy'}.`);
        return;
      }
      markBotAction(role.guild.id, 'role-create');
      const created = await role.guild.roles.create({
        name: saved.name, color: saved.color, hoist: saved.hoist,
        mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
        position: saved.position,
        ...(saved.unicodeEmoji ? { unicodeEmoji: saved.unicodeEmoji } : saved.iconUrl ? { icon: saved.iconUrl } : {}),
        reason: 'Guard restoring a deleted role',
      }).catch(async () => role.guild.roles.create({
        name: saved.name, color: saved.color, hoist: saved.hoist,
        mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
        reason: 'Guard restoring a deleted role',
      }));
      snap.roleMap = { ...snap.roleMap, [saved.id]: created.id };
      snap.roles = snap.roles.map((r) => (r.id === saved.id ? { ...saved, id: created.id } : r));
      saveSnapshot(role.guild.id, snap);
      for (const userId of saved.memberIds ?? []) {
        const member = await role.guild.members.fetch(userId).catch(() => null);
        if (member) {
          markBotAction(role.guild.id, 'member-role', userId);
          await member.roles.add(created, 'Guard restoring role members').catch(() => {});
        }
      }
      await notifyOwner(client, role.guild, `Recreated deleted role **${saved.name}** (new ID) and restored its saved members.`);
    },
  });
}
export function handleRoleUpdate(client, _oldRole, newRole) {
  return guardEntity(client, newRole.guild, 'role', 'update', newRole, AuditLogEvent.RoleUpdate, {
    accept: async (snap) => { snap.roles = [...snap.roles.filter((r) => r.id !== newRole.id), serializeRole(newRole)]; saveSnapshot(newRole.guild.id, snap); },
    revert: async (snap, actorId) => {
      const saved = snap.roles.find((r) => r.id === newRole.id);
      if (!saved || saved.managed || newRole.managed) return;
      markBotAction(newRole.guild.id, 'role', newRole.id);
      await newRole.edit({
        name: saved.name, color: saved.color, hoist: saved.hoist,
        mentionable: saved.mentionable, permissions: BigInt(saved.permissions),
        reason: 'Guard restoring saved role settings',
      });
      await notifyOwner(client, newRole.guild, `Restored role **${saved.name}** after an edit by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    },
  });
}

export function handleEmojiCreate(client, emoji) {
  return guardEntity(client, emoji.guild, 'emoji', 'create', emoji, AuditLogEvent.EmojiCreate, {
    accept: async (snap) => { snap.emojis = [...snap.emojis.filter((e) => e.id !== emoji.id), serializeEmoji(emoji)]; saveSnapshot(emoji.guild.id, snap); },
    revert: async (_snap, actorId) => {
      markBotAction(emoji.guild.id, 'emoji-delete', emoji.id);
      await emoji.delete('Guard removing an unauthorized emoji');
      await notifyOwner(client, emoji.guild, `Removed emoji **${emoji.name}** created by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    },
  });
}
export function handleEmojiDelete(client, emoji) {
  return guardEntity(client, emoji.guild, 'emoji', 'delete', emoji, AuditLogEvent.EmojiDelete, {
    accept: async (snap) => { snap.emojis = snap.emojis.filter((e) => e.id !== emoji.id); saveSnapshot(emoji.guild.id, snap); },
    revert: async (snap) => {
      const saved = snap.emojis.find((e) => e.id === emoji.id);
      if (!saved?.url) {
        await notifyOwner(client, emoji.guild, `Emoji **${emoji.name}** was deleted and has no saved image to restore from.`);
        return;
      }
      markBotAction(emoji.guild.id, 'emoji-create');
      const created = await emoji.guild.emojis.create({ attachment: saved.url, name: saved.name, reason: 'Guard restoring a deleted emoji' });
      snap.emojis = snap.emojis.map((e) => (e.id === saved.id ? { ...saved, id: created.id } : e));
      saveSnapshot(emoji.guild.id, snap);
      await notifyOwner(client, emoji.guild, `Recreated deleted emoji **${saved.name}** (new ID).`);
    },
  });
}
export function handleEmojiUpdate(client, _oldEmoji, newEmoji) {
  return guardEntity(client, newEmoji.guild, 'emoji', 'update', newEmoji, AuditLogEvent.EmojiUpdate, {
    accept: async (snap) => { snap.emojis = [...snap.emojis.filter((e) => e.id !== newEmoji.id), serializeEmoji(newEmoji)]; saveSnapshot(newEmoji.guild.id, snap); },
    revert: async (snap, actorId) => {
      const saved = snap.emojis.find((e) => e.id === newEmoji.id);
      if (!saved) return;
      markBotAction(newEmoji.guild.id, 'emoji', newEmoji.id);
      await newEmoji.edit({ name: saved.name, roles: saved.roleIds, reason: 'Guard restoring saved emoji settings' });
      await notifyOwner(client, newEmoji.guild, `Restored emoji **${saved.name}** after an edit by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    },
  });
}

export function handleStickerCreate(client, sticker) {
  return guardEntity(client, sticker.guild, 'sticker', 'create', sticker, AuditLogEvent.StickerCreate, {
    accept: async (snap) => { snap.stickers = [...snap.stickers.filter((s) => s.id !== sticker.id), serializeSticker(sticker)]; saveSnapshot(sticker.guild.id, snap); },
    revert: async (_snap, actorId) => {
      markBotAction(sticker.guild.id, 'sticker-delete', sticker.id);
      await sticker.delete('Guard removing an unauthorized sticker');
      await notifyOwner(client, sticker.guild, `Removed sticker **${sticker.name}** created by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    },
  });
}
export function handleStickerDelete(client, sticker) {
  return guardEntity(client, sticker.guild, 'sticker', 'delete', sticker, AuditLogEvent.StickerDelete, {
    accept: async (snap) => { snap.stickers = snap.stickers.filter((s) => s.id !== sticker.id); saveSnapshot(sticker.guild.id, snap); },
    revert: async (snap) => {
      const saved = snap.stickers.find((s) => s.id === sticker.id);
      if (!saved?.url) {
        await notifyOwner(client, sticker.guild, `Sticker **${sticker.name}** was deleted and has no saved file to restore from.`);
        return;
      }
      try {
        markBotAction(sticker.guild.id, 'sticker-create');
        const created = await sticker.guild.stickers.create({
          file: saved.url, name: saved.name, tags: saved.tags || saved.name,
          description: saved.description, reason: 'Guard restoring a deleted sticker',
        });
        snap.stickers = snap.stickers.map((s) => (s.id === saved.id ? { ...saved, id: created.id } : s));
        saveSnapshot(sticker.guild.id, snap);
        await notifyOwner(client, sticker.guild, `Recreated deleted sticker **${saved.name}** (new ID).`);
      } catch (error) {
        await notifyOwner(client, sticker.guild, `Sticker **${saved.name}** was deleted; Discord rejected recreating it from the saved file (${error.message}). Re-upload it manually.`);
      }
    },
  });
}
export function handleStickerUpdate(client, _oldSticker, newSticker) {
  return guardEntity(client, newSticker.guild, 'sticker', 'update', newSticker, AuditLogEvent.StickerUpdate, {
    accept: async (snap) => { snap.stickers = [...snap.stickers.filter((s) => s.id !== newSticker.id), serializeSticker(newSticker)]; saveSnapshot(newSticker.guild.id, snap); },
    revert: async (snap, actorId) => {
      const saved = snap.stickers.find((s) => s.id === newSticker.id);
      if (!saved) return;
      markBotAction(newSticker.guild.id, 'sticker', newSticker.id);
      await newSticker.edit({ name: saved.name, description: saved.description, tags: saved.tags, reason: 'Guard restoring saved sticker settings' });
      await notifyOwner(client, newSticker.guild, `Restored sticker **${saved.name}** after an edit by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
    },
  });
}

// Webhooks: unauthorized new webhooks are deleted; deleted/edited webhooks
// cannot get their original token back, so the owner is alerted with specifics.
export async function handleWebhookUpdate(client, channel) {
  const guild = channel.guild;
  const config = getGuardConfig(guild.id);
  if (!config?.enabled || !config.snapshot) return;
  try {
    const current = await guild.fetchWebhooks();
    const savedIds = new Set((config.snapshot.webhooks ?? []).map((w) => w.id));
    for (const webhook of current.values()) {
      if (savedIds.has(webhook.id) || webhook.owner?.id === client.user.id) continue;
      const actorId = await auditActor(guild,
        [AuditLogEvent.WebhookCreate, AuditLogEvent.WebhookUpdate], webhook.id).catch(() => null);
      const decision = decide(guild, config, actorId, 'webhook', webhook.id);
      if (decision === 'bot' || decision === 'allow') {
        const snap = getGuardConfig(guild.id).snapshot;
        snap.webhooks = [...(snap.webhooks ?? []), { id: webhook.id, name: webhook.name, channelId: webhook.channelId, avatar: webhook.avatar ?? null }];
        saveSnapshot(guild.id, snap);
      } else {
        markBotAction(guild.id, 'webhook-delete', webhook.id);
        await webhook.delete('Guard removing an unauthorized webhook').catch(() => {});
        await notifyOwner(client, guild, `Removed webhook **${webhook.name}** in <#${webhook.channelId}> created by ${actorId ? `<@${actorId}>` : 'an unverified actor'}.`);
      }
    }
    for (const saved of config.snapshot.webhooks ?? []) {
      const webhook = current.get(saved.id);
      if (webhook && webhook.name !== saved.name) {
        const actorId = await auditActor(guild, AuditLogEvent.WebhookUpdate, webhook.id).catch(() => null);
        const decision = decide(guild, config, actorId, 'webhook', webhook.id);
        if (decision === 'bot' || decision === 'allow') {
          const snap = getGuardConfig(guild.id).snapshot;
          snap.webhooks = (snap.webhooks ?? []).map((w) => (w.id === saved.id ? { ...w, name: webhook.name } : w));
          saveSnapshot(guild.id, snap);
        } else {
          markBotAction(guild.id, 'webhook', webhook.id);
          await webhook.edit({ name: saved.name, reason: 'Guard restoring webhook name' }).catch(() => {});
          await notifyOwner(client, guild, `Restored webhook name **${saved.name}** after an edit by ${actorId ? `<@${actorId}>` : 'an unverified actor'}. Webhook avatars cannot be restored from a hash.`);
        }
      }
    }
    const currentIds = new Set(current.keys());
    for (const saved of config.snapshot.webhooks ?? []) {
      if (!currentIds.has(saved.id)) {
        await notifyOwner(client, guild, `Webhook **${saved.name}** in <#${saved.channelId}> was deleted. Discord does not let bots restore a webhook's original token/URL — recreate it and update anything posting to it.`);
        const snap = getGuardConfig(guild.id).snapshot;
        snap.webhooks = (snap.webhooks ?? []).filter((w) => w.id !== saved.id);
        saveSnapshot(guild.id, snap);
      }
    }
  } catch (error) {
    log(guild.id, 'webhook-update', 'failed', { channelId: channel.id, error: error.message });
  }
}
