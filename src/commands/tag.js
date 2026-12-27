import { SlashCommandBuilder } from 'discord.js';
import { config, saveConfig } from '../store.js';
import { applyTag, saveIcon } from '../tag.js';
import { parseColor, toHex } from '../util.js';

export const data = new SlashCommandBuilder()
  .setName('tag')
  .setDescription('Control the server tag')
  .addSubcommand((s) => s.setName('text').setDescription('Set the tag text')
    .addStringOption((o) => o.setName('value').setDescription('2-4 characters').setRequired(true)))
  .addSubcommand((s) => s.setName('color').setDescription('Set the tag color')
    .addStringOption((o) => o.setName('hex').setDescription('e.g. #5865F2').setRequired(true)))
  .addSubcommand((s) => s.setName('icon').setDescription('Set the tag icon from an upload')
    .addAttachmentOption((o) => o.setName('image').setDescription('Image file, max 5 MB').setRequired(true)))
  .addSubcommand((s) => s.setName('clear').setDescription('Remove part of the tag')
    .addStringOption((o) => o.setName('target').setDescription('What to clear').setRequired(true)
      .addChoices({ name: 'icon', value: 'icon' }, { name: 'color', value: 'color' }, { name: 'text', value: 'text' }, { name: 'everything', value: 'all' })))
  .addSubcommand((s) => s.setName('auto').setDescription('Toggle automatic re-applying')
    .addStringOption((o) => o.setName('state').setDescription('on or off').setRequired(true)
      .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))
    .addIntegerOption((o) => o.setName('interval').setDescription('Seconds between applies (min 60)').setMinValue(60)))
  .addSubcommand((s) => s.setName('apply').setDescription('Apply the saved tag right now'))
  .addSubcommand((s) => s.setName('status').setDescription('Show saved tag state'));

export async function execute(interaction, client) {
  if (!interaction.guildId) return interaction.reply({ content: 'Guild only.', ephemeral: true });
  config.guildId = interaction.guildId;
  saveConfig();

  const sub = interaction.options.getSubcommand();
  await interaction.deferReply({ ephemeral: true });

  if (sub === 'text') {
    const value = interaction.options.getString('value', true).trim();
    if (!/^[a-zA-Z0-9]{2,4}$/.test(value)) return interaction.editReply('Tag must be 2-4 letters or digits.');
    config.tagText = value;
    saveConfig();
    const { errs } = await applyTag(client, config.guildId);
    return interaction.editReply(errs.length ? `Saved, but: ${errs.join('; ')}` : `Tag text set to \`${value}\`.`);
  }

  if (sub === 'color') {
    const color = parseColor(interaction.options.getString('hex', true));
    if (color === null) return interaction.editReply('Invalid hex color.');
    config.tagColor = color;
    saveConfig();
    const { errs } = await applyTag(client, config.guildId);
    return interaction.editReply(errs.length ? `Saved, but: ${errs.join('; ')}` : `Tag color set to ${toHex(color)}.`);
  }

  if (sub === 'icon') {
    const attachment = interaction.options.getAttachment('image', true);
    if (!attachment.contentType?.startsWith('image/')) return interaction.editReply('Not an image.');
    if (attachment.size > 5 * 1024 * 1024) return interaction.editReply('Image is over 5 MB.');
    const res = await fetch(attachment.url);
    const buffer = Buffer.from(await res.arrayBuffer());
    const ext = attachment.contentType.split('/')[1].replace('jpeg', 'jpg');
    saveIcon(buffer, ext);
    const { errs } = await applyTag(client, config.guildId);
    return interaction.editReply(errs.length ? `Saved, but: ${errs.join('; ')}` : 'Tag icon updated.');
  }

  if (sub === 'clear') {
    const target = interaction.options.getString('target', true);
    const notes = [];
    if (target === 'icon' || target === 'all') {
      await client.userRest.deleteTagIcon(config.guildId).catch((e) => notes.push(`icon: ${e.message}`));
      config.tagIconPath = null;
    }
    if (target === 'color' || target === 'all') {
      await client.userRest.setTagColor(config.guildId, null).catch((e) => notes.push(`color: ${e.message}`));
      config.tagColor = null;
    }
    if (target === 'text' || target === 'all') {
      await client.userRest.deleteTag(config.guildId).catch((e) => notes.push(`text: ${e.message}`));
      config.tagText = null;
    }
    saveConfig();
    return interaction.editReply(notes.length ? `Done with issues: ${notes.join('; ')}` : `Cleared ${target}.`);
  }

  if (sub === 'auto') {
    const state = interaction.options.getString('state', true);
    const interval = interaction.options.getInteger('interval');
    config.autoEnabled = state === 'on';
    if (interval) config.autoIntervalSec = interval;
    saveConfig();
    client.restartAuto();
    if (!config.autoEnabled) return interaction.editReply('Auto-apply off.');
    if (!config.token) return interaction.editReply('Auto-apply on, but no token stored yet.');
    return interaction.editReply(`Auto-apply on, every ${config.autoIntervalSec}s.`);
  }

  if (sub === 'apply') {
    const { applied, errs } = await applyTag(client, config.guildId);
    if (!applied.length && !errs.length) return interaction.editReply('Nothing configured to apply.');
    return interaction.editReply(`Applied: ${applied.join(', ') || 'none'}${errs.length ? ` | errors: ${errs.join('; ')}` : ''}`);
  }

  return interaction.editReply([
    `text: ${config.tagText ?? 'unset'}`,
    `color: ${config.tagColor != null ? toHex(config.tagColor) : 'unset'}`,
    `icon: ${config.tagIconPath ? 'set' : 'unset'}`,
    `auto: ${config.autoEnabled ? `on (${config.autoIntervalSec}s)` : 'off'}`,
    `token: ${config.token ? 'stored' : 'missing'}`,
  ].join('\n'));
}
