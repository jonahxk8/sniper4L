import { Collection } from 'discord.js';
import {
  db, getPersonalRole, getRepConfig, getRepRoleGrant, getTagConfig, getTagMember,
  listAllPersonalShares, listMilestoneGrants, listPersonalRoles, listRepRoleGrants,
  listTagMembers, tagLogChannelId, upsertTagConfig, upsertTagMember,
} from './database.js';
import { personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import {
  recordAdoption, recordDrop, removeMilestoneRoles, sendWelcomeBackDm, streakDays,
  tierForMember,
} from './streaks.js';
import { badgeName, parseBadgeHash, primaryGuildState, readPrimaryGuild, tagTransition } from './guildTag.js';
import { sendRepThanks, setThanksState } from './repThanks.js';
import { canManageRole } from './permissions.js';
import { colors, makeEmbed, parseEmbedColor } from './ui.js';
import { ensurePicLinkPerms, reconcileCachedVanityPresences, reconcileTagRepRole } from './repRewards.js';
import {
  handleFgQualificationLoss, restorePersonalRole, restoreSharedFgRoles,
} from './personalRoles.js';
import { formatGrace, recordReppingSweep, reppingSettings } from './repping.js';
import { markBotAction } from './botActions.js';

const guildLocks = new Map();
const memberLocks = new Map();
const lastSync = new Map();

export function acquireLock(map, key) {
  const previous = map.get(key);
  if (previous) return false;
  const token = Symbol(key);
  map.set(key, token);
  return () => map.delete(key);
}

async function sendLog(guild, config, embed) {
  const channelId = tagLogChannelId(config);
  if (!channelId) return;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (channel?.isTextBased()) await channel.send({ embeds: [embed] }).catch(() => {});
}

function tagAccent(config) {
  return parseEmbedColor(config?.observed_primary, parseEmbedColor(config?.embed_color));
}

async function reconcileMember(client, guild, member) {
  const config = getTagConfig(guild.id);
  if (!config?.enabled) return { state: 'disabled', changed: false };
  const key = `${guild.id}:${member.id}`;
  if (memberLocks.has(key)) return { state: 'locked', changed: false };
  const release = () => memberLocks.delete(key);
  memberLocks.set(key, true);
  try {
    let fresh = member;
    let fetchFailed = false;
    fresh = await guild.members.fetch({ user: member.id, force: true })
      .catch(() => { fetchFailed = true; return member; });
    let primary = readPrimaryGuild(fresh);
    // Anti-false-positive: if the force-fetch failed and the event copy
    // says the tag dropped, re-check once; still failing = unknown,
    // which never revokes (the fast sweep retries in ~90s).
    if (fetchFailed && ['removed', 'other-guild'].includes(primaryGuildState(primary, guild.id))) {
      const retry = await guild.members.fetch({ user: member.id, force: true }).catch(() => null)
        ?? (client?.users?.fetch
          ? await client.users.fetch(member.id, { force: true }).catch(() => null) : null);
      if (retry) {
        fresh = retry.user ? retry : { ...member, user: retry };
        primary = readPrimaryGuild(fresh);
      } else {
        primary = { state: 'missing', identityGuildId: null, identityEnabled: null, tag: null, badge: null };
      }
    }
    const state = primaryGuildState(primary, guild.id);
    const previous = getTagMember(guild.id, member.id);
    if (state === 'unknown') {
      upsertTagMember(guild.id, member.id, {
        identityGuildId: primary.identityGuildId,
        tag: primary.tag,
        badgeHash: primary.badge,
        badgeType: parseBadgeHash(primary.badge).badgeType,
        primaryColor: null,
        secondaryColor: null,
        wearingState: 'unknown',
        wearingSince: previous?.wearing_since ?? null,
        rewardGrantedByBot: Boolean(previous?.reward_granted_by_bot),
      });
      return { state: 'unknown', changed: false };
    }

    const parsed = parseBadgeHash(primary.badge);
    if (state === 'wearing') {
      const changedTag = (config.observed_tag != null && config.observed_tag !== primary.tag)
        || (config.observed_badge_hash != null && config.observed_badge_hash !== primary.badge)
        || (config.observed_primary != null && config.observed_primary !== parsed.primary)
        || (config.observed_secondary != null && config.observed_secondary !== parsed.secondary);
      if (changedTag) {
        await sendLog(guild, config, makeEmbed(client, {
          title: 'Server Tag changed',
          description: 'Discord reported a new Server Tag configuration.',
          accent: parseEmbedColor(parsed.primary, tagAccent(config)),
          fields: [
            { name: 'Text', value: `${config.observed_tag ?? 'Unknown'} -> ${primary.tag ?? 'Unknown'}`, inline: true },
            { name: 'Badge', value: `${badgeName(config.observed_badge_type)} -> ${badgeName(parsed.badgeType)}`, inline: true },
            { name: 'Colors', value: `${config.observed_primary ?? 'Unknown'} / ${config.observed_secondary ?? 'Unknown'} -> ${parsed.primary ?? 'Unknown'} / ${parsed.secondary ?? 'Unknown'}`, inline: false },
          ],
          footer: 'Guild Tag configuration',
        }));
      }
      upsertTagConfig(guild.id, {
        observed_tag: primary.tag,
        observed_badge_hash: primary.badge,
        observed_badge_type: parsed.badgeType,
        observed_primary: parsed.primary,
        observed_secondary: parsed.secondary,
      });
    }
    let wearingSince = previous?.wearing_since ?? null;
    let rewardGrantedByBot = Boolean(previous?.reward_granted_by_bot);
    let changed = false;
    const transition = tagTransition(previous?.wearing_state, state);
    const adopted = transition === 'adopted';

    if (adopted) {
      wearingSince = Date.now();
      changed = true;
      recordAdoption(guild.id, member.id, wearingSince);
      try {
        await reconcileTagRepRole(guild, fresh, 'adopted');
        await restorePersonalRole(guild, fresh).catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: member.id, action: 'restore', outcome: 'failed', error: error.message });
        });
        await restoreSharedFgRoles(guild, fresh).catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: member.id, action: 'restore-shared', outcome: 'failed', error: error.message });
        });
      } catch (error) {
        console.error('[rep-role]', { guildId: guild.id, userId: member.id, action: 'grant', outcome: 'failed', error: error.message });
      }
      if (config.reward_role_id) {
        const role = await guild.roles.fetch(config.reward_role_id).catch(() => null);
        const check = canManageRole(guild, role);
        if (check.ok) {
          if (!fresh.roles.cache.has(role.id)) {
            markBotAction(guild.id, 'member-role', fresh.id);
            await fresh.roles.add(role, 'Guild tag adoption reward').catch((error) => {
              console.error('[tag-role]', { guildId: guild.id, userId: member.id, action: 'grant', outcome: 'failed', error: error.message });
            });
            if (fresh.roles.cache.has(role.id)) rewardGrantedByBot = true;
          } else {
            rewardGrantedByBot = false;
          }
        } else {
          console.warn('[tag-role]', { guildId: guild.id, userId: member.id, action: 'grant', outcome: 'skipped', reason: check.reason });
        }
      }
      // Minimal thank-you + earned perks in the announcement channel
      // (falls back to log channel). Confirmed transition only — unknown
      // data returned earlier and never triggers this.
      await sendRepThanks(client, guild, fresh, {
        kind: 'adopted', tag: primary.tag ?? null, badgeType: parsed.badgeType,
      }).catch((error) => {
        console.error('[rep-thanks]', { guildId: guild.id, userId: member.id, action: 'announce', outcome: 'failed', error: error.message });
      });
      if (config.log_adopt_drop) {
        logEvent(client, guild, 'tag', {
          channelId: tagLogChannelId(config),
          title: 'Server tag adopted',
          summary: `${personLabel(fresh)} adopted the **${guild.name}** tag${primary.tag ? ` (**${primary.tag}**)` : ''}.`,
          fields: [
            { name: 'Member', value: `${personLabel(fresh)}\n<@${member.id}>`, inline: true },
            { name: 'Tag', value: primary.tag ?? 'Unknown', inline: true },
            { name: 'Badge', value: badgeName(parsed.badgeType), inline: true },
          ],
        });
      }
    }

    const dropped = transition === 'dropped';
    if (dropped) {
      changed = true;
      const dropAt = Date.now();
      const endedStreakDays = streakDays(previous, dropAt);
      // Fold the finished session into total_wearing_ms before the final
      // upsert clears wearing_state (upsert preserves the streak columns).
      recordDrop(guild.id, member.id, dropAt);
      setThanksState(guild.id, member.id, 'tier', { lastValue: 'Bronze' });
      // Perks-lost snapshot BEFORE anything is revoked: only what the
      // member actually had (bot-granted roles, milestone grants,
      // tier share slots, streak). The FG line is added from the FG
      // outcome below so the one DM covers instant losses + the
      // 3-hour FG warning together.
      const perksLost = [];
      const repConfig = getRepConfig(guild.id);
      const repGrant = getRepRoleGrant(guild.id, member.id, 'rep');
      if (repGrant?.granted_by_bot && repConfig?.rep_role_id) {
        perksLost.push(`<@&${repConfig.rep_role_id}> role`
          + `${reppingSettings(guild.id).repPicLinkPermsEnabled ? ' with pic/link perms' : ''}`);
      }
      if (rewardGrantedByBot && config.reward_role_id
        && config.reward_role_id !== repConfig?.rep_role_id
        && fresh.roles.cache.has(config.reward_role_id)) {
        perksLost.push(`<@&${config.reward_role_id}> reward role`);
      }
      for (const grant of listMilestoneGrants(guild.id, member.id)) {
        if (grant.role_id) {
          perksLost.push(`<@&${grant.role_id}> milestone role (${grant.milestone_days}d)`);
        }
      }
      const ownFg = getPersonalRole(guild.id, member.id);
      if (ownFg?.active && !ownFg.fg_exempt) {
        const tier = tierForMember(guild.id, member.id, { now: dropAt });
        perksLost.push(`FG share slots (**${tier.perks.shareSlots}**, ${tier.name} tier)`);
      }
      if (endedStreakDays > 0) perksLost.push(`Your **${endedStreakDays}d** streak`);
      let fgResult = null;
      try {
        // Rep role: instant. FG role: 3-hour grace, mentioned in the
        // combined DM below (warnSelf off when that DM will send;
        // holders still get their own warning).
        await reconcileTagRepRole(guild, fresh, 'dropped');
        fgResult = await handleFgQualificationLoss(guild, fresh, {
          tagDropped: true, reason: 'stopped repping the tag', now: dropAt,
          warnSelf: !reppingSettings(guild.id).revokeDmEnabled,
        });
      } catch (error) {
        console.error('[rep-role]', { guildId: guild.id, userId: member.id, action: 'revoke', outcome: 'failed', error: error.message });
      }
      await removeMilestoneRoles(client, guild, fresh).catch((error) => {
        console.error('[milestones]', { guildId: guild.id, userId: member.id, action: 'remove-on-drop', outcome: 'failed', error: error.message });
      });
      // One minimal combined DM per drop (deduped by window claim);
      // silently skipped if DMs are closed.
      await sendWelcomeBackDm(client, guild, fresh, {
        tag: previous?.tag ?? config.observed_tag ?? null, now: dropAt, dropAt,
        fg: fgResult?.fg ?? null, perksLost, endedStreakDays,
      }).catch(() => false);
      if (config.remove_on_drop && config.reward_role_id && rewardGrantedByBot) {
        const role = await guild.roles.fetch(config.reward_role_id).catch(() => null);
        const check = canManageRole(guild, role);
        if (check.ok && fresh.roles.cache.has(role.id)) {
          await fresh.roles.remove(role, 'Guild tag removed or switched').catch((error) => {
            console.error('[tag-role]', { guildId: guild.id, userId: member.id, action: 'remove', outcome: 'failed', error: error.message });
          });
          if (!fresh.roles.cache.has(role.id)) {
            rewardGrantedByBot = false;
            logEvent(client, guild, 'roles', {
              title: 'Tag reward role revoked',
              summary: `${personLabel(fresh)} stopped repping the **${guild.name}** tag, so <@&${role.id}> was removed instantly. Repping again restores it.`,
            });
          }
        } else if (check.ok) {
          rewardGrantedByBot = false;
        }
      }
      if (config.log_adopt_drop) {
        const reason = state === 'removed' ? 'removed their tag' : 'switched to another server tag';
        logEvent(client, guild, 'tag', {
          channelId: tagLogChannelId(config),
          title: 'Server tag dropped',
          summary: `${personLabel(fresh)} ${reason} in **${guild.name}**, ending a ${endedStreakDays}d streak. Rep/reward/milestone roles were removed instantly; their FG role drops in ${formatGrace(reppingSettings(guild.id).fgGraceMinutes)} unless they re-adopt or re-qualify via VC perms.`,
          fields: [
            { name: 'Member', value: `${personLabel(fresh)}\n<@${member.id}>`, inline: true },
            { name: 'Streak ended', value: `${endedStreakDays}d`, inline: true },
          ],
        });
      }
      wearingSince = null;
    }

    // Drift enforcement (missed events): a confirmed state always wins,
    // even without a clean transition (e.g. drop happened while tag
    // data was unknown). Idempotent; unknown returned earlier.
    if (!adopted && state === 'wearing') {
      await reconcileTagRepRole(guild, fresh, 'adopted').catch(() => null);
      await restorePersonalRole(guild, fresh).catch(() => null);
      await restoreSharedFgRoles(guild, fresh).catch(() => null);
      if (!wearingSince) wearingSince = Date.now();
    }
    if (!dropped && (state === 'removed' || state === 'other-guild')) {
      const grant = getRepRoleGrant(guild.id, member.id, 'rep');
      if (grant?.granted_by_bot) {
        await reconcileTagRepRole(guild, fresh, 'dropped').catch(() => null);
      }
      await handleFgQualificationLoss(guild, fresh,
        { tagDropped: true, reason: 'stopped repping the tag' }).catch(() => null);
      await removeMilestoneRoles(client, guild, fresh).catch(() => 0);
      if (config.remove_on_drop && config.reward_role_id && rewardGrantedByBot
        && fresh.roles.cache.has(config.reward_role_id)) {
        const role = await guild.roles.fetch(config.reward_role_id).catch(() => null);
        if (role && canManageRole(guild, role).ok) {
          await fresh.roles.remove(role, 'Guild tag removed or switched').catch(() => {});
          if (!fresh.roles.cache.has(role.id)) rewardGrantedByBot = false;
        }
      }
    }
    if (state === 'wearing' && !wearingSince) wearingSince = Date.now();
    upsertTagMember(guild.id, member.id, {
      identityGuildId: primary.identityGuildId,
      tag: primary.tag,
      badgeHash: primary.badge,
      badgeType: parsed.badgeType,
      primaryColor: parsed.primary,
      secondaryColor: parsed.secondary,
      wearingState: state,
      wearingSince,
      rewardGrantedByBot,
    });
    if (state !== 'wearing') {
      // upsertTagMember cannot clear wearing_since (null falls back to the
      // stored value), so clear the finished session directly.
      db.prepare('UPDATE guild_tag_member SET wearing_since = NULL WHERE guild_id = ? AND user_id = ?')
        .run(guild.id, member.id);
    }
    return { state, changed };
  } finally {
    release();
  }
}

export async function reconcileGuildMember(client, guild, member) {
  return reconcileMember(client, guild, member);
}

export async function reconcileGuild(client, guild) {
  const config = getTagConfig(guild.id);
  if (!config?.enabled) return { scanned: 0, adopted: 0, dropped: 0, rolesGranted: 0, rolesRemoved: 0, errorsSkipped: 0 };
  const cooldown = lastSync.get(guild.id) ?? 0;
  if (Date.now() - cooldown < 60_000) return { cooldown: true };
  const release = acquireLock(guildLocks, guild.id);
  if (!release) return { locked: true };
  lastSync.set(guild.id, Date.now());
  try {
    const members = await guild.members.fetch({ force: true });
    let scanned = 0;
    let adopted = 0;
    let dropped = 0;
    let rolesGranted = 0;
    let rolesRemoved = 0;
    let errorsSkipped = 0;
    for (const member of members.values()) {
      scanned++;
      try {
        const before = getTagMember(guild.id, member.id);
        const result = await reconcileMember(client, guild, member);
        if (result.state === 'wearing' && before?.wearing_state !== 'wearing') adopted++;
        if (before?.wearing_state === 'wearing' && ['removed', 'other-guild'].includes(result.state)) dropped++;
        const after = getTagMember(guild.id, member.id);
        if (after?.reward_granted_by_bot && !before?.reward_granted_by_bot) rolesGranted++;
        if (!after?.reward_granted_by_bot && before?.reward_granted_by_bot) rolesRemoved++;
        await new Promise((resolve) => setTimeout(resolve, 30));
      } catch (error) {
        errorsSkipped++;
        console.error('[tag-reconcile]', { guildId: guild.id, userId: member.id, action: 'reconcile', outcome: 'failed', error: error.message });
      }
    }
    return { scanned, adopted, dropped, rolesGranted, rolesRemoved, errorsSkipped };
  } finally {
    release();
  }
}

export function observeGuildTag(guild, member) {
  const primary = readPrimaryGuild(member);
  if (primaryGuildState(primary, guild.id) !== 'wearing') return null;
  const parsed = parseBadgeHash(primary.badge);
  upsertTagConfig(guild.id, {
    observed_tag: primary.tag,
    observed_badge_hash: primary.badge,
    observed_badge_type: parsed.badgeType,
    observed_primary: parsed.primary,
    observed_secondary: parsed.secondary,
  });
  return parsed;
}

// --- Fast repping sweep (phase 7) ---
// Every ~90s, re-check only known reppers / role holders so a missed
// gateway event still revokes within a couple of minutes. The full
// 15-minute reconcileGuild remains the backstop for everyone else.
export function knownRepperIds(guildId) {
  const ids = new Set();
  for (const row of listTagMembers(guildId)) {
    if (row.wearing_state === 'wearing' || row.wearing_state === 'unknown'
      || row.reward_granted_by_bot) ids.add(row.user_id);
  }
  for (const kind of ['rep', 'vanity_vc']) {
    for (const grant of listRepRoleGrants(guildId, kind)) ids.add(grant.user_id);
  }
  for (const row of listPersonalRoles(guildId)) {
    if (row.active || row.remove_after || row.retained_until) ids.add(row.user_id);
  }
  for (const share of listAllPersonalShares(guildId)) ids.add(share.user_id);
  for (const grant of listMilestoneGrants(guildId)) ids.add(grant.user_id);
  return [...ids];
}

export async function reconcileKnownReppers(client, guild) {
  // Pic/link perms stay applied even if an admin removes them.
  await ensurePicLinkPerms(client, guild).catch(() => []);
  const config = getTagConfig(guild.id);
  const repConfig = getRepConfig(guild.id);
  if (!config?.enabled && !repConfig?.vanity_vc_enabled) {
    return { checked: 0, skipped: true };
  }
  const ids = knownRepperIds(guild.id);
  let checked = 0;
  let errors = 0;
  for (const userId of ids) {
    const member = guild.members.cache.get(userId)
      ?? await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user?.bot) continue;
    try {
      if (config?.enabled) await reconcileMember(client, guild, member);
      checked++;
    } catch (error) {
      errors++;
      console.error('[repping-sweep]', {
        guildId: guild.id, userId, action: 'reconcile', outcome: 'failed', error: error.message,
      });
    }
  }
  // Vanity status lives in presence: re-check cached presences too.
  if (repConfig?.vanity_vc_enabled) {
    await reconcileCachedVanityPresences(client, guild).catch((error) => {
      errors++;
      console.error('[repping-sweep]', {
        guildId: guild.id, action: 'vanity', outcome: 'failed', error: error.message,
      });
    });
  }
  const stats = { checked, known: ids.length, errors };
  recordReppingSweep(guild.id, stats);
  return stats;
}

// Presence updates are frequent; use them as a throttled backstop for
// members who are/were repping, never as the primary path.
const presenceThrottle = new Map();
export async function reconcileTagFromPresence(client, presence, { now = Date.now() } = {}) {
  const guild = presence?.guild;
  const member = presence?.member;
  if (!guild || !member || member.user?.bot) return { skipped: true };
  if (!getTagConfig(guild.id)?.enabled) return { skipped: true };
  const row = getTagMember(guild.id, member.id);
  const relevant = row?.wearing_state === 'wearing' || row?.wearing_state === 'unknown'
    || row?.reward_granted_by_bot
    || getRepRoleGrant(guild.id, member.id, 'rep')?.granted_by_bot;
  if (!relevant) return { skipped: true };
  const key = `${guild.id}:${member.id}`;
  if (now - (presenceThrottle.get(key) ?? 0) < 30_000) return { throttled: true };
  presenceThrottle.set(key, now);
  return reconcileMember(client, guild, member);
}
