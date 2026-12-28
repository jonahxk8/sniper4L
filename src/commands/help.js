// /help and ,help, exactly like the guard repo (wild/help.ts): paged
// colorless embeds, one field per command, plain text, no emojis,
// Prev/Next/Back buttons (never arrows). Only commands the invoker can
// actually use are shown, computed live from src/capabilities.js.
// /help shows slash syntax and is ephemeral; ,help shows prefix syntax
// in a public message and the invoking message is deleted, like guard.
// Only the invoker may use the buttons; capability is re-checked on
// every press, and buttons disable after 5 minutes.
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType,
  SlashCommandBuilder,
} from 'discord.js';
import { computeCapabilities } from '../capabilities.js';
import { BotError } from '../errors.js';
import {
  CANNOT_USE_COMMAND_ERROR, resolveHelpTarget, resolveHelpTopic,
} from '../helpData.js';
import { makeEmbed, messageEmbed } from '../ui.js';

export const HELP_BUTTON_TIMEOUT_MS = 5 * 60 * 1000;

export const data = new SlashCommandBuilder()
  .setName('help')
  .setDescription('Show the commands you can use, or help for one command')
  .addStringOption((option) => option
    .setName('topic')
    .setDescription('A category (fg, tag, voice, guard, icon, jarvis, admin) or a command (fg create)')
    .setMaxLength(60));

// help:<guildId>:<userId>:<mode>:<target>
const cid = (guildId, userId, mode, target) =>
  `help:${guildId}:${userId}:${mode}:${target}`;

export function helpComponents(page, guildId, userId, mode, disabled = false) {
  const rows = [];
  for (let i = 0; i < page.buttons.length; i += 5) {
    const row = new ActionRowBuilder();
    for (const button of page.buttons.slice(i, i + 5)) {
      row.addComponents(new ButtonBuilder()
        .setCustomId(cid(guildId, userId, mode, button.id))
        .setLabel(button.label)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled));
    }
    rows.push(row);
  }
  return rows;
}

export function helpPayload(page, guildId, userId, mode) {
  return {
    embeds: [makeEmbed(null, {
      title: page.title,
      description: page.description ?? null,
      fields: page.fields,
    })],
    components: helpComponents(page, guildId, userId, mode),
    allowedMentions: { parse: [] },
  };
}

// Disable the buttons after 5 minutes (guard behavior). Navigation
// itself is routed globally in src/index.js and re-checks capability
// on every press, so this collector only handles expiry.
function attachHelpExpiry(message, page, guildId, userId, mode) {
  if (!message || typeof message.createMessageComponentCollector !== 'function') return;
  let current = page;
  const collector = message.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: HELP_BUTTON_TIMEOUT_MS,
  });
  collector.on('collect', (button) => {
    const target = String(button.customId ?? '').split(':').slice(4).join(':');
    const caps = computeCapabilities(message.guild, button.member ?? { id: button.user.id });
    const result = resolveHelpTarget(target, caps, mode);
    if (result.kind === 'embed') current = result.page;
  });
  collector.on('end', () => {
    message.edit({
      components: helpComponents(current, guildId, userId, mode, true),
    }).catch(() => {});
  });
}

export async function execute(interaction) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const caps = computeCapabilities(interaction.guild, interaction.member);
  const result = resolveHelpTopic(interaction.options.getString('topic'), caps, 'slash');
  if (result.kind === 'error') {
    await interaction.reply({
      embeds: [messageEmbed(result.message)], ephemeral: true,
      allowedMentions: { parse: [] },
    });
    return;
  }
  await interaction.reply({
    ...helpPayload(result.page, interaction.guild.id, interaction.user.id, 'slash'),
    ephemeral: true,
  });
  const message = await interaction.fetchReply().catch(() => null);
  attachHelpExpiry(message, result.page, interaction.guild.id, interaction.user.id, 'slash');
}

// Prefix entry point (,help [topic], bare ,fg): public message, prefix
// syntax only. Returns the sent message (or null).
export async function sendPrefixHelp(message, topic = null) {
  const caps = computeCapabilities(message.guild, message.member);
  const result = resolveHelpTopic(topic, caps, 'prefix');
  if (result.kind === 'error') {
    const sent = await message.channel.send({
      embeds: [messageEmbed(result.message)], allowedMentions: { parse: [] },
    }).catch(() => null);
    // Prefix error replies auto-delete after 10s (guard hygiene);
    // interactive help pages stay until their buttons expire.
    if (sent && typeof sent.delete === 'function') {
      const timer = setTimeout(() => {
        Promise.resolve(sent.delete()).catch(() => {});
      }, 10_000);
      timer.unref?.();
    }
    return sent;
  }
  const sent = await message.channel.send(
    helpPayload(result.page, message.guild.id, message.author.id, 'prefix'),
  ).catch(() => null);
  attachHelpExpiry(sent, result.page, message.guild.id, message.author.id, 'prefix');
  return sent;
}

export async function handleHelpComponent(interaction) {
  const parts = String(interaction.customId ?? '').split(':');
  if (parts[0] !== 'help' || parts.length < 5) return;
  const [, guildId, userId, mode, ...targetParts] = parts;
  if (guildId !== interaction.guildId) return;
  if (userId !== interaction.user.id) {
    await interaction.reply({
      embeds: [messageEmbed("This help menu isn't yours - run /help to get your own.")],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }
  // Re-check capability on every press: a member who lost their FG
  // role or whitelist since opening the menu must not reach pages
  // through its buttons.
  const caps = computeCapabilities(interaction.guild, interaction.member);
  const result = resolveHelpTarget(
    targetParts.join(':'), caps, mode === 'prefix' ? 'prefix' : 'slash');
  if (result.kind === 'error') {
    await interaction.reply({
      embeds: [messageEmbed(CANNOT_USE_COMMAND_ERROR)],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }
  await interaction.update(
    helpPayload(result.page, guildId, userId, mode === 'prefix' ? 'prefix' : 'slash'));
}
