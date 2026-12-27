import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { startSniper, stopSniper, sniperInfo } from '../sniper.js';
import { BotError } from '../errors.js';
import { colors, makeEmbed } from '../ui.js';
import { checkManageGuild } from '../permissions.js';
import { config } from '../store.js';

export const data = new SlashCommandBuilder()
  .setName('vanity')
  .setDescription('Vanity URL watch')
  .addSubcommand((s) => s.setName('start').setDescription('Watch a code with conservative polling')
    .addStringOption((o) => o.setName('code').setDescription('The vanity code').setRequired(true))
    .addIntegerOption((o) => o.setName('interval').setDescription('Poll interval in seconds (default 60, min 60)').setMinValue(60).setMaxValue(3600)))
  .addSubcommand((s) => s.setName('stop').setDescription('Stop the vanity watch'))
  .addSubcommand((s) => s.setName('status').setDescription('Show vanity watch status'));

export async function execute(interaction, client) {
  const sub = interaction.options.getSubcommand();
  const permissionError = checkManageGuild(interaction);
  if (permissionError) throw new BotError('MISSING_PERMISSION', permissionError);
  await interaction.deferReply({ ephemeral: true });

  if (sub === 'start') {
    if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
    const code = interaction.options.getString('code', true).trim();
    if (!/^[a-zA-Z0-9-_]{2,32}$/.test(code)) throw new BotError('BAD_INPUT', 'Use a vanity code of 2-32 letters, digits, hyphen, or underscore.');
    if (!interaction.guild.features.includes('VANITY_URL')) {
      throw new BotError('VANITY_UNAVAILABLE', 'This server does not have a vanity URL slot.');
    }
    if (!interaction.guild.members.me.permissions.has(PermissionFlagsBits.ManageGuild)) {
      throw new BotError('MISSING_PERMISSION', 'Missing permission: Manage Server.');
    }
    if (!config.token) throw new BotError('NO_TOKEN', 'No user token is configured. Run /token set first.');
    const interval = interaction.options.getInteger('interval') ?? 60;
    startSniper(client, { guildId: interaction.guildId, code, channelId: interaction.channelId, intervalMs: interval * 1000 });
    return interaction.editReply({
      embeds: [makeEmbed(client, {
        title: 'Vanity watch started',
        description: `Watching \`${code}\` with conservative polling. A rate limit or failed update stops the watch; it will not retry a vanity update.`,
        accent: colors.success,
        fields: [
          { name: 'Poll interval', value: `${interval}s`, inline: true },
          { name: 'Result channel', value: `<#${interaction.channelId}>`, inline: true },
        ],
        footer: 'Vanity watch',
      })],
    });
  }

  if (sub === 'stop') {
    const stopped = stopSniper(interaction.guildId);
    return interaction.editReply({
      embeds: [makeEmbed(client, {
        title: stopped ? 'Vanity watch stopped' : 'Nothing running',
        description: stopped ? 'The active watch was cancelled.' : 'No vanity watch is active for this server.',
        accent: stopped ? colors.warning : colors.info,
      })],
    });
  }

  const info = sniperInfo(interaction.guildId);
  if (!info) {
    return interaction.editReply({ embeds: [makeEmbed(client, { title: 'Vanity watch idle', description: 'No vanity watch is active.', accent: colors.info })] });
  }
  const secs = Math.round((Date.now() - info.startedAt) / 1000);
  return interaction.editReply({
    embeds: [makeEmbed(client, {
      title: 'Vanity watch status',
      description: `Watching \`${info.code}\`.`,
      accent: colors.info,
      fields: [
        { name: 'Checks', value: String(info.attempts), inline: true },
        { name: 'Elapsed', value: `${secs}s`, inline: true },
        { name: 'Poll interval', value: `${Math.round(info.intervalMs / 1000)}s`, inline: true },
        { name: 'Last error', value: info.lastError ?? 'None', inline: false },
      ],
      footer: 'Vanity watch',
    })],
  });
}
