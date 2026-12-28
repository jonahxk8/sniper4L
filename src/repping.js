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
// debounce, silently (phase 11: no offline DM, ever). Offline never
// touches tag Rep/FG roles.
import {
  db, getGuildSetting, getRepConfig, getTagConfig, getTagMember,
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
  // Phase 11: max 1 vanity DM per member per rolling window
  // (status-removal revoke + thank-you DM combined). 0 = no cap.
  // Offline removal never DMs at all and never consumes the cap.
  vanityDmCapHours: 24,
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
    vanityDmCapHours: clampInt(saved.vanityDmCapHours, 0, 720,
      DEFAULT_REPPING_SETTINGS.vanityDmCapHours),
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
    vanityDmCapHours: clampInt(next.vanityDmCapHours, 0, 720, 24),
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

// --- Revoke / warning DMs (phase 9: minimal, combined, deduped) ---
// One small DM per drop event: title + one short line + a compact
// "Perks lost" bullet list + one restore line. No field stack, no
// empty fields, no footer — same minimalism as the thank-you embed.
// Instant losses and the FG 3-hour warning ride in the SAME DM (the
// FG line carries the exact deadline); holders still get their own
// warning. Logs stay detailed; DMs do not.
//
// Dedupe: an idempotency claim per guild/user/kind inside a rolling
// window, persisted in rep_thanks. The old guard keyed on the exact
// drop millisecond and re-armed on re-adopt, so a tag flap (drop ->
// re-add -> drop inside a minute, or event + sweep double-fire)
// sent identical DMs twice. A window claim sends once.
export const REVOKE_DM_WINDOW_MS = 5 * 60_000;

export function claimDmOnce(guildId, userId, kind, {
  now = Date.now(), windowMs = REVOKE_DM_WINDOW_MS, value = null,
} = {}) {
  const key = `dm:${kind}`;
  const row = db.prepare(
    'SELECT last_at, last_value FROM rep_thanks WHERE guild_id = ? AND user_id = ? AND kind = ?',
  ).get(guildId, userId, key);
  if (row?.last_at && now - row.last_at < windowMs) return false;
  if (value !== null && row?.last_value === String(value)
    && row?.last_at && now - row.last_at < 24 * 60 * 60_000) return false;
  db.prepare(`INSERT INTO rep_thanks (guild_id, user_id, kind, last_at, last_value, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, kind) DO UPDATE SET
      last_at = excluded.last_at, last_value = excluded.last_value,
      updated_at = excluded.updated_at`)
    .run(guildId, userId, key, now, value === null ? null : String(value), now);
  return true;
}

// Phase 11 state machine — telling "took the vanity off while
// online" apart from "offline without the vanity":
//   online-repping  online/idle/dnd, vanity in status -> grant/restore
//   online-removed  online/idle/dnd, vanity absent, confirmed
//                   -> revoke + DM (subject to the vanity DM cap)
//   offline         offline/invisible/no cached presence: status is
//                   unknowable -> silent removal, no DM, no cap use;
//                   silent restore if the status is there on return
//   unknown         unrecognized status / activities unreadable
//                   -> never DM on uncertainty (silent default)
// Offline -> returns online WITHOUT vanity = online-removed (they
// took it off; DM once, capped). Offline -> returns WITH vanity =
// online-repping (silent restore, no DM pair).
export function classifyVanityPresence(presence, vanityCode) {
  if (!presence || presence.status === 'offline') return 'offline';
  if (!['online', 'idle', 'dnd'].includes(presence.status)
    || !Array.isArray(presence.activities)) return 'unknown';
  return statusHasVanityCode(presence.activities, vanityCode)
    ? 'online-repping' : 'online-removed';
}

// Phase 11: vanity DM cap — max 1 vanity DM per member per guild per
// rolling window (default 24h), across vanity kinds combined
// (online status-removal revoke DM + vanity thank-you DM). Persisted
// via claimDmOnce/rep_thanks, so restarts don't reset it. Role
// changes and logs still happen every time; only the DM is
// suppressed, and suppression is logged DB-only. capHours 0 = no cap
// (and no claim recorded). Offline removal never reaches here.
export function claimVanityDm(client, guild, member, {
  now = Date.now(), source = 'vanity',
} = {}) {
  const capHours = reppingSettings(guild.id).vanityDmCapHours;
  if (!(capHours > 0)) return true;
  if (claimDmOnce(guild.id, member.id, 'vanity-dm-cap',
    { now, windowMs: capHours * 60 * 60_000 })) return true;
  logEvent(client ?? guild?.client ?? null, guild, 'roles', {
    title: 'Vanity DM suppressed',
    summary: `Vanity DM (${source}) for ${personLabel(member)} in **${guild.name}** was skipped (max 1 vanity DM per ${capHours}h). Role changes and logs are unaffected.`,
    actor: member, dbOnly: true,
    details: { source, capHours },
  });
  return false;
}

// Phase 11: offline-caused vanity removal marker. Going offline
// removes the role silently (no DM, cap untouched); coming back
// online and re-earning it must not DM either (no offline/online DM
// pair), so the next grant consumes this marker and suppresses the
// thank-you DM. Persisted in rep_thanks like the other DM state.
const VANITY_OFFLINE_REMOVED_KIND = 'vanity-offline-removed';
export function markVanityOfflineRemoved(guildId, userId, now = Date.now()) {
  db.prepare(`INSERT INTO rep_thanks (guild_id, user_id, kind, last_at, last_value, updated_at)
    VALUES (?, ?, ?, ?, NULL, ?)
    ON CONFLICT(guild_id, user_id, kind) DO UPDATE SET
      last_at = excluded.last_at, updated_at = excluded.updated_at`)
    .run(guildId, userId, VANITY_OFFLINE_REMOVED_KIND, now, now);
}
export function consumeVanityOfflineRemoved(guildId, userId) {
  const row = db.prepare(
    'SELECT last_at FROM rep_thanks WHERE guild_id = ? AND user_id = ? AND kind = ?',
  ).get(guildId, userId, VANITY_OFFLINE_REMOVED_KIND);
  if (!row) return false;
  db.prepare('DELETE FROM rep_thanks WHERE guild_id = ? AND user_id = ? AND kind = ?')
    .run(guildId, userId, VANITY_OFFLINE_REMOVED_KIND);
  return true;
}
export function clearVanityOfflineRemoved(guildId, userId) {
  consumeVanityOfflineRemoved(guildId, userId);
}

// Pure: deduped, non-empty perk lines.
export function cleanPerksLost(perksLost = []) {
  return [...new Set((perksLost ?? [])
    .map((perk) => String(perk ?? '').trim()).filter(Boolean))];
}

// Pure: the FG line for a perks-lost list. Covers every FG state so
// the DM never silently omits the FG role: grace deadline (new or
// already running), kept via VC perms, or already dropped.
export function fgPerkLine(fg = null) {
  if (!fg) return null;
  const name = fg.roleName ? `FG role **${fg.roleName}**` : 'Your FG role';
  const shared = fg.holder ? ' (shared)' : '';
  if (fg.keptViaVc) return `${name}${shared} — kept, your VC perms still qualify you`;
  if (fg.deadline) {
    const unix = Math.floor(fg.deadline / 1000);
    return `${name}${shared} — drops <t:${unix}:R> unless you rep again`;
  }
  if (fg.dropped) return `${name}${shared} — removed`;
  return null;
}

// Pure: minimal DM body — short line, perks bullets, restore line.
export function minimalDmSummary({ line, perksLost = [], restoreLine = null } = {}) {
  const parts = [String(line ?? '').trim()];
  const perks = cleanPerksLost(perksLost);
  if (perks.length) {
    parts.push(`**Perks lost**\n${perks.map((perk) => `• ${perk}`).join('\n')}`);
  }
  if (restoreLine) parts.push(String(restoreLine).trim());
  return parts.filter(Boolean).join('\n\n');
}

// Vanity/offline revoke DM (tag drops use the combined DM in
// streaks.js, which shares this builder + dedupe). `fg` carries the
// FG outcome of the same drop so it is mentioned in this one DM
// instead of a second warning DM.
export async function sendRevokeDm(client, guild, member, {
  kind = 'tag', tag = null, reason = null, perksLost = null, fg = null,
  now = Date.now(), presence = null,
} = {}) {
  // Phase 11 (Jiah): offline vanity removal sends NO DM, ever, and
  // does not consume the vanity DM cap. Role removal + log already
  // happened in the caller.
  if (kind === 'vanity' && reason === 'offline') return false;
  if (kind === 'vanity') {
    // Presence re-checked at DM decision time, not just event time:
    // the cached presence wins over a stale event snapshot, and
    // anything but a confirmed online removal (offline, unknown, or
    // actually repping again) defaults to silent — never DM on
    // uncertainty, never consume the cap.
    const current = guild.presences?.cache?.get(member.id) ?? presence;
    const code = tag ?? getRepConfig(guild.id)?.vanity_code;
    if (classifyVanityPresence(current, code) !== 'online-removed') return false;
  }
  const settings = reppingSettings(guild.id);
  if (!settings.revokeDmEnabled || !member) return false;
  if (!claimDmOnce(guild.id, member.id, `revoke-${kind}`, { now })) return false;
  if (kind === 'vanity'
    && !claimVanityDm(client, guild, member, { now, source: 'revoke' })) return false;
  const title = kind === 'vanity'
    ? 'You stopped repping the vanity'
    : 'You stopped repping the tag';
  const line = kind === 'vanity'
    ? `You took **/${tag ?? 'the vanity'}** out of your status in **${guild.name}**.`
    : `You dropped the **${guild.name}** tag.`;
  let perks = perksLost;
  if (!perks) {
    perks = [];
    if (kind === 'vanity') {
      const repConfig = getRepConfig(guild.id);
      const roleId = repConfig?.vanity_vc_role_id;
      perks.push(`${roleId ? `<@&${roleId}>` : '**Vanity VC**'} voice perms (mute/deafen)`
        + `${settings.vanityPicLinkPermsEnabled ? ' + pic/link perms' : ''}`);
    }
  }
  const fgLine = fgPerkLine(fg);
  if (fgLine) perks = [...perks, fgLine];
  const restoreLine = kind === 'vanity'
    ? `Put **/${tag ?? 'the vanity'}** back in your status to get your perks back.`
    : 'Re-add the tag to get your perks back.';
  return sendBleedDm(client, member.user ?? member, guild, {
    title,
    alert: true,
    summary: minimalDmSummary({ line, perksLost: perks, restoreLine }),
    fields: [],
    footer: null,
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
// Minimal like every revoke DM. The member whose drop started grace
// normally hears about it inside the combined drop DM (perks lost +
// FG deadline); these standalone DMs cover holders, sweep-started
// grace, expiry, and the saved confirmation. Closed DMs are logged
// and never block revocation.
async function fgDm(client, guild, member, options, failTitle, dedupe = null) {
  if (!reppingSettings(guild.id).fgWarningDmEnabled || !member) return false;
  if (dedupe && !claimDmOnce(guild.id, member.id, dedupe.kind, dedupe)) return false;
  const sent = await sendBleedDm(client, member.user ?? member, guild, {
    ...options, fields: [], footer: null,
  });
  if (!sent) {
    logEvent(client ?? guild?.client ?? null, guild, 'roles', {
      title: failTitle,
      summary: `Could not DM ${personLabel(member)} about their FG role in **${guild.name}** (DMs closed or unavailable). Revocation continues regardless.`,
    });
  }
  return sent;
}

export async function sendFgGraceWarningDm(client, guild, member, {
  deadline, roleName = null, holder = false, perksLost = null, now = Date.now(),
} = {}) {
  const settings = reppingSettings(guild.id);
  const unix = Math.floor(deadline / 1000);
  const perks = perksLost ?? [
    fgPerkLine({ deadline, roleName, holder }),
    ...(holder ? [] : ['FG share slots for everyone holding your role']),
  ];
  return fgDm(client, guild, member, {
    title: 'Your FG role drops soon',
    alert: true,
    summary: minimalDmSummary({
      line: `You stopped repping in **${guild.name}**. Your ${holder ? 'shared ' : ''}FG role${roleName ? ` **${roleName}**` : ''} drops in **${formatGrace(settings.fgGraceMinutes)}** (<t:${unix}:R>).`,
      perksLost: perks,
      restoreLine: 'Rep the tag again (or re-qualify via VC perms) before then to keep it.',
    }),
  }, 'FG warning DM failed', {
    kind: `fg-warn-${holder ? 'holder' : 'owner'}`, now,
    value: `${deadline}:${holder ? 'holder' : 'owner'}:${roleName ?? ''}`,
  });
}

export async function sendFgDroppedDm(client, guild, member, {
  roleName = null, holder = false, perksLost = null, now = Date.now(),
} = {}) {
  const settings = reppingSettings(guild.id);
  const perks = perksLost ?? [
    fgPerkLine({ dropped: true, roleName, holder }),
    ...(holder ? [] : ['FG share slots for everyone holding your role']),
  ];
  return fgDm(client, guild, member, {
    title: 'Your FG role dropped',
    alert: true,
    summary: minimalDmSummary({
      line: `Your ${holder ? 'shared ' : ''}FG role${roleName ? ` **${roleName}**` : ''} in **${guild.name}** dropped because you stopped repping.`,
      perksLost: perks,
      restoreLine: `Rep the tag again (or re-qualify via VC perms) within ${settings.fgRetentionDays} days to get it back as it was.`,
    }),
  }, 'FG dropped DM failed', { kind: `fg-dropped-${holder ? 'holder' : 'owner'}`, now });
}

export async function sendFgSavedDm(client, guild, member, {
  roleName = null, holder = false, now = Date.now(),
} = {}) {
  return fgDm(client, guild, member, {
    title: 'Your FG role is safe',
    summary: `You are repping again in **${guild.name}**, so your ${holder ? 'shared ' : ''}FG role${roleName ? ` **${roleName}**` : ''} stays.`,
  }, 'FG saved DM failed', { kind: `fg-safe-${holder ? 'holder' : 'owner'}`, now });
}
