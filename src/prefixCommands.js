import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { getPersonalRole, listPersonalShares } from './database.js';
import { BotError } from './errors.js';
import {
  assertEligible, closeShare, deleteOwnPersonalRole, editPersonalRole,
  ensurePersonalRole, openShare, parseOnOff, personalConfig, resetPersonalRole,
} from './personalRoles.js';
import { colors, makeEmbed } from './ui.js';

export const PREFIX = ',';

// Pure parser: ",rr name Cool Role" -> { command:'rr', sub:'name', rest:'Cool Role', args:[...] }
export function parsePrefixCommand(content) {
  if (typeof content !== 'string' || !content.startsWith(PREFIX)) return null;
  const body = content.slice(PREFIX.length).trim();
  if (!body) return null;
  const match = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(body);
  if (!match) return null;
  const command = match[1].toLowerCase();
  if (!['rr', 'reprole'].includes(command)) return null;
  const sub = (match[2] ?? 'view').toLowerCase();
  const rest = (match[3] ?? '').trim();
  return { command: 'rr', sub, rest, args: rest ? rest.split(/\s+/) : [] };
}

export function shareEmbed(client, guild, owner, role, shares) {
  const config = personalConfig(guild.id);
  return {
    embeds: [makeEmbed(client, {
      title: 'Shared rep role',
      description: `<@${owner.id}> is sharing their personal rep role <@&${role.id}>. Claim it below — it goes away if they stop repping the tag or unshare it.`,
      accent: role.color || colors.info,
      fields: [
        { name: 'Role', value: role.name, inline: true },
        { name: 'Shared with', value: `${shares.length}/${config.max_shares}`, inline: true },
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
  return makeEmbed(client, {
    title: 'Your personal rep role',
    description: settings
      ? 'Customize it any time. It is removed (after a 3-hour grace) if you drop the server tag, and restored if you re-adopt it.'
      : 'You do not have one yet. Wear the server tag, then run ,rr create.',
    accent: role?.color || colors.info,
    fields: settings ? [
      { name: 'Role', value: role ? `<@&${role.id}>` : 'Saved (not assigned)', inline: true },
      { name: 'Name', value: settings.name ?? 'Not set', inline: true },
      { name: 'Color', value: settings.color ?? 'Default', inline: true },
      { name: 'Hoist', value: settings.hoist ? 'On' : 'Off', inline: true },
      { name: 'Mentionable', value: settings.mentionable ? 'On' : 'Off', inline: true },
      { name: 'Icon', value: settings.unicode_emoji ?? (settings.icon_url ? 'Custom image' : 'None'), inline: true },
      { name: 'Sharing', value: settings.share_open ? `Open (${shares.length} holder${shares.length === 1 ? '' : 's'})` : 'Off', inline: true },
      { name: 'Commands', value: ',rr name <name> · ,rr color #RRGGBB · ,rr hoist on/off · ,rr mentionable on/off · ,rr icon <emoji|url|clear> · ,rr share · ,rr unshare · ,rr reset · ,rr delete', inline: false },
    ] : [{ name: 'Commands', value: ',rr create [name]', inline: false }],
    footer: `${guild.name} | Rep role`,
  });
}

const HELP = [
  ',rr — view your role', ',rr create [name]', ',rr name <name>', ',rr color #RRGGBB',
  ',rr hoist on|off', ',rr mentionable on|off', ',rr icon <emoji|image url|clear> (or attach an image)',
  ',rr share — post a claim button', ',rr unshare [@user]', ',rr shares',
  ',rr reset', ',rr delete', 'Slash versions: /rr ...',
].join('\n');

export async function handlePrefixMessage(message, client) {
  if (!message.guild || message.author.bot) return false;
  const parsed = parsePrefixCommand(message.content);
  if (!parsed) return false;
  const { sub, rest } = parsed;
  const guild = message.guild;
  const member = message.member;
  const reply = (payload) => message.reply({ allowedMentions: { parse: [] }, ...payload });
  try {
    if (sub === 'help') {
      await reply({ embeds: [makeEmbed(client, { title: 'Rep role commands', description: HELP, accent: colors.info, footer: guild.name })] });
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
      const { role, shares } = await openShare(guild, member);
      await message.channel.send(shareEmbed(client, guild, member, role, shares));
    } else if (sub === 'unshare') {
      const target = message.mentions?.users?.first();
      await closeShare(guild, member, target?.id ?? null);
      await reply({ embeds: [makeEmbed(client, { title: 'Sharing updated', description: target ? `Removed <@${target.id}> from your shared role.` : 'Your role is no longer shared; holders had it removed.', accent: colors.success, footer: guild.name })] });
    } else if (sub === 'shares') {
      const shares = listPersonalShares(guild.id, member.id);
      await reply({ embeds: [makeEmbed(client, {
        title: 'Who has your shared role',
        description: shares.length ? shares.map((s) => `<@${s.user_id}>`).join('\n') : 'Nobody yet. Run ,rr share to post a claim button.',
        accent: colors.info, footer: guild.name,
      })] });
    } else if (sub === 'reset') {
      const { role } = await resetPersonalRole(guild, member);
      await reply({ embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)] });
    } else if (sub === 'delete') {
      await deleteOwnPersonalRole(guild, member);
      await reply({ embeds: [makeEmbed(client, { title: 'Personal role deleted', description: 'Your personal rep role and its shares were removed.', accent: colors.warning, footer: guild.name })] });
    } else {
      await reply({ embeds: [makeEmbed(client, { title: 'Rep role commands', description: HELP, accent: colors.info, footer: guild.name })] });
    }
  } catch (error) {
    const known = error instanceof BotError;
    if (!known) console.error('[prefix-rr]', { guildId: guild.id, userId: member.id, sub, error: error.message });
    await reply({ embeds: [makeEmbed(client, {
      title: known ? 'Unable to complete' : 'Something went wrong',
      description: known ? error.message : 'An unexpected error occurred.',
      accent: colors.warning, footer: guild.name,
    })] }).catch(() => {});
  }
  return true;
}
