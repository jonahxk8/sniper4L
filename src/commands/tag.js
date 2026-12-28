import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ModalBuilder,
  RoleSelectMenuBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
} from 'discord.js';
import {
  getTagConfig, getTagMember, listMilestoneGrants, tagAnnouncementChannelId, upsertTagConfig,
} from '../database.js';
import { bleedEmbed, personLabel, resolveMember } from '../bleed.js';
import { milestoneDue, streakDays, tierForMember, totalDays, windowTop } from '../streaks.js';
import { badgeName, parseBadgeHash, readPrimaryGuild, primaryGuildState } from '../guildTag.js';
import { checkManageGuild, canManageRole } from '../permissions.js';
import { BotError } from '../errors.js';
import { colors, makeEmbed, normalizeHex, parseEmbedColor } from '../ui.js';
import { reconcileGuild } from '../tagReconcile.js';
import { ownsTagPanel } from '../panel.js';
import { logEvent } from '../logs.js';
import { DEFAULT_RANK_BADGES, pageButtons, parsePageDays } from '../fgActivity.js';
import { LEADERBOARD_DIVIDER } from '../bleed.js';
import { messageEmbed } from '../ui.js';

export const data = new SlashCommandBuilder()
  .setName('tag')
  .setDescription('Configure and inspect Server Tag support')
  .addSubcommand((sub) => sub.setName('config').setDescription('Open the Server Tag config panel'))
  .addSubcommand((sub) => sub
    .setName('status')
    .setDescription('Show Server Tag status')
    .addUserOption((option) => option.setName('member').setDescription('Member to inspect'))
    .addStringOption((option) => option.setName('name')
      .setDescription('Or find them by username / display name')
      .setMaxLength(100)))
  .addSubcommand((sub) => sub.setName('leaderboard').setDescription('Top rep streaks in this server'))
  .addSubcommand((sub) => sub.setName('sync').setDescription('Reconcile Server Tag state now'));

function ownCustomId(guildId, userId, action) {
  return `tag:${guildId}:${userId}:${action}`;
}

function accentFromConfig(config) {
  return parseEmbedColor(config?.observed_primary, parseEmbedColor(config?.embed_color));
}

function panelEmbed(client, guild, config) {
  const role = config?.reward_role_id ? guild.roles.cache.get(config.reward_role_id) : null;
  const logChannel = config?.log_channel_id ? guild.channels.cache.get(config.log_channel_id) : null;
  const announcementId = tagAnnouncementChannelId(config);
  const announcementChannel = announcementId ? guild.channels.cache.get(announcementId) : null;
  return makeEmbed(client, {
    title: 'Server Tag config',
    description: 'Configure detection, rewards, and logging for this server.',
    accent: accentFromConfig(config),
    fields: [
      { name: 'System', value: config?.enabled ? 'On' : 'Off', inline: true },
      { name: 'Reward role', value: role ? `<@&${role.id}>` : 'Not set', inline: true },
      { name: 'Announcement channel', value: config?.announcement_channel_id && announcementChannel ? `<#${announcementChannel.id}>` : announcementChannel ? `Using log channel <#${announcementChannel.id}>` : 'Not set', inline: true },
      { name: 'Log channel', value: logChannel ? `<#${logChannel.id}>` : 'Not set', inline: true },
      { name: 'Adoption message', value: config?.adoption_message ? 'Configured' : 'Not set', inline: true },
      { name: 'Remove on drop', value: config?.remove_on_drop ? 'On' : 'Off', inline: true },
      { name: 'Adopt/drop logs', value: config?.log_adopt_drop ? 'On' : 'Off', inline: true },
      { name: 'Custom accent', value: config?.embed_color ?? 'Default', inline: true },
      { name: 'Server tag', value: config?.observed_tag ?? 'Unknown', inline: true },
      { name: 'Badge', value: badgeName(config?.observed_badge_type), inline: true },
      { name: 'Colors', value: `${config?.observed_primary ?? 'Unknown'} / ${config?.observed_secondary ?? 'Unknown'}`, inline: false },
    ],
    footer: `${guild.name} | Server Tag`,
  });
}

export function panelComponents(guildId, userId, config) {
  return [
    new ActionRowBuilder().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(ownCustomId(guildId, userId, 'role'))
        .setPlaceholder('Pick the reward role')
        .setMinValues(0)
        .setMaxValues(1),
    ),
    new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder()
        .setCustomId(ownCustomId(guildId, userId, 'announcement-channel'))
        .setPlaceholder('Pick the announcement channel')
        .setMinValues(0)
        .setMaxValues(1)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
    ),
    new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder()
        .setCustomId(ownCustomId(guildId, userId, 'log-channel'))
        .setPlaceholder('Pick the log channel')
        .setMinValues(0)
        .setMaxValues(1)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'toggle-system')).setLabel(config?.enabled ? 'Turn system off' : 'Turn system on').setStyle(config?.enabled ? ButtonStyle.Secondary : ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'toggle-drop')).setLabel(config?.remove_on_drop ? 'Keep role on drop' : 'Remove role on drop').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'toggle-log')).setLabel(config?.log_adopt_drop ? 'Turn logs off' : 'Turn logs on').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'message')).setLabel('Adoption message').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'embed-color')).setLabel('Embed accent').setStyle(ButtonStyle.Primary),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'back')).setLabel('Back').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(ownCustomId(guildId, userId, 'clear-config')).setLabel('Clear config').setStyle(ButtonStyle.Danger),
    ),
  ];
}

async function showConfig(interaction, client) {
  const config = getTagConfig(interaction.guildId) ?? upsertTagConfig(interaction.guildId, {});
  const components = panelComponents(interaction.guildId, interaction.user.id, config);
  await interaction.reply({
    embeds: [panelEmbed(client, interaction.guild, config)],
    components,
    ephemeral: true,
  });
  const message = await interaction.fetchReply();
  setTimeout(async () => {
    const disabled = components.map((row) => {
      const json = row.toJSON();
      return new ActionRowBuilder().addComponents(json.components.map((component) => {
        if (component.type === 2) return ButtonBuilder.from(component).setDisabled(true);
        if (component.type === 6) return RoleSelectMenuBuilder.from(component).setDisabled(true);
        if (component.type === 8) return ChannelSelectMenuBuilder.from(component).setDisabled(true);
        return component;
      }));
    });
    await message.edit({ components: disabled }).catch(() => {});
  }, 10 * 60 * 1000).unref();
}

async function showStatus(interaction, client) {
  const nameQuery = interaction.options.getString('name');
  const member = nameQuery
    ? await resolveMember(interaction.guild, nameQuery)
    : interaction.options.getMember('member') ?? interaction.member;
  if (!member) throw new BotError('NOT_FOUND', 'That member could not be found.');
  let fresh = member;
  if (interaction.guild?.members?.fetch) fresh = await interaction.guild.members.fetch({ user: member.id, force: true }).catch(() => member);
  const primary = readPrimaryGuild(fresh);
  const state = primaryGuildState(primary, interaction.guildId);
  const parsed = parseBadgeHash(primary.badge);
  const stored = getTagMember(interaction.guildId, member.id);
  const config = getTagConfig(interaction.guildId);
  let thumbnail = null;
  try {
    if (/^[A-Za-z0-9_-]{1,128}$/.test(primary.badge ?? '')
      && /^\d{17,20}$/.test(primary.identityGuildId ?? '')) {
      thumbnail = fresh.user.guildTagBadgeURL?.({ size: 128 });
    }
  } catch {}
  const tier = tierForMember(interaction.guildId, member.id);
  const grantedMilestones = listMilestoneGrants(interaction.guildId, member.id)
    .map((g) => g.milestone_days).sort((a, b) => a - b);
  const reachedMilestones = [...new Set([...milestoneDue(streakDays(stored)), ...grantedMilestones])]
    .sort((a, b) => a - b);
  const fields = [
    { name: 'Member', value: `${personLabel(fresh)}\n<@${member.id}>`, inline: true },
    { name: 'Wearing server tag', value: state === 'wearing' ? 'Yes' : state === 'removed' ? 'No' : state === 'other-guild' ? 'Wearing another server' : 'Unknown', inline: true },
    { name: 'Tag', value: primary.tag ?? 'Unknown', inline: true },
    { name: 'Badge', value: badgeName(parsed.badgeType), inline: true },
    { name: 'Current streak', value: `${streakDays(stored)}d`, inline: true },
    { name: 'Total wearing', value: `${totalDays(stored)}d`, inline: true },
    { name: 'Rep tier', value: `${tier.name}${tier.grandfathered ? ' (grandfathered)' : ''}`, inline: true },
    { name: 'Milestones', value: reachedMilestones.length ? reachedMilestones.map((d) => `${d}d`).join(' · ') : 'None yet (7d · 30d · 90d)', inline: true },
    { name: 'Primary', value: parsed.primary ?? 'Unknown', inline: true },
    { name: 'Secondary', value: parsed.secondary ?? 'Unknown', inline: true },
    { name: 'Tracked since', value: stored?.wearing_since ? new Date(stored.wearing_since).toISOString() : 'Unknown', inline: false },
  ];
  await interaction.reply({
    embeds: [bleedEmbed(client, {
      title: 'Server Tag status',
      summary: `${personLabel(fresh)} in **${interaction.guild.name}** — ${state === 'wearing' ? 'wearing the server tag' : state === 'other-guild' ? 'wearing another server tag' : state === 'removed' ? 'not wearing a server tag' : 'tag state unknown'}.`,
      accent: parsed.primary ? parseEmbedColor(parsed.primary) : accentFromConfig(config),
      fields,
      thumbnail,
      footer: 'Guild Tag status',
    })],
    allowedMentions: { parse: [] },
    ephemeral: true,
  });
}

export function tagLeaderboardEmbed(client, guild, days) {
  const nameFor = (userId) => {
    const cached = guild.members.cache.get(userId);
    return cached ? personLabel(cached) : `<@${userId}>`;
  };
  const rows = windowTop(guild.id, days, { limit: 10 });
  const lines = rows.map((row, index) => {
    const tier = tierForMember(guild.id, row.userId);
    return `${DEFAULT_RANK_BADGES[index]} ${nameFor(row.userId)} - **${row.windowDays}d** repping · ${row.streakDays}d streak · ${row.totalDays}d total · ${tier.name}`;
  });
  return bleedEmbed(client, {
    title: 'Rep Leaderboard',
    summary: lines.length ? `${LEADERBOARD_DIVIDER}\n${lines.join('\n')}` : 'No activity yet.',
    footerText: days === 1 ? 'Last 1 day' : `Last ${days} days`,
  });
}

async function showLeaderboard(interaction, client, days = 7) {
  await interaction.reply({
    allowedMentions: { parse: [] },
    embeds: [tagLeaderboardEmbed(client, interaction.guild, days)],
    components: [pageButtons('tag:lb', interaction.user.id, days)],
    ephemeral: true,
  });
}

export async function execute(interaction, client) {
  if (!interaction.guildId) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const sub = interaction.options.getSubcommand();
  const permissionError = checkManageGuild(interaction);
  if (permissionError && !['status', 'leaderboard'].includes(sub)) {
    throw new BotError('MISSING_PERMISSION', permissionError);
  }
  if (sub === 'config') return showConfig(interaction, client);
  if (sub === 'status') return showStatus(interaction, client);
  if (sub === 'leaderboard') return showLeaderboard(interaction, client);

  await interaction.deferReply({ ephemeral: true });
  const result = await reconcileGuild(client, interaction.guild);
  if (!result.cooldown && !result.locked) {
    logEvent(client, interaction.guild, 'tag', {
      title: 'Server Tag sync', action: 'tag-sync', actor: interaction.member ?? interaction.user,
      summary: `${personLabel(interaction.member ?? interaction.user)} synced Server Tags in **${interaction.guild.name}**: scanned ${result.scanned}, adopted ${result.adopted}, dropped ${result.dropped}.`,
      details: result,
    });
  }
  if (result.cooldown) throw new BotError('COOLDOWN', 'A sync was started for this guild less than 60 seconds ago.');
  if (result.locked) throw new BotError('IN_PROGRESS', 'A reconciliation is already in progress for this guild.');
  await interaction.editReply({
    embeds: [makeEmbed(client, {
      title: 'Server Tag sync complete',
      description: 'Reconciliation finished.',
      accent: colors.success,
      fields: [
        { name: 'Scanned', value: String(result.scanned), inline: true },
        { name: 'Adopted', value: String(result.adopted), inline: true },
        { name: 'Dropped', value: String(result.dropped), inline: true },
        { name: 'Roles granted', value: String(result.rolesGranted), inline: true },
        { name: 'Roles removed', value: String(result.rolesRemoved), inline: true },
        { name: 'Errors skipped', value: String(result.errorsSkipped), inline: true },
      ],
      footer: 'Guild Tag sync',
    })],
  });
}

export async function handleTagComponent(interaction, client) {
  const parts = interaction.customId.split(':');
  if (parts.length < 4) return;
  const [, guildId, ownerId, action] = parts;
  if (guildId === 'lb') {
    // tag:lb:<userId>:<days> — page buttons, invoker only.
    if (ownerId !== interaction.user.id) {
      await interaction.reply({
        embeds: [messageEmbed("This leaderboard isn't yours — run /tag leaderboard to get your own.")],
        ephemeral: true,
      });
      return;
    }
    const days = parsePageDays(action, 7);
    await interaction.update({
      embeds: [tagLeaderboardEmbed(client, interaction.guild, days)],
      components: [pageButtons('tag:lb', interaction.user.id, days)],
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (guildId !== interaction.guildId) return;
  if (ownerId !== interaction.user.id) {
    await interaction.reply({ embeds: [makeEmbed(client, { title: 'Panel not owned', description: 'Only the user who opened this panel can use it.' })], ephemeral: true });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ embeds: [makeEmbed(client, { title: 'Missing permission', description: 'Missing permission: Manage Server.', accent: colors.error })], ephemeral: true });
    return;
  }
  const config = getTagConfig(guildId) ?? upsertTagConfig(guildId, {});
  if (action === 'role') {
    const roleId = interaction.values[0] ?? null;
    if (roleId) {
      const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
      const check = canManageRole(interaction.guild, role);
      if (!check.ok) throw new BotError('ROLE_HIERARCHY', check.reason);
    }
    upsertTagConfig(guildId, { reward_role_id: roleId });
  } else if (action === 'announcement-channel') {
    upsertTagConfig(guildId, { announcement_channel_id: interaction.values[0] ?? null });
  } else if (action === 'log-channel' || action === 'channel') {
    upsertTagConfig(guildId, { log_channel_id: interaction.values[0] ?? null });
  } else if (action === 'toggle-system') {
    upsertTagConfig(guildId, { enabled: !config.enabled });
  } else if (action === 'toggle-drop') {
    upsertTagConfig(guildId, { remove_on_drop: !config.remove_on_drop });
  } else if (action === 'toggle-log') {
    upsertTagConfig(guildId, { log_adopt_drop: !config.log_adopt_drop });
  } else if (action === 'back') {
    await interaction.update({
      embeds: [makeEmbed(client, { title: 'Server Tag config closed', description: 'The panel remains available with /tag config.', accent: colors.info })],
      components: [],
    });
    return;
  } else if (action === 'clear-config') {
    await interaction.update({
      embeds: [makeEmbed(client, {
        title: 'Clear Server Tag config?',
        description: 'This turns off the system and clears the reward role, announcement and log channels, adoption message, toggles, and tracked tag observations.',
        accent: colors.warning,
      })],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(ownCustomId(guildId, ownerId, 'clear-confirm')).setLabel('Confirm').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(ownCustomId(guildId, ownerId, 'clear-cancel')).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(ownCustomId(guildId, ownerId, 'back')).setLabel('Back').setStyle(ButtonStyle.Secondary),
      )],
    });
    return;
  } else if (action === 'clear-confirm') {
    upsertTagConfig(guildId, {
      enabled: 0,
      reward_role_id: null,
      log_channel_id: null,
      announcement_channel_id: null,
      adoption_message: null,
      remove_on_drop: 1,
      log_adopt_drop: 1,
      embed_color: null,
      observed_tag: null,
      observed_badge_hash: null,
      observed_badge_type: null,
      observed_primary: null,
      observed_secondary: null,
    });
  } else if (action === 'clear-cancel') {
    await interaction.update({
      embeds: [panelEmbed(client, interaction.guild, config)],
      components: panelComponents(guildId, ownerId, config),
    });
    return;
  } else if (action === 'message') {
    const modal = new ModalBuilder().setCustomId(`tag-modal:${guildId}:${interaction.user.id}:message`).setTitle('Adoption message');
    const input = new TextInputBuilder().setCustomId('message').setLabel('Message').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(2000).setValue(config.adoption_message ?? 'We appreciate you wearing {tag}, {user.mention}!');
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  } else if (action === 'embed-color') {
    const modal = new ModalBuilder().setCustomId(`tag-modal:${guildId}:${interaction.user.id}:embed-color`).setTitle('Embed accent');
    const input = new TextInputBuilder()
      .setCustomId('color')
      .setLabel('#RRGGBB')
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(7)
      .setValue(config.embed_color ?? '');
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await interaction.showModal(modal);
    return;
  } else {
    return;
  }
  const updated = getTagConfig(guildId);
  await interaction.update({
    embeds: [panelEmbed(client, interaction.guild, updated)],
    components: panelComponents(guildId, ownerId, updated),
  });
}

export async function handleTagModal(interaction, client) {
  const parts = interaction.customId.split(':');
  const [, guildId, ownerId, action] = parts;
  if (guildId !== interaction.guildId || ownerId !== interaction.user.id) return;
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ embeds: [makeEmbed(client, { title: 'Missing permission', description: 'Missing permission: Manage Server.', accent: colors.error })], ephemeral: true });
    return;
  }
  if (action === 'embed-color') {
    const raw = interaction.fields.getTextInputValue('color').trim();
    if (raw && !normalizeHex(raw)) {
      await interaction.reply({ embeds: [makeEmbed(client, { title: 'Invalid color', description: 'Use #RRGGBB or leave the field empty.', accent: colors.error })], ephemeral: true });
      return;
    }
    upsertTagConfig(guildId, { embed_color: raw ? normalizeHex(raw) : null });
  } else {
    const message = interaction.fields.getTextInputValue('message').replace(/[\r\n]+/g, ' ').trim();
    upsertTagConfig(guildId, { adoption_message: message || null });
  }
  const updated = getTagConfig(guildId);
  await interaction.update({
    embeds: [panelEmbed(client, interaction.guild, updated)],
    components: panelComponents(guildId, ownerId, updated),
  });
}
