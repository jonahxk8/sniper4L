import { PermissionFlagsBits } from 'discord.js';
import {
  addPersonalShare, clearPersonalShares, deletePersonalRole, getPersonalRole,
  getPersonalRoleByRoleId, getPersonalRoleConfig, getTagMember, listExpiredPersonalRoles,
  listPersonalShares, removePersonalShare, upsertPersonalRole, upsertPersonalRoleConfig,
} from './database.js';
import { BotError } from './errors.js';
import { primaryGuildState, readPrimaryGuild } from './guildTag.js';
import { canManageRole } from './permissions.js';
import { normalizeHex } from './ui.js';
import { markBotAction } from './botActions.js';

export const MAX_GUILD_ROLES = 250;
export const PERSONAL_GRACE_MS = 3 * 60 * 60 * 1000; // matches Rep grace

export function personalConfig(guildId) {
  return getPersonalRoleConfig(guildId) ?? upsertPersonalRoleConfig(guildId, {});
}

// Pure eligibility: confirmed wearing, or unknown data while DB last saw wearing.
export function isEligibleState(state, storedState) {
  return state === 'wearing' || (state === 'unknown' && storedState === 'wearing');
}

export async function memberEligibility(guild, member) {
  const fresh = await guild.members.fetch({ user: member.id, force: true }).catch(() => member);
  const state = primaryGuildState(readPrimaryGuild(fresh), guild.id);
  const stored = getTagMember(guild.id, member.id)?.wearing_state;
  return { eligible: isEligibleState(state, stored), state, member: fresh };
}

export async function assertEligible(guild, member) {
  const config = personalConfig(guild.id);
  if (!config.enabled) throw new BotError('DISABLED', 'Personal rep roles are turned off in this server. An admin can enable them in /config.');
  const { eligible, state, member: fresh } = await memberEligibility(guild, member);
  if (!eligible) {
    throw new BotError('NOT_ELIGIBLE', state === 'unknown'
      ? 'Discord has not reported your Server Tag yet. Wear this server\'s tag, wait a moment, then try again.'
      : 'Personal rep roles are for members wearing this server\'s tag. Adopt the tag first, then try again.');
  }
  return fresh;
}

function assertBotCanManage(guild) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Roles for personal rep roles.');
  }
}

export function validateRoleName(name) {
  const value = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!value || value.length > 100) throw new BotError('BAD_INPUT', 'Role name must be 1-100 characters.');
  if (value === '@everyone' || value === '@here') throw new BotError('BAD_INPUT', 'That role name is not allowed.');
  return value;
}

export function parseOnOff(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (['on', 'true', 'yes', 'enable', 'enabled'].includes(v)) return true;
  if (['off', 'false', 'no', 'disable', 'disabled'].includes(v)) return false;
  return null;
}

function roleOptions(guild, settings, config) {
  const options = {
    name: settings.name || 'Rep',
    color: settings.color || '#5865F2',
    hoist: Boolean(settings.hoist) && Boolean(config.allow_hoist),
    mentionable: Boolean(settings.mentionable) && Boolean(config.allow_mentionable),
    permissions: [],
  };
  if (config.allow_icon) {
    if (settings.unicode_emoji) options.unicodeEmoji = settings.unicode_emoji;
    else if (settings.icon_url) options.icon = settings.icon_url;
  }
  return options;
}

async function positionRole(guild, role, config) {
  const anchor = config.anchor_role_id
    ? await guild.roles.fetch(config.anchor_role_id).catch(() => null) : null;
  const me = guild.members.me;
  // Sit just below the anchor (or just below the bot) so personal roles
  // never outrank staff/bot roles.
  const target = anchor
    ? Math.max(1, anchor.position - 1)
    : Math.max(1, (me?.roles.highest.position ?? 2) - 1);
  if (role.position !== target && target < (me?.roles.highest.position ?? 0)) {
    markBotAction(guild.id, 'role', role.id);
    await role.setPosition(target, { reason: 'Position personal rep role' }).catch(() => {});
  }
}

// Create (on demand) or repair the member's personal role and assign it.
export async function ensurePersonalRole(guild, member, patch = {}) {
  assertBotCanManage(guild);
  const config = personalConfig(guild.id);
  let settings = getPersonalRole(guild.id, member.id);
  if (!settings) {
    settings = upsertPersonalRole(guild.id, member.id, {
      name: validateRoleName(patch.name ?? member.displayName ?? member.user.username),
      color: patch.color ?? null,
    });
  } else if (Object.keys(patch).length) {
    settings = upsertPersonalRole(guild.id, member.id, patch);
  }
  let role = settings.role_id
    ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
  if (!role) {
    if (guild.roles.cache.size >= MAX_GUILD_ROLES) {
      throw new BotError('ROLE_LIMIT', `This server has reached Discord's ${MAX_GUILD_ROLES}-role limit, so a personal role cannot be created right now.`);
    }
    markBotAction(guild.id, 'role-create');
    try {
      role = await guild.roles.create({ ...roleOptions(guild, settings, config), reason: `Personal rep role for ${member.user.tag}` });
    } catch (error) {
      // Role icons need level-2 boosts; retry without icon rather than failing.
      if (settings.icon_url || settings.unicode_emoji) {
        const opts = roleOptions(guild, settings, config);
        delete opts.icon; delete opts.unicodeEmoji;
        role = await guild.roles.create({ ...opts, reason: `Personal rep role for ${member.user.tag}` });
      } else throw error;
    }
    settings = upsertPersonalRole(guild.id, member.id, { role_id: role.id, active: 1, remove_after: null });
    await positionRole(guild, role, config);
  } else {
    const check = canManageRole(guild, role);
    if (!check.ok) throw new BotError('ROLE_HIERARCHY', check.reason);
    settings = upsertPersonalRole(guild.id, member.id, { active: 1, remove_after: null });
  }
  if (!member.roles.cache.has(role.id)) {
    markBotAction(guild.id, 'member-role', member.id);
    await member.roles.add(role, 'Personal rep role');
  }
  return { role, settings };
}

export async function editPersonalRole(guild, member, patch) {
  const fresh = await assertEligible(guild, member);
  const config = personalConfig(guild.id);
  if (patch.hoist && !config.allow_hoist) throw new BotError('DISABLED', 'Admins have disabled hoisted personal roles in this server.');
  if (patch.mentionable && !config.allow_mentionable) throw new BotError('DISABLED', 'Admins have disabled mentionable personal roles in this server.');
  if ((patch.icon_url || patch.unicode_emoji) && !config.allow_icon) throw new BotError('DISABLED', 'Admins have disabled personal role icons in this server.');
  if (patch.name !== undefined) patch.name = validateRoleName(patch.name);
  if (patch.color !== undefined && patch.color !== null) {
    const color = normalizeHex(patch.color.startsWith('#') ? patch.color : `#${patch.color}`);
    if (!color) throw new BotError('BAD_INPUT', 'Use a hex color like #FF66AA.');
    patch.color = color;
  }
  const { role } = await ensurePersonalRole(guild, fresh, patch);
  const settings = getPersonalRole(guild.id, member.id);
  markBotAction(guild.id, 'role', role.id);
  try {
    await role.edit({ ...roleOptions(guild, settings, config), reason: 'Personal rep role customized' });
  } catch (error) {
    if (settings.icon_url || settings.unicode_emoji) {
      throw new BotError('BAD_INPUT', 'Discord rejected that role icon. Role icons need a level-2 boosted server and a PNG/JPG under 256KB, or use a unicode emoji.');
    }
    throw error;
  }
  await positionRole(guild, role, config);
  return { role, settings: getPersonalRole(guild.id, member.id) };
}

export async function resetPersonalRole(guild, member) {
  return editPersonalRole(guild, member, {
    name: validateRoleName(member.displayName ?? member.user.username),
    color: null, hoist: 0, mentionable: 0, icon_url: null, unicode_emoji: null,
  });
}

async function stripRoleFromHolders(guild, settings, includeOwner = true) {
  if (!settings?.role_id) return;
  const role = await guild.roles.fetch(settings.role_id).catch(() => null);
  const holders = [...(includeOwner ? [settings.user_id] : []), ...listPersonalShares(guild.id, settings.user_id).map((s) => s.user_id)];
  for (const userId of holders) {
    const holder = await guild.members.fetch(userId).catch(() => null);
    if (holder && role && holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', userId);
      await holder.roles.remove(role, 'Personal rep role no longer applies').catch(() => {});
    }
  }
}

// Tag dropped: keep role + shares for the same 3h grace as Rep, then strip.
// Saved settings stay, so re-adopting restores everything.
export function schedulePersonalRemoval(guildId, userId) {
  const settings = getPersonalRole(guildId, userId);
  if (!settings?.active) return;
  upsertPersonalRole(guildId, userId, { remove_after: Date.now() + PERSONAL_GRACE_MS, share_open: 0 });
}

export async function restorePersonalRole(guild, member) {
  const settings = getPersonalRole(guild.id, member.id);
  if (!settings || !personalConfig(guild.id).enabled) return null;
  const { eligible } = await memberEligibility(guild, member);
  if (!eligible) return null;
  const { role } = await ensurePersonalRole(guild, member, { remove_after: null });
  for (const share of listPersonalShares(guild.id, member.id)) {
    const holder = await guild.members.fetch(share.user_id).catch(() => null);
    if (holder && !holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', holder.id);
      await holder.roles.add(role, 'Shared personal rep role restored').catch(() => {});
    }
  }
  return role;
}

export async function expirePersonalRoles(client, now = Date.now()) {
  for (const settings of listExpiredPersonalRoles(now)) {
    const guild = client.guilds.cache.get(settings.guild_id);
    if (!guild) continue;
    try {
      await stripRoleFromHolders(guild, settings);
      clearPersonalShares(guild.id, settings.user_id);
      upsertPersonalRole(guild.id, settings.user_id, { active: 0, remove_after: null, share_open: 0 });
    } catch (error) {
      console.error('[personal-role]', { guildId: guild.id, userId: settings.user_id, action: 'expire', outcome: 'failed', error: error.message });
    }
  }
}

export async function deleteOwnPersonalRole(guild, member) {
  const settings = getPersonalRole(guild.id, member.id);
  if (!settings) throw new BotError('NOT_FOUND', 'You do not have a personal rep role yet. Create one with ,rr create.');
  await stripRoleFromHolders(guild, settings);
  if (settings.role_id) {
    const role = await guild.roles.fetch(settings.role_id).catch(() => null);
    if (role && canManageRole(guild, role).ok) {
      markBotAction(guild.id, 'role-delete', role.id);
      await role.delete('Owner deleted their personal rep role').catch(() => {});
    }
  }
  deletePersonalRole(guild.id, member.id);
}

// --- Sharing ---
export function shareDecision({ ownerId, claimerId, shareOpen, active, removeAfter, holderCount, maxShares, alreadyHolder }) {
  if (claimerId === ownerId) return { ok: false, reason: 'That is your own role — you already have it.' };
  if (!active || !shareOpen) return { ok: false, reason: 'This role is not being shared right now.' };
  if (removeAfter) return { ok: false, reason: 'The owner is no longer repping the tag, so this role cannot be claimed.' };
  if (alreadyHolder) return { ok: false, reason: 'You already have this shared role.' };
  if (holderCount >= maxShares) return { ok: false, reason: `This role is at its share limit (${maxShares}).` };
  return { ok: true };
}

export async function openShare(guild, member) {
  const fresh = await assertEligible(guild, member);
  const { role, settings } = await ensurePersonalRole(guild, fresh);
  upsertPersonalRole(guild.id, member.id, { share_open: 1 });
  return { role, settings: getPersonalRole(guild.id, member.id), shares: listPersonalShares(guild.id, member.id) };
}

export async function closeShare(guild, member, targetId = null) {
  const settings = getPersonalRole(guild.id, member.id);
  if (!settings) throw new BotError('NOT_FOUND', 'You do not have a personal rep role yet.');
  if (targetId) {
    removePersonalShare(guild.id, member.id, targetId);
    const holder = await guild.members.fetch(targetId).catch(() => null);
    const role = settings.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
    if (holder && role && holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', targetId);
      await holder.roles.remove(role, 'Shared personal rep role unshared').catch(() => {});
    }
    return { removed: targetId };
  }
  await stripRoleFromHolders(guild, settings, false);
  clearPersonalShares(guild.id, member.id);
  upsertPersonalRole(guild.id, member.id, { share_open: 0 });
  return { removed: 'all' };
}

export async function claimSharedRole(guild, ownerId, claimer) {
  const settings = getPersonalRole(guild.id, ownerId);
  if (!settings?.role_id) throw new BotError('NOT_FOUND', 'That personal role no longer exists.');
  const config = personalConfig(guild.id);
  const shares = listPersonalShares(guild.id, ownerId);
  const decision = shareDecision({
    ownerId, claimerId: claimer.id, shareOpen: Boolean(settings.share_open),
    active: Boolean(settings.active), removeAfter: settings.remove_after,
    holderCount: shares.length, maxShares: config.max_shares,
    alreadyHolder: shares.some((s) => s.user_id === claimer.id),
  });
  if (!decision.ok) throw new BotError('BAD_INPUT', decision.reason);
  const role = await guild.roles.fetch(settings.role_id).catch(() => null);
  if (!role) throw new BotError('NOT_FOUND', 'That personal role no longer exists.');
  markBotAction(guild.id, 'member-role', claimer.id);
  await claimer.roles.add(role, 'Claimed shared personal rep role');
  addPersonalShare(guild.id, ownerId, claimer.id);
  return role;
}

export async function unclaimSharedRole(guild, ownerId, claimer) {
  const settings = getPersonalRole(guild.id, ownerId);
  removePersonalShare(guild.id, ownerId, claimer.id);
  const role = settings?.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
  if (role && claimer.roles.cache.has(role.id)) {
    markBotAction(guild.id, 'member-role', claimer.id);
    await claimer.roles.remove(role, 'Removed shared personal rep role');
  }
  return role;
}

// Role deleted in Discord / owner left: keep settings, drop assignment+shares.
export async function handlePersonalRoleDeleted(guild, roleId) {
  const settings = getPersonalRoleByRoleId(guild.id, roleId);
  if (!settings) return false;
  clearPersonalShares(guild.id, settings.user_id);
  upsertPersonalRole(guild.id, settings.user_id, { role_id: null, active: 0, share_open: 0, remove_after: null });
  return true;
}

export async function handleOwnerLeft(guild, userId) {
  const settings = getPersonalRole(guild.id, userId);
  if (!settings) return;
  await stripRoleFromHolders(guild, settings);
  clearPersonalShares(guild.id, userId);
  upsertPersonalRole(guild.id, userId, { active: 0, share_open: 0, remove_after: null });
}
