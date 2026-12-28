import { PermissionFlagsBits } from 'discord.js';
import {
  addPersonalAuth, addPersonalShare, clearFgMainsForOwner, clearPersonalAuth,
  clearPersonalShares, deletePersonalRole, getCooldown, getFgMain,
  getGuildSetting, getPersonalRole, getPersonalRoleByRoleId, getPersonalRoleConfig,
  getTagMember, listAllPersonalRoles,
  listPersonalAuth, listPersonalAuthForUser,
  listPersonalRoles, listPersonalShares, listPersonalSharesForUser,
  removePersonalAuth, removePersonalShare, setCooldown, setFgMain,
  updatePersonalShare, upsertPersonalRole, upsertPersonalRoleConfig,
} from './database.js';
import { DEFAULT_AVATAR_COLOR, getMemberAvatarDominantColor } from './avatarColor.js';
import { AuthorizationError, BotError } from './errors.js';
import { primaryGuildState, readPrimaryGuild } from './guildTag.js';
import { canManageRole } from './permissions.js';
import { normalizeHex } from './ui.js';
import { markBotAction } from './botActions.js';
import { personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import { streakSettings, tierForMember } from './streaks.js';
import {
  computeCapabilities, hasEarnedVcPerm, qualifiesSync, vcPermQualifiesEnabled,
} from './capabilities.js';
import {
  confirmedNotRepping, fgGraceMs, fgRetentionMs, formatGrace, reppingSettings,
  sendFgDroppedDm, sendFgGraceWarningDm, sendFgSavedDm,
} from './repping.js';
import {
  findAutoRestoreFgEntry, markIntentionalRoleDeletion, restoreDeletedRole,
  snapshotDeletedRole,
} from './deletedRoles.js';

export { hasEarnedVcPerm, qualifiesSync, vcPermQualifiesEnabled };

export const MAX_GUILD_ROLES = 250;
// Grace is a per-guild setting now (default 0 = instant revocation;
// the old fixed 3 hours is opt-in via /config). See src/repping.js.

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

// FG gate (per Jiah): repping the tag OR an earned VC perm role
// (Top 10 VC / Vanity VC granted by the bot — manual assignment does
// not count). The eligibility helpers live in src/capabilities.js so
// help and execution share them; they are re-exported above.

export const FG_QUALIFY_MESSAGE =
  'FG roles are for members repping the server tag or who earned a VC perm role (Top 10 VC / Vanity VC). Wear the tag or earn VC perms first, then try again.';

export async function memberEligibility(guild, member) {
  const fresh = await guild.members.fetch({ user: member.id, force: true }).catch(() => member);
  const state = primaryGuildState(readPrimaryGuild(fresh), guild.id);
  const stored = getTagMember(guild.id, member.id)?.wearing_state;
  const repping = isEligibleState(state, stored);
  const vcPerm = hasEarnedVcPerm(guild.id, member.id, fresh);
  return { eligible: repping || vcPerm, repping, vcPerm, state, member: fresh };
}

export async function assertEligible(guild, member) {
  const config = personalConfig(guild.id);
  if (!config.enabled) throw new BotError('DISABLED', 'FG roles are turned off in this server. A whitelisted member can enable them in /config.');
  const { eligible, state, member: fresh } = await memberEligibility(guild, member);
  if (!eligible) {
    throw new BotError('NOT_ELIGIBLE', state === 'unknown'
      ? 'Discord has not reported your Server Tag yet. Wear this server\'s tag (or earn a VC perm role), wait a moment, then try again.'
      : FG_QUALIFY_MESSAGE);
  }
  return fresh;
}

function assertBotCanManage(guild) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Roles for FG roles.');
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
    for (const attempt of [candidate, `${candidate} FG`.slice(0, 50)]) {
      try { return validateRoleName(attempt, blocklist); } catch { /* try next */ }
    }
  }
  return 'FG';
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

export const HOLOGRAPHIC_COLORS = Object.freeze({
  primary: '#a9c9ff', secondary: '#ffbbec', tertiary: '#ffc3a0',
});
export function isHolographic(settings) {
  return settings?.color?.toLowerCase() === HOLOGRAPHIC_COLORS.primary
    && settings?.color2?.toLowerCase() === HOLOGRAPHIC_COLORS.secondary;
}
function roleOptions(guild, settings, config) {
  const options = {
    name: settings.name || 'FG',
    hoist: Boolean(settings.hoist) && Boolean(config.allow_hoist),
    // Mentionable stays off unless the member turned it on (tier-gated)
    // and an admin allows it (allow_mentionable defaults off).
    mentionable: Boolean(settings.mentionable) && Boolean(config.allow_mentionable),
    permissions: [],
  };
  if (settings.color2) {
    options.colors = {
      primaryColor: settings.color || '#5865F2',
      secondaryColor: settings.color2,
      ...(isHolographic(settings) ? { tertiaryColor: HOLOGRAPHIC_COLORS.tertiary } : {}),
    };
  } else {
    options.color = settings.color || '#5865F2';
  }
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
    await role.setPosition(target, { reason: 'Position FG role under base role' }).catch(() => {});
  }
}

// Create (on demand) or repair the member's personal role and assign it.
export async function ensurePersonalRole(guild, member, patch = {}) {
  assertBotCanManage(guild);
  const config = personalConfig(guild.id);
  let settings = getPersonalRole(guild.id, member.id);
  if (patch.hoist && !config.allow_hoist) throw new BotError('DISABLED', 'Whitelisted members have disabled hoisted FG roles in this server.');
  if (patch.mentionable && !config.allow_mentionable) throw new BotError('DISABLED', 'Whitelisted members have disabled mentionable FG roles in this server.');
  if ((patch.icon_url || patch.unicode_emoji) && !config.allow_icon) throw new BotError('DISABLED', 'Whitelisted members have disabled FG role icons in this server.');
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
    if (!settings.color) {
      const avatarColor = await getMemberAvatarDominantColor(member).catch(() => null);
      settings = upsertPersonalRole(guild.id, member.id, {
        color: avatarColor ?? DEFAULT_AVATAR_COLOR,
      });
    }
    if (guild.roles.cache.size >= MAX_GUILD_ROLES) {
      throw new BotError('ROLE_LIMIT', `This server has reached Discord's ${MAX_GUILD_ROLES}-role limit, so an FG role cannot be created right now.`);
    }
    markBotAction(guild.id, 'role-create');
    try {
      role = await guild.roles.create({ ...roleOptions(guild, settings, config), reason: `FG role for ${member.user.tag}` });
    } catch (error) {
      // Gradient/holographic needs Enhanced Role Styles; icons need
      // level-2 boosts. Retry solid + iconless rather than failing.
      const opts = roleOptions(guild, settings, config);
      delete opts.icon; delete opts.unicodeEmoji;
      if (opts.colors) { opts.color = opts.colors.primaryColor; delete opts.colors; }
      role = await guild.roles.create({ ...opts, reason: `FG role for ${member.user.tag}` });
    }
    created = true;
    settings = upsertPersonalRole(guild.id, member.id, { role_id: role.id, active: 1, remove_after: null, retained_until: null });
    await positionRole(guild, role, config);
  } else {
    const check = canManageRole(guild, role);
    if (!check.ok) throw new BotError('ROLE_HIERARCHY', check.reason);
    settings = upsertPersonalRole(guild.id, member.id, { active: 1, remove_after: null, retained_until: null });
  }
  const hadRole = member.roles.cache.has(role.id);
  if (!hadRole) {
    markBotAction(guild.id, 'member-role', member.id);
    await member.roles.add(role, 'FG role');
  }
  if (created || !hadRole) {
    logRole(guild, 'FG role granted',
      `${personLabel(member)} was granted their FG role <@&${role.id}> in **${guild.name}**.`,
      [{ name: 'Member', value: `${personLabel(member)}\n<@${member.id}>`, inline: true },
        { name: 'Role', value: `<@&${role.id}>`, inline: true }]);
  }
  return { role, settings };
}

const EDIT_ACTIONS = [
  ['name', 'rename'], ['color', 'color'], ['color2', 'color'], ['icon_url', 'icon'],
  ['unicode_emoji', 'icon'], ['hoist', 'hoist'], ['mentionable', 'mentionable'],
];

export async function editPersonalRole(guild, member, patch, { skipCooldown = false } = {}) {
  const fresh = await assertEligible(guild, member);
  const config = personalConfig(guild.id);
  if (patch.hoist && !config.allow_hoist) throw new BotError('DISABLED', 'Whitelisted members have disabled hoisted FG roles in this server.');
  if (patch.mentionable && !config.allow_mentionable) throw new BotError('DISABLED', 'Whitelisted members have disabled mentionable FG roles in this server.');
  if ((patch.icon_url || patch.unicode_emoji) && !config.allow_icon) throw new BotError('DISABLED', 'Whitelisted members have disabled FG role icons in this server.');
  assertTierPerks(guild.id, member.id, patch, getPersonalRole(guild.id, member.id));
  if (patch.name !== undefined) {
    patch.name = validateRoleName(patch.name, personalAbuseSettings(guild.id).blocklist);
  }
  for (const key of ['color', 'color2']) {
    if (patch[key] !== undefined && patch[key] !== null) {
      const color = normalizeHex(String(patch[key]).startsWith('#') ? patch[key] : `#${patch[key]}`);
      if (!color) throw new BotError('BAD_INPUT', 'Use a hex color like #FF66AA.');
      patch[key] = color;
    }
  }
  const actions = [...new Set(EDIT_ACTIONS.filter(([key]) => key in patch).map(([, action]) => action))];
  if (!skipCooldown) for (const action of actions) assertCooldown(guild.id, member.id, action);
  const { role } = await ensurePersonalRole(guild, fresh, patch);
  const settings = getPersonalRole(guild.id, member.id);
  markBotAction(guild.id, 'role', role.id);
  let styleNote = null;
  try {
    await role.edit({ ...roleOptions(guild, settings, config), reason: 'FG role customized' });
  } catch (error) {
    if (settings.color2) {
      // Enhanced Role Styles perk missing: solid first color, say why.
      const opts = roleOptions(guild, settings, config);
      opts.color = opts.colors.primaryColor; delete opts.colors;
      try {
        await role.edit({ ...opts, reason: 'FG role customized (solid fallback)' });
        styleNote = isHolographic(settings)
          ? `Holographic needs the Enhanced Role Styles perk (3 server boosts on it), so your role is solid ${settings.color} for now.`
          : `Gradients need the Enhanced Role Styles perk (3 server boosts on it), so your role is solid ${settings.color} for now.`;
      } catch { throw error; }
    } else if (settings.icon_url || settings.unicode_emoji) {
      throw new BotError('BAD_INPUT', 'Discord rejected that role icon. Role icons need a level-2 boosted server and a PNG/JPG under 256KB, or use a unicode emoji.');
    } else throw error;
  }
  await positionRole(guild, role, config);
  if (!skipCooldown) for (const action of actions) touchCooldown(guild.id, member.id, action);
  return { role, settings: getPersonalRole(guild.id, member.id), styleNote };
}

export async function resetPersonalRole(guild, member) {
  return editPersonalRole(guild, member, {
    name: safeDefaultRoleName(member, guild.id),
    color: null, color2: null, hoist: 0, mentionable: 0, icon_url: null, unicode_emoji: null,
  }, { skipCooldown: true });
}

async function stripRoleFromHolders(guild, settings, includeOwner = true) {
  if (!settings?.role_id) return 0;
  const role = await guild.roles.fetch(settings.role_id).catch(() => null);
  const holders = [...(includeOwner ? [settings.user_id] : []), ...listPersonalShares(guild.id, settings.user_id).map((s) => s.user_id)];
  let stripped = 0;
  for (const userId of holders) {
    const holder = await guild.members.fetch(userId).catch(() => null);
    if (holder && role && holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', userId);
      const done = await holder.roles.remove(role, 'FG role no longer applies')
        .then(() => true).catch(() => false);
      if (done) stripped++;
    }
  }
  return stripped;
}

// --- Instant repping revocation (phase 7, bleed/greed-style) ---
// A confirmed loss of BOTH qualifications (tag + earned VC perms)
// starts the FG grace (default 3 hours, warning DM sent immediately);
// only when grace expires is FG access dropped. The Discord role object,
// config, share list, and auth list are RETAINED for fgRetentionDays
// (default 30) so re-repping restores the role exactly as it was;
// after retention the role is deleted and shares/auth are cleared.
// fgGraceMinutes = 0 makes FG drop instantly instead.

function ownerLabel(guild, userId) {
  const member = guild.members.cache.get(userId);
  return member ? personLabel(member) : `<@${userId}>`;
}

// Revoke one owner's FG role from everyone and retain it for restore.
export async function revokeFgRole(guild, ownerId, {
  reason = 'stopped repping', now = Date.now(), notifyOwner = true,
} = {}) {
  const settings = getPersonalRole(guild.id, ownerId);
  if (!settings?.active || settings.fg_exempt) return { revoked: false };
  const retainedUntil = now + fgRetentionMs(guild.id);
  const roleName = settings.name ?? null;
  const holderIds = listPersonalShares(guild.id, ownerId).map((s) => s.user_id);
  const stripped = await stripRoleFromHolders(guild, settings);
  for (const share of listPersonalShares(guild.id, ownerId)) {
    updatePersonalShare(guild.id, ownerId, share.user_id,
      { remove_after: null, retained_until: retainedUntil });
  }
  upsertPersonalRole(guild.id, ownerId, {
    active: 0, share_open: 0, remove_after: null, retained_until: retainedUntil,
  });
  logRole(guild, 'FG role revoked',
    `${ownerLabel(guild, ownerId)} ${reason} in **${guild.name}**, so their FG role was removed from everyone (${stripped} holder${stripped === 1 ? '' : 's'}). `
    + `Config and shares are kept for ${reppingSettings(guild.id).fgRetentionDays} days — repping again restores it.`);
  const owner = notifyOwner
    ? await guild.members.fetch(ownerId).catch(() => null) : null;
  if (owner) await sendFgDroppedDm(guild.client ?? null, guild, owner, { roleName });
  for (const holderId of holderIds) {
    const holder = await guild.members.fetch(holderId).catch(() => null);
    if (holder) {
      await sendFgDroppedDm(guild.client ?? null, guild, holder,
        { roleName, holder: true });
    }
  }
  return { revoked: true, stripped, retainedUntil };
}

// Strip one holder's shared-FG assignments (share rows retained).
export async function revokeSharedFgAccess(guild, member, {
  reason = 'stopped repping', now = Date.now(), notify = true,
} = {}) {
  let stripped = 0;
  const retainedUntil = now + fgRetentionMs(guild.id);
  for (const share of listPersonalSharesForUser(guild.id, member.id)) {
    if (share.owner_id === member.id) continue;
    const owner = getPersonalRole(guild.id, share.owner_id);
    if (!owner?.active || !owner.role_id) continue;
    const role = await guild.roles.fetch(owner.role_id).catch(() => null);
    if (role && member.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', member.id);
      const done = await member.roles.remove(role, 'Shared FG role no longer applies')
        .then(() => true).catch(() => false);
      if (done) stripped++;
    }
    updatePersonalShare(guild.id, share.owner_id, member.id,
      { remove_after: null, retained_until: retainedUntil });
  }
  if (stripped) {
    if (notify) await sendFgDroppedDm(guild.client ?? null, guild, member, { holder: true });
    logRole(guild, 'Shared FG access revoked',
      `${personLabel(member)} ${reason} in **${guild.name}**, so ${stripped} shared FG role${stripped === 1 ? ' was' : 's were'} removed. `
      + `Shares are kept for ${reppingSettings(guild.id).fgRetentionDays} days — repping again restores them.`);
  }
  return { stripped };
}

// Central qualification-loss handler. Callers pass tagDropped/vanityDropped
// for the just-confirmed event (the DB tag state may not be updated yet);
// sweeps rely on the stored confirmed state. Unknown data never reaches
// here as a drop, and a member who still qualifies (tag or VC perms)
// keeps everything.
//
// Phase 9: the result always describes the member's FG state (`fg`)
// so the combined drop DM can mention it — newly scheduled grace,
// grace already running from an earlier drop, kept via VC perms, or
// instantly dropped. Before, only a newly scheduled grace produced
// a deadline, so the DM silently omitted the FG role in the other
// cases. `warnSelf: false` suppresses the standalone warning DM to
// the member themselves when the caller sends the combined drop DM
// (holders are still warned individually).
export async function handleFgQualificationLoss(guild, member, {
  tagDropped = false, reason = 'stopped repping', now = Date.now(),
  warnSelf = true,
} = {}) {
  const own = getPersonalRole(guild.id, member.id);
  const ownFg = own?.active && !own.fg_exempt
    ? { roleName: own.name ?? null, holder: false } : null;
  const holderShare = listPersonalSharesForUser(guild.id, member.id)
    .find((share) => share.owner_id !== member.id && !share.retained_until
      && getPersonalRole(guild.id, share.owner_id)?.active);
  const holderFg = !ownFg && holderShare
    ? {
      roleName: getPersonalRole(guild.id, holderShare.owner_id)?.name ?? null,
      holder: true,
    }
    : null;
  const fgBase = ownFg ?? holderFg;
  const vcPerm = hasEarnedVcPerm(guild.id, member.id, member);
  const repping = !tagDropped && !confirmedNotRepping(guild.id, member.id)
    && getTagMember(guild.id, member.id)?.wearing_state === 'wearing';
  if (repping) return { revoked: false, qualified: true, fg: null };
  if (vcPerm) {
    return {
      revoked: false, qualified: true, vcPerm: true,
      fg: fgBase ? { ...fgBase, keptViaVc: true } : null,
    };
  }
  // Only a CONFIRMED drop counts: the event itself, or stored
  // removed/other-guild state. Unknown/no-row never revokes.
  if (!tagDropped && !confirmedNotRepping(guild.id, member.id)) {
    // Vanity/top10 loss with unknown tag state: the member may still be
    // repping (unknown never un-wears), so do not revoke FG access.
    return { revoked: false, qualified: false, unknown: true, fg: null };
  }
  const grace = fgGraceMs(guild.id);
  if (grace > 0) {
    const deadline = now + grace;
    let scheduled = false;
    let fgDeadline = null;
    const warned = new Set();
    const warn = async (target, holder, warnDeadline = deadline) => {
      if (!target || warned.has(`${target.id}:${holder}`)) return;
      warned.add(`${target.id}:${holder}`);
      await sendFgGraceWarningDm(guild.client ?? null, guild, target, {
        deadline: warnDeadline, roleName: own?.name ?? null, holder,
      });
    };
    if (ownFg) {
      if (!own.remove_after) {
        upsertPersonalRole(guild.id, member.id,
          { remove_after: deadline, share_open: 0 });
        scheduled = true;
        fgDeadline = deadline;
        if (warnSelf) await warn(member, false);
        // Holders lose the role too when grace expires: warn them now.
        for (const share of listPersonalShares(guild.id, member.id)) {
          updatePersonalShare(guild.id, member.id, share.user_id,
            { remove_after: deadline });
          const holder = await guild.members.fetch(share.user_id).catch(() => null);
          await warn(holder, true);
        }
      } else {
        // Grace already running from an earlier drop: report the
        // existing deadline so the DM still mentions the FG role.
        fgDeadline = own.remove_after;
      }
    }
    for (const share of listPersonalSharesForUser(guild.id, member.id)) {
      if (share.owner_id === member.id || share.retained_until) continue;
      const owner = getPersonalRole(guild.id, share.owner_id);
      if (!owner?.active) continue;
      if (!share.remove_after) {
        updatePersonalShare(guild.id, share.owner_id, member.id,
          { remove_after: deadline });
        scheduled = true;
        if (!ownFg && !fgDeadline) fgDeadline = deadline;
        if (warnSelf) await warn(member, true);
      } else if (!ownFg && !fgDeadline) {
        fgDeadline = share.remove_after;
      }
    }
    if (scheduled) {
      logRole(guild, 'FG role expiring',
        `${personLabel(member)} ${reason} in **${guild.name}**. Their FG role drops in ${formatGrace(reppingSettings(guild.id).fgGraceMinutes)} unless they rep again or re-qualify via VC perms. Warning DM sent.`);
    }
    return {
      revoked: false, scheduled, deadline: fgDeadline,
      alreadyInGrace: Boolean(fgBase && fgDeadline && !scheduled),
      fg: fgBase && fgDeadline ? { ...fgBase, deadline: fgDeadline } : null,
      fgGraceMinutes: reppingSettings(guild.id).fgGraceMinutes,
    };
  }
  const ownerResult = ownFg
    ? await revokeFgRole(guild, member.id, { reason, now, notifyOwner: warnSelf })
    : { revoked: false };
  const holderResult = await revokeSharedFgAccess(guild, member,
    { reason, now, notify: warnSelf });
  const revoked = ownerResult.revoked || holderResult.stripped > 0;
  return {
    revoked, ...ownerResult, ...holderResult,
    fg: fgBase && revoked ? { ...fgBase, dropped: true } : null,
  };
}

// Back-compat name: schedule (grace) or instantly revoke (default).
export async function schedulePersonalRemoval(guild, member, options = {}) {
  if (typeof guild === 'string') return { revoked: false }; // old signature guard
  return handleFgQualificationLoss(guild, member, { tagDropped: true, ...options });
}

export async function restorePersonalRole(guild, member) {
  const settings = getPersonalRole(guild.id, member.id);
  if (!personalConfig(guild.id).enabled) return null;
  if (!settings || (!settings.active && !settings.remove_after
    && !(settings.retained_until && settings.retained_until > Date.now()))) {
    // Deleted-role cache auto-restore (never for intentional deletes).
    const { eligible } = await memberEligibility(guild, member);
    if (!eligible) return null;
    const entry = findAutoRestoreFgEntry(guild.id, member.id);
    if (!entry) return null;
    const { role } = await restoreDeletedRole(guild, entry, { auto: true });
    // Holders only keep access if they still qualify themselves.
    for (const share of listPersonalShares(guild.id, member.id)) {
      const holder = await guild.members.fetch(share.user_id).catch(() => null);
      if (holder && !qualifiesSync(guild.id, share.user_id, holder)
        && holder.roles.cache.has(role.id)) {
        markBotAction(guild.id, 'member-role', holder.id);
        await holder.roles.remove(role, 'Shared FG role holder not repping').catch(() => {});
        updatePersonalShare(guild.id, member.id, share.user_id, {
          retained_until: Date.now() + fgRetentionMs(guild.id),
        });
      }
    }
    logRole(guild, 'FG role auto-restored',
      `${personLabel(member)} is repping again in **${guild.name}**, so their deleted FG role <@&${role.id}> was brought back from the cache with its shares.`);
    return role;
  }
  // Only restore roles that are active, in grace, or retained after a
  // revocation — never resurrect one deleted/left behind manually.
  if (!settings.active && !settings.remove_after
    && !(settings.retained_until && settings.retained_until > Date.now())) return null;
  const { eligible } = await memberEligibility(guild, member);
  if (!eligible) return null;
  const wasRetained = Boolean(settings.retained_until) || !settings.active;
  const wasInGrace = Boolean(settings.remove_after);
  const { role } = await ensurePersonalRole(guild, member,
    { remove_after: null, retained_until: null });
  let restoredHolders = 0;
  for (const share of listPersonalShares(guild.id, member.id)) {
    const holder = await guild.members.fetch(share.user_id).catch(() => null);
    if (!holder) continue;
    // Holders only come back if they still qualify themselves.
    if (!qualifiesSync(guild.id, share.user_id, holder)) continue;
    if (share.remove_after) {
      await sendFgSavedDm(guild.client ?? null, guild, holder,
        { roleName: settings.name ?? null, holder: true });
    }
    updatePersonalShare(guild.id, member.id, share.user_id,
      { remove_after: null, retained_until: null });
    if (!holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', holder.id);
      const done = await holder.roles.add(role, 'Shared FG role restored')
        .then(() => true).catch(() => false);
      if (done) restoredHolders++;
    }
  }
  if (listPersonalShares(guild.id, member.id).length) {
    upsertPersonalRole(guild.id, member.id, { share_open: 1 });
  }
  if (wasInGrace) {
    await sendFgSavedDm(guild.client ?? null, guild, member,
      { roleName: settings.name ?? null });
    logRole(guild, 'FG role saved',
      `${personLabel(member)} repped again in **${guild.name}** before the FG grace deadline, so their FG role <@&${role.id}> stays.`);
  }
  if (wasRetained) {
    logRole(guild, 'FG role restored',
      `${personLabel(member)} is repping again in **${guild.name}**, so their FG role <@&${role.id}> was restored`
      + `${restoredHolders ? ` for them and ${restoredHolders} holder${restoredHolders === 1 ? '' : 's'}` : ''}.`);
  }
  return role;
}

// Restore shared FG roles a member holds (after they re-qualify).
export async function restoreSharedFgRoles(guild, member) {
  if (!qualifiesSync(guild.id, member.id, member)) return { restored: 0 };
  let restored = 0;
  for (const share of listPersonalSharesForUser(guild.id, member.id)) {
    if (share.owner_id === member.id) continue;
    const owner = getPersonalRole(guild.id, share.owner_id);
    if (!owner?.active || !owner.role_id) continue;
    const role = await guild.roles.fetch(owner.role_id).catch(() => null);
    if (!role) continue;
    if (share.remove_after) {
      await sendFgSavedDm(guild.client ?? null, guild, member,
        { roleName: owner.name ?? null, holder: true });
    }
    updatePersonalShare(guild.id, share.owner_id, member.id,
      { remove_after: null, retained_until: null });
    if (!member.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', member.id);
      const done = await member.roles.add(role, 'Shared FG role restored')
        .then(() => true).catch(() => false);
      if (done) restored++;
    }
  }
  if (restored) {
    logRole(guild, 'Shared FG access restored',
      `${personLabel(member)} is repping again in **${guild.name}**, so ${restored} shared FG role${restored === 1 ? ' was' : 's were'} restored.`);
  }
  return { restored };
}

async function cleanupRetainedFgRole(guild, settings, now) {
  // Retention over: delete the Discord role, clear shares/auth/mains,
  // and drop the row. Only the tracked FG role is ever deleted.
  if (settings.role_id) {
    const role = await guild.roles.fetch(settings.role_id).catch(() => null);
    if (role) {
      if (!canManageRole(guild, role).ok) return false; // retry next sweep
      // Through the deleted-role cache: re-repping can auto-restore it.
      await snapshotDeletedRole(guild, role, { source: 'fg-retention' }).catch(() => null);
      markBotAction(guild.id, 'role-delete', role.id);
      const deleted = await role.delete('FG role retention expired (owner stopped repping)')
        .then(() => true).catch(() => false);
      if (!deleted) return false;
    }
  }
  clearFgMainsForOwner(guild.id, settings.user_id);
  deletePersonalRole(guild.id, settings.user_id); // clears shares + auth
  logRole(guild, 'FG role cleaned up',
    `${ownerLabel(guild, settings.user_id)}'s retained FG role in **${guild.name}** was deleted after the ${reppingSettings(guild.id).fgRetentionDays}-day retention window.`);
  void now;
  return true;
}

export async function expirePersonalRoles(client, now = Date.now()) {
  // Qualification sweep (missed-event backstop): confirmed-unqualified
  // owners/holders are revoked instantly (default) or enter the opt-in
  // grace; re-qualifying cancels grace. Unknown tag data never revokes.
  for (const row of listAllPersonalRoles()) {
    if (!client.guilds.cache.has(row.guild_id)) continue;
    const guild = client.guilds.cache.get(row.guild_id);
    if (!row.active) {
      if (row.retained_until && row.retained_until <= now && !row.fg_exempt) {
        await cleanupRetainedFgRole(guild, row, now).catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: row.user_id, action: 'retention-cleanup', outcome: 'failed', error: error.message });
        });
      }
      continue;
    }
    if (row.fg_exempt) continue;
    const member = guild.members.cache.get(row.user_id) ?? null;
    if (qualifiesSync(row.guild_id, row.user_id, member)) {
      if (row.remove_after) {
        upsertPersonalRole(row.guild_id, row.user_id, { remove_after: null });
        const owner = member ?? await guild.members.fetch(row.user_id).catch(() => null);
        if (owner) {
          await sendFgSavedDm(guild.client ?? null, guild, owner,
            { roleName: row.name ?? null });
        }
        logRole(guild, 'FG role saved',
          `${ownerLabel(guild, row.user_id)} re-qualified in **${guild.name}** before the FG grace deadline, so their FG role stays.`);
      }
      continue;
    }
    if (!confirmedNotRepping(row.guild_id, row.user_id)) continue; // unknown: wait
    const grace = fgGraceMs(row.guild_id);
    if (row.remove_after && row.remove_after <= now) {
      await revokeFgRole(guild, row.user_id,
        { reason: 'stopped repping and the grace period expired', now })
        .catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: row.user_id, action: 'expire', outcome: 'failed', error: error.message });
        });
    } else if (!row.remove_after && grace <= 0) {
      await revokeFgRole(guild, row.user_id, { reason: 'stopped repping', now })
        .catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: row.user_id, action: 'revoke-sweep', outcome: 'failed', error: error.message });
        });
    } else if (!row.remove_after) {
      const deadline = now + grace;
      upsertPersonalRole(row.guild_id, row.user_id,
        { remove_after: deadline, share_open: 0 });
      const owner = member ?? await guild.members.fetch(row.user_id).catch(() => null);
      if (owner) {
        await sendFgGraceWarningDm(guild.client ?? null, guild, owner,
          { deadline, roleName: row.name ?? null });
      }
      for (const share of listPersonalShares(guild.id, row.user_id)) {
        updatePersonalShare(guild.id, row.user_id, share.user_id,
          { remove_after: deadline });
        const holder = await guild.members.fetch(share.user_id).catch(() => null);
        if (holder) {
          await sendFgGraceWarningDm(guild.client ?? null, guild, holder,
            { deadline, roleName: row.name ?? null, holder: true });
        }
      }
      logRole(guild, 'FG role expiring',
        `${ownerLabel(guild, row.user_id)} stopped repping in **${guild.name}**. Their FG role drops in ${formatGrace(reppingSettings(guild.id).fgGraceMinutes)} unless they rep again or re-qualify via VC perms. Warning DM sent.`);
    }
  }
  // Holder shares: grace expiry strips + retains; retention expiry
  // deletes the share row. Confirmed-unqualified holders with no grace
  // are stripped by the same sweep.
  for (const row of listAllPersonalRoles()) {
    if (!row.active || !client.guilds.cache.has(row.guild_id)) continue;
    const guild = client.guilds.cache.get(row.guild_id);
    for (const share of listPersonalShares(guild.id, row.user_id)) {
      if (share.user_id === row.user_id) continue;
      if (share.retained_until && share.retained_until <= now) {
        removePersonalShare(guild.id, row.user_id, share.user_id);
        continue;
      }
      if (share.retained_until) continue; // already stripped
      const holder = guild.members.cache.get(share.user_id) ?? null;
      if (qualifiesSync(guild.id, share.user_id, holder)) {
        // Only cancel holder grace if the owner is not still in grace
        // (owner expiry strips everyone regardless of holder status).
        if (share.remove_after && !row.remove_after) {
          updatePersonalShare(guild.id, row.user_id, share.user_id, { remove_after: null });
          if (holder) {
            await sendFgSavedDm(guild.client ?? null, guild, holder,
              { roleName: row.name ?? null, holder: true });
          }
        }
        continue;
      }
      if (!confirmedNotRepping(guild.id, share.user_id)) continue;
      const grace = fgGraceMs(guild.id);
      if ((share.remove_after && share.remove_after <= now)
        || (!share.remove_after && grace <= 0)) {
        if (holder) {
          await revokeSharedFgAccess(guild, holder, { now }).catch(() => {});
        } else {
          updatePersonalShare(guild.id, row.user_id, share.user_id, {
            remove_after: null, retained_until: now + fgRetentionMs(guild.id),
          });
        }
      } else if (!share.remove_after) {
        const deadline = now + grace;
        updatePersonalShare(guild.id, row.user_id, share.user_id,
          { remove_after: deadline });
        if (holder) {
          await sendFgGraceWarningDm(guild.client ?? null, guild, holder,
            { deadline, roleName: row.name ?? null, holder: true });
        }
      }
    }
  }
}

export async function deleteOwnPersonalRole(guild, member) {
  const settings = getPersonalRole(guild.id, member.id);
  if (!settings) throw new BotError('NOT_FOUND', 'You do not have an FG role yet. Create one with ,fg create.');
  await stripRoleFromHolders(guild, settings);
  if (settings.role_id) {
    const role = await guild.roles.fetch(settings.role_id).catch(() => null);
    if (role && canManageRole(guild, role).ok) {
      markIntentionalRoleDeletion(guild.id, role.id);
      markBotAction(guild.id, 'role-delete', role.id);
      await role.delete('Owner deleted their FG role').catch(() => {});
    }
  }
  clearFgMainsForOwner(guild.id, member.id);
  deletePersonalRole(guild.id, member.id);
  logRole(guild, 'FG role deleted',
    `${personLabel(member)} deleted their FG role in **${guild.name}**.`);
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
    : ' A whitelisted member can raise the max shares in /config.';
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
  if (target.user?.bot) throw new BotError('BAD_INPUT', `${personLabel(target)} is a bot/app and cannot hold a shared FG role.`);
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
  if (!settings) throw new BotError('NOT_FOUND', 'You do not have an FG role yet.');
  if (targetId) {
    const holder = await guild.members.fetch(targetId).catch(() => null);
    removePersonalShare(guild.id, member.id, targetId);
    const role = settings.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
    if (holder && role && holder.roles.cache.has(role.id)) {
      markBotAction(guild.id, 'member-role', targetId);
      await holder.roles.remove(role, 'Shared FG role unshared').catch(() => {});
    }
    logRole(guild, 'FG role unshared',
      `${personLabel(member)} removed ${holder ? personLabel(holder) : `<@${targetId}>`} from their shared FG role in **${guild.name}**.`);
    return { removed: targetId };
  }
  const holderCount = listPersonalShares(guild.id, member.id).length;
  await stripRoleFromHolders(guild, settings, false);
  clearPersonalShares(guild.id, member.id);
  upsertPersonalRole(guild.id, member.id, { share_open: 0 });
  logRole(guild, 'FG role unshared',
    `${personLabel(member)} stopped sharing their FG role in **${guild.name}** (${holderCount} holder${holderCount === 1 ? '' : 's'} removed).`);
  return { removed: 'all' };
}

export async function claimSharedRole(guild, ownerId, claimer) {
  const settings = getPersonalRole(guild.id, ownerId);
  if (!settings?.role_id) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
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
  if (!role) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
  markBotAction(guild.id, 'member-role', claimer.id);
  await claimer.roles.add(role, 'Accepted shared FG role');
  addPersonalShare(guild.id, ownerId, claimer.id);
  const owner = guild.members.cache.get(ownerId);
  logRole(guild, 'FG role shared',
    `${personLabel(claimer)} now holds ${owner ? personLabel(owner) : `<@${ownerId}>`}'s shared FG role <@&${role.id}> in **${guild.name}**.`);
  return role;
}

export async function unclaimSharedRole(guild, ownerId, claimer) {
  const settings = getPersonalRole(guild.id, ownerId);
  removePersonalShare(guild.id, ownerId, claimer.id);
  const role = settings?.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
  if (role && claimer.roles.cache.has(role.id)) {
    markBotAction(guild.id, 'member-role', claimer.id);
    await claimer.roles.remove(role, 'Removed shared FG role');
  }
  const owner = guild.members.cache.get(ownerId);
  logRole(guild, 'FG role unshared',
    `${personLabel(claimer)} removed ${owner ? personLabel(owner) : `<@${ownerId}>`}'s shared FG role in **${guild.name}**.`);
  return role;
}

// Role deleted in Discord / owner left: keep settings, drop assignment+shares.
export async function handlePersonalRoleDeleted(guild, roleId) {
  const settings = getPersonalRoleByRoleId(guild.id, roleId);
  if (!settings) return false;
  clearPersonalShares(guild.id, settings.user_id);
  clearPersonalAuth(guild.id, settings.user_id);
  clearFgMainsForOwner(guild.id, settings.user_id);
  upsertPersonalRole(guild.id, settings.user_id, { role_id: null, active: 0, share_open: 0, remove_after: null, retained_until: null });
  return true;
}

export async function handleOwnerLeft(guild, userId) {
  const settings = getPersonalRole(guild.id, userId);
  if (!settings) return;
  await stripRoleFromHolders(guild, settings);
  clearPersonalShares(guild.id, userId);
  upsertPersonalRole(guild.id, userId, { active: 0, share_open: 0, remove_after: null, retained_until: null });
  logRole(guild, 'FG role deactivated',
    `<@${userId}> left **${guild.name}**, so their FG role was deactivated and unshared.`);
}

// --- FG role setup (ported from jonahxk8/guard) ---
// Command surface is /fg + ,fg only. Eligibility to own = wearing the
// server tag or earned VC perms; whitelisted members get overrides.
// One OWNED FG role per member; several held (shared) roles are fine.
export const MAX_AUTH_SHARERS = 5;
export const FG_SHARE_TIMEOUT_MS = 5 * 60 * 1000;

// FG admin = whitelisted (server owner, OWNER_ID, guard allowlist,
// trusted roles). Discord Administrator / Manage Server alone grants
// nothing. Name kept for existing callers; see src/capabilities.js.
export function isFgAdmin(guild, member) {
  if (!guild || !member) return false;
  return computeCapabilities(guild, member).whitelisted;
}

export function parseFgColor(input) {
  let hex = String(input ?? '').trim().toLowerCase();
  if (hex.startsWith('0x')) hex = hex.slice(2);
  else if (hex.startsWith('#')) hex = hex.slice(1);
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
  if (/^[0-9a-f]{3}$/.test(hex)) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return null;
}

export function splitColorTokens(input) {
  return String(input ?? '').split(/[\s,]+/).map((t) => t.trim()).filter(Boolean);
}

function matchOneColor(tokens, start) {
  const token = tokens[start]?.toLowerCase();
  if (!token) return null;
  if (token === 'holographic' || token === 'holo') return { holographic: true };
  if (token === 'dominant') return { dominant: true };
  if (token === 'random') {
    return { hex: `#${Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, '0')}` };
  }
  const parsed = parseFgColor(token);
  return parsed ? { hex: parsed } : null;
}

// One color = solid, two = gradient, holographic/dominant on their own,
// random = random hex, clear/default = avatar color. >2 is an error.
export function parseFgColorSpec(input) {
  const tokens = splitColorTokens(input);
  if (!tokens.length) return null;
  if (tokens.length === 1 && ['clear', 'default', 'none'].includes(tokens[0].toLowerCase())) {
    return { kind: 'dominant', primary: '', secondary: null };
  }
  const first = matchOneColor(tokens, 0);
  if (!first) return null;
  if (first.holographic) {
    if (tokens.length > 1) return null;
    return { kind: 'holographic', primary: HOLOGRAPHIC_COLORS.primary, secondary: HOLOGRAPHIC_COLORS.secondary };
  }
  if (first.dominant) {
    if (tokens.length > 1) return null;
    return { kind: 'dominant', primary: '', secondary: null };
  }
  const second = matchOneColor(tokens, 1);
  if (second) {
    if (second.holographic || second.dominant || tokens.length > 2) return null;
    return { kind: 'gradient', primary: first.hex, secondary: second.hex };
  }
  if (tokens.length > 1) return null;
  return { kind: 'solid', primary: first.hex, secondary: null };
}

export async function applyFgColor(guild, member, specInput) {
  const choice = parseFgColorSpec(specInput);
  if (!choice) {
    throw new BotError('BAD_INPUT',
      'Use one hex color, two for a gradient (e.g. ,fg color #ff0000 #0000ff), or random / holographic / dominant.');
  }
  let primary = choice.primary;
  let note = null;
  if (choice.kind === 'dominant') {
    const avatarColor = await getMemberAvatarDominantColor(member).catch(() => null);
    primary = avatarColor ?? DEFAULT_AVATAR_COLOR;
    note = avatarColor
      ? 'It matches your profile picture.'
      : `The bot couldn't read your profile picture, so it used ${DEFAULT_AVATAR_COLOR} instead.`;
  }
  const result = await editPersonalRole(guild, member, {
    color: primary, color2: choice.secondary,
  });
  return { ...result, choice: { ...choice, primary }, note };
}

export function fgBaseRoleId(guildId) {
  return personalConfig(guildId).anchor_role_id ?? null;
}

export async function setFgBaseRole(guild, actor, role) {
  if (!isFgAdmin(guild, actor)) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can set the FG base role.');
  }
  if (!role || role.id === guild.id || role.managed) {
    throw new BotError('BAD_INPUT', "That role can't be the FG base role.");
  }
  if (getPersonalRoleByRoleId(guild.id, role.id)) {
    throw new BotError('BAD_INPUT', "An FG role can't be the FG base role.");
  }
  upsertPersonalRoleConfig(guild.id, { anchor_role_id: role.id });
  const me = guild.members.me;
  const warning = me && me.roles.highest.position <= role.position
    ? " Warning: move the bot's role above the base role, or FG roles may not sit under it."
    : '';
  logRole(guild, 'FG base role set',
    `${personLabel(actor)} set <@&${role.id}> as the FG base role in **${guild.name}**. FG roles sit just under it.`);
  return { role, warning };
}

// Slot rule: one owned FG role. Pure decision for tests.
export function fgSlotDecision({ existing, targetIsSelf }) {
  if (existing?.role_id && existing.active) {
    return {
      ok: false,
      reason: targetIsSelf
        ? 'You already own an FG role — use ,fg rename or ,fg remove first.'
        : 'They already own an FG role — use ,fg remove first.',
    };
  }
  return { ok: true };
}

export async function createFgRoleFor(guild, actor, target, name) {
  const forSelf = actor.id === target.id;
  if (!forSelf && !isFgAdmin(guild, actor)) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can create an FG role for someone else.');
  }
  if (target.user?.bot) throw new BotError('BAD_INPUT', `${personLabel(target)} is a bot/app and cannot own an FG role.`);
  const existing = getPersonalRole(guild.id, target.id);
  const slot = fgSlotDecision({ existing, targetIsSelf: forSelf });
  if (!slot.ok) throw new BotError('BAD_INPUT', slot.reason);
  // Tag-wearer eligibility; admins may override for a named member.
  if (!(isFgAdmin(guild, actor) && !forSelf)) await assertEligible(guild, target);
  else if (!personalConfig(guild.id).enabled) {
    throw new BotError('DISABLED', 'FG roles are turned off in this server. A whitelisted member can enable them in /config.');
  }
  const patch = {};
  if (name) patch.name = name;
  // Admin override for a non-qualifier: exempt from repping revocation.
  if (!forSelf && isFgAdmin(guild, actor) && !qualifiesSync(guild.id, target.id, target)) {
    patch.fg_exempt = 1;
  }
  const { role, settings } = await ensurePersonalRole(guild, target, patch);
  if (!getFgMain(guild.id, target.id)) setFgMain(guild.id, target.id, target.id);
  return { role, settings, forSelf };
}

export async function addExistingFgRole(guild, actor, role, target) {
  if (!isFgAdmin(guild, actor)) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can add an existing role as an FG role.');
  }
  if (!role || role.id === guild.id || role.managed) {
    throw new BotError('BAD_INPUT', "That role can't be an FG role.");
  }
  if (role.id === fgBaseRoleId(guild.id)) {
    throw new BotError('BAD_INPUT', "The FG base role can't be an FG role itself.");
  }
  if (role.permissions?.has(PermissionFlagsBits.Administrator)) {
    throw new BotError('BAD_INPUT', "That role has Administrator, so it can't be an FG role.");
  }
  const existingOwner = getPersonalRoleByRoleId(guild.id, role.id);
  if (existingOwner) throw new BotError('BAD_INPUT', `<@&${role.id}> is already an FG role.`);
  if (target.user?.bot) throw new BotError('BAD_INPUT', `${personLabel(target)} is a bot/app and cannot own an FG role.`);
  const existing = getPersonalRole(guild.id, target.id);
  const slot = fgSlotDecision({ existing, targetIsSelf: actor.id === target.id });
  if (!slot.ok) throw new BotError('BAD_INPUT', slot.reason);
  const check = canManageRole(guild, role);
  if (!check.ok) throw new BotError('ROLE_HIERARCHY', check.reason);
  const alreadyHas = target.roles.cache.has(role.id);
  if (!alreadyHas) {
    markBotAction(guild.id, 'member-role', target.id);
    await target.roles.add(role, `FG role added by ${actor.id} for ${target.id}`);
  }
  const settings = upsertPersonalRole(guild.id, target.id, {
    role_id: role.id, name: role.name, active: 1, remove_after: null, retained_until: null,
    fg_exempt: qualifiesSync(guild.id, target.id, target) ? 0 : 1,
    color: role.hexColor && role.hexColor !== '#000000' ? role.hexColor : existing?.color ?? null,
  });
  if (!getFgMain(guild.id, target.id)) setFgMain(guild.id, target.id, target.id);
  logRole(guild, 'FG role added',
    `${personLabel(actor)} made <@&${role.id}> ${personLabel(target)}'s FG role in **${guild.name}**.`);
  return { role, settings };
}

// Which FG role a share/kick/members/auth command acts on: own first,
// else the one authorised role; several + owns none = error naming them.
export function resolveShareOwner({ ownOwnerId, authOwnerIds = [] }) {
  if (ownOwnerId) return { ownerId: ownOwnerId };
  const unique = [...new Set(authOwnerIds)];
  if (unique.length === 1) return { ownerId: unique[0] };
  if (unique.length > 1) return { error: 'multiple', ownerIds: unique };
  return { error: 'none' };
}

export function shareableOwnerFor(guild, member) {
  const own = getPersonalRole(guild.id, member.id);
  const ownOwnerId = own?.role_id && own.active ? member.id : null;
  const authOwnerIds = listPersonalAuthForUser(guild.id, member.id)
    .map((row) => row.owner_id)
    .filter((ownerId) => {
      const row = getPersonalRole(guild.id, ownerId);
      return row?.role_id && row.active;
    });
  const resolved = resolveShareOwner({ ownOwnerId, authOwnerIds });
  if (resolved.error === 'multiple') {
    const names = resolved.ownerIds.map((ownerId) => {
      const row = getPersonalRole(guild.id, ownerId);
      return row?.role_id ? `<@&${row.role_id}>` : 'an FG role';
    }).join(', ');
    throw new BotError('BAD_INPUT',
      `You can share more than one FG role (${names}) and own none, so the bot can't pick one for you.`);
  }
  if (resolved.error === 'none') {
    throw new BotError('NOT_FOUND',
      "You don't have an FG role to share yet — wear the server tag and run ,fg create.");
  }
  return resolved.ownerId;
}

export function assertCanShareFg(guild, member, ownerId) {
  if (member.id === ownerId || isFgAdmin(guild, member)) return;
  const authed = listPersonalAuth(guild.id, ownerId).some((row) => row.user_id === member.id);
  if (!authed) {
    throw new BotError('MISSING_PERMISSION', "You aren't authorised to share that FG role.");
  }
}

// Validate a share offer before posting it (FG offer flow).
export function prepareShareOffer(guild, sharer, recipient) {
  if (!recipient) throw new BotError('BAD_INPUT', 'Tell me who to share with: @mention, username, display name, or user ID.');
  if (recipient.user?.bot) throw new BotError('BAD_INPUT', `${personLabel(recipient)} is a bot/app and cannot hold a shared FG role.`);
  const ownerId = isFgAdmin(guild, sharer) && !getPersonalRole(guild.id, sharer.id)?.role_id
    && listPersonalAuthForUser(guild.id, sharer.id).length === 0
    ? null : shareableOwnerFor(guild, sharer);
  if (!ownerId) {
    throw new BotError('NOT_FOUND', "You don't have an FG role to share yet — wear the server tag and run ,fg create.");
  }
  assertCanShareFg(guild, sharer, ownerId);
  if (!isFgAdmin(guild, sharer) && !qualifiesSync(guild.id, sharer.id, sharer)) {
    throw new BotError('NOT_ELIGIBLE',
      'You are not repping right now, so you cannot share FG roles. ' + FG_QUALIFY_MESSAGE);
  }
  if (recipient.id === ownerId) throw new BotError('BAD_INPUT', 'That is their own FG role — they already have it.');
  const settings = getPersonalRole(guild.id, ownerId);
  if (!settings?.role_id || !settings.active) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
  if (settings.remove_after) {
    throw new BotError('BAD_INPUT', 'The owner is no longer repping the tag, so this role cannot be shared right now.');
  }
  if (!qualifiesSync(guild.id, recipient.id, recipient)) {
    throw new BotError('NOT_ELIGIBLE',
      `${personLabel(recipient)} can't hold an FG role yet. ${FG_QUALIFY_MESSAGE}`);
  }
  const shares = listPersonalShares(guild.id, ownerId);
  if (shares.some((s) => s.user_id === recipient.id)) {
    throw new BotError('BAD_INPUT', `${personLabel(recipient)} already holds that FG role.`);
  }
  const limit = tierForMember(guild.id, ownerId).perks.shareSlots;
  if (shares.length >= limit) throw shareLimitError(guild.id, ownerId, limit);
  const role = guild.roles.cache.get(settings.role_id);
  if (!role) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
  const owner = guild.members.cache.get(ownerId);
  return { ownerId, owner, role, settings };
}

export async function acceptShareOffer(guild, ownerId, recipient, sharerId) {
  // Re-check at click time: the sharer must still be allowed to share
  // this role (owner, still authed, or whitelisted).
  if (sharerId && sharerId !== ownerId
    && !listPersonalAuth(guild.id, ownerId).some((row) => row.user_id === sharerId)) {
    const sharer = await guild.members.fetch(sharerId).catch(() => null);
    if (!sharer || !isFgAdmin(guild, sharer)) {
      throw new BotError('MISSING_PERMISSION', 'This FG role offer is no longer valid.');
    }
  }
  // Re-check at click time: tag or earned VC perm required.
  const { eligible } = await memberEligibility(guild, recipient);
  if (!eligible) throw new BotError('NOT_ELIGIBLE', FG_QUALIFY_MESSAGE);
  const settings = getPersonalRole(guild.id, ownerId);
  if (!settings?.role_id || !settings.active) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
  if (settings.remove_after) {
    throw new BotError('BAD_INPUT', 'The owner is no longer repping the tag, so this role cannot be claimed.');
  }
  const shares = listPersonalShares(guild.id, ownerId);
  if (shares.some((s) => s.user_id === recipient.id)) {
    throw new BotError('BAD_INPUT', 'You already have this shared FG role.');
  }
  const limit = tierForMember(guild.id, ownerId).perks.shareSlots;
  if (shares.length >= limit) throw shareLimitError(guild.id, ownerId, limit);
  const role = await guild.roles.fetch(settings.role_id).catch(() => null);
  if (!role) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
  const hadMain = getFgMain(guild.id, recipient.id);
  markBotAction(guild.id, 'member-role', recipient.id);
  await recipient.roles.add(role, 'Accepted shared FG role');
  addPersonalShare(guild.id, ownerId, recipient.id);
  upsertPersonalRole(guild.id, ownerId, { share_open: 1 });
  if (!hadMain) setFgMain(guild.id, recipient.id, ownerId);
  const owner = guild.members.cache.get(ownerId);
  logRole(guild, 'FG role shared',
    `${personLabel(recipient)} accepted ${owner ? personLabel(owner) : `<@${ownerId}>`}'s FG role <@&${role.id}> in **${guild.name}**.`);
  return { role, owner, hadMain: hadMain && hadMain !== ownerId ? hadMain : null, sharerId };
}

export async function kickFromFgRole(guild, actor, target) {
  const ownerId = shareableOwnerFor(guild, actor);
  assertCanShareFg(guild, actor, ownerId);
  if (target.id === ownerId) throw new BotError('BAD_INPUT', "You can't kick the FG role owner.");
  if (target.id === actor.id) throw new BotError('BAD_INPUT', 'Use ,fg drop to give back your own role.');
  const settings = getPersonalRole(guild.id, ownerId);
  const role = settings?.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
  if (!role) throw new BotError('NOT_FOUND', 'That FG role no longer exists.');
  const wasHolder = listPersonalShares(guild.id, ownerId).some((s) => s.user_id === target.id);
  if (!wasHolder && !target.roles.cache.has(role.id)) {
    throw new BotError('BAD_INPUT', `${personLabel(target)} doesn't have <@&${role.id}>.`);
  }
  removePersonalShare(guild.id, ownerId, target.id);
  if (target.roles.cache.has(role.id)) {
    markBotAction(guild.id, 'member-role', target.id);
    await target.roles.remove(role, `FG role kicked by ${actor.id}`);
  }
  // Auth is kept; main repairs to own/next held role.
  repairFgMain(guild, target);
  logRole(guild, 'FG role kick',
    `${personLabel(actor)} removed ${personLabel(target)} from the FG role <@&${role.id}> in **${guild.name}**.`);
  return { role, ownerId };
}

export async function dropFgRole(guild, member, ownerIdHint = null) {
  const held = listPersonalSharesForUser(guild.id, member.id)
    .filter((s) => s.owner_id !== member.id);
  if (!held.length) {
    if (getPersonalRole(guild.id, member.id)?.role_id) {
      throw new BotError('BAD_INPUT', "That's your own FG role — use ,fg remove to delete it.");
    }
    throw new BotError('NOT_FOUND', "You don't have a shared FG role to drop.");
  }
  const share = ownerIdHint ? held.find((s) => s.owner_id === ownerIdHint) : held[0];
  if (!share) throw new BotError('NOT_FOUND', "You don't hold that FG role.");
  const settings = getPersonalRole(guild.id, share.owner_id);
  const role = settings?.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
  removePersonalShare(guild.id, share.owner_id, member.id);
  if (role && member.roles.cache.has(role.id)) {
    markBotAction(guild.id, 'member-role', member.id);
    await member.roles.remove(role, 'FG role dropped');
  }
  repairFgMain(guild, member);
  logRole(guild, 'FG role dropped',
    `${personLabel(member)} dropped the shared FG role ${role ? `<@&${role.id}>` : ''} in **${guild.name}**.`);
  return { role, ownerId: share.owner_id, remaining: held.length - 1 };
}

export function repairFgMain(guild, member) {
  const main = getFgMain(guild.id, member.id);
  const heldOwners = listPersonalRoles(guild.id)
    .filter((row) => row.role_id && row.active && member.roles.cache.has(row.role_id))
    .map((row) => row.user_id);
  if (main && heldOwners.includes(main)) return main;
  const own = getPersonalRole(guild.id, member.id);
  const next = own?.role_id && heldOwners.includes(member.id)
    ? member.id : heldOwners.sort()[0] ?? null;
  setFgMain(guild.id, member.id, next);
  return next;
}

export function fgMembersList(guild, ownerId) {
  const settings = getPersonalRole(guild.id, ownerId);
  const role = settings?.role_id ? guild.roles.cache.get(settings.role_id) : null;
  const holderIds = [ownerId, ...listPersonalShares(guild.id, ownerId).map((s) => s.user_id)];
  const lines = holderIds.map((id) => {
    const member = guild.members.cache.get(id);
    const label = member ? personLabel(member) : `<@${id}>`;
    return id === ownerId ? `${label} — Owner` : label;
  });
  return { role, lines, total: holderIds.length };
}

export function fgRoleList(guild) {
  return listPersonalRoles(guild.id)
    .filter((row) => row.role_id)
    .map((row) => {
      const role = guild.roles.cache.get(row.role_id);
      const owner = guild.members.cache.get(row.user_id);
      return {
        ownerId: row.user_id,
        roleText: role ? `<@&${role.id}>` : `Deleted role \`${row.role_id}\``,
        ownerLabel: owner ? personLabel(owner) : `<@${row.user_id}>`,
        active: Boolean(row.active),
      };
    });
}

export async function cleanupFgRoles(guild, actor) {
  if (!isFgAdmin(guild, actor)) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can clean up FG roles.');
  }
  let removed = 0; let stale = 0; const failed = [];
  for (const row of listPersonalRoles(guild.id)) {
    if (!row.role_id) continue;
    const role = guild.roles.cache.get(row.role_id);
    if (!role) {
      clearPersonalShares(guild.id, row.user_id);
      clearPersonalAuth(guild.id, row.user_id);
      clearFgMainsForOwner(guild.id, row.user_id);
      upsertPersonalRole(guild.id, row.user_id, { role_id: null, active: 0, share_open: 0 });
      stale += 1;
      continue;
    }
    let ownerGone = false;
    try {
      const owner = await guild.members.fetch({ user: row.user_id, force: true });
      ownerGone = owner === null;
    } catch (error) {
      // Only Unknown Member (10007) means the owner left; never delete
      // on a transient fetch failure.
      if (error?.code === 10007) ownerGone = true;
      else continue;
    }
    if (ownerGone) {
      const deleted = await role.delete('FG role owner left the server')
        .then(() => true).catch(() => false);
      if (!deleted) { failed.push(role.name); continue; }
      clearPersonalShares(guild.id, row.user_id);
      clearPersonalAuth(guild.id, row.user_id);
      clearFgMainsForOwner(guild.id, row.user_id);
      deletePersonalRole(guild.id, row.user_id);
      removed += 1;
    }
  }
  // Prune cross-role auth: an FG owner can only share their own role.
  let prunedAuth = 0;
  const owners = new Set(listPersonalRoles(guild.id).filter((r) => r.role_id).map((r) => r.user_id));
  for (const row of listPersonalRoles(guild.id)) {
    for (const auth of listPersonalAuth(guild.id, row.user_id)) {
      if (owners.has(auth.user_id) && auth.user_id !== row.user_id) {
        removePersonalAuth(guild.id, row.user_id, auth.user_id);
        prunedAuth += 1;
      }
    }
  }
  logRole(guild, 'FG cleanup',
    `${personLabel(actor)} cleaned up FG roles in **${guild.name}**: ${removed} owner-left removed, ${stale} stale entries, ${prunedAuth} stale authorisations${failed.length ? `, couldn't delete: ${failed.join(', ')}` : ''}.`);
  return { removed, stale, prunedAuth, failed };
}

// Auth sharers: max 5, owner never counts / can't be removed, an FG
// owner can't be authed for another role, non-owner authed for one role
// at a time (moving needs confirmation — handled by caller via needsMove).
export function authAddDecision({ ownerId, targetId, targetOwnsFg, currentAuth, existingAuthOwnerId }) {
  if (targetId === ownerId) return { ok: false, reason: 'already-owner' };
  if (targetOwnsFg) return { ok: false, reason: 'owns-fg' };
  if (currentAuth.some((row) => row.user_id === targetId)) return { ok: false, reason: 'already-authed' };
  if (currentAuth.length >= MAX_AUTH_SHARERS) return { ok: false, reason: 'full' };
  if (existingAuthOwnerId && existingAuthOwnerId !== ownerId) {
    return { ok: false, reason: 'needs-move', fromOwnerId: existingAuthOwnerId };
  }
  return { ok: true };
}

export function prepareAuthAdd(guild, actor, target) {
  if (!qualifiesSync(guild.id, target.id, target)) {
    throw new BotError('NOT_ELIGIBLE',
      `${personLabel(target)} can't be authorised yet. ${FG_QUALIFY_MESSAGE}`);
  }
  const ownerId = shareableOwnerFor(guild, actor);
  if (actor.id !== ownerId && !isFgAdmin(guild, actor)) {
    throw new BotError('MISSING_PERMISSION', 'Only the FG role owner or a whitelisted member can authorise sharers.');
  }
  const targetOwns = getPersonalRole(guild.id, target.id);
  const decision = authAddDecision({
    ownerId, targetId: target.id,
    targetOwnsFg: Boolean(targetOwns?.role_id && targetOwns.active),
    currentAuth: listPersonalAuth(guild.id, ownerId),
    existingAuthOwnerId: listPersonalAuthForUser(guild.id, target.id)[0]?.owner_id ?? null,
  });
  return { ownerId, decision };
}

export function applyAuthAdd(guild, actor, target, ownerId, { move = false } = {}) {
  if (move) {
    for (const row of listPersonalAuthForUser(guild.id, target.id)) {
      removePersonalAuth(guild.id, row.owner_id, target.id);
    }
  }
  addPersonalAuth(guild.id, ownerId, target.id);
  const settings = getPersonalRole(guild.id, ownerId);
  logRole(guild, 'FG auth added',
    `${personLabel(actor)} authorised ${personLabel(target)} to share the FG role ${settings?.role_id ? `<@&${settings.role_id}>` : ''} in **${guild.name}**.`);
  return listPersonalAuth(guild.id, ownerId);
}

export function removeAuthSharer(guild, actor, target) {
  const ownerId = shareableOwnerFor(guild, actor);
  if (actor.id !== ownerId && !isFgAdmin(guild, actor)) {
    throw new BotError('MISSING_PERMISSION', 'Only the FG role owner or a whitelisted member can remove authorised sharers.');
  }
  if (target.id === ownerId) {
    throw new BotError('BAD_INPUT', "The FG role owner can't be removed from sharing their own role.");
  }
  const removed = removePersonalAuth(guild.id, ownerId, target.id);
  if (!removed) throw new BotError('NOT_FOUND', `${personLabel(target)} isn't authorised to share that FG role.`);
  logRole(guild, 'FG auth removed',
    `${personLabel(actor)} removed ${personLabel(target)}'s permission to share an FG role in **${guild.name}**.`);
  return { ownerId };
}

export function authList(guild, actor, roleIdHint = null) {
  let ownerId;
  if (roleIdHint) {
    const row = getPersonalRoleByRoleId(guild.id, roleIdHint);
    if (!row) throw new BotError('NOT_FOUND', "That isn't an FG role.");
    ownerId = row.user_id;
    // Listing another role's sharers: its owner, an authed sharer of
    // it, or a whitelisted member (matches the help gate).
    const authed = listPersonalAuth(guild.id, ownerId)
      .some((auth) => auth.user_id === actor.id);
    if (actor.id !== ownerId && !authed && !isFgAdmin(guild, actor)) {
      throw new BotError('MISSING_PERMISSION',
        "Only that FG role's owner, its authorised sharers, or a whitelisted member can list who can share it.");
    }
  } else {
    ownerId = shareableOwnerFor(guild, actor);
  }
  const settings = getPersonalRole(guild.id, ownerId);
  const role = settings?.role_id ? guild.roles.cache.get(settings.role_id) : null;
  const owner = guild.members.cache.get(ownerId);
  const lines = [`Owner: ${owner ? personLabel(owner) : `<@${ownerId}>`}`];
  for (const row of listPersonalAuth(guild.id, ownerId)) {
    const member = guild.members.cache.get(row.user_id);
    lines.push(member ? personLabel(member) : `<@${row.user_id}>`);
  }
  return { ownerId, role, lines };
}
