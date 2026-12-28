import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { getPersonalRole, listPersonalShares, upsertPersonalRoleConfig } from '../database.js';
import { BotError } from '../errors.js';
import { personalEmbed, shareEmbed } from '../prefixCommands.js';
import {
  assertEligible, claimSharedRole, closeShare, deleteOwnPersonalRole, editPersonalRole,
  ensurePersonalRole, openShare, personalConfig, resetPersonalRole, unclaimSharedRole,
} from '../personalRoles.js';
import { checkManageGuild } from '../permissions.js';
import { colors, makeEmbed } from '../ui.js';

const bool = (name, description) => (o) => o.setName(name).setDescription(description);
export const data = new SlashCommandBuilder()
  .setName('rr')
  .setDescription('Your personal rep role (also works as ,rr)')
  .addSubcommand((s) => s.setName('view').setDescription('View your personal rep role'))
  .addSubcommand((s) => s.setName('create').setDescription('Create your personal rep role')
    .addStringOption((o) => o.setName('name').setDescription('Role name').setMaxLength(100)))
  .addSubcommand((s) => s.setName('name').setDescription('Rename your role')
    .addStringOption((o) => o.setName('name').setDescription('Role name').setRequired(true).setMaxLength(100)))
  .addSubcommand((s) => s.setName('color').setDescription('Set your role color')
    .addStringOption((o) => o.setName('color').setDescription('#RRGGBB or clear').setRequired(true).setMaxLength(7)))
  .addSubcommand((s) => s.setName('hoist').setDescription('Show your role separately in the member list')
    .addBooleanOption(bool('enabled', 'Hoist on or off')))
  .addSubcommand((s) => s.setName('mentionable').setDescription('Allow mentioning your role')
    .addBooleanOption(bool('enabled', 'Mentionable on or off')))
  .addSubcommand((s) => s.setName('icon').setDescription('Set a role icon (emoji or image URL, or clear)')
    .addStringOption((o) => o.setName('icon').setDescription('Unicode emoji, https image URL, or clear').setRequired(true).setMaxLength(500)))
  .addSubcommand((s) => s.setName('share').setDescription('Share your role with claim buttons'))
  .addSubcommand((s) => s.setName('unshare').setDescription('Stop sharing, or remove one holder')
    .addUserOption((o) => o.setName('user').setDescription('Holder to remove (blank = everyone)')))
  .addSubcommand((s) => s.setName('shares').setDescription('List who has your shared role'))
  .addSubcommand((s) => s.setName('reset').setDescription('Reset your role to defaults'))
  .addSubcommand((s) => s.setName('delete').setDescription('Delete your personal role'))
  .addSubcommand((s) => s.setName('config').setDescription('Admin: personal rep role settings')
    .addBooleanOption(bool('enabled', 'Enable personal rep roles'))
    .addRoleOption((o) => o.setName('anchor_role').setDescription('Personal roles sit just below this role'))
    .addBooleanOption(bool('allow_hoist', 'Allow hoisted personal roles'))
    .addBooleanOption(bool('allow_mentionable', 'Allow mentionable personal roles'))
    .addBooleanOption(bool('allow_icon', 'Allow personal role icons'))
    .addIntegerOption((o) => o.setName('max_shares').setDescription('Max people one role can be shared with (0-100)').setMinValue(0).setMaxValue(100)));

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const sub = interaction.options.getSubcommand();
  const guild = interaction.guild;
  const member = interaction.member;

  if (sub === 'config') {
    const error = checkManageGuild(interaction);
    if (error) throw new BotError('MISSING_PERMISSION', error);
    const patch = {};
    for (const [option, column] of [
      ['enabled', 'enabled'], ['allow_hoist', 'allow_hoist'],
      ['allow_mentionable', 'allow_mentionable'], ['allow_icon', 'allow_icon'],
    ]) {
      const value = interaction.options.getBoolean(option);
      if (value !== null) patch[column] = value;
    }
    const anchor = interaction.options.getRole('anchor_role');
    if (anchor) patch.anchor_role_id = anchor.id;
    const maxShares = interaction.options.getInteger('max_shares');
    if (maxShares !== null) patch.max_shares = maxShares;
    const config = Object.keys(patch).length
      ? upsertPersonalRoleConfig(guild.id, patch) : personalConfig(guild.id);
    return interaction.reply({ ephemeral: true, embeds: [makeEmbed(client, {
      title: 'Personal rep roles',
      description: 'Tag wearers create their own role with ,rr create or /rr create.',
      accent: colors.info,
      fields: [
        { name: 'Enabled', value: config.enabled ? 'On' : 'Off', inline: true },
        { name: 'Anchor role', value: config.anchor_role_id ? `<@&${config.anchor_role_id}>` : 'Below bot role', inline: true },
        { name: 'Max shares', value: String(config.max_shares), inline: true },
        { name: 'Hoist allowed', value: config.allow_hoist ? 'Yes' : 'No', inline: true },
        { name: 'Mentionable allowed', value: config.allow_mentionable ? 'Yes' : 'No', inline: true },
        { name: 'Icons allowed', value: config.allow_icon ? 'Yes' : 'No', inline: true },
      ],
      footer: guild.name,
    })] });
  }

  if (sub === 'view') {
    const settings = getPersonalRole(guild.id, member.id);
    const role = settings?.role_id ? await guild.roles.fetch(settings.role_id).catch(() => null) : null;
    return interaction.reply({ ephemeral: true, embeds: [personalEmbed(client, guild, member, settings, role)] });
  }
  if (sub === 'shares') {
    const shares = listPersonalShares(guild.id, member.id);
    return interaction.reply({ ephemeral: true, embeds: [makeEmbed(client, {
      title: 'Who has your shared role',
      description: shares.length ? shares.map((s) => `<@${s.user_id}>`).join('\n') : 'Nobody yet. Run /rr share to post a claim button.',
      accent: colors.info, footer: guild.name,
    })] });
  }

  await interaction.deferReply({ ephemeral: sub !== 'share' });
  if (sub === 'share') {
    const { role, shares } = await openShare(guild, member);
    await interaction.editReply(shareEmbed(client, guild, member, role, shares));
    return;
  }
  let role = null;
  if (sub === 'create') {
    const fresh = await assertEligible(guild, member);
    const name = interaction.options.getString('name');
    ({ role } = name
      ? await editPersonalRole(guild, fresh, { name })
      : await ensurePersonalRole(guild, fresh));
  } else if (sub === 'name') {
    ({ role } = await editPersonalRole(guild, member, { name: interaction.options.getString('name', true) }));
  } else if (sub === 'color') {
    const raw = interaction.options.getString('color', true);
    ({ role } = await editPersonalRole(guild, member, { color: raw.toLowerCase() === 'clear' ? null : raw }));
  } else if (sub === 'hoist' || sub === 'mentionable') {
    ({ role } = await editPersonalRole(guild, member, { [sub]: interaction.options.getBoolean('enabled') ? 1 : 0 }));
  } else if (sub === 'icon') {
    const raw = interaction.options.getString('icon', true).trim();
    const patch = raw.toLowerCase() === 'clear'
      ? { icon_url: null, unicode_emoji: null }
      : /^https:\/\//i.test(raw) ? { icon_url: raw, unicode_emoji: null }
        : { unicode_emoji: raw, icon_url: null };
    ({ role } = await editPersonalRole(guild, member, patch));
  } else if (sub === 'unshare') {
    const target = interaction.options.getUser('user');
    await closeShare(guild, member, target?.id ?? null);
    return interaction.editReply({ embeds: [makeEmbed(client, {
      title: 'Sharing updated',
      description: target ? `Removed <@${target.id}> from your shared role.` : 'Your role is no longer shared; holders had it removed.',
      accent: colors.success, footer: guild.name,
    })] });
  } else if (sub === 'reset') {
    ({ role } = await resetPersonalRole(guild, member));
  } else if (sub === 'delete') {
    await deleteOwnPersonalRole(guild, member);
    return interaction.editReply({ embeds: [makeEmbed(client, {
      title: 'Personal role deleted', description: 'Your personal rep role and its shares were removed.',
      accent: colors.warning, footer: guild.name,
    })] });
  }
  return interaction.editReply({
    embeds: [personalEmbed(client, guild, member, getPersonalRole(guild.id, member.id), role)],
  });
}

export async function handleShareButton(interaction, client) {
  const [, guildId, ownerId, action] = interaction.customId.split(':');
  if (guildId !== interaction.guildId || !['claim', 'remove'].includes(action)) return;
  if (!interaction.guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new BotError('MISSING_PERMISSION', 'The bot needs Manage Roles to assign shared roles.');
  }
  await interaction.deferReply({ ephemeral: true });
  if (action === 'claim') {
    const role = await claimSharedRole(interaction.guild, ownerId, interaction.member);
    await interaction.editReply({ embeds: [makeEmbed(client, {
      title: 'Role claimed', description: `You now have <@&${role.id}>.`, accent: colors.success, footer: interaction.guild.name,
    })] });
  } else {
    await unclaimSharedRole(interaction.guild, ownerId, interaction.member);
    await interaction.editReply({ embeds: [makeEmbed(client, {
      title: 'Role removed', description: 'The shared role was removed from you.', accent: colors.info, footer: interaction.guild.name,
    })] });
  }
}
