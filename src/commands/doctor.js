import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { doctorEmbed, runDoctor } from '../doctor.js';
import { BotError } from '../errors.js';

export const data = new SlashCommandBuilder()
  .setName('doctor')
  .setDescription('Health check: permissions, hierarchy, audit log, storage, config');

export function isDoctorAdmin(interaction) {
  if (!interaction.guild) return false;
  return interaction.user.id === process.env.OWNER_ID
    || interaction.user.id === interaction.guild.ownerId
    || Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  if (!isDoctorAdmin(interaction)) {
    throw new BotError('MISSING_PERMISSION',
      'Only admins (Manage Server), the server owner, or the configured bot owner can run /doctor.');
  }
  await interaction.deferReply({ ephemeral: true });
  const checks = await runDoctor(client, interaction.guild);
  await interaction.editReply({ embeds: [doctorEmbed(client, interaction.guild, checks)] });
}
