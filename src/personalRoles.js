import { PermissionFlagsBits } from 'discord.js';
import {
  addPersonalShare, clearPersonalShares, deletePersonalRole, getCooldown,
  getGuildSetting, getPersonalRole, getPersonalRoleByRoleId, getPersonalRoleConfig,
  getTagMember, listExpiredPersonalRoles, listPersonalShares, removePersonalShare,
  setCooldown, upsertPersonalRole, upsertPersonalRoleConfig,
} from './database.js';
import { BotError } from './errors.js';
import { primaryGuildState, readPrimaryGuild } from './guildTag.js';
import { canManageRole } from './permissions.js';
import { normalizeHex } from './ui.js';
import { markBotAction } from './botActions.js';
import { personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import { streakSettings, tierForMember } from './streaks.js';

export const MAX_GUILD_ROLES = 250;
export const PERSONAL_GRACE_MS = 3 * 60 * 60 * 1000; // matches Rep grace

export function personalConfig(guildId) {
  return getPersonalRoleConfig(guildId) ?? upsertPersonalRoleConfig(guildId, {});
}

function logRole(guild, title, summary, fields = []) {
  logEvent(guild.client ?? null, guild, 'roles', { title, summary, fields });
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

// --- Anti-abuse: role names ---
export const DEFAULT_ROLE_NAME_BLOCKLIST = Object.freeze([
  'admin', 'administrator', 'owner', 'mod', 'moderator', 'staff', 'bot',
  'official', 'system', 'support', 'developer', 'founder', 'manager',
]);

function normalizeForBlocklist(value) {
  return String(value ?? '').toLowerCase()
    .replace(/[@4]/g, 'a').replace(/0/g, 'o').replace(/[1!|]/g, 'i')
    .replace(/3/g, 'e').replace(/[5$]/g, 's').replace(/7/g, 't');
}

// Pure staff-impersonation check: whole-token match (plus plurals and
// attached prefixes/suffixes for longer terms), never a bare substring, so
// names like "badminton" or "modern" stay allowed.
export function isBlockedRoleName(name, blocklist = []) {
  const normalized = normalizeForBlocklist(name);
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  const compact = tokens.join('');
  const spaced = tokens.join(' ');
  const terms = [...DEFAULT_ROLE_NAME_BLOCKLIST, ...(blocklist ?? [])];
  for (const rawTerm of terms) {
    const termTokens = normalizeForBlocklist(rawTerm).split(/[^a-z0-9]+/).filter(Boolean);
    if (!termTokens.length) continue;
    if (termTokens.length > 1) {
      if (spaced.includes(termTokens.join(' '))) return true;
      continue;
    }
    const term = termTokens[0];
    if (compact === term) return true;
    for (const token of tokens) {
      if (token === term || token === `${term}s` || token === `${term}es`) return true;
      if (term.length >= 5 && token.endsWith(term)) return true;
      if (term.length >= 5 && token.startsWith(term) && token.length - term.length <= 2) return true;
    }
  }
  return false;
}

export function personalAbuseSettings(guildId) {
  const saved = getGuildSetting(guildId, 'personalAbuse', null) ?? {};
  return {
    blocklist: Array.isArray(saved.blocklist) ? saved.blocklist.filter((v) => typeof v === 'string') : [],
    cooldownSeconds: Math.max(0, Math.trunc(Number(saved.cooldownSeconds ?? 30)) || 0),
  };
}

export function validateRoleName(name, blocklistOrOptions = []) {
  const blocklist = Array.isArray(blocklistOrOptions)
    ? blocklistOrOptions : (blocklistOrOptions?.blocklist ?? []);
  const value = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (value.length < 2 || value.length > 50) {
    throw new BotError('BAD_INPUT', 'Role name must be 2-50 characters.');
  }
  if (/@everyone|@here/i.test(value) || /<@[!&]?\d+>|<#\d+>/.test(value) || value.includes('@')) {
    throw new BotError('BAD_INPUT', 'Role names cannot contain mentions.');
  }
  if (/https?:\/\/|www\.|discord\.gg\/|discord\.com\/invite\//i.test(value)) {
    throw new BotError('BAD_INPUT', 'Role names cannot contain links.');
  }
  if (/[<>\u0000-\u001f\u007f\u200b-\u200f\ufeff]/.test(value)) {
    throw new BotError('BAD_INPUT', 'That role name contains characters that are not allowed.');
  }
  if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(value)) {
    throw new BotError('BAD_INPUT', 'Role name needs at least one letter, number, or emoji.');
  }
  const letters = value.replace(/[^\p{L}]/gu, '');
  const upper = letters.replace(/[^\p{Lu}]/gu, '');
  if (letters.length >= 8 && upper.length / letters.length > 0.85) {
    throw new BotError('BAD_INPUT', 'Role name has too many capital letters. Use normal capitalization.');
  }
  if (isBlockedRoleName(value, blocklist)) {
    throw new BotError('BAD_INPUT', 'That role name looks like a staff role, so it is not allowed. Pick a different name.');
  }
  return value;
}

// Default name from the member, never failing creation: display names that
// are too short/long or staff-like fall back instead of erroring.
export function safeDefaultRoleName(member, guildId = null) {
  const blocklist = guildId ? personalAbuseSettings(guildId).blocklist : [];
  const candidates = [member?.displayName, member?.user?.username, member?.username]
    .filter(Boolean).map((v) => String(v).trim().slice(0, 50));
  for (const candidate of candidates) {
    for (const attempt of [candidate, `${candidate} Rep`.slice(0, 50)]) {
      try { return validateRoleName(attempt, blocklist); } catch { /* try next */ }
    }
  }
  return 'Rep';
}

// --- Anti-abuse: edit cooldowns ---
export function cooldownRemaining(lastAt, now = Date.now(), seconds = 30) {
  if (!lastAt || !seconds || seconds <= 0) return 0;
  return Math.max(0, Math.ceil((lastAt + seconds * 1000 - now) / 1000));
}

function assertCooldown(guildId, userId, action) {
  const { cooldownSeconds } = personalAbuseSettings(guildId);
  const remaining = cooldownRemaining(getCooldown(guildId, userId, action), Date.now(), cooldownSeconds);
  if (remaining > 0) {
    throw new BotError('COOLDOWN', `Slow down — wait ${remaining}s before editing your role again.`);
  }
}

function touchCooldown(guildId, userId, action) {
  if (personalAbuseSettings(guildId).cooldownSeconds > 0) setCooldown(guildId, userId, action);
}

// --- Rep tiers ---
// Only newly enabling a perk is gated: existing settings are never stripped
// when a member's tier drops or the tier system is introduced.
function assertTierPerks(guildId, userId, patch, existing) {
  const tier = tierForMember(guildId, userId);
  const thresholds = streakSettings(guildId).tierThresholds;
  const gate = (label, requiredName, requiredDays) => {
    throw new BotError('TIER_REQUIRED',
      `${label} need${label.endsWith('s') ? '' : 's'} ${requiredName} tier (${requiredDays}d streak). `
      + `Your current streak is ${tier.days}d (${tier.name}). Keep wearing the tag to unlock it.`);
  };
  if (patch.hoist && !existing?.hoist && !tier.perks.hoist) {
    gate('Hoisted roles', 'Silver', thresholds.silver);
  }
  if ((patch.icon_url || patch.unicode_emoji)
    && !(existing?.icon_url || existing?.unicode_emoji) && !tier.perks.icon) {
    gate('Role icons', 'Gold', thresholds.gold);
  }
  if (patch.mentionable && !existing?.mentionable && !tier.perks.mentionable) {
    gate('Mentionable roles', 'Gold', thresholds.gold);
  }
  return tier;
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
    // Mentionable stays off unless the member turned it on (tier-gated)
    // and an admin allows it (allow_mentionable defaults off).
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
  if (patch.hoist && !config.allow_hoist) throw new BotError('DISABLED', 'Admins have disabled hoisted personal roles in this server.');
  if (patch.mentionable && !config.allow_mentionable) throw new BotError('DISABLED', 'Admins have disabled mentionable personal roles in this server.');
  if ((patch.icon_url || patch.unicode_emoji) && !config.allow_icon) throw new BotError('DISABLED', 'Admins have disabled personal role icons in this server.');
  assertTierPerks(guild.id, member.id, patch, settings);
  if (!settings) {
    settings = upsertPersonalRole(guild.id, member.id, {
      name: patch.name !== undefined
        ? validateRoleName(patch.name, personalAbuseSettings(guild.id).blocklist)
        : safeDefaultRoleName(member, guild.id),
      color: patch.color ?? null,
      mentionable: 0,
    });
    const rest = { ...patch };
    delete rest.name; delete rest.color;
    if (Object.keys(rest).length) settings = upsertPersonalRole(guild.id, member.id, rest);
  } else if (Object.keys(patch).length) {
    const next = { ...patch };
    if (next.name !== undefined) {
      next.name = validateRoleName(next.name, personalAbuseSettings(guild.id).blocklist);
    }
    settings = upsertPersonalRole(guild.id, member.id, next);
  }
  let role = settings.role_id
    ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
  let created = false;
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
    created = true;
    settings = upsertPersonalRole(guild.id, member.id, { role_id: role.id, active: 1, remove_after: null });
    await positionRole(guild, role, config);
  } else {
    const check = canManageRole(guild, role);
    if (!check.ok) throw new BotError('ROLE_HIERARCHY', check.reason);
    settings = upsertPersonalRole(guild.id, member.id, { active: 1, remove_after: null });
  }
  const hadRole = member.roles.cache.has(role.id);
  if (!hadRole) {
    markBotAction(guild.id, 'member-role', member.id);
    await member.roles.add(role, 'Personal rep role');
  }
  if (created || !hadRole) {
    logRole(guild, 'Personal rep role granted',
      `${personLabel(member)} was granted their personal rep role <@&${role.id}> in **${guild.name}**.`,
      [{ name: 'Member', value: `${personLabel(member)}\n<@${member.id}>`, inline: true },
        { name: 'Role', value: `<@&${role.id}>`, inline: true }]);
  }
  return { role, settings };
}

const EDIT_ACTIONS = [
  ['name', 'rename'], ['color', 'color'], ['icon_url', 'icon'],
  ['unicode_emoji', 'icon'], ['hoist', 'hoist'], ['mentionable', 'mentionable'],
];

export async function editPersonalRole(guild, member, patch, { skipCooldown = false } = {}) {
  const fresh = await assertEligible(guild, member);
  const config = personalConfig(guild.id);
  if (patch.hoist && !config.allow_hoist) throw new BotError('DISABLED', 'Admins have disabled hoisted personal roles in this server.');
  if (patch.mentionable && !config.allow_mentionable) throw new BotError('DISABLED', 'Admins have disabled mentionable personal roles in this server.');
  if ((patch.icon_url || patch.unicode_emoji) && !config.allow_icon) throw new BotError('DISABLED', 'Admins have disabled personal role icons in this server.');
  assertTierPerks(guild.id, member.id, patch, getPersonalRole(guild.id, member.id));
  if (patch.name !== undefined) {
    patch.name = validateRoleName(patch.name, personalAbuseSettings(guild.id).blocklist);
  }
  if (patch.color !== undefined && patch.color !== null) {
    const color = normalizeHex(patch.color.startsWith('#') ? patch.color : `#${patch.color}`);
    if (!color) throw new BotError('BAD_INPUT', 'Use a hex color like #FF66AA.');
    patch.color = color;
  }
  const actions = [...new Set(EDIT_ACTIONS.filter(([key]) => key in patch).map(([, action]) => action))];
  if (!skipCooldown) for (const action of actions) assertCooldown(guild.id, member.id, action);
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
  if (!skipCooldown) for (const action of actions) touchCooldown(guild.id, member.id, action);
  return { role, settings: getPersonalRole(guild.id, member.id) };
}

export async function resetPersonalRole(guild, member) {
  return editPersonalRole(guild, member, {
    name: safeDefaultRoleName(member, guild.id),
    color: null, hoist: 0, mentionable: 0, icon_url: null, unicode_emoji: null,
  }, { skipCooldown: true });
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
      const owner = guild.members.cache.get(settings.user_id);
      logRole(guild, 'Personal rep role expired',
        `${owner ? personLabel(owner) : `<@${settings.user_id}>`} lost their personal rep role in **${guild.name}** after the 3-hour grace.`);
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
  logRole(guild, 'Personal rep role deleted',
    `${personLabel(member)} deleted their personal rep role in **${guild.name}**.`);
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

function shareLimitError(guildId, ownerId, limit) {
  const tier = tierForMember(guildId, ownerId);
  const hint = tier.nextTier && !tier.grandfathered && tier.tiersEnabled
    && limit < tier.nextTier.perks.shareSlots && limit >= tier.tierShareSlots
    ? ` Reach ${tier.nextTier.name} tier (${tier.nextTier.days}d streak) for ${tier.nextTier.perks.shareSlots} slots — current streak is ${tier.days}d (${tier.name}).`
    : ' An admin can raise the max shares in /config.';
  return new BotError('SHARE_LIMIT', `This role is at its share limit (${limit}).${hint}`);
}

export async function openShare(guild, member) {
  const fresh = await assertEligible(guild, member);
  const existing = getPersonalRole(guild.id, member.id);
  const shares = existing ? listPersonalShares(guild.id, member.id) : [];
  const limit = tierForMember(guild.id, member.id).perks.shareSlots;
  if (shares.length >= limit) throw shareLimitError(guild.id, member.id, limit);
  // Cooldown only on opening a closed share, not on reposting the button.
  if (!existing?.share_open) assertCooldown(guild.id, member.id, 'share');
  const { role, settings } = await ensurePersonalRole(guild, fresh);
  upsertPersonalRole(guild.id, member.id, { share_open: 1 });
  if (!existing?.share_open) touchCooldown(guild.id, member.id, 'share');
  return { role, settings: getPersonalRole(guild.id, member.id), shares: listPersonalShares(guild.id, member.id) };
}

// Direct share: open sharing and add one named holder on their behalf,
// respecting the same tier/admin limits as a claim-button claim.
export async function shareWithMember(guild, owner, target) {
  if (!target) throw new BotError('BAD_INPUT', 'Tell me who to share with: @mention, username, display name, or user ID.');
  if (target.user?.bot) throw new BotError('BAD_INPUT', `${personLabel(target)} is a bot/app and cannot hold a shared rep role.`);
  if (target.id === owner.id) throw new BotError('BAD_INPUT', 'That is your own role — you already have it.');
  const existing = getPersonalRole(guild.id, owner.id);
  if (existing?.role_id && listPersonalShares(guild.id, owner.id).some((s) => s.user_id === target.id)) {
    const role = await guild.roles.fetch(existing.role_id).catch(() => null);
    if (role) {
      return {
        role, settings: existing, shares: listPersonalShares(guild.id, owner.id),
        alreadyHolder: true, target,
      };
    }
  }
  const { role } = await openShare(guild, owner);
  await claimSharedRole(guild, owner.id, target);
  return {
    role, settings: getPersonalRole(guild.id, owner.id),
    shares: listPersonalShares(guild.id, owner.id), alreadyHolder: false, target,
  };
}

export async function closeShare(guild, member, targetId = null) {
  const settings = getPersonalRole(guild.id, member.id);
  if (!settings) throw new BotError('NOT_FOUND', 'You do not have a personal rep role yet.');
  if (targetId) {
    const holder = await guild.members.fetch(targetId).catch(() => null);
    removePersonalShare(guild.id, member.id, targetId);
    const role = settings.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
    if (holder && role && holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', targetId);
      await holder.roles.remove(role, 'Shared personal rep role unshared').catch(() => {});
    }
    logRole(guild, 'Personal rep role unshared',
      `${personLabel(member)} removed ${holder ? personLabel(holder) : `<@${targetId}>`} from their shared personal rep role in **${guild.name}**.`);
    return { removed: targetId };
  }
  const holderCount = listPersonalShares(guild.id, member.id).length;
  await stripRoleFromHolders(guild, settings, false);
  clearPersonalShares(guild.id, member.id);
  upsertPersonalRole(guild.id, member.id, { share_open: 0 });
  logRole(guild, 'Personal rep role unshared',
    `${personLabel(member)} stopped sharing their personal rep role in **${guild.name}** (${holderCount} holder${holderCount === 1 ? '' : 's'} removed).`);
  return { removed: 'all' };
}

export async function claimSharedRole(guild, ownerId, claimer) {
  const settings = getPersonalRole(guild.id, ownerId);
  if (!settings?.role_id) throw new BotError('NOT_FOUND', 'That personal role no longer exists.');
  const limit = tierForMember(guild.id, ownerId).perks.shareSlots;
  const shares = listPersonalShares(guild.id, ownerId);
  const decision = shareDecision({
    ownerId, claimerId: claimer.id, shareOpen: Boolean(settings.share_open),
    active: Boolean(settings.active), removeAfter: settings.remove_after,
    holderCount: shares.length, maxShares: limit,
    alreadyHolder: shares.some((s) => s.user_id === claimer.id),
  });
  if (!decision.ok) {
    if (shares.length >= limit && !decision.reason.includes('already')) {
      throw shareLimitError(guild.id, ownerId, limit);
    }
    throw new BotError('BAD_INPUT', decision.reason);
  }
  const role = await guild.roles.fetch(settings.role_id).catch(() => null);
  if (!role) throw new BotError('NOT_FOUND', 'That personal role no longer exists.');
  markBotAction(guild.id, 'member-role', claimer.id);
  await claimer.roles.add(role, 'Claimed shared personal rep role');
  addPersonalShare(guild.id, ownerId, claimer.id);
  const owner = guild.members.cache.get(ownerId);
  logRole(guild, 'Personal rep role shared',
    `${personLabel(claimer)} now holds ${owner ? personLabel(owner) : `<@${ownerId}>`}'s shared personal rep role <@&${role.id}> in **${guild.name}**.`);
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
  const owner = guild.members.cache.get(ownerId);
  logRole(guild, 'Personal rep role unshared',
    `${personLabel(claimer)} removed ${owner ? personLabel(owner) : `<@${ownerId}>`}'s shared personal rep role in **${guild.name}**.`);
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
  logRole(guild, 'Personal rep role deactivated',
    `<@${userId}> left **${guild.name}**, so their personal rep role was deactivated and unshared.`);
}
