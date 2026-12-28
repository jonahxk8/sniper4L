import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { bleedEmbed, labelForId, personLabel, resolveMember } from '../bleed.js';
import { getGuardConfig, upsertGuardConfig } from '../database.js';
import { BotError } from '../errors.js';
import { assertGate } from '../capabilities.js';
import { logEvent } from '../logs.js';
import {
  GUARD_MODULES, GUARD_SUBTOGGLES,
  addGuardAllowlistUser,
  addGuardTrustedBot,
  endPanic,
  guardConfigStatus,
  guardSettings,
  initializeGuard,
  isGuardModuleEnabled,
  isPanicActive,
  panicLockdown,
  removeGuardAllowlistUser,
  removeGuardTrustedBot,
  setGuardSettings,
} from '../vanityGuard.js';
import { protectedGuardStatus } from '../protectedRoles.js';

export const data = new SlashCommandBuilder()
  .setName('guard')
  .setDescription('Back up and protect selected server settings')
  .addSubcommand((sub) => sub.setName('setup').setDescription('Save a baseline and enable Guard'))
  .addSubcommand((sub) => sub.setName('disable').setDescription('Disable automatic restoration'))
  .addSubcommand((sub) => sub.setName('status').setDescription('Show protection status, modules, and allowed users/bots'))
  .addSubcommand((sub) => sub.setName('dry-run')
    .setDescription('Report what Guard would revert, without changing anything')
    .addStringOption((option) => option.setName('state').setDescription('Turn dry-run on or off')
      .setRequired(true)
      .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })))
  .addSubcommand((sub) => sub.setName('panic')
    .setDescription('Panic lockdown: suspend allowlist/trusted bots and restore the baseline now')
    .addIntegerOption((option) => option.setName('minutes')
      .setDescription('How long panic lasts (default 60, max 1440)')
      .setMinValue(1).setMaxValue(1440).setRequired(false)))
  .addSubcommand((sub) => sub.setName('panic-off').setDescription('End panic lockdown early'))
  .addSubcommandGroup((group) => group
    .setName('whitelist')
    .setDescription('Manage people allowed to edit guarded settings')
    .addSubcommand((sub) => sub.setName('add').setDescription('Allow a person to edit guarded settings')
      .addStringOption((option) => option.setName('user')
        .setDescription('@mention, username, display name, or user ID').setRequired(true)))
    .addSubcommand((sub) => sub.setName('remove').setDescription('Remove a person from the allowlist')
      .addStringOption((option) => option.setName('user')
        .setDescription('@mention, username, display name, or user ID').setRequired(true)))
    .addSubcommand((sub) => sub.setName('list').setDescription('Show allowed people')))
  .addSubcommandGroup((group) => group
    .setName('trusted')
    .setDescription('Manage bots/apps allowed to edit guarded settings')
    .addSubcommand((sub) => sub.setName('add').setDescription('Trust a bot/app (e.g. a ticket bot)')
      .addStringOption((option) => option.setName('user')
        .setDescription('@mention, username, display name, or user ID of the bot/app').setRequired(true)))
    .addSubcommand((sub) => sub.setName('remove').setDescription('Remove a bot/app from trusted bots')
      .addStringOption((option) => option.setName('user')
        .setDescription('@mention, username, display name, or user ID of the bot/app').setRequired(true)))
    .addSubcommand((sub) => sub.setName('list').setDescription('Show trusted bots/apps')));

// Gates: /guard status is whitelisted (server owner, OWNER_ID, staff
// admins, allowlist, trusted roles); every other guard command is
// owner-gate (server owner, OWNER_ID, or staff admin — phase 12).
// Manage Server / Discord Administrator alone grants nothing.
// Unauthorized use is silently ignored (AuthorizationError).
function assertGuardPermissions(interaction, requireSetup = false) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command can only be used in a server.');
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand(false);
  assertGate(interaction, !group && sub === 'status' ? 'whitelisted' : 'owner');
  const me = interaction.guild.members.me;
  for (const [permission, label] of [
    [PermissionFlagsBits.ViewAuditLog, 'View Audit Log'],
    [PermissionFlagsBits.ManageGuild, 'Manage Server'],
    [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
    [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
    [PermissionFlagsBits.ManageGuildExpressions, 'Manage Expressions'],
    [PermissionFlagsBits.ManageWebhooks, 'Manage Webhooks'],
  ]) {
    if (requireSetup && !me?.permissions.has(permission)) {
      throw new BotError('MISSING_PERMISSION', `The bot needs ${label} for Guard.`);
    }
  }
}

function requireGuardSetup(guildId) {
  const config = guardConfigStatus(guildId);
  if (!config) throw new BotError('BAD_INPUT', 'Run /guard setup first, so Guard has a baseline to protect.');
  return config;
}

// Names, not raw IDs: "Display (@username) — <@id>", capped for embed fields.
async function nameList(client, guild, ids, emptyText) {
  if (!ids.length) return emptyText;
  const shown = ids.slice(0, 20);
  const lines = [];
  for (const id of shown) {
    lines.push(`${await labelForId(client, guild, id)} — <@${id}>`);
  }
  if (ids.length > shown.length) lines.push(`…and ${ids.length - shown.length} more`);
  return lines.join('\n').slice(0, 1024);
}

function modulesField(guildId) {
  const settings = guardSettings(guildId);
  return GUARD_MODULES.map((m) => {
    const subs = GUARD_SUBTOGGLES[m.value];
    const subText = subs
      ? ` (${subs.map((sub) => `${sub.label}: ${settings.sub[m.value]?.[sub.value] !== false ? 'on' : 'off'}`).join(', ')})`
      : '';
    return `${m.label}: **${isGuardModuleEnabled(guildId, m.value) ? 'On' : 'Off'}**${subText}`;
  }).join('\n').slice(0, 1024);
}

function exemptionsField(guild) {
  const settings = guardSettings(guild.id);
  const channels = (ids) => ids.length
    ? ids.map((id) => guild.channels.cache.has(id) ? `<#${id}>` : id).join(' ') : 'None';
  const roles = (ids) => ids.length
    ? ids.map((id) => guild.roles.cache.has(id) ? `<@&${id}>` : id).join(' ') : 'None';
  return [
    `Preset: **${settings.preset}**`,
    `Ignored channels: ${channels(settings.ignoredChannels)}`,
    `Ignored categories: ${channels(settings.ignoredCategories)}`,
    `Ignored roles: ${roles(settings.ignoredRoles)}`,
    `Trusted roles: ${roles(settings.trustedRoles)}`,
    `Staff admin roles: ${roles(settings.staffAdminRoles)}`,
    `Log unguarded actions: ${settings.logUnguarded ? 'On (DB only)' : 'Off'}`,
  ].join('\n').slice(0, 1024);
}

function panicText(guildId) {
  const settings = guardSettings(guildId);
  return isPanicActive(guildId)
    ? `Active until <t:${Math.floor(settings.panicUntil / 1000)}:F> — allowlist, trusted bots/roles, staff admins, and dry-run are suspended; only the server owner, the configured bot owner, and this bot pass. End it with \`/guard panic-off\`.`
    : 'Off';
}

function dryRunText(guildId) {
  const settings = guardSettings(guildId);
  if (!settings.dryRun) return 'Off — Guard reverts unauthorized changes.';
  return isPanicActive(guildId)
    ? 'On, but suspended while panic lockdown is active.'
    : 'On — Guard reports what it would revert and changes nothing.';
}

export async function execute(interaction, client) {
  assertGuardPermissions(interaction, interaction.options.getSubcommand(false) === 'setup');
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;
  const guild = interaction.guild;
  const reply = (embed) => interaction.reply({ embeds: [embed], ephemeral: true });
  const editReply = (embed) => interaction.editReply({ embeds: [embed] });

  if (group === 'whitelist' || group === 'trusted') {
    const isTrusted = group === 'trusted';
    const config = requireGuardSetup(guildId);
    await interaction.deferReply({ ephemeral: true });

    if (sub === 'list') {
      const ids = isTrusted ? guardSettings(guildId).trustedBots : config.allowlist;
      return editReply(bleedEmbed(client, {
        title: isTrusted ? 'Guard trusted bots' : 'Guard allowlist',
        summary: isTrusted
          ? `These bots/apps may change guarded settings in **${guild.name}** and their changes update the baseline. The server owner and configured bot owner are always allowed.`
          : `These people may change guarded settings in **${guild.name}**. The server owner and configured bot owner are always allowed. Bots/apps belong in \`/guard trusted\` instead.`,
        fields: [{
          name: isTrusted ? 'Trusted bots/apps' : 'Allowlisted people',
          value: await nameList(client, guild, ids,
            isTrusted ? 'No bots/apps are trusted yet.' : 'No additional people are allowed.'),
          inline: false,
        }],
        footer: guild.name,
      }));
    }

    const query = interaction.options.getString('user', true);
    const member = await resolveMember(guild, query, { allowBots: isTrusted });
    const isBot = Boolean(member.user?.bot);
    if (isTrusted && !isBot) {
      throw new BotError('BAD_INPUT',
        `${personLabel(member)} is not a bot/app. Use \`/guard whitelist add user:${query}\` for people.`);
    }
    const current = isTrusted ? guardSettings(guildId).trustedBots : config.allowlist;
    if (sub === 'add' && !current.includes(member.id) && current.length >= 50) {
      throw new BotError('BAD_INPUT',
        `The per-server ${isTrusted ? 'trusted bots list' : 'allowlist'} is full (maximum 50).`);
    }
    if (isTrusted) {
      if (sub === 'add') addGuardTrustedBot(guildId, member.id);
      else removeGuardTrustedBot(guildId, member.id);
    } else if (sub === 'add') addGuardAllowlistUser(guildId, member.id);
    else removeGuardAllowlistUser(guildId, member.id);
    logEvent(client, guild, 'guard', {
      title: isTrusted ? 'Trusted bots changed' : 'Allowlist changed',
      action: `${isTrusted ? 'trusted' : 'allowlist'}-${sub}`,
      actor: interaction.member ?? interaction.user, target: member,
      summary: `${personLabel(interaction.member ?? interaction.user)} ${sub === 'add' ? 'added' : 'removed'} ${personLabel(member)} ${sub === 'add' ? 'to' : 'from'} the ${isTrusted ? 'trusted bots list' : 'allowlist'} in **${guild.name}**.`,
    });

    return editReply(bleedEmbed(client, {
      title: sub === 'add'
        ? (isTrusted ? 'Bot trusted' : 'User allowed')
        : (isTrusted ? 'Bot untrusted' : 'User removed'),
      summary: sub === 'add'
        ? `${personLabel(member)} can now change guarded settings in **${guild.name}**${isTrusted ? ', including creating channels (for example ticket channels), and those changes update the baseline' : ''}.`
        : `${personLabel(member)} is no longer ${isTrusted ? 'a trusted bot' : 'allowlisted'} in **${guild.name}**; their guarded changes will be reverted.`,
      footer: guild.name,
    }));
  }

  if (sub === 'setup') {
    await interaction.deferReply({ ephemeral: true });
    const config = await initializeGuard(guild);
    const settings = guardSettings(guildId);
    return editReply(bleedEmbed(client, {
      title: 'Guard enabled',
      summary: `Guard is protecting **${guild.name}**. Server settings (name, icon, vanity, description, banner/splash, AFK/system channels, verification), channels/categories and overwrites, roles, emojis, stickers, and webhooks are saved as the baseline. Only the server owner, the configured bot owner, allowlisted people (\`/guard whitelist add\`), and trusted bots/apps (\`/guard trusted add\`) may change them; everyone else is reverted, including changes whose actor cannot be verified in audit logs after retries. The bot never reverts its own actions.`,
      fields: [
        { name: 'Saved channels/categories', value: String(config.channel_snapshot.channels.length), inline: true },
        { name: 'Allowlisted people', value: String(config.allowlist.length), inline: true },
        { name: 'Trusted bots/apps', value: String(settings.trustedBots.length), inline: true },
        { name: 'Modules', value: modulesField(guildId), inline: false },
        { name: 'Dry run', value: dryRunText(guildId), inline: false },
        { name: 'Panic lockdown', value: panicText(guildId), inline: false },
        { name: 'Owner notifications', value: 'Aggregated bleed DM + guard log channel', inline: false },
      ],
      footer: guild.name,
    }));
  }

  if (sub === 'disable') {
    if (!getGuardConfig(guildId)) throw new BotError('BAD_INPUT', 'Guard has not been set up in this server.');
    const wasPanic = isPanicActive(guildId);
    upsertGuardConfig(guildId, { enabled: false });
    if (wasPanic) setGuardSettings(guildId, { panicUntil: null });
    return reply(bleedEmbed(client, {
      title: 'Guard disabled',
      alert: true,
      summary: `Automatic restoration is off in **${guild.name}**. Saved settings, the allowlist, trusted bots, and module toggles are kept.${wasPanic ? ' The active panic lock was cleared.' : ''} Run \`/guard setup\` to turn Guard back on.`,
      footer: guild.name,
    }));
  }

  if (sub === 'dry-run') {
    requireGuardSetup(guildId);
    const on = interaction.options.getString('state', true) === 'on';
    setGuardSettings(guildId, { dryRun: on });
    return reply(bleedEmbed(client, {
      title: on ? 'Guard dry-run on' : 'Guard dry-run off',
      alert: on,
      summary: on
        ? `Dry-run is on in **${guild.name}**: Guard will DM/log "Dry run — would have reverted …" for unauthorized changes, but will not revert anything or update the baseline. Allowlisted people and trusted bots still update the baseline as normal.${isPanicActive(guildId) ? ' Panic lockdown is active, so dry-run stays suspended until panic ends.' : ''} Turn it off with \`/guard dry-run state:off\`.`
        : `Dry-run is off in **${guild.name}**: Guard is enforcing again and will revert unauthorized changes.`,
      footer: guild.name,
    }));
  }

  if (sub === 'panic') {
    requireGuardSetup(guildId);
    await interaction.deferReply({ ephemeral: true });
    const minutes = interaction.options.getInteger('minutes') ?? 60;
    const result = await panicLockdown(client, guild, { minutes, actorId: interaction.user.id });
    return editReply(bleedEmbed(client, {
      title: 'Guard Panic Lockdown',
      alert: true,
      summary: `Panic lockdown is active in **${guild.name}** until <t:${Math.floor(result.panicUntil / 1000)}:F>. Only the server owner, the configured bot owner, and this bot may change guarded settings — the allowlist, trusted bots/roles, and dry-run are suspended, and unverified changes are reverted. The saved baseline was restored now. End it early with \`/guard panic-off\`; it also expires on its own.`,
      fields: [
        { name: 'Restored', value: String(result.restored), inline: true },
        { name: 'Skipped (already matching/off)', value: String(result.skipped), inline: true },
        { name: 'Failed', value: String(result.failed), inline: true },
        {
          name: 'Outside the baseline (left in place)',
          value: `${result.extraChannels} channel(s), ${result.extraRoles} role(s)`,
          inline: false,
        },
        ...(result.modulesSkipped.length
          ? [{ name: 'Modules off (skipped)', value: result.modulesSkipped.join(', '), inline: false }]
          : []),
        ...(result.failures.length
          ? [{ name: 'Restore failures', value: result.failures.join('\n').slice(0, 1024), inline: false }]
          : []),
      ],
      footer: guild.name,
    }));
  }

  if (sub === 'panic-off') {
    requireGuardSetup(guildId);
    const result = await endPanic(client, guild, { actorId: interaction.user.id });
    return reply(bleedEmbed(client, {
      title: 'Guard Panic Ended',
      summary: result.wasActive
        ? `Panic lockdown has ended in **${guild.name}**. The allowlist and trusted bots work again, and dry-run resumes if it was on. The baseline restore done at panic start is not undone.`
        : `Panic lockdown was not active in **${guild.name}**; the lock is clear.`,
      footer: guild.name,
    }));
  }

  // status: both guard layers. The protected-role layer works even
  // without an antinuke baseline, so status never hard-fails on a
  // missing /guard setup.
  const config = getGuardConfig(guildId);
  await interaction.deferReply({ ephemeral: true });
  const settings = guardSettings(guildId);
  const protectedStatus = protectedGuardStatus(guild);
  const roleList = (roles) => (roles.length
    ? roles.map((role) => (role.exists ? `<@&${role.id}>` : `\`${role.id}\` (deleted)`)).join(' ')
    : 'None yet. Protect one with /protect @role (prefix: ,guard @role).');
  const staffList = protectedStatus.staffAdminRoles.length
    ? protectedStatus.staffAdminRoles
      .map((id) => (guild.roles.cache.has(id) ? `<@&${id}>` : `\`${id}\``)).join(' ')
    : 'None. Pick staff admin roles in /config → Guard.';
  const offenderList = protectedStatus.repeatOffenders.length
    ? (await Promise.all(protectedStatus.repeatOffenders.slice(0, 10).map(async (offender) =>
      `${await labelForId(client, guild, offender.userId)} — ${offender.count} unauthorized assignments`))).join('\n')
    : 'None at 3+ unauthorized assignments.';
  return editReply(bleedEmbed(client, {
    title: 'Guard status',
    alert: isPanicActive(guildId) || settings.dryRun,
    summary: !config
      ? `Antinuke baseline is not set up in **${guild.name}** yet (owner: /guard setup). Protected roles below are still enforced.`
      : config.enabled
        ? `Automatic restoration is enabled in **${guild.name}**, and protected roles are enforced.`
        : `Automatic restoration is disabled in **${guild.name}** (run \`/guard setup\` to enable it). Protected roles below are still enforced.`,
    fields: [
      { name: 'Protected roles', value: roleList(protectedStatus.protectedRoles).slice(0, 1024), inline: false },
      { name: 'Blacklist', value: `${protectedStatus.blacklistCount} entr${protectedStatus.blacklistCount === 1 ? 'y' : 'ies'} — see /blacklist list`, inline: true },
      { name: 'Staff admin roles', value: staffList.slice(0, 1024), inline: false },
      { name: 'Repeat offenders (3+)', value: offenderList.slice(0, 1024), inline: false },
      ...(protectedStatus.hierarchyWarnings.length
        ? [{
          name: 'Hierarchy warnings',
          value: protectedStatus.hierarchyWarnings.join('\n').slice(0, 1024),
          inline: false,
        }]
        : []),
      ...(config ? [
        { name: 'Server name', value: config.server_name ?? 'Not saved', inline: true },
        { name: 'Vanity URL', value: config.vanity_code ? `discord.gg/${config.vanity_code}` : 'None saved', inline: true },
        { name: 'Channels/categories', value: String(config.channel_snapshot.channels.length), inline: true },
        { name: 'Modules', value: modulesField(guildId), inline: false },
        { name: 'Preset / exemptions', value: exemptionsField(guild), inline: false },
      ] : []),
      { name: 'Dry run', value: dryRunText(guildId), inline: false },
      { name: 'Panic lockdown', value: panicText(guildId), inline: false },
      {
        name: 'Allowlisted people',
        value: await nameList(client, guild, config?.allowlist ?? [], 'No additional people are allowed.'),
        inline: false,
      },
      {
        name: 'Trusted bots/apps',
        value: await nameList(client, guild, settings.trustedBots, 'No bots/apps are trusted yet.'),
        inline: false,
      },
      {
        name: 'Limits',
        value: 'Deleted message history, original IDs, managed/integration roles, and webhook tokens cannot be restored; those are reported to the owner. Unverified changes and unverified protected-role grants are reverted automatically. A module that is off is not reverted and sends no alerts for that category.',
        inline: false,
      },
    ],
    footer: guild.name,
  }));
}
