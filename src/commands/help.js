import {
  ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { configContainer } from '../configStyle.js';
import { bleedEmbed } from '../bleed.js';
import { BotError } from '../errors.js';
import { findHelpCategory, visibleHelpCategories } from '../helpData.js';
import { colors } from '../ui.js';

// /help in the same bleed Antinuke-style Components V2 panel as /setup:
// dark container, title + divider, module list with counts, full-width
// select, label rows with grey subtext, via the shared
// src/configStyle.js configContainer(). V2 messages carry no
// embeds/content, and updates stay V2.
export const data = new SlashCommandBuilder()
  .setName('help')
  .setDescription('Show commands by category');

const cid = (guildId, userId, action) => `help:${guildId}:${userId}:${action}`;


export function isHelpAdmin(interaction) {
  if (!interaction.guild) return false;
  return interaction.user.id === process.env.OWNER_ID
    || interaction.user.id === interaction.guild.ownerId
    || Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
}

// helpView(category, { client, guild, userId, isAdmin }) -> {components, flags}
// category null/'home' (or an admin category a non-admin asked for) shows
// the home menu. Admin categories are never listed for non-admins.
export function helpView(category, { client, guild, userId, isAdmin = false } = {}) {
  const visible = visibleHelpCategories(isAdmin);
  const selected = category && category !== 'home'
    ? findHelpCategory(category, isAdmin) : null;
  const select = {
    customId: cid(guild.id, userId, 'category'),
    placeholder: selected ? 'Pick a category' : 'Edit a module',
    options: visible.map((entry) => ({
      value: entry.value,
      label: entry.label,
      description: `${entry.commands.length} commands`,
      default: selected?.value === entry.value,
    })),
  };
  if (!selected) {
    return configContainer({
      title: 'Help',
      description: `Commands for **${guild.name}**. Pick a category below.${isAdmin ? '' : ' Admin categories are hidden because you do not have Manage Server.'}`,
      modules: visible.map((entry) => ({
        name: entry.label,
        on: true,
        subtext: `${entry.commands.length} commands — ${entry.description}`,
      })),
      select,
      footer: guild.name,
    });
  }
  return configContainer({
    title: `Help | ${selected.label}`,
    description: selected.description,
    select,
    rows: selected.commands.map((command) => ({
      label: command.usage,
      subtext: command.description,
    })),
    backButton: new ButtonBuilder()
      .setCustomId(cid(guild.id, userId, 'back'))
      .setLabel('Back')
      .setStyle(ButtonStyle.Secondary),
    footer: `${guild.name} · ${selected.commands.length} commands`,
  });
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const view = helpView('home', {
    client,
    guild: interaction.guild,
    userId: interaction.user.id,
    isAdmin: isHelpAdmin(interaction),
  });
  await interaction.reply({ ...view, flags: view.flags | MessageFlags.Ephemeral });
}

export async function handleHelpComponent(interaction, client) {
  const parts = String(interaction.customId ?? '').split(':');
  if (parts.length < 4 || parts[0] !== 'help') return;
  const [, guildId, ownerId, action] = parts;
  if (guildId !== interaction.guildId) return;
  if (ownerId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      embeds: [bleedEmbed(client, {
        title: 'Panel not owned',
        summary: 'Only the user who opened this help menu can use it. Run /help for your own.',
        accent: colors.warning,
        footer: interaction.guild?.name ?? null,
      })],
    });
    return;
  }
  // Help is for everyone, so there is no ManageGuild gate here; instead
  // admin categories stay hidden unless the clicker is an admin right now.
  const category = action === 'back' ? 'home' : interaction.values?.[0] ?? 'home';
  await interaction.update(helpView(category, {
    client,
    guild: interaction.guild,
    userId: interaction.user.id,
    isAdmin: isHelpAdmin(interaction),
  }));
}
