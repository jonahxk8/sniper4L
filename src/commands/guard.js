import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { getGuardConfig, upsertGuardConfig } from '../database.js';
import { BotError } from '../errors.js';
import { checkManageGuild } from '../permissions.js';
import { colors, makeEmbed } from '../ui.js';
import {
  addGuardAllowlistUser,
  guardConfigStatus,
  initializeGuard,
  removeGuardAllowlistUser,
} from '../vanityGuard.js';

const OWNER_ID = process.env.OWNER_ID;

export const data = new SlashCommandBuilder()
  .setName('guard')
  .setDescription('Back up and protect selected server settings')
  .addSubcommand((sub) => sub.setName('setup').setDescription('Save a baseline and enable Vanity Guard'))
  .addSubcommand((sub) => sub.setName('disable').setDescription('Disable automatic restoration'))
  .addSubcommand((sub) => sub.setName('status').setDescription('Show protection status and allowlisted users'))
  .addSubcommandGroup((group) => group
    .setName('whitelist')
    .setDescription('Manage users allowed to edit guarded settings')
    .addSubcommand((sub) => sub.setName('add').setDescription('Allow a user to edit guarded settings')
      .addUserOption((option) => option.setName('user').setDescription('User to allow').setRequired(true)))
    .addSubcommand((sub) => sub.setName('remove').setDescription('Remove a user from the allowlist')
      .addUserOption((option) => option.setName('user').setDescription('User to remove').setRequired(true)))
    .addSubcommand((sub) => sub.setName('list').setDescription('Show allowed users')));

function assertGuardPermissions(interaction, requireSetup = false) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command can only be used in a server.');
  const permissionError = checkManageGuild(interaction);
  if (permissionError) throw new BotError('MISSING_PERMISSION', permissionError);
  const me = interaction.guild.members.me;
  for (const [permission, label] of [
    [PermissionFlagsBits.ViewAuditLog, 'View Audit Log'],
    [PermissionFlagsBits.ManageGuild, 'Manage Server'],
    [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
    [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
    [PermissionFlagsBits.ManageGuildExpressions, 'Manage Expressions'],
    [PermissionFlagsBits.ManageWebhooks, 'Manage Webhooks'],
  ]) {
    if (requireSetup && !me?.permissions.has(permission)) {
      throw new BotError('MISSING_PERMISSION', `The bot needs ${label} for Vanity Guard.`);
    }
  }
}

export async function execute(interaction, client) {
  assertGuardPermissions(interaction, interaction.options.getSubcommand(false) === 'setup');
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  if (group === 'whitelist') {
    if (interaction.user.id !== OWNER_ID) {
      throw new BotError('MISSING_PERMISSION', 'Only the configured bot owner can manage this server’s Guard allowlist.');
    }
    const config = guardConfigStatus(guildId);
    if (!config) throw new BotError('BAD_INPUT', 'Run /guard setup before editing the allowlist.');
    if (sub === 'list') {
      const users = config.allowlist.length
        ? config.allowlist.map((id) => `<@${id}>`).join('\n')
        : 'No additional users are allowed.';
      return interaction.reply({
        embeds: [makeEmbed(client, {
          title: 'Vanity Guard allowlist',
          description: `The server owner and configured bot owner are always allowed.\n${users}`,
          accent: colors.info,
          footer: interaction.guild.name,
        })],
        ephemeral: true,
      });
    }
    const user = interaction.options.getUser('user', true);
    if (user.bot) throw new BotError('BAD_INPUT', 'Bots cannot be added to the allowlist.');
    if (sub === 'add' && !config.allowlist.includes(user.id) && config.allowlist.length >= 50) {
      throw new BotError('BAD_INPUT', 'The per-server allowlist is full (maximum 50 users).');
    }
    if (sub === 'add') addGuardAllowlistUser(guildId, user.id);
    else removeGuardAllowlistUser(guildId, user.id);
    return interaction.reply({
      embeds: [makeEmbed(client, {
        title: sub === 'add' ? 'User allowed' : 'User removed',
        description: sub === 'add'
          ? `${user} can now edit guarded settings in this server.`
          : `${user} is no longer allowlisted in this server.`,
        accent: colors.success,
        footer: interaction.guild.name,
      })],
      ephemeral: true,
    });
  }

  if (sub === 'setup') {
    if (interaction.user.id !== OWNER_ID) {
      throw new BotError('MISSING_PERMISSION', 'Only the configured bot owner can set up Vanity Guard.');
    }
    await interaction.deferReply({ ephemeral: true });
    const config = await initializeGuard(interaction.guild);
    return interaction.editReply({
      embeds: [makeEmbed(client, {
        title: 'Vanity Guard enabled',
        description: 'Server settings (name, icon, vanity, description, banner/splash, AFK/system channels, verification), channels/categories + overwrites, roles, emojis, stickers, and webhooks are saved as the baseline. Only the server owner, the configured bot owner, and allowlisted users may change them; everyone else\'s changes are reverted, including changes whose actor cannot be verified in audit logs after retries. The bot never reverts its own actions.',
        accent: colors.success,
        fields: [
          { name: 'Saved channels/categories', value: String(config.channel_snapshot.channels.length), inline: true },
          { name: 'Allowlisted users', value: String(config.allowlist.length), inline: true },
          { name: 'Owner notifications', value: 'Direct message', inline: true },
        ],
        footer: interaction.guild.name,
      })],
    });
  }

  if (sub === 'disable') {
    if (interaction.user.id !== OWNER_ID) {
      throw new BotError('MISSING_PERMISSION', 'Only the configured bot owner can disable Vanity Guard.');
    }
    if (!getGuardConfig(guildId)) throw new BotError('BAD_INPUT', 'Vanity Guard has not been set up in this server.');
    upsertGuardConfig(guildId, { enabled: false });
    return interaction.reply({
      embeds: [makeEmbed(client, {
        title: 'Vanity Guard disabled',
        description: 'Saved settings remain available. Automatic restoration is off.',
        accent: colors.warning,
        footer: interaction.guild.name,
      })],
      ephemeral: true,
    });
  }

  const config = getGuardConfig(guildId);
  if (!config) {
    throw new BotError('NOT_FOUND', 'Vanity Guard is not configured. Run /guard setup to create a server-specific backup.');
  }
  return interaction.reply({
    embeds: [makeEmbed(client, {
      title: 'Vanity Guard status',
      description: config.enabled ? 'Automatic restoration is enabled.' : 'Automatic restoration is disabled.',
      accent: config.enabled ? colors.success : colors.warning,
      fields: [
        { name: 'Server name', value: config.server_name ?? 'Not saved', inline: true },
        { name: 'Vanity URL', value: config.vanity_code ? `discord.gg/${config.vanity_code}` : 'None saved', inline: true },
        { name: 'Channels/categories', value: String(config.channel_snapshot.channels.length), inline: true },
        { name: 'Allowlisted users', value: String(config.allowlist.length), inline: true },
        { name: 'Limits', value: 'Deleted message history, original IDs, managed/integration roles, and webhook tokens cannot be restored; those are reported to the owner. Unverified changes are reverted automatically.', inline: false },
      ],
      footer: interaction.guild.name,
    })],
    ephemeral: true,
  });
}
