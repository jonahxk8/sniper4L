import { PermissionFlagsBits } from 'discord.js';

export function checkManageGuild(interaction) {
  if (!interaction.guild) return 'This command is guild-only.';
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return 'Missing permission: Manage Server.';
  }
  return null;
}

export function canManageRole(guild, role) {
  if (!role) return { ok: false, reason: 'Role not found.' };
  if (role.managed) return { ok: false, reason: 'Managed/integration roles cannot be changed.' };
  if (role.id === guild.id) return { ok: false, reason: '@everyone cannot be used as a reward role.' };
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return { ok: false, reason: 'Missing permission: Manage Roles.' };
  }
  if (role.position >= me.roles.highest.position) {
    return { ok: false, reason: `Role hierarchy: ${role.name} is above or equal to the bot's highest role.` };
  }
  return { ok: true };
}
