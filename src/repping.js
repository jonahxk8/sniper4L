// Bleed/greed-style repping system (phase 7).
//
// Default: INSTANT revocation for Rep / tag reward / milestone /
// Vanity VC roles the moment a confirmed tag/vanity drop is detected.
// FG roles are the exception (Jiah): they keep a 3-hour grace before
// dropping, with an immediate warning DM to the owner/holders.
// fgGraceMinutes is configurable (0 = FG drops instantly too).
// Unknown/null tag data NEVER revokes. For vanity (phase 8): a
// confirmed online presence whose custom status no longer carries
// the code is a drop, and so is going offline/invisible (the status
// is hidden, so they are not repping it) — after a short anti-flap
// debounce. Offline never touches tag Rep/FG roles.
import {
  getGuildSetting, getRepConfig, getTagConfig, getTagMember,
  listAllPersonalShares, listMilestoneGrants, listPersonalRoles,
  listRepRoleGrants, listTagMembers, setGuildSetting,
} from './database.js';
import { hasEarnedVcPerm } from './capabilities.js';
import { statusHasVanityCode } from './guildTag.js';
import { personLabel } from './bleed.js';
import { logEvent, sendBleedDm } from './logs.js';

export const DEFAULT_REPPING_SETTINGS = Object.freeze({
  // FG-only grace before the role drops (default 3 hours).
  fgGraceMinutes: 180,
  // Warning DM when FG grace starts / expires (default on).
  fgWarningDmEnabled: true,
  // DM the member when rep roles are revoked / start expiring.
  // Default ON, preserving the old welcome-back DM behavior.
  revokeDmEnabled: true,
  // How long FG config + share/auth lists are retained after an
  // instant revocation so re-repping restores the role as it was.
  fgRetentionDays: 30,
  // Phase 8: going offline/invisible removes Vanity VC (debounced).
  vanityOfflineRemoveEnabled: true,
  vanityOfflineDebounceSeconds: 25,
  // Phase 8: Attach Files + Embed Links on the Rep / Vanity VC roles.
  repPicLinkPermsEnabled: true,
  vanityPicLinkPermsEnabled: true,
});

const clampInt = (value, min, max, fallback) => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export function reppingSettings(guildId) {
  const saved = getGuildSetting(guildId, 'repping', null) ?? {};
  // Legacy: the revoke DM used to be the streaks welcome-back toggle.
  const legacyDm = getGuildSetting(guildId, 'streaks', null)?.welcomeDmEnabled;
  return {
    fgGraceMinutes: clampInt(saved.fgGraceMinutes ?? saved.graceMinutes, 0, 7 * 24 * 60,
      DEFAULT_REPPING_SETTINGS.fgGraceMinutes),
    fgWarningDmEnabled: saved.fgWarningDmEnabled !== false,
    revokeDmEnabled: saved.revokeDmEnabled !== undefined
      ? Boolean(saved.revokeDmEnabled)
      : legacyDm !== false,
    fgRetentionDays: clampInt(saved.fgRetentionDays, 1, 365,
      DEFAULT_REPPING_SETTINGS.fgRetentionDays),
    vanityOfflineRemoveEnabled: saved.vanityOfflineRemoveEnabled !== false,
    vanityOfflineDebounceSeconds: clampInt(saved.vanityOfflineDebounceSeconds, 0, 300,
      DEFAULT_REPPING_SETTINGS.vanityOfflineDebounceSeconds),
    repPicLinkPermsEnabled: saved.repPicLinkPermsEnabled !== false,
    vanityPicLinkPermsEnabled: saved.vanityPicLinkPermsEnabled !== false,
  };
}

export function setReppingSettings(guildId, patch) {
  const next = { ...reppingSettings(guildId), ...patch };
  return setGuildSetting(guildId, 'repping', {
    fgGraceMinutes: clampInt(next.fgGraceMinutes, 0, 7 * 24 * 60, 180),
    fgWarningDmEnabled: Boolean(next.fgWarningDmEnabled),
    revokeDmEnabled: Boolean(next.revokeDmEnabled),
    fgRetentionDays: clampInt(next.fgRetentionDays, 1, 365, 30),
    vanityOfflineRemoveEnabled: Boolean(next.vanityOfflineRemoveEnabled),
    vanityOfflineDebounceSeconds: clampInt(next.vanityOfflineDebounceSeconds, 0, 300, 25),
    repPicLinkPermsEnabled: Boolean(next.repPicLinkPermsEnabled),
    vanityPicLinkPermsEnabled: Boolean(next.vanityPicLinkPermsEnabled),
  });
}

export function fgGraceMs(guildId) {
  return reppingSettings(guildId).fgGraceMinutes * 60_000;
}
// Back-compat alias (FG grace is the only grace).
export const graceMs = fgGraceMs;

export function fgRetentionMs(guildId) {
  return reppingSettings(guildId).fgRetentionDays * 24 * 60 * 60 * 1000;
}

export function formatGrace(graceMinutes) {
  const minutes = Math.trunc(Number(graceMinutes) || 0);
  if (minutes <= 0) return 'instant';
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  if (minutes > 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}m`;
}

// Confirmed-not-repping check for sweeps/drift: the stored tag state
// must be a confirmed removal/switch. 'unknown' (or no row) is never
// a drop, and an earned VC perm keeps FG qualification alive.
export function confirmedNotRepping(guildId, userId) {
  const state = getTagMember(guildId, userId)?.wearing_state;
  return state === 'removed' || state === 'other-guild';
}

export function confirmedUnqualified(guildId, userId, member = null) {
  return confirmedNotRepping(guildId, userId)
    && !hasEarnedVcPerm(guildId, userId, member);
}

// --- Fast-sweep health (doctor) ---
const sweepHealth = new Map();

export function recordReppingSweep(guildId, stats, now = Date.now()) {
  sweepHealth.set(guildId, { at: now, ...stats });
}

export function reppingSweepHealth(guildId) {
  return sweepHealth.get(guildId) ?? null;
}

// --- Revoke DM ---
// Tag drops keep the once-per-drop welcome-back DM in streaks.js
// (custom template support); this covers vanity drops and is the
// shared wording for instant revocation.
export async function sendRevokeDm(client, guild, member, {
  kind = 'tag', tag = null, reason = null,
} = {}) {
  const settings = reppingSettings(guild.id);
  if (!settings.revokeDmEnabled || !member) return false;
  const grace = 0; // Rep/vanity roles always revoke instantly
  const what = kind === 'vanity' && reason === 'offline'
    ? `You went offline, so you are not repping the **${guild.name}** vanity${tag ? ` (**/${tag}**)` : ''} right now. Come back online with it in your status to get **Vanity VC** back.`
    : kind === 'vanity'
    ? `You stopped repping the **${guild.name}** vanity${tag ? ` (**/${tag}**)` : ''} in your status.`
    : `You stopped repping the **${guild.name}** tag${tag ? ` (**${tag}**)` : ''}.`;
  const consequence = grace > 0
    ? `Your rep roles expire in **${formatGrace(grace)}** — rep again before then to keep them.`
    : 'Your rep roles were removed. Rep again to get them back.';
  return sendBleedDm(client, member.user ?? member, guild, {
    title: grace > 0 ? 'Your rep roles are expiring' : 'Your rep roles were removed',
    alert: true,
    summary: `${personLabel(member)} ${what} ${consequence}`,
    fields: [
      { name: 'Server', value: `**${guild.name}**`, inline: true },
      { name: 'Revocation', value: grace > 0 ? `In ${formatGrace(grace)}` : 'Instant', inline: true },
      ...(tag ? [{ name: kind === 'vanity' ? 'Vanity' : 'Tag', value: kind === 'vanity' ? `/${tag}` : tag, inline: true }] : []),
    ],
  });
}

export function logRevocation(client, guild, member, {
  title, summary, fields = [],
}) {
  logEvent(client ?? guild?.client ?? null, guild, 'roles', { title, summary, fields });
}

// --- Drift report (doctor) ---
// Members still holding rep-earned roles while confirmed not repping,
// past any configured FG grace. Unknown data is never drift. Read-only:
// the fast sweep is what actually revokes.
export function reppingDrift(guild, now = Date.now()) {
  const guildId = guild.id;
  const settings = reppingSettings(guildId);
  const details = [];
  const label = (userId) => {
    const member = guild.members?.cache?.get(userId);
    return member ? personLabel(member) : `<@${userId}>`;
  };
  const pastGrace = (removeAfter) => !removeAfter || removeAfter <= now;

  for (const grant of listRepRoleGrants(guildId, 'rep')) {
    if (!grant.granted_by_bot || !pastGrace(grant.remove_after)) continue;
    if (confirmedNotRepping(guildId, grant.user_id)) {
      details.push(`${label(grant.user_id)} holds the Rep role while not repping the tag`);
    }
  }
  const tagConfig = getTagConfig(guildId);
  if (tagConfig?.remove_on_drop && tagConfig.reward_role_id) {
    for (const row of listTagMembers(guildId)) {
      if (row.reward_granted_by_bot && confirmedNotRepping(guildId, row.user_id)) {
        details.push(`${label(row.user_id)} holds the tag reward role while not repping the tag`);
      }
    }
  }
  // Milestone roles.
  const milestoneUsers = new Set(listMilestoneGrants(guildId).map((g) => g.user_id));
  for (const userId of milestoneUsers) {
    if (confirmedNotRepping(guildId, userId)) {
      details.push(`${label(userId)} holds a milestone role while not repping the tag`);
    }
  }
  // FG owners/holders with no remaining qualification.
  for (const row of listPersonalRoles(guildId)) {
    if (!row.active || row.fg_exempt || !pastGrace(row.remove_after)) continue;
    const member = guild.members?.cache?.get(row.user_id) ?? null;
    if (confirmedUnqualified(guildId, row.user_id, member)) {
      details.push(`${label(row.user_id)} owns an active FG role while not repping / without VC perms`);
    }
  }
  const ownerRows = new Map(listPersonalRoles(guildId)
    .filter((row) => row.active && !row.fg_exempt).map((row) => [row.user_id, row]));
  const activeOwners = new Set(ownerRows.keys());
  const seenHolders = new Set();
  for (const share of listAllPersonalShares(guildId)) {
    if (!activeOwners.has(share.owner_id) || share.user_id === share.owner_id) continue;
    if (share.remove_after && share.remove_after > now) continue;
    if (share.retained_until) continue; // already stripped, retained for restore
    const key = `${share.owner_id}:${share.user_id}`;
    if (seenHolders.has(key)) continue;
    seenHolders.add(key);
    const member = guild.members?.cache?.get(share.user_id) ?? null;
    const roleId = ownerRows.get(share.owner_id)?.role_id;
    if (confirmedUnqualified(guildId, share.user_id, member)
      && roleId && member?.roles?.cache?.has(roleId)) {
      details.push(`${label(share.user_id)} holds a shared FG role while not repping / without VC perms`);
    }
  }
  // Vanity VC: confirmed online presence without the code, or (phase 8,
  // toggle on) offline/invisible/no cached presence while holding it.
  const repConfig = getRepConfig(guildId);
  let vanityOfflineHolders = 0;
  if (repConfig?.vanity_vc_enabled && repConfig.vanity_code) {
    for (const grant of listRepRoleGrants(guildId, 'vanity_vc')) {
      if (!grant.granted_by_bot) continue;
      const presence = guild.presences?.cache?.get(grant.user_id);
      if (!presence || presence.status === 'offline') {
        if (settings.vanityOfflineRemoveEnabled) {
          vanityOfflineHolders++;
          details.push(`${label(grant.user_id)} holds Vanity VC while offline`);
        }
        continue;
      }
      if (!['online', 'idle', 'dnd'].includes(presence.status)
        || !Array.isArray(presence.activities)) continue;
      if (!statusHasVanityCode(presence.activities, repConfig.vanity_code)) {
        details.push(`${label(grant.user_id)} holds Vanity VC while their status does not rep the vanity`);
      }
    }
  }
  return {
    count: details.length,
    details: details.slice(0, 10),
    fgGraceMinutes: settings.fgGraceMinutes,
    revokeDmEnabled: settings.revokeDmEnabled,
    fgRetentionDays: settings.fgRetentionDays,
    vanityOfflineHolders,
    vanityOfflineRemoveEnabled: settings.vanityOfflineRemoveEnabled,
    vanityOfflineDebounceSeconds: settings.vanityOfflineDebounceSeconds,
  };
}

// --- FG grace warning DMs ---
// Sent immediately when FG grace starts, again if it expires, and a
// short confirmation if re-repping saves the role. Closed DMs are
// logged and never block revocation.
async function fgDm(client, guild, member, options, failTitle) {
  if (!reppingSettings(guild.id).fgWarningDmEnabled || !member) return false;
  const sent = await sendBleedDm(client, member.user ?? member, guild, options);
  if (!sent) {
    logEvent(client ?? guild?.client ?? null, guild, 'roles', {
      title: failTitle,
      summary: `Could not DM ${personLabel(member)} about their FG role in **${guild.name}** (DMs closed or unavailable). Revocation continues regardless.`,
    });
  }
  return sent;
}

export async function sendFgGraceWarningDm(client, guild, member, {
  deadline, roleName = null, holder = false,
} = {}) {
  const settings = reppingSettings(guild.id);
  const unix = Math.floor(deadline / 1000);
  return fgDm(client, guild, member, {
    title: 'Your FG role drops soon',
    alert: true,
    summary: `${personLabel(member)} you stopped repping in **${guild.name}**. `
      + `Your ${holder ? 'shared ' : ''}FG role${roleName ? ` (**${roleName}**)` : ''} drops in **${formatGrace(settings.fgGraceMinutes)}** `
      + `(<t:${unix}:R>, at <t:${unix}:F>) unless you rep the tag again or re-qualify via VC perms.`,
    fields: [
      { name: 'Server', value: `**${guild.name}**`, inline: true },
      { name: 'FG role drops', value: `<t:${unix}:R>`, inline: true },
      { name: 'Deadline', value: `<t:${unix}:F>`, inline: true },
    ],
  }, 'FG warning DM failed');
}

export async function sendFgDroppedDm(client, guild, member, {
  roleName = null, holder = false,
} = {}) {
  const settings = reppingSettings(guild.id);
  return fgDm(client, guild, member, {
    title: 'Your FG role dropped',
    alert: true,
    summary: `${personLabel(member)} your ${holder ? 'shared ' : ''}FG role${roleName ? ` (**${roleName}**)` : ''} in **${guild.name}** dropped because you stopped repping. `
      + `Rep the tag again (or re-qualify via VC perms) within ${settings.fgRetentionDays} days to get it back as it was.`,
    fields: [
      { name: 'Server', value: `**${guild.name}**`, inline: true },
      { name: 'Restore window', value: `${settings.fgRetentionDays} days`, inline: true },
    ],
  }, 'FG dropped DM failed');
}

export async function sendFgSavedDm(client, guild, member, {
  roleName = null, holder = false,
} = {}) {
  return fgDm(client, guild, member, {
    title: 'Your FG role is safe',
    summary: `${personLabel(member)} you are repping again in **${guild.name}**, so your ${holder ? 'shared ' : ''}FG role${roleName ? ` (**${roleName}**)` : ''} stays. The drop warning is cancelled.`,
    fields: [{ name: 'Server', value: `**${guild.name}**`, inline: true }],
  }, 'FG saved DM failed');
}
