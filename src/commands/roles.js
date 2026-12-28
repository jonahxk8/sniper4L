import { SlashCommandBuilder } from 'discord.js';
import { checkGate } from '../capabilities.js';
import { AuthorizationError, BotError } from '../errors.js';
import { bleedEmbed, personLabel } from '../bleed.js';
import {
  deletedRoleSettings, listDeletedRoles, restoreDeletedRole,
} from '../deletedRoles.js';

// Deleted-role cache commands. Whitelisted only (phase-4 gating):
// server owner, OWNER_ID, allowlist, trusted roles. Discord
// Administrator / Manage Server alone grants nothing.
export const data = new SlashCommandBuilder()
  .setName('roles')
  .setDescription('Deleted-role cache: list and restore deleted roles')
  .addSubcommand((s) => s.setName('deleted')
    .setDescription('List deleted roles saved in the cache')
    .addIntegerOption((o) => o.setName('page')
      .setDescription('Page number').setMinValue(1)))
  .addSubcommand((s) => s.setName('restore')
    .setDescription('Bring back a deleted role from the cache')
    .addStringOption((o) => o.setName('role')
      .setDescription('Cache ID or exact role name').setRequired(true)));

export const DELETED_PAGE_SIZE = 10;

export function deletedRolesEmbed(client, guild, page = 1) {
  const settings = deletedRoleSettings(guild.id);
  const entries = listDeletedRoles(guild.id, { includeRestored: true, limit: 1000 });
  const pages = Math.max(1, Math.ceil(entries.length / DELETED_PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const slice = entries.slice((current - 1) * DELETED_PAGE_SIZE,
    current * DELETED_PAGE_SIZE);
  const fields = slice.map((entry) => {
    const snap = entry.snapshot ?? {};
    const when = `<t:${Math.floor(entry.deleted_at / 1000)}:R>`;
    const status = entry.restored_at
      ? `Restored${entry.restored_by === 'guard' ? ' by guard' : ''} as <@&${entry.restored_role_id}>`
      : 'Restorable';
    const bits = [
      `Deleted ${when}${entry.deleted_by ? ` by <@${entry.deleted_by}>` : ''}`,
      `${snap.memberIds?.length ?? 0} member(s) saved`,
      ...(snap.fg ? [`FG role of <@${snap.fg.ownerId}>`] : []),
      ...(snap.mappings?.length ? [`was: ${snap.mappings.join(', ')}`] : []),
      status,
    ];
    return { name: `#${entry.id} — ${entry.name}`, value: bits.join(' · '), inline: false };
  });
  return bleedEmbed(client, {
    title: `Deleted roles (${current}/${pages})`,
    summary: entries.length
      ? `Cache keeps deleted roles for ${settings.retentionDays} days. Restore with /roles restore <id>.`
      : 'No deleted roles in the cache yet. Deleted roles are saved here automatically.',
    fields,
  });
}

function assertWhitelisted(interaction) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  if (checkGate(interaction, 'whitelisted') !== null) {
    throw new AuthorizationError(
      'Only the server owner, the configured bot owner, a staff admin, or a whitelisted member can use /roles.');
  }
}

export async function execute(interaction, client) {
  assertWhitelisted(interaction);
  const sub = interaction.options.getSubcommand();
  if (sub === 'deleted') {
    const page = interaction.options.getInteger('page') ?? 1;
    await interaction.reply({
      embeds: [deletedRolesEmbed(client, interaction.guild, page)],
      ephemeral: true,
    });
    return;
  }
  if (sub === 'restore') {
    await interaction.deferReply({ ephemeral: true });
    const query = interaction.options.getString('role', true);
    const result = await restoreDeletedRole(interaction.guild, query, {
      actor: interaction.member ?? interaction.user,
    });
    await interaction.editReply({
      embeds: [bleedEmbed(client, {
        title: 'Role restored',
        summary: `${personLabel(interaction.member ?? interaction.user)} brought back **${result.entry.name}** as <@&${result.role.id}> in **${interaction.guild.name}**. `
          + `${result.reassigned} member(s) reassigned`
          + `${result.relinked.length ? `; re-linked: ${result.relinked.join(', ')}` : ''}`
          + `${result.fgRelinked ? '; FG ownership/shares/auth re-linked' : ''}.`
          + (result.notes.length ? ` Notes: ${result.notes.join('; ')}.` : ''),
      })],
    });
  }
}
