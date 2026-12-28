import { PermissionFlagsBits } from 'discord.js';
import {
  deleteRepRoleGrant,
  getRepConfig,
  getRepRoleGrant,
  isRepRoleSuspended,
  listExpiredRepRoleSuspensions,
  listExpiredRepRoleGrants,
  listRepRoleGrants,
  deleteRepRoleSuspension,
  setRepRoleGrant,
  upsertRepConfig,
} from './database.js';
import { BotError } from './errors.js';
import { statusHasVanityCode } from './guildTag.js';
import { sendRepThanks } from './repThanks.js';
import { canManageRole } from './permissions.js';
import { personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import { sendRevokeDm } from './repping.js';
import {
  handleFgQualificationLoss, restorePersonalRole, restoreSharedFgRoles,
} from './personalRoles.js';

const roleLocks = new Map();

const ROLE_FIELDS = Object.freeze({
  vanity_vc: {
    id: 'vanity_vc_role_id',
    name: 'vanity_vc_role_name',
    color: 'vanity_vc_role_color',
    hoist: 'vanity_vc_role_hoist',
    mentionable: 'vanity_vc_role_mentionable',
    defaultName: 'Vanity VC',
    permissions: [PermissionFlagsBits.MuteMembers, PermissionFlagsBits.DeafenMembers],
    channelPermissions: [PermissionFlagsBits.MuteMembers, PermissionFlagsBits.DeafenMembers],
  },
  rep: {
    id: 'rep_role_id',
    name: 'rep_role_name',
    color: 'rep_role_color',
    hoist: 'rep_role_hoist',
    mentionable: 'rep_role_mentionable',
    defaultName: 'Rep',
    permissions: [],
    channelPermissions: [],
  },
  top10: {
    id: 'top10_role_id',
    name: 'top10_role_name',
    color: 'top10_role_color',
    hoist: 'top10_role_hoist',
    mentionable: 'top10_role_mentionable',
    defaultName: 'Top 10 VC',
    permissions: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.Connect,
      PermissionFlagsBits.MuteMembers,
      PermissionFlagsBits.DeafenMembers,
      PermissionFlagsBits.MoveMembers,
    ],
    channelPermissions: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.Connect,
      PermissionFlagsBits.MuteMembers,
      PermissionFlagsBits.DeafenMembers,
      PermissionFlagsBits.MoveMembers,
    ],
  },
});

function assertCanManageRoles(guild) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Roles to create or assign Rep rewards.');
  }
}

async function withRoleLock(guildId, userId, operation) {
  const key = `${guildId}:${userId}`;
  const previous = roleLocks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  roleLocks.set(key, gate);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (roleLocks.get(key) === gate) roleLocks.delete(key);
  }
}

export async function ensureRepRole(guild, roleKind, config = getRepConfig(guild.id)) {
  const fields = ROLE_FIELDS[roleKind];
  if (!fields) throw new BotError('BAD_INPUT', 'Unknown Rep role type.');
  assertCanManageRoles(guild);
  let role = config?.[fields.id] ? await guild.roles.fetch(config[fields.id]).catch(() => null) : null;
  if (!role) {
    role = await guild.roles.create({
      name: config?.[fields.name] ?? fields.defaultName,
      color: config?.[fields.color] ?? '#5865F2',
      hoist: Boolean(config?.[fields.hoist]),
      mentionable: Boolean(config?.[fields.mentionable]),
      permissions: fields.permissions,
      reason: `Set up ${fields.defaultName} reward`,
    });
    upsertRepConfig(guild.id, { [fields.id]: role.id });
  } else {
    const hierarchy = canManageRole(guild, role);
    if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
    const requiredPermissions = role.permissions.add(...fields.permissions);
    const needsRoleEdit = !role.permissions.equals(requiredPermissions)
      || role.name !== (config?.[fields.name] ?? fields.defaultName)
      || role.hexColor.toUpperCase() !== (config?.[fields.color] ?? '#5865F2').toUpperCase()
      || role.hoist !== Boolean(config?.[fields.hoist])
      || role.mentionable !== Boolean(config?.[fields.mentionable]);
    if (needsRoleEdit) {
      role = await guild.roles.edit(role.id, {
        name: config?.[fields.name] ?? fields.defaultName,
        color: config?.[fields.color] ?? '#5865F2',
        hoist: Boolean(config?.[fields.hoist]),
        mentionable: Boolean(config?.[fields.mentionable]),
        permissions: requiredPermissions,
        reason: `Update ${fields.defaultName} reward role`,
      });
    }
  }
  if (fields.channelPermissions.length) await ensureVoiceChannelPermissions(guild, role, fields.channelPermissions);
  return role;
}

async function getRewardRole(guild, roleKind) {
  const fields = ROLE_FIELDS[roleKind];
  if (!fields) throw new BotError('BAD_INPUT', 'Unknown Rep role type.');
  const config = getRepConfig(guild.id);
  const role = config?.[fields.id] ? await guild.roles.fetch(config[fields.id]).catch(() => null) : null;
  if (!role) return ensureRepRole(guild, roleKind, config);
  const hierarchy = canManageRole(guild, role);
  if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
  return role;
}

export async function ensureVoiceChannelPermissions(
  guild,
  role,
  permissions = ROLE_FIELDS.top10.channelPermissions,
  channels = guild.channels.cache.values(),
) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Channels to configure voice channel access for reward roles.');
  }
  for (const channel of channels) {
    if (!channel.isVoiceBased()) continue;
    const overwrite = channel.permissionOverwrites.cache.get(role.id);
    const missing = permissions.some((permission) => !overwrite?.allow.has(permission) || overwrite.deny.has(permission));
    if (missing) {
      await channel.permissionOverwrites.edit(
        role.id,
        Object.fromEntries(permissions.map((permission) => [permission, true])),
        { reason: 'Configure Server Rep voice reward access' },
      );
    }
  }
}

export async function applyTop10VoicePermissions(guild, channel) {
  const config = getRepConfig(guild.id);
  if (!config?.top10_role_id || !channel.isVoiceBased()) return;
  const role = await guild.roles.fetch(config.top10_role_id).catch(() => null);
  const hierarchy = canManageRole(guild, role);
  if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
  await ensureVoiceChannelPermissions(guild, role, ROLE_FIELDS.top10.channelPermissions, [channel]);
}

export async function applyVanityVoicePermissions(guild, channel) {
  const config = getRepConfig(guild.id);
  if (!config?.vanity_vc_role_id || !channel.isVoiceBased()) return;
  const role = await guild.roles.fetch(config.vanity_vc_role_id).catch(() => null);
  const hierarchy = canManageRole(guild, role);
  if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
  await ensureVoiceChannelPermissions(guild, role, ROLE_FIELDS.vanity_vc.channelPermissions, [channel]);
}

async function addRewardRoleUnlocked(guild, member, roleKind) {
  const role = await getRewardRole(guild, roleKind);
  const previous = getRepRoleGrant(guild.id, member.id, roleKind);
  if (member.roles.cache.has(role.id)) {
    if (previous?.granted_by_bot) setRepRoleGrant(guild.id, member.id, roleKind, { roleId: role.id, grantedByBot: true, removeAfter: null });
    return { role, added: false };
  }
  const hierarchy = canManageRole(guild, role);
  if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
  await member.roles.add(role, `Server Rep ${roleKind} reward`);
  setRepRoleGrant(guild.id, member.id, roleKind, { roleId: role.id, grantedByBot: true, removeAfter: null });
  return { role, added: true };
}

async function removeRewardRoleUnlocked(guild, member, roleKind) {
  const grant = getRepRoleGrant(guild.id, member.id, roleKind);
  if (!grant) return false;
  if (grant.granted_by_bot && grant.role_id && member.roles.cache.has(grant.role_id)) {
    const role = await guild.roles.fetch(grant.role_id).catch(() => null);
    const hierarchy = canManageRole(guild, role);
    if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
    await member.roles.remove(role, `Server Rep ${roleKind} reward no longer applies`);
  }
  deleteRepRoleGrant(guild.id, member.id, roleKind);
  return true;
}

async function addRewardRole(guild, member, roleKind) {
  return withRoleLock(guild.id, member.id, () => addRewardRoleUnlocked(guild, member, roleKind));
}

async function removeRewardRole(guild, member, roleKind) {
  return withRoleLock(guild.id, member.id, () => removeRewardRoleUnlocked(guild, member, roleKind));
}

// Tag Rep role: granted on adopt, revoked INSTANTLY on a confirmed
// drop (bleed/greed-style). Only FG roles get a grace period.
// Only bot-granted roles are removed.
export async function reconcileTagRepRole(guild, member, transition, { now = Date.now() } = {}) {
  const config = getRepConfig(guild.id);
  if (transition === 'adopted') {
    if (config?.rep_role_enabled) {
      const { role, added } = await addRewardRole(guild, member, 'rep');
      if (added) {
        logEvent(guild.client ?? null, guild, 'roles', {
          title: 'Rep role granted',
          summary: `${personLabel(member)} is repping the **${guild.name}** tag and was granted <@&${role.id}>.`,
        });
      }
      return { granted: added };
    }
    return { granted: false };
  }
  if (transition !== 'dropped') return { revoked: false };
  const grant = getRepRoleGrant(guild.id, member.id, 'rep');
  if (!grant?.granted_by_bot) return { revoked: false };
  const removed = await removeRewardRole(guild, member, 'rep');
  if (removed) {
    logEvent(guild.client ?? null, guild, 'roles', {
      title: 'Rep role revoked',
      summary: `${personLabel(member)} stopped repping the **${guild.name}** tag, so their Rep role was removed instantly. Repping again restores it.`,
    });
  }
  return { revoked: removed };
}

export async function reconcileVanityRep(client, guild, member, matchesVanity) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  if (!config.vanity_vc_enabled || !config.vanity_code || !matchesVanity) {
    const grant = getRepRoleGrant(guild.id, member.id, 'vanity_vc');
    if (grant) {
      const removed = await removeRewardRole(guild, member, 'vanity_vc');
      if (removed && grant.granted_by_bot) {
        const disabled = !config.vanity_vc_enabled || !config.vanity_code;
        logEvent(client, guild, 'roles', {
          title: 'Vanity VC revoked',
          summary: disabled
            ? `${personLabel(member)} lost **Vanity VC** in **${guild.name}** because vanity rewards were turned off.`
            : `${personLabel(member)} stopped repping the **${guild.name}** vanity in their status, so **Vanity VC** was removed instantly. Repping it again restores it.`,
        });
        // Losing the vanity may end their FG qualification (if they are
        // not repping the tag either): revoke FG access the same way.
        // Unknown tag state never revokes (handled inside).
        await handleFgQualificationLoss(guild, member, {
          reason: 'stopped repping the vanity',
        }).catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: member.id, action: 'vanity-loss', outcome: 'failed', error: error.message });
        });
        if (!disabled) {
          await sendRevokeDm(client, guild, member,
            { kind: 'vanity', tag: config.vanity_code }).catch(() => false);
        }
      }
    }
    return;
  }
  if (isRepRoleSuspended(guild.id, member.id, 'vanity_vc')) return;
  const { role, added } = await addRewardRole(guild, member, 'vanity_vc');
  if (!added) return;

  // Re-earning the vanity restores retained FG access.
  await restorePersonalRole(guild, member).catch(() => null);
  await restoreSharedFgRoles(guild, member).catch(() => null);

  // Same minimal thank-you + perks embed as tag adoption. Routing
  // (vanity channel -> tag announcement -> log) and the DM toggle /
  // cooldown live in repThanks.
  await sendRepThanks(client, guild, member, {
    kind: 'vanity', tag: config.vanity_code,
  }).catch((error) => {
    console.error('[vanity-reward]', { guildId: guild.id, userId: member.id, action: 'announce', outcome: 'failed', error: error.message });
  });
  logEvent(client, guild, 'roles', {
    title: 'Vanity VC granted',
    summary: `${personLabel(member)} earned **${role.name}** in **${guild.name}** for repping the vanity URL.`,
  });
}

export async function reconcileVanityPresence(client, presence) {
  if (!presence?.guild || !presence.member || presence.member.user.bot
    || !Array.isArray(presence.activities) || !['online', 'idle', 'dnd'].includes(presence.status)) return;
  const config = getRepConfig(presence.guild.id);
  if (!config) return;
  await reconcileVanityRep(
    client,
    presence.guild,
    presence.member,
    statusHasVanityCode(presence.activities, config.vanity_code),
  );
}

export async function reconcileCachedVanityPresences(client, guild) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  for (const presence of guild.presences.cache.values()) {
    if (presence.status === 'offline') continue;
    await reconcileVanityPresence(client, presence);
  }
}

export async function disableVanityRewards(guild) {
  for (const grant of listRepRoleGrants(guild.id, 'vanity_vc')) {
    const member = await guild.members.fetch(grant.user_id).catch(() => null);
    if (member) {
      await removeRewardRole(guild, member, 'vanity_vc');
    } else {
      deleteRepRoleGrant(guild.id, grant.user_id, 'vanity_vc');
    }
  }
}

export async function expireRepRoleGrants(client, now = Date.now()) {
  for (const suspension of listExpiredRepRoleSuspensions(now)) {
    deleteRepRoleSuspension(suspension.guild_id, suspension.user_id, suspension.role_kind);
    if (suspension.role_kind !== 'vanity_vc') continue;
    const guild = client.guilds.cache.get(suspension.guild_id);
    const presence = guild?.presences.cache.get(suspension.user_id);
    if (presence) await reconcileVanityPresence(client, presence);
  }

  for (const grant of listExpiredRepRoleGrants(now)) {
    const guild = client.guilds.cache.get(grant.guild_id);
    if (!guild) continue;
    await withRoleLock(guild.id, grant.user_id, async () => {
      const current = getRepRoleGrant(guild.id, grant.user_id, 'rep');
      if (!current?.remove_after || current.remove_after > now) return;
      const member = await guild.members.fetch(grant.user_id).catch(() => null);
      const role = current.role_id ? await guild.roles.fetch(current.role_id).catch(() => null) : null;
      if (member && role && member.roles.cache.has(role.id)) {
        const hierarchy = canManageRole(guild, role);
        if (!hierarchy.ok) {
          console.warn('[rep-role]', { guildId: guild.id, userId: member.id, action: 'expire', outcome: 'skipped', reason: hierarchy.reason });
          return;
        }
        await member.roles.remove(role, 'Server Tag Rep grace period expired').catch((error) => {
          console.error('[rep-role]', { guildId: guild.id, userId: member.id, action: 'expire', outcome: 'failed', error: error.message });
          throw error;
        });
      }
      deleteRepRoleGrant(grant.guild_id, grant.user_id, 'rep');
      if (member) {
        logEvent(client, guild, 'roles', {
          title: 'Rep role revoked',
          summary: `${personLabel(member)} did not re-adopt the **${guild.name}** tag before the grace period ended, so their Rep role was removed. Repping again restores it.`,
        });
      }
    });
  }
}

export async function grantTop10Role(guild, member) {
  const result = await addRewardRole(guild, member, 'top10');
  if (result.added) {
    await restorePersonalRole(guild, member).catch(() => null);
    await restoreSharedFgRoles(guild, member).catch(() => null);
  }
  return result;
}

export async function revokeTop10Role(guild, member) {
  const removed = await removeRewardRole(guild, member, 'top10');
  if (removed) {
    await handleFgQualificationLoss(guild, member, {
      reason: 'lost their VC perm role',
    }).catch(() => null);
  }
  return removed;
}

export async function removeRoleForAbuse(guild, member, roleKind) {
  return removeRewardRole(guild, member, roleKind);
}
