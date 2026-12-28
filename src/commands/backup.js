import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle,
  SlashCommandBuilder,
} from 'discord.js';
import {
  applyImport, BACKUP_RETENTION, createBackup, exportConfig, listBackups,
  restoreBackup, validateImport,
} from '../backups.js';
import { bleedEmbed } from '../bleed.js';
import { checkGate } from '../capabilities.js';
import { AuthorizationError, BotError } from '../errors.js';
import { logEvent } from '../logs.js';
import { colors } from '../ui.js';

// /backup is configured-owner only: backups contain the whole bot database
// (every guild), and restore replaces it. ManageGuild alone is not enough.
export const data = new SlashCommandBuilder()
  .setName('backup')
  .setDescription('Owner: database backups and config export/import')
  .addSubcommand((sub) => sub.setName('create')
    .setDescription('Create a backup now (database, icons, config export)'))
  .addSubcommand((sub) => sub.setName('list')
    .setDescription('List saved backups'))
  .addSubcommand((sub) => sub.setName('restore')
    .setDescription('Restore a backup (asks for confirmation first)')
    .addStringOption((option) => option.setName('id')
      .setDescription('Backup ID from /backup list').setRequired(true).setMaxLength(100)))
  .addSubcommand((sub) => sub.setName('export')
    .setDescription('Export this server\'s config as JSON (no secrets, no snapshots)'))
  .addSubcommand((sub) => sub.setName('import')
    .setDescription('Import a config JSON export (asks for confirmation first)')
    .addAttachmentOption((option) => option.setName('file')
      .setDescription('Config JSON from /backup export').setRequired(true)));

const MAX_IMPORT_BYTES = 1024 * 1024;
const PENDING_TTL_MS = 10 * 60 * 1000;
const pendingImports = new Map(); // guildId:userId -> { obj, fileName, expiresAt }

const cid = (guildId, userId, action, arg = null) =>
  `backup:${guildId}:${userId}:${action}${arg ? `:${arg}` : ''}`;

function assertOwner(interaction) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  if (checkGate(interaction, 'botOwner') !== null) {
    throw new AuthorizationError(
      'Only the configured bot owner can use /backup. Backups contain the whole bot database.');
  }
}

function confirmRow(guildId, userId, confirmAction, confirmLabel, arg = null) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(cid(guildId, userId, confirmAction, arg))
      .setLabel(confirmLabel)
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(cid(guildId, userId, 'cancel'))
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Secondary),
  );
}

function listView(client, guild) {
  const backups = listBackups();
  const lines = backups.map((backup) => {
    const when = Math.floor(Date.parse(backup.createdAt) / 1000);
    return `\`${backup.id}\`\n<t:${when}:f> (<t:${when}:R>) · ${backup.reason} · ${Math.max(1, Math.round(backup.sizeBytes / 1024))} KB${backup.hasIcons ? ' · icons included' : ''}`;
  });
  return {
    embeds: [bleedEmbed(client, {
      title: 'Backups',
      summary: backups.length
        ? `**${guild.name}** — ${backups.length} backup(s) saved. The newest ${BACKUP_RETENTION} are kept; older ones are pruned when a new backup is created. Restore with /backup restore <id>.`
        : `No backups yet for **${guild.name}**. Create one with /backup create. A daily backup also runs automatically.`,
      accent: colors.info,
      footer: guild.name,
      fields: lines.length
        ? [{ name: 'Saved backups (newest first)', value: lines.join('\n').slice(0, 1024), inline: false }]
        : [],
    })],
  };
}

async function downloadImport(attachment) {
  if (!attachment) throw new BotError('BAD_INPUT', 'Attach the config JSON file to import.');
  if (attachment.size > MAX_IMPORT_BYTES) {
    throw new BotError('BAD_INPUT', 'That file is over 1MB. Config exports are small JSON files — check you attached the right file.');
  }
  let url;
  try { url = new URL(attachment.url); } catch {
    throw new BotError('BAD_INPUT', 'Could not read that attachment.');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:'
    || !(host === 'cdn.discordapp.com' || host.endsWith('.discordapp.com')
      || host.endsWith('.discord.com'))) {
    throw new BotError('BAD_INPUT', 'That attachment URL is not a Discord CDN link.');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    .catch(() => { throw new BotError('BAD_INPUT', 'Could not download that attachment. Try again.'); });
  if (!response.ok) throw new BotError('BAD_INPUT', `Could not download that attachment (HTTP ${response.status}).`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_IMPORT_BYTES) {
    throw new BotError('BAD_INPUT', 'That file is over 1MB. Config exports are small JSON files.');
  }
  let obj;
  try { obj = JSON.parse(buffer.toString('utf8')); } catch {
    throw new BotError('BAD_INPUT', 'That file is not valid JSON. Import expects a file from /backup export.');
  }
  return validateImport(obj);
}

function importSummary(obj) {
  const sections = ['tag', 'rep', 'personal', 'icon', 'guard', 'settings']
    .filter((key) => obj[key] && (key !== 'settings' || Object.keys(obj.settings).length));
  return sections.length ? sections.join(', ') : 'none';
}

export async function execute(interaction, client) {
  assertOwner(interaction);
  const sub = interaction.options.getSubcommand();
  const guild = interaction.guild;

  if (sub === 'list') {
    return interaction.reply({ ...listView(client, guild), ephemeral: true });
  }

  if (sub === 'create') {
    await interaction.deferReply({ ephemeral: true });
    const backup = createBackup('manual', { guild, client });
    logEvent(client, guild, 'backup', {
      title: 'Backup created',
      summary: `Manual backup \`${backup.id}\` was created for **${guild.name}** by <@${interaction.user.id}>.`,
    });
    return interaction.editReply({
      embeds: [bleedEmbed(client, {
        title: 'Backup created',
        summary: `Backup \`${backup.id}\` saved for **${guild.name}**: database, saved icons, and a config export. The newest ${BACKUP_RETENTION} backups are kept.`,
        accent: colors.success,
        footer: guild.name,
        fields: [{ name: 'Backup ID', value: `\`${backup.id}\``, inline: false }],
      })],
    });
  }

  if (sub === 'export') {
    const exported = exportConfig(guild);
    const file = new AttachmentBuilder(
      Buffer.from(JSON.stringify(exported, null, 2), 'utf8'),
      { name: `sniper4l-config-${guild.id}.json` });
    logEvent(client, guild, 'backup', {
      title: 'Config exported',
      summary: `Config for **${guild.name}** was exported by <@${interaction.user.id}> (settings only — no secrets, no guard snapshot).`,
    });
    return interaction.reply({
      ephemeral: true,
      files: [file],
      embeds: [bleedEmbed(client, {
        title: 'Config export',
        summary: `Settings for **${guild.name}**: tag, rep/voice, FG roles, icon cycler, guard allowlist, and saved setting groups. No tokens or secrets, and no guard snapshot. Import it anywhere with /backup import — role/channel IDs that do not exist there are dropped.`,
        accent: colors.info,
        footer: guild.name,
      })],
    });
  }

  if (sub === 'restore') {
    const id = interaction.options.getString('id', true).trim();
    const found = listBackups().find((backup) => backup.id === id);
    if (!found) {
      throw new BotError('NOT_FOUND', `No backup with ID \`${id}\`. Run /backup list to see available backups.`);
    }
    const when = Math.floor(Date.parse(found.createdAt) / 1000);
    return interaction.reply({
      ephemeral: true,
      embeds: [bleedEmbed(client, {
        title: 'Restore this backup?',
        summary: `Restoring \`${found.id}\` (<t:${when}:f>, ${found.reason}) replaces the **entire bot database** — every server, not just **${guild.name}** — and the saved icon files. A pre-restore snapshot of the current state is saved first, so this can be undone. Restarting the bot afterwards is recommended.`,
        alert: true,
        accent: colors.warning,
        footer: guild.name,
      })],
      components: [confirmRow(guild.id, interaction.user.id, 'restore-confirm', 'Restore backup', found.id)],
    });
  }

  if (sub === 'import') {
    await interaction.deferReply({ ephemeral: true });
    const attachment = interaction.options.getAttachment('file', true);
    const obj = await downloadImport(attachment);
    pendingImports.set(`${guild.id}:${interaction.user.id}`, {
      obj,
      fileName: attachment.name ?? 'config.json',
      expiresAt: Date.now() + PENDING_TTL_MS,
    });
    return interaction.editReply({
      embeds: [bleedEmbed(client, {
        title: 'Import this config?',
        summary: `This applies the attached config${obj.guildName ? ` (exported from **${obj.guildName}**)` : ''} to **${guild.name}**: toggles, messages, colors, and role names. Role/channel IDs are kept only if they exist in this server. The guard baseline and enabled state are never imported. Nothing changes until you confirm.`,
        alert: true,
        accent: colors.warning,
        footer: guild.name,
        fields: [
          { name: 'File', value: attachment.name ?? 'config.json', inline: true },
          { name: 'Sections', value: importSummary(obj), inline: true },
        ],
      })],
      components: [confirmRow(guild.id, interaction.user.id, 'import-confirm', 'Import config')],
    });
  }
  return undefined;
}

export async function handleBackupComponent(interaction, client) {
  const parts = String(interaction.customId ?? '').split(':');
  if (parts.length < 4 || parts[0] !== 'backup') return;
  const [, guildId, ownerId, action, ...rest] = parts;
  if (guildId !== interaction.guildId) return;
  if (ownerId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      embeds: [bleedEmbed(client, {
        title: 'Panel not owned',
        summary: 'Only the user who started this backup action can confirm it.',
        accent: colors.warning,
        footer: interaction.guild?.name ?? null,
      })],
    });
    return;
  }
  assertOwner(interaction);
  const guild = interaction.guild;

  if (action === 'cancel') {
    pendingImports.delete(`${guild.id}:${interaction.user.id}`);
    await interaction.update({
      embeds: [bleedEmbed(client, {
        title: 'Cancelled',
        summary: `Nothing was changed in **${guild.name}**.`,
        accent: colors.info,
        footer: guild.name,
      })],
      components: [],
    });
    return;
  }

  if (action === 'restore-confirm') {
    const id = rest.join(':');
    await interaction.deferUpdate();
    const result = restoreBackup(id);
    logEvent(client, guild, 'backup', {
      title: 'Backup restored',
      summary: `Backup \`${result.id}\` was restored by <@${interaction.user.id}>. Pre-restore snapshot: \`${result.preRestoreId}\`.`,
      alert: true,
    });
    await interaction.editReply({
      embeds: [bleedEmbed(client, {
        title: 'Backup restored',
        summary: `Database restored from \`${result.id}\`${result.iconsRestored ? ', including saved icon files' : ''}. The state before the restore was saved as \`${result.preRestoreId}\` if you need to go back. Restart the bot when you can so every service picks up the restored data.`,
        alert: true,
        accent: colors.success,
        footer: guild.name,
        fields: [
          { name: 'Restored', value: `\`${result.id}\``, inline: true },
          { name: 'Pre-restore snapshot', value: `\`${result.preRestoreId}\``, inline: true },
        ],
      })],
      components: [],
    });
    return;
  }

  if (action === 'import-confirm') {
    const key = `${guild.id}:${interaction.user.id}`;
    const pending = pendingImports.get(key);
    pendingImports.delete(key);
    if (!pending || pending.expiresAt < Date.now()) {
      throw new BotError('EXPIRED', 'That import expired. Run /backup import again with the file.');
    }
    await interaction.deferUpdate();
    const lines = applyImport(guild, pending.obj);
    logEvent(client, guild, 'backup', {
      title: 'Config imported',
      summary: `Config from \`${pending.fileName}\` was imported into **${guild.name}** by <@${interaction.user.id}>.`,
      fields: [{ name: 'Result', value: lines.join('\n').slice(0, 1024), inline: false }],
    });
    await interaction.editReply({
      embeds: [bleedEmbed(client, {
        title: 'Config imported',
        summary: `Config applied to **${guild.name}**.`,
        accent: colors.success,
        footer: guild.name,
        fields: [{ name: 'What happened', value: lines.join('\n').slice(0, 1024), inline: false }],
      })],
      components: [],
    });
  }
}
