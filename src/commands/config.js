import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType,
  ModalBuilder, RoleSelectMenuBuilder, SlashCommandBuilder, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import {
  getGuardConfig, getGuildSetting, getRepConfig, getTagConfig, listIconImages,
  setGuildSetting, tagAnnouncementChannelId, upsertGuardConfig, upsertIconConfig, upsertPersonalRoleConfig,
  upsertRepConfig, upsertTagConfig,
} from '../database.js';
import { personLabel, resolveMember } from '../bleed.js';
import { LOG_CATEGORIES, logEvent, logSettings, setLogSettings } from '../logs.js';
import { BotError } from '../errors.js';
import { badgeName } from '../guildTag.js';
import {
  applyNextIcon, clearAllIconImages, iconConfig, startIconCycler, stopIconCycler, validateInterval,
} from '../iconCycler.js';
import { configContainer, disableContainer, editButton, toggleButton, viewButton } from '../configStyle.js';
import { MessageFlags } from 'discord.js';
import { parsePanelCustomId } from '../panel.js';
import { personalConfig } from '../personalRoles.js';
import { checkManageGuild } from '../permissions.js';
import { disableVanityRewards, ensureRepRole, reconcileCachedVanityPresences } from '../repRewards.js';
import { colors, makeEmbed } from '../ui.js';
import {
  addGuardAllowlistUser, endPanic, guardSettings, initializeGuard, isGuardDryRun,
  isPanicActive, panicLockdown, removeGuardAllowlistUser, setGuardSettings,
} from '../vanityGuard.js';

const OWNER_ID = process.env.OWNER_ID;
export const CATEGORIES = Object.freeze([
  { value: 'tag', label: 'Server Tag', description: 'Tag detection, reward role, logs' },
  { value: 'rep', label: 'Rep / Personal Roles', description: 'Personal roles for tag wearers, sharing' },
  { value: 'voice', label: 'Voice Rewards', description: 'Top 10 VC and Vanity VC (separate roles)' },
  { value: 'guard', label: 'Guard', description: 'Audit-log protection and allowlist' },
  { value: 'icon', label: 'Icon Cycler', description: 'Cycle server icon images/GIFs' },
  { value: 'logs', label: 'Logs', description: 'Log channel and event categories' },
]);

export const data = new SlashCommandBuilder()
  .setName('config')
  .setDescription('Open the config panel (Tag, Rep, Voice, Guard, Icon)');

const cid = (guildId, userId, category, action) => `cfg:${guildId}:${userId}:${category}:${action}`;
const btn = (guildId, userId, category, action, label, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(cid(guildId, userId, category, action)).setLabel(label).setStyle(style);
const backRow = (guildId, userId, category) => new ActionRowBuilder().addComponents(
  btn(guildId, userId, category, 'back', 'Back'),
);
const onOff = (v) => (v ? 'On' : 'Off');
const roleMention = (guild, id) => (id && guild.roles.cache.has(id) ? `<@&${id}>` : 'Not set');

const GUARD_MODULES = [
  { value: 'channels', label: 'Channels' },
  { value: 'roles', label: 'Roles' },
  { value: 'guild', label: 'Guild Settings / Vanity' },
  { value: 'emojis', label: 'Emojis' },
  { value: 'stickers', label: 'Stickers' },
  { value: 'webhooks', label: 'Webhooks' },
  { value: 'dangerousRoles', label: 'Dangerous Roles' },
];
const guardModuleOn = (guildId, value) => guardSettings(guildId).modules?.[value] !== false;
const backBtn = (guild, userId, category) => editButton(cid(guild.id, userId, category, 'back'), 'Back');
const row = (label, subtext, button) => ({ label, subtext, button });

function homeView(client, guild, userId) {
  const tag = getTagConfig(guild.id);
  const rep = getRepConfig(guild.id);
  const guard = getGuardConfig(guild.id);
  const icon = iconConfig(guild.id);
  const personal = personalConfig(guild.id);
  return configContainer({
    title: 'Config', icon: '⚙️',
    description: 'Pick a category. Defaults handle the rest — setup is one panel per feature.',
    modules: [
      { name: 'Server Tag', on: Boolean(tag?.enabled) },
      { name: 'Personal Rep Roles', on: Boolean(personal.enabled) },
      { name: 'Voice Rewards', on: Boolean(rep?.top10_daily_enabled || rep?.top10_weekly_enabled || rep?.vanity_vc_enabled), subtext: 'Top 10 VC and Vanity VC are separate roles' },
      { name: 'Guard', on: Boolean(guard?.enabled), subtext: isGuardDryRun(guild.id) ? 'Dry run on' : null },
      { name: 'Icon Cycler', on: Boolean(icon.enabled), subtext: `${listIconImages(guild.id).length} icons saved` },
      { name: 'Logs', on: Boolean(logSettings(guild.id).channelId), subtext: logSettings(guild.id).channelId ? `<#${logSettings(guild.id).channelId}>` : 'No log channel set' },
    ],
    select: { customId: cid(guild.id, userId, 'home', 'category'), placeholder: 'Edit a module', options: CATEGORIES },
    rows: [
      row('Doctor', 'Check permissions, hierarchy, audit logs, storage, and config', editButton(cid(guild.id, userId, 'home', 'doctor'), 'Run')),
      row('Setup wizard', 'One command: /setup — pick a log channel, tap Done', viewButton(cid(guild.id, userId, 'home', 'setup-help'), 'View')),
    ],
    footer: guild.name,
  });
}

function tagView(client, guild, userId) {
  const config = getTagConfig(guild.id) ?? upsertTagConfig(guild.id, {});
  return configContainer({
    title: 'Server Tag', icon: '🏷️',
    description: 'Tag wearers get the reward role and can make a personal role with ,rr create.',
    modules: [
      { name: 'Tag Detection', on: Boolean(config.enabled), subtext: `Tag: ${config.observed_tag ?? 'Unknown'} · Badge: ${badgeName(config.observed_badge_type)}` },
      { name: 'Remove Role on Drop', on: Boolean(config.remove_on_drop) },
      { name: 'Adopt/Drop Logs', on: Boolean(config.log_adopt_drop) },
    ],
    select: { customId: cid(guild.id, userId, 'tag', 'module'), placeholder: 'Edit a module', options: [
      { label: 'Tag Detection', value: 'toggle-system' },
      { label: 'Remove Role on Drop', value: 'toggle-drop' },
      { label: 'Adopt/Drop Logs', value: 'toggle-log' },
      { label: 'Adoption Message', value: 'message' },
    ] },
    extraRows: [
      new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'tag', 'role')).setPlaceholder('Pick the reward role')
        .setMinValues(0).setMaxValues(1)),
      new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'tag', 'announcement-channel')).setPlaceholder('Pick the announcement channel')
        .setMinValues(0).setMaxValues(1).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
      new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'tag', 'log-channel')).setPlaceholder('Pick the log channel')
        .setMinValues(0).setMaxValues(1).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
    ],
    rows: [
      row(`Reward Role: ${roleMention(guild, config.reward_role_id)}`, 'Granted to members wearing the tag', toggleButton(cid(guild.id, userId, 'tag', 'toggle-system'), Boolean(config.enabled))),
      row(`Announcement Channel: ${config.announcement_channel_id ? `<#${config.announcement_channel_id}>` : tagAnnouncementChannelId(config) ? `Using log channel <#${tagAnnouncementChannelId(config)}>` : 'Not set'}`, 'Public adoption/thank-you messages. Clear the picker to fall back to the log channel.', editButton(cid(guild.id, userId, 'tag', 'message'), '✎ Edit')),
      row(`Log Channel: ${config.log_channel_id ? `<#${config.log_channel_id}>` : 'Not set'}`, 'Adopt/drop logs only', toggleButton(cid(guild.id, userId, 'tag', 'toggle-log'), Boolean(config.log_adopt_drop))),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'tag'),
  });
}

function repView(client, guild, userId) {
  const personal = personalConfig(guild.id);
  const rep = getRepConfig(guild.id);
  const streaks = getGuildSetting(guild.id, 'streaks', {}) ?? {};
  return configContainer({
    title: 'Rep / Personal Roles', icon: '🎭',
    description: 'Tag wearers make their own role with ,rr create, customize it, and share it with ,rr share.',
    modules: [
      { name: 'Personal Roles', on: Boolean(personal.enabled), subtext: `Max shares: ${personal.max_shares} per role` },
      { name: 'Shared Rep Role', on: Boolean(rep?.rep_role_enabled), subtext: roleMention(guild, rep?.rep_role_id) },
      { name: 'Hoist Allowed', on: Boolean(personal.allow_hoist) },
      { name: 'Mentionable Allowed', on: Boolean(personal.allow_mentionable), subtext: 'Off by default (anti-abuse)' },
      { name: 'Icons Allowed', on: Boolean(personal.allow_icon) },
      { name: 'Rep Tiers', on: streaks.tiersEnabled !== false, subtext: 'Bronze / Silver 7d / Gold 30d / Diamond 90d' },
      { name: 'Milestone Roles', on: streaks.milestonesEnabled !== false, subtext: '7 / 30 / 90 days wearing the tag' },
      { name: 'Welcome-Back DM', on: streaks.welcomeDmEnabled !== false, subtext: 'One DM when the tag drops; role expires in 3 hours' },
    ],
    select: { customId: cid(guild.id, userId, 'rep', 'module'), placeholder: 'Edit a module', options: [
      { label: 'Personal Roles', value: 'toggle-enabled' },
      { label: 'Hoist Allowed', value: 'toggle-hoist' },
      { label: 'Mentionable Allowed', value: 'toggle-mentionable' },
      { label: 'Icons Allowed', value: 'toggle-icon' },
      { label: 'Rep Tiers', value: 'toggle-tiers' },
      { label: 'Milestone Roles', value: 'toggle-milestones' },
      { label: 'Welcome-Back DM', value: 'toggle-welcome' },
      { label: 'Max Shares', value: 'max-shares' },
    ] },
    extraRows: [new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder()
      .setCustomId(cid(guild.id, userId, 'rep', 'anchor'))
      .setPlaceholder('Personal roles sit just below this role').setMinValues(0).setMaxValues(1))],
    rows: [
      row(`Anchor Role: ${personal.anchor_role_id ? `<@&${personal.anchor_role_id}>` : 'Below bot role'}`, 'Personal roles never outrank staff', toggleButton(cid(guild.id, userId, 'rep', 'toggle-enabled'), Boolean(personal.enabled))),
      row(`Max Shares: ${personal.max_shares}`, 'Holders per shared role (tier limits also apply)', editButton(cid(guild.id, userId, 'rep', 'max-shares'), '✎ Edit')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'rep'),
  });
}

function voiceView(client, guild, userId) {
  const rep = getRepConfig(guild.id) ?? upsertRepConfig(guild.id, {});
  return configContainer({
    title: 'Voice Rewards', icon: '🎙️',
    description: 'Top 10 VC and Vanity VC are two separate roles with separate permissions.',
    modules: [
      { name: 'Daily Top 10', on: Boolean(rep.top10_daily_enabled), subtext: roleMention(guild, rep.top10_role_id) },
      { name: 'Weekly Top 10', on: Boolean(rep.top10_weekly_enabled) },
      { name: 'Vanity VC', on: Boolean(rep.vanity_vc_enabled), subtext: `${roleMention(guild, rep.vanity_vc_role_id)} · code: ${rep.vanity_code ? `/${rep.vanity_code}` : 'not set'}` },
      { name: 'Abuse Guard', on: Boolean(rep.abuse_guard_enabled), subtext: `${rep.abuse_threshold} actions per ${rep.abuse_window_minutes}m` },
    ],
    select: { customId: cid(guild.id, userId, 'voice', 'module'), placeholder: 'Edit a module', options: [
      { label: 'Daily Top 10', value: 'toggle-daily' },
      { label: 'Weekly Top 10', value: 'toggle-weekly' },
      { label: 'Vanity VC', value: 'toggle-vanity' },
      { label: 'Abuse Guard', value: 'toggle-abuse' },
      { label: 'Vanity Code', value: 'vanity-code' },
      { label: 'Abuse Threshold/Window', value: 'abuse-settings' },
    ] },
    rows: [
      row('Roles', 'Create or repair Top 10 VC, Vanity VC, and Rep roles', editButton(cid(guild.id, userId, 'voice', 'setup'), 'Create/repair')),
      row(`Vanity Code: ${rep.vanity_code ? `/${rep.vanity_code}` : 'Not set'}`, 'Members put this in their Custom Status', editButton(cid(guild.id, userId, 'voice', 'vanity-code'), '✎ Edit')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'voice'),
  });
}

function guardView(client, guild, userId) {
  const guard = getGuardConfig(guild.id);
  const settings = guardSettings(guild.id);
  const allowNames = guard?.allowlist?.length
    ? guard.allowlist.map((id) => { const m = guild.members.cache.get(id); return m ? personLabel(m) : `<@${id}>`; }).join(' ')
    : 'None';
  const trustedNames = settings.trustedBots?.length
    ? settings.trustedBots.map((id) => { const m = guild.members.cache.get(id); return m ? personLabel(m) : `<@${id}>`; }).join(' ')
    : 'None';
  return configContainer({
    title: 'Antinuke', icon: '🛡️',
    description: 'Only the server owner, the configured bot owner, allowlisted members, and trusted bots may change guarded settings. Other changes — including unverified ones — are reverted. The bot never reverts its own actions.',
    modules: [
      { name: 'Guard', on: Boolean(guard?.enabled), subtext: `${guard?.channel_snapshot?.channels?.length ?? 0} channels, ${guard?.snapshot?.roles?.length ?? 0} roles in baseline` },
      ...GUARD_MODULES.map((m) => ({ name: m.label, on: guardModuleOn(guild.id, m.value) })),
      { name: 'Dry Run', on: isGuardDryRun(guild.id), subtext: 'Logs what would be reverted, changes nothing' },
      { name: 'Panic Lockdown', on: isPanicActive(guild.id), subtext: 'Allowlist/trusted bots suspended; baseline restored' },
    ],
    select: { customId: cid(guild.id, userId, 'guard', 'module'), placeholder: 'Edit a module', options: [
      ...GUARD_MODULES.map((m) => ({ label: m.label, value: `module-${m.value}` })),
      { label: 'Dry Run', value: 'toggle-dry' },
    ] },
    extraRows: [
      new ActionRowBuilder().addComponents(new UserSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'guard', 'allow-add'))
        .setPlaceholder('Add a member to the allowlist').setMinValues(1).setMaxValues(1)),
      new ActionRowBuilder().addComponents(new UserSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'guard', 'allow-remove'))
        .setPlaceholder('Remove a member from the allowlist').setMinValues(1).setMaxValues(1)),
    ],
    rows: [
      row(`Whitelist: ${settings.trustedBots?.length ?? 0} bots, ${guard?.allowlist?.length ?? 0} members`,
        `Members: ${allowNames}\nBots: ${trustedNames}`,
        editButton(cid(guild.id, userId, 'guard', 'trusted-add'), '✎ Add bot')),
      row('Baseline', guard?.enabled ? 'Refresh to accept current settings as the new baseline' : 'Save current settings and enable the guard',
        editButton(cid(guild.id, userId, 'guard', 'setup'), guard?.enabled ? 'Refresh' : 'Set up')),
      row('Panic Lockdown', isPanicActive(guild.id) ? 'Active — tap to end' : 'Restore baseline now and suspend allowlist/trusted bots for 60 minutes',
        new ButtonBuilder().setCustomId(cid(guild.id, userId, 'guard', 'panic'))
          .setLabel(isPanicActive(guild.id) ? 'End panic' : 'Panic').setStyle(ButtonStyle.Danger)),
      row(`Mod Log: ${logSettings(guild.id).channelId ? `<#${logSettings(guild.id).channelId}>` : 'Not set'}`,
        'Guard alerts also DM the configured owner (aggregated)',
        viewButton(cid(guild.id, userId, 'guard', 'modlog'), 'View')),
      row('Disable Guard', 'Saved baseline stays; automatic restoration stops',
        new ButtonBuilder().setCustomId(cid(guild.id, userId, 'guard', 'disable'))
          .setLabel('Disable').setStyle(ButtonStyle.Danger)),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'guard'),
  });
}

function iconView(client, guild, userId) {
  const config = iconConfig(guild.id);
  const images = listIconImages(guild.id);
  return configContainer({
    title: 'Icon Cycler', icon: '🖼️',
    description: 'Cycles saved images/GIFs as the server icon. Transparent and animated GIFs are stored as-is.',
    modules: [
      { name: 'Cycling', on: Boolean(config.enabled), subtext: `${images.length} icons · every ${config.interval_minutes} minutes (minimum 5)` },
    ],
    select: { customId: cid(guild.id, userId, 'icon', 'module'), placeholder: 'Edit a module', options: [
      { label: config.enabled ? 'Stop Cycling' : 'Start Cycling', value: config.enabled ? 'stop' : 'start' },
      { label: 'Next Icon Now', value: 'next' },
      { label: 'Set Interval', value: 'interval' },
      { label: 'How to Add Icons', value: 'add-help' },
      { label: 'Clear Icons', value: 'clear' },
    ] },
    rows: [
      row(`Icons: ${images.length}`, images.length ? images.slice(0, 5).map((i) => i.name).join(', ') : 'Add with /icon add',
        toggleButton(cid(guild.id, userId, 'icon', config.enabled ? 'stop' : 'start'), Boolean(config.enabled))),
      row(`Interval: ${config.interval_minutes} minutes`, 'Hard minimum 5 minutes', editButton(cid(guild.id, userId, 'icon', 'interval'), '✎ Edit')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'icon'),
  });
}

function logsView(client, guild, userId) {
  const settings = logSettings(guild.id);
  return configContainer({
    title: 'Logs', icon: '📋',
    description: 'Structured logs. Bursts aggregate into one embed. No secrets or message content are logged.',
    modules: LOG_CATEGORIES.map((c) => ({ name: c[0].toUpperCase() + c.slice(1), on: settings.categories[c] !== false })),
    select: { customId: cid(guild.id, userId, 'logs', 'module'), placeholder: 'Edit a module',
      options: LOG_CATEGORIES.map((c) => ({ label: c, value: `toggle-${c}` })) },
    extraRows: [new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder()
      .setCustomId(cid(guild.id, userId, 'logs', 'channel')).setPlaceholder('Pick the log channel')
      .setMinValues(0).setMaxValues(1).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))],
    rows: [
      row(`Mod Log: ${settings.channelId ? `<#${settings.channelId}>` : 'Not set'}`, 'All enabled categories post here',
        viewButton(cid(guild.id, userId, 'logs', 'view'), 'View')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'logs'),
  });
}
const VIEWS = { home: homeView, tag: tagView, rep: repView, voice: voiceView, guard: guardView, icon: iconView, logs: logsView };

export function configView(category, client, guild, userId) {
  return (VIEWS[category] ?? homeView)(client, guild, userId);
}

function disableComponents(components) {
  return components.map((row) => {
    const json = row.toJSON();
    return new ActionRowBuilder().addComponents(json.components.map((c) => {
      if (c.type === 2) return ButtonBuilder.from(c).setDisabled(true);
      if (c.type === 3) return StringSelectMenuBuilder.from(c).setDisabled(true);
      if (c.type === 6) return RoleSelectMenuBuilder.from(c).setDisabled(true);
      if (c.type === 7) return UserSelectMenuBuilder.from(c).setDisabled(true);
      if (c.type === 8) return ChannelSelectMenuBuilder.from(c).setDisabled(true);
      return c;
    }));
  });
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const error = checkManageGuild(interaction);
  if (error) throw new BotError('MISSING_PERMISSION', error);
  const view = homeView(client, interaction.guild, interaction.user.id);
  await interaction.reply({ ...view, flags: view.flags | MessageFlags.Ephemeral });
  const message = await interaction.fetchReply().catch(() => null);
  if (message) {
    setTimeout(() => {
      message.edit(disableContainer(view)).catch(() => {});
    }, 10 * 60 * 1000).unref();
  }
}

function modal(guildId, userId, category, action, title, fields) {
  const m = new ModalBuilder()
    .setCustomId(`cfg-modal:${guildId}:${userId}:${category}:${action}`).setTitle(title);
  for (const f of fields) {
    m.addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId(f.id).setLabel(f.label)
        .setStyle(f.paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(f.required ?? true).setMaxLength(f.max ?? 100)
        .setValue(f.value ?? ''),
    ));
  }
  return m;
}

async function assertGuardAdmin(interaction) {
  if (interaction.user.id !== OWNER_ID) {
    throw new BotError('MISSING_PERMISSION', 'Only the configured bot owner can change Guard settings.');
  }
}

export async function handleConfigComponent(interaction, client) {
  const parsed = parsePanelCustomId(interaction.customId, 'cfg');
  if (!parsed || parsed.guildId !== interaction.guildId) return;
  const { category } = parsed;
  let { action } = parsed;
  if (action === 'module' && interaction.values?.[0]) action = interaction.values[0];
  if (parsed.userId !== interaction.user.id) {
    await interaction.reply({ ephemeral: true, embeds: [makeEmbed(client, {
      title: 'Panel not owned', description: 'Only the user who opened this panel can use it. Run /config for your own.',
      accent: colors.warning, footer: interaction.guild.name,
    })] });
    return;
  }
  const error = checkManageGuild(interaction);
  if (error) throw new BotError('MISSING_PERMISSION', error);
  const guild = interaction.guild;
  const userId = interaction.user.id;
  const show = (cat) => interaction.update(configView(cat, client, guild, userId));
  if (action !== 'back' && action !== 'category' && action !== 'doctor') {
    logEvent(client, guild, 'config', {
      title: 'Config changed',
      summary: `${personLabel(interaction.member ?? interaction.user)} changed **${category}** config (${action}) in **${guild.name}**.`,
      action: `config:${category}:${action}`,
      actor: interaction.member ?? interaction.user,
      details: { category, action, values: interaction.values ?? null },
    });
  }

  if (action === 'back') return show('home');
  if (category === 'home' && action === 'category') return show(interaction.values[0]);
  if (category === 'home' && action === 'doctor') {
    await interaction.deferReply({ ephemeral: true });
    const { runDoctor, doctorEmbed } = await import('../doctor.js');
    const checks = await runDoctor(client, guild);
    return interaction.editReply({ embeds: [doctorEmbed(client, guild, checks)] });
  }
  if (category === 'home' && action === 'setup-help') {
    return interaction.reply({ ephemeral: true, embeds: [makeEmbed(client, {
      title: 'Setup wizard', description: 'Run /setup — pick a log channel, check the toggles, tap Done. Defaults handle the rest.',
      accent: colors.info, footer: guild.name,
    })] });
  }
  if (category === 'logs') {
    if (action === 'view') return show('logs');
    if (action === 'channel') setLogSettings(guild.id, { channelId: interaction.values[0] ?? null });
    else if (action.startsWith('toggle-')) {
      const cat = action.slice(7);
      const current = logSettings(guild.id);
      setLogSettings(guild.id, { categories: { [cat]: current.categories[cat] === false } });
    } else return;
    return show('logs');
  }

  if (category === 'tag') {
    const config = getTagConfig(guild.id) ?? upsertTagConfig(guild.id, {});
    if (action === 'role') upsertTagConfig(guild.id, { reward_role_id: interaction.values[0] ?? null });
    else if (action === 'announcement-channel') upsertTagConfig(guild.id, { announcement_channel_id: interaction.values[0] ?? null });
    else if (action === 'log-channel' || action === 'channel') upsertTagConfig(guild.id, { log_channel_id: interaction.values[0] ?? null });
    else if (action === 'toggle-system') upsertTagConfig(guild.id, { enabled: !config.enabled });
    else if (action === 'toggle-drop') upsertTagConfig(guild.id, { remove_on_drop: !config.remove_on_drop });
    else if (action === 'toggle-log') upsertTagConfig(guild.id, { log_adopt_drop: !config.log_adopt_drop });
    else if (action === 'message') {
      return interaction.showModal(modal(guild.id, userId, 'tag', 'message', 'Adoption message', [
        { id: 'message', label: 'Message ({user.mention} {tag} {server})', paragraph: true, required: false, max: 1000, value: config.adoption_message ?? '' },
      ]));
    } else return;
    return show('tag');
  }

  if (category === 'rep') {
    const config = personalConfig(guild.id);
    if (action === 'anchor') upsertPersonalRoleConfig(guild.id, { anchor_role_id: interaction.values[0] ?? null });
    else if (action === 'toggle-enabled') upsertPersonalRoleConfig(guild.id, { enabled: !config.enabled });
    else if (action === 'toggle-hoist') upsertPersonalRoleConfig(guild.id, { allow_hoist: !config.allow_hoist });
    else if (action === 'toggle-mentionable') upsertPersonalRoleConfig(guild.id, { allow_mentionable: !config.allow_mentionable });
    else if (action === 'toggle-icon') upsertPersonalRoleConfig(guild.id, { allow_icon: !config.allow_icon });
    else if (['toggle-tiers', 'toggle-milestones', 'toggle-welcome'].includes(action)) {
      const key = { 'toggle-tiers': 'tiersEnabled', 'toggle-milestones': 'milestonesEnabled', 'toggle-welcome': 'welcomeDmEnabled' }[action];
      const streaks = getGuildSetting(guild.id, 'streaks', {}) ?? {};
      setGuildSetting(guild.id, 'streaks', { ...streaks, [key]: streaks[key] === false });
    }
    else if (action === 'max-shares') {
      return interaction.showModal(modal(guild.id, userId, 'rep', 'max-shares', 'Max shares', [
        { id: 'max', label: 'Max holders per shared role (0-100)', max: 3, value: String(config.max_shares) },
      ]));
    } else return;
    return show('rep');
  }

  if (category === 'voice') {
    const rep = getRepConfig(guild.id) ?? upsertRepConfig(guild.id, {});
    if (action === 'setup') {
      await interaction.deferUpdate();
      await guild.channels.fetch();
      await ensureRepRole(guild, 'vanity_vc', getRepConfig(guild.id));
      await ensureRepRole(guild, 'rep', getRepConfig(guild.id));
      await ensureRepRole(guild, 'top10', getRepConfig(guild.id));
      return interaction.editReply(configView('voice', client, guild, userId));
    }
    if (action === 'toggle-daily') upsertRepConfig(guild.id, { top10_daily_enabled: !rep.top10_daily_enabled });
    else if (action === 'toggle-weekly') upsertRepConfig(guild.id, { top10_weekly_enabled: !rep.top10_weekly_enabled });
    else if (action === 'toggle-abuse') upsertRepConfig(guild.id, { abuse_guard_enabled: !rep.abuse_guard_enabled });
    else if (action === 'toggle-vanity') {
      const enabling = !rep.vanity_vc_enabled;
      if (enabling && (!rep.vanity_vc_role_id || !rep.vanity_code)) {
        throw new BotError('BAD_INPUT', 'Create roles first and set a vanity code before enabling Vanity VC.');
      }
      upsertRepConfig(guild.id, { vanity_vc_enabled: enabling });
      await interaction.deferUpdate();
      if (!enabling) await disableVanityRewards(guild);
      else await reconcileCachedVanityPresences(client, guild);
      return interaction.editReply(configView('voice', client, guild, userId));
    } else if (action === 'vanity-code') {
      return interaction.showModal(modal(guild.id, userId, 'voice', 'vanity-code', 'Vanity code', [
        { id: 'code', label: 'Code members put in status as /code', max: 32, value: rep.vanity_code ?? '' },
      ]));
    } else if (action === 'abuse-settings') {
      return interaction.showModal(modal(guild.id, userId, 'voice', 'abuse', 'Abuse guard', [
        { id: 'threshold', label: 'Actions before removal (1-100)', max: 3, value: String(rep.abuse_threshold) },
        { id: 'window', label: 'Window minutes (1-1440)', max: 4, value: String(rep.abuse_window_minutes) },
      ]));
    } else return;
    return show('voice');
  }

  if (category === 'guard') {
    await assertGuardAdmin(interaction);
    if (action === 'setup') {
      await interaction.deferUpdate();
      await initializeGuard(guild, { refresh: Boolean(getGuardConfig(guild.id)?.enabled) });
      return interaction.editReply(configView('guard', client, guild, userId));
    }
    if (action === 'disable') {
      if (getGuardConfig(guild.id)) upsertGuardConfig(guild.id, { enabled: false });
    } else if (action === 'allow-add') {
      if (!getGuardConfig(guild.id)) throw new BotError('BAD_INPUT', 'Set up the guard first.');
      addGuardAllowlistUser(guild.id, interaction.values[0]);
    } else if (action === 'allow-remove') {
      if (!getGuardConfig(guild.id)) throw new BotError('BAD_INPUT', 'Set up the guard first.');
      removeGuardAllowlistUser(guild.id, interaction.values[0]);
    } else if (action.startsWith('module-')) {
      const mod = action.slice(7);
      const settings = guardSettings(guild.id);
      setGuardSettings(guild.id, { modules: { ...(settings.modules ?? {}), [mod]: settings.modules?.[mod] === false } });
    } else if (action === 'modlog') {
      return show('logs');
    } else if (action === 'toggle-dry') {
      setGuardSettings(guild.id, { dryRun: !guardSettings(guild.id).dryRun });
    } else if (action === 'panic') {
      await interaction.deferUpdate();
      if (isPanicActive(guild.id)) await endPanic(client, guild);
      else await panicLockdown(client, guild);
      return interaction.editReply(configView('guard', client, guild, userId));
    } else if (action === 'trusted-add') {
      return interaction.showModal(modal(guild.id, userId, 'guard', 'trusted-add', 'Add trusted bot', [
        { id: 'bot', label: 'Bot @mention, ID, or username', max: 100, value: '' },
      ]));
    } else return;
    return show('guard');
  }

  if (category === 'icon') {
    if (action === 'start') startIconCycler(guild);
    else if (action === 'stop') stopIconCycler(guild.id);
    else if (action === 'next') {
      await interaction.deferUpdate();
      await applyNextIcon(guild);
      return interaction.editReply(configView('icon', client, guild, userId));
    } else if (action === 'clear') {
      await interaction.update(configContainer({
        title: 'Icon Cycler', icon: '🖼️',
        description: 'Clear all saved icons? This deletes every saved icon image/GIF. The current server icon stays.',
        rows: [row('Confirm clear', 'This cannot be undone',
          new ButtonBuilder().setCustomId(cid(guild.id, userId, 'icon', 'clear-confirm'))
            .setLabel('Confirm clear').setStyle(ButtonStyle.Danger))],
        footer: guild.name, backButton: backBtn(guild, userId, 'icon'),
      }));
      return;
    } else if (action === 'clear-confirm') clearAllIconImages(guild.id);
    else if (action === 'interval') {
      return interaction.showModal(modal(guild.id, userId, 'icon', 'interval', 'Icon interval', [
        { id: 'minutes', label: 'Minutes between changes (minimum 5)', max: 5, value: String(iconConfig(guild.id).interval_minutes) },
      ]));
    } else if (action === 'add-help') {
      await interaction.reply({ ephemeral: true, embeds: [makeEmbed(client, {
        title: 'Add icons', description: 'Use /icon add with an attached PNG/JPG/GIF/WebP or an https URL. Animated and transparent GIFs are stored as-is.',
        accent: colors.info, footer: guild.name,
      })] });
      return;
    } else return;
    return show('icon');
  }
}

export async function handleConfigModal(interaction, client) {
  const parsed = parsePanelCustomId(interaction.customId, 'cfg-modal');
  if (!parsed || parsed.guildId !== interaction.guildId || parsed.userId !== interaction.user.id) return;
  const error = checkManageGuild(interaction);
  if (error) throw new BotError('MISSING_PERMISSION', error);
  const guild = interaction.guild;
  const userId = interaction.user.id;
  const { category } = parsed;
  let { action } = parsed;
  if (action === 'module' && interaction.values?.[0]) action = interaction.values[0];
  const value = (id) => interaction.fields.getTextInputValue(id).trim();

  if (category === 'tag' && action === 'message') {
    upsertTagConfig(guild.id, { adoption_message: value('message') || null });
  } else if (category === 'rep' && action === 'max-shares') {
    const max = Number(value('max'));
    if (!Number.isInteger(max) || max < 0 || max > 100) throw new BotError('BAD_INPUT', 'Max shares must be a whole number from 0 to 100.');
    upsertPersonalRoleConfig(guild.id, { max_shares: max });
  } else if (category === 'voice' && action === 'vanity-code') {
    const code = value('code').replace(/^\/+/, '').toLowerCase();
    if (!/^[a-z0-9_-]{2,32}$/.test(code)) throw new BotError('BAD_INPUT', 'Use a vanity code of 2-32 letters, digits, hyphens, or underscores.');
    upsertRepConfig(guild.id, { vanity_code: code });
  } else if (category === 'voice' && action === 'abuse') {
    const threshold = Number(value('threshold'));
    const window = Number(value('window'));
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100
      || !Number.isInteger(window) || window < 1 || window > 1440) {
      throw new BotError('BAD_INPUT', 'Threshold must be 1-100 and window 1-1440 minutes.');
    }
    upsertRepConfig(guild.id, { abuse_threshold: threshold, abuse_window_minutes: window });
  } else if (category === 'guard' && action === 'trusted-add') {
    if (userId !== OWNER_ID) throw new BotError('MISSING_PERMISSION', 'Only the configured bot owner can change Guard settings.');
    const member = await resolveMember(guild, value('bot'), { allowBots: true });
    if (!member.user?.bot) throw new BotError('BAD_INPUT', `${personLabel(member)} is not a bot/app. Use the allowlist for people.`);
    const settings = guardSettings(guild.id);
    const trustedBots = [...new Set([...(settings.trustedBots ?? []), member.id])];
    setGuardSettings(guild.id, { trustedBots });
  } else if (category === 'icon' && action === 'interval') {
    const minutes = validateInterval(Number(value('minutes')));
    const config = iconConfig(guild.id);
    upsertIconConfig(guild.id, {
      interval_minutes: minutes,
      next_run_at: config.enabled ? Date.now() + minutes * 60_000 : config.next_run_at,
    });
  } else return;
  await interaction.update(configView(category, client, guild, userId));
}
