import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder,
} from 'discord.js';
import { bleedEmbed, personLabel } from '../bleed.js';
import { assertGate, computeCapabilities } from '../capabilities.js';
import { AuthorizationError, BotError } from '../errors.js';
import {
  addBlacklistEntry, blacklistPage, removeBlacklistEntry,
} from '../protectedRoles.js';

// /blacklist add|remove|list (phase 12, from jonahxk8/guard): a
// blacklisted member can never receive that protected role — it is
// removed instantly whoever gave it, except server-owner / OWNER_ID /
// staff-admin grants, which are never reverted. The role must already
// be protected. Prefix forms are ,blacklist add|remove|list.
// Gate: whitelisted; unauthorized use is silently ignored. The list
// pages 10 per page with Prev/Next buttons (5-minute expiry,
// invoker-only, gate re-checked on every press).
export const BLACKLIST_BUTTON_TIMEOUT_MS = 5 * 60 * 1000;

export const data = new SlashCommandBuilder()
  .setName('blacklist')
  .setDescription('Block a member from a protected role')
  .addSubcommand((sub) => sub.setName('add')
    .setDescription('Blacklist a member from a protected role')
    .addUserOption((option) => option.setName('user')
      .setDescription('Member to blacklist').setRequired(true))
    .addRoleOption((option) => option.setName('role')
      .setDescription('Protected role they can never receive').setRequired(true)))
  .addSubcommand((sub) => sub.setName('remove')
    .setDescription('Remove a member from the blacklist for a role')
    .addUserOption((option) => option.setName('user')
      .setDescription('Member to unblacklist').setRequired(true))
    .addRoleOption((option) => option.setName('role')
      .setDescription('Protected role').setRequired(true)))
  .addSubcommand((sub) => sub.setName('list')
    .setDescription('List all blacklist entries'));

const cid = (guildId, userId, page) => `blacklist:${guildId}:${userId}:${page}`;

export function blacklistListPayload(client, guild, userId, page = 1, disabled = false) {
  const result = blacklistPage(guild.id, page);
  const fields = result.rows.map((row) => {
    const member = guild.members?.cache?.get?.(row.user_id);
    const role = guild.roles?.cache?.get?.(row.role_id);
    return {
      name: member ? personLabel(member).replace(/\*\*/g, '') : `<@${row.user_id}>`,
      value: `Blacklisted from ${role ? `<@&${row.role_id}>` : `\`${row.role_id}\``}`,
      inline: false,
    };
  });
  const buttons = [];
  if (result.pages > 1) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(cid(guild.id, userId, Math.max(1, result.page - 1)))
        .setLabel('Prev').setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled || result.page <= 1),
      new ButtonBuilder()
        .setCustomId(cid(guild.id, userId, Math.min(result.pages, result.page + 1)))
        .setLabel('Next').setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled || result.page >= result.pages),
    );
  }
  return {
    embeds: [bleedEmbed(client, {
      title: result.pages > 1
        ? `Blacklist (${result.page}/${result.pages})` : 'Blacklist',
      summary: result.total
        ? `${result.total} blacklist entr${result.total === 1 ? 'y' : 'ies'} in **${guild.name}**. A blacklisted member loses the role instantly if given it, whoever gave it (except the server owner and staff admins).`
        : `No blacklist entries in **${guild.name}**. Add one with /blacklist add @user @role (the role must be protected first).`,
      fields,
    })],
    components: buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [],
    allowedMentions: { parse: [] },
    page: result.page,
    pages: result.pages,
    total: result.total,
  };
}

// Disable Prev/Next after 5 minutes (guard behavior). Presses are
// routed globally in src/index.js and re-check the gate there; this
// collector only handles expiry.
export function attachBlacklistExpiry(message, guild, userId, page) {
  if (!message || typeof message.createMessageComponentCollector !== 'function') return;
  let currentPage = page;
  const collector = message.createMessageComponentCollector({
    time: BLACKLIST_BUTTON_TIMEOUT_MS,
  });
  collector.on('collect', (button) => {
    const parts = String(button.customId ?? '').split(':');
    if (parts[0] === 'blacklist') currentPage = Number(parts[3]) || currentPage;
  });
  collector.on('end', () => {
    const payload = blacklistListPayload(null, guild, userId, currentPage, true);
    message.edit({
      embeds: payload.embeds, components: payload.components,
      allowedMentions: { parse: [] },
    }).catch(() => {});
  });
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  assertGate(interaction, 'whitelisted');
  const guild = interaction.guild;
  const sub = interaction.options.getSubcommand();
  const actor = interaction.member ?? interaction.user;

  if (sub === 'list') {
    const payload = blacklistListPayload(client, guild, interaction.user.id, 1);
    await interaction.reply({
      embeds: payload.embeds, components: payload.components,
      ephemeral: true, allowedMentions: { parse: [] },
    });
    const message = await interaction.fetchReply().catch(() => null);
    attachBlacklistExpiry(message, guild, interaction.user.id, payload.page);
    return;
  }

  const user = interaction.options.getUser('user', true);
  const roleOption = interaction.options.getRole('role', true);
  const role = guild.roles.cache.get(roleOption.id) ?? roleOption;
  const member = guild.members.cache.get(user.id) ?? user;
  if (sub === 'add') {
    const { added } = addBlacklistEntry(guild, member, role, actor);
    await interaction.reply({
      embeds: [bleedEmbed(client, {
        title: added ? 'Blacklisted' : 'Already blacklisted',
        summary: added
          ? `${personLabel(member)} is now blacklisted from <@&${role.id}> in **${guild.name}**. If they are given it, it will be removed instantly whoever gave it (except the server owner and staff admins).`
          : `${personLabel(member)} is already blacklisted from <@&${role.id}>.`,
      })],
      ephemeral: true, allowedMentions: { parse: [] },
    });
    return;
  }
  const { removed } = removeBlacklistEntry(guild, member, role, actor);
  await interaction.reply({
    embeds: [bleedEmbed(client, {
      title: removed ? 'Blacklist entry removed' : 'Not blacklisted',
      summary: removed
        ? `${personLabel(member)} is no longer blacklisted from <@&${role.id}> in **${guild.name}**.`
        : `${personLabel(member)} isn't blacklisted from <@&${role.id}>.`,
    })],
    ephemeral: true, allowedMentions: { parse: [] },
  });
}

// Prev/Next presses: invoker-only, whitelist re-checked on press.
// Anyone else (or a member who lost the whitelist) is silently
// ignored, like every other admin surface.
export async function handleBlacklistComponent(interaction, client) {
  const parts = String(interaction.customId ?? '').split(':');
  if (parts[0] !== 'blacklist' || parts.length < 4) return;
  const [, guildId, userId, pageText] = parts;
  if (guildId !== interaction.guildId) return;
  if (userId !== interaction.user.id) {
    throw new AuthorizationError('Only the member who opened this blacklist list can page it.');
  }
  const caps = computeCapabilities(interaction.guild, interaction.member);
  if (!caps.whitelisted) {
    throw new AuthorizationError('Only a whitelisted member can view the blacklist.');
  }
  const payload = blacklistListPayload(
    client, interaction.guild, userId, Number(pageText) || 1,
  );
  await interaction.update({
    embeds: payload.embeds, components: payload.components,
    allowedMentions: { parse: [] },
  });
}
