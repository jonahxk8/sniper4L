import { SlashCommandBuilder } from 'discord.js';
import { bleedEmbed } from '../bleed.js';
import { assertGate } from '../capabilities.js';
import { BotError } from '../errors.js';
import { toggleProtectedRole } from '../protectedRoles.js';

// /protect @role toggles protected-role guarding for one role
// (phase 12, from jonahxk8/guard). The prefix form is ,guard @role —
// Greed owns ,protect, so the prefix name differs (see README).
// Gate: whitelisted (server owner, OWNER_ID, staff admins, allowlist,
// trusted roles). Discord Administrator alone grants nothing;
// unauthorized use is silently ignored.
export const data = new SlashCommandBuilder()
  .setName('protect')
  .setDescription('Protect a role, or stop protecting it')
  .addRoleOption((option) => option
    .setName('role')
    .setDescription('Role to protect (only whitelisted members may assign it)')
    .setRequired(true));

export function protectResultText(guild, { protected: isProtected, role, warning }) {
  const base = isProtected
    ? `<@&${role.id}> is now protected. Only the server owner, staff admins, whitelisted members, and trusted bots may assign it; anyone else's grant is removed and logged.`
    : `<@&${role.id}> is no longer protected. Anyone with Manage Roles can assign it again.`;
  return warning ? `${base}\n${warning}` : base;
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  assertGate(interaction, 'whitelisted');
  const roleOption = interaction.options.getRole('role', true);
  const role = interaction.guild.roles.cache.get(roleOption.id) ?? roleOption;
  const result = toggleProtectedRole(
    interaction.guild, role, interaction.member ?? interaction.user,
  );
  await interaction.reply({
    embeds: [bleedEmbed(client, {
      title: result.protected ? 'Role protected' : 'Role unprotected',
      summary: protectResultText(interaction.guild, result),
    })],
    ephemeral: true,
    allowedMentions: { parse: [] },
  });
}
