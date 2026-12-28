import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { bleedEmbed, personLabel } from '../bleed.js';
import { configContainer, editButton } from '../configStyle.js';
import { BotError } from '../errors.js';
import { LOG_CATEGORIES, logSettings, queryBotLogs } from '../logs.js';

const OWNER_ID = process.env.OWNER_ID;
export const data = new SlashCommandBuilder()
  .setName('logs')
  .setDescription('View the bot audit log for this server')
  .addSubcommand((s) => s.setName('view').setDescription('View recent log entries')
    .addStringOption((o) => o.setName('category').setDescription('Filter by category')
      .addChoices({ name: 'all', value: 'all' },
        ...LOG_CATEGORIES.map((c) => ({ name: c, value: c }))))
    .addIntegerOption((o) => o.setName('page').setDescription('Page (1 = newest)').setMinValue(1)));

function assertAdmin(interaction) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const ok = interaction.user.id === OWNER_ID
    || interaction.user.id === interaction.guild.ownerId
    || interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
  if (!ok) throw new BotError('MISSING_PERMISSION', 'Missing permission: Manage Server.');
}

export function logsView(client, guild, userId, { category = 'all', page = 0 } = {}) {
  const result = queryBotLogs(guild.id, { category, page, pageSize: 10 });
  const settings = logSettings(guild.id);
  const lines = result.rows.length
    ? result.rows.map((r) => {
      const when = `<t:${Math.floor(r.created_at / 1000)}:R>`;
      const actor = r.actor_label ? ` by **${r.actor_label}**` : '';
      return `• ${when} **[${r.category}]** ${r.summary}${actor}`;
    }).join('\n')
    : 'No log entries yet for this filter.';
  const cid = (action) => `logs:${guild.id}:${userId}:${category}:${action}`;
  return configContainer({
    title: 'Audit Log', icon: '📋',
    description: lines.slice(0, 3500),
    modules: LOG_CATEGORIES.map((c) => ({
      name: c[0].toUpperCase() + c.slice(1),
      on: settings.categories[c] !== false,
      subtext: c === category ? 'Viewing this category' : null,
    })),
    select: {
      customId: cid('category'), placeholder: 'Filter by category',
      options: [{ label: 'All categories', value: 'all' },
        ...LOG_CATEGORIES.map((c) => ({ label: c, value: c }))],
    },
    rows: [
      {
        label: `Page ${result.page + 1} of ${result.pages} · ${result.total} entries`,
        subtext: settings.channelId
          ? `Log channel <#${settings.channelId}> · retention ${settings.retentionDays} days`
          : 'No log channel set — entries are stored here; set one in /config → Logs',
        button: editButton(cid('refresh'), 'Refresh'),
      },
    ],
    extraRows: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(cid(`page-${Math.max(0, result.page - 1)}`))
        .setLabel('Newer').setStyle(ButtonStyle.Secondary).setDisabled(result.page === 0),
      new ButtonBuilder().setCustomId(cid(`page-${result.page + 1}`))
        .setLabel('Older').setStyle(ButtonStyle.Secondary)
        .setDisabled(result.page + 1 >= result.pages),
    )],
    footer: guild.name,
  });
}

export async function execute(interaction, client) {
  assertAdmin(interaction);
  const category = interaction.options.getString('category') ?? 'all';
  const page = Math.max(0, (interaction.options.getInteger('page') ?? 1) - 1);
  const view = logsView(client, interaction.guild, interaction.user.id, { category, page });
  const { MessageFlags } = await import('discord.js');
  await interaction.reply({ ...view, flags: view.flags | MessageFlags.Ephemeral });
}

export async function handleLogsComponent(interaction, client) {
  const parts = interaction.customId.split(':');
  const [, guildId, ownerId, category, action] = parts;
  if (guildId !== interaction.guildId) return;
  if (ownerId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      embeds: [bleedEmbed(client, {
        title: 'Panel not owned',
        summary: `Only ${personLabel(interaction.user)}'s own panel works for them. Run /logs for yours.`,
        footer: interaction.guild.name,
      })],
    });
    return;
  }
  assertAdmin(interaction);
  let nextCategory = category;
  let page = 0;
  if (action === 'category') nextCategory = interaction.values[0] ?? 'all';
  else if (action?.startsWith('page-')) page = Number(action.slice(5)) || 0;
  await interaction.update(logsView(client, interaction.guild, ownerId, { category: nextCategory, page }));
}
