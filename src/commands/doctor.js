import { SlashCommandBuilder } from 'discord.js';
import { checkGate } from '../capabilities.js';
import { doctorEmbed, runDoctor } from '../doctor.js';
import { AuthorizationError, BotError } from '../errors.js';

export const data = new SlashCommandBuilder()
  .setName('doctor')
  .setDescription('Health check: permissions, hierarchy, audit log, storage, config');

// Whitelisted only (server owner, OWNER_ID, allowlist, trusted roles).
// Discord Manage Server / Administrator alone grants nothing.
export function isDoctorAdmin(interaction) {
  return checkGate(interaction, 'whitelisted') === null;
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  if (!isDoctorAdmin(interaction)) {
    throw new AuthorizationError(
      'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can run /doctor.');
  }
  await interaction.deferReply({ ephemeral: true });
  const checks = await runDoctor(client, interaction.guild);
  await interaction.editReply({ embeds: [doctorEmbed(client, interaction.guild, checks)] });
}
