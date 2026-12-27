import { SlashCommandBuilder } from 'discord.js';
import { config, setToken, clearToken } from '../store.js';
import { colors, makeEmbed } from '../ui.js';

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
    if (value.length < 20) {
      return interaction.editReply({ embeds: [makeEmbed(client, { title: 'Invalid token', description: 'The supplied value is too short to be a token.', accent: colors.error })] });
    }
    const previous = config.token;
    setToken(value);
    try {
      const me = await client.userRest.me();
      await interaction.editReply({ embeds: [makeEmbed(client, {
        title: 'Token stored',
        description: `Authenticated as **${me.username}**.`,
        accent: colors.success,
        fields: [{ name: 'User ID', value: me.id, inline: true }],
      })] });
    } catch (e) {
      if (previous) setToken(previous); else clearToken();
      await interaction.editReply({ embeds: [makeEmbed(client, { title: 'Token rejected', description: 'Discord did not accept the stored token.', accent: colors.error })] });
    }
    return;
  }

  if (sub === 'check') {
    if (!config.token) return interaction.editReply({ embeds: [makeEmbed(client, { title: 'No token stored', description: 'Run /token set to add one.', accent: colors.warning })] });
    try {
      const me = await client.userRest.me();
      await interaction.editReply({ embeds: [makeEmbed(client, { title: 'Token valid', description: `Authenticated as **${me.username}**.`, accent: colors.success, fields: [{ name: 'User ID', value: me.id, inline: true }] })] });
    } catch (e) {
      await interaction.editReply({ embeds: [makeEmbed(client, { title: 'Token is dead', description: 'Discord rejected the stored token.', accent: colors.error })] });
    }
    return;
  }

  clearToken();
  await interaction.editReply({ embeds: [makeEmbed(client, { title: 'Token cleared', description: 'The stored user token was removed.', accent: colors.success })] });
}
