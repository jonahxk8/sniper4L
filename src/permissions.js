import { PermissionFlagsBits } from 'discord.js';
import { checkGate } from './capabilities.js';

// User gates are whitelist-based (phase 4): server owner + OWNER_ID +
// guard allowlist users + trusted roles. Discord Manage Server /
// Administrator alone grants nothing. See src/capabilities.js.
// The bot's own permission checks (canManageRole below, and the
// guild.members.me checks in commands) are unchanged.
export function checkWhitelisted(interaction) {
  return checkGate(interaction, 'whitelisted');
}

export function checkOwner(interaction) {
  return checkGate(interaction, 'owner');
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
