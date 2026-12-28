import { SlashCommandBuilder } from 'discord.js';
import { listIconImages } from '../database.js';
import { AuthorizationError, BotError } from '../errors.js';
import {
  applyNextIcon, clearAllIconImages, downloadIcon, iconConfig, removeIconImage,
  startIconCycler, stopIconCycler, storeIconImage, validateInterval,
} from '../iconCycler.js';
import { upsertIconConfig } from '../database.js';
import { checkWhitelisted } from '../permissions.js';
import { colors, makeEmbed } from '../ui.js';
import { personLabel } from '../bleed.js';
import { logEvent } from '../logs.js';

export const data = new SlashCommandBuilder()
  .setName('icon')
  .setDescription('Cycle the server icon through saved images/GIFs')
  .addSubcommand((s) => s.setName('add').setDescription('Add an image or GIF to the cycle')
    .addAttachmentOption((o) => o.setName('image').setDescription('PNG/JPG/GIF/WebP file'))
    .addStringOption((o) => o.setName('url').setDescription('https image URL'))
    .addStringOption((o) => o.setName('name').setDescription('Label for this icon').setMaxLength(80)))
  .addSubcommand((s) => s.setName('list').setDescription('List saved icons'))
  .addSubcommand((s) => s.setName('remove').setDescription('Remove one saved icon')
    .addIntegerOption((o) => o.setName('id').setDescription('Icon ID from /icon list').setRequired(true)))
  .addSubcommand((s) => s.setName('clear').setDescription('Remove all saved icons'))
  .addSubcommand((s) => s.setName('interval').setDescription('Set minutes between icon changes (minimum 5)')
    .addIntegerOption((o) => o.setName('minutes').setDescription('Minutes, minimum 5').setRequired(true).setMinValue(5).setMaxValue(10080)))
  .addSubcommand((s) => s.setName('start').setDescription('Start cycling'))
  .addSubcommand((s) => s.setName('stop').setDescription('Stop cycling (pause)'))
  .addSubcommand((s) => s.setName('next').setDescription('Apply the next icon now'))
  .addSubcommand((s) => s.setName('status').setDescription('Show icon cycler status'));

export function iconStatusEmbed(client, guild) {
  const config = iconConfig(guild.id);
  const images = listIconImages(guild.id);
  const current = config.current_index >= 0 ? images[config.current_index] : null;
  return makeEmbed(client, {
    title: 'Server icon cycler',
    description: 'Saved images/GIFs are applied as-is — animated and transparent GIFs stay animated and transparent.',
    accent: colors.info,
    fields: [
      { name: 'Cycling', value: config.enabled ? 'On' : 'Off', inline: true },
      { name: 'Interval', value: `${config.interval_minutes} minutes`, inline: true },
      { name: 'Saved icons', value: String(images.length), inline: true },
      { name: 'Current', value: current ? `#${current.id} ${current.name}` : 'None applied yet', inline: true },
      { name: 'Next change', value: config.enabled && config.next_run_at ? `<t:${Math.floor(config.next_run_at / 1000)}:R>` : 'Not scheduled', inline: true },
    ],
    footer: guild.name,
  });
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const error = checkWhitelisted(interaction);
  if (error) throw new AuthorizationError(error);
  const sub = interaction.options.getSubcommand();
  const guild = interaction.guild;

  if (sub === 'status') {
    return interaction.reply({ ephemeral: true, embeds: [iconStatusEmbed(client, guild)] });
  }
  if (sub === 'list') {
    const images = listIconImages(guild.id);
    return interaction.reply({ ephemeral: true, embeds: [makeEmbed(client, {
      title: 'Saved server icons',
      description: images.length
        ? images.map((i) => `#${i.id} — ${i.name} (${i.mime}, ${Math.round(i.size / 1024)}KB)`).join('\n')
        : 'None yet. Add one with /icon add.',
      accent: colors.info, footer: guild.name,
    })] });
  }

  await interaction.deferReply({ ephemeral: true });
  const logIcon = (action, summary) => logEvent(client, guild, 'icon', {
    title: 'Icon cycler', summary, action, actor: interaction.member ?? interaction.user,
  });
  if (sub === 'add') {
    const attachment = interaction.options.getAttachment('image');
    const url = interaction.options.getString('url');
    if (!attachment && !url) throw new BotError('BAD_INPUT', 'Attach an image or give an https URL.');
    const buffer = attachment ? await downloadIcon(attachment.url) : await downloadIcon(url);
    const image = storeIconImage(guild.id, buffer,
      interaction.options.getString('name') ?? attachment?.name ?? 'icon', interaction.user.id);
    logIcon('icon-add', `${personLabel(interaction.member ?? interaction.user)} added icon **${image.name}** in **${guild.name}**.`);
    await interaction.editReply({ embeds: [makeEmbed(client, {
      title: 'Icon added',
      description: `#${image.id} ${image.name} (${image.mime}) saved. ${listIconImages(guild.id).length} icon(s) in the cycle.`,
      accent: colors.success, footer: guild.name,
    })] });
  } else if (sub === 'remove') {
    const id = interaction.options.getInteger('id', true);
    if (!removeIconImage(guild.id, id)) throw new BotError('NOT_FOUND', `No saved icon with ID ${id}.`);
    logIcon('icon-remove', `${personLabel(interaction.member ?? interaction.user)} removed icon #${id} in **${guild.name}**.`);
    await interaction.editReply({ embeds: [iconStatusEmbed(client, guild)] });
  } else if (sub === 'clear') {
    clearAllIconImages(guild.id);
    logIcon('icon-clear', `${personLabel(interaction.member ?? interaction.user)} cleared all saved icons in **${guild.name}**.`);
    await interaction.editReply({ embeds: [iconStatusEmbed(client, guild)] });
  } else if (sub === 'interval') {
    const minutes = validateInterval(interaction.options.getInteger('minutes', true));
    const config = iconConfig(guild.id);
    upsertIconConfig(guild.id, {
      interval_minutes: minutes,
      next_run_at: config.enabled ? Date.now() + minutes * 60_000 : config.next_run_at,
    });
    await interaction.editReply({ embeds: [iconStatusEmbed(client, guild)] });
  } else if (sub === 'start') {
    startIconCycler(guild);
    logIcon('icon-start', `${personLabel(interaction.member ?? interaction.user)} started the icon cycler in **${guild.name}**.`);
    await interaction.editReply({ embeds: [iconStatusEmbed(client, guild)] });
  } else if (sub === 'stop') {
    stopIconCycler(guild.id);
    logIcon('icon-stop', `${personLabel(interaction.member ?? interaction.user)} paused the icon cycler in **${guild.name}**.`);
    await interaction.editReply({ embeds: [iconStatusEmbed(client, guild)] });
  } else if (sub === 'next') {
    const image = await applyNextIcon(guild);
    await interaction.editReply({ embeds: [makeEmbed(client, {
      title: 'Icon applied', description: `Now using #${image.id} ${image.name}.`,
      accent: colors.success, footer: guild.name,
    })] });
  }
}
