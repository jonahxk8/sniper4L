import { ChannelType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { getRepConfig, upsertRepConfig } from '../database.js';
import { AuthorizationError, BotError } from '../errors.js';
import { checkWhitelisted } from '../permissions.js';
import { colors, makeEmbed, normalizeHex } from '../ui.js';
import { disableVanityRewards, ensureRepRole, reconcileCachedVanityPresences } from '../repRewards.js';
import { refreshVoiceAwards, syncVoiceSessions } from '../voiceAwards.js';

export const data = new SlashCommandBuilder()
  .setName('rep')
  .setDescription('Configure Server Tag and voice activity rewards')
  .addSubcommand((sub) => sub.setName('setup').setDescription('Create the Vanity VC, Rep, and Top 10 roles'))
  .addSubcommand((sub) => sub.setName('config').setDescription('Update reward and abuse-guard settings')
    .addBooleanOption((option) => option.setName('rep_role').setDescription('Grant the Rep role to Server Tag wearers'))
    .addBooleanOption((option) => option.setName('vanity_vc').setDescription('Grant VC moderation permissions for the matching vanity status'))
    .addStringOption((option) => option.setName('vanity_code').setDescription('Vanity code matched in Custom Status, such as example').setMaxLength(32))
    .addChannelOption((option) => option.setName('vanity_channel').setDescription('Channel for separate vanity-rep thanks messages').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addStringOption((option) => option.setName('vanity_message').setDescription('Thanks message; supports {user.mention}, {user.name}, {server}, {tag}').setMaxLength(1000))
    .addBooleanOption((option) => option.setName('daily_top10').setDescription('Award the prior Pacific day Top 10'))
    .addBooleanOption((option) => option.setName('weekly_top10').setDescription('Award the prior Monday-Sunday Top 10'))
    .addBooleanOption((option) => option.setName('abuse_guard').setDescription('Enable Top 10 voice-moderation abuse protection'))
    .addIntegerOption((option) => option.setName('threshold').setDescription('Audited voice actions before removal (default 5)').setMinValue(1).setMaxValue(100))
    .addIntegerOption((option) => option.setName('window_minutes').setDescription('Rolling abuse window in minutes (default 10)').setMinValue(1).setMaxValue(1440)))
  .addSubcommandGroup((group) => group
    .setName('role')
    .setDescription('Customize reward role appearance')
    .addSubcommand((sub) => sub.setName('rep').setDescription('Customize the Server Tag Rep role')
      .addStringOption((option) => option.setName('name').setDescription('Role name').setMaxLength(100))
      .addStringOption((option) => option.setName('color').setDescription('Hex color such as #AABBCC').setMaxLength(7))
      .addBooleanOption((option) => option.setName('hoist').setDescription('Show separately in the member list'))
      .addBooleanOption((option) => option.setName('mentionable').setDescription('Allow users to mention this role')))
    .addSubcommand((sub) => sub.setName('vanity-vc').setDescription('Customize the vanity VC reward role')
      .addStringOption((option) => option.setName('name').setDescription('Role name').setMaxLength(100))
      .addStringOption((option) => option.setName('color').setDescription('Hex color such as #AABBCC').setMaxLength(7))
      .addBooleanOption((option) => option.setName('hoist').setDescription('Show separately in the member list'))
      .addBooleanOption((option) => option.setName('mentionable').setDescription('Allow users to mention this role')))
    .addSubcommand((sub) => sub.setName('top10').setDescription('Customize the Top 10 VC role')
      .addStringOption((option) => option.setName('name').setDescription('Role name').setMaxLength(100))
      .addStringOption((option) => option.setName('color').setDescription('Hex color such as #AABBCC').setMaxLength(7))
      .addBooleanOption((option) => option.setName('hoist').setDescription('Show separately in the member list'))
      .addBooleanOption((option) => option.setName('mentionable').setDescription('Allow users to mention this role'))))
  .addSubcommand((sub) => sub.setName('status').setDescription('Show Rep and voice reward settings'))
  .addSubcommand((sub) => sub.setName('refresh').setDescription('Refresh the latest completed Top 10 periods'));

function assertGuildPermissions(interaction, requirement = 'none') {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command can only be used in a server.');
  const error = checkWhitelisted(interaction);
  if (error) throw new AuthorizationError(error);
  if (requirement !== 'none') {
    const me = interaction.guild.members.me;
    if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
      throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Roles to create or edit reward roles.');
    }
    if (requirement === 'setup' || requirement === 'top10-role') {
      if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
        throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Channels to configure Top 10 VC access.');
      }
    }
    const additional = requirement === 'setup' ? [
      [PermissionFlagsBits.ViewAuditLog, 'View Audit Log'],
      [PermissionFlagsBits.MuteMembers, 'Mute Members'],
      [PermissionFlagsBits.DeafenMembers, 'Deafen Members'],
      [PermissionFlagsBits.MoveMembers, 'Move Members'],
    ] : [];
    for (const [permission, label] of additional) {
      if (!me.permissions.has(permission)) {
        throw new BotError('MISSING_PERMISSION', `The bot needs ${label} to set up Top 10 VC rewards.`);
      }
    }
  }
}

function roleEmbed(client, guild, config) {
  const vanity = config.vanity_vc_role_id ? guild.roles.cache.get(config.vanity_vc_role_id) : null;
  const rep = config.rep_role_id ? guild.roles.cache.get(config.rep_role_id) : null;
  const top10 = config.top10_role_id ? guild.roles.cache.get(config.top10_role_id) : null;
  return makeEmbed(client, {
    title: 'Rep rewards',
    description: 'Server Tag Rep and voice activity rewards are configured separately for each server.',
    accent: colors.info,
    fields: [
      { name: 'Rep role', value: rep ? `<@&${rep.id}> (${config.rep_role_enabled ? 'On' : 'Off'})` : 'Not created', inline: true },
      { name: 'Vanity VC reward', value: vanity ? `<@&${vanity.id}> (${config.vanity_vc_enabled ? 'On' : 'Off'})` : 'Not created', inline: true },
      { name: 'Vanity code', value: config.vanity_code ?? 'Not set', inline: true },
      { name: 'Vanity thank-you channel', value: config.vanity_announcement_channel_id ? `<#${config.vanity_announcement_channel_id}>` : 'Server Tag announcement channel or DM', inline: true },
      { name: 'Daily Top 10', value: config.top10_daily_enabled ? 'On' : 'Off', inline: true },
      { name: 'Weekly Top 10', value: config.top10_weekly_enabled ? 'On' : 'Off', inline: true },
      { name: 'Top 10 VC role', value: top10 ? `<@&${top10.id}>` : 'Not created', inline: true },
      { name: 'Voice permissions', value: 'Top 10 role can join voice channels and moderate mute/deafen/move actions.', inline: false },
      { name: 'Abuse guard', value: `${config.abuse_guard_enabled ? 'On' : 'Off'}; ${config.abuse_threshold} actions per ${config.abuse_window_minutes} minutes`, inline: true },
      { name: 'Ranking window', value: 'Connected minutes; bots and AFK channels are excluded. Daily and weekly periods use Pacific time.', inline: false },
    ],
    footer: guild.name,
  });
}

export async function execute(interaction, client) {
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();
  const requirement = sub === 'setup' ? 'setup'
    : group === 'role' && sub === 'top10' ? 'top10-role'
      : group === 'role' && sub === 'vanity-vc' ? 'top10-role'
        : group === 'role' ? 'role' : 'none';
  assertGuildPermissions(interaction, requirement);

  if (sub === 'setup') {
    await interaction.deferReply({ ephemeral: true });
    await interaction.guild.channels.fetch();
    const config = getRepConfig(interaction.guildId) ?? upsertRepConfig(interaction.guildId, {});
    await ensureRepRole(interaction.guild, 'vanity_vc', config);
    const vanityConfig = getRepConfig(interaction.guildId);
    await ensureRepRole(interaction.guild, 'rep', vanityConfig);
    const current = getRepConfig(interaction.guildId);
    await ensureRepRole(interaction.guild, 'top10', current);
    await interaction.editReply({ embeds: [roleEmbed(client, interaction.guild, getRepConfig(interaction.guildId))] });
    return;
  }

  if (sub === 'config') {
    const current = getRepConfig(interaction.guildId) ?? upsertRepConfig(interaction.guildId, {});
    const patch = {};
    for (const [option, column] of [
      ['rep_role', 'rep_role_enabled'],
      ['vanity_vc', 'vanity_vc_enabled'],
      ['daily_top10', 'top10_daily_enabled'],
      ['weekly_top10', 'top10_weekly_enabled'],
      ['abuse_guard', 'abuse_guard_enabled'],
    ]) {
      const value = interaction.options.getBoolean(option);
      if (value !== null) patch[column] = value;
    }
    const threshold = interaction.options.getInteger('threshold');
    const windowMinutes = interaction.options.getInteger('window_minutes');
    if (threshold !== null) patch.abuse_threshold = threshold;
    if (windowMinutes !== null) patch.abuse_window_minutes = windowMinutes;
    const vanityCode = interaction.options.getString('vanity_code');
    const vanityChannel = interaction.options.getChannel('vanity_channel');
    const vanityMessage = interaction.options.getString('vanity_message');
    if (vanityCode !== null) {
      const code = vanityCode.trim().replace(/^\/+/, '').toLowerCase();
      if (!/^[a-z0-9_-]{2,32}$/.test(code)) throw new BotError('BAD_INPUT', 'Use a vanity code of 2-32 letters, digits, hyphens, or underscores.');
      patch.vanity_code = code;
    }
    if (vanityChannel) patch.vanity_announcement_channel_id = vanityChannel.id;
    if (vanityMessage !== null) patch.vanity_message = vanityMessage.trim();
    if (!Object.keys(patch).length) throw new BotError('BAD_INPUT', 'Choose at least one setting to update.');
    if (patch.rep_role_enabled && !current.rep_role_id) {
      throw new BotError('BAD_INPUT', 'Run /rep setup before enabling the Server Tag Rep role.');
    }
    const vanityEnabled = patch.vanity_vc_enabled ?? Boolean(current.vanity_vc_enabled);
    const vanityCodeValue = patch.vanity_code ?? current.vanity_code;
    if (vanityEnabled && (!current.vanity_vc_role_id || !vanityCodeValue)) {
      throw new BotError('BAD_INPUT', 'Run /rep setup and set vanity_code before enabling the vanity VC reward.');
    }
    const dailyEnabled = patch.top10_daily_enabled ?? Boolean(current.top10_daily_enabled);
    const weeklyEnabled = patch.top10_weekly_enabled ?? Boolean(current.top10_weekly_enabled);
    const top10Changed = patch.top10_daily_enabled !== undefined || patch.top10_weekly_enabled !== undefined;
    if ((dailyEnabled || weeklyEnabled) && !current.top10_role_id) {
      throw new BotError('BAD_INPUT', 'Run /rep setup before enabling Top 10 awards.');
    }
    if (top10Changed) {
      const botMember = interaction.guild.members.me;
      const required = [[PermissionFlagsBits.ManageRoles, 'Manage Roles']];
      if (dailyEnabled || weeklyEnabled) required.push([PermissionFlagsBits.ManageChannels, 'Manage Channels']);
      for (const [permission, label] of required) {
        if (!botMember?.permissions.has(permission)) {
          throw new BotError('MISSING_PERMISSION', `The bot needs ${label} to manage Top 10 awards.`);
        }
      }
    }
    if (patch.abuse_guard_enabled) {
      const botMember = interaction.guild.members.me;
      for (const [permission, label] of [
        [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
        [PermissionFlagsBits.ViewAuditLog, 'View Audit Log'],
        [PermissionFlagsBits.MuteMembers, 'Mute Members'],
        [PermissionFlagsBits.DeafenMembers, 'Deafen Members'],
        [PermissionFlagsBits.MoveMembers, 'Move Members'],
      ]) {
        if (!botMember?.permissions.has(permission)) {
          throw new BotError('MISSING_PERMISSION', `The bot needs ${label} for the voice abuse guard.`);
        }
      }
    }
    if (patch.vanity_vc_enabled !== undefined || patch.vanity_code !== undefined) {
      const botMember = interaction.guild.members.me;
      for (const [permission, label] of [
        [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
        [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
      ]) {
        if (!botMember?.permissions.has(permission)) {
          throw new BotError('MISSING_PERMISSION', `The bot needs ${label} to manage the vanity VC reward.`);
        }
      }
    }
    await interaction.deferReply({ ephemeral: true });
    upsertRepConfig(interaction.guildId, patch);
    if (patch.top10_daily_enabled !== undefined || patch.top10_weekly_enabled !== undefined) {
      await syncVoiceSessions(interaction.guild);
      await refreshVoiceAwards(interaction.guild);
    }
    if (patch.vanity_vc_enabled !== undefined || patch.vanity_code !== undefined) {
      if (patch.vanity_vc_enabled === false) await disableVanityRewards(interaction.guild);
      else await reconcileCachedVanityPresences(client, interaction.guild);
    }
    return interaction.editReply({
      embeds: [roleEmbed(client, interaction.guild, getRepConfig(interaction.guildId))],
    });
  }

  if (group === 'role') {
    const kind = sub === 'rep' ? 'rep' : sub === 'vanity-vc' ? 'vanity_vc' : 'top10';
    const prefix = kind === 'rep' ? 'rep_role' : kind === 'vanity_vc' ? 'vanity_vc_role' : 'top10_role';
    const patch = {};
    const name = interaction.options.getString('name');
    const rawColor = interaction.options.getString('color');
    const hoist = interaction.options.getBoolean('hoist');
    const mentionable = interaction.options.getBoolean('mentionable');
    if (name !== null) {
      const normalizedName = name.trim();
      if (!normalizedName) throw new BotError('BAD_INPUT', 'Role name cannot be empty.');
      patch[`${prefix}_name`] = normalizedName;
    }
    if (rawColor !== null) {
      const color = normalizeHex(rawColor);
      if (!color) throw new BotError('BAD_INPUT', 'Use a valid #RRGGBB color.');
      patch[`${prefix}_color`] = color;
    }
    if (hoist !== null) patch[`${prefix}_hoist`] = hoist;
    if (mentionable !== null) patch[`${prefix}_mentionable`] = mentionable;
    if (!Object.keys(patch).length) throw new BotError('BAD_INPUT', 'Choose at least one role property to update.');
    await interaction.deferReply({ ephemeral: true });
    await interaction.guild.channels.fetch();
    const updated = upsertRepConfig(interaction.guildId, patch);
    const role = await ensureRepRole(interaction.guild, kind, updated);
    await interaction.editReply({
      embeds: [makeEmbed(client, {
        title: 'Reward role updated',
        description: `${role} appearance and settings were saved.`,
        accent: colors.success,
        fields: [
          { name: 'Name', value: role.name, inline: true },
          { name: 'Color', value: role.hexColor, inline: true },
          { name: 'Shown separately', value: role.hoist ? 'Yes' : 'No', inline: true },
          { name: 'Mentionable', value: role.mentionable ? 'Yes' : 'No', inline: true },
        ],
        footer: interaction.guild.name,
      })],
    });
    return;
  }

  if (sub === 'refresh') {
    await interaction.deferReply({ ephemeral: true });
    await syncVoiceSessions(interaction.guild);
    await refreshVoiceAwards(interaction.guild);
    return interaction.editReply({ embeds: [roleEmbed(client, interaction.guild, getRepConfig(interaction.guildId) ?? upsertRepConfig(interaction.guildId, {}))] });
  }

  const config = getRepConfig(interaction.guildId) ?? upsertRepConfig(interaction.guildId, {});
  return interaction.reply({ embeds: [roleEmbed(client, interaction.guild, config)], ephemeral: true });
}
