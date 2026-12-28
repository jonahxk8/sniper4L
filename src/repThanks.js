import {
  db, getGuildSetting, getPersonalRoleConfig, getRepConfig, getTagConfig,
  getTagMember, setGuildSetting, tagAnnouncementChannelId, upsertPersonalRoleConfig,
} from './database.js';
import { personLabel } from './bleed.js';
import { badgeName, renderTemplate } from './guildTag.js';
import { logEvent } from './logs.js';
import { makeEmbed } from './ui.js';
import {
  MILESTONE_DAYS, streakDays, streakSettings, tierForMember,
} from './streaks.js';

// Rep thank-you / perks announcements (phase 5), bleed-boost style:
// a minimal embed thanking the member by name, one short line, then a
// tidy list of exactly the perks they earned — computed live from
// config + tier, never hardcoded promises. Only perks actually enabled
// for the guild are listed.
//
// Defaults: announcements ON (posted to the announcement channel,
// falling back to the tag log channel; nowhere to post = no post),
// DM version OFF (the announcement is the main surface), perks list
// ON, 24h cooldown per member per kind so drop/re-adopt farming can't
// spam. Unknown/null tag data never reaches here — callers only invoke
// on confirmed transitions.

export const DEFAULT_REP_THANKS_SETTINGS = Object.freeze({
  enabled: true,
  dmEnabled: false,
  showPerks: true,
  cooldownHours: 24,
});

export function repThanksSettings(guildId) {
  const saved = getGuildSetting(guildId, 'repThanks', null) ?? {};
  const cooldown = Number(saved.cooldownHours);
  return {
    enabled: saved.enabled !== false,
    dmEnabled: saved.dmEnabled === true,
    showPerks: saved.showPerks !== false,
    cooldownHours: Number.isFinite(cooldown)
      ? Math.min(720, Math.max(0, cooldown)) : DEFAULT_REP_THANKS_SETTINGS.cooldownHours,
  };
}

export function setRepThanksSettings(guildId, patch) {
  const next = { ...repThanksSettings(guildId), ...patch };
  next.cooldownHours = Math.min(720, Math.max(0, Number(next.cooldownHours) || 0));
  return setGuildSetting(guildId, 'repThanks', next);
}

// --- Cooldown / dedupe state (rep_thanks table) ---
export function getThanksState(guildId, userId, kind) {
  return db.prepare('SELECT * FROM rep_thanks WHERE guild_id = ? AND user_id = ? AND kind = ?')
    .get(guildId, userId, kind) ?? null;
}

export function setThanksState(guildId, userId, kind, { lastAt = null, lastValue = null } = {}) {
  const current = getThanksState(guildId, userId, kind);
  db.prepare(`INSERT INTO rep_thanks (guild_id, user_id, kind, last_at, last_value, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, kind) DO UPDATE SET
      last_at = excluded.last_at, last_value = excluded.last_value,
      updated_at = excluded.updated_at`)
    .run(guildId, userId, kind,
      lastAt ?? current?.last_at ?? null,
      lastValue ?? current?.last_value ?? null,
      Date.now());
  return getThanksState(guildId, userId, kind);
}

// Pure: is a thank-you for this kind inside its cooldown window?
export function thanksOnCooldown(lastAt, now, cooldownHours) {
  if (!lastAt || !(cooldownHours > 0)) return false;
  return now - lastAt < cooldownHours * 60 * 60 * 1000;
}

// Claim the cooldown slot. Returns false when suppressed. Marks before
// sending so a failed/closed surface never double-posts on retry.
export function claimThanks(guildId, userId, kind, { now = Date.now(), cooldownHours } = {}) {
  const hours = cooldownHours ?? repThanksSettings(guildId).cooldownHours;
  const state = getThanksState(guildId, userId, kind);
  if (thanksOnCooldown(state?.last_at, now, hours)) return false;
  setThanksState(guildId, userId, kind, { lastAt: now });
  return true;
}

// --- Perks, computed live ---
// Pure given the config/tier inputs; every line is conditional on the
// feature actually being enabled for this guild/member.
export function computeRepPerks({
  tagConfig = null, repConfig = null, personalConfig = null,
  tier = null, streak = 0, milestonesEnabled = true, kind = 'adopted',
} = {}) {
  const perks = [];
  const roleLine = (id, name, suffix) => (id ? `<@&${id}> ${suffix}` : `**${name}** ${suffix}`);
  if (kind === 'vanity') {
    if (repConfig?.vanity_vc_enabled) {
      perks.push(roleLine(repConfig.vanity_vc_role_id,
        repConfig.vanity_vc_role_name ?? 'Vanity VC', 'voice perms (mute/deafen)'));
    }
    if (personalConfig?.enabled) {
      perks.push('Counts as repping — FG roles unlocked with `,fg create`');
    }
    return perks;
  }
  if (repConfig?.rep_role_enabled) {
    perks.push(roleLine(repConfig.rep_role_id, repConfig.rep_role_name ?? 'Rep', 'role'));
  }
  if (tagConfig?.reward_role_id && tagConfig.reward_role_id !== repConfig?.rep_role_id) {
    perks.push(`<@&${tagConfig.reward_role_id}> reward role`);
  }
  if (personalConfig?.enabled) {
    perks.push('Your own FG role — `,fg create`');
    const slots = tier?.perks?.shareSlots;
    if (Number.isFinite(slots)) {
      perks.push(slots > 0
        ? `Share it with up to **${slots}** ${slots === 1 ? 'member' : 'members'} (${tier.name} tier)`
        : `FG sharing unlocks at a higher tier (${tier.name} tier)`);
    }
    const unlocks = [];
    if (tier?.perks?.hoist && personalConfig.allow_hoist) unlocks.push('hoist');
    if (tier?.perks?.icon && personalConfig.allow_icon) unlocks.push('role icon');
    if (tier?.perks?.mentionable && personalConfig.allow_mentionable) unlocks.push('mentionable');
    if (unlocks.length) perks.push(`FG unlocks: ${unlocks.join(' · ')}`);
  }
  if (milestonesEnabled) {
    const next = MILESTONE_DAYS.find((days) => streak < days);
    if (next) {
      const toGo = next - streak;
      perks.push(`Next milestone: **${next}d** role — ${toGo} ${toGo === 1 ? 'day' : 'days'} to go`);
    } else {
      perks.push('All milestone roles earned (7d · 30d · 90d)');
    }
  }
  perks.push('Your streak counts on `/tag leaderboard`');
  return perks;
}

export function perksForMember(guildId, userId, { kind = 'adopted', now = Date.now() } = {}) {
  const tier = tierForMember(guildId, userId, { now });
  const row = getTagMember(guildId, userId);
  return {
    tier,
    perks: computeRepPerks({
      tagConfig: getTagConfig(guildId),
      repConfig: getRepConfig(guildId),
      // Same defaults personalConfig() creates on first use.
    personalConfig: getPersonalRoleConfig(guildId) ?? upsertPersonalRoleConfig(guildId, {}),
      tier,
      streak: streakDays(row, now),
      milestonesEnabled: streakSettings(guildId).milestonesEnabled,
      kind,
    }),
  };
}

// --- Minimal embed ---
// Guard style: plain title, one short line, perks as a tidy bullet
// list. No author, footer, timestamp, or accent bar (makeEmbed).
export function buildRepThanksEmbed(client, {
  guild, member, kind = 'adopted', tag = null, badge = null,
  perks = [], showPerks = true, customLine = null, tier = null,
  milestone = null, previousTier = null,
} = {}) {
  const display = member?.displayName ?? member?.user?.globalName
    ?? member?.user?.username ?? 'there';
  const titles = {
    adopted: `Thanks for repping, ${display}`,
    vanity: `Thanks for repping, ${display}`,
    milestone: `${milestone} days repping — thanks, ${display}`,
    tier: `${tier?.name ?? 'New'} tier — thanks, ${display}`,
  };
  const lines = {
    adopted: `${personLabel(member)} is now repping **${guild.name}**${tag ? ` with the **${tag}** tag` : ''}.`,
    vanity: `${personLabel(member)} is repping **${guild.name}** in their status.`,
    milestone: `${personLabel(member)} hit **${milestone} days** repping **${guild.name}**.`,
    tier: `${personLabel(member)} reached **${tier?.name ?? 'a new'} tier**${previousTier ? ` (up from ${previousTier})` : ''} repping **${guild.name}**.`,
  };
  const parts = [customLine?.trim() || lines[kind] || lines.adopted];
  if (showPerks && perks.length) {
    parts.push(`**Your perks**\n${perks.map((perk) => `• ${perk}`).join('\n')}`);
  }
  if (badge && badge !== 'Unknown' && kind === 'adopted') {
    parts.push(`-# ${badge} badge`);
  }
  return makeEmbed(client, {
    title: titles[kind] ?? titles.adopted,
    description: parts.join('\n\n'),
  });
}

function customThanksLine(template, { guild, member, tag, badge }) {
  if (!template) return null;
  // Exact template rendering (title already says thanks — no legacy
  // "Thanks for repping" prefix is prepended to custom messages).
  const line = renderTemplate(template, {
    user: member,
    userMention: `<@${member.id}>`,
    userName: member.displayName ?? member.user?.username ?? '',
    tag: tag ?? '',
    badge: badge ?? '',
    server: guild.name,
  }).trim();
  return line || null;
}

async function postToChannel(guild, channelId, member, embed) {
  if (!channelId) return false;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased()) return false;
  return channel.send({
    content: `<@${member.id}>`,
    embeds: [embed],
    allowedMentions: { parse: [], users: [member.id], roles: [] },
  }).then(() => true).catch(() => false);
}

async function sendThanksDm(member, embed) {
  const user = member?.user ?? member;
  if (!user?.send) return false;
  return user.send({ embeds: [embed], allowedMentions: { parse: [] } })
    .then(() => true).catch(() => false);
}

// Send one thank-you (announcement + optional DM), honoring settings
// and cooldown. Returns { sent, dm, suppressed, reason }.
// kind: adopted | vanity | milestone | tier. Cooldown applies to
// adopted/vanity (farmable); milestone/tier are once-per-achievement
// and deduped by their own state, so they skip the cooldown claim.
export async function sendRepThanks(client, guild, member, {
  kind = 'adopted', tag = null, badgeType = null, milestone = null,
  previousTier = null, now = Date.now(), channelId = undefined,
} = {}) {
  const settings = repThanksSettings(guild.id);
  if (!settings.enabled) return { sent: false, dm: false, suppressed: true, reason: 'disabled' };
  if (!member || member.user?.bot) return { sent: false, dm: false, suppressed: true, reason: 'bot' };
  if (['adopted', 'vanity'].includes(kind)
    && !claimThanks(guild.id, member.id, kind, { now, cooldownHours: settings.cooldownHours })) {
    logEvent(client, guild, 'tag', {
      title: 'Rep thank-you suppressed',
      summary: `Thank-you for ${personLabel(member)} in **${guild.name}** was skipped (${settings.cooldownHours}h cooldown).`,
      actor: member, dbOnly: true,
      details: { kind, cooldownHours: settings.cooldownHours },
    });
    return { sent: false, dm: false, suppressed: true, reason: 'cooldown' };
  }
  const { tier, perks } = perksForMember(guild.id, member.id, { kind, now });
  const tagConfig = getTagConfig(guild.id);
  const repConfig = getRepConfig(guild.id);
  const template = kind === 'vanity' ? repConfig?.vanity_message : tagConfig?.adoption_message;
  const badge = badgeType != null ? badgeName(badgeType) : null;
  const embed = buildRepThanksEmbed(client, {
    guild, member, kind, tag, badge, perks,
    showPerks: settings.showPerks,
    customLine: ['adopted', 'vanity'].includes(kind)
      ? customThanksLine(template, { guild, member, tag, badge }) : null,
    tier, milestone, previousTier,
  });
  const targetChannelId = channelId !== undefined
    ? channelId
    : kind === 'vanity'
      ? (repConfig?.vanity_announcement_channel_id ?? tagAnnouncementChannelId(tagConfig))
      : tagAnnouncementChannelId(tagConfig);
  const sent = await postToChannel(guild, targetChannelId, member, embed);
  const dm = settings.dmEnabled ? await sendThanksDm(member, embed) : false;
  logEvent(client, guild, 'tag', {
    title: 'Rep thank-you sent',
    summary: `Thanked ${personLabel(member)} in **${guild.name}** (${kind})${sent ? ' in the announcement channel' : ''}${dm ? ' and by DM' : ''}.`,
    actor: member,
    details: { kind, announced: sent, dm, tier: tier.name, perks: settings.showPerks ? perks : [] },
  });
  return { sent, dm, suppressed: false, perks, tier };
}

// Preview embed for the config panel: sample = the admin pressing it,
// perks computed live for them in this guild.
export function repThanksPreview(client, guild, member) {
  const settings = repThanksSettings(guild.id);
  const { tier, perks } = perksForMember(guild.id, member.id, { kind: 'adopted' });
  const tagConfig = getTagConfig(guild.id);
  return buildRepThanksEmbed(client, {
    guild, member, kind: 'adopted',
    tag: tagConfig?.observed_tag ?? null,
    badge: tagConfig?.observed_badge_type != null
      ? badgeName(tagConfig.observed_badge_type) : null,
    perks, showPerks: settings.showPerks, tier,
    customLine: customThanksLine(tagConfig?.adoption_message, {
      guild, member, tag: tagConfig?.observed_tag ?? null,
      badge: tagConfig?.observed_badge_type != null
        ? badgeName(tagConfig.observed_badge_type) : null,
    }),
  });
}

// Render a custom template exactly as adoption/vanity sends do
// (exported for tests / preview parity).
export function renderThanksTemplate(template, context) {
  return renderTemplate(template, context);
}
