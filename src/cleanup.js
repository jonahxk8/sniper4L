import {
  clearPersonalAuth, getPersonalRole, listAllPersonalShares, listPersonalRoles,
  removePersonalShare, upsertPersonalRole,
} from './database.js';
import { snapshotDeletedRole } from './deletedRoles.js';
import { logEvent, pruneOldBotLogs } from './logs.js';
import { canManageRole } from './permissions.js';
import { markBotAction } from './botActions.js';

// Orphan cleanup for FG roles (phase 2, item 7).
// Only roles recorded in personal_roles are ever deleted. Saved settings
// (name/color/icon/...) are kept, so re-adopting the tag recreates the role.

const UNKNOWN_MEMBER = 10007;
const UNKNOWN_ROLE = 10011;

// Pure eligibility for one personal_roles row. ownerInGuild / roleExists are
// true, false, or null/undefined when Discord could not confirm either way
// (unknown never triggers cleanup).
export function cleanupEligibility(row, { ownerInGuild = null, roleExists = null, now = Date.now() } = {}) {
  const reasons = [];
  if (!row) return { eligible: false, action: null, reasons };
  const pastGrace = Boolean(row.remove_after && row.remove_after <= now);
  const retentionExpired = Boolean(row.retained_until && row.retained_until <= now);
  const retained = Boolean(row.retained_until && row.retained_until > now);
  if (row.role_id && roleExists === false && !retained) reasons.push('role-deleted');
  if (ownerInGuild === false && (row.role_id || row.active)) reasons.push('owner-left');
  // Grace-expired FG roles are revoked + retained by the repping sweep,
  // not deleted here; only retention expiry deletes the role object
  // (through the deleted-role cache, so re-repping can bring it back).
  if (retentionExpired && row.role_id) reasons.push('retention-expired');
  void pastGrace;
  if (!reasons.length) return { eligible: false, action: null, reasons };
  // A role that still exists in Discord is deleted for owner-left /
  // grace-expired orphans; a role already gone only needs its row cleaned.
  const action = row.role_id && roleExists !== false && reasons.some((r) => r !== 'role-deleted')
    ? 'delete-role'
    : 'clean-row';
  return { eligible: true, action, reasons };
}

async function fetchMemberState(guild, userId) {
  const cached = guild.members.cache.get(userId);
  if (cached) return { member: cached, inGuild: true };
  try {
    const member = await guild.members.fetch(userId);
    return { member, inGuild: true };
  } catch (error) {
    return { member: null, inGuild: error?.code === UNKNOWN_MEMBER ? false : null };
  }
}

async function fetchRoleState(guild, roleId) {
  if (!roleId) return { role: null, exists: false };
  const cached = guild.roles.cache.get(roleId);
  if (cached) return { role: cached, exists: true };
  try {
    const role = await guild.roles.fetch(roleId);
    return { role, exists: Boolean(role) };
  } catch (error) {
    return { role: null, exists: error?.code === UNKNOWN_ROLE ? false : null };
  }
}

export async function cleanupOrphans(client, guild, { now = Date.now() } = {}) {
  const counts = { rolesDeleted: 0, sharesRemoved: 0, rowsCleaned: 0, skipped: 0 };
  const removedShareKeys = new Set();
  const dropShare = (ownerId, userId) => {
    const key = `${ownerId}:${userId}`;
    if (removedShareKeys.has(key)) return;
    if (removePersonalShare(guild.id, ownerId, userId)) {
      removedShareKeys.add(key);
      counts.sharesRemoved++;
    }
  };

  for (const row of listPersonalRoles(guild.id)) {
    const [{ inGuild: ownerInGuild }, { role, exists: roleExists }] = await Promise.all([
      fetchMemberState(guild, row.user_id),
      fetchRoleState(guild, row.role_id),
    ]);
    const { eligible, action } = cleanupEligibility(row, { ownerInGuild, roleExists, now });
    if (!eligible) continue;

    if (action === 'delete-role') {
      // Never delete a role that is not the tracked FG role, and
      // never fight hierarchy: leave the row for the next sweep instead.
      if (!role || role.id !== row.role_id || !canManageRole(guild, role).ok) {
        counts.skipped++;
        continue;
      }
      // Strip holders first so nobody keeps a dangling assignment.
      for (const share of listAllPersonalShares(guild.id).filter((s) => s.owner_id === row.user_id)) {
        const { member } = await fetchMemberState(guild, share.user_id);
        if (member?.roles?.cache?.has(role.id)) {
          markBotAction(guild.id, 'member-role', share.user_id);
          await member.roles.remove(role, 'Orphan FG role cleanup').catch(() => {});
        }
      }
      await snapshotDeletedRole(guild, role, { source: 'fg-cleanup' }).catch(() => null);
      markBotAction(guild.id, 'role-delete', role.id);
      const deleted = await role.delete('Orphan FG role cleanup')
        .then(() => true).catch(() => false);
      if (!deleted) { counts.skipped++; continue; }
      counts.rolesDeleted++;
    }

    for (const share of listAllPersonalShares(guild.id).filter((s) => s.owner_id === row.user_id)) {
      dropShare(share.owner_id, share.user_id);
    }
    clearPersonalAuth(guild.id, row.user_id);
    upsertPersonalRole(guild.id, row.user_id, {
      role_id: null, active: 0, share_open: 0, remove_after: null, retained_until: null,
    });
    counts.rowsCleaned++;
  }

  // Stale share rows: holder left, owner row gone, or tracked role gone.
  for (const share of listAllPersonalShares(guild.id)) {
    const owner = getPersonalRole(guild.id, share.owner_id);
    if (share.retained_until && share.retained_until > now) continue;
    if (!owner || !owner.role_id) { dropShare(share.owner_id, share.user_id); continue; }
    const { exists } = await fetchRoleState(guild, owner.role_id);
    if (exists === false) { dropShare(share.owner_id, share.user_id); continue; }
    const { inGuild } = await fetchMemberState(guild, share.user_id);
    if (inGuild === false) dropShare(share.owner_id, share.user_id);
  }

  const total = counts.rolesDeleted + counts.sharesRemoved + counts.rowsCleaned;
  if (total > 0) {
    logEvent(client, guild, 'roles', {
      title: 'Orphan cleanup',
      summary: `Cleaned up orphan FG roles in **${guild.name}**: `
        + `${counts.rolesDeleted} role${counts.rolesDeleted === 1 ? '' : 's'} deleted, `
        + `${counts.sharesRemoved} share${counts.sharesRemoved === 1 ? '' : 's'} removed, `
        + `${counts.rowsCleaned} row${counts.rowsCleaned === 1 ? '' : 's'} cleaned.`,
      fields: [
        { name: 'Roles deleted', value: String(counts.rolesDeleted), inline: true },
        { name: 'Shares removed', value: String(counts.sharesRemoved), inline: true },
        { name: 'Rows cleaned', value: String(counts.rowsCleaned), inline: true },
      ],
    });
  }
  return counts;
}

let cleanupTimer = null;
export function startCleanupService(client, { intervalMs = 6 * 60 * 60 * 1000, initialDelayMs = 60 * 1000 } = {}) {
  if (cleanupTimer) return cleanupTimer;
  const run = async () => {
    for (const guild of client.guilds.cache.values()) {
      try { pruneOldBotLogs(guild.id); } catch {}
      await cleanupOrphans(client, guild).catch((error) => {
        console.error('[cleanup]', { guildId: guild.id, action: 'sweep', outcome: 'failed', error: error.message });
      });
    }
  };
  const initial = setTimeout(run, initialDelayMs);
  initial.unref?.();
  cleanupTimer = setInterval(run, intervalMs);
  cleanupTimer.unref?.();
  return cleanupTimer;
}
