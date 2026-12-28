// Protected-role guard layer (phase 12), ported/adapted from
// jonahxk8/guard ("Wild") and integrated alongside the existing
// antinuke baseline guard in src/vanityGuard.js. The two layers are
// independent: antinuke protects server settings against a saved
// baseline; this layer protects specific roles (/protect @role,
// prefix ,guard @role — Greed owns ,protect) by checking who assigned
// them, plus a per-role member blacklist (/blacklist).
//
// Behavior (guard repo, adapted to this bot's whitelist/staff model):
// - Whitelisted assigner: role stays, logged ("Authorized role
//   assignment"), no DM. Server owner / OWNER_ID / staff admin /
//   FG-owner / authorized-sharer grants (for their FG role) are silent.
// - Non-whitelisted assigner: role removed immediately, assigner DMed
//   a minimal explanation, logged, offence counted (3+ = repeat
//   offender, flagged in the log and /guard status).
// - Unverifiable assigner: fail closed — role removed, log says
//   plainly why nobody could be established.
// - Administrator roles can never be protected. The bot's own grants
//   (rep/FG/vanity/top10/milestone systems) are never reverted, except
//   that a blacklisted member still loses the role (the blacklist
//   blocks the target; only server-owner/OWNER_ID/staff-admin grants
//   are exempt from it).
// - Bleed/greed coexistence: when another bot is the audit executor,
//   the human requester is parsed from the audit reason (formats
//   below). Trusted bots (existing trustedBots list) are accepted as
//   themselves. A reason naming a bot attributes to nobody — a bot is
//   never DMed or counted as an offender.
// - Panic suspends allowlist, trusted bots/roles, staff admins, and
//   FG owner/sharer grants: panic = server owner / OWNER_ID / bot
//   only, same as antinuke. Dry-run reports what would be removed and
//   changes nothing (no removal, DM, or offence).
// - A giver who left the server is reverted and named in the log, but
//   never DMed and never counted. Bulk updates only act on added roles.
//
// Triggers: guildMemberUpdate (added protected roles) and the audit-log
// entry itself (MemberRoleUpdate), deduped by audit entry id and
// serialized per target, so whichever arrives first does the work with
// the best attribution available and the other is a no-op. A short
// startup sweep re-checks recent grants made while the bot was down.
import { AuditLogEvent, PermissionFlagsBits } from 'discord.js';
import {
  addProtectedRole, addRoleBlacklist, countRoleBlacklist,
  getPersonalRoleByRoleId, isProtectedRole, isRoleBlacklisted,
  listGuardOffences, listPersonalAuth, listPersonalRoles,
  listProtectedRoles, listRoleBlacklist, recordGuardOffence,
  removeProtectedRole, removeRoleBlacklist,
} from './database.js';
import { labelForId, personLabel } from './bleed.js';
import { logEvent, sendBleedDm } from './logs.js';
import { isBotAction, markBotAction } from './botActions.js';
import { computeCapabilities } from './capabilities.js';
import { BotError } from './errors.js';
import { guardSettings, isGuardDryRun, isPanicActive } from './vanityGuard.js';
import {
  addedRoleIdsFromEntry, auditEntryExecutorId, auditEntryTargetId,
  auditEntryTime, clearHandledAuditEntries, findAuditEntry,
  markAuditEntryHandled, readAuditPage, verifyExecutor,
} from './auditLog.js';

export const REPEAT_OFFENDER_THRESHOLD = 3;
export const BLACKLIST_PAGE_SIZE = 10;

// --- Small helpers ---------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function roleIdsOf(member) {
  const cache = member?.roles?.cache;
  if (!cache) return [];
  if (typeof cache.keys === 'function') {
    try { return [...cache.keys()].map(String); } catch { return []; }
  }
  if (Array.isArray(cache)) return cache.map((role) => String(role?.id ?? role));
  return [];
}

function memberHolds(member, roleId) {
  const cache = member?.roles?.cache;
  if (cache && typeof cache.has === 'function') {
    try { return Boolean(cache.has(roleId)); } catch { return false; }
  }
  return roleIdsOf(member).includes(roleId);
}

// Fresh member fetch (guard repo lesson: a cached member's roles can
// be stale, and authorization must never pass on stale roles). This
// bot does have the GuildMembers intent, but fresh is still correct.
// Tolerates fakes whose fetch only accepts a bare id.
export async function fetchMemberFresh(guild, userId) {
  if (!guild?.members || !userId) return null;
  if (typeof guild.members.fetch === 'function') {
    const fresh = await guild.members.fetch({ user: userId, force: true })
      .catch(() => null);
    if (fresh) return fresh;
    const byId = await guild.members.fetch(userId).catch(() => null);
    if (byId) return byId;
  }
  return guild.members.cache?.get?.(userId) ?? null;
}

function roleLabel(guild, roleId) {
  return guild?.roles?.cache?.has?.(roleId) ? `<@&${roleId}>` : `\`${roleId}\``;
}
function roleName(guild, roleId) {
  return guild?.roles?.cache?.get?.(roleId)?.name ?? roleId;
}

// --- /protect + /blacklist operations --------------------------------

export function protectedRoleWarning(guild, role) {
  if (!role) return 'Role not found.';
  const me = guild?.members?.me;
  const problems = [];
  if (me?.permissions && typeof me.permissions.has === 'function'
    && !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    problems.push('the bot is missing Manage Roles');
  }
  const botPosition = me?.roles?.highest?.position;
  if (Number.isFinite(botPosition) && Number.isFinite(role.position)
    && role.position >= botPosition) {
    problems.push(`**${role.name}** is at or above the bot's highest role`);
  }
  if (me?.permissions && typeof me.permissions.has === 'function'
    && !me.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
    problems.push('the bot is missing View Audit Log, so assigners cannot be verified');
  }
  return problems.length
    ? `Warning: ${problems.join('; ')}. Unauthorized grants may not be removable until this is fixed.`
    : null;
}

// Toggle protection for one role. Functional refusals throw BotError
// (they reply); authorization is the caller's gate.
export function toggleProtectedRole(guild, role, actor = null) {
  if (!role) throw new BotError('NOT_FOUND', 'That role was not found in this server.');
  if (role.id === guild.id) {
    throw new BotError('BAD_INPUT', "@everyone can't be protected.");
  }
  if (role.permissions?.has?.(PermissionFlagsBits.Administrator)) {
    throw new BotError('BAD_INPUT',
      `**${role.name}** has Administrator, so it can't be protected.`);
  }
  if (role.managed) {
    throw new BotError('BAD_INPUT',
      `**${role.name}** is a managed/integration role, so it can't be protected.`);
  }
  const actorId = actor?.id ?? actor?.user?.id ?? null;
  if (isProtectedRole(guild.id, role.id)) {
    removeProtectedRole(guild.id, role.id);
    logEvent(null, guild, 'guard', {
      title: 'Protected role removed', action: 'protect-off',
      actor, targetId: role.id,
      summary: `${personLabel(actor)} stopped protecting <@&${role.id}> in **${guild.name}**. Blacklist entries for it are kept but dormant until it is protected again.`,
    });
    return { protected: false, role, warning: null };
  }
  addProtectedRole(guild.id, role.id, actorId);
  const warning = protectedRoleWarning(guild, role);
  logEvent(null, guild, 'guard', {
    title: 'Protected role added', action: 'protect-on',
    actor, targetId: role.id,
    summary: `${personLabel(actor)} protected <@&${role.id}> in **${guild.name}**. Only the server owner, staff admins, whitelisted members, and trusted bots may assign it now.`,
  });
  return { protected: true, role, warning };
}

export function addBlacklistEntry(guild, user, role, actor = null) {
  if (!role) throw new BotError('NOT_FOUND', 'That role was not found in this server.');
  if (!isProtectedRole(guild.id, role.id)) {
    throw new BotError('BAD_INPUT', 'Protect that role first with /protect @role');
  }
  const userId = user?.id ?? user?.user?.id;
  if (!userId) throw new BotError('BAD_INPUT', 'Tell me who to blacklist: @mention or user ID.');
  const added = addRoleBlacklist(guild.id, userId, role.id, actor?.id ?? null);
  if (added) {
    logEvent(null, guild, 'guard', {
      title: 'Blacklist entry added', action: 'blacklist-add',
      actor, target: user,
      summary: `${personLabel(actor)} blacklisted ${personLabel(user)} from <@&${role.id}> in **${guild.name}**. The role will be removed instantly if they are given it, whoever gives it (except the server owner and staff admins).`,
    });
  }
  return { added, userId, role };
}

export function removeBlacklistEntry(guild, user, role, actor = null) {
  if (!role) throw new BotError('NOT_FOUND', 'That role was not found in this server.');
  const userId = user?.id ?? user?.user?.id;
  if (!userId) throw new BotError('BAD_INPUT', 'Tell me who to remove: @mention or user ID.');
  const removed = removeRoleBlacklist(guild.id, userId, role.id);
  if (removed) {
    logEvent(null, guild, 'guard', {
      title: 'Blacklist entry removed', action: 'blacklist-remove',
      actor, target: user,
      summary: `${personLabel(actor)} removed ${personLabel(user)} from the blacklist for <@&${role.id}> in **${guild.name}**.`,
    });
  }
  return { removed, userId, role };
}

export function blacklistPage(guildId, page = 1) {
  const { total } = listRoleBlacklist(guildId, { limit: 1, offset: 0 });
  const pages = Math.max(1, Math.ceil(total / BLACKLIST_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), pages);
  const { rows } = listRoleBlacklist(guildId, {
    limit: BLACKLIST_PAGE_SIZE, offset: (safePage - 1) * BLACKLIST_PAGE_SIZE,
  });
  return { rows, total, page: safePage, pages, pageSize: BLACKLIST_PAGE_SIZE };
}

// --- Status / hierarchy warnings -------------------------------------

export function hierarchyWarnings(guild) {
  const warnings = [];
  const me = guild?.members?.me;
  const botPosition = me?.roles?.highest?.position;
  const check = (kind, roleId) => {
    const role = guild?.roles?.cache?.get?.(roleId) ?? null;
    if (!role) {
      warnings.push(`${kind} role \`${roleId}\` no longer exists.`);
      return;
    }
    if (Number.isFinite(botPosition) && Number.isFinite(role.position)
      && role.position >= botPosition) {
      warnings.push(`${kind} role **${role.name ?? roleId}** is at or above the bot's highest role, so the bot cannot remove it.`);
    }
  };
  for (const row of listProtectedRoles(guild.id)) check('Protected', row.role_id);
  const seenFg = new Set();
  for (const row of listPersonalRoles(guild.id)) {
    if (!row.role_id || !row.active || seenFg.has(row.role_id)) continue;
    seenFg.add(row.role_id);
    check('FG', row.role_id);
  }
  if (me?.permissions && typeof me.permissions.has === 'function') {
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      warnings.push('The bot is missing Manage Roles, so protected roles cannot be removed.');
    }
    if (!me.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
      warnings.push('The bot is missing View Audit Log, so assigners cannot be verified and grants fail closed.');
    }
  }
  return warnings;
}

export function protectedGuardStatus(guild) {
  const settings = guardSettings(guild.id);
  return {
    protectedRoles: listProtectedRoles(guild.id).map((row) => ({
      id: row.role_id,
      name: guild?.roles?.cache?.get?.(row.role_id)?.name ?? null,
      exists: Boolean(guild?.roles?.cache?.has?.(row.role_id)),
    })),
    blacklistCount: countRoleBlacklist(guild.id),
    repeatOffenders: listGuardOffences(guild.id, { minCount: REPEAT_OFFENDER_THRESHOLD })
      .map((row) => ({ userId: row.user_id, count: row.count, lastAt: row.last_at })),
    staffAdminRoles: settings.staffAdminRoles,
    trustedBots: settings.trustedBots,
    hierarchyWarnings: hierarchyWarnings(guild),
    panic: isPanicActive(guild.id),
    dryRun: isGuardDryRun(guild.id),
  };
}

// --- Audit reason parsing (bleed/greed coexistence) ------------------
// Formats understood (guard repo README "Works side by side with Bleed
// and Greed"):
// - Bleed: "added role by <user>" / "added role(s) by <user>"
// - Greed: "Role update by <name> (<id>)"
// - Bleed antinuke: "antinuke: <name> gave or removed dangerous
//   roles" / "antinuke permissions: dangerous permissions given by
//   <name>" (the named offender is treated as the giver, as in Wild)
// - Wild FG: "FG role created by <id> for <target>" / "FG role added
//   by <id> for <target>" ("FG role accepted by ..." deliberately
//   does not parse: it names the recipient, not the giver)
// An ID in the reason is authoritative; usernames are the fallback.
export function parseAuditReasonRequester(reason) {
  if (!reason || typeof reason !== 'string') return null;
  const fromToken = (token, id, matched) => {
    if (/^\d{17,20}$/.test(token)) return { id: token, username: null, matched };
    const username = token.replace(/#\d{4}$/, '').replace(/[.,;:!?]+$/, '');
    if (!username && !id) return null;
    return { id: id ?? null, username: username || null, matched };
  };
  const greed = /role updates?(?:\(s\))?\s+by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,20})\s*\))?/i
    .exec(reason);
  if (greed) return fromToken(greed[1], greed[2], greed[0]);
  const bleed = /added roles?(?:\(s\))?\s+by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,20})\s*\))?/i
    .exec(reason);
  if (bleed) return fromToken(bleed[1], bleed[2], bleed[0]);
  const antinukeActive = /antinuke\b[^:]*:\s*([^\s,;()]+)(?:\s*\(\s*(\d{17,20})\s*\))?\s+(?:gave(?:\s+or\s+removed)?|removed)\s+dangerous\s+roles/i
    .exec(reason);
  if (antinukeActive) return fromToken(antinukeActive[1], antinukeActive[2], antinukeActive[0]);
  const antinukePassive = /antinuke\b[^:]*:\s*dangerous\s+(?:permissions|roles)\s+given\s+by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,20})\s*\))?/i
    .exec(reason);
  if (antinukePassive) return fromToken(antinukePassive[1], antinukePassive[2], antinukePassive[0]);
  const wildFg = /FG role (?:created|added) by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,20})\s*\))?/i
    .exec(reason);
  if (wildFg) return fromToken(wildFg[1], wildFg[2], wildFg[0]);
  return null;
}

// Resolve a parsed requester. Only a human member is ever returned as
// `member`: a reason naming a bot attributes to nobody (never DM or
// count a bot), and when the ID resolves to a bot the username is not
// tried. An ID that no longer resolves is a giver who left: named in
// the log, no DM, no offence.
async function resolveReasonRequester(guild, parsed) {
  if (parsed.id) {
    const byId = await fetchMemberFresh(guild, parsed.id);
    if (byId) {
      return byId.user?.bot
        ? { member: null, id: null, username: parsed.username, bot: true }
        : { member: byId, id: byId.id, username: parsed.username, bot: false };
    }
    if (!parsed.username) {
      return { member: null, id: parsed.id, username: null, bot: false, left: true };
    }
  }
  if (!parsed.username) return { member: null, id: null, username: null, bot: false };
  const lower = parsed.username.toLowerCase();
  const cached = [...(guild.members?.cache?.values?.() ?? [])]
    .filter((member) => member.user?.username?.toLowerCase() === lower);
  let exact = cached;
  if (!exact.length) {
    let results = null;
    if (typeof guild.members?.search === 'function') {
      results = await guild.members.search({ query: parsed.username, limit: 10 })
        .catch(() => null);
    }
    if (!results && typeof guild.members?.fetch === 'function') {
      results = await guild.members.fetch({ query: parsed.username, limit: 10 })
        .catch(() => null);
    }
    const list = Array.isArray(results) ? results
      : results && typeof results.values === 'function' ? [...results.values()] : [];
    exact = list.filter((member) => member.user?.username?.toLowerCase() === lower);
  }
  if (exact.length !== 1) {
    return {
      member: null, id: parsed.id ?? null, username: parsed.username,
      bot: false, left: Boolean(parsed.id),
    };
  }
  const member = exact[0];
  return member.user?.bot
    ? { member: null, id: null, username: parsed.username, bot: true }
    : { member, id: member.id, username: parsed.username, bot: false };
}

// --- Audit entry matching / corroboration ----------------------------
// Shared reader (src/auditLog.js): event-first entry, corroboration by
// id else fuzzy (same target, overlapping added roles, \u00b160s, exact >
// overlap > closest), ambiguity never guesses, bot-self candidates
// excluded from corroboration, one 500ms re-read on audit lag, 429
// backoff. Re-exported here for tests/callers.
export { addedRoleIdsFromEntry };
const entryTargetId = auditEntryTargetId;
const entryExecutorId = auditEntryExecutorId;
const entryTime = auditEntryTime;

export async function verifyProtectedExecutor(guild, entry, {
  botId = null, sleepFn = sleep,
} = {}) {
  return verifyExecutor(guild, entry, { botId, sleepFn });
}

// guildMemberUpdate path: locate the audit entry for this grant
// (live cache, then REST page, then one 500ms re-read). Ambiguous
// different executors = unverifiable (don't guess); a bot/human tie
// resolves to the bot (its grants are never reverted).
export async function findGrantAuditEntry(guild, {
  targetId, addedRoleIds, eventTime = Date.now(), botId = null, sleepFn = sleep,
} = {}) {
  return findAuditEntry(guild, {
    actions: [AuditLogEvent.MemberRoleUpdate], targetId, eventTime,
    addedRoleIds, botId, allowBotTieWin: true, sleepFn,
  });
}

// --- Grant processing --------------------------------------------------

const recentDryRuns = new Map(); // key -> expiresAt
const targetLocks = new Map(); // guild:target -> promise chain

export function clearProtectedGuardState() {
  clearHandledAuditEntries();
  recentDryRuns.clear();
  targetLocks.clear();
}

const markHandled = markAuditEntryHandled;

function fgAccessForRole(guildId, roleId) {
  const row = getPersonalRoleByRoleId(guildId, roleId);
  if (!row?.role_id || !row.active) return null;
  return {
    ownerId: row.user_id,
    authIds: listPersonalAuth(guildId, row.user_id).map((auth) => auth.user_id),
  };
}

async function processGrant(client, guild, {
  targetId, addedRoleIds, entry = null, eventTime = Date.now(),
  sleepFn = sleep, ownerId = process.env.OWNER_ID,
}) {
  const result = {
    targetId, addedRoleIds: [...addedRoleIds], removedRoleIds: [],
    keptRoleIds: [], dryRunRoleIds: [], actorId: null, executorId: null,
    viaBotName: null, offenceCount: 0, repeatOffender: false,
    logs: [], dms: [], actionNeeded: null, skipped: false,
  };
  const protectedAdded = addedRoleIds.filter((roleId) => isProtectedRole(guild.id, roleId));
  if (!protectedAdded.length) { result.skipped = true; return result; }

  const settings = guardSettings(guild.id);
  const panic = isPanicActive(guild.id);
  const dryRun = isGuardDryRun(guild.id);
  const botId = client?.user?.id ?? guild.members?.me?.id ?? null;

  // Establish the executor + audit entry (for the reason).
  let auditEntry = entry;
  let executorId = entry ? entryExecutorId(entry) : null;
  let fetchFailed = false;
  let ambiguous = false;
  if (entry) {
    if (markHandled(entry.id)) { result.skipped = true; return result; }
    const verified = await verifyProtectedExecutor(guild, entry, { botId, sleepFn });
    auditEntry = verified.entry ?? entry;
    executorId = verified.executorId;
    fetchFailed = Boolean(verified.fetchFailed);
    ambiguous = Boolean(verified.ambiguous);
    if (auditEntry?.id && auditEntry.id !== entry.id) markHandled(auditEntry.id);
  } else {
    const found = await findGrantAuditEntry(guild, {
      targetId, addedRoleIds: protectedAdded, eventTime, botId, sleepFn,
    });
    auditEntry = found.entry;
    fetchFailed = Boolean(found.fetchFailed);
    ambiguous = Boolean(found.ambiguous);
    executorId = auditEntry ? entryExecutorId(auditEntry) : null;
    if (auditEntry?.id && markHandled(auditEntry.id)) {
      result.skipped = true;
      return result;
    }
  }
  result.executorId = executorId;

  // The bot's own grants never revert. Executor == self is proof; a
  // botActions mark only counts when no audit entry names someone
  // else — the same 'member-role' mark is also set before our own
  // removals (including this layer's), so it must never override an
  // entry naming a human giver.
  const selfGrant = Boolean(botId && executorId === botId)
    || (!executorId && isBotAction(guild.id, 'member-role', targetId));
  const trustedBotGrant = !selfGrant && Boolean(executorId)
    && settings.trustedBots.includes(executorId) && !panic;

  // Resolve the effective human actor.
  let actorId = null;
  let actorMember = null;
  let actorLeft = false;
  let viaBotName = null;
  let attributionNote = null;
  let unverifiableReason = null;
  if (selfGrant || trustedBotGrant) {
    actorId = executorId;
  } else if (!executorId) {
    unverifiableReason = fetchFailed
      ? 'Audit log could not be read — assigner unverified'
      : ambiguous
        ? 'Audit log matches named different assigners — assigner unverified'
        : 'No audit entry found for this grant — assigner unverified';
  } else {
    const executorMember = await fetchMemberFresh(guild, executorId);
    if (executorMember?.user?.bot) {
      viaBotName = executorMember.user.username ?? 'another bot';
      const parsed = parseAuditReasonRequester(auditEntry?.reason);
      if (!parsed) {
        unverifiableReason = auditEntry?.reason
          ? `No requester found in the audit reason (performed by ${viaBotName})`
          : `No audit reason on the entry (performed by ${viaBotName})`;
      } else {
        const resolved = await resolveReasonRequester(guild, parsed);
        if (resolved.bot) {
          unverifiableReason =
            `Audit reason named a bot, so the grant attributes to nobody (performed by ${viaBotName})`;
        } else if (resolved.id) {
          actorId = resolved.id;
          actorMember = resolved.member;
          actorLeft = Boolean(resolved.left) || !resolved.member;
          attributionNote = `Audit reason: ${parsed.matched} (via ${viaBotName})`;
        } else {
          unverifiableReason =
            `No requester found in the audit reason (performed by ${viaBotName})`;
        }
      }
    } else {
      actorId = executorId;
      actorMember = executorMember;
      actorLeft = !executorMember;
    }
  }
  result.actorId = actorId;
  result.viaBotName = viaBotName;

  const caps = actorId
    ? computeCapabilities(guild, actorMember ?? { id: actorId }, { ownerId })
    : null;
  const isOwnerActor = Boolean(actorId)
    && (actorId === guild.ownerId || (ownerId && actorId === ownerId));
  const isStaffActor = Boolean(caps?.staffAdmin) && !panic;
  const isWhitelistedActor = Boolean(caps && (caps.allowlisted || caps.trustedRole)) && !panic;

  // Classify each added protected role.
  const decisions = protectedAdded.map((roleId) => {
    const blacklisted = isRoleBlacklisted(guild.id, targetId, roleId);
    const blacklistExempt = isOwnerActor || isStaffActor;
    const fg = fgAccessForRole(guild.id, roleId);
    const isFgActor = Boolean(actorId && fg
      && (fg.ownerId === actorId || fg.authIds.includes(actorId))) && !panic;
    let kind;
    if (blacklisted && !blacklistExempt) {
      // Blacklist blocks the target whoever gave it (owner/staff exempt).
      kind = (selfGrant || trustedBotGrant || isFgActor || isWhitelistedActor)
        ? 'blacklisted' : 'unauthorized-blacklisted';
      if (!actorId) kind = 'unauthorized-blacklisted';
    } else if (selfGrant || trustedBotGrant || isOwnerActor || isStaffActor || isFgActor) {
      kind = 'silent';
    } else if (isWhitelistedActor) {
      kind = 'authorized';
    } else {
      kind = 'unauthorized';
    }
    return { roleId, kind, blacklisted };
  });

  const removal = decisions.filter((d) => d.kind !== 'silent' && d.kind !== 'authorized');
  const authorized = decisions.filter((d) => d.kind === 'authorized');
  result.keptRoleIds = decisions
    .filter((d) => d.kind === 'silent' || d.kind === 'authorized')
    .map((d) => d.roleId);

  const targetMember = await fetchMemberFresh(guild, targetId);
  const actorLabel = actorId
    ? (actorMember ? personLabel(actorMember) : await labelForId(client, guild, actorId))
    : 'an unverified actor';
  const targetLabel = targetMember
    ? personLabel(targetMember) : await labelForId(client, guild, targetId);

  const logGrant = (title, roleIds, reason, extraFields = []) => {
    result.logs.push(title);
    logEvent(client, guild, 'guard', {
      title,
      action: `protected-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`,
      actorId, targetId,
      summary: title === 'Authorized role assignment'
        ? `${actorLabel} assigned ${roleIds.map((id) => roleLabel(guild, id)).join(', ')} to ${targetLabel} in **${guild.name}**. The assigner is whitelisted, so the role stays.`
        : `${dryRun ? 'Dry run — would have removed' : 'Removed'} ${roleIds.map((id) => roleLabel(guild, id)).join(', ')} from ${targetLabel} in **${guild.name}**. ${reason}`,
      fields: [
        { name: 'Role(s)', value: roleIds.map((id) => roleLabel(guild, id)).join(', '), inline: false },
        { name: 'Member', value: `${targetLabel}\n<@${targetId}>`, inline: true },
        {
          name: 'Assigned by',
          value: actorId ? `${actorLabel}\n<@${actorId}>` : 'Unverified — no assigner could be established',
          inline: true,
        },
        { name: 'Reason', value: reason, inline: false },
        ...(attributionNote ? [{ name: 'Attribution', value: attributionNote, inline: false }] : []),
        ...extraFields,
      ],
      alert: title !== 'Authorized role assignment',
    });
  };

  if (authorized.length) {
    logGrant('Authorized role assignment', authorized.map((d) => d.roleId),
      'The assigner is on the whitelist.',
      viaBotName ? [{ name: 'Via', value: `via ${viaBotName}`, inline: true }] : []);
  }
  if (!removal.length) return result;

  // Idempotency: only act on roles the target still holds. A grant
  // already undone (by the other trigger, or manually) produces no
  // DM, log, or offence.
  const heldRemoval = targetMember
    ? removal.filter((d) => memberHolds(targetMember, d.roleId))
    : removal;
  if (targetMember && !heldRemoval.length) return result;

  const unauthorized = heldRemoval.filter((d) => d.kind.startsWith('unauthorized'));
  const blacklistOnly = heldRemoval.filter((d) => d.kind === 'blacklisted');

  if (dryRun) {
    const key = `${guild.id}:${targetId}:${heldRemoval.map((d) => d.roleId).sort().join(',')}:${actorId ?? 'unknown'}`;
    const now = Date.now();
    if ((recentDryRuns.get(key) ?? 0) > now) return result;
    recentDryRuns.set(key, now + 10_000);
    result.dryRunRoleIds = heldRemoval.map((d) => d.roleId);
    logGrant(
      blacklistOnly.length && !unauthorized.length
        ? 'Blacklisted role assignment' : 'Unauthorized role assignment',
      result.dryRunRoleIds,
      'Dry run — nothing was removed, nobody was DMed, and no offence was counted.',
    );
    return result;
  }

  // Offence: once per event, only for an attributed human still in
  // the server. Never for bots, unverifiable grants, givers who left,
  // or blacklist-only removals (that giver was allowed to assign).
  let offenceCount = 0;
  if (unauthorized.length && actorId && actorMember && !actorMember.user?.bot) {
    offenceCount = recordGuardOffence(guild.id, actorId);
  }
  result.offenceCount = offenceCount;
  result.repeatOffender = offenceCount >= REPEAT_OFFENDER_THRESHOLD;

  // Remove what the bot can manage; report the rest honestly.
  let actionNeeded = null;
  const removalIds = heldRemoval.map((d) => d.roleId);
  if (!targetMember) {
    actionNeeded = 'Bot could not fetch the member to remove the role. Check its server permissions.';
  } else {
    const me = guild.members?.me;
    const botPosition = me?.roles?.highest?.position;
    const canManage = !me?.permissions
      || typeof me.permissions.has !== 'function'
      || me.permissions.has(PermissionFlagsBits.ManageRoles);
    const removable = removalIds.filter((roleId) => {
      const role = guild.roles?.cache?.get?.(roleId);
      if (!canManage) return false;
      if (role?.managed) return false;
      if (Number.isFinite(botPosition) && Number.isFinite(role?.position)
        && role.position >= botPosition) return false;
      return true;
    });
    if (removable.length) {
      markBotAction(guild.id, 'member-role', targetId);
      const removed = await targetMember.roles.remove(
        removable,
        blacklistOnly.length && !unauthorized.length
          ? 'Guard: member is blacklisted from this role'
          : 'Guard: role assigner is not whitelisted',
      ).then(() => true).catch(() => false);
      if (removed) result.removedRoleIds = removable;
      else actionNeeded = 'Bot could not remove the role. Check Manage Roles and role order.';
    }
    if (removable.length !== removalIds.length) {
      actionNeeded ??= 'Bot cannot manage one or more protected roles. Check Manage Roles and role order.';
    }
  }
  result.actionNeeded = actionNeeded;

  const reasonFor = (group) => {
    if (group === 'blacklisted') return 'The member is blacklisted from this role.';
    if (!actorId) return unverifiableReason ?? 'Bot could not verify the assigner.';
    if (actorLeft) return 'The assigner is not on the whitelist (they have left the server).';
    if (panic && (caps?.staffAdmin || caps?.allowlisted || caps?.trustedRole)) {
      return 'Panic lockdown is active, so the whitelist and staff admins are suspended.';
    }
    return heldRemoval.some((d) => d.kind === 'unauthorized-blacklisted')
      ? 'The assigner is not on the whitelist. The member is also blacklisted from this role.'
      : 'The assigner is not on the whitelist.';
  };

  for (const [group, groupDecisions] of [
    ['unauthorized', unauthorized], ['blacklisted', blacklistOnly],
  ]) {
    if (!groupDecisions.length) continue;
    logGrant(
      group === 'blacklisted' ? 'Blacklisted role assignment' : 'Unauthorized role assignment',
      groupDecisions.map((d) => d.roleId),
      reasonFor(group),
      [
        ...(result.repeatOffender && group === 'unauthorized'
          ? [{ name: 'Repeat offender', value: `${offenceCount} unauthorized assignments (3+)`, inline: false }]
          : []),
        ...(actionNeeded
          ? [{ name: 'Action needed', value: actionNeeded, inline: false }] : []),
      ],
    );
  }

  // DM the giver (human, still in the server, never a bot). Removal
  // failure gets its own honest DM instead of "Role removed".
  if (actorId && actorMember && !actorMember.user?.bot
    && typeof actorMember.send === 'function') {
    const dmRoles = heldRemoval.map((d) => d.roleId);
    const fields = [
      { name: 'Role', value: dmRoles.map((id) => roleName(guild, id)).join(', '), inline: false },
      { name: 'Member', value: targetLabel.replace(/\*\*/g, ''), inline: false },
      { name: 'Server', value: guild.name, inline: false },
      {
        name: 'Reason',
        value: actionNeeded
          ? 'The bot could not remove the role.'
          : unauthorized.length
            ? "You aren't whitelisted to assign protected roles."
              + (heldRemoval.some((d) => d.blacklisted)
                ? ' The member is also blacklisted from this role.' : '')
            : 'The member is blacklisted from this role.',
        inline: false,
      },
      ...(actionNeeded
        ? [{ name: 'Action needed', value: actionNeeded, inline: false }] : []),
    ];
    const sent = await sendBleedDm(client, actorMember, guild, {
      title: actionNeeded ? 'Role could not be removed' : 'Role removed',
      summary: null, fields, footer: null,
    });
    if (sent) result.dms.push(actorId);
  }
  return result;
}

// Public entry: serialized per target so the member-update and
// audit-entry triggers cannot double-process one grant.
export function processProtectedGrant(client, guild, options) {
  const key = `${guild.id}:${options.targetId}`;
  const previous = targetLocks.get(key) ?? Promise.resolve();
  const run = previous.then(
    () => processGrant(client, guild, options),
    () => processGrant(client, guild, options),
  );
  const tracked = run.catch(() => {});
  targetLocks.set(key, tracked);
  tracked.then(() => {
    if (targetLocks.get(key) === tracked) targetLocks.delete(key);
  });
  return run;
}

// guildMemberUpdate trigger: only added roles are acted on.
export async function handleProtectedMemberUpdate(client, oldMember, newMember) {
  const guild = newMember?.guild;
  if (!guild || !newMember?.id) return null;
  const before = new Set(roleIdsOf(oldMember));
  const added = roleIdsOf(newMember).filter((roleId) => !before.has(roleId));
  const protectedAdded = added.filter((roleId) => isProtectedRole(guild.id, roleId));
  if (!protectedAdded.length) return null;
  return processProtectedGrant(client, guild, {
    targetId: newMember.id, addedRoleIds: protectedAdded, eventTime: Date.now(),
  });
}

// Audit-entry trigger: the entry names the executor directly.
export async function handleProtectedAuditEntry(client, entry, guild) {
  if (!guild || entry?.action !== AuditLogEvent.MemberRoleUpdate) return null;
  const targetId = entryTargetId(entry);
  if (!targetId) return null;
  const added = addedRoleIdsFromEntry(entry)
    .filter((roleId) => isProtectedRole(guild.id, roleId));
  if (!added.length) return null;
  return processProtectedGrant(client, guild, {
    targetId, addedRoleIds: added, entry,
    eventTime: entryTime(entry) ?? Date.now(),
  });
}

// Startup sweep: grants made while the bot was down never fired a
// gateway event. Re-check the last 10 minutes of MemberRoleUpdate
// entries; handled-entry dedupe + the still-holds check make this
// safe to run on every boot.
export async function sweepMissedProtectedGrants(client, guild, {
  now = Date.now(), windowMs = 10 * 60_000,
} = {}) {
  if (!listProtectedRoles(guild.id).length) return 0;
  let processed = 0;
  let before;
  for (let page = 0; page < 3; page += 1) {
    const pageResult = await readAuditPage(guild, {
      type: AuditLogEvent.MemberRoleUpdate, limit: 50,
      ...(before ? { before } : {}),
    });
    if (pageResult.unavailable || pageResult.fetchFailed) return processed;
    const entries = pageResult.entries;
    if (!entries.length) return processed;
    for (const entry of entries) {
      const time = entryTime(entry);
      if (time !== null && now - time > windowMs) continue;
      const result = await handleProtectedAuditEntry(client, entry, guild)
        .catch(() => null);
      if (result && !result.skipped) processed += 1;
    }
    const oldest = entries[entries.length - 1];
    const oldestTime = entryTime(oldest);
    if (oldestTime !== null && now - oldestTime > windowMs) return processed;
    if (!oldest?.entryId) return processed;
    before = oldest.entryId;
  }
  return processed;
}

export { countRoleBlacklist, isProtectedRole, listProtectedRoles };
