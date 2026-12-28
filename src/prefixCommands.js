import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';
import { getPersonalRole, listPersonalShares } from './database.js';
import { BotError } from './errors.js';
import {
  assertEligible, closeShare, deleteOwnPersonalRole, editPersonalRole,
  ensurePersonalRole, openShare, parseOnOff, resetPersonalRole, shareWithMember,
} from './personalRoles.js';
import { bleedEmbed, labelForId, personLabel, resolveMember } from './bleed.js';
import { tierForMember } from './streaks.js';
import { colors } from './ui.js';

export const PREFIX = ',';

// Pure parser: ",rr name Cool Role" -> { command:'rr', sub:'name', rest:'Cool Role', args:[...] }
// ",help" / ",help rr" -> { command:'help', sub:'rr'|null, rest:'', args:[] }
export function parsePrefixCommand(content) {
  if (typeof content !== 'string' || !content.startsWith(PREFIX)) return null;
  const body = content.slice(PREFIX.length).trim();
  if (!body) return null;
  const match = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(body);
  if (!match) return null;
  const command = match[1].toLowerCase();
  if (command === 'help') {
    const category = (match[2] ?? '').toLowerCase() || null;
    return { command: 'help', sub: category, rest: (match[3] ?? '').trim(), args: category ? [category] : [] };
  }
  if (!['rr', 'reprole'].includes(command)) return null;
  const sub = (match[2] ?? 'view').toLowerCase();
  const rest = (match[3] ?? '').trim();
  return { command: 'rr', sub, rest, args: rest ? rest.split(/\s+/) : [] };
}

function tierField(guild, userId) {
  const tier = tierForMember(guild.id, userId);
  return {
    tier,
    field: {
      name: 'Rep tier',
      value: `${tier.name}${tier.grandfathered ? ' (grandfathered)' : ''} · ${tier.days}d streak · ${tier.totalDays}d total`,
      inline: true,
    },
  };
}

export function shareEmbed(client, guild, owner, role, shares) {
  const { tier, field } = tierField(guild, owner.id);
  return {
    embeds: [bleedEmbed(client, {
      title: 'Shared rep role',
      summary: `${personLabel(owner)} is sharing their personal rep role <@&${role.id}> in **${guild.name}**. Claim it below — it goes away if they stop repping the tag or unshare it.`,
      accent: role.color || colors.info,
      fields: [
        { name: 'Owner', value: personLabel(owner), inline: true },
        { name: 'Role', value: role.name, inline: true },
        { name: 'Shared with', value: `${shares.length}/${tier.perks.shareSlots}`, inline: true },
        field,
      ],
      footer: `${guild.name} | Rep role share`,
    })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`rr:${guild.id}:${owner.id}:claim`).setLabel('Claim role').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`rr:${guild.id}:${owner.id}:remove`).setLabel('Remove role').setStyle(ButtonStyle.Secondary),
    )],
  };
}

export function personalEmbed(client, guild, member, settings, role) {
  const shares = settings ? listPersonalShares(guild.id, member.id) : [];
  const { tier, field } = tierField(guild, member.id);
  return bleedEmbed(client, {
    title: 'Your personal rep role',
    summary: settings
      ? `${personLabel(member)}'s personal rep role in **${guild.name}**. Customize it any time. It is removed (after a 3-hour grace) if you drop the server tag, and restored if you re-adopt it.`
      : `${personLabel(member)} does not have a personal rep role in **${guild.name}** yet. Wear the server tag, then run ,rr create.`,
    accent: role?.color || colors.info,
    fields: settings ? [
      { name: 'Owner', value: personLabel(member), inline: true },
      field,
      { name: 'Role', value: role ? `<@&${role.id}>` : 'Saved (not assigned)', inline: true },
      { name: 'Name', value: settings.name ?? 'Not set', inline: true },
      { name: 'Color', value: settings.color ?? 'Default', inline: true },
      { name: 'Hoist', value: settings.hoist ? 'On' : 'Off', inline: true },
      { name: 'Mentionable', value: settings.mentionable ? 'On' : 'Off', inline: true },
      { name: 'Icon', value: settings.unicode_emoji ?? (settings.icon_url ? 'Custom image' : 'None'), inline: true },
      { name: 'Sharing', value: settings.share_open ? `Open (${shares.length}/${tier.perks.shareSlots} holders)` : 'Off', inline: true },
      { name: 'Commands', value: ',rr name <name> · ,rr color #RRGGBB · ,rr hoist on/off · ,rr mentionable on/off · ,rr icon <emoji|url|clear> · ,rr share [name] · ,rr unshare [name] · ,rr reset · ,rr delete', inline: false },
    ] : [
      field,
      { name: 'Commands', value: ',rr create [name]', inline: false },
    ],
    footer: `${guild.name} | Rep role`,
  });
}

const HELP = [
  ',rr — view your role', ',rr create [name]', ',rr name <name>', ',rr color #RRGGBB',
  ',rr hoist on|off', ',rr mentionable on|off', ',rr icon <emoji|image url|clear> (or attach an image)',
  ',rr share [name] — post a claim button, or share directly with someone',
  ',rr unshare [name]', ',rr shares',
  ',rr reset', ',rr delete', 'Slash versions: /rr ...', ',help [category] — all commands',
].join('\n');

// Help view is built in parallel: code against
// helpView(category, { client, guild, userId, isAdmin })
//   -> { embeds, components } or Components V2 { components, flags }
// (src/commands/help.js, data in src/helpData.js) and fall back to a simple
// embed if neither is present yet.
export async function helpPayload(client, guild, member, category = null) {
  const aliases = { rr: 'rep-roles', reprole: 'rep-roles', rep: 'rep-roles', roles: 'rep-roles' };
  const wanted = category ? (aliases[category] ?? category) : null;
  for (const path of ['./commands/help.js', './helpData.js']) {
    try {
      const mod = await import(path);
      if (typeof mod.helpView === 'function') {
        const view = await mod.helpView(wanted, {
          client,
          guild,
          userId: member.id,
          isAdmin: member.id === guild.ownerId
            || Boolean(member.permissions?.has?.(PermissionFlagsBits.ManageGuild)),
        });
        if (view?.embeds?.length || view?.components?.length) return view;
      }
    } catch { /* not present yet: try the next location, then the fallback */ }
  }
  return {
    embeds: [bleedEmbed(client, {
      title: 'Rep role commands',
      summary: `Commands for ${personLabel(member)} in **${guild.name}**:`,
      fields: [{ name: 'Commands', value: HELP, inline: false }],
      footer: guild.name,
    })],
  };
}

export async function handlePrefixMessage(message, client) {
  if (!message.guild || message.author.bot) return false;
  const parsed = parsePrefixCommand(message.content);
  if (!parsed) return false;
  const { sub, rest } = parsed;
  const guild = message.guild;
  const member = message.member;
  const reply = (payload) => message.reply({ allowedMentions: { parse: [] }, ...payload });
  try {
    if (parsed.command === 'help' || sub === 'help') {
      const category = parsed.command === 'help' ? parsed.sub : (rest.split(/\s+/)[0]?.toLowerCase() || null);
      await reply(await helpPayload(client, guild, member, category));
    } else if (sub === 'view' || sub === 'info') {
      const settings = getPersonalRole(guild.id, member.id);
      const role = settings?.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
      await reply({ embeds: [personalEmbed(client, guild, member, settings, role)] });
    } else if (sub === 'create') {
      const fresh = await assertEligible(guild, member);
      const { role, settings } = await ensurePersonalRole(guild, fresh, rest ? { name: rest } : {});
      if (rest && settings.name !== rest) await editPersonalRole(guild, fresh, { name: rest });
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'name') {
      if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,rr name <name>');
      const { role } = await editPersonalRole(guild, member, { name: rest });
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'color' || sub === 'colour') {
      if (!rest) throw new BotError('BAD_INPUT', 'Usage: ,rr color #RRGGBB (or ,rr color clear)');
      const { role } = await editPersonalRole(guild, member, { color: rest.toLowerCase() === 'clear' ? null : rest });
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'hoist' || sub === 'mentionable') {
      const value = parseOnOff(rest);
      if (value === null) throw new BotError('BAD_INPUT', `Usage: ,rr ${sub} on|off`);
      const { role } = await editPersonalRole(guild, member, { [sub]: value ? 1 : 0 });
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'icon') {
      const attachment = message.attachments?.first();
      let patch;
      if (attachment) patch = { icon_url: attachment.url, unicode_emoji: null };
      else if (!rest || rest.toLowerCase() === 'clear') patch = { icon_url: null, unicode_emoji: null };
      else if (/^https:\/\//i.test(rest)) patch = { icon_url: rest, unicode_emoji: null };
      else patch = { unicode_emoji: rest, icon_url: null };
      const { role } = await editPersonalRole(guild, member, patch);
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'share') {
      if (rest) {
        // ,rr share [name...] — username / display name / @mention / ID,
        // spaces included; adds that holder directly.
        const target = await resolveMember(guild, rest, { allowBots: false });
        const { role, shares, alreadyHolder } = await shareWithMember(guild, member, target);
        const { tier } = tierField(guild, member.id);
        await reply({
          embeds: [bleedEmbed(client, {
            title: alreadyHolder ? 'Already shared' : 'Role shared',
            summary: alreadyHolder
              ? `${personLabel(target)} already holds ${personLabel(member)}'s personal rep role <@&${role.id}> in **${guild.name}**.`
              : `${personLabel(member)} shared their personal rep role <@&${role.id}> with ${personLabel(target)} in **${guild.name}**.`,
            accent: role.color || colors.success,
            fields: [
              { name: 'Shared with', value: personLabel(target), inline: true },
              { name: 'Holders', value: `${shares.length}/${tier.perks.shareSlots}`, inline: true },
            ],
            footer: guild.name,
          })],
        });
      } else {
        const { role, shares } = await openShare(guild, member);
        await message.channel.send({ allowedMentions: { parse: [] }, ...shareEmbed(client, guild, member, role, shares) });
      }
    } else if (sub === 'unshare') {
      if (rest) {
        const target = await resolveMember(guild, rest, { allowBots: false });
        await closeShare(guild, member, target.id);
        await reply({
          embeds: [bleedEmbed(client, {
            title: 'Sharing updated',
            summary: `${personLabel(member)} removed ${personLabel(target)} from their shared role in **${guild.name}**.`,
            accent: colors.success, footer: guild.name,
          })],
        });
      } else {
        await closeShare(guild, member, null);
        await reply({
          embeds: [bleedEmbed(client, {
            title: 'Sharing updated',
            summary: `${personLabel(member)}'s role is no longer shared in **${guild.name}**; holders had it removed.`,
            accent: colors.success, footer: guild.name,
          })],
        });
      }
    } else if (sub === 'shares') {
      const shares = listPersonalShares(guild.id, member.id);
      const names = await Promise.all(shares.map((s) => labelForId(client, guild, s.user_id)));
      await reply({
        embeds: [bleedEmbed(client, {
          title: 'Who has your shared role',
          summary: shares.length
            ? `${personLabel(member)}'s shared role in **${guild.name}** is held by:`
            : `Nobody holds ${personLabel(member)}'s shared role in **${guild.name}** yet. Run ,rr share to post a claim button, or ,rr share <name> to add someone directly.`,
          fields: shares.length
            ? [{ name: 'Holders', value: names.map((name) => `• ${name}`).join('\n').slice(0, 1024), inline: false }]
            : [],
          footer: guild.name,
        })],
      });
    } else if (sub === 'reset') {
      const { role } = await resetPersonalRole(guild, member);
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'delete') {
      await deleteOwnPersonalRole(guild, member);
      await reply({
        embeds: [bleedEmbed(client, {
          title: 'Personal role deleted',
          summary: `${personLabel(member)}'s personal rep role and its shares were removed in **${guild.name}**.`,
          accent: colors.warning, footer: guild.name,
        })],
      });
    } else {
      await reply(await helpPayload(client, guild, member, 'rr'));
    }
  } catch (error) {
    const known = error instanceof BotError;
    if (!known) console.error('[prefix-rr]', { guildId: guild.id, userId: member.id, sub, error: error.message });
    await reply({
      embeds: [bleedEmbed(client, {
        title: known ? 'Unable to complete' : 'Something went wrong',
        alert: true,
        summary: known ? error.message : 'An unexpected error occurred.',
        accent: colors.warning, footer: guild.name,
      })],
    }).catch(() => {});
  }
  return true;
}
