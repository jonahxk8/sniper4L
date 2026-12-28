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
import { claimVanityDm, reppingSettings } from './repping.js';

// Rep thank-you / perks announcements (phase 5), bleed-boost style:
// a minimal embed thanking the member by name, one short line, then a
// tidy list of exactly the perks they earned — computed live from
// config + tier, never hardcoded promises. Only perks actually enabled
// for the guild are listed.
//
// Tag wearers and vanity-status reppers get SEPARATE thank-yous
// (phase 6): distinct embed identity/copy/perks and independent
// settings (on/off, DM, show-perks, cooldown, custom template,
// preview). Tier-up/milestone embeds are tag-side. A member
// qualifying for both at once receives both embeds; dedupe and
// cooldowns are per kind.
//
// Defaults (each kind): announcements ON, DM version OFF (the
// announcement is the main surface), perks list ON, 24h cooldown per
// member per kind so drop/re-adopt farming can't spam. Unknown/null
// tag data never reaches here — callers only invoke on confirmed
// transitions.

export const DEFAULT_REP_THANKS_SETTINGS = Object.freeze({
  enabled: true,
  dmEnabled: false,
  showPerks: true,
  cooldownHours: 24,
});

// Settings group for a thank-you kind: vanity stands alone; tag
// adoption, tier-ups, and milestones share the tag-wearer settings.
export function thanksSettingsGroup(kind) {
  return kind === 'vanity' ? 'vanity' : 'tag';
}

function normalizeThanksSettings(saved = {}) {
  const cooldown = Number(saved.cooldownHours);
  return {
    enabled: saved.enabled !== false,
    dmEnabled: saved.dmEnabled === true,
    showPerks: saved.showPerks !== false,
    cooldownHours: Number.isFinite(cooldown)
      ? Math.min(720, Math.max(0, cooldown)) : DEFAULT_REP_THANKS_SETTINGS.cooldownHours,
  };
}

// Both groups. Legacy phase-5 flat settings are inherited by BOTH
// groups, so an existing guild keeps its exact behavior until an
// admin changes one kind independently.
export function allRepThanksSettings(guildId) {
  const saved = getGuildSetting(guildId, 'repThanks', null) ?? {};
  const legacy = normalizeThanksSettings(saved);
  return {
    tag: normalizeThanksSettings({ ...legacy, ...(saved.tag ?? {}) }),
    vanity: normalizeThanksSettings({ ...legacy, ...(saved.vanity ?? {}) }),
  };
}

// Settings for one kind ('tag' default; 'adopted'/'milestone'/'tier'
// map to tag, 'vanity' to vanity).
export function repThanksSettings(guildId, kind = 'tag') {
  return allRepThanksSettings(guildId)[thanksSettingsGroup(kind)];
}

export function setRepThanksSettings(guildId, patch, kind = 'tag') {
  const group = thanksSettingsGroup(kind);
  const all = allRepThanksSettings(guildId);
  all[group] = normalizeThanksSettings({ ...all[group], ...patch });
  // Materialize both groups so the untouched kind keeps the values
  // it inherited from the legacy flat settings.
  return setGuildSetting(guildId, 'repThanks', all);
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
  const hours = cooldownHours ?? repThanksSettings(guildId, kind).cooldownHours;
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
  repPicLink = true, vanityPicLink = true,
} = {}) {
  const perks = [];
  const roleLine = (id, name, suffix) => (id ? `<@&${id}> ${suffix}` : `**${name}** ${suffix}`);
  if (kind === 'vanity') {
    if (repConfig?.vanity_vc_enabled) {
      perks.push(roleLine(repConfig.vanity_vc_role_id,
        repConfig.vanity_vc_role_name ?? 'Vanity VC',
        vanityPicLink ? 'voice perms (mute/deafen) + pic/link perms' : 'voice perms (mute/deafen)'));
    }
    if (personalConfig?.enabled) {
      perks.push('Counts as repping — FG roles unlocked with `,fg create`');
    }
    return perks;
  }
  if (repConfig?.rep_role_enabled) {
    perks.push(roleLine(repConfig.rep_role_id, repConfig.rep_role_name ?? 'Rep',
      repPicLink ? 'role with pic/link perms' : 'role'));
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
      repPicLink: reppingSettings(guildId).repPicLinkPermsEnabled,
      vanityPicLink: reppingSettings(guildId).vanityPicLinkPermsEnabled,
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
    adopted: `Thanks for repping the tag, ${display}`,
    vanity: `Thanks for repping the vanity, ${display}`,
    milestone: `${milestone} days wearing the tag — thanks, ${display}`,
    tier: `${tier?.name ?? 'New'} tier — thanks, ${display}`,
  };
  const lines = {
    adopted: `${personLabel(member)} is now wearing ${tag ? `the **${tag}** tag` : 'the server tag'} for **${guild.name}**${badge && badge !== 'Unknown' ? ` (${badge} badge)` : ''}.`,
    vanity: `${personLabel(member)} is repping **${guild.name}** in their status.`,
    milestone: `${personLabel(member)} hit **${milestone} days** wearing the tag for **${guild.name}**.`,
    tier: `${personLabel(member)} reached **${tier?.name ?? 'a new'} tier**${previousTier ? ` (up from ${previousTier})` : ''} wearing the tag for **${guild.name}**.`,
  };
  const parts = [customLine?.trim() || lines[kind] || lines.adopted];
  if (showPerks && perks.length) {
    const heading = kind === 'vanity' ? 'Your perks' : 'Tag wearer perks';
    parts.push(`**${heading}**\n${perks.map((perk) => `• ${perk}`).join('\n')}`);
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
  suppressDm = false,
} = {}) {
  const settings = repThanksSettings(guild.id, kind);
  if (!settings.enabled) return { sent: false, dm: false, suppressed: true, reason: 'disabled' };
  if (!member || member.user?.bot) return { sent: false, dm: false, suppressed: true, reason: 'bot' };
  if (['adopted', 'vanity'].includes(kind)
    && !claimThanks(guild.id, member.id, kind, { now, cooldownHours: settings.cooldownHours })) {
    logEvent(client, guild, 'tag', {
      title: 'Rep thank-you suppressed',
      summary: `${kind === 'vanity' ? 'Vanity' : 'Tag-wearer'} thank-you for ${personLabel(member)} in **${guild.name}** was skipped (${settings.cooldownHours}h cooldown).`,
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
  // Phase 11: vanity thank-you DM shares the 1-per-window vanity DM
  // cap with the revoke DM; suppressDm (returning from an
  // offline-caused removal) skips the DM without consuming the cap.
  // Tag DMs are unaffected. Announcement still posts either way.
  let dm = false;
  let dmSuppressed = false;
  if (settings.dmEnabled && !suppressDm) {
    if (kind === 'vanity'
      && !claimVanityDm(client, guild, member, { now, source: 'thank-you' })) {
      dmSuppressed = true;
    } else {
      dm = await sendThanksDm(member, embed);
    }
  } else if (settings.dmEnabled && suppressDm) {
    dmSuppressed = true;
  }
  logEvent(client, guild, 'tag', {
    title: kind === 'vanity' ? 'Vanity thank-you sent' : 'Tag-wearer thank-you sent',
    summary: `Thanked ${personLabel(member)} in **${guild.name}** (${kind})${sent ? ' in the announcement channel' : ''}${dm ? ' and by DM' : ''}.`,
    actor: member,
    details: { kind, announced: sent, dm, dmSuppressed, tier: tier.name, perks: settings.showPerks ? perks : [] },
  });
  return { sent, dm, dmSuppressed, suppressed: false, perks, tier };
}

// Preview embed for the config panel: sample = the admin pressing it,
// perks computed live for them in this guild.
export function repThanksPreview(client, guild, member, kind = 'adopted') {
  const settings = repThanksSettings(guild.id, kind);
  const { tier, perks } = perksForMember(guild.id, member.id, { kind });
  const tagConfig = getTagConfig(guild.id);
  const repConfig = getRepConfig(guild.id);
  const tag = tagConfig?.observed_tag ?? repConfig?.vanity_code ?? null;
  const badge = tagConfig?.observed_badge_type != null
    ? badgeName(tagConfig.observed_badge_type) : null;
  const template = kind === 'vanity' ? repConfig?.vanity_message : tagConfig?.adoption_message;
  return buildRepThanksEmbed(client, {
    guild, member, kind, tag, badge, perks,
    showPerks: settings.showPerks, tier,
    customLine: customThanksLine(template, { guild, member, tag, badge }),
  });
}

// Render a custom template exactly as adoption/vanity sends do
// (exported for tests / preview parity).
export function renderThanksTemplate(template, context) {
  return renderTemplate(template, context);
}
