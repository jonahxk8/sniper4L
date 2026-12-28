// Deleted-role cache (phase 7 add-on).
//
// Every role deletion is snapshotted to the DB (not just memory) so it
// can be brought back with /roles restore: name, colors/gradient,
// hoist, mentionable, icon (bytes or emoji), permissions, position,
// member list, FG ownership/share/auth metadata, configured-role
// mappings (Rep/Vanity/Top10/tag reward/FG base/milestones), who
// deleted it (audit log when available), and when.
//
// Rules:
// - Retention default 90 days, cap 200 per guild (configurable).
// - Guard auto-reverts mark the entry restored-by-guard; it cannot be
//   restored again (no duplicates).
// - Roles the owner intentionally deleted via bot commands are cached
//   but NEVER auto-restored; explicit /roles restore still works.
// - FG roles deleted by grace-expiry/retention cleanup auto-restore
//   from cache when the owner re-reps (toggle, default on).
import { AuditLogEvent, PermissionFlagsBits } from 'discord.js';
import {
  addPersonalAuth, addPersonalShare, clearPersonalAuth,
  clearPersonalShares, countDeletedRoles, findDeletedRole,
  getDeletedRole, getGuildSetting, getPersonalRole, getPersonalRoleByRoleId,
  getPersonalRoleConfig, getRepConfig, getTagConfig, insertDeletedRole,
  listDeletedRoles, listPersonalAuth, listPersonalShares, markDeletedRoleRestored,
  pruneDeletedRoles, setFgMain, setGuildSetting, upsertPersonalRole,
  upsertPersonalRoleConfig, upsertRepConfig, upsertTagConfig,
} from './database.js';
import { BotError } from './errors.js';
import { personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import { markBotAction } from './botActions.js';
import { streakSettings, setStreakSettings } from './streaks.js';
import { reppingSettings } from './repping.js';

export const DEFAULT_DELETED_ROLE_SETTINGS = Object.freeze({
  enabled: true,
  retentionDays: 90,
  autoRestoreFg: true,
  cap: 200,
});

export function deletedRoleSettings(guildId) {
  const saved = getGuildSetting(guildId, 'deletedRoles', null) ?? {};
  const clamp = (v, min, max, fallback) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    enabled: saved.enabled !== false,
    retentionDays: clamp(saved.retentionDays, 1, 3650, 90),
    autoRestoreFg: saved.autoRestoreFg !== false,
    cap: clamp(saved.cap, 10, 1000, 200),
  };
}

export function setDeletedRoleSettings(guildId, patch) {
  const next = { ...deletedRoleSettings(guildId), ...patch };
  return setGuildSetting(guildId, 'deletedRoles', next);
}

// Intentional bot-command deletions (e.g. ,fg remove): cached, but
// never auto-restored. Marked in memory right before deleting; the
// guildRoleDelete handler consumes the mark.
const intentional = new Map();
export function markIntentionalRoleDeletion(guildId, roleId) {
  intentional.set(`${guildId}:${roleId}`, Date.now() + 60_000);
}
function consumeIntentional(guildId, roleId) {
  const key = `${guildId}:${roleId}`;
  const exp = intentional.get(key);
  intentional.delete(key);
  return Boolean(exp && exp > Date.now());
}

function roleMemberIds(guild, role) {
  const ids = new Set();
  const members = role.members;
  if (members) {
    const values = typeof members.values === 'function' ? [...members.values()] : [];
    for (const m of values) if (m?.id) ids.add(m.id);
    if (typeof members.keys === 'function') {
      for (const id of members.keys()) ids.add(String(id));
    }
  }
  if (!ids.size && guild.members?.cache) {
    for (const member of guild.members.cache.values()) {
      if (member.roles?.cache?.has?.(role.id)) ids.add(member.id);
    }
  }
  return [...ids].slice(0, 1000);
}

function configuredMappings(guildId, roleId) {
  const mappings = [];
  const rep = getRepConfig(guildId);
  if (rep?.rep_role_id === roleId) mappings.push('rep');
  if (rep?.vanity_vc_role_id === roleId) mappings.push('vanity_vc');
  if (rep?.top10_role_id === roleId) mappings.push('top10');
  if (getTagConfig(guildId)?.reward_role_id === roleId) mappings.push('tag_reward');
  if (getPersonalRoleConfig(guildId)?.anchor_role_id === roleId) mappings.push('fg_base');
  const milestones = streakSettings(guildId).milestoneRoles ?? {};
  for (const [days, id] of Object.entries(milestones)) {
    if (id === roleId) mappings.push(`milestone:${days}`);
  }
  return mappings;
}

async function fetchIconBytes(role) {
  // Tests / fakes may carry bytes directly.
  if (role.iconBytes) {
    const buf = Buffer.isBuffer(role.iconBytes)
      ? role.iconBytes : Buffer.from(role.iconBytes);
    if (buf.length && buf.length <= 512 * 1024) return buf.toString('base64');
    return null;
  }
  const url = role.icon && typeof role.iconURL === 'function'
    ? role.iconURL({ size: 128 }) : null;
  if (!url || typeof fetch !== 'function') return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length && buf.length <= 512 * 1024 ? buf.toString('base64') : null;
  } catch { return null; }
}

async function auditDeletedBy(guild, roleId) {
  if (typeof guild.fetchAuditLogs !== 'function') return null;
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.RoleDelete, limit: 5 });
    const entries = logs?.entries
      ? (typeof logs.entries.values === 'function' ? [...logs.entries.values()] : logs.entries)
      : [];
    const entry = entries.find((e) => e.targetId === roleId || e.target?.id === roleId);
    return entry?.executorId ?? entry?.executor?.id ?? null;
  } catch { return null; }
}

export async function snapshotDeletedRole(guild, role, {
  source = null, deletedBy = null, now = Date.now(),
} = {}) {
  const settings = deletedRoleSettings(guild.id);
  if (!settings.enabled || !role?.id || role.id === guild.id) return null;
  const intentionalDelete = consumeIntentional(guild.id, role.id);
  // Dedupe: explicit snapshot (FG retention cleanup) + the gateway
  // guildRoleDelete event for the same deletion collapse into one.
  const recent = listDeletedRoles(guild.id, { includeRestored: true, limit: 20 })
    .find((row) => row.role_id === role.id && !row.restored_at
      && now - row.deleted_at < 60_000);
  if (recent) return recent;
  const fg = getPersonalRoleByRoleId(guild.id, role.id);
  const colors = role.colors ?? null;
  const snapshot = {
    name: role.name ?? 'role',
    color: role.hexColor ?? (typeof role.color === 'number'
      ? `#${role.color.toString(16).padStart(6, '0')}` : role.color ?? null),
    colors: colors ? {
      primaryColor: colors.primaryColor ?? null,
      secondaryColor: colors.secondaryColor ?? null,
      tertiaryColor: colors.tertiaryColor ?? null,
    } : null,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    permissions: String(role.permissions?.bitfield ?? role.permissions ?? '0'),
    position: role.position ?? null,
    managed: Boolean(role.managed),
    unicodeEmoji: role.unicodeEmoji ?? null,
    iconUrl: role.icon && typeof role.iconURL === 'function'
      ? role.iconURL({ size: 128 }) : null,
    iconBase64: await fetchIconBytes(role),
    memberIds: roleMemberIds(guild, role),
    fg: fg ? {
      ownerId: fg.user_id,
      settings: {
        name: fg.name, color: fg.color, color2: fg.color2,
        hoist: fg.hoist, mentionable: fg.mentionable,
        icon_url: fg.icon_url, unicode_emoji: fg.unicode_emoji,
        share_open: fg.share_open, fg_exempt: fg.fg_exempt,
        grandfathered: fg.grandfathered,
      },
      shares: listPersonalShares(guild.id, fg.user_id).map((s) => s.user_id),
      auth: listPersonalAuth(guild.id, fg.user_id).map((a) => a.user_id),
    } : null,
    mappings: configuredMappings(guild.id, role.id),
    intentional: intentionalDelete,
  };
  const id = insertDeletedRole({
    guildId: guild.id,
    roleId: role.id,
    name: snapshot.name,
    snapshot,
    source: source ?? (intentionalDelete ? 'intentional' : 'deleted'),
    deletedBy: deletedBy ?? await auditDeletedBy(guild, role.id),
    deletedAt: now,
  });
  pruneDeletedRoles(guild.id, {
    retentionDays: settings.retentionDays, cap: settings.cap, now,
  });
  logEvent(guild.client ?? null, guild, 'roles', {
    title: 'Role deleted (cached)',
    summary: `Role **${snapshot.name}** was deleted in **${guild.name}** and saved to the deleted-role cache (#${id}). `
      + `A whitelisted member can bring it back with /roles restore ${id}.`,
    fields: [
      { name: 'Members', value: String(snapshot.memberIds.length), inline: true },
      { name: 'Cache ID', value: String(id), inline: true },
      ...(snapshot.fg ? [{ name: 'FG owner', value: `<@${snapshot.fg.ownerId}>`, inline: true }] : []),
    ],
  });
  return getDeletedRole(guild.id, id);
}

export function markRestoredByGuard(guildId, originalRoleId, newRoleId) {
  const entry = listDeletedRoles(guildId, { includeRestored: true, limit: 50 })
    .find((row) => row.role_id === originalRoleId && !row.restored_at);
  if (!entry) return false;
  return markDeletedRoleRestored(entry.id, {
    restoredRoleId: newRoleId, restoredBy: 'guard',
  });
}

function relinkMappings(guildId, mappings, newRoleId) {
  const relinked = [];
  for (const mapping of mappings ?? []) {
    if (mapping === 'rep') { upsertRepConfig(guildId, { rep_role_id: newRoleId }); relinked.push('Rep role'); }
    else if (mapping === 'vanity_vc') { upsertRepConfig(guildId, { vanity_vc_role_id: newRoleId }); relinked.push('Vanity VC role'); }
    else if (mapping === 'top10') { upsertRepConfig(guildId, { top10_role_id: newRoleId }); relinked.push('Top 10 VC role'); }
    else if (mapping === 'tag_reward') { upsertTagConfig(guildId, { reward_role_id: newRoleId }); relinked.push('tag reward role'); }
    else if (mapping === 'fg_base') { upsertPersonalRoleConfig(guildId, { anchor_role_id: newRoleId }); relinked.push('FG base role'); }
    else if (mapping.startsWith('milestone:')) {
      const days = mapping.slice('milestone:'.length);
      setStreakSettings(guildId, {
        milestoneRoles: { ...streakSettings(guildId).milestoneRoles, [days]: newRoleId },
      });
      relinked.push(`${days}d milestone role`);
    }
  }
  return relinked;
}

export async function restoreDeletedRole(guild, query, {
  actor = null, auto = false,
} = {}) {
  const entry = typeof query === 'object' && query?.snapshot
    ? query : findDeletedRole(guild.id, query);
  if (!entry) throw new BotError('NOT_FOUND', 'No deleted role matches that ID or name in the cache.');
  if (entry.restored_at) {
    throw new BotError('BAD_INPUT',
      `Deleted role #${entry.id} (**${entry.name}**) was already restored${entry.restored_by === 'guard' ? ' by the guard' : ''} as <@&${entry.restored_role_id}>.`);
  }
  const snap = entry.snapshot;
  if (snap.managed) {
    throw new BotError('BAD_INPUT', `**${snap.name}** was a managed/integration role, so the bot cannot recreate it.`);
  }
  const me = guild.members.me;
  const botPosition = me?.roles?.highest?.position ?? null;
  const position = snap.position != null && botPosition != null
    ? Math.max(1, Math.min(snap.position, botPosition - 1)) : undefined;
  const notes = [];
  // Restored Rep/Vanity roles keep pic/link perms (snapshot bitfield,
  // plus the bits if the snapshot predates them and the toggle is on).
  let restorePermissions = BigInt(snap.permissions || '0');
  const repping = reppingSettings(guild.id);
  if ((snap.mappings?.includes('rep') && repping.repPicLinkPermsEnabled)
    || (snap.mappings?.includes('vanity_vc') && repping.vanityPicLinkPermsEnabled)) {
    restorePermissions |= PermissionFlagsBits.AttachFiles | PermissionFlagsBits.EmbedLinks;
  }
  const baseOptions = {
    name: snap.name,
    hoist: Boolean(snap.hoist),
    mentionable: Boolean(snap.mentionable),
    permissions: restorePermissions,
    ...(position ? { position } : {}),
    reason: `Restored deleted role #${entry.id} from cache`,
  };
  if (snap.colors?.secondaryColor) {
    baseOptions.colors = {
      primaryColor: snap.colors.primaryColor,
      secondaryColor: snap.colors.secondaryColor,
      ...(snap.colors.tertiaryColor ? { tertiaryColor: snap.colors.tertiaryColor } : {}),
    };
  } else if (snap.color) {
    baseOptions.color = snap.color;
  }
  if (snap.unicodeEmoji) baseOptions.unicodeEmoji = snap.unicodeEmoji;
  else if (snap.iconBase64) baseOptions.icon = Buffer.from(snap.iconBase64, 'base64');
  else if (snap.iconUrl) baseOptions.icon = snap.iconUrl;

  markBotAction(guild.id, 'role-create');
  let role;
  try {
    role = await guild.roles.create(baseOptions);
  } catch (error) {
    // Gradient/icon may need boosts: retry plainer, report honestly.
    const retry = { ...baseOptions };
    if (retry.colors) { retry.color = retry.colors.primaryColor; delete retry.colors; notes.push('gradient style could not be restored (needs Enhanced Role Styles), solid color used'); }
    if (retry.icon || retry.unicodeEmoji) {
      delete retry.icon; delete retry.unicodeEmoji;
      notes.push('role icon could not be restored (needs level-2 boosts)');
    }
    if (retry.position) { delete retry.position; notes.push('saved position could not be restored'); }
    role = await guild.roles.create(retry).catch(() => { throw error; });
  }
  if (position && role.position !== position && typeof role.setPosition === 'function') {
    await role.setPosition(position, { reason: 'Restore deleted role position' })
      .catch(() => notes.push('saved position could not be restored'));
  }

  let reassigned = 0;
  let missingMembers = 0;
  for (const userId of snap.memberIds ?? []) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) { missingMembers++; continue; }
    if (member.roles.cache.has(role.id)) { reassigned++; continue; }
    markBotAction(guild.id, 'member-role', userId);
    const done = await member.roles.add(role, `Restored deleted role #${entry.id}`)
      .then(() => true).catch(() => false);
    if (done) reassigned++;
    else missingMembers++;
  }
  if (missingMembers) {
    notes.push(`${missingMembers} saved member(s) could not be reassigned (left the server or role hierarchy)`);
  }

  const relinked = relinkMappings(guild.id, snap.mappings, role.id);

  let fgRelinked = false;
  if (snap.fg?.ownerId) {
    const ownerId = snap.fg.ownerId;
    const existing = getPersonalRole(guild.id, ownerId);
    // Don't steal the slot if the owner already has a different live FG role.
    if (!existing?.role_id || existing.role_id === entry.role_id || !existing.active) {
      upsertPersonalRole(guild.id, ownerId, {
        ...(snap.fg.settings ?? {}),
        role_id: role.id, active: 1, remove_after: null, retained_until: null,
        share_open: snap.fg.shares?.length ? 1 : (snap.fg.settings?.share_open ?? 0),
      });
      clearPersonalShares(guild.id, ownerId);
      for (const holderId of snap.fg.shares ?? []) addPersonalShare(guild.id, ownerId, holderId);
      clearPersonalAuth(guild.id, ownerId);
      for (const authId of snap.fg.auth ?? []) addPersonalAuth(guild.id, ownerId, authId);
      setFgMain(guild.id, ownerId, ownerId);
      fgRelinked = true;
    } else {
      notes.push('FG ownership was not re-linked because the owner already has another active FG role');
    }
  }

  markDeletedRoleRestored(entry.id, {
    restoredRoleId: role.id,
    restoredBy: auto ? 'auto-fg' : (actor?.id ?? 'manual'),
  });
  logEvent(guild.client ?? null, guild, 'roles', {
    title: 'Deleted role restored',
    summary: `${actor ? personLabel(actor) : 'The bot'} restored deleted role **${snap.name}** as <@&${role.id}> in **${guild.name}** from cache #${entry.id}. `
      + `${reassigned} member(s) reassigned${relinked.length ? `; re-linked: ${relinked.join(', ')}` : ''}${fgRelinked ? '; FG ownership/shares/auth re-linked' : ''}.`
      + (notes.length ? ` Notes: ${notes.join('; ')}.` : ''),
    fields: [
      { name: 'Cache ID', value: String(entry.id), inline: true },
      { name: 'Members reassigned', value: String(reassigned), inline: true },
    ],
  });
  return { entry, role, reassigned, missingMembers, relinked, fgRelinked, notes };
}

// FG auto-restore on re-rep: newest unrestored, non-intentional FG
// cache entry for this owner.
export function findAutoRestoreFgEntry(guildId, ownerId) {
  if (!deletedRoleSettings(guildId).autoRestoreFg) return null;
  return listDeletedRoles(guildId, { limit: 200 }).find((entry) =>
    entry.snapshot?.fg?.ownerId === ownerId
    && !entry.snapshot?.intentional
    && entry.source !== 'intentional') ?? null;
}

export function deletedRoleCacheHealth(guildId, now = Date.now()) {
  const settings = deletedRoleSettings(guildId);
  const counts = countDeletedRoles(guildId);
  const pruned = settings.enabled
    ? pruneDeletedRoles(guildId, {
      retentionDays: settings.retentionDays, cap: settings.cap, now,
    }) : 0;
  return { ...settings, ...counts, pruned };
}


export { listDeletedRoles };
