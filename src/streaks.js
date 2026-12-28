import { PermissionFlagsBits } from 'discord.js';
import {
  db, deleteMilestoneGrant, getGuildSetting, getPersonalRole, getPersonalRoleConfig,
  getRepConfig,
  getTagMember, insertTagEvent, listMilestoneGrants, listTagEvents, listTagMembers,
  setGuildSetting, setMilestoneGrant, getMilestoneGrant,
} from './database.js';
import { personLabel } from './bleed.js';
import { logEvent, sendBleedDm } from './logs.js';
import { renderTemplate } from './guildTag.js';
import { canManageRole } from './permissions.js';
import { markBotAction } from './botActions.js';
import {
  claimDmOnce, fgPerkLine, minimalDmSummary, reppingSettings,
} from './repping.js';

// Rep streaks, tiers, milestones, leaderboard, welcome-back DM (phase 2).
// Data lives on guild_tag_member: wearing_since (current session start),
// total_wearing_ms (completed sessions), last_drop_at, welcome_dm_drop_at.
// upsertTagMember never touches those columns, so direct updates here are
// preserved by the reconcile upsert.

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MILESTONE_DAYS = Object.freeze([7, 30, 90]);

export const DEFAULT_TIERS = Object.freeze([
  { name: 'Bronze', days: 0, perks: { icon: false, shareSlots: 3, hoist: false, mentionable: false } },
  { name: 'Silver', days: 7, perks: { icon: false, shareSlots: 10, hoist: true, mentionable: false } },
  { name: 'Gold', days: 30, perks: { icon: true, shareSlots: 25, hoist: true, mentionable: true } },
  { name: 'Diamond', days: 90, perks: { icon: true, shareSlots: 50, hoist: true, mentionable: true } },
]);

export const DEFAULT_STREAK_SETTINGS = Object.freeze({
  milestonesEnabled: true,
  milestoneRoles: {},
  tiersEnabled: true,
  tierThresholds: { silver: 7, gold: 30, diamond: 90 },
  welcomeDmEnabled: true,
  welcomeDmMessage: null,
});

export function streakSettings(guildId) {
  const saved = getGuildSetting(guildId, 'streaks', null) ?? {};
  return {
    ...DEFAULT_STREAK_SETTINGS,
    ...saved,
    milestoneRoles: { ...(saved.milestoneRoles ?? {}) },
    tierThresholds: { ...DEFAULT_STREAK_SETTINGS.tierThresholds, ...(saved.tierThresholds ?? {}) },
  };
}

export function setStreakSettings(guildId, patch) {
  const next = { ...streakSettings(guildId), ...patch };
  return setGuildSetting(guildId, 'streaks', next);
}

function sessionMs(row, now) {
  if (!row?.wearing_since) return 0;
  // Confirmed non-wearing rows keep no live session (wearing_since is
  // cleared on drop; this also guards stale rows).
  if (row.wearing_state && row.wearing_state !== 'wearing') return 0;
  return Math.max(0, now - row.wearing_since);
}

// Pure: whole days of the current uninterrupted streak.
export function streakDays(row, now = Date.now()) {
  return Math.floor(sessionMs(row, now) / DAY_MS);
}

// Pure: whole days worn in total, completed sessions + current session.
export function totalDays(row, now = Date.now()) {
  const completed = Math.max(0, Number(row?.total_wearing_ms) || 0);
  return Math.floor((completed + sessionMs(row, now)) / DAY_MS);
}

export function milestoneDue(days) {
  const value = Math.max(0, Math.floor(Number(days) || 0));
  return MILESTONE_DAYS.filter((milestone) => value >= milestone);
}

// Pure tier lookup. thresholds may override the Silver/Gold/Diamond cutoffs.
// Returns the tier plus the member's days and the tier's own threshold.
export function tierForDays(days, thresholds = DEFAULT_STREAK_SETTINGS.tierThresholds) {
  const value = Math.max(0, Math.floor(Number(days) || 0));
  const cutoffs = {
    silver: Number(thresholds?.silver ?? 7),
    gold: Number(thresholds?.gold ?? 30),
    diamond: Number(thresholds?.diamond ?? 90),
  };
  const tiers = DEFAULT_TIERS.map((tier) => ({
    ...tier,
    days: tier.name === 'Bronze' ? 0 : cutoffs[tier.name.toLowerCase()],
    perks: { ...tier.perks },
  })).sort((a, b) => a.days - b.days);
  let current = tiers[0];
  for (const tier of tiers) if (value >= tier.days) current = tier;
  const next = tiers.find((tier) => tier.days > value) ?? null;
  return {
    name: current.name,
    days: value,
    threshold: current.days,
    minDays: current.days,
    perks: { ...current.perks },
    nextTier: next ? { name: next.name, days: next.days, perks: { ...next.perks } } : null,
  };
}

function ensureTagRow(guildId, userId, now) {
  db.prepare(`INSERT INTO guild_tag_member (guild_id, user_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO NOTHING`).run(guildId, userId, now);
}

// Adoption starts a fresh session (tagReconcile sets wearing_since); here we
// only re-arm the welcome-back DM guard for the next drop.
export function recordAdoption(guildId, userId, now = Date.now()) {
  ensureTagRow(guildId, userId, now);
  insertTagEvent({
    guildId, userId, event: 'adopted', at: now,
    dedupeKey: `adopt:${guildId}:${userId}:${now}`,
  });
  db.prepare('UPDATE guild_tag_member SET welcome_dm_drop_at = NULL WHERE guild_id = ? AND user_id = ?')
    .run(guildId, userId);
  return getTagMember(guildId, userId);
}

// Confirmed drop: fold the finished session into total_wearing_ms.
// Idempotent per session: a drop already recorded at/after wearing_since
// is not counted twice.
export function recordDrop(guildId, userId, now = Date.now()) {
  ensureTagRow(guildId, userId, now);
  const row = getTagMember(guildId, userId);
  const alreadyRecorded = row?.wearing_since && row?.last_drop_at
    && row.last_drop_at >= row.wearing_since;
  const session = alreadyRecorded ? 0 : sessionMs(row, now);
  if (!alreadyRecorded) {
    insertTagEvent({
      guildId, userId, event: 'dropped', at: now,
      dedupeKey: `drop:${guildId}:${userId}:${row?.wearing_since ?? now}`,
      details: { sessionMs: session },
    });
  }
  db.prepare(`UPDATE guild_tag_member
    SET total_wearing_ms = COALESCE(total_wearing_ms, 0) + ?, last_drop_at = ?
    WHERE guild_id = ? AND user_id = ?`).run(session, now, guildId, userId);
  return getTagMember(guildId, userId);
}

function boardRow(row, now) {
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    wearing: row.wearing_state === 'wearing',
    wearingSince: row.wearing_since ?? null,
    streakDays: streakDays(row, now),
    totalDays: totalDays(row, now),
    lastDropAt: row.last_drop_at ?? null,
  };
}

// Current wearers ranked by current streak, then total days worn.
export function leaderboard(guildId, { now = Date.now(), limit = 10, includeDropped = false } = {}) {
  return listTagMembers(guildId)
    .filter((row) => includeDropped || row.wearing_state === 'wearing')
    .map((row) => boardRow(row, now))
    .sort((a, b) => b.streakDays - a.streakDays
      || b.totalDays - a.totalDays
      || (a.wearingSince ?? Infinity) - (b.wearingSince ?? Infinity))
    .slice(0, Math.max(0, limit));
}

// Approximation: we only track the current session, not per-day history, so
// "weekly" is the overlap of the current streak with the last 7 days
// (min(streak, 7d)), tie-broken by total days. Dropped members are excluded
// because their finished session length inside the window is not stored.
// Days worn within the last `days` days (current wearers), for the
// paged tag leaderboard (1d/7d/14d/30d).
export function windowTop(guildId, days, { now = Date.now(), limit = 10 } = {}) {
  return leaderboard(guildId, { now, limit: 1000 })
    .map((row) => ({ ...row, windowDays: Math.min(row.streakDays, days) }))
    .filter((row) => row.windowDays > 0)
    .sort((a, b) => b.windowDays - a.windowDays
      || b.streakDays - a.streakDays || b.totalDays - a.totalDays)
    .slice(0, limit);
}

export function weeklyTop(guildId, { now = Date.now(), limit = 10 } = {}) {
  return listTagMembers(guildId)
    .filter((row) => row.wearing_state === 'wearing' && row.wearing_since)
    .map((row) => ({
      ...boardRow(row, now),
      weeklyDays: Math.min(sessionMs(row, now), 7 * DAY_MS) / DAY_MS,
    }))
    .sort((a, b) => b.weeklyDays - a.weeklyDays || b.totalDays - a.totalDays)
    .slice(0, Math.max(0, limit));
}

// Effective tier + perks for a member. perks.shareSlots is already the
// effective limit: min(admin max_shares, tier slots), or the admin max for
// grandfathered owners / when tiers are disabled (who get every perk).
export function tierForMember(guildId, userId, { now = Date.now() } = {}) {
  const settings = streakSettings(guildId);
  const row = getTagMember(guildId, userId);
  const days = streakDays(row, now);
  const tier = tierForDays(days, settings.tierThresholds);
  const grandfathered = Boolean(getPersonalRole(guildId, userId)?.grandfathered);
  const adminMaxShares = getPersonalRoleConfig(guildId)?.max_shares ?? 10;
  const unrestricted = grandfathered || !settings.tiersEnabled;
  const perks = unrestricted
    ? { icon: true, shareSlots: adminMaxShares, hoist: true, mentionable: true }
    : { ...tier.perks, shareSlots: Math.min(adminMaxShares, tier.perks.shareSlots) };
  return {
    name: tier.name,
    days,
    totalDays: totalDays(row, now),
    threshold: tier.threshold,
    nextTier: tier.nextTier,
    perks,
    tierShareSlots: tier.perks.shareSlots,
    adminMaxShares,
    shareLimit: perks.shareSlots,
    grandfathered,
    tiersEnabled: settings.tiersEnabled,
  };
}

export function effectiveShareLimit(guildId, userId) {
  return tierForMember(guildId, userId).perks.shareSlots;
}

// --- Milestone roles ---
async function resolveMilestoneRole(client, guild, days, settings) {
  const configuredId = settings.milestoneRoles?.[days] ?? settings.milestoneRoles?.[String(days)] ?? null;
  if (configuredId) {
    const role = await guild.roles.fetch(configuredId).catch(() => null);
    if (role) return role;
    // Configured role was deleted: fall through and recreate an auto role,
    // updating the setting so the sweep stays self-healing.
  }
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) return null;
  if ((me.roles.highest.position ?? 0) <= 1) return null;
  if (guild.roles.cache.size >= 250) return null;
  markBotAction(guild.id, 'role-create');
  const role = await guild.roles.create({
    name: `Rep ${days}d`,
    mentionable: false,
    hoist: false,
    permissions: [],
    reason: `Rep streak milestone (${days} days)`,
  }).catch(() => null);
  if (!role) return null;
  const target = Math.max(1, me.roles.highest.position - 1);
  if (role.position !== target) {
    markBotAction(guild.id, 'role', role.id);
    await role.setPosition(target, { reason: 'Position milestone role below the bot' }).catch(() => {});
  }
  setStreakSettings(guild.id, {
    milestoneRoles: { ...streakSettings(guild.id).milestoneRoles, [days]: role.id },
  });
  return role;
}

// Remove only milestone roles the bot itself granted (milestone_grants rows).
export async function removeMilestoneRoles(client, guild, memberOrId) {
  const userId = typeof memberOrId === 'string' ? memberOrId : memberOrId.id;
  const grants = listMilestoneGrants(guild.id, userId);
  if (!grants.length) return 0;
  const member = typeof memberOrId === 'string'
    ? await guild.members.fetch(userId).catch(() => null) : memberOrId;
  let removed = 0;
  const roleIds = [...new Set(grants.map((g) => g.role_id).filter(Boolean))];
  for (const grant of grants) deleteMilestoneGrant(guild.id, userId, grant.milestone_days);
  for (const roleId of roleIds) {
    const role = await guild.roles.fetch(roleId).catch(() => null);
    if (!role || !member?.roles?.cache?.has(roleId)) continue;
    if (!canManageRole(guild, role).ok) continue;
    markBotAction(guild.id, 'member-role', userId);
    const done = await member.roles.remove(role, 'Rep streak milestone ended (tag dropped)')
      .then(() => true).catch(() => false);
    if (done) removed++;
  }
  return removed;
}

const TIER_RANK = Object.freeze({ Bronze: 0, Silver: 1, Gold: 2, Diamond: 3 });

export async function sweepMilestones(client, guild, { now = Date.now() } = {}) {
  const settings = streakSettings(guild.id);
  const result = { granted: 0, removed: 0, checked: 0, skipped: 0, thanked: 0 };
  // Dynamic import: repThanks imports this module for tier/perks.
  const { getThanksState, sendRepThanks, setThanksState } = await import('./repThanks.js');

  if (settings.milestonesEnabled) {
    // Backstop removal: grants held by members confirmed not wearing.
    const grantUserIds = [...new Set(listMilestoneGrants(guild.id).map((g) => g.user_id))];
    for (const userId of grantUserIds) {
      const row = getTagMember(guild.id, userId);
      if (row && ['removed', 'other-guild'].includes(row.wearing_state)) {
        result.removed += await removeMilestoneRoles(client, guild, userId).catch(() => 0);
      }
    }
  }

  for (const row of listTagMembers(guild.id)) {
    if (row.wearing_state !== 'wearing') continue;
    const days = streakDays(row, now);
    const tier = tierForDays(days, settings.tierThresholds);
    const storedTier = getThanksState(guild.id, row.user_id, 'tier')?.last_value ?? null;
    const tierUp = storedTier !== null
      && (TIER_RANK[tier.name] ?? 0) > (TIER_RANK[storedTier] ?? 0);
    const due = settings.milestonesEnabled
      ? milestoneDue(days).filter((milestone) => !getMilestoneGrant(guild.id, row.user_id, milestone))
      : [];
    if (!due.length && !tierUp) {
      // Baseline / downgrade sync, silently (no announcement spam for
      // existing members on first sweep after deploy).
      if (storedTier !== tier.name) {
        setThanksState(guild.id, row.user_id, 'tier', { lastValue: tier.name });
      }
      continue;
    }
    result.checked++;
    const member = guild.members.cache.get(row.user_id)
      ?? await guild.members.fetch(row.user_id).catch(() => null);
    if (!member || member.user?.bot) { result.skipped++; continue; }
    const grantedMilestones = [];
    for (const milestone of due) {
      const role = await resolveMilestoneRole(client, guild, milestone, streakSettings(guild.id));
      if (!role || !canManageRole(guild, role).ok) { result.skipped++; continue; }
      if (member.roles.cache.has(role.id)) {
        // Already held without a bot grant row: not ours to track or remove.
        result.skipped++;
        continue;
      }
      markBotAction(guild.id, 'member-role', member.id);
      const granted = await member.roles.add(role, `Rep streak milestone: ${milestone} days`)
        .then(() => true).catch(() => false);
      if (!granted) { result.skipped++; continue; }
      setMilestoneGrant(guild.id, member.id, milestone, role.id);
      result.granted++;
      grantedMilestones.push({ milestone, role });
      logEvent(client, guild, 'milestones', {
        title: 'Rep milestone reached',
        summary: `${personLabel(member)} reached **${milestone} days** repping **${guild.name}** and was granted <@&${role.id}>.`,
        fields: [
          { name: 'Member', value: `${personLabel(member)}\n<@${member.id}>`, inline: true },
          { name: 'Streak', value: `${days}d`, inline: true },
          { name: 'Tier', value: tier.name, inline: true },
        ],
      });
    }
    // One minimal thank-you per member per sweep: highest milestone
    // granted wins, else the tier-up. Perks list shows the new tier.
    if (grantedMilestones.length || tierUp) {
      const top = grantedMilestones.at(-1);
      const outcome = await sendRepThanks(client, guild, member, top
        ? { kind: 'milestone', milestone: top.milestone, previousTier: tierUp ? storedTier : null, now }
        : { kind: 'tier', previousTier: storedTier, now }).catch(() => null);
      if (outcome && !outcome.suppressed) result.thanked++;
    }
    setThanksState(guild.id, row.user_id, 'tier', { lastValue: tier.name });
  }
  return result;
}

let streakTimer = null;
export function startStreakService(client, { intervalMs = 60 * 60 * 1000 } = {}) {
  if (streakTimer) return streakTimer;
  const run = async () => {
    for (const guild of client.guilds.cache.values()) {
      await sweepMilestones(client, guild).catch((error) => {
        console.error('[streaks]', { guildId: guild.id, action: 'sweep', outcome: 'failed', error: error.message });
      });
    }
  };
  streakTimer = setInterval(run, intervalMs);
  streakTimer.unref?.();
  return streakTimer;
}

// --- Revoke / welcome-back DM (phase 9: minimal + combined) ---
// ONE small DM per tag drop: title + one short line + "Perks lost"
// bullets (computed by the caller from what the member actually had
// before revocation, FG deadline included) + one restore line. No
// field stack, no footer. Dedupe is a rolling-window claim
// (claimDmOnce): the old exact-drop-millisecond guard re-armed on
// re-adopt, so a tag flap sent identical DMs twice. Toggle: repping
// revokeDmEnabled (legacy streaks welcomeDmEnabled is the fallback).
// A custom welcomeDmMessage replaces the short line only; the perks
// list still appends.
export async function sendWelcomeBackDm(client, guild, member, {
  tag = null, now = Date.now(), dropAt = null, fgDeadline = null,
  fg = null, perksLost = null, endedStreakDays = 0,
} = {}) {
  const settings = streakSettings(guild.id);
  const repping = reppingSettings(guild.id);
  if (!repping.revokeDmEnabled || !member) return false;
  ensureTagRow(guild.id, member.id, now);
  const row = getTagMember(guild.id, member.id);
  const dropKey = dropAt ?? row?.last_drop_at ?? now;
  if (!claimDmOnce(guild.id, member.id, 'revoke-tag', { now })) return false;
  db.prepare('UPDATE guild_tag_member SET welcome_dm_drop_at = ? WHERE guild_id = ? AND user_id = ?')
    .run(dropKey, guild.id, member.id);
  const custom = settings.welcomeDmMessage
    ? renderTemplate(settings.welcomeDmMessage, {
      userMention: `<@${member.id}>`,
      userName: member.displayName ?? member.user?.username ?? '',
      server: guild.name,
      tag: tag ?? '',
    }).trim()
    : '';
  const line = custom
    || `You dropped the **${guild.name}** tag${tag ? ` (**${tag}**)` : ''}.`;
  let perks = perksLost;
  if (!perks) {
    perks = [];
    const repConfig = getRepConfig(guild.id);
    if (repConfig?.rep_role_enabled) {
      perks.push(`${repConfig.rep_role_id ? `<@&${repConfig.rep_role_id}>` : '**Rep**'} role`
        + `${repping.repPicLinkPermsEnabled ? ' with pic/link perms' : ''}`);
    }
    if (endedStreakDays > 0) perks.push(`Your **${endedStreakDays}d** streak`);
  }
  const fgInfo = fg ?? (fgDeadline ? { deadline: fgDeadline } : null);
  const fgLine = fgPerkLine(fgInfo);
  if (fgLine && !perks.some((perk) => perk.includes('FG role'))) {
    perks = [...perks, fgLine];
  }
  return sendBleedDm(client, member.user ?? member, guild, {
    title: 'You stopped repping the tag',
    alert: true,
    summary: minimalDmSummary({
      line,
      perksLost: perks,
      restoreLine: `Re-add the ${tag ? `**${tag}** ` : ''}tag to get your perks back.`,
    }),
    fields: [],
    footer: null,
  });
}

// Append-only tag event log: backfill from existing state without
// resetting anyone (idempotent dedupe keys), and recompute streak /
// total from events for audit + doctor drift checks. Unknown/null
// observations never write events, so they never break a streak.
export function backfillTagEvents(guildId) {
  let written = 0;
  for (const row of listTagMembers(guildId)) {
    if (row.wearing_since) {
      written += insertTagEvent({
        guildId, userId: row.user_id, event: 'adopted', at: row.wearing_since,
        dedupeKey: `backfill-adopt:${guildId}:${row.user_id}:${row.wearing_since}`,
        details: { backfill: true },
      }) ? 1 : 0;
    }
    if (row.total_wearing_ms > 0 && row.last_drop_at) {
      written += insertTagEvent({
        guildId, userId: row.user_id, event: 'dropped', at: row.last_drop_at,
        dedupeKey: `backfill-drop:${guildId}:${row.user_id}:${row.last_drop_at}`,
        details: { backfill: true, totalWearingMs: row.total_wearing_ms },
      }) ? 1 : 0;
    }
  }
  return written;
}

export function recomputeTagState(events, now = Date.now()) {
  let wearingSince = null;
  let totalMs = 0;
  for (const event of [...events].sort((a, b) => a.at - b.at || (a.id ?? 0) - (b.id ?? 0))) {
    if (event.event === 'adopted' && wearingSince === null) wearingSince = event.at;
    if (event.event === 'dropped' && wearingSince !== null) {
      totalMs += Math.max(0, event.at - wearingSince);
      wearingSince = null;
    }
  }
  const session = wearingSince === null ? 0 : Math.max(0, now - wearingSince);
  return {
    wearingSince,
    streakDays: Math.floor(session / DAY_MS),
    totalDays: Math.floor((totalMs + session) / DAY_MS),
    totalMs: totalMs + session,
  };
}

export function tagTrackingHealth(guildId, now = Date.now()) {
  backfillTagEvents(guildId);
  const drift = [];
  for (const row of listTagMembers(guildId)) {
    const events = listTagEvents(guildId, row.user_id);
    if (!events.length) continue;
    const recomputed = recomputeTagState(events, now);
    const storedStreak = streakDays(row, now);
    // Backfilled totals can legitimately exceed event-derived totals
    // (pre-log history); only flag streak/session mismatches.
    if (row.wearing_state === 'wearing' && recomputed.wearingSince
      && Math.abs(recomputed.wearingSince - (row.wearing_since ?? 0)) > DAY_MS) {
      drift.push({ userId: row.user_id, storedStreak, recomputedStreak: recomputed.streakDays });
    }
  }
  return { drift, events: listTagEvents(guildId).length };
}
