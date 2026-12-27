import { SlashCommandBuilder } from 'discord.js';
import { startSniper, stopSniper, sniperInfo } from '../sniper.js';

export const data = new SlashCommandBuilder()
  .setName('vanity')
  .setDescription('Vanity URL sniper')
  .addSubcommand((s) => s.setName('start').setDescription('Watch a code and claim it the moment it frees up')
    .addStringOption((o) => o.setName('code').setDescription('The vanity code').setRequired(true))
    .addIntegerOption((o) => o.setName('interval').setDescription('Poll interval in seconds (default 3)').setMinValue(1).setMaxValue(60)))
  .addSubcommand((s) => s.setName('stop').setDescription('Stop the sniper'))
  .addSubcommand((s) => s.setName('status').setDescription('Show sniper status'));

export async function execute(interaction, client) {
  const sub = interaction.options.getSubcommand();
  await interaction.deferReply({ ephemeral: true });

  if (sub === 'start') {
    if (!interaction.guild) return interaction.editReply('Guild only.');
    const code = interaction.options.getString('code', true).trim();
    if (!/^[a-zA-Z0-9-_]{2,32}$/.test(code)) return interaction.editReply('Invalid vanity code.');
    if (!interaction.guild.features.includes('VANITY_URL')) {
      return interaction.editReply('This server has no vanity slot yet, so the claim will fail.');
    }
    const interval = interaction.options.getInteger('interval') ?? 3;
    startSniper(client, { guildId: interaction.guildId, code, channelId: interaction.channelId, intervalMs: interval * 1000 });
    return interaction.editReply(`Sniping \`${code}\` every ~${interval}s. I'll post here when it lands.`);
  }

  if (sub === 'stop') {
    return interaction.editReply(stopSniper(interaction.guildId) ? 'Stopped.' : 'Nothing running.');
  }

  const info = sniperInfo(interaction.guildId);
  if (!info) return interaction.editReply('Nothing running.');
  const secs = Math.round((Date.now() - info.startedAt) / 1000);
  return interaction.editReply(`Watching \`${info.code}\` — ${info.attempts} checks over ${secs}s. Last error: ${info.lastError ?? 'none'}`);
}
