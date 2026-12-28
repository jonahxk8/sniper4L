import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ModalBuilder,
  SlashCommandBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import {
  getFgMain, getPersonalRole, listPersonalShares, setFgMain,
} from '../database.js';
import { AuthorizationError, BotError } from '../errors.js';
import { bleedEmbed, bleedPayload, personLabel, resolveMember } from '../bleed.js';
import { messageEmbed } from '../ui.js';
import {
  acceptShareOffer, addExistingFgRole, applyAuthAdd, applyFgColor, authList,
  cleanupFgRoles, createFgRoleFor, deleteOwnPersonalRole, dropFgRole,
  editPersonalRole, fgMembersList, fgRoleList, isFgAdmin, kickFromFgRole,
  parseOnOff, personalConfig, prepareAuthAdd, prepareShareOffer,
  removeAuthSharer, resetPersonalRole, setFgBaseRole, shareableOwnerFor,
  FG_SHARE_TIMEOUT_MS,
} from '../personalRoles.js';
import {
  FG_PAGES, creditOwnerFor, fgSettings, formatVoiceHours, leaderboardEmbed,
  memberActivity, memberCrewRank, pageButtons, parsePageDays, parseRankEmotes,
  refreshFgBoard, repairTracking, rotateFgVoiceChannels, setFgSettings,
  setupFgVoiceChannels,
} from '../fgActivity.js';
import { tierForMember } from '../streaks.js';
import { logEvent } from '../logs.js';

const userOpt = (name, description, required = false) => (o) =>
  o.setName(name).setDescription(description).setRequired(required);
const strOpt = (name, description, required = false, max = 100) => (o) =>
  o.setName(name).setDescription(description).setRequired(required).setMaxLength(max);

export const data = new SlashCommandBuilder()
  .setName('fg')
  .setDescription('FG roles for server tag wearers (also ,fg)')
  .addSubcommand((s) => s.setName('view').setDescription('View your FG role'))
  .addSubcommand((s) => s.setName('create').setDescription('Create your FG role (tag wearers)')
    .addStringOption(strOpt('name', 'Role name', true, 90))
    .addUserOption(userOpt('member', 'Whitelisted: create for this member')))
  .addSubcommand((s) => s.setName('add').setDescription('Whitelisted: make an existing role someone\'s FG role')
    .addRoleOption((o) => o.setName('role').setDescription('Existing role').setRequired(true))
    .addUserOption(userOpt('member', 'Who owns it', true)))
  .addSubcommand((s) => s.setName('base').setDescription('Whitelisted: set the FG base role (FG roles sit under it)')
    .addRoleOption((o) => o.setName('role').setDescription('Base role').setRequired(true)))
  .addSubcommand((s) => s.setName('color').setDescription('Recolor your FG role (two colors = gradient)')
    .addStringOption(strOpt('color', 'Hex, random, holographic, or dominant', true, 32))
    .addStringOption(strOpt('second_color', 'Second hex color for a gradient', false, 32)))
  .addSubcommand((s) => s.setName('rename').setDescription('Rename your FG role')
    .addStringOption(strOpt('name', 'New name', true, 90)))
  .addSubcommand((s) => s.setName('icon').setDescription('Set your FG role icon')
    .addStringOption(strOpt('url', 'Image link, emoji, custom emoji, or clear', true, 500)))
  .addSubcommand((s) => s.setName('hoist').setDescription('Show your FG role separately')
    .addBooleanOption((o) => o.setName('enabled').setDescription('On or off').setRequired(true)))
  .addSubcommand((s) => s.setName('mentionable').setDescription('Allow mentioning your FG role')
    .addBooleanOption((o) => o.setName('enabled').setDescription('On or off').setRequired(true)))
  .addSubcommand((s) => s.setName('remove').setDescription('Delete your FG role (asks first)'))
  .addSubcommand((s) => s.setName('drop').setDescription('Give back a shared FG role'))
  .addSubcommand((s) => s.setName('members').setDescription('List who holds your FG role'))
  .addSubcommand((s) => s.setName('list').setDescription('Whitelisted: list all FG roles and owners'))
  .addSubcommand((s) => s.setName('cleanup').setDescription('Whitelisted: remove FG roles whose owners left'))
  .addSubcommand((s) => s.setName('share').setDescription('Offer your FG role to a member')
    .addUserOption(userOpt('member', 'Who to offer it to', true)))
  .addSubcommand((s) => s.setName('kick').setDescription('Remove a holder from your FG role')
    .addUserOption(userOpt('member', 'Who to remove', true)))
  .addSubcommandGroup((g) => g.setName('auth').setDescription('Authorised sharers')
    .addSubcommand((s) => s.setName('add').setDescription('Let someone share your FG role')
      .addUserOption(userOpt('member', 'Who can share it', true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Take sharing permission away')
      .addUserOption(userOpt('member', 'Who to remove', true)))
    .addSubcommand((s) => s.setName('list').setDescription('Who can share an FG role')
      .addRoleOption((o) => o.setName('role').setDescription('FG role (default: yours)'))))
  .addSubcommand((s) => s.setName('top').setDescription('FG leaderboard')
    .addStringOption((o) => o.setName('timeframe').setDescription('Page: 1d, 7d, 14d, 30d')
      .addChoices(...FG_PAGES.map((d) => ({ name: `${d}d`, value: `${d}d` })),
        { name: 'daily', value: 'daily' }, { name: 'weekly', value: 'weekly' },
        { name: 'monthly', value: 'monthly' })))
  .addSubcommand((s) => s.setName('me').setDescription('Your FG activity card')
    .addUserOption(userOpt('member', 'Whose card to view')))
  .addSubcommand((s) => s.setName('main').setDescription('Switch your main FG role')
    .addStringOption(strOpt('name', 'Exact FG role name', true, 90)))
  .addSubcommandGroup((g) => g.setName('vc').setDescription('Weekly FG voice channels')
    .addSubcommand((s) => s.setName('setup').setDescription('Whitelisted: enable weekly FG voice channels')
      .addChannelOption((o) => o.setName('category').setDescription('Category')
        .addChannelTypes(ChannelType.GuildCategory)))
    .addSubcommand((s) => s.setName('rotate').setDescription('Whitelisted: rotate FG voice channels now'))
    .addSubcommand((s) => s.setName('off').setDescription('Whitelisted: stop FG voice channel rotation')))
  .addSubcommandGroup((g) => g.setName('board').setDescription('Auto-refreshing FG leaderboard board')
    .addSubcommand((s) => s.setName('setup').setDescription('Whitelisted: post the leaderboard board')
      .addChannelOption((o) => o.setName('channel').setDescription('Channel (default: here)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addStringOption((o) => o.setName('timeframe').setDescription('Default page')
        .addChoices(...FG_PAGES.map((d) => ({ name: `${d}d`, value: `${d}d` })),
          { name: 'daily', value: 'daily' }, { name: 'weekly', value: 'weekly' },
          { name: 'monthly', value: 'monthly' })))
    .addSubcommand((s) => s.setName('off').setDescription('Whitelisted: stop board auto-refresh'))
    .addSubcommand((s) => s.setName('emotes').setDescription('Whitelisted: custom rank emotes')))
  .addSubcommand((s) => s.setName('reset').setDescription('Reset your FG role to defaults'))
  .addSubcommand((s) => s.setName('repair').setDescription('Whitelisted: rebuild tracking aggregates from the event log')
    .addBooleanOption((o) => o.setName('confirm').setDescription('Confirm the rebuild').setRequired(true)));

export function decisionButtons(prefix, disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}:yes`).setLabel('Yes')
      .setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`${prefix}:no`).setLabel('No')
      .setStyle(ButtonStyle.Secondary).setDisabled(disabled),
  );
}

export function fgViewOptions(guild, member, settings, role) {
  const shares = settings ? listPersonalShares(guild.id, member.id) : [];
  const tier = tierForMember(guild.id, member.id);
  const main = getFgMain(guild.id, member.id);
  return {
    title: 'Your FG role',
    summary: settings?.role_id
      ? `${personLabel(member)}'s FG role in **${guild.name}**. Customize it any time. If you stop repping, Rep roles come off instantly and your FG role drops after a 3-hour grace (you get a warning DM) unless you rep again.`
      : `${personLabel(member)} does not have an FG role in **${guild.name}** yet. Wear the server tag, then run ,fg create.`,
    fields: settings?.role_id ? [
      { name: 'Owner', value: personLabel(member), inline: true },
      { name: 'Role', value: role ? `<@&${role.id}>` : 'Saved (not assigned)', inline: true },
      { name: 'Name', value: settings.name ?? 'Not set', inline: true },
      { name: 'Color', value: settings.color2 ? `${settings.color} → ${settings.color2}` : settings.color ?? 'Default', inline: true },
      { name: 'Hoist', value: settings.hoist ? 'On' : 'Off', inline: true },
      { name: 'Mentionable', value: settings.mentionable ? 'On' : 'Off', inline: true },
      { name: 'Icon', value: settings.unicode_emoji ?? (settings.icon_url ? 'Custom image' : 'None'), inline: true },
      { name: 'Holders', value: `${shares.length}/${tier.perks.shareSlots}`, inline: true },
      { name: 'Main crew', value: main === member.id ? 'This role' : main ? `<@${main}>'s role` : 'Not set', inline: true },
      { name: 'Rep tier', value: `${tier.name} · ${tier.days}d streak`, inline: true },
      { name: 'Commands', value: ',fg color <hex> [hex] · ,fg rename <name> · ,fg icon <emoji|url> · ,fg share <name> · ,fg members · ,fg top · ,fg me', inline: false },
    ] : [
      { name: 'Rep tier', value: `${tier.name} · ${tier.days}d streak · ${tier.totalDays}d total`, inline: true },
      { name: 'Commands', value: ',fg create [name]', inline: false },
    ],
  };
}

export function shareOfferPayload(client, guild, { owner, ownerId, role, recipient, sharer }) {
  const ownerName = owner?.displayName ?? owner?.user?.username ?? 'the owner';
  return {
    content: `<@${recipient.id}>`,
    embeds: [bleedEmbed(client, {
      summary: `<@&${role.id}>\nWould you like to accept ${ownerName}'s FG role?`,
    })],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`fg:offer:approve:${ownerId}:${recipient.id}:${sharer.id}:${Date.now()}`)
        .setLabel('Approve').setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`fg:offer:decline:${ownerId}:${recipient.id}:${sharer.id}:${Date.now()}`)
        .setLabel('Decline').setStyle(ButtonStyle.Danger),
    )],
    allowedMentions: { users: [recipient.id], roles: [] },
  };
}

export function meEmbed(client, guild, member, days) {
  const ownerId = creditOwnerFor(guild, member);
  const settings = ownerId ? getPersonalRole(guild.id, ownerId) : null;
  const role = settings?.role_id ? guild.roles.cache.get(settings.role_id) : null;
  const totals = memberActivity(guild, member.id, days);
  const rank = memberCrewRank(guild, member.id, ownerId);
  return bleedEmbed(client, {
    title: role?.name ?? settings?.name ?? 'FG activity',
    authorName: member.displayName ?? member.user?.username,
    thumbnail: member.displayAvatarURL?.() ?? member.user?.displayAvatarURL?.() ?? null,
    fields: [
      { name: 'Messages', value: totals.messages === 1 ? '1 message' : `${totals.messages.toLocaleString('en-US')} messages`, inline: true },
      { name: 'Voice Activity', value: formatVoiceHours(totals.voiceSeconds), inline: true },
      { name: 'Rank in crew', value: rank ? `#${rank}` : 'Not ranked yet', inline: true },
    ],
    footerText: `${days}d — Page ${FG_PAGES.indexOf(days) + 1}/${FG_PAGES.length}`,
  });
}

function assertAdmin(guild, member) {
  if (!isFgAdmin(guild, member)) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can do that.');
  }
}

async function reply(interaction, client, summary, { ephemeral = true, title = null, fields = [] } = {}) {
  const payload = {
    embeds: [title || fields.length
      ? bleedEmbed(client, { title, summary, fields })
      : messageEmbed(summary)],
    ephemeral, allowedMentions: { parse: [] },
  };
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply(payload);
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const guild = interaction.guild;
  const member = interaction.member;
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();
  const key = group ? `${group} ${sub}` : sub;

  switch (key) {
    case 'view': {
      const settings = getPersonalRole(guild.id, member.id);
      const role = settings?.role_id ? guild.roles.cache.get(settings.role_id) : null;
      return interaction.reply({
        embeds: [bleedEmbed(client, fgViewOptions(guild, member, settings, role))],
        ephemeral: true, allowedMentions: { parse: [] },
      });
    }
    case 'create': {
      const targetUser = interaction.options.getUser('member');
      if (targetUser && targetUser.id !== member.id && !isFgAdmin(guild, member)) {
        throw new AuthorizationError(
          'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can create an FG role for someone else.');
      }
      const target = targetUser
        ? await guild.members.fetch(targetUser.id).catch(() => null) : member;
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      await interaction.deferReply({ ephemeral: true });
      const { role, forSelf } = await createFgRoleFor(
        guild, member, target, interaction.options.getString('name', true));
      return reply(interaction, client, forSelf
        ? `<@&${role.id}> is your FG role now. Its color matches your profile picture unless you change it with ,fg color.`
        : `Created FG role <@&${role.id}> for ${personLabel(target)}.`);
    }
    case 'add': {
      assertAdmin(guild, member);
      const role = guild.roles.cache.get(interaction.options.getRole('role', true).id);
      const target = await guild.members.fetch(interaction.options.getUser('member', true).id)
        .catch(() => null);
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      const result = await addExistingFgRole(guild, member, role, target);
      return reply(interaction, client,
        `<@&${result.role.id}> is now ${personLabel(target)}'s FG role.`);
    }
    case 'base': {
      assertAdmin(guild, member);
      const role = guild.roles.cache.get(interaction.options.getRole('role', true).id);
      const { warning } = await setFgBaseRole(guild, member, role);
      return reply(interaction, client,
        `<@&${role.id}> is now the FG base role. FG roles sit just under it.${warning}`);
    }
    case 'color': {
      await interaction.deferReply({ ephemeral: true });
      const spec = [interaction.options.getString('color', true),
        interaction.options.getString('second_color')].filter(Boolean).join(' ');
      const { choice, note, styleNote } = await applyFgColor(guild, member, spec);
      const described = choice.kind === 'gradient'
        ? `a gradient from ${choice.primary} to ${choice.secondary}`
        : choice.kind === 'holographic' ? 'holographic' : choice.primary;
      return reply(interaction, client,
        `Your FG role is ${described}.${note ? ` ${note}` : ''}${styleNote ? ` ${styleNote}` : ''}`);
    }
    case 'rename': {
      const { role } = await editPersonalRole(guild, member, {
        name: interaction.options.getString('name', true),
      });
      return reply(interaction, client, `Your FG role is now called <@&${role.id}>.`);
    }
    case 'icon': {
      const input = interaction.options.getString('url', true).trim();
      const patch = iconPatch(input);
      const { role } = await editPersonalRole(guild, member, patch);
      const tierNote = (guild.premiumTier ?? 0) < 2
        ? ' Note: role icons only show on Boost Level 2+ servers, so yours may not show yet.' : '';
      return reply(interaction, client, `Your FG role <@&${role.id}> icon is set.${tierNote}`);
    }
    case 'hoist':
    case 'mentionable': {
      const enabled = interaction.options.getBoolean('enabled', true);
      await editPersonalRole(guild, member, { [sub]: enabled ? 1 : 0 });
      return reply(interaction, client, `Your FG role is ${enabled ? 'now' : 'no longer'} ${sub === 'hoist' ? 'shown separately' : 'mentionable'}.`);
    }
    case 'remove': {
      const settings = getPersonalRole(guild.id, member.id);
      if (!settings?.role_id) throw new BotError('NOT_FOUND', "You don't have an FG role to remove.");
      return interaction.reply({
        embeds: [bleedEmbed(client, {
          title: 'Remove FG role',
          summary: `Delete <@&${settings.role_id}> for good? Tap Yes to delete it.`,
        })],
        components: [decisionButtons(`fg:remove:${member.id}:${Date.now()}`)],
        ephemeral: true, allowedMentions: { parse: [] },
      });
    }
    case 'drop': {
      const { role } = await dropFgRole(guild, member);
      return reply(interaction, client, `Dropped ${role ? `<@&${role.id}>` : 'your shared FG role'}.`);
    }
    case 'members': {
      const ownerId = shareableOwnerFor(guild, member);
      const { role, lines, total } = fgMembersList(guild, ownerId);
      const shown = lines.slice(0, 25);
      return reply(interaction, client,
        shown.join('\n') + (total > shown.length ? `\n+${total - shown.length} more` : ''),
        { title: `Members of ${role?.name ?? 'FG role'}` });
    }
    case 'list': {
      assertAdmin(guild, member);
      const entries = fgRoleList(guild);
      const lines = entries.slice(0, 25).map((e) => `${e.roleText} — Owner: ${e.ownerLabel}`);
      return reply(interaction, client,
        lines.length ? lines.join('\n')
          + (entries.length > 25 ? `\nShowing 25 of ${entries.length} FG roles.` : '')
          : 'No FG roles yet.',
        { title: 'FG roles' });
    }
    case 'cleanup': {
      assertAdmin(guild, member);
      await interaction.deferReply({ ephemeral: true });
      const result = await cleanupFgRoles(guild, member);
      return reply(interaction, client,
        `Cleaned up ${result.removed} FG role${result.removed === 1 ? '' : 's'} whose owner left, `
        + `${result.stale} stale entr${result.stale === 1 ? 'y' : 'ies'}, `
        + `${result.prunedAuth} stale authorisation${result.prunedAuth === 1 ? '' : 's'}.`
        + (result.failed.length ? ` Couldn't delete: ${result.failed.join(', ')}.` : ''));
    }
    case 'share': {
      const target = await guild.members.fetch(interaction.options.getUser('member', true).id)
        .catch(() => null);
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      const offer = prepareShareOffer(guild, member, target);
      await interaction.deferReply({ ephemeral: true });
      await interaction.channel.send(shareOfferPayload(client, guild, {
        ...offer, recipient: target, sharer: member,
      }));
      return reply(interaction, client, `Offered <@&${offer.role.id}> to ${personLabel(target)}.`);
    }
    case 'kick': {
      const target = await guild.members.fetch(interaction.options.getUser('member', true).id)
        .catch(() => null);
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      const { role } = await kickFromFgRole(guild, member, target);
      await target.send({
        ...bleedPayload(client, {
          summary: `${member.displayName} removed you from the FG role ${role.name}.`,
        }),
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return reply(interaction, client, `${personLabel(target)} no longer has <@&${role.id}>.`);
    }
    case 'auth add': {
      const target = await guild.members.fetch(interaction.options.getUser('member', true).id)
        .catch(() => null);
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      return authAddFlow(interaction, client, member, target);
    }
    case 'auth remove': {
      const target = await guild.members.fetch(interaction.options.getUser('member', true).id)
        .catch(() => null);
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      removeAuthSharer(guild, member, target);
      return reply(interaction, client, `${personLabel(target)} can no longer share that FG role.`);
    }
    case 'auth list': {
      const role = interaction.options.getRole('role');
      const { role: fgRole, lines } = authList(guild, member, role?.id ?? null);
      return reply(interaction, client, null, {
        title: `Who can share ${fgRole?.name ?? 'FG role'}`,
        fields: [{ name: 'Authorised sharers', value: lines.join('\n') }],
      });
    }
    case 'top': {
      const days = parsePageDays(interaction.options.getString('timeframe'), 7);
      return interaction.reply({
        embeds: [leaderboardEmbed(client, guild, days)],
        components: [pageButtons('fg:top', member.id, days)],
        ephemeral: true, allowedMentions: { parse: [] },
      });
    }
    case 'me': {
      const targetUser = interaction.options.getUser('member');
      const target = targetUser
        ? await guild.members.fetch(targetUser.id).catch(() => null) : member;
      if (!target) throw new BotError('NOT_FOUND', 'That person must be a member of this server first.');
      if (!creditOwnerFor(guild, target)) {
        throw new BotError('NOT_FOUND', `${personLabel(target)} doesn't hold an FG role.`);
      }
      return interaction.reply({
        embeds: [meEmbed(client, guild, target, 1)],
        components: [pageButtons(`fg:me:${target.id}`, member.id, 1)],
        ephemeral: true, allowedMentions: { parse: [] },
      });
    }
    case 'main': {
      return mainFlow(interaction, client, member, interaction.options.getString('name', true));
    }
    case 'vc setup': {
      assertAdmin(guild, member);
      await interaction.deferReply({ ephemeral: true });
      const category = interaction.options.getChannel('category');
      const result = await setupFgVoiceChannels(client, guild, category, member);
      return reply(interaction, client,
        `Weekly FG voice channels are on. Top ${result.winners.length} crews have channels.`
        + (result.deleted.length ? ` Deleted unmanaged channels: ${result.deleted.join(', ')}.` : ''));
    }
    case 'vc rotate': {
      assertAdmin(guild, member);
      await interaction.deferReply({ ephemeral: true });
      const result = await rotateFgVoiceChannels(client, guild);
      return reply(interaction, client,
        `Rotated FG voice channels${result.changes.length ? `: ${result.changes.join(', ')}` : ' (no changes)'}.`);
    }
    case 'vc off': {
      assertAdmin(guild, member);
      setFgSettings(guild.id, { vc: { enabled: false } });
      logEvent(client, guild, 'roles', {
        title: 'FG voice channels off', action: 'fg-vc-off', actor: member,
        summary: `${personLabel(member)} stopped weekly FG voice channel rotation in **${guild.name}**. Existing channels were left in place.`,
      });
      return reply(interaction, client, 'FG voice channel rotation is off. Existing channels were left in place.');
    }
    case 'board setup': {
      assertAdmin(guild, member);
      await interaction.deferReply({ ephemeral: true });
      const channel = interaction.options.getChannel('channel') ?? interaction.channel;
      const current = fgSettings(guild.id).board;
      const days = parsePageDays(interaction.options.getString('timeframe'), current.timeframe);
      if (current.enabled && current.channelId && current.channelId !== channel.id && current.messageId) {
        const old = await guild.channels.fetch(current.channelId).catch(() => null);
        const oldMessage = old?.isTextBased()
          ? await old.messages.fetch(current.messageId).catch(() => null) : null;
        await oldMessage?.delete().catch(() => {});
      }
      setFgSettings(guild.id, {
        board: {
          enabled: true, channelId: channel.id,
          messageId: current.channelId === channel.id ? current.messageId : null,
          timeframe: days, lastHash: null, failures: 0, backoffUntil: null,
        },
      });
      await refreshFgBoard(client, guild, { force: true });
      logEvent(client, guild, 'roles', {
        title: 'FG board set up', action: 'fg-board-setup', actor: member,
        summary: `${personLabel(member)} posted the FG leaderboard board (${days}d) in <#${channel.id}> in **${guild.name}**.`,
      });
      return reply(interaction, client, `FG leaderboard board (${days}d) is live in <#${channel.id}> and refreshes every 30 seconds.`);
    }
    case 'board off': {
      assertAdmin(guild, member);
      setFgSettings(guild.id, { board: { enabled: false } });
      logEvent(client, guild, 'roles', {
        title: 'FG board off', action: 'fg-board-off', actor: member,
        summary: `${personLabel(member)} stopped the FG leaderboard board refresh in **${guild.name}**. The posted message was left in place.`,
      });
      return reply(interaction, client, 'Board auto-refresh is off. The posted message was left in place.');
    }
    case 'board emotes': {
      assertAdmin(guild, member);
      const emotes = fgSettings(guild.id).board.emotes;
      const modal = new ModalBuilder()
        .setCustomId(`fg-modal:emotes:${member.id}`)
        .setTitle('Custom rank emotes')
        .addComponents(new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('emotes')
            .setLabel('One emoji per line, 1st to 10th (blank = default)')
            .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500)
            .setValue(emotes.map((e) => e ?? '').join('\n')),
        ));
      return interaction.showModal(modal);
    }
    case 'reset': {
      const { role } = await resetPersonalRole(guild, member);
      return reply(interaction, client, `Your FG role <@&${role.id}> was reset to defaults.`);
    }
    case 'repair': {
      assertAdmin(guild, member);
      if (!interaction.options.getBoolean('confirm', true)) {
        throw new BotError('BAD_INPUT', 'Set confirm to true to rebuild tracking aggregates from the event log.');
      }
      await interaction.deferReply({ ephemeral: true });
      const result = repairTracking(guild);
      logEvent(client, guild, 'roles', {
        title: 'Tracking repaired', action: 'fg-repair', actor: member,
        summary: `${personLabel(member)} rebuilt FG tracking aggregates from ${result.events} events in **${guild.name}**. Drift after repair: ${result.drift.length}.`,
      });
      return reply(interaction, client,
        `Rebuilt daily aggregates from ${result.events} events. Drift: ${result.drift.length ? 'still present' : 'none'}.`);
    }
    default:
      throw new BotError('BAD_INPUT', 'Unknown FG command.');
  }
}

export function iconPatch(input) {
  const text = String(input ?? '').trim();
  if (['clear', 'none', 'remove'].includes(text.toLowerCase())) {
    return { icon_url: null, unicode_emoji: null };
  }
  const custom = /^<a?:\w+:(\d+)>$/.exec(text);
  if (custom) {
    const ext = text.startsWith('<a:') ? 'gif' : 'png';
    return { icon_url: `https://cdn.discordapp.com/emojis/${custom[1]}.${ext}`, unicode_emoji: null };
  }
  if (/^https:\/\//.test(text)) return { icon_url: text, unicode_emoji: null };
  return { unicode_emoji: text, icon_url: null };
}

export async function authAddFlow(interaction, client, member, target, respond = null) {
  const guild = interaction.guild;
  const { ownerId, decision } = prepareAuthAdd(guild, member, target);
  const send = respond ?? ((summary, extra = {}) => reply(interaction, client, summary, extra));
  if (decision.ok) {
    applyAuthAdd(guild, member, target, ownerId);
    return send(`${personLabel(target)} can now share that FG role.`);
  }
  const settings = getPersonalRole(guild.id, ownerId);
  const roleText = settings?.role_id ? `<@&${settings.role_id}>` : 'that FG role';
  if (decision.reason === 'already-owner') {
    return send(`${personLabel(target)} already owns ${roleText}, so they can already share it.`);
  }
  if (decision.reason === 'owns-fg') {
    return send(`${personLabel(target)} owns an FG role, so they can only share their own.`);
  }
  if (decision.reason === 'already-authed') {
    return send(`${personLabel(target)} is already authorised to share ${roleText}.`);
  }
  if (decision.reason === 'full') {
    return send(`${roleText} already has 5 authorised sharers. Remove one first.`);
  }
  // needs-move: Yes/No confirmation.
  const from = getPersonalRole(guild.id, decision.fromOwnerId);
  const fromText = from?.role_id ? `<@&${from.role_id}>` : 'another FG role';
  const payload = {
    embeds: [bleedEmbed(client, {
      title: 'Move authorised sharer',
      summary: `${personLabel(target)} is authorised to share ${fromText}. Move them to ${roleText}?`,
    })],
    components: [decisionButtons(`fg:authmove:${member.id}:${ownerId}:${target.id}:${Date.now()}`)],
    ephemeral: true, allowedMentions: { parse: [] },
  };
  if (respond) return respond(null, { payload });
  return interaction.reply(payload);
}

export async function mainFlow(interaction, client, member, name, respond = null) {
  const guild = interaction.guild;
  const held = [];
  for (const rowOwner of [member.id, ...listPersonalShares(guild.id, member.id).map((s) => s.owner_id)]) {
    const settings = getPersonalRole(guild.id, rowOwner);
    if (!settings?.role_id) continue;
    const role = guild.roles.cache.get(settings.role_id);
    if (role && member.roles.cache.has(role.id)) held.push({ ownerId: rowOwner, role });
  }
  const match = held.find(({ role }) => role.name === name.trim());
  if (!match) {
    throw new BotError('NOT_FOUND',
      `You don't hold an FG role named "${name.trim()}". Held: ${held.map(({ role }) => role.name).join(', ') || 'none'}.`);
  }
  if (getFgMain(guild.id, member.id) === match.ownerId) {
    const text = `<@&${match.role.id}> is already your main FG role.`;
    return respond ? respond(text) : reply(interaction, client, text);
  }
  const payload = {
    embeds: [bleedEmbed(client, {
      title: 'Switch main FG role',
      summary: `Make <@&${match.role.id}> your main? Future messages and voice time count toward it. Points already earned stay with your old crew — points never move.`,
    })],
    components: [decisionButtons(`fg:main:${member.id}:${match.ownerId}:${Date.now()}`)],
    ephemeral: true, allowedMentions: { parse: [] },
  };
  if (respond) return respond(null, { payload });
  return interaction.reply(payload);
}

function expired(ts) {
  return !ts || Date.now() - Number(ts) > FG_SHARE_TIMEOUT_MS;
}

export async function handleFgComponent(interaction, client) {
  const parts = String(interaction.customId).split(':');
  const guild = interaction.guild;
  if (!guild || parts[0] !== 'fg') return;
  const kind = parts[1];

  if (kind === 'top') {
    const [, , userId, daysText] = parts;
    if (interaction.user.id !== userId) {
      return interaction.reply({
        embeds: [messageEmbed("This leaderboard isn't yours — run /fg top to get your own.")],
        ephemeral: true,
      });
    }
    const days = parsePageDays(daysText, 7);
    return interaction.update({
      embeds: [leaderboardEmbed(client, guild, days)],
      components: [pageButtons('fg:top', userId, days)],
      allowedMentions: { parse: [] },
    });
  }
  if (kind === 'me') {
    const [, , targetId, userId, daysText] = parts;
    if (interaction.user.id !== userId) {
      return interaction.reply({
        embeds: [messageEmbed("This card isn't yours — run /fg me to get your own.")],
        ephemeral: true,
      });
    }
    const target = await guild.members.fetch(targetId).catch(() => null);
    if (!target) throw new BotError('NOT_FOUND', 'That member is no longer here.');
    const days = parsePageDays(daysText, 1);
    return interaction.update({
      embeds: [meEmbed(client, guild, target, days)],
      components: [pageButtons(`fg:me:${targetId}`, userId, days)],
      allowedMentions: { parse: [] },
    });
  }
  if (kind === 'offer') {
    const [, , action, ownerId, recipientId, sharerId, ts] = parts;
    if (interaction.user.id !== recipientId) {
      return interaction.reply({
        embeds: [messageEmbed('This FG role offer is for the mentioned member.')],
        ephemeral: true,
      });
    }
    const recipient = interaction.member;
    if (expired(ts)) {
      return interaction.update({
        content: `<@${recipientId}>`,
        embeds: [messageEmbed('This FG role offer expired.')],
        components: [], allowedMentions: { users: [recipientId] },
      });
    }
    if (action === 'decline') {
      logEvent(client, guild, 'roles', {
        title: 'FG share declined', action: 'fg-share-decline', actor: recipient,
        summary: `${personLabel(recipient)} declined an FG role offer in **${guild.name}**.`,
      });
      return interaction.update({
        content: `<@${recipientId}>`,
        embeds: [messageEmbed('Offer declined. No role was added.')],
        components: [], allowedMentions: { users: [recipientId] },
      });
    }
    let accepted;
    try {
      accepted = await acceptShareOffer(guild, ownerId, recipient, sharerId);
    } catch (error) {
      if (error instanceof BotError) {
        return interaction.update({
          content: `<@${recipientId}>`,
          embeds: [messageEmbed(error.message)],
          components: [], allowedMentions: { users: [recipientId] },
        });
      }
      throw error;
    }
    const { role, owner, hadMain } = accepted;
    if (sharerId !== ownerId && owner) {
      const sharer = guild.members.cache.get(sharerId);
      await owner.send({
        ...bleedPayload(client, {
          summary: `${sharer?.displayName ?? 'Someone'} shared your FG role ${role.name} to ${recipient.displayName}.`,
        }),
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
    await interaction.update({
      content: `<@${recipientId}>`,
      embeds: [messageEmbed(`You now hold <@&${role.id}>.`)],
      components: [], allowedMentions: { users: [recipientId], roles: [] },
    });
    if (hadMain) {
      const current = getPersonalRole(guild.id, hadMain);
      await interaction.followUp({
        embeds: [bleedEmbed(client, {
          title: 'Main FG role',
          summary: `Main <@&${role.id}> instead of ${current?.role_id ? `<@&${current.role_id}>` : 'your current main'}? Future activity counts toward your main; points never move.`,
        })],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`fg:mainchoice:new:${recipientId}:${ownerId}:${Date.now()}`)
            .setLabel('Main the new role').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`fg:mainchoice:keep:${recipientId}:${ownerId}:${Date.now()}`)
            .setLabel('Keep current main').setStyle(ButtonStyle.Secondary),
        )],
        ephemeral: true, allowedMentions: { parse: [] },
      }).catch(() => {});
    }
    return undefined;
  }
  if (kind === 'mainchoice') {
    const [, , choice, userId, ownerId, ts] = parts;
    if (interaction.user.id !== userId || expired(ts)) {
      return interaction.reply({ embeds: [messageEmbed("This choice isn't yours or it expired.")], ephemeral: true });
    }
    if (choice === 'new') {
      const held = ownerId === userId
        ? getPersonalRole(guild.id, userId)?.role_id
        : listPersonalShares(guild.id, userId).some((row) => row.owner_id === ownerId);
      if (!held) {
        return interaction.reply({ embeds: [messageEmbed("You no longer hold that FG role.")], ephemeral: true });
      }
      setFgMain(guild.id, userId, ownerId);
    }
    return interaction.update({
      embeds: [messageEmbed(choice === 'new' ? 'Your main FG role was switched.' : 'Your main FG role stays as it was.')],
      components: [], allowedMentions: { parse: [] },
    });
  }
  if (kind === 'remove') {
    const [, , userId, ts, answer] = [parts[0], parts[1], parts[2], parts[3], parts[4]];
    // customId: fg:remove:<user>:<ts>:yes|no (decisionButtons appends)
    if (interaction.user.id !== userId) {
      return interaction.reply({ embeds: [messageEmbed("This confirmation isn't for you.")], ephemeral: true });
    }
    if (expired(ts)) {
      return interaction.update({
        embeds: [messageEmbed('FG role removal expired — your FG role was kept.')],
        components: [],
      });
    }
    if (answer === 'no') {
      return interaction.update({ embeds: [messageEmbed('Your FG role was kept.')], components: [] });
    }
    await deleteOwnPersonalRole(guild, interaction.member);
    return interaction.update({ embeds: [messageEmbed('Your FG role is gone.')], components: [] });
  }
  if (kind === 'main') {
    const [, , userId, ownerId, ts, answer] = parts;
    if (interaction.user.id !== userId) {
      return interaction.reply({ embeds: [messageEmbed("This confirmation isn't for you.")], ephemeral: true });
    }
    if (expired(ts) || answer === 'no') {
      return interaction.update({
        embeds: [messageEmbed('Your main FG role was kept.')], components: [],
      });
    }
    const stillHeld = ownerId === userId
      ? getPersonalRole(guild.id, userId)?.role_id
      : listPersonalShares(guild.id, userId).some((row) => row.owner_id === ownerId);
    if (!stillHeld) {
      return interaction.update({
        embeds: [messageEmbed("You no longer hold that FG role.")], components: [],
      });
    }
    setFgMain(guild.id, userId, ownerId);
    logEvent(client, guild, 'roles', {
      title: 'FG main switched', action: 'fg-main', actor: interaction.member,
      summary: `${personLabel(interaction.member)} switched their main FG role in **${guild.name}**.`,
    });
    return interaction.update({
      embeds: [messageEmbed('Your main FG role was switched. Future activity counts toward it.')],
      components: [],
    });
  }
  if (kind === 'authmove') {
    const [, , actorId, ownerId, targetId, ts, answer] = parts;
    if (interaction.user.id !== actorId) {
      return interaction.reply({ embeds: [messageEmbed("This confirmation isn't for you.")], ephemeral: true });
    }
    if (expired(ts) || answer === 'no') {
      return interaction.update({ embeds: [messageEmbed('Authorisation was left as it was.')], components: [] });
    }
    const target = await guild.members.fetch(targetId).catch(() => null);
    if (!target) throw new BotError('NOT_FOUND', 'That member is no longer here.');
    // Re-check on press: actor must still be able to auth for this role.
    const check = prepareAuthAdd(guild, interaction.member, target);
    if (check.ownerId !== ownerId
      || (!['needs-move', 'already-authed'].includes(check.decision.reason)
        && !check.decision.ok)) {
      throw new BotError('MISSING_PERMISSION', 'You can no longer authorise sharers for that FG role.');
    }
    applyAuthAdd(guild, interaction.member, target, ownerId, { move: true });
    return interaction.update({
      embeds: [messageEmbed(`${personLabel(target)} can now share that FG role.`)],
      components: [], allowedMentions: { parse: [] },
    });
  }
  return undefined;
}

export async function handleFgModal(interaction, client) {
  const parts = String(interaction.customId).split(':');
  if (parts[0] !== 'fg-modal' || parts[1] !== 'emotes') return;
  if (interaction.user.id !== parts[2]) {
    return interaction.reply({ embeds: [messageEmbed("This form isn't yours.")], ephemeral: true });
  }
  if (!isFgAdmin(interaction.guild, interaction.member)) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can set rank emotes.');
  }
  const parsed = parseRankEmotes(interaction.fields.getTextInputValue('emotes'));
  if (parsed.error) throw new BotError('BAD_INPUT', parsed.error);
  setFgSettings(interaction.guild.id, { board: { emotes: parsed.emotes, lastHash: null } });
  logEvent(client, interaction.guild, 'roles', {
    title: 'FG rank emotes set', action: 'fg-board-emotes', actor: interaction.member,
    summary: `${personLabel(interaction.member)} updated FG leaderboard rank emotes in **${interaction.guild.name}**.`,
  });
  await refreshFgBoard(client, interaction.guild, { force: true }).catch(() => {});
  return interaction.reply({
    embeds: [messageEmbed(parsed.emotes.length
      ? 'Custom rank emotes saved. They apply to /fg top and the board.'
      : 'Rank emotes reset to the defaults.')],
    ephemeral: true,
  });
}

export { parseOnOff, personalConfig, resolveMember };
