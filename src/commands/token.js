import { SlashCommandBuilder } from 'discord.js';
import { config, setToken, clearToken } from '../store.js';

export const data = new SlashCommandBuilder()
  .setName('token')
  .setDescription('Manage the personal token used for tag and vanity calls')
  .addSubcommand((s) => s.setName('set').setDescription('Store and validate a user token')
    .addStringOption((o) => o.setName('value').setDescription('Token from the web client').setRequired(true)))
  .addSubcommand((s) => s.setName('check').setDescription('Validate the stored token'))
  .addSubcommand((s) => s.setName('clear').setDescription('Forget the stored token'));

export async function execute(interaction, client) {
  const sub = interaction.options.getSubcommand();
  await interaction.deferReply({ ephemeral: true });

  if (sub === 'set') {
    const value = interaction.options.getString('value', true).trim().replace(/^Bot\s+/i, '');
    if (value.length < 20) return interaction.editReply('That does not look like a token.');
    const previous = config.token;
    setToken(value);
    try {
      const me = await client.userRest.me();
      await interaction.editReply(`Stored. Authenticated as **${me.username}** (\`${me.id}\`).`);
      if (config.autoEnabled && config.guildId) client.restartAuto();
    } catch (e) {
      if (previous) setToken(previous); else clearToken();
      await interaction.editReply(`Token rejected: ${e.message}`);
    }
    return;
  }

  if (sub === 'check') {
    if (!config.token) return interaction.editReply('No token stored.');
    try {
      const me = await client.userRest.me();
      await interaction.editReply(`Valid. Authenticated as **${me.username}** (\`${me.id}\`).`);
    } catch (e) {
      await interaction.editReply(`Token is dead: ${e.message}`);
    }
    return;
  }

  clearToken();
  client.restartAuto();
  await interaction.editReply('Token cleared.');
}
