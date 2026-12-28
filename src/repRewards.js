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
import {
  classifyVanityPresence, clearVanityOfflineRemoved,
  consumeVanityOfflineRemoved, markVanityOfflineRemoved,
  reppingSettings, sendRevokeDm,
} from './repping.js';
import {
  handleFgQualificationLoss, restorePersonalRole, restoreSharedFgRoles,
} from './personalRoles.js';
import { markBotAction } from './botActions.js';

const roleLocks = new Map();

// Phase 8: pic + link perms for the Rep (tag) and Vanity VC roles.
export const PIC_LINK_PERMISSIONS = Object.freeze([
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
]);

export function picLinkPermsEnabled(guildId, roleKind) {
  const settings = reppingSettings(guildId);
  return roleKind === 'rep' ? settings.repPicLinkPermsEnabled
    : roleKind === 'vanity_vc' ? settings.vanityPicLinkPermsEnabled
      : false;
}

function rolePermissions(guildId, roleKind, fields) {
  return picLinkPermsEnabled(guildId, roleKind)
    ? [...fields.permissions, ...PIC_LINK_PERMISSIONS]
    : fields.permissions;
}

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
      permissions: rolePermissions(guild.id, roleKind, fields),
      reason: `Set up ${fields.defaultName} reward`,
    });
    upsertRepConfig(guild.id, { [fields.id]: role.id });
  } else {
    const hierarchy = canManageRole(guild, role);
    if (!hierarchy.ok) throw new BotError('ROLE_HIERARCHY', hierarchy.reason);
    const requiredPermissions = role.permissions.add(...rolePermissions(guild.id, roleKind, fields));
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

// Additive only: add Attach Files + Embed Links to the existing Rep /
// Vanity VC roles when missing; never strip anything admins set.
// Hierarchy / Manage Roles problems are logged once per signature and
// returned, never thrown, so boot/sweep cannot crash or loop on them.
const picLinkFailureLog = new Map();
export async function ensurePicLinkPerms(client, guild) {
  const config = getRepConfig(guild.id);
  const results = [];
  for (const roleKind of ['rep', 'vanity_vc']) {
    const fields = ROLE_FIELDS[roleKind];
    const label = fields.defaultName;
    if (!picLinkPermsEnabled(guild.id, roleKind)) {
      results.push({ roleKind, status: 'disabled' });
      continue;
    }
    const roleId = config?.[fields.id];
    if (!roleId) {
      results.push({ roleKind, status: 'not-created' });
      continue;
    }
    const role = guild.roles.cache.get(roleId)
      ?? await guild.roles.fetch(roleId).catch(() => null);
    if (!role) {
      results.push({ roleKind, status: 'missing-role' });
      continue;
    }
    const missing = PIC_LINK_PERMISSIONS.filter((flag) => !role.permissions.has(flag));
    if (!missing.length) {
      picLinkFailureLog.delete(`${guild.id}:${roleKind}`);
      results.push({ roleKind, status: 'ok', roleId: role.id });
      continue;
    }
    const hierarchy = canManageRole(guild, role);
    if (!hierarchy.ok) {
      const key = `${guild.id}:${roleKind}`;
      if (picLinkFailureLog.get(key) !== hierarchy.reason) {
        picLinkFailureLog.set(key, hierarchy.reason);
        logEvent(client ?? guild.client ?? null, guild, 'roles', {
          title: 'Pic/link perms could not be added',
          summary: `**${role.name}** in **${guild.name}** is missing pic/link perms (Attach Files + Embed Links) and the bot cannot add them: ${hierarchy.reason} Fix: move the bot's highest role above **${role.name}** in Server Settings > Roles and make sure the bot has Manage Roles, then run /config > Voice Rewards > Create/repair roles.`,
          alert: true,
        });
      }
      results.push({ roleKind, status: 'blocked', roleId: role.id, reason: hierarchy.reason });
      continue;
    }
    try {
      const updated = role.permissions.add(...PIC_LINK_PERMISSIONS);
      await guild.roles.edit(role.id, {
        permissions: updated,
        reason: `Add pic/link perms to ${label} reward role`,
      });
      picLinkFailureLog.delete(`${guild.id}:${roleKind}`);
      logEvent(client ?? guild.client ?? null, guild, 'roles', {
        title: 'Pic/link perms added',
        summary: `**${role.name}** in **${guild.name}** now has pic/link perms (Attach Files + Embed Links). Other permissions were left untouched.`,
      });
      results.push({ roleKind, status: 'added', roleId: role.id });
    } catch (error) {
      const key = `${guild.id}:${roleKind}`;
      if (picLinkFailureLog.get(key) !== error.message) {
        picLinkFailureLog.set(key, error.message);
        logEvent(client ?? guild.client ?? null, guild, 'roles', {
          title: 'Pic/link perms could not be added',
          summary: `**${role.name}** in **${guild.name}** is missing pic/link perms (Attach Files + Embed Links) and adding them failed: ${error.message} Fix: move the bot's highest role above **${role.name}** and make sure the bot has Manage Roles.`,
          alert: true,
        });
      }
      results.push({ roleKind, status: 'failed', roleId: role.id, reason: error.message });
    }
  }
  return results;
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
  markBotAction(guild.id, 'member-role', member.id);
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

export async function reconcileVanityRep(client, guild, member, matchesVanity, {
  reason = null, fgEffects = true, presence = null, now = Date.now(),
} = {}) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  if (!config.vanity_vc_enabled || !config.vanity_code || !matchesVanity) {
    const disabled = !config.vanity_vc_enabled || !config.vanity_code;
    // State machine (phase 11): only a CONFIRMED online removal
    // (online/idle/dnd, vanity absent) DMs. Cached presence wins
    // over the event snapshot; offline/unknown is silent removal;
    // actually-repping means the event was stale — do nothing.
    let effectiveReason = reason;
    if (!disabled && reason !== 'offline') {
      const current = guild.presences?.cache?.get(member.id) ?? presence;
      const state = classifyVanityPresence(current, config.vanity_code);
      if (state === 'online-repping') return { removed: false, stale: true };
      if (state !== 'online-removed') effectiveReason = 'offline';
    }
    const grant = getRepRoleGrant(guild.id, member.id, 'vanity_vc');
    if (grant) {
      const removed = await removeRewardRole(guild, member, 'vanity_vc');
      if (removed && grant.granted_by_bot) {
        logEvent(client, guild, 'roles', {
          title: 'Vanity VC revoked',
          summary: disabled
            ? `${personLabel(member)} lost **Vanity VC** in **${guild.name}** because vanity rewards were turned off.`
            : effectiveReason === 'offline'
              ? `${personLabel(member)} went offline, so **Vanity VC** was removed in **${guild.name}** (offline = not repping the vanity). Coming back online with the vanity in their status restores it.`
              : `${personLabel(member)} stopped repping the **${guild.name}** vanity in their status, so **Vanity VC** was removed instantly. Repping it again restores it.`,
        });
        // Phase 11: offline removal is silent (no DM, cap untouched)
        // and the return-online re-grant must not DM either — mark
        // it so the grant consumes the marker. An online status
        // removal clears any stale marker (next earn is a real one).
        if (effectiveReason === 'offline' && !disabled) {
          markVanityOfflineRemoved(guild.id, member.id, now);
        } else if (effectiveReason !== 'offline') {
          clearVanityOfflineRemoved(guild.id, member.id);
        }
        // Losing the vanity may end their FG qualification (if they are
        // not repping the tag either): revoke FG access the same way.
        // Unknown tag state never revokes (handled inside).
        // Offline removal never touches FG (tag/FG are account-level);
        // only a confirmed status removal can end FG qualification.
        // Combined DM: the FG outcome (grace deadline / kept via VC)
        // rides in the one revoke DM below instead of a second
        // warning DM to the same member.
        let fgResult = null;
        if (fgEffects && effectiveReason !== 'offline') {
          fgResult = await handleFgQualificationLoss(guild, member, {
            reason: 'stopped repping the vanity',
            warnSelf: disabled || !reppingSettings(guild.id).revokeDmEnabled,
          }).catch((error) => {
            console.error('[personal-role]', { guildId: guild.id, userId: member.id, action: 'vanity-loss', outcome: 'failed', error: error.message });
            return null;
          });
        }
        let dm = false;
        if (!disabled) {
          dm = await sendRevokeDm(client, guild, member, {
            kind: 'vanity', tag: config.vanity_code, reason: effectiveReason,
            fg: fgResult?.fg ?? null, presence, now,
          }).catch(() => false);
        }
        return { removed: true, reason: effectiveReason, dm };
      }
    }
    // Offline (silent removal) -> back ONLINE without the vanity:
    // now it is confirmed they took it off. The role is already
    // gone; this transition DMs once (subject to the cap) and can
    // end FG qualification, exactly like an online removal. The
    // marker is only consumed on this confirmed transition — an
    // offline/unknown recheck above already routed to silent.
    if (!disabled && effectiveReason !== 'offline'
      && consumeVanityOfflineRemoved(guild.id, member.id)) {
      logEvent(client, guild, 'roles', {
        title: 'Vanity removal confirmed',
        summary: `${personLabel(member)} came back online in **${guild.name}** without the vanity in their status, confirming they took it off (Vanity VC was already removed silently while offline).`,
      });
      let fgResult = null;
      if (fgEffects) {
        fgResult = await handleFgQualificationLoss(guild, member, {
          reason: 'stopped repping the vanity',
          warnSelf: !reppingSettings(guild.id).revokeDmEnabled,
        }).catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: member.id, action: 'vanity-loss', outcome: 'failed', error: error.message });
          return null;
        });
      }
      const dm = await sendRevokeDm(client, guild, member, {
        kind: 'vanity', tag: config.vanity_code, reason: effectiveReason,
        fg: fgResult?.fg ?? null, presence, now,
      }).catch(() => false);
      return { removed: false, confirmedOnReturn: true, dm };
    }
    return { removed: false, reason: effectiveReason };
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
  const offlineReturn = consumeVanityOfflineRemoved(guild.id, member.id);
  const cached = guild.presences?.cache?.get(member.id);
  const staleOffline = cached
    && classifyVanityPresence(cached, config.vanity_code) !== 'online-repping';
  await sendRepThanks(client, guild, member, {
    kind: 'vanity', tag: config.vanity_code, now,
    // Returning from an offline-caused removal: no DM pair. A stale
    // grant event for someone actually offline: no DM either.
    suppressDm: offlineReturn || Boolean(staleOffline),
  }).catch((error) => {
    console.error('[vanity-reward]', { guildId: guild.id, userId: member.id, action: 'announce', outcome: 'failed', error: error.message });
  });
  logEvent(client, guild, 'roles', {
    title: 'Vanity VC granted',
    summary: `${personLabel(member)} earned **${role.name}** in **${guild.name}** for repping the vanity URL.`,
  });
}

// Phase 8 offline debounce: going offline/invisible schedules Vanity
// VC removal after a short delay; coming back online (any status)
// cancels it, so a brief disconnect/reconnect churns nothing.
const vanityOfflineTimers = new Map();
export function pendingVanityOfflineRemovals() {
  return vanityOfflineTimers.size;
}
export function cancelVanityOfflineRemoval(guildId, userId, {
  clearTimeoutFn = clearTimeout,
} = {}) {
  const key = `${guildId}:${userId}`;
  const pending = vanityOfflineTimers.get(key);
  if (!pending) return false;
  clearTimeoutFn(pending.timer);
  vanityOfflineTimers.delete(key);
  return true;
}

export function scheduleVanityOfflineRemoval(client, guild, member, {
  now = Date.now(), setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  debounceMs = null,
} = {}) {
  const settings = reppingSettings(guild.id);
  if (!settings.vanityOfflineRemoveEnabled) return { scheduled: false, reason: 'disabled' };
  const config = getRepConfig(guild.id);
  if (!config?.vanity_vc_enabled || !config.vanity_code) {
    return { scheduled: false, reason: 'vanity-disabled' };
  }
  if (!getRepRoleGrant(guild.id, member.id, 'vanity_vc')?.granted_by_bot) {
    return { scheduled: false, reason: 'no-grant' };
  }
  const key = `${guild.id}:${member.id}`;
  if (vanityOfflineTimers.has(key)) return { scheduled: true, already: true };
  const delay = debounceMs ?? settings.vanityOfflineDebounceSeconds * 1000;
  if (delay <= 0) {
    return reconcileVanityRep(client, guild, member, false,
      { reason: 'offline', fgEffects: false })
      .then(() => ({ scheduled: false, removed: true }));
  }
  const timer = setTimeoutFn(async () => {
    vanityOfflineTimers.delete(key);
    try {
      // Re-check at fire time: still offline/invisible (or no cached
      // presence) and still holding a bot grant? Then remove.
      const presence = guild.presences?.cache?.get(member.id);
      if (presence && ['online', 'idle', 'dnd'].includes(presence.status)) return;
      const fresh = guild.members.cache.get(member.id) ?? member;
      await reconcileVanityRep(client, guild, fresh, false,
        { reason: 'offline', fgEffects: false });
    } catch (error) {
      console.error('[vanity-reward]', {
        guildId: guild.id, userId: member.id, action: 'offline-remove',
        outcome: 'failed', error: error.message,
      });
    }
  }, delay);
  timer?.unref?.();
  vanityOfflineTimers.set(key, { timer, deadline: now + delay, clearTimeoutFn });
  return { scheduled: true, deadline: now + delay };
}

export async function reconcileVanityPresence(client, presence, options = {}) {
  if (!presence?.guild || !presence.member || presence.member.user.bot) return;
  const config = getRepConfig(presence.guild.id);
  if (!config) return;
  if (presence.status === 'offline') {
    // Offline/invisible hides the custom status = not repping.
    return scheduleVanityOfflineRemoval(client, presence.guild, presence.member, options);
  }
  if (!Array.isArray(presence.activities)
    || !['online', 'idle', 'dnd'].includes(presence.status)) return;
  cancelVanityOfflineRemoval(presence.guild.id, presence.member.id, options);
  return reconcileVanityRep(
    client,
    presence.guild,
    presence.member,
    statusHasVanityCode(presence.activities, config.vanity_code),
    { presence },
  );
}

export async function reconcileCachedVanityPresences(client, guild, options = {}) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  for (const presence of guild.presences.cache.values()) {
    await reconcileVanityPresence(client, presence, options);
  }
  // Sweep/boot reconciliation: grant holders with no cached presence
  // are offline (e.g. offline at bot restart) — schedule removal.
  // Online holders were handled above; manually assigned roles have
  // no bot grant and are never touched.
  if (reppingSettings(guild.id).vanityOfflineRemoveEnabled
    && config.vanity_vc_enabled && config.vanity_code) {
    for (const grant of listRepRoleGrants(guild.id, 'vanity_vc')) {
      if (!grant.granted_by_bot) continue;
      if (guild.presences.cache.has(grant.user_id)) continue;
      const member = guild.members.cache.get(grant.user_id)
        ?? await guild.members.fetch(grant.user_id).catch(() => null);
      if (!member || member.user?.bot) continue;
      scheduleVanityOfflineRemoval(client, guild, member, options);
    }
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
