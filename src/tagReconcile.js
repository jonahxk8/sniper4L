import { Collection } from 'discord.js';
import { getTagConfig, getTagMember, upsertTagConfig, upsertTagMember } from './database.js';
import { badgeName, buildAdoptionMessage, parseBadgeHash, primaryGuildState, readPrimaryGuild, tagTransition } from './guildTag.js';
import { canManageRole } from './permissions.js';
import { colors, makeEmbed, parseEmbedColor } from './ui.js';
import { reconcileTagRepRole } from './repRewards.js';
import { restorePersonalRole, schedulePersonalRemoval } from './personalRoles.js';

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
  if (!config?.log_channel_id) return;
  const channel = await guild.channels.fetch(config.log_channel_id).catch(() => null);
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
    fresh = await guild.members.fetch({ user: member.id, force: true }).catch(() => member);
    const primary = readPrimaryGuild(fresh);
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
      try {
        await reconcileTagRepRole(guild, fresh, 'adopted');
        await restorePersonalRole(guild, fresh).catch((error) => {
          console.error('[personal-role]', { guildId: guild.id, userId: member.id, action: 'restore', outcome: 'failed', error: error.message });
        });
      } catch (error) {
        console.error('[rep-role]', { guildId: guild.id, userId: member.id, action: 'grant', outcome: 'failed', error: error.message });
      }
      if (config.reward_role_id) {
        const role = await guild.roles.fetch(config.reward_role_id).catch(() => null);
        const check = canManageRole(guild, role);
        if (check.ok) {
          if (!fresh.roles.cache.has(role.id)) {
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
      if (config.adoption_message) {
        const channel = await guild.channels.fetch(config.log_channel_id).catch(() => null);
        if (channel?.isTextBased()) {
          const text = buildAdoptionMessage(config.adoption_message, {
            user: fresh,
            userMention: `<@${fresh.id}>`,
            userName: fresh.displayName,
            tag: primary.tag ?? '',
            badge: badgeName(parsed.badgeType),
            server: guild.name,
          });
          if (text) {
            await channel.send({
              content: text,
              allowedMentions: { parse: [], users: [fresh.id], roles: [] },
            }).catch(() => {});
          }
        }
      }
      if (config.log_adopt_drop) {
        await sendLog(guild, config, makeEmbed(client, {
          title: 'Server tag adopted',
          description: `<@${member.id}> adopted this server's tag.`,
          accent: parseEmbedColor(parsed.primary, tagAccent(config)),
          fields: [
            { name: 'Member', value: `<@${member.id}>`, inline: true },
            { name: 'Tag', value: primary.tag ?? 'Unknown', inline: true },
            { name: 'Badge', value: badgeName(parsed.badgeType), inline: true },
          ],
          footer: 'Guild Tag',
        }));
      }
    }

    const dropped = transition === 'dropped';
    if (dropped) {
      changed = true;
      try {
        await reconcileTagRepRole(guild, fresh, 'dropped');
        schedulePersonalRemoval(guild.id, member.id);
      } catch (error) {
        console.error('[rep-role]', { guildId: guild.id, userId: member.id, action: 'schedule-removal', outcome: 'failed', error: error.message });
      }
      if (config.remove_on_drop && config.reward_role_id && rewardGrantedByBot) {
        const role = await guild.roles.fetch(config.reward_role_id).catch(() => null);
        const check = canManageRole(guild, role);
        if (check.ok && fresh.roles.cache.has(role.id)) {
          await fresh.roles.remove(role, 'Guild tag removed or switched').catch((error) => {
            console.error('[tag-role]', { guildId: guild.id, userId: member.id, action: 'remove', outcome: 'failed', error: error.message });
          });
          if (!fresh.roles.cache.has(role.id)) rewardGrantedByBot = false;
        } else if (check.ok) {
          rewardGrantedByBot = false;
        }
      }
      if (config.log_adopt_drop) {
        const reason = state === 'removed' ? 'removed their tag' : 'switched to another server tag';
        await sendLog(guild, config, makeEmbed(client, {
          title: 'Server tag dropped',
          description: `<@${member.id}> ${reason}.`,
          accent: parseEmbedColor(config.observed_primary, parseEmbedColor(config.embed_color)),
          fields: [{ name: 'Member', value: `<@${member.id}>`, inline: true }, { name: 'Previous state', value: 'Wearing', inline: true }],
          footer: 'Guild Tag',
        }));
      }
      wearingSince = null;
    }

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
