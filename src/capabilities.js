// Central capability computation (phase 4, guard-style).
//
// One place decides what a member can do, and BOTH the help menu
// (src/helpData.js) and every execution gate read from it, so help can
// never show a command the member cannot run (or hide one they can).
//
// The whitelist is: the server owner, the configured OWNER_ID, holders
// of a staff admin role (/config -> Guard -> Staff Admin Roles, phase
// 12), users on the guard allowlist (/guard whitelist), and members
// holding a guard trusted role (/config -> Guard -> Exemptions).
// Staff admins have full bot admin exactly like the server owner (the
// "owner" gate includes them); only /backup stays OWNER_ID-only.
// Discord permissions
// NEVER feed into these flags: Administrator / Manage Server alone
// grants nothing, exactly like the guard repo. A non-whitelisted admin
// is a plain member here.
//
// Stricter gates preserved from before phase 4:
// - "owner" (server owner or OWNER_ID): guard setup/disable/dry-run/
//   panic/panic-off, whitelist + trusted-bot management, guard settings
//   in /config, and the /setup guard-baseline confirm. These used to be
//   OWNER_ID-only; the server owner is included so the owner of a
//   server is never locked out of their own guard.
// - "botOwner" (OWNER_ID only): /backup. Backups contain the whole bot
//   database (every guild), so this stays configured-owner only.
import {
  getGuardConfig, getGuildSetting, getPersonalRole, getRepRoleGrant,
  getTagMember, listPersonalAuthForUser, listPersonalSharesForUser,
} from './database.js';
import { AuthorizationError } from './errors.js';
import { primaryGuildState, readPrimaryGuild } from './guildTag.js';

// --- FG eligibility (moved here from personalRoles.js so help and
// execution share it; personalRoles re-exports these names) ---

// VC-perm path is a config toggle, default on.
export function vcPermQualifiesEnabled(guildId) {
  return getGuildSetting(guildId, 'fg', null)?.vcPermQualifies !== false;
}

export function hasEarnedVcPerm(guildId, userId, member = null, now = Date.now()) {
  if (!vcPermQualifiesEnabled(guildId)) return false;
  for (const kind of ['top10', 'vanity_vc']) {
    const grant = getRepRoleGrant(guildId, userId, kind);
    if (!grant?.granted_by_bot) continue;
    if (grant.remove_after && grant.remove_after <= now) continue;
    if (member && grant.role_id && !memberRoleIds(member).includes(grant.role_id)) continue;
    return true;
  }
  return false;
}

// Sync eligibility from stored state: wearing in DB or earned VC perm.
export function qualifiesSync(guildId, userId, member = null) {
  return getTagMember(guildId, userId)?.wearing_state === 'wearing'
    || hasEarnedVcPerm(guildId, userId, member);
}

// Role IDs from any member shape (discord.js Collection, Map, array).
export function memberRoleIds(member) {
  const cache = member?.roles?.cache;
  if (!cache) return [];
  if (typeof cache.keys === 'function') {
    try { return [...cache.keys()].map(String); } catch { return []; }
  }
  if (Array.isArray(cache)) return cache.map((role) => String(role?.id ?? role));
  return [];
}

function memberHasRole(member, roleId) {
  const cache = member?.roles?.cache;
  if (cache && typeof cache.has === 'function') {
    try { return Boolean(cache.has(roleId)); } catch { return false; }
  }
  return memberRoleIds(member).includes(roleId);
}

/**
 * Fill in capability defaults and derive the combined flags. Pure, so
 * tests (and help personas) can build a capability set from base flags.
 *
 * Base flags: serverOwner, botOwner, staffAdmin, allowlisted,
 * trustedRole, fgOwner, sharedHolder, authed, tagWearer, vcPerm.
 */
export function deriveCaps(partial = {}) {
  const serverOwner = Boolean(partial.serverOwner);
  const botOwner = Boolean(partial.botOwner);
  const staffAdmin = Boolean(partial.staffAdmin);
  // Full bot admin: server owner, configured owner, or staff admin.
  const owner = serverOwner || botOwner || staffAdmin;
  const allowlisted = Boolean(partial.allowlisted);
  const trustedRole = Boolean(partial.trustedRole);
  // Effective whitelist: owner + allowlist users + trusted roles.
  const whitelisted = owner || allowlisted || trustedRole;
  const fgOwner = Boolean(partial.fgOwner);
  const sharedHolder = Boolean(partial.sharedHolder);
  const authed = Boolean(partial.authed);
  const holdsFg = fgOwner || sharedHolder;
  const tagWearer = Boolean(partial.tagWearer);
  const vcPerm = Boolean(partial.vcPerm);
  const eligible = tagWearer || vcPerm;
  return {
    serverOwner,
    botOwner,
    staffAdmin,
    owner,
    allowlisted,
    trustedRole,
    whitelisted,
    fgOwner,
    sharedHolder,
    authed,
    holdsFg,
    tagWearer,
    vcPerm,
    eligible,
    // Share/members/kick act on your own role or one you are authed
    // for. Whitelisted alone has no role to act on, so it is not here.
    canShare: fgOwner || authed,
    // Auth add/remove: the FG owner, or a whitelisted member who is
    // authed for that role (mirrors prepareAuthAdd/removeAuthSharer).
    canAuth: fgOwner || (whitelisted && authed),
    // Auth list also works for authed sharers and, with a role given,
    // whitelisted members (mirrors authList).
    canAuthList: fgOwner || authed || whitelisted,
    // Create: eligible members for themselves; whitelisted members can
    // also create for someone else (eligibility override).
    canCreateFg: (eligible && !fgOwner) || whitelisted,
  };
}

/** Every capability on (tests). */
export const ALL_CAPS = deriveCaps({
  serverOwner: true, botOwner: true, staffAdmin: true,
  allowlisted: true, trustedRole: true,
  fgOwner: true, sharedHolder: true, authed: true,
  tagWearer: true, vcPerm: true,
});

/** Which capability a command needs. One gate per catalogue entry. */
export function canUseGate(gate, caps) {
  switch (gate) {
    case 'everyone': return true;
    case 'whitelisted': return Boolean(caps.whitelisted);
    case 'owner': return Boolean(caps.owner);
    case 'staffAdmin': return Boolean(caps.staffAdmin);
    case 'botOwner': return Boolean(caps.botOwner);
    case 'fgOwner': return Boolean(caps.fgOwner);
    case 'sharedHolder': return Boolean(caps.sharedHolder);
    case 'holdsFg': return Boolean(caps.holdsFg);
    case 'canShare': return Boolean(caps.canShare);
    case 'canAuth': return Boolean(caps.canAuth);
    case 'canAuthList': return Boolean(caps.canAuthList);
    case 'createFg': return Boolean(caps.canCreateFg);
    case 'eligible': return Boolean(caps.eligible);
    default: return false;
  }
}

function activeFgOwner(guildId, ownerId) {
  const row = getPersonalRole(guildId, ownerId);
  return Boolean(row?.role_id && row.active);
}

/**
 * Compute one member's capabilities live from the guild, their roles,
 * and the database. Discord permissions are never read here.
 * `member` may be a GuildMember or a bare { id } (role-based flags then
 * read as false; owner/allowlist/FG/tag state still resolve by ID).
 */
export function computeCapabilities(guild, member, { ownerId = process.env.OWNER_ID } = {}) {
  const userId = member?.id ?? member?.user?.id ?? null;
  if (!guild || !userId) return deriveCaps({});
  const allowlist = getGuardConfig(guild.id)?.allowlist ?? [];
  const guard = getGuildSetting(guild.id, 'guard', null) ?? {};
  const trustedRoles = Array.isArray(guard.trustedRoles) ? guard.trustedRoles : [];
  const staffAdminRoles = Array.isArray(guard.staffAdminRoles) ? guard.staffAdminRoles : [];
  const own = getPersonalRole(guild.id, userId);
  const sharedHolder = listPersonalSharesForUser(guild.id, userId)
    .some((row) => row.owner_id !== userId && activeFgOwner(guild.id, row.owner_id));
  const authed = listPersonalAuthForUser(guild.id, userId)
    .some((row) => row.owner_id !== userId && activeFgOwner(guild.id, row.owner_id));
  // Tag state: live primary-guild data when Discord reports it, else
  // the stored state (unknown live data never un-wears the tag).
  const liveState = primaryGuildState(readPrimaryGuild(member), guild.id);
  const storedWearing = getTagMember(guild.id, userId)?.wearing_state === 'wearing';
  const tagWearer = liveState === 'wearing' || (liveState === 'unknown' && storedWearing);
  return deriveCaps({
    serverOwner: Boolean(guild.ownerId) && userId === guild.ownerId,
    botOwner: Boolean(ownerId) && userId === ownerId,
    staffAdmin: staffAdminRoles.some((roleId) => memberHasRole(member, roleId)),
    allowlisted: allowlist.includes(userId),
    trustedRole: trustedRoles.some((roleId) => memberHasRole(member, roleId)),
    fgOwner: Boolean(own?.role_id && own.active),
    sharedHolder,
    authed,
    tagWearer,
    vcPerm: hasEarnedVcPerm(guild.id, userId, member),
  });
}

export const WHITELIST_MESSAGE =
  'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can do that. '
  + 'Discord Administrator / Manage Server alone does not count.';
export const OWNER_MESSAGE =
  'Only the server owner, the configured bot owner, or a staff admin can do that.';
export const BOT_OWNER_MESSAGE =
  'Only the configured bot owner can do that.';

/** Error string when the interaction user fails the gate, else null. */
export function checkGate(interaction, gate) {
  if (!interaction?.guild) return 'This command is guild-only.';
  const member = interaction.member ?? { id: interaction.user?.id };
  const caps = computeCapabilities(interaction.guild, member);
  if (canUseGate(gate, caps)) return null;
  if (gate === 'owner') return OWNER_MESSAGE;
  if (gate === 'botOwner') return BOT_OWNER_MESSAGE;
  return WHITELIST_MESSAGE;
}

/** Throwing form of checkGate for command handlers. */
export function assertGate(interaction, gate) {
  const error = checkGate(interaction, gate);
  // Authorization failure on an admin surface: silent ignore (phase 12).
  if (error) throw new AuthorizationError(error);
}

/** Throwing gate check from a guild + member (prefix commands, FG). */
export function assertMemberGate(guild, member, gate, message = null) {
  const caps = computeCapabilities(guild, member);
  if (canUseGate(gate, caps)) return caps;
  throw new AuthorizationError(message
    ?? (gate === 'owner' ? OWNER_MESSAGE
      : gate === 'botOwner' ? BOT_OWNER_MESSAGE : WHITELIST_MESSAGE));
}
